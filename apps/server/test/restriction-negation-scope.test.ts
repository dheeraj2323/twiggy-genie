import { describe, expect, it } from "vitest";
import { analyzeRestrictions, parseAllergens, parseUncertainAllergy } from "../src/agent/understand.ts";
import { LABELLED_ALLERGENS } from "../src/domain/rules.ts";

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

describe("P0-02 Pass 5: exclusion-first negation scope, 126-case matrix, Matrices D-J & semantic invariants", () => {
  it("Section 13: 126-case targeted matrix (42 shared + 42 exclusion-first + 42 severity-modified exclusion-first) passes 126/126", () => {
    let total = 0;
    for (const [k1, t1] of Object.entries(LABELS)) {
      for (const [k2, t2] of Object.entries(LABELS)) {
        if (k1 === k2) continue;
        const exp = [k1, k2].sort();
        const cases = [
          `I have ${t1} and ${t2} allergy`,
          `No ${BARE[k1]} and ${t2} allergy`,
          `No ${BARE[k1]} in my food and a severe ${BARE[k2]} allergy`,
        ];
        for (const input of cases) {
          total++;
          const r = analyzeRestrictions(input);
          expect(r.allergens, input).toEqual(exp);
          expect(r.unresolvedAllergy, input).toBe(false);
          expect(r.diets, input).toEqual([]);
          expect(r.clarification, input).toBeNull();
        }
      }
    }
    expect(total).toBe(126);
  });

  const EXPANDED_CASES: { category: string; input: string; allergens: string[]; unresolved: boolean }[] = [
    // Matrix D — Genuine allergy negation
    { category: "Matrix D", input: "I have no peanut allergy", allergens: [], unresolved: false },
    { category: "Matrix D", input: "I have no dairy allergy", allergens: [], unresolved: false },
    { category: "Matrix D", input: "I am not allergic to peanuts", allergens: [], unresolved: false },
    { category: "Matrix D", input: "I'm not allergic to milk", allergens: [], unresolved: false },
    { category: "Matrix D", input: "I don't have a peanut allergy", allergens: [], unresolved: false },
    { category: "Matrix D", input: "I do not have dairy allergies", allergens: [], unresolved: false },
    { category: "Matrix D", input: "I have no food allergies", allergens: [], unresolved: false },
    { category: "Matrix D", input: "I am not allergic to peanuts or dairy", allergens: [], unresolved: false },
    { category: "Matrix D", input: "I don't have a peanut allergy or a dairy allergy", allergens: [], unresolved: false },

    // Matrix E — Explicit exclusions
    { category: "Matrix E", input: "No peanuts", allergens: ["peanut"], unresolved: false },
    { category: "Matrix E", input: "No dairy", allergens: ["dairy"], unresolved: false },
    { category: "Matrix E", input: "Please no peanuts", allergens: ["peanut"], unresolved: false },
    { category: "Matrix E", input: "No peanuts in my food", allergens: ["peanut"], unresolved: false },
    { category: "Matrix E", input: "Please make it without dairy", allergens: ["dairy"], unresolved: false },
    { category: "Matrix E", input: "I cannot eat peanuts", allergens: ["peanut"], unresolved: false },
    { category: "Matrix E", input: "I don't eat dairy", allergens: ["dairy"], unresolved: false },
    { category: "Matrix E", input: "Don't add peanuts", allergens: ["peanut"], unresolved: false },
    { category: "Matrix E", input: "No dairy or peanuts", allergens: ["dairy", "peanut"], unresolved: false },
    { category: "Matrix E", input: "No dairy and no peanuts", allergens: ["dairy", "peanut"], unresolved: false },

    // Matrix F — Exclusions preceding allergies
    { category: "Matrix F", input: "No dairy and a peanut allergy", allergens: ["dairy", "peanut"], unresolved: false },
    { category: "Matrix F", input: "Please no dairy and a peanut allergy", allergens: ["dairy", "peanut"], unresolved: false },
    { category: "Matrix F", input: "No dairy, and a peanut allergy", allergens: ["dairy", "peanut"], unresolved: false },
    { category: "Matrix F", input: "No dairy in my food and a peanut allergy", allergens: ["dairy", "peanut"], unresolved: false },
    { category: "Matrix F", input: "No dairy in my food and a severe peanut allergy", allergens: ["dairy", "peanut"], unresolved: false },
    { category: "Matrix F", input: "No peanuts and an egg allergy", allergens: ["egg", "peanut"], unresolved: false },
    { category: "Matrix F", input: "No milk and a severe groundnut allergy", allergens: ["dairy", "peanut"], unresolved: false },
    { category: "Matrix F", input: "No wheat and a tree nut allergy", allergens: ["gluten", "tree_nut"], unresolved: false },
    { category: "Matrix F", input: "No dairy and I have a peanut allergy", allergens: ["dairy", "peanut"], unresolved: false },
    { category: "Matrix F", input: "No dairy. I have a peanut allergy.", allergens: ["dairy", "peanut"], unresolved: false },

    // Matrix G — Allergy preceding exclusion
    { category: "Matrix G", input: "I have a peanut allergy and no dairy", allergens: ["dairy", "peanut"], unresolved: false },
    { category: "Matrix G", input: "I have a severe peanut allergy and no dairy", allergens: ["dairy", "peanut"], unresolved: false },
    { category: "Matrix G", input: "I am allergic to dairy so avoid peanuts", allergens: ["dairy", "peanut"], unresolved: false },
    { category: "Matrix G", input: "I am allergic to dairy can you leave out peanuts", allergens: ["dairy", "peanut"], unresolved: false },
    { category: "Matrix G", input: "I have an egg allergy and no peanuts", allergens: ["egg", "peanut"], unresolved: false },
    { category: "Matrix G", input: "I have a tree nut allergy and no wheat", allergens: ["gluten", "tree_nut"], unresolved: false },

    // Matrix H — Mixed positive and negative declarations
    { category: "Matrix H", input: "I have no dairy allergy and a peanut allergy", allergens: ["peanut"], unresolved: false },
    { category: "Matrix H", input: "I have no peanut allergy and a dairy allergy", allergens: ["dairy"], unresolved: false },
    { category: "Matrix H", input: "I have a peanut allergy and no dairy allergy", allergens: ["peanut"], unresolved: false },
    { category: "Matrix H", input: "I have a dairy allergy and no peanut allergy", allergens: ["dairy"], unresolved: false },
    { category: "Matrix H", input: "I'm not allergic to milk and I'm allergic to peanuts", allergens: ["peanut"], unresolved: false },
    { category: "Matrix H", input: "I don't have a dairy allergy but please avoid peanuts", allergens: ["peanut"], unresolved: false },
    { category: "Matrix H", input: "I am allergic to peanuts but not allergic to dairy", allergens: ["peanut"], unresolved: false },
    { category: "Matrix H", input: "I'm not allergic to dairy and I cannot eat peanuts", allergens: ["peanut"], unresolved: false },

    // Matrix I — Unsupported allergens and uncertainty
    { category: "Matrix I", input: "No dairy and a kiwi allergy", allergens: ["dairy"], unresolved: true },
    { category: "Matrix I", input: "No peanuts and a kiwi allergy", allergens: ["peanut"], unresolved: true },
    { category: "Matrix I", input: "No dairy and a severe kiwi allergy", allergens: ["dairy"], unresolved: true },
    { category: "Matrix I", input: "No dairy and I have several food allergies", allergens: ["dairy"], unresolved: true },
    { category: "Matrix I", input: "I have a kiwi allergy and no dairy", allergens: ["dairy"], unresolved: true },
    { category: "Matrix I", input: "I have a kiwi and a dairy allergy", allergens: ["dairy"], unresolved: true },
    { category: "Matrix I", input: "I have a peanut and a kiwi allergy", allergens: ["peanut"], unresolved: true },
    { category: "Matrix I", input: "I have no dairy allergy but I am allergic to kiwi", allergens: [], unresolved: true },

    // Matrix J — Information questions and ordinary requests
    { category: "Matrix J", input: "Does this contain dairy?", allergens: [], unresolved: false },
    { category: "Matrix J", input: "Does this contain peanuts and dairy?", allergens: [], unresolved: false },
    { category: "Matrix J", input: "Is this peanut free?", allergens: [], unresolved: false },
    { category: "Matrix J", input: "Is there no dairy in this dish?", allergens: [], unresolved: false },
    { category: "Matrix J", input: "Does this contain dairy please no peanuts", allergens: ["peanut"], unresolved: false },
    { category: "Matrix J", input: "Is this gluten free I am allergic to peanuts", allergens: ["peanut"], unresolved: false },
    { category: "Matrix J", input: "I would like peanut butter and a coffee", allergens: [], unresolved: false },
    { category: "Matrix J", input: "I want a sandwich and a dairy dessert", allergens: [], unresolved: false },
    { category: "Matrix J", input: "Can I have a peanut chutney and an idli?", allergens: [], unresolved: false },
    { category: "Matrix J", input: "Can you leave out peanuts?", allergens: ["peanut"], unresolved: false },
  ];

  it.each(EXPANDED_CASES)("$category: $input", (c) => {
    const r = analyzeRestrictions(c.input);
    expect(r.allergens).toEqual(c.allergens);
    expect(r.unresolvedAllergy).toBe(c.unresolved);
    expect(parseAllergens(c.input)).toEqual(c.allergens);
    expect(parseUncertainAllergy(c.input)).toBe(c.unresolved);
  });

  it("Section 16: semantic invariants (order equivalence across all 42 pairs, article/severity/punctuation preservation, local negation, non-clarification)", () => {
    // Invariant 1 — Instruction order equivalence across ALL 42 ordered allergen pairs
    for (const a of LABELLED_ALLERGENS) {
      for (const b of LABELLED_ALLERGENS) {
        if (a === b) continue;
        const exclFirst = analyzeRestrictions(`No ${BARE[a]} and ${LABELS[b]} allergy`);
        const allergyFirst = analyzeRestrictions(`I have ${LABELS[b]} allergy and no ${BARE[a]}`);
        expect(exclFirst.allergens).toEqual([a, b].sort());
        expect(allergyFirst.allergens).toEqual(exclFirst.allergens);
        expect(exclFirst.unresolvedAllergy).toBe(false);
        expect(allergyFirst.unresolvedAllergy).toBe(false);
        expect(exclFirst.clarification).toBeNull();
        expect(allergyFirst.clarification).toBeNull();
      }
    }

    // Invariant 2 — Article preservation
    expect(analyzeRestrictions("I have a peanut and a dairy allergy").allergens)
      .toEqual(analyzeRestrictions("I have a peanut and dairy allergy").allergens);

    // Invariant 3 — Severity preservation
    expect(analyzeRestrictions("No dairy and a severe peanut allergy").allergens)
      .toEqual(analyzeRestrictions("No dairy and a peanut allergy").allergens);

    // Invariant 4 — Punctuation equivalence
    const p1 = analyzeRestrictions("No dairy and a peanut allergy").allergens;
    const p2 = analyzeRestrictions("No dairy, and a peanut allergy").allergens;
    const p3 = analyzeRestrictions("No dairy. I have a peanut allergy.").allergens;
    expect(p1).toEqual(["dairy", "peanut"]);
    expect(p2).toEqual(p1);
    expect(p3).toEqual(p1);
  });
});
