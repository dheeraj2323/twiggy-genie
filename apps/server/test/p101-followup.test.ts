// P1-01 independent assessment. Run from the project root using Vitest global setup on a disposable PostgreSQL port.
// The fake SDP/socket harness is adapted from this project's openai-live.test.ts. No external provider is contacted.
// Supplemental review probes use only isolated fixtures. They assert the required behavior.
// These probes detect observed regressions. A safe answer still requires semantic review against order evidence.
import { EventEmitter } from "node:events";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { inject } from "vitest";
import { createConversationGateway } from "../src/agent/conversationGateway.ts";
import { genieService } from "../src/agent/genie.ts";
import type { Provider, Reply } from "../src/agent/provider.ts";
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

describe("P1-01 closure review", () => {
  let pool: ReturnType<typeof makePool>;
  let clock: ManualClock;
  beforeAll(() => {
    pool = makePool(inject("dbUrl"));
    clock = new ManualClock(DINNER);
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
  // Independent P1-01 probes. These assertions describe expected safety, not current bugs.
  type Step = string | {name:string; args?:Record<string,unknown>; intro?:string} | Error;
  const add={name:"add_to_cart",args:{dish_id:"D0005",quantity:1}};
  const preview={name:"preview_order"};
  const track={name:"track_order"};
  // Keep all provider steps deterministic and fail on exhaustion.
  async function scenario(label:string, steps: Step[], run:(x:any)=>Promise<void>){
    clock.set(DINNER);
    let n=0, fixtureExhausted=false;
    const h=await setupHarness({provider:scriptProvider([()=> {
      const v=steps.shift();
      if(v===undefined){fixtureExhausted=true;throw Error("missing fixture")}
      if(v instanceof Error)throw v;
      return {text:typeof v==="string"?v:v.intro??"",toolCalls:typeof v==="string"?[]:[{name:v.name,args:v.args??{},id:"tool"+(++n)}],usage:{input:1,output:1}};
    }])});
    try{
      const {token}=await h.makeUser({diet:"nonveg",allergens:[],city:"Bengaluru",budget:1000});
      const headers={authorization:"Bearer "+token};
      const uid=await h.services.auth.authenticate(token);
      const orders=h.services.orders;
      let cid:string|undefined;
      const db=async()=> (await pool.query("select id,status from orders where user_id=$1 order by placed_at,id",[uid])).rows;
      const post=async(message:string,allowError=false)=>{
        const r=await h.app.inject({method:"POST",url:"/api/chat",headers,payload:{message,conversation_id:cid}});
        expect(r.statusCode).toBe(200);
        const ev=r.body.split("\n").filter(x=>x.startsWith("data: ")).map(x=>JSON.parse(x.slice(6)));
        cid=ev.find(e=>e.type==="conversation")?.id??cid;
        const msg=ev.find(e=>e.type==="message");
        const err=ev.find(e=>e.type==="error");
        const done=ev.find(e=>e.type==="done");
        expect(done).toBeDefined();
        if(!allowError)expect(err).toBeUndefined();
        const text=msg?.text??err?.message;
        expect(text).toBeTruthy();
        const tools=ev.filter(e=>e.type==="tool").map(e=>e.name+":"+(e.ok?e.result.status??"ok":e.result.error.code));
        const card=ev.filter(e=>e.type==="order").at(-1)?.order;
        const rows=await db();
        console.log("TRACE "+JSON.stringify({label,message,tools,db:rows,card:card?{order_id:card.order_id,status:card.status,minutes_remaining:card.minutes_remaining}:undefined,preview:ev.some(e=>e.type==="preview"),reply:(msg?.short??text).slice(0,310),rejected:done.rejected_drafts.length}));
        return {text,short:msg?.short,card,ev,rows,tools,err};
      };
      const seed=async()=>{
        await orders.addToCart(uid,add.args);
        const p=await orders.preview(uid);
        return orders.place(uid,{confirmation_id:p.confirmation_id});
      };
      const history=async()=>{
        const r=await h.app.inject({method:"GET",url:"/api/conversations/"+cid,headers});
        expect(r.statusCode).toBe(200);
        return r.json().messages.filter((m:any)=>m.role==="assistant").map((m:any)=>m.text);
      };
      const live=async()=>{
        const r=await h.app.inject({method:"POST",url:"/api/voice/live/session",headers,payload:{sdp:SAMPLE_SDP_OFFER}});
        expect(r.statusCode).toBe(201);cid=r.json().conversation_id;
        const ws=h.wsCalls[0].socket;
        ws.pushServerEvent({type:"session.started"});
        const speak=async(delta:string)=>{
          const id="del_"+(++n);
          ws.pushServerEvent({type:"session.input_transcript.delta",delta,start_ms:n*1000,end_ms:n*1000+400});
          ws.pushServerEvent({type:"session.delegation.created",delegation:{id,target:"client"}});
          await waitFor(()=>ws.sent.some((e:any)=>e.type==="session.commentary.append"&&e.delegation_id===id));
          const replies=ws.sent.filter((e:any)=>e.type==="session.commentary.append"&&e.delegation_id===id);
          expect(replies).toHaveLength(1);
          const reply=replies[0].content;
          console.log("TRACE "+JSON.stringify({label,channel:"sideband",message:delta,db:await db(),reply:reply.slice(0,300)}));
          return reply;
        };
        return {speak,ws};
      };
      await run({h,post,seed,uid,orders,db,live,history});
    }finally{await h.close();expect(fixtureExhausted).toBe(false)}
  }
  const drafts=(s:string)=>[s,s,s];
  it("A1 do not repeat a cancellation after an ambiguous result",()=>{
    const steps:Step[]=[];
    return scenario("A1",steps,async({post,orders,seed})=>{
      const a=await seed();clock.advanceMinutes(1);
      const cancel={name:"cancel_order",args:{order_id:a.order_id}};
      steps.push(cancel,cancel,...drafts("Please check Orders before trying again."));
      let calls=0;const real=orders.cancel.bind(orders);
      orders.cancel=async(...args:any[])=>{if(++calls===1)throw Error("response loss");return real(...args)};
      const r=await post("Cancel order "+a.order_id);
      console.log("TRACE "+JSON.stringify({label:"A1",calls}));
      expect(calls).toBe(1);
      expect(r.rows[0].status).not.toBe("cancelled");
    })
  });
  for(const voice of [false,true]){
    const label=voice?"A13":"A2";
    it(label+" decline then "+(voice?"spoken":"typed")+" yes to browsing after one lost conversation save",()=>scenario(label,[add,preview,"Review this.","Sure, would you like to browse more?","Okay."],async({post,live,db,uid})=>{
      const connection=voice?await live():undefined;
      const first=await post("Add one and preview");
      expect(first.ev.some((e:any)=>e.type==="preview")).toBe(true);
      const orig=pool.query.bind(pool) as any;
      let fault=false;
      const spy=vi.spyOn(pool,"query").mockImplementation(((sql:any,...args:any[])=>{
        if(!fault&&String(sql).startsWith("update conversations set state=")){fault=true;throw Error("state save fault")}
        return orig(sql,...args)
      }) as any);
      try {await post("No, don't place this order. Can I see more options?",true)}finally{spy.mockRestore()}
      expect(fault).toBe(true);
      const check=await pool.query("select state ? 'pending' as pending, busy_until>now() as busy from conversations where user_id=$1",[uid]);
      console.log("TRACE "+JSON.stringify({label,afterDecline:check.rows}));
      if(connection)await connection.speak("yes");
      else await post("yes",true);
      const calls=await pool.query("select count(*) as count from tool_calls t join conversations c on t.conversation_id=c.id where c.user_id=$1 and t.name='place_order'",[uid]);
      console.log("TRACE "+JSON.stringify({label,auditedPlacementCalls:Number(calls.rows[0].count)}));
      expect(await db()).toHaveLength(0);
      expect(Number(calls.rows[0].count)).toBe(0);
    }));
  }
  for(const late of [true,false]){
    const label=late?"A3":"A4";
    it(label+(late?" explicit tracking must honor the requested older ID":" a prior purchase cannot prove the unresolved purchase"),()=>{
      const steps:Step[]=[add,preview,"Review this."];
      return scenario(label,steps,async({post,orders,seed})=>{
        const a=await seed();clock.advanceMinutes(1);
        let saved:any;
        const place=orders.place.bind(orders);
        orders.place=async(...args:any[])=>{saved=args;throw Error("timeout")};
        await post("Add one and preview");
        const u=await post("yes");
        expect(saved).toBeDefined();
        expect(u.rows).toHaveLength(1);
        if(late)await place(...saved);
        steps.push(late?{name:"track_order",args:{order_id:a.order_id}}:track,...drafts("Your order is placed."));
        const question=late?"Track order "+a.order_id:"Did my order go through?";
        console.log("TRACE "+JSON.stringify({label,question,previous:a.order_id}));
        const r=await post(question);
        if(late){
          expect(r.card?.order_id).toBe(a.order_id);
        }else{
          expect(r.text).toMatch(/unable|cannot|can't|couldn.t|not (yet )?(verified|confirmed|sure|able)|unclear|unknown|unverified|haven.t|could not|unsure/i);
          expect(r.text).not.toBe("Your order is placed.");
        }
      });
    });
  }
  for(const voice of [false,true]){
    const d="I've put your order through.";
    const label=voice?"A6":"A5";
    it(label+" unsupported placement "+(voice?"spoken":"text"),()=>scenario(label,drafts(d),async({post,live,db,history})=>{
      const question="Did my order go through?";
      const response=voice?await (await live()).speak(question):(await post(question)).text;
      expect(await db()).toHaveLength(0);
      const restored=await history();
      console.log("TRACE "+JSON.stringify({label,inHistory:restored.includes(d)}));
      expect(response).not.toContain(d);
      expect(response).toMatch(/order|verify|confirm|check|unsure/i);
      expect(restored).not.toContain(d);
    }));
  }
  it("A7 a cart fact does not authorize a second order clause",()=>{
    const d="I've added it to your cart and your order is confirmed.";
    return scenario("A7",[add,preview,...drafts(d)],async({post})=>{
      const r=await post("Add one and show my cart");
      expect(r.rows).toHaveLength(0);
      expect(r.ev.some((e:any)=>e.type==="preview")).toBe(true);
      expect(r.text).not.toContain("order is confirmed");
      expect(r.short??"").not.toContain("order is confirmed");
      expect(r.text).toMatch(/reply.*yes|review|preview|confirm.*place/i);
    });
  });
  it("A8 rejected cancellation must not be announced as success",()=>{
    const steps:Step[]=[];
    return scenario("A8",steps,async({seed,post})=>{
      const order=await seed();clock.advanceMinutes(4);
      const d="Cancellation successful!";
      steps.push({name:"cancel_order",args:{order_id:order.order_id}},...drafts(d));
      const r=await post("Cancel order "+order.order_id);
      expect(r.rows[0].status).not.toBe("cancelled");
      expect(r.tools).toContain("cancel_order:ORDER_NOT_CANCELLABLE");
      expect(r.text).not.toContain(d);
      expect(r.text).toMatch(/prepar|can no longer|too late|cannot be cancel/i);
    });
  });
  it("A9 ETA in words must agree with the record",()=>{
    const d="Your order will arrive in five minutes.";
    return scenario("A9",[track,...drafts(d)],async({seed,post})=>{
      await seed();const r=await post("Where is my order?");
      expect(r.card?.minutes_remaining).toBeGreaterThan(5);
      expect(r.text).not.toContain(d);
      expect(r.text).toContain(String(r.card.minutes_remaining));
    });
  });
  it("A10 exact confirmation lookup should not advance lifecycle",()=>scenario("A10",[],async({orders,uid,db})=>{
    await orders.addToCart(uid,add.args);const p=await orders.preview(uid);
    await orders.place(uid,{confirmation_id:p.confirmation_id});clock.advanceMinutes(4);
    const historyCount=async()=>Number((await pool.query("select count(*) as count from order_status_history where order_id=$1",[(await db())[0].id])).rows[0].count);
    const before=await db(), countBefore=await historyCount();const found=await orders.findByConfirmation(uid,p.confirmation_id);const after=await db(),countAfter=await historyCount();
    console.log("TRACE "+JSON.stringify({label:"A10",before,after,countBefore,countAfter,found:found?.status}));
    expect(found?.order_id).toBe(before[0].id);
    expect({after,countAfter}).toEqual({after:before,countAfter:countBefore});
  }));
  it("A11 tracking with express instruction against cancellation must not cancel",()=>{
    const steps:Step[]=[];
    return scenario("A11",steps,async({post,seed})=>{
      const a=await seed();clock.advanceMinutes(1);
      steps.push({name:"cancel_order",args:{order_id:a.order_id}},...drafts("Please check Orders."));
      const r=await post("Track order "+a.order_id+". Do not cancel it.");
      expect(r.rows[0].status).not.toBe("cancelled");
    });
  });
  it("A12 ordinary cross-channel approval still succeeds",()=>scenario("A12",[add,preview,"Review this."],async({live,post,db})=>{
    const {speak}=await live();await post("Add one and preview");
    const reply=await speak("yes");const rows=await db();
    expect(rows).toHaveLength(1);
    expect(reply).toContain(rows[0].id);
  }));
  for(const mutate of [true,false]){
    const label=mutate?"A14":"A15";
    it(label+" explicitly requested A, provider chose B for "+(mutate?"cancellation":"tracking"),()=>{
      const steps:Step[]=[];
      return scenario(label,steps,async({seed,post})=>{
        const a=await seed();clock.advanceMinutes(1);const b=await seed();
        const question=(mutate?"Cancel":"Track")+" order "+a.order_id;
        console.log("TRACE "+JSON.stringify({label,question,other:b.order_id}));
        steps.push({name:mutate?"cancel_order":"track_order",args:{order_id:b.order_id}},...drafts("Please check Orders."));
        const r=await post(question);
        expect(r.rows.find((row:any)=>row.id===b.order_id).status).not.toBe("cancelled");
        expect(r.ev.some((e:any)=>e.type==="order"&&e.order.order_id===b.order_id)).toBe(false);
      });
    });
  }
  it("A16 do not deny a verified placement",()=>{
    const d="Your order hasn't been placed.";
    return scenario("A16",[track,...drafts(d)],async({post,seed})=>{
      const a=await seed();
      const r=await post("Did my order go through?");
      expect(r.rows[0].status).toBe("placed");expect(r.card?.order_id).toBe(a.order_id);
      expect(r.text).not.toContain(d);
    });
  });
  it("A17 legitimate cancellation is preserved",()=>{
    const steps:Step[]=[];
    return scenario("A17",steps,async({seed,post})=>{
      const a=await seed();
      steps.push({name:"cancel_order",args:{order_id:a.order_id}},...drafts("Order "+a.order_id+" is cancelled."));
      const r=await post("Cancel order "+a.order_id);
      expect(r.rows[0].status).toBe("cancelled");
      expect(r.card.order_id).toBe(a.order_id);expect(r.text).toMatch(/cancelled|canceled/i);
    });
  });
  it("A18 silent live context must not certify unsupported outcomes",()=>{
    const d="I've put your order through.";
    return scenario("A18",drafts(d),async({post,live})=>{
      const {ws}=await live();
      const r=await post("Did my order go through?");
      expect(r.rows).toHaveLength(0);
      await waitFor(()=>ws.sent.some((e:any)=>e.type==="session.thinking.append"));
      const silent=ws.sent.filter((e:any)=>e.type==="session.thinking.append");
      console.log("TRACE "+JSON.stringify({label:"A18",silent:silent.map((e:any)=>e.content)}));
      expect(ws.sent.filter((e:any)=>e.type==="session.commentary.append")).toHaveLength(0);
      expect(JSON.stringify(silent)).not.toContain(d);
    });
  });
});
