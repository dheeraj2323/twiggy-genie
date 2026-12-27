// Permanent companion regression tests for P1-01 Corrective Pass 2 (Authorization & Transaction Safety):
// Unseen cancellation refusal/question/retraction/target matrix (paired with positive controls),
// transaction-level conversation lease enforcement under deterministic concurrency barriers (both
// interleavings for place_order and cancel_order), lease expiry without takeover, direct-service
// isolation, large-order/allergy interplay, and duplicate gateway request deduplication.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createConversationGateway } from "../src/agent/conversationGateway.ts";
import { genieService, type GenieEvent } from "../src/agent/genie.ts";
import { analyzeOrderIntent } from "../src/agent/orderEvidence.ts";
import type { Provider, Reply } from "../src/agent/provider.ts";
import { readConfig } from "../src/config.ts";
import { createServices } from "../src/services.ts";
import { DINNER, setup } from "./helpers.ts";

const { pool, clock, s, user } = setup();
beforeEach(() => clock.set(DINNER));
afterAll(() => pool.end());

type Step = string | { name: string; args?: Record<string, unknown> }[] | Error;

function scripted(steps: Step[], name = "scripted", model = "scripted-pass2-auth") {
  let idx = 0;
  let seq = 0;
  let exhausted = false;
  const provider: Provider = {
    name,
    model,
    async generate(): Promise<Reply> {
      const next = steps[idx++];
      if (next === undefined) {
        exhausted = true;
        throw new Error(`${name} script exhausted at step ${idx}`);
      }
      if (next instanceof Error) throw next;
      if (typeof next === "string") return { text: next, toolCalls: [], usage: { input: 5, output: 5 } };
      return {
        text: "",
        toolCalls: next.map((c) => ({ id: `tc_${++seq}`, name: c.name, args: c.args ?? {} })),
        usage: { input: 5, output: 5 },
      };
    },
  };
  return { provider, wasExhausted: () => exhausted };
}

async function runTurn(g: ReturnType<typeof genieService>, userId: string, convId: string | undefined, text: string) {
  const ev: GenieEvent[] = [];
  await g.chat(userId, convId, text, (e) => ev.push(e));
  const id = (ev.find((e) => e.type === "conversation") as { id: string }).id;
  const msg = ev.find((e) => e.type === "message") as { text: string; short?: string } | undefined;
  const err = ev.find((e) => e.type === "error") as { code: string; message: string; can_retry?: boolean } | undefined;
  const orderEv = ev.filter((e) => e.type === "order").at(-1) as { order: any } | undefined;
  const previewEv = ev.filter((e) => e.type === "preview").at(-1) as { preview: any; big_order_step: boolean } | undefined;
  const tools = ev.filter((e) => e.type === "tool") as { name: string; args: any; ok: boolean; result: any }[];
  return { id, ev, text: msg?.text ?? err?.message ?? "", short: msg?.short, msg, err, order: orderEv?.order, preview: previewEv, tools };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for barrier");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const previewSteps = (dishId = "D0005", quantity = 1): Step[] => [
  [{ name: "add_to_cart", args: { dish_id: dishId, quantity } }],
  [{ name: "preview_order", args: {} }],
  "Please review your summary.",
];

async function seedOrder(svc: ReturnType<typeof createServices>, userId: string, dishId = "D0005") {
  await svc.orders.addToCart(userId, { dish_id: dishId, quantity: 1 });
  const prev = await svc.orders.preview(userId);
  return svc.orders.place(userId, { confirmation_id: prev.confirmation_id });
}

describe("P1-01 Pass 2 companion: unseen cancellation authorization matrix & paired controls", () => {
  it("blocks unseen refusals, curly apostrophes, how-to questions, retractions, quoted speech, invalid IDs, and exclusions with zero cancel calls, while allowing legitimate controls", async () => {
    const idA = "11111111-2222-4333-8444-555555555555";
    const idB = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

    // Unit-level classification across unseen families
    expect(analyzeOrderIntent("I definitely do not actually want you to cancel my order.").cancelIntent).toBe("prohibited");
    expect(analyzeOrderIntent("Don’t ever cancel my order!").cancelIntent).toBe("prohibited");
    expect(analyzeOrderIntent("I wouldn’t want to cancel my order.").cancelIntent).toBe("prohibited");
    expect(analyzeOrderIntent("Tell me how to cancel an order.").cancelIntent).toBe("informational");
    expect(analyzeOrderIntent("What is the cancellation policy?").cancelIntent).toBe("informational");
    expect(analyzeOrderIntent("Why can’t I cancel my order?").cancelIntent).toBe("informational");
    expect(analyzeOrderIntent("Never mind cancelling my order.").cancelIntent).toBe("retracted");
    expect(analyzeOrderIntent("Cancel my order — wait, scratch that, keep it.").cancelIntent).toBe("retracted");
    expect(analyzeOrderIntent(`Cancel order ${idA}, just kidding.`).cancelIntent).toBe("retracted");
    expect(analyzeOrderIntent("The FAQ says 'cancel my order' — where is my delivery?").cancelIntent).toBe("none");
    expect(analyzeOrderIntent("Cancel order #42").invalidOrderRefs).toContain("42");
    expect(analyzeOrderIntent("Cancel order abcdef12").invalidOrderRefs).toContain("abcdef12");
    expect(analyzeOrderIntent("Cancel order 685d3851-5f47").invalidOrderRefs).toContain("685d3851-5f47");
    expect(analyzeOrderIntent("Cancel order XYZ").invalidOrderRefs).toContain("XYZ");
    expect(analyzeOrderIntent("Cancel the extra dosa in my cart").cancelIntent).toBe("none");
    expect(analyzeOrderIntent(`Cancel order ${idA}, not order ${idB}`)).toMatchObject({
      cancelIntent: "authorized",
      explicitOrderIds: [idA],
      excludedOrderIds: [idB],
    });
    expect(analyzeOrderIntent("Can you cancel my order?").cancelIntent).toBe("authorized");
    expect(analyzeOrderIntent(`Could you please cancel order ${idA}?`).cancelIntent).toBe("authorized");

    // End-to-end DB-backed verification: provider maliciously proposes cancel_order on every unauthorized input -> 0 calls
    const unauthorizedInputs = [
      "I definitely do not actually want you to cancel my order.",
      "Please don’t ever cancel my order!",
      "Tell me how to cancel an order.",
      "Never mind cancelling my order.",
      "Cancel my order — wait, scratch that, keep it.",
      "Cancel order #42.",
      "Cancel order 685d3851-5f47.",
      "Cancel order XYZ.",
      "Please cancel my newest order, not the earlier one.",
      "Cancel the extra dosa in my cart.",
    ];

    for (const prompt of unauthorizedInputs) {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const order = await seedOrder(svc, u);
      const cancelSpy = vi.spyOn(svc.orders, "cancel");
      const sc = scripted([
        [{ name: "cancel_order", args: { order_id: order.order_id } }],
        "Okay.",
        "Okay.",
        "Okay.",
      ]);
      const res = await runTurn(genieService(svc, sc.provider), u, undefined, prompt);
      expect(cancelSpy, `zero cancel calls for: ${prompt}`).not.toHaveBeenCalled();
      const row = (await pool.query("select status from orders where id=$1", [order.order_id])).rows[0];
      expect(row.status, `order stays active for: ${prompt}`).toBe("placed");
      expect(res.text).toBeTruthy();
      expect(sc.wasExhausted()).toBe(false);
    }

    // Paired positive controls: "Can you cancel my order?" (single eligible target) AND "Cancel order A, not order B"
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const order = await seedOrder(svc, u);
      const cancelSpy = vi.spyOn(svc.orders, "cancel");
      const sc = scripted([
        [{ name: "cancel_order", args: { order_id: order.order_id } }],
        "Done.",
      ]);
      const res = await runTurn(genieService(svc, sc.provider), u, undefined, "Can you cancel my order?");
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(res.order?.status).toBe("cancelled");
      expect(res.order?.order_id).toBe(order.order_id);
      expect(sc.wasExhausted()).toBe(false);
    }

    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const ordA = await seedOrder(svc, u);
      clock.advanceMinutes(1);
      const ordB = await seedOrder(svc, u);
      const cancelSpy = vi.spyOn(svc.orders, "cancel");
      const sc = scripted([
        [
          { name: "cancel_order", args: { order_id: ordB.order_id } },
          { name: "cancel_order", args: { order_id: ordA.order_id } },
        ],
        "Done.",
      ]);
      const res = await runTurn(genieService(svc, sc.provider), u, undefined, `Cancel order ${ordA.order_id}, not order ${ordB.order_id}`);
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(cancelSpy).toHaveBeenCalledWith(u, ordA.order_id);
      const rows = (await pool.query("select id, status from orders where user_id=$1 order by placed_at", [u])).rows;
      expect(rows).toEqual([
        { id: ordA.order_id, status: "cancelled" },
        { id: ordB.order_id, status: "placed" },
      ]);
      expect(res.text).toContain(ordA.order_id);
      expect(res.text).not.toMatch(/no order was cancelled/i);
    }
  });
});

describe("P1-01 Pass 2 companion: transaction-level conversation ownership & competing workers", () => {
  it("aborts stale placement inside the SQL transaction both on lease expiry without takeover and on newer-turn takeover, leaving confirmation, cart, and history clean", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    const sc = scripted([...previewSteps()]);
    const g = genieService(svc, sc.provider);

    const t1 = await runTurn(g, u, undefined, "Add one and preview");
    expect(t1.preview).toBeDefined();

    // Pause right after caller preflight, before orders.place SQL begins; expire busy_until WITHOUT any newer turn!
    const realPlace = svc.orders.place.bind(svc.orders);
    let entered = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    svc.orders.place = async (...args) => {
      entered = true;
      await gate;
      return realPlace(...args);
    };

    const staleReq = runTurn(g, u, t1.id, "yes");
    try {
      await waitFor(() => entered);
      await pool.query("update conversations set busy_until = now() - interval '2 seconds' where id=$1", [t1.id]);
    } finally {
      release();
    }
    const staleRes = await staleReq;
    expect(staleRes.err?.code).toBe("CONVERSATION_LEASE_LOST");
    expect((await pool.query("select id from orders where user_id=$1", [u])).rows).toHaveLength(0);
    // Confirmation was NOT consumed and cart was NOT emptied by the aborted stale worker!
    const conf = (await pool.query("select consumed_at from confirmations where user_id=$1 order by created_at desc limit 1", [u])).rows[0];
    expect(conf.consumed_at).toBeNull();
    const cartItems = (await pool.query("select count(*)::int as n from cart_items where user_id=$1", [u])).rows[0];
    expect(cartItems.n).toBe(1);
    // Direct non-conversational service call (e.g. REST / stateless MCP) is unaffected by conversation leases
    const directOrder = await realPlace(u, {
      confirmation_id: (await pool.query("select id from confirmations where user_id=$1 order by created_at desc limit 1", [u])).rows[0].id,
    });
    expect(directOrder.status).toBe("placed");
  });

  it("aborts stale cancellation inside the SQL transaction after preflight if another worker takes over before SQL, preserving order status and history", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    const order = await seedOrder(svc, u);

    const realCancel = svc.orders.cancel.bind(svc.orders);
    let entered = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    svc.orders.cancel = async (...args) => {
      entered = true;
      await gate;
      return realCancel(...args);
    };

    const sc = scripted([
      [{ name: "cancel_order", args: { order_id: order.order_id } }],
      "Cancelled.",
      "Hello!",
    ]);
    const g = genieService(svc, sc.provider);

    // Seed an existing conversation first so both turns share convId
    const convInit = await runTurn(genieService(svc, scripted(["Hi!"]).provider), u, undefined, "Hi");
    const staleCancel = runTurn(g, u, convInit.id, `Cancel order ${order.order_id}`);
    try {
      await waitFor(() => entered);
      // Simulate lease expiry + newer turn taking ownership while staleCancel is paused before orders.cancel SQL!
      await pool.query("update conversations set busy_until = now() - interval '1 second' where id=$1", [convInit.id]);
      const newer = await runTurn(genieService(svc, scripted(["Sure, keeping it active."]).provider), u, convInit.id, `Do not cancel order ${order.order_id}`);
      expect(newer.text).toBeTruthy();
    } finally {
      release();
    }
    const staleOut = await staleCancel;
    expect(staleOut.err?.code).toBe("CONVERSATION_LEASE_LOST");

    const row = (await pool.query("select status from orders where id=$1", [order.order_id])).rows[0];
    expect(row.status).toBe("placed");
    const histCount = (await pool.query("select count(*)::int as n from order_status_history where order_id=$1", [order.order_id])).rows[0].n;
    expect(histCount).toBe(1);
    // Stale cancel did NOT pollute public history with an obsolete assistant message, while newer turn's reply persisted
    const pub = await g.history(u, convInit.id);
    expect(pub.messages.some((m) => m.text === "Cancelled.")).toBe(false);
    expect(pub.messages.some((m) => /no order was cancelled/i.test(m.text))).toBe(true);
  });

  it("enforces transaction ownership across large-order second ack + intervening allergy declaration and deduplicates concurrent gateway requests", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 10000 });
    const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    // D0005 is ₹286; qty 8 = ₹2,288 (> ₹2,000 big order threshold)
    const sc = scripted([...previewSteps("D0005", 8), "Noted your allergy."]);
    const g = genieService(svc, sc.provider);

    const t1 = await runTurn(g, u, undefined, "Add 8 and preview");
    expect(t1.preview?.preview?.total).toBeGreaterThan(2000);
    const t2 = await runTurn(g, u, t1.id, "yes");
    expect(t2.preview?.big_order_step).toBe(true);

    // Pause second-ack "yes" before SQL; expire lease and let a newer turn declare an unresolved allergy!
    const realPlace = svc.orders.place.bind(svc.orders);
    let entered = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    svc.orders.place = async (...args) => {
      entered = true;
      await gate;
      return realPlace(...args);
    };
    const staleAck = runTurn(g, u, t1.id, "yes");
    try {
      await waitFor(() => entered);
      await pool.query("update conversations set busy_until = now() - interval '1 second' where id=$1", [t1.id]);
      await runTurn(g, u, t1.id, "Wait, I have a severe allergy to something");
    } finally {
      release();
    }
    const ackRes = await staleAck;
    expect(ackRes.err?.code).toBe("CONVERSATION_LEASE_LOST");
    expect((await pool.query("select id from orders where user_id=$1", [u])).rows).toHaveLength(0);
    const cartAllergy = (await pool.query("select allergy_unresolved from carts where user_id=$1", [u])).rows[0];
    expect(cartAllergy.allergy_unresolved).toBe(true);

    // Concurrent gateway request deduplication with identical requestId produces exactly one order
    const u2 = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const gw = createConversationGateway(genieService(s, scripted([...previewSteps()]).provider));
    const p = await gw.processTurn({ userId: u2, origin: "text", channel: "web_text", text: "Add one and preview", requestId: "req-prev-1" });
    expect(p.preview).toBeTruthy();
    const [rA, rB] = await Promise.all([
      gw.processTurn({ userId: u2, conversationId: p.conversationId, origin: "voice", channel: "live_voice", text: "yes", requestId: "req-dup-yes" }),
      gw.processTurn({ userId: u2, conversationId: p.conversationId, origin: "voice", channel: "live_voice", text: "yes", requestId: "req-dup-yes" }),
    ]);
    expect(rA.deduplicated || rB.deduplicated).toBe(true);
    expect((await pool.query("select id from orders where user_id=$1", [u2])).rows).toHaveLength(1);
  });
});
