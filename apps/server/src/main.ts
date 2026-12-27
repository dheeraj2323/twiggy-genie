import { existsSync } from "node:fs";
import path from "node:path";
import fastifyStatic from "@fastify/static";
import { createConversationGateway } from "./agent/conversationGateway.ts";
import { ProviderHealthManager } from "./agent/failover.ts";
import { genieService } from "./agent/genie.ts";
import { makeProvider } from "./agent/provider.ts";
import { registerChat } from "./chat.ts";
import { offsetClock, systemClock } from "./clock.ts";
import {
  databaseUrl,
  loadEnv,
  readConfig,
  ROOT,
  validateOpenAILiveConfig,
  validateProviderChainConfig,
} from "./config.ts";
import { makePool, migrate } from "./db.ts";
import { createOpenAILiveService } from "./domain/openaiLive.ts";
import { buildApp } from "./http.ts";
import { registerMcp } from "./mcp.ts";
import { seed } from "./seed.ts";
import { createServices } from "./services.ts";

loadEnv();
const cfg = readConfig(), pool = makePool(databaseUrl(cfg));
const chain = validateProviderChainConfig(cfg);
validateOpenAILiveConfig(cfg);
await migrate(pool); await seed(pool);
const providerHealth = new ProviderHealthManager({ defaultCooldownMs: cfg.AI_PROVIDER_COOLDOWN_MS });
const s = createServices(pool, cfg.TEST_CLOCK_START ? offsetClock(cfg.TEST_CLOCK_START) : systemClock, cfg, { providerHealth });
const provider = makeProvider(cfg, { health: providerHealth }), genie = genieService(s, provider, { interactive: true });
const gateway = createConversationGateway(genie);
const liveVoice = createOpenAILiveService(s, gateway);
const app = await buildApp(s, {
  logger: true,
  extend: async (a, requireUser) => {
    registerMcp(a, s);
    registerChat(a, requireUser, genie, cfg.RATE_LIMITS === "on", { gateway, liveVoice });
    const web = path.join(ROOT, "apps/web/dist");
    if (existsSync(web)) {
      await a.register(fastifyStatic, { root: web }); // one-process mode after `npm run build`
      a.get("/group/:token", async (_req, reply) => reply.sendFile("index.html"));
    }
  },
});
await app.listen({ port: cfg.PORT, host: cfg.HOST });
const chainDesc = chain.map((t) => `${t.provider}/${t.model}`).join(" -> ");
app.log.info(
  `HOURS_MODE=${cfg.HOURS_MODE} LLM=${chainDesc} FAILOVER=${cfg.AI_FAILOVER_ENABLED} VOICE_PROVIDER=${cfg.VOICE_PROVIDER} OPENAI_LIVE_ENABLED=${cfg.OPENAI_LIVE_ENABLED}${cfg.TEST_CLOCK_START ? ` TEST_CLOCK_START=${cfg.TEST_CLOCK_START}` : ""}`,
);
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.once(sig, async () => {
    liveVoice.closeAll();
    await app.close();
    await pool.end();
    process.exit(0);
  });
}
