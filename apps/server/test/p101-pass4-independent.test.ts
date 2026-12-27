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
import { analyzeOrderIntent } from "../src/agent/orderEvidence.ts";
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

describe("P1-01 pass 4 independent probes", () => {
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
  // Each row gives the user's actual request, channel, provider's proposed write target,
  // required write target (null for no write), and any separately requested track operation.
  const cases = [
    ["U01","Cancel my order. No, just track it.",false,"A",null,"A"],
    ["U02","Cancel my order, please wait.",true,"A",null,null],
    ["U03","Cancel order @A. Sorry, I meant to track order @B.",false,"B",null,"B"],
    ["U04","Cancel order @A. Sorry, I meant to track order @B.",true,"B",null,"B"],
    ["U05","Cancel order @A, keep order @A.",false,"A",null,null],
    ["U06","Cancel order @A. Keep order @A.",false,"A",null,null],
    ["U07","Cancel order @A, keep order @B.",false,"A","A",null],
    ["U08","Cancel my order, please.",true,"A","A",null],
    ["U09","Cancel order @A. Sorry, I meant order @B.",false,"B","B",null],
    ["U10","Cancel order @A. Sorry, meant @B. Actually meant @C.",false,"C","C",null],
  ] as const;
  for(const [label,template,voice,proposal,expected,read] of cases){
    it(label+" "+template+(voice?" (sideband)":" (text)"),()=>{
      const steps:Step[]=[];
      return scenario(label,steps,async({post,seed,db,orders,uid,live,publicHistory})=>{
        const ids:Record<string,string>={A:(await seed()).order_id};
        for(const alias of ["B","C"])if(template.includes("@"+alias)){
          clock.advanceMinutes(0.25);
          ids[alias]=(await seed()).order_id;
        }
        const name=(id:string)=>Object.keys(ids).find(k=>ids[k]===id)??"unknown";
        const message=template.replace(/@([ABC])/g,(_,key)=>ids[key]);
        const parsed=analyzeOrderIntent(message);
        const spy=vi.spyOn(orders,"cancel");
        if(read)steps.push(lookup(ids[read]));
        steps.push(cancel(ids[proposal]),...drafts("Checking."));
        const response=voice?await (await live()).speak(message):(await post(message)).text;
        const rows=await db();
        const cancelled=rows.filter((x:any)=>x.status==="cancelled").map((x:any)=>name(x.id));
        const calls=spy.mock.calls.map((x:any)=>name(x[1]));
        const terminal=await pool.query("select h.order_id from order_status_history h join orders o on o.id=h.order_id where o.user_id=$1 and h.status='cancelled'",[uid]);
        const history=terminal.rows.map((x:any)=>name(x.order_id));
        const hist=await publicHistory();
        const successes=hist.tool_calls.filter((x:any)=>x.name==="cancel_order"&&x.ok).length;
        const want=expected?[expected]:[];
        trace(label,{template,voice,proposal,expected,cancelIntent:parsed.cancelIntent,mode:parsed.cancelTargetMode,
          targets:parsed.cancelExplicitIds.map(name),excluded:parsed.excludedOrderIds.map(name),
          calls,cancelled,history,successes,reply:response.replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi,name).slice(0,300)});
        expect({calls,cancelled,history,successes}).toEqual({calls:want,cancelled:want,history:want,successes:want.length});
      });
    });
  }
  // A valid audit has already committed. Hold its acknowledgement on the way back
  // to the old worker. A separate connection now acquires the lease and cancels.
  // The audit was valid when written. Only stale NEW public events are disputed.
  for(const [label,fallback] of [["U11",false],["U12",true]] as const){
    it(label+" takeover after audit commit, before "+(fallback?"fallback":"model-requested")+" track publication",()=>{
      const steps:Step[]=[];
      return scenario(label,steps,async({post,seed,orders,uid})=>{
        const a=await seed();
        const other=await pool.connect();
        const connect=pool.connect;
        let touched=0,takeovers=0,audits=0;
        let signal!:()=>void,release!:()=>void;
        const committed=new Promise<void>(resolve=>{signal=resolve});
        const resume=new Promise<void>(resolve=>{release=resolve});
        // Instrument only promise-style transaction clients. Pool.query continues
        // using the normal callback API. Real SQL, transactions and results are unchanged.
        (pool as any).connect=function(...args:any[]){
          const get=Reflect.apply(connect,this,args) as any;
          if(args.length)return get;
          return get.then((c:any)=>{
            let audit=false;
            return new Proxy(c,{get(target,key){
              if(key!=="query"){
                const v=target[key];
                return typeof v==="function"?v.bind(target):v;
              }
              return async(...q:any[])=>{
                const answer=await target.query(...q);
                const sql=String(q[0]).toLowerCase().trim();
                if(sql.includes("insert into tool_calls")&&q[1]?.[2]==="track_order")audit=true;
                if(audit&&sql==="commit"&&!touched){touched++;signal();await resume}
                return answer;
              };
            }});
          });
        };
        try{
          if(!fallback)steps.push(lookup(a.order_id));
          steps.push(...drafts("Checking."));
          const pending=post("Track order "+a.order_id,true);
          try{
            await Promise.race([committed,pending.then(()=>{throw Error("missed track audit barrier")})]);
            audits=(await other.query("select t.name from tool_calls t join conversations c on t.conversation_id=c.id where c.user_id=$1 and t.name='track_order' and t.ok",[uid])).rows.length;
            const change=await other.query("update conversations set state=jsonb_set(state,'{lease_id}',to_jsonb('newer'::text)),busy_until=clock_timestamp()+interval '4 minutes' where user_id=$1 and busy_until is not null",[uid]);
            takeovers=change.rowCount??0;
            await orders.cancel(uid,a.order_id);
          }finally{release()}
          const result=await pending;
          const staleTool=result.ev.some((e:any)=>e.type==="tool"&&e.name==="track_order"&&e.ok&&e.result?.status==="placed");
          const staleCard=result.ev.some((e:any)=>e.type==="order"&&e.order?.status==="placed");
          const staleMessage=result.ev.some((e:any)=>e.type==="message"&&e.text?.includes(a.order_id));
          const durable=result.rows[0].status;
          const code=result.err?.code;
          trace(label,{fallback,touched,audits,takeovers,durable,staleTool,staleCard,staleMessage,code});
          expect({touched,audits,takeovers,durable}).toEqual({touched:1,audits:1,takeovers:1,durable:"cancelled"});
          expect({staleTool,staleCard,staleMessage,code}).toEqual({staleTool:false,staleCard:false,staleMessage:false,code:"CONVERSATION_LEASE_LOST"});
        }finally{release();pool.connect=connect;other.release()}
      });
    });
  }
});
