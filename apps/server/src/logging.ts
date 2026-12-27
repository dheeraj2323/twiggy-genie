// Dependency-free allowlist helpers for safe operational diagnostic logging.
// Ensures untrusted exception messages, names, codes, provider names, or free-form
// text cannot leak invitation links, credentials, or conversation data into server logs.

const TRUSTED_APP_ERROR_CODES = new Set([
  "INTERNAL",
  "BAD_REQUEST",
  "VALIDATION_ERROR",
  "NOT_FOUND",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "BAD_ORIGIN",
  "RATE_LIMITED",
  "PAYLOAD_TOO_LARGE",
  "CONFLICT",
  "CONCURRENT_MODIFICATION",
  "FEATURE_DISABLED",
  "LLM_NOT_CONFIGURED",
  "LLM_QUOTA_EXHAUSTED",
  "LLM_RATE_LIMITED",
  "LLM_AUTH_FAILED",
  "LLM_INVALID_REQUEST",
  "LLM_SAFETY_REFUSAL",
  "LLM_UNAVAILABLE",
  "PROVIDER_UNAVAILABLE",
  "LIVE_VOICE_UNAVAILABLE",
  "LIVE_SESSION_LIMIT",
  "VOICE_TRANSCRIBE_FAILED",
  "MUTATION_OUTCOME_UNKNOWN",
  "ALLERGEN_BLOCKED",
  "ALLERGEN_UNVERIFIED",
  "DIET_BLOCKED",
  "CART_EMPTY",
  "GROUP_LOCKED",
  "INVITE_EXPIRED",
  "CHECKOUT_CHANNEL_MISMATCH",
  "BIG_ORDER_ACK_REQUIRED",
  "CONFIRMATION_EXPIRED",
  "CONFIRMATION_CART_MISMATCH",
]);

const TRUSTED_RUNTIME_ERROR_CODES = new Set([
  ...TRUSTED_APP_ERROR_CODES,
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "ERR_STREAM_PREMATURE_CLOSE",
  "FST_ERR_CTP_INVALID_JSON_BODY",
  "FST_ERR_CTP_BODY_TOO_LARGE",
  "FST_ERR_VALIDATION",
  "FST_ERR_NOT_FOUND",
  "23505",
  "23503",
  "22P02",
  "40001",
  "40P01",
  "57014",
]);

const TRUSTED_ERROR_TYPES = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "URIError",
  "EvalError",
  "ReferenceError",
  "AppError",
  "ZodError",
  "FastifyError",
  "McpError",
  "ProviderFailureError",
  "ProviderChainExhaustedError",
  "AbortError",
  "TimeoutError",
]);

const TRUSTED_PROVIDERS = new Set(["gemini", "anthropic", "openai"]);

export function safeAppErrorCode(code: unknown, fallback = "INTERNAL"): string {
  return typeof code === "string" && TRUSTED_APP_ERROR_CODES.has(code) ? code : fallback;
}

export function safeOptionalErrorCode(code: unknown): string | undefined {
  return typeof code === "string" && TRUSTED_RUNTIME_ERROR_CODES.has(code) ? code : undefined;
}

export function safeErrorType(name: unknown): string {
  return typeof name === "string" && TRUSTED_ERROR_TYPES.has(name) ? name : "Error";
}

export function safeHttpStatus(status: unknown): number | undefined {
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
}

export function safeProviderName(name: unknown): string {
  if (typeof name !== "string") return "provider";
  const lowered = name.trim().toLowerCase();
  return TRUSTED_PROVIDERS.has(lowered) ? lowered : "provider";
}
