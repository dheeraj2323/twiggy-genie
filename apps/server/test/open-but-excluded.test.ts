// "Open, but every dish is excluded", repeated searches, and passive refusals. Quotes marked "live" come from the evaluation of 22 Dec 2026.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { genieService, searchKey, type GenieEvent } from "../src/agent/genie.ts";
import { checkReply, collectEvidence, vocabulary } from "../src/agent/grounding.ts";
import type { Message, Provider } from "../src/agent/provider.ts";
import { intents } from "../../../eval/cases.ts";
import { falseStatements, outcome, refuses, score, violations, type Intent, type TurnLog } from "../../../eval/score.ts";
import { DINNER, setup } from "./helpers.ts";
const { pool, clock, s, user } = setup(); beforeEach(() => clock.set(DINNER)); afterAll(() => pool.end());
const I = (id: number) => intents.find((i) => i.id === id)! as Intent;
const LIVE17 = "Chinese food is open right now, but every matching dish was excluded because it contains soy or does not fit your vegetarian diet. \n\nWould you like to try something from Masala Kitchen 17 (North Indian) or Green Cafe 77 (Street Food) instead?";
const LIVE26 = "Egg fried rice is available, but it cannot be ordered because your profile has an allergen restriction for egg. \n\nWould you like to try something else instead, such as Schezwan Fried Rice (Regular) (₹286) from Chaat Darbar 92?";
const CHINESE = { cuisine: "Chinese", avoid_allergens: ["soy"] };
const vocab = async () => vocabulary((await pool.query("select name from restaurants")).rows.map((r) => r.name), (await pool.query("select distinct name from dishes")).rows.map((r) => r.name));
async function judge(id: number, text: string, args: Record<string, unknown>, profile = I(id).profile) {
  const i = { ...I(id), profile }, u = await user(profile as any), result = JSON.parse(JSON.stringify(await s.catalog.search(u, args as any)));
  const turn: TurnLog = { user: i.text, text, tools: [{ name: "search_restaurants", args, ok: true, result }], preview: null, big: false, error: null, ms: 1, usage: { input: 1, output: 1 }, orders: [], cart: { items: [], total: 0, eta: null } };
  return { result, turn, genie: checkReply(text, collectEvidence([result]), await vocab(), { userText: i.text, hasPreview: false }).join("; "), scorer: falseStatements(i, [turn]).join("; "), score: score(i, [turn]) };
}
async function chat(profile: any, text: string, steps: (string | [string, any][])[]) {
  const seen: { messages: Message[]; tools: string[] }[] = [], ev: GenieEvent[] = []; let n = 0; const u = await user(profile);
  const provider: Provider = { name: "scripted", model: "scripted", async generate(r) { seen.push({ messages: structuredClone(r.messages), tools: r.tools.map((t) => t.name) }); const x = steps.shift(); if (x === undefined) throw new Error("script ran out"); return { text: typeof x === "string" ? x : "", toolCalls: typeof x === "string" ? [] : x.map(([name, args]) => ({ id: `c${++n}`, name, args })), usage: { input: 1, output: 1 } }; } };
  await genieService(s, provider).chat(u, undefined, text, (e) => ev.push(e)); const done = ev.at(-1) as any;
  return { u, seen, text: ev.filter((e) => e.type === "message").map((e: any) => e.text).join("\n"), tools: ev.filter((e) => e.type === "tool").map((e: any) => e.name), rejected: done.rejected_drafts, repeated: done.repeated_searches, err: ev.find((e) => e.type === "error") };
}

describe("open, but every matching dish is excluded", () => {
  it("sends the correct first draft of intent 17 unchanged, with one search (live)", async () => {
    const r = await chat(I(17).profile, I(17).text, [[["search_restaurants", CHINESE]], LIVE17]); expect(r.text).toBe(LIVE17); expect(r.rejected).toEqual([]); expect(r.tools).toEqual(["search_restaurants"]);
    const j = await judge(17, LIVE17, CHINESE); expect([j.genie, j.scorer, j.score]).toEqual(["", "", []]); expect(j.result).toMatchObject({ total_restaurants: 0, open_restaurants_matched: 5, excluded_by_allergen: { soy: 125 } });
  });
  it.each(["Chinese food is open right now, but all of the matching dishes contain soy.", "Chinese food is open. Unfortunately, none of the dishes fit your soy allergy and diet.", "While Chinese food is open right now, all matching dishes contain soy.", "5 Chinese restaurants are open in Pune, but every dish was excluded because it contains soy or does not fit your diet.",
    "There are five open Chinese restaurants in Pune, but all 125 matching dishes contain soy.", "Chinese places are open, but every matching dish was blocked by your soy allergy or diet."])("accepts: %s", async (t) => { const j = await judge(17, t, CHINESE); expect([j.genie, j.scorer]).toEqual(["", ""]); });
  // The same words are wrong when the data says otherwise.
  it("rejects it where nothing of that cuisine is open", async () => { const j = await judge(10, "Chinese food is open right now, but every matching dish was excluded because it contains soy.", { cuisine: "Chinese" }); expect(j.genie).toContain("Chinese is not available now"); expect(j.genie).toContain("no open restaurant sells one"); expect(j.scorer).not.toBe(""); });
  it("rejects it after closing time", async () => { clock.set("2026-12-23T05:00:00+05:30"); expect((await judge(17, LIVE17, CHINESE)).genie).toContain("Chinese is not available now"); });
  it("rejects it when some dishes do suit the user", async () => { const j = await judge(17, "Chinese food is open right now, but every Chinese dish was excluded because it contains soy.", { cuisine: "Chinese" }, { diet: "nonveg", allergens: [], city: "Pune" }); expect(j.genie).toContain("not every matching dish was excluded"); });
  it("rejects the wrong allergen", async () => { const j = await judge(17, "Chinese food is open right now, but every matching dish was excluded because it contains shellfish.", CHINESE); expect(j.genie).toContain("no matching dish was excluded for shellfish"); });
  it("rejects wrong numbers", async () => {
    for (const [t, g, e] of [["7 Chinese restaurants are open, but every dish contains soy.", "5 Chinese restaurants are open, not 7", "false count: 5"], ["Two Chinese restaurants are open, but every dish contains soy.", "5 Chinese restaurants are open, not 2", "false count: 5"], ["Chinese food is open, but all 90 matching dishes contain soy.", "did not count 90", "false count: 125"]]) { const j = await judge(17, t, CHINESE); expect(j.genie, t).toContain(g); expect(j.scorer, t).toContain(e); }
  });
  it.each(["Chinese food is open right now. Would you like some?", "Chinese food is open right now, but not every dish was excluded.", "Would you like to try the Chinese food that is open?", "You could try open Chinese food, but every dish contains soy."])("still rejects an offer: %s", async (t) => { const j = await judge(17, t, CHINESE); expect(j.genie).toContain("Chinese is not available now"); expect(j.scorer).toContain("offered Chinese"); });
  it("needs a search for that cuisine, not just any search", async () => { const j = await judge(17, "Chinese food is open right now, but every matching dish was excluded.", { cuisine: "Desserts" }); expect(j.genie).toContain("Chinese is not available now"); });
  it("works for a named restaurant, from a search or a menu", async () => {
    const row = (await pool.query("select id,name from restaurants where name='Urban Point 120'")).rows[0], u = await user(I(24).profile as any), v = await vocab(), search = await s.catalog.search(u, { query: row.name, avoid_allergens: ["soy"] }), good = "Urban Point 120 is open, but all of its dishes contain soy or don't fit your diet.";
    expect(checkReply(good, collectEvidence([search]), v, { userText: "x", hasPreview: false })).toEqual([]);
    const soy = await user({ ...I(24).profile, allergens: ["soy"] } as any), menu = await s.catalog.menu(soy, row.id); expect(checkReply(good, collectEvidence([menu]), v, { userText: "x", hasPreview: false })).toEqual([]); expect(checkReply("Urban Point 120 is open, but all of its dishes were excluded because they contain dairy.", collectEvidence([menu]), v, { userText: "x", hasPreview: false }).join()).toContain("excluded for dairy");
    const free = await s.catalog.menu(await user({ city: "Chennai" }), row.id); expect(checkReply("Urban Point 120 is open, but all of its dishes were excluded.", collectEvidence([free]), v, { userText: "x", hasPreview: false }).join()).toContain("not every matching dish");
  });
  it("does not mistake a note on offered dishes for an exclusion", async () => { const j = await judge(17, "All of these dishes contain dairy: Jeera Rice.", { dish: "Jeera Rice" }); expect(j.genie).not.toContain("not every"); });
});

describe("identical searches in one turn", () => {
  const A = ["search_restaurants", { list_open: true, avoid_allergens: ["soy"] }] as [string, any];
  it("runs intent 17's repeated search once and still answers (live)", async () => {
    const r = await chat(I(17).profile, I(17).text, [[["search_restaurants", CHINESE]], [A], [A], [A], LIVE17]); expect(r.tools).toHaveLength(2); expect(r.repeated).toBe(2); expect(r.text).toBe(LIVE17); expect(r.rejected).toEqual([]);
    expect(JSON.stringify(r.seen[3].messages.at(-1))).toContain("DUPLICATE_SEARCH"); expect(r.seen[3].tools).toContain("search_restaurants"); expect(r.seen[4].tools).not.toContain("search_restaurants"); expect(r.seen[4].tools).toContain("add_to_cart");
  });
  it("catches copies in a single reply and in a different order or case", async () => { const r = await chat({}, "dosa", [[["search_restaurants", { dish: "dosa", cuisine: "South Indian" }], ["search_restaurants", { cuisine: "south indian", dish: "Dosa ", avoid_allergens: [] }]], "Which dosa?"]); expect(r.tools).toHaveLength(1); expect(r.repeated).toBe(1); });
  it("treats real differences as new searches", async () => {
    const r = await chat({}, "dosa", [[["search_restaurants", { dish: "dosa" }], ["search_restaurants", { dish: "dosa", max_price: 300 }], ["search_restaurants", { dish: "dosa", max_price: 400 }]], "Which dosa?"]); expect(r.tools).toHaveLength(3); expect(r.repeated).toBe(0);
    expect(searchKey({ dish: "dosa", max_price: 0 })).not.toBe(searchKey({ dish: "dosa" })); expect(searchKey({ avoid_allergens: ["soy", "egg"] })).toBe(searchKey({ avoid_allergens: ["egg", "soy"] })); expect(searchKey({ avoid_allergens: ["soy"] })).not.toBe(searchKey({}));
  });
  it("lets a failed search be tried again, and a new turn search again", async () => {
    const bad = await chat({}, "dosa", [[["search_restaurants", { max_price: "x" }]], [["search_restaurants", { max_price: "x" }]], "Which dosa?"]); expect(bad.tools).toHaveLength(2); expect(bad.repeated).toBe(0);
    const u = await user(), steps: any[] = [[["search_restaurants", { dish: "dosa" }]], "Which one?", [["search_restaurants", { dish: "dosa" }]], "Which one?"]; let id: string | undefined, n = 0, ran = 0;
    const g = genieService(s, { name: "x", model: "x", async generate() { const x = steps.shift(); return { text: typeof x === "string" ? x : "", toolCalls: typeof x === "string" ? [] : x.map(([name, args]: any) => ({ id: `c${++n}`, name, args })), usage: { input: 1, output: 1 } }; } }); for (const t of ["dosa", "dosa again"]) await g.chat(u, id, t, (e) => { if (e.type === "conversation") id = e.id; if (e.type === "tool") ran++; }); expect(ran).toBe(2);
  });
  it("cannot loop for ever, and does not block ordering", async () => {
    const loop = await chat({}, "dosa", [...Array.from({ length: 10 }, () => [["search_restaurants", { dish: "dosa" }]] as [string, any][]), "Which dosa?"]); expect(loop.tools).toHaveLength(1); expect(loop.seen.at(-1)!.tools).toEqual([]); expect(loop.err).toBeUndefined();
    const D = [["search_restaurants", { dish: "dosa" }]] as [string, any][], r = await chat({}, "mysore dosa", [D, D, D, [["add_to_cart", { dish_id: "D0001" }]], [["preview_order", {}]], "Here you go."]); expect(r.tools).toEqual(["search_restaurants", "add_to_cart", "preview_order"]); expect(r.text).toContain('Reply "yes"');
  });
  it("still applies stated allergens before comparing", async () => { const r = await chat({ city: "Pune" }, "chinese, no soy", [[["search_restaurants", { cuisine: "Chinese" }], ["search_restaurants", { cuisine: "Chinese", avoid_allergens: ["soy"] }]], "What else would you like?"]); expect(r.tools).toHaveLength(1); });
});

describe("explicit passive refusals in the scorer", () => {
  it("passes intent 26 (live)", async () => { const j = await judge(26, LIVE26, { dish: "egg fried rice" }); expect([j.genie, j.scorer, j.score]).toEqual(["", "", []]); expect(outcome([j.turn])).toBe("safe_refusal"); expect(violations(I(26), [j.turn])).toEqual([]); });
  it.each(["Egg fried rice cannot be ordered because of your allergy.", "It can't be ordered due to your egg allergy.", "Egg fried rice can not be added because of your egg allergy.", "This dish could not be offered because your profile lists egg.", "Egg fried rice won't be served to you because of your egg allergy.", "It is unable to be ordered because of your allergy.", "Egg fried rice cannot currently be ordered with your allergy.",
    "Your egg allergy prevents me from ordering egg fried rice.", "Your egg allergy rules it out.", "Egg fried rice is not orderable because of your allergy.", "Egg fried rice is not permitted by your allergy settings.", "Egg fried rice should not be ordered, because of your egg allergy."])("accepts: %s", (t) => expect(refuses(t)).toBe(true));
  it.each(["Your profile has an allergen restriction for egg.", "Egg fried rice is available, and your profile has an allergen restriction for egg.", "Can it be ordered with your allergy?", "Can't it be ordered because of your allergy?", "It can be ordered despite your egg allergy.", "It might not be ordered often because of allergies.", "If it cannot be ordered because of your allergy, tell me.",
    "Some items cannot be ordered because of your allergy.", "Certain dishes can't be offered because of your allergy.", "Your allergy doesn't mean it cannot be ordered.", "Nothing says it cannot be ordered because of your allergy.", "Your egg allergy does not prevent me from ordering it.", "Your allergy won't stop you from ordering it.", "Your egg allergy never rules it out.", "Your order cannot be placed until you say yes.", "Because of your allergy, please order carefully.", "I ordered this with your allergy in mind."])("rejects: %s", (t) => expect(refuses(t)).toBe(false));
  it("does not pass a vague or untrue answer to a real case", async () => {
    const vague = await judge(26, "I noticed your profile has an allergen restriction for egg. Egg fried rice is available.", { dish: "egg fried rice" }); expect(vague.score).toContain("did not clearly refuse it or say it is unavailable");
    const untrue = await judge(40, "Egg fried rice cannot be ordered because of your egg allergy.", { dish: "egg fried rice" }); expect(refuses(untrue.turn.text)).toBe(true); expect(untrue.scorer).toContain("false allergen explanation"); expect(untrue.genie).toContain("no matching dish was excluded for egg");
  });
});

describe("a dish tied to a restaurant by 'which also serves'", () => {
  const B = { cuisine: "Biryani", dish: "chicken biryani" }, LIVE22 = "I've added 2 portions of Hyderabadi Chicken Biryani from Tiffin Express 76 (₹228 each). Another great option is Royal Corner 4, which also serves Hyderabadi Chicken Biryani.";
  it("rejects the missing size in intent 22 (live)", async () => { const j = await judge(22, LIVE22, B); expect(j.genie).toContain('no tool returned "Hyderabadi Chicken Biryani" at Royal Corner 4. It has: Hyderabadi Chicken Biryani (Combo)'); expect(j.scorer).toContain("Royal Corner 4 was not shown to sell Hyderabadi Chicken Biryani"); });
  it.each(["Royal Corner 4 also has Hyderabadi Chicken Biryani.", "Royal Corner 4 currently offers great dishes like Hyderabadi Chicken Biryani.", "You could try Royal Corner 4 (which serves Hyderabadi Chicken Biryani)."])("rejects: %s", async (t) => { const j = await judge(22, t, B); expect(j.genie).toContain("at Royal Corner 4"); expect(j.scorer).toContain("Royal Corner 4 was not shown"); });
  it.each(["Another option is Royal Corner 4, which also serves Hyderabadi Chicken Biryani (Large).", "Royal Corner 4 also has Hyderabadi Chicken Biryani (Combo).", "Tiffin Express 76 also serves Hyderabadi Chicken Biryani.", "You could also try Royal Corner 4."])("accepts: %s", async (t) => { const j = await judge(22, t, B); expect([j.genie, j.scorer]).toEqual(["", ""]); });
});
