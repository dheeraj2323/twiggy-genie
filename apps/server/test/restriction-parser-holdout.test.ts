import { describe, expect, it } from "vitest";
import { analyzeRestrictions } from "../src/agent/understand.ts";
import { type Diet } from "../src/domain/rules.ts";

/**
 * Independent holdout test suite authored BEFORE Pass 7 production edits (Section 14).
 * Uses a deterministic PRNG (seed = 20261226) and grammatical templates distinct from the
 * supplied failure sentences to verify generalization rather than overfitting.
 */

interface HoldoutCase {
  templateId: string;
  input: string;
  expectedAllergens: string[];
  expectedUnresolved: boolean;
  expectedDiets: Diet[];
  /** When true, either full expectedAllergens recognition OR conservative unresolvedAllergy is acceptable. */
  allowUnresolvedFallback?: boolean;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALLERGEN_MAP: Record<string, { bare: string; article: string; obj: string }> = {
  egg: { bare: "egg", article: "an egg", obj: "eggs" },
  gluten: { bare: "gluten", article: "a gluten", obj: "gluten" },
  soy: { bare: "soy", article: "a soy", obj: "soy" },
  tree_nut: { bare: "tree nut", article: "a tree nut", obj: "tree nuts" },
  shellfish: { bare: "shellfish", article: "a shellfish", obj: "shellfish" },
  dairy: { bare: "dairy", article: "a dairy", obj: "dairy" },
  peanut: { bare: "peanut", article: "a peanut", obj: "peanuts" },
};

const KEYS = Object.keys(ALLERGEN_MAP);

function buildHoldoutCases(): { cases: HoldoutCase[]; templateCount: number } {
  const rng = mulberry32(20261226);
  const pickDistinctPair = (): [string, string] => {
    const i = Math.floor(rng() * KEYS.length);
    let j = Math.floor(rng() * (KEYS.length - 1));
    if (j >= i) j++;
    return [KEYS[i], KEYS[j]];
  };
  const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)];

  const cases: HoldoutCase[] = [];
  const quals = ["tonight", "for breakfast", "this evening", "before my meeting", "in my dinner", "at work"] as const;
  const sevs = ["severe", "mild", "serious"] as const;

  // T01: Abbreviated polite + exclusion verb + comma + omitted article
  for (let i = 0; i < 12; i++) {
    const [a, b] = pickDistinctPair();
    const verb = pick(["Avoid", "Without", "Exclude", "Leave out", "Please avoid", "Please no"]);
    cases.push({
      templateId: "H01_verb_comma_no_article",
      input: `${verb} ${ALLERGEN_MAP[a].bare}, ${ALLERGEN_MAP[b].bare} allergy`,
      expectedAllergens: [a, b].sort(),
      expectedUnresolved: false,
      expectedDiets: [],
    });
  }

  // T02: Abbreviated qualifier + comma + omitted article
  for (let i = 0; i < 12; i++) {
    const [a, b] = pickDistinctPair();
    const q = pick(quals);
    cases.push({
      templateId: "H02_qual_comma_no_article",
      input: `No ${ALLERGEN_MAP[a].bare} ${q}, ${ALLERGEN_MAP[b].bare} allergy`,
      expectedAllergens: [a, b].sort(),
      expectedUnresolved: false,
      expectedDiets: [],
    });
  }

  // T03: Abbreviated qualifier + conjunction + severity + omitted article
  for (let i = 0; i < 12; i++) {
    const [a, b] = pickDistinctPair();
    const q = pick(quals);
    const sev = pick(sevs);
    cases.push({
      templateId: "H03_qual_and_sev_no_article",
      input: `No ${ALLERGEN_MAP[a].bare} ${q} and ${sev} ${ALLERGEN_MAP[b].bare} allergy`,
      expectedAllergens: [a, b].sort(),
      expectedUnresolved: false,
      expectedDiets: [],
    });
  }

  // T04: Shared subject after post-trigger denial ("I'm not allergic to X and have ...")
  for (let i = 0; i < 12; i++) {
    const [a, b] = pickDistinctPair();
    const sev = i % 2 === 0 ? `${pick(sevs)} ` : "";
    const art = sev ? "a " : `${ALLERGEN_MAP[b].article.split(" ")[0]} `;
    cases.push({
      templateId: "H04_neg_post_and_have",
      input: `I'm not allergic to ${ALLERGEN_MAP[a].obj} and have ${art}${sev}${ALLERGEN_MAP[b].bare} allergy`,
      expectedAllergens: [b],
      expectedUnresolved: false,
      expectedDiets: [],
    });
  }

  // T05: Shared subject after post-trigger denial with "and am allergic to"
  for (let i = 0; i < 10; i++) {
    const [a, b] = pickDistinctPair();
    cases.push({
      templateId: "H05_neg_post_and_am_allergic",
      input: `I am not allergic to ${ALLERGEN_MAP[a].obj} and am allergic to ${ALLERGEN_MAP[b].obj}`,
      expectedAllergens: [b],
      expectedUnresolved: false,
      expectedDiets: [],
    });
  }

  // T06: Shared subject after post-trigger denial with "and cannot eat / don't eat"
  for (let i = 0; i < 10; i++) {
    const [a, b] = pickDistinctPair();
    const excl = i % 2 === 0 ? "cannot eat" : "don't eat";
    cases.push({
      templateId: "H06_neg_post_and_cannot_eat",
      input: `I'm not allergic to ${ALLERGEN_MAP[a].obj} and ${excl} ${ALLERGEN_MAP[b].obj}`,
      expectedAllergens: [b],
      expectedUnresolved: false,
      expectedDiets: [],
    });
  }

  // T07: Shared subject after pre-trigger denial ("I have no X allergy and have a Y allergy")
  for (let i = 0; i < 10; i++) {
    const [a, b] = pickDistinctPair();
    cases.push({
      templateId: "H07_neg_pre_and_have",
      input: `I have no ${ALLERGEN_MAP[a].bare} allergy and have ${ALLERGEN_MAP[b].article} allergy`,
      expectedAllergens: [b],
      expectedUnresolved: false,
      expectedDiets: [],
    });
  }

  // T08: Shared subject after diet declaration ("I am vegetarian / follow a Jain diet and have ...")
  for (let i = 0; i < 10; i++) {
    const [a] = pickDistinctPair();
    const isJain = i % 2 === 1;
    cases.push({
      templateId: "H08_diet_and_have_allergy",
      input: isJain
        ? `I follow a Jain diet and have ${ALLERGEN_MAP[a].article} allergy`
        : `I am vegetarian and have ${ALLERGEN_MAP[a].article} allergy`,
      expectedAllergens: [a],
      expectedUnresolved: false,
      expectedDiets: [isJain ? "jain" : "veg"],
    });
  }

  // T09: Shared subject positive + positive ("I am allergic to X and have a Y allergy" / "I cannot eat X and have a Y allergy")
  for (let i = 0; i < 10; i++) {
    const [a, b] = pickDistinctPair();
    const lead = i % 2 === 0 ? `I am allergic to ${ALLERGEN_MAP[a].obj}` : `I cannot eat ${ALLERGEN_MAP[a].obj}`;
    cases.push({
      templateId: "H09_pos_and_have_allergy",
      input: `${lead} and have ${ALLERGEN_MAP[b].article} allergy`,
      expectedAllergens: [a, b].sort(),
      expectedUnresolved: false,
      expectedDiets: [],
    });
  }

  // T10: Exclusion + second explicit negated allergy ("No X and no Y allergy")
  for (let i = 0; i < 10; i++) {
    const [a, b] = pickDistinctPair();
    cases.push({
      templateId: "H10_excl_and_no_allergy",
      input: `No ${ALLERGEN_MAP[a].bare} and no ${ALLERGEN_MAP[b].bare} allergy`,
      expectedAllergens: [a],
      expectedUnresolved: false,
      expectedDiets: [],
    });
  }

  // T11: Unsupported unknown allergy with omitted article & shared subject
  const holdoutUnknown: HoldoutCase[] = [
    { templateId: "H11_unknown_abbreviated", input: "No soy, kiwi allergy", expectedAllergens: ["soy"], expectedUnresolved: true, expectedDiets: [] },
    { templateId: "H11_unknown_abbreviated", input: "No egg and kiwi allergy", expectedAllergens: ["egg"], expectedUnresolved: true, expectedDiets: [] },
    { templateId: "H11_unknown_abbreviated", input: "Please no gluten, kiwi allergy", expectedAllergens: ["gluten"], expectedUnresolved: true, expectedDiets: [] },
    { templateId: "H11_unknown_abbreviated", input: "I am not allergic to shellfish and have a kiwi allergy", expectedAllergens: [], expectedUnresolved: true, expectedDiets: [] },
    { templateId: "H11_unknown_abbreviated", input: "I'm not allergic to egg and have kiwi allergy", expectedAllergens: [], expectedUnresolved: true, expectedDiets: [] },
    { templateId: "H11_unknown_abbreviated", input: "No wheat tonight, kiwi allergy", expectedAllergens: ["gluten"], expectedUnresolved: true, expectedDiets: [] },
    { templateId: "H11_unknown_abbreviated", input: "No soy and sesame allergy", expectedAllergens: ["sesame", "soy"], expectedUnresolved: false, expectedDiets: [] },
    { templateId: "H11_unknown_abbreviated", input: "No egg, mustard allergy", expectedAllergens: ["egg", "mustard"], expectedUnresolved: false, expectedDiets: [] },
  ];
  cases.push(...holdoutUnknown);

  // T12: Genuine coordinated & shared-subject denials (MUST NOT add restrictions)
  const holdoutDenials: HoldoutCase[] = [
    { templateId: "H12_genuine_denial", input: "I have no egg or soy allergies", expectedAllergens: [], expectedUnresolved: false, expectedDiets: [] },
    { templateId: "H12_genuine_denial", input: "I have no gluten and shellfish allergies", expectedAllergens: [], expectedUnresolved: false, expectedDiets: [] },
    { templateId: "H12_genuine_denial", input: "I am not allergic to egg and do not have a soy allergy", expectedAllergens: [], expectedUnresolved: false, expectedDiets: [] },
    { templateId: "H12_genuine_denial", input: "I'm not allergic to gluten and don't have a tree nut allergy", expectedAllergens: [], expectedUnresolved: false, expectedDiets: [] },
    { templateId: "H12_genuine_denial", input: "I don't have a soy allergy or an egg allergy", expectedAllergens: [], expectedUnresolved: false, expectedDiets: [] },
    { templateId: "H12_genuine_denial", input: "No gluten or shellfish allergy", expectedAllergens: [], expectedUnresolved: false, expectedDiets: [] },
    { templateId: "H12_genuine_denial", input: "I have no tree nut allergy tonight", expectedAllergens: [], expectedUnresolved: false, expectedDiets: [] },
  ];
  cases.push(...holdoutDenials);

  // T13: Ordinary ingredient questions with "and have" / "no" (MUST NOT add restrictions)
  const holdoutQuestions: HoldoutCase[] = [
    { templateId: "H13_ingredient_question", input: "Does this contain soy and have gluten?", expectedAllergens: [], expectedUnresolved: false, expectedDiets: [] },
    { templateId: "H13_ingredient_question", input: "Does this dish contain egg and have shellfish?", expectedAllergens: [], expectedUnresolved: false, expectedDiets: [] },
    { templateId: "H13_ingredient_question", input: "Is there no egg in this curry?", expectedAllergens: [], expectedUnresolved: false, expectedDiets: [] },
    { templateId: "H13_ingredient_question", input: "Can you tell me whether this has tree nuts?", expectedAllergens: [], expectedUnresolved: false, expectedDiets: [] },
    { templateId: "H13_ingredient_question", input: "Is this soy free?", expectedAllergens: [], expectedUnresolved: false, expectedDiets: [] },
  ];
  cases.push(...holdoutQuestions);

  // T14: Ordinary ordering requests with "and have" (MUST NOT add restrictions)
  const holdoutRequests: HoldoutCase[] = [
    { templateId: "H14_food_request", input: "I would like to order idli and have a coffee", expectedAllergens: [], expectedUnresolved: false, expectedDiets: [] },
    { templateId: "H14_food_request", input: "I want masala dosa and have a lassi", expectedAllergens: [], expectedUnresolved: false, expectedDiets: [] },
    { templateId: "H14_food_request", input: "Can I get paneer tikka and have a mango milkshake?", expectedAllergens: [], expectedUnresolved: false, expectedDiets: [] },
    { templateId: "H14_food_request", input: "I want egg fried rice and soy sauce", expectedAllergens: [], expectedUnresolved: false, expectedDiets: [] },
    { templateId: "H14_food_request", input: "Show me prawn curry and almond kheer", expectedAllergens: [], expectedUnresolved: false, expectedDiets: [] },
  ];
  cases.push(...holdoutRequests);

  // T15: Spoken unpunctuated & alias variations
  const holdoutSpoken: HoldoutCase[] = [
    { templateId: "H15_spoken_aliases", input: "no milk and groundnut allergy", expectedAllergens: ["dairy", "peanut"], expectedUnresolved: false, expectedDiets: [] },
    { templateId: "H15_spoken_aliases", input: "no wheat, soya allergy", expectedAllergens: ["gluten", "soy"], expectedUnresolved: false, expectedDiets: [] },
    { templateId: "H15_spoken_aliases", input: "no dairy peanut allergy", expectedAllergens: ["dairy", "peanut"], expectedUnresolved: false, expectedDiets: [] },
    { templateId: "H15_spoken_aliases", input: "i am not allergic to milk and am vegetarian", expectedAllergens: [], expectedUnresolved: false, expectedDiets: ["veg"] },
    { templateId: "H15_spoken_aliases", input: "i'm not allergic to wheat and have a prawn allergy", expectedAllergens: ["shellfish"], expectedUnresolved: false, expectedDiets: [] },
  ];
  cases.push(...holdoutSpoken);

  const uniqueTemplates = new Set(cases.map((c) => c.templateId)).size;
  return { cases, templateCount: uniqueTemplates };
}

describe("P0-02 Pass 7 Section 14: Independent deterministic holdout suite (15 templates, seed 20261226)", () => {
  const { cases, templateCount } = buildHoldoutCases();

  it(`verifies all ${cases.length} independent holdout cases across ${templateCount} distinct grammatical templates`, () => {
    const failures: string[] = [];
    for (const c of cases) {
      const r = analyzeRestrictions(c.input);
      const exactMatch =
        r.allergens.join(",") === c.expectedAllergens.join(",") &&
        r.unresolvedAllergy === c.expectedUnresolved &&
        r.diets.join(",") === c.expectedDiets.join(",");
      const fallbackOk = Boolean(c.allowUnresolvedFallback && r.unresolvedAllergy);
      if (!exactMatch && !fallbackOk) {
        failures.push(
          `[${c.templateId}] "${c.input}" -> got ${JSON.stringify(r)} expected allergens=${JSON.stringify(c.expectedAllergens)} unresolved=${c.expectedUnresolved} diets=${JSON.stringify(c.expectedDiets)}`,
        );
      }
    }
    console.log("HOLDOUT_STATS", JSON.stringify({ templateCount, totalCases: cases.length, failures: failures.length }));
    expect(failures).toEqual([]);
  });
});
