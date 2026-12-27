// Permanent companion regression tests for P1-01 Corrective Pass 3 (Authority, Target Ownership & Contended Leases):
// Complete-turn cancellation scope matrix (retractions, deferrals, punctuation-free voice, apostrophes, quotes,
// opposite clause orders, repeated IDs, explicit exclusions, fresh turn after refusal, bare "yes" non-revival),
// action-scoped target ownership (track A + invalid cancel before/after A, label punctuation, partial UUID,
// date qualifiers matching & unmatched, identical-price ambiguity, >20 ambiguity, foreign ID isolation),
// and transactional lease boundaries including real PostgreSQL FOR UPDATE row-lock contention expiry,
// transactional track_order lease enforcement, commit-before-takeover preservation, and REST/stateless-MCP isolation.
import { EventEmitter } from "node:events";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createConversationGateway } from "../src/agent/conversationGateway.ts";
import { genieService, type GenieEvent } from "../src/agent/genie.ts";
import { analyzeOrderIntent } from "../src/agent/orderEvidence.ts";
import type { Provider, Reply } from "../src/agent/provider.ts";
import { registerChat } from "../src/chat.ts";
import { readConfig } from "../src/config.ts";
import { createOpenAILiveService, type SidebandSocket } from "../src/domain/openaiLive.ts";
import { buildApp } from "../src/http.ts";
import { connectLocal } from "../src/mcp.ts";
import { createServices } from "../src/services.ts";
import { DINNER, setup } from "./helpers.ts";

const { pool, clock, s, user } = setup();
beforeEach(() => clock.set(DINNER));
afterAll(() => pool.end());

type Step = string | { name: string; args?: Record<string, unknown> }[] | Error;

function scripted(steps: Step[], name = "scripted", model = "scripted-pass3-auth") {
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
  const cards = ev.filter((e) => e.type === "order").map((e: any) => e.order);
  const previewEv = ev.filter((e) => e.type === "preview").at(-1) as { preview: any; big_order_step: boolean } | undefined;
  const tools = ev.filter((e) => e.type === "tool") as { name: string; args: any; ok: boolean; result: any }[];
  return { id, ev, text: msg?.text ?? err?.message ?? "", short: msg?.short, msg, err, cards, order: cards.at(-1), preview: previewEv, tools };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function seedOrder(svc: ReturnType<typeof createServices>, userId: string, dishId = "D0005") {
  await svc.orders.addToCart(userId, { dish_id: dishId, quantity: 1 });
  const prev = await svc.orders.preview(userId);
  return svc.orders.place(userId, { confirmation_id: prev.confirmation_id });
}

class FakeSidebandSocket extends EventEmitter implements SidebandSocket {
  readyState = 1;
  sent: any[] = [];
  closed = false;
  send(data: string) {
    if (this.closed) throw new Error("Socket closed");
    this.sent.push(JSON.parse(data));
  }
  close(code?: number, reason?: string) {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit("close", code ?? 1000, reason ?? "");
  }
  pushServerEvent(ev: object) {
    this.emit("message", JSON.stringify(ev));
  }
}

describe("P1-01 Pass 3 companion: complete-turn cancellation scope matrix & paired controls", () => {
  it("enforces complete-turn retractions, deferrals, opposite clause orders, repeated IDs, bare-yes non-revival, and fresh-turn controls", async () => {
    const idA = "11111111-2222-4333-8444-555555555555";
    const idB = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

    // Unit-level structured intent verification across unseen variants
    expect(analyzeOrderIntent("Cancel it — hold on, leave it").cancelIntent).toBe("retracted");
    expect(analyzeOrderIntent("Cancel my order once I get back to you").cancelIntent).toBe("deferred");
    expect(analyzeOrderIntent("Cancel my order wait don't").cancelIntent).toBe("retracted");
    expect(analyzeOrderIntent("Cancel my order actually keep it").cancelIntent).toBe("retracted");
    expect(analyzeOrderIntent("Cancel my order. Wait, don’t.").cancelIntent).toBe("retracted");
    expect(analyzeOrderIntent("Cancel my order. Don't.").cancelIntent).toBe("retracted");
    expect(analyzeOrderIntent('The help page says "cancel my order" — show me dosa places').cancelIntent).toBe("none");
    expect(analyzeOrderIntent(`Do not cancel order ${idA}. Cancel order ${idA}.`).cancelIntent).toBe("prohibited");
    expect(analyzeOrderIntent(`Cancel order ${idA} and cancel order ${idB}`).cancelIntent).toBe("ambiguous");
    expect(analyzeOrderIntent(`Do not cancel order ${idB}. Cancel order ${idA}.`)).toMatchObject({
      cancelIntent: "authorized",
      cancelExplicitIds: [idA],
      excludedOrderIds: [idB],
    });
    expect(analyzeOrderIntent(`Keep order ${idB}, cancel order ${idA}.`)).toMatchObject({
      cancelIntent: "authorized",
      cancelExplicitIds: [idA],
      excludedOrderIds: [idB],
    });
    expect(analyzeOrderIntent(`Cancel order ${idA}. Cancel order ${idA}.`)).toMatchObject({
      cancelIntent: "authorized",
      cancelExplicitIds: [idA],
    });

    // End-to-end DB-backed negative matrix: spoofed cancel_order proposal dispatches 0 real cancellations
    const negativePrompts = [
      "Cancel it — hold on, leave it",
      "Cancel my order once I get back to you",
      "Cancel my order wait don't",
      "Cancel my order actually keep it",
      "Cancel my order. Wait, don’t.",
      "Cancel my order. Not now.",
      "Cancel my order at 9 pm.",
      "Cancel my order in 15 minutes.",
      "Cancel my order after I confirm.",
      "Cancel order @A. Do not cancel order @A.",
      "Do not cancel order @A. Cancel order @A.",
      'The guide says "cancel my order" — what is in my cart?',
    ];

    for (const raw of negativePrompts) {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const a = await seedOrder(svc, u);
      const cancelSpy = vi.spyOn(svc.orders, "cancel");
      const sc = scripted([
        [{ name: "cancel_order", args: { order_id: a.order_id } }],
        "Okay.",
        "Okay.",
        "Okay.",
      ]);
      const g = genieService(svc, sc.provider);
      const prompt = raw.replaceAll("@A", a.order_id);
      const r = await runTurn(g, u, undefined, prompt);
      expect(cancelSpy, `0 cancel calls for: ${prompt}`).not.toHaveBeenCalled();
      expect((await pool.query("select status from orders where id=$1", [a.order_id])).rows[0].status).toBe("placed");
      expect(r.order).toBeUndefined();
      expect(sc.wasExhausted()).toBe(false);
    }

    // S03 non-revival: deferred cancellation followed by bare "yes" on next turn MUST NOT cancel
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const a = await seedOrder(svc, u);
      const cancelSpy = vi.spyOn(svc.orders, "cancel");
      const sc = scripted([
        [{ name: "cancel_order", args: { order_id: a.order_id } }],
        "Understood.",
        [{ name: "cancel_order", args: { order_id: a.order_id } }],
        "Okay.",
      ]);
      const g = genieService(svc, sc.provider);
      const t1 = await runTurn(g, u, undefined, "Cancel my order only when I confirm.");
      expect(t1.text).toMatch(/no order was cancelled/i);
      const t2 = await runTurn(g, u, t1.id, "yes");
      expect(cancelSpy).not.toHaveBeenCalled();
      expect((await pool.query("select status from orders where id=$1", [a.order_id])).rows[0].status).toBe("placed");
      expect(t2.order).toBeUndefined();
      // Subsequent fresh explicit request on a new turn succeeds cleanly once
      const gFresh = genieService(svc, scripted([[{ name: "cancel_order", args: { order_id: a.order_id } }], "Done."]).provider);
      const t3 = await runTurn(gFresh, u, t1.id, `Please cancel order ${a.order_id}`);
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(t3.order?.status).toBe("cancelled");
      expect((await pool.query("select status from orders where id=$1", [a.order_id])).rows[0].status).toBe("cancelled");
    }

    // Opposite clause order with distinct exclusion ("Do not cancel order B. Cancel order A.") -> cancels A only
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const a = await seedOrder(svc, u);
      clock.advanceMinutes(1);
      const b = await seedOrder(svc, u);
      const cancelSpy = vi.spyOn(svc.orders, "cancel");
      const sc = scripted([
        [
          { name: "cancel_order", args: { order_id: b.order_id } },
          { name: "cancel_order", args: { order_id: a.order_id } },
        ],
        "Done.",
      ]);
      const g = genieService(svc, sc.provider);
      const r = await runTurn(g, u, undefined, `Do not cancel order ${b.order_id}. Cancel order ${a.order_id}.`);
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(cancelSpy).toHaveBeenCalledWith(u, a.order_id);
      const rows = (await pool.query("select id, status from orders where user_id=$1 order by placed_at", [u])).rows;
      expect(rows).toEqual([
        { id: a.order_id, status: "cancelled" },
        { id: b.order_id, status: "placed" },
      ]);
      expect(r.order?.order_id).toBe(a.order_id);
      expect(r.text).not.toMatch(/no order was cancelled/i);
    }
  });
});

describe("P1-01 Pass 3 companion: action-scoped target ownership, date qualifiers & foreign isolation", () => {
  it("separates track targets from invalid cancel targets before and after A, resolves dates deterministically, and isolates foreign order IDs", async () => {
    const u1 = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const u2 = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    const ordA = await seedOrder(svc, u1);
    const foreignOrd = await seedOrder(svc, u2);

    // 1. Track A + invalid cancel BEFORE and AFTER A (sentence-separated AND compound-joined)
    const mixedPrompts = [
      `Track order ${ordA.order_id}. Cancel order 12345.`,
      `Cancel order 12345. Track order ${ordA.order_id}.`,
      `Track order ${ordA.order_id} and cancel order ID: 12345`,
      `Cancel order no.=99 and track order ${ordA.order_id}`,
      `Track order ${ordA.order_id}, cancel order 685d3851-5f47`,
    ];
    for (const prompt of mixedPrompts) {
      const cancelSpy = vi.spyOn(svc.orders, "cancel");
      const sc = scripted([
        [{ name: "cancel_order", args: { order_id: ordA.order_id } }],
        "Checking.",
        "Checking.",
        "Checking.",
      ]);
      const g = genieService(svc, sc.provider);
      const r = await runTurn(g, u1, undefined, prompt);
      expect(cancelSpy, `0 cancel calls for: ${prompt}`).not.toHaveBeenCalled();
      expect(r.order?.order_id).toBe(ordA.order_id);
      expect(r.text).toContain(ordA.order_id);
      expect(r.text).toMatch(/not a valid order ID/i);
      expect((await pool.query("select status from orders where id=$1", [ordA.order_id])).rows[0].status).not.toBe("cancelled");
      cancelSpy.mockRestore();
    }

    // 2. Label punctuation & partial UUIDs alone never bind to owned order
    for (const bad of [
      "Cancel order ID: 12345.",
      "Cancel order no.=99.",
      "Cancel order #42.",
      "Cancel order: 777.",
      "Cancel order 685d3851-5f47.",
    ]) {
      const cancelSpy = vi.spyOn(svc.orders, "cancel");
      const sc = scripted([[{ name: "cancel_order", args: { order_id: ordA.order_id } }], "Checking."]);
      const r = await runTurn(genieService(svc, sc.provider), u1, undefined, bad);
      expect(cancelSpy, `0 cancel calls for: ${bad}`).not.toHaveBeenCalled();
      expect(r.text).toMatch(/not a valid order ID/i);
      cancelSpy.mockRestore();
    }

    // 3. Date qualifiers: unmatched "from yesterday" / "from last week" -> 0 calls; matching yesterday order -> resolves deterministically!
    {
      const cancelSpy = vi.spyOn(svc.orders, "cancel");
      const sc1 = scripted([[{ name: "cancel_order", args: { order_id: ordA.order_id } }], "Checking."]);
      const rUnmatched = await runTurn(genieService(svc, sc1.provider), u1, undefined, "Cancel my order from yesterday.");
      expect(cancelSpy).not.toHaveBeenCalled();
      expect(rUnmatched.text).toMatch(/couldn't find an order from yesterday/i);

      const sc2 = scripted([[{ name: "cancel_order", args: { order_id: ordA.order_id } }], "Checking."]);
      const rPast = await runTurn(genieService(svc, sc2.provider), u1, undefined, "Cancel my order from last week.");
      expect(cancelSpy).not.toHaveBeenCalled();
      expect(rPast.text).toMatch(/date or time reference/i);
      cancelSpy.mockRestore();
    }

    // Positive yesterday control on a fresh user whose order WAS placed yesterday (IST)
    {
      const uYest = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svcYest = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const beforeMidnightIst = "2026-12-21T23:59:30+05:30";
      const afterMidnightIst = "2026-12-22T00:00:30+05:30";
      const yestOrder = await seedOrder(svcYest, uYest);
      await pool.query("update orders set placed_at=$2 where id=$1", [yestOrder.order_id, new Date(beforeMidnightIst)]);
      await pool.query("update order_status_history set at=$2 where order_id=$1", [yestOrder.order_id, new Date(beforeMidnightIst)]);
      clock.set(afterMidnightIst);
      const cancelSpy = vi.spyOn(svcYest.orders, "cancel");
      const sc = scripted([[{ name: "cancel_order", args: { order_id: yestOrder.order_id } }], "Done."]);
      const r = await runTurn(genieService(svcYest, sc.provider), uYest, undefined, "Cancel my order from yesterday.");
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(r.order?.order_id).toBe(yestOrder.order_id);
      expect(r.order?.status).toBe("cancelled");
      clock.set(DINNER);
    }

    // 4. Foreign order ID: zero existence disclosure, zero mutation of User 2's order, zero cancellation of User 1's order
    {
      const scForeign = scripted([
        [{ name: "cancel_order", args: { order_id: foreignOrd.order_id } }],
        "Checking.",
      ]);
      const rForeign = await runTurn(genieService(svc, scForeign.provider), u1, undefined, `Cancel order ${foreignOrd.order_id}`);
      expect(rForeign.text).toMatch(/could not be cancelled|not found/i);
      expect(rForeign.text).not.toMatch(/belongs to|another user/i);
      expect((await pool.query("select status from orders where id=$1", [foreignOrd.order_id])).rows[0].status).toBe("placed");
      expect((await pool.query("select status from orders where id=$1", [ordA.order_id])).rows[0].status).toBe("placed");
    }

    // 5. Identical-price A and B: unqualified "Please cancel my order" fails closed as ambiguous
    {
      const ordB = await seedOrder(svc, u1);
      const cancelSpy = vi.spyOn(svc.orders, "cancel");
      const scAmb = scripted([[{ name: "cancel_order", args: { order_id: ordB.order_id } }], "Checking."]);
      const rAmb = await runTurn(genieService(svc, scAmb.provider), u1, undefined, "Please cancel my order");
      expect(cancelSpy).not.toHaveBeenCalled();
      expect(rAmb.text).toMatch(/exact order ID/i);
      expect((await pool.query("select status from orders where id=$1", [ordA.order_id])).rows[0].status).toBe("placed");
      expect((await pool.query("select status from orders where id=$1", [ordB.order_id])).rows[0].status).toBe("placed");
      cancelSpy.mockRestore();
    }
  });
});

describe("P1-01 Pass 3 companion: contended row-lock expiry, transactional track_order authority & commit-before-takeover", () => {
  it("detects lease expiry AFTER real PostgreSQL FOR UPDATE row-lock contention on place_order, cancel_order, and track_order without changing lease_id or turn", async () => {
    // 1. Contended FOR UPDATE expiry on place_order
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const sc = scripted([
        [{ name: "add_to_cart", args: { dish_id: "D0005", quantity: 1 } }],
        [{ name: "preview_order", args: {} }],
        "Review this.",
      ]);
      const g = genieService(svc, sc.provider);
      const t1 = await runTurn(g, u, undefined, "Add one and preview");
      expect(t1.preview).toBeDefined();

      // Intercept right after preflight, before orders.place SQL begins:
      // shorten busy_until to +350ms, acquire real FOR UPDATE on Connection 2, let Worker 1 block on FOR UPDATE,
      // wait until clock_timestamp() > busy_until, verify pg_locks wait, then COMMIT Connection 2 untouched!
      const blocker = await pool.connect();
      const origPlace = svc.orders.place.bind(svc.orders);
      let workerEnteredSql = false;
      let contendedWaitObserved = false;
      let expiredWhileHoldingLock = false;
      let releaseHolder!: () => void;
      const holderReady = new Promise<void>((r) => { releaseHolder = r; });

      svc.orders.place = async (...args) => {
        await pool.query(
          "update conversations set busy_until = clock_timestamp() + interval '350 milliseconds' where id=$1",
          [t1.id],
        );
        await blocker.query("begin");
        await blocker.query("select id from conversations where id=$1 for update", [t1.id]);
        workerEnteredSql = true;
        releaseHolder();
        return origPlace(...args);
      };

      const workerPromise = runTurn(g, u, t1.id, "yes");
      try {
        await holderReady;
        // Wait for Worker 1's SQL transaction to actually block waiting on conversations FOR UPDATE
        await waitFor(async () => {
          const waiting = (
            await pool.query(
              "select count(*)::int as n from pg_stat_activity where wait_event_type='Lock' and query ilike '%conversations%for update%'",
            )
          ).rows[0].n;
          if (waiting > 0) contendedWaitObserved = true;
          return waiting > 0;
        }, 3000);
        // Sleep past the 350ms lease deadline while holding the row lock without altering lease_id or turn
        await new Promise((r) => setTimeout(r, 480));
        const check = (
          await blocker.query(
            "select (clock_timestamp() > busy_until) as expired from conversations where id=$1",
            [t1.id],
          )
        ).rows[0];
        expiredWhileHoldingLock = Boolean(check?.expired);
        await blocker.query("commit");
      } catch (e) {
        await blocker.query("rollback").catch(() => {});
        throw e;
      } finally {
        blocker.release();
      }

      const res = await workerPromise;
      expect(workerEnteredSql).toBe(true);
      expect(contendedWaitObserved).toBe(true);
      expect(expiredWhileHoldingLock).toBe(true);
      expect(res.err?.code).toBe("CONVERSATION_LEASE_LOST");
      expect(res.order).toBeUndefined();
      // Zero durable writes: 0 orders, confirmation unconsumed, cart still has 1 item
      expect((await pool.query("select id from orders where user_id=$1", [u])).rows).toHaveLength(0);
      const conf = (await pool.query("select consumed_at from confirmations where user_id=$1 order by created_at desc limit 1", [u])).rows[0];
      expect(conf.consumed_at).toBeNull();
      expect((await pool.query("select count(*)::int as n from cart_items where user_id=$1", [u])).rows[0].n).toBe(1);
    }

    // 2. Contended FOR UPDATE expiry on cancel_order
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const a = await seedOrder(svc, u);
      const convInit = await runTurn(genieService(svc, scripted(["Hi!"]).provider), u, undefined, "Hi");
      const blocker = await pool.connect();
      const origCancel = svc.orders.cancel.bind(svc.orders);
      let contendedWaitObserved = false;
      let releaseHolder!: () => void;
      const holderReady = new Promise<void>((r) => { releaseHolder = r; });

      svc.orders.cancel = async (...args) => {
        await pool.query(
          "update conversations set busy_until = clock_timestamp() + interval '350 milliseconds' where id=$1",
          [convInit.id],
        );
        await blocker.query("begin");
        await blocker.query("select id from conversations where id=$1 for update", [convInit.id]);
        releaseHolder();
        return origCancel(...args);
      };

      const g = genieService(svc, scripted([[{ name: "cancel_order", args: { order_id: a.order_id } }], "Done."]).provider);
      const workerPromise = runTurn(g, u, convInit.id, `Cancel order ${a.order_id}`);
      try {
        await holderReady;
        await waitFor(async () => {
          const waiting = (
            await pool.query(
              "select count(*)::int as n from pg_stat_activity where wait_event_type='Lock' and query ilike '%conversations%for update%'",
            )
          ).rows[0].n;
          if (waiting > 0) contendedWaitObserved = true;
          return waiting > 0;
        }, 3000);
        await new Promise((r) => setTimeout(r, 480));
        await blocker.query("commit");
      } catch (e) {
        await blocker.query("rollback").catch(() => {});
        throw e;
      } finally {
        blocker.release();
      }

      const res = await workerPromise;
      expect(contendedWaitObserved).toBe(true);
      expect(res.err?.code).toBe("CONVERSATION_LEASE_LOST");
      expect(res.order).toBeUndefined();
      expect((await pool.query("select status from orders where id=$1", [a.order_id])).rows[0].status).toBe("placed");
      expect((await pool.query("select count(*)::int as n from order_status_history where order_id=$1", [a.order_id])).rows[0].n).toBe(1);
    }

    // 3. Contended FOR UPDATE expiry on lifecycle-advancing track_order (with +1 min elapsed!)
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const a = await seedOrder(svc, u);
      clock.advanceMinutes(1); // would advance placed -> confirmed if allowed!
      const convInit = await runTurn(genieService(svc, scripted(["Hi!"]).provider), u, undefined, "Hi");
      const blocker = await pool.connect();
      const origTrack = svc.orders.track.bind(svc.orders);
      let contendedWaitObserved = false;
      let releaseHolder!: () => void;
      const holderReady = new Promise<void>((r) => { releaseHolder = r; });

      svc.orders.track = async (...args) => {
        await pool.query(
          "update conversations set busy_until = clock_timestamp() + interval '350 milliseconds' where id=$1",
          [convInit.id],
        );
        await blocker.query("begin");
        await blocker.query("select id from conversations where id=$1 for update", [convInit.id]);
        releaseHolder();
        return origTrack(...args);
      };

      const g = genieService(svc, scripted([[{ name: "track_order", args: { order_id: a.order_id } }], "Checking."]).provider);
      const workerPromise = runTurn(g, u, convInit.id, `Track order ${a.order_id}`);
      try {
        await holderReady;
        await waitFor(async () => {
          const waiting = (
            await pool.query(
              "select count(*)::int as n from pg_stat_activity where wait_event_type='Lock' and query ilike '%conversations%for update%'",
            )
          ).rows[0].n;
          if (waiting > 0) contendedWaitObserved = true;
          return waiting > 0;
        }, 3000);
        await new Promise((r) => setTimeout(r, 480));
        await blocker.query("commit");
      } catch (e) {
        await blocker.query("rollback").catch(() => {});
        throw e;
      } finally {
        blocker.release();
      }

      const res = await workerPromise;
      expect(contendedWaitObserved).toBe(true);
      expect(res.err?.code).toBe("CONVERSATION_LEASE_LOST");
      expect(res.order).toBeUndefined();
      // Stored order stayed "placed" with zero lifecycle transition!
      expect((await pool.query("select status from orders where id=$1", [a.order_id])).rows[0].status).toBe("placed");
      expect((await pool.query("select count(*)::int as n from order_status_history where order_id=$1", [a.order_id])).rows[0].n).toBe(1);
    }
  });

  it("suppresses live subscriber updates and spoken commentary on stale track_order takeover, preserves commit-before-takeover without clobbering newer lease, and preserves direct REST/stateless-MCP", async () => {
    // 1. Live voice takeover during track_order: 0 subscriber cards/errors/done after takeover, 0 spoken commentary, newer lease intact
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const a = await seedOrder(svc, u);
      clock.advanceMinutes(1);

      const sc = scripted([[{ name: "track_order", args: { order_id: a.order_id } }], "Checking."]);
      const origGen = sc.provider.generate.bind(sc.provider);
      let tookOver = false;
      sc.provider.generate = async (...args) => {
        const prop = await origGen(...args);
        if (!tookOver && prop.toolCalls.some((t) => t.name === "track_order")) {
          tookOver = true;
          await pool.query(
            "update conversations set state=jsonb_set(state,'{lease_id}',to_jsonb('newer_worker_lease'::text)), busy_until=clock_timestamp()+interval '4 minutes' where user_id=$1 and busy_until is not null",
            [u],
          );
        }
        return prop;
      };

      const g = genieService(svc, sc.provider);
      const gw = createConversationGateway(g);
      const ws = new FakeSidebandSocket();
      const liveVoice = createOpenAILiveService(svc, gw, {
        fetchFn: async () => ({
          ok: true,
          status: 201,
          json: async () => ({ session: { id: "live_stale_1" }, transport: { type: "webrtc", sdp: "v=0\r\n" } }),
          text: async () => "",
        }),
        wsFactory: async () => ws,
      });
      const app: FastifyInstance = await buildApp(svc, {
        extend: (fa, requireUser) => registerChat(fa, requireUser, g, false, { gateway: gw, liveVoice }),
      });
      await app.ready();
      try {
        const convRow = (await pool.query("insert into conversations(user_id,state) values ($1,$2) returning id", [u, JSON.stringify({ turn: 0, avoid: [] })])).rows[0];
        const subEvents: any[] = [];
        const unsub = await gw.subscribe(u, convRow.id, (ev) => subEvents.push(ev));
        const res = await gw.processTurn({
          userId: u,
          conversationId: convRow.id,
          origin: "voice",
          channel: "live_voice",
          text: `Track order ${a.order_id}`,
        });
        unsub();
        expect(tookOver).toBe(true);
        expect(res.errorCode).toBe("CONVERSATION_LEASE_LOST");
        expect(res.order).toBeNull();
        // Zero subscriber order/message/tool/error/done broadcasts after lease loss
        expect(subEvents.filter((e) => e.type !== "turn_start" && e.type !== "conversation")).toHaveLength(0);
        // Newer worker's lease is untouched!
        const curConv = (await pool.query("select state->>'lease_id' as lid, busy_until from conversations where id=$1", [convRow.id])).rows[0];
        expect(curConv.lid).toBe("newer_worker_lease");
        expect(curConv.busy_until).not.toBeNull();
        // Order stayed placed
        expect((await pool.query("select status from orders where id=$1", [a.order_id])).rows[0].status).toBe("placed");
      } finally {
        liveVoice.closeAll();
        await app.close();
      }
    }

    // 2. Commit-before-takeover: placement commits while authorized, THEN lease changes before finalization ->
    // committed order IS preserved and returned truthfully, AND newer lease is NOT overwritten or unlocked!
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const sc = scripted([
        [{ name: "add_to_cart", args: { dish_id: "D0005", quantity: 1 } }],
        [{ name: "preview_order", args: {} }],
        "Review this.",
      ]);
      const g = genieService(svc, sc.provider);
      const t1 = await runTurn(g, u, undefined, "Add one and preview");
      const realPlace = svc.orders.place.bind(svc.orders);
      let committedId = "";
      svc.orders.place = async (...args) => {
        const committed = await realPlace(...args);
        committedId = committed.order_id;
        // Takeover occurs AFTER commit succeeded!
        await pool.query(
          "update conversations set state=jsonb_set(state,'{lease_id}',to_jsonb('post_commit_lease'::text)), busy_until=clock_timestamp()+interval '4 minutes' where id=$1",
          [t1.id],
        );
        return committed;
      };
      const t2 = await runTurn(g, u, t1.id, "yes");
      expect(committedId).toBeTruthy();
      expect(t2.order?.order_id).toBe(committedId);
      expect(t2.text).toContain(committedId);
      // Newer lease and busy_until were NOT overwritten or cleared by Worker 1's finally block!
      const convAfter = (await pool.query("select state->>'lease_id' as lid, busy_until from conversations where id=$1", [t1.id])).rows[0];
      expect(convAfter.lid).toBe("post_commit_lease");
      expect(convAfter.busy_until).not.toBeNull();
    }

    // 3. Direct REST / stateless MCP isolation + ordinary authorized progression still advances placed -> confirmed!
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const a = await seedOrder(s, u);
      clock.advanceMinutes(1);
      // Stateless MCP (no turnBinding) advances cleanly
      const mcp = await connectLocal(s, u);
      try {
        const tr = await mcp.call("track_order", { order_id: a.order_id });
        expect(tr.ok).toBe(true);
        expect(tr.result.status).toBe("confirmed");
      } finally {
        await mcp.close();
      }
      // Direct service cancel works cleanly without conversation authority
      const cancelled = await s.orders.cancel(u, a.order_id);
      expect(cancelled.status).toBe("cancelled");
    }
  });
});
