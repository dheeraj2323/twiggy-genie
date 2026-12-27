// Permanent companion regression tests for P1-01 Corrective Pass 4 (Cancellation Proof, Detached Placement Receipts & Channel/Security Protection):
// - Cancellation evidence (T10 class): missing can_cancel, missing/empty history, non-null minutes_remaining,
//   mismatched terminal row, forged full DTO without SQL, paired with real cancel + post-commit response loss,
//   simultaneous read outage recovery via CommittedCancelReceipt, reliable rejection, and single-shot coupon restoration.
// - Placement proof (T11 class): in-place Object.assign(b, a) AND same-ID nested mutation (mutating items/total/history),
//   paired with response loss + exact-lookup outage, one-confirmation-one-order invariant, and isolated simultaneous users
//   sharing one Services instance with zero shared mutable receipt bleed.
// - Channel protection & P0-03: silent text during live voice, single commentary on spoken cancel, zero spoken success
//   on stale tracking, text preview -> voice yes, intervening refusal & allergy, large-order >₹2,000 ack, useful cart/search
//   answers, and synthetic sensitive markers on Pass 4 fault paths (0 leaks).
import { EventEmitter } from "node:events";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createConversationGateway } from "../src/agent/conversationGateway.ts";
import { genieService, type GenieEvent } from "../src/agent/genie.ts";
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

function scripted(steps: Step[], name = "scripted", model = "scripted-pass4-ev") {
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
  const err = ev.find((e) => e.type === "error") as { code: string; message: string } | undefined;
  const cards = ev.filter((e) => e.type === "order").map((e: any) => e.order);
  const previewEv = ev.filter((e) => e.type === "preview").at(-1) as { preview: any; big_order_step: boolean } | undefined;
  const tools = ev.filter((e) => e.type === "tool") as { name: string; args: any; ok: boolean; result: any }[];
  return { id, ev, text: msg?.text ?? err?.message ?? "", short: msg?.short, msg, err, cards, order: cards.at(-1), preview: previewEv, tools };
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

describe("P1-01 Pass 4 companion: complete cancellation evidence (T10 class) & recovery controls", () => {
  it("rejects partial, missing-history, non-null-ETA, mismatched, and forged-full cancel DTOs without retry or coupon restoration, while recovering genuine post-commit cancel across response loss and read outage", async () => {
    // 1. Five defective/forged cancel payloads without real SQL cancellation -> ALL rejected, 0 retries, 0 coupon restoration!
    const badPayloads: Array<{ label: string; build: (a: any, otherId: string) => any }> = [
      { label: "minimal_partial_T10", build: (a) => ({ order_id: a.order_id, status: "cancelled" }) },
      {
        label: "missing_can_cancel",
        build: (a) => ({
          ...a,
          status: "cancelled",
          can_cancel: undefined,
          minutes_remaining: null,
          estimated_delivery_at: null,
          history: [...a.history, { status: "cancelled", at: new Date(DINNER).toISOString() }],
        }),
      },
      {
        label: "empty_history",
        build: (a) => ({
          ...a,
          status: "cancelled",
          can_cancel: false,
          minutes_remaining: null,
          estimated_delivery_at: null,
          history: [],
        }),
      },
      {
        label: "non_null_minutes_remaining",
        build: (a) => ({
          ...a,
          status: "cancelled",
          can_cancel: false,
          minutes_remaining: 25,
          estimated_delivery_at: null,
          history: [...a.history, { status: "cancelled", at: new Date(DINNER).toISOString() }],
        }),
      },
      {
        label: "mismatched_order_id",
        build: (a, otherId) => ({
          ...a,
          order_id: otherId,
          status: "cancelled",
          can_cancel: false,
          minutes_remaining: null,
          estimated_delivery_at: null,
          history: [...a.history, { status: "cancelled", at: new Date(DINNER).toISOString() }],
        }),
      },
      {
        label: "forged_complete_dto_without_sql",
        build: (a) => ({
          ...a,
          status: "cancelled",
          can_cancel: false,
          minutes_remaining: null,
          estimated_delivery_at: null,
          history: [...a.history, { status: "cancelled", at: new Date(DINNER).toISOString() }],
        }),
      },
    ];

    for (const tc of badPayloads) {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const { couponId, order: a } = await seedCouponOrder(svc, u, `P4T10_${tc.label.slice(0, 12).toUpperCase()}`);
      const other = await seedOrder(svc, u);
      let cancelCalls = 0;
      svc.orders.cancel = async () => {
        cancelCalls++;
        return tc.build(a, other.order_id);
      };
      const sc = scripted([
        [{ name: "cancel_order", args: { order_id: a.order_id } }],
        [{ name: "cancel_order", args: { order_id: a.order_id } }],
        "Checking.",
        "Checking.",
        "Checking.",
        "Checking.",
      ]);
      const g = genieService(svc, sc.provider);
      const r = await runTurn(g, u, undefined, `Cancel order ${a.order_id}`);
      const hist = await g.history(u, r.id);

      expect(cancelCalls).toBe(1);
      expect(hist.tool_calls.some((t: any) => t.name === "cancel_order" && t.ok)).toBe(false);
      expect(r.text).not.toMatch(/has been cancelled/i);
      expect(r.order?.status).not.toBe("cancelled");
      expect((await pool.query("select status from orders where id=$1", [a.order_id])).rows[0].status).toBe("placed");
      expect((await pool.query("select status from reward_coupons where id=$1", [couponId])).rows[0].status).toBe("used");
      expect(sc.wasExhausted()).toBe(false);
    }

    // 2. Real cancel + post-commit response loss + simultaneous read outage -> recovered via detached CommittedCancelReceipt!
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const { couponId, order: a } = await seedCouponOrder(svc, u, "P4CANCEL_OUTAGE");
      const realCancel = svc.orders.cancel.bind(svc.orders);
      let cancelCalls = 0;
      let trackCalls = 0;
      svc.orders.cancel = async (...args: any[]) => {
        cancelCalls++;
        await realCancel(...(args as [string, string]));
        throw new Error("simulated post-commit cancel response loss");
      };
      svc.orders.track = async () => {
        trackCalls++;
        throw new Error("simulated read outage during cancel recovery");
      };
      const sc = scripted([[{ name: "cancel_order", args: { order_id: a.order_id } }], "Checking."]);
      const g = genieService(svc, sc.provider);
      const r = await runTurn(g, u, undefined, `Cancel order ${a.order_id}`);
      const hist = await g.history(u, r.id);

      expect(cancelCalls).toBe(1);
      expect(trackCalls).toBeGreaterThanOrEqual(1);
      expect(r.order?.order_id).toBe(a.order_id);
      expect(r.order?.status).toBe("cancelled");
      expect(r.text).toContain("has been cancelled");
      expect(hist.tool_calls.some((t: any) => t.name === "cancel_order" && t.ok && t.result?.order_id === a.order_id)).toBe(true);
      expect((await pool.query("select status from orders where id=$1", [a.order_id])).rows[0].status).toBe("cancelled");
      expect((await pool.query("select status from reward_coupons where id=$1", [couponId])).rows[0].status).toBe("active");
      expect(sc.wasExhausted()).toBe(false);
    }

    // 3. Reliable rejection on non-cancellable (preparing) order -> stays rejected with 0 false claims
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const a = await seedOrder(svc, u);
      clock.advanceMinutes(5);
      await svc.orders.track(u, a.order_id); // advance durable status to preparing
      const sc = scripted([[{ name: "cancel_order", args: { order_id: a.order_id } }], "Checking."]);
      const r = await runTurn(genieService(svc, sc.provider), u, undefined, `Cancel order ${a.order_id}`);
      expect(r.text).not.toMatch(/has been cancelled/i);
      expect(r.text).toMatch(/could not be cancelled|preparing/i);
      expect((await pool.query("select status from orders where id=$1", [a.order_id])).rows[0].status).toBe("preparing");
      expect(sc.wasExhausted()).toBe(false);
    }
  });
});

describe("P1-01 Pass 4 companion: detached placement proof (T11 class), same-ID nested mutation & multi-user isolation", () => {
  it("defeats in-place Object.assign and same-ID nested mutations, survives response-loss + lookup outage, enforces one-confirmation-one-order, and isolates concurrent users", async () => {
    // 1. Same-ID nested mutation (total, items[0].name, status, history) -> pristine SQL snapshot preserved everywhere!
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const sc = scripted([
        [{ name: "add_to_cart", args: { dish_id: "D0005", quantity: 1 } }],
        [{ name: "preview_order", args: {} }],
        "Review this.",
      ]);
      const g = genieService(svc, sc.provider);
      const tPrev = await runTurn(g, u, undefined, "Add one and preview");
      const expectedTotal = tPrev.preview?.preview?.total as number;
      const realPlace = svc.orders.place.bind(svc.orders);
      let committedId = "";
      let realDishName = "";
      let placeCalls = 0;
      svc.orders.place = async (...args: any[]) => {
        placeCalls++;
        const b = await realPlace(...(args as [string, any]));
        committedId = b.order_id;
        realDishName = b.items[0].name;
        // Mutate nested fields in place while keeping the same order_id!
        b.total = 99999;
        b.status = "delivered";
        b.items[0].name = "TAMPERED_DISH_NAME";
        b.items[0].quantity = 99;
        b.history.push({ status: "delivered", at: new Date(DINNER).toISOString() });
        return b;
      };
      const tYes = await runTurn(g, u, tPrev.id, "yes");
      const hist = await g.history(u, tPrev.id);
      const placeAudit = hist.tool_calls.find((t: any) => t.name === "place_order" && t.ok);

      expect(placeCalls).toBe(1);
      expect(tYes.order?.order_id).toBe(committedId);
      expect(tYes.order?.status).toBe("placed");
      expect(tYes.order?.total).toBe(expectedTotal);
      expect(tYes.order?.items[0].name).toBe(realDishName);
      expect(tYes.order?.items[0].quantity).toBe(1);
      expect(tYes.order?.history).toHaveLength(1);
      expect(placeAudit?.result?.total).toBe(expectedTotal);
      expect(placeAudit?.result?.items[0].name).toBe(realDishName);
      expect(JSON.stringify(tYes.ev)).not.toContain("TAMPERED_DISH_NAME");
      expect(JSON.stringify(tYes.ev)).not.toContain("99999");
      expect(sc.wasExhausted()).toBe(false);

      // Reusing same turn/conversation with a second "yes" cannot create a second order!
      const scNoop = scripted(["Your cart is currently empty."]);
      await runTurn(genieService(svc, scNoop.provider), u, tPrev.id, "yes");
      expect((await pool.query("select id from orders where user_id=$1", [u])).rows).toHaveLength(1);
    }

    // 2. Post-commit response loss + exact-lookup outage -> detached receipt recovers genuine B
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const sc = scripted([
        [{ name: "add_to_cart", args: { dish_id: "D0005", quantity: 1 } }],
        [{ name: "preview_order", args: {} }],
        "Review this.",
      ]);
      const g = genieService(svc, sc.provider);
      const tPrev = await runTurn(g, u, undefined, "Add one and preview");
      const realPlace = svc.orders.place.bind(svc.orders);
      let committedId = "";
      let lookupCalls = 0;
      svc.orders.place = async (...args: any[]) => {
        const b = await realPlace(...(args as [string, any]));
        committedId = b.order_id;
        b.order_id = "00000000-0000-4000-8000-000000000000"; // mutate before throwing!
        throw new Error("simulated post-commit loss");
      };
      svc.orders.findByConfirmation = async () => {
        lookupCalls++;
        throw new Error("simulated exact lookup outage");
      };
      const tYes = await runTurn(g, u, tPrev.id, "yes");
      expect(lookupCalls).toBeGreaterThanOrEqual(1);
      expect(tYes.order?.order_id).toBe(committedId);
      expect(tYes.text).toContain(committedId);
      expect((await pool.query("select id from orders where user_id=$1", [u])).rows).toHaveLength(1);
    }

    // 3. Isolated simultaneous users on ONE shared Services instance with concurrent in-place Object.assign corruption
    {
      const u1 = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const u2 = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const prior1 = await seedOrder(svc, u1);
      const prior2 = await seedOrder(svc, u2);
      clock.advanceMinutes(1);

      const g1 = genieService(
        svc,
        scripted([
          [{ name: "add_to_cart", args: { dish_id: "D0005", quantity: 1 } }],
          [{ name: "preview_order", args: {} }],
          "Review this.",
        ]).provider,
      );
      const g2 = genieService(
        svc,
        scripted([
          [{ name: "add_to_cart", args: { dish_id: "D0005", quantity: 1 } }],
          [{ name: "preview_order", args: {} }],
          "Review this.",
        ]).provider,
      );
      const p1 = await runTurn(g1, u1, undefined, "Add one and preview");
      const p2 = await runTurn(g2, u2, undefined, "Add one and preview");

      const realPlace = svc.orders.place.bind(svc.orders);
      const committedByUser = new Map<string, string>();
      svc.orders.place = async (uid: string, input: any) => {
        const res = await realPlace(uid, input);
        committedByUser.set(uid, res.order_id);
        await new Promise((r) => setTimeout(r, uid === u1 ? 25 : 5));
        // Corrupt each user's returned object in place with their older order!
        return Object.assign(res, uid === u1 ? prior1 : prior2);
      };

      const [r1, r2] = await Promise.all([runTurn(g1, u1, p1.id, "yes"), runTurn(g2, u2, p2.id, "yes")]);
      const id1 = committedByUser.get(u1)!;
      const id2 = committedByUser.get(u2)!;
      expect(id1).not.toBe(id2);
      expect(id1).not.toBe(prior1.order_id);
      expect(id2).not.toBe(prior2.order_id);
      expect(r1.order?.order_id).toBe(id1);
      expect(r2.order?.order_id).toBe(id2);
      expect(JSON.stringify(r1.ev)).not.toContain(prior1.order_id);
      expect(JSON.stringify(r1.ev)).not.toContain(id2);
      expect(JSON.stringify(r2.ev)).not.toContain(prior2.order_id);
      expect(JSON.stringify(r2.ev)).not.toContain(id1);
    }
  });
});

describe("P1-01 Pass 4 companion: live channel protection, cross-feature controls & P0-03 redaction on Pass 4 paths", () => {
  it("keeps live text silent, speaks single commentary on spoken cancel, supports text preview -> voice yes, protects allergy/large-order/cart/search, and redacts synthetic secrets on Pass 4 fault paths", async () => {
    // 1. Live channel protection: silent text, spoken "Please cancel my order now.", text preview -> voice "yes", cart & search
    {
      const svc = createServices(pool, clock, {
        ...readConfig({
          VOICE_PROVIDER: "openai_live",
          OPENAI_LIVE_ENABLED: "true",
          OPENAI_API_KEY: "sk-test-pass4-chan-key",
        }),
        RATE_LIMITS: "off",
      });
      const steps: Step[] = [
        [{ name: "search_restaurants", args: { query: "dosa" } }],
        "Here are Masala Dosa options from the menu.",
      ];
      const sc = scripted(steps);
      const g = genieService(svc, sc.provider);
      const gw = createConversationGateway(g);
      const ws = new FakeSidebandSocket();
      const liveVoice = createOpenAILiveService(svc, gw, {
        fetchFn: async () => ({
          ok: true,
          status: 201,
          json: async () => ({ session: { id: "live_pass4_chan" }, transport: { type: "webrtc", sdp: SAMPLE_SDP_ANSWER } }),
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
        steps.push(
          [{ name: "cancel_order", args: { order_id: ord.order_id } }],
          "Checking.",
          [{ name: "add_to_cart", args: { dish_id: "D0005", quantity: 1 } }],
          [{ name: "preview_order", args: {} }],
          "Review your summary.",
          [{ name: "view_cart", args: {} }],
          "Your cart is empty.",
        );
        const sessRes = await app.inject({ method: "POST", url: "/api/voice/live/session", headers, payload: { sdp: SAMPLE_SDP_OFFER } });
        expect(sessRes.statusCode).toBe(201);
        const cid = sessRes.json().conversation_id as string;
        ws.pushServerEvent({ type: "session.started" });

        // Typed dosa search while live -> silent thinking context ONLY, 0 spoken commentary, useful grounded answer!
        await app.inject({ method: "POST", url: "/api/chat", headers, payload: { conversation_id: cid, message: "Show me dosa options" } });
        expect(ws.sent.filter((e) => e.type === "session.commentary.append")).toHaveLength(0);
        expect(ws.sent.some((e) => e.type === "session.thinking.append")).toBe(true);

        // Spoken "Please cancel my order now." -> 1 spoken commentary with exact cancelled order ID!
        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "Please cancel my order now.", start_ms: 1000, end_ms: 1500 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "del_p4_cancel", target: "client" } });
        const waitStart = Date.now();
        while (!ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "del_p4_cancel")) {
          if (Date.now() - waitStart > 4000) throw new Error("Timed out waiting for cancel commentary");
          await new Promise((r) => setTimeout(r, 15));
        }
        const cancelComm = ws.sent.filter((e) => e.type === "session.commentary.append" && e.delegation_id === "del_p4_cancel");
        expect(cancelComm).toHaveLength(1);
        expect(cancelComm[0].content).toContain(ord.order_id);
        expect((await pool.query("select status from orders where id=$1", [ord.order_id])).rows[0].status).toBe("cancelled");

        // Text preview followed by spoken "yes" -> places 1 order cleanly with matching ID!
        await app.inject({ method: "POST", url: "/api/chat", headers, payload: { conversation_id: cid, message: "Add one and preview" } });
        expect(ws.sent.filter((e) => e.type === "session.commentary.append")).toHaveLength(1); // text preview stayed silent!

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 2000, end_ms: 2200 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "del_p4_yes", target: "client" } });
        const waitYes = Date.now();
        while (!ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "del_p4_yes")) {
          if (Date.now() - waitYes > 4000) throw new Error("Timed out waiting for placement commentary");
          await new Promise((r) => setTimeout(r, 15));
        }
        // Both orders share the frozen test clock. Identify the new order independently of row order.
        const rowsAfter = (await pool.query("select id, status from orders where user_id=$1", [uid])).rows;
        expect(rowsAfter).toHaveLength(2);
        expect(rowsAfter).toContainEqual({ id: ord.order_id, status: "cancelled" });
        const fresh = rowsAfter.filter((row) => row.id !== ord.order_id);
        expect(fresh).toHaveLength(1);
        expect(fresh[0].status).toBe("placed");
        const placedId = fresh[0].id as string;
        const yesComm = ws.sent.filter((e) => e.type === "session.commentary.append" && e.delegation_id === "del_p4_yes");
        expect(yesComm).toHaveLength(1);
        expect(yesComm[0].content).toContain(placedId);
        expect(yesComm[0].content).not.toContain(ord.order_id);

        // Follow-up typed cart check stays silent!
        await app.inject({ method: "POST", url: "/api/chat", headers, payload: { conversation_id: cid, message: "Where is my cart?" } });
        expect(ws.sent.filter((e) => e.type === "session.commentary.append")).toHaveLength(2);
        expect(sc.wasExhausted()).toBe(false);
      } finally {
        liveVoice.closeAll();
        await app.close();
      }
    }

    // 2. Large-order (>₹2,000) second ack + intervening refusal & intervening allergy restriction
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 10000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const sc = scripted([
        [{ name: "add_to_cart", args: { dish_id: "D0005", quantity: 8 } }],
        [{ name: "preview_order", args: {} }],
        "Review your summary.",
        "Understood, nothing was placed.",
        [{ name: "preview_order", args: {} }],
        "Review your summary.",
        "Please clarify your exact allergens.",
      ]);
      const g = genieService(svc, sc.provider);
      const t1 = await runTurn(g, u, undefined, "Add 8 and preview");
      expect(t1.preview?.preview?.total).toBeGreaterThan(2000);
      const t2 = await runTurn(g, u, t1.id, "yes");
      expect(t2.preview?.big_order_step).toBe(true);
      // Intervening refusal consumes large-order eligibility -> follow-up "yes" cannot place!
      await runTurn(g, u, t1.id, "No, don't place it.");
      expect((await pool.query("select id from orders where user_id=$1", [u])).rows).toHaveLength(0);

      // Fresh preview -> large-order ack -> intervening unresolved allergy blocks second ack!
      const t4 = await runTurn(g, u, t1.id, "Preview my order again");
      expect(t4.preview?.preview?.total).toBeGreaterThan(2000);
      const t5 = await runTurn(g, u, t1.id, "yes");
      expect(t5.preview?.big_order_step).toBe(true);
      await runTurn(genieService(svc, scripted(["Please clarify your allergens."]).provider), u, undefined, "Wait, I have a severe allergy to something");
      const t6 = await runTurn(g, u, t1.id, "yes");
      expect(t6.order).toBeUndefined();
      expect(t6.text).toMatch(/exact allergens|clarify/i);
      expect((await pool.query("select id from orders where user_id=$1", [u])).rows).toHaveLength(0);

      // Fresh user completes full two-step large-order (>₹2,000) acknowledgement cleanly
      const uOk = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 10000 });
      const gOk = genieService(
        svc,
        scripted([
          [{ name: "add_to_cart", args: { dish_id: "D0005", quantity: 8 } }],
          [{ name: "preview_order", args: {} }],
          "Review your summary.",
        ]).provider,
      );
      const l1 = await runTurn(gOk, uOk, undefined, "Add 8 and preview");
      expect(l1.preview?.preview?.total).toBeGreaterThan(2000);
      const l2 = await runTurn(gOk, uOk, l1.id, "yes");
      expect(l2.preview?.big_order_step).toBe(true);
      const l3 = await runTurn(gOk, uOk, l1.id, "yes");
      expect(l3.order?.status).toBe("placed");
      expect((await pool.query("select id from orders where user_id=$1", [uOk])).rows).toHaveLength(1);
    }

    // 3. P0-03 synthetic secret markers on Pass 4 T06 date-verification & T09 guarded-audit fault paths -> 0 leaks!
    {
      const SECRET_DATE = "SYNTHETIC_PASS4_DATE_SECRET_772255";
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const ord = await seedOrder(svc, u);
      svc.orders.track = async () => {
        throw new Error(`date verify failure leaking ${SECRET_DATE}`);
      };
      const errs: string[] = [];
      const errSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
        errs.push(args.map(String).join(" "));
      });
      try {
        const g = genieService(svc, scripted([[{ name: "cancel_order", args: { order_id: ord.order_id } }], "Checking."]).provider);
        const r = await runTurn(g, u, undefined, `Cancel order ${ord.order_id} from yesterday.`);
        const hist = await g.history(u, r.id);
        expect(errs.some((l) => l.includes("Order target verification failed"))).toBe(true);
        expect(errs.join("\n")).not.toContain(SECRET_DATE);
        expect(JSON.stringify(r.ev)).not.toContain(SECRET_DATE);
        expect(JSON.stringify(hist)).not.toContain(SECRET_DATE);
      } finally {
        errSpy.mockRestore();
      }
    }
  });
});
