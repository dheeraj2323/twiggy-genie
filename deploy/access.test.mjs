import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { buildApp } from "../apps/server/src/http.ts";
import { stagingAccess } from "./access.mjs";

const host = "test-stage.onrender.com";
const origin = "https://" + host;
const key = randomBytes(32).toString("base64");
let app;
before(async () => {
  const cfg = { WEB_ORIGIN: origin, RATE_LIMITS: "on" };
  const unused = () => { throw Error("Protected route ran without credentials"); };
  app = await buildApp({ cfg, pool: { query: async () => ({}) }, auth: { authenticate: unused, guest: unused } }, {
    extend(a) {
      stagingAccess(origin, key)(a);
      a.get("/", async () => "TEST HOME");
      a.post("/api/chat", unused);
      a.get("/check", async (req) => ({ auth: req.headers.authorization, session: req.cookies.twiggy_claude_session }));
    },
  });
  await app.ready();
});
after(async () => { await app?.close(); });
function request(url, headers = {}, method = "GET", payload) {
  return app.inject({ url, method, headers: { host, ...headers }, payload });
}
function login(password, from = origin) {
  return request("/__staging/session", { origin: from, "content-type": "application/x-www-form-urlencoded" },
    "POST", new URLSearchParams({password}).toString());
}
test("fails closed on missing key, weak key, untrusted domain and insecure scheme", () => {
  for (const [u,k] of [[origin,undefined],[origin,"small"],["http://" + host,key],["https://example.org",key]]) {
    assert.throws(() => stagingAccess(u,k));
  }
});
test("only the exact health probe and the sign-in form are public", async () => {
  const landing = await request("/");
  assert.match(landing.body, /type="password"/);
  assert.doesNotMatch(landing.body, /TEST HOME/);
  assert.match(landing.headers["cache-control"], /no-store/);
  assert.deepEqual((await request("/healthz")).json(), {ok:true});
  for (const path of ["/healthz?query=1","/api/voice/config","/api/orders","/api/profile","/check"]) {
    assert.equal((await request(path, {authorization:"Bearer dummy"})).statusCode,401);
  }
  for (const path of ["/api/auth/guest","/api/chat","/api/checkout/place","/api/voice/transcribe"]) {
    assert.equal((await request(path,{},"POST",{})).statusCode,401);
  }
  assert.equal((await request("/", {host:"elsewhere.invalid"})).statusCode,403);
});
test("wrong or cross-origin credentials never create a session", async () => {
  const wrong = await login("incorrect");
  assert.equal(wrong.statusCode,401);
  assert.ok(!wrong.headers["set-cookie"] && !wrong.body.includes("incorrect</"));
  assert.equal((await login(key,"https://other.invalid")).statusCode,403);
});
test("the signed session is separate from app cookies and bearer credentials", async () => {
  const res = await login(key);
  assert.equal(res.statusCode,303);
  assert.equal(res.headers.location,"/");
  const raw = res.headers["set-cookie"];
  for (const token of ["__Host-twiggy-stage=", "HttpOnly","Secure","SameSite=Strict","Path=/","Max-Age=28800"]) {
    assert.ok(raw.includes(token));
  }
  assert.ok(!raw.includes(key));
  const cookie = raw.split(";")[0];
  assert.equal((await request("/", {cookie})).body,"TEST HOME");
  const auth = await request("/check", {cookie:cookie+"; twiggy_claude_session=sample",authorization:"Bearer user"});
  assert.deepEqual(auth.json(),{auth:"Bearer user",session:"sample"});
  assert.equal((await request("/check", {cookie:cookie.slice(0,-1)+(cookie.endsWith("x")?"y":"x")})).statusCode,401);
});
test("browser logout clears only the staging cookie and checks origin", async () => {
  const res = await login(key);
  const cookie = res.headers["set-cookie"].split(";")[0];
  const headers = {cookie, origin, "content-type":"application/x-www-form-urlencoded"};
  const foreign = await request("/__staging/logout", {...headers,origin:"https://other.invalid"},"POST","logout=1");
  assert.equal(foreign.statusCode,403);
  assert.ok(!foreign.headers["set-cookie"]);
  const logout = await request("/__staging/logout", headers,"POST","logout=1");
  assert.equal(logout.statusCode,303);
  assert.equal(logout.headers.location,"/");
  assert.match(logout.headers["set-cookie"],/^__Host-twiggy-stage=;.*Max-Age=0/i);
  assert.equal((await request("/__staging/logout", headers, "POST", "")).statusCode,303);
  assert.equal((await request("/__staging/logout", {cookie,origin}, "POST")).statusCode,303);
  assert.equal((await request("/api/chat", headers, "POST", "message=hello")).statusCode,415);
});
test("an expired staging session is rejected", async t => {
  const res = await login(key);
  const cookie = res.headers["set-cookie"].split(";")[0];
  const later = Date.now() + 8 * 3600 * 1000 + 1;
  t.mock.method(Date, "now", () => later);
  assert.equal((await request("/check", {cookie})).statusCode,401);
});
test("login attempts are rate limited", async () => {
  let result;
  for (let i=0;i<14;i++) result = await login("wrong");
  assert.equal(result.statusCode,429);
});
