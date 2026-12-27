// Comprehensive AI provider/model failover, circuit-breaker, MCP tool safety,
// SSE streaming, and voice transcription failover regression suite (Part 11 items 1-21).
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { anthropicProvider } from "../src/agent/anthropic.ts";
import {
  classifyProviderError,
  createFailoverProvider,
  ProviderChainExhaustedError,
  ProviderHealthManager,
  type FailoverLogger,
} from "../src/agent/failover.ts";
import { geminiProvider } from "../src/agent/gemini.ts";
import { genieService, type GenieEvent } from "../src/agent/genie.ts";
import { makeProvider, providerError, type Message, type Provider } from "../src/agent/provider.ts";
import { registerChat } from "../src/chat.ts";
import { readConfig, resolveProviderChain, validateProviderChainConfig } from "../src/config.ts";
import { geminiVoiceTranscriber, voiceService } from "../src/domain/voice.ts";
import { AppError } from "../src/errors.ts";
import { buildApp, COOKIE } from "../src/http.ts";
import { DINNER, setup } from "./helpers.ts";

const { pool, clock, s, user, dish } = setup();
beforeEach(() => clock.set(DINNER));
afterAll(() => pool.end());

type ScriptStep = string | [string, Record<string, unknown>][] | Error | (() => Promise<never> | never);

function mockProvider(name: string, model: string, steps: ScriptStep[]) {
  const seen: { messages: Message[]; tools: string[]; system: string }[] = [];
  let calls = 0;
  let seq = 0;
  const provider: Provider = {
    name,
    model,
    async generate(r) {
      calls++;
      seen.push({ messages: structuredClone(r.messages), tools: r.tools.map((t) => t.name), system: r.system });
      const next = steps.shift();
      if (next === undefined) throw new Error(`${name}/${model} script ran out`);
      if (typeof next === "function") return await next();
      if (next instanceof Error) throw next;
      return {
        text: typeof next === "string" ? next : "",
        toolCalls: typeof next === "string" ? [] : next.map(([toolName, args]) => ({ id: `${name}_${++seq}`, name: toolName, args })),
        usage: { input: 10, output: 5 },
      };
    },
  };
  return { provider, seen, callCount: () => calls };
}

function makeSilentLogger() {
  const logs: { level: "info" | "warn"; message: string; meta?: Record<string, unknown> }[] = [];
  const logger: FailoverLogger = {
    info(message, meta) { logs.push({ level: "info", message, meta }); },
    warn(message, meta) { logs.push({ level: "warn", message, meta }); },
  };
  return { logger, logs };
}

const quota429 = (retry = "22h51m35s") =>
  Object.assign(new Error(`Rate limit exceeded (limit: 20 requests per day on Free Tier). Please retry in ${retry}`), {
    status: 429,
    errorDetails: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel" }] }],
  });

const rpm429 = (retryAfterSec = "30") =>
  Object.assign(new Error("Too many requests per minute"), {
    status: 429,
    headers: { "retry-after": retryAfterSec },
  });

const outage503 = () =>
  Object.assign(new Error("Service temporarily unavailable"), { status: 503, code: "UNAVAILABLE" });

const auth401 = () =>
  Object.assign(new Error("Invalid API key AIzaSySECRET_SHOULD_NOT_LEAK_12345"), { status: 401, code: "UNAUTHENTICATED" });

const invalid400 = () =>
  Object.assign(new Error("Invalid request schema: unsupported parameter"), { status: 400, type: "invalid_request_error" });

const safetyRefusal = () =>
  Object.assign(new Error("Blocked by safety filters"), { finishReason: "SAFETY" });

describe("failover configuration and startup validation", () => {
  it("resolves ordered deduplicated chain and normalizes google/claude aliases", () => {
    const cfg = readConfig({
      GEMINI_API_KEY: "test-g",
      ANTHROPIC_API_KEY: "test-a",
      AI_PRIMARY_PROVIDER: "google",
      AI_PRIMARY_MODEL: "gemini-3.5-flash-lite",
      AI_FALLBACK_1_PROVIDER: "gemini",
      AI_FALLBACK_1_MODEL: "gemini-3.8-flash",
      AI_FALLBACK_2_PROVIDER: "claude",
      AI_FALLBACK_2_MODEL: "claude-sonnet-5-6",
      AI_FALLBACK_3_PROVIDER: "gemini",
      AI_FALLBACK_3_MODEL: "gemini-3.8-flash", // duplicate
    });
    const chain = resolveProviderChain(cfg);
    expect(chain.map((c) => `${c.provider}/${c.model}`)).toEqual([
      "gemini/gemini-3.5-flash-lite",
      "gemini/gemini-3.8-flash",
      "anthropic/claude-sonnet-5-6",
    ]);
    expect(validateProviderChainConfig(cfg)).toHaveLength(3);
  });

  it("fails clearly when an enabled fallback provider is missing credentials", () => {
    const cfg = readConfig({
      GEMINI_API_KEY: "test-g",
      AI_FALLBACK_1_PROVIDER: "anthropic",
      AI_FALLBACK_1_MODEL: "claude-sonnet-5-6",
    });
    expect(() => validateProviderChainConfig(cfg)).toThrow(/ANTHROPIC_API_KEY/);
  });

  it("rejects half-configured fallback slots", () => {
    expect(() => readConfig({ AI_FALLBACK_1_PROVIDER: "gemini" })).toThrow(/Incomplete failover config/);
  });

  it("allows disabling failover via AI_FAILOVER_ENABLED=false", () => {
    const cfg = readConfig({
      GEMINI_API_KEY: "test-g",
      GEMINI_MODEL: "gemini-3.5-flash-lite",
      AI_FAILOVER_ENABLED: "false",
      AI_FALLBACK_1_PROVIDER: "anthropic",
      AI_FALLBACK_1_MODEL: "claude-sonnet-5-6",
    });
    const chain = resolveProviderChain(cfg);
    expect(chain).toHaveLength(1);
    expect(chain[0]).toMatchObject({ provider: "gemini", model: "gemini-3.5-flash-lite" });
    expect(() => validateProviderChainConfig(cfg)).not.toThrow();
  });

  it("builds a working FailoverProvider from makeProvider when fallbacks are configured", () => {
    const cfg = readConfig({
      GEMINI_API_KEY: "test-g",
      GEMINI_MODEL: "gemini-3.5-flash-lite",
      AI_FALLBACK_1_PROVIDER: "gemini",
      AI_FALLBACK_1_MODEL: "gemini-3.8-flash",
    });
    const p = makeProvider(cfg);
    expect(p.name).toBe("gemini");
    expect(p.model).toBe("gemini-3.5-flash-lite");
  });
});

describe("provider failover and circuit breaker (items 1-10)", () => {
  it("1. primary provider succeeds without invoking fallback", async () => {
    const primary = mockProvider("gemini", "gemini-3.5-flash-lite", ["Hello from primary"]);
    const fallback = mockProvider("gemini", "gemini-3.8-flash", ["Hello from fallback"]);
    const { logger, logs } = makeSilentLogger();
    const fp = createFailoverProvider({
      candidates: [
        { target: { provider: "gemini", model: "gemini-3.5-flash-lite" }, provider: primary.provider },
        { target: { provider: "gemini", model: "gemini-3.8-flash" }, provider: fallback.provider },
      ],
      logger,
    });
    const reply = await fp.generate({ system: "s", messages: [{ role: "user", text: "hi" }], tools: [] });
    expect(reply.text).toBe("Hello from primary");
    expect(reply.model).toBe("gemini-3.5-flash-lite");
    expect(reply.failover?.used).toBe(false);
    expect(primary.callCount()).toBe(1);
    expect(fallback.callCount()).toBe(0);
    expect(logs).toHaveLength(0);
  });

  it("2. primary daily quota exhausted triggers fallback and logs safely without secrets", async () => {
    const primary = mockProvider("gemini", "gemini-3.5-flash-lite", [quota429()]);
    const fallback = mockProvider("gemini", "gemini-3.8-flash", ["Here are vegetarian restaurants."]);
    const { logger, logs } = makeSilentLogger();
    const fp = createFailoverProvider({
      candidates: [
        { target: { provider: "gemini", model: "gemini-3.5-flash-lite" }, provider: primary.provider },
        { target: { provider: "gemini", model: "gemini-3.8-flash" }, provider: fallback.provider },
      ],
      logger,
    });
    const reply = await fp.generate({ system: "s", messages: [{ role: "user", text: "veg food" }], tools: [] });
    expect(reply.text).toBe("Here are vegetarian restaurants.");
    expect(reply.model).toBe("gemini-3.8-flash");
    expect(reply.failover?.used).toBe(true);
    expect(reply.failover?.failoverCount).toBe(1);
    expect(logs.some((l) => l.message.includes("AI_FAILOVER:"))).toBe(true);
    expect(JSON.stringify(logs)).not.toMatch(/AIza|sk-ant-|secret/i);
  });

  it("3. primary HTTP 429 per-minute rate limit vs daily quota classified distinctly", async () => {
    const cRpm = classifyProviderError(rpm429("25"), "gemini", 900_000);
    const cDaily = classifyProviderError(quota429("22h51m35s"), "gemini", 900_000);
    expect(cRpm.category).toBe("rate_limited");
    expect(cRpm.shouldFailover).toBe(true);
    expect(cRpm.cooldownMs).toBe(25_000);
    expect(cDaily.category).toBe("daily_quota_exhausted");
    expect(cDaily.shouldFailover).toBe(true);
    expect(cDaily.cooldownMs).toBeGreaterThan(20 * 3600_000);

    const primary = mockProvider("gemini", "gemini-3.5-flash-lite", [rpm429("25")]);
    const fallback = mockProvider("anthropic", "claude-sonnet-5-6", ["Fallback handled 429."]);
    const { logger } = makeSilentLogger();
    const fp = createFailoverProvider({
      candidates: [
        { target: { provider: "gemini", model: "gemini-3.5-flash-lite" }, provider: primary.provider },
        { target: { provider: "anthropic", model: "claude-sonnet-5-6" }, provider: fallback.provider },
      ],
      logger,
    });
    const reply = await fp.generate({ system: "s", messages: [{ role: "user", text: "hi" }], tools: [] });
    expect(reply.provider).toBe("anthropic");
    expect(reply.model).toBe("claude-sonnet-5-6");
    expect(reply.failover?.used).toBe(true);
  });

  it("4. primary temporary 503 triggers fallback cleanly", async () => {
    const primary = mockProvider("gemini", "gemini-3.5-flash-lite", [outage503()]);
    const fallback = mockProvider("gemini", "gemini-3.8-flash", ["Recovered after 503."]);
    const { logger } = makeSilentLogger();
    const fp = createFailoverProvider({
      candidates: [
        { target: { provider: "gemini", model: "gemini-3.5-flash-lite" }, provider: primary.provider },
        { target: { provider: "gemini", model: "gemini-3.8-flash" }, provider: fallback.provider },
      ],
      logger,
    });
    const reply = await fp.generate({ system: "s", messages: [{ role: "user", text: "hi" }], tools: [] });
    expect(reply.text).toBe("Recovered after 503.");
    expect(reply.failover?.used).toBe(true);
  });

  it("5. primary invalid credentials (401/403): NO silent fallback", async () => {
    const primary = mockProvider("gemini", "gemini-3.5-flash-lite", [auth401()]);
    const fallback = mockProvider("gemini", "gemini-3.8-flash", ["Should never run"]);
    const { logger } = makeSilentLogger();
    const fp = createFailoverProvider({
      candidates: [
        { target: { provider: "gemini", model: "gemini-3.5-flash-lite" }, provider: primary.provider },
        { target: { provider: "gemini", model: "gemini-3.8-flash" }, provider: fallback.provider },
      ],
      logger,
    });
    await expect(fp.generate({ system: "s", messages: [{ role: "user", text: "hi" }], tools: [] })).rejects.toThrow(/Invalid API key/);
    expect(fallback.callCount()).toBe(0);
    // Also verify wrapped providerError classifies 401/403 as non-failover without leaking secret
    const errLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const wrapped = providerError("gemini", auth401());
    errLog.mockRestore();
    expect(wrapped.code).toBe("LLM_AUTH_FAILED");
    expect(classifyProviderError(wrapped, "gemini").shouldFailover).toBe(false);
    expect(wrapped.message).not.toContain("SECRET_SHOULD_NOT_LEAK");
  });

  it("6. invalid request (400): NO fallback", async () => {
    const primary = mockProvider("gemini", "gemini-3.5-flash-lite", [invalid400()]);
    const fallback = mockProvider("gemini", "gemini-3.8-flash", ["Should never run"]);
    const { logger } = makeSilentLogger();
    const fp = createFailoverProvider({
      candidates: [
        { target: { provider: "gemini", model: "gemini-3.5-flash-lite" }, provider: primary.provider },
        { target: { provider: "gemini", model: "gemini-3.8-flash" }, provider: fallback.provider },
      ],
      logger,
    });
    await expect(fp.generate({ system: "s", messages: [{ role: "user", text: "hi" }], tools: [] })).rejects.toThrow(/Invalid request/);
    expect(fallback.callCount()).toBe(0);
    expect(classifyProviderError(invalid400(), "gemini").shouldFailover).toBe(false);
  });

  it("7. safety refusal: NO fallback (never bypasses safety by switching models)", async () => {
    const primary = mockProvider("gemini", "gemini-3.5-flash-lite", [safetyRefusal()]);
    const fallback = mockProvider("anthropic", "claude-sonnet-5-6", ["Should never run"]);
    const { logger } = makeSilentLogger();
    const fp = createFailoverProvider({
      candidates: [
        { target: { provider: "gemini", model: "gemini-3.5-flash-lite" }, provider: primary.provider },
        { target: { provider: "anthropic", model: "claude-sonnet-5-6" }, provider: fallback.provider },
      ],
      logger,
    });
    await expect(fp.generate({ system: "s", messages: [{ role: "user", text: "unsafe" }], tools: [] })).rejects.toThrow(/safety/);
    expect(fallback.callCount()).toBe(0);

    // Also verify Anthropic stop_reason="refusal" and Gemini SAFETY interaction fail without failover
    const errLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const anth = anthropicProvider("k", "m", {
      messages: { create: async () => ({ stop_reason: "refusal", content: [], usage: { input_tokens: 1, output_tokens: 0 } }) },
    } as any);
    await expect(anth.generate({ system: "s", messages: [], tools: [] })).rejects.toMatchObject({ code: "LLM_SAFETY_REFUSAL" });
    const gem = geminiProvider("k", "m", {
      interactions: { create: async () => ({ status: "failed", errors: [{ reason: "SAFETY" }] }) },
    } as any, { maxRetries: 0 });
    await expect(gem.generate({ system: "s", messages: [], tools: [] })).rejects.toMatchObject({ code: "LLM_SAFETY_REFUSAL" });
    errLog.mockRestore();

    // And verify business-rule AppErrors never trigger failover
    expect(classifyProviderError(new AppError("ALLERGEN_BLOCKED", "Contains peanut", 409)).shouldFailover).toBe(false);
    expect(classifyProviderError(new AppError("HARD_LIMIT_EXCEEDED", "Over budget", 409)).shouldFailover).toBe(false);
  });

  it("8. all providers exhausted produces graceful user-facing error", async () => {
    const primary = mockProvider("gemini", "gemini-3.5-flash-lite", [quota429()]);
    const fallback = mockProvider("gemini", "gemini-3.8-flash", [outage503()]);
    const { logger } = makeSilentLogger();
    const fp = createFailoverProvider({
      candidates: [
        { target: { provider: "gemini", model: "gemini-3.5-flash-lite" }, provider: primary.provider },
        { target: { provider: "gemini", model: "gemini-3.8-flash" }, provider: fallback.provider },
      ],
      logger,
    });
    await expect(fp.generate({ system: "s", messages: [{ role: "user", text: "hi" }], tools: [] })).rejects.toBeInstanceOf(ProviderChainExhaustedError);

    // End-to-end through genieService
    const p2 = mockProvider("gemini", "gemini-3.5-flash-lite", [quota429()]);
    const f2 = mockProvider("gemini", "gemini-3.8-flash", [quota429()]);
    const fp2 = createFailoverProvider({
      candidates: [
        { target: { provider: "gemini", model: "gemini-3.5-flash-lite" }, provider: p2.provider },
        { target: { provider: "gemini", model: "gemini-3.8-flash" }, provider: f2.provider },
      ],
      logger,
    });
    const g = genieService(s, fp2);
    const u = await user();
    const events: GenieEvent[] = [];
    await g.chat(u, undefined, "Find me vegetarian restaurants", (e) => events.push(e));
    const err = events.find((e) => e.type === "error") as Extract<GenieEvent, { type: "error" }> | undefined;
    expect(err).toBeDefined();
    expect(err!.message).toBe("Genie is temporarily unavailable. Your cart and current order information are safe. Please try again shortly.");
    expect(err!.recoverable).toBe(true);
    expect(err!.can_retry).toBe(true);
    expect(events.at(-1)?.type).toBe("done");
  });

  it("9 & 10. circuit breaker skips exhausted primary during cooldown and recovers after cooldown expires", async () => {
    let nowMs = 1_000_000;
    const health = new ProviderHealthManager({ now: () => nowMs, defaultCooldownMs: 900_000 });
    const primary = mockProvider("gemini", "gemini-3.5-flash-lite", [
      Object.assign(new Error("Daily quota exceeded"), { status: 429 }),
      "Primary recovered!",
    ]);
    const fallback = mockProvider("gemini", "gemini-3.8-flash", ["Fallback turn 1", "Fallback turn 2"]);
    const { logger } = makeSilentLogger();
    const fp = createFailoverProvider({
      candidates: [
        { target: { provider: "gemini", model: "gemini-3.5-flash-lite" }, provider: primary.provider },
        { target: { provider: "gemini", model: "gemini-3.8-flash" }, provider: fallback.provider },
      ],
      health,
      defaultCooldownMs: 900_000,
      logger,
    });

    // Turn 1: primary fails (429 daily quota without Retry-After -> 900_000ms default cooldown), fallback succeeds
    const r1 = await fp.generate({ system: "s", messages: [{ role: "user", text: "1" }], tools: [] });
    expect(r1.text).toBe("Fallback turn 1");
    expect(primary.callCount()).toBe(1);
    expect(fallback.callCount()).toBe(1);

    // Turn 2 (5 minutes later, still inside 15-min cooldown): primary is SKIPPED without calling it again!
    nowMs += 5 * 60_000;
    const r2 = await fp.generate({ system: "s", messages: [{ role: "user", text: "2" }], tools: [] });
    expect(r2.text).toBe("Fallback turn 2");
    expect(primary.callCount()).toBe(1); // Still 1! No repeated hammering!
    expect(fallback.callCount()).toBe(2);

    // Turn 3 (after 15-min cooldown expires): primary is automatically eligible again and succeeds!
    nowMs += 11 * 60_000;
    const r3 = await fp.generate({ system: "s", messages: [{ role: "user", text: "3" }], tools: [] });
    expect(r3.text).toBe("Primary recovered!");
    expect(primary.callCount()).toBe(2);
    expect(r3.failover?.used).toBe(false);
  });

  it("preserves Gemini thought signatures across Gemini-to-Gemini failover and converts cleanly to Anthropic", async () => {
    let geminiBody: any;
    let anthropicBody: any;
    const history: Message[] = [
      { role: "user", text: "hi" },
      {
        role: "assistant",
        text: "",
        toolCalls: [{ id: "c1", name: "view_cart", args: {} }],
        raw: { provider: "gemini", model: "gemini-3.5-flash-lite", data: [{ type: "thought", signature: "model_a_sig" }, { type: "function_call", id: "c1", name: "view_cart", arguments: {} }] },
      },
      { role: "tool", results: [{ callId: "c1", name: "view_cart", ok: true, result: { total: 0 } }] },
    ];
    const gp = geminiProvider("k", "gemini-3.8-flash", {
      interactions: {
        create: async (b: any) => {
          geminiBody = b;
          return { status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text: "ok" }] }], usage: { total_input_tokens: 5, total_output_tokens: 2 } };
        },
      },
    } as any, { maxRetries: 0 });
    await gp.generate({ system: "s", messages: history, tools: [] });
    // Gemini-to-Gemini preserves required thought_signature
    expect(geminiBody.input.map((x: any) => x.type)).toEqual(["user_input", "thought", "function_call", "function_result"]);

    const ap = anthropicProvider("k", "claude-sonnet-5-6", {
      messages: {
        create: async (b: any) => {
          anthropicBody = b;
          return { content: [{ type: "text", text: "ok" }], usage: { input_tokens: 5, output_tokens: 2 } };
        },
      },
    } as any, { maxRetries: 0 });
    await ap.generate({ system: "s", messages: history, tools: [] });
    // Gemini-to-Anthropic converts cleanly to portable tool_use without leaking Gemini thought blocks
    expect(anthropicBody.messages[1].content[0].type).toBe("tool_use");
  });
});

describe("MCP tool safety during failover (items 11-18 + Scenario C)", () => {
  it("11. primary fails before any tools run: fallback executes search_restaurants safely", async () => {
    const primary = mockProvider("gemini", "gemini-3.5-flash-lite", [quota429()]);
    const fallback = mockProvider("gemini", "gemini-3.8-flash", [
      [["search_restaurants", { diet: "veg", limit: 3 }]],
      "Here are vegetarian options available now.",
    ]);
    const { logger } = makeSilentLogger();
    const fp = createFailoverProvider({
      candidates: [
        { target: { provider: "gemini", model: "gemini-3.5-flash-lite" }, provider: primary.provider },
        { target: { provider: "gemini", model: "gemini-3.8-flash" }, provider: fallback.provider },
      ],
      logger,
    });
    const g = genieService(s, fp);
    const events: GenieEvent[] = [];
    await g.chat(await user(), undefined, "Find vegetarian restaurants", (e) => events.push(e));
    expect(events.filter((e) => e.type === "tool").map((e: any) => e.name)).toEqual(["search_restaurants"]);
    const done = events.find((e) => e.type === "done") as Extract<GenieEvent, { type: "done" }>;
    expect(done.failover_used).toBe(true);
    expect(done.model).toBe("gemini-3.8-flash");
    expect(done.failover_notice).toBe("Genie switched to an alternative AI model to continue your request.");
  });

  it("12. read-only tool result is preserved during mid-turn failover and not unnecessarily repeated", async () => {
    const primary = mockProvider("gemini", "gemini-3.5-flash-lite", [
      [["search_restaurants", { query: "dosa", limit: 3 }]],
      quota429(), // Fails AFTER search_restaurants succeeded!
    ]);
    const fallback = mockProvider("gemini", "gemini-3.8-flash", [
      "I checked the open dosa options from the search results above.",
    ]);
    const { logger } = makeSilentLogger();
    const fp = createFailoverProvider({
      candidates: [
        { target: { provider: "gemini", model: "gemini-3.5-flash-lite" }, provider: primary.provider },
        { target: { provider: "gemini", model: "gemini-3.8-flash" }, provider: fallback.provider },
      ],
      logger,
    });
    const g = genieService(s, fp);
    const events: GenieEvent[] = [];
    await g.chat(await user(), undefined, "Find dosa places", (e) => events.push(e));

    const toolEvents = events.filter((e) => e.type === "tool");
    expect(toolEvents).toHaveLength(1);
    expect((toolEvents[0] as any).name).toBe("search_restaurants");
    // Fallback received the completed tool result in its message history!
    expect(fallback.seen[0].messages.some((m) => m.role === "tool")).toBe(true);
    expect(events.some((e) => e.type === "message")).toBe(true);
  });

  it("13. successful add_to_cart is never blindly repeated on mid-turn failover (even if fallback tries to replay it)", async () => {
    const u = await user();
    const primary = mockProvider("gemini", "gemini-3.5-flash-lite", [
      [["add_to_cart", { dish_id: "D0001", quantity: 1 }]],
      quota429(), // Fails right after add_to_cart succeeded!
    ]);
    // Simulate a fallback model that mistakenly tries to call the exact same add_to_cart again before preview_order
    const fallback = mockProvider("gemini", "gemini-3.8-flash", [
      [["add_to_cart", { dish_id: "D0001", quantity: 1 }]],
      [["preview_order", {}]],
      "Here is your preview.",
    ]);
    const { logger } = makeSilentLogger();
    const fp = createFailoverProvider({
      candidates: [
        { target: { provider: "gemini", model: "gemini-3.5-flash-lite" }, provider: primary.provider },
        { target: { provider: "gemini", model: "gemini-3.8-flash" }, provider: fallback.provider },
      ],
      logger,
    });
    const g = genieService(s, fp);
    const events: GenieEvent[] = [];
    await g.chat(u, undefined, "Order Mysore Masala Dosa", (e) => events.push(e));

    // Only ONE actual add_to_cart MCP call executed; cart quantity is strictly 1 (NOT 2!)
    const cart = await s.orders.viewCart(u);
    expect(cart.items).toHaveLength(1);
    expect(cart.items[0].dish_id).toBe("D0001");
    expect(cart.items[0].quantity).toBe(1);
    const addToolEvents = events.filter((e) => e.type === "tool" && e.name === "add_to_cart");
    expect(addToolEvents).toHaveLength(1);
    expect(events.some((e) => e.type === "preview")).toBe(true);
  });

  it("14. unknown cart mutation outcome triggers authoritative state inspection before deciding next step", async () => {
    const u = await user();
    const spyAdd = vi.spyOn(s.orders, "addToCart").mockRejectedValueOnce(new Error("Simulated socket timeout"));
    const primary = mockProvider("gemini", "gemini-3.5-flash-lite", [
      [["add_to_cart", { dish_id: "D0001", quantity: 1 }]],
      quota429(),
    ]);
    const fallback = mockProvider("gemini", "gemini-3.8-flash", [
      "I checked your current cart after the timeout and nothing was added yet. Would you like me to try again?",
    ]);
    const { logger } = makeSilentLogger();
    const fp = createFailoverProvider({
      candidates: [
        { target: { provider: "gemini", model: "gemini-3.5-flash-lite" }, provider: primary.provider },
        { target: { provider: "gemini", model: "gemini-3.8-flash" }, provider: fallback.provider },
      ],
      logger,
    });
    const g = genieService(s, fp);
    const events: GenieEvent[] = [];
    try {
      await g.chat(u, undefined, "Add Mysore Masala Dosa", (e) => events.push(e));
    } finally {
      spyAdd.mockRestore();
    }

    // Fallback received the inspected authoritative cart state from MUTATION_OUTCOME_UNKNOWN!
    const toolMsg = fallback.seen[0].messages.find((m) => m.role === "tool");
    expect(toolMsg).toBeDefined();
    const serialized = JSON.stringify(toolMsg);
    expect(serialized).toContain("MUTATION_OUTCOME_UNKNOWN");
    expect(serialized).toContain("inspected_state");
    expect(serialized).toContain('"items":[]');
    expect((await s.orders.viewCart(u)).items).toHaveLength(0);
  });

  it("15, 16, 17 & Scenario C. complete order lifecycle with failover preserves single order, expired confirmation rejection, and single cancel", async () => {
    const u = await user();
    const primary = mockProvider("gemini", "gemini-3.5-flash-lite", [
      // Turn 1: primary fails before tools -> fallback searches & gets menu
      quota429(),
    ]);
    const fallback = mockProvider("gemini", "gemini-3.8-flash", [
      // Turn 1 (search + get_menu + add_to_cart + preview_order)
      [["search_restaurants", { query: "dosa", limit: 3 }]],
      [["get_menu", { restaurant_id: "R001" }]],
      [["add_to_cart", { dish_id: "D0001", quantity: 1 }]],
      [["view_cart", {}]],
      [["preview_order", {}]],
      "Ready to confirm your order.",
      // Turn 4: track_order
      [["track_order", {}]],
      "Your order is placed. Status updates are simulated, not live GPS tracking.",
      // Turn 5: cancel_order (simulate fallback mistakenly attempting duplicate cancel)
      [["cancel_order", { order_id: "PLACEHOLDER" }]],
    ]);

    const { logger } = makeSilentLogger();
    const fp = createFailoverProvider({
      candidates: [
        { target: { provider: "gemini", model: "gemini-3.5-flash-lite" }, provider: primary.provider },
        { target: { provider: "gemini", model: "gemini-3.8-flash" }, provider: fallback.provider },
      ],
      logger,
    });
    const g = genieService(s, fp);
    let convId: string | undefined;
    const send = async (text: string) => {
      const ev: GenieEvent[] = [];
      await g.chat(u, convId, text, (e) => ev.push(e));
      convId = (ev.find((e) => e.type === "conversation") as any).id;
      return ev;
    };

    // Turn 1: Discover -> menu -> add -> view_cart -> preview via fallback
    const t1 = await send("Order Mysore Masala Dosa from Bengaluru");
    expect(t1.some((e) => e.type === "preview")).toBe(true);
    expect(await s.orders.list(u)).toHaveLength(0);

    // 16. Advance clock past 5-minute preview expiry -> "yes" must be rejected with CONFIRMATION_EXPIRED and re-previewed
    clock.advanceMinutes(6);
    const t2 = await send("yes");
    expect(t2.filter((e) => e.type === "tool").map((e: any) => `${e.name}:${e.ok ? "ok" : e.result.error.code}`)).toEqual([
      "place_order:CONFIRMATION_EXPIRED",
      "preview_order:ok",
    ]);
    expect(await s.orders.list(u)).toHaveLength(0);

    // 15. Explicit "yes" on fresh preview places order ONCE via deterministic code-gated place_order
    const t3 = await send("yes");
    expect(t3.filter((e) => e.type === "tool").map((e: any) => `${e.name}:${e.ok ? "ok" : e.result.error.code}`)).toEqual([
      "place_order:ok",
    ]);
    const orders = await s.orders.list(u);
    expect(orders).toHaveLength(1);
    const placedOrderId = orders[0].order_id;

    // Turn 4: track_order via fallback
    const t4 = await send("Where is my order?");
    expect(t4.some((e) => e.type === "tool" && e.name === "track_order" && e.ok)).toBe(true);

    // 17. Cancel order with mid-turn failover and duplicate-cancel replay protection
    const cancelPrimary = mockProvider("gemini", "gemini-3.5-flash-lite", [
      [["cancel_order", { order_id: placedOrderId }]],
      outage503(), // Fails right after cancel_order succeeded!
    ]);
    const cancelFallback = mockProvider("gemini", "gemini-3.8-flash", [
      [["cancel_order", { order_id: placedOrderId }]], // Duplicate replay attempt blocked by guard!
      `Order ${placedOrderId} has been cancelled.`,
    ]);
    const cancelFp = createFailoverProvider({
      candidates: [
        { target: { provider: "gemini", model: "gemini-3.5-flash-lite" }, provider: cancelPrimary.provider },
        { target: { provider: "gemini", model: "gemini-3.8-flash" }, provider: cancelFallback.provider },
      ],
      logger,
    });
    const gCancel = genieService(s, cancelFp);
    const t5: GenieEvent[] = [];
    await gCancel.chat(u, convId, `Cancel order ${placedOrderId}`, (e) => t5.push(e));
    // Only ONE real cancel_order MCP call ran
    expect(t5.filter((e) => e.type === "tool" && e.name === "cancel_order")).toHaveLength(1);
    expect((await s.orders.track(u, placedOrderId)).status).toBe("cancelled");
  });

  it("18. preserves strict cross-user conversation, cart, and order isolation across failover", async () => {
    const u1 = await user({ city: "Bengaluru" });
    const u2 = await user({ city: "Mumbai" });
    const d = await dish("r.city='Bengaluru' and d.veg_type='veg'", []);
    await s.orders.addToCart(u1, { dish_id: d.id, quantity: 1 });

    const primary = mockProvider("gemini", "gemini-3.5-flash-lite", [quota429()]);
    const fallback = mockProvider("gemini", "gemini-3.8-flash", [[["view_cart", {}]], "Your cart is empty."]);
    const { logger } = makeSilentLogger();
    const fp = createFailoverProvider({
      candidates: [
        { target: { provider: "gemini", model: "gemini-3.5-flash-lite" }, provider: primary.provider },
        { target: { provider: "gemini", model: "gemini-3.8-flash" }, provider: fallback.provider },
      ],
      logger,
    });
    const g = genieService(s, fp);

    // User 1 starts a conversation
    const ev1: GenieEvent[] = [];
    const g1 = genieService(s, mockProvider("gemini", "m", ["Hello user 1"]).provider);
    await g1.chat(u1, undefined, "hi", (e) => ev1.push(e));
    const conv1 = (ev1[0] as any).id;

    // User 2 cannot access User 1's conversation
    await expect(g.history(u2, conv1)).rejects.toThrow(/not found/i);

    // User 2 failover view_cart sees ONLY User 2's empty cart, never User 1's item
    const ev2: GenieEvent[] = [];
    await g.chat(u2, undefined, "Show my cart", (e) => ev2.push(e));
    const cartTool = ev2.find((e) => e.type === "tool" && e.name === "view_cart") as any;
    expect(cartTool.result.items).toHaveLength(0);
    expect((await s.orders.viewCart(u1)).items).toHaveLength(1);
  });
});

describe("SSE streaming failover and voice transcription failover (items 19-21)", () => {
  it("19, 20, 21. HTTP POST /api/chat SSE streams fallback response in strict event order without duplicates", async () => {
    const primary = mockProvider("gemini", "gemini-3.5-flash-lite", [quota429()]);
    const fallback = mockProvider("gemini", "gemini-3.8-flash", [
      [["search_restaurants", { diet: "veg", limit: 2 }]],
      "Here are vegetarian restaurants ready right now.",
    ]);
    const { logger } = makeSilentLogger();
    const fp = createFailoverProvider({
      candidates: [
        { target: { provider: "gemini", model: "gemini-3.5-flash-lite" }, provider: primary.provider },
        { target: { provider: "gemini", model: "gemini-3.8-flash" }, provider: fallback.provider },
      ],
      logger,
    });
    const g = genieService(s, fp);
    const app = await buildApp(s, {
      extend: async (a, reqUser) => {
        registerChat(a, reqUser, g, false);
      },
    });
    try {
      const reg = await app.inject({
        method: "POST",
        url: "/api/auth/register",
        headers: { origin: "http://localhost:3001" },
        payload: { email: `sse_${Date.now()}@example.com`, password: "password123", diet: "veg", allergens: [], city: "Bengaluru" },
      });
      const cookie = reg.cookies.find((c) => c.name === COOKIE)!.value;

      const res = await app.inject({
        method: "POST",
        url: "/api/chat",
        headers: { cookie: `${COOKIE}=${cookie}`, origin: "http://localhost:3001" },
        payload: { message: "Find vegetarian restaurants" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toContain("text/event-stream");
      const events = res.body
        .split("\n\n")
        .filter((l) => l.startsWith("data: "))
        .map((l) => JSON.parse(l.slice(6)));

      // Strict SSE order: conversation -> tool -> message -> done
      expect(events.map((e) => e.type)).toEqual(["conversation", "tool", "message", "done"]);
      // Exactly one message event (no duplicate output)
      expect(events.filter((e) => e.type === "message")).toHaveLength(1);
      const done = events.at(-1);
      expect(done.failover_used).toBe(true);
      expect(done.model).toBe("gemini-3.8-flash");
      expect(done.failover_notice).toBe("Genie switched to an alternative AI model to continue your request.");
    } finally {
      await app.close();
    }
  });

  it("voice transcription automatically fails over across configured Gemini models and respects shared circuit breaker", async () => {
    const health = new ProviderHealthManager({ defaultCooldownMs: 900_000 });
    const attemptedModels: string[] = [];
    const fakeClient = {
      models: {
        generateContent: vi.fn(async ({ model }: { model: string }) => {
          attemptedModels.push(model);
          if (model === "gemini-3.5-flash-lite") {
            throw quota429();
          }
          return {
            text: JSON.stringify({
              transcript: "Suggest vegetarian restaurants",
              english_text: "Suggest vegetarian restaurants",
              detected_language: "en-IN",
              confidence: 0.96,
              confirm_intent: "none",
            }),
          };
        }),
      },
    };
    const cfg = readConfig({
      GEMINI_API_KEY: "test-key",
      GEMINI_MODEL: "gemini-3.5-flash-lite",
      AI_FALLBACK_1_PROVIDER: "gemini",
      AI_FALLBACK_1_MODEL: "gemini-3.8-flash",
    });
    const transcriber = geminiVoiceTranscriber(cfg, fakeClient as any, { health });
    const svc = voiceService(cfg, transcriber);
    const validAudio = Buffer.from("RIFF____WAVEfmt_test_audio_payload_1234567890").toString("base64");

    const r1 = await svc.transcribe({ audio_base64: validAudio, mime_type: "audio/webm", language_hint: "auto" });
    expect(r1.transcript).toBe("Suggest vegetarian restaurants");
    expect(attemptedModels).toEqual(["gemini-3.5-flash-lite", "gemini-3.8-flash"]);

    // Second transcription skips exhausted primary via shared health manager!
    const r2 = await svc.transcribe({ audio_base64: validAudio, mime_type: "audio/webm", language_hint: "auto" });
    expect(r2.transcript).toBe("Suggest vegetarian restaurants");
    expect(attemptedModels).toEqual(["gemini-3.5-flash-lite", "gemini-3.8-flash", "gemini-3.8-flash"]);
  });
});
