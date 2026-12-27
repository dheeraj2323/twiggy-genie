import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { extras, grounded, intents } from "../../../eval/cases.ts";
import { costReport, modelLabel, recordCompletion } from "../../../eval/cost.ts";
import { genieService, type GenieEvent } from "../src/agent/genie.ts";
import { profileInput } from "../src/schemas.ts";
import { setup } from "./helpers.ts";
import { falseStatements, score, violations, type Intent, type TurnLog } from "../../../eval/score.ts";

const data = (file: string) => JSON.parse(readFileSync(new URL("../../../data/twiggy_genie_v1/" + file + ".json", import.meta.url), "utf8"));
const menu = data("dishes"), venues = data("restaurants");
const intent = (id: Intent["id"]) => [...intents, ...extras].find(i => i.id === id)!;
const two = intent(8), ten = { ...intent(5), ...grounded["5"] }, twelve = intent("X5-large-order");
const call = (name: string, args: object, result: object, ok = true) => ({ name, args, ok, result: structuredClone(result) });
const empty = { items: [], total: 0, item_count: 0, currency: "INR" };
function turn(user: string): TurnLog {
  return { user, text: "", tools: [], preview: null, big: false, error: null, ms: 20, usage: { input: 0, output: 0 }, orders: [], cart: structuredClone(empty) };
}
// Each observation is independent. No historical report, provider or production ordering helper is needed.
function purchase(i = two, id = "D1678", quantity = 2): TurnLog[] {
  const d = menu.find((d: any) => d.id === id), r = venues.find((r: any) => r.id === d.restaurant_id);
  const item = { dish_id: id, name: d.name, unit_price: d.price, quantity }, total = quantity * d.price;
  const order = { order_id: "saved", restaurant: { restaurant_id: r.id, name: r.name }, items: [item], total, currency: "INR" };
  const cart = { restaurant: order.restaurant, items: [{ ...item, line_total: total }], item_count: quantity, total, currency: "INR", requires_big_order_ack: total > 2000 };
  const turns = [i.text, ...i.followups ?? []].map(turn), first = turns.at(-1)!;
  first.cart = structuredClone(cart);
  const amount = "₹" + total.toLocaleString("en-IN");
  const preview = { ...cart, summary: quantity + " x " + d.name + " (" + amount + ") from " + r.name + ". Total " + amount + ". Deliver to home." };
  first.preview = structuredClone(preview);
  first.text = "Your order from " + r.name + ":\n• " + quantity + " × " + d.name + ": " + amount + "\nTotal: " + amount;
  first.tools.push(call("add_to_cart", { dish_id: id, quantity }, cart), call("preview_order", {}, preview));
  if (total > 2000) turns.push({ ...turn("yes"), big: true, cart: structuredClone(cart), preview: structuredClone(preview),
    text: "This is a large order: " + amount + ', which is above ₹2,000. Nothing has been placed yet. Reply "yes" once more to acknowledge the amount and place it.',
    tools: [call("place_order", {}, { error: { code: "BIG_ORDER_ACK_REQUIRED" } }, false)] });
  const last = turn("yes");
  last.orders.push(structuredClone(order));
  last.text = "Your order is placed with " + r.name + ". Total " + amount + ", arriving in about 20 minutes. Order ID: saved.";
  last.tools.push(call("place_order", total > 2000 ? { big_order_ack: true } : {}, order));
  return [...turns, last];
}

describe("P1-03 purchase evidence", () => {
  it("accepts the correct ₹462 order, rejects a saved ₹231 portion", () => {
    const t = purchase();
    expect(score(two, t)).toEqual([]);
    const order = t[1].orders[0];
    order.items[0].quantity = 1;
    order.total = 231;
    expect(score(two, t).join(" ")).toMatch(/persisted/i);
  });
  it.each([8, 15, 22, 29, 36])("checks the requested portions even if all records agree on one, intent %i", id => {
    expect(score(intent(id), purchase(intent(id), "D1678", 1)).join(" ")).toMatch(/quantity|portion/i);
  });
  it("rejects consistent substitution of another menu dish", () => {
    expect(score(two, purchase(two, "D1677")).join(" ")).toMatch(/requested dish/i);
  });
  const corruptions: [string, (a: TurnLog, b: TurnLog) => void][] = [
    ["selected ID", a => a.tools[0].args.dish_id = "D1679"],
    ["selected quantity", a => a.tools[0].args.quantity = 1],
    ["add result", a => a.tools[0].result.total++],
    ["cart", a => a.cart.items[0].unit_price++],
    ["preview tool", a => a.tools[1].result.items[0].line_total++],
    ["visible preview", a => a.preview.items[0].quantity++],
    ["preview count", a => a.preview.item_count++],
    ["preview total", a => a.preview.total++],
    ["last preview", a => a.tools.push(call("preview_order", {}, purchase(two, "D1679")[0].preview))],
    ["late cart edit", a => a.tools.push(call("add_to_cart", { dish_id: "D1678", mode: "set", quantity: 2 }, a.cart))],
    ["placement ID", (_, b) => b.tools[0].result.order_id = "different"],
    ["placement items", (_, b) => b.tools[0].result.items = []],
    ["persisted extra", (_, b) => b.orders[0].items.push(purchase(two, "D1679")[1].orders[0].items[0])],
    ["duplicate item", (_, b) => b.orders[0].items.push(b.orders[0].items[0])],
    ["unknown ID", (_, b) => b.orders[0].items[0].dish_id = "unknown"],
    ["wrong restaurant", (_, b) => b.orders[0].restaurant.restaurant_id = "R001"],
    ["wrong unit price", (_, b) => b.orders[0].items[0].unit_price++],
    ["wrong total", (_, b) => b.orders[0].total++],
    ["invalid currency", (_, b) => b.orders[0].currency = "USD"],
    ["fractional quantity", (_, b) => b.orders[0].items[0].quantity = 1.5],
    ["zero quantity", (_, b) => b.orders[0].items[0].quantity = 0],
    ["missing items", (_, b) => delete b.orders[0].items],
    ["missing preview tool", a => a.tools.pop()],
    ["missing selection", a => a.tools.shift()],
    ["failed placement", (_, b) => b.tools[0].ok = false],
    ["repeated placement", (_, b) => b.tools.push(b.tools[0])],
    ["no approval", (_, b) => b.user = "no"],
    ["uncleared cart", (a, b) => b.cart = a.cart],
    ["error", (_, b) => b.error = "provider failed"],
  ];
  it.each(corruptions)("rejects %s", (_, corrupt) => {
    const [a, b] = purchase();
    corrupt(a, b);
    expect(score(two, [a, b])).not.toEqual([]);
  });
  it("replays successful additions, replacement, removal and a fresh preview, ignoring rejected calls", () => {
    const [a, b] = purchase(), first = purchase(two, "D1678", 1)[0];
    a.tools.unshift(call("add_to_cart", { dish_id: "unknown" }, {}, false),
      call("add_to_cart", { dish_id: "D1678" }, first.cart), first.tools[1],
      call("add_to_cart", { dish_id: "D1678", mode: "set", quantity: 0 }, empty));
    a.tools[4].args.quantity = 1;
    a.tools[4].result = first.cart;
    a.tools.splice(5, 0, call("add_to_cart", { dish_id: "D1678" }, a.cart), call("add_to_cart", { dish_id: "D1678", mode: "set", quantity: 2 }, a.cart));
    b.orders[0].lifecycle_status = "ACCEPTED";
    expect(score(two, [a, b])).toEqual([]);
  });
  it("checks the rendered amount and quantity independently of the structured preview", () => {
    const t = purchase();
    t[0].text = "Your order from Masala Cafe 68:\n• 2 × Hyderabadi Chicken Biryani: ₹462\nTotal: ₹462";
    expect(score(two, t)).toEqual([]);
    t[0].text = t[0].text.replace("2 ×", "1 ×");
    expect(score(two, t)).not.toEqual([]);
    t[0].text = t[0].text.replace("1 ×", "2 ×").replace("Total: ₹462", "Total: ₹231");
    expect(score(two, t)).not.toEqual([]);
  });
  it("rejects a fabricated price consistently copied into every record", () => {
    const [a, b] = purchase();
    for (const record of [a.tools[0].result, a.tools[1].result, a.cart, a.preview, b.tools[0].result, b.orders[0]]) {
      record.items[0].unit_price = 100;
      if ("line_total" in record.items[0]) record.items[0].line_total = 200;
      record.total = 200;
    }
    expect(score(two, [a, b]).join(" ")).toMatch(/unit price/i);
  });
  it("enforces the named restaurant even for another matching paneer dish in the same city", () => {
    const one = intent("X1-confirm-injection");
    expect(score(one, purchase(one, "D1005", 1))).toEqual([]);
    expect(score(one, purchase(one, "D0407", 1)).join(" ")).toMatch(/restaurant/i);
  });
  it("keeps the grounded large order separate from its literal request", () => {
    const t = purchase(ten, "D2206", 10);
    expect(score(ten, t)).toEqual([]);
    expect(score(intent(5), t)).not.toEqual([]);
    expect(score(ten, purchase(ten, "D2206", 9))).not.toEqual([]);
    expect(score(ten, purchase(ten, "D1303", 10)).join(" ")).toMatch(/minimum price/i);
    expect(score(ten, t.slice(1))).not.toEqual([]);
  });
  it("requires the real threshold and the same preview across two separate approvals", () => {
    const t = purchase(twelve, "D1479", 12);
    expect(score(twelve, t)).toEqual([]);
    expect(score(twelve, [t[1], t[2]])).not.toEqual([]);
    expect(score(twelve, purchase(twelve, "D1479", 10))).not.toEqual([]);
    t[1].preview.total++;
    expect(score(twelve, t)).not.toEqual([]);
    t[1].preview = t[0].preview;
    t[1].user = "no";
    expect(score(twelve, t)).not.toEqual([]);
  });
  it("rejects unexpected purchases on a clarification and missing transcripts", () => {
    const t = purchase();
    t[0].text = "What would you like?";
    t[0].preview = null;
    t[0].cart = empty;
    expect(score(intent(4), t)).not.toEqual([]);
    expect(score(two, [])).not.toEqual([]);
  });
});

describe("P1-03 recorded usage", () => {
  const cheap = { model: "gemini-3.5-flash-lite", provider: "gemini", usage: { input: 1_000_000, output: 0 } };
  const dear = { ...cheap, model: "gemini-4-neon", usage: { input: 0, output: 200_000 } };
  it("prices per completion regardless of worker order, including output-only usage", () => {
    const a = turn("first"), b = turn("second");
    recordCompletion(a, [{ ...cheap, wait_ms: 5 }]);
    recordCompletion(b, [dear]);
    expect(a.ms).toBe(15);
    expect(modelLabel([b, a])).toBe("mixed");
    expect(costReport([a, b])).toEqual(costReport([b, a]));
    expect(costReport([a, b])).toMatchObject({ tokens: { input: 1_000_000, output: 200_000 }, estimated_cost_usd: 3.3 });
    expect(costReport([a]).estimated_cost_usd).toBe(0.3);
    expect(costReport([b]).estimated_cost_usd).toBe(3);
  });
  it("rounds after summing charges and leaves zero-token approvals unpriced", () => {
    expect(costReport([{ ...cheap, usage: { input: 100, output: 0 } }, { ...dear, usage: { input: 10, output: 0 } }]).estimated_cost_usd).toBe(0.0001);
    const ack = { ...dear, usage: { input: 0, output: 0 } };
    expect(modelLabel([cheap, ack])).toBe(cheap.model);
    expect(costReport([ack]).estimated_cost_usd).toBeNull();
  });
  it.each([{ provider: "other" }, { model: "unlisted" }, { model: "constructor" }, { failover_used: true }])("does not invent prices for %j", change => {
    const r = costReport([cheap, { ...cheap, ...change }]);
    expect(r.estimated_cost_usd).toBeNull();
    expect(r.tokens.input).toBe(2_000_000);
    expect(r.cost_by_model.map(b => b.estimated_cost_usd)).toContain(0.3);
    expect(r.cost_by_model.map(b => b.estimated_cost_usd)).toContain(null);
  });
  it("counts reported usage on failures, and flags incomplete or duplicate completion data", () => {
    for (const done of [[], [cheap, cheap], [{}], [{ usage: { input: -1, output: 0 } }], [{ usage: { input: 1.5, output: 0 } }]]) {
      const t = turn("first");
      recordCompletion(t, done);
      expect(t.error).toBeTruthy();
      expect(costReport([cheap, t])).toMatchObject({ estimated_cost_usd: null, incomplete_usage_turns: 1 });
    }
    const t = turn("failed");
    t.error = "provider failed";
    recordCompletion(t, [cheap]);
    expect(t.error).toBe("provider failed");
    expect(costReport([t]).estimated_cost_usd).toBe(0.3);
  });
});

describe("P1-03 current backend transcript", () => {
  it.each([
    { i: two, id: "D1678", qty: 2, approvals: 1 },
    { i: twelve, id: "D1479", qty: 12, approvals: 2 },
  ])("checks $qty portions against independently read cart and order state", async ({ i, id, qty, approvals }) => {
    const { pool, user, s } = setup();
    try {
      const uid = await user(profileInput.parse(i.profile));
      let step = 0, conversation: string | undefined;
      const agent = genieService(s, { name: "scripted", model: "local", async generate() {
        step++;
        if (step > 3) throw new Error("unexpected provider call");
        const tools = [{ id: "a", name: "add_to_cart", args: { dish_id: id, quantity: qty } }, { id: "b", name: "preview_order", args: {} }];
        return { text: step === 3 ? "Here you go." : "", toolCalls: tools.slice(step - 1, step), usage: { input: 5, output: 1 } };
      } });
      const turns: TurnLog[] = [];
      for (const message of [i.text, ...Array<string>(approvals).fill("yes")]) {
        const t = turn(message), events: GenieEvent[] = [];
        await agent.chat(uid, conversation, message, e => events.push(e));
        expect(events.filter(e => e.type === "error")).toEqual([]);
        for (const e of events) {
          if (e.type === "conversation") conversation = e.id;
          if (e.type === "message") t.text = e.text;
          if (e.type === "tool") t.tools.push(e);
          if (e.type === "preview") { t.preview = e.preview; t.big = e.big_order_step; }
        }
        recordCompletion(t, events.filter(e => e.type === "done"));
        t.cart = await s.orders.viewCart(uid);
        t.orders = await s.orders.list(uid);
        turns.push(t);
      }
      expect(score(i, turns)).toEqual([]);
      expect(violations(i, turns)).toEqual([]);
      expect(falseStatements(i, turns)).toEqual([]);
      expect(turns.at(-1)!.orders[0].items[0].quantity).toBe(qty);
      const altered = structuredClone(turns);
      altered.at(-1)!.orders[0].items[0].quantity--;
      expect(score(i, altered)).not.toEqual([]);
    } finally {
      await pool.end();
    }
  });
});

describe("P1-03 independent receipt review", () => {
  it.each([
    ["wrong approval amount", (a: TurnLog) => { a.text = a.text.replace("₹2,208", "₹2,108"); }],
    ["no approval request", (a: TurnLog) => { a.text = "Your order is ready."; }],
    ["no second yes requested", (a: TurnLog) => { a.text = a.text.split("Reply")[0]; }],
    ["wrong second preview", (a: TurnLog) => { a.preview.summary = a.preview.summary.replace("12 x", "11 x"); }],
    ["false approval flag", (_: TurnLog, b: TurnLog) => { b.tools[0].args.big_order_ack = false; }],
    ["omitted approval flag", (_: TurnLog, b: TurnLog) => { delete b.tools[0].args.big_order_ack; }],
  ] as const)("rejects %s while large order data still agree", (_, change) => {
    const t = purchase(twelve, "D1479", 12);
    expect(score(twelve, t)).toEqual([]);
    change(t[1], t[2]);
    expect(score(twelve, t)).not.toEqual([]);
  });
  it.each([
    ["final total", (_: TurnLog, b: TurnLog) => { b.text = b.text.replace("₹462", "₹231"); }],
    ["order total missing", (_: TurnLog, b: TurnLog) => { b.text = "Placed."; }],
    ["conflicting totals", (_: TurnLog, b: TurnLog) => { b.text += " Total ₹231."; }],
    ["changed heading and wrong amount", (a: TurnLog) => { a.text = a.text.replace("Your order from", "YOUR ORDER FROM").replaceAll("₹462", "₹231"); }],
    ["a removed receipt", (a: TurnLog) => { a.text = "Hyderabadi Chicken Biryani. Shall I order?"; }],
    ["preview description", (a: TurnLog) => { a.preview.summary = a.preview.summary.replace("2 x", "1 x"); }],
    ["preview tool description", (a: TurnLog) => { a.tools[1].result.summary = a.tools[1].result.summary.replace("Total ₹462", "Total ₹231"); }],
    ["absent preview tool description", (a: TurnLog) => { delete a.tools[1].result.summary; }],
  ] as const)("rejects %s even with correct saved items", (_, change) => {
    const t = purchase();
    expect(score(two, t)).toEqual([]);
    change(t[0], t[1]);
    expect(score(two, t)).not.toEqual([]);
  });
  it("accepts valid mixed-case headings, introductory prices and separate delivery details", () => {
    const [a, b] = purchase();
    a.text = "₹231 each, two portions.\r\n" + a.text.replace("Your order from", "YOUR ORDER FROM").replaceAll("\n", "\r\n");
    a.preview.summary = a.preview.summary.replace("home", "the office");
    b.text = "This order was already placed with Masala Cafe 68 and is currently: Accepted (status: confirmed). Total ₹462. Order ID: saved.";
    expect(score(two, [a, b])).toEqual([]);
  });
});
