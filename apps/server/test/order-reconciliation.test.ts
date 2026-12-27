// Permanent P1-01 regression suite: exact placement & cancellation reconciliation,
// Case 17/26 coverage gaps, delayed commits via deterministic barriers, CONFIRMATION_USED,
// post-commit provider & persistence fault tolerance, replay/concurrency, cross-user
// isolation, P0-03 reconciliation log hygiene, and confirmation_id trace redaction.
import { EventEmitter } from "node:events";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createConversationGateway } from "../src/agent/conversationGateway.ts";
import { ProviderChainExhaustedError } from "../src/agent/failover.ts";
import { genieService, type GenieEvent } from "../src/agent/genie.ts";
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

async function waitFor(pred: () => boolean, timeoutMs = 4000) {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error("Timed out");
    await new Promise((r) => setTimeout(r, 15));
  }
}

type Step = string | { name: string; args?: Record<string, unknown> }[] | Error;

function scripted(steps: Step[]) {
  let idx = 0;
  let seq = 0;
  let exhausted = false;
  const provider: Provider = {
    name: "scripted",
    model: "scripted-p101-recon",
    async generate(): Promise<Reply> {
      const next = steps[idx++];
      if (next === undefined) {
        exhausted = true;
        throw new Error(`Script exhausted at step ${idx}`);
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
  const tools = ev.filter((e) => e.type === "tool") as { name: string; args: any; ok: boolean; result: any }[];
  return { id, ev, text: msg?.text ?? err?.message ?? "", msg, err, order: orderEv?.order, tools };
}

const previewSteps: Step[] = [
  [{ name: "add_to_cart", args: { dish_id: "D0005", quantity: 1 } }],
  [{ name: "preview_order", args: {} }],
  "Please review your summary.",
];

describe("P1-01 permanent regression: exact reconciliation, fault preservation & isolation", () => {
  it("never confuses an unrelated recent purchase (identical dish & amount) with a failed new placement attempt", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    // Prior legitimate order with identical dish D0005 and total ₹286
    await s.orders.addToCart(u, { dish_id: "D0005", quantity: 1 });
    const prev1 = await s.orders.preview(u);
    const oldOrder = await s.orders.place(u, { confirmation_id: prev1.confirmation_id });

    // Start a NEW order for the exact same dish/amount; fail BEFORE commit
    const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    let attempts = 0;
    svc.orders.place = async () => {
      attempts++;
      throw new Error("network dropped before commit");
    };
    const sc = scripted([...previewSteps]);
    const g = genieService(svc, sc.provider);

    const t1 = await runTurn(g, u, undefined, "Add one and preview");
    expect(t1.ev.some((e) => e.type === "preview")).toBe(true);
    const t2 = await runTurn(g, u, t1.id, "yes");

    expect(attempts).toBe(1);
    expect(sc.wasExhausted()).toBe(false);
    // Must report honest uncertainty — NEVER claim oldOrder.order_id is the new placement!
    expect(t2.text).not.toContain(oldOrder.order_id);
    expect(t2.text).toMatch(/couldn't verify|check Orders/i);
    expect(t2.text).not.toMatch(/nothing was placed|no order was placed/i);
    expect(t2.order).toBeUndefined();
    expect((await pool.query("select id from orders where user_id=$1", [u])).rows).toHaveLength(1);
  });

  it("matches exact confirmation outside the latest 20 orders and enforces cross-user isolation", async () => {
    const u1 = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const u2 = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });

    // Seed 22 orders so the first order falls outside any LIMIT 20 recent-order list
    await s.orders.addToCart(u1, { dish_id: "D0005", quantity: 1 });
    const firstPreview = await s.orders.preview(u1);
    const firstOrder = await s.orders.place(u1, { confirmation_id: firstPreview.confirmation_id });
    for (let i = 0; i < 21; i++) {
      clock.advanceMinutes(1);
      await s.orders.addToCart(u1, { dish_id: "D0005", quantity: 1 });
      const p = await s.orders.preview(u1);
      await s.orders.place(u1, { confirmation_id: p.confirmation_id });
    }

    // Exact match finds the 22nd-oldest order (outside list's 20-row cap)
    const recentList = await s.orders.list(u1);
    expect(recentList).toHaveLength(20);
    expect(recentList.some((o) => o.order_id === firstOrder.order_id)).toBe(false);

    const exact = await s.orders.findByConfirmation(u1, firstPreview.confirmation_id);
    expect(exact?.order_id).toBe(firstOrder.order_id);
    expect(JSON.stringify(exact)).not.toContain(firstPreview.confirmation_id);

    // Cross-user lookup MUST return null
    const cross = await s.orders.findByConfirmation(u2, firstPreview.confirmation_id);
    expect(cross).toBeNull();
  });

  it("Case 17 gap: tests failure of exact findByConfirmation lookup, P0-03-safe logging, duplicate-yes suppression, and later follow-up recovery", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    const realPlace = svc.orders.place.bind(svc.orders);
    const realFind = svc.orders.findByConfirmation.bind(svc.orders);

    let placeAttempts = 0;
    let findCalls = 0;
    let capturedConfId = "";
    const SECRET_MARKER = "CONF_SECRET_LEAK_MARKER_7744";

    svc.orders.place = async (uid, arg) => {
      placeAttempts++;
      capturedConfId = arg.confirmation_id;
      throw new Error(`socket timeout ${SECRET_MARKER}`);
    };
    svc.orders.findByConfirmation = async () => {
      findCalls++;
      throw new Error(`db read unavailable ${SECRET_MARKER} ${capturedConfId}`);
    };

    const errLogs: string[] = [];
    const spyErr = vi.spyOn(console, "error").mockImplementation((...args) => errLogs.push(args.map(String).join(" ")));
    try {
      const sc = scripted([...previewSteps, "I did not place another order without a fresh preview."]);
      const g = genieService(svc, sc.provider);

      const t1 = await runTurn(g, u, undefined, "Add one and preview");
      const t2 = await runTurn(g, u, t1.id, "yes");

      // Exact new lookup actually ran and failed safely
      expect(placeAttempts).toBe(1);
      expect(findCalls).toBeGreaterThanOrEqual(1);
      expect(t2.text).toMatch(/couldn't verify|check Orders/i);
      expect(t2.text).not.toMatch(/nothing was placed|no order was placed|nothing was charged/i);

      // P0-03 log hygiene: safe metadata emitted, ZERO raw exception text or confirmation_id leaked!
      const joinedLogs = errLogs.join("\n");
      expect(joinedLogs).toContain("Order reconciliation failed: op=place_order");
      expect(joinedLogs).not.toContain(SECRET_MARKER);
      expect(joinedLogs).not.toContain(capturedConfId);

      // Raw confirmation_id never leaked in tool_calls DB table or SSE tool events
      expect(JSON.stringify(t2.tools)).not.toContain(capturedConfId);
      const dbTools = (await pool.query("select args, result from tool_calls where conversation_id=$1", [t1.id])).rows;
      expect(JSON.stringify(dbTools)).not.toContain(capturedConfId);

      // Duplicate "yes" immediately after unknown outcome MUST NOT trigger a second placement!
      const t3 = await runTurn(g, u, t1.id, "yes");
      expect(placeAttempts).toBe(1);
      expect(t3.tools.filter((x) => x.name === "place_order")).toHaveLength(0);

      // Now simulate the delayed in-flight commit completing in DB and findByConfirmation coming back online!
      const committedOrder = await realPlace(u, { confirmation_id: capturedConfId });
      svc.orders.findByConfirmation = realFind;

      // Follow-up status check recovers the exact committed order via private reconciliation reference
      const t4 = await runTurn(g, u, t1.id, "Did my order go through?");
      expect(placeAttempts).toBe(1);
      expect(t4.text).toContain(committedOrder.order_id);
      expect(t4.order?.order_id).toBe(committedOrder.order_id);
      expect(sc.wasExhausted()).toBe(false);
    } finally {
      spyErr.mockRestore();
    }
  });

  it("recovers a delayed commit hidden from the first reconciliation read using a deterministic barrier", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    const realPlace = svc.orders.place.bind(svc.orders);
    const realFind = svc.orders.findByConfirmation.bind(svc.orders);

    let placeAttempts = 0;
    let findAttempts = 0;
    let pendingCommitArgs: { uid: string; confId: string } | null = null;
    let committedId = "";

    svc.orders.place = async (uid, arg) => {
      placeAttempts++;
      pendingCommitArgs = { uid, confId: arg.confirmation_id };
      throw new Error("simulated transport timeout while commit is in flight");
    };
    svc.orders.findByConfirmation = async (uid, confId) => {
      findAttempts++;
      if (findAttempts === 1) {
        // First read sees no row yet, then deterministically commits before second bounded read!
        const first = await realFind(uid, confId);
        expect(first).toBeNull();
        if (pendingCommitArgs) {
          committedId = (await realPlace(pendingCommitArgs.uid, { confirmation_id: pendingCommitArgs.confId })).order_id;
          pendingCommitArgs = null;
        }
        return null;
      }
      return realFind(uid, confId);
    };

    const sc = scripted([...previewSteps]);
    const g = genieService(svc, sc.provider);
    const t1 = await runTurn(g, u, undefined, "Add one and preview");
    const t2 = await runTurn(g, u, t1.id, "yes");

    expect(placeAttempts).toBe(1);
    expect(findAttempts).toBe(2);
    expect(committedId).toBeTruthy();
    expect(t2.text).toContain(committedId);
    expect(t2.order?.order_id).toBe(committedId);
    expect(t2.text).not.toMatch(/nothing was placed|couldn't verify/i);
    expect((await pool.query("select id from orders where user_id=$1", [u])).rows).toHaveLength(1);
  });

  it("reconciles CONFIRMATION_USED against the exact committed order instead of denying placement", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    const realPlace = svc.orders.place.bind(svc.orders);
    let committedId = "";

    // Simulate confirmation already consumed on a prior attempt, so place_order hits CONFIRMATION_USED
    svc.orders.place = async (uid, arg) => {
      committedId = (await realPlace(uid, arg)).order_id;
      return realPlace(uid, arg); // second call inside stub throws CONFIRMATION_USED!
    };

    const sc = scripted([...previewSteps]);
    const g = genieService(svc, sc.provider);
    const t1 = await runTurn(g, u, undefined, "Add one and preview");
    const t2 = await runTurn(g, u, t1.id, "yes");

    expect(committedId).toBeTruthy();
    expect(t2.text).toContain(committedId);
    expect(t2.text).toMatch(/already placed/i);
    expect(t2.order?.order_id).toBe(committedId);
    expect((await pool.query("select id from orders where user_id=$1", [u])).rows).toHaveLength(1);
  });

  it("preserves committed placement across message persistence failure and still releases conversation busy lock", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const sc = scripted([...previewSteps, "Still here and ready!"]);
    const g = genieService(s, sc.provider);

    const t1 = await runTurn(g, u, undefined, "Add one and preview");
    const realQuery = pool.query.bind(pool) as any;
    let msgInsertFailed = false;
    const errLogs: string[] = [];
    const spyErr = vi.spyOn(console, "error").mockImplementation((...a) => errLogs.push(a.map(String).join(" ")));
    const spyQuery = vi.spyOn(pool, "query").mockImplementation(((sql: any, ...args: any[]) => {
      if (!msgInsertFailed && String(sql).startsWith("insert into messages")) {
        msgInsertFailed = true;
        throw new Error("messages write timeout SECRET_MSG_ERR");
      }
      return realQuery(sql, ...args);
    }) as any);

    try {
      const t2 = await runTurn(g, u, t1.id, "yes");
      expect(msgInsertFailed).toBe(true);
      const rows = (await pool.query("select id from orders where user_id=$1", [u])).rows;
      expect(rows).toHaveLength(1);
      expect(t2.text).toContain(rows[0].id);
      expect(t2.order?.order_id).toBe(rows[0].id);
      expect(t2.ev.some((e) => e.type === "done")).toBe(true);
      expect(errLogs.join("\n")).toContain("Genie message persistence failed:");
      expect(errLogs.join("\n")).not.toContain("SECRET_MSG_ERR");
    } finally {
      spyQuery.mockRestore();
      spyErr.mockRestore();
    }

    // Conversation busy lock MUST be released so a subsequent turn succeeds cleanly!
    const t3 = await runTurn(g, u, t1.id, "Hello again");
    expect(t3.text).toBe("Still here and ready!");
  });

  it("preserves committed cancellation even when the subsequent AI provider chain is exhausted", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    await s.orders.addToCart(u, { dish_id: "D0005", quantity: 1 });
    const prev = await s.orders.preview(u);
    const placed = await s.orders.place(u, { confirmation_id: prev.confirmation_id });

    const sc = scripted([
      [{ name: "cancel_order", args: { order_id: placed.order_id } }],
      new ProviderChainExhaustedError([], 1),
    ]);
    const g = genieService(s, sc.provider);
    const t = await runTurn(g, u, undefined, `Cancel order ${placed.order_id}`);

    expect(t.err).toBeUndefined();
    expect(t.text).toContain(placed.order_id);
    expect(t.text).toContain("cancelled");
    expect(t.order?.status).toBe("cancelled");
    expect((await s.orders.track(u, placed.order_id)).status).toBe("cancelled");
  });

  it("handles uncertain cancellation with active as-of snapshot AND unavailable track lookup without repeating cancel", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    await s.orders.addToCart(u, { dish_id: "D0005", quantity: 1 });
    const prev = await s.orders.preview(u);
    const placed = await s.orders.place(u, { confirmation_id: prev.confirmation_id });

    // Case A: cancel throws before commit, track returns active "placed" snapshot
    const svcA = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    let cancelAttemptsA = 0;
    svcA.orders.cancel = async () => {
      cancelAttemptsA++;
      throw new Error("cancel transport drop before commit");
    };
    const scA = scripted([
      [{ name: "cancel_order", args: { order_id: placed.order_id } }],
      "I cancelled your order.",
      "Your order is definitely still active.",
      "Order cancelled!",
    ]);
    const tA = await runTurn(genieService(svcA, scA.provider), u, undefined, `Cancel ${placed.order_id}`);
    expect(cancelAttemptsA).toBe(1);
    expect(scA.wasExhausted()).toBe(false);
    expect(tA.text).toContain(placed.order_id);
    expect(tA.text).toMatch(/as of my last check/i);
    expect(tA.text).toMatch(/couldn't verify|check Orders/i);
    expect((await s.orders.track(u, placed.order_id)).status).toBe("placed");

    // Case B: cancel throws AND track lookup is unavailable -> safe P0-03 log + honest uncertainty
    const svcB = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    let cancelAttemptsB = 0;
    svcB.orders.cancel = async () => {
      cancelAttemptsB++;
      throw new Error("cancel timeout SECRET_CANCEL_ERR");
    };
    svcB.orders.track = async () => {
      throw new Error("track offline SECRET_TRACK_ERR");
    };
    const errLogs: string[] = [];
    const spyErr = vi.spyOn(console, "error").mockImplementation((...a) => errLogs.push(a.map(String).join(" ")));
    try {
      const scB = scripted([
        [{ name: "cancel_order", args: { order_id: placed.order_id } }],
        "I cancelled your order.",
        "It's still active.",
        "I cancelled it.",
      ]);
      const tB = await runTurn(genieService(svcB, scB.provider), u, undefined, `Cancel ${placed.order_id}`);
      expect(cancelAttemptsB).toBe(1);
      expect(tB.text).toContain(placed.order_id);
      expect(tB.text).toMatch(/couldn't verify|check Orders/i);
      expect(errLogs.join("\n")).toContain("Order reconciliation failed: op=cancel_order");
      expect(errLogs.join("\n")).not.toContain("SECRET_CANCEL_ERR");
      expect(errLogs.join("\n")).not.toContain("SECRET_TRACK_ERR");
    } finally {
      spyErr.mockRestore();
    }
  });

  it("prevents duplicate placement on duplicate request_id and emits safe openaiLive delegation catch fallback", async () => {
    const cfg = readConfig({
      RATE_LIMITS: "off",
      VOICE_PROVIDER: "openai_live",
      OPENAI_LIVE_ENABLED: "true",
      OPENAI_API_KEY: "sk-test-fake-key-12345",
      OPENAI_LIVE_MODEL: "gpt-live-1.2",
      OPENAI_LIVE_ACKNOWLEDGEMENT_DELAY_MS: "800",
      OPENAI_LIVE_MAX_SESSION_MINUTES: "55",
      VOICE_IDLE_TIMEOUT_MS: "20000",
    });
    const svc = createServices(pool, clock, cfg);
    const sc = scripted([...previewSteps]);
    const genie = genieService(svc, sc.provider);
    const gateway = createConversationGateway(genie);
    const wsCalls: FakeSidebandSocket[] = [];
    const liveVoice = createOpenAILiveService(svc, gateway, {
      fetchFn: async () => ({
        ok: true,
        status: 201,
        async json() {
          return {
            session: { id: "live_oai_recon_1" },
            transport: { type: "webrtc", sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" },
          };
        },
        async text() {
          return "";
        },
      }),
      wsFactory: async () => {
        const sock = new FakeSidebandSocket();
        wsCalls.push(sock);
        return sock;
      },
    });
    const app = await buildApp(svc, {
      extend: (a, requireUser) => {
        registerChat(a, requireUser, genie, false, { gateway, liveVoice });
      },
    });
    await app.ready();

    try {
      const tokRes = await app.inject({
        method: "POST",
        url: "/api/eval/token",
        payload: { diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 },
      });
      const token = tokRes.json().token as string;
      const uid = await svc.auth.authenticate(token);
      const headers = { authorization: `Bearer ${token}` };

      // Preview via text
      const pRes = await app.inject({
        method: "POST",
        url: "/api/chat",
        headers,
        payload: { message: "Add one and preview", request_id: "req_prev_1" },
      });
      const pEvs = pRes.body.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
      const cid = pEvs.find((e) => e.type === "conversation").id as string;

      // Duplicate identical request_id for "yes" executes only ONCE
      const [y1, y2] = await Promise.all([
        gateway.processTurn({ userId: uid, conversationId: cid, requestId: "req_yes_dup", origin: "text", channel: "web_text", text: "yes" }),
        gateway.processTurn({ userId: uid, conversationId: cid, requestId: "req_yes_dup", origin: "text", channel: "web_text", text: "yes" }),
      ]);
      expect(y1.order?.order_id).toBeTruthy();
      expect(y2.order?.order_id).toBe(y1.order.order_id);
      expect(y1.deduplicated || y2.deduplicated).toBe(true);
      expect((await pool.query("select id from orders where user_id=$1", [uid])).rows).toHaveLength(1);

      // Verify openaiLive delegation catch fallback never says "orders are safe / try again"
      const throwingGateway = {
        ...gateway,
        processTurn: async () => {
          throw new Error("unexpected gateway transport crash");
        },
      };
      const liveVoiceErr = createOpenAILiveService(svc, throwingGateway, {
        fetchFn: async () => ({
          ok: true,
          status: 201,
          async json() {
            return {
              session: { id: "live_oai_err_1" },
              transport: { type: "webrtc", sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" },
            };
          },
          async text() {
            return "";
          },
        }),
        wsFactory: async () => {
          const sock = new FakeSidebandSocket();
          wsCalls.push(sock);
          return sock;
        },
      });
      try {
        await liveVoiceErr.createSession(uid, {
          sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
          conversation_id: cid,
        });
        const errSock = wsCalls.at(-1)!;
        errSock.pushServerEvent({ type: "session.started" });
        errSock.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 0, end_ms: 300 });
        errSock.pushServerEvent({ type: "session.delegation.created", delegation: { id: "del_crash_1", target: "client" } });
        await waitFor(() => errSock.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "del_crash_1"));
        const fallback = errSock.sent.find((e) => e.type === "session.commentary.append" && e.delegation_id === "del_crash_1").content as string;
        expect(fallback).toMatch(/could not verify|check your cart and Orders/i);
        expect(fallback).not.toMatch(/orders are safe/i);
      } finally {
        liveVoiceErr.closeAll();
      }
    } finally {
      liveVoice.closeAll();
      await app.close();
    }
  });
});
