// Place under apps/server/test and run via the project's temporary PostgreSQL Vitest setup.
// Synthetic errors only. No external AI provider or network listener.
import {afterAll,expect,it,vi} from "vitest";
import {setup} from "./helpers.ts";
import {buildApp} from "../src/http.ts";
import {registerMcp} from "../src/mcp.ts";
import {registerChat} from "../src/chat.ts";
import {genieService} from "../src/agent/genie.ts";
import {providerError} from "../src/agent/provider.ts";
import {format} from "node:util";
const {pool,s,user}=setup();
afterAll(()=>pool.end());
const marker="grp_"+"Q".repeat(32);
for(const kind of ["tool","chat","provider"]) it("keeps invite out of stderr on "+kind+" failure",async()=>{
 const uid=await user();
 const service={...s,auth:{...s.auth,authenticate:async()=>uid},orders:{...s.orders,viewCart:async()=>{throw Error("fixture /group/"+marker)}}};
 const g=genieService(s,{name:"scripted",model:"scripted",async generate(req){throw Error("fixture "+JSON.stringify(req.messages))}});
 const app=await buildApp(service,{logger:true,extend:(a,auth)=>{registerMcp(a,service);registerChat(a,auth,g,false)}});
 const seen:string[]=[];
 const spy=vi.spyOn(console,"error").mockImplementation((...args)=>{seen.push(format(...args))});
 try{
 if(kind==="tool"){
 const r=await app.inject({method:"POST",url:"/mcp",headers:{authorization:"Bearer fixture",accept:"application/json, text/event-stream"},payload:{jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"view_cart",arguments:{}}}});
 expect(r.statusCode).toBe(200);expect(r.json().result.isError).toBe(true);expect(r.body).not.toContain(marker);
 }else if(kind==="chat"){
 const r=await app.inject({method:"POST",url:"/api/chat",headers:{authorization:"Bearer fixture"},payload:{message:"Can I use /group/"+marker+" here?"}});
 expect(r.statusCode).toBe(200);expect(r.body).toContain('"type":"error"');expect(r.body).not.toContain(marker);
 }else{expect(providerError("fixture",new Error("input /group/"+marker))).toBeDefined()}
 console.log("RESULT",kind,seen.length,seen.some(x=>x.includes(marker)));
 expect(seen.some(x=>x.includes(marker))).toBe(false);
 }finally{spy.mockRestore();await app.close()}
});

import { spawnSync } from "node:child_process";
for (const field of ["applicationCode","errorName","errorCode"]) it("restricts untrusted "+field+" in diagnostic fields",()=>{
 const child=spawnSync(process.execPath,["--input-type=module","-e",`
 import {buildApp} from './apps/server/src/http.ts';
 import {AppError} from './apps/server/src/errors.ts';
 const marker=${JSON.stringify(marker)}, field=${JSON.stringify(field)};
 const app=await buildApp({cfg:{RATE_LIMITS:'off'}},{logger:true,extend:a=>{
 a.get('/test',async()=>{throw new AppError(field==="applicationCode"?marker:"INTERNAL","fixture",500)})}});
 const result=await app.inject('/test');
 if(result.statusCode!==500)throw Error("unexpected HTTP status");
 if(field!=="applicationCode")app.log.error({err:Object.assign(new Error("fixture"),{[field==="errorName"?"name":"code"]:marker})},"metadata");
 await app.close();
 `],{encoding:"utf8"});
 expect(child.status).toBe(0);
 expect(child.stdout).toContain('"level":50');
 expect((child.stdout+child.stderr).includes(marker)).toBe(false);
});
