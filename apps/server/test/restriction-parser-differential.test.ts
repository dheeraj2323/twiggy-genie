import { describe, expect, it } from "vitest";
import { analyzeRestrictions, parseAllergens, parseDietRestrictions, parseUncertainAllergy } from "../src/agent/understand.ts";
import { LABELLED_ALLERGENS, type Diet } from "../src/domain/rules.ts";

interface RestrictionRegressionCase {
  input: string;
  expectedAllergens: string[];
  expectedDiets: Diet[];
  expectedUnresolved: boolean;
  expectedClarification?: boolean;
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

const BARE_LABELS: Record<string, string> = {
  peanut: "peanut",
  dairy: "dairy",
  egg: "egg",
  gluten: "gluten",
  soy: "soy",
  tree_nut: "tree nut",
  shellfish: "shellfish",
};

describe("P0-02 Pass 4: self-contained differential oracle, grammatical Matrices A-J & semantic invariants", () => {
  it("Section 12: all 42 ordered two-allergen pairs with repeated articles preserve both canonical allergens", () => {
    let checked = 0;
    for (const [firstKey, firstText] of Object.entries(LABELS)) {
      for (const [secondKey, secondText] of Object.entries(LABELS)) {
        if (firstKey === secondKey) continue;
        checked++;
        const input = `I have ${firstText} and ${secondText} allergy`;
        const res = analyzeRestrictions(input);
        expect(res.allergens, input).toEqual([firstKey, secondKey].sort());
        expect(res.unresolvedAllergy, input).toBe(false);
        expect(res.diets, input).toEqual([]);
        expect(res.clarification, input).toBeNull();
      }
    }
    expect(checked).toBe(42);
  });

  const ORACLE_CASES: RestrictionRegressionCase[] = [
    // Matrix A — Repeated articles
    { category: "Matrix A", input: "I have a peanut and a dairy allergy.", expectedAllergens: ["dairy", "peanut"], expectedDiets: [], expectedUnresolved: false, expectedClarification: false },
    { category: "Matrix A", input: "I have a dairy and a peanut allergy.", expectedAllergens: ["dairy", "peanut"], expectedDiets: [], expectedUnresolved: false, expectedClarification: false },
    { category: "Matrix A", input: "I have a peanut and an egg allergy.", expectedAllergens: ["egg", "peanut"], expectedDiets: [], expectedUnresolved: false, expectedClarification: false },
    { category: "Matrix A", input: "I have an egg and a peanut allergy.", expectedAllergens: ["egg", "peanut"], expectedDiets: [], expectedUnresolved: false, expectedClarification: false },
    { category: "Matrix A", input: "I have a dairy and a soy allergy.", expectedAllergens: ["dairy", "soy"], expectedDiets: [], expectedUnresolved: false, expectedClarification: false },
    { category: "Matrix A", input: "I have a tree nut and a peanut allergy.", expectedAllergens: ["peanut", "tree_nut"], expectedDiets: [], expectedUnresolved: false, expectedClarification: false },
    { category: "Matrix A", input: "I have a shellfish and an egg allergy.", expectedAllergens: ["egg", "shellfish"], expectedDiets: [], expectedUnresolved: false, expectedClarification: false },

    // Matrix B — Shared allergy & intolerance keywords
    { category: "Matrix B", input: "I have peanut and dairy allergies.", expectedAllergens: ["dairy", "peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix B", input: "I have a peanut and dairy allergy.", expectedAllergens: ["dairy", "peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix B", input: "I have peanut and a dairy allergy.", expectedAllergens: ["dairy", "peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix B", input: "I have a peanut and a dairy intolerance.", expectedAllergens: ["dairy", "peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix B", input: "I have a milk and an egg intolerance.", expectedAllergens: ["dairy", "egg"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix B", input: "I have peanut, dairy and soy allergies.", expectedAllergens: ["dairy", "peanut", "soy"], expectedDiets: [], expectedUnresolved: false },

    // Matrix C — Severity modifiers
    { category: "Matrix C", input: "I have a severe peanut and a dairy allergy.", expectedAllergens: ["dairy", "peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix C", input: "I have a peanut and a severe dairy allergy.", expectedAllergens: ["dairy", "peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix C", input: "I have a severe peanut and a severe dairy allergy.", expectedAllergens: ["dairy", "peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix C", input: "I have a mild egg and a serious peanut allergy.", expectedAllergens: ["egg", "peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix C", input: "I have a severe milk and a mild egg intolerance.", expectedAllergens: ["dairy", "egg"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix C", input: "I have a life-threatening peanut and a dairy allergy.", expectedAllergens: ["dairy", "peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix C", input: "I have a severe peanut allergy.", expectedAllergens: ["peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix C", input: "I am severely allergic to peanuts.", expectedAllergens: ["peanut"], expectedDiets: [], expectedUnresolved: false },

    // Matrix D — Three or more allergens & permutations
    { category: "Matrix D", input: "I have a peanut, a dairy and an egg allergy.", expectedAllergens: ["dairy", "egg", "peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix D", input: "I have an egg, a peanut and a dairy allergy.", expectedAllergens: ["dairy", "egg", "peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix D", input: "I have a peanut, a dairy, and a soy allergy.", expectedAllergens: ["dairy", "peanut", "soy"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix D", input: "I have peanut, dairy and egg allergies.", expectedAllergens: ["dairy", "egg", "peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix D", input: "I have a severe peanut, a dairy and a mild egg allergy.", expectedAllergens: ["dairy", "egg", "peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix D", input: "I am allergic to peanuts, dairy and soy.", expectedAllergens: ["dairy", "peanut", "soy"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix D", input: "I am allergic to peanuts and to dairy and to eggs.", expectedAllergens: ["dairy", "egg", "peanut"], expectedDiets: [], expectedUnresolved: false },

    // Matrix E — Unknown allergens (first, middle, final)
    { category: "Matrix E", input: "I have a kiwi and a dairy allergy.", expectedAllergens: ["dairy"], expectedDiets: [], expectedUnresolved: true },
    { category: "Matrix E", input: "I have a dairy and a kiwi allergy.", expectedAllergens: ["dairy"], expectedDiets: [], expectedUnresolved: true },
    { category: "Matrix E", input: "I have a kiwi, a dairy and a peanut allergy.", expectedAllergens: ["dairy", "peanut"], expectedDiets: [], expectedUnresolved: true },
    { category: "Matrix E", input: "I have a peanut, a kiwi and a dairy allergy.", expectedAllergens: ["dairy", "peanut"], expectedDiets: [], expectedUnresolved: true },
    { category: "Matrix E", input: "I have a peanut and a severe kiwi allergy.", expectedAllergens: ["peanut"], expectedDiets: [], expectedUnresolved: true },
    { category: "Matrix E", input: "I have a severe kiwi and a peanut allergy.", expectedAllergens: ["peanut"], expectedDiets: [], expectedUnresolved: true },
    { category: "Matrix E", input: "I have a kiwi allergy.", expectedAllergens: [], expectedDiets: [], expectedUnresolved: true },
    { category: "Matrix E", input: "I am allergic to kiwi and peanuts.", expectedAllergens: ["peanut"], expectedDiets: [], expectedUnresolved: true },

    // Matrix F — Recognized aliases
    { category: "Matrix F", input: "I have a milk and a groundnut allergy.", expectedAllergens: ["dairy", "peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix F", input: "I have a wheat and a milk allergy.", expectedAllergens: ["dairy", "gluten"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix F", input: "I have an almond and a peanut allergy.", expectedAllergens: ["peanut", "tree_nut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix F", input: "I have a cashew and a dairy allergy.", expectedAllergens: ["dairy", "tree_nut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix F", input: "I have a soya and an egg allergy.", expectedAllergens: ["egg", "soy"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix F", input: "I have a prawn and a peanut allergy.", expectedAllergens: ["peanut", "shellfish"], expectedDiets: [], expectedUnresolved: false },

    // Matrix G — Duplicate allergens
    { category: "Matrix G", input: "I have a peanut and a peanut allergy.", expectedAllergens: ["peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix G", input: "I have a milk and a dairy allergy.", expectedAllergens: ["dairy"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix G", input: "I have a peanut and a groundnut allergy.", expectedAllergens: ["peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix G", input: "I have a cashew and an almond allergy.", expectedAllergens: ["tree_nut"], expectedDiets: [], expectedUnresolved: false },

    // Matrix H — Negation and independent declarations
    { category: "Matrix H", input: "I have no peanut allergy and a dairy allergy.", expectedAllergens: ["dairy"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix H", input: "I have a peanut allergy and no dairy allergy.", expectedAllergens: ["peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix H", input: "I am not allergic to peanuts and I am allergic to dairy.", expectedAllergens: ["dairy"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix H", input: "I don't have dairy allergies and I cannot eat peanuts.", expectedAllergens: ["peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix H", input: "I have a peanut allergy but I am not allergic to dairy.", expectedAllergens: ["peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix H", input: "I have no dairy allergy but please avoid peanuts.", expectedAllergens: ["peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix H", input: "I have a peanut allergy and I have a dairy allergy.", expectedAllergens: ["dairy", "peanut"], expectedDiets: [], expectedUnresolved: false },

    // Matrix I — Ordinary ordering language & questions
    { category: "Matrix I", input: "I would like a peanut butter sandwich and a coffee.", expectedAllergens: [], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix I", input: "I want a dairy dessert and a sandwich.", expectedAllergens: [], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix I", input: "I would like a peanut chutney and an idli.", expectedAllergens: [], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix I", input: "Can I have a sandwich and a coffee?", expectedAllergens: [], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix I", input: "Does this contain peanuts and dairy?", expectedAllergens: [], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix I", input: "Is this peanut and dairy free?", expectedAllergens: [], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix I", input: "I have a peanut allergy and I want a cheese sandwich.", expectedAllergens: ["peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix I", input: "I would like a sandwich and I have a peanut allergy.", expectedAllergens: ["peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix I", input: "I have a peanut allergy and a sandwich.", expectedAllergens: ["peanut"], expectedDiets: [], expectedUnresolved: false },

    // Matrix J — Speech-like formatting
    { category: "Matrix J", input: "i have a peanut and a dairy allergy", expectedAllergens: ["dairy", "peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix J", input: "i have a severe peanut and an egg allergy", expectedAllergens: ["egg", "peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix J", input: "i have a kiwi and a dairy allergy please find something", expectedAllergens: ["dairy"], expectedDiets: [], expectedUnresolved: true },
    { category: "Matrix J", input: "I HAVE A PEANUT AND A DAIRY ALLERGY", expectedAllergens: ["dairy", "peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix J", input: "I have a peanut-allergy and a dairy allergy", expectedAllergens: ["dairy", "peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Matrix J", input: "I’m   allergic   to   dairy   so   please   leave   out   peanuts", expectedAllergens: ["dairy", "peanut"], expectedDiets: [], expectedUnresolved: false },

    // Section 17 — Mandatory Pass 3 preservation cases
    { category: "Pass 3", input: "I am allergic to dairy can you leave out peanuts", expectedAllergens: ["dairy", "peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Pass 3", input: "I am allergic to dairy so avoid peanuts", expectedAllergens: ["dairy", "peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Pass 3", input: "Does this contain dairy please no peanuts", expectedAllergens: ["peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Pass 3", input: "I am allergic to dairy and I am allergic to peanuts", expectedAllergens: ["dairy", "peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Pass 3", input: "I'm not allergic to milk and I'm allergic to peanuts", expectedAllergens: ["peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Pass 3", input: "I am allergic to dairy and I cannot eat peanuts", expectedAllergens: ["dairy", "peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Pass 3", input: "Is this gluten free I am allergic to peanuts", expectedAllergens: ["peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Pass 3", input: "I have a peanut-allergy", expectedAllergens: ["peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Pass 3", input: "I am allergic to kiwi and peanuts", expectedAllergens: ["peanut"], expectedDiets: [], expectedUnresolved: true },
    { category: "Pass 3", input: "I have a severe peanut allergy", expectedAllergens: ["peanut"], expectedDiets: [], expectedUnresolved: false },
    { category: "Pass 3", input: "Is this gluten-free? I am vegetarian.", expectedAllergens: [], expectedDiets: ["veg"], expectedUnresolved: false },
    { category: "Pass 3", input: "I'm vegetarian and my friend is non-veg", expectedAllergens: [], expectedDiets: ["veg"], expectedUnresolved: false },
  ];

  it.each(ORACLE_CASES)("$category: $input", (c) => {
    const r = analyzeRestrictions(c.input);
    expect(r.allergens).toEqual(c.expectedAllergens);
    expect(r.diets).toEqual(c.expectedDiets);
    expect(r.unresolvedAllergy).toBe(c.expectedUnresolved);
    if (c.expectedClarification !== undefined) {
      expect(Boolean(r.clarification)).toBe(c.expectedClarification);
    }
    expect(parseAllergens(c.input)).toEqual(c.expectedAllergens);
    expect(parseUncertainAllergy(c.input)).toBe(c.expectedUnresolved);
    expect(parseDietRestrictions(c.input)).toEqual(c.expectedDiets);
  });

  it("Section 14.4: enforces all 10 semantic invariants across canonical allergens", () => {
    // Invariant 1 — Article invariance & Invariant 2 — Permutation invariance
    for (const a of LABELLED_ALLERGENS) {
      for (const b of LABELLED_ALLERGENS) {
        if (a === b) continue;
        const bare = analyzeRestrictions(`I have ${BARE_LABELS[a]} and ${BARE_LABELS[b]} allergy`);
        const withArticles = analyzeRestrictions(`I have ${LABELS[a]} and ${LABELS[b]} allergy`);
        const swapped = analyzeRestrictions(`I have ${LABELS[b]} and ${LABELS[a]} allergy`);
        expect(withArticles.allergens).toEqual(bare.allergens);
        expect(swapped.allergens).toEqual(withArticles.allergens);
        expect(withArticles.unresolvedAllergy).toBe(false);
        // Invariant 10 — Clarification protection: coordinated declarations never trigger clarification
        expect(withArticles.clarification).toBeNull();
      }
    }

    // Invariant 3 — Severity invariance
    for (const mod of ["severe", "serious", "mild", "life-threatening"]) {
      const base = analyzeRestrictions("I have a peanut and a dairy allergy");
      const modFirst = analyzeRestrictions(`I have a ${mod} peanut and a dairy allergy`);
      const modSecond = analyzeRestrictions(`I have a peanut and a ${mod} dairy allergy`);
      const modBoth = analyzeRestrictions(`I have a ${mod} peanut and a ${mod} dairy allergy`);
      expect(modFirst.allergens).toEqual(base.allergens);
      expect(modSecond.allergens).toEqual(base.allergens);
      expect(modBoth.allergens).toEqual(base.allergens);
      expect(modBoth.unresolvedAllergy).toBe(false);
    }

    // Invariant 4 — Unknown-allergen preservation (first, middle, final)
    for (const msg of [
      "I have a kiwi and a dairy allergy",
      "I have a dairy and a kiwi allergy",
      "I have a peanut, a kiwi and a dairy allergy",
    ]) {
      const r = analyzeRestrictions(msg);
      expect(r.allergens).toContain("dairy");
      expect(r.unresolvedAllergy).toBe(true);
      expect(r.clarification).toBeNull();
    }

    // Invariant 5 — Positive list extension
    const two = analyzeRestrictions("I have a peanut and a dairy allergy");
    const three = analyzeRestrictions("I have a peanut, a dairy and an egg allergy");
    for (const item of two.allergens) expect(three.allergens).toContain(item);
    expect(three.allergens).toEqual(["dairy", "egg", "peanut"]);

    // Invariant 6 — Deduplication
    expect(analyzeRestrictions("I have a milk and a dairy allergy").allergens).toEqual(["dairy"]);
    expect(analyzeRestrictions("I have a peanut and a groundnut allergy").allergens).toEqual(["peanut"]);
    expect(analyzeRestrictions("I have a cashew and an almond allergy").allergens).toEqual(["tree_nut"]);

    // Invariant 7 — Independent exclusion preservation
    expect(analyzeRestrictions("I have a peanut and a dairy allergy so avoid eggs").allergens).toEqual(["dairy", "egg", "peanut"]);
    expect(analyzeRestrictions("I have a peanut and a dairy allergy can you leave out soy").allergens).toEqual(["dairy", "peanut", "soy"]);

    // Invariant 8 — Local negation
    expect(analyzeRestrictions("I have no peanut allergy and a dairy allergy").allergens).toEqual(["dairy"]);
    expect(analyzeRestrictions("I have a peanut allergy and no dairy allergy").allergens).toEqual(["peanut"]);

    // Invariant 9 — Information question protection
    expect(analyzeRestrictions("Does this contain peanuts and dairy?").allergens).toEqual([]);
    expect(analyzeRestrictions("Is this peanut and dairy free?").allergens).toEqual([]);
  });
});
