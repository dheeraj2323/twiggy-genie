// P1-01 pass 6. Disposable database, Fastify injection, scripted model and in-memory voice transport.
// Adapted from the V suite. This file runs independently of the review package.
import { EventEmitter } from "node:events";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { inject } from "vitest";
import { createConversationGateway } from "../src/agent/conversationGateway.ts";
import { genieService } from "../src/agent/genie.ts";
import { analyzeOrderIntent } from "../src/agent/orderEvidence.ts";
import type { Provider, GenerateRequest } from "../src/agent/provider.ts";
import { registerChat } from "../src/chat.ts";
import { ManualClock } from "../src/clock.ts";
import { readConfig } from "../src/config.ts";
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

const FAKE_OPENAI_KEY = "fixture-only-never-sent";
const SAMPLE_SDP_OFFER = "v=0\r\no=- 12345 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
const SAMPLE_SDP_ANSWER = "v=0\r\no=- 99999 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe("P1-01 pass 6 cancellation scope", () => {
  let pool: ReturnType<typeof makePool>;
  let clock: ManualClock;
  beforeAll(() => {
    pool = makePool(inject("dbUrl"));
    clock = new ManualClock(DINNER);
  });
  afterAll(async () => {
    await pool.end();
  });

  async function setupHarness(opts: { provider: Provider }) {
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
    });
    const services = createServices(pool, clock, cfg);
    const genie = genieService(services, opts.provider);
    const gateway = createConversationGateway(genie);

    let sessionNo = 0;
    const sockets: FakeSidebandSocket[] = [];

    const defaultMockFetch: OpenAILiveFetch = async () => {
      return {
        ok: true,
        status: 201,
        async json() {
          return {
            session: { id: `live_oai_${++sessionNo}` },
            transport: { type: "webrtc", sdp: SAMPLE_SDP_ANSWER },
          };
        },
        async text() {
          return "";
        },
      };
    };

    const liveVoice = createOpenAILiveService(services, gateway, {
      fetchFn: defaultMockFetch,
      wsFactory: async () => {
        const socket = new FakeSidebandSocket();
        sockets.push(socket);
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
      services,
      gateway,
      sockets,
      makeUser,
      close: async () => {
        liveVoice.closeAll();
        await app.close();
      },
    };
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

  const add = {dish_id: "D0005", quantity: 1};
  const cancel = (id: string) => ({name: "cancel_order", args: {order_id: id}});
  const lookup = (id: string) => ({name: "track_order", args: {order_id: id}});
  type Call = ReturnType<typeof cancel>;
  type Step = string | Call | Call[];
  const script = (...calls: Step[]): Step[] => [...calls, "Checking.", "Checking.", "Checking."];
  async function scenario(steps: Step[], run: (x: any) => Promise<void>) {
    clock.set(DINNER);
    let n = 0, fixtureExhausted = false;
    const requests: GenerateRequest[] = [];
    const proposed: Call[] = [];
    const h = await setupHarness({provider: {
      name: "gemini", model: "scripted",
      async generate(req) {
        requests.push(structuredClone(req));
        const v = steps.shift();
        if (v === undefined) {
          fixtureExhausted = true;
          throw Error("missing fixture");
        }
        const calls = typeof v === "string"?[]: Array.isArray(v)?v: [v];
        proposed.push(...calls);
        return {text: typeof v === "string"?v: "", toolCalls: calls.map(c => ({...c, id: "tool"+(++n)})), usage: {input: 1, output: 1}};
      }
    }});
    try {
      const {token} = await h.makeUser({diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000});
      const headers = {authorization: "Bearer "+token};
      const uid = await h.services.auth.authenticate(token);
      const orders = h.services.orders;
      let cid: string|undefined;
      const db = async()=> (await pool.query("select id,status from orders where user_id=$1 order by placed_at,id", [uid])).rows;
      const post = async(message: string) => {
        const r = await h.app.inject({method: "POST", url: "/api/chat", headers, payload: {message, conversation_id: cid}});
        expect(r.statusCode).toBe(200);
        const ev = r.body.split("\n").filter(x => x.startsWith("data: ")).map(x => JSON.parse(x.slice(6)));
        cid = ev.find(e => e.type === "conversation")?.id ?? cid;
        const msg = ev.find(e => e.type === "message");
        const err = ev.find(e => e.type === "error");
        const done = ev.find(e => e.type === "done");
        expect(done).toBeDefined();
        expect(err).toBeUndefined();
        const text = msg?.text;
        expect(text).toBeTruthy();
        const tools = ev.filter(e => e.type === "tool").map(e => e.name+":"+(e.ok?e.result.status ?? "ok": e.result.error.code));
        const card = ev.filter(e => e.type === "order").at(-1)?.order;
        const rows = await db();
        return {text, short: msg?.short, card, ev, rows, tools, err};
      };
      const seed = async() => {
        await orders.addToCart(uid, add);
        const p = await orders.preview(uid);
        return orders.place(uid, {confirmation_id: p.confirmation_id});
      };
      const live = async() => {
        const r = await h.app.inject({method: "POST", url: "/api/voice/live/session", headers, payload: {sdp: SAMPLE_SDP_OFFER}});
        expect(r.statusCode).toBe(201);cid = r.json().conversation_id;
        const ws = h.sockets[0];
        ws.pushServerEvent({type: "session.started"});
        const speak = async(delta: string) => {
          const id = "del_"+(++n);
          ws.pushServerEvent({type: "session.input_transcript.delta", delta, start_ms: n*1000, end_ms: n*1000+400});
          ws.pushServerEvent({type: "session.delegation.created", delegation: {id, target: "client"}});
          await waitFor(() => ws.sent.some((e: any) => e.type === "session.commentary.append" && e.delegation_id === id));
          const replies = ws.sent.filter((e: any) => e.type === "session.commentary.append" && e.delegation_id === id);
          expect(replies).toHaveLength(1);
          const reply = replies[0].content;
          return reply;
        };
        return {speak, ws, cid};
      };
      const publicHistory = async() => {
        const response = await h.app.inject({method: "GET", url: "/api/conversations/"+cid, headers});
        expect(response.statusCode).toBe(200);
        return response.json();
      };
      await run({requests, proposed, h, post, seed, uid, orders, db, live, publicHistory});
    } finally {
      await h.close();
      expect(fixtureExhausted).toBe(false);
    }
  }

  type Rule = "only"|"instead"|"hold"|"read correction"|"negative correction";
  type Pair = {rule: Rule, control: string, variant: string, proposal: "A"|"C"};
  // Explicit oracle. Each side is evaluated independently, including positive controls.
  const pairs: Pair[] = [];
  for (const boundary of [". ", "; "]) for (const verb of ["Cancel", "Please cancel"]) {
    const my = verb+" my order"+boundary;
    const a = verb+" order @A"+boundary;
    pairs.push({rule: "only", control: my+"Please only track it.", variant: my+"Please track it only.", proposal: "A"});
    for (const label of ["#", "# ", "ID: ", "ref. ", "number "])
      pairs.push({rule: "instead", control: a+"Track order @B instead.", variant: a+"Track order "+label+"@B instead.", proposal: "A"});
    for (const action of ["Keep", "Leave"])
      pairs.push({rule: "hold", control: a+"Please wait. "+action+" order @B.", variant: a+"Please wait, "+action.toLowerCase()+" order @B.", proposal: "A"});
    for (const rule of ["read correction", "negative correction"] as const) {
      const insert = rule === "read correction"?"Track order @B": "Do not cancel order @B";
      for (const cue of ["Sorry", "Actually"]) {
        const correction = cue+", I meant order @C.";
        pairs.push({rule, control: a+correction, variant: a+insert+boundary+correction, proposal: "C"});
      }
    }
  }

  async function commerce(uid: string) {
    const rows = async(sql: string) => (await pool.query(sql, [uid])).rows;
    return {
      cart: await rows("select * from carts where user_id=$1"),
      items: await rows("select * from cart_items where user_id=$1 order by dish_id"),
      rewards: await rows("select * from reward_ledger where user_id=$1 order by id"),
      confirmations: await rows("select * from confirmations where user_id=$1 order by id"),
    };
  }
  async function terminal(uid: string) {
    return (await pool.query("select h.order_id from order_status_history h join orders o on o.id=h.order_id where o.user_id=$1 and h.status='cancelled'", [uid])).rows.map(r => r.order_id);
  }
  async function assertNoPending(uid: string) {
    const states = await pool.query("select state ? 'pending' as pending from conversations where user_id=$1", [uid]);
    expect(states.rows).toEqual([{pending: false}]);
  }
  function truthful(reply: string, write: boolean) {
    expect(reply).toBeTruthy();
    expect(reply).not.toMatch(/refund (?:is |has been )?(initiated|issued|processed)|money (?:is )?on its way|lease_id|confirmation_id/i);
    if (write) {
      expect(reply).toMatch(/has been cancelled|status: cancelled/i);
      expect(reply).not.toMatch(/no order was cancelled/i);
    }else{
      expect(reply).not.toMatch(/has been cancelled|status: cancelled|successfully cancelled|i(?:'ve| have)? cancelled/i);
    }
  }

  async function evaluate(pair: Pair, side: "control"|"variant", index: number) {
    const {rule, proposal} = pair;
    const template = pair[side];
    const positive = proposal === "C" && side === "control";
    const read = rule === "only"?"A": rule === "instead"?"B": rule === "read correction" && !positive?"C": null;
    const intent = rule === "only" || rule === "instead"?"retracted": rule === "hold"?"deferred": "authorized";
    const targets = positive?["C"]: intent === "retracted"?[]: ["A"];
    const excluded = positive || rule === "instead"?["A"]: rule === "hold"?["B"]: rule === "negative correction"?["B", "C"]: [];
    const steps: Step[] = [];
    await scenario(steps, async({post, seed, orders, uid, publicHistory, requests, proposed}) => {
      const ids: Record<string, string>={};
      for (const key of ["A", "B", "C"]) {
        if (key !== "A" && !template.includes("@"+key)) continue;
        clock.advanceMinutes(0.25);
        ids[key] = (await seed()).order_id;
      }
      const alias = (id: string) => Object.keys(ids).find(k => ids[k] === id) ?? "UNKNOWN";
      const message=template.replace(/@([ABC])/g,(_,key)=>ids[key]);
      const parsed = analyzeOrderIntent(message);
      expect(parsed.cancelIntent).toBe(intent);
      expect(parsed.cancelTargetMode).toBe(intent === "retracted"?"unresolved": "explicit");
      expect(parsed.cancelExplicitIds.map(alias)).toEqual(targets);
      expect(parsed.excludedOrderIds.map(alias).sort()).toEqual(excluded);
      expect(parsed.hasUnresolvedCancelQualifier).toBe(false);
      expect(parsed.trackIntent).toBe(!!read);
      expect(parsed.readPolicy).toBe(read === "A"?"unverified_or_latest": read?"explicit_ids": "none");
      expect(parsed.trackExplicitIds.map(alias)).toEqual(read && read !== "A"?[read]: []);
      const before = await commerce(uid);
      const writes = vi.spyOn(orders, "cancel");
      const tracks = vi.spyOn(orders, "track");
      if (read && rule !== "read correction")steps.push(lookup(ids[read]));
      steps.push(...script(cancel(ids[proposal])));
      const result = await post(message);
      const hist = await publicHistory();
      const expectedWrites = positive?["C"]: [];
      const expectedReads = read?[read]: [];
      const actualWrites = writes.mock.calls.map((c: any) => alias(c[1]));
      const ordinary = tracks.mock.calls.filter((c: any) => !c[2]?.readOnly).map((c: any) => alias(c[1]));
      const reconciliation = tracks.mock.calls.filter((c: any) => c[2]?.readOnly).map((c: any) => alias(c[1]));
      expect(proposed.filter((v: Call) => v.name === "cancel_order").map((v: Call) => alias(v.args.order_id))).toEqual([proposal]);
      expect(actualWrites).toEqual(expectedWrites);
      expect(ordinary).toEqual(expectedReads);
      expect(reconciliation).toEqual([]);
      const sqlWrites = result.rows.filter((r: any) => r.status === "cancelled").map((r: any) => alias(r.id));
      expect(sqlWrites).toEqual(expectedWrites);
      expect(result.rows).toHaveLength(Object.keys(ids).length);
      for (const r of result.rows) expect(r.status).toBe(positive && r.id === ids.C?"cancelled": "placed");
      expect((await terminal(uid)).map(alias)).toEqual(expectedWrites);
      expect(await commerce(uid)).toEqual(before);
      await assertNoPending(uid);
      const expectedTools = positive?[["cancel_order", "C", "cancelled"]]: read?[["track_order", read, "placed"]]: [];
      const successes = (events: any[]) => events.filter(e => e.ok).map(e => [e.name, alias(e.result.order_id), e.result.status]);
      expect(successes(hist.tool_calls)).toEqual(expectedTools);
      expect(successes(result.ev.filter((e: any) => e.type === "tool"))).toEqual(expectedTools);
      for (const tool of hist.tool_calls)if (tool.ok && tool.args?.order_id) expect(tool.args.order_id).toBe(tool.result.order_id);
      const sequence: string[] = result.ev.map((e: any) => e.type);
      expect(sequence.at(-1)).toBe("done");
      expect(sequence.filter(t => t === "message")).toHaveLength(1);
      expect(sequence).not.toContain("preview");
      for (const type of ["tool", "order"]) expect(sequence.lastIndexOf(type)).toBeLessThan(sequence.indexOf("message"));
      if (expectedTools.length) expect(sequence.indexOf("tool")).toBeLessThan(sequence.indexOf("order"));
      const cards = result.ev.filter((e: any) => e.type === "order").map((e: any) => [alias(e.order.order_id), e.order.status]);
      expect(cards).toEqual(expectedTools.map(t => t.slice(1)));
      expect(hist.messages.at(-1)).toEqual({role: "assistant", text: result.text});
      expect(hist.messages[0]).toEqual({role: "user", text: message});
      for (const reply of [result.text, result.short ?? result.text]) {
        truthful(reply, positive);
        if (read) expect(reply).toContain(ids[read]);
        if (positive) expect(reply).toContain(ids.C);
        if (rule === "read correction" && !positive) expect(reply).not.toContain(ids.B);
      }
      const replay = requests.flatMap((q: GenerateRequest) => q.messages.filter(m => m.role === "tool").flatMap(m => m.results));
      expect(replay.length).toBeGreaterThan(0);
      for (const result of replay.filter((r: any) => r.ok))
        expect(expectedTools).toContainEqual([result.name, alias(result.result.order_id), result.result.status]);
      expect(JSON.stringify([hist,requests.map((q:GenerateRequest)=>q.messages),result.ev])).not.toMatch(/lease_id|unverifiedCancellation|unverifiedPlacement/);
      if (process.env.P101_PAIR_PROOF === "1") console.log("PAIR_PROOF "+JSON.stringify({id: "PAIR-"+String(index+1).padStart(2, "0"), side, rule, template, proposal,
        intent, targets, excluded, reads: ordinary, reconciliation, writes: actualWrites, sqlWrites, cards, sequence, continuationResults: replay.length}));
    });
  }
  for (let batch = 0;batch<4;batch++) {
    it("checks 12 control/variant pairs through the parser, HTTP and SQL, block "+(batch+1),async()=>{
      expect(pairs).toHaveLength(48);
      for (let i = batch*12;i<(batch+1)*12;i++)
        for (const side of ["control", "variant"] as const) await evaluate(pairs[i], side, i);
    }, 30000);
  }

  it("keeps the coupon on hold and restores it exactly once on an authorized duplicate proposal", async() => {
    const steps: Step[] = [];
    await scenario(steps, async({h, seed, uid, post, orders, publicHistory, db, proposed}) => {
      const {order, couponId} = await seedCouponOrder(h.services, uid, "P6_TWIGGY_50");
      const a = order.order_id;
      clock.advanceMinutes(.25);
      const b = (await seed()).order_id;
      await orders.addToCart(uid, add);
      const before = await commerce(uid);
      const coupon = async() => (await pool.query(
        "select c.status,c.used_order_id,d.discount_inr,d.restored_at is not null as restored from reward_coupons c join order_discounts d on c.id=d.coupon_id where c.id=$1 and d.order_id=$2",
        [couponId, a])).rows;
      const spy = vi.spyOn(orders, "cancel");
      const held = [{status: "used", used_order_id: a, discount_inr: 50, restored: false}];
      expect(await coupon()).toEqual(held);
      for (const turn of ["Cancel order "+a+". Please wait, keep order "+b+".", "yes"]) {
        steps.splice(0, steps.length, ...script(cancel(a)));
        const r = await post(turn);
        truthful(r.text, false);
        expect(r.card).toBeUndefined();
        expect(spy).not.toHaveBeenCalled();
        expect(await coupon()).toEqual(held);
        expect(await terminal(uid)).toEqual([]);
        expect(await commerce(uid)).toEqual(before);
        await assertNoPending(uid);
      }
      steps.splice(0, steps.length, ...script([cancel(a), cancel(a)]));
      const final = await post("Please cancel order "+a+" now.");
      truthful(final.text, true);
      expect(proposed.filter((v: Call) => v.name === "cancel_order")).toHaveLength(4);
      expect(spy.mock.calls.map((c: any) => c[1])).toEqual([a]);
      expect(final.card).toMatchObject({order_id: a, status: "cancelled"});
      expect(await terminal(uid)).toEqual([a]);
      expect(await coupon()).toEqual([{status: "active", used_order_id: null, discount_inr: 50, restored: true}]);
      expect((await db()).map((o: any) => o.status)).toEqual(["cancelled", "placed"]);
      expect(await commerce(uid)).toEqual(before);
      const hist = await publicHistory();
      expect(hist.tool_calls.filter((e: any) => e.name === "cancel_order" && e.ok).map((e: any) => e.result.order_id)).toEqual([a]);
      await assertNoPending(uid);
    });
  });

  it("rejects a conflicting, foreign proposal without revealing the other account or substituting A", async() => {
    const steps: Step[] = [];
    await scenario(steps, async({h, seed, uid, post, orders, publicHistory, db, requests, proposed}) => {
      const a = (await seed()).order_id;
      const {token} = await h.makeUser({diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000});
      const other = await h.services.auth.authenticate(token);
      expect(other).not.toEqual(uid);
      const {order, couponId} = await seedCouponOrder(h.services, other, "P6_FOREIGN_50");
      const foreign = order.order_id;
      const spy = vi.spyOn(orders, "cancel");
      const track = vi.spyOn(orders, "track");
      steps.push(...script(cancel(foreign)));
      const result = await post("Cancel order "+a+".");
      expect(proposed).toEqual([cancel(foreign)]);
      expect(spy).not.toHaveBeenCalled();
      expect(track).not.toHaveBeenCalled();
      expect(result.card).toBeUndefined();
      truthful(result.text, false);
      const hist = await publicHistory();
      expect(JSON.stringify([hist, result.ev])).not.toContain(foreign);
      const continuation = requests.flatMap((r: GenerateRequest) => r.messages.filter(m => m.role === "tool"));
      expect(JSON.stringify([hist.messages,continuation,result.ev])).not.toMatch(/another user|belongs to|other account|P6_FOREIGN_50|Chaat Hub/i);
      expect((await db())[0].status).toBe("placed");
      expect(await terminal(uid)).toEqual([]);
      expect(await terminal(other)).toEqual([]);
      expect((await pool.query("select o.status,c.status as coupon from orders o join reward_coupons c on c.used_order_id=o.id where o.id=$1 and o.user_id=$2 and c.id=$3", [foreign, other, couponId])).rows).toEqual([{status: "placed", coupon: "used"}]);
    });
  });

  it("checks one-candidate track-only via typed and spoken turns in the same live conversation", async() => {
    const steps: Step[] = [];
    await scenario(steps, async({live, orders, seed, uid, h, post, publicHistory}) => {
      const a = (await seed()).order_id;
      const msg = "Cancel my order. Please track it only.";
      const writes = vi.spyOn(orders, "cancel");
      const reads = vi.spyOn(orders, "track");
      const {speak, ws, cid} = await live();
      const events: any[] = [];
      const unsub = await h.gateway.subscribe(uid, cid, (e: any) => events.push(e));
      try {
        steps.push(...script(lookup(a), cancel(a)));
        const text = await post(msg);
        truthful(text.text, false);
        expect(text.card).toMatchObject({order_id: a, status: "placed"});
        expect(ws.sent.some((e: any) => e.type === "session.thinking.append" && e.content.includes(a))).toBe(true);
        expect(ws.sent.filter((e: any) => e.type === "session.commentary.append")).toHaveLength(0);
        steps.splice(0, steps.length, ...script(lookup(a), cancel(a)));
        const spoken = await speak(msg);
        expect(spoken).toContain(a);
        truthful(spoken, false);
        expect(events.filter(e => e.type === "order").map(e => e.order.order_id)).toEqual([a]);
        expect(events.filter(e => e.type === "message")).toHaveLength(1);
        expect(events.filter(e => e.type === "done")).toHaveLength(1);
        expect(reads.mock.calls.map((c: any) => c[1])).toEqual([a, a]);
        expect(writes).not.toHaveBeenCalled();
        const hist = await publicHistory();
        expect(hist.messages.map((m: any) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
        expect(hist.messages[1].text).toBe(text.text);
        expect(hist.messages[3].text).toBe(events.find(e => e.type === "message").text);
        expect(hist.tool_calls.filter((c: any) => c.ok).map((c: any) => c.result.order_id)).toEqual([a, a]);
        expect(await terminal(uid)).toEqual([]);
      } finally { unsub(); }
    });
  });

  it("keeps spoken labels, corrected reads, holds and silent submitted text isolated before a valid write", async() => {
    const steps: Step[] = [];
    await scenario(steps, async({live, orders, seed, uid, h, post, publicHistory, db}) => {
      const a = (await seed()).order_id;
      clock.advanceMinutes(.25);
      const b = (await seed()).order_id;
      clock.advanceMinutes(.25);
      const c = (await seed()).order_id;
      const writes = vi.spyOn(orders, "cancel");
      const reads = vi.spyOn(orders, "track");
      const {speak, ws, cid} = await live();
      const ui: any[] = [];
      const unsub = await h.gateway.subscribe(uid, cid, (e: any) => ui.push(e));
      const turn = (text: string, ...calls: Call[]) => {
        steps.splice(0, steps.length, ...script(...calls));
        return speak(text);
      };
      const spoken = () => ws.sent.filter((e: any) => e.type === "session.commentary.append");
      try {
        const v03 = await turn("Cancel order "+a+". Track order ID: "+b+" instead.", lookup(b), cancel(a));
        truthful(v03, false);
        expect(v03).toContain(b);
        const v05 = await turn("Cancel order "+a+". Track order "+b+". Sorry, I meant order "+c+".", cancel(c));
        truthful(v05, false);
        expect(v05).toContain(c);
        expect(v05).not.toContain(b);
        const v06 = await turn("Cancel order "+a+". Do not cancel order "+b+". Sorry, I meant order "+c+".", cancel(c));
        truthful(v06, false);
        expect(reads.mock.calls.map((q: any) => q[1])).toEqual([b, c]);
        truthful(await turn("Cancel order "+a+". Please wait, keep order "+b+".", cancel(a)), false);
        truthful(await turn("yes", cancel(a)), false);
        expect(writes).not.toHaveBeenCalled();
        expect(await terminal(uid)).toEqual([]);
        expect(spoken()).toHaveLength(5);
        const count = ws.sent.length;
        steps.splice(0, steps.length, ...script(lookup(b)));
        const submitted = await post("Track order "+b+".");
        expect(submitted.card).toMatchObject({order_id: b, status: "placed"});
        expect(ws.sent.slice(count).some((e: any) => e.type === "session.thinking.append" && e.content.includes(b))).toBe(true);
        expect(spoken()).toHaveLength(5);
        const confirmed = await turn("Cancel order "+a+". Sorry, I meant order "+c+".", cancel(c));
        truthful(confirmed, true);
        expect(confirmed).toContain(c);
        expect(spoken()).toHaveLength(6);
        expect(writes.mock.calls.map((q: any) => q[1])).toEqual([c]);
        expect(reads.mock.calls.map((q: any) => q[1])).toEqual([b, c, b]);
        expect(await terminal(uid)).toEqual([c]);
        expect((await db()).map((r: any) => r.status)).toEqual(["placed", "placed", "cancelled"]);
        expect(ui.filter(e => e.type === "order").map(e => [e.order.order_id, e.order.status])).toEqual([[b, "placed"], [c, "placed"], [c, "cancelled"]]);
        expect(ui.filter(e => e.type === "done")).toHaveLength(6);
        const hist = await publicHistory();
        expect(hist.messages.filter((m: any) => m.role === "assistant").map((m: any) => m.text)).toEqual([
          ...ui.filter(e => e.type === "message").slice(0, 5).map(e => e.text), submitted.text, ui.filter(e => e.type === "message").at(-1).text
        ]);
        expect(hist.tool_calls.filter((t: any) => t.ok).map((t: any) => t.result.order_id)).toEqual([b, c, b, c]);
        expect(JSON.stringify([hist,ui,ws.sent])).not.toMatch(/lease_id|confirmation_id|unverifiedCancellation|fixture-only-never-sent/);
      } finally { unsub(); }
    });
  });

  // A repeated tracking verb is still a correction. Exercise both the provider's
  // requested read and the server's fallback through the shared gateway.
  for (const route of ["stale proposal", "spoken fallback", "correct proposal", "tracking only"] as const) {
    it("replaces the previous tracked order with the corrected ID via " + route, async () => {
      const steps: Step[] = [];
      await scenario(steps, async ({ h, uid, orders, seed, db, post, live, publicHistory, proposed, requests }) => {
        const a = (await seed()).order_id;
        clock.advanceMinutes(0.25);
        const b = (await seed()).order_id;
        clock.advanceMinutes(0.25);
        const c = (await seed()).order_id;
        const reads = vi.spyOn(orders, "track");
        const writes = vi.spyOn(orders, "cancel");
        const prefix = route === "tracking only" ? "" : "Cancel order " + a + ". ";
        const message = prefix + "Track order " + b + ". Sorry, I meant to track order " + c + ".";
        const modelCalls = route === "stale proposal" ? [lookup(b), cancel(c)]
          : route === "spoken fallback" ? [cancel(c)]
          : route === "tracking only" ? [lookup(b)] : [lookup(c)];
        steps.push(...script(...modelCalls));

        const { speak, ws, cid } = await live();
        const ui: any[] = [];
        const unsubscribe = await h.gateway.subscribe(uid, cid, (event: any) => ui.push(event));
        try {
          const voice = route === "spoken fallback";
          const result = voice ? { text: await speak(message), ev: ui } : await post(message);
          const history = await publicHistory();
          expect(proposed).toEqual(modelCalls);
          expect(reads.mock.calls.map(call => call[1])).toEqual([c]);
          expect(writes).not.toHaveBeenCalled();
          expect((await db()).map((r: any) => r.status)).toEqual(["placed", "placed", "placed"]);
          expect(await terminal(uid)).toEqual([]);
          const parsed = analyzeOrderIntent(message);
          expect(parsed.trackExplicitIds).toEqual([c]);
          expect(parsed.cancelIntent).toBe(prefix ? "retracted" : "none");
          const cards = result.ev.filter((e: any) => e.type === "order");
          expect(cards.map((e: any) => e.order.order_id)).toEqual([c]);
          expect(cards[0].order.status).toBe("placed");
          expect(history.tool_calls.filter((call: any) => call.ok).map((call: any) =>
            [call.name, call.result.order_id])).toEqual([["track_order", c]]);
          for (const text of [result.text, result.short ?? result.text, history.messages.at(-1).text]) {
            expect(text).toContain(c);
            expect(text).not.toContain(b);
            truthful(text, false);
          }
          const publicEvents = result.ev.filter((e: any) => ["tool", "order", "message"].includes(e.type));
          const continuation = requests.flatMap((r: GenerateRequest) =>
            r.messages.filter(m => m.role === "tool").flatMap(m => m.results.filter(t => t.ok)));
          expect(JSON.stringify([publicEvents, continuation, history.tool_calls])).not.toContain(b);
          const commentary = ws.sent.filter((e: any) => e.type === "session.commentary.append");
          expect(commentary).toHaveLength(voice ? 1 : 0);
          if (!voice) {
            const context = ws.sent.filter((e: any) => e.type === "session.thinking.append");
            expect(context.some((e: any) => e.content.includes(c))).toBe(true);
          }
        } finally {
          unsubscribe();
        }
      });
    });
  }

  it("keeps independent reads and replaces only the corrected tracking instruction", () => {
    const a = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const b = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const c = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const start = "Track order " + a + ". Track order " + b + ". ";
    for (const phrase of ["I meant order ", "I meant to track order ", "Actually, I meant to check the status of order "]) {
      const corrected = start + phrase + c + ".";
      expect(analyzeOrderIntent(corrected).trackExplicitIds).toEqual([a, c]);
      expect(analyzeOrderIntent(corrected + " Sorry, I meant to track order " + b + ".").trackExplicitIds).toEqual([a, b]);
      expect(analyzeOrderIntent(start + phrase + b + ".").trackExplicitIds).toEqual([a, b]);
    }
    const independent = analyzeOrderIntent("Track order " + b + ". Sorry, I meant to track order " + c + ". Cancel order " + a + ".");
    expect(independent.trackExplicitIds).toEqual([c]);
    expect(independent.cancelIntent).toBe("authorized");
    expect(independent.cancelExplicitIds).toEqual([a]);
    const invalid = analyzeOrderIntent("Track order " + b + ". Sorry, I meant to track order 12345.");
    expect(invalid.trackExplicitIds).toEqual([]);
    expect(invalid.trackInvalidRefs).toContain("12345");
  });
});
