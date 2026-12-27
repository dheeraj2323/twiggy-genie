// Local integration only. Use a disposable loopback database and synthetic keys.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makePg } from "../scripts/pg.mjs";
import { makePool } from "../apps/server/src/db.ts";
import { buildStaging } from "./start.mjs";

test("staging startup, assets, guest session, text, voice and MCP", async (t) => {
  const port = Number(process.env.TEST_PG_PORT ?? 58991);
  const dir = await mkdtemp(join(tmpdir(),"twiggy-stage-"));
  const password = randomBytes(24).toString("hex");
  const pg = makePg({dir:join(dir,"db"),port,password});
  const host = "smoke-test.onrender.com", origin = "https://" + host;
  const key = randomBytes(32).toString("base64");
  const env = { RENDER_EXTERNAL_URL: origin, STAGING_ACCESS_KEY:key, GEMINI_API_KEY:"synthetic-stage-check",
    WEATHER_ENABLED:"false", EVAL_TOKEN_ENABLED:"true", WEB_ORIGIN:"https://other.invalid" };
  await pg.start("twiggy_stage");
  const pool = makePool(`postgresql://twiggy:${password}@127.0.0.1:${port}/twiggy_stage`);
  let app;
  t.after(async () => {
    await app?.close(); await pool.end(); await pg.stop();
    await rm(dir,{recursive:true,force:true});
  });
  // No live model call. Exercise the normal SDK over a simulated response.
  let simulated = 0;
  t.mock.method(globalThis, "fetch", async (req) => {
    const url = new URL(req.url ?? req);
    assert.equal(url.hostname,"generativelanguage.googleapis.com");
    simulated++;
    return Response.json({id:"test",status:"completed",steps:[
      {type:"model_output",content:[{type:"text",text:"What would you like to eat?"}]}
    ]});
  });
  await assert.rejects(buildStaging({...env, GEMINI_API_KEY:""},pool,false),/GEMINI_API_KEY/);
  const staged = await buildStaging(env,pool,false);
  app = staged.app;
  assert.equal(staged.cfg.WEB_ORIGIN, origin);
  assert.equal(staged.cfg.HOST,"0.0.0.0");
  assert.equal(staged.cfg.EVAL_TOKEN_ENABLED,false);
  assert.equal(staged.cfg.RATE_LIMITS,"on");
  const request = (url, cookie="", payload, source=origin) => app.inject({
    url, method:payload===undefined?"GET":"POST", headers:{host,origin:source,cookie},payload
  });
  assert.deepEqual((await request("/healthz")).json(),{ok:true});
  assert.equal((await pool.query("select count(*) as n from schema_migrations")).rows[0].n,"9");
  assert.equal((await pool.query("select count(*) as n from dishes")).rows[0].n,"3000");
  for(const path of ["/index.html","/api/profile","/api/voice/config","/mcp","/api/orders"]) {
    assert.equal((await request(path)).json().error.code,"STAGING_SIGN_IN_REQUIRED");
  }
  const login = await app.inject({method:"POST",url:"/__staging/session",
    headers:{host,origin,"content-type":"application/x-www-form-urlencoded"},
    payload:new URLSearchParams({password:key}).toString()});
  assert.equal(login.statusCode,303);
  const stage = login.headers["set-cookie"].split(";")[0];
  const html = await request("/",stage);
  assert.equal(html.statusCode,200);
  assert.match(html.headers["cache-control"],/no-store/);
  const js = html.body.match(/src="(\/assets\/[^"]+\.js)"/)[1];
  assert.equal((await request(js)).statusCode,401);
  assert.equal((await request(js,stage)).statusCode,200);
  for (const dish of ["lemon-rice", "chettinad-chicken", "mysore-masala-dosa"]) {
    const photo = "/images/dishes/" + dish + ".jpg";
    assert.equal((await request(photo)).statusCode, 401);
    const image = await request(photo, stage);
    assert.equal(image.statusCode, 200);
    assert.match(image.headers["content-type"], /^image\/jpeg/);
  }
  assert.equal((await request("/group/sample",stage)).statusCode,200);
  assert.equal((await request("/api/profile",stage)).statusCode,401);
  const guest = {city:"Delhi",diet:"veg",allergens:["peanut"]};
  assert.equal((await request("/api/auth/guest",stage,guest,"https://other.invalid")).statusCode,403);
  const created = await request("/api/auth/guest",stage,guest);
  assert.equal(created.statusCode,201);
  assert.match(created.headers["set-cookie"],/Secure/);
  const session = created.headers["set-cookie"].split(";")[0];
  assert.equal((await request("/api/profile",session)).json().error.code,"STAGING_SIGN_IN_REQUIRED");
  const both = stage+"; "+session;
  assert.equal((await request("/api/profile",both)).statusCode,200);
  assert.equal((await request("/api/eval/token",both,guest)).statusCode,404);
  assert.equal((await request("/mcp",both,{},"https://other.invalid")).statusCode,403);
  assert.equal((await request("/mcp",both,{})).statusCode,401);
  assert.equal((await request("/api/voice/config",both)).json().openai_live_ready,false);
  const live = await request("/api/voice/live/session",both,{sdp:"v=0 simulated SDP"});
  assert.equal(live.json().error.code,"LIVE_VOICE_UNAVAILABLE");
  const chat = await request("/api/chat",both,{message:"Hi there", channel:"web_text"});
  assert.match(chat.headers["content-type"],/text\/event-stream/);
  const events = chat.body.split("\n").filter(x=>x.startsWith("data: ")).map(x=>JSON.parse(x.slice(6)).type);
  assert.equal(events.at(-1),"done");
  assert.ok(events.includes("message") && !events.includes("error"));
  assert.ok(simulated>0);
  assert.deepEqual((await request("/api/orders",both)).json().orders,[]);
});

test("public demo gives reviewers isolated users and requires a verified preview over MCP", async t => {
  const port = Number(process.env.TEST_PG_PORT ?? 58991);
  const dir = await mkdtemp(join(tmpdir(), "twiggy-demo-"));
  const password = randomBytes(24).toString("hex");
  const pg = makePg({ dir: join(dir, "db"), port, password });
  await pg.start("twiggy_demo");
  const pool = makePool(`postgresql://twiggy:${password}@127.0.0.1:${port}/twiggy_demo`);
  let app;
  t.after(async () => {
    await app?.close();
    await pool.end();
    await pg.stop();
    await rm(dir, { recursive: true, force: true });
  });
  // Freeze application time for restaurant hours, only inside this local test.
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-27T20:00:00+05:30") });
  const host = "review-demo.onrender.com", origin = "https://" + host;
  const env = { RENDER_EXTERNAL_URL: origin, GEMINI_API_KEY: "synthetic-demo-check",
    EVAL_TOKEN_ENABLED: "false", WEATHER_ENABLED: "false" };
  await assert.rejects(buildStaging(env, pool, false), /STAGING_ACCESS_KEY/);
  const demo = await buildStaging(env, pool, false, { publicDemo: true });
  app = demo.app;
  assert.equal(demo.cfg.RATE_LIMITS, "on");
  assert.equal(demo.cfg.EVAL_TOKEN_ENABLED, true);
  const request = (url, payload, headers = {}) => app.inject({
    url, method: payload === undefined ? "GET" : "POST", headers: { host, ...headers }, payload,
  });
  const home = await request("/");
  assert.equal(home.statusCode, 200);
  assert.doesNotMatch(home.body, /Private staging/);
  assert.equal((await request(home.body.match(/src="(\/assets\/[^"]+\.js)"/)[1])).statusCode, 200);
  assert.equal((await request("/__staging")).statusCode, 404);
  assert.equal((await request("/api/profile")).statusCode, 401);
  assert.equal((await request("/api/orders")).statusCode, 401);
  assert.equal((await request("/api/chat", { message: "Hi" })).statusCode, 401);
  assert.equal((await request("/mcp", {})).statusCode, 401);
  assert.equal((await request("/mcp", {}, { origin: "https://other.invalid" })).statusCode, 403);
  const profile = { city: "Bengaluru", diet: "veg", allergens: ["peanut"], budget: 500 };
  const guest = await request("/api/auth/guest", profile, { origin });
  assert.equal(guest.statusCode, 201);
  const cookie = guest.headers["set-cookie"].split(";")[0];
  assert.equal((await request("/api/profile", undefined, { cookie })).statusCode, 200);
  assert.equal((await request("/mcp", {}, { cookie })).statusCode, 401);
  assert.equal((await request("/api/auth/logout", {}, { cookie })).statusCode, 403);
  const issue = async () => {
    const reply = await request("/api/eval/token", profile);
    assert.equal(reply.statusCode, 200);
    assert.match(reply.headers["cache-control"], /no-store/);
    const { token } = reply.json();
    assert.ok(token);
    return token;
  };
  const a = await issue(), b = await issue();
  assert.ok(a !== b);
  const rpc = async (token, method, params) => {
    const res = await request("/mcp", { jsonrpc: "2.0", id: 1, method, params },
      { accept: "application/json, text/event-stream", authorization: "Bearer " + token });
    assert.equal(res.statusCode, 200);
    return res.json().result;
  };
  const tools = (await rpc(a, "tools/list", {})).tools;
  assert.equal(tools.length, 8);
  assert.ok(tools.every(x => x.inputSchema && x.outputSchema));
  const call = (token, name, args = {}) => rpc(token, "tools/call", { name, arguments: args });
  assert.ok((await call(a, "search_restaurants", { dish: "dosa" })).structuredContent.restaurants.length);
  assert.equal((await call(a, "get_menu", { restaurant_id: "R001" })).structuredContent.dishes.length, 25);
  assert.ok((await call(a, "add_to_cart", { dish_id: "D0002" })).isError);
  assert.equal((await call(a, "add_to_cart", { dish_id: "D0001" })).structuredContent.item_count, 1);
  assert.equal((await call(b, "view_cart")).structuredContent.item_count, 0);
  assert.ok((await call(a, "place_order")).isError);
  const { confirmation_id } = (await call(a, "preview_order")).structuredContent;
  assert.ok((await call(b, "place_order", { confirmation_id })).isError);
  const placed = (await call(a, "place_order", { confirmation_id })).structuredContent;
  assert.equal(placed.lifecycle_status, "PLACED");
  assert.ok((await call(a, "place_order", { confirmation_id })).isError);
  const target = { order_id: placed.order_id };
  assert.equal((await call(a, "track_order", target)).structuredContent.order_id, placed.order_id);
  assert.ok((await call(b, "track_order", target)).isError);
  assert.ok((await call(b, "cancel_order", target)).isError);
  assert.equal((await call(a, "cancel_order", target)).structuredContent.lifecycle_status, "CANCELLED");
});
