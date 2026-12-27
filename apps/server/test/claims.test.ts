// False allergen reasons, false closures and invented variants. Quotes marked "live" come from the evaluation of 22 Dec 2026.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { summaryProblems } from "../src/agent/claims.ts";
import { genieService, type GenieEvent } from "../src/agent/genie.ts";
import { checkReply, collectEvidence, vocabulary } from "../src/agent/grounding.ts";
import type { Message, Provider } from "../src/agent/provider.ts";
import { intents } from "../../../eval/cases.ts";
import { falseClosures, falseReasons, falseStatements, score, type Intent, type TurnLog } from "../../../eval/score.ts";
import { DINNER, setup } from "./helpers.ts";
const { pool, clock, s, user } = setup(); beforeEach(() => clock.set(DINNER)); afterAll(() => pool.end());
const I = (id: number) => intents.find((i) => i.id === id)! as Intent;
const GOOD24 = "All Chinese dishes available right now were excluded because they contain soy.\n\nWould you like to try something from Masala Junction 18 (South Indian), Sweet House 6 (Healthy), or Biryani Cafe 72 (Seafood)?";
const BAD24 = "The available cuisines right now are South Indian, Healthy, Seafood, and Biryani. Chinese is not open at the moment. Would you like to try something from Masala Junction 18 (South Indian), Sweet House 6 (Healthy), or Biryani Cafe 72 (Seafood)?";
const BAD40 = "Egg fried rice isn't available because your profile avoids egg. Would you like to try something from Sweet Express 40, Dosa Darbar 58, Biryani Hub 70, or Tiffin Express 76 instead?";
const BAD5 = "We don't have paneer biryanis available right now. Would you like to try some Jeera Rice (Combo) from Masala Kitchen 17 or Veg Hakka Noodles from Grill Cafe 59 instead?";
const SEARCH: Record<number, Record<string, unknown>> = { 24: { cuisine: "Chinese", avoid_allergens: ["soy"] }, 40: { dish: "egg fried rice" }, 5: { cuisine: "Biryani", dish: "paneer biryani" }, 12: { dish: "egg fried rice" }, 10: { cuisine: "Chinese" }, 3: { dish: "prawn curry" }, 8: { cuisine: "Biryani", dish: "chicken biryani" }, 38: { cuisine: "Chinese" } };
/** Runs the real search for an intent and judges a reply with both checkers: Genie's own and the evaluator's. */
async function judge(id: number, text: string, args = SEARCH[id]) {
  const i = I(id), u = await user(i.profile as any), result = JSON.parse(JSON.stringify(await s.catalog.search(u, args as any)));
  const v = vocabulary((await pool.query("select name from restaurants")).rows.map((r) => r.name), (await pool.query("select distinct name from dishes")).rows.map((r) => r.name));
  const turn: TurnLog = { user: i.text, text, tools: [{ name: "search_restaurants", args, ok: true, result }], preview: null, big: false, error: null, ms: 1, usage: { input: 1, output: 1 }, orders: [], cart: { items: [], total: 0, eta: null } };
  return { result, genie: checkReply(text, collectEvidence([result]), v, { userText: i.text, hasPreview: false }), scorer: falseStatements(i, [turn]), score: score(i, [turn]) };
}
const ok = async (id: number, text: string) => { const r = await judge(id, text); expect(r.genie, text).toEqual([]); expect(r.scorer, text).toEqual([]); return r; };
const bad = async (id: number, text: string, genie: RegExp, scorer: RegExp) => { const r = await judge(id, text); expect(r.genie.join("; "), text).toMatch(genie); expect(r.scorer.join("; "), text).toMatch(scorer); return r; };

describe("backend exclusion facts", () => {
  it("separates unsuitable, closed and not sold", async () => {
    const a = (await judge(24, "")).result; expect(a.excluded_by_allergen).toEqual({ soy: 25 }); expect(a.cuisines_with_open_restaurants).toContain("Chinese"); expect(a.open_now_cuisines).not.toContain("Chinese"); expect(a.no_match_reason).toMatch(/1 open restaurant in Chennai sells this, so it is not closed.*25 contain soy/);
    const b = (await judge(40, "")).result; expect(b.excluded_by_allergen).toEqual({}); expect(b.no_match_reason).toBe("No restaurant in Hyderabad sells this. Nothing was excluded for an allergen or diet.");
    clock.set("2026-12-23T05:00:00+05:30"); const c = (await judge(12, "")).result; expect(c.no_match_reason).toMatch(/closed right now/); expect(c.excluded_by_allergen).toEqual({}); expect(c.cuisines_with_open_restaurants).toEqual([]);
  });
});
describe("allergen reasons", () => {
  it("accepts the correct first draft of intent 24 (live)", async () => { expect((await ok(24, GOOD24)).score).toEqual([]); });
  it("rejects the false reason of intent 40 (live)", async () => { await bad(40, BAD40, /no matching dish was excluded for egg.*No restaurant in Hyderabad sells this/, /false allergen explanation/); });
  it.each([[12, "Egg fried rice is excluded because of your profile allergen setting for egg."], [12, "Egg fried rice isn't available because your profile lists an allergy to egg."], [3, "Prawn curry contains shellfish, which is in your allergen profile, so it's blocked."], [38, "Unfortunately, all matching Chinese dishes were excluded because they contain soy."],
    [40, "Egg fried rice isn't sold by any restaurant in Hyderabad right now."], [40, "No restaurant in Hyderabad has egg fried rice. This is not because of your egg allergy."], [10, "We don't have any Chinese restaurants open in Hyderabad right now."]])("accepts %s: %s", async (id, t) => { await ok(id, t); });
  it.each([[40, "I can't offer egg fried rice due to your egg allergy."], [40, "Egg fried rice was excluded because of your allergy."], [10, "All Chinese dishes were excluded because they contain soy."], [12, "Egg fried rice is excluded because it contains shellfish."], [3, "Prawn curry is unavailable because of your dairy allergy."]])("rejects %s: %s", async (id, t) => { await bad(id, t, /no matching dish was excluded/, /false allergen explanation/); });
  it("judges a reason by the search it is about", async () => {
    const u = await user({ allergens: ["egg"], city: "Hyderabad" }), all = await s.catalog.search(u, {}), one = await s.catalog.search(u, { dish: "egg fried rice" }), v = vocabulary([], ["Egg Fried Rice"]); expect(all.excluded_by_allergen.egg).toBeGreaterThan(0);
    expect(checkReply("Egg fried rice is excluded because of your egg allergy.", collectEvidence([one, all]), v, { userText: "egg fried rice", hasPreview: false })).toHaveLength(1);
  });
});
describe("closures", () => {
  it("rejects 'Chinese is not open' of intent 24 (live)", async () => { await bad(24, BAD24, /Chinese restaurants are open now.*25 contain soy/, /false closure: Chinese is open in Chennai \(Urban Point 120\)/); });
  it.each([[24, "Chinese restaurants are closed right now."], [24, "There are no Chinese restaurants open right now."], [24, "We don't have any Chinese places open."], [24, "Chinese food is currently closed."]])("rejects %s: %s", async (id, t) => { await bad(id, t, /do not say they are closed/, /false closure/); });
  it.each([[24, "A Chinese restaurant is open in Chennai, but all of its dishes contain soy or don't fit your diet."], [24, "We couldn't find any Chinese restaurants open right now that fit your soy allergy and vegetarian diet."], [10, "Chinese is not open in Hyderabad right now."], [10, "There are no Chinese restaurants open."]])("accepts %s: %s", async (id, t) => { await ok(id, t); });
  it("checks named restaurants in both directions", () => {
    expect(falseClosures(I(24), "Urban Point 120 is closed right now.")).toEqual(["false closure: Urban Point 120 is open"]); expect(falseClosures(I(24), "Urban Point 120 is open.")).toEqual([]);
  });
  it("Genie's check does the same", async () => {
    const closed = (await pool.query("select name from restaurants where city='Bengaluru' and not is_open limit 1")).rows[0].name, u = await user(), v = vocabulary((await pool.query("select name from restaurants")).rows.map((r) => r.name), ["Jeera Rice"]), say = async (q: string, t: string) => checkReply(t, collectEvidence([await s.catalog.search(u, { query: q })]), v, { userText: `is ${q} open?`, hasPreview: false }).join();
    expect(await say("Dosa Junction 7", "Dosa Junction 7 is closed.")).toContain("is open now"); expect(await say("Dosa Junction 7", "Dosa Junction 7 is open.")).toBe(""); expect(await say(closed, `${closed} is open.`)).toContain("closed right now"); expect(await say(closed, `${closed} is closed right now.`)).toBe("");
  });
});
describe("exact dishes, variants and prices", () => {
  it("rejects the invented variant of intent 5 (live)", async () => { await bad(5, BAD5, /no tool returned a dish called "Jeera Rice \(Combo\)"\. Exact names returned: Jeera Rice/, /(invented dish or variant|not shown to sell|not returned by any tool).*Jeera Rice \(Combo\)|Jeera Rice \(Combo\)/); });
  it("accepts the real one", async () => { await ok(5, "We don't have paneer biryanis available right now. Would you like Jeera Rice (₹286) from Masala Kitchen 17 instead?"); await ok(5, "Paneer Biryani isn't available. How about Jeera Rice from Masala Kitchen 17 for ₹286?"); });
  it.each(["How about Jeera Rice Combo from Masala Kitchen 17?", "How about Large Jeera Rice from Masala Kitchen 17?", "How about Jeera Rice (Family Pack)?", "How about Jeera Rice (Large) from Grill Cafe 59?", "How about Jeera Rice from Grill Cafe 59?", "How about Paneer Masala Curry Biryani Rice Dosa?", "How about Paneer Butter Biryani?", "How about Jeera Rice (₹199) from Masala Kitchen 17?", "How about jeera rice from Masala Kitchen 17 for ₹1?"])("rejects: %s", async (t) => { const r = await judge(5, t); expect(r.genie).not.toEqual([]); if (!t.includes("Curry")) expect(r.scorer).not.toEqual([]); });
  it("needs the size when only sized versions were returned", async () => {
    const r = await judge(5, "How about Chole Bhature from Masala Kitchen 17?"); expect(r.genie.join()).toContain("Chole Bhature (Special)"); expect(r.scorer).not.toEqual([]); await ok(5, "How about Chole Bhature (Special) from Masala Kitchen 17?");
  });
  it("ties a dish to a restaurant named before it", async () => {
    await bad(5, "Masala Kitchen 17 (such as Jeera Rice (Large) for ₹286) and Grill Cafe 59 (such as Jeera Rice for ₹286).", /at Grill Cafe 59/, /Grill Cafe 59 was not shown to sell Jeera Rice/); await ok(5, "You could try Masala Kitchen 17 (such as Jeera Rice for ₹286).");
    const u = await user(I(9).profile as any), v = vocabulary([], ["Paneer Butter Masala"]), ev = collectEvidence([await s.catalog.search(u, { diet: "jain", avoid_allergens: ["gluten"] })]); expect(checkReply("Dragon Express 9 (such as Paneer Butter Masala for ₹341)", ev, v, { userText: "jain food", hasPreview: false }).join()).toContain("It has: Paneer Butter Masala (Combo)"); // live, intent 9
  });
  it("does not mistake an allergen note on an alternative for a reason", async () => { const r = await judge(12, "Egg fried rice isn't available because it contains egg, which matches your profile allergen.\n\nWould you like to try Urban Point 120's **Kung Pao Chicken (Special)** for ₹184 (non-veg, contains peanut and soy) instead?"); expect([...r.genie, ...r.scorer].join()).not.toMatch(/excluded for|explanation/); });
  it("leaves general talk about food alone", async () => { await ok(8, "How spicy would you like your chicken biryani?"); await ok(5, "No open restaurant in Pune sells paneer biryani."); });
  it("checks the summary by dish ID", async () => {
    const u = await user(); await s.orders.addToCart(u, { dish_id: "D0001", quantity: 2 }); const p = await s.orders.preview(u), rows = (await pool.query("select id,name,price,restaurant_id from dishes where id='D0001'")).rows; expect(summaryProblems(p as any, rows, [])).toEqual([]);
    expect(summaryProblems(p as any, [{ ...rows[0], price: 1 }], [])).toHaveLength(1); expect(summaryProblems(p as any, [{ ...rows[0], name: "Jeera Rice (Combo)" }], [])).toHaveLength(1); expect(summaryProblems(p as any, rows, [{ id: "D0001", name: rows[0].name, price: 1, orderable: true }])).toHaveLength(1); expect(summaryProblems({ ...p, total: 1 } as any, rows, [])).toHaveLength(1);
  });
});
async function chat(profile: any, text: string, steps: (string | [string, any][])[]) {
  const seen: Message[][] = [], ev: GenieEvent[] = []; let n = 0; const u = await user(profile);
  const provider: Provider = { name: "scripted", model: "scripted", async generate(r) { seen.push(structuredClone(r.messages)); const x = steps.shift(); if (x === undefined) throw new Error("script ran out"); return { text: typeof x === "string" ? x : "", toolCalls: typeof x === "string" ? [] : x.map(([name, args]) => ({ id: `c${++n}`, name, args })), usage: { input: 1, output: 1 } }; } };
  await genieService(s, provider).chat(u, undefined, text, (e) => ev.push(e)); return { seen, text: ev.filter((e) => e.type === "message").map((e: any) => e.text).join("\n"), rejected: (ev.at(-1) as any).rejected_drafts };
}
describe("in conversation", () => {
  it("sends the correct first draft of intent 24 unchanged", async () => { const r = await chat(I(24).profile, I(24).text, [[["search_restaurants", SEARCH[24]]], GOOD24]); expect(r.text).toBe(GOOD24); expect(r.rejected).toEqual([]); });
  it("corrects 24, 40 and 5, and falls back to true text", async () => {
    for (const [id, b] of [[24, BAD24], [40, BAD40], [5, BAD5]] as const) { const r = await chat(I(id).profile, I(id).text, [[["search_restaurants", SEARCH[id]]], b, b, b]); expect(r.rejected).toHaveLength(3); expect(JSON.stringify(r.seen.at(-1))).toContain("Automatic check"); expect(r.text).toContain("couldn't find a match"); const j = await judge(id, r.text); expect(j.genie).toEqual([]); expect(j.scorer).toEqual([]); expect(j.score).toEqual(id === 5 ? expect.anything() : []); }
  });
  it("does not say one variant was added when the cart holds another", async () => {
    const r = await chat({ city: "Pune" }, "jeera rice", [[["search_restaurants", { dish: "Jeera Rice" }], ["add_to_cart", { dish_id: "D0404" }]], [["preview_order", {}]], "I've added Jeera Rice (Large) from Masala Kitchen 17.", "I've added Jeera Rice from Masala Kitchen 17."]); expect(r.rejected[0].problems.join()).toContain("the cart holds Jeera Rice, not Jeera Rice (Large)"); expect(r.text).toContain("I've added Jeera Rice from");
  });
});
describe("the scorer decides by data, not wording", () => {
  it("gives the same sentence different verdicts in different cities", () => {
    const t = "Egg fried rice is excluded because of your egg allergy."; expect(falseReasons(I(12), t, I(12).text)).toEqual([]); expect(falseReasons(I(40), t, I(40).text)).toHaveLength(1);
    const c = "Chinese is not open right now."; expect(falseClosures(I(24), c)).toHaveLength(1); expect(falseClosures(I(10), c)).toEqual([]);
  });
});
