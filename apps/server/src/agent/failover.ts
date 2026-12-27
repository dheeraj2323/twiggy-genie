// Provider-agnostic automatic AI model/provider failover, structured error classification,
// and in-memory per-process provider health / circuit breaker.
//
// NOTE on multi-instance deployments:
// ProviderHealthManager stores health/cooldown state in memory for the current server process.
// In single-process development/evaluation this prevents repeated requests to quota-exhausted models.
// Across multiple horizontally scaled server instances, each instance maintains independent health state
// unless backed by a shared store (e.g., Redis or PostgreSQL).
import { AppError } from "../errors.ts";
import type { GenerateRequest, Provider, Reply } from "./provider.ts";

export type ProviderFailureCategory =
  | "daily_quota_exhausted"
  | "model_quota_exhausted"
  | "rate_limited"
  | "service_unavailable"
  | "transient_overload"
  | "transient_network"
  | "auth_failed"
  | "permission_denied"
  | "invalid_request"
  | "safety_refusal"
  | "business_rule"
  | "unknown_non_retryable";

export interface ClassifiedProviderError {
  category: ProviderFailureCategory;
  shouldFailover: boolean;
  markUnhealthy: boolean;
  cooldownMs: number | null;
  status: number | null;
  code: string;
  retryAfterMs: number | null;
  safeSummary: string;
}

export interface ProviderTargetIdentity {
  provider: string;
  model: string;
  slot?: string;
}

export interface FailoverAttemptLog {
  provider: string;
  model: string;
  outcome: "succeeded" | "failed" | "skipped_unhealthy";
  category?: ProviderFailureCategory;
  status?: number | null;
  durationMs: number;
  unhealthyUntil?: number;
}

export interface FailoverTelemetry {
  used: boolean;
  primary: ProviderTargetIdentity;
  selected: ProviderTargetIdentity;
  failoverCount: number;
  durationMs: number;
  toolsAlreadyExecuted: boolean;
  attempts: FailoverAttemptLog[];
}

export class ProviderFailureError extends AppError {
  readonly classification: ClassifiedProviderError;
  constructor(code: string, message: string, status: number, classification: ClassifiedProviderError) {
    super(code, message, status);
    this.classification = classification;
  }
}

export class ProviderChainExhaustedError extends AppError {
  readonly attempts: FailoverAttemptLog[];
  readonly failoverCount: number;
  readonly allQuotaExhausted: boolean;
  constructor(attempts: FailoverAttemptLog[], failoverCount: number) {
    const failedAttempts = attempts.filter((a) => a.outcome === "failed" || a.outcome === "skipped_unhealthy");
    const allQuota =
      failedAttempts.length > 0 &&
      failedAttempts.every(
        (a) => a.category === "daily_quota_exhausted" || a.category === "model_quota_exhausted",
      );
    // Preserve LLM_QUOTA_EXHAUSTED code when every candidate failed due to quota exhaustion
    // so existing evaluator early-skip behavior remains intact, while keeping the user message friendly.
    super(
      allQuota ? "LLM_QUOTA_EXHAUSTED" : "LLM_UNAVAILABLE",
      "Genie is temporarily unavailable. Please try again shortly.",
      503,
    );
    this.attempts = attempts;
    this.failoverCount = failoverCount;
    this.allQuotaExhausted = allQuota;
  }
}

const MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000; // Cap at 24h to guard against malformed reset headers
const TRANSIENT_RATE_LIMIT_COOLDOWN_MS = 60_000;
const TRANSIENT_OUTAGE_COOLDOWN_MS = 60_000;
const TRANSIENT_NETWORK_COOLDOWN_MS = 30_000;
const LONG_QUOTA_THRESHOLD_MS = 5 * 60 * 1000; // >= 5 min retry delay implies daily/long-window quota

export const SECRET_PATTERN = /(AIza|AQ\.|sk-ant-|Bearer\s+)[\w.-]+/gi;

export function redactSecrets(input: string): string {
  return input.replace(SECRET_PATTERN, "[redacted]");
}

/** Extracts text detail from SDK errors without exposing secrets. */
export function extractErrorDetail(e: unknown): string {
  const err = e as Record<string, unknown> | null | undefined;
  const msg = String(err?.message ?? e ?? "");
  const body = typeof err?.body === "string" ? err.body.replace(/\s+/g, " ") : "";
  const nestedMsg =
    err?.error && typeof err.error === "object" && "message" in err.error
      ? String((err.error as { message?: unknown }).message ?? "")
      : "";
  const parts = [msg, nestedMsg, body].filter(Boolean);
  const combined = parts.reduce((acc, part) => (acc.includes(part) ? acc : `${acc} ${part}`.trim()), "");
  return redactSecrets(combined);
}

/** Parses Retry-After headers, Google RetryInfo.retryDelay, or structured duration strings into ms. */
export function extractRetryAfterMs(e: unknown): number | null {
  const err = e as Record<string, any> | null | undefined;
  if (!err || typeof err !== "object") return null;

  if (typeof err.retryAfterMs === "number" && Number.isFinite(err.retryAfterMs) && err.retryAfterMs > 0) {
    return Math.min(Math.round(err.retryAfterMs), MAX_COOLDOWN_MS);
  }

  // 1. Standard HTTP headers (Map / Headers / plain object)
  const headers = err.headers ?? err.response?.headers;
  const readHeader = (name: string): string | null => {
    if (!headers) return null;
    if (typeof headers.get === "function") return headers.get(name) ?? headers.get(name.toLowerCase()) ?? null;
    const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
    return key && headers[key] != null ? String(headers[key]) : null;
  };

  const retryAfter = readHeader("retry-after");
  if (retryAfter) {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs) && secs > 0) return Math.min(Math.round(secs * 1000), MAX_COOLDOWN_MS);
    const asDate = Date.parse(retryAfter);
    if (Number.isFinite(asDate) && asDate > Date.now()) {
      return Math.min(Math.round(asDate - Date.now()), MAX_COOLDOWN_MS);
    }
  }

  // 2. Structured Google RPC error details (RetryInfo)
  const details: unknown[] = Array.isArray(err.errorDetails)
    ? err.errorDetails
    : Array.isArray(err.details)
      ? err.details
      : Array.isArray(err.error?.details)
        ? err.error.details
        : [];
  for (const d of details) {
    if (d && typeof d === "object") {
      const retryDelay = (d as Record<string, unknown>).retryDelay;
      if (typeof retryDelay === "string") {
        const parsed = parseDurationMs(retryDelay);
        if (parsed) return Math.min(parsed, MAX_COOLDOWN_MS);
      }
    }
  }

  // 3. Explicit provider retry duration in error message (e.g., "Please retry in 22h51m35s" or "retry in 45s")
  const detail = extractErrorDetail(e);
  const m = /retry\s+in\s+((?:\d+h)?(?:\d+m)?(?:\d+(?:\.\d+)?s)?)/i.exec(detail);
  if (m && m[1]) {
    const parsed = parseDurationMs(m[1]);
    if (parsed) return Math.min(parsed, MAX_COOLDOWN_MS);
  }

  return null;
}

function parseDurationMs(text: string): number | null {
  const s = text.trim();
  if (!s) return null;
  let total = 0;
  let matched = false;
  const h = /(\d+(?:\.\d+)?)h/i.exec(s);
  if (h) { total += Number(h[1]) * 3600_000; matched = true; }
  const m = /(\d+(?:\.\d+)?)m(?!s)/i.exec(s);
  if (m) { total += Number(m[1]) * 60_000; matched = true; }
  const sec = /(\d+(?:\.\d+)?)s/i.exec(s);
  if (sec) { total += Number(sec[1]) * 1000; matched = true; }
  return matched && total > 0 ? Math.round(total) : null;
}

function hasQuotaFailureMetadata(e: any): { daily: boolean; modelQuota: boolean } {
  const details: unknown[] = Array.isArray(e?.errorDetails)
    ? e.errorDetails
    : Array.isArray(e?.details)
      ? e.details
      : Array.isArray(e?.error?.details)
        ? e.error.details
        : [];
  let daily = false;
  let modelQuota = false;
  for (const d of details) {
    if (!d || typeof d !== "object") continue;
    const rec = d as Record<string, unknown>;
    const type = String(rec["@type"] ?? rec.type ?? "");
    if (/QuotaFailure/i.test(type) || Array.isArray(rec.violations)) {
      modelQuota = true;
      const violations = Array.isArray(rec.violations) ? rec.violations : [];
      for (const v of violations) {
        const txt = JSON.stringify(v);
        if (/PerDay|Daily|GenerateRequestsPerDay/i.test(txt)) daily = true;
      }
    }
  }
  return { daily, modelQuota };
}

function extractNumericStatus(e: any): number | null {
  const raw = e?.status ?? e?.statusCode ?? e?.error?.code ?? e?.response?.status;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 100 && n <= 599 ? n : null;
}

function extractStructuredCode(e: any): string {
  const candidates = [
    e?.code,
    e?.error?.type,
    e?.error?.status,
    e?.type,
    e?.name,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim();
  }
  return "";
}

const BUSINESS_NON_LLM_CODES = new Set([
  "HARD_LIMIT_EXCEEDED",
  "ALLERGEN_BLOCKED",
  "DIET_VIOLATION",
  "RESTAURANT_CLOSED",
  "DISH_UNAVAILABLE",
  "CONFIRMATION_EXPIRED",
  "CONFIRMATION_CART_MISMATCH",
  "BIG_ORDER_ACK_REQUIRED",
  "CANNOT_CANCEL",
  "VALIDATION_ERROR",
  "UNAUTHORIZED",
  "NOT_FOUND",
  "CONVERSATION_BUSY",
  "MIXED_RESTAURANT",
  "EMPTY_CART",
]);

const TRANSIENT_NET_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "APIConnectionError",
  "APIConnectionTimeoutError",
]);

/**
 * Centralized, structured provider-error classifier.
 * Uses HTTP status codes, SDK error codes/types, gRPC QuotaFailure/RetryInfo metadata,
 * and Retry-After headers rather than fragile string matching alone.
 */
export function classifyProviderError(
  e: unknown,
  _providerName = "provider",
  defaultCooldownMs = 900_000,
): ClassifiedProviderError {
  if (e instanceof ProviderFailureError) {
    return e.classification;
  }

  // Never fail over on domain / business-rule errors
  if (e instanceof AppError) {
    if (BUSINESS_NON_LLM_CODES.has(e.code) || !e.code.startsWith("LLM_")) {
      return {
        category: "business_rule",
        shouldFailover: false,
        markUnhealthy: false,
        cooldownMs: null,
        status: e.status,
        code: e.code,
        retryAfterMs: null,
        safeSummary: `Business rule error (${e.code})`,
      };
    }
    if (e.code === "LLM_SAFETY_REFUSAL") {
      return {
        category: "safety_refusal",
        shouldFailover: false,
        markUnhealthy: false,
        cooldownMs: null,
        status: e.status,
        code: e.code,
        retryAfterMs: null,
        safeSummary: "Model safety refusal",
      };
    }
    if (e.code === "LLM_AUTH_FAILED") {
      return {
        category: "auth_failed",
        shouldFailover: false,
        markUnhealthy: false,
        cooldownMs: null,
        status: 401,
        code: e.code,
        retryAfterMs: null,
        safeSummary: "Provider authentication failure",
      };
    }
    if (e.code === "LLM_INVALID_REQUEST" || e.code === "LLM_NOT_CONFIGURED") {
      return {
        category: "invalid_request",
        shouldFailover: false,
        markUnhealthy: false,
        cooldownMs: null,
        status: e.status,
        code: e.code,
        retryAfterMs: null,
        safeSummary: `Non-retryable configuration/request error (${e.code})`,
      };
    }
    if (e.code === "LLM_QUOTA_EXHAUSTED") {
      return {
        category: "daily_quota_exhausted",
        shouldFailover: true,
        markUnhealthy: true,
        cooldownMs: defaultCooldownMs,
        status: 429,
        code: e.code,
        retryAfterMs: null,
        safeSummary: "Provider quota exhausted",
      };
    }
    if (e.code === "LLM_RATE_LIMITED") {
      return {
        category: "rate_limited",
        shouldFailover: true,
        markUnhealthy: true,
        cooldownMs: Math.min(defaultCooldownMs, TRANSIENT_RATE_LIMIT_COOLDOWN_MS),
        status: 429,
        code: e.code,
        retryAfterMs: null,
        safeSummary: "Provider rate limit reached",
      };
    }
    if (e.code === "LLM_UNAVAILABLE") {
      return {
        category: "service_unavailable",
        shouldFailover: true,
        markUnhealthy: true,
        cooldownMs: Math.min(defaultCooldownMs, TRANSIENT_OUTAGE_COOLDOWN_MS),
        status: 503,
        code: e.code,
        retryAfterMs: null,
        safeSummary: "Provider temporarily unavailable",
      };
    }
  }

  const err = e as Record<string, any> | null | undefined;
  const status = extractNumericStatus(err);
  const structuredCode = extractStructuredCode(err);
  const detail = extractErrorDetail(err);
  const retryAfterMs = extractRetryAfterMs(err);

  // Safety refusal (structured finishReason / blockReason / stop_reason / error type)
  const blockReason = String(err?.blockReason ?? err?.finishReason ?? err?.stop_reason ?? "").toUpperCase();
  if (
    structuredCode === "SAFETY" ||
    structuredCode === "LLM_SAFETY_REFUSAL" ||
    ["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "RECITATION", "REFUSAL"].includes(blockReason)
  ) {
    return {
      category: "safety_refusal",
      shouldFailover: false,
      markUnhealthy: false,
      cooldownMs: null,
      status,
      code: "LLM_SAFETY_REFUSAL",
      retryAfterMs: null,
      safeSummary: "Provider safety refusal",
    };
  }

  // Authentication & permissions (401 / 403) — NEVER fail over silently
  if (
    status === 401 ||
    structuredCode === "authentication_error" ||
    structuredCode === "UNAUTHENTICATED"
  ) {
    return {
      category: "auth_failed",
      shouldFailover: false,
      markUnhealthy: false,
      cooldownMs: null,
      status: status ?? 401,
      code: "LLM_AUTH_FAILED",
      retryAfterMs: null,
      safeSummary: "Provider authentication failed (401)",
    };
  }
  if (
    status === 403 ||
    structuredCode === "permission_error" ||
    structuredCode === "PERMISSION_DENIED"
  ) {
    return {
      category: "permission_denied",
      shouldFailover: false,
      markUnhealthy: false,
      cooldownMs: null,
      status: status ?? 403,
      code: "LLM_AUTH_FAILED",
      retryAfterMs: null,
      safeSummary: "Provider permission denied (403)",
    };
  }

  // Invalid request / schema / application bug (400 / 404 / 422) — NEVER fail over
  if (
    status === 400 ||
    status === 404 ||
    status === 422 ||
    structuredCode === "invalid_request_error" ||
    structuredCode === "INVALID_ARGUMENT" ||
    structuredCode === "FAILED_PRECONDITION"
  ) {
    return {
      category: "invalid_request",
      shouldFailover: false,
      markUnhealthy: false,
      cooldownMs: null,
      status: status ?? 400,
      code: "LLM_INVALID_REQUEST",
      retryAfterMs: null,
      safeSummary: `Invalid AI request (${status ?? structuredCode})`,
    };
  }

  // Quota exhaustion & rate limiting (429 / RESOURCE_EXHAUSTED / rate_limit_error)
  const quotaMeta = hasQuotaFailureMetadata(err);
  if (
    status === 429 ||
    structuredCode === "RESOURCE_EXHAUSTED" ||
    structuredCode === "rate_limit_error" ||
    quotaMeta.daily ||
    quotaMeta.modelQuota
  ) {
    const isDaily =
      quotaMeta.daily ||
      /per day|daily quota|daily limit/i.test(detail) ||
      (retryAfterMs !== null && retryAfterMs >= LONG_QUOTA_THRESHOLD_MS);
    const isModelQuota =
      !isDaily &&
      (quotaMeta.modelQuota || /quota\s+(?:exceeded|exhausted|depleted)|insufficient_quota/i.test(detail));

    if (isDaily) {
      return {
        category: "daily_quota_exhausted",
        shouldFailover: true,
        markUnhealthy: true,
        cooldownMs: retryAfterMs ?? defaultCooldownMs,
        status: status ?? 429,
        code: "LLM_QUOTA_EXHAUSTED",
        retryAfterMs,
        safeSummary: "Daily quota exhausted (429)",
      };
    }
    if (isModelQuota) {
      return {
        category: "model_quota_exhausted",
        shouldFailover: true,
        markUnhealthy: true,
        cooldownMs: retryAfterMs ?? defaultCooldownMs,
        status: status ?? 429,
        code: "LLM_QUOTA_EXHAUSTED",
        retryAfterMs,
        safeSummary: "Model quota exhausted (429)",
      };
    }
    return {
      category: "rate_limited",
      shouldFailover: true,
      markUnhealthy: true,
      cooldownMs: retryAfterMs ?? Math.min(defaultCooldownMs, TRANSIENT_RATE_LIMIT_COOLDOWN_MS),
      status: status ?? 429,
      code: "LLM_RATE_LIMITED",
      retryAfterMs,
      safeSummary: "Temporary per-minute rate limit (429)",
    };
  }

  // Service unavailable / overloaded / transient 5xx infrastructure failures
  if (
    status === 503 ||
    status === 529 ||
    status === 502 ||
    status === 504 ||
    status === 500 ||
    structuredCode === "overloaded_error" ||
    structuredCode === "UNAVAILABLE" ||
    structuredCode === "DEADLINE_EXCEEDED" ||
    structuredCode === "INTERNAL"
  ) {
    const isOverload = status === 529 || structuredCode === "overloaded_error" || /overload|capacity/i.test(detail);
    return {
      category: isOverload ? "transient_overload" : "service_unavailable",
      shouldFailover: true,
      markUnhealthy: true,
      cooldownMs: retryAfterMs ?? Math.min(defaultCooldownMs, TRANSIENT_OUTAGE_COOLDOWN_MS),
      status: status ?? 503,
      code: "LLM_UNAVAILABLE",
      retryAfterMs,
      safeSummary: isOverload
        ? `Provider overloaded (${status ?? "529"})`
        : `Provider temporarily unavailable (${status ?? "503"})`,
    };
  }

  // Transient network / socket / timeout failures
  const causeCode = String(err?.cause?.code ?? "");
  if (
    TRANSIENT_NET_CODES.has(structuredCode) ||
    TRANSIENT_NET_CODES.has(causeCode) ||
    err?.name === "AbortError" ||
    /fetch failed|socket hang up|timed out|timeout/i.test(detail)
  ) {
    return {
      category: "transient_network",
      shouldFailover: true,
      markUnhealthy: true,
      cooldownMs: Math.min(defaultCooldownMs, TRANSIENT_NETWORK_COOLDOWN_MS),
      status,
      code: "LLM_UNAVAILABLE",
      retryAfterMs: null,
      safeSummary: "Transient provider network/timeout error",
    };
  }

  return {
    category: "unknown_non_retryable",
    shouldFailover: false,
    markUnhealthy: false,
    cooldownMs: null,
    status,
    code: "LLM_UNAVAILABLE",
    retryAfterMs: null,
    safeSummary: "Unexpected non-retryable provider error",
  };
}

export interface ProviderHealthEntry {
  provider: string;
  model: string;
  healthy: boolean;
  unhealthyUntil: number | null;
  reason: ProviderFailureCategory | null;
  status: number | null;
  failures: number;
  markedAt: number | null;
}

/**
 * In-memory per-process circuit breaker / provider health tracker.
 * Tracks unhealthy (provider, model) pairs with automatic cooldown recovery.
 */
export class ProviderHealthManager {
  private readonly entries = new Map<string, ProviderHealthEntry>();
  private readonly now: () => number;
  private readonly defaultCooldownMs: number;

  constructor(opts: { now?: () => number; defaultCooldownMs?: number } = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.defaultCooldownMs = opts.defaultCooldownMs ?? 900_000;
  }

  private key(target: ProviderTargetIdentity): string {
    return `${target.provider}:${target.model}`;
  }

  isHealthy(target: ProviderTargetIdentity): boolean {
    const k = this.key(target);
    const entry = this.entries.get(k);
    if (!entry || entry.healthy || entry.unhealthyUntil === null) return true;
    if (this.now() >= entry.unhealthyUntil) {
      this.entries.delete(k);
      return true;
    }
    return false;
  }

  getEntry(target: ProviderTargetIdentity): ProviderHealthEntry | null {
    const k = this.key(target);
    const entry = this.entries.get(k);
    if (!entry) return null;
    if (!entry.healthy && entry.unhealthyUntil !== null && this.now() >= entry.unhealthyUntil) {
      this.entries.delete(k);
      return null;
    }
    return { ...entry };
  }

  markUnhealthy(target: ProviderTargetIdentity, c: ClassifiedProviderError): ProviderHealthEntry {
    const k = this.key(target);
    const prev = this.entries.get(k);
    const now = this.now();
    const cooldown = Math.min(Math.max(1000, c.cooldownMs ?? this.defaultCooldownMs), MAX_COOLDOWN_MS);
    const next: ProviderHealthEntry = {
      provider: target.provider,
      model: target.model,
      healthy: false,
      unhealthyUntil: now + cooldown,
      reason: c.category,
      status: c.status,
      failures: (prev?.failures ?? 0) + 1,
      markedAt: now,
    };
    this.entries.set(k, next);
    return { ...next };
  }

  markHealthy(target: ProviderTargetIdentity): void {
    this.entries.delete(this.key(target));
  }

  snapshot(): ProviderHealthEntry[] {
    const out: ProviderHealthEntry[] = [];
    for (const [k, entry] of this.entries.entries()) {
      if (!entry.healthy && entry.unhealthyUntil !== null && this.now() >= entry.unhealthyUntil) {
        this.entries.delete(k);
        continue;
      }
      out.push({ ...entry });
    }
    return out;
  }

  reset(): void {
    this.entries.clear();
  }
}

export interface FailoverCandidate {
  provider: Provider;
  target: ProviderTargetIdentity;
}

export interface FailoverLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

const defaultLogger: FailoverLogger = {
  info(message, meta) {
    console.info(meta ? `${message} ${JSON.stringify(meta)}` : message);
  },
  warn(message, meta) {
    console.warn(meta ? `${message} ${JSON.stringify(meta)}` : message);
  },
};

export interface FailoverProviderOptions {
  candidates: FailoverCandidate[];
  health?: ProviderHealthManager;
  failoverEnabled?: boolean;
  defaultCooldownMs?: number;
  logger?: FailoverLogger;
}

/**
 * Provider wrapper that executes an ordered primary -> fallback chain with
 * structured error classification, circuit-breaker health skipping, and safe logging.
 */
export function createFailoverProvider(opts: FailoverProviderOptions): Provider & {
  readonly health: ProviderHealthManager;
  readonly candidates: readonly ProviderTargetIdentity[];
  readonly failoverEnabled: boolean;
} {
  if (!opts.candidates.length) {
    throw new Error("createFailoverProvider requires at least one candidate provider");
  }
  const health = opts.health ?? new ProviderHealthManager({ defaultCooldownMs: opts.defaultCooldownMs ?? 900_000 });
  const failoverEnabled = opts.failoverEnabled ?? true;
  const defaultCooldownMs = opts.defaultCooldownMs ?? 900_000;
  const logger = opts.logger ?? defaultLogger;
  const primary = opts.candidates[0].target;

  return {
    name: primary.provider,
    model: primary.model,
    health,
    candidates: opts.candidates.map((c) => ({ ...c.target })),
    failoverEnabled,

    async generate(req: GenerateRequest): Promise<Reply> {
      const startAll = performance.now();
      const toolsAlreadyExecuted = Boolean(req.context?.toolsAlreadyExecuted);
      const attempts: FailoverAttemptLog[] = [];
      const eligibleCandidates = failoverEnabled ? opts.candidates : [opts.candidates[0]];
      let failoverCount = 0;
      let primaryFailureCategory: ProviderFailureCategory | undefined;
      let primaryFailureStatus: number | null | undefined;

      for (let idx = 0; idx < eligibleCandidates.length; idx++) {
        req.signal?.throwIfAborted();
        const candidate = eligibleCandidates[idx];
        const target = candidate.target;

        // Skip candidates currently marked unhealthy in the circuit breaker
        if (!health.isHealthy(target)) {
          const entry = health.getEntry(target);
          attempts.push({
            provider: target.provider,
            model: target.model,
            outcome: "skipped_unhealthy",
            category: entry?.reason ?? undefined,
            status: entry?.status ?? null,
            durationMs: 0,
            unhealthyUntil: entry?.unhealthyUntil ?? undefined,
          });
          if (idx === 0) {
            primaryFailureCategory = entry?.reason ?? "daily_quota_exhausted";
            primaryFailureStatus = entry?.status ?? null;
          }
          if (idx < eligibleCandidates.length - 1) failoverCount++;
          continue;
        }

        const t0 = performance.now();
        try {
          const reply = await candidate.provider.generate(req);
          req.signal?.throwIfAborted();
          const durationMs = Math.round(performance.now() - t0);
          health.markHealthy(target);
          attempts.push({
            provider: target.provider,
            model: target.model,
            outcome: "succeeded",
            durationMs,
          });
          const usedFailover = idx > 0;
          const totalDurationMs = Math.round(performance.now() - startAll);
          if (usedFailover) {
            logger.info(
              `AI_FAILOVER: primary ${primaryFailureCategory ?? "unavailable"}; fallback provider selected successfully.`,
              {
                primary_provider: primary.provider,
                primary_model: primary.model,
                fallback_provider: target.provider,
                fallback_model: target.model,
                failure_category: primaryFailureCategory ?? "unknown",
                http_status: primaryFailureStatus ?? null,
                failover_count: failoverCount,
                duration_ms: totalDurationMs,
                succeeded: true,
                tools_already_executed: toolsAlreadyExecuted,
              },
            );
          }
          return {
            ...reply,
            provider: target.provider,
            model: target.model,
            failover: {
              used: usedFailover,
              primary: { provider: primary.provider, model: primary.model },
              selected: { provider: target.provider, model: target.model },
              failoverCount,
              durationMs: totalDurationMs,
              toolsAlreadyExecuted,
              attempts,
            },
          };
        } catch (err) {
          req.signal?.throwIfAborted();
          const durationMs = Math.round(performance.now() - t0);
          const classification = classifyProviderError(err, target.provider, defaultCooldownMs);
          attempts.push({
            provider: target.provider,
            model: target.model,
            outcome: "failed",
            category: classification.category,
            status: classification.status,
            durationMs,
          });

          if (idx === 0) {
            primaryFailureCategory = classification.category;
            primaryFailureStatus = classification.status;
          }

          // Non-failover errors (auth, invalid request, safety refusal, business rules) must never silently fall back
          if (!classification.shouldFailover) {
            logger.warn(
              `AI_FAILOVER: non-retryable ${classification.category} on ${target.provider}/${target.model}; failover not triggered.`,
              {
                provider: target.provider,
                model: target.model,
                failure_category: classification.category,
                http_status: classification.status,
                duration_ms: durationMs,
                tools_already_executed: toolsAlreadyExecuted,
              },
            );
            throw err;
          }

          if (classification.markUnhealthy) {
            health.markUnhealthy(target, classification);
          }

          if (!failoverEnabled || idx === eligibleCandidates.length - 1) {
            break;
          }

          failoverCount++;
          logger.warn(
            `AI_FAILOVER: ${target.provider}/${target.model} failed (${classification.category}); trying next fallback.`,
            {
              failed_provider: target.provider,
              failed_model: target.model,
              next_provider: eligibleCandidates[idx + 1].target.provider,
              next_model: eligibleCandidates[idx + 1].target.model,
              failure_category: classification.category,
              http_status: classification.status,
              failover_count: failoverCount,
              duration_ms: durationMs,
              tools_already_executed: toolsAlreadyExecuted,
            },
          );
        }
      }

      const totalDurationMs = Math.round(performance.now() - startAll);
      logger.warn("AI_FAILOVER: all configured providers unavailable.", {
        primary_provider: primary.provider,
        primary_model: primary.model,
        failure_category: primaryFailureCategory ?? "unknown",
        http_status: primaryFailureStatus ?? null,
        failover_count: failoverCount,
        duration_ms: totalDurationMs,
        succeeded: false,
        tools_already_executed: toolsAlreadyExecuted,
        attempts: attempts.map((a) => ({
          provider: a.provider,
          model: a.model,
          outcome: a.outcome,
          category: a.category ?? null,
          status: a.status ?? null,
        })),
      });
      throw new ProviderChainExhaustedError(attempts, failoverCount);
    },
  };
}
