// Permanent companion regression tests for P1-01 Corrective Pass 3 (Evidence Verification, Read Policy,
// Universal Commerce Output Protection & Cross-Feature Controls):
// Malformed/active/incoherent cancel returns, unattested fake placement returns, post-commit read outage resilience
// via server-only committedPlaceReceipt, unsolicited ID-bearing/ID-less reads across cart/address/menu turns,
// unseen receipt/preparation/dispatch paraphrases across search/menu/cart/preview/plain turns, safe controls
// (questions, denials, "Kitchen" restaurant names), coupon restoration single-shot integrity, text<->voice
// isolation, large-order + intervening allergy interplay, and P0-03 synthetic secret redaction on Pass 3 paths.
import { EventEmitter } from "node:events";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createConversationGateway, formatSilentTextContext } from "../src/agent/conversationGateway.ts";
import { genieService, type GenieEvent } from "../src/agent/genie.ts";
import { checkOrderClaims, OrderTurnLedger } from "../src/agent/orderEvidence.ts";
import type { Provider, Reply } from "../src/agent/provider.ts";
import { registerChat } from "../src/chat.ts";
import { readConfig } from "../src/config.ts";
import { createOpenAILiveService, type SidebandSocket } from "../src/domain/openaiLive.ts";
import { buildApp } from "../src/http.ts";
import { createServices } from "../src/services.ts";
import { DINNER, setup } from "./helpers.ts";

const { pool, clock, s, user } = setup();
beforeEach(() => clock.set(DINNER));
afterAll(() => pool.end());

type Step = string | { name: string; args?: Record<string, unknown> }[] | Error;

function scripted(steps: Step[], name = "scripted", model = "scripted-pass3-ev") {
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

describe("P1-01 Pass 3 companion: operation-specific mutation evidence verification", () => {
  it("rejects malformed, active, and incoherent cancel returns without retry, rejects unattested placement returns, and recovers committed B even across recovery read outage", async () => {
    // 1. Incoherent cancel returns (active view, bogus status, cancelled+can_cancel=true, mismatched history)
    for (const badPayload of [
      (a: any) => ({ ...a, status: "placed", can_cancel: true }),
      (a: any) => ({ ...a, status: "invalid_status", can_cancel: false }),
      (a: any) => ({ ...a, status: "cancelled", can_cancel: true }),
      (a: any) => ({ ...a, status: "cancelled", can_cancel: false, history: [{ status: "placed", at: new Date(DINNER).toISOString() }] }),
    ]) {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const a = await seedOrder(svc, u);
      let cancelCalls = 0;
      svc.orders.cancel = async () => {
        cancelCalls++;
        return badPayload(a);
      };
      const sc = scripted([
        [{ name: "cancel_order", args: { order_id: a.order_id } }],
        [{ name: "cancel_order", args: { order_id: a.order_id } }],
        "Checking.",
        "Checking.",
        "Checking.",
      ]);
      const g = genieService(svc, sc.provider);
      const r = await runTurn(g, u, undefined, `Cancel order ${a.order_id}`);
      expect(cancelCalls).toBe(1); // never retried!
      expect(r.cards).toHaveLength(0);
      expect(r.text).not.toMatch(/has been cancelled/i);
      expect(r.text).toMatch(/still shows status: placed|couldn't verify/i);
      const hist = await g.history(u, r.id);
      expect(hist.tool_calls.some((tc: any) => tc.name === "cancel_order" && tc.ok)).toBe(false);
    }

    // 2. Unattested fake orders.place returning old A WITHOUT calling real SQL -> fails closed, never leaks A!
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const a = await seedOrder(svc, u);
      clock.advanceMinutes(1);
      let calls = 0;
      svc.orders.place = async () => {
        calls++;
        return a; // fake return with zero real SQL commit!
      };
      const sc = scripted([
        [{ name: "add_to_cart", args: { dish_id: "D0005", quantity: 1 } }],
        [{ name: "preview_order", args: {} }],
        "Review this.",
      ]);
      const g = genieService(svc, sc.provider);
      const t1 = await runTurn(g, u, undefined, "Add one and preview");
      const t2 = await runTurn(g, u, t1.id, "yes");
      expect(calls).toBe(1);
      expect(t2.cards).toHaveLength(0);
      expect(t2.text).toMatch(/couldn't verify/i);
      expect(JSON.stringify(t2.ev)).not.toContain(a.order_id);
      const hist = await g.history(u, t1.id);
      expect(JSON.stringify(hist)).not.toContain(a.order_id);
    }

    // 3. Real SQL placement commits B, wrapper throws response-loss error, AND findByConfirmation ALSO throws (read outage) ->
    // server-only committedPlaceReceipt preserves verified B instead of falsely discarding commit!
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const origPlace = svc.orders.place.bind(svc.orders);
      let committedB: any = null;
      let readOutageCalls = 0;
      svc.orders.place = async (...args) => {
        committedB = await origPlace(...args);
        throw new Error("simulated transport drop after commit");
      };
      svc.orders.findByConfirmation = async () => {
        readOutageCalls++;
        throw new Error("simulated read replica outage");
      };
      const sc = scripted([
        [{ name: "add_to_cart", args: { dish_id: "D0005", quantity: 1 } }],
        [{ name: "preview_order", args: {} }],
        "Review this.",
      ]);
      const g = genieService(svc, sc.provider);
      const t1 = await runTurn(g, u, undefined, "Add one and preview");
      const t2 = await runTurn(g, u, t1.id, "yes");
      expect(committedB?.order_id).toBeTruthy();
      expect(readOutageCalls).toBeGreaterThanOrEqual(1);
      expect(t2.order?.order_id).toBe(committedB.order_id);
      expect(t2.text).toContain(committedB.order_id);
      expect((await pool.query("select id from orders where user_id=$1", [u])).rows).toHaveLength(1);
    }
  });
});

describe("P1-01 Pass 3 companion: unified read policy & universal commerce output protection", () => {
  it("blocks unsolicited ID-bearing and ID-less tracking on cart/address/menu turns, handles short status follow-ups for uncertain B, and blocks unseen paraphrases while preserving grounded content & safe controls", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    const a = await seedOrder(svc, u);

    // 1. Unsolicited explicit AND ID-less track_order proposals on cart, address, and menu turns -> 0 orders.track calls, 0 leakage
    const nonOrderScenarios: { prompt: string; steps: Step[]; expectMatch: RegExp }[] = [
      {
        prompt: "Where is my cart?",
        steps: [[{ name: "view_cart", args: {} }], [{ name: "track_order", args: { order_id: a.order_id } }], "Your cart is currently empty."],
        expectMatch: /cart/i,
      },
      {
        prompt: "What is my saved delivery address?",
        steps: [[{ name: "track_order", args: { order_id: a.order_id } }], [{ name: "track_order", args: {} }], "Your saved city is Bengaluru."],
        expectMatch: /Bengaluru/i,
      },
      {
        prompt: "Show me the menu for Chaat Hub 1",
        steps: [
          [{ name: "get_menu", args: { restaurant_id: "R001" } }],
          [{ name: "track_order", args: { order_id: a.order_id } }],
          "Here is the menu. The kitchen got your order.",
          "Here is the menu. The kitchen got your order.",
          "Here is the menu. The kitchen got your order.",
        ],
        expectMatch: /Chaat Hub 1|₹/i,
      },
    ];
    for (const tc of nonOrderScenarios) {
      const trackSpy = vi.spyOn(svc.orders, "track");
      const g = genieService(svc, scripted(tc.steps).provider);
      const r = await runTurn(g, u, undefined, tc.prompt);
      expect(trackSpy, `0 track calls for: ${tc.prompt}`).not.toHaveBeenCalled();
      expect(r.cards).toHaveLength(0);
      expect(r.text).toMatch(tc.expectMatch);
      expect(r.text).not.toMatch(/kitchen got your order/i);
      const hist = await g.history(u, r.id);
      expect(JSON.stringify(hist)).not.toContain(a.order_id);
      trackSpy.mockRestore();
    }

    // 2. Unseen receipt, preparation, and dispatch paraphrases blocked on plain social, cart, search, and preview turns
    const unseenClaims = [
      "The kitchen got your order.",
      "Your order is now in the kitchen.",
      "They've started making your food.",
      "Your order has been picked up.",
      "Someone is on their way with your food.",
      "Your order was acknowledged by the restaurant.",
    ];
    const emptyEv = new OrderTurnLedger().snapshot();
    for (const claim of unseenClaims) {
      expect(checkOrderClaims(claim, emptyEv, { userText: "Thank you!" }).length, `blocked: ${claim}`).toBeGreaterThan(0);
    }

    // Legitimate controls must NOT false-positive
    expect(checkOrderClaims("Would you like me to check your order?", emptyEv, { userText: "Hi" })).toEqual([]);
    expect(checkOrderClaims("Your order has not been placed yet.", emptyEv, { userText: "Add one" })).toEqual([]);
    expect(checkOrderClaims("Masala Kitchen 17 offers Masala Dosa for ₹250.", emptyEv, { userText: "Show dosa" })).toEqual([]);
    expect(checkOrderClaims("Here is your order summary for review — nothing has been placed yet.", emptyEv, { userText: "Preview" })).toEqual([]);

    // Plain social "Thank you!" + unseen receipt claim -> natural acknowledgment, zero tracking
    {
      const trackSpy = vi.spyOn(svc.orders, "track");
      const claim = "Your order was acknowledged by the restaurant.";
      const g = genieService(svc, scripted([claim, claim, claim]).provider);
      const r = await runTurn(g, u, undefined, "Thank you!");
      expect(trackSpy).not.toHaveBeenCalled();
      expect(r.text).not.toContain(claim);
      expect(r.text).toMatch(/welcome/i);
      const hist = await g.history(u, r.id);
      expect(JSON.stringify(hist)).not.toContain(claim);
      trackSpy.mockRestore();
    }

    // Cart turn + unseen receipt claim -> grounded cart fallback preserved!
    {
      const claim = "They've started making your food.";
      const g = genieService(
        svc,
        scripted([[{ name: "view_cart", args: {} }], claim, claim, claim]).provider,
      );
      const r = await runTurn(g, u, undefined, "What is in my cart?");
      expect(r.text).toMatch(/cart is currently empty/i);
      expect(r.text).not.toContain(claim);
    }

    // 3. Uncertain B + "Order status?" + explicit A + late B commit -> exact recovery without substituting A
    {
      const u2 = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc2 = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const priorA = await seedOrder(svc2, u2);
      clock.advanceMinutes(1);
      let capturedConf = "";
      const realPlace = svc2.orders.place.bind(svc2.orders);
      svc2.orders.place = async (_uid, args) => {
        capturedConf = args.confirmation_id;
        throw new Error("failed before commit");
      };
      const sc = scripted([
        [{ name: "add_to_cart", args: { dish_id: "D0005", quantity: 1 } }],
        [{ name: "preview_order", args: {} }],
        "Review this.",
        [{ name: "track_order", args: { order_id: priorA.order_id } }],
        "Tracked A.",
      ]);
      const g = genieService(svc2, sc.provider);
      const tp = await runTurn(g, u2, undefined, "Add one and preview");
      await runTurn(g, u2, tp.id, "yes");
      const rStatus = await runTurn(g, u2, tp.id, "Order status?");
      expect(rStatus.cards).toHaveLength(0);
      expect(rStatus.text).toMatch(/couldn't verify/i);
      expect(rStatus.text).not.toContain(priorA.order_id);
      // Explicit A still works cleanly
      const rA = await runTurn(g, u2, tp.id, `Track order ${priorA.order_id}`);
      expect(rA.order?.order_id).toBe(priorA.order_id);
      // Late commit of B -> "Order status?" now recovers B!
      const committedB = await realPlace(u2, { confirmation_id: capturedConf });
      const rB = await runTurn(g, u2, tp.id, "Order status?");
      expect(rB.order?.order_id).toBe(committedB.order_id);
      expect(rB.text).toContain(committedB.order_id);
    }
  });
});

describe("P1-01 Pass 3 companion: coupon restoration, text<->voice sync, large-order/allergy interplay & P0-03 redaction", () => {
  it("preserves single-shot coupon restoration on legitimate cancel (zero on blocked cancel), silent text sync while live, large-order allergy gate, and P0-03 redaction", async () => {
    // 1. Coupon restoration: unauthorized cancel causes 0 restoration; legitimate cancel restores coupon exactly once!
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      // Seed an active reward coupon directly and place a discounted order via REST checkoutPlace
      const exp = new Date(new Date(DINNER).getTime() + 7 * 24 * 60 * 60_000);
      const couponId = (
        await pool.query(
          "insert into reward_coupons(user_id,code,tier_code,points_spent,discount_inr,min_order_inr,status,expires_at,idempotency_key) values ($1,'PASS3SAVE50','COUPON_50',250,50,100,'active',$2,'idem-pass3-coupon-1') returning id",
          [u, exp],
        )
      ).rows[0].id as string;
      await svc.orders.addToCart(u, { dish_id: "D0005", quantity: 1 });
      const cp = await svc.orders.checkoutPreview(u, { coupon_id: couponId });
      const ord = await svc.orders.checkoutPlace(u, { confirmation_id: cp.confirmation_id });
      expect((await pool.query("select status from reward_coupons where id=$1", [couponId])).rows[0].status).toBe("used");

      // Blocked deferred cancel -> coupon stays "used" (0 restoration!)
      const gBlocked = genieService(svc, scripted([[{ name: "cancel_order", args: { order_id: ord.order_id } }], "Checking."]).provider);
      await runTurn(gBlocked, u, undefined, "Cancel my order in ten minutes, not now.");
      expect((await pool.query("select status from reward_coupons where id=$1", [couponId])).rows[0].status).toBe("used");

      // Legitimate cancel -> coupon restored exactly once!
      const gOk = genieService(svc, scripted([[{ name: "cancel_order", args: { order_id: ord.order_id } }], "Done."]).provider);
      const rOk = await runTurn(gOk, u, undefined, `Please cancel order ${ord.order_id}`);
      expect(rOk.order?.status).toBe("cancelled");
      const cAfter = (await pool.query("select status, used_order_id from reward_coupons where id=$1", [couponId])).rows[0];
      expect(cAfter.status).toBe("active");
      expect(cAfter.used_order_id).toBeNull();
    }

    // 2. Large-order (>₹2,000) preview -> first ack -> intervening allergy in Conv B before second ack -> blocked fail-closed!
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 10000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const scBig = scripted([
        [{ name: "add_to_cart", args: { dish_id: "D0005", quantity: 8 } }],
        [{ name: "preview_order", args: {} }],
        "Review your summary.",
      ]);
      const g = genieService(svc, scBig.provider);
      const t1 = await runTurn(g, u, undefined, "Add 8 and preview");
      expect(t1.preview?.preview?.total).toBeGreaterThan(2000);
      const t2 = await runTurn(g, u, t1.id, "yes");
      expect(t2.preview?.big_order_step).toBe(true);
      // Intervening unresolved allergy declared in a separate conversation updates authoritative cart allergy_unresolved
      const scOther = scripted(["Please clarify your exact allergens."]);
      await runTurn(genieService(svc, scOther.provider), u, undefined, "Wait, I have a severe allergy to something");
      const t4 = await runTurn(g, u, t1.id, "yes");
      expect(t4.order).toBeUndefined();
      expect(t4.text).toMatch(/exact allergens|clarify/i);
      expect((await pool.query("select id from orders where user_id=$1", [u])).rows).toHaveLength(0);
      expect(scBig.wasExhausted()).toBe(false);
      expect(scOther.wasExhausted()).toBe(false);
    }

    // 3. Text -> Voice and Voice -> Text transitions: typed turn stays silent with verified thinking context; spoken turn speaks 1 verified commentary
    {
      const SAMPLE_SDP_OFFER = "v=0\r\no=- 12345 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
      const SAMPLE_SDP_ANSWER = "v=0\r\no=- 99999 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
      const svc = createServices(pool, clock, {
        ...readConfig({
          VOICE_PROVIDER: "openai_live",
          OPENAI_LIVE_ENABLED: "true",
          OPENAI_API_KEY: "sk-test-pass3-voice-key",
        }),
        RATE_LIMITS: "off",
      });
      const sc = scripted([
        "You're welcome!",
        [{ name: "track_order", args: {} }],
        "Checking.",
        "Your cart is currently empty.",
      ]);
      const g = genieService(svc, sc.provider);
      const gw = createConversationGateway(g);
      const ws = new FakeSidebandSocket();
      const liveVoice = createOpenAILiveService(svc, gw, {
        fetchFn: async () => ({
          ok: true,
          status: 201,
          json: async () => ({ session: { id: "live_pass3_sync" }, transport: { type: "webrtc", sdp: SAMPLE_SDP_ANSWER } }),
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
        const uid2 = await svc.auth.authenticate(token);
        const ord2 = await seedOrder(svc, uid2);
        const sessRes = await app.inject({ method: "POST", url: "/api/voice/live/session", headers, payload: { sdp: SAMPLE_SDP_OFFER } });
        expect(sessRes.statusCode).toBe(201);
        const cid = sessRes.json().conversation_id as string;
        ws.pushServerEvent({ type: "session.started" });

        // Typed turn while live session is active -> silent thinking context ONLY, 0 spoken commentary!
        await app.inject({ method: "POST", url: "/api/chat", headers, payload: { conversation_id: cid, message: "Thank you!" } });
        expect(ws.sent.filter((e) => e.type === "session.commentary.append")).toHaveLength(0);
        expect(ws.sent.some((e) => e.type === "session.thinking.append" && String(e.content).includes("welcome"))).toBe(true);
        const silentFmt = formatSilentTextContext({
          userId: uid2,
          conversationId: cid,
          requestId: "req-1",
          userText: "Thank you!",
          replyText: "You're welcome!",
          preview: null,
          order: null,
        });
        expect(silentFmt).not.toContain(ord2.order_id);

        // Voice delegation right after typed turn (Text -> Voice) -> 1 verified spoken commentary with exact order ID!
        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: `Track order ${ord2.order_id}`, start_ms: 1000, end_ms: 1400 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "del_p3_1", target: "client" } });
        const startWait = Date.now();
        while (!ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "del_p3_1")) {
          if (Date.now() - startWait > 4000) throw new Error("Timed out waiting for voice commentary");
          await new Promise((r) => setTimeout(r, 15));
        }
        const commentaries = ws.sent.filter((e) => e.type === "session.commentary.append" && e.delegation_id === "del_p3_1");
        expect(commentaries).toHaveLength(1);
        expect(commentaries[0].content).toContain(ord2.order_id);

        // Follow-up typed turn after voice (Voice -> Text) -> still completely silent (commentary count stays 1)!
        await app.inject({ method: "POST", url: "/api/chat", headers, payload: { conversation_id: cid, message: "Where is my cart?" } });
        expect(ws.sent.filter((e) => e.type === "session.commentary.append")).toHaveLength(1);
        expect(sc.wasExhausted()).toBe(false);
      } finally {
        liveVoice.closeAll();
        await app.close();
      }
    }

    // 4. P0-03 synthetic secret redaction on Pass 3 date-verification & audit fault paths
    {
      const SECRET_MARKER = "SYNTHETIC_PASS3_SECRET_TOKEN_883311";
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const a = await seedOrder(svc, u);
      svc.orders.listSnapshots = async () => {
        throw new Error(`db failure exposing ${SECRET_MARKER}`);
      };
      const errs: string[] = [];
      const errSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
        errs.push(args.map(String).join(" "));
      });
      try {
        const g = genieService(svc, scripted([[{ name: "cancel_order", args: { order_id: a.order_id } }], "Checking."]).provider);
        const r = await runTurn(g, u, undefined, "Cancel my order from yesterday.");
        const hist = await g.history(u, r.id);
        expect(errs.some((l) => l.includes("Order target verification failed"))).toBe(true);
        expect(errs.join("\n")).not.toContain(SECRET_MARKER);
        expect(JSON.stringify(r.ev)).not.toContain(SECRET_MARKER);
        expect(JSON.stringify(hist)).not.toContain(SECRET_MARKER);
      } finally {
        errSpy.mockRestore();
      }
    }
  });
});
