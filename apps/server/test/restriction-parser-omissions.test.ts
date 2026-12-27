import { describe, expect, it } from "vitest";
import { analyzeRestrictions, parseAllergens, parseDietRestrictions, parseUncertainAllergy } from "../src/agent/understand.ts";
import { LABELLED_ALLERGENS, type Diet } from "../src/domain/rules.ts";

interface OmissionCase {
  transformation: string;
  input: string;
  expectedAllergens: string[];
  expectedUnresolved: boolean;
  expectedDiets: Diet[];
}

const LABELS: Record<string, { bare: string; article: string; obj: string }> = {
  peanut: { bare: "peanut", article: "a peanut", obj: "peanuts" },
  dairy: { bare: "dairy", article: "a dairy", obj: "dairy" },
  egg: { bare: "egg", article: "an egg", obj: "eggs" },
  gluten: { bare: "gluten", article: "a gluten", obj: "gluten" },
  soy: { bare: "soy", article: "a soy", obj: "soy" },
  tree_nut: { bare: "tree nut", article: "a tree nut", obj: "tree nuts" },
  shellfish: { bare: "shellfish", article: "a shellfish", obj: "shellfish" },
};

const PAIRS: [string, string][] = [];
for (const a of LABELLED_ALLERGENS) {
  for (const b of LABELLED_ALLERGENS) {
    if (a !== b) PAIRS.push([a, b]);
  }
}

function buildOmissionSuite(): {
  totalGenerated: number;
  uniqueCases: OmissionCase[];
  duplicatesExcluded: number;
  transformationCounts: Record<string, number>;
} {
  const raw: OmissionCase[] = [];
  const push = (c: OmissionCase) => raw.push(c);

  // Transformation 1 — Optional article removal (all 42 pairs x conjunction & comma = 84)
  for (const [a, b] of PAIRS) {
    push({
      transformation: "T01_optional_article_removal_and",
      input: `No ${LABELS[a].bare} and ${LABELS[b].bare} allergy`,
      expectedAllergens: [a, b].sort(),
      expectedUnresolved: false,
      expectedDiets: [],
    });
    push({
      transformation: "T01_optional_article_removal_comma",
      input: `No ${LABELS[a].bare}, ${LABELS[b].bare} allergy`,
      expectedAllergens: [a, b].sort(),
      expectedUnresolved: false,
      expectedDiets: [],
    });
  }

  // Transformation 2 — Repeated subject removal (all 42 pairs negated-first + positive-first + exclusion-first)
  for (const [a, b] of PAIRS) {
    push({
      transformation: "T02_repeated_subject_removal_neg_first",
      input: `I am not allergic to ${LABELS[a].obj} and have ${LABELS[b].article} allergy`,
      expectedAllergens: [b],
      expectedUnresolved: false,
      expectedDiets: [],
    });
  }
  for (const [a, b] of PAIRS.slice(0, 21)) {
    push({
      transformation: "T02_repeated_subject_removal_pos_first",
      input: `I am allergic to ${LABELS[a].obj} and have ${LABELS[b].article} allergy`,
      expectedAllergens: [a, b].sort(),
      expectedUnresolved: false,
      expectedDiets: [],
    });
    push({
      transformation: "T02_repeated_subject_removal_excl_first",
      input: `I cannot eat ${LABELS[a].obj} and have ${LABELS[b].article} allergy`,
      expectedAllergens: [a, b].sort(),
      expectedUnresolved: false,
      expectedDiets: [],
    });
    push({
      transformation: "T02_repeated_subject_removal_dont_eat",
      input: `I don't eat ${LABELS[a].bare} and have ${LABELS[b].article} allergy`,
      expectedAllergens: [a, b].sort(),
      expectedUnresolved: false,
      expectedDiets: [],
    });
    push({
      transformation: "T02_repeated_subject_removal_comma",
      input: `I'm not allergic to ${LABELS[a].obj}, have ${LABELS[b].article} allergy`,
      expectedAllergens: [b],
      expectedUnresolved: false,
      expectedDiets: [],
    });
  }
  for (const a of LABELLED_ALLERGENS) {
    push({
      transformation: "T02_repeated_subject_removal_diet",
      input: `I am vegetarian and have ${LABELS[a].article} allergy`,
      expectedAllergens: [a],
      expectedUnresolved: false,
      expectedDiets: ["veg"],
    });
    push({
      transformation: "T02_repeated_subject_removal_diet",
      input: `I follow a Jain diet and have ${LABELS[a].article} allergy`,
      expectedAllergens: [a],
      expectedUnresolved: false,
      expectedDiets: ["jain"],
    });
  }

  // Transformation 3 — Qualifier removal (base with qualifier vs bare abbreviated)
  for (const [a, b] of PAIRS.slice(0, 21)) {
    push({
      transformation: "T03_qualifier_present_no_article",
      input: `No ${LABELS[a].bare} today and ${LABELS[b].bare} allergy`,
      expectedAllergens: [a, b].sort(),
      expectedUnresolved: false,
      expectedDiets: [],
    });
  }

  // Transformation 4 — Polite framing removal (with polite vs bare)
  for (const [a, b] of PAIRS.slice(0, 21)) {
    push({
      transformation: "T04_polite_framing_comma",
      input: `Please no ${LABELS[a].bare}, ${LABELS[b].bare} allergy`,
      expectedAllergens: [a, b].sort(),
      expectedUnresolved: false,
      expectedDiets: [],
    });
    push({
      transformation: "T04_polite_framing_and",
      input: `Please no ${LABELS[a].bare} and ${LABELS[b].bare} allergy`,
      expectedAllergens: [a, b].sort(),
      expectedUnresolved: false,
      expectedDiets: [],
    });
  }

  // Transformation 5 — Conjunction and punctuation substitution
  for (const [a, b] of PAIRS.slice(0, 14)) {
    for (const tpl of [
      `No ${LABELS[a].bare} and ${LABELS[b].article} allergy.`,
      `No ${LABELS[a].bare}, and ${LABELS[b].article} allergy.`,
      `No ${LABELS[a].bare}, ${LABELS[b].article} allergy.`,
      `No ${LABELS[a].bare}. I have ${LABELS[b].article} allergy.`,
      `No ${LABELS[a].bare} ${LABELS[b].bare} allergy`,
    ]) {
      push({
        transformation: "T05_conjunction_punctuation_substitution",
        input: tpl,
        expectedAllergens: [a, b].sort(),
        expectedUnresolved: false,
        expectedDiets: [],
      });
    }
  }

  // Transformation 6 — Severity modifier removal
  for (const [a, b] of PAIRS.slice(0, 14)) {
    push({
      transformation: "T06_severity_modifier_no_article",
      input: `No ${LABELS[a].bare} and severe ${LABELS[b].bare} allergy`,
      expectedAllergens: [a, b].sort(),
      expectedUnresolved: false,
      expectedDiets: [],
    });
    push({
      transformation: "T06_severity_modifier_with_article",
      input: `No ${LABELS[a].bare} and a severe ${LABELS[b].bare} allergy`,
      expectedAllergens: [a, b].sort(),
      expectedUnresolved: false,
      expectedDiets: [],
    });
  }

  // Transformation 7 — Shared allergy keyword
  for (const [a, b] of PAIRS.slice(0, 14)) {
    push({
      transformation: "T07_shared_allergy_keyword_split",
      input: `I have ${LABELS[a].article} allergy and ${LABELS[b].article} allergy.`,
      expectedAllergens: [a, b].sort(),
      expectedUnresolved: false,
      expectedDiets: [],
    });
    push({
      transformation: "T07_shared_allergy_keyword_merged",
      input: `I have ${LABELS[a].article} and ${LABELS[b].article} allergy.`,
      expectedAllergens: [a, b].sort(),
      expectedUnresolved: false,
      expectedDiets: [],
    });
  }

  // Transformation 8 — Repeated allergy predicate removal
  for (const [a, b] of PAIRS.slice(0, 14)) {
    push({
      transformation: "T08_repeated_predicate_full",
      input: `I am allergic to ${LABELS[a].obj} and I am allergic to ${LABELS[b].obj}.`,
      expectedAllergens: [a, b].sort(),
      expectedUnresolved: false,
      expectedDiets: [],
    });
    push({
      transformation: "T08_repeated_predicate_merged",
      input: `I am allergic to ${LABELS[a].obj} and ${LABELS[b].obj}.`,
      expectedAllergens: [a, b].sort(),
      expectedUnresolved: false,
      expectedDiets: [],
    });
  }

  // Transformation 9 — Unsupported allergy substitution (abbreviated & shared subject)
  for (const a of LABELLED_ALLERGENS) {
    push({
      transformation: "T09_unsupported_abbreviated_and",
      input: `No ${LABELS[a].bare} and kiwi allergy.`,
      expectedAllergens: [a],
      expectedUnresolved: true,
      expectedDiets: [],
    });
    push({
      transformation: "T09_unsupported_abbreviated_comma",
      input: `No ${LABELS[a].bare}, kiwi allergy.`,
      expectedAllergens: [a],
      expectedUnresolved: true,
      expectedDiets: [],
    });
    push({
      transformation: "T09_unsupported_shared_subject",
      input: `I am not allergic to ${LABELS[a].obj} and have a kiwi allergy.`,
      expectedAllergens: [],
      expectedUnresolved: true,
      expectedDiets: [],
    });
  }

  // Transformation 10 — Instruction order reversal
  for (const [a, b] of PAIRS.slice(0, 14)) {
    push({
      transformation: "T10_order_reversal_allergy_first",
      input: `I have ${LABELS[b].article} allergy and no ${LABELS[a].bare}.`,
      expectedAllergens: [a, b].sort(),
      expectedUnresolved: false,
      expectedDiets: [],
    });
  }

  const seen = new Set<string>();
  const uniqueCases: OmissionCase[] = [];
  const transformationCounts: Record<string, number> = {};
  let duplicatesExcluded = 0;

  for (const c of raw) {
    if (seen.has(c.input)) {
      duplicatesExcluded++;
      continue;
    }
    seen.add(c.input);
    uniqueCases.push(c);
    transformationCounts[c.transformation] = (transformationCounts[c.transformation] ?? 0) + 1;
  }

  return {
    totalGenerated: raw.length,
    uniqueCases,
    duplicatesExcluded,
    transformationCounts,
  };
}

describe("P0-02 Pass 7 Sections 12, 13 & 15: Abbreviated 84-case matrix, 10 omission transformations & negative/positive controls", () => {
  it("Section 12: 84-case abbreviated declaration matrix (42 conjunction + 42 comma) achieves full positive recognition with 0 silent losses", () => {
    let conjFull = 0, conjUnresolved = 0, commaFull = 0, commaUnresolved = 0;
    const silentLosses: string[] = [];
    const unexpectedExtra: string[] = [];

    for (const [a, b] of PAIRS) {
      const expected = [a, b].sort();
      const conjInput = `No ${LABELS[a].bare} and ${LABELS[b].bare} allergy`;
      const rConj = analyzeRestrictions(conjInput);
      if (rConj.allergens.join(",") === expected.join(",") && !rConj.unresolvedAllergy) {
        conjFull++;
      } else if (rConj.unresolvedAllergy) {
        conjUnresolved++;
      } else {
        silentLosses.push(conjInput);
      }
      if (rConj.allergens.some((x) => !expected.includes(x))) unexpectedExtra.push(conjInput);

      const commaInput = `No ${LABELS[a].bare}, ${LABELS[b].bare} allergy`;
      const rComma = analyzeRestrictions(commaInput);
      if (rComma.allergens.join(",") === expected.join(",") && !rComma.unresolvedAllergy) {
        commaFull++;
      } else if (rComma.unresolvedAllergy) {
        commaUnresolved++;
      } else {
        silentLosses.push(commaInput);
      }
      if (rComma.allergens.some((x) => !expected.includes(x))) unexpectedExtra.push(commaInput);
    }

    console.log(
      "ABBREVIATED_84_STATS",
      JSON.stringify({ conjFull, conjUnresolved, commaFull, commaUnresolved, silentLosses: silentLosses.length, unexpectedExtra: unexpectedExtra.length }),
    );
    expect(silentLosses).toEqual([]);
    expect(unexpectedExtra).toEqual([]);
    expect(conjFull).toBe(42);
    expect(commaFull).toBe(42);
    expect(conjUnresolved + commaUnresolved).toBe(0);
  });

  it("Section 13: all 10 deterministic omission-based transformations preserve restrictions with zero failures", () => {
    const t0 = performance.now();
    const { totalGenerated, uniqueCases, duplicatesExcluded, transformationCounts } = buildOmissionSuite();
    const failures: string[] = [];
    for (const c of uniqueCases) {
      const r = analyzeRestrictions(c.input);
      if (
        r.allergens.join(",") !== c.expectedAllergens.join(",") ||
        r.unresolvedAllergy !== c.expectedUnresolved ||
        r.diets.join(",") !== c.expectedDiets.join(",") ||
        r.clarification !== null
      ) {
        failures.push(`[${c.transformation}] "${c.input}" -> got ${JSON.stringify(r)} expected ${JSON.stringify(c)}`);
      }
    }
    const elapsedMs = Math.round(performance.now() - t0);
    console.log(
      "OMISSION_SUITE_STATS",
      JSON.stringify({ totalGenerated, uniqueCount: uniqueCases.length, duplicatesExcluded, transformationCounts, failures: failures.length, elapsedMs }),
    );
    expect(failures).toEqual([]);
  });

  const SECTION_10_AND_15_CONTROLS: { group: string; input: string; allergens: string[]; unresolved: boolean; diets: Diet[] }[] = [
    // Section 10 shared-subject declarations
    { group: "Shared subject", input: "I am not allergic to milk and have a peanut allergy", allergens: ["peanut"], unresolved: false, diets: [] },
    { group: "Shared subject", input: "I'm not allergic to dairy and have an egg allergy", allergens: ["egg"], unresolved: false, diets: [] },
    { group: "Shared subject", input: "I am not allergic to peanuts and have a dairy allergy", allergens: ["dairy"], unresolved: false, diets: [] },
    { group: "Shared subject", input: "I am allergic to milk and have a peanut allergy", allergens: ["dairy", "peanut"], unresolved: false, diets: [] },
    { group: "Shared subject", input: "I have a dairy allergy and have a peanut allergy", allergens: ["dairy", "peanut"], unresolved: false, diets: [] },
    { group: "Shared subject", input: "I cannot eat eggs and have a dairy allergy", allergens: ["dairy", "egg"], unresolved: false, diets: [] },
    { group: "Shared subject", input: "I don't eat dairy and have a peanut allergy", allergens: ["dairy", "peanut"], unresolved: false, diets: [] },
    { group: "Shared subject", input: "I am vegetarian and have a peanut allergy", allergens: ["peanut"], unresolved: false, diets: ["veg"] },
    { group: "Shared subject", input: "I follow a Jain diet and have a dairy allergy", allergens: ["dairy"], unresolved: false, diets: ["jain"] },
    { group: "Shared subject", input: "I am not allergic to milk and have a kiwi allergy", allergens: [], unresolved: true, diets: [] },

    // Section 9 & 15 genuine allergy denials
    { group: "Genuine denial", input: "I have no peanut allergy.", allergens: [], unresolved: false, diets: [] },
    { group: "Genuine denial", input: "I have no dairy allergy.", allergens: [], unresolved: false, diets: [] },
    { group: "Genuine denial", input: "I have no peanut or dairy allergies.", allergens: [], unresolved: false, diets: [] },
    { group: "Genuine denial", input: "I have no dairy and peanut allergies.", allergens: [], unresolved: false, diets: [] },
    { group: "Genuine denial", input: "I don't have a peanut allergy.", allergens: [], unresolved: false, diets: [] },
    { group: "Genuine denial", input: "I don't have any food allergies.", allergens: [], unresolved: false, diets: [] },
    { group: "Genuine denial", input: "I'm not allergic to milk.", allergens: [], unresolved: false, diets: [] },
    { group: "Genuine denial", input: "I'm not allergic to dairy or peanuts.", allergens: [], unresolved: false, diets: [] },
    { group: "Genuine denial", input: "I am not allergic to milk and do not have a peanut allergy.", allergens: [], unresolved: false, diets: [] },
    { group: "Genuine denial", input: "I don't have a milk allergy or a peanut allergy.", allergens: [], unresolved: false, diets: [] },

    // Section 9 & 15 explicit exclusions & mixed declarations
    { group: "Exclusion", input: "No peanuts.", allergens: ["peanut"], unresolved: false, diets: [] },
    { group: "Exclusion", input: "No dairy.", allergens: ["dairy"], unresolved: false, diets: [] },
    { group: "Exclusion", input: "No dairy and peanuts.", allergens: ["dairy", "peanut"], unresolved: false, diets: [] },
    { group: "Exclusion", input: "No dairy and no peanuts.", allergens: ["dairy", "peanut"], unresolved: false, diets: [] },
    { group: "Exclusion", input: "Please no dairy.", allergens: ["dairy"], unresolved: false, diets: [] },
    { group: "Exclusion", input: "Without peanuts.", allergens: ["peanut"], unresolved: false, diets: [] },
    { group: "Exclusion", input: "Avoid peanuts today.", allergens: ["peanut"], unresolved: false, diets: [] },
    { group: "Exclusion", input: "I cannot eat peanuts.", allergens: ["peanut"], unresolved: false, diets: [] },
    { group: "Exclusion", input: "I don't eat dairy.", allergens: ["dairy"], unresolved: false, diets: [] },
    { group: "Mixed", input: "No dairy and no peanut allergy.", allergens: ["dairy"], unresolved: false, diets: [] },
    { group: "Mixed", input: "I have no dairy allergy and a peanut allergy.", allergens: ["peanut"], unresolved: false, diets: [] },
    { group: "Mixed", input: "I have a peanut allergy and no dairy allergy.", allergens: ["peanut"], unresolved: false, diets: [] },
    { group: "Mixed", input: "No dairy and I have a peanut allergy.", allergens: ["dairy", "peanut"], unresolved: false, diets: [] },
    { group: "Mixed", input: "No dairy today and a severe peanut allergy.", allergens: ["dairy", "peanut"], unresolved: false, diets: [] },

    // Section 15 ingredient questions & ordinary food requests
    { group: "Question", input: "Does this contain peanuts?", allergens: [], unresolved: false, diets: [] },
    { group: "Question", input: "Is this dairy free?", allergens: [], unresolved: false, diets: [] },
    { group: "Question", input: "Does this contain dairy and peanuts?", allergens: [], unresolved: false, diets: [] },
    { group: "Question", input: "Which dishes contain milk?", allergens: [], unresolved: false, diets: [] },
    { group: "Question", input: "Is there no dairy in this dish?", allergens: [], unresolved: false, diets: [] },
    { group: "Question", input: "Can you tell me whether this contains peanuts?", allergens: [], unresolved: false, diets: [] },
    { group: "Food request", input: "I want a peanut butter sandwich.", allergens: [], unresolved: false, diets: [] },
    { group: "Food request", input: "I want a sandwich and a coffee.", allergens: [], unresolved: false, diets: [] },
    { group: "Food request", input: "I would like to order idli and have a coffee.", allergens: [], unresolved: false, diets: [] },
    { group: "Food request", input: "Can I get peanut chutney with my idli?", allergens: [], unresolved: false, diets: [] },
    { group: "Food request", input: "I want a dairy dessert.", allergens: [], unresolved: false, diets: [] },
  ];

  it.each(SECTION_10_AND_15_CONTROLS)("Section 10/15 [$group]: $input", (c) => {
    const r = analyzeRestrictions(c.input);
    expect(r.allergens).toEqual(c.allergens);
    expect(r.unresolvedAllergy).toBe(c.unresolved);
    expect(r.diets).toEqual(c.diets);
    expect(r.clarification).toBeNull();
    expect(parseAllergens(c.input)).toEqual(c.allergens);
    expect(parseUncertainAllergy(c.input)).toBe(c.unresolved);
    expect(parseDietRestrictions(c.input)).toEqual(c.diets);
  });
});
