import { existsSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

export const ROOT = path.resolve(import.meta.dirname, "../../..");
export function loadEnv() {
  const f = path.join(ROOT, ".env");
  if (existsSync(f)) process.loadEnvFile(f); // real environment variables win over .env
}
const blank = (v: unknown) => (typeof v === "string" ? (v.trim() === "" ? undefined : v.trim()) : v);
const providerName = z
  .enum(["gemini", "google", "anthropic", "claude"])
  .transform((v): "gemini" | "anthropic" => (v === "google" ? "gemini" : v === "claude" ? "anthropic" : v));
const optProvider = z.preprocess(blank, providerName.optional());
const optModel = z.preprocess(blank, z.string().min(1).optional());
// Require the serialized HTTP(S) origin itself. Normalizing an arbitrary URL
// to its origin would silently drop credentials, paths, queries or fragments.
export function isHttpOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && url.origin === value && !/[*,]/.test(url.hostname);
  } catch { return false; }
}
const mcpOrigins = z.string()
  .transform(value => value.split(",").map(origin => origin.trim()))
  .refine(origins => origins.every(isHttpOrigin), "MCP_ALLOWED_ORIGINS must contain only exact HTTP(S) origins");

const schema = z.object({
  NODE_ENV: z.string().default("development"),
  PG_PORT: z.coerce.number().default(5434),
  PG_PASSWORD: z.preprocess(blank, z.string().optional()),
  DATABASE_URL: z.preprocess(blank, z.string().optional()),
  PORT: z.coerce.number().default(4001),
  HOST: z.string().default("127.0.0.1"),
  WEB_ORIGIN: z.string().default("http://localhost:3001"),
  MCP_ALLOWED_ORIGINS: mcpOrigins.optional(),
  HOURS_MODE: z.enum(["strict", "flag_only"]).default("strict"),
  EVAL_TOKEN_ENABLED: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
  SIM_SPEED: z.coerce.number().positive().default(1),
  RATE_LIMITS: z.enum(["on", "off"]).default("on"),
  // Test/eval only: start the clock at this ISO time; it then advances normally.
  TEST_CLOCK_START: z.preprocess(blank, z.iso.datetime({ offset: true }).optional()),
  LLM_PROVIDER: providerName.default("gemini"),
  GEMINI_API_KEY: z.preprocess(blank, z.string().optional()),
  GEMINI_MODEL: z.string().default("gemini-3.8-flash"),
  LLM_MAX_RPM: z.preprocess(blank, z.coerce.number().positive().optional()),
  ANTHROPIC_API_KEY: z.preprocess(blank, z.string().optional()),
  ANTHROPIC_MODEL: z.string().default("claude-sonnet-5-6"),
  // Provider/model failover configuration (server-side only, optional, backward-compatible)
  AI_FAILOVER_ENABLED: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
  AI_PROVIDER_COOLDOWN_MS: z.preprocess(blank, z.coerce.number().int().positive().default(900_000)),
  AI_PRIMARY_PROVIDER: optProvider,
  AI_PRIMARY_MODEL: optModel,
  AI_FALLBACK_1_PROVIDER: optProvider,
  AI_FALLBACK_1_MODEL: optModel,
  AI_FALLBACK_2_PROVIDER: optProvider,
  AI_FALLBACK_2_MODEL: optModel,
  AI_FALLBACK_3_PROVIDER: optProvider,
  AI_FALLBACK_3_MODEL: optModel,
  AI_FALLBACK_4_PROVIDER: optProvider,
  AI_FALLBACK_4_MODEL: optModel,
  // Bonus features configuration (safe toggles; default enabled)
  GROUP_ORDERS_ENABLED: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
  WEATHER_ENABLED: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
  WEATHER_PROVIDER: z.enum(["open-meteo", "disabled"]).default("open-meteo"),
  WEATHER_CACHE_TTL_MS: z.preprocess(blank, z.coerce.number().int().positive().default(900_000)),
  WEATHER_TIMEOUT_MS: z.preprocess(blank, z.coerce.number().int().positive().default(3_000)),
  // OpenAI GPT-Live 1.2 realtime voice configuration (server-side only; rollback flag defaults to legacy)
  VOICE_PROVIDER: z.enum(["legacy", "openai_live"]).default("legacy"),
  OPENAI_API_KEY: z.preprocess(blank, z.string().optional()),
  OPENAI_LIVE_ENABLED: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  OPENAI_LIVE_MODEL: z.preprocess(blank, z.string().min(1).default("gpt-live-1.2")),
  OPENAI_LIVE_ACKNOWLEDGEMENT_DELAY_MS: z.preprocess(blank, z.coerce.number().int().min(0).max(800).default(800)),
  OPENAI_LIVE_MAX_SESSION_MINUTES: z.preprocess(blank, z.coerce.number().int().min(1).max(60).default(55)),
  VOICE_IDLE_TIMEOUT_MS: z.preprocess(blank, z.coerce.number().int().min(5_000).max(120_000).default(20_000)),
});
export type ProviderKind = "gemini" | "anthropic";
export interface ProviderTarget {
  provider: ProviderKind;
  model: string;
  slot: "primary" | "fallback_1" | "fallback_2" | "fallback_3" | "fallback_4";
}
export type Config = z.infer<typeof schema>;
export function readConfig(env: Record<string, string | undefined> = process.env): Config {
  const c = schema.parse(env);
  if (c.NODE_ENV === "production" && (c.TEST_CLOCK_START || c.RATE_LIMITS === "off"))
    throw new Error("TEST_CLOCK_START and RATE_LIMITS=off are not allowed in production");
  // Catch half-configured fallback slots immediately
  const pairs: [string, ProviderKind | undefined, string | undefined][] = [
    ["AI_FALLBACK_1", c.AI_FALLBACK_1_PROVIDER, c.AI_FALLBACK_1_MODEL],
    ["AI_FALLBACK_2", c.AI_FALLBACK_2_PROVIDER, c.AI_FALLBACK_2_MODEL],
    ["AI_FALLBACK_3", c.AI_FALLBACK_3_PROVIDER, c.AI_FALLBACK_3_MODEL],
    ["AI_FALLBACK_4", c.AI_FALLBACK_4_PROVIDER, c.AI_FALLBACK_4_MODEL],
  ];
  for (const [prefix, prov, mod] of pairs) {
    if ((prov && !mod) || (!prov && mod)) {
      throw new Error(`Incomplete failover config: set both ${prefix}_PROVIDER and ${prefix}_MODEL (or leave both empty)`);
    }
  }
  return c;
}
/** Resolves the ordered, deduplicated provider/model chain from config without modifying source code. */
export function resolveProviderChain(c: Config): ProviderTarget[] {
  const primaryProvider: ProviderKind = c.AI_PRIMARY_PROVIDER ?? c.LLM_PROVIDER;
  const primaryModel = c.AI_PRIMARY_MODEL ?? (primaryProvider === "anthropic" ? c.ANTHROPIC_MODEL : c.GEMINI_MODEL);
  const raw: ProviderTarget[] = [{ provider: primaryProvider, model: primaryModel, slot: "primary" }];
  if (c.AI_FAILOVER_ENABLED) {
    const fallbacks: [ProviderTarget["slot"], ProviderKind | undefined, string | undefined][] = [
      ["fallback_1", c.AI_FALLBACK_1_PROVIDER, c.AI_FALLBACK_1_MODEL],
      ["fallback_2", c.AI_FALLBACK_2_PROVIDER, c.AI_FALLBACK_2_MODEL],
      ["fallback_3", c.AI_FALLBACK_3_PROVIDER, c.AI_FALLBACK_3_MODEL],
      ["fallback_4", c.AI_FALLBACK_4_PROVIDER, c.AI_FALLBACK_4_MODEL],
    ];
    for (const [slot, provider, model] of fallbacks) {
      if (provider && model) raw.push({ provider, model, slot });
    }
  }
  const seen = new Set<string>();
  return raw.filter((t) => {
    const key = `${t.provider}:${t.model}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
export function requiredKeyForProvider(provider: ProviderKind): "GEMINI_API_KEY" | "ANTHROPIC_API_KEY" {
  return provider === "anthropic" ? "ANTHROPIC_API_KEY" : "GEMINI_API_KEY";
}
export function hasProviderCredential(c: Config, provider: ProviderKind): boolean {
  return provider === "anthropic" ? Boolean(c.ANTHROPIC_API_KEY) : Boolean(c.GEMINI_API_KEY);
}
/**
 * Validates provider credentials for every enabled target in the configured failover chain.
 * Called at server startup so misconfigured fallback providers fail clearly without leaking secrets.
 */
export function validateProviderChainConfig(c: Config): ProviderTarget[] {
  const chain = resolveProviderChain(c);
  const missing: string[] = [];
  for (const target of chain) {
    if (!hasProviderCredential(c, target.provider)) {
      const envKey = requiredKeyForProvider(target.provider);
      missing.push(`${target.slot} (${target.provider}/${target.model}) requires ${envKey}`);
    }
  }
  if (missing.length) {
    throw new Error(`Invalid AI provider configuration: ${missing.join("; ")}. Set the required API key(s) in .env or remove the unused fallback slot.`);
  }
  return chain;
}
/**
 * Validates OpenAI GPT-Live configuration at startup when OPENAI_LIVE_ENABLED=true.
 * Fails clearly without leaking any secret value if OPENAI_API_KEY is missing.
 */
export function validateOpenAILiveConfig(c: Config): void {
  if (c.OPENAI_LIVE_ENABLED && !c.OPENAI_API_KEY) {
    throw new Error(
      "Invalid OpenAI Live configuration: OPENAI_LIVE_ENABLED=true requires OPENAI_API_KEY in .env (or set OPENAI_LIVE_ENABLED=false).",
    );
  }
}
export function databaseUrl(c: Config) {
  if (c.DATABASE_URL) return c.DATABASE_URL;
  if (!c.PG_PASSWORD) throw new Error("Set PG_PASSWORD or DATABASE_URL (run `npm run setup`)");
  return `postgres://twiggy:${encodeURIComponent(c.PG_PASSWORD)}@127.0.0.1:${c.PG_PORT}/twiggy_genie_claude`;
}
