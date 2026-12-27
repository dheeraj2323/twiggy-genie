// Private by default. Only an explicit process argument enables the public competition demo.
import { existsSync } from "node:fs";
import path from "node:path";
import fastifyStatic from "@fastify/static";
import { createConversationGateway } from "../apps/server/src/agent/conversationGateway.ts";
import { ProviderHealthManager } from "../apps/server/src/agent/failover.ts";
import { genieService } from "../apps/server/src/agent/genie.ts";
import { makeProvider } from "../apps/server/src/agent/provider.ts";
import { registerChat } from "../apps/server/src/chat.ts";
import { systemClock } from "../apps/server/src/clock.ts";
import { readConfig, ROOT, validateOpenAILiveConfig, validateProviderChainConfig } from "../apps/server/src/config.ts";
import { makePool, migrate } from "../apps/server/src/db.ts";
import { createOpenAILiveService } from "../apps/server/src/domain/openaiLive.ts";
import { buildApp } from "../apps/server/src/http.ts";
import { registerMcp } from "../apps/server/src/mcp.ts";
import { seed } from "../apps/server/src/seed.ts";
import { createServices } from "../apps/server/src/services.ts";
import { stagingAccess } from "./access.mjs";

export async function buildStaging(env, pool, logger = true, { publicDemo = false } = {}) {
  const origin = env.RENDER_EXTERNAL_URL;
  if (!/^https:\/\/[a-z0-9-]+\.onrender\.com$/.test(origin)) {
    throw new Error("An exact HTTPS Render service origin is required");
  }
  const gate = publicDemo ? null : stagingAccess(origin, env.STAGING_ACCESS_KEY);
  const cfg = readConfig({ ...env, NODE_ENV: "production", WEB_ORIGIN: origin, MCP_ALLOWED_ORIGINS: origin,
    HOST: "0.0.0.0", EVAL_TOKEN_ENABLED: publicDemo ? "true" : "false", RATE_LIMITS: "on" });
  const web = path.join(ROOT, "apps/web/dist");
  if (!existsSync(path.join(web, "index.html"))) throw new Error("Web build required");
  validateProviderChainConfig(cfg);
  validateOpenAILiveConfig(cfg);
  await migrate(pool);
  await seed(pool);
  const health = new ProviderHealthManager({ defaultCooldownMs: cfg.AI_PROVIDER_COOLDOWN_MS });
  const s = createServices(pool, systemClock, cfg, { providerHealth: health });
  const genie = genieService(s, makeProvider(cfg, { health }), { interactive: true });
  const gateway = createConversationGateway(genie);
  const liveVoice = createOpenAILiveService(s, gateway);
  const app = await buildApp(s, {
    logger,
    extend: async (a, requireUser) => {
      if (gate) gate(a);
      else {
        // The public web shell and evaluator share the normal per-user app.
        // Preserve the response policy without installing any staging sessions.
        a.addHook("onRequest", async (req, reply) => {
          reply.header("cache-control", "private, no-store").header("x-robots-tag", "noindex, nofollow");
          if (req.raw.url !== "/healthz" && req.headers.host !== new URL(origin).host) {
            return reply.code(403).send();
          }
        });
      }
      registerMcp(a, s);
      registerChat(a, requireUser, genie, true, { gateway, liveVoice });
      await a.register(fastifyStatic, { root: web, cacheControl: false });
      a.get("/group/:token", async (_req, reply) => reply.sendFile("index.html"));
    }
  });
  app.addHook("preClose", async () => { liveVoice.closeAll(); });
  await app.ready();
  if (publicDemo) {
    // Check the reviewer entry point and both authentication boundaries.
    // Use no credentials and create no accounts during startup.
    const headers = { host: new URL(origin).host };
    const home = await app.inject({ url: "/", headers });
    const privateProfile = await app.inject({ url: "/api/profile", headers });
    const mcp = await app.inject({ url: "/mcp", method: "POST", headers, payload: {} });
    if (home.statusCode !== 200 || !home.body.includes("/assets/") ||
        privateProfile.statusCode !== 401 || privateProfile.json().error.code !== "UNAUTHENTICATED" ||
        mcp.statusCode !== 401 || !mcp.headers["www-authenticate"] || !cfg.EVAL_TOKEN_ENABLED) {
      throw new Error("Reviewer access or application authentication failed");
    }
    return { app, cfg };
  }
  // Verify the root hook covers both pre-existing REST and newly registered routes before binding.
  for (const url of ["/index.html", "/api/profile", "/api/voice/config", "/mcp"]) {
    const res = await app.inject({ url, headers: { host: new URL(origin).host } });
    if (res.statusCode !== 401 || res.json()?.error?.code !== "STAGING_SIGN_IN_REQUIRED") {
      throw new Error("Refusing to serve an unprotected staging route");
    }
  }
  // Include browser form encoding in readiness. These in-process probes never leave Fastify.
  const headers = { host: new URL(origin).host, origin, "content-type": "application/x-www-form-urlencoded" };
  const login = await app.inject({ method: "POST", url: "/__staging/session", headers,
    payload: new URLSearchParams({ password: env.STAGING_ACCESS_KEY }).toString() });
  const cookie = login.headers["set-cookie"]?.split(";")[0];
  if (login.statusCode !== 303 || !cookie) throw new Error("Staging sign-in check failed");
  const home = await app.inject({ url: "/index.html", headers: { host: headers.host, cookie } });
  const logout = await app.inject({ method: "POST", url: "/__staging/logout",
    headers: { ...headers, cookie }, payload: "logout=1" });
  if (home.statusCode !== 200 || logout.statusCode !== 303 || !logout.headers["set-cookie"]?.includes("Max-Age=0")) {
    throw new Error("Staging session check failed");
  }
  return { app, cfg };
}

async function main() {
  const env = process.env;
  const db = new URL(env.DATABASE_URL);
  if (!/^postgres(ql)?:$/.test(db.protocol) || !/^dpg-[a-z0-9-]+$/.test(db.hostname) ||
      !/^\/twiggy_stage(?:_[a-z0-9]+)?$/.test(db.pathname) || !db.password) {
    throw new Error("Dedicated internal staging database required");
  }
  const pool = makePool(env.DATABASE_URL);
  try {
    const publicDemo = process.argv.length === 3 && process.argv[2] === "--public-demo";
    const { app, cfg } = await buildStaging(env, pool, true, { publicDemo });
    await app.listen({ port: cfg.PORT, host: cfg.HOST });
    const shutdown = async () => { await app.close(); await pool.end(); };
    for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, shutdown);
  } catch {
    await pool.end();
    throw new Error("Staging startup failed");
  }
}
if (import.meta.main) main().catch(() => {
  console.error("Staging stopped. Check access key, origin, build, internal database and provider configuration.");
  process.exit(1);
});
