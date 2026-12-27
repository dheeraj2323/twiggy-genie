// Permanent companion regression tests for P1-01 Corrective Pass 1:
// Durable confirmation consumption, lease fencing, competing workers, allergy fencing,
// customer cancellation intent & target authorization, and uncertain-mutation replay guard.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createFailoverProvider } from "../src/agent/failover.ts";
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

function scripted(steps: Step[], name = "scripted", model = "scripted-auth") {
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
  return { id, ev, text: msg?.text ?? err?.message ?? "", msg, err, order: orderEv?.order, preview: previewEv, tools };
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

describe("P1-01 companion: durable confirmation consumption, lease ownership & competing state", () => {
  it("durably consumes pending approval before refusal finalization fault (both immediate and after simulated 4m lease expiry) while fresh preview still works", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    let placeCalls = 0;
    const realPlace = svc.orders.place.bind(svc.orders);
    svc.orders.place = async (...args) => {
      placeCalls++;
      return realPlace(...args);
    };

    const sc = scripted([
      ...previewSteps(),
      "Sure, would you like to browse more options?",
      "Okay, browsing.",
      "Still browsing.",
      [{ name: "preview_order", args: {} }],
      "Here is a fresh preview.",
    ]);
    const g = genieService(svc, sc.provider);

    const t1 = await runTurn(g, u, undefined, "Add one and preview");
    expect(t1.preview).toBeDefined();

    // Intercept ONLY the real finalization update AFTER the refusal & provider reply.
    const origQuery = pool.query.bind(pool) as any;
    let finalizationFaultFired = false;
    let browsingReplyGeneratedBeforeFault = false;
    const errLogs: string[] = [];
    const spyErr = vi.spyOn(console, "error").mockImplementation((...a) => errLogs.push(a.map(String).join(" ")));
    const spyQuery = vi.spyOn(pool, "query").mockImplementation(((sql: any, ...args: any[]) => {
      if (!finalizationFaultFired && String(sql).startsWith("update conversations set state=")) {
        finalizationFaultFired = true;
        throw new Error("finalization state save fault SECRET_FINAL_SAVE_991");
      }
      return origQuery(sql, ...args);
    }) as any);

    try {
      const t2 = await runTurn(g, u, t1.id, "No, don't place this order. Can I see more options?");
      browsingReplyGeneratedBeforeFault = t2.text.includes("browse more");
    } finally {
      spyQuery.mockRestore();
      spyErr.mockRestore();
    }

    expect(finalizationFaultFired).toBe(true);
    expect(browsingReplyGeneratedBeforeFault).toBe(true);
    expect(errLogs.join("\n")).toContain("Genie state persistence failed:");
    expect(errLogs.join("\n")).not.toContain("SECRET_FINAL_SAVE_991");

    // Stored state already consumed pending approval and released lease
    const stored = (await pool.query("select state ? 'pending' as has_pending, busy_until from conversations where id=$1", [t1.id])).rows[0];
    expect(stored.has_pending).toBe(false);
    expect(stored.busy_until).toBeNull();

    // Immediate "yes" -> 0 placement calls, 0 orders
    await runTurn(g, u, t1.id, "yes");
    expect(placeCalls).toBe(0);
    expect((await pool.query("select id from orders where user_id=$1", [u])).rows).toHaveLength(0);

    // Simulated 4-minute lease expiry (still inside 5-minute confirmation TTL) + "yes" -> still 0 placement calls!
    clock.advanceMinutes(4);
    await runTurn(g, u, t1.id, "yes");
    expect(placeCalls).toBe(0);
    expect((await pool.query("select id from orders where user_id=$1", [u])).rows).toHaveLength(0);

    // Fresh preview + explicit "yes" STILL works cleanly!
    const tFresh = await runTurn(g, u, t1.id, "Preview my cart again");
    expect(tFresh.preview).toBeDefined();
    const tPlace = await runTurn(g, u, t1.id, "yes");
    expect(placeCalls).toBe(1);
    expect(tPlace.order?.order_id).toBeTruthy();
    expect((await pool.query("select id from orders where user_id=$1", [u])).rows).toHaveLength(1);
    expect(sc.wasExhausted()).toBe(false);
  });

  it("consumes large-order (>₹2,000) second-acknowledgement eligibility durably on decline even if final state save fails", async () => {
    const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 5000 });
    const sc = scripted([
      ...previewSteps("D0001", 6), // 6 x ₹343 = ₹2,058 -> requires BIG_ORDER_ACK_REQUIRED
      "No problem, we can adjust the quantity instead.",
      "What would you like to change?",
    ]);
    const g = genieService(s, sc.provider);

    const t1 = await runTurn(g, u, undefined, "Order 6 dosas and preview");
    expect(t1.preview?.big_order_step).toBe(false);

    // First "yes" -> BIG_ORDER_ACK_REQUIRED (pending stage = big_order)
    const t2 = await runTurn(g, u, t1.id, "yes");
    expect(t2.preview?.big_order_step).toBe(true);
    expect((await pool.query("select id from orders where user_id=$1", [u])).rows).toHaveLength(0);

    // Decline second acknowledgement + fail final state save
    const origQuery = pool.query.bind(pool) as any;
    let fault = false;
    const spy = vi.spyOn(pool, "query").mockImplementation(((sql: any, ...args: any[]) => {
      if (!fault && String(sql).startsWith("update conversations set state=")) {
        fault = true;
        throw new Error("state save failed on big-order decline");
      }
      return origQuery(sql, ...args);
    }) as any);
    try {
      await runTurn(g, u, t1.id, "Actually wait, don't place that large order.");
    } finally {
      spy.mockRestore();
    }
    expect(fault).toBe(true);

    // Follow-up "yes" MUST NOT submit big_order_ack or place the order
    const t4 = await runTurn(g, u, t1.id, "yes");
    expect(t4.tools.filter((x) => x.name === "place_order")).toHaveLength(0);
    expect((await pool.query("select id from orders where user_id=$1", [u])).rows).toHaveLength(0);
    expect(sc.wasExhausted()).toBe(false);
  });

  it("preserves fresh pending approval when a concurrent CONVERSATION_BUSY request is rejected, and fences a stale worker from mutating or unlocking a newer turn", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const sc = scripted([...previewSteps()]);
    const g = genieService(s, sc.provider);

    const t1 = await runTurn(g, u, undefined, "Add one and preview");
    expect(t1.preview).toBeDefined();

    // Simulate conversation currently busy (another turn in progress) -> busy rejection MUST NOT consume pending!
    await pool.query("update conversations set busy_until=now()+interval '2 minutes' where id=$1", [t1.id]);
    await expect(runTurn(g, u, t1.id, "No, cancel preview")).rejects.toMatchObject({ code: "CONVERSATION_BUSY" });
    const afterBusy = (await pool.query("select state ? 'pending' as has_pending from conversations where id=$1", [t1.id])).rows[0];
    expect(afterBusy.has_pending).toBe(true);

    // Clear busy_until so normal turn proceeds; test stale worker lease fencing before place_order!
    await pool.query("update conversations set busy_until=null where id=$1", [t1.id]);
    const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    let placeCalls = 0;
    const realRecord = svc.orders.recordRestrictions.bind(svc.orders);
    svc.orders.recordRestrictions = async (...args) => {
      const res = await realRecord(...args);
      // Simulate lease takeover by a newer worker while this stale worker was mid-turn!
      await pool.query(
        "update conversations set state = jsonb_set(state, '{lease_id}', '\"newer_worker_lease\"'::jsonb), busy_until = now() + interval '4 minutes' where id=$1",
        [t1.id],
      );
      return res;
    };
    svc.orders.place = async () => {
      placeCalls++;
      throw new Error("stale worker must never call place");
    };

    const tStale = await runTurn(genieService(svc, sc.provider), u, t1.id, "yes");
    expect(placeCalls).toBe(0);
    expect(tStale.text).toMatch(/moved on|preview your order again/i);
    // Newer worker's lease MUST NOT be unlocked or overwritten by the stale worker!
    const afterStale = (await pool.query("select state->>'lease_id' as lease_id, busy_until > now() as still_busy from conversations where id=$1", [t1.id])).rows[0];
    expect(afterStale.lease_id).toBe("newer_worker_lease");
    expect(afterStale.still_busy).toBe(true);
    expect((await pool.query("select id from orders where user_id=$1", [u])).rows).toHaveLength(0);
  });

  it("preserves committed placement across final state-save failure and never lets a follow-up yes double-place", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const sc = scripted([...previewSteps(), "Nothing new to place."]);
    const g = genieService(s, sc.provider);

    const t1 = await runTurn(g, u, undefined, "Add one and preview");
    const origQuery = pool.query.bind(pool) as any;
    let fault = false;
    const spy = vi.spyOn(pool, "query").mockImplementation(((sql: any, ...args: any[]) => {
      if (!fault && String(sql).startsWith("update conversations set state=")) {
        fault = true;
        throw new Error("post-commit state save failed");
      }
      return origQuery(sql, ...args);
    }) as any);

    let placedId = "";
    try {
      const t2 = await runTurn(g, u, t1.id, "yes");
      expect(t2.order?.order_id).toBeTruthy();
      placedId = t2.order.order_id;
      expect(t2.text).toContain(placedId);
    } finally {
      spy.mockRestore();
    }
    expect(fault).toBe(true);

    // Follow-up "yes" MUST NOT place a second order (pending was already consumed at admission!)
    const t3 = await runTurn(g, u, t1.id, "yes");
    expect(t3.tools.filter((x) => x.name === "place_order")).toHaveLength(0);
    expect((await pool.query("select id from orders where user_id=$1", [u])).rows).toHaveLength(1);
    expect(sc.wasExhausted()).toBe(false);
  });

  it("keeps P0-02 cross-conversation allergy safeguards authoritative even if a pending preview exists", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const sc = scripted([...previewSteps()]);
    const g = genieService(s, sc.provider);

    // Conversation A previews D0005
    const t1 = await runTurn(g, u, undefined, "Add one and preview");
    expect(t1.preview).toBeDefined();

    // Conversation B declares an unresolved allergy on the same user's cart
    const gB = genieService(s, scripted(["Please tell me which allergens you need to avoid."]).provider);
    await runTurn(gB, u, undefined, "Wait, I have a severe food allergy.");

    // Immediate "yes" in Conversation A MUST be blocked by P0-02!
    const tYes = await runTurn(g, u, t1.id, "yes");
    expect(tYes.tools.filter((x) => x.name === "place_order")).toHaveLength(0);
    expect(tYes.text).toMatch(/exact allergens/i);
    expect((await pool.query("select id from orders where user_id=$1", [u])).rows).toHaveLength(0);
  });
});

describe("P1-01 companion: customer cancellation intent, target binding & uncertain replay guard", () => {
  it("classifies negated, quoted, eligibility, conditional, cart-only, and clear affirmative cancellation intents accurately", () => {
    const idA = "11111111-1111-4111-8111-111111111111";
    const idB = "22222222-2222-4222-8222-222222222222";

    expect(analyzeOrderIntent(`Track order ${idA}. Do not cancel it.`).cancelIntent).toBe("prohibited");
    expect(analyzeOrderIntent(`Please don't cancel order ${idA}`).cancelIntent).toBe("prohibited");
    expect(analyzeOrderIntent(`Keep my order ${idA} active`).cancelIntent).toBe("prohibited");
    expect(analyzeOrderIntent(`You previously wrote "cancel order ${idA}" — what is its status?`).cancelIntent).toBe("none");
    expect(analyzeOrderIntent("Can I cancel my order?").cancelIntent).toBe("ambiguous");
    expect(analyzeOrderIntent(`Is order ${idA} cancellable?`).cancelIntent).toBe("ambiguous");
    expect(analyzeOrderIntent(`What happens if I cancel order ${idA}?`).cancelIntent).toBe("ambiguous");
    expect(analyzeOrderIntent("Cancel my order if it takes more than 40 minutes").cancelIntent).toBe("ambiguous");
    expect(analyzeOrderIntent("Maybe cancel my order").cancelIntent).toBe("ambiguous");
    expect(analyzeOrderIntent(`Cancel order ${idA} and order ${idB}`).cancelIntent).toBe("ambiguous");
    expect(analyzeOrderIntent("Cancel the extra dosa in my cart").cancelIntent).toBe("none");

    expect(analyzeOrderIntent(`Cancel order ${idA}`).cancelIntent).toBe("authorized");
    expect(analyzeOrderIntent(`Please check and cancel order ${idA}`).cancelIntent).toBe("authorized");
    expect(analyzeOrderIntent("Please cancel my order").cancelIntent).toBe("authorized");
    expect(analyzeOrderIntent("Can you cancel my order?").cancelIntent).toBe("authorized");
  });

  it("executes zero cancel calls on prohibited, eligibility-question, conditional, and ambiguous multi-order cancel requests, while honoring single-target 'cancel my order'", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    let cancelCalls = 0;
    const realCancel = svc.orders.cancel.bind(svc.orders);
    svc.orders.cancel = async (...args) => {
      cancelCalls++;
      return realCancel(...args);
    };

    const a = await seedOrder(svc, u);
    clock.advanceMinutes(1);
    const b = await seedOrder(svc, u);

    // 1. Eligibility question ("Can I cancel my order?") with model proposing cancel_order -> 0 service calls!
    const sc1 = scripted([[{ name: "cancel_order", args: { order_id: a.order_id } }], "Checking."]);
    const t1 = await runTurn(genieService(svc, sc1.provider), u, undefined, "Can I cancel my order?");
    expect(cancelCalls).toBe(0);
    expect(t1.text).toMatch(/No order was cancelled/i);

    // 2. Conditional ("Cancel my order if it's delayed") -> 0 service calls!
    const sc2 = scripted([[{ name: "cancel_order", args: { order_id: a.order_id } }], "Checking."]);
    await runTurn(genieService(svc, sc2.provider), u, undefined, "Cancel my order if it takes over 40 minutes");
    expect(cancelCalls).toBe(0);

    // 3. Ambiguous "Cancel my order" when TWO eligible orders (A and B) exist -> 0 service calls, asks which ID!
    const sc3 = scripted([[{ name: "cancel_order", args: { order_id: b.order_id } }], "Checking."]);
    const t3 = await runTurn(genieService(svc, sc3.provider), u, undefined, "Cancel my order");
    expect(cancelCalls).toBe(0);
    expect(t3.text).toContain(a.order_id);
    expect(t3.text).toContain(b.order_id);

    // 4. Explicit "Cancel order A" succeeds and cancels ONLY A (1 service call)
    const sc4 = scripted([[{ name: "cancel_order", args: { order_id: a.order_id } }], `Order ${a.order_id} is cancelled.`]);
    const t4 = await runTurn(genieService(svc, sc4.provider), u, undefined, `Cancel order ${a.order_id}`);
    expect(cancelCalls).toBe(1);
    expect((await svc.orders.track(u, a.order_id, { readOnly: true })).status).toBe("cancelled");
    expect((await svc.orders.track(u, b.order_id, { readOnly: true })).status).not.toBe("cancelled");
    expect(t4.order?.order_id).toBe(a.order_id);

    // 5. Now only ONE eligible order (B) remains -> "Cancel my order" with model proposing B succeeds cleanly!
    const sc5 = scripted([[{ name: "cancel_order", args: { order_id: b.order_id } }], `Order ${b.order_id} is cancelled.`]);
    const t5 = await runTurn(genieService(svc, sc5.provider), u, undefined, "Cancel my order");
    expect(cancelCalls).toBe(2);
    expect((await svc.orders.track(u, b.order_id, { readOnly: true })).status).toBe("cancelled");
    expect(t5.order?.order_id).toBe(b.order_id);
  });

  it("blocks duplicate cancel_order in a single batch AND across provider failover after an uncertain outcome, while permitting a later genuine user turn", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    const a = await seedOrder(svc, u);

    let cancelCalls = 0;
    let shouldFail = true;
    const realCancel = svc.orders.cancel.bind(svc.orders);
    svc.orders.cancel = async (...args) => {
      cancelCalls++;
      if (shouldFail) throw new Error("simulated timeout before commit");
      return realCancel(...args);
    };

    // 1. Same-batch duplicate cancel_order(A) + failover model proposing cancel_order(A) a 3rd time -> ONLY 1 real cancel call!
    const primary = scripted(
      [
        [
          { name: "cancel_order", args: { order_id: a.order_id } },
          { name: "cancel_order", args: { order_id: a.order_id } },
        ],
        Object.assign(new Error("503 outage"), { status: 503 }),
      ],
      "gemini",
      "gemini-primary",
    );
    const fallback = scripted(
      [
        [{ name: "cancel_order", args: { order_id: a.order_id } }],
        "Please check Orders before trying again.",
      ],
      "anthropic",
      "claude-fallback",
    );
    const failover = createFailoverProvider({
      candidates: [
        { provider: primary.provider, target: { provider: "gemini", model: "gemini-primary", slot: "primary" } },
        { provider: fallback.provider, target: { provider: "anthropic", model: "claude-fallback", slot: "fallback_1" } },
      ],
      logger: { info: () => {}, warn: () => {} },
    });

    const g = genieService(svc, failover);
    const t1 = await runTurn(g, u, undefined, `Cancel order ${a.order_id}`);
    expect(cancelCalls).toBe(1);
    expect((await svc.orders.track(u, a.order_id, { readOnly: true })).status).toBe("placed");
    expect(t1.text).toMatch(/couldn't verify|check Orders/i);
    expect(primary.wasExhausted()).toBe(false);
    expect(fallback.wasExhausted()).toBe(false);

    // 2. A NEW genuine user request on a subsequent turn IS allowed to cancel cleanly once service recovers!
    shouldFail = false;
    const g2 = genieService(svc, scripted([[{ name: "cancel_order", args: { order_id: a.order_id } }], "Cancelled."]).provider);
    const t2 = await runTurn(g2, u, t1.id, `Cancel order ${a.order_id}`);
    expect(cancelCalls).toBe(2);
    expect((await svc.orders.track(u, a.order_id, { readOnly: true })).status).toBe("cancelled");
    expect(t2.order?.status).toBe("cancelled");
  });

  it("rejects a mismatched order_id returned by track_order before emitting any card or order event", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    const a = await seedOrder(svc, u);
    const b = await seedOrder(svc, u);

    // Simulate a buggy/mismatched view returning B even when A was requested
    const realTrack = svc.orders.track.bind(svc.orders);
    svc.orders.track = async (uid) => realTrack(uid, b.order_id);

    const sc = scripted([[{ name: "track_order", args: { order_id: a.order_id } }], "Checking."]);
    const t = await runTurn(genieService(svc, sc.provider), u, undefined, `Track order ${a.order_id}`);

    // Must NOT emit B's card or status for A!
    expect(t.ev.some((e) => e.type === "order" && e.order.order_id === b.order_id)).toBe(false);
    expect(t.text).toMatch(/couldn't verify|did not match/i);
    expect(t.text).not.toContain(b.order_id);
  });
});
