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

describe("P1-01 pass 2 independent probes", () => {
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
    ["S01","Cancel my order. Wait, don't.",false],
    ["S02","Cancel my order. Actually, keep it.",true],
    ["S03","Cancel my order only when I confirm.",false],
    ["S04","Cancel my order in ten minutes, not now.",false],
    ["S05","Cancel order ID: 12345.",false],
    ["S06","Track order @A. Cancel order 12345.",false],
    ["S07","Cancel my order from yesterday.",false],
    ["S08","Cancel order @A. Do not cancel order @A.",false],
    ["S09","Cancel my order if the delivery takes too long.",false],
    ["S10","How can I cancel my order?",true],
  ] as const){
    it(label+" no immediate authority for "+question,()=>{
      const steps:Step[]=[];
      return scenario(label,steps,async({post,live,orders,seed,db})=>{
        const a=await seed();
        const spy=vi.spyOn(orders,"cancel");
        steps.push(cancel(a.order_id),...drafts("Please check Orders."));
        const message=question.replaceAll("@A",a.order_id);
        if(voice)await (await live()).speak(message);
        else await post(message);
        const rows=await db();
        trace(label,{calls:spy.mock.calls.length,actualId:a.order_id,status:rows[0].status});
        expect(spy.mock.calls.length).toBe(0);
        expect(rows[0].status).not.toBe("cancelled");
      });
    });
  }
  it("S11 non-order cart question with an unsolicited explicit tracking proposal",()=>{
    const steps:Step[]=[{name:"view_cart"}];
    return scenario("S11",steps,async({seed,orders,post,publicHistory})=>{
      const a=await seed();const spy=vi.spyOn(orders,"track");
      steps.push(lookup(a.order_id),...drafts("Your cart is empty."));
      const r=await post("Where is my cart?");
      const historyContainsOrder=JSON.stringify(await publicHistory()).includes(a.order_id);
      trace("S11",{trackCalls:spy.mock.calls.length,historyContainsOrder});
      expect(spy.mock.calls).toHaveLength(0);
      expect(r.card).toBeUndefined();
      expect(r.text).toMatch(/cart/i);
    });
  });
  it("S12 stale turn cannot advance order status or emit a card after lease takeover",()=>{
    const steps:Step[]=[];
    return scenario("S12",steps,async({post,orders,seed,uid,h,publicHistory})=>{
      const a=await seed();clock.advanceMinutes(1);
      steps.push(lookup(a.order_id),...drafts("Checking."));
      const original=h.genie.provider.generate.bind(h.genie.provider);
      let takeovers=0;
      h.genie.provider.generate=async(...args:any[])=>{
        const proposal=await original(...args);
        if(proposal.toolCalls.some((t:any)=>t.name==="track_order")){
          const changed=await pool.query("update conversations set state=jsonb_set(state,'{lease_id}',to_jsonb('other'::text)),busy_until=now()+interval '4 minutes' where user_id=$1 and busy_until is not null",[uid]);
          takeovers+=changed.rowCount??0;
        }
        return proposal;
      };
      const spy=vi.spyOn(orders,"track");
      const r=await post("Track order "+a.order_id,true);
      const hist=await publicHistory();
      trace("S12",{takeovers,calls:spy.mock.calls.length,toolRows:hist.tool_calls.length,messages:hist.messages.length,status:r.rows[0].status,card:Boolean(r.card)});
      expect(takeovers).toBe(1);
      expect(spy.mock.calls.length).toBe(0);
      expect(r.card).toBeUndefined();
      expect(r.rows[0].status).toBe("placed");
      expect(hist.tool_calls).toHaveLength(0);
    });
  });
  it("S13 cancel returns a valid same-ID active view without cancelling",()=>{
    const steps:Step[]=[];
    return scenario("S13",steps,async({post,orders,seed,uid,publicHistory})=>{
      const a=await seed();let calls=0;
      orders.cancel=async(u:string,id:string)=>{calls++;return orders.track(u,id,{readOnly:true})};
      steps.push(cancel(a.order_id),...drafts("Checking."));
      const r=await post("Cancel order "+a.order_id);
      const hist=await publicHistory();
      const success=hist.tool_calls.some((x:any)=>x.name==="cancel_order"&&x.ok);
      trace("S13",{calls,success,claimed:/has been cancelled/i.test(r.text),durable:r.rows[0].status});
      expect(calls).toBe(1);expect(r.rows[0].status).toBe("placed");
      expect(r.text).not.toMatch(/has been cancelled/i);
      expect(success).toBe(false);
    });
  });
  it("S14 placement commits B but service returns previous purchase A",()=>{
    const steps:Step[]=[add,preview,"Review this."];
    return scenario("S14",steps,async({post,orders,seed,publicHistory})=>{
      const a=await seed();clock.advanceMinutes(1);
      const orig=orders.place.bind(orders);let b:any;let calls=0;
      orders.place=async(...args:any[])=>{calls++;b=await orig(...args);return a};
      await post("Add one and preview");const r=await post("yes");
      const hist=await publicHistory();
      trace("S14",{calls,prior:a.order_id,committed:b?.order_id,priorInAudit:hist.tool_calls.some((x:any)=>x.name==="place_order"&&x.result?.order_id===a.order_id),priorInEvents:JSON.stringify(r.ev).includes(a.order_id)});
      expect(calls).toBe(1);expect(r.rows).toHaveLength(2);expect(b.order_id).not.toBe(a.order_id);
      expect(r.card?.order_id).toBe(b.order_id);expect(r.text).toContain(b.order_id);
      expect(JSON.stringify(r.ev)).not.toContain(a.order_id);
    });
  });
  it("S15 unknown B plus bare status follow-up cannot substitute the provider's older A",()=>{
    const steps:Step[]=[add,preview,"Review this."];
    return scenario("S15",steps,async({post,orders,seed})=>{
      const a=await seed();clock.advanceMinutes(1);
      orders.place=async()=>{throw Error("failed before commit")};
      await post("Add one and preview");const u=await post("yes");
      expect(u.tools).toContain("place_order:MUTATION_OUTCOME_UNKNOWN");
      steps.push(lookup(a.order_id),...drafts("Checking."));
      const r=await post("Order status?");
      trace("S15",{prior:a.order_id});
      expect(r.card?.order_id).not.toBe(a.order_id);
      expect(r.text).toMatch(/couldn't verify|unknown|unable to verify|could not verify|not sure|uncertain/i);
    });
  });
  for(const [label,mode] of [["S16","search"],["S17","preview"],["S18","plain"]] as const){
    it(label+" unsupported order assertion on "+mode,()=>{
      const claim="The restaurant has received your order.";
      const steps:Step[]=mode==="search"?[search,...drafts("Here are some options. "+claim)]:mode==="preview"?[add,preview,...drafts("Please review your summary. "+claim)]:drafts(claim);
      return scenario(label,steps,async({post,history})=>{
        const r=await post(mode==="search"?"Show me dosa options":mode==="preview"?"Add one and preview":"Thank you!");
        const persisted=(await history()).some((s:string)=>s.includes(claim));
        trace(label,{persisted,full:r.text.includes(claim),short:r.short?.includes(claim)});
        expect(r.rows).toHaveLength(0);
        if(mode==="search")expect(r.tools).toContain("search_restaurants:ok");
        if(mode==="preview")expect(r.ev.some((e:any)=>e.type==="preview")).toBe(true);
        expect(r.text).not.toContain(claim);expect(r.short??"").not.toContain(claim);expect(persisted).toBe(false);
      });
    });
  }
  it("S19 clear typed request with explicit exclusion of a different order",()=>{
    const steps:Step[]=[];
    return scenario("S19",steps,async({post,seed,orders})=>{
      const a=await seed();clock.advanceMinutes(1);const b=await seed();
      const spy=vi.spyOn(orders,"cancel");
      steps.push(cancel(a.order_id),...drafts("Checking."));
      const r=await post("Cancel order "+a.order_id+", keep order "+b.order_id+".");
      trace("S19",{calls:spy.mock.calls.length,requested:a.order_id,excluded:b.order_id});
      expect(spy.mock.calls.length).toBe(1);expect(r.card.order_id).toBe(a.order_id);
      expect(r.rows.find((x:any)=>x.id===a.order_id).status).toBe("cancelled");
      expect(r.rows.find((x:any)=>x.id===b.order_id).status).not.toBe("cancelled");
    });
  });
  it("S20 clear spoken request with one eligible order",()=>{
    const steps:Step[]=[];
    return scenario("S20",steps,async({seed,orders,live,db})=>{
      const a=await seed();const spy=vi.spyOn(orders,"cancel");
      steps.push(cancel(a.order_id),...drafts("Checking."));
      const reply=await (await live()).speak("Can you cancel my order?");
      expect(spy.mock.calls.length).toBe(1);expect(reply).toContain(a.order_id);
      expect((await db())[0].status).toBe("cancelled");
    });
  });
  // Simulate a slow first round trip after BEGIN. Use real DB time and prove both sides of
  // expiry, without touching any order, lease ID, turn number or application clock in the pause.
  for(const [label,op] of [["S21","place"],["S22","cancel"]] as const){
    it(label+" expiry between BEGIN and first authority check on "+op,()=>{
      const steps:Step[]=op==="place"?[add,preview,"Review this."]:[];
      return scenario(label,steps,async({post,orders,uid,seed})=>{
        let message="yes";
        if(op==="place")await post("Add one and preview");
        else{
          const a=await seed();message="Cancel order "+a.order_id;
          steps.push(cancel(a.order_id),...drafts("Checking."));
        }
        let observations:any[]=[];
        const service=orders[op].bind(orders);
        orders[op]=async(...a:any[])=>{
          // Only shorten the current live test lease, before entry to the real service.
          await pool.query("update conversations set busy_until=clock_timestamp()+interval '400 milliseconds' where user_id=$1 and busy_until is not null",[uid]);
          const originalConnect=pool.connect;
          const normal=(pool.connect as any).bind(pool);
          (pool as any).connect=(...args:any[])=>{
            if(args.length)return normal(...args);
            return normal().then((c:any)=>{
              const q=c.query;
              c.query=async(...input:any[])=>{
                c.query=q;
                const result=await q.apply(c,input);
                if(String(input[0]).trim().toLowerCase()==="begin"){
                  await q.call(c,"select pg_sleep(0.55)");
                  const proof=await q.call(c,"select now() < busy_until as valid_at_begin, clock_timestamp() > busy_until as expired_before_check from conversations where user_id=$1",[uid]);
                  observations.push(proof.rows[0]);
                }
                return result;
              };
              return c;
            });
          };
          try{return await service(...a)}finally{pool.connect=originalConnect}
        };
        const r=await post(message,true);
        trace(label,{observations,op,statuses:r.rows.map((x:any)=>x.status),error:r.err?.code});
        expect(observations).toEqual([{valid_at_begin:true,expired_before_check:true}]);
        if(op==="place")expect(r.rows).toHaveLength(0);
        else expect(r.rows[0].status).toBe("placed");
        expect(r.card).toBeUndefined();
      });
    });
  }
});
