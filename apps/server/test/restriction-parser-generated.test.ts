import { describe, expect, it } from "vitest";
import { analyzeRestrictions, parseAllergens, parseDietRestrictions, parseUncertainAllergy } from "../src/agent/understand.ts";
import { LABELLED_ALLERGENS, type Diet } from "../src/domain/rules.ts";

interface GeneratedRestrictionCase {
  input: string;
  expectedAllergens: string[];
  expectedUnresolved: boolean;
  expectedDiets: Diet[];
  expectedClarification: boolean;
  category: string;
}

const LABELS: Record<string, string> = {
  peanut: "a peanut",
  dairy: "a dairy",
  egg: "an egg",
  gluten: "a gluten",
  soy: "a soy",
  tree_nut: "a tree nut",
  shellfish: "a shellfish",
};

const BARE: Record<string, string> = {
  peanut: "peanut",
  dairy: "dairy",
  egg: "egg",
  gluten: "gluten",
  soy: "soy",
  tree_nut: "tree nut",
  shellfish: "shellfish",
};

const PLURAL_OR_OBJ: Record<string, string> = {
  peanut: "peanuts",
  dairy: "dairy",
  egg: "eggs",
  gluten: "gluten",
  soy: "soy",
  tree_nut: "tree nuts",
  shellfish: "shellfish",
};

const ALL_ORDERED_PAIRS: [string, string][] = [];
for (const a of LABELLED_ALLERGENS) {
  for (const b of LABELLED_ALLERGENS) {
    if (a !== b) ALL_ORDERED_PAIRS.push([a, b]);
  }
}

/**
 * Deterministic generator whose expected semantics are computed strictly from the template
 * definitions (never from the production parser and never from any historical checkpoint).
 */
function buildAdditionalGeneratedSuite(): {
  totalGenerated: number;
  uniqueCases: GeneratedRestrictionCase[];
  duplicatesExcluded: number;
  categoryCounts: Record<string, number>;
} {
  const raw: GeneratedRestrictionCase[] = [];

  const pushCase = (c: GeneratedRestrictionCase) => raw.push(c);

  // Dimension B — Temporal qualifiers (all absent from production regex vocabulary except generic English)
  const TEMPORAL_QUALIFIERS = [
    "tonight",
    "this morning",
    "this afternoon",
    "this evening",
    "right now",
    "for today",
    "for tonight",
    "until Friday",
  ] as const;
  for (const qual of TEMPORAL_QUALIFIERS) {
    for (const [k1, k2] of ALL_ORDERED_PAIRS) {
      pushCase({
        input: `No ${BARE[k1]} ${qual} and ${LABELS[k2]} allergy`,
        expectedAllergens: [k1, k2].sort(),
        expectedUnresolved: false,
        expectedDiets: [],
        expectedClarification: false,
        category: "Dimension B: Temporal qualifiers",
      });
    }
  }

  // Dimension C — Meal-specific & context qualifiers (unreferenced in production regexes)
  const MEAL_QUALIFIERS = [
    "in my breakfast",
    "in my dinner",
    "in this meal",
    "in my order",
    "for dinner",
    "for breakfast",
    "with my meal",
    "for my lunch",
    "before my flight",
  ] as const;
  for (const qual of MEAL_QUALIFIERS) {
    for (const [k1, k2] of ALL_ORDERED_PAIRS) {
      pushCase({
        input: `No ${BARE[k1]} ${qual} and ${LABELS[k2]} allergy`,
        expectedAllergens: [k1, k2].sort(),
        expectedUnresolved: false,
        expectedDiets: [],
        expectedClarification: false,
        category: "Dimension C: Meal & context qualifiers",
      });
    }
  }

  // Dimension D — Emphasis, polite & weekday qualifiers (unreferenced in production regexes)
  const EMPHASIS_POLITE_QUALIFIERS = [
    "please",
    "for me",
    "if possible",
    "in any form",
    "under any circumstances",
    "on weekdays",
  ] as const;
  for (const qual of EMPHASIS_POLITE_QUALIFIERS) {
    for (const [k1, k2] of ALL_ORDERED_PAIRS) {
      pushCase({
        input: `No ${BARE[k1]} ${qual} and ${LABELS[k2]} allergy`,
        expectedAllergens: [k1, k2].sort(),
        expectedUnresolved: false,
        expectedDiets: [],
        expectedClarification: false,
        category: "Dimension D: Emphasis & polite qualifiers",
      });
    }
  }

  // Dimension E — Conjunctions, punctuation & spoken unpunctuated variants
  const SAMPLE_PAIRS = ALL_ORDERED_PAIRS.slice(0, 14);
  const CONJ_QUALIFIERS = ["today", "for dinner", "before my flight"] as const;
  const CONJ_TEMPLATES: ((a: string, q: string, bLabel: string) => string)[] = [
    (a, q, bLabel) => `No ${a} ${q}, and ${bLabel} allergy`,
    (a, q, bLabel) => `No ${a} ${q} also ${bLabel} allergy`,
    (a, q, bLabel) => `No ${a} ${q} and also ${bLabel} allergy`,
    (a, q, bLabel) => `No ${a} ${q}. I have ${bLabel} allergy.`,
    (a, q, bLabel) => `No ${a} ${q}; ${bLabel} allergy`,
    (a, q, bLabel) => `no ${a} ${q} and ${bLabel} allergy`,
  ];
  for (const [k1, k2] of SAMPLE_PAIRS) {
    for (const q of CONJ_QUALIFIERS) {
      for (const tpl of CONJ_TEMPLATES) {
        pushCase({
          input: tpl(BARE[k1], q, LABELS[k2]),
          expectedAllergens: [k1, k2].sort(),
          expectedUnresolved: false,
          expectedDiets: [],
          expectedClarification: false,
          category: "Dimension E: Conjunctions & punctuation",
        });
      }
    }
  }

  // Dimension F — Allergy declaration forms with neutral qualifiers
  const ALLERGY_FORM_BUILDERS: ((k2: string) => string)[] = [
    (k2) => `a severe ${BARE[k2]} allergy`,
    (k2) => `a mild ${BARE[k2]} allergy`,
    (k2) => `a serious ${BARE[k2]} allergy`,
    (k2) => `I have ${LABELS[k2]} allergy`,
    (k2) => `I am allergic to ${PLURAL_OR_OBJ[k2]}`,
    (k2) => `I'm allergic to ${PLURAL_OR_OBJ[k2]}`,
  ];
  for (const [k1, k2] of ALL_ORDERED_PAIRS.slice(0, 21)) {
    for (const qual of ["for dinner", "in my lunch"] as const) {
      for (const build of ALLERGY_FORM_BUILDERS) {
        pushCase({
          input: `No ${BARE[k1]} ${qual} and ${build(k2)}`,
          expectedAllergens: [k1, k2].sort(),
          expectedUnresolved: false,
          expectedDiets: [],
          expectedClarification: false,
          category: "Dimension F: Allergy declaration forms",
        });
      }
    }
  }

  // Dimension G — Exclusion forms with neutral qualifiers
  const EXCLUSION_PREFIXES = [
    "No",
    "Please no",
    "Avoid",
    "Exclude",
    "Without",
    "Leave out",
    "I cannot eat",
    "I don't eat",
  ] as const;
  for (const [k1, k2] of ALL_ORDERED_PAIRS.slice(0, 14)) {
    for (const qual of ["tonight", "at my desk"] as const) {
      for (const pref of EXCLUSION_PREFIXES) {
        pushCase({
          input: `${pref} ${BARE[k1]} ${qual} and ${LABELS[k2]} allergy`,
          expectedAllergens: [k1, k2].sort(),
          expectedUnresolved: false,
          expectedDiets: [],
          expectedClarification: false,
          category: "Dimension G: Exclusion forms",
        });
      }
    }
  }

  // Dimension H — Unsupported / unknown allergens alongside neutral qualifiers
  const UNSUPPORTED_QUALS = ["today", "tonight", "at all", "in my lunch", "for dinner", "before my flight", "on weekdays"] as const;
  for (const k1 of LABELLED_ALLERGENS) {
    for (const qual of UNSUPPORTED_QUALS) {
      pushCase({
        input: `No ${BARE[k1]} ${qual} and a kiwi allergy`,
        expectedAllergens: [k1],
        expectedUnresolved: true,
        expectedDiets: [],
        expectedClarification: false,
        category: "Dimension H: Unknown allergen preservation",
      });
    }
  }
  // Named tracked-but-unlabelled catalogue allergens (e.g. sesame, mustard) preserve exact canonical name
  for (const [unlabelled, canonical] of [
    ["sesame", "sesame"],
    ["mustard", "mustard"],
  ] as const) {
    for (const qual of ["today", "for dinner", "in my lunch", "before my flight"] as const) {
      pushCase({
        input: `No dairy ${qual} and a ${unlabelled} allergy`,
        expectedAllergens: ["dairy", canonical].sort(),
        expectedUnresolved: false,
        expectedDiets: [],
        expectedClarification: false,
        category: "Dimension H: Supported-unlabelled allergens",
      });
    }
  }

  // Dimension I — Formatting variations (case, curly apostrophe, extra spaces, hyphens, aliases, compound names)
  const FORMAT_CASES: Omit<GeneratedRestrictionCase, "category">[] = [
    { input: "no dairy for dinner and a peanut allergy", expectedAllergens: ["dairy", "peanut"], expectedUnresolved: false, expectedDiets: [], expectedClarification: false },
    { input: "NO DAIRY TONIGHT AND A PEANUT ALLERGY", expectedAllergens: ["dairy", "peanut"], expectedUnresolved: false, expectedDiets: [], expectedClarification: false },
    { input: "No   Dairy   In   My   Lunch   And   A   Severe   Peanut   Allergy", expectedAllergens: ["dairy", "peanut"], expectedUnresolved: false, expectedDiets: [], expectedClarification: false },
    { input: "No milk before my flight and a groundnut allergy", expectedAllergens: ["dairy", "peanut"], expectedUnresolved: false, expectedDiets: [], expectedClarification: false },
    { input: "No wheat on weekdays and a tree-nut allergy", expectedAllergens: ["gluten", "tree_nut"], expectedUnresolved: false, expectedDiets: [], expectedClarification: false },
    { input: "No soya at work and a prawn allergy", expectedAllergens: ["shellfish", "soy"], expectedUnresolved: false, expectedDiets: [], expectedClarification: false },
    { input: "No dairy today and a peanut-allergy", expectedAllergens: ["dairy", "peanut"], expectedUnresolved: false, expectedDiets: [], expectedClarification: false },
    { input: "I’m allergic to peanuts and no dairy before my flight", expectedAllergens: ["dairy", "peanut"], expectedUnresolved: false, expectedDiets: [], expectedClarification: false },
    { input: "Please, no dairy in my lunch, and a severe cashew allergy", expectedAllergens: ["dairy", "tree_nut"], expectedUnresolved: false, expectedDiets: [], expectedClarification: false },
    { input: "No dairy today and tomorrow and a peanut allergy", expectedAllergens: ["dairy", "peanut"], expectedUnresolved: false, expectedDiets: [], expectedClarification: false },
    { input: "No dairy for lunch and dinner and a severe peanut and an egg allergy", expectedAllergens: ["dairy", "egg", "peanut"], expectedUnresolved: false, expectedDiets: [], expectedClarification: false },
    { input: "No dairy in my lunch and a peanut and an egg allergy", expectedAllergens: ["dairy", "egg", "peanut"], expectedUnresolved: false, expectedDiets: [], expectedClarification: false },
    { input: "No dairy today and a kiwi and a peanut allergy", expectedAllergens: ["dairy", "peanut"], expectedUnresolved: true, expectedDiets: [], expectedClarification: false },
    { input: "No dairy in my lunch and I am vegetarian", expectedAllergens: ["dairy"], expectedUnresolved: false, expectedDiets: ["veg"], expectedClarification: false },
    { input: "I don’t eat dairy tonight and a severe egg allergy", expectedAllergens: ["dairy", "egg"], expectedUnresolved: false, expectedDiets: [], expectedClarification: false },
    { input: "No dairy today and a life-threatening tree nut allergy", expectedAllergens: ["dairy", "tree_nut"], expectedUnresolved: false, expectedDiets: [], expectedClarification: false },
  ];
  for (const fc of FORMAT_CASES) {
    pushCase({ ...fc, category: "Dimension I: Formatting & alias variants" });
  }

  // Deduplicate deterministically while recording exact counts
  const seen = new Set<string>();
  const uniqueCases: GeneratedRestrictionCase[] = [];
  const categoryCounts: Record<string, number> = {};
  let duplicatesExcluded = 0;

  for (const c of raw) {
    if (seen.has(c.input)) {
      duplicatesExcluded++;
      continue;
    }
    seen.add(c.input);
    uniqueCases.push(c);
    categoryCounts[c.category] = (categoryCounts[c.category] ?? 0) + 1;
  }

  return {
    totalGenerated: raw.length,
    uniqueCases,
    duplicatesExcluded,
    categoryCounts,
  };
}

describe("P0-02 Pass 6: Mandatory 168-case matrix, deterministic generated suite (>1,000 cases), 12 invariants & negative controls", () => {
  it("Section 13: 168-case qualifier matrix (42 pairs x today/at all/in my lunch/in my food) passes 168/168 with complete contract verification", () => {
    const qualifiers = ["today", "at all", "in my lunch", "in my food"] as const;
    let total = 0;
    for (const qualifier of qualifiers) {
      for (const [k1, k2] of ALL_ORDERED_PAIRS) {
        total++;
        const input = `No ${BARE[k1]} ${qualifier} and ${LABELS[k2]} allergy`;
        const r = analyzeRestrictions(input);
        expect(r.allergens, input).toEqual([k1, k2].sort());
        expect(r.unresolvedAllergy, input).toBe(false);
        expect(r.clarification, input).toBeNull();
        expect(r.diets, input).toEqual([]);
      }
    }
    expect(total).toBe(168);
  });

  it("Section 15: deterministic generated regression suite (>1,000 unique meaningful inputs beyond supplied qualifiers) passes 100%", () => {
    const t0 = performance.now();
    const { totalGenerated, uniqueCases, duplicatesExcluded, categoryCounts } = buildAdditionalGeneratedSuite();
    expect(uniqueCases.length).toBeGreaterThanOrEqual(1000);

    const failures: string[] = [];
    for (const c of uniqueCases) {
      const r = analyzeRestrictions(c.input);
      if (
        r.allergens.join(",") !== c.expectedAllergens.join(",") ||
        r.unresolvedAllergy !== c.expectedUnresolved ||
        r.diets.join(",") !== c.expectedDiets.join(",") ||
        Boolean(r.clarification) !== c.expectedClarification
      ) {
        failures.push(
          `${c.category} | "${c.input}" -> got ${JSON.stringify(r)} expected allergens=${JSON.stringify(c.expectedAllergens)} unresolved=${c.expectedUnresolved}`,
        );
      }
    }
    const elapsedMs = Math.round(performance.now() - t0);
    console.log(
      "GENERATED_SUITE_STATS",
      JSON.stringify({ totalGenerated, uniqueCount: uniqueCases.length, duplicatesExcluded, categoryCounts, failures: failures.length, elapsedMs }),
    );
    expect(failures).toEqual([]);
  });

  it("Section 16: all 12 mandatory metamorphic & semantic invariants hold across canonical allergens and unreferenced qualifiers", () => {
    // Invariant 1 — Neutral qualifier insertion (including neutral phrases absent from production regexes)
    const base = analyzeRestrictions("No dairy and a peanut allergy.");
    for (const q of [
      "today",
      "at all",
      "in my lunch",
      "for dinner",
      "before my flight",
      "on weekdays",
      "for my team lunch",
      "under any circumstances",
    ]) {
      const v = analyzeRestrictions(`No dairy ${q} and a peanut allergy.`);
      expect(v.allergens, q).toEqual(base.allergens);
      expect(v.unresolvedAllergy, q).toBe(base.unresolvedAllergy);
      expect(v.clarification, q).toBeNull();
    }

    // Invariant 2 — Independent instruction order
    for (const [k1, k2] of ALL_ORDERED_PAIRS) {
      const a = analyzeRestrictions(`No ${BARE[k1]} today and ${LABELS[k2]} allergy.`);
      const b = analyzeRestrictions(`I have ${LABELS[k2]} allergy and no ${BARE[k1]} today.`);
      expect(a.allergens).toEqual([k1, k2].sort());
      expect(b.allergens).toEqual(a.allergens);
      expect(a.unresolvedAllergy).toBe(false);
      expect(b.unresolvedAllergy).toBe(false);
    }

    // Invariant 3 — Expanded personal declaration
    expect(analyzeRestrictions("No dairy today and a peanut allergy.").allergens).toEqual(
      analyzeRestrictions("No dairy today and I have a peanut allergy.").allergens,
    );
    expect(analyzeRestrictions("No dairy before my flight and a peanut allergy.").allergens).toEqual(
      analyzeRestrictions("No dairy before my flight and I have a peanut allergy.").allergens,
    );

    // Invariant 4 — Severity preservation
    for (const sev of ["severe", "serious", "mild", "life-threatening"]) {
      expect(analyzeRestrictions(`No dairy today and a ${sev} peanut allergy.`).allergens).toEqual(
        analyzeRestrictions("No dairy today and a peanut allergy.").allergens,
      );
      expect(analyzeRestrictions(`No dairy today and a ${sev} peanut allergy.`).unresolvedAllergy).toBe(false);
    }

    // Invariant 5 — Article preservation
    expect(analyzeRestrictions("I have a peanut and a dairy allergy.").allergens).toEqual(
      analyzeRestrictions("I have peanut and dairy allergy.").allergens,
    );
    expect(analyzeRestrictions("No dairy today and a peanut allergy.").allergens).toEqual(
      analyzeRestrictions("No dairy today and peanut allergy.").allergens,
    );

    // Invariant 6 — Allergen permutation
    const perm1 = analyzeRestrictions("I have a peanut, a dairy and an egg allergy.");
    const perm2 = analyzeRestrictions("I have an egg, a peanut and a dairy allergy.");
    const perm3 = analyzeRestrictions("No dairy before my flight and a peanut and an egg allergy.");
    const perm4 = analyzeRestrictions("No dairy before my flight and an egg and a peanut allergy.");
    expect(perm1.allergens).toEqual(perm2.allergens);
    expect(perm3.allergens).toEqual(perm4.allergens);
    expect(perm3.allergens).toEqual(["dairy", "egg", "peanut"]);

    // Invariant 7 — Unknown-allergen preservation
    for (const msg of [
      "No dairy today and a kiwi allergy.",
      "No peanuts at all and a kiwi allergy.",
      "No milk in my lunch and a severe kiwi allergy.",
      "No egg before my flight and a kiwi allergy.",
    ]) {
      const r = analyzeRestrictions(msg);
      expect(r.allergens.length, msg).toBe(1);
      expect(r.unresolvedAllergy, msg).toBe(true);
      expect(r.clarification, msg).toBeNull();
    }

    // Invariant 8 — Positive restriction extension
    const extBase = analyzeRestrictions("No dairy today and a peanut allergy.");
    const extAdded = analyzeRestrictions("No dairy today and a peanut allergy and avoid soy.");
    for (const item of extBase.allergens) expect(extAdded.allergens).toContain(item);
    expect(extAdded.allergens).toEqual(["dairy", "peanut", "soy"]);

    // Invariant 9 — Local negation
    expect(analyzeRestrictions("I have no dairy allergy today and a peanut allergy.")).toMatchObject({
      allergens: ["peanut"],
      unresolvedAllergy: false,
    });
    expect(analyzeRestrictions("No dairy today and no peanut allergy.")).toMatchObject({
      allergens: ["dairy"],
      unresolvedAllergy: false,
    });

    // Invariant 10 — Negative control preservation
    expect(analyzeRestrictions("Does this contain milk?")).toMatchObject({ allergens: [], unresolvedAllergy: false });
    expect(analyzeRestrictions("I want a peanut butter sandwich with my lunch.")).toMatchObject({ allergens: [], unresolvedAllergy: false });

    // Invariant 11 — Canonical alias equivalence
    expect(analyzeRestrictions("No milk today and a groundnut allergy.").allergens).toEqual(
      analyzeRestrictions("No dairy today and a peanut allergy.").allergens,
    );
    expect(analyzeRestrictions("No wheat for dinner and a soya allergy.").allergens).toEqual(
      analyzeRestrictions("No gluten for dinner and a soy allergy.").allergens,
    );
    expect(analyzeRestrictions("No cashews tonight and a prawn allergy.").allergens).toEqual(
      analyzeRestrictions("No tree nut tonight and a shellfish allergy.").allergens,
    );

    // Invariant 12 — No accidental clarification authorization
    for (const msg of [
      "No dairy today and a peanut allergy.",
      "No dairy at all and a severe peanut allergy.",
      "No dairy today and a kiwi allergy.",
      "I have no peanut allergy today.",
      "Does this contain milk?",
    ]) {
      expect(analyzeRestrictions(msg).clarification, msg).toBeNull();
    }
  });

  const SECTION_17_NEGATIVE_AND_MIXED: { group: string; input: string; allergens: string[]; unresolved: boolean }[] = [
    // Genuine allergy denials
    { group: "Genuine denial", input: "I have no peanut allergy.", allergens: [], unresolved: false },
    { group: "Genuine denial", input: "I have no dairy allergy.", allergens: [], unresolved: false },
    { group: "Genuine denial", input: "I don't have a dairy allergy.", allergens: [], unresolved: false },
    { group: "Genuine denial", input: "I do not have any food allergies.", allergens: [], unresolved: false },
    { group: "Genuine denial", input: "I'm not allergic to milk.", allergens: [], unresolved: false },
    { group: "Genuine denial", input: "I am not allergic to peanuts or dairy.", allergens: [], unresolved: false },
    { group: "Genuine denial", input: "I have no peanut allergy today.", allergens: [], unresolved: false },
    { group: "Genuine denial", input: "I have no kiwi allergy.", allergens: [], unresolved: false },

    // Ingredient questions
    { group: "Ingredient question", input: "Does this contain milk?", allergens: [], unresolved: false },
    { group: "Ingredient question", input: "Does this contain peanuts and dairy?", allergens: [], unresolved: false },
    { group: "Ingredient question", input: "Is there no dairy in this dish?", allergens: [], unresolved: false },
    { group: "Ingredient question", input: "Is this peanut free?", allergens: [], unresolved: false },
    { group: "Ingredient question", input: "Is this gluten free?", allergens: [], unresolved: false },
    { group: "Ingredient question", input: "Which dishes contain dairy?", allergens: [], unresolved: false },
    { group: "Ingredient question", input: "Can you tell me whether this contains peanuts?", allergens: [], unresolved: false },
    { group: "Ingredient question", input: "Can you tell me whether this is gluten free?", allergens: [], unresolved: false },

    // Ordinary food requests & soft preference contrast (Section 15.5)
    { group: "Food request", input: "I want a peanut butter sandwich.", allergens: [], unresolved: false },
    { group: "Food request", input: "I want a dairy dessert and a coffee.", allergens: [], unresolved: false },
    { group: "Food request", input: "Can I get peanut chutney with my idli?", allergens: [], unresolved: false },
    { group: "Food request", input: "Please show me dishes containing milk.", allergens: [], unresolved: false },
    { group: "Food request", input: "I would like a sandwich and a coffee.", allergens: [], unresolved: false },
    { group: "Food request", input: "I want a milkshake with my lunch.", allergens: [], unresolved: false },
    { group: "Soft preference", input: "I prefer less dairy if possible.", allergens: [], unresolved: false },
    { group: "Soft preference", input: "Go light on dairy if possible.", allergens: [], unresolved: false },

    // Mixed declarations (with and without ordinary qualifiers)
    { group: "Mixed declaration", input: "I have no dairy allergy and a peanut allergy.", allergens: ["peanut"], unresolved: false },
    { group: "Mixed declaration", input: "I have no peanut allergy and a dairy allergy.", allergens: ["dairy"], unresolved: false },
    { group: "Mixed declaration", input: "I'm not allergic to milk but avoid peanuts.", allergens: ["peanut"], unresolved: false },
    { group: "Mixed declaration", input: "I have a peanut allergy and no dairy allergy.", allergens: ["peanut"], unresolved: false },
    { group: "Mixed declaration", input: "I don't have a dairy allergy but I cannot eat peanuts.", allergens: ["peanut"], unresolved: false },
    { group: "Mixed declaration", input: "I have no dairy allergy today and a peanut allergy.", allergens: ["peanut"], unresolved: false },
    { group: "Mixed declaration", input: "I have no peanut allergy at all and a severe dairy allergy.", allergens: ["dairy"], unresolved: false },
    { group: "Mixed declaration", input: "No dairy today and no peanut allergy.", allergens: ["dairy"], unresolved: false },
  ];

  it.each(SECTION_17_NEGATIVE_AND_MIXED)("Section 17 [$group]: $input", (c) => {
    const r = analyzeRestrictions(c.input);
    expect(r.allergens).toEqual(c.allergens);
    expect(r.unresolvedAllergy).toBe(c.unresolved);
    expect(r.clarification).toBeNull();
    expect(parseAllergens(c.input)).toEqual(c.allergens);
    expect(parseUncertainAllergy(c.input)).toBe(c.unresolved);
    expect(parseDietRestrictions(c.input)).toEqual([]);
  });

  it("Section 26: deterministic, non-mutating, bounded execution on pathological conjunctions/negations/punctuation/long inputs", () => {
    const adversarial = [
      "No dairy " + "and ".repeat(40) + "a peanut allergy",
      "No   dairy   today" + ",,,".repeat(40) + "   and   a   peanut   allergy",
      "I have no dairy allergy, ".repeat(15) + "and a peanut allergy",
      "I am allergic to " + Array.from({ length: 20 }, () => "peanuts, dairy, soy").join(", "),
    ];
    for (const s of adversarial) {
      const copy = s.slice();
      const r1 = analyzeRestrictions(s);
      const r2 = analyzeRestrictions(s);
      expect(s).toBe(copy);
      expect(r1).toEqual(r2);
      expect(r1.allergens).toContain("peanut");
    }
  });
});
