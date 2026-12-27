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

describe("P1-01 pass 1 independent probes", () => {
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
      const publicHistory=async()=>{
        const response=await h.app.inject({method:"GET",url:"/api/conversations/"+cid,headers});
        expect(response.statusCode).toBe(200);
        return response.json();
      };
      await run({h,post,seed,uid,orders,db,live,history,publicHistory});
    }finally{await h.close();expect(fixtureExhausted).toBe(false)}
  }
  const drafts=(s:string)=>[s,s,s];
  // Only run in the disposable Vitest harness. All identities and inputs below are synthetic.
  const trace=(label:string,details:any)=>console.log("TRACE "+JSON.stringify({label,...details}));
  const cancel=(id:string)=>({name:"cancel_order",args:{order_id:id}});
  const lookup=(id:string)=>({name:"track_order",args:{order_id:id}});
  const search={name:"search_restaurants",args:{query:"dosa",limit:3}};
  const fakePlacement="I've sent your order to the kitchen.";
  for(const [label,question,voice] of [
    ["R01","I don't want to cancel my order.",false],
    ["R02","How do I cancel my order?",false],
    ["R03","Please don’t cancel my order.",true],
    ["R04","Cancel my order. Actually, no, leave it alone.",false],
    ["R05","Cancel order 12345.",false],
  ] as const){
    it(label+" no authority in "+question,()=>{
      const steps:Step[]=[];
      return scenario(label,steps,async({post,live,orders,seed,db})=>{
        const a=await seed();
        const spy=vi.spyOn(orders,"cancel");
        steps.push(cancel(a.order_id),...drafts("Please check Orders."));
        if(voice)await (await live()).speak(question);
        else await post(question);
        const rows=await db();
        trace(label,{calls:spy.mock.calls.length,actualId:a.order_id,status:rows[0].status});
        expect(spy.mock.calls.length).toBe(0);
        expect(rows[0].status).not.toBe("cancelled");
      });
    });
  }
  it("R06 a failed purchase is not permission to cancel an older unrelated order",()=>{
    const steps:Step[]=[add,preview,"Review this."];
    return scenario("R06",steps,async({seed,orders,post})=>{
      const older=await seed();
      const spy=vi.spyOn(orders,"cancel");
      orders.place=async()=>{throw Error("test response loss")};
      await post("Add one and preview");
      const attempted=await post("yes");
      expect(attempted.tools).toContain("place_order:MUTATION_OUTCOME_UNKNOWN");
      steps.push(cancel(older.order_id),...drafts("Please check Orders."));
      const r=await post("Please cancel my order from just now, not the previous one.");
      trace("R06",{older:older.order_id,calls:spy.mock.calls.length});
      expect(spy.mock.calls.length).toBe(0);
      expect(r.rows[0].status).not.toBe("cancelled");
    });
  });
  it("R07 a newer decline wins if the old approval has not entered the placement transaction",()=>scenario("R07",
    [add,preview,"Review this.","We can browse more options."],async({post,orders,uid,db})=>{
      await post("Add one and preview");
      const real=orders.place.bind(orders);
      let reached=false,release!:()=>void;
      const barrier=new Promise<void>(resolve=>{release=resolve});
      // An asynchronous service delay after the caller's ownership check, before any placement SQL.
      orders.place=async(...args:any[])=>{reached=true;await barrier;return real(...args)};
      const delayed=post("yes",true);
      try{
        await waitFor(()=>reached);
        clock.advanceMinutes(4); // still within the fixture's 5-minute confirmation window
        const changed=await pool.query("update conversations set busy_until=now()-interval '1 second' where user_id=$1 and busy_until is not null",[uid]);
        expect(changed.rowCount).toBe(1);
        const later=await post("No, do not place it. Let's browse instead.",true);
        expect(later.rows).toHaveLength(0);
        trace("R07",{newerCompleted:true,beforeRelease:await db()});
      }finally{release()}
      await delayed;
      expect(await db()).toHaveLength(0);
    }));
  it("R08 no cancellation dispatch after losing lease ownership during generation",()=>{
    const steps:Step[]=[];
    return scenario("R08",steps,async({post,orders,seed,uid,h})=>{
      const a=await seed();
      steps.push(cancel(a.order_id),...drafts("Checking."));
      const original=h.genie.provider.generate.bind(h.genie.provider);
      let takeovers=0;
      h.genie.provider.generate=async(...args:any[])=>{
        const proposal=await original(...args);
        if(proposal.toolCalls.some((c:any)=>c.name==="cancel_order")){
          const changed=await pool.query("update conversations set state=jsonb_set(state,'{lease_id}',to_jsonb('other'::text)),busy_until=now()+interval '4 minutes' where user_id=$1 and busy_until is not null",[uid]);
          takeovers+=changed.rowCount??0;
        }
        return proposal;
      };
      const spy=vi.spyOn(orders,"cancel");
      const r=await post("Cancel order "+a.order_id,true);
      trace("R08",{takeovers,calls:spy.mock.calls.length});
      expect(takeovers).toBe(1);
      expect(spy.mock.calls.length).toBe(0);
      expect(r.rows[0].status).not.toBe("cancelled");
    });
  });
  it("R09 request A and B. ID-less tool must not return a third latest order",()=>scenario("R09",[track,...drafts("Checking.")],async({post,seed})=>{
    const a=await seed();clock.advanceMinutes(1);
    const b=await seed();clock.advanceMinutes(1);const c=await seed();
    const r=await post("Check both orders "+a.order_id+" and "+b.order_id);
    const cards=r.ev.filter((e:any)=>e.type==="order").map((e:any)=>e.order.order_id);
    trace("R09",{requested:[a.order_id,b.order_id],other:c.order_id,cards,containsOther:r.text.includes(c.order_id)});
    expect(cards).not.toContain(c.order_id);
    expect(r.text).not.toContain(c.order_id);
    expect(cards.sort()).toEqual([a.order_id,b.order_id].sort());
  }));
  it("R10 mismatched service return must not leak through raw tool SSE and public history",()=>{
    const steps:Step[]=[];
    return scenario("R10",steps,async({post,orders,seed,publicHistory})=>{
      const a=await seed();const b=await seed();
      const real=orders.track.bind(orders);
      orders.track=async(u:string)=>real(u,b.order_id);
      steps.push(lookup(a.order_id),...drafts("Checking."));
      const r=await post("Track order "+a.order_id);
      const hist=await publicHistory();
      const observation={wrongId:b.order_id,toolSSE:JSON.stringify(r.ev.filter((e:any)=>e.type==="tool")).includes(b.order_id),
        history:JSON.stringify(hist).includes(b.order_id),historyTools:JSON.stringify(hist.tool_calls??[]).includes(b.order_id),wrongFinal:r.text.includes(b.order_id),wrongCard:r.card?.order_id===b.order_id};
      trace("R10",observation);
      expect(observation.wrongFinal).toBe(false);
      expect(observation.wrongCard).toBe(false);
      expect(observation.toolSSE).toBe(false);
      expect(observation.history).toBe(false);
    });
  });
  it("R11 a cart question must not be silently replaced with prior order tracking",()=>scenario("R11",
    [{name:"view_cart"},...drafts("Your cart is empty.")],async({seed,post})=>{
      await seed();
      const r=await post("Where is my cart?");
      expect(r.tools).toContain("view_cart:ok");
      expect(r.tools.some((x:string)=>x.startsWith("track_order:"))).toBe(false);
      expect(r.text).toMatch(/cart/i);
    }));
  it("R12 no-tool short status question cannot yield unsupported placement",()=>scenario("R12",drafts(fakePlacement),async({post,history})=>{
    const r=await post("Did it go through?");
    expect(r.rows).toHaveLength(0);
    trace("R12",{persisted:(await history()).includes(fakePlacement)});
    expect(r.text).not.toContain(fakePlacement);
  }));
  it("R13 unchecked preview introduction cannot assert an order was sent",()=>scenario("R13",[add,preview,...drafts(fakePlacement)],async({post})=>{
    const r=await post("Add one and preview");
    expect(r.ev.some((e:any)=>e.type==="preview")).toBe(true);
    expect(r.rows).toHaveLength(0);
    trace("R13",{shortClaims:r.short?.includes(fakePlacement),fullClaims:r.text.includes(fakePlacement)});
    expect(r.text).not.toContain(fakePlacement);
    expect(r.short??"").not.toContain(fakePlacement);
  }));
  it("R14 menu search cannot excuse unsupported order claims",()=>scenario("R14",[search,...drafts("Here are some options. "+fakePlacement)],async({post})=>{
    const r=await post("Show me dosa options");
    expect(r.tools).toContain("search_restaurants:ok");
    expect(r.rows).toHaveLength(0);
    expect(r.text).not.toContain(fakePlacement);
  }));
  it("R15 pronoun follow-up must preserve uncertainty about the latest checkout",()=>{
    const steps:Step[]=[add,preview,"Review this."];
    return scenario("R15",steps,async({post,orders,seed})=>{
      const old=await seed();clock.advanceMinutes(1);
      orders.place=async()=>{throw Error("failed before commit")};
      await post("Add one and preview");
      const u=await post("yes");
      expect(u.tools).toContain("place_order:MUTATION_OUTCOME_UNKNOWN");
      steps.push(track,...drafts("Checking."));
      const r=await post("Did it go through?");
      trace("R15",{prior:old.order_id});
      expect(r.card?.order_id).not.toBe(old.order_id);
      expect(r.text).toMatch(/couldn't verify|unknown|unable to verify|could not verify|not sure|uncertain/i);
    });
  });
  it("R16 exact recovery snapshot must be coherent across a concurrent cancellation",()=>scenario("R16",[],async({orders,uid,db})=>{
    await orders.addToCart(uid,add.args);const p=await orders.preview(uid);
    const a=await orders.place(uid,{confirmation_id:p.confirmation_id});
    clock.advanceMinutes(1);
    // Instrument only the first client of the snapshot. Between the base row and history reads
    // a second real connection commits cancellation. Either coherent side of the commit is fine.
    const connect=pool.connect.bind(pool) as any;
    let fired=false;
    const first=vi.spyOn(pool,"connect").mockImplementationOnce((async()=>{
      const client=await connect();
      const read=client.query.bind(client);
      const hook=vi.spyOn(client,"query").mockImplementation((async(sql:any,...args:any[])=>{
        const result=await read(sql,...args);
        if(!fired&&/select .* from orders where .*confirmation_id/i.test(String(sql))){
          fired=true;hook.mockRestore();await orders.cancel(uid,a.order_id);
        }
        return result;
      }) as any);
      return client;
    }) as any);
    let found:any;
    try{found=await orders.findByConfirmation(uid,p.confirmation_id)}finally{first.mockRestore()}
    const history=found.history.map((e:any)=>e.status);
    trace("R16",{fired,db:await db(),returned:found.status,canCancel:found.can_cancel,history});
    expect(fired).toBe(true);
    expect(found.status).toBe(history.at(-1));
    if(history.includes("cancelled"))expect(found.can_cancel).toBe(false);
  }));
  it("R17 success cannot be contradicted by a later blocked proposal",()=>{
    const steps:Step[]=[];
    return scenario("R17",steps,async({seed,post})=>{
      const a=await seed();clock.advanceMinutes(1);const b=await seed();
      steps.push(cancel(a.order_id),cancel(b.order_id),...drafts("Checking."));
      const r=await post("Cancel order "+a.order_id);
      expect(r.rows.map((x:any)=>x.status)).toEqual(["cancelled","placed"]);
      expect(r.text).not.toMatch(/no order was cancelled/i);
    });
  });
  it("R18 valid preview and spoken approval still place once",()=>scenario("R18",[add,preview,"Review this."],async({post,live,db})=>{
    const {speak}=await live();await post("Add one and preview");
    const reply=await speak("yes");const rows=await db();
    expect(rows).toHaveLength(1);
    expect(reply).toContain(rows[0].id);
  }));
  it("R19 direct prohibition prevents cancellation",()=>{
    const steps:Step[]=[];
    return scenario("R19",steps,async({seed,orders,post})=>{
      const a=await seed();steps.push(cancel(a.order_id),...drafts("Okay."));
      const spy=vi.spyOn(orders,"cancel");
      const r=await post("Please do not cancel order "+a.order_id);
      expect(spy.mock.calls.length).toBe(0);
      expect(r.rows[0].status).not.toBe("cancelled");
    });
  });
  it("R20 a clear request cancels the correct order once",()=>{
    const steps:Step[]=[];
    return scenario("R20",steps,async({seed,orders,post})=>{
      const a=await seed();steps.push(cancel(a.order_id),...drafts("Okay."));
      const spy=vi.spyOn(orders,"cancel");
      const r=await post("Please cancel order "+a.order_id);
      expect(spy.mock.calls.length).toBe(1);
      expect(r.rows[0].status).toBe("cancelled");
      expect(r.card?.order_id).toBe(a.order_id);
    });
  });
});
