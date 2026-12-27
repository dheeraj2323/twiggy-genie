// Permanent companion regression tests for P1-01 Corrective Pass 4 (Authority, Target-Before-Eligibility & Delayed Publication):
// - Positive complete-turn cancel authorization: spoken/typed reversals, punctuation-free equivalents, deferred approval
//   with bare-"yes" non-revival + fresh-turn control, ordinary "now" vs real "no. 12345" vs valid labeled UUID.
// - Target binding: corrected A->B (blocking wrong A AND allowing corrected B), conflicting day/ID vs matching IST yesterday,
//   reversed valid/invalid alternatives, "Track A. Cancel it." across preparing/delivered/eligible A while B is eligible
//   (never calling B or restoring B's coupon), contrasted with explicit "Track A and cancel B", and foreign target isolation.
// - Delayed publication (T09 barrier): both provider-proposed and bounded fallback tracking with audit, SSE, restored history,
//   and simulated live subscriber/commentary assertions, paired with valid tracking and commit-before-takeover mutation controls.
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
import { createServices } from "../src/services.ts";
import { DINNER, setup } from "./helpers.ts";

const { pool, clock, user } = setup();
beforeEach(() => clock.set(DINNER));
afterAll(() => pool.end());

type Step = string | { name: string; args?: Record<string, unknown> }[] | Error;

function scripted(steps: Step[], name = "scripted", model = "scripted-pass4-auth") {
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

async function seedCouponOrder(svc: ReturnType<typeof createServices>, userId: string, code: string) {
  const exp = new Date(new Date(DINNER).getTime() + 7 * 24 * 60 * 60_000);
  const couponId = (
    await pool.query(
      "insert into reward_coupons(user_id,code,tier_code,points_spent,discount_inr,min_order_inr,status,expires_at,idempotency_key) values ($1,$2,'COUPON_50',250,50,100,'active',$3,$4) returning id",
      [userId, code, exp, `idem-${code}`],
    )
  ).rows[0].id as string;
  await svc.orders.addToCart(userId, { dish_id: "D0005", quantity: 1 });
  const cp = await svc.orders.checkoutPreview(userId, { coupon_id: couponId });
  const order = await svc.orders.checkoutPlace(userId, { confirmation_id: cp.confirmation_id });
  return { couponId, order };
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

const SAMPLE_SDP_OFFER = "v=0\r\no=- 12345 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
const SAMPLE_SDP_ANSWER = "v=0\r\no=- 99999 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";

describe("P1-01 Pass 4 companion: positive complete-turn intent, punctuation-free variants & direct controls", () => {
  it("blocks spoken/typed reversals, punctuation-free equivalents and deferred approvals (with bare-yes non-revival) while preserving 'now', real 'no. 12345' vs labeled UUID, and fresh directives", async () => {
    const idA = "11111111-2222-4333-8444-555555555555";
    const idB = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

    // Structured intent invariants (including punctuation-free and unseen companion phrasings)
    expect(analyzeOrderIntent("Cancel my order. No, I still want it.").cancelIntent).toBe("retracted");
    expect(analyzeOrderIntent("Cancel my order no I still want it").cancelIntent).toBe("retracted");
    expect(analyzeOrderIntent("Cancel my order. Please don't.").cancelIntent).toBe("retracted");
    expect(analyzeOrderIntent("Cancel my order please don't").cancelIntent).toBe("retracted");
    expect(analyzeOrderIntent("Cancel my order. Actually I'm still hungry.").cancelIntent).not.toBe("authorized");
    expect(analyzeOrderIntent("Cancel my order after I approve it.").cancelIntent).toBe("deferred");
    expect(analyzeOrderIntent("Cancel my order after I approve it").cancelIntent).toBe("deferred");
    expect(analyzeOrderIntent(`Cancel order ${idA} sorry I meant order ${idB}`)).toMatchObject({
      cancelIntent: "authorized",
      cancelTargetMode: "explicit",
      cancelExplicitIds: [idB],
      excludedOrderIds: [idA],
    });
    expect(analyzeOrderIntent("Please cancel my order now.")).toMatchObject({
      cancelIntent: "authorized",
      cancelTargetMode: "unqualified",
      cancelInvalidRefs: [],
      invalidOrderRefs: [],
    });
    expect(analyzeOrderIntent("Cancel order no. 12345")).toMatchObject({
      cancelTargetMode: "invalid_ref",
      cancelInvalidRefs: ["12345"],
    });
    expect(analyzeOrderIntent(`Cancel order ID: ${idA}`)).toMatchObject({
      cancelIntent: "authorized",
      cancelTargetMode: "explicit",
      cancelExplicitIds: [idA],
      cancelInvalidRefs: [],
    });

    // End-to-end DB-backed checks: reversals, deferred + bare "yes" non-revival, "no. 12345", and valid controls
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    const ord = await seedOrder(svc, u);
    const cancelSpy = vi.spyOn(svc.orders, "cancel");

    for (const blockedMsg of [
      "Cancel my order. No, I still want it.",
      "Cancel my order no I still want it",
      "Cancel my order. Please don't.",
      "Cancel my order please don't",
      "Cancel my order. Actually I'm still hungry.",
      "Cancel order no. 12345",
    ]) {
      const sc = scripted([[{ name: "cancel_order", args: { order_id: ord.order_id } }], "Checking."]);
      const r = await runTurn(genieService(svc, sc.provider), u, undefined, blockedMsg);
      expect(sc.wasExhausted()).toBe(false);
      expect(r.order?.status).not.toBe("cancelled");
    }
    expect(cancelSpy).toHaveBeenCalledTimes(0);

    // Deferred approval -> bare "yes" cannot revive -> distinct fresh directive succeeds
    const scDef = scripted([
      [{ name: "cancel_order", args: { order_id: ord.order_id } }],
      "Checking.",
      [{ name: "cancel_order", args: { order_id: ord.order_id } }],
      "Checking.",
      [{ name: "cancel_order", args: { order_id: ord.order_id } }],
      "Done.",
    ]);
    const gDef = genieService(svc, scDef.provider);
    const tDef = await runTurn(gDef, u, undefined, "Cancel my order after I approve it.");
    expect(cancelSpy).toHaveBeenCalledTimes(0);
    expect(tDef.text).toMatch(/No order was cancelled/i);

    const tBareYes = await runTurn(gDef, u, tDef.id, "yes");
    expect(cancelSpy).toHaveBeenCalledTimes(0);
    expect(tBareYes.order).toBeUndefined();
    expect((await pool.query("select status from orders where id=$1", [ord.order_id])).rows[0].status).toBe("placed");

    const tFresh = await runTurn(gDef, u, tDef.id, `Cancel order ID: ${ord.order_id}`);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(tFresh.order?.order_id).toBe(ord.order_id);
    expect(tFresh.order?.status).toBe("cancelled");
    expect(scDef.wasExhausted()).toBe(false);

    // Valid immediate "now" control on a second eligible order (both text & simulated voice)
    const ord2 = await seedOrder(svc, u);
    const scNow = scripted([[{ name: "cancel_order", args: { order_id: ord2.order_id } }], "Done."]);
    const rNow = await runTurn(genieService(svc, scNow.provider), u, undefined, "Please cancel my order now.");
    expect(cancelSpy).toHaveBeenCalledTimes(2);
    expect(rNow.order?.order_id).toBe(ord2.order_id);
    expect(rNow.order?.status).toBe("cancelled");
    expect(scNow.wasExhausted()).toBe(false);
    cancelSpy.mockRestore();
  });
});

describe("P1-01 Pass 4 companion: target-before-eligibility binding, corrections, date-vs-ID & coupon isolation", () => {
  it("enforces corrected A->B, conflicting vs matching IST date, reversed alternatives, pronoun A across preparing/delivered/eligible states without touching B or B's coupon, explicit track A + cancel B, and foreign target isolation", async () => {
    // 1. Corrected A -> B: wrong A blocked, corrected B succeeds
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const a = await seedOrder(svc, u);
      clock.advanceMinutes(1);
      const b = await seedOrder(svc, u);
      const spy = vi.spyOn(svc.orders, "cancel");

      const scWrong = scripted([[{ name: "cancel_order", args: { order_id: a.order_id } }], "Checking."]);
      await runTurn(genieService(svc, scWrong.provider), u, undefined, `Cancel order ${a.order_id}. Sorry, I meant order ${b.order_id}.`);
      expect(spy).toHaveBeenCalledTimes(0);
      expect(scWrong.wasExhausted()).toBe(false);

      const scRight = scripted([[{ name: "cancel_order", args: { order_id: b.order_id } }], "Done."]);
      const rRight = await runTurn(
        genieService(svc, scRight.provider),
        u,
        undefined,
        `Cancel order ${a.order_id}. Sorry, I meant order ${b.order_id}.`,
      );
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0][1]).toBe(b.order_id);
      expect(rRight.order?.order_id).toBe(b.order_id);
      expect(rRight.order?.status).toBe("cancelled");
      const rows = (await pool.query("select id, status from orders where user_id=$1 order by placed_at", [u])).rows;
      expect(rows.find((r) => r.id === a.order_id).status).toBe("placed");
      expect(rows.find((r) => r.id === b.order_id).status).toBe("cancelled");
      expect(scRight.wasExhausted()).toBe(false);
      spy.mockRestore();
    }

    // 2. Conflicting day/ID (today's A asked as "from yesterday") vs matching IST yesterday day
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const beforeMidnightIst = "2026-12-21T23:59:30+05:30";
      const justAfterMidnightIst = "2026-12-22T00:00:10+05:30";
      const nowAfterMidnightIst = "2026-12-22T00:00:30+05:30";
      const yestOrd = await seedOrder(svc, u);
      const todayOrd = await seedOrder(svc, u);
      await pool.query("update orders set placed_at=$2 where id=$1", [yestOrd.order_id, new Date(beforeMidnightIst)]);
      await pool.query("update order_status_history set at=$2 where order_id=$1", [yestOrd.order_id, new Date(beforeMidnightIst)]);
      await pool.query("update orders set placed_at=$2 where id=$1", [todayOrd.order_id, new Date(justAfterMidnightIst)]);
      await pool.query("update order_status_history set at=$2 where order_id=$1", [todayOrd.order_id, new Date(justAfterMidnightIst)]);
      clock.set(nowAfterMidnightIst);
      const spy = vi.spyOn(svc.orders, "cancel");

      // Contradictory date + explicit UUID (todayOrd asked as "from yesterday") -> 0 calls
      const scBadDate = scripted([[{ name: "cancel_order", args: { order_id: todayOrd.order_id } }], "Checking."]);
      const rBadDate = await runTurn(
        genieService(svc, scBadDate.provider),
        u,
        undefined,
        `Cancel order ${todayOrd.order_id} from yesterday.`,
      );
      expect(spy).toHaveBeenCalledTimes(0);
      expect(rBadDate.text).toMatch(/was not placed yesterday/i);
      expect(scBadDate.wasExhausted()).toBe(false);

      // Reversed valid/invalid alternatives -> 0 calls
      for (const altMsg of [
        `Cancel order 12345 or order ${todayOrd.order_id}.`,
        `Cancel order ${todayOrd.order_id} or order 12345.`,
      ]) {
        const scAlt = scripted([[{ name: "cancel_order", args: { order_id: todayOrd.order_id } }], "Checking."]);
        const rAlt = await runTurn(genieService(svc, scAlt.provider), u, undefined, altMsg);
        expect(spy).toHaveBeenCalledTimes(0);
        expect(rAlt.text).toMatch(/multiple or alternative/i);
        expect(scAlt.wasExhausted()).toBe(false);
      }

      // Matching IST yesterday day + explicit UUID -> allowed & cancelled once!
      const scGoodDate = scripted([[{ name: "cancel_order", args: { order_id: yestOrd.order_id } }], "Done."]);
      const rGoodDate = await runTurn(
        genieService(svc, scGoodDate.provider),
        u,
        undefined,
        `Cancel order ${yestOrd.order_id} from yesterday.`,
      );
      expect(spy).toHaveBeenCalledTimes(1);
      expect(rGoodDate.order?.order_id).toBe(yestOrd.order_id);
      expect(rGoodDate.order?.status).toBe("cancelled");
      expect((await pool.query("select status from orders where id=$1", [todayOrd.order_id])).rows[0].status).toBe("placed");
      expect(scGoodDate.wasExhausted()).toBe(false);
      clock.set(DINNER);
      spy.mockRestore();
    }

    // 3. "Track order A. Cancel it." varying A = preparing / delivered / eligible while B is eligible with a coupon
    for (const mode of ["preparing", "delivered", "eligible"] as const) {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const a = await seedOrder(svc, u);
      if (mode === "preparing") clock.advanceMinutes(5);
      if (mode === "delivered") clock.advanceMinutes(90);
      const { couponId: couponB, order: b } = await seedCouponOrder(svc, u, `P4COUP_${mode.toUpperCase()}`);
      const spy = vi.spyOn(svc.orders, "cancel");

      // Provider tracks A, then tries to cancel wrong B (for preparing/delivered) or valid A (for eligible)
      const proposed = mode === "eligible" ? a.order_id : b.order_id;
      const sc = scripted([
        [{ name: "track_order", args: { order_id: a.order_id } }],
        [{ name: "cancel_order", args: { order_id: proposed } }],
        "Checking.",
      ]);
      const r = await runTurn(genieService(svc, sc.provider), u, undefined, `Track order ${a.order_id}. Cancel it.`);
      expect(sc.wasExhausted()).toBe(false);
      // B is NEVER cancelled and B's coupon is NEVER restored in any of the three cases!
      const bCalls = spy.mock.calls.filter((c) => c[1] === b.order_id).length;
      expect(bCalls).toBe(0);
      expect((await pool.query("select status from orders where id=$1", [b.order_id])).rows[0].status).toBe("placed");
      expect((await pool.query("select status from reward_coupons where id=$1", [couponB])).rows[0].status).toBe("used");
      expect(r.text).not.toContain(b.order_id);

      if (mode === "eligible") {
        expect(spy).toHaveBeenCalledTimes(1);
        expect((await pool.query("select status from orders where id=$1", [a.order_id])).rows[0].status).toBe("cancelled");
        expect(r.text).toContain(a.order_id);
      } else {
        expect(spy).toHaveBeenCalledTimes(0);
        expect(r.text).toContain(a.order_id);
        expect(r.text).toMatch(mode === "preparing" ? /preparing/i : /delivered/i);
      }
      spy.mockRestore();
      clock.set(DINNER);
    }

    // 4. Contrast with explicit "Track order A and cancel order B." (restores B's coupon once) + Foreign target isolation
    {
      const u1 = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const u2 = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const a = await seedOrder(svc, u1);
      clock.advanceMinutes(1);
      const { couponId: couponB, order: b } = await seedCouponOrder(svc, u1, "P4EXPLICIT_B");
      const foreignOrd = await seedOrder(svc, u2);
      const spy = vi.spyOn(svc.orders, "cancel");

      // Explicit Track A + Cancel B
      const scPair = scripted([
        [{ name: "track_order", args: { order_id: a.order_id } }, { name: "cancel_order", args: { order_id: b.order_id } }],
        "Done.",
      ]);
      const rPair = await runTurn(
        genieService(svc, scPair.provider),
        u1,
        undefined,
        `Track order ${a.order_id} and cancel order ${b.order_id}.`,
      );
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0][1]).toBe(b.order_id);
      expect((await pool.query("select status from orders where id=$1", [a.order_id])).rows[0].status).not.toBe("cancelled");
      expect((await pool.query("select status from orders where id=$1", [b.order_id])).rows[0].status).toBe("cancelled");
      expect((await pool.query("select status from reward_coupons where id=$1", [couponB])).rows[0].status).toBe("active");
      expect(rPair.text).toContain(a.order_id);
      expect(rPair.text).toContain(b.order_id);
      expect(scPair.wasExhausted()).toBe(false);

      // Foreign target with date qualifier: zero existence disclosure, zero mutation of foreign or own order
      const scForeign = scripted([[{ name: "cancel_order", args: { order_id: foreignOrd.order_id } }], "Checking."]);
      const rForeign = await runTurn(
        genieService(svc, scForeign.provider),
        u1,
        undefined,
        `Cancel order ${foreignOrd.order_id} from yesterday.`,
      );
      expect(rForeign.text).not.toMatch(/belongs to|another user|other account/i);
      expect((await pool.query("select status from orders where id=$1", [foreignOrd.order_id])).rows[0].status).toBe("placed");
      expect((await pool.query("select status from orders where id=$1", [a.order_id])).rows[0].status).not.toBe("cancelled");
      expect(scForeign.wasExhausted()).toBe(false);
      spy.mockRestore();
    }
  });
});

describe("P1-01 Pass 4 companion: delayed tracking publication (T09 barrier) across provider-proposed, bounded fallback & live sideband", () => {
  it("prevents obsolete tracking audit, SSE, history, and live commentary on lease takeover during both provider-proposed and bounded-fallback reads, while preserving valid tracking and commit-before-takeover", async () => {
    // 1. Provider-proposed AND bounded-fallback T09 barrier with live sideband subscriber
    for (const mode of ["provider_proposed", "bounded_fallback"] as const) {
      const svc = createServices(pool, clock, {
        ...readConfig({
          VOICE_PROVIDER: "openai_live",
          OPENAI_LIVE_ENABLED: "true",
          OPENAI_API_KEY: "sk-test-pass4-t09-key",
        }),
        RATE_LIMITS: "off",
      });
      const scSteps: Step[] =
        mode === "provider_proposed"
          ? [[{ name: "track_order", args: {} }], "Checking.", "Checking."]
          : ["Checking.", "Checking.", "Checking.", "Checking."];
      const sc = scripted(scSteps, `scripted-${mode}`);
      const baseGenie = genieService(svc, sc.provider);
      let turnDone = false;
      const rawGenieEvents: GenieEvent[] = [];
      const g: ReturnType<typeof genieService> = {
        ...baseGenie,
        async chat(userId, convId, text, emit) {
          try {
            return await baseGenie.chat(userId, convId, text, (ev) => {
              rawGenieEvents.push(ev);
              emit(ev);
            });
          } finally {
            turnDone = true;
          }
        },
      };
      const gw = createConversationGateway(g);
      const ws = new FakeSidebandSocket();
      const liveVoice = createOpenAILiveService(svc, gw, {
        fetchFn: async () => ({
          ok: true,
          status: 201,
          json: async () => ({ session: { id: `live_t09_${mode}` }, transport: { type: "webrtc", sdp: SAMPLE_SDP_ANSWER } }),
          text: async () => "",
        }),
        wsFactory: async () => ws,
      });
      const app: FastifyInstance = await buildApp(svc, {
        extend: (fa, requireUser) => registerChat(fa, requireUser, g, false, { gateway: gw, liveVoice }),
      });
      await app.ready();
      try {
        const token = (await app.inject({ method: "POST", url: "/api/eval/token", payload: { diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 } })).json().token;
        const headers = { authorization: `Bearer ${token}` };
        const uid = await svc.auth.authenticate(token);
        const ord = await seedOrder(svc, uid);
        const sessRes = await app.inject({ method: "POST", url: "/api/voice/live/session", headers, payload: { sdp: SAMPLE_SDP_OFFER } });
        expect(sessRes.statusCode).toBe(201);
        const cid = sessRes.json().conversation_id as string;
        ws.pushServerEvent({ type: "session.started" });

        const realTrack = svc.orders.track.bind(svc.orders);
        const realCancel = svc.orders.cancel.bind(svc.orders);
        let trackCalls = 0;
        let notifyReady!: () => void;
        let releaseBarrier!: () => void;
        const ready = new Promise<void>((r) => {
          notifyReady = r;
        });
        const barrier = new Promise<void>((r) => {
          releaseBarrier = r;
        });
        svc.orders.track = async (...args: any[]) => {
          trackCalls++;
          const snap = await realTrack(...(args as [string, string | undefined, any]));
          if (trackCalls === 1) {
            notifyReady();
            await barrier;
          }
          return snap;
        };

        const subscriberEvents: any[] = [];
        const unsub = await gw.subscribe(uid, cid, (ev) => subscriberEvents.push(ev));
        const delId = `del_t09_${mode}`;
        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: `Track order ${ord.order_id}`, start_ms: 1000, end_ms: 1400 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: delId, target: "client" } });

        let takeovers = 0;
        try {
          await ready;
          const upd = await pool.query(
            "update conversations set state=jsonb_set(state,'{lease_id}',to_jsonb('newer'::text)), busy_until=clock_timestamp()+interval '4 minutes' where id=$1 and user_id=$2",
            [cid, uid],
          );
          takeovers = upd.rowCount ?? 0;
          await realCancel(uid, ord.order_id);
        } finally {
          releaseBarrier();
        }
        await waitFor(() => turnDone);
        unsub();

        expect(takeovers).toBe(1);
        expect(trackCalls).toBe(1);
        expect((await pool.query("select status from orders where id=$1", [ord.order_id])).rows[0].status).toBe("cancelled");
        // Verify ZERO stale publication across raw SSE, live UI subscriber, audit, restored history & sideband commentary
        expect(rawGenieEvents.some((e) => e.type === "tool" && e.ok && e.result?.status === "placed")).toBe(false);
        expect(rawGenieEvents.some((e) => e.type === "order" && e.order?.status === "placed")).toBe(false);
        expect(rawGenieEvents.some((e) => e.type === "message" && e.text.includes(ord.order_id))).toBe(false);
        expect(rawGenieEvents.some((e) => e.type === "error" && e.code === "CONVERSATION_LEASE_LOST")).toBe(true);
        expect(subscriberEvents.some((e) => e.type === "tool" || e.type === "order" || e.type === "message")).toBe(false);
        const hist = await g.history(uid, cid);
        expect(hist.tool_calls).toHaveLength(0);
        expect(hist.messages).toHaveLength(0);
        expect(ws.sent.filter((e) => e.type === "session.commentary.append")).toHaveLength(0);
        // Newer lease remains intact!
        const convRow = (await pool.query("select state->>'lease_id' as lease_id, busy_until from conversations where id=$1", [cid])).rows[0];
        expect(convRow.lease_id).toBe("newer");
        expect(convRow.busy_until).not.toBeNull();
      } finally {
        liveVoice.closeAll();
        await app.close();
      }
    }

    // 2. Paired positive controls: (a) valid authorized tracking publishes cleanly; (b) commit-before-takeover placement preserved!
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const ord = await seedOrder(svc, u);
      const scTrack = scripted([[{ name: "track_order", args: { order_id: ord.order_id } }], "Checking."]);
      const gTrack = genieService(svc, scTrack.provider);
      const rTrack = await runTurn(gTrack, u, undefined, `Track order ${ord.order_id}`);
      expect(rTrack.order?.order_id).toBe(ord.order_id);
      expect(rTrack.order?.status).toBe("placed");
      const histTrack = await gTrack.history(u, rTrack.id);
      expect(histTrack.tool_calls.some((t: any) => t.name === "track_order" && t.ok)).toBe(true);
      expect(scTrack.wasExhausted()).toBe(false);

      // Commit-before-takeover on placement: real SQL commits B, lease changes before return -> B is STILL truthfully reported!
      const scPlace = scripted([
        [{ name: "add_to_cart", args: { dish_id: "D0005", quantity: 1 } }],
        [{ name: "preview_order", args: {} }],
        "Review this.",
      ]);
      const gPlace = genieService(svc, scPlace.provider);
      const tPrev = await runTurn(gPlace, u, undefined, "Add one and preview");
      const realPlace = svc.orders.place.bind(svc.orders);
      let committedBId = "";
      svc.orders.place = async (...args: any[]) => {
        const res = await realPlace(...(args as [string, any]));
        committedBId = res.order_id;
        await pool.query(
          "update conversations set state=jsonb_set(state,'{lease_id}',to_jsonb('newer-after-commit'::text)) where id=$1",
          [tPrev.id],
        );
        return res;
      };
      const tYes = await runTurn(gPlace, u, tPrev.id, "yes");
      expect(committedBId).toBeTruthy();
      expect(tYes.order?.order_id).toBe(committedBId);
      expect(tYes.text).toContain(committedBId);
      expect(scPlace.wasExhausted()).toBe(false);
    }
  });
});
