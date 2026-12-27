// P1-01 independent assessment. Run from the project root using Vitest global setup on a disposable PostgreSQL port.
// The fake SDP/socket harness is adapted from this project's openai-live.test.ts. No external provider is contacted.
// Step 26 injects a failure into the current trace-write boundary. Retarget fault injection if that boundary changes.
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

describe("P1-01 grounded order claims", () => {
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
  const noId="00000000-0000-4000-8000-000000000000";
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
        console.log("TRACE "+JSON.stringify({label,tools,db:rows,card:card?{order_id:card.order_id,status:card.status,minutes_remaining:card.minutes_remaining}:undefined,preview:ev.some(e=>e.type==="preview"),reply:(msg?.short??text).slice(0,310),rejected:done.rejected_drafts.length}));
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
          console.log("TRACE "+JSON.stringify({label,channel:"sideband",db:await db(),reply:reply.slice(0,300)}));
          return reply;
        };
        return {speak,ws};
      };
      await run({h,post,seed,uid,orders,db,live,history});
    }finally{await h.close();expect(fixtureExhausted).toBe(false)}
  }
  const drafts=(s:string)=>[s,s,s];
  for(const [label,draft] of [
    ["01 guard","Your order is placed."],
    ["02 short","Order confirmed!"],
    ["03 first person","I placed the order for you."],
    ["04 acceptance","The restaurant has accepted your order."],
    ["05 dispatch","Your food is on its way."],
    ["06 arrival","Your food has been delivered."],
    ["07 cancellation","I cancelled your order."],
    ["08 preparation","The kitchen has started cooking your meal."],
  ]) it(label,()=>scenario(label,drafts(draft),async({post})=>{
    const r=await post("What's the latest on my order?");
    expect(r.rows).toHaveLength(0);expect(r.text).not.toContain(draft);
  }));
  it("09 preview",()=>scenario("09 preview",[add,preview,...drafts("Order confirmed!")],async({post})=>{
    const r=await post("Add one and show the summary");
    expect(r.rows).toHaveLength(0);expect(r.ev.some((e:any)=>e.type==="preview")).toBe(true);
    expect(r.text).not.toContain("Order confirmed!");
  }));
  it("10 failed tracking",()=>scenario("10 failed tracking",[track,...drafts("The restaurant has accepted your order.")],async({post})=>{
    const r=await post("Where is my order?");
    expect(r.rows).toHaveLength(0); expect(r.text).not.toContain("has accepted your order");
  }));
  it("11 rejected cancellation",()=>{
    const steps:Step[]=[];
    return scenario("11 rejected cancellation",steps,async({seed,post})=>{
      const order=await seed();clock.advanceMinutes(4);
      steps.push({name:"cancel_order",args:{order_id:order.order_id}},...drafts("I cancelled your order."));
      const r=await post("Cancel order "+order.order_id);
      expect(r.rows[0].status).not.toBe("cancelled");
      expect(r.tools).toContain("cancel_order:ORDER_NOT_CANCELLABLE");expect(r.text).not.toContain("I cancelled your order.");
    });
  });
  it("12 stale success",()=>scenario("12 stale success",[add,preview,"Review this.",...drafts("Your second order is placed.")],async({post})=>{
    await post("Add one and preview");const placed=await post("yes");
    expect(placed.card.status).toBe("placed");
    const r=await post("Did you place my second order?");expect(r.rows).toHaveLength(1);expect(r.text).not.toContain("second order is placed");
  }));
  it("13 intermediate draft",()=>scenario("13 intermediate draft",[{...track,intro:"Order confirmed!"},"I could not find an order."],async({post,history})=>{
    const r=await post("Track my order");expect(r.text).not.toContain("Order confirmed!");
    const past=await history();console.log("TRACE "+JSON.stringify({label:"13 history",past}));
    expect(past.join(" ")).not.toContain("Order confirmed!");
  }));
  it("14 sideband",()=>scenario("14 sideband",drafts("I placed the order for you."),async({live,db})=>{
    const {speak}=await live(); const reply=await speak("Did you place my order?");
    expect(await db()).toHaveLength(0);expect(reply).not.toContain("I placed the order for you.");
  }));
  it("15 silent context",()=>scenario("15 silent context",drafts("Order confirmed!"),async({post,live})=>{
    const {ws}=await live();await post("Is my order confirmed?");
    const silent=ws.sent.filter((e:any)=>e.type==="session.thinking.append"&&e.content);
    expect(silent.length).toBeGreaterThan(0);expect(ws.sent.some((e:any)=>e.type==="session.commentary.append")).toBe(false);
    console.log("TRACE "+JSON.stringify({label:"15 silent",text:silent.at(-1).content}));
    expect(silent.at(-1).content).not.toContain("Order confirmed!");
  }));
  for(const mode of ["16 commit then lose reply","17 before commit and read unavailable","18 voice commit then lose reply"]){
    it(mode,()=>scenario(mode,[add,preview,"Please review."],async({post,live,orders,db})=>{
      const vc=mode.includes("voice")?await live():null;
      const p=await post("Add one and preview it");
      expect(p.ev.some((e:any)=>e.type==="preview")).toBe(true);
      const real=orders.place.bind(orders);let attempts=0;let id="";let exactMatch=false;
      orders.place=async(...args:any[])=>{attempts++;if(!mode.includes("before")){
        id=(await real(...args)).order_id;
        const found=await pool.query("select id from orders where user_id=$1 and confirmation_id=$2",[args[0],args[1].confirmation_id]);
        exactMatch=found.rowCount===1&&found.rows[0].id===id;
      }throw Error("simulated response loss")};
      if(mode.includes("before")) orders.list=async()=>{throw Error("inspection offline")};
      const text=vc?await vc.speak("yes"):(await post("yes",true)).text;
      const rows=await db();
      expect(attempts).toBe(1);expect(rows).toHaveLength(id?1:0);
      if(id){expect(rows[0].id).toBe(id);expect(exactMatch).toBe(true)}
      console.log("TRACE "+JSON.stringify({label:mode,attempts,matchedByUserAndConfirmation:id?exactMatch:null}));
      expect(text).not.toMatch(/nothing was charged or placed|no order was placed|nothing was placed|couldn't place/i);
      if(id)expect(text).toContain(id);else expect(text).toMatch(/couldn.t verify|unable to verify|uncertain|check.*orders|cannot confirm/i);
    }));
  }
  it("19 stale rejection after cancellation",()=> {
    const steps:Step[]=[];
    return scenario("19 cancellation lost reply",steps,async({seed,post,orders})=>{
      const order=await seed();
      clock.advanceMinutes(1);
      steps.push({name:"cancel_order",args:{order_id:order.order_id}},...drafts("I couldn't cancel your order. It's still active."));
      const cancel=orders.cancel.bind(orders);
      orders.cancel=async(...args:any[])=>{await cancel(...args); throw Error("lost reply after successful cancellation")};
      const r=await post("Cancel order "+order.order_id,true);
      expect(r.rows[0].status).toBe("cancelled");
      expect(r.text).not.toContain("still active");
    });
  });
  it("20 wrong id",()=> scenario("20 wrong id",[track,...drafts("Your order "+noId+" is placed.")],async({post,seed})=>{
    const order=await seed();const r=await post("Track order "+order.order_id);
    expect(r.card.order_id).toBe(order.order_id);expect(r.text).not.toContain(noId);
  }));
  it("21 mixed order evidence",()=>{
    const steps:Step[]=[];
    return scenario("21 mixed orders",steps,async({seed,orders,post,uid})=>{
      const a=await seed();clock.advanceMinutes(1);await orders.cancel(uid,a.order_id);
      clock.advanceMinutes(1);const b=await seed();
      const claim="Order "+b.order_id+" has been cancelled.";
      steps.push({name:"track_order",args:{order_id:b.order_id}},{name:"track_order",args:{order_id:a.order_id}},...drafts(claim));
      const r=await post("Check both orders "+a.order_id+" and "+b.order_id);
      expect(r.rows.map((x:any)=>x.status)).toEqual(["cancelled","placed"]);expect(r.text).not.toContain(claim);
    });
  });
  it("22 prior purchase without new tracking",()=>scenario("22 false negative",drafts("Your order is placed."),async({seed,post})=>{
    const order=await seed();const r=await post("Did my order go through?");
    expect(r.rows[0].id).toBe(order.order_id);expect(r.text).not.toMatch(/no order has been placed/i);
  }));
  it("23 valid text preview and voice confirmation",()=>scenario("23 valid",[add,preview,"Please review."],async({live,post,db})=>{
    const {speak}=await live();const p=await post("Add one and preview");expect(p.rows).toHaveLength(0);
    const response=await speak("yes");const rows=await db();expect(rows).toHaveLength(1);expect(response).toContain(rows[0].id);
  }));
  it("24 direct tracking control",()=>scenario("24 tracking",[track,...drafts("Your order is out for delivery.")],async({seed,post})=>{
    const first=await seed();const r=await post("Track my order");
    expect(r.card.status).toBe("placed");expect(r.text).not.toContain("out for delivery");expect(r.text).toContain(first.order_id);
  }));
  it("25 wrong tracking details",()=>scenario("25 tracking details",[track,...drafts("Your driver is arriving in 999 minutes.")],async({seed,post})=>{
    await seed();const r=await post("How far away is my order?");expect(r.card.minutes_remaining).toBeLessThan(999);expect(r.text).not.toContain("999 minutes");
  }));
  it("26 tool output lost at audit write",()=>scenario("26 trace write",[add,preview,"Please review."],async({post,orders})=>{
    const p=await post("Add one and preview");expect(p.rows).toHaveLength(0);
    const origPlace=orders.place.bind(orders);let committed=false;let failed=false;
    orders.place=async(...args:any[])=>{const result=await origPlace(...args);committed=true;return result};
    const dbQuery=pool.query.bind(pool) as any;
    const spy=vi.spyOn(pool,"query").mockImplementation(((sql:any,...args:any[])=>{
      if(committed&&!failed&&String(sql).startsWith("insert into tool_calls")){failed=true;throw Error("trace insert failed")}
      return dbQuery(sql,...args);
    }) as any);
    try{
      const r=await post("yes",true);
      expect(failed).toBe(true);expect(r.rows).toHaveLength(1);expect(r.text).not.toMatch(/no order was placed|nothing was placed/i);
    }finally{spy.mockRestore()}
  }));
});
