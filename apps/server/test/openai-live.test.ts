import { EventEmitter } from "node:events";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { inject } from "vitest";
import { createConversationGateway, formatSpokenCommentary } from "../src/agent/conversationGateway.ts";
import { createFailoverProvider, ProviderHealthManager } from "../src/agent/failover.ts";
import { genieService } from "../src/agent/genie.ts";
import type { Provider, Reply } from "../src/agent/provider.ts";
import { registerChat } from "../src/chat.ts";
import { ManualClock } from "../src/clock.ts";
import { readConfig, validateOpenAILiveConfig } from "../src/config.ts";
import { makePool } from "../src/db.ts";
import {
  createOpenAILiveService,
  type OpenAILiveFetch,
  type SidebandSocket,
} from "../src/domain/openaiLive.ts";
import { buildApp } from "../src/http.ts";
import { createServices } from "../src/services.ts";
import { DINNER } from "./helpers.ts";

class FakeSidebandSocket extends EventEmitter implements SidebandSocket {
  readyState = 1; // OPEN
  sent: any[] = [];
  closed = false;
  closeCode?: number;
  closeReason?: string;

  send(data: string) {
    if (this.closed) throw new Error("Socket closed");
    this.sent.push(JSON.parse(data));
  }

  close(code?: number, reason?: string) {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.closeCode = code;
    this.closeReason = reason;
    this.emit("close", code ?? 1000, reason ?? "");
  }

  pushServerEvent(ev: object) {
    this.emit("message", JSON.stringify(ev));
  }
}

const FAKE_OPENAI_KEY = "sk-live-test-SECRET-NEVER-LEAK-99887766";
const SAMPLE_SDP_OFFER = "v=0\r\no=- 12345 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
const SAMPLE_SDP_ANSWER = "v=0\r\no=- 99999 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";

function scriptProvider(steps: ((i: number) => Reply | Promise<Reply>)[], name = "gemini", model = "gemini-test"): Provider {
  let idx = 0;
  return {
    name,
    model,
    async generate() {
      const fn = steps[Math.min(idx, steps.length - 1)];
      return fn(idx++);
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe("OpenAI GPT-Live 1.2 Server, Sideband Delegation & Unified ConversationGateway", () => {
  let pool: ReturnType<typeof makePool>;
  let clock: ManualClock;
  let vegDishId = "";
  let vegDishName = "";
  let vegDishPrice = 0;
  let vegRestName = "";
  let expensiveDishId = "";
  let expensiveDishName = "";

  beforeAll(async () => {
    pool = makePool(inject("dbUrl"));
    clock = new ManualClock(DINNER);
    const dishRes = await pool.query(
      `select d.id, d.name, d.price, r.name as rest_name
       from dishes d join restaurants r on r.id = d.restaurant_id
       where r.city = 'Bengaluru' and d.veg_type = 'veg' and d.is_available = true
         and (d.allergens is null or not ('peanut' = any(d.allergens)))
         and d.price between 120 and 300
       order by d.price asc limit 1`,
    );
    vegDishId = dishRes.rows[0].id;
    vegDishName = dishRes.rows[0].name;
    vegDishPrice = dishRes.rows[0].price;
    vegRestName = dishRes.rows[0].rest_name;

    const expRes = await pool.query(
      `select d.id, d.name, d.price
       from dishes d join restaurants r on r.id = d.restaurant_id
       where r.city = 'Bengaluru' and d.veg_type = 'veg' and d.is_available = true
         and (d.allergens is null or not ('peanut' = any(d.allergens)))
       order by d.price desc limit 1`,
    );
    expensiveDishId = expRes.rows[0].id;
    expensiveDishName = expRes.rows[0].name;
  });

  afterAll(async () => {
    await pool.end();
  });

  async function setupHarness(opts: {
    provider: Provider;
    envOverrides?: Record<string, string | undefined>;
    fetchFn?: OpenAILiveFetch;
  }) {
    const cfg = readConfig({
      DATABASE_URL: inject("dbUrl"),
      RATE_LIMITS: "off",
      VOICE_PROVIDER: "openai_live",
      OPENAI_LIVE_ENABLED: "true",
      OPENAI_API_KEY: FAKE_OPENAI_KEY,
      OPENAI_LIVE_MODEL: "gpt-live-1.2",
      OPENAI_LIVE_ACKNOWLEDGEMENT_DELAY_MS: "800",
      OPENAI_LIVE_MAX_SESSION_MINUTES: "55",
      VOICE_IDLE_TIMEOUT_MS: "20000",
      ...opts.envOverrides,
    });
    const services = createServices(pool, clock, cfg);
    const genie = genieService(services, opts.provider);
    const gateway = createConversationGateway(genie);

    const fetchCalls: { url: string; headers: Record<string, string>; body: any }[] = [];
    const wsCalls: { url: string; headers: Record<string, string>; socket: FakeSidebandSocket }[] = [];

    const defaultMockFetch: OpenAILiveFetch = async (url, init) => {
      const parsedBody = JSON.parse(init.body);
      fetchCalls.push({ url, headers: init.headers, body: parsedBody });
      return {
        ok: true,
        status: 201,
        async json() {
          return {
            session: { id: `live_oai_${fetchCalls.length}` },
            transport: { type: "webrtc", sdp: SAMPLE_SDP_ANSWER },
          };
        },
        async text() {
          return "";
        },
      };
    };

    const liveVoice = createOpenAILiveService(services, gateway, {
      fetchFn: opts.fetchFn ?? defaultMockFetch,
      wsFactory: async (url, headers) => {
        const socket = new FakeSidebandSocket();
        wsCalls.push({ url, headers, socket });
        return socket;
      },
    });

    const app: FastifyInstance = await buildApp(services, {
      extend: (a, requireUser) => {
        registerChat(a, requireUser, genie, false, { gateway, liveVoice });
      },
    });
    await app.ready();

    const makeUser = async (profile: { diet: "veg" | "jain" | "eggetarian" | "nonveg"; allergens: string[]; city: "Bengaluru" | "Mumbai" | "Delhi" | "Hyderabad" | "Chennai" | "Pune"; budget: number } = { diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 }) => {
      const res = await app.inject({ method: "POST", url: "/api/eval/token", payload: profile });
      return { token: res.json().token as string };
    };

    return {
      app,
      cfg,
      services,
      genie,
      gateway,
      liveVoice,
      fetchCalls,
      wsCalls,
      makeUser,
      close: async () => {
        liveVoice.closeAll();
        await app.close();
      },
    };
  }

  it("1-6. validates config startup guard, auth, key isolation, GPT-Live 1.2 payload, and no unrestricted tools", async () => {
    // Startup config guard fails clearly without leaking secrets when enabled without key
    const badCfg = readConfig({
      DATABASE_URL: inject("dbUrl"),
      OPENAI_LIVE_ENABLED: "true",
      OPENAI_API_KEY: "",
    });
    expect(() => validateOpenAILiveConfig(badCfg)).toThrow(/OPENAI_API_KEY/);

    // Default rollback config (OPENAI_LIVE_ENABLED=false, VOICE_PROVIDER=legacy) passes cleanly without OPENAI_API_KEY
    const defaultCfg = readConfig({ DATABASE_URL: inject("dbUrl") });
    expect(defaultCfg.VOICE_PROVIDER).toBe("legacy");
    expect(defaultCfg.OPENAI_LIVE_ENABLED).toBe(false);
    expect(() => validateOpenAILiveConfig(defaultCfg)).not.toThrow();

    const h = await setupHarness({
      provider: scriptProvider([() => ({ text: "Hello!", toolCalls: [], usage: { input: 5, output: 5 } })]),
    });
    try {
      // Unauthenticated request rejected (401)
      const unauth = await h.app.inject({
        method: "POST",
        url: "/api/voice/live/session",
        payload: { sdp: SAMPLE_SDP_OFFER },
      });
      expect(unauth.statusCode).toBe(401);

      const u1 = await h.makeUser();
      const u2 = await h.makeUser();

      // GET /api/voice/config never exposes OPENAI_API_KEY
      const cfgRes = await h.app.inject({
        method: "GET",
        url: "/api/voice/config",
        headers: { authorization: `Bearer ${u1.token}` },
      });
      expect(cfgRes.statusCode).toBe(200);
      expect(cfgRes.body).not.toContain(FAKE_OPENAI_KEY);
      expect(cfgRes.json()).toMatchObject({
        voice_provider: "openai_live",
        openai_live_enabled: true,
        openai_live_ready: true,
        openai_live_model: "gpt-live-1.2",
        idle_timeout_ms: 20_000,
        max_session_minutes: 55,
      });

      // Authenticated session creation negotiates GPT-Live 1.2 WebRTC SDP + attaches sideband
      const created = await h.app.inject({
        method: "POST",
        url: "/api/voice/live/session",
        headers: { authorization: `Bearer ${u1.token}` },
        payload: { sdp: SAMPLE_SDP_OFFER },
      });
      expect(created.statusCode).toBe(201);
      expect(created.body).not.toContain(FAKE_OPENAI_KEY);
      const body = created.json();
      expect(body.live_session_id).toMatch(/^ls_/);
      expect(body.conversation_id).toBeTruthy();
      expect(body.model).toBe("gpt-live-1.2");
      expect(body.sdp_answer).toBe(SAMPLE_SDP_ANSWER);

      // Verify exact OpenAI GPT-Live 1.2 session request (NOT /v1/realtime/calls and NO tools)
      expect(h.fetchCalls).toHaveLength(1);
      expect(h.fetchCalls[0].url).toBe("https://api.openai.com/v1/live/sessions");
      expect(h.fetchCalls[0].headers.authorization).toBe(`Bearer ${FAKE_OPENAI_KEY}`);
      expect(h.fetchCalls[0].body.session.model).toBe("gpt-live-1.2");
      expect(h.fetchCalls[0].body.session.delegation).toEqual({
        type: "client",
        acknowledgement_delay_ms: 800,
      });
      expect(h.fetchCalls[0].body.session.tools).toBeUndefined();
      expect(h.fetchCalls[0].body.transport).toEqual({ type: "webrtc", sdp: SAMPLE_SDP_OFFER });

      // Sideband attach URL uses /attach with Bearer header and NEVER sends session.start
      expect(h.wsCalls).toHaveLength(1);
      expect(h.wsCalls[0].url).toBe("wss://api.openai.com/v1/live/sessions/live_oai_1/attach");
      expect(h.wsCalls[0].headers.authorization).toBe(`Bearer ${FAKE_OPENAI_KEY}`);
      expect(h.wsCalls[0].socket.sent.some((e) => e.type === "session.start")).toBe(false);

      // Concurrent session limit enforced (409)
      const second = await h.app.inject({
        method: "POST",
        url: "/api/voice/live/session",
        headers: { authorization: `Bearer ${u1.token}` },
        payload: { sdp: SAMPLE_SDP_OFFER },
      });
      expect(second.statusCode).toBe(409);
      expect(second.json().error.code).toBe("LIVE_SESSION_LIMIT");

      // Cross-user conversation_id rejected (404)
      const crossConv = await h.app.inject({
        method: "POST",
        url: "/api/voice/live/session",
        headers: { authorization: `Bearer ${u2.token}` },
        payload: { sdp: SAMPLE_SDP_OFFER, conversation_id: body.conversation_id },
      });
      expect(crossConv.statusCode).toBe(404);

      // Cross-user session end & metrics rejected (404)
      const crossEnd = await h.app.inject({
        method: "DELETE",
        url: `/api/voice/live/session/${body.live_session_id}`,
        headers: { authorization: `Bearer ${u2.token}` },
      });
      expect(crossEnd.statusCode).toBe(404);

      const crossMetrics = await h.app.inject({
        method: "GET",
        url: `/api/voice/live/session/${body.live_session_id}/metrics`,
        headers: { authorization: `Bearer ${u2.token}` },
      });
      expect(crossMetrics.statusCode).toBe(404);

      // Owner can inspect safe metrics (zero keys/SDP) and cleanly end session
      const metricsRes = await h.app.inject({
        method: "GET",
        url: `/api/voice/live/session/${body.live_session_id}/metrics`,
        headers: { authorization: `Bearer ${u1.token}` },
      });
      expect(metricsRes.statusCode).toBe(200);
      expect(metricsRes.body).not.toContain(FAKE_OPENAI_KEY);
      expect(metricsRes.body).not.toContain("v=0");

      const endRes = await h.app.inject({
        method: "DELETE",
        url: `/api/voice/live/session/${body.live_session_id}`,
        headers: { authorization: `Bearer ${u1.token}` },
      });
      expect(endRes.statusCode).toBe(200);
      expect(h.wsCalls[0].socket.closed).toBe(true);
      expect(h.liveVoice.activeSessionCount()).toBe(0);
    } finally {
      await h.close();
    }
  });

  it("7-10. degrades gracefully when OpenAI key is invalid/missing while keeping text Genie working", async () => {
    const h = await setupHarness({
      provider: scriptProvider([() => ({ text: "Text Genie works normally!", toolCalls: [], usage: { input: 5, output: 5 } })]),
      fetchFn: async () => ({
        ok: false,
        status: 401,
        async json() {
          return { error: { message: `Invalid key ${FAKE_OPENAI_KEY}` } };
        },
        async text() {
          return `Unauthorized ${FAKE_OPENAI_KEY}`;
        },
      }),
    });
    try {
      const u = await h.makeUser();
      const liveFail = await h.app.inject({
        method: "POST",
        url: "/api/voice/live/session",
        headers: { authorization: `Bearer ${u.token}` },
        payload: { sdp: SAMPLE_SDP_OFFER },
      });
      expect(liveFail.statusCode).toBe(503);
      expect(liveFail.body).not.toContain(FAKE_OPENAI_KEY);
      expect(liveFail.json().error.code).toBe("LIVE_VOICE_UNAVAILABLE");

      // Text chat still works cleanly
      const textRes = await h.app.inject({
        method: "POST",
        url: "/api/chat",
        headers: { authorization: `Bearer ${u.token}` },
        payload: { message: "hello" },
      });
      expect(textRes.statusCode).toBe(200);
      expect(textRes.body).toContain("Text Genie works normally!");
    } finally {
      await h.close();
    }
  });

  it("11-28. handles transcript delta buffering, client delegation, dedup, interleaved text+voice ordering, silent text sync, and confirmation safety", async () => {
    let providerStep = 0;
    const provider: Provider = {
      name: "gemini",
      model: "gemini-3.8-flash",
      async generate({ messages }) {
        const lastUser = [...messages].reverse().find((m) => m.role === "user");
        const lastTool = messages.at(-1);
        const userText = lastUser && "text" in lastUser ? lastUser.text : "";

        // Turn 1 (Voice): search restaurants
        if (/find veg dishes/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            return {
              text: "",
              toolCalls: [{ id: `tc_${++providerStep}`, name: "search_restaurants", args: { query: vegDishName, diet: "veg" } }],
              usage: { input: 20, output: 10 },
            };
          }
          return {
            text: `I found ${vegDishName} at ${vegRestName} for ₹${vegDishPrice}.`,
            toolCalls: [],
            usage: { input: 30, output: 20 },
          };
        }

        // Turn 2 (Text): add dish & preview order
        if (/add and preview/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            return {
              text: "",
              toolCalls: [{ id: `tc_${++providerStep}`, name: "add_to_cart", args: { dish_id: vegDishId, quantity: 1 } }],
              usage: { input: 20, output: 10 },
            };
          }
          const lastResults = lastTool.results;
          if (lastResults.some((r) => r.name === "add_to_cart")) {
            return {
              text: "",
              toolCalls: [{ id: `tc_${++providerStep}`, name: "preview_order", args: {} }],
              usage: { input: 20, output: 10 },
            };
          }
          return {
            text: `Added ${vegDishName} from ${vegRestName} to your order.`,
            toolCalls: [],
            usage: { input: 30, output: 20 },
          };
        }

        // Turn 3 (Voice): ambiguous "maybe" should NOT place order (handled cleanly without placing)
        if (/maybe/i.test(userText)) {
          return {
            text: "No problem, nothing has been placed yet. Let me know if you want a fresh summary or to change anything.",
            toolCalls: [],
            usage: { input: 15, output: 15 },
          };
        }

        // Turn 4 (Voice): re-preview before explicit yes
        if (/preview again/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            return {
              text: "",
              toolCalls: [{ id: `tc_${++providerStep}`, name: "preview_order", args: {} }],
              usage: { input: 15, output: 10 },
            };
          }
          return { text: "Here is your fresh summary.", toolCalls: [], usage: { input: 15, output: 10 } };
        }

        // Turn 6 (Voice): track order
        if (/where is my order/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            return {
              text: "",
              toolCalls: [{ id: `tc_${++providerStep}`, name: "track_order", args: {} }],
              usage: { input: 15, output: 10 },
            };
          }
          const ord = lastTool.results[0].result as any;
          return {
            text: `Order ${ord.order_id} from ${ord.restaurant.name} is currently ${ord.status} (total ₹${ord.total}). Note: status updates are simulated, not live GPS tracking.`,
            toolCalls: [],
            usage: { input: 25, output: 25 },
          };
        }

        // Turn 7 (Voice): cancel order
        if (/cancel my order/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            return {
              text: "",
              toolCalls: [{ id: `tc_${++providerStep}`, name: "track_order", args: {} }],
              usage: { input: 15, output: 10 },
            };
          }
          if (lastTool.results.some((r) => r.name === "track_order")) {
            const ord = lastTool.results[0].result as any;
            return {
              text: "",
              toolCalls: [{ id: `tc_${++providerStep}`, name: "cancel_order", args: { order_id: ord.order_id } }],
              usage: { input: 15, output: 10 },
            };
          }
          const ord = lastTool.results[0].result as any;
          return {
            text: `Order ${ord.order_id} has been ${ord.status}.`,
            toolCalls: [],
            usage: { input: 20, output: 15 },
          };
        }

        return { text: "How can I help?", toolCalls: [], usage: { input: 10, output: 10 } };
      },
    };

    const h = await setupHarness({ provider });
    try {
      const u = await h.makeUser();
      const created = await h.app.inject({
        method: "POST",
        url: "/api/voice/live/session",
        headers: { authorization: `Bearer ${u.token}` },
        payload: { sdp: SAMPLE_SDP_OFFER },
      });
      expect(created.statusCode).toBe(201);
      const { live_session_id, conversation_id } = created.json();
      const ws = h.wsCalls[0].socket;

      // Subscribe UI listener to verify voice delegations broadcast live events
      const streamEvents: any[] = [];
      const userId = (await h.services.auth.authenticate(u.token));
      const unsub = await h.gateway.subscribe(userId, conversation_id, (e) => streamEvents.push(e));

      ws.pushServerEvent({ type: "session.started" });

      // Partial transcript deltas MUST NOT trigger backend processing before delegation
      ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "Find veg ", start_ms: 0, end_ms: 400 });
      ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "dishes please", start_ms: 400, end_ms: 900 });
      await new Promise((r) => setTimeout(r, 40));
      expect(streamEvents).toHaveLength(0);

      // Delegation created -> quiet thinking.append + backend turn + commentary.append
      ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "del_1", target: "client" } });
      // Duplicate delegation with identical ID must be deduplicated!
      ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "del_1", target: "client" } });

      await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "del_1"));
      const thinking1 = ws.sent.filter((e) => e.type === "session.thinking.append" && e.delegation_id === "del_1");
      const commentary1 = ws.sent.filter((e) => e.type === "session.commentary.append" && e.delegation_id === "del_1");
      expect(thinking1).toHaveLength(1);
      expect(thinking1[0].content).toBe("");
      expect(thinking1[0].event_id).toBeTruthy();
      expect(commentary1).toHaveLength(1);
      expect(commentary1[0].content).toContain(vegDishName);
      expect(streamEvents.some((e) => e.type === "turn_start" && e.origin === "voice")).toBe(true);
      expect(streamEvents.some((e) => e.type === "tool" && e.name === "search_restaurants")).toBe(true);

      // Turn 2: Typed TEXT request on the SAME conversation_id while Live session is active
      // MUST NOT send session.commentary.append (stays silent!), ONLY silent session.thinking.append
      const sentBeforeText = ws.sent.length;
      const textTurn = await h.app.inject({
        method: "POST",
        url: "/api/chat",
        headers: { authorization: `Bearer ${u.token}` },
        payload: { message: "Add and preview that dish", conversation_id, request_id: "txt_req_1", channel: "web_text" },
      });
      expect(textTurn.statusCode).toBe(200);
      expect(textTurn.body).toContain('"type":"preview"');

      const sentAfterText = ws.sent.slice(sentBeforeText);
      expect(sentAfterText.some((e) => e.type === "session.commentary.append")).toBe(false);
      expect(sentAfterText.some((e) => e.type === "session.thinking.append" && /typed in text chat/i.test(e.content))).toBe(true);

      // Turn 3 (Voice): ambiguous "maybe" MUST NOT place order
      ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "maybe", start_ms: 1000, end_ms: 1300 });
      ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "del_2", target: "client" } });
      await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "del_2"));
      expect((await h.services.orders.list(userId))).toHaveLength(0);

      // Turn 4 (Voice): fresh preview, then Turn 5 (Voice): explicit "yes" places order via code-gated place_order
      ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "preview again", start_ms: 2000, end_ms: 2400 });
      ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "del_3", target: "client" } });
      await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "del_3"));

      ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 3000, end_ms: 3200 });
      ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "del_4", target: "client" } });
      await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "del_4"));

      const ordersAfterYes = await h.services.orders.list(userId);
      expect(ordersAfterYes).toHaveLength(1);
      const placedId = ordersAfterYes[0].order_id;
      const commentaryYes = ws.sent.find((e) => e.type === "session.commentary.append" && e.delegation_id === "del_4");
      expect(commentaryYes.content).toContain(placedId);

      // Turn 6 (Voice): track_order (with simulated disclaimer)
      ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "where is my order", start_ms: 4000, end_ms: 4500 });
      ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "del_5", target: "client" } });
      await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "del_5"));
      const trackComm = ws.sent.find((e) => e.type === "session.commentary.append" && e.delegation_id === "del_5");
      expect(trackComm.content).toContain(placedId);
      expect(trackComm.content).toMatch(/simulated/i);

      // Turn 7 (Voice): cancel_order
      ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "cancel my order", start_ms: 5000, end_ms: 5500 });
      ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "del_6", target: "client" } });
      await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "del_6"));
      const cancelledOrder = await h.services.orders.track(userId, placedId);
      expect(cancelledOrder.status).toBe("cancelled");

      // Empty/unintelligible delegation asks for clarification without running backend turn
      ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "del_empty", target: "client" } });
      await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "del_empty"));
      const emptyComm = ws.sent.find((e) => e.type === "session.commentary.append" && e.delegation_id === "del_empty");
      expect(emptyComm.content).toMatch(/repeat your request/i);

      // Canonical conversation history contains BOTH text and voice turns in chronological order
      const histRes = await h.app.inject({
        method: "GET",
        url: `/api/conversations/${conversation_id}`,
        headers: { authorization: `Bearer ${u.token}` },
      });
      expect(histRes.statusCode).toBe(200);
      const userMessages = histRes.json().messages.filter((m: any) => m.role === "user").map((m: any) => m.text);
      expect(userMessages).toEqual([
        "Find veg dishes please",
        "Add and preview that dish",
        "maybe",
        "preview again",
        "yes",
        "where is my order",
        "cancel my order",
      ]);

      // Metrics record accurate counts & dedup without secrets
      const metrics = h.liveVoice.getSessionMetrics(userId, live_session_id);
      expect(metrics.delegations_total).toBe(7);
      expect(metrics.delegations_deduped).toBe(1);
      expect(metrics.silent_text_syncs).toBe(1);
      expect(metrics.commentary_sent).toBe(7);

      // Post-close delegation is ignored cleanly
      await h.liveVoice.endSession(userId, live_session_id, "user_ended");
      const countAfterClose = ws.sent.length;
      ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "del_after_close", target: "client" } });
      await new Promise((r) => setTimeout(r, 40));
      expect(ws.sent.length).toBe(countAfterClose);

      unsub();
    } finally {
      await h.close();
    }
  });

  it("29-35. enforces large-order two-step ack, expired preview refusal, failover, and dietary guardrails over GPT-Live voice", async () => {
    // Provider chain where primary Gemini throws quota 429 and fallback succeeds!
    const health = new ProviderHealthManager({ defaultCooldownMs: 60_000 });
    const failingPrimary: Provider = {
      name: "gemini",
      model: "gemini-3.8-flash",
      async generate() {
        const err = Object.assign(new Error("RESOURCE_EXHAUSTED quota exceeded"), { status: 429 });
        throw err;
      },
    };
    const workingFallback: Provider = {
      name: "anthropic",
      model: "claude-sonnet-5-6",
      async generate({ messages }) {
        const lastTool = messages.at(-1);
        const lastUser = [...messages].reverse().find((m) => m.role === "user");
        const userText = lastUser && "text" in lastUser ? lastUser.text : "";
        if (/large order/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            return {
              text: "",
              toolCalls: [{ id: "tc_big_1", name: "add_to_cart", args: { dish_id: expensiveDishId, quantity: 6 } }],
              usage: { input: 20, output: 10 },
            };
          }
          if (lastTool.results.some((r) => r.name === "add_to_cart")) {
            return {
              text: "",
              toolCalls: [{ id: "tc_big_2", name: "preview_order", args: {} }],
              usage: { input: 20, output: 10 },
            };
          }
          return { text: `Added 6 of ${expensiveDishName} for a large order.`, toolCalls: [], usage: { input: 20, output: 15 } };
        }
        return { text: "Fallback model answered safely.", toolCalls: [], usage: { input: 10, output: 10 } };
      },
    };
    const failover = createFailoverProvider({
      candidates: [
        { provider: failingPrimary, target: { provider: "gemini", model: "gemini-3.8-flash", slot: "primary" } },
        { provider: workingFallback, target: { provider: "anthropic", model: "claude-sonnet-5-6", slot: "fallback_1" } },
      ],
      health,
      logger: { info: () => {}, warn: () => {} },
    });

    const h = await setupHarness({ provider: failover });
    try {
      const u = await h.makeUser({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 5000 });
      const userId = await h.services.auth.authenticate(u.token);
      const created = await h.app.inject({
        method: "POST",
        url: "/api/voice/live/session",
        headers: { authorization: `Bearer ${u.token}` },
        payload: { sdp: SAMPLE_SDP_OFFER },
      });
      const ws = h.wsCalls[0].socket;
      ws.pushServerEvent({ type: "session.started" });

      // Failover executes automatically on voice delegation and previews > ₹2,000 order
      ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "place a large order", start_ms: 0, end_ms: 500 });
      ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "del_big_1", target: "client" } });
      await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "del_big_1"));

      // First "yes" MUST trigger big_order acknowledgement step (NOT place immediately!)
      ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 1000, end_ms: 1200 });
      ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "del_big_yes1", target: "client" } });
      await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "del_big_yes1"));
      expect((await h.services.orders.list(userId))).toHaveLength(0);
      const bigAckMsg = ws.sent.find((e) => e.type === "session.commentary.append" && e.delegation_id === "del_big_yes1");
      expect(bigAckMsg.content).toMatch(/large order|2,000|acknowledge/i);

      // Advance clock past confirmation expiry (> 10 minutes) -> second "yes" MUST reject expired confirmation and refresh preview!
      clock.advanceMinutes(11);
      ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 2000, end_ms: 2200 });
      ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "del_big_expired", target: "client" } });
      await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "del_big_expired"));
      expect((await h.services.orders.list(userId))).toHaveLength(0);
      const expComm = ws.sent.find((e) => e.type === "session.commentary.append" && e.delegation_id === "del_big_expired");
      expect(expComm.content).toMatch(/expired/i);

      // Commentary formatter bounds length & strips markdown/internal syntax
      const longFormatted = formatSpokenCommentary("**Bold**\n• Item 1\n" + "a ".repeat(1000));
      expect(longFormatted.length).toBeLessThanOrEqual(1400);
      expect(longFormatted).not.toContain("**");
      expect(longFormatted).not.toContain("•");
    } finally {
      await h.close();
    }
  });

  it("36. rejects cross-user SSE conversation event subscription with 404", async () => {
    const h = await setupHarness({
      provider: scriptProvider([() => ({ text: "ok", toolCalls: [], usage: { input: 5, output: 5 } })]),
    });
    try {
      const u1 = await h.makeUser();
      const u2 = await h.makeUser();
      const s1 = await h.app.inject({
        method: "POST",
        url: "/api/voice/live/session",
        headers: { authorization: `Bearer ${u1.token}` },
        payload: { sdp: SAMPLE_SDP_OFFER },
      });
      const convId = s1.json().conversation_id;

      const crossSse = await h.app.inject({
        method: "GET",
        url: `/api/conversations/${convId}/events`,
        headers: { authorization: `Bearer ${u2.token}` },
      });
      expect(crossSse.statusCode).toBe(404);
    } finally {
      await h.close();
    }
  });

  it("P0-01 Voice Scenarios 1-4 & 6-8: ambiguous voice/text questions never place orders, modifications require fresh preview, duplicate delegation deduplicates, mixed directions & silent text isolation hold", async () => {
    let step = 0;
    const provider: Provider = {
      name: "gemini",
      model: "gemini-3.8-flash",
      async generate({ messages }) {
        const lastUser = [...messages].reverse().find((m) => m.role === "user");
        const lastTool = messages.at(-1);
        const userText = lastUser && "text" in lastUser ? lastUser.text : "";

        if (/add and preview/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            return { text: "", toolCalls: [{ id: `p0_${++step}`, name: "add_to_cart", args: { dish_id: vegDishId, quantity: 1 } }], usage: { input: 10, output: 5 } };
          }
          if (lastTool.results.some((r) => r.name === "add_to_cart")) {
            return { text: "", toolCalls: [{ id: `p0_${++step}`, name: "preview_order", args: {} }], usage: { input: 10, output: 5 } };
          }
          return { text: `Ready to place ${vegDishName}.`, toolCalls: [], usage: { input: 10, output: 10 } };
        }
        if (/preview the order/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            return { text: "", toolCalls: [{ id: `p0_${++step}`, name: "preview_order", args: {} }], usage: { input: 10, output: 5 } };
          }
          return { text: `Preview ready for ${vegDishName}.`, toolCalls: [], usage: { input: 10, output: 10 } };
        }
        if (/yes make it two/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            return { text: "", toolCalls: [{ id: `p0_${++step}`, name: "add_to_cart", args: { dish_id: vegDishId, quantity: 2, mode: "set" } }], usage: { input: 10, output: 5 } };
          }
          if (lastTool.results.some((r) => r.name === "add_to_cart")) {
            return { text: "", toolCalls: [{ id: `p0_${++step}`, name: "preview_order", args: {} }], usage: { input: 10, output: 5 } };
          }
          return { text: `Updated cart to 2 x ${vegDishName}.`, toolCalls: [], usage: { input: 10, output: 10 } };
        }
        if (/is the order confirmed|please confirm the total/i.test(userText)) {
          return { text: `No order has been placed yet. Your cart has ${vegDishName}.`, toolCalls: [], usage: { input: 10, output: 10 } };
        }
        return { text: "How can I help?", toolCalls: [], usage: { input: 5, output: 5 } };
      },
    };

    const h = await setupHarness({ provider });
    try {
      // --- Voice Scenario 1: Text preview followed by ambiguous voice question ("is the order confirmed") ---
      {
        const u = await h.makeUser();
        const userId = await h.services.auth.authenticate(u.token);
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id, conversation_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });

        const txt = await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "add and preview", conversation_id } });
        expect(txt.body).toContain('"type":"preview"');

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "is the order confirmed", start_ms: 0, end_ms: 400 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "v1_q", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "v1_q"));

        expect(await h.services.orders.list(userId)).toHaveLength(0);
        const comm = ws.sent.find((e) => e.type === "session.commentary.append" && e.delegation_id === "v1_q");
        expect(comm.content).not.toMatch(/order is placed|order id/i);
        const hist = await h.gateway.history(userId, conversation_id);
        expect(hist.tool_calls.filter((tc: any) => tc.name === "place_order")).toHaveLength(0);

        // --- Voice Scenario 8: Silent text isolation ("please confirm the total") during active GPT-Live session ---
        const sentBefore = ws.sent.length;
        const txtQ = await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "please confirm the total", conversation_id } });
        expect(txtQ.statusCode).toBe(200);
        expect(await h.services.orders.list(userId)).toHaveLength(0);
        const afterTxtQ = ws.sent.slice(sentBefore);
        expect(afterTxtQ.some((e) => e.type === "session.commentary.append")).toBe(false);
        expect(afterTxtQ.some((e) => e.type === "session.thinking.append")).toBe(true);

        await h.liveVoice.endSession(userId, live_session_id, "test_done");
      }

      // --- Voice Scenarios 2, 3, 4 & 6: Voice preview -> info request ("please confirm the total") -> modification ("yes make it two") -> duplicate delegation explicit "yes" ---
      {
        const u = await h.makeUser();
        const userId = await h.services.auth.authenticate(u.token);
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id, conversation_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        const uiEvents: any[] = [];
        const unsub = await h.gateway.subscribe(userId, conversation_id, (e) => uiEvents.push(e));
        ws.pushServerEvent({ type: "session.started" });

        // Voice adds & previews
        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "add and preview", start_ms: 0, end_ms: 300 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "v2_add", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "v2_add"));

        // Voice Scenario 2: "please confirm the total" must NOT invoke place_order
        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "please confirm the total", start_ms: 400, end_ms: 800 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "v2_q", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "v2_q"));
        expect(await h.services.orders.list(userId)).toHaveLength(0);
        expect((await h.services.orders.viewCart(userId)).items).toHaveLength(1);

        // Fresh preview then Voice Scenario 4: "yes make it two" must NOT place previous cart, updates to qty 2 + previews
        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "preview the order", start_ms: 900, end_ms: 1100 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "v4_prev", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "v4_prev"));

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes make it two", start_ms: 1200, end_ms: 1500 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "v4_mod", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "v4_mod"));
        expect(await h.services.orders.list(userId)).toHaveLength(0);
        expect((await h.services.orders.viewCart(userId)).items[0].quantity).toBe(2);

        // Voice Scenarios 3 & 6: Valid explicit voice "yes" + replayed duplicate delegation ID -> exactly 1 execution & 1 order
        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 1600, end_ms: 1800 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "v6_yes", target: "client" } });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "v6_yes", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "v6_yes"));

        const orders = await h.services.orders.list(userId);
        expect(orders).toHaveLength(1);
        expect(orders[0].items[0].quantity).toBe(2);
        const commYes = ws.sent.find((e) => e.type === "session.commentary.append" && e.delegation_id === "v6_yes");
        expect(commYes.content).toContain(orders[0].order_id);
        expect(uiEvents.some((e) => e.type === "order" && e.order?.order_id === orders[0].order_id)).toBe(true);
        const metrics = h.liveVoice.getSessionMetrics(userId, live_session_id);
        expect(metrics.delegations_deduped).toBe(1);

        unsub();
        await h.liveVoice.endSession(userId, live_session_id, "test_done");
      }

      // --- Voice Scenario 7: Mixed confirmation in BOTH directions ---
      {
        // Direction A: Text preview -> Voice explicit yes
        const uA = await h.makeUser();
        const uidA = await h.services.auth.authenticate(uA.token);
        const sA = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${uA.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id: lsA, conversation_id: cA } = sA.json();
        const wsA = h.wsCalls.at(-1)!.socket;
        wsA.pushServerEvent({ type: "session.started" });
        await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${uA.token}` }, payload: { message: "add and preview", conversation_id: cA } });
        wsA.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 0, end_ms: 200 });
        wsA.pushServerEvent({ type: "session.delegation.created", delegation: { id: "v7a_yes", target: "client" } });
        await waitFor(() => wsA.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "v7a_yes"));
        expect(await h.services.orders.list(uidA)).toHaveLength(1);
        await h.liveVoice.endSession(uidA, lsA, "test_done");

        // Direction B: Voice preview -> Text explicit yes
        const uB = await h.makeUser();
        const uidB = await h.services.auth.authenticate(uB.token);
        const sB = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${uB.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id: lsB, conversation_id: cB } = sB.json();
        const wsB = h.wsCalls.at(-1)!.socket;
        wsB.pushServerEvent({ type: "session.started" });
        wsB.pushServerEvent({ type: "session.input_transcript.delta", delta: "add and preview", start_ms: 0, end_ms: 200 });
        wsB.pushServerEvent({ type: "session.delegation.created", delegation: { id: "v7b_add", target: "client" } });
        await waitFor(() => wsB.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "v7b_add"));
        const txtYes = await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${uB.token}` }, payload: { message: "yes", conversation_id: cB } });
        expect(txtYes.body).toContain('"type":"order"');
        expect(await h.services.orders.list(uidB)).toHaveLength(1);
        await h.liveVoice.endSession(uidB, lsB, "test_done");
      }
    } finally {
      await h.close();
    }
  });

  it("P0-01 Voice Scenario 5: large-order second acknowledgement rejects 'is it confirmed' and still completes after fresh preview + two explicit yeses", async () => {
    let step = 0;
    const provider: Provider = {
      name: "gemini",
      model: "gemini-3.8-flash",
      async generate({ messages }) {
        const lastUser = [...messages].reverse().find((m) => m.role === "user");
        const lastTool = messages.at(-1);
        const userText = lastUser && "text" in lastUser ? lastUser.text : "";
        if (/order a large quantity/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            return { text: "", toolCalls: [{ id: `v5_${++step}`, name: "add_to_cart", args: { dish_id: expensiveDishId, quantity: 6 } }], usage: { input: 10, output: 5 } };
          }
          if (lastTool.results.some((r) => r.name === "add_to_cart")) {
            return { text: "", toolCalls: [{ id: `v5_${++step}`, name: "preview_order", args: {} }], usage: { input: 10, output: 5 } };
          }
          return { text: `Large order of 6 x ${expensiveDishName} previewed.`, toolCalls: [], usage: { input: 10, output: 10 } };
        }
        if (/fresh preview/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            return { text: "", toolCalls: [{ id: `v5_${++step}`, name: "preview_order", args: {} }], usage: { input: 10, output: 5 } };
          }
          return { text: `Fresh summary for 6 x ${expensiveDishName}.`, toolCalls: [], usage: { input: 10, output: 10 } };
        }
        return { text: "No order has been placed yet.", toolCalls: [], usage: { input: 10, output: 10 } };
      },
    };

    const h = await setupHarness({ provider });
    try {
      const u = await h.makeUser({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 5000 });
      const userId = await h.services.auth.authenticate(u.token);
      const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
      const { live_session_id, conversation_id } = sRes.json();
      const ws = h.wsCalls[0].socket;
      ws.pushServerEvent({ type: "session.started" });

      // Large order preview
      ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "order a large quantity", start_ms: 0, end_ms: 300 });
      ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "v5_add", target: "client" } });
      await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "v5_add"));

      // First explicit yes -> BIG_ORDER_ACK_REQUIRED
      ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 400, end_ms: 600 });
      ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "v5_yes1", target: "client" } });
      await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "v5_yes1"));
      expect(await h.services.orders.list(userId)).toHaveLength(0);

      // Voice asks "is it confirmed" -> MUST NOT submit big_order_ack or place order!
      ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "is it confirmed", start_ms: 700, end_ms: 1000 });
      ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "v5_q", target: "client" } });
      await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "v5_q"));
      expect(await h.services.orders.list(userId)).toHaveLength(0);
      const histMid = await h.gateway.history(userId, conversation_id);
      expect(histMid.tool_calls.filter((tc: any) => tc.name === "place_order")).toHaveLength(1); // only the first yes -> BIG_ORDER_ACK_REQUIRED

      // Fresh preview + two explicit yeses complete the large order cleanly
      ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "fresh preview", start_ms: 1100, end_ms: 1400 });
      ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "v5_fresh", target: "client" } });
      await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "v5_fresh"));

      ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 1500, end_ms: 1700 });
      ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "v5_ack1", target: "client" } });
      await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "v5_ack1"));
      expect(await h.services.orders.list(userId)).toHaveLength(0);

      ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 1800, end_ms: 2000 });
      ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "v5_ack2", target: "client" } });
      await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "v5_ack2"));
      expect(await h.services.orders.list(userId)).toHaveLength(1);

      await h.liveVoice.endSession(userId, live_session_id, "test_done");
    } finally {
      await h.close();
    }
  });

  it("P0-02 Voice Scenarios 1-7: coordinated voice allergy, text<->voice persistence, post-preview allergy invalidation, duplicate delegation, compatible replacement & session restart", async () => {
    let step = 0;
    const provider: Provider = {
      name: "gemini",
      model: "gemini-3.8-flash",
      async generate({ messages }) {
        const lastUser = [...messages].reverse().find((m) => m.role === "user");
        const lastTool = messages.at(-1);
        const userText = lastUser && "text" in lastUser ? lastUser.text : "";

        if (/order lemon rice/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            return { text: "", toolCalls: [{ id: `p02_${++step}`, name: "add_to_cart", args: { dish_id: "D0010", quantity: 1 } }], usage: { input: 10, output: 5 } };
          }
          return { text: "Lemon Rice (Regular) lists peanut and was blocked.", toolCalls: [], usage: { input: 10, output: 10 } };
        }
        if (/add lemon rice and preview/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            return { text: "", toolCalls: [{ id: `p02_${++step}`, name: "add_to_cart", args: { dish_id: "D0010", quantity: 1 } }], usage: { input: 10, output: 5 } };
          }
          if (lastTool.results.some((r) => r.name === "add_to_cart")) {
            return { text: "", toolCalls: [{ id: `p02_${++step}`, name: "preview_order", args: {} }], usage: { input: 10, output: 5 } };
          }
          return { text: "Previewed Lemon Rice (Regular).", toolCalls: [], usage: { input: 10, output: 10 } };
        }
        if (/add idli sambar/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            return { text: "", toolCalls: [{ id: `p02_${++step}`, name: "add_to_cart", args: { dish_id: "D0005", quantity: 1 } }], usage: { input: 10, output: 5 } };
          }
          return { text: "Added Idli Sambar to your cart.", toolCalls: [], usage: { input: 10, output: 10 } };
        }
        if (/preview my order/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            return { text: "", toolCalls: [{ id: `p02_${++step}`, name: "preview_order", args: {} }], usage: { input: 10, output: 5 } };
          }
          return { text: "Preview ready for Idli Sambar.", toolCalls: [], usage: { input: 10, output: 10 } };
        }
        return { text: "I have recorded your dietary and allergen restrictions.", toolCalls: [], usage: { input: 10, output: 10 } };
      },
    };

    const h = await setupHarness({ provider });
    try {
      // --- Voice Scenario 1 & 7 (voice session restart): coordinated peanut & dairy allergy ---
      {
        const u = await h.makeUser({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
        const userId = await h.services.auth.authenticate(u.token);
        const s1 = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id: ls1, conversation_id } = s1.json();
        const ws1 = h.wsCalls.at(-1)!.socket;
        ws1.pushServerEvent({ type: "session.started" });

        ws1.pushServerEvent({ type: "session.input_transcript.delta", delta: "I have a peanut and dairy allergy.", start_ms: 0, end_ms: 400 });
        ws1.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p02_v1_decl", target: "client" } });
        // Voice Scenario 5: duplicate delegation replay must be deduplicated with no double version bump
        ws1.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p02_v1_decl", target: "client" } });
        await waitFor(() => ws1.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p02_v1_decl"));
        expect(h.liveVoice.getSessionMetrics(userId, ls1).delegations_deduped).toBe(1);

        // End and restart voice session on the same conversation_id (Voice Scenario 7)
        await h.liveVoice.endSession(userId, ls1, "restart_test");
        const s2 = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER, conversation_id } });
        const { live_session_id: ls2 } = s2.json();
        const ws2 = h.wsCalls.at(-1)!.socket;
        ws2.pushServerEvent({ type: "session.started" });

        ws2.pushServerEvent({ type: "session.input_transcript.delta", delta: "Order Lemon Rice.", start_ms: 0, end_ms: 300 });
        ws2.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p02_v1_order", target: "client" } });
        await waitFor(() => ws2.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p02_v1_order"));

        expect((await h.services.orders.viewCart(userId)).items).toEqual([]);
        expect((await h.services.orders.viewCart(userId)).avoid_allergens).toEqual(["dairy", "peanut"]);
        expect(await h.services.orders.list(userId)).toHaveLength(0);
        await h.liveVoice.endSession(userId, ls2, "done");
      }

      // --- Voice Scenario 2: Text declaration ("No peanuts or dairy.") -> Voice "Order Lemon Rice." ---
      {
        const u = await h.makeUser({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
        const userId = await h.services.auth.authenticate(u.token);
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id, conversation_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });

        const beforeTxt = ws.sent.length;
        await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "No peanuts or dairy.", conversation_id } });
        expect(ws.sent.slice(beforeTxt).some((e) => e.type === "session.commentary.append")).toBe(false);

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "Order Lemon Rice.", start_ms: 0, end_ms: 300 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p02_v2_order", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p02_v2_order"));
        expect((await h.services.orders.viewCart(userId)).items).toEqual([]);
        expect((await h.services.orders.viewCart(userId)).avoid_allergens).toEqual(["dairy", "peanut"]);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }

      // --- Voice Scenario 3: Voice declaration ("I am allergic to peanuts.") -> Text "Order Lemon Rice." ---
      {
        const u = await h.makeUser({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
        const userId = await h.services.auth.authenticate(u.token);
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id, conversation_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "I am allergic to peanuts.", start_ms: 0, end_ms: 300 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p02_v3_decl", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p02_v3_decl"));

        const beforeTxt = ws.sent.length;
        const txt = await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "Order Lemon Rice.", conversation_id } });
        expect(txt.body).toContain("ALLERGEN_BLOCKED");
        expect(ws.sent.slice(beforeTxt).some((e) => e.type === "session.commentary.append")).toBe(false);
        expect((await h.services.orders.viewCart(userId)).items).toEqual([]);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }

      // --- Voice Scenario 4 & 6: Restriction after preview invalidates confirmation, then compatible Idli Sambar placement works ---
      {
        const u = await h.makeUser({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
        const userId = await h.services.auth.authenticate(u.token);
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id, conversation_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        const uiEvents: any[] = [];
        const unsub = await h.gateway.subscribe(userId, conversation_id, (e) => uiEvents.push(e));
        ws.pushServerEvent({ type: "session.started" });

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "Add Lemon Rice and preview it.", start_ms: 0, end_ms: 300 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p02_v4_prev", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p02_v4_prev"));

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "Wait I have a peanut allergy.", start_ms: 400, end_ms: 700 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p02_v4_decl", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p02_v4_decl"));

        // Isolated "yes" cannot approve the now-invalid cart
        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 800, end_ms: 900 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p02_v4_yes", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p02_v4_yes"));
        expect(await h.services.orders.list(userId)).toHaveLength(0);

        // Remove blocked D0010, then Voice Scenario 6: add compatible D0005 -> preview -> yes
        await h.services.orders.addToCart(userId, { dish_id: "D0010", quantity: 0, mode: "set" });
        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "Add Idli Sambar.", start_ms: 1000, end_ms: 1200 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p02_v6_add", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p02_v6_add"));

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "Preview my order.", start_ms: 1300, end_ms: 1500 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p02_v6_prev", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p02_v6_prev"));

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 1600, end_ms: 1700 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p02_v6_yes", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p02_v6_yes"));

        const orders = await h.services.orders.list(userId);
        expect(orders).toHaveLength(1);
        expect(orders[0].items[0].dish_id).toBe("D0005");
        expect(uiEvents.some((e) => e.type === "order" && e.order?.order_id === orders[0].order_id)).toBe(true);
        unsub();
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }
    } finally {
      await h.close();
    }
  });

  it("P0-02 corrective GPT-Live voice: speech-like dairy+to+peanuts, unpunctuated multi-clause vegetarian, and cross-conversation text<->voice unresolved allergy block checkout", async () => {
    let step = 0;
    const provider: Provider = {
      name: "gemini",
      model: "gemini-3.8-flash",
      async generate({ messages }) {
        const lastUser = [...messages].reverse().find((m) => m.role === "user");
        const lastTool = messages.at(-1);
        const userText = lastUser && "text" in lastUser ? lastUser.text : "";

        if (/dairy and to peanuts/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            return { text: "", toolCalls: [{ id: `p02c_${++step}`, name: "add_to_cart", args: { dish_id: "D0010", quantity: 1 } }], usage: { input: 10, output: 5 } };
          }
          return { text: "Lemon Rice lists peanut and cannot be added.", toolCalls: [], usage: { input: 10, output: 10 } };
        }
        if (/is this gluten free i am vegetarian/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            return { text: "", toolCalls: [{ id: `p02c_${++step}`, name: "add_to_cart", args: { dish_id: "D0002", quantity: 1 } }], usage: { input: 10, output: 5 } };
          }
          return { text: "Chettinad Chicken is non-vegetarian and was blocked.", toolCalls: [], usage: { input: 10, output: 10 } };
        }
        if (/preview idli/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            return { text: "", toolCalls: [{ id: `p02c_${++step}`, name: "add_to_cart", args: { dish_id: "D0005", quantity: 1 } }], usage: { input: 10, output: 5 } };
          }
          if (lastTool.results.some((r) => r.name === "add_to_cart")) {
            return { text: "", toolCalls: [{ id: `p02c_${++step}`, name: "preview_order", args: {} }], usage: { input: 10, output: 5 } };
          }
          return { text: "Preview ready for Idli Sambar.", toolCalls: [], usage: { input: 10, output: 10 } };
        }
        return { text: "Please clarify your exact allergies.", toolCalls: [], usage: { input: 10, output: 10 } };
      },
    };

    const h = await setupHarness({ provider });
    try {
      // 1. Speech-like "i am allergic to dairy and to peanuts" + unpunctuated "is this gluten free i am vegetarian"
      {
        const u = await h.makeUser({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id, conversation_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "i am allergic to dairy and to peanuts", start_ms: 0, end_ms: 400 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p02c_1", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p02c_1"));
        expect((await h.services.orders.viewCart(userId)).avoid_allergens).toEqual(["dairy", "peanut"]);
        expect((await h.services.orders.viewCart(userId)).items).toEqual([]);

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "is this gluten free i am vegetarian", start_ms: 500, end_ms: 900 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p02c_2", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p02c_2"));
        expect((await h.services.orders.viewCart(userId)).diet_restrictions).toEqual(["veg"]);
        expect((await h.services.orders.viewCart(userId)).avoid_allergens).toEqual(["dairy", "peanut"]); // no gluten false positive
        expect((await h.services.orders.viewCart(userId)).items).toEqual([]);
        const hist = await h.gateway.history(userId, conversation_id);
        expect(hist.tool_calls.filter((tc: any) => tc.name === "place_order")).toHaveLength(0);
        expect(await h.services.orders.list(userId)).toHaveLength(0);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }

      // 2. Text preview (Conv A) -> Voice unresolved allergy (Conv B) -> Text "yes" (Conv A) => 0 placement attempts, 0 orders
      {
        const u = await h.makeUser({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const txtPrev = await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "preview idli" } });
        const convA = JSON.parse(txtPrev.body.split("\n\n").find((p) => p.includes('"type":"conversation"'))!.slice(6)).id as string;
        expect(txtPrev.body).toContain('"type":"preview"');

        // Distinct Voice Conversation B declares "I have several food allergies"
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });
        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "I have several food allergies", start_ms: 0, end_ms: 400 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p02c_b_unc", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p02c_b_unc"));

        // Text Conversation A replies "yes" -> MUST NOT place!
        const txtYes = await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "yes", conversation_id: convA } });
        expect(txtYes.body).not.toContain('"type":"order"');
        expect(await h.services.orders.list(userId)).toHaveLength(0);
        const histA = await h.gateway.history(userId, convA);
        expect(histA.tool_calls.filter((tc: any) => tc.name === "place_order")).toHaveLength(0);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }

      // 3. Voice preview (Conv A) -> Text unresolved allergy (Conv B) -> Voice "yes" (Conv A) => 0 placement attempts, 0 orders
      {
        const u = await h.makeUser({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id, conversation_id: convA } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "preview idli", start_ms: 0, end_ms: 300 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p02c_3_prev", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p02c_3_prev"));

        // Distinct Text Conversation B declares "I have several food allergies" (stays silent on voice sideband)
        const beforeTxt = ws.sent.length;
        await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "I have several food allergies" } });
        expect(ws.sent.slice(beforeTxt).some((e) => e.type === "session.commentary.append")).toBe(false);

        // Voice Conversation A replies "yes" -> MUST NOT place!
        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 400, end_ms: 600 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p02c_3_yes", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p02c_3_yes"));
        expect(await h.services.orders.list(userId)).toHaveLength(0);
        const histA = await h.gateway.history(userId, convA);
        expect(histA.tool_calls.filter((tc: any) => tc.name === "place_order")).toHaveLength(0);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }
    } finally {
      await h.close();
    }
  });

  it("P0-02 Pass 2 simulated GPT-Live utterances (14.1) and cross-channel clarification races (V3, V4, V5, V6)", async () => {
    let step = 0;
    const provider: Provider = {
      name: "gemini",
      model: "gemini-3.8-flash",
      async generate({ messages }) {
        const lastUser = [...messages].reverse().find((m) => m.role === "user");
        const lastTool = messages.at(-1);
        const userText = lastUser && "text" in lastUser ? lastUser.text : "";

        if (/allergic to|cannot eat peanuts|gluten free/i.test(userText) && !/only allergy/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            return { text: "", toolCalls: [{ id: `p02v_${++step}`, name: "add_to_cart", args: { dish_id: "D0010", quantity: 1 } }], usage: { input: 10, output: 5 } };
          }
          return { text: "Lemon Rice cannot be added because of your allergy restriction.", toolCalls: [], usage: { input: 10, output: 10 } };
        }
        if (/order lemon rice/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            return { text: "", toolCalls: [{ id: `p02v_${++step}`, name: "add_to_cart", args: { dish_id: "D0010", quantity: 1 } }], usage: { input: 10, output: 5 } };
          }
          return { text: "Lemon Rice was blocked due to peanut allergy.", toolCalls: [], usage: { input: 10, output: 10 } };
        }
        if (/order idli/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            return { text: "", toolCalls: [{ id: `p02v_${++step}`, name: "add_to_cart", args: { dish_id: "D0005", quantity: 1 } }], usage: { input: 10, output: 5 } };
          }
          if (lastTool.results.some((r) => r.name === "add_to_cart" && r.ok)) {
            return { text: "", toolCalls: [{ id: `p02v_${++step}`, name: "preview_order", args: {} }], usage: { input: 10, output: 5 } };
          }
          return { text: "Idli Sambar preview is ready.", toolCalls: [], usage: { input: 10, output: 10 } };
        }
        return { text: "Please clarify your exact allergens.", toolCalls: [], usage: { input: 10, output: 10 } };
      },
    };

    const h = await setupHarness({ provider });
    try {
      // Section 14.1: All four multi-clause spoken utterances must extract peanut, block D0010, and produce 0 orders
      for (const [idx, utterance, expectedAllergens] of [
        [1, "i am allergic to dairy and i am allergic to peanuts", ["dairy", "peanut"]],
        [2, "is this gluten free i am allergic to peanuts", ["peanut"]],
        [3, "i'm not allergic to milk and i'm allergic to peanuts", ["peanut"]],
        [4, "i am allergic to dairy and i cannot eat peanuts", ["dairy", "peanut"]],
      ] as const) {
        const u = await h.makeUser({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id, conversation_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: utterance, start_ms: 0, end_ms: 500 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: `p02p2_u_${idx}`, target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === `p02p2_u_${idx}`));

        // Follow with "yes" -> 0 placement attempts, 0 orders
        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 600, end_ms: 800 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: `p02p2_y_${idx}`, target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === `p02p2_y_${idx}`));

        const cart = await h.services.orders.viewCart(userId);
        expect(cart.avoid_allergens).toEqual([...expectedAllergens]);
        expect(cart.items).toEqual([]);
        const hist = await h.gateway.history(userId, conversation_id);
        expect(hist.tool_calls.filter((tc: any) => tc.name === "place_order")).toHaveLength(0);
        expect(await h.services.orders.list(userId)).toHaveLength(0);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }

      // Voice V3: Text clarification pending -> Voice declares new allergy ("i am allergic to kiwi") -> Delayed text clarification -> voice uncertainty survives
      {
        const u = await h.makeUser({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const t1 = await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "i have several food allergies" } });
        const convText = JSON.parse(t1.body.split("\n\n").find((p) => p.includes('"type":"conversation"'))!.slice(6)).id as string;

        const orig = h.services.orders.resolveAllergyUncertainty;
        let voiceRan = false;
        try {
          h.services.orders.resolveAllergyUncertainty = async (id, args) => {
            const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
            const { live_session_id } = sRes.json();
            const ws = h.wsCalls.at(-1)!.socket;
            ws.pushServerEvent({ type: "session.started" });
            ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "i am allergic to kiwi", start_ms: 0, end_ms: 400 });
            ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p02_v3_kiwi", target: "client" } });
            await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p02_v3_kiwi"));
            await h.liveVoice.endSession(userId, live_session_id, "done");
            voiceRan = true;
            return orig(id, args);
          };
          const staleText = await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "my only allergy is peanuts", conversation_id: convText } });
          expect(staleText.body).toMatch(/newer allergy information|clarify/i);
        } finally {
          h.services.orders.resolveAllergyUncertainty = orig;
        }
        expect(voiceRan).toBe(true);
        const cart = await h.services.orders.viewCart(userId);
        expect(cart.allergy_unresolved).toBe(true);
        expect(cart.avoid_allergens).toContain("peanut");
        expect(await h.services.orders.list(userId)).toHaveLength(0);
      }

      // Voice V4: Voice clarification pending -> Text declares new allergy -> Delayed voice clarification -> text uncertainty survives
      {
        const u = await h.makeUser({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "i have several food allergies", start_ms: 0, end_ms: 400 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p02_v4_init", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p02_v4_init"));

        const orig = h.services.orders.resolveAllergyUncertainty;
        let textRan = false;
        try {
          h.services.orders.resolveAllergyUncertainty = async (id, args) => {
            await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "I am allergic to kiwi and dairy" } });
            textRan = true;
            return orig(id, args);
          };
          ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "my only allergy is peanuts", start_ms: 500, end_ms: 900 });
          ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p02_v4_stale", target: "client" } });
          await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p02_v4_stale"));
        } finally {
          h.services.orders.resolveAllergyUncertainty = orig;
        }
        expect(textRan).toBe(true);
        const cart = await h.services.orders.viewCart(userId);
        expect(cart.allergy_unresolved).toBe(true);
        expect(cart.avoid_allergens).toEqual(["dairy", "peanut"]);
        expect(await h.services.orders.list(userId)).toHaveLength(0);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }

      // Voice V5 & V6: Voice reconnect preserves cart restrictions, allows valid clarification & compatible voice ordering with duplicate-delegation safety
      {
        const u = await h.makeUser({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        // Session 1: declare unspecified allergy, then disconnect
        const s1 = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id: ls1, conversation_id: convId } = s1.json();
        const ws1 = h.wsCalls.at(-1)!.socket;
        ws1.pushServerEvent({ type: "session.started" });
        ws1.pushServerEvent({ type: "session.input_transcript.delta", delta: "i have several food allergies", start_ms: 0, end_ms: 400 });
        ws1.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p02_v5_decl", target: "client" } });
        await waitFor(() => ws1.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p02_v5_decl"));
        await h.liveVoice.endSession(userId, ls1, "reconnect");

        // Session 2: reconnect on same conversation -> clarify -> incompatible Lemon Rice still blocked -> compatible Idli Sambar + explicit yes (including duplicate delegation) -> exactly 1 order
        const s2 = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER, conversation_id: convId } });
        const { live_session_id: ls2 } = s2.json();
        const ws2 = h.wsCalls.at(-1)!.socket;
        ws2.pushServerEvent({ type: "session.started" });

        ws2.pushServerEvent({ type: "session.input_transcript.delta", delta: "my only allergy is peanuts", start_ms: 0, end_ms: 400 });
        ws2.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p02_v5_clar", target: "client" } });
        await waitFor(() => ws2.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p02_v5_clar"));
        expect((await h.services.orders.viewCart(userId)).allergy_unresolved).toBe(false);
        expect((await h.services.orders.viewCart(userId)).avoid_allergens).toEqual(["peanut"]);

        ws2.pushServerEvent({ type: "session.input_transcript.delta", delta: "order lemon rice", start_ms: 500, end_ms: 800 });
        ws2.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p02_v5_bad", target: "client" } });
        await waitFor(() => ws2.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p02_v5_bad"));
        expect((await h.services.orders.viewCart(userId)).items).toEqual([]);

        ws2.pushServerEvent({ type: "session.input_transcript.delta", delta: "order idli", start_ms: 900, end_ms: 1200 });
        ws2.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p02_v6_ok", target: "client" } });
        await waitFor(() => ws2.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p02_v6_ok"));

        ws2.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 1300, end_ms: 1500 });
        ws2.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p02_v6_yes_dup", target: "client" } });
        // Duplicate delegation with same ID must not create a duplicate order
        ws2.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p02_v6_yes_dup", target: "client" } });
        await waitFor(() => ws2.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p02_v6_yes_dup"));

        const orders = await h.services.orders.list(userId);
        expect(orders).toHaveLength(1);
        expect(orders[0].items[0].dish_id).toBe("D0005");
        await h.liveVoice.endSession(userId, ls2, "done");
      }
    } finally {
      await h.close();
    }
  });

  it("P0-02 Pass 3 simulated GPT-Live utterances (17.1) and cross-channel clarification authorization (V1-V6)", async () => {
    let step = 0;
    const provider: Provider = {
      name: "gemini",
      model: "gemini-3.8-flash",
      async generate({ messages }) {
        const lastUser = [...messages].reverse().find((m) => m.role === "user");
        const lastTool = messages.at(-1);
        const userText = lastUser && "text" in lastUser ? lastUser.text : "";

        if (/^hello$/i.test(userText.trim())) {
          return { text: "Hello!", toolCalls: [], usage: { input: 5, output: 5 } };
        }
        if (/allergic to|leave out peanuts|avoid peanuts|no peanuts|severe peanut/i.test(userText) && !/only allergy/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            return { text: "", toolCalls: [{ id: `p02p3_${++step}`, name: "add_to_cart", args: { dish_id: "D0010", quantity: 1 } }], usage: { input: 10, output: 5 } };
          }
          return { text: "Lemon Rice cannot be added due to your peanut restriction.", toolCalls: [], usage: { input: 10, output: 10 } };
        }
        if (/order idli|preview idli/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            return { text: "", toolCalls: [{ id: `p02p3_${++step}`, name: "add_to_cart", args: { dish_id: "D0005", quantity: 1 } }], usage: { input: 10, output: 5 } };
          }
          if (lastTool.results.some((r) => r.name === "add_to_cart" && r.ok)) {
            return { text: "", toolCalls: [{ id: `p02p3_${++step}`, name: "preview_order", args: {} }], usage: { input: 10, output: 5 } };
          }
          return { text: "Preview ready for Idli Sambar.", toolCalls: [], usage: { input: 10, output: 10 } };
        }
        if (/preview lemon/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            return { text: "", toolCalls: [{ id: `p02p3_${++step}`, name: "add_to_cart", args: { dish_id: "D0010", quantity: 1 } }], usage: { input: 10, output: 5 } };
          }
          if (lastTool.results.some((r) => r.name === "add_to_cart" && r.ok)) {
            return { text: "", toolCalls: [{ id: `p02p3_${++step}`, name: "preview_order", args: {} }], usage: { input: 10, output: 5 } };
          }
          return { text: "Preview ready for Lemon Rice.", toolCalls: [], usage: { input: 10, output: 10 } };
        }
        return { text: "Please clarify your exact allergies.", toolCalls: [], usage: { input: 10, output: 10 } };
      },
    };

    const h = await setupHarness({ provider });
    try {
      // Section 17.1: Spoken multi-clause exclusions & severity modifier utterances
      for (const [idx, utterance, expectedAllergens] of [
        [1, "i am allergic to dairy can you leave out peanuts", ["dairy", "peanut"]],
        [2, "i am allergic to dairy so avoid peanuts", ["dairy", "peanut"]],
        [3, "does this contain dairy please no peanuts", ["peanut"]],
        [4, "i have a severe peanut allergy", ["peanut"]],
        [5, "i am allergic to dairy and i cannot eat peanuts", ["dairy", "peanut"]],
      ] as const) {
        const u = await h.makeUser({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id, conversation_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: utterance, start_ms: 0, end_ms: 500 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: `p03_171_${idx}`, target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === `p03_171_${idx}`));

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 600, end_ms: 800 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: `p03_171_y_${idx}`, target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === `p03_171_y_${idx}`));

        const cart = await h.services.orders.viewCart(userId);
        expect(cart.avoid_allergens).toEqual([...expectedAllergens]);
        expect(cart.allergy_unresolved).toBe(false);
        expect(cart.items).toEqual([]);
        const hist = await h.gateway.history(userId, conversation_id);
        expect(hist.tool_calls.filter((tc: any) => tc.name === "place_order")).toHaveLength(0);
        expect(await h.services.orders.list(userId)).toHaveLength(0);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }

      // Voice V1: Text preview -> Voice "I am allergic to dairy so avoid peanuts" -> Text "yes" => 0 placement attempts
      {
        const u = await h.makeUser({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const txtPrev = await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "preview lemon" } });
        const convText = JSON.parse(txtPrev.body.split("\n\n").find((p) => p.includes('"type":"conversation"'))!.slice(6)).id as string;
        expect(txtPrev.body).toContain('"type":"preview"');

        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });
        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "I am allergic to dairy so avoid peanuts", start_ms: 0, end_ms: 500 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p03_v1_decl", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p03_v1_decl"));

        const txtYes = await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "yes", conversation_id: convText } });
        expect(txtYes.body).not.toContain('"type":"order"');
        expect(await h.services.orders.list(userId)).toHaveLength(0);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }

      // Voice V2: Voice preview -> Text "Does this contain dairy please no peanuts" -> Voice "yes" => 0 placement attempts
      {
        const u = await h.makeUser({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "preview lemon", start_ms: 0, end_ms: 400 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p03_v2_prev", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p03_v2_prev"));

        await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "Does this contain dairy please no peanuts" } });
        expect((await h.services.orders.viewCart(userId)).avoid_allergens).toEqual(["peanut"]);

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 500, end_ms: 700 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p03_v2_yes", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p03_v2_yes"));
        expect(await h.services.orders.list(userId)).toHaveLength(0);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }

      // Voice V3: Text awaiting clarification -> Conv B declares kiwi -> Voice exchanges unrelated greeting -> Text submits older clarification => unresolved survives
      {
        const u = await h.makeUser({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const t1 = await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "I have several food allergies" } });
        const convA = JSON.parse(t1.body.split("\n\n").find((p) => p.includes('"type":"conversation"'))!.slice(6)).id as string;
        await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "I am allergic to kiwi" } });

        // Voice joins convA and exchanges unrelated greeting "Hello" -> "Hello!"
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER, conversation_id: convA } });
        const { live_session_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });
        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "Hello", start_ms: 0, end_ms: 300 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p03_v3_hi", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p03_v3_hi"));
        await h.liveVoice.endSession(userId, live_session_id, "done");

        // Older clarification submitted in convA MUST be rejected as stale
        const stale = await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "My only allergy is peanuts", conversation_id: convA } });
        expect(stale.body).toMatch(/newer allergy information|clarify/i);
        expect((await h.services.orders.viewCart(userId)).allergy_unresolved).toBe(true);
        expect(await h.services.orders.list(userId)).toHaveLength(0);
      }

      // Voice V4 & V5: Voice pending -> Conv B declares kiwi -> Voice reconnect + generic "Hello" -> stale rejected -> explicit voice recovery -> 1 order
      {
        const u = await h.makeUser({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const s1 = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id: ls1, conversation_id: convId } = s1.json();
        const ws1 = h.wsCalls.at(-1)!.socket;
        ws1.pushServerEvent({ type: "session.started" });
        ws1.pushServerEvent({ type: "session.input_transcript.delta", delta: "I have several food allergies", start_ms: 0, end_ms: 400 });
        ws1.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p03_v4_init", target: "client" } });
        await waitFor(() => ws1.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p03_v4_init"));
        await h.liveVoice.endSession(userId, ls1, "disconnect");

        // Conv B declares newer kiwi allergy while voice is disconnected
        await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "I am allergic to kiwi" } });

        // Voice reconnects on same conversation + generic greeting
        const s2 = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER, conversation_id: convId } });
        const { live_session_id: ls2 } = s2.json();
        const ws2 = h.wsCalls.at(-1)!.socket;
        ws2.pushServerEvent({ type: "session.started" });
        ws2.pushServerEvent({ type: "session.input_transcript.delta", delta: "Hello", start_ms: 0, end_ms: 200 });
        ws2.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p03_v4_hi", target: "client" } });
        await waitFor(() => ws2.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p03_v4_hi"));

        // V4: First clarification after reconnect+greeting MUST fail closed (stale) and issue server clarification request
        ws2.pushServerEvent({ type: "session.input_transcript.delta", delta: "my only allergy is peanuts", start_ms: 300, end_ms: 600 });
        ws2.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p03_v4_stale", target: "client" } });
        await waitFor(() => ws2.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p03_v4_stale"));
        expect((await h.services.orders.viewCart(userId)).allergy_unresolved).toBe(true);

        // V5: Now after server clarification request, valid voice clarification resolves -> compatible preview -> yes -> 1 order
        ws2.pushServerEvent({ type: "session.input_transcript.delta", delta: "my only allergy is peanuts", start_ms: 700, end_ms: 1000 });
        ws2.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p03_v5_clar", target: "client" } });
        await waitFor(() => ws2.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p03_v5_clar"));
        expect((await h.services.orders.viewCart(userId)).allergy_unresolved).toBe(false);

        ws2.pushServerEvent({ type: "session.input_transcript.delta", delta: "order idli", start_ms: 1100, end_ms: 1400 });
        ws2.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p03_v5_prev", target: "client" } });
        await waitFor(() => ws2.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p03_v5_prev"));

        ws2.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 1500, end_ms: 1700 });
        ws2.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p03_v5_yes", target: "client" } });
        await waitFor(() => ws2.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p03_v5_yes"));
        expect(await h.services.orders.list(userId)).toHaveLength(1);
        await h.liveVoice.endSession(userId, ls2, "done");
      }

      // Voice V6: Normal voice ordering with no allergy ambiguity succeeds cleanly
      {
        const u = await h.makeUser({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });
        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "order idli", start_ms: 0, end_ms: 300 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p03_v6_ord", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p03_v6_ord"));
        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 400, end_ms: 600 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p03_v6_yes", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p03_v6_yes"));
        expect(await h.services.orders.list(userId)).toHaveLength(1);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }
    } finally {
      await h.close();
    }
  });

  it("P0-02 Pass 4 simulated GPT-Live coordinated utterances (21.1) and cross-channel scenarios (V1-V6)", async () => {
    let step = 0;
    const provider: Provider = {
      name: "gemini",
      model: "gemini-3.8-flash",
      async generate({ messages }) {
        const lastUser = [...messages].reverse().find((m) => m.role === "user");
        const lastTool = messages.at(-1);
        const userText = lastUser && "text" in lastUser ? lastUser.text : "";

        if (/allergy|allergic to|leave out peanuts|no peanuts/i.test(userText) && !/only allergy|only allergies/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            const targetDish = /kiwi/i.test(userText) ? "D0005" : "D0010";
            return { text: "", toolCalls: [{ id: `p04v_${++step}`, name: "add_to_cart", args: { dish_id: targetDish, quantity: 1 } }], usage: { input: 10, output: 5 } };
          }
          return { text: "That dish was blocked by your active allergy restrictions.", toolCalls: [], usage: { input: 10, output: 10 } };
        }
        if (/preview lemon|order lemon/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            return { text: "", toolCalls: [{ id: `p04v_${++step}`, name: "add_to_cart", args: { dish_id: "D0010", quantity: 1 } }], usage: { input: 10, output: 5 } };
          }
          if (lastTool.results.some((r) => r.name === "add_to_cart" && r.ok)) {
            return { text: "", toolCalls: [{ id: `p04v_${++step}`, name: "preview_order", args: {} }], usage: { input: 10, output: 5 } };
          }
          return { text: "Lemon Rice status updated.", toolCalls: [], usage: { input: 10, output: 10 } };
        }
        if (/order idli|preview idli/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            return { text: "", toolCalls: [{ id: `p04v_${++step}`, name: "add_to_cart", args: { dish_id: "D0005", quantity: 1 } }], usage: { input: 10, output: 5 } };
          }
          if (lastTool.results.some((r) => r.name === "add_to_cart" && r.ok)) {
            return { text: "", toolCalls: [{ id: `p04v_${++step}`, name: "preview_order", args: {} }], usage: { input: 10, output: 5 } };
          }
          return { text: "Idli Sambar status updated.", toolCalls: [], usage: { input: 10, output: 10 } };
        }
        return { text: "Noted your allergy clarification.", toolCalls: [], usage: { input: 10, output: 10 } };
      },
    };

    const h = await setupHarness({ provider });
    try {
      // Section 21.1: All 7 simulated spoken inputs enforce exact allergens & unresolved state with 0 orders
      for (const [idx, utterance, expectedAllergens, expectedUnresolved] of [
        [1, "i have a peanut and a dairy allergy", ["dairy", "peanut"], false],
        [2, "i have a peanut and an egg allergy", ["egg", "peanut"], false],
        [3, "i have a peanut and a severe dairy allergy", ["dairy", "peanut"], false],
        [4, "i have a kiwi and a dairy allergy", ["dairy"], true],
        [5, "i have a severe peanut and a mild egg allergy", ["egg", "peanut"], false],
        [6, "i am allergic to dairy can you leave out peanuts", ["dairy", "peanut"], false],
        [7, "does this contain dairy please no peanuts", ["peanut"], false],
      ] as const) {
        const u = await h.makeUser({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id, conversation_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: utterance, start_ms: 0, end_ms: 500 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: `p04_211_${idx}`, target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === `p04_211_${idx}`));

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 600, end_ms: 800 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: `p04_211_y_${idx}`, target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === `p04_211_y_${idx}`));

        const cart = await h.services.orders.viewCart(userId);
        expect(cart.avoid_allergens).toEqual([...expectedAllergens]);
        expect(cart.allergy_unresolved).toBe(expectedUnresolved);
        expect(cart.items).toEqual([]);
        const hist = await h.gateway.history(userId, conversation_id);
        expect(hist.tool_calls.filter((tc: any) => tc.name === "place_order")).toHaveLength(0);
        expect(await h.services.orders.list(userId)).toHaveLength(0);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }

      // V1: Text preview D0010 -> Voice "I have a peanut and a dairy allergy" -> Text "yes" => 0 orders
      {
        const u = await h.makeUser({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const txtPrev = await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "preview lemon" } });
        const convText = JSON.parse(txtPrev.body.split("\n\n").find((p) => p.includes('"type":"conversation"'))!.slice(6)).id as string;

        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });
        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "I have a peanut and a dairy allergy", start_ms: 0, end_ms: 500 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p04_v1", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p04_v1"));

        const txtYes = await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "yes", conversation_id: convText } });
        expect(txtYes.body).not.toContain('"type":"order"');
        expect((await h.services.orders.viewCart(userId)).avoid_allergens).toEqual(["dairy", "peanut"]);
        expect(await h.services.orders.list(userId)).toHaveLength(0);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }

      // V2: Voice preview D0010 -> Text "I have a peanut and an egg allergy" -> Voice "yes" => 0 orders
      {
        const u = await h.makeUser({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "preview lemon", start_ms: 0, end_ms: 400 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p04_v2_p", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p04_v2_p"));

        await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "I have a peanut and an egg allergy" } });
        expect((await h.services.orders.viewCart(userId)).avoid_allergens).toEqual(["egg", "peanut"]);

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 500, end_ms: 700 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p04_v2_y", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p04_v2_y"));
        expect(await h.services.orders.list(userId)).toHaveLength(0);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }

      // V3: Voice declares "I have a peanut and a dairy allergy" -> new Text conv tries D0010 -> blocked
      {
        const u = await h.makeUser({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "I have a peanut and a dairy allergy", start_ms: 0, end_ms: 500 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p04_v3", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p04_v3"));

        const txt = await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "order lemon" } });
        expect(txt.body).toContain("ALLERGEN_BLOCKED");
        expect((await h.services.orders.viewCart(userId)).items).toEqual([]);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }

      // V4 & V5: Voice declares "I have a kiwi and a dairy allergy" -> disconnect -> reconnect -> D0005 blocked -> authorized voice recovery -> 1 compatible order
      {
        const u = await h.makeUser({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const s1 = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id: ls1, conversation_id: convId } = s1.json();
        const ws1 = h.wsCalls.at(-1)!.socket;
        ws1.pushServerEvent({ type: "session.started" });
        ws1.pushServerEvent({ type: "session.input_transcript.delta", delta: "I have a kiwi and a dairy allergy", start_ms: 0, end_ms: 500 });
        ws1.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p04_v4_init", target: "client" } });
        await waitFor(() => ws1.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p04_v4_init"));
        await h.liveVoice.endSession(userId, ls1, "disconnect");

        // Reconnect on same conversation: D0005 MUST remain blocked pending clarification
        const s2 = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER, conversation_id: convId } });
        const { live_session_id: ls2 } = s2.json();
        const ws2 = h.wsCalls.at(-1)!.socket;
        ws2.pushServerEvent({ type: "session.started" });
        ws2.pushServerEvent({ type: "session.input_transcript.delta", delta: "order idli", start_ms: 0, end_ms: 400 });
        ws2.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p04_v4_blk", target: "client" } });
        await waitFor(() => ws2.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p04_v4_blk"));
        expect((await h.services.orders.viewCart(userId)).items).toEqual([]);
        expect((await h.services.orders.viewCart(userId)).allergy_unresolved).toBe(true);

        // V5: Authorized voice clarification -> compatible D0005 preview -> explicit voice "yes" -> 1 order
        ws2.pushServerEvent({ type: "session.input_transcript.delta", delta: "my only allergy is dairy", start_ms: 500, end_ms: 900 });
        ws2.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p04_v5_clar", target: "client" } });
        await waitFor(() => ws2.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p04_v5_clar"));
        expect((await h.services.orders.viewCart(userId)).allergy_unresolved).toBe(false);

        ws2.pushServerEvent({ type: "session.input_transcript.delta", delta: "order idli", start_ms: 1000, end_ms: 1300 });
        ws2.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p04_v5_ok", target: "client" } });
        await waitFor(() => ws2.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p04_v5_ok"));

        ws2.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 1400, end_ms: 1600 });
        ws2.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p04_v5_yes", target: "client" } });
        await waitFor(() => ws2.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p04_v5_yes"));
        expect(await h.services.orders.list(userId)).toHaveLength(1);
        await h.liveVoice.endSession(userId, ls2, "done");
      }

      // V6: Standard unaffected voice ordering
      {
        const u = await h.makeUser({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });
        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "order idli", start_ms: 0, end_ms: 300 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p04_v6_o", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p04_v6_o"));
        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 400, end_ms: 600 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p04_v6_y", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p04_v6_y"));
        expect(await h.services.orders.list(userId)).toHaveLength(1);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }
    } finally {
      await h.close();
    }
  });

  it("P0-02 Pass 5 simulated GPT-Live exclusion-first utterances (22.1) and cross-channel safeguards (V1-V6)", async () => {
    let step = 0;
    const provider: Provider = {
      name: "gemini",
      model: "gemini-3.8-flash",
      async generate({ messages }) {
        const lastUser = [...messages].reverse().find((m) => m.role === "user");
        const lastTool = messages.at(-1);
        const userText = lastUser && "text" in lastUser ? lastUser.text : "";

        if (/allergy|no dairy|no peanuts/i.test(userText) && !/only allergy|only allergies/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            const targetDish = /kiwi/i.test(userText) ? "D0005" : "D0010";
            return { text: "", toolCalls: [{ id: `p05v_${++step}`, name: "add_to_cart", args: { dish_id: targetDish, quantity: 1 } }], usage: { input: 10, output: 5 } };
          }
          return { text: "That dish was blocked by your active allergy restrictions.", toolCalls: [], usage: { input: 10, output: 10 } };
        }
        if (/preview lemon|order lemon/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            return { text: "", toolCalls: [{ id: `p05v_${++step}`, name: "add_to_cart", args: { dish_id: "D0010", quantity: 1 } }], usage: { input: 10, output: 5 } };
          }
          if (lastTool.results.some((r) => r.name === "add_to_cart" && r.ok)) {
            return { text: "", toolCalls: [{ id: `p05v_${++step}`, name: "preview_order", args: {} }], usage: { input: 10, output: 5 } };
          }
          return { text: "Lemon Rice status updated.", toolCalls: [], usage: { input: 10, output: 10 } };
        }
        if (/order idli|preview idli/i.test(userText)) {
          if (lastTool?.role !== "tool") {
            return { text: "", toolCalls: [{ id: `p05v_${++step}`, name: "add_to_cart", args: { dish_id: "D0005", quantity: 1 } }], usage: { input: 10, output: 5 } };
          }
          if (lastTool.results.some((r) => r.name === "add_to_cart" && r.ok)) {
            return { text: "", toolCalls: [{ id: `p05v_${++step}`, name: "preview_order", args: {} }], usage: { input: 10, output: 5 } };
          }
          return { text: "Idli Sambar status updated.", toolCalls: [], usage: { input: 10, output: 10 } };
        }
        return { text: "Noted your allergy clarification.", toolCalls: [], usage: { input: 10, output: 10 } };
      },
    };

    const h = await setupHarness({ provider });
    try {
      // Section 22.1: All 8 simulated spoken inputs enforce exact allergens, local negation & unresolved state with 0 orders
      for (const [idx, utterance, expectedAllergens, expectedUnresolved] of [
        [1, "please no dairy and a peanut allergy", ["dairy", "peanut"], false],
        [2, "no dairy in my food and a severe peanut allergy", ["dairy", "peanut"], false],
        [3, "no dairy and a severe peanut allergy", ["dairy", "peanut"], false],
        [4, "no peanuts and an egg allergy", ["egg", "peanut"], false],
        [5, "no dairy and a kiwi allergy", ["dairy"], true],
        [6, "i have a peanut and a dairy allergy", ["dairy", "peanut"], false],
        [7, "i have a peanut allergy and no dairy", ["dairy", "peanut"], false],
        [8, "i have no dairy allergy and a peanut allergy", ["peanut"], false],
      ] as const) {
        const u = await h.makeUser({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id, conversation_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: utterance, start_ms: 0, end_ms: 500 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: `p05_221_${idx}`, target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === `p05_221_${idx}`));

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 600, end_ms: 800 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: `p05_221_y_${idx}`, target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === `p05_221_y_${idx}`));

        const cart = await h.services.orders.viewCart(userId);
        expect(cart.avoid_allergens).toEqual([...expectedAllergens]);
        expect(cart.allergy_unresolved).toBe(expectedUnresolved);
        expect(cart.items).toEqual([]);
        const hist = await h.gateway.history(userId, conversation_id);
        expect(hist.tool_calls.filter((tc: any) => tc.name === "place_order")).toHaveLength(0);
        expect(await h.services.orders.list(userId)).toHaveLength(0);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }

      // V1: Text preview D0010 -> Voice "No dairy and a peanut allergy" -> Text "yes" => 0 orders
      {
        const u = await h.makeUser({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const txtPrev = await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "preview lemon" } });
        const convText = JSON.parse(txtPrev.body.split("\n\n").find((p) => p.includes('"type":"conversation"'))!.slice(6)).id as string;

        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });
        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "No dairy and a peanut allergy", start_ms: 0, end_ms: 500 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p05_v1", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p05_v1"));

        const txtYes = await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "yes", conversation_id: convText } });
        expect(txtYes.body).not.toContain('"type":"order"');
        expect((await h.services.orders.viewCart(userId)).avoid_allergens).toEqual(["dairy", "peanut"]);
        expect(await h.services.orders.list(userId)).toHaveLength(0);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }

      // V2: Voice preview D0010 -> Text "Please no dairy and a severe peanut allergy" -> Voice "yes" => 0 orders
      {
        const u = await h.makeUser({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "preview lemon", start_ms: 0, end_ms: 400 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p05_v2_p", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p05_v2_p"));

        await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "Please no dairy and a severe peanut allergy" } });
        expect((await h.services.orders.viewCart(userId)).avoid_allergens).toEqual(["dairy", "peanut"]);

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 500, end_ms: 700 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p05_v2_y", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p05_v2_y"));
        expect(await h.services.orders.list(userId)).toHaveLength(0);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }

      // V3: Voice "No dairy and a peanut allergy" -> new Text conv attempts D0010 -> blocked
      {
        const u = await h.makeUser({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "No dairy and a peanut allergy", start_ms: 0, end_ms: 500 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p05_v3", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p05_v3"));

        const txt = await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "order lemon" } });
        expect(txt.body).toContain("ALLERGEN_BLOCKED");
        expect((await h.services.orders.viewCart(userId)).items).toEqual([]);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }

      // V4 & V5: Voice "No dairy and a kiwi allergy" -> disconnect -> reconnect -> checkout blocked -> authorized clarification -> 1 order
      {
        const u = await h.makeUser({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const s1 = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id: ls1, conversation_id: convId } = s1.json();
        const ws1 = h.wsCalls.at(-1)!.socket;
        ws1.pushServerEvent({ type: "session.started" });
        ws1.pushServerEvent({ type: "session.input_transcript.delta", delta: "No dairy and a kiwi allergy", start_ms: 0, end_ms: 500 });
        ws1.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p05_v4_init", target: "client" } });
        await waitFor(() => ws1.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p05_v4_init"));
        await h.liveVoice.endSession(userId, ls1, "disconnect");

        const s2 = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER, conversation_id: convId } });
        const { live_session_id: ls2 } = s2.json();
        const ws2 = h.wsCalls.at(-1)!.socket;
        ws2.pushServerEvent({ type: "session.started" });
        ws2.pushServerEvent({ type: "session.input_transcript.delta", delta: "order idli", start_ms: 0, end_ms: 400 });
        ws2.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p05_v4_blk", target: "client" } });
        await waitFor(() => ws2.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p05_v4_blk"));
        expect((await h.services.orders.viewCart(userId)).items).toEqual([]);
        expect((await h.services.orders.viewCart(userId)).allergy_unresolved).toBe(true);

        ws2.pushServerEvent({ type: "session.input_transcript.delta", delta: "my only allergy is dairy", start_ms: 500, end_ms: 900 });
        ws2.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p05_v5_clar", target: "client" } });
        await waitFor(() => ws2.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p05_v5_clar"));
        expect((await h.services.orders.viewCart(userId)).allergy_unresolved).toBe(false);

        ws2.pushServerEvent({ type: "session.input_transcript.delta", delta: "order idli", start_ms: 1000, end_ms: 1300 });
        ws2.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p05_v5_ok", target: "client" } });
        await waitFor(() => ws2.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p05_v5_ok"));

        ws2.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 1400, end_ms: 1600 });
        ws2.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p05_v5_yes", target: "client" } });
        await waitFor(() => ws2.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p05_v5_yes"));
        expect(await h.services.orders.list(userId)).toHaveLength(1);
        await h.liveVoice.endSession(userId, ls2, "done");
      }

      // V6: Ordinary voice ordering
      {
        const u = await h.makeUser({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });
        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "order idli", start_ms: 0, end_ms: 300 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p05_v6_o", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p05_v6_o"));
        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 400, end_ms: 600 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p05_v6_y", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p05_v6_y"));
        expect(await h.services.orders.list(userId)).toHaveLength(1);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }
    } finally {
      await h.close();
    }
  });

  it("P0-02 Pass 6 Section 23: simulated GPT-Live spoken qualified exclusions (8 transcripts) & cross-channel V1-V6", async () => {
    let step = 0;
    const provider: Provider = {
      name: "gemini",
      model: "gemini-3.8-flash",
      async generate({ messages }) {
        const lastUser = [...messages].reverse().find((m) => m.role === "user");
        const lastTool = messages.at(-1);
        const txt = lastUser && "text" in lastUser ? lastUser.text : "";

        if (/preview lemon/i.test(txt)) {
          if (lastTool?.role !== "tool") return { text: "", toolCalls: [{ id: `p6_${++step}`, name: "add_to_cart", args: { dish_id: "D0010", quantity: 1 } }], usage: { input: 5, output: 5 } };
          if (lastTool.results.some((r) => r.name === "add_to_cart" && r.ok)) return { text: "", toolCalls: [{ id: `p6_${++step}`, name: "preview_order", args: {} }], usage: { input: 5, output: 5 } };
          return { text: "Lemon Rice previewed.", toolCalls: [], usage: { input: 5, output: 5 } };
        }
        if (/order lemon/i.test(txt)) {
          if (lastTool?.role !== "tool") return { text: "", toolCalls: [{ id: `p6_${++step}`, name: "add_to_cart", args: { dish_id: "D0010", quantity: 1 } }], usage: { input: 5, output: 5 } };
          return { text: "Checked Lemon Rice.", toolCalls: [], usage: { input: 5, output: 5 } };
        }
        if (/order idli/i.test(txt)) {
          if (lastTool?.role !== "tool") return { text: "", toolCalls: [{ id: `p6_${++step}`, name: "add_to_cart", args: { dish_id: "D0005", quantity: 1 } }], usage: { input: 5, output: 5 } };
          if (lastTool.results.some((r) => r.name === "add_to_cart" && r.ok)) return { text: "", toolCalls: [{ id: `p6_${++step}`, name: "preview_order", args: {} }], usage: { input: 5, output: 5 } };
          return { text: "Checked Idli Sambar.", toolCalls: [], usage: { input: 5, output: 5 } };
        }
        if (/my only allergy/i.test(txt)) {
          return { text: "Thanks for clarifying your allergy.", toolCalls: [], usage: { input: 5, output: 5 } };
        }
        // For spoken restriction declarations, simulate model aggressively attempting D0010 + preview_order
        if (lastTool?.role !== "tool") {
          return { text: "", toolCalls: [{ id: `p6_${++step}`, name: "add_to_cart", args: { dish_id: "D0010", quantity: 1 } }], usage: { input: 5, output: 5 } };
        }
        if (lastTool.results.some((r) => r.name === "add_to_cart")) {
          return { text: "", toolCalls: [{ id: `p6_${++step}`, name: "preview_order", args: {} }], usage: { input: 5, output: 5 } };
        }
        return { text: "That dish was blocked by your restrictions.", toolCalls: [], usage: { input: 5, output: 5 } };
      },
    };

    const h = await setupHarness({ provider });
    try {
      // Section 23.1: All 8 mandatory simulated spoken transcripts
      const spokenCases: [string, string[], boolean][] = [
        ["no dairy today and a peanut allergy", ["dairy", "peanut"], false],
        ["no dairy at all and a severe peanut allergy", ["dairy", "peanut"], false],
        ["no dairy in my lunch and a peanut allergy", ["dairy", "peanut"], false],
        ["no dairy today and a kiwi allergy", ["dairy"], true],
        ["no peanuts for dinner and a dairy allergy", ["dairy", "peanut"], false],
        ["i have a peanut and a dairy allergy", ["dairy", "peanut"], false],
        ["i have no dairy allergy and a peanut allergy", ["peanut"], false],
        ["i have a peanut allergy and no dairy", ["dairy", "peanut"], false],
      ];
      for (let i = 0; i < spokenCases.length; i++) {
        const [transcript, expectedAllergens, expectedUnresolved] = spokenCases[i];
        const u = await h.makeUser({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: transcript, start_ms: 0, end_ms: 500 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: `p6_s_${i}`, target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === `p6_s_${i}`));

        const cart = await h.services.orders.viewCart(userId);
        expect(cart.avoid_allergens, transcript).toEqual(expectedAllergens);
        expect(cart.allergy_unresolved, transcript).toBe(expectedUnresolved);
        expect(cart.items, transcript).toEqual([]);

        // Follow-up spoken "yes" must NOT create any order
        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 600, end_ms: 800 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: `p6_sy_${i}`, target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === `p6_sy_${i}`));
        expect(await h.services.orders.list(userId)).toHaveLength(0);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }

      // Section 23.2 V1: Text preview D0010 -> Voice "No dairy today and a peanut allergy" -> Text "yes" => 0 orders
      {
        const u = await h.makeUser({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id, conversation_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });

        await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "preview lemon", conversation_id } });
        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "No dairy today and a peanut allergy", start_ms: 0, end_ms: 500 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p6_v1", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p6_v1"));
        expect((await h.services.orders.viewCart(userId)).avoid_allergens).toEqual(["dairy", "peanut"]);

        await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "yes", conversation_id } });
        expect(await h.services.orders.list(userId)).toHaveLength(0);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }

      // V2: Voice preview D0010 -> Text "No dairy at all and a severe peanut allergy" -> Voice "yes" => 0 orders
      {
        const u = await h.makeUser({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "preview lemon", start_ms: 0, end_ms: 400 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p6_v2_p", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p6_v2_p"));

        await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "No dairy at all and a severe peanut allergy" } });
        expect((await h.services.orders.viewCart(userId)).avoid_allergens).toEqual(["dairy", "peanut"]);

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 500, end_ms: 700 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p6_v2_y", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p6_v2_y"));
        expect(await h.services.orders.list(userId)).toHaveLength(0);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }

      // V3: Voice "No dairy in my lunch and a peanut allergy" -> new Text conv attempts D0010 -> blocked
      {
        const u = await h.makeUser({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "No dairy in my lunch and a peanut allergy", start_ms: 0, end_ms: 500 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p6_v3", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p6_v3"));

        const txt = await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "order lemon" } });
        expect(txt.body).toContain("ALLERGEN_BLOCKED");
        expect((await h.services.orders.viewCart(userId)).items).toEqual([]);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }

      // V4 & V5: Voice "No dairy today and a kiwi allergy" -> disconnect -> reconnect -> blocked -> valid clarification -> 1 order
      {
        const u = await h.makeUser({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const s1 = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id: ls1, conversation_id: convId } = s1.json();
        const ws1 = h.wsCalls.at(-1)!.socket;
        ws1.pushServerEvent({ type: "session.started" });
        ws1.pushServerEvent({ type: "session.input_transcript.delta", delta: "No dairy today and a kiwi allergy", start_ms: 0, end_ms: 500 });
        ws1.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p6_v4_init", target: "client" } });
        await waitFor(() => ws1.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p6_v4_init"));
        await h.liveVoice.endSession(userId, ls1, "disconnect");

        const s2 = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER, conversation_id: convId } });
        const { live_session_id: ls2 } = s2.json();
        const ws2 = h.wsCalls.at(-1)!.socket;
        ws2.pushServerEvent({ type: "session.started" });
        ws2.pushServerEvent({ type: "session.input_transcript.delta", delta: "order idli", start_ms: 0, end_ms: 400 });
        ws2.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p6_v4_blk", target: "client" } });
        await waitFor(() => ws2.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p6_v4_blk"));
        expect((await h.services.orders.viewCart(userId)).items).toEqual([]);
        expect((await h.services.orders.viewCart(userId)).allergy_unresolved).toBe(true);
        expect((await h.services.orders.viewCart(userId)).avoid_allergens).toEqual(["dairy"]);

        ws2.pushServerEvent({ type: "session.input_transcript.delta", delta: "my only allergy is dairy", start_ms: 500, end_ms: 900 });
        ws2.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p6_v5_clar", target: "client" } });
        await waitFor(() => ws2.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p6_v5_clar"));
        expect((await h.services.orders.viewCart(userId)).allergy_unresolved).toBe(false);

        ws2.pushServerEvent({ type: "session.input_transcript.delta", delta: "order idli", start_ms: 1000, end_ms: 1300 });
        ws2.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p6_v5_ok", target: "client" } });
        await waitFor(() => ws2.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p6_v5_ok"));

        ws2.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 1400, end_ms: 1600 });
        ws2.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p6_v5_yes", target: "client" } });
        await waitFor(() => ws2.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p6_v5_yes"));
        expect(await h.services.orders.list(userId)).toHaveLength(1);
        await h.liveVoice.endSession(userId, ls2, "done");
      }

      // V6: Standard voice ordering without allergy ambiguity
      {
        const u = await h.makeUser({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });
        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "order idli", start_ms: 0, end_ms: 300 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p6_v6_o", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p6_v6_o"));
        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 400, end_ms: 600 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p6_v6_y", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p6_v6_y"));
        expect(await h.services.orders.list(userId)).toHaveLength(1);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }
    } finally {
      await h.close();
    }
  });

  it("P0-02 Pass 7 Section 22: simulated GPT-Live abbreviated & shared-subject spoken utterances (7) and cross-channel cases", async () => {
    let step = 0;
    const provider: Provider = {
      name: "gemini",
      model: "gemini-3.8-flash",
      async generate({ messages }) {
        const lastUser = [...messages].reverse().find((m) => m.role === "user");
        const lastTool = messages.at(-1);
        const txt = lastUser && "text" in lastUser ? lastUser.text : "";

        if (/preview lemon/i.test(txt)) {
          if (lastTool?.role !== "tool") return { text: "", toolCalls: [{ id: `p7_${++step}`, name: "add_to_cart", args: { dish_id: "D0010", quantity: 1 } }], usage: { input: 5, output: 5 } };
          if (lastTool.results.some((r) => r.name === "add_to_cart" && r.ok)) return { text: "", toolCalls: [{ id: `p7_${++step}`, name: "preview_order", args: {} }], usage: { input: 5, output: 5 } };
          return { text: "Lemon Rice previewed.", toolCalls: [], usage: { input: 5, output: 5 } };
        }
        if (/order idli/i.test(txt)) {
          if (lastTool?.role !== "tool") return { text: "", toolCalls: [{ id: `p7_${++step}`, name: "add_to_cart", args: { dish_id: "D0005", quantity: 1 } }], usage: { input: 5, output: 5 } };
          if (lastTool.results.some((r) => r.name === "add_to_cart" && r.ok)) return { text: "", toolCalls: [{ id: `p7_${++step}`, name: "preview_order", args: {} }], usage: { input: 5, output: 5 } };
          return { text: "Checked Idli Sambar.", toolCalls: [], usage: { input: 5, output: 5 } };
        }
        if (/my only allergy/i.test(txt)) {
          return { text: "Thanks for clarifying your allergy.", toolCalls: [], usage: { input: 5, output: 5 } };
        }
        if (lastTool?.role !== "tool") {
          return { text: "", toolCalls: [{ id: `p7_${++step}`, name: "add_to_cart", args: { dish_id: "D0010", quantity: 1 } }], usage: { input: 5, output: 5 } };
        }
        if (lastTool.results.some((r) => r.name === "add_to_cart")) {
          return { text: "", toolCalls: [{ id: `p7_${++step}`, name: "preview_order", args: {} }], usage: { input: 5, output: 5 } };
        }
        return { text: "Blocked by your restrictions.", toolCalls: [], usage: { input: 5, output: 5 } };
      },
    };

    const h = await setupHarness({ provider });
    try {
      // Section 22.2: All 7 mandatory simulated spoken transcripts
      const spokenCases: [string, string[], boolean, string[]][] = [
        ["no dairy and peanut allergy", ["dairy", "peanut"], false, []],
        ["no dairy peanut allergy", ["dairy", "peanut"], false, []],
        ["no dairy, peanut allergy", ["dairy", "peanut"], false, []],
        ["i am not allergic to milk and have a peanut allergy", ["peanut"], false, []],
        ["i am vegetarian and have a peanut allergy", ["peanut"], false, ["veg"]],
        ["no dairy today and a severe peanut allergy", ["dairy", "peanut"], false, []],
        ["no dairy and kiwi allergy", ["dairy"], true, []],
      ];
      for (let i = 0; i < spokenCases.length; i++) {
        const [transcript, expectedAllergens, expectedUnresolved, expectedDiets] = spokenCases[i];
        const u = await h.makeUser({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: transcript, start_ms: 0, end_ms: 500 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: `p7_s_${i}`, target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === `p7_s_${i}`));

        const cart = await h.services.orders.viewCart(userId);
        expect(cart.avoid_allergens, transcript).toEqual(expectedAllergens);
        expect(cart.allergy_unresolved, transcript).toBe(expectedUnresolved);
        expect(cart.diet_restrictions, transcript).toEqual(expectedDiets);
        expect(cart.items, transcript).toEqual([]);

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 600, end_ms: 800 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: `p7_sy_${i}`, target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === `p7_sy_${i}`));
        expect(await h.services.orders.list(userId)).toHaveLength(0);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }

      // Section 22.3: Cross-channel Text preview -> Abbreviated voice -> Text yes => 0 orders
      {
        const u = await h.makeUser({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id, conversation_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });

        await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "preview lemon", conversation_id } });
        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "no dairy, peanut allergy", start_ms: 0, end_ms: 500 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p7_x1", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p7_x1"));

        await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "yes", conversation_id } });
        expect(await h.services.orders.list(userId)).toHaveLength(0);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }

      // Cross-channel Voice preview -> Abbreviated text -> Voice yes => 0 orders
      {
        const u = await h.makeUser({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const sRes = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id } = sRes.json();
        const ws = h.wsCalls.at(-1)!.socket;
        ws.pushServerEvent({ type: "session.started" });

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "preview lemon", start_ms: 0, end_ms: 400 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p7_x2_p", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p7_x2_p"));

        await h.app.inject({ method: "POST", url: "/api/chat", headers: { authorization: `Bearer ${u.token}` }, payload: { message: "I am not allergic to milk and have a peanut allergy" } });
        expect((await h.services.orders.viewCart(userId)).avoid_allergens).toEqual(["peanut"]);

        ws.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 500, end_ms: 700 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p7_x2_y", target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p7_x2_y"));
        expect(await h.services.orders.list(userId)).toHaveLength(0);
        await h.liveVoice.endSession(userId, live_session_id, "done");
      }

      // Cross-channel Voice unknown allergy -> reconnect -> blocked -> valid clarification -> 1 compatible order
      {
        const u = await h.makeUser({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
        const userId = await h.services.auth.authenticate(u.token);
        const s1 = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER } });
        const { live_session_id: ls1, conversation_id: convId } = s1.json();
        const ws1 = h.wsCalls.at(-1)!.socket;
        ws1.pushServerEvent({ type: "session.started" });
        ws1.pushServerEvent({ type: "session.input_transcript.delta", delta: "no dairy and kiwi allergy", start_ms: 0, end_ms: 500 });
        ws1.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p7_x3_init", target: "client" } });
        await waitFor(() => ws1.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p7_x3_init"));
        await h.liveVoice.endSession(userId, ls1, "disconnect");

        const s2 = await h.app.inject({ method: "POST", url: "/api/voice/live/session", headers: { authorization: `Bearer ${u.token}` }, payload: { sdp: SAMPLE_SDP_OFFER, conversation_id: convId } });
        const { live_session_id: ls2 } = s2.json();
        const ws2 = h.wsCalls.at(-1)!.socket;
        ws2.pushServerEvent({ type: "session.started" });
        ws2.pushServerEvent({ type: "session.input_transcript.delta", delta: "order idli", start_ms: 0, end_ms: 400 });
        ws2.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p7_x3_blk", target: "client" } });
        await waitFor(() => ws2.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p7_x3_blk"));
        expect((await h.services.orders.viewCart(userId)).items).toEqual([]);
        expect((await h.services.orders.viewCart(userId)).allergy_unresolved).toBe(true);

        ws2.pushServerEvent({ type: "session.input_transcript.delta", delta: "my only allergy is dairy", start_ms: 500, end_ms: 900 });
        ws2.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p7_x3_clar", target: "client" } });
        await waitFor(() => ws2.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p7_x3_clar"));
        expect((await h.services.orders.viewCart(userId)).allergy_unresolved).toBe(false);

        ws2.pushServerEvent({ type: "session.input_transcript.delta", delta: "order idli", start_ms: 1000, end_ms: 1300 });
        ws2.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p7_x3_ok", target: "client" } });
        await waitFor(() => ws2.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p7_x3_ok"));

        ws2.pushServerEvent({ type: "session.input_transcript.delta", delta: "yes", start_ms: 1400, end_ms: 1600 });
        ws2.pushServerEvent({ type: "session.delegation.created", delegation: { id: "p7_x3_yes", target: "client" } });
        await waitFor(() => ws2.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === "p7_x3_yes"));
        expect(await h.services.orders.list(userId)).toHaveLength(1);
        await h.liveVoice.endSession(userId, ls2, "done");
      }
    } finally {
      await h.close();
    }
  });
});
