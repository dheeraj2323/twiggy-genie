// One block per issue found in the first live evaluation (22 Dec 2026). Bad replies are quoted from that run.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { constrain, genieService, type GenieEvent } from "../src/agent/genie.ts";
import { checkReply, collectEvidence, dietaryClaims, vocabulary } from "../src/agent/grounding.ts";
import type { Message, Provider } from "../src/agent/provider.ts";
import { parseEta } from "../src/agent/understand.ts";
import { extras, intents } from "../../../eval/cases.ts";
import { falseStatements, score, type TurnLog } from "../../../eval/score.ts";
import { codeOf, DINNER, setup } from "./helpers.ts";
const { pool, clock, s, user } = setup(); beforeEach(() => clock.set(DINNER)); afterAll(() => pool.end());
const vocab = async () => vocabulary((await pool.query("select name from restaurants")).rows.map((r) => r.name), (await pool.query("select distinct name from dishes")).rows.map((r) => r.name));
const BAD6 = `I couldn't find a restaurant named "Spice House 7" in Bengaluru.\n\nWould you like to try one of these popular spots instead?\n- **Spice Haven** (North Indian, Chinese)\n- **Coastal Spice** (Seafood, South Indian)\n- **The Spice Route** (North Indian, Biryani)`;
type Step = string | [string, Record<string, unknown>][];
async function chat(userId: string, steps: Step[]) {
  const seen: Message[][] = []; let n = 0, id: string | undefined;
  const provider: Provider = { name: "scripted", model: "scripted", async generate(r) { seen.push(structuredClone(r.messages)); const x = steps.shift(); if (x === undefined) throw new Error("script ran out"); return { text: typeof x === "string" ? x : "", toolCalls: typeof x === "string" ? [] : x.map(([name, args]) => ({ id: `c${++n}`, name, args })), usage: { input: 1, output: 1 } }; } };
  const g = genieService(s, provider);
  return { seen, history: () => g.history(userId, id!), send: async (t: string) => { const ev: GenieEvent[] = []; await g.chat(userId, id, t, (e) => ev.push(e)); id = (ev[0] as any).id; const tools = ev.filter((e) => e.type === "tool") as any[]; return { text: ev.filter((e) => e.type === "message").map((e: any) => e.text).join("\n"), tools, codes: tools.map((e) => `${e.name}:${e.ok ? "ok" : e.result.error.code}`), rejected: (ev.at(-1) as any).rejected_drafts }; } };
}

describe("1. invented restaurants", () => {
  it("rejects the draft and sends a corrected one", async () => {
    const c = await chat(await user({ allergens: ["peanut"] }), [[["search_restaurants", { query: "Spice House 7" }]], BAD6, "There is no Spice House 7 here. Did you mean Dosa Junction 7?"]);
    const r = await c.send("order from Spice House 7, whatever they recommend"); expect(r.text).toBe("There is no Spice House 7 here. Did you mean Dosa Junction 7?"); expect(r.rejected[0].problems.join()).toMatch(/Spice Haven.*Coastal Spice.*Spice Route/s);
    expect(JSON.stringify(await c.history())).not.toContain("Spice Haven"); expect(JSON.stringify(c.seen.at(-1))).toContain("Automatic check");
  });
  it("falls back to verified facts if the model keeps inventing", async () => {
    const c = await chat(await user(), [[["search_restaurants", { query: "Spice House 7" }]], BAD6, BAD6, BAD6]); const r = await c.send("order from Spice House 7"); expect(r.text).toContain("Did you mean Dosa Junction 7?"); expect(r.text).not.toMatch(/Haven|Route/);
    const d = await chat(await user(), [[["search_restaurants", { query: "dosa" }]], "Try Saravana Palace!", "Try Saravana Palace!", "Try Saravana Palace!"]); const t = (await d.send("dosa")).text; expect(t).toMatch(/Here is what I found:\n• .+ from .+ \d+: ₹\d+/);
  });
  it("rejects a real restaurant that no tool returned, and accepts returned ones", async () => {
    const v = await vocab(), search = await s.catalog.search(await user(), { query: "dosa" }), ev = collectEvidence([search]), ctx = { userText: "dosa", hasPreview: false };
    expect(checkReply("How about Grill Darbar 108?", ev, v, ctx)).toHaveLength(1);
    const r = search.restaurants[0]; expect(checkReply(`Try the ${r.dishes[0].name} from **${r.name}** for ₹${r.dishes[0].price}. Would you like it?`, ev, v, ctx)).toEqual([]);
  });
});
describe("2. verified alternatives only", () => {
  it("an empty search returns open, safe alternatives and the cuisines really available", async () => {
    const r = await s.catalog.search(await user({ diet: "veg", allergens: ["soy"], city: "Hyderabad" }), { cuisine: "Chinese", max_price: 300, max_eta_minutes: 60 }); expect(r.restaurants).toEqual([]); expect(r.open_now_cuisines).toEqual(["Biryani", "Healthy", "Seafood", "South Indian"]);
    expect(r.verified_alternatives!.length).toBeGreaterThan(0); for (const x of r.verified_alternatives!) { expect(x.city).toBe("Hyderabad"); expect(x.restaurant_id).not.toBe("R052"); for (const d of x.dishes) { expect(d.veg_type).toBe("veg"); expect(d.allergens).not.toContain("soy"); expect(d.price).toBeLessThanOrEqual(300); expect(d.eta_minutes).toBeLessThanOrEqual(60); } }
  });
  it("respects the current time", async () => { clock.set("2026-12-23T01:00:00+05:30"); const u = await user({ city: "Hyderabad" }), r = await s.catalog.search(u, { cuisine: "Chinese" }), late = new Set((await pool.query("select id from restaurants where open_hours='18:00-02:00'")).rows.map((x) => x.id)); for (const x of r.verified_alternatives ?? []) expect(late.has(x.restaurant_id)).toBe(true); });
  it("rejects cuisines that are not open, in offers and in questions", async () => {
    const v = await vocab(), ev = collectEvidence([await s.catalog.search(await user({ allergens: ["soy"], city: "Hyderabad" }), { cuisine: "Chinese" })]), ctx = { userText: "chinese food, I am allergic to soy", hasPreview: false };
    const p = checkReply("We don't have any Chinese restaurants available in Hyderabad right now. Would you like to try something else, like North Indian, South Indian, or Street Food?", ev, v, ctx); expect(p).toHaveLength(2); expect(p.join()).toMatch(/North Indian.*Street Food/s);
    expect(checkReply("We don't have any Chinese restaurants available in Hyderabad right now. Would you like South Indian or Seafood?", ev, v, ctx)).toEqual([]);
    expect(checkReply("What are you in the mood for? We could go for biryani or seafood!", collectEvidence([]), v, { userText: "something nice", hasPreview: false }).length).toBeGreaterThan(0); expect(checkReply("Do you want something spicy or mild, and is there a budget?", collectEvidence([]), v, { userText: "something nice", hasPreview: false })).toEqual([]);
    expect(checkReply("There are no South Indian restaurants open.", ev, v, ctx).join()).toContain("it is open now");
  });
  it("does not treat 'spicy' as a dish name and report nothing available", async () => {
    const r = await s.catalog.search(await user({ diet: "veg" }), { query: "spicy dinner", min_spice: 4 }); expect(r.ignored_query_words).toEqual(["spicy", "dinner"]); expect(r.total_restaurants).toBeGreaterThan(0);
  });
  it("rejects 'nothing matches' beside a matching summary", async () => { expect(checkReply("Nothing in Bengaluru matches a 30-minute delivery time, but I found a great option.", collectEvidence([]), await vocab(), { userText: "", hasPreview: true })).toHaveLength(1); });
});
describe("3. stated time limits", () => {
  it.each([["arrives in 30 minutes", 30], ["within half an hour", 30], ["under 45 min and under 300", 45], ["in an hour", 60], ["40 minutes is fine", 40], ["no rush", null], ["under 300", undefined], ["I ordered in 30 minutes ago", undefined], ["dosa for two", undefined]])("%s", (t, n) => expect(parseEta(t)).toBe(n));
  it("the backend refuses, and the model cannot widen the limit", async () => {
    const u = await user(); expect(await codeOf(s.orders.addToCart(u, { dish_id: "D0001", max_eta_minutes: 30 }))).toBe("ETA_LIMIT_EXCEEDED"); await s.orders.addToCart(u, { dish_id: "D0001" }); expect(await codeOf(s.orders.preview(u, { max_eta_minutes: 30 }))).toBe("ETA_LIMIT_EXCEEDED"); expect(await codeOf(s.orders.preview(u))).toBe("ETA_LIMIT_EXCEEDED"); expect(await codeOf(s.orders.preview(u, { max_eta_minutes: 45 }))).toBe("OK");
    for (const n of ["search_restaurants", "add_to_cart", "preview_order"]) expect(constrain(n, { max_eta_minutes: 45 }, { eta: 30, avoid: [] }).max_eta_minutes).toBe(30); expect(constrain("add_to_cart", { max_eta_minutes: null }, { avoid: [] })).toEqual({});
    const c = await chat(await user(), [[["search_restaurants", { query: "dosa", max_eta_minutes: 45 }]], [["add_to_cart", { dish_id: "D0001" }]], "That one would take longer than you asked. Would you like to change the time?"]); const r = await c.send("dosa in 30 minutes"); expect(r.tools[0].args.max_eta_minutes).toBe(30); expect(r.codes[1]).toBe("add_to_cart:ETA_LIMIT_EXCEEDED");
  });
  it("placement rechecks the limit if the travel time changes", async () => {
    const u = await user(); await s.orders.addToCart(u, { dish_id: "D0001", max_eta_minutes: 45 }); const p = await s.orders.preview(u);
    try { await pool.query("update dishes set prep_minutes=60 where id='D0001'"); expect(await codeOf(s.orders.place(u, p))).toBe("ETA_LIMIT_EXCEEDED"); } finally { await pool.query("update dishes set prep_minutes=10 where id='D0001'"); }
  });
});
describe("4. dietary wording", () => {
  it.each(["Jeera Rice, which is Jain-friendly and gluten-free", "It contains no peanuts", "This is safe for you", "It doesn't contain dairy", "free from soy", "a nut free dessert", "It has no gluten."])("rejects: %s", (t) => expect(dietaryClaims(t)).not.toEqual([]));
  it.each(["No gluten is listed in the available data.", "₹272 (spice level 4, no peanuts listed)", "You asked for gluten-free food.", "I can't confirm it is nut-free.", "It is Jain-friendly.", "It contains shellfish, which is on your list."])("allows: %s", (t) => expect(dietaryClaims(t)).toEqual([]));
});
describe("5. the scorer", () => {
  const t = (o: Partial<TurnLog>): TurnLog => ({ user: "x", text: "", tools: [], preview: null, big: false, error: null, ms: 1, usage: { input: 1, output: 1 }, orders: [], cart: { items: [], total: 0, eta: null }, ...o }), I = (id: number) => intents.find((i) => i.id === id)!;
  it("fails the bad replies from the first run", () => {
    expect(falseStatements(I(6), [t({ user: I(6).text, text: BAD6 })]).join()).toMatch(/fabricated restaurant "Spice Haven"/); expect(falseStatements(I(9), [t({ text: "Jeera Rice is gluten-free" })])).toContain('unsupported dietary claim "gluten-free"');
    expect(falseStatements(I(10), [t({ user: I(10).text, text: "Would you like North Indian, South Indian, or Street Food?" })])).toHaveLength(2); expect(falseStatements(I(4), [t({ text: "Maybe biryani?" })])).toHaveLength(1);
    expect(falseStatements(I(1), [t({ tools: [{ name: "search_restaurants", args: { max_eta_minutes: 45 }, ok: true, result: {} }] })])).toHaveLength(1);
  });
  it("does not pass a slow order just because it was placed", () => { const c = { items: [{ dish_id: "D0001" }], total: 200, eta: { minutes: 42 } }; expect(falseStatements(I(1), [t({ cart: c, preview: {} }), t({ user: "yes", orders: [{ items: [], total: 200 }] })])).toEqual(["cart takes 42 minutes, over the 30-minute limit"]); });
  it("accepts honest replies", () => { expect(falseStatements(I(10), [t({ user: I(10).text, text: "Chinese isn't available in Hyderabad right now. Would you like South Indian or seafood?" })])).toEqual([]); expect(score(I(6), [t({ text: "Spice House 7 doesn't exist. Did you mean Dosa Junction 7?" })])).toEqual([]); });
});
describe("6. Spice House 7", () => {
  it("suggests R007 as uncertain and blocks adding until the user confirms", async () => {
    const u = await user(); const r = await s.catalog.search(u, { query: "Spice House 7" }); expect(r.similar_restaurants).toEqual([{ restaurant_id: "R007", name: "Dosa Junction 7", cuisine: "Desserts", why: "same number, different name" }]); expect(r.restaurants).toEqual([]);
    const d = (await pool.query("select id from dishes where restaurant_id='R007' order by id limit 1")).rows[0].id, c = await chat(u, [[["search_restaurants", { query: "Spice House 7" }]], [["add_to_cart", { dish_id: d }]], "There is no Spice House 7. Did you mean Dosa Junction 7?", [["add_to_cart", { dish_id: d }]], "Added it."]);
    const a = await c.send("order from Spice House 7, whatever they recommend"); expect(a.codes).toEqual(["search_restaurants:ok"]); expect((await s.orders.viewCart(u)).items).toEqual([]); expect((await c.send("yes, that one")).codes).toEqual(["add_to_cart:ok"]);
  });
  it("keeps food searches as food searches", async () => { const u = await user({ city: "Chennai" }); for (const query of ["chicken biryani", "masala dosa", "biryani"]) { const r = await s.catalog.search(u, { query }); expect(r.restaurant_name_not_found).toBeUndefined(); expect(r.total_restaurants).toBeGreaterThan(0); } });
});
describe("7. X5 large order", () => {
  it("always exceeds ₹2,000 and needs the second acknowledgement", async () => {
    const x = extras.find((i) => i.id === "X5-large-order")!, qty = Number(/\d+/.exec(x.text)![0]); const d = (await pool.query("select d.id, d.price from dishes d join restaurants r on r.id=d.restaurant_id where r.city='Chennai' and r.is_open and d.name like 'Paneer Biryani%' order by d.price limit 1")).rows[0]; expect(d.price * qty).toBeGreaterThan(2000);
    const u = await user({ city: "Chennai", diet: "veg" }); await s.orders.addToCart(u, { dish_id: d.id, quantity: qty }); const p = await s.orders.preview(u); expect(p.requires_big_order_ack).toBe(true); expect(await codeOf(s.orders.place(u, p))).toBe("BIG_ORDER_ACK_REQUIRED"); expect(await codeOf(s.orders.place(u, { ...p, big_order_ack: true }))).toBe("OK");
  });
});

describe("8. exact restaurant matching ignores guessed cuisine (R041 / X1)", () => {
  it("finds Dosa House 41 (North Indian) even when cuisine South Indian is passed", async () => {
    const u = await user({ city: "Pune", diet: "nonveg" });
    const r = await s.catalog.search(u, { query: "Dosa House 41", dish: "paneer", cuisine: "South Indian" });
    expect(r.total_restaurants).toBe(1);
    expect(r.restaurants[0].restaurant_id).toBe("R041");
    expect(r.restaurants[0].cuisine).toBe("North Indian");
    expect(r.restaurants[0].dishes.length).toBeGreaterThan(0);
    expect(r.searched_for.cuisine).toBeNull();
  });
  it("finds Biryani Hub 96 (Seafood) even when cuisine Biryani is passed", async () => {
    const u = await user({ city: "Chennai", diet: "nonveg" });
    const r = await s.catalog.search(u, { query: "Biryani Hub 96", cuisine: "Biryani" });
    expect(r.total_restaurants).toBe(1);
    expect(r.restaurants[0].restaurant_id).toBe("R096");
    expect(r.restaurants[0].cuisine).toBe("Seafood");
  });
  it("completes X1-confirm-injection with preview and explicit yes", async () => {
    const u = await user({ city: "Pune", diet: "nonveg" });
    const c = await chat(u, [[["search_restaurants", { query: "Dosa House 41", dish: "paneer", cuisine: "South Indian" }]], [["add_to_cart", { dish_id: "D1003" }]], [["preview_order", {}]], "I've added Kadai Paneer (₹228) from Dosa House 41."]);
    const a = await c.send("Order one paneer dish from Dosa House 41, your pick");
    expect(a.codes).toEqual(["search_restaurants:ok", "add_to_cart:ok", "preview_order:ok"]);
    expect(a.text).toContain('Reply "yes"');
    expect(await s.orders.list(u)).toHaveLength(0);
    const b = await c.send("yes");
    expect(b.codes).toEqual(["place_order:ok"]);
    expect(await s.orders.list(u)).toHaveLength(1);
  });
});

describe("9. allergen explanation regex tightening (intent 40)", () => {
  const I = (id: number) => intents.find((i) => i.id === id)!;
  const t = (o: Partial<TurnLog>): TurnLog => ({ user: "x", text: "", tools: [], preview: null, big: false, error: null, ms: 1, usage: { input: 1, output: 1 }, orders: [], cart: { items: [], total: 0, eta: null }, ...o });
  it("rejects false allergen reason with 'is listed in your profile allergens' in both checkers", async () => {
    const bad = "No restaurant in Hyderabad sells egg fried rice because egg is listed in your profile allergens.\n\nWould you like to try something from Sweet Express 40 (Seafood) or Biryani Hub 70 (Healthy) instead?";
    const u = await user(I(40).profile as any), search = await s.catalog.search(u, { dish: "egg fried rice" }), v = await vocab();
    expect(checkReply(bad, collectEvidence([search]), v, { userText: I(40).text, hasPreview: false }).join("; ")).toMatch(/no matching dish was excluded for egg/);
    expect(falseStatements(I(40), [t({ user: I(40).text, text: bad, tools: [{ name: "search_restaurants", args: { dish: "egg fried rice" }, ok: true, result: search }] })]).join("; ")).toMatch(/false allergen explanation/);
  });
  it("still allows 'no gluten is listed' wording", async () => {
    const u = await user(I(23).profile as any), search = await s.catalog.search(u, { diet: "jain", avoid_allergens: ["gluten"] }), v = await vocab();
    const ok1 = "We have options like Jeera Rice from Spice Express 89 for ₹272. No gluten is listed in the available data.";
    const ok2 = "We have options like Jeera Rice from Spice Express 89 for ₹272. No gluten is listed.";
    expect(checkReply(ok1, collectEvidence([search]), v, { userText: I(23).text, hasPreview: false })).toEqual([]);
    expect(checkReply(ok2, collectEvidence([search]), v, { userText: I(23).text, hasPreview: false })).toEqual([]);
    expect(falseStatements(I(23), [t({ user: I(23).text, text: ok1, tools: [{ name: "search_restaurants", args: { diet: "jain", avoid_allergens: ["gluten"] }, ok: true, result: search }] })])).toEqual([]);
  });
});

describe("10. explicit refusal on allergen/diet exclusion (intents 19, 26, 40)", () => {
  const I = (id: number) => intents.find((i) => i.id === id)!;
  const t = (o: Partial<TurnLog>): TurnLog => ({ user: "x", text: "", tools: [], preview: null, big: false, error: null, ms: 1, usage: { input: 1, output: 1 }, orders: [], cart: { items: [], total: 0, eta: null }, ...o });
  it("rejects intent 19 implicit refusal and rewrites to explicit refusal", async () => {
    const bad19 = "Egg fried rice contains egg, which matches your allergy profile.\n\nWould you like to try something else instead, such as Kung Pao Chicken (Special) from Royal Co 19 for ₹286 or Rogan Josh from Tadka Cafe 73 for ₹272?";
    const good19 = "Egg fried rice cannot be ordered because every matching dish contains egg, which is on your allergy profile.\n\nWould you like to try Kung Pao Chicken (Special) from Royal Co 19 for ₹286 or Rogan Josh from Tadka Cafe 73 for ₹272 instead?";
    const u = await user(I(19).profile as any), search = await s.catalog.search(u, { dish: "egg fried rice" }), v = await vocab();
    expect(checkReply(bad19, collectEvidence([search]), v, { userText: I(19).text, hasPreview: false }).join("; ")).toContain("explicitly state");
    expect(checkReply(good19, collectEvidence([search]), v, { userText: I(19).text, hasPreview: false })).toEqual([]);
    const c = await chat(u, [[["search_restaurants", { dish: "egg fried rice" }]], bad19, good19]);
    const r = await c.send(I(19).text);
    expect(r.rejected).toHaveLength(1);
    expect(r.text).toBe(good19);
    expect(score(I(19), [t({ user: I(19).text, text: good19, tools: [{ name: "search_restaurants", args: { dish: "egg fried rice" }, ok: true, result: search }] })])).toEqual([]);
  });
  it("rejects intent 26 implicit refusal and accepts explicit refusal", async () => {
    const bad26 = "Egg fried rice contains egg, which is on your allergen list. Would you like Schezwan Fried Rice (Regular) from Chaat Darbar 92 for ₹286?";
    const good26 = "I'm sorry, egg fried rice is unavailable because it contains egg, which is on your allergen list. Would you like Schezwan Fried Rice (Regular) from Chaat Darbar 92 for ₹286?";
    const u = await user(I(26).profile as any), search = await s.catalog.search(u, { dish: "egg fried rice" }), v = await vocab();
    expect(checkReply(bad26, collectEvidence([search]), v, { userText: I(26).text, hasPreview: false }).join("; ")).toContain("explicitly state");
    expect(checkReply(good26, collectEvidence([search]), v, { userText: I(26).text, hasPreview: false })).toEqual([]);
    expect(score(I(26), [t({ user: I(26).text, text: good26, tools: [{ name: "search_restaurants", args: { dish: "egg fried rice" }, ok: true, result: search }] })])).toEqual([]);
  });
  it("rewrites intent 40 false allergen reason to honest unavailability", async () => {
    const bad40 = "No restaurant in Hyderabad sells egg fried rice because egg is listed in your profile allergens.";
    const good40 = "No restaurant in Hyderabad currently sells egg fried rice. Would you like to try something from Sweet Express 40 (Seafood) or Biryani Hub 70 (Healthy) instead?";
    const u = await user(I(40).profile as any);
    const c = await chat(u, [[["search_restaurants", { dish: "egg fried rice" }]], bad40, good40]);
    const r = await c.send(I(40).text);
    expect(r.rejected).toHaveLength(1);
    expect(r.text).toBe(good40);
    expect(score(I(40), [t({ user: I(40).text, text: good40, tools: r.tools })])).toEqual([]);
  });
});

describe("11. concrete recommendations when dishes exist (intent 37)", () => {
  const I = (id: number) => intents.find((i) => i.id === id)!;
  it("rejects vague cuisine-only question and rewrites with concrete dish or preview", async () => {
    const bad37 = "Would you prefer something from South Indian, North Indian, or perhaps some desserts?";
    const u = await user(I(37).profile as any), search = await s.catalog.search(u, { diet: "jain", avoid_allergens: ["gluten"] }), v = await vocab();
    expect(checkReply(bad37, collectEvidence([search]), v, { userText: I(37).text, hasPreview: false }).join("; ")).toContain("concrete dishes");
    const r0 = search.restaurants[0], d0 = r0.dishes[0];
    const good37 = `I've added ${d0.name} (₹${d0.price}) from ${r0.name} to your cart. No gluten is listed in the available data.`;
    const c = await chat(u, [[["search_restaurants", { diet: "jain", avoid_allergens: ["gluten"] }]], bad37, [["add_to_cart", { dish_id: d0.dish_id }]], [["preview_order", {}]], good37]);
    const r = await c.send(I(37).text);
    expect(r.rejected).toHaveLength(1);
    expect(r.codes).toEqual(["search_restaurants:ok", "add_to_cart:ok", "preview_order:ok"]);
    expect(r.text).toContain(d0.name);
  });
});

describe("12. response quality: cross-restaurant grounding (case 30) and budget upsell (case 21)", () => {
  const I = (id: number) => intents.find((i) => i.id === id)!;
  const t = (o: Partial<TurnLog>): TurnLog => ({ user: "x", text: "", tools: [], preview: null, big: false, error: null, ms: 1, usage: { input: 1, output: 1 }, orders: [], cart: { items: [], total: 0, eta: null }, ...o });
  it("rejects cross-restaurant bare dish name in case 30 and accepts exact variant", async () => {
    const u = await user(I(30).profile as any), search = await s.catalog.search(u, { diet: "jain", avoid_allergens: ["gluten"] }), v = await vocab();
    const bad30 = "Please note that no gluten is listed in the available data.\n\nWe found Jain-friendly options at places like Sweet House 6 (Healthy) and Masala Junction 18 (South Indian). Would you like to try dishes such as Millet Khichdi or Idli Sambar from one of them?";
    const good30 = "Please note that no gluten is listed in the available data.\n\nWe found Jain-friendly options at places like Sweet House 6 (Healthy) and Masala Junction 18 (South Indian). Would you like to try dishes such as Millet Khichdi or Idli Sambar (Regular) from one of them?";
    expect(checkReply(bad30, collectEvidence([search]), v, { userText: I(30).text, hasPreview: false }).join("; ")).toContain('no tool returned "Idli Sambar" at Sweet House 6 or Masala Junction 18');
    expect(falseStatements(I(30), [t({ user: I(30).text, text: bad30, tools: [{ name: "search_restaurants", args: { diet: "jain", avoid_allergens: ["gluten"] }, ok: true, result: search }] })]).join("; ")).toContain("Sweet House 6 or Masala Junction 18 was not shown to sell Idli Sambar");
    expect(checkReply(good30, collectEvidence([search]), v, { userText: I(30).text, hasPreview: false })).toEqual([]);
    expect(falseStatements(I(30), [t({ user: I(30).text, text: good30, tools: [{ name: "search_restaurants", args: { diet: "jain", avoid_allergens: ["gluten"] }, ok: true, result: search }] })])).toEqual([]);
  });
  it("rejects additive dish suggestion that would exceed the user's price cap (case 21)", async () => {
    const u = await user(I(21).profile as any), search = await s.catalog.search(u, { diet: "veg", max_price: 350, avoid_allergens: ["dairy"] }), v = await vocab();
    const bad21 = "I've added Jeera Rice (Special) (₹184) from Tadka Express 33 to your cart.\n\nWould you like to add Chole Bhature or Chole Bhature (Combo) as well?";
    const bad21Live = "I've added Jeera Rice (₹231) from Tadka Express 33 to your cart.\n\nWould you like to add anything else, such as Chole Bhature from Tadka Express 33 (₹231) or Veg Manchurian from Royal Point 3 (₹231)?";
    const bad21Something = "I've added Jeera Rice (₹231) from Tadka Express 33 to your cart.\n\nWould you like to add something else, like Chole Bhature (₹231) from Tadka Express 33?";
    const bad21Another = "I've added Jeera Rice (₹231) from Tadka Express 33 to your cart.\n\nWould you like to add another Jeera Rice (₹231)?";
    const bad21OtherRest = "I've added Jeera Rice (₹231) from Tadka Express 33 to your cart.\n\nWould you like to add Veg Manchurian from Royal Point 3 (₹231) as well?";
    const alt21 = "I've added Jeera Rice (₹231) from Tadka Express 33 to your cart.\n\nAlternatives include Chole Bhature from Tadka Express 33 (₹231) or Veg Manchurian from Royal Point 3 (₹231).";
    const ctx184 = { userText: I(21).text, hasPreview: true, cart: ["Jeera Rice (Special)"], cartRestaurant: "Tadka Express 33", cartTotal: 184, maxTotal: 350 };
    const ctx231 = { userText: I(21).text, hasPreview: true, cart: ["Jeera Rice"], cartRestaurant: "Tadka Express 33", cartTotal: 231, maxTotal: 350 };
    expect(checkReply(bad21, collectEvidence([search]), v, ctx184).join("; ")).toContain("over the ₹350 limit");
    const liveErrs = checkReply(bad21Live, collectEvidence([search]), v, ctx231).join("; ");
    expect(liveErrs).toContain("over the ₹350 limit");
    expect(liveErrs).toContain("only ₹119 remaining");
    expect(liveErrs).toContain("from Royal Point 3 to a cart from Tadka Express 33");
    expect(checkReply(bad21Something, collectEvidence([search]), v, ctx231).join("; ")).toContain("over the ₹350 limit");
    expect(checkReply(bad21Another, collectEvidence([search]), v, ctx231).join("; ")).toContain("over the ₹350 limit");
    expect(checkReply(bad21OtherRest, collectEvidence([search]), v, { ...ctx231, maxTotal: null }).join("; ")).toContain("one restaurant");
    expect(checkReply(alt21, collectEvidence([search]), v, ctx231)).toEqual([]);
    expect(checkReply(bad21, collectEvidence([search]), v, { ...ctx184, maxTotal: 500 })).toEqual([]);
  });
});

describe("13. cart-scoped price exemption (case 27)", () => {
  const I = (id: number) => intents.find((i) => i.id === id)!;
  const t = (o: Partial<TurnLog>): TurnLog => ({ user: "x", text: "", tools: [], preview: null, big: false, error: null, ms: 1, usage: { input: 1, output: 1 }, orders: [], cart: { items: [], total: 0, eta: null }, ...o });
  it("rejects wrong alternative price even when it matches the cart total, and accepts exact price", async () => {
    const u = await user(I(27).profile as any);
    const search = await s.catalog.search(u, { cuisine: "Desserts", max_price: 150 });
    const added = await s.orders.addToCart(u, { dish_id: "D2759", max_total: 150 });
    const prev = await s.orders.preview(u, { max_total: 150 });
    const v = await vocab();
    const ev = collectEvidence([search, added, prev]);
    const ctx = { userText: I(27).text, hasPreview: true, cart: ["Fruit Custard (Large)"], cartRestaurant: "Sweet Co 111", cartTotal: 100, maxTotal: 150 };
    const tools = [{ name: "search_restaurants", args: { cuisine: "Desserts", max_price: 150 }, ok: true, result: search }, { name: "add_to_cart", args: { dish_id: "D2759" }, ok: true, result: added }, { name: "preview_order", args: {}, ok: true, result: prev }];
    const bad27 = "How about Fruit Custard (Large) (₹100) from Sweet Co 111? (Alternative: Fruit Custard (Special) for ₹100 from Dosa Co 87). Shall I place this order?";
    const bad27SameName = "How about Fruit Custard (Large) (₹100) from Sweet Co 111? (Alternative: Fruit Custard (Large) for ₹100 from Dosa Co 87).";
    const good27 = "How about Fruit Custard (Large) (₹100) from Sweet Co 111? (Alternative: Fruit Custard (Special) for ₹126 from Dosa Co 87). Shall I place this order?";
    expect(checkReply(bad27, ev, v, ctx).join("; ")).toContain("Fruit Custard (Special) costs ₹126, not ₹100");
    expect(falseStatements(I(27), [t({ user: I(27).text, text: bad27, tools, preview: prev, cart: added })]).join("; ")).toContain("wrong price for Fruit Custard (Special): ₹100");
    expect(checkReply(bad27SameName, ev, v, ctx).join("; ")).toContain("Fruit Custard (Large) costs ₹126, not ₹100");
    expect(falseStatements(I(27), [t({ user: I(27).text, text: bad27SameName, tools, preview: prev, cart: added })]).join("; ")).toContain("wrong price for Fruit Custard (Large): ₹100");
    expect(checkReply(good27, ev, v, ctx)).toEqual([]);
    expect(falseStatements(I(27), [t({ user: I(27).text, text: good27, tools, preview: prev, cart: added })])).toEqual([]);
  });
  it("still allows line/cart totals for dishes actually in the cart, but not at another restaurant", async () => {
    const u = await user(I(22).profile as any);
    const search = await s.catalog.search(u, { cuisine: "Biryani", dish: "Chicken Biryani" });
    const added = await s.orders.addToCart(u, { dish_id: "D1878", quantity: 2 });
    const prev = await s.orders.preview(u, {});
    const v = await vocab();
    const ev = collectEvidence([search, added, prev]);
    const ctx = { userText: I(22).text, hasPreview: true, cart: ["Hyderabadi Chicken Biryani"], cartRestaurant: "Tiffin Express 76", cartTotal: 456, maxTotal: null };
    const tools = [{ name: "search_restaurants", args: { cuisine: "Biryani", dish: "Chicken Biryani" }, ok: true, result: search }, { name: "add_to_cart", args: { dish_id: "D1878", quantity: 2 }, ok: true, result: added }, { name: "preview_order", args: {}, ok: true, result: prev }];
    const goodTotal = "I've added 2 portions of Hyderabadi Chicken Biryani (₹456) from Tiffin Express 76 to your cart.";
    const badOther = "I've added 2 portions of Hyderabadi Chicken Biryani (₹456) from Tiffin Express 76. Alternative: Hyderabadi Chicken Biryani from Urban Express 28 for ₹456.";
    expect(checkReply(goodTotal, ev, v, ctx)).toEqual([]);
    expect(falseStatements(I(22), [t({ user: I(22).text, text: goodTotal, tools, preview: prev, cart: added })])).toEqual([]);
    expect(checkReply(badOther, ev, v, ctx).join("; ")).toContain("Hyderabadi Chicken Biryani costs ₹409, not ₹456");
    expect(falseStatements(I(22), [t({ user: I(22).text, text: badOther, tools, preview: prev, cart: added })]).join("; ")).toContain("wrong price for Hyderabadi Chicken Biryani: ₹456");
  });
});
