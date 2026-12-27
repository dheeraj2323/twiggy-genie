import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, inject, it } from "vitest";
import { ROOT } from "../src/config.ts";

/**
 * Permanent P0-03 security regression suite.
 * Exercises the ACTUAL Fastify/Pino production logger (`buildApp(..., { logger: true })`)
 * inside isolated Node child processes so stdout (all emitted Pino JSON records) and stderr
 * are captured completely without mocking away Fastify's LogController or serializers.
 * Uses synthetic markers exclusively (never real credentials).
 */

interface CapturedRun {
  status: number | null;
  stdout: string;
  stderr: string;
  logs: Record<string, any>[];
  results: Record<string, any>;
}

const MARKER_END = "__P003_RESULTS__";

function runLoggingChild(bodySource: string): CapturedRun {
  const script = `
    import path from "node:path";
    import { createRequire } from "node:module";
    import { pathToFileURL } from "node:url";
    const require = createRequire(path.resolve("package.json"));
    const { buildApp, COOKIE } = await import(pathToFileURL(path.resolve("apps/server/src/http.ts")));
    const { AppError } = await import(pathToFileURL(path.resolve("apps/server/src/errors.ts")));
    const { registerChat } = await import(pathToFileURL(path.resolve("apps/server/src/chat.ts")));
    const { registerMcp } = await import(pathToFileURL(path.resolve("apps/server/src/mcp.ts")));
    const results = {};
    ${bodySource}
    process.stderr.write("${MARKER_END}" + JSON.stringify(results) + "${MARKER_END}\\n");
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 20_000,
  });
  const stderrRaw = r.stderr ?? "";
  let results: Record<string, any> = {};
  let cleanStderr = stderrRaw;
  const startIdx = stderrRaw.indexOf(MARKER_END);
  const endIdx = stderrRaw.lastIndexOf(MARKER_END);
  if (startIdx !== -1 && endIdx > startIdx) {
    results = JSON.parse(stderrRaw.slice(startIdx + MARKER_END.length, endIdx));
    cleanStderr = (stderrRaw.slice(0, startIdx) + stderrRaw.slice(endIdx + MARKER_END.length)).trim();
  }
  const stdout = r.stdout ?? "";
  const logs = stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("{") && l.endsWith("}"))
    .map((l) => JSON.parse(l));
  return { status: r.status, stdout, stderr: cleanStderr, logs, results };
}

function assertNoMarkerLeaks(run: CapturedRun, markers: string[]) {
  expect(run.status, `child process stderr: ${run.stderr}`).toBe(0);
  expect(run.logs.length, "logger must emit operational log records (never disabled)").toBeGreaterThan(0);
  for (const m of markers) {
    expect(run.stdout, `marker leaked in stdout: ${m}`).not.toContain(m);
    expect(run.stderr, `marker leaked in stderr: ${m}`).not.toContain(m);
    for (const rec of run.logs) {
      expect(JSON.stringify(rec), `marker leaked in log record`).not.toContain(m);
    }
  }
}

describe("P0-03: Secure Fastify request logging, redaction & safe HTTP exception handling", () => {
  it("Matrix A (A01-A08): reproduces and blocks all 8 independent disclosure & control scenarios", () => {
    const marker = "grp_" + "A".repeat(32);
    const run = runLoggingChild(`
      const marker = ${JSON.stringify(marker)};
      const app = await buildApp(
        {
          cfg: { RATE_LIMITS: "off", WEB_ORIGIN: "http://localhost:3001" },
          auth: { authenticate: async () => "synthetic-user" },
          groups: { joinByToken: async () => ({ id: "11111111-1111-4111-8111-111111111111", ok: true }) },
        },
        {
          logger: true,
          extend: async (a) => {
            await a.register(require("@fastify/static"), { root: path.resolve("apps/web/dist") });
            a.get("/group/:token", async (_req, reply) => reply.sendFile("index.html"));
            a.get("/synthetic-error", async () => { throw new Error("synthetic " + marker); });
          },
        },
      );
      const cases = [
        ["A01_invite_get", "GET", "/group/" + marker, {}],
        ["A02_invite_head", "HEAD", "/group/" + marker, {}],
        ["A03_invalid_subpath", "GET", "/group/" + marker + "/extra", {}],
        ["A04_sensitive_query", "GET", "/?invite_token=" + marker, {}],
        ["A05_synthetic_error", "GET", "/synthetic-error", {}],
        ["A06_body_join", "POST", "/api/groups/join", { payload: { invite_token: marker } }],
        ["A07_referer", "GET", "/", { headers: { referer: "https://example.invalid/group/" + marker } }],
        ["A08_control", "GET", "/", {}],
      ];
      for (const [name, method, url, extra] of cases) {
        const res = await app.inject({ method, url, ...extra });
        results[name] = { status: res.statusCode };
      }
      await app.close();
    `);

    assertNoMarkerLeaks(run, [marker]);
    expect(run.results.A01_invite_get.status).toBe(200);
    expect(run.results.A02_invite_head.status).toBe(200);
    expect(run.results.A03_invalid_subpath.status).toBe(404);
    expect(run.results.A04_sensitive_query.status).toBe(200);
    expect(run.results.A05_synthetic_error.status).toBe(500);
    expect(run.results.A06_body_join.status).toBe(200);
    expect(run.results.A07_referer.status).toBe(200);
    expect(run.results.A08_control.status).toBe(200);

    // Every single one of the 8 requests must emit incoming + completion logs (and error log for A05)
    for (let i = 1; i <= 8; i++) {
      const reqId = `req-${i.toString(36)}`;
      const rows = run.logs.filter((x) => x.reqId === reqId);
      expect(rows.length, `${reqId} must emit logs`).toBeGreaterThanOrEqual(2);
      expect(rows.some((x) => x.req && x.msg === "incoming request"), `${reqId} incoming log`).toBe(true);
      expect(rows.some((x) => x.res && typeof x.responseTime === "number"), `${reqId} completed log`).toBe(true);
    }
    // Registered route templates logged safely
    const req1 = run.logs.find((x) => x.reqId === "req-1" && x.req);
    expect(req1?.req).toEqual({ method: "GET", route: "/group/:token" });
    const req5Err = run.logs.find((x) => x.reqId === "req-5" && x.level === 50);
    expect(req5Err).toBeTruthy();
    expect(req5Err?.status).toBe(500);
  });

  it("Matrix B: URL variations (trailing slash, subpaths, query params, URL-encoding, unknown paths, static assets, no-dist 404)", () => {
    const t1 = "grp_B1_alpha999888777666555444333";
    const t2 = "grp_B2_beta111222333444555666777";
    const t3 = "tok_B3_gamma_secret_value_xyz";
    const encoded = encodeURIComponent("grp_B4/encoded+secret=value");

    const run = runLoggingChild(`
      const t1 = ${JSON.stringify(t1)};
      const t2 = ${JSON.stringify(t2)};
      const t3 = ${JSON.stringify(t3)};
      const encoded = ${JSON.stringify(encoded)};
      const validUuid = "22222222-2222-4222-8222-222222222222";

      // App 1: WITH @fastify/static & /group/:token
      const appStatic = await buildApp(
        {
          cfg: { RATE_LIMITS: "off", WEB_ORIGIN: "http://localhost:3001" },
          auth: { authenticate: async () => "u1" },
          catalog: { search: async () => ({ restaurants: [] }), menu: async () => ({ restaurant: { id: "R001" }, dishes: [] }) },
          groups: {
            listForUser: async () => [],
            get: async () => ({ id: validUuid }),
            joinByToken: async () => ({ id: validUuid }),
          },
        },
        {
          logger: true,
          extend: async (a) => {
            await a.register(require("@fastify/static"), { root: path.resolve("apps/web/dist") });
            a.get("/group/:token", async (_req, reply) => reply.sendFile("index.html"));
          },
        },
      );

      const staticReqs = [
        ["trailing_slash", "GET", "/group/" + t1 + "/"],
        ["extra_segment", "GET", "/group/" + t1 + "/details"],
        ["invite_with_query", "GET", "/group/" + t1 + "?invite_token=" + t2 + "&ref=" + t3],
        ["non_group_query", "GET", "/api/restaurants?invite_token=" + t1],
        ["multi_query", "GET", "/api/groups?invite_token=" + t1 + "&access_token=" + t2 + "&secret=" + t3],
        ["encoded_path", "GET", "/group/" + encoded],
        ["encoded_query", "GET", "/?invite_token=" + encoded],
        ["unknown_path", "GET", "/unregistered/secret/" + t1 + "/tail"],
        ["alt_method_options", "OPTIONS", "/group/" + t1],
        ["missing_param", "GET", "/api/groups/"],
        ["invalid_uuid", "GET", "/api/groups/not-a-uuid-" + t1],
        ["valid_uuid_route", "GET", "/api/groups/" + validUuid],
        ["static_asset_query", "GET", "/index.html?invite_token=" + t1],
        ["static_wildcard_404", "GET", "/assets/nonexistent-" + t1 + ".js?token=" + t2],
      ];
      for (const [k, method, url] of staticReqs) {
        const res = await appStatic.inject({ method, url, headers: { authorization: "Bearer synthetic-auth" } });
        results[k] = res.statusCode;
      }
      await appStatic.close();

      // App 2: WITHOUT @fastify/static (pre-frontend-build 404 fallback)
      const appNoStatic = await buildApp(
        {
          cfg: { RATE_LIMITS: "off", WEB_ORIGIN: "http://localhost:3001" },
          auth: { authenticate: async () => "u1" },
        },
        { logger: true },
      );
      results.no_dist_invite_404 = (await appNoStatic.inject({ method: "GET", url: "/group/" + t1 })).statusCode;
      results.no_dist_unmatched = (await appNoStatic.inject({ method: "GET", url: "/no-such-route/" + t2 + "?q=" + t3 })).statusCode;
      await appNoStatic.close();
    `);

    assertNoMarkerLeaks(run, [t1, t2, t3, encoded, "grp_B4/encoded+secret=value"]);
    expect(run.results.invite_with_query).toBe(200);
    expect(run.results.valid_uuid_route).toBe(200);
    expect(run.results.invalid_uuid).toBe(404);
    expect(run.results.no_dist_invite_404).toBe(404);
    expect(run.results.no_dist_unmatched).toBe(404);

    // Verify route templates and unmatched fallback appear without parameter values
    const routes = run.logs.filter((x) => x.req?.route).map((x) => x.req.route);
    expect(routes).toContain("/group/:token");
    expect(routes).toContain("/api/groups/:id");
    expect(routes).toContain("/api/restaurants");
    expect(routes).toContain("unmatched");
  });

  it("Matrix C: sensitive credentials & payloads (Bearer, cookie, password, invite_token, invite_url, query token, audio_base64, SDP, Referer, custom header, response token)", () => {
    const markers = {
      bearer: "tok_C_bearer_secret_999999999999",
      cookie: "ck_C_session_secret_888888888888",
      password: "pw_C_password_secret_77777777777",
      inviteToken: "grp_C_invite_secret_666666666666",
      queryToken: "qt_C_query_secret_55555555555555",
      audio: "U0VDUkVUX0FVRElPX0JBU0U2NF9QQVlMT0FEX01BUktFUg==",
      sdp: "v=0\\r\\no=SECRET_SDP_MARKER_444444444444 1 1 IN IP4 127.0.0.1\\r\\ns=-\\r\\n",
      sdpToken: "SECRET_SDP_MARKER_444444444444",
      customHdr: "hdr_C_custom_secret_333333333333",
      responseInvite: "grp_C_created_resp_2222222222222",
    };

    const run = runLoggingChild(`
      const m = ${JSON.stringify(markers)};
      const app = await buildApp(
        {
          cfg: { RATE_LIMITS: "off", WEB_ORIGIN: "http://localhost:3001" },
          auth: {
            authenticate: async () => "u-sec",
            login: async () => ({ userId: "u-sec", token: m.bearer }),
          },
          profile: async () => ({ id: "u-sec", diet: "veg", allergens: [], city: "Bengaluru", budget: 500 }),
          voice: { transcribe: async () => ({ transcript: "hello", language: "en", confidence: 0.98 }) },
          groups: {
            create: async () => ({
              id: "33333333-3333-4333-8333-333333333333",
              invite_token: m.responseInvite,
              invite_url: "http://localhost:3001/group/" + m.responseInvite,
            }),
            listForUser: async () => [],
            joinByToken: async () => ({ id: "33333333-3333-4333-8333-333333333333" }),
          },
        },
        {
          logger: true,
          extend: (a, requireUser) => {
            registerChat(a, requireUser, { chat: async () => {} }, false, {
              liveVoice: {
                createSession: async () => ({ live_session_id: "ls1", conversation_id: "44444444-4444-4444-8444-444444444444", sdp_answer: "v=0" }),
                endSession: async () => ({ ok: true }),
                getSessionMetrics: () => ({}),
              },
            });
          },
        },
      );

      results.login = (await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email: "test@example.com", password: m.password },
      })).statusCode;

      const created = await app.inject({
        method: "POST",
        url: "/api/groups",
        headers: {
          authorization: "Bearer " + m.bearer,
          cookie: COOKIE + "=" + m.cookie,
          referer: "https://example.invalid/group/" + m.inviteToken,
          "x-custom-secret": m.customHdr,
        },
        payload: { restaurant_id: "R001" },
      });
      results.createStatus = created.statusCode;
      results.createHasToken = created.json().invite_token === m.responseInvite;

      results.join = (await app.inject({
        method: "POST",
        url: "/api/groups/join?token=" + m.queryToken,
        headers: { authorization: "Bearer " + m.bearer },
        payload: { invite_token: m.inviteToken },
      })).statusCode;

      results.voice = (await app.inject({
        method: "POST",
        url: "/api/voice/transcribe",
        headers: { authorization: "Bearer " + m.bearer },
        payload: { audio_base64: m.audio, mime_type: "audio/webm" },
      })).statusCode;

      results.live = (await app.inject({
        method: "POST",
        url: "/api/voice/live/session",
        headers: { authorization: "Bearer " + m.bearer },
        payload: { sdp: m.sdp },
      })).statusCode;

      await app.close();
    `);

    assertNoMarkerLeaks(run, [
      markers.bearer,
      markers.cookie,
      markers.password,
      markers.inviteToken,
      markers.queryToken,
      markers.audio,
      markers.sdpToken,
      markers.customHdr,
      markers.responseInvite,
    ]);
    expect(run.results.login).toBe(200);
    expect(run.results.createStatus).toBe(201);
    expect(run.results.createHasToken).toBe(true);
    expect(run.results.join).toBe(200);
    expect(run.results.voice).toBe(200);
    expect(run.results.live).toBe(201);
  });

  it("Matrix D: error-handling security (400, 401, 403, 404, 409, 410, 413, 429, 500 + cause/URL/stack/invalid JSON + /api/chat & /mcp 500)", () => {
    const e1 = "grp_D_err_msg_111111111111111111";
    const e2 = "grp_D_err_cause_2222222222222222";
    const e3 = "grp_D_err_url_333333333333333333";
    const e4 = "grp_D_err_stack_4444444444444444";
    const e5 = "grp_D_bad_json_55555555555555555";
    const e6 = "grp_D_oversize_66666666666666666";
    const e7 = "grp_D_chat_500_77777777777777777";
    const e8 = "grp_D_mcp_500_888888888888888888";
    const authTok = "tok_D_auth_fail_9999999999999999";

    const run = runLoggingChild(`
      const e1 = ${JSON.stringify(e1)};
      const e2 = ${JSON.stringify(e2)};
      const e3 = ${JSON.stringify(e3)};
      const e4 = ${JSON.stringify(e4)};
      const e5 = ${JSON.stringify(e5)};
      const e6 = ${JSON.stringify(e6)};
      const e7 = ${JSON.stringify(e7)};
      const e8 = ${JSON.stringify(e8)};
      const authTok = ${JSON.stringify(authTok)};

      const app = await buildApp(
        {
          cfg: { RATE_LIMITS: "off", WEB_ORIGIN: "http://localhost:3001" },
          auth: {
            authenticate: async (tok) => {
              if (tok === "valid-user") return "u-err";
              throw new AppError("UNAUTHORIZED", "Sign in required", 401);
            },
          },
          groups: {
            joinByToken: async (_u, tok) => {
              if (tok === "expired_token_123456") throw new AppError("INVITE_EXPIRED", "Invite expired", 410);
              throw new AppError("GROUP_LOCKED", "Group locked", 409);
            },
          },
        },
        {
          logger: true,
          extend: (a, requireUser) => {
            registerChat(a, requireUser, {
              chat: async () => { throw new Error("chat failure leaking " + e7); },
            }, false);
            registerMcp(a, {
              auth: {
                authenticate: async () => { throw new Error("mcp failure leaking " + e8); },
              },
            });
            a.get("/err-msg", async () => { throw new Error("failed token=" + e1); });
            a.get("/err-cause", async () => { throw new Error("outer", { cause: new Error("inner " + e2) }); });
            a.get("/err-url", async () => { throw new Error("link https://example.invalid/group/" + e3); });
            a.get("/err-stack", async () => {
              const err = new Error("generic failure");
              err.stack = "Error: generic\\n  at /group/" + e4 + ":1:1";
              throw err;
            });
            a.get("/err-429", async () => { throw new AppError("RATE_LIMITED", "Too many requests", 429); });
          },
        },
      );

      results.s400 = (await app.inject({ method: "POST", url: "/api/groups/join", headers: { authorization: "Bearer valid-user" }, payload: { invite_token: "short" } })).statusCode;
      results.s401 = (await app.inject({ method: "GET", url: "/api/groups", headers: { authorization: "Bearer " + authTok } })).statusCode;
      results.s403 = (await app.inject({ method: "POST", url: "/api/groups/join", headers: { cookie: COOKIE + "=" + authTok, origin: "https://evil.invalid" }, payload: { invite_token: e1 } })).statusCode;
      results.s404 = (await app.inject({ method: "GET", url: "/missing/" + e1 })).statusCode;
      results.s409 = (await app.inject({ method: "POST", url: "/api/groups/join", headers: { authorization: "Bearer valid-user" }, payload: { invite_token: e1 } })).statusCode;
      results.s410 = (await app.inject({ method: "POST", url: "/api/groups/join", headers: { authorization: "Bearer valid-user" }, payload: { invite_token: "expired_token_123456" } })).statusCode;
      results.s429 = (await app.inject({ method: "GET", url: "/err-429" })).statusCode;
      results.s500_msg = (await app.inject({ method: "GET", url: "/err-msg" })).statusCode;
      results.s500_cause = (await app.inject({ method: "GET", url: "/err-cause" })).statusCode;
      results.s500_url = (await app.inject({ method: "GET", url: "/err-url" })).statusCode;
      results.s500_stack = (await app.inject({ method: "GET", url: "/err-stack" })).statusCode;
      results.badJson = (await app.inject({ method: "POST", url: "/api/groups/join", headers: { authorization: "Bearer valid-user", "content-type": "application/json" }, payload: "{invalid " + e5 })).statusCode;
      results.oversize = (await app.inject({ method: "POST", url: "/api/groups/join", headers: { authorization: "Bearer valid-user", "content-type": "application/json" }, payload: JSON.stringify({ invite_token: e6 + "x".repeat(70_000) }) })).statusCode;
      results.chat500 = (await app.inject({ method: "POST", url: "/api/chat", headers: { authorization: "Bearer valid-user" }, payload: { message: "hello" } })).statusCode;
      results.mcp500 = (await app.inject({ method: "POST", url: "/mcp", headers: { authorization: "Bearer " + authTok }, payload: {} })).statusCode;
      await app.close();
    `);

    assertNoMarkerLeaks(run, [e1, e2, e3, e4, e5, e6, e7, e8, authTok]);
    expect(run.results.s400).toBe(400);
    expect(run.results.s401).toBe(401);
    expect(run.results.s403).toBe(403);
    expect(run.results.s404).toBe(404);
    expect(run.results.s409).toBe(409);
    expect(run.results.s410).toBe(410);
    expect(run.results.s429).toBe(429);
    expect(run.results.s500_msg).toBe(500);
    expect(run.results.s500_cause).toBe(500);
    expect(run.results.s500_url).toBe(500);
    expect(run.results.s500_stack).toBe(500);
    expect(run.results.badJson).toBe(400);
    expect(run.results.oversize).toBe(413);
    expect(run.results.chat500).toBe(500);
    expect(run.results.mcp500).toBe(500);

    // Server 500 errors MUST still emit safe level-50 operational records
    const errLogs = run.logs.filter((x) => x.level === 50);
    expect(errLogs.length).toBeGreaterThanOrEqual(6);
    for (const row of errLogs) {
      expect(row.status).toBe(500);
      expect(typeof row.msg).toBe("string");
      expect(row.err).toBeUndefined();
    }
  });

  it("Matrix E & Section 12: operational observability, concurrent correlation, incomplete metadata safety, and multi-marker generalization", () => {
    const m1 = "grp_GEN_short_1234";
    const m2 = "grp_GEN_long_" + "X".repeat(64);
    const m3 = "tok_GEN_hdr_AbC-123_XyZ";
    const m4 = "q_GEN_query_9876543210";
    const m5 = "cause_GEN_nested_55555";

    const run = runLoggingChild(`
      const m1 = ${JSON.stringify(m1)};
      const m2 = ${JSON.stringify(m2)};
      const m3 = ${JSON.stringify(m3)};
      const m4 = ${JSON.stringify(m4)};
      const m5 = ${JSON.stringify(m5)};
      const app = await buildApp(
        {
          cfg: { RATE_LIMITS: "off", WEB_ORIGIN: "http://localhost:3001" },
          auth: { authenticate: async () => "u-obs" },
          pool: { query: async () => ({ rows: [{ "?column?": 1 }] }) },
          catalog: { menu: async () => ({ restaurant: { id: "R001" }, dishes: [] }) },
        },
        {
          logger: true,
          extend: (a) => {
            a.get("/group/:token", async () => ({ ok: true }));
            a.get("/boom-gen", async () => { throw new Error("outer", { cause: new Error(m5) }); });
          },
        },
      );

      // Simultaneous ordinary & multi-marker sensitive requests
      const [r1, r2, r3, r4, r5] = await Promise.all([
        app.inject({ method: "GET", url: "/healthz" }),
        app.inject({
          method: "GET",
          url: "/group/" + m1 + "?token=" + m4,
          headers: { authorization: "Bearer " + m3, cookie: COOKIE + "=" + m2 },
        }),
        app.inject({ method: "GET", url: "/api/restaurants/R001?secret=" + m4, headers: { authorization: "Bearer " + m3 } }),
        app.inject({ method: "GET", url: "/unregistered/" + m2 }),
        app.inject({ method: "GET", url: "/boom-gen" }),
      ]);
      results.statuses = [r1.statusCode, r2.statusCode, r3.statusCode, r4.statusCode, r5.statusCode];

      // Incomplete metadata safety: direct serializer invocation must never throw
      app.log.info({ req: {} }, "incomplete req empty");
      app.log.info({ req: { method: "GET" } }, "incomplete req no routeOptions");
      app.log.info({ req: null }, "incomplete req null");
      await app.close();
    `);

    assertNoMarkerLeaks(run, [m1, m2, m3, m4, m5]);
    expect(run.results.statuses).toEqual([200, 200, 200, 404, 500]);

    // Verify full observability metadata across all 5 concurrent requests
    const reqIds = new Set(run.logs.filter((x) => typeof x.reqId === "string").map((x) => x.reqId));
    expect(reqIds.size).toBe(5);
    for (const id of reqIds) {
      const rows = run.logs.filter((x) => x.reqId === id);
      const inc = rows.find((x) => x.req);
      const done = rows.find((x) => x.res);
      expect(inc, `${id} incoming`).toBeTruthy();
      expect(done, `${id} completed`).toBeTruthy();
      expect(typeof inc!.time).toBe("number");
      expect(typeof inc!.level).toBe("number");
      expect(typeof inc!.req.method).toBe("string");
      expect(typeof inc!.req.route).toBe("string");
      expect(typeof done!.res.statusCode).toBe("number");
      expect(typeof done!.responseTime).toBe("number");
    }
    const routes = run.logs.filter((x) => x.req?.route).map((x) => x.req.route);
    expect(routes).toContain("/healthz");
    expect(routes).toContain("/group/:token");
    expect(routes).toContain("/api/restaurants/:id");
    expect(routes).toContain("unmatched");
  });

  it("Section 13: end-to-end DB-backed group invite creation, landing, join, rotation, and rejection emit zero raw tokens or auth credentials in logs", () => {
    const dbUrl = inject("dbUrl");
    const run = runLoggingChild(`
      const { makePool } = await import(pathToFileURL(path.resolve("apps/server/src/db.ts")));
      const { ManualClock } = await import(pathToFileURL(path.resolve("apps/server/src/clock.ts")));
      const { readConfig } = await import(pathToFileURL(path.resolve("apps/server/src/config.ts")));
      const { createServices } = await import(pathToFileURL(path.resolve("apps/server/src/services.ts")));

      const pool = makePool(${JSON.stringify(dbUrl)});
      const clock = new ManualClock("2026-12-22T20:00:00+05:30");
      const s = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off" });
      const app = await buildApp(s, {
        logger: true,
        extend: async (a) => {
          await a.register(require("@fastify/static"), { root: path.resolve("apps/web/dist") });
          a.get("/group/:token", async (_req, reply) => reply.sendFile("index.html"));
        },
      });
      try {
        const hostTok = (await app.inject({ method: "POST", url: "/api/eval/token", payload: { diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 } })).json().token;
        const guestTok = (await app.inject({ method: "POST", url: "/api/eval/token", payload: { diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 } })).json().token;
        const guest2Tok = (await app.inject({ method: "POST", url: "/api/eval/token", payload: { diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 } })).json().token;

        // 1. Host creates group -> raw invite_token returned to host
        const createRes = await app.inject({
          method: "POST",
          url: "/api/groups",
          headers: { authorization: "Bearer " + hostTok },
          payload: { restaurant_id: "R001" },
        });
        const created = createRes.json();
        results.createStatus = createRes.statusCode;
        results.tokenFormatOk = typeof created.invite_token === "string" && created.invite_token.startsWith("grp_");
        results.urlFormatOk = created.invite_url === "http://localhost:3001/group/" + created.invite_token;

        // 2. Invitation landing page GET & HEAD
        results.landingGet = (await app.inject({ method: "GET", url: "/group/" + created.invite_token })).statusCode;
        results.landingHead = (await app.inject({ method: "HEAD", url: "/group/" + created.invite_token })).statusCode;

        // 3. Guest joins via POST /api/groups/join
        results.joinStatus = (await app.inject({
          method: "POST",
          url: "/api/groups/join",
          headers: { authorization: "Bearer " + guestTok },
          payload: { invite_token: created.invite_token },
        })).statusCode;

        // 4. Host rotates invite -> old token rejected, new token works
        const rotRes = await app.inject({
          method: "POST",
          url: "/api/groups/" + created.group_id + "/invite/rotate",
          headers: { authorization: "Bearer " + hostTok },
        });
        const rotated = rotRes.json();
        results.rotateStatus = rotRes.statusCode;
        results.rotatedDifferent = rotated.invite_token !== created.invite_token;

        results.oldTokenRejected = (await app.inject({
          method: "POST",
          url: "/api/groups/join",
          headers: { authorization: "Bearer " + guest2Tok },
          payload: { invite_token: created.invite_token },
        })).statusCode;

        results.newTokenJoined = (await app.inject({
          method: "POST",
          url: "/api/groups/" + created.group_id + "/join",
          headers: { authorization: "Bearer " + guest2Tok },
          payload: { invite_token: rotated.invite_token },
        })).statusCode;

        results.secrets = [hostTok, guestTok, guest2Tok, created.invite_token, rotated.invite_token];
      } finally {
        await app.close();
        await pool.end();
      }
    `);

    const secrets = run.results.secrets as string[];
    expect(secrets.length).toBe(5);
    assertNoMarkerLeaks(run, secrets);
    expect(run.results.createStatus).toBe(201);
    expect(run.results.tokenFormatOk).toBe(true);
    expect(run.results.urlFormatOk).toBe(true);
    expect(run.results.landingGet).toBe(200);
    expect(run.results.landingHead).toBe(200);
    expect(run.results.joinStatus).toBe(200);
    expect(run.results.rotateStatus).toBe(200);
    expect(run.results.rotatedDifferent).toBe(true);
    expect(run.results.oldTokenRejected).toBe(404);
    expect(run.results.newTokenJoined).toBe(200);
  });

  it("Pass 1 Section 6 (R01-R02 full-process capture): real inner MCP tool & Genie turn catches emit safe stderr/stdout diagnostics with zero marker leakage", () => {
    const dbUrl = inject("dbUrl");
    const mTool = "grp_R01_tool_secret_111122223333";
    const mCause = "grp_R01_cause_secret_444455556666";
    const mEncoded = encodeURIComponent("grp_R02/encoded+invite=7777");
    const mChat = "grp_R02_chat_secret_888899990000";

    const run = runLoggingChild(`
      const { makePool } = await import(pathToFileURL(path.resolve("apps/server/src/db.ts")));
      const { ManualClock } = await import(pathToFileURL(path.resolve("apps/server/src/clock.ts")));
      const { readConfig } = await import(pathToFileURL(path.resolve("apps/server/src/config.ts")));
      const { createServices } = await import(pathToFileURL(path.resolve("apps/server/src/services.ts")));
      const { genieService } = await import(pathToFileURL(path.resolve("apps/server/src/agent/genie.ts")));

      const pool = makePool(${JSON.stringify(dbUrl)});
      const clock = new ManualClock("2026-12-22T20:00:00+05:30");
      const base = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off" });
      const token = await base.auth.evalToken({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      const uid = await base.auth.authenticate(token);

      let failCart = false;
      const service = {
        ...base,
        orders: {
          ...base.orders,
          viewCart: async (u) => {
            if (failCart) {
              throw new Error("inner view_cart failed /group/" + ${JSON.stringify(mTool)}, {
                cause: new Error("nested cause " + ${JSON.stringify(mCause)}),
              });
            }
            return base.orders.viewCart(u);
          },
        },
      };

      const g = genieService(base, {
        name: "scripted",
        model: "scripted",
        async generate(req) {
          throw new Error("scripted dump " + JSON.stringify(req.messages), {
            cause: new Error("nested " + ${JSON.stringify(mCause)}),
          });
        },
      });

      const app = await buildApp(service, {
        logger: true,
        extend: (a, requireUser) => {
          registerMcp(a, service);
          registerChat(a, requireUser, g, false);
        },
      });

      try {
        // 1. Interleaved ordinary MCP success (wire format preserved)
        const okMcp = await app.inject({
          method: "POST",
          url: "/mcp",
          headers: { authorization: "Bearer " + token, accept: "application/json, text/event-stream" },
          payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "view_cart", arguments: {} } },
        });
        results.okMcpStatus = okMcp.statusCode;
        results.okMcpIsError = Boolean(okMcp.json().result?.isError);

        // 2. Real inner MCP tool failure (R01)
        failCart = true;
        const failMcp = await app.inject({
          method: "POST",
          url: "/mcp",
          headers: { authorization: "Bearer " + token, accept: "application/json, text/event-stream" },
          payload: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "view_cart", arguments: {} } },
        });
        results.failMcpStatus = failMcp.statusCode;
        results.failMcpIsError = Boolean(failMcp.json().result?.isError);
        results.failMcpBodyHasMarker = failMcp.body.includes(${JSON.stringify(mTool)}) || failMcp.body.includes(${JSON.stringify(mCause)});

        // 3. Real inner Genie turn failure (R02)
        const failChat = await app.inject({
          method: "POST",
          url: "/api/chat",
          headers: { authorization: "Bearer " + token },
          payload: { message: "Check /group/" + ${JSON.stringify(mChat)} + " and " + ${JSON.stringify(mEncoded)} },
        });
        const sseEvents = failChat.body
          .split("\\n\\n")
          .filter((x) => x.startsWith("data: "))
          .map((x) => JSON.parse(x.slice(6)));
        const errEv = sseEvents.find((e) => e.type === "error");
        results.failChatStatus = failChat.statusCode;
        results.failChatErrEvent = errEv;
        results.failChatBodyHasMarker =
          failChat.body.includes(${JSON.stringify(mChat)}) ||
          failChat.body.includes(${JSON.stringify(mEncoded)}) ||
          failChat.body.includes(${JSON.stringify(mCause)});

        // 4. Interleaved ordinary health check
        results.healthStatus = (await app.inject({ method: "GET", url: "/healthz" })).statusCode;
        results.authToken = token;
      } finally {
        await app.close();
        await pool.end();
      }
    `);

    assertNoMarkerLeaks(run, [mTool, mCause, mEncoded, mChat, "grp_R02/encoded+invite=7777", run.results.authToken]);
    expect(run.results.okMcpStatus).toBe(200);
    expect(run.results.okMcpIsError).toBe(false);
    expect(run.results.failMcpStatus).toBe(200);
    expect(run.results.failMcpIsError).toBe(true);
    expect(run.results.failMcpBodyHasMarker).toBe(false);
    expect(run.results.failChatStatus).toBe(200);
    expect(run.results.failChatErrEvent).toMatchObject({ type: "error", code: "INTERNAL", recoverable: true, can_retry: true });
    expect(run.results.failChatBodyHasMarker).toBe(false);
    expect(run.results.healthStatus).toBe(200);

    // Proof that BOTH actual inner catches executed and emitted safe operational diagnostics on stderr
    expect(run.stderr).toContain("MCP tool failed: tool=view_cart status=500 code=INTERNAL");
    expect(run.stderr).toContain("Genie turn failed: status=500 code=INTERNAL");
    // Interleaved correlated HTTP request/completion logs preserved
    const reqIds = new Set(run.logs.filter((x) => typeof x.reqId === "string").map((x) => x.reqId));
    expect(reqIds.size).toBe(4);
  });

  it("Pass 1 Section 6 (R03): providerError preserves classification/status/cooldown across failure types while keeping markers & untrusted provider names out of stderr", () => {
    const mMsg = "grp_R03_msg_secret_aaaaaaaaaaaa";
    const mBody = "grp_R03_body_secret_bbbbbbbbbbbb";
    const mProv = "grp_R03_prov_secret_cccccccccccc";
    const mCause = "grp_R03_cause_secret_dddddddddddd";

    const run = runLoggingChild(`
      const { providerError } = await import(pathToFileURL(path.resolve("apps/server/src/agent/provider.ts")));
      const cases = [
        ["normal_500", "gemini", Object.assign(new Error("boom /group/" + ${JSON.stringify(mMsg)}), { status: 500, body: { detail: "/group/" + ${JSON.stringify(mBody)} }, cause: new Error(${JSON.stringify(mCause)}) })],
        ["rate_limit_429", "gemini", Object.assign(new Error("rate limit exceeded /group/" + ${JSON.stringify(mMsg)}), { status: 429, body: ${JSON.stringify(mBody)} })],
        ["daily_quota_429", "anthropic", Object.assign(new Error("requests per day quota exceeded /group/" + ${JSON.stringify(mMsg)}), { status: 429 })],
        ["auth_401", "gemini", Object.assign(new Error("API key invalid /group/" + ${JSON.stringify(mMsg)}), { status: 401 })],
        ["untrusted_provider", ${JSON.stringify(mProv)}, Object.assign(new Error("oops /group/" + ${JSON.stringify(mMsg)}), { status: 503 })],
      ];
      for (const [key, prov, err] of cases) {
        const mapped = providerError(prov, err, 120_000);
        results[key] = {
          code: mapped.code,
          status: mapped.status,
          message: mapped.message,
          category: mapped.classification?.category,
          cooldownMs: mapped.classification?.cooldownMs,
        };
      }
      // Emit one Pino record so stdout is non-empty for assertNoMarkerLeaks
      const app = await buildApp({ cfg: { RATE_LIMITS: "off" } }, { logger: true });
      await app.inject({ method: "GET", url: "/missing-r03-check" });
      await app.close();
    `);

    assertNoMarkerLeaks(run, [mMsg, mBody, mProv, mCause]);
    // Existing classification, codes, statuses, and cooldown semantics preserved
    expect(run.results.normal_500).toMatchObject({ code: "LLM_UNAVAILABLE", status: 503, category: "service_unavailable" });
    expect(run.results.rate_limit_429).toMatchObject({ code: "LLM_RATE_LIMITED", status: 503, category: "rate_limited" });
    expect(run.results.daily_quota_429).toMatchObject({ code: "LLM_QUOTA_EXHAUSTED", status: 503, category: "daily_quota_exhausted", cooldownMs: 120_000 });
    expect(run.results.auth_401).toMatchObject({ code: "LLM_AUTH_FAILED", status: 503, category: "auth_failed" });
    expect(run.results.untrusted_provider).toMatchObject({ code: "LLM_UNAVAILABLE", status: 503, category: "service_unavailable" });

    // Proof that safe structured stderr lines were actually emitted (not silenced)
    expect(run.stderr).toContain("AI provider request failed: provider=gemini status=500 category=service_unavailable");
    expect(run.stderr).toContain("AI provider request failed: provider=gemini status=429 category=rate_limited");
    expect(run.stderr).toContain("AI provider request failed: provider=anthropic status=429 category=daily_quota_exhausted");
    expect(run.stderr).toContain("AI provider request failed: provider=gemini status=401 category=auth_failed");
    expect(run.stderr).toContain("AI provider request failed: provider=provider status=503 category=service_unavailable");
  });

  it("Pass 1 Section 6 (R04-R06 precise record correlation): untrusted app codes, error names, error codes, and out-of-range statuses are projected safely while trusted controls are preserved", () => {
    const codeShapedMarker = "CODE_SYNTH_998877665544";
    const nameMarker = "ErrName_SYNTH_11223344";
    const errCodeMarker = "ERR_SYNTH_55667788";
    const causeMarker = "grp_R06_nested_cause_9999";

    const run = runLoggingChild(`
      const app = await buildApp(
        { cfg: { RATE_LIMITS: "off", WEB_ORIGIN: "http://localhost:3001" } },
        {
          logger: true,
          extend: (a) => {
            a.get("/r04-untrusted", async () => { throw new AppError(${JSON.stringify(codeShapedMarker)}, "client-safe", 500); });
            a.get("/r04-trusted", async () => { throw new AppError("LLM_UNAVAILABLE", "provider down", 503); });
          },
        },
      );
      results.untrustedStatus = (await app.inject({ method: "GET", url: "/r04-untrusted" })).statusCode;
      results.trustedStatus = (await app.inject({ method: "GET", url: "/r04-trusted" })).statusCode;

      // Direct structured Pino err serializer calls identified by unique static event names
      app.log.error(
        { err: Object.assign(new Error("secret " + ${JSON.stringify(causeMarker)}, { cause: new Error(${JSON.stringify(causeMarker)}) }), { name: ${JSON.stringify(nameMarker)}, code: ${JSON.stringify(errCodeMarker)}, status: 9999 }) },
        "direct_untrusted_err_event",
      );
      app.log.error(
        { err: Object.assign(new TypeError("secret " + ${JSON.stringify(causeMarker)}), { code: "ECONNRESET", status: 503 }) },
        "direct_trusted_control_event",
      );
      app.log.error({ err: null }, "direct_null_err_event");
      app.log.error({ err: undefined }, "direct_undef_err_event");
      await app.close();
    `);

    assertNoMarkerLeaks(run, [codeShapedMarker, nameMarker, errCodeMarker, causeMarker]);
    expect(run.results.untrustedStatus).toBe(500);
    expect(run.results.trustedStatus).toBe(503);

    // Exact per-request correlation for R04 (req-1 = untrusted, req-2 = trusted)
    const r04Untrusted = run.logs.find((x) => x.reqId === "req-1" && x.level === 50 && x.msg === "HTTP request failed");
    expect(r04Untrusted).toBeTruthy();
    expect(r04Untrusted).toMatchObject({ status: 500, code: "INTERNAL", method: "GET", route: "/r04-untrusted" });

    const r04Trusted = run.logs.find((x) => x.reqId === "req-2" && x.level === 50 && x.msg === "HTTP request failed");
    expect(r04Trusted).toBeTruthy();
    expect(r04Trusted).toMatchObject({ status: 503, code: "LLM_UNAVAILABLE", method: "GET", route: "/r04-trusted" });

    // Exact static event correlation for R05 & R06
    const untrustedDirect = run.logs.find((x) => x.msg === "direct_untrusted_err_event");
    expect(untrustedDirect).toBeTruthy();
    expect(untrustedDirect!.err).toEqual({ type: "Error", message: "[REDACTED]", stack: "" });

    const trustedDirect = run.logs.find((x) => x.msg === "direct_trusted_control_event");
    expect(trustedDirect).toBeTruthy();
    expect(trustedDirect!.err).toEqual({ type: "TypeError", message: "[REDACTED]", stack: "", code: "ECONNRESET", status: 503 });

    const nullDirect = run.logs.find((x) => x.msg === "direct_null_err_event");
    expect(nullDirect).toBeTruthy();
    const undefDirect = run.logs.find((x) => x.msg === "direct_undef_err_event");
    expect(undefDirect).toBeTruthy();
  });
});
