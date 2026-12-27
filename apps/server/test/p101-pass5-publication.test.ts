// Permanent companion regression tests for P1-01 Corrective Pass 5 (Post-Audit Tracking Publication, Live Channel Isolation & Checkout Safeguards):
// - Pairs pre-audit takeover (T09: 0 audits) with post-audit takeover (U11 model-requested & U12 fallback: 1 preserved audit,
//   0 stale tool/card/message/ledger/continuation/subscriber/voice output, newer lease preserved and newer worker succeeds).
// - Covers post-audit lease deadline expiry (without changing lease_id), unverifiable ownership read (DB error fails closed),
//   P0-03 synthetic sensitive-marker redaction on Pass 5 fault paths, valid tracking control, and commit-before-takeover mutation control.
// - Exercises U04/U02/U08/U11 through simulated GPT-Live sideband and typed-during-live silent context, plus checkout preview,
//   refusal, explicit approval, allergy restriction, and large-order (>₹2,000) acknowledgement flows.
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

function scripted(steps: Step[], name = "scripted", model = "scripted-pass5-pub") {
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

const SAMPLE_SDP_OFFER = "v=0\r\no=- 12345 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
const SAMPLE_SDP_ANSWER = "v=0\r\no=- 99999 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";

describe("P1-01 Pass 5 companion: pre-audit (T09) vs post-audit (U11/U12) tracking publication, expiry, unverifiable ownership & controls", () => {
  it("suppresses stale publication across pre-audit takeover, post-audit takeover/expiry (proposed & fallback), and unverifiable ownership while preserving valid tracking, newer worker, committed mutations & P0-03 redaction", async () => {
    // 1. Pair T09 (before audit commit -> 0 audits) with U11/U12 (after audit commit -> 1 preserved audit) + post-audit expiry
    for (const mode of ["post_audit_takeover_proposed", "post_audit_takeover_fallback", "post_audit_expiry"] as const) {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const ord = await seedOrder(svc, u);

      const other = await pool.connect();
      const origConnect = pool.connect;
      let touched = 0;
      let signal!: () => void;
      let release!: () => void;
      const committed = new Promise<void>((r) => {
        signal = r;
      });
      const resume = new Promise<void>((r) => {
        release = r;
      });

      (pool as any).connect = function (...args: any[]) {
        const res = Reflect.apply(origConnect, this, args) as any;
        if (args.length) return res;
        return res.then((c: any) => {
          let sawAudit = false;
          return new Proxy(c, {
            get(target, key) {
              if (key !== "query") {
                const v = target[key];
                return typeof v === "function" ? v.bind(target) : v;
              }
              return async (...q: any[]) => {
                const ans = await target.query(...q);
                const sql = String(q[0]).toLowerCase().trim();
                if (sql.includes("insert into tool_calls") && q[1]?.[2] === "track_order") sawAudit = true;
                if (sawAudit && sql === "commit" && !touched) {
                  touched++;
                  signal();
                  await resume;
                }
                return ans;
              };
            },
          });
        });
      };

      try {
        const isFallback = mode === "post_audit_takeover_fallback";
        const steps: Step[] = isFallback
          ? ["Checking.", "Checking.", "Checking."]
          : [[{ name: "track_order", args: { order_id: ord.order_id } }], "Checking.", "Checking."];
        const sc = scripted(steps, `sc-${mode}`);
        const g = genieService(svc, sc.provider);
        const pending = runTurn(g, u, undefined, `Track order ${ord.order_id}`);

        let auditsBeforeCancel = 0;
        let takeovers = 0;
        try {
          await Promise.race([
            committed,
            pending.then(() => {
              throw new Error(`missed barrier for ${mode}`);
            }),
          ]);
          auditsBeforeCancel = (
            await other.query(
              "select t.name from tool_calls t join conversations c on t.conversation_id=c.id where c.user_id=$1 and t.name='track_order' and t.ok",
              [u],
            )
          ).rows.length;
          if (mode === "post_audit_expiry") {
            const exp = await other.query(
              "update conversations set busy_until=clock_timestamp()-interval '1 second' where user_id=$1 and busy_until is not null",
              [u],
            );
            takeovers = exp.rowCount ?? 0;
          } else {
            const chg = await other.query(
              "update conversations set state=jsonb_set(state,'{lease_id}',to_jsonb('newer'::text)), busy_until=clock_timestamp()+interval '4 minutes' where user_id=$1 and busy_until is not null",
              [u],
            );
            takeovers = chg.rowCount ?? 0;
          }
          await svc.orders.cancel(u, ord.order_id);
        } finally {
          release();
        }

        const r = await pending;
        expect(touched).toBe(1);
        expect(auditsBeforeCancel).toBe(1);
        expect(takeovers).toBe(1);
        expect(r.err?.code).toBe("CONVERSATION_LEASE_LOST");
        expect(r.ev.some((e) => e.type === "tool" && e.name === "track_order" && e.ok)).toBe(false);
        expect(r.ev.some((e) => e.type === "order")).toBe(false);
        expect(r.ev.some((e) => e.type === "message")).toBe(false);
        expect(r.ev.at(-1)?.type).toBe("done");
        expect((await other.query("select status from orders where id=$1", [ord.order_id])).rows[0].status).toBe("cancelled");

        // Preserves the single historical valid audit without adding a duplicate or stale assistant message!
        const hist = await g.history(u, r.id);
        expect(hist.tool_calls).toHaveLength(1);
        expect(hist.messages).toHaveLength(0);

        if (mode !== "post_audit_expiry") {
          // Newer lease stays locked and intact (old worker did not unlock it!)
          const conv = (await other.query("select state->>'lease_id' as lease_id, busy_until from conversations where id=$1", [r.id])).rows[0];
          expect(conv.lease_id).toBe("newer");
          expect(conv.busy_until).not.toBeNull();
          // Clear newer lock and verify a real subsequent turn on the same conversation works cleanly!
          await other.query("update conversations set busy_until=null where id=$1", [r.id]);
          const scNext = scripted([[{ name: "track_order", args: { order_id: ord.order_id } }], "Checking."]);
          const rNext = await runTurn(genieService(svc, scNext.provider), u, r.id, `Track order ${ord.order_id}`);
          expect(rNext.order?.order_id).toBe(ord.order_id);
          expect(rNext.order?.status).toBe("cancelled");
          expect(scNext.wasExhausted()).toBe(false);
        }
      } finally {
        release();
        pool.connect = origConnect;
        other.release();
      }
    }

    // 2. Unverifiable ownership after audit error + P0-03 synthetic secret marker redaction -> fails closed, 0 leaks!
    {
      const SECRET_MARKER = "SYNTHETIC_PASS5_AUDIT_SECRET_664422";
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const ord = await seedOrder(svc, u);

      const origQuery = pool.query.bind(pool);
      let leaseCheckFailed = false;
      const querySpy = vi.spyOn(pool, "query").mockImplementation(((...q: any[]) => {
        const sql = String(q[0]).toLowerCase();
        if (sql.includes("lease_active") && sql.includes("state->>'lease_id'")) {
          // Fail the post-audit ownsLease check (after pre-dispatch check succeeds once)
          if (leaseCheckFailed) {
            return Promise.reject(new Error(`db ownership check failed leaking ${SECRET_MARKER}`));
          }
          leaseCheckFailed = true;
        }
        return (origQuery as any)(...q);
      }) as any);

      const errs: string[] = [];
      const errSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
        errs.push(args.map(String).join(" "));
      });
      try {
        const sc = scripted([[{ name: "track_order", args: { order_id: ord.order_id } }], "Checking."]);
        const g = genieService(svc, sc.provider);
        const r = await runTurn(g, u, undefined, `Track order ${ord.order_id}`);
        expect(leaseCheckFailed).toBe(true);
        expect(r.err?.code).toBe("CONVERSATION_LEASE_LOST");
        expect(r.ev.some((e) => e.type === "tool" && e.ok)).toBe(false);
        expect(r.ev.some((e) => e.type === "order")).toBe(false);
        expect(errs.join("\n")).not.toContain(SECRET_MARKER);
        expect(JSON.stringify(r.ev)).not.toContain(SECRET_MARKER);
      } finally {
        querySpy.mockRestore();
        errSpy.mockRestore();
      }
    }

    // 3. Valid tracking control + committed placement before takeover preservation
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
      const ord = await seedOrder(svc, u);
      const scTrack = scripted([[{ name: "track_order", args: { order_id: ord.order_id } }], "Checking."]);
      const rTrack = await runTurn(genieService(svc, scTrack.provider), u, undefined, `Track order ${ord.order_id}`);
      expect(rTrack.order?.order_id).toBe(ord.order_id);
      expect(rTrack.order?.status).toBe("placed");
      expect(scTrack.wasExhausted()).toBe(false);

      // Committed placement before takeover survives honestly
      const scPlace = scripted([
        [{ name: "add_to_cart", args: { dish_id: "D0005", quantity: 1 } }],
        [{ name: "preview_order", args: {} }],
        "Review this.",
      ]);
      const gPlace = genieService(svc, scPlace.provider);
      const tPrev = await runTurn(gPlace, u, undefined, "Add one and preview");
      const realPlace = svc.orders.place.bind(svc.orders);
      let newId = "";
      svc.orders.place = async (...args: any[]) => {
        const placed = await realPlace(...(args as [string, any]));
        newId = placed.order_id;
        await pool.query("update conversations set state=jsonb_set(state,'{lease_id}',to_jsonb('newer-post-commit'::text)) where id=$1", [tPrev.id]);
        return placed;
      };
      const tYes = await runTurn(gPlace, u, tPrev.id, "yes");
      expect(tYes.order?.order_id).toBe(newId);
      expect(tYes.text).toContain(newId);
      expect(scPlace.wasExhausted()).toBe(false);
    }
  });
});

describe("P1-01 Pass 5 companion: text & GPT-Live voice channel protection for corrections, holds, and post-audit delay", () => {
  it("enforces U04, U02, U08, silent typed-during-live correction, and post-audit U11 suppression over simulated GPT-Live sideband & subscriber stream", async () => {
    const svc = createServices(pool, clock, {
      ...readConfig({
        VOICE_PROVIDER: "openai_live",
        OPENAI_LIVE_ENABLED: "true",
        OPENAI_API_KEY: "sk-test-pass5-live-key",
      }),
      RATE_LIMITS: "off",
    });
    const steps: Step[] = [];
    const sc = scripted(steps, "scripted-live-p5");
    const baseGenie = genieService(svc, sc.provider);
    let lastTurnFinished = false;
    const g: ReturnType<typeof genieService> = {
      ...baseGenie,
      async chat(userId, convId, text, emit) {
        lastTurnFinished = false;
        try {
          return await baseGenie.chat(userId, convId, text, emit);
        } finally {
          lastTurnFinished = true;
        }
      },
    };
    const gw = createConversationGateway(g);
    const ws = new FakeSidebandSocket();
    const liveVoice = createOpenAILiveService(svc, gw, {
      fetchFn: async () => ({
        ok: true,
        status: 201,
        json: async () => ({ session: { id: "live_pass5_chan" }, transport: { type: "webrtc", sdp: SAMPLE_SDP_ANSWER } }),
        text: async () => "",
      }),
      wsFactory: async () => ws,
    });
    const app: FastifyInstance = await buildApp(svc, {
      extend: (fa, requireUser) => registerChat(fa, requireUser, g, false, { gateway: gw, liveVoice }),
    });
    await app.ready();

    const other = await pool.connect();
    const origConnect = pool.connect;
    try {
      const token = (await app.inject({ method: "POST", url: "/api/eval/token", payload: { diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 } })).json().token;
      const headers = { authorization: `Bearer ${token}` };
      const uid = await svc.auth.authenticate(token);
      const a = await seedOrder(svc, uid);
      clock.advanceMinutes(0.25);
      const b = await seedOrder(svc, uid);
      const cancelSpy = vi.spyOn(svc.orders, "cancel");

      const sessRes = await app.inject({ method: "POST", url: "/api/voice/live/session", headers, payload: { sdp: SAMPLE_SDP_OFFER } });
      expect(sessRes.statusCode).toBe(201);
      const cid = sessRes.json().conversation_id as string;
      ws.pushServerEvent({ type: "session.started" });
      const subEvents: any[] = [];
      const unsub = await gw.subscribe(uid, cid, (e) => subEvents.push(e));

      const speakAndWait = async (delId: string, delta: string) => {
        ws.pushServerEvent({ type: "session.input_transcript.delta", delta, start_ms: 1000, end_ms: 1400 });
        ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: delId, target: "client" } });
        await waitFor(() => ws.sent.some((e) => e.type === "session.commentary.append" && e.delegation_id === delId));
        const replies = ws.sent.filter((e) => e.type === "session.commentary.append" && e.delegation_id === delId);
        expect(replies).toHaveLength(1);
        return replies[0].content as string;
      };

      // 1. Voice U04: "Cancel order A. Sorry, I meant to track order B." -> tracks B, 0 cancels, 1 truthful commentary!
      steps.push(
        [{ name: "track_order", args: { order_id: b.order_id } }],
        [{ name: "cancel_order", args: { order_id: b.order_id } }],
        "Checking.",
      );
      const rU04 = await speakAndWait("del_u04", `Cancel order ${a.order_id}. Sorry, I meant to track order ${b.order_id}.`);
      expect(cancelSpy).toHaveBeenCalledTimes(0);
      expect(rU04).toContain(b.order_id);
      expect(rU04).not.toMatch(/has been cancelled/i);

      // 2. Voice U02: "Cancel my order, please wait." -> 0 cancels, 1 commentary; followed by spoken "yes" -> still 0 cancels!
      steps.push(
        [{ name: "cancel_order", args: { order_id: a.order_id } }],
        "Checking.",
        [{ name: "cancel_order", args: { order_id: a.order_id } }],
        "Checking.",
      );
      const rU02 = await speakAndWait("del_u02", "Cancel my order, please wait.");
      expect(cancelSpy).toHaveBeenCalledTimes(0);
      expect(rU02).toMatch(/No order was cancelled/i);
      await speakAndWait("del_u02_yes", "yes");
      expect(cancelSpy).toHaveBeenCalledTimes(0);

      // 3. Typed U03 during active live session -> silent (0 new commentary), verified thinking sync with B's status, 0 cancels!
      const commCountBeforeText = ws.sent.filter((e) => e.type === "session.commentary.append").length;
      steps.push(
        [{ name: "track_order", args: { order_id: b.order_id } }],
        [{ name: "cancel_order", args: { order_id: b.order_id } }],
        "Checking.",
      );
      await app.inject({
        method: "POST",
        url: "/api/chat",
        headers,
        payload: { conversation_id: cid, message: `Cancel order ${a.order_id}. Sorry, I meant to track order ${b.order_id}.` },
      });
      expect(ws.sent.filter((e) => e.type === "session.commentary.append")).toHaveLength(commCountBeforeText);
      expect(ws.sent.some((e) => e.type === "session.thinking.append" && String(e.content).includes(b.order_id))).toBe(true);
      expect(cancelSpy).toHaveBeenCalledTimes(0);

      // 4. Voice post-audit U11 barrier -> 0 new commentary, 0 stale subscriber card/tool, durable cancelled, newer lease intact!
      let touched = 0;
      let signal!: () => void;
      let release!: () => void;
      const committed = new Promise<void>((r) => {
        signal = r;
      });
      const resume = new Promise<void>((r) => {
        release = r;
      });
      (pool as any).connect = function (...args: any[]) {
        const res = Reflect.apply(origConnect, this, args) as any;
        if (args.length) return res;
        return res.then((c: any) => {
          let sawAudit = false;
          return new Proxy(c, {
            get(target, key) {
              if (key !== "query") {
                const v = target[key];
                return typeof v === "function" ? v.bind(target) : v;
              }
              return async (...q: any[]) => {
                const ans = await target.query(...q);
                const sql = String(q[0]).toLowerCase().trim();
                if (sql.includes("insert into tool_calls") && q[1]?.[2] === "track_order") sawAudit = true;
                if (sawAudit && sql === "commit" && !touched) {
                  touched++;
                  signal();
                  await resume;
                }
                return ans;
              };
            },
          });
        });
      };

      const subLenBefore = subEvents.length;
      const commLenBefore = ws.sent.filter((e) => e.type === "session.commentary.append").length;
      // Only supply the track_order step — after post-audit lease loss, the provider must NOT be called again (no continuation)!
      steps.push([{ name: "track_order", args: { order_id: b.order_id } }]);
      ws.pushServerEvent({ type: "session.input_transcript.delta", delta: `Track order ${b.order_id}`, start_ms: 5000, end_ms: 5400 });
      ws.pushServerEvent({ type: "session.delegation.created", delegation: { id: "del_u11_live", target: "client" } });
      try {
        await committed;
        await other.query(
          "update conversations set state=jsonb_set(state,'{lease_id}',to_jsonb('newer-live'::text)), busy_until=clock_timestamp()+interval '4 minutes' where id=$1",
          [cid],
        );
        await svc.orders.cancel(uid, b.order_id);
      } finally {
        release();
      }
      await waitFor(() => lastTurnFinished);
      pool.connect = origConnect;

      const newSub = subEvents.slice(subLenBefore);
      expect(touched).toBe(1);
      expect(newSub.some((e) => e.type === "tool" && e.ok && e.result?.status === "placed")).toBe(false);
      expect(newSub.some((e) => e.type === "order" && e.order?.status === "placed")).toBe(false);
      expect(ws.sent.filter((e) => e.type === "session.commentary.append")).toHaveLength(commLenBefore);

      // 5. Release newer-live lock -> Voice U08 ("Cancel my order, please.") cancels remaining single eligible order A once!
      await other.query("update conversations set busy_until=null where id=$1", [cid]);
      steps.push([{ name: "cancel_order", args: { order_id: a.order_id } }], "Done.");
      const rU08 = await speakAndWait("del_u08", "Cancel my order, please.");
      expect(rU08).toContain(a.order_id);
      expect((await pool.query("select status from orders where id=$1", [a.order_id])).rows[0].status).toBe("cancelled");
      expect(sc.wasExhausted()).toBe(false);

      unsub();
      cancelSpy.mockRestore();
    } finally {
      pool.connect = origConnect;
      other.release();
      liveVoice.closeAll();
      await app.close();
    }
  });
});

describe("P1-01 Pass 5 companion: preservation of preview, refusal, explicit checkout approval, allergy & large-order flows", () => {
  it("preserves text preview -> approval, refusal consumption, intervening allergy block, and large-order (>₹2,000) second acknowledgement", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 10000 });
    const svc = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });
    const sc = scripted([
      [{ name: "add_to_cart", args: { dish_id: "D0005", quantity: 8 } }],
      [{ name: "preview_order", args: {} }],
      "Review your summary.",
      "Understood, nothing placed.",
      [{ name: "preview_order", args: {} }],
      "Review your summary.",
    ]);
    const g = genieService(svc, sc.provider);

    // 1. Large-order preview -> first ack -> refusal consumes eligibility
    const p1 = await runTurn(g, u, undefined, "Add 8 and preview");
    expect(p1.preview?.preview?.total).toBeGreaterThan(2000);
    const ack1 = await runTurn(g, u, p1.id, "yes");
    expect(ack1.preview?.big_order_step).toBe(true);
    await runTurn(g, u, p1.id, "No, do not place this order.");
    expect((await pool.query("select id from orders where user_id=$1", [u])).rows).toHaveLength(0);

    // 2. Intervening unresolved allergy blocks checkout even on a fresh preview
    const p2 = await runTurn(g, u, p1.id, "Preview my order again");
    expect(p2.preview?.preview?.total).toBeGreaterThan(2000);
    await runTurn(genieService(svc, scripted(["Please clarify your exact allergens."]).provider), u, undefined, "I have a severe allergy to something");
    const blocked = await runTurn(g, u, p1.id, "yes");
    expect(blocked.order).toBeUndefined();
    expect(blocked.text).toMatch(/exact allergens|clarify/i);
    expect((await pool.query("select id from orders where user_id=$1", [u])).rows).toHaveLength(0);
    expect(sc.wasExhausted()).toBe(false);

    // 3. Clean user completes full two-step large-order (>₹2,000) placement cleanly
    const uOk = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 10000 });
    const scOk = scripted([
      [{ name: "add_to_cart", args: { dish_id: "D0005", quantity: 8 } }],
      [{ name: "preview_order", args: {} }],
      "Review your summary.",
    ]);
    const gOk = genieService(svc, scOk.provider);
    const lp1 = await runTurn(gOk, uOk, undefined, "Add 8 and preview");
    const lp2 = await runTurn(gOk, uOk, lp1.id, "yes");
    expect(lp2.preview?.big_order_step).toBe(true);
    const lp3 = await runTurn(gOk, uOk, lp1.id, "yes");
    expect(lp3.order?.status).toBe("placed");
    expect((await pool.query("select id from orders where user_id=$1", [uOk])).rows).toHaveLength(1);
    expect(scOk.wasExhausted()).toBe(false);
  });
});
