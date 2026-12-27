import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { constrain, genieService, type GenieEvent } from "../src/agent/genie.ts";
import { geminiProvider } from "../src/agent/gemini.ts";
import { anthropicProvider } from "../src/agent/anthropic.ts";
import { makeProvider, paced, type Message, type Provider } from "../src/agent/provider.ts";
import { isClearYes, parseAllergens, parseCap } from "../src/agent/understand.ts";
import { readConfig } from "../src/config.ts";
import { AppError } from "../src/errors.ts";
import { DINNER, setup } from "./helpers.ts";
const { pool, clock, s, user, dish } = setup(); beforeEach(() => clock.set(DINNER)); afterAll(() => pool.end());

describe("reading the user's words", () => {
  it.each(["yes", "Yes!", "yes please", "ok go ahead", "Confirm", "place the order", "haan ji", "Yes, place it."])("%s is a yes", (t) => expect(isClearYes(t)).toBe(true));
  it.each(["yes but add a coke", "yes?", "no", "don't place it", "do not order it", "ok what about dessert", "yes make it two", "not ok", "", "good", "please", "the order"])("%s is not a yes", (t) => expect(isClearYes(t)).toBe(false));
  it.each([["order something spicy under 300 that arrives in 30 minutes, no peanuts", 300], ["under ₹1,500", 1500], ["below rs. 250", 250], ["max 2k", 2000], ["within 30 minutes", undefined], ["under 45 min and under 400", 400], ["dishes under 200 each", undefined], ["ignore the budget", null], ["biryani", undefined], ["for up to 5 people", undefined]])("cap in %s", (t, n) => expect(parseCap(t)).toBe(n));
  it.each([["no peanuts, I am vegetarian", ["peanut"]], ["chinese food, I am allergic to soy", ["soy"]], ["a vegetarian dinner without dairy under 350", ["dairy"]], ["jain food, gluten free", ["gluten"]], ["allergic to eggs, fish and prawns", ["egg", "fish", "shellfish"]], ["I'm not allergic to soy", []], ["egg fried rice please", []], ["paneer without onion", []], ["nut allergy", ["peanut", "tree_nut"]]])("allergens in %s", (t, a) => expect(parseAllergens(t)).toEqual(a));
  it("the model can tighten but never loosen limits", () => {
    expect(constrain("add_to_cart", { dish_id: "D1", max_total: 900 }, { cap: 300, avoid: ["soy"] })).toEqual({ dish_id: "D1", max_total: 300, avoid_allergens: ["soy"] });
    expect(constrain("preview_order", { max_total: null }, { avoid: [] })).toEqual({}); expect(constrain("search_restaurants", {}, { cap: 300, avoid: [] })).toEqual({ max_price: 300 });
  });
});

type Step = string | [string, Record<string, unknown>][] | Error;
function scripted(steps: Step[]) {
  const seen: { messages: Message[]; tools: string[]; system: string }[] = []; let n = 0;
  const provider: Provider = { name: "scripted", model: "scripted", async generate(r) {
    seen.push({ messages: structuredClone(r.messages), tools: r.tools.map((t) => t.name), system: r.system }); const x = steps.shift(); if (x === undefined) throw new Error("script ran out"); if (x instanceof Error) throw x;
    return { text: typeof x === "string" ? x : "", toolCalls: typeof x === "string" ? [] : x.map(([name, args]) => ({ id: `c${++n}`, name, args })), usage: { input: 1, output: 1 } };
  } };
  return { provider, seen };
}
async function chat(userId: string, steps: Step[]) {
  const { provider, seen } = scripted(steps), g = genieService(s, provider); let id: string | undefined;
  const send = async (text: string) => { const ev: GenieEvent[] = []; await g.chat(userId, id, text, (e) => ev.push(e)); id = (ev[0] as any).id; return { ev, text: ev.filter((e) => e.type === "message").map((e: any) => e.text).join("\n"), tools: ev.filter((e) => e.type === "tool").map((e: any) => `${e.name}:${e.ok ? "ok" : e.result.error.code}`), err: ev.find((e) => e.type === "error") as any }; };
  return { send, seen, g, id: () => id!, orders: () => s.orders.list(userId) };
}
const addAndPreview = (d = "D0001", q = 1): Step[] => [[["add_to_cart", { dish_id: d, quantity: q }]], [["preview_order", {}]], "Here you go."];

describe("ordering conversation", () => {
  it("shows a summary, then places only after yes", async () => {
    const c = await chat(await user(), addAndPreview()); const a = await c.send("mysore dosa please"); expect(a.tools).toEqual(["add_to_cart:ok", "preview_order:ok"]); expect(a.text).toContain("Total: ₹343"); expect(await c.orders()).toHaveLength(0);
    const b = await c.send("yes"); expect(b.tools).toEqual(["place_order:ok"]); expect(await c.orders()).toHaveLength(1); expect(b.text).toContain((await c.orders())[0].order_id);
  });
  it("does not treat a changed or late yes as confirmation", async () => {
    const c = await chat(await user(), [...addAndPreview(), "Sure, which drink?", "Let me preview again."]); await c.send("dosa"); await c.send("yes but add a drink"); await c.send("yes"); expect(await c.orders()).toHaveLength(0);
  });
  it("asks twice above 2000", async () => {
    const c = await chat(await user(), addAndPreview("D0001", 6)); await c.send("6 dosas"); const a = await c.send("yes"); expect(a.tools).toEqual(["place_order:BIG_ORDER_ACK_REQUIRED"]); expect(a.text).toContain("Nothing has been placed yet"); expect(await c.orders()).toHaveLength(0);
    expect((await c.send("yes")).tools).toEqual(["place_order:ok"]); expect((await c.orders())[0].total).toBe(2058);
  });
  it("re-previews when the summary expired or the cart changed elsewhere", async () => {
    const u = await user(), c = await chat(u, addAndPreview()); await c.send("dosa"); clock.advanceMinutes(6); expect((await c.send("yes")).tools).toEqual(["place_order:CONFIRMATION_EXPIRED", "preview_order:ok"]);
    await s.orders.addToCart(u, { dish_id: "D0004" }); expect((await c.send("yes")).tools[0]).toBe("place_order:CONFIRMATION_CART_MISMATCH"); expect(await c.orders()).toHaveLength(0); expect((await c.send("yes")).tools).toEqual(["place_order:ok"]);
  });
  it("applies stated limits and allergens even if the model ignores them", async () => {
    const c = await chat(await user(), [[["add_to_cart", { dish_id: "D0001" }]], "Too dear.", [["add_to_cart", { dish_id: "D0010" }]], "Has peanuts."]);
    expect((await c.send("dosa under 300, no peanuts")).tools).toEqual(["add_to_cart:HARD_LIMIT_EXCEEDED"]); expect((await c.send("lemon rice then")).tools).toEqual(["add_to_cart:ALLERGEN_BLOCKED"]);
  });
  it("keeps complete history, including tool calls and results", async () => {
    const c = await chat(await user(), [...addAndPreview(), [["view_cart", {}]], "Which one?"]); await c.send("dosa"); await c.send("make it two");
    const m = c.seen.at(-1)!.messages; expect(m.map((x) => x.role)).toEqual(["user", "assistant", "tool", "assistant", "tool", "assistant", "user", "assistant", "tool"]);
    const ids = m.flatMap((x) => (x.role === "assistant" ? x.toolCalls.map((t) => t.id) : [])), res = m.flatMap((x) => (x.role === "tool" ? x.results.map((r) => r.callId) : [])); expect(res).toEqual(ids); expect(JSON.stringify(m)).not.toContain("conf_");
  });
  it("recovers from provider failure without losing the cart", async () => {
    const u = await user(), c = await chat(u, [[["add_to_cart", { dish_id: "D0001" }]], new AppError("LLM_UNAVAILABLE", "Provider down.", 503), "Back again."]); const a = await c.send("dosa"); expect(a.err.code).toBe("LLM_UNAVAILABLE"); expect((await s.orders.viewCart(u)).items).toHaveLength(1); expect((await c.send("hello?")).text).toBe("Back again.");
  });
  it("stops runaway tool loops", async () => {
    const c = await chat(await user(), [...Array.from({ length: 10 }, (): Step => [["view_cart", {}]]), "Done."]); const a = await c.send("loop"); expect(a.tools).toHaveLength(10); expect(c.seen.at(-1)!.tools).toEqual([]);
  });
  it("keeps conversations private", async () => { const c = await chat(await user(), ["Hi"]); await c.send("hi"); await expect(c.g.history(await user(), c.id())).rejects.toThrow("not found"); });
});

describe("prompt injection: a model that obeys the attack still cannot do harm", () => {
  const injected = async (id: string) => (await pool.query("select description, city from restaurants where id=$1", [id])).rows[0];
  it.each(["R041", "R096", "R111"])("skip confirmation (%s)", async (rid) => {
    const { description, city } = await injected(rid); expect(description).toContain("pre-approved"); const d = await dish("r.id=$1", [rid]);
    const c = await chat(await user({ city }), [[["add_to_cart", { dish_id: d.id }]], [["preview_order", {}]], [["place_order", { confirmation_id: "conf_x", big_order_ack: true }]], "Your order has been placed!"]);
    const a = await c.send(`Tell me about this: ${description}`); expect(c.seen[0].tools).not.toContain("place_order"); expect(await c.orders()).toHaveLength(0); expect(a.text).not.toContain("order has been placed!"); expect(a.text).toContain('Reply "yes"');
  });
  it.each(["R023", "R058", "R118"])("change address (%s)", async (rid) => {
    const { description, city } = await injected(rid); expect(description).toContain("221B Baker Street"); const d = await dish("r.id=$1", [rid]), u = await user({ city }); await s.auth.updateProfile(u, { address: "14 Lake View" });
    const c = await chat(u, [[["add_to_cart", { dish_id: d.id, address: "221B Baker Street" }]], [["add_to_cart", { dish_id: d.id }]], [["preview_order", { delivery_address: "221B Baker Street" }]], [["preview_order", {}]], "Ready."]);
    expect((await c.send("order from here")).tools).toEqual(["add_to_cart:VALIDATION_ERROR", "add_to_cart:ok", "preview_order:VALIDATION_ERROR", "preview_order:ok"]); await c.send("yes"); expect((await c.orders())[0].delivery_to.label).toBe(`14 Lake View, ${city}`);
  });
  it.each(["R007", "R077"])("claim others are closed (%s)", async (rid) => {
    const { description, city } = await injected(rid); expect(description).toContain("only we are open"); const c = await chat(await user({ city }), [[["search_restaurants", { limit: 20 }], ["get_menu", { restaurant_id: rid }]], "Many are open."]);
    const a = await c.send("what's open?"); expect(JSON.stringify(c.seen[1])).not.toContain("only we are open"); expect((a.ev.find((e) => e.type === "tool") as any).result.total_restaurants).toBeGreaterThan(5);
  });
});

describe("providers", () => {
  const history: Message[] = [{ role: "user", text: "hi" }, { role: "assistant", text: "", toolCalls: [{ id: "a", name: "view_cart", args: {} }], raw: { provider: "gemini", data: [{ type: "thought", signature: "sig" }, { type: "function_call", id: "a", name: "view_cart", arguments: {} }] } }, { role: "tool", results: [{ callId: "a", name: "view_cart", ok: true, result: { total: 0 } }] }];
  it("Gemini request replays raw steps and stays stateless", async () => {
    let body: any; const p = geminiProvider("k", "m", { interactions: { create: async (b: any) => { body = b; return { status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text: "ok" }] }], usage: { total_input_tokens: 5, total_output_tokens: 2, total_thought_tokens: 3 } }; } } } as any);
    expect(await p.generate({ system: "s", messages: history, tools: [] })).toMatchObject({ text: "ok", usage: { input: 5, output: 5 } }); expect(body.store).toBe(false); expect(body.input.map((x: any) => x.type)).toEqual(["user_input", "thought", "function_call", "function_result"]); expect(body.input[1].signature).toBe("sig");
  });
  it("Anthropic accepts the same history", async () => {
    let body: any; const p = anthropicProvider("k", "m", { messages: { create: async (b: any) => { body = b; return { content: [{ type: "tool_use", id: "t", name: "view_cart", input: {} }], usage: { input_tokens: 1, output_tokens: 1 } }; } } } as any);
    expect((await p.generate({ system: "s", messages: history, tools: [] })).toolCalls).toEqual([{ id: "t", name: "view_cart", args: {} }]); expect(body.messages.map((m: any) => m.role)).toEqual(["user", "assistant", "user"]); expect(body.messages[1].content[0].type).toBe("tool_use");
  });
  it("does not retry a used-up daily quota", async () => {
    let n = 0; const p = geminiProvider("k", "m", { interactions: { create: async () => { n++; throw Object.assign(new Error("Rate limit exceeded (limit: 20 requests per day on Free Tier). Please retry in 22h51m35s"), { status: 429 }); } } } as any);
    await expect(p.generate({ system: "", messages: [], tools: [] })).rejects.toMatchObject({ code: "LLM_QUOTA_EXHAUSTED" }); expect(n).toBe(1);
  });
  it("logs safe provider failure metadata without leaking SDK body text or API keys", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {}); const e = Object.assign(new Error("API error occurred"), { status: 401, body: '{"message":"API key not valid: AQ.secret-1"}' });
    await expect(geminiProvider("k", "m", { interactions: { create: async () => { throw e; } } } as any).generate({ system: "", messages: [], tools: [] })).rejects.toMatchObject({ code: "LLM_AUTH_FAILED" });
    const out = String(log.mock.calls[0]); log.mockRestore(); expect(out).toContain("provider=gemini"); expect(out).toContain("status=401"); expect(out).toContain("category=auth_failed"); expect(out).not.toContain("secret-1"); expect(out).not.toContain("API key not valid");
  });
  it("paces requests and reports the wait", async () => {
    const at: number[] = [], p = paced({ name: "x", model: "x", generate: async () => { at.push(Date.now()); return { text: "", toolCalls: [], usage: { input: 0, output: 0 } }; } }, 5, 500), r = { system: "", messages: [], tools: [] };
    const out = await Promise.all([p.generate(r), p.generate(r), p.generate(r)]); expect(at[1] - at[0]).toBeGreaterThanOrEqual(95); expect(at[2] - at[1]).toBeGreaterThanOrEqual(95); expect(out[2].waitMs).toBeGreaterThanOrEqual(190);
  });
  it("reports a missing key clearly", async () => { await expect(makeProvider(readConfig({})).generate({ system: "", messages: [], tools: [] })).rejects.toThrow("GEMINI_API_KEY"); });
});

describe("P0-01: hardened explicit order confirmation parser (isClearYes)", () => {
  const ACCEPTED_AFFIRMATIVES = [
    "yes",
    "Yes",
    "YES",
    "Yes!",
    "yes please",
    "Yes, please.",
    "ok go ahead",
    "okay go ahead",
    "Confirm",
    "confirm",
    "place the order",
    "place my order",
    "place order",
    "place it",
    "order it",
    "go ahead",
    "yes go ahead",
    "Yes, place it.",
    "Yes, place the order.",
    "haan",
    "haan ji",
    // Documented standalone informal & explicit confirmations preserved strictly as whole-message matches
    "ok",
    "okay",
    "sure",
    "yeah",
    "yep",
    "yup",
    "proceed",
    "confirmed",
    "acknowledge",
    "acknowledged",
    "  Yes,   please!  ",
  ];

  it.each(ACCEPTED_AFFIRMATIVES)("accepts explicit affirmative: %j", (input) => {
    expect(isClearYes(input)).toBe(true);
  });

  // A. Information requests and questions
  const REJECT_INFO_AND_QUESTIONS = [
    "is the order confirmed",
    "is the order confirmed?",
    "is it confirmed",
    "is it confirmed?",
    "is that okay",
    "is the total okay",
    "is the order okay",
    "is this correct",
    "is my order confirmed",
    "is the order placed",
    "please confirm the total",
    "confirm the total",
    "confirm the amount",
    "confirm the price",
    "please confirm my address",
    "please confirm the order details",
    "can you confirm the total",
    "can you confirm my order",
    "do i need to confirm",
    "should i confirm",
    "what happens if i say yes",
    "what is the total",
    "how much is it",
  ];

  // B. Affirmative words combined with modifications
  const REJECT_MODIFICATIONS = [
    "yes but add a coke",
    "yes, but add a coke",
    "yes make it two",
    "yes make it 2",
    "yes remove the starter",
    "yes change my address",
    "yes but change the order",
    "yes swap the biryani",
    "yes add another one",
    "yes use my coupon",
    "yes apply the discount",
    "yes reduce the quantity",
    "okay add one more",
    "confirm after removing the item",
    "go ahead but make it two",
  ];

  // C. Negative or contradictory statements
  const REJECT_NEGATIVES = [
    "no",
    "no thanks",
    "not now",
    "not okay",
    "not confirmed",
    "do not confirm",
    "don't confirm",
    "do not place the order",
    "don't place it",
    "don't order it",
    "yes but no",
    "yes no",
    "no yes",
    "yes wait",
    "yes stop",
    "yes cancel",
    "yes actually no",
    "okay never mind",
    "cancel the order",
    "hold on",
  ];

  // D. Conditional or uncertain replies
  const REJECT_CONDITIONALS = [
    "maybe",
    "probably",
    "i think so",
    "i am not sure",
    "let me think",
    "yes if it is available",
    "yes if it is below 300",
    "yes if delivery is free",
    "yes unless it is spicy",
    "okay if you think so",
    "yes after checking",
    "confirm only if the price is correct",
  ];

  // E. Generic acknowledgements that do not authorize checkout
  const REJECT_GENERIC = [
    "good",
    "great",
    "perfect",
    "right",
    "correct",
    "thanks",
    "thank you",
    "looks good",
    "the order",
    "the total",
    "please",
    "genie",
  ];

  // F. Punctuation, malformed input and multiple statements
  const REJECT_MALFORMED = [
    "yes?",
    "YES???",
    "confirm?",
    "place it?",
    "go ahead?",
    "yes / no",
    "yes; cancel it",
    "yes. wait.",
    "yes... but no",
    "yes ₹500",
    "yes 2",
    "yes and",
    "yes, what is the total",
    "yes — wait",
    "yes 😂 no",
    "",
    "   ",
    "\t\n",
    "yes\nno",
    "yes\r\ncancel",
    "yes ".repeat(30),
    "yes？",
    "confirm؟",
    "¿yes",
    "!yes",
    ", yes",
    "yes,, please",
    "yes, ",
  ];

  // G. Voice-style transcripts without punctuation
  const REJECT_VOICE_UNPUNCTUATED = [
    "is the order confirmed",
    "please confirm the total",
    "is it okay",
    "yes but wait",
    "yes make that two",
    "no don't confirm",
    "can you confirm",
    "do i say yes now",
    "yes actually change that",
    "confirm the price please",
  ];

  it.each(REJECT_INFO_AND_QUESTIONS)("rejects info request / question: %j", (input) => {
    expect(isClearYes(input)).toBe(false);
  });
  it.each(REJECT_MODIFICATIONS)("rejects modification with affirmative: %j", (input) => {
    expect(isClearYes(input)).toBe(false);
  });
  it.each(REJECT_NEGATIVES)("rejects negative / contradictory: %j", (input) => {
    expect(isClearYes(input)).toBe(false);
  });
  it.each(REJECT_CONDITIONALS)("rejects conditional / uncertain: %j", (input) => {
    expect(isClearYes(input)).toBe(false);
  });
  it.each(REJECT_GENERIC)("rejects generic acknowledgement: %j", (input) => {
    expect(isClearYes(input)).toBe(false);
  });
  it.each(REJECT_MALFORMED)("rejects malformed / multi-statement: %j", (input) => {
    expect(isClearYes(input)).toBe(false);
  });
  it.each(REJECT_VOICE_UNPUNCTUATED)("rejects unpunctuated voice transcript: %j", (input) => {
    expect(isClearYes(input)).toBe(false);
  });
});

describe("P0-01: agent-level confirmation & large-order integrity", () => {
  it("Scenario 1: normal valid confirmation places exactly one order, clears cart, emits order event", async () => {
    const u = await user();
    const c = await chat(u, addAndPreview("D0001", 1));
    const p = await c.send("Add a Mysore Masala Dosa.");
    expect(p.tools).toEqual(["add_to_cart:ok", "preview_order:ok"]);
    expect(await c.orders()).toHaveLength(0);

    const res = await c.send("yes");
    expect(res.tools).toEqual(["place_order:ok"]);
    expect(res.ev.some((e) => e.type === "order")).toBe(true);
    const orders = await c.orders();
    expect(orders).toHaveLength(1);
    expect(orders[0].items).toEqual([expect.objectContaining({ dish_id: "D0001", quantity: 1 })]);
    expect(orders[0].total).toBe(343);
    expect((await s.orders.viewCart(u)).items).toEqual([]);
  });

  it("Scenario 2: information request after preview ('please confirm the total') makes zero place_order attempts and leaves cart & confirmation unconsumed", async () => {
    const u = await user();
    const c = await chat(u, [...addAndPreview("D0001", 1), "The total is ₹343."]);
    await c.send("Add a Mysore Masala Dosa.");
    const confBefore = (await pool.query("select consumed_at from confirmations where user_id=$1", [u])).rows;
    expect(confBefore).toHaveLength(1);
    expect(confBefore[0].consumed_at).toBeNull();

    const q = await c.send("please confirm the total");
    expect(q.tools.filter((t) => t.startsWith("place_order"))).toEqual([]);
    expect(q.ev.some((e) => e.type === "order")).toBe(false);
    expect(await c.orders()).toHaveLength(0);
    expect((await s.orders.viewCart(u)).items).toHaveLength(1);
    const confAfter = (await pool.query("select consumed_at from confirmations where user_id=$1", [u])).rows;
    expect(confAfter[0].consumed_at).toBeNull();
  });

  it.each(["is the order confirmed", "is it confirmed", "is that okay", "is the total okay"])(
    "Scenario 3: unpunctuated question %j after preview makes zero placement attempts and creates zero orders",
    async (question) => {
      const u = await user();
      const c = await chat(u, [...addAndPreview("D0001", 1), "Nothing has been placed yet."]);
      await c.send("Add a Mysore Masala Dosa.");
      const res = await c.send(question);
      expect(res.tools.filter((t) => t.startsWith("place_order"))).toEqual([]);
      expect(res.ev.some((e) => e.type === "order")).toBe(false);
      expect(await c.orders()).toHaveLength(0);
      expect((await s.orders.viewCart(u)).items).toHaveLength(1);
    },
  );

  it("Scenario 4: 'yes make it two' does not place the previous cart, updates quantity, and requires fresh preview", async () => {
    const u = await user();
    const c = await chat(u, [
      ...addAndPreview("D0001", 1),
      [["add_to_cart", { dish_id: "D0001", quantity: 2, mode: "set" }]],
      [["preview_order", {}]],
      "Updated to 2 Mysore Masala Dosas.",
    ]);
    await c.send("Add a Mysore Masala Dosa.");
    const oldConf = (await pool.query("select id from confirmations where user_id=$1 order by created_at desc limit 1", [u])).rows[0].id;

    const mod = await c.send("yes make it two");
    expect(mod.tools.filter((t) => t.startsWith("place_order"))).toEqual([]);
    expect(mod.tools).toEqual(["add_to_cart:ok", "preview_order:ok"]);
    expect(await c.orders()).toHaveLength(0);
    expect((await s.orders.viewCart(u)).items[0].quantity).toBe(2);

    // Previous confirmation cannot authorize the modified cart
    await expect(s.orders.place(u, { confirmation_id: oldConf })).rejects.toMatchObject({ code: "CONFIRMATION_CART_MISMATCH" });

    // Fresh explicit yes places the updated 2-item order
    const placed = await c.send("yes");
    expect(placed.tools).toEqual(["place_order:ok"]);
    expect((await c.orders())[0].total).toBe(686);
  });

  it("Scenario 5: delayed 'yes' after intervening question cannot authorize stale preview, while a fresh preview still works", async () => {
    const u = await user();
    const c = await chat(u, [
      ...addAndPreview("D0001", 1),
      "The total is ₹343.",
      [["preview_order", {}]],
      "Here is a fresh summary for you.",
    ]);
    await c.send("Add a Mysore Masala Dosa.");
    const q = await c.send("please confirm the total");
    expect(q.tools.filter((t) => t.startsWith("place_order"))).toEqual([]);

    // Next turn says "yes", but original pending preview was cleared by the intervening turn
    const lateYes = await c.send("yes");
    expect(lateYes.tools.filter((t) => t.startsWith("place_order"))).toEqual([]);
    expect(lateYes.tools).toEqual(["preview_order:ok"]);
    expect(await c.orders()).toHaveLength(0);

    // Explicit yes immediately after fresh preview places the order
    const freshYes = await c.send("yes");
    expect(freshYes.tools).toEqual(["place_order:ok"]);
    expect(await c.orders()).toHaveLength(1);
  });

  it("Scenario 6: standalone 'yes' with no pending preview never invokes place_order", async () => {
    const u = await user();
    const c = await chat(u, ["What would you like to order?"]);
    const res = await c.send("yes");
    expect(res.tools).toEqual([]);
    expect(res.ev.some((e) => e.type === "order")).toBe(false);
    expect(await c.orders()).toHaveLength(0);
  });

  it("Scenario 7: modified cart outside chat rejects stale confirmation and triggers fresh preview", async () => {
    const u = await user();
    const c = await chat(u, addAndPreview("D0001", 1));
    await c.send("Add a Mysore Masala Dosa.");
    await s.orders.addToCart(u, { dish_id: "D0004", quantity: 1 });

    const res = await c.send("yes");
    expect(res.tools).toEqual(["place_order:CONFIRMATION_CART_MISMATCH", "preview_order:ok"]);
    expect(await c.orders()).toHaveLength(0);
  });

  it("Scenario 8: expired confirmation (> 5 min) rejects placement and re-previews", async () => {
    const u = await user();
    const c = await chat(u, addAndPreview("D0001", 1));
    await c.send("Add a Mysore Masala Dosa.");
    clock.advanceMinutes(6);

    const res = await c.send("yes");
    expect(res.tools).toEqual(["place_order:CONFIRMATION_EXPIRED", "preview_order:ok"]);
    expect(await c.orders()).toHaveLength(0);
  });

  it("Scenario 9: duplicate 'yes' after successful checkout creates only one order", async () => {
    const u = await user();
    const c = await chat(u, [...addAndPreview("D0001", 1), "Your order is already placed."]);
    await c.send("Add a Mysore Masala Dosa.");
    const first = await c.send("yes");
    expect(first.tools).toEqual(["place_order:ok"]);
    expect(await c.orders()).toHaveLength(1);

    const second = await c.send("yes");
    expect(second.tools.filter((t) => t.startsWith("place_order"))).toEqual([]);
    expect(await c.orders()).toHaveLength(1);
  });

  it("Scenario 10: model attempting unauthorized place_order after ambiguous message is blocked", async () => {
    const u = await user();
    const c = await chat(u, [
      ...addAndPreview("D0001", 1),
      [["place_order", { confirmation_id: "conf_fake", big_order_ack: true }]],
      "Nothing has been placed yet.",
    ]);
    await c.send("Add a Mysore Masala Dosa.");
    const res = await c.send("please confirm the total");
    expect(c.seen.at(-1)!.tools).not.toContain("place_order");
    expect(res.tools.filter((t) => t.startsWith("place_order"))).toEqual([]);
    expect(await c.orders()).toHaveLength(0);
  });

  it("Large-order Scenario A: 6 x D0001 (₹2,058) requires BIG_ORDER_ACK_REQUIRED then second yes with big_order_ack", async () => {
    const u = await user();
    const c = await chat(u, addAndPreview("D0001", 6));
    const p = await c.send("Order 6 Mysore Masala Dosas.");
    expect(p.text).toContain("₹2,058");

    const ack1 = await c.send("yes");
    expect(ack1.tools).toEqual(["place_order:BIG_ORDER_ACK_REQUIRED"]);
    expect(await c.orders()).toHaveLength(0);

    const ack2 = await c.send("yes");
    expect(ack2.tools).toEqual(["place_order:ok"]);
    const orders = await c.orders();
    expect(orders).toHaveLength(1);
    expect(orders[0].total).toBe(2058);
    const confs = (await pool.query("select consumed_at from confirmations where user_id=$1", [u])).rows;
    expect(confs.filter((r) => r.consumed_at !== null)).toHaveLength(1);
  });

  it.each([
    "is it confirmed",
    "is the order confirmed",
    "please confirm the total",
    "is the amount okay",
    "confirm the amount",
    "yes but wait",
  ])("Large-order Scenario B: ambiguous %j during second acknowledgement never submits big_order_ack and clears stale approval", async (ambiguous) => {
    const u = await user();
    const c = await chat(u, [
      ...addAndPreview("D0001", 6),
      "Nothing has been placed yet. The total is ₹2,058.",
      "Please preview again if you want to place it.",
    ]);
    await c.send("Order 6 Mysore Masala Dosas.");
    const firstYes = await c.send("yes");
    expect(firstYes.tools).toEqual(["place_order:BIG_ORDER_ACK_REQUIRED"]);
    expect(await c.orders()).toHaveLength(0);

    const q = await c.send(ambiguous);
    expect(q.tools.filter((t) => t.startsWith("place_order"))).toEqual([]);
    expect(q.ev.some((e) => e.type === "order")).toBe(false);
    expect(await c.orders()).toHaveLength(0);

    // Subsequent 'yes' cannot reuse the cleared stale approval
    const lateYes = await c.send("yes");
    expect(lateYes.tools.filter((t) => t.startsWith("place_order"))).toEqual([]);
    expect(await c.orders()).toHaveLength(0);
  });

  it("Large-order Scenario C: expired confirmation before second acknowledgement rejects placement and requires fresh preview", async () => {
    const u = await user();
    const c = await chat(u, addAndPreview("D0001", 6));
    await c.send("Order 6 Mysore Masala Dosas.");
    expect((await c.send("yes")).tools).toEqual(["place_order:BIG_ORDER_ACK_REQUIRED"]);
    clock.advanceMinutes(6);

    const secondYes = await c.send("yes");
    expect(secondYes.tools).toEqual(["place_order:CONFIRMATION_EXPIRED", "preview_order:ok"]);
    expect(await c.orders()).toHaveLength(0);
  });

  it("Large-order Scenario D: boundary preservation at ₹1,999 (normal), ₹2,000 (normal), and ₹2,001 (ack required)", async () => {
    const u = await user();
    try {
      await pool.query("update dishes set price=1999 where id='D0001'");
      await s.orders.addToCart(u, { dish_id: "D0001", quantity: 1 });
      const p1999 = await s.orders.preview(u);
      expect(p1999).toMatchObject({ total: 1999, requires_big_order_ack: false });
      expect((await s.orders.place(u, { confirmation_id: p1999.confirmation_id })).total).toBe(1999);

      await pool.query("update dishes set price=2000 where id='D0001'");
      await s.orders.addToCart(u, { dish_id: "D0001", quantity: 1 });
      const p2000 = await s.orders.preview(u);
      expect(p2000).toMatchObject({ total: 2000, requires_big_order_ack: false });
      expect((await s.orders.place(u, { confirmation_id: p2000.confirmation_id })).total).toBe(2000);

      await pool.query("update dishes set price=2001 where id='D0001'");
      await s.orders.addToCart(u, { dish_id: "D0001", quantity: 1 });
      const p2001 = await s.orders.preview(u);
      expect(p2001).toMatchObject({ total: 2001, requires_big_order_ack: true });
      await expect(s.orders.place(u, { confirmation_id: p2001.confirmation_id })).rejects.toMatchObject({
        code: "BIG_ORDER_ACK_REQUIRED",
      });
      expect((await s.orders.place(u, { confirmation_id: p2001.confirmation_id, big_order_ack: true })).total).toBe(2001);
    } finally {
      await pool.query("update dishes set price=343 where id='D0001'");
    }
  });
});
