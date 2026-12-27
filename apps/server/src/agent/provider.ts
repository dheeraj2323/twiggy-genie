// Provider-neutral model interface. Agent logic depends only on this file.
import { setTimeout as delay } from "node:timers/promises";
import { hasProviderCredential, requiredKeyForProvider, resolveProviderChain, type Config, type ProviderKind } from "../config.ts";
import { AppError } from "../errors.ts";
import { safeHttpStatus, safeProviderName } from "../logging.ts";
import { anthropicProvider } from "./anthropic.ts";
import {
  classifyProviderError,
  createFailoverProvider,
  extractErrorDetail,
  ProviderFailureError,
  ProviderHealthManager,
  type FailoverCandidate,
  type FailoverLogger,
  type FailoverTelemetry,
} from "./failover.ts";
import { geminiProvider } from "./gemini.ts";

export interface ToolSpec { name: string; description: string; inputSchema: any }
export interface ToolCall { id: string; name: string; args: Record<string, unknown> }
export interface ToolResult { callId: string; name: string; ok: boolean; result: unknown }
export type Message =
  | { role: "user"; text: string }
  /** `raw` keeps the provider's own output (e.g. thought signatures) so it can be replayed unchanged for the same provider/model. */
  | { role: "assistant"; text: string; toolCalls: ToolCall[]; raw?: { provider: string; model?: string; data: unknown } }
  | { role: "tool"; results: ToolResult[] };
export interface Usage { input: number; output: number }
export interface GenerateRequest {
  signal?: AbortSignal;
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  context?: { toolsAlreadyExecuted?: boolean };
}
/** `waitMs` is time spent queueing for the configured request rate, not model time. */
export interface Reply {
  waitMs?: number;
  text: string;
  toolCalls: ToolCall[];
  raw?: { provider: string; model?: string; data: unknown };
  usage: Usage;
  provider?: string;
  model?: string;
  failover?: FailoverTelemetry;
}
export interface Provider { name: string; model: string; generate(r: GenerateRequest): Promise<Reply> }

/** Spaces requests so that no more than `rpm` start in any 60 seconds (per server process). */
export function paced(p: Provider, rpm: number, windowMs = 60_000): Provider {
  let next = 0;
  return { ...p, async generate(r) {
    const now = Date.now(), at = Math.max(now, next); next = at + windowMs / rpm;
    if (at > now) await delay(at - now, undefined, { signal: r.signal });
    r.signal?.throwIfAborted();
    const reply = await p.generate(r);
    return { ...reply, waitMs: (reply.waitMs ?? 0) + at - now };
  } };
}

function buildTargetProvider(c: Config, provider: ProviderKind, model: string, singleTarget: boolean): Provider {
  const envKey = requiredKeyForProvider(provider);
  if (!hasProviderCredential(c, provider)) {
    return {
      name: provider,
      model: "none",
      generate: async () => {
        throw new AppError("LLM_NOT_CONFIGURED", `Genie is not configured: set ${envKey} in .env and restart the server`, 503);
      },
    };
  }
  const base =
    provider === "anthropic"
      ? anthropicProvider(c.ANTHROPIC_API_KEY!, model, undefined, { maxRetries: singleTarget ? 2 : 0 })
      : geminiProvider(c.GEMINI_API_KEY!, model, undefined, { maxRetries: singleTarget ? 2 : 0 });
  return c.LLM_MAX_RPM ? paced(base, c.LLM_MAX_RPM) : base;
}

export function makeProvider(
  c: Config,
  opts: { health?: ProviderHealthManager; logger?: FailoverLogger } = {},
): Provider {
  const chain = resolveProviderChain(c);
  if (chain.length === 1) {
    const only = chain[0];
    return buildTargetProvider(c, only.provider, only.model, true);
  }
  const candidates: FailoverCandidate[] = chain.map((target) => ({
    target,
    provider: buildTargetProvider(c, target.provider, target.model, false),
  }));
  return createFailoverProvider({
    candidates,
    health: opts.health,
    failoverEnabled: c.AI_FAILOVER_ENABLED,
    defaultCooldownMs: c.AI_PROVIDER_COOLDOWN_MS,
    logger: opts.logger,
  });
}

/** A used-up daily quota: retrying within the turn is pointless. */
export const isDailyQuota = (e: any) => Number(e?.status ?? e?.statusCode) === 429 && /per day/i.test(extractErrorDetail(e));

/** Turns any SDK error into a safe message with structured failover classification. Only safe classification metadata is logged. */
export function providerError(name: string, e: any, defaultCooldownMs = 900_000): AppError {
  const c = classifyProviderError(e, name, defaultCooldownMs);
  const status = safeHttpStatus(Number(e?.status ?? e?.statusCode ?? 0));
  console.error(
    `AI provider request failed: provider=${safeProviderName(name)} status=${status ?? "n/a"} category=${c.category}`,
  );
  if (c.category === "daily_quota_exhausted" || c.category === "model_quota_exhausted") {
    return new ProviderFailureError("LLM_QUOTA_EXHAUSTED", "The AI provider's daily quota for this model is used up.", 503, c);
  }
  if (c.category === "rate_limited") {
    return new ProviderFailureError("LLM_RATE_LIMITED", "The AI provider's rate limit was reached. Try again in a minute.", 503, c);
  }
  if (c.category === "auth_failed" || c.category === "permission_denied") {
    return new ProviderFailureError("LLM_AUTH_FAILED", "The AI provider rejected the configured API key.", 503, c);
  }
  if (c.category === "invalid_request") {
    return new ProviderFailureError("LLM_INVALID_REQUEST", "The AI request could not be processed.", 502, c);
  }
  if (c.category === "safety_refusal") {
    return new ProviderFailureError("LLM_SAFETY_REFUSAL", "The AI provider declined to respond to this request.", 400, c);
  }
  return new ProviderFailureError("LLM_UNAVAILABLE", "The AI provider is not responding properly right now.", 503, c);
}
