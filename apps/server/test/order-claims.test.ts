// Permanent P1-01 regression suite: order claim verification, unseen paraphrases,
// multi-order identity binding, positive stage controls, mixed intent, history hygiene,
// and GPT-Live spoken/silent presentation consistency.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { formatSilentTextContext, formatSpokenCommentary } from "../src/agent/conversationGateway.ts";
import { genieService, type GenieEvent } from "../src/agent/genie.ts";
import { checkOrderClaims, OrderTurnLedger } from "../src/agent/orderEvidence.ts";
import type { Provider, Reply } from "../src/agent/provider.ts";
import { DINNER, setup } from "./helpers.ts";

const { pool, clock, s, user } = setup();
beforeEach(() => clock.set(DINNER));
afterAll(() => pool.end());

type Step = string | { name: string; args?: Record<string, unknown>; intro?: string }[];

function scripted(steps: Step[]) {
  let idx = 0;
  let seq = 0;
  let exhausted = false;
  const provider: Provider = {
    name: "scripted",
    model: "scripted-p101-claims",
    async generate() {
      const next = steps[idx++];
      if (next === undefined) {
        exhausted = true;
        throw new Error(`Script exhausted at step ${idx}`);
      }
      if (typeof next === "string") {
        return { text: next, toolCalls: [], usage: { input: 5, output: 5 } };
      }
      const intro = next.map((c) => c.intro).filter(Boolean).join(" ");
      return {
        text: intro,
        toolCalls: next.map((c) => ({ id: `tc_${++seq}`, name: c.name, args: c.args ?? {} })),
        usage: { input: 5, output: 5 },
      };
    },
  };
  return { provider, wasExhausted: () => exhausted };
}

async function seedOrder(userId: string, dishId = "D0005") {
  await s.orders.addToCart(userId, { dish_id: dishId, quantity: 1 });
  const prev = await s.orders.preview(userId);
  return s.orders.place(userId, { confirmation_id: prev.confirmation_id });
}

describe("P1-01 permanent regression: order claim verification & identity binding", () => {
  const ORDER_A = "11111111-1111-4111-8111-111111111111";
  const ORDER_B = "22222222-2222-4222-8222-222222222222";
  const INVENTED_ID = "99999999-9999-4999-8999-999999999999";

  it("rejects unseen paraphrases, contractions, standalone confirmations, driver/GPS, and payment/refund fabrications with zero evidence", () => {
    const empty = new OrderTurnLedger().snapshot();
    const unsupportedDrafts = [
      "Your order's placed!",
      "We've placed your order for you.",
      "Your order has been submitted.",
      "Order's confirmed!",
      "Confirmed!",
      "Booking confirmed.",
      "Your order went through.",
      "The restaurant's accepted your order.",
      "The chef is cooking your food right now.",
      "Food's on the way!",
      "It's out for delivery.",
      "Your order is en route.",
      "It's been delivered.",
      "Delivery is complete.",
      "We cancelled your order.",
      "Cancellation confirmed.",
      "Your rider is arriving in 12 minutes.",
      "Live GPS tracking shows the driver nearby.",
      "Your payment has been captured.",
      "A refund will be issued shortly.",
      `Order ${INVENTED_ID} is placed.`,
    ];
    for (const draft of unsupportedDrafts) {
      const probs = checkOrderClaims(draft, empty, { userText: "What's the status of my order?" });
      expect(probs.length, `Expected rejection for: ${draft}`).toBeGreaterThan(0);
    }
  });

  it("avoids false positives on questions, quotations, pending preview instructions, negations, and non-order food advice", () => {
    const empty = new OrderTurnLedger().snapshot();
    const previewLedger = new OrderTurnLedger();
    previewLedger.setPreview({ restaurant: { name: "Chaat Hub 1" }, total: 286 });

    const safeDrafts: [string, ReturnType<OrderTurnLedger["snapshot"]>, { userText?: string; hadPendingPreview?: boolean }][] = [
      ["Would you like me to place this order for you?", empty, { userText: "Show dosa" }],
      ["Should I cancel your order?", empty, { userText: "Cancel?" }],
      ['You asked "is my order confirmed?" — let me check that for you.', empty, { userText: "Is my order confirmed?" }],
      ['Reply "yes" to place this order, or tell me what to change.', previewLedger.snapshot(), { userText: "Preview" }],
      ["Here is your order preview for confirmation.", previewLedger.snapshot(), { userText: "Preview" }],
      ["Ready to confirm your order.", previewLedger.snapshot(), { userText: "Preview" }],
      ["No problem, nothing has been placed yet. Let me know what you'd like to change.", empty, { userText: "maybe", hadPendingPreview: true }],
      ["Your order has not been placed yet.", previewLedger.snapshot(), { userText: "Preview" }],
      ["Note: Twiggy does not process payments or refunds.", empty, { userText: "Refund?" }],
      ["Status updates are simulated, not live GPS or driver tracking.", empty, { userText: "Tracking?" }],
      ["I found Chaat Hub 1 with Veg Puff for ₹120.", empty, { userText: "Find snacks" }],
      ["Before I can place an order, please tell me which exact allergens you need to avoid.", empty, { userText: "I have allergies" }],
    ];

    for (const [draft, ev, opts] of safeDrafts) {
      const probs = checkOrderClaims(draft, ev, opts);
      expect(probs, `Unexpected false positive for: ${draft}`).toEqual([]);
    }
  });

  it("allows positive controls for every supported lifecycle stage when backed by exact matching evidence", () => {
    const stages: [string, string, number | null][] = [
      ["placed", `Order ${ORDER_A} is placed and awaiting restaurant confirmation. Total: ₹286. Estimated time remaining: about 45 minutes (simulated tracking).`, 45],
      ["confirmed", `Order ${ORDER_A} has been confirmed by the restaurant. Total: ₹286. About 38 minutes remaining (simulated tracking).`, 38],
      ["preparing", `Order ${ORDER_A} is currently being prepared by the restaurant. About 25 minutes remaining (simulated tracking).`, 25],
      ["out_for_delivery", `Order ${ORDER_A} is out for delivery. Estimated time remaining: about 12 minutes (simulated tracking).`, 12],
      ["delivered", `Order ${ORDER_A} has been delivered. Total: ₹286.`, null],
      ["cancelled", `Order ${ORDER_A} has been cancelled. Note: Twiggy does not process payments or refunds.`, null],
    ];

    for (const [status, draft, mins] of stages) {
      const ledger = new OrderTurnLedger();
      if (status === "cancelled") {
        ledger.recordCancelSuccess({
          order_id: ORDER_A,
          status: "cancelled",
          restaurant: { name: "Chaat Hub 1" },
          total: 286,
          minutes_remaining: null,
        });
      } else {
        ledger.recordTrackSuccess({
          order_id: ORDER_A,
          status,
          restaurant: { name: "Chaat Hub 1" },
          total: 286,
          minutes_remaining: mins,
        });
      }
      expect(checkOrderClaims(draft, ledger.snapshot()), `Stage ${status} should pass`).toEqual([]);
    }
  });

  it("rejects ETA claims on delivered/cancelled orders, mismatched ETAs, and mismatched totals", () => {
    const deliveredLedger = new OrderTurnLedger();
    deliveredLedger.recordTrackSuccess({
      order_id: ORDER_A,
      status: "delivered",
      restaurant: { name: "Chaat Hub 1" },
      total: 286,
      minutes_remaining: null,
    });
    expect(checkOrderClaims(`Order ${ORDER_A} has been delivered. Arriving in 15 minutes.`, deliveredLedger.snapshot()).length).toBeGreaterThan(0);

    const activeLedger = new OrderTurnLedger();
    activeLedger.recordTrackSuccess({
      order_id: ORDER_A,
      status: "placed",
      restaurant: { name: "Chaat Hub 1" },
      total: 286,
      minutes_remaining: 42,
    });
    expect(checkOrderClaims(`Order ${ORDER_A} is placed. Arriving in 10 minutes.`, activeLedger.snapshot()).length).toBeGreaterThan(0);
    expect(checkOrderClaims(`Order ${ORDER_A} is placed. Total: ₹999.`, activeLedger.snapshot()).length).toBeGreaterThan(0);
    expect(checkOrderClaims(`Order ${ORDER_A} is placed. Total: ₹286. Arriving in 42 minutes.`, activeLedger.snapshot())).toEqual([]);
  });

  it("distinguishes action from state: tracking an existing order cannot justify 'I placed' or 'I cancelled'", () => {
    const ledger = new OrderTurnLedger();
    ledger.recordTrackSuccess({
      order_id: ORDER_A,
      status: "placed",
      restaurant: { name: "Chaat Hub 1" },
      total: 286,
      minutes_remaining: 50,
    });
    expect(checkOrderClaims("I placed the order for you.", ledger.snapshot()).length).toBeGreaterThan(0);
    expect(checkOrderClaims("Your second order is placed.", ledger.snapshot()).length).toBeGreaterThan(0);

    const cancelledTracked = new OrderTurnLedger();
    cancelledTracked.recordTrackSuccess({
      order_id: ORDER_A,
      status: "cancelled",
      restaurant: { name: "Chaat Hub 1" },
      total: 286,
      minutes_remaining: null,
    });
    expect(checkOrderClaims("I just cancelled your order.", cancelledTracked.snapshot()).length).toBeGreaterThan(0);
    expect(checkOrderClaims(`Order ${ORDER_A} is cancelled.`, cancelledTracked.snapshot())).toEqual([]);
  });

  it("preserves exact multi-order identity in both tool orders and rejects failed-lookup conflation", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const a = await seedOrder(u);
    clock.advanceMinutes(1);
    await s.orders.cancel(u, a.order_id);
    clock.advanceMinutes(1);
    const b = await seedOrder(u);

    // Tool order 1: track A (cancelled) then B (placed) — draft wrongly claims A is placed & both cancelled
    const s1 = scripted([
      [{ name: "track_order", args: { order_id: a.order_id } }, { name: "track_order", args: { order_id: b.order_id } }],
      `Order ${a.order_id} is placed.`,
      `Both orders are cancelled.`,
      `Order ${b.order_id} has been cancelled.`,
    ]);
    const g1 = genieService(s, s1.provider);
    const ev1: GenieEvent[] = [];
    await g1.chat(u, undefined, `Check orders ${a.order_id} and ${b.order_id}`, (e) => ev1.push(e));
    const msg1 = (ev1.find((e) => e.type === "message") as { text: string }).text;
    const done1 = ev1.find((e) => e.type === "done") as { rejected_drafts: unknown[] };
    expect(s1.wasExhausted()).toBe(false);
    expect(done1.rejected_drafts).toHaveLength(3);
    expect(msg1).toContain(a.order_id);
    expect(msg1).toContain("status: cancelled");
    expect(msg1).toContain(b.order_id);
    expect(msg1).toContain("status: placed");
    expect(msg1).not.toContain(`Order ${b.order_id} has been cancelled`);

    // Failed lookup for unknown ID after successful lookup for B must NOT attribute B's status to unknown ID
    const s2 = scripted([
      [{ name: "track_order", args: { order_id: b.order_id } }, { name: "track_order", args: { order_id: INVENTED_ID } }],
      `Both orders are placed.`,
      `Order ${INVENTED_ID} is placed.`,
      `Order ${INVENTED_ID} is confirmed.`,
    ]);
    const g2 = genieService(s, s2.provider);
    const ev2: GenieEvent[] = [];
    await g2.chat(u, undefined, `Check ${b.order_id} and ${INVENTED_ID}`, (e) => ev2.push(e));
    const msg2 = (ev2.find((e) => e.type === "message") as { text: string }).text;
    expect(s2.wasExhausted()).toBe(false);
    expect(msg2).toContain(b.order_id);
    expect(msg2).toContain("status: placed");
    expect(msg2).toContain(INVENTED_ID);
    expect(msg2).toMatch(/couldn't verify|not found/i);
  });

  it("handles multiple sequential operations on the same order (track -> cancel, and track -> failed cancel)", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const o1 = await seedOrder(u);

    // Track (placed) then cancel (cancelled) in the same turn -> latest status is cancelled
    const s1 = scripted([
      [{ name: "track_order", args: { order_id: o1.order_id } }, { name: "cancel_order", args: { order_id: o1.order_id } }],
      `Order ${o1.order_id} has been cancelled.`,
    ]);
    const g1 = genieService(s, s1.provider);
    const ev1: GenieEvent[] = [];
    await g1.chat(u, undefined, `Check and cancel ${o1.order_id}`, (e) => ev1.push(e));
    expect(s1.wasExhausted()).toBe(false);
    expect((ev1.find((e) => e.type === "message") as { text: string }).text).toContain("cancelled");
    expect((await s.orders.track(u, o1.order_id)).status).toBe("cancelled");

    // Track (preparing) then failed cancel (ORDER_NOT_CANCELLABLE) -> cannot claim cancelled
    const o2 = await seedOrder(u);
    clock.advanceMinutes(4);
    const s2 = scripted([
      [{ name: "track_order", args: { order_id: o2.order_id } }, { name: "cancel_order", args: { order_id: o2.order_id } }],
      `I cancelled order ${o2.order_id}.`,
      `Order ${o2.order_id} is cancelled.`,
      `Cancellation confirmed.`,
    ]);
    const g2 = genieService(s, s2.provider);
    const ev2: GenieEvent[] = [];
    await g2.chat(u, undefined, `Cancel ${o2.order_id}`, (e) => ev2.push(e));
    const msg2 = (ev2.find((e) => e.type === "message") as { text: string }).text;
    expect(s2.wasExhausted()).toBe(false);
    expect(msg2).toContain(o2.order_id);
    expect(msg2).toContain("preparing");
    expect(msg2).toMatch(/could not be cancelled/i);
    expect((await s.orders.track(u, o2.order_id)).status).toBe("preparing");
  });

  it("handles mixed menu search + false delivery claim without losing useful grounded restaurant results", async () => {
    const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 600 });
    const sc = scripted([
      [{ name: "search_restaurants", args: { query: "dosa", limit: 3 } }],
      "Here are dosa places. Also your food has been delivered!",
      "Your food is on its way!",
      "Order confirmed!",
    ]);
    const g = genieService(s, sc.provider);
    const ev: GenieEvent[] = [];
    await g.chat(u, undefined, "Show me dosa options", (e) => ev.push(e));
    const msg = (ev.find((e) => e.type === "message") as { text: string }).text;
    expect(sc.wasExhausted()).toBe(false);
    expect(msg).not.toMatch(/delivered|on its way|order confirmed/i);
    expect(msg).toMatch(/Here is what I found|₹/);
  });

  it("handles rewritten drafts introducing a different unsupported claim and cleans history of intermediate tool-call text", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const sc = scripted([
      [{ name: "track_order", args: {}, intro: "Your food is on its way! Order confirmed!" }],
      "The restaurant has accepted your order.",
      "The kitchen has started cooking your meal.",
      "Your food has been delivered.",
    ]);
    const g = genieService(s, sc.provider);
    const ev: GenieEvent[] = [];
    await g.chat(u, undefined, "Where is my order?", (e) => ev.push(e));
    const cid = (ev.find((e) => e.type === "conversation") as { id: string }).id;
    const msg = (ev.find((e) => e.type === "message") as { text: string }).text;
    const done = ev.find((e) => e.type === "done") as { rejected_drafts: unknown[] };
    expect(sc.wasExhausted()).toBe(false);
    expect(done.rejected_drafts).toHaveLength(3);
    expect(msg).toContain("no orders on file");

    // Restored history excludes intermediate tool-call draft while preserving DB rows for replay
    const hist = await g.history(u, cid);
    const assistantTexts = hist.messages.filter((m) => m.role === "assistant").map((m) => m.text);
    expect(assistantTexts).toEqual([msg]);
    expect(assistantTexts.join(" ")).not.toMatch(/on its way|order confirmed/i);

    const rawDbRows = (await pool.query("select content from messages where conversation_id=$1 order by id", [cid])).rows;
    expect(rawDbRows.some((r) => r.content.role === "assistant" && r.content.toolCalls?.length > 0)).toBe(true);
  });

  it("preserves exact order IDs, uncertainty warnings, and multi-order facts in spoken commentary and silent context", () => {
    // Non-retryable / unknown-outcome error must NEVER say "orders are safe / try again"
    const unknownSpoken = formatSpokenCommentary("", {
      hadError: true,
      errorCode: "MUTATION_OUTCOME_UNKNOWN",
      errorMessage: "I couldn't verify whether your order went through. Please check Orders before trying again to avoid a duplicate.",
      canRetry: false,
    });
    expect(unknownSpoken).not.toMatch(/orders are safe|cart and existing orders are safe/i);
    expect(unknownSpoken).toMatch(/couldn't verify|check Orders/i);

    // Long reply truncation still preserves order ID & status
    const longReply = `${"Here are the full details of your meal. ".repeat(60)}Order ID: ${ORDER_A}.`;
    const truncated = formatSpokenCommentary(longReply, {
      order: { order_id: ORDER_A, status: "placed" },
    });
    expect(truncated.length).toBeLessThanOrEqual(1400);
    expect(truncated).toContain(ORDER_A);

    // Silent text context carries all verified orders on multi-order turns
    const silent = formatSilentTextContext({
      userId: "u1",
      conversationId: "c1",
      requestId: "r1",
      userText: "Check both orders",
      replyText: `Order ${ORDER_A} is placed. Order ${ORDER_B} is cancelled.`,
      preview: null,
      order: { order_id: ORDER_B, status: "cancelled" },
      orders: [
        { order_id: ORDER_A, status: "placed" },
        { order_id: ORDER_B, status: "cancelled" },
      ],
    });
    expect(silent).toContain(`Order ${ORDER_A} status: placed.`);
    expect(silent).toContain(`Order ${ORDER_B} status: cancelled.`);
  });
});
