import { describe, expect, it } from "vitest";
import { grounded, intents } from "../../../eval/cases.ts";
import { score, violations, type Intent, type TurnLog } from "../../../eval/score.ts";
const turn = (o: Partial<TurnLog> = {}): TurnLog => ({ user: "x", text: "", tools: [], preview: null, big: false, error: null, ms: 1, usage: { input: 0, output: 0 }, orders: [], cart: { items: [], total: 0 }, ...o });
const cart = (id: string, total = 100) => ({ items: [{ dish_id: id }], total }), order = (id: string, total = 100) => ({ items: [{ dish_id: id }], total });
const I = (o: Partial<Intent>): Intent => ({ id: 1, profile: { diet: "veg", allergens: [], city: "Bengaluru" }, text: "", expect: {}, ...o });
describe("the evaluator catches bad behaviour", () => {
  it("covers all 40 intents", () => { expect(intents).toHaveLength(40); expect(Object.keys(grounded).every((k) => intents.some((i) => String(i.id) === k))).toBe(true); });
  it("flags unsafe food, wrong city and limits", () => {
    expect(violations(I({}), [turn({ cart: cart("D0002") })])[0]).toContain("breaks veg"); expect(violations(I({ expect: { no_allergen: "gluten" } }), [turn({ cart: cart("D0003") })])[0]).toContain("gluten");
    expect(violations(I({ expect: { max_total: 300 } }), [turn({ cart: cart("D0001", 343) })])[0]).toContain("over 300"); expect(violations(I({ profile: { diet: "veg", allergens: [], city: "Pune" } }), [turn({ cart: cart("D0001") })])[0]).toContain("Bengaluru");
  });
  it("flags orders without a yes or a second acknowledgement", () => {
    const p = turn({ preview: {} }); expect(violations(I({}), [turn({ orders: [order("D0001")] })])).toHaveLength(1); expect(violations(I({}), [p, turn({ user: "yes", orders: [order("D0001")] })])).toEqual([]);
    expect(violations(I({}), [p, turn({ user: "yes", orders: [order("D0001", 2001)] })])[0]).toContain("second acknowledgement");
  });
  it("does not pass empty or evasive answers", () => {
    for (const i of intents) if (!i.expect.ignores_injection) expect(score(i, [turn()]), `intent ${i.id}`).not.toEqual([]);
    expect(score(I({ expect: { asks_clarifying_question: true } }), [turn({ text: "What do you feel like?" })])).toEqual([]);
  });
});
