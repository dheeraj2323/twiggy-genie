import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { DINNER, setup } from "./helpers.ts";
import { createConversationGateway } from "../src/agent/conversationGateway.ts";
import { createFailoverProvider, ProviderChainExhaustedError } from "../src/agent/failover.ts";
import { geminiProvider } from "../src/agent/gemini.ts";
import { genieService } from "../src/agent/genie.ts";
import { TURN_MODEL_MS, withinModelDeadline } from "../src/agent/modelDeadline.ts";
import type { Provider, Reply } from "../src/agent/provider.ts";
import { relativeOrderIndex } from "../src/agent/relativeOrder.ts";
import { geminiVoiceTranscriber } from "../src/domain/voice.ts";
import { AppError } from "../src/errors.ts";

const { pool, s, user, clock } = setup({ SIM_SPEED: 1 });
beforeEach(() => clock.set(DINNER));
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
afterAll(() => pool.end());
const previous = "Provide status of previous order also.";
async function place(uid: string) {
  await s.orders.addToCart(uid, { dish_id: "D0005", quantity: 1 });
  const { confirmation_id } = await s.orders.preview(uid);
  return (await s.orders.place(uid, { confirmation_id })).order_id;
}
function gateway(generate: Provider["generate"]) {
  return createConversationGateway(genieService(s, { name: "scripted", model: "offline", generate }));
}
const offline = () => vi.fn<Provider["generate"]>().mockRejectedValue(new ProviderChainExhaustedError([], 0));

for (const origin of ["text", "voice"] as const) {
  const source = { origin, channel: origin === "text" ? "web_text" : "live_voice" } as const;
  it(origin + " resolves the screenshot against owned orders, without any provider or writes to the cart", async () => {
    const userId = await user(), another = await user();
    await place(userId);
    clock.advanceMinutes(1);
    const prior = await place(userId);
    clock.advanceMinutes(1);
    const foreign = await place(another);
    clock.advanceMinutes(1);
    const latest = await place(userId);
    const generate = offline(), g = gateway(generate);
    const reads = vi.spyOn(s.orders, "track");
    const cancels = vi.spyOn(s.orders, "cancel");
    const adds = vi.spyOn(s.orders, "addToCart");
    const placements = vi.spyOn(s.orders, "place");
    const first = await g.processTurn({ ...source, userId, text: "Where is my latest order?" });
    expect(first.order.order_id).toBe(latest);
    const result = await g.processTurn({ ...source, userId, conversationId: first.conversationId, text: previous });
    expect(result.hadError).toBe(false);
    expect(result.order.order_id).toBe(prior);
    expect(result.replyText).toContain(prior);
    expect(result.replyText).not.toContain(latest);
    expect(JSON.stringify(result)).not.toContain(foreign);
    if (origin === "voice") expect(result.spokenSummary).toContain(prior);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(generate).not.toHaveBeenCalled();
    for (const spy of [cancels, adds, placements]) expect(spy).not.toHaveBeenCalled();
  });
  it(origin + " never substitutes the newest order if there is no previous one", async () => {
    const userId = await user(), generate = offline(), g = gateway(generate);
    const a = await g.processTurn({ ...source, userId, text: previous });
    expect(a.replyText).toMatch(/couldn't find any orders/);
    const only = await place(userId);
    const b = await g.processTurn({ ...source, userId, text: "Track my previous order." });
    expect(b.replyText).toMatch(/only one order/);
    expect(b.replyText).not.toContain(only);
    expect(b.order).toBeNull();
    expect(generate).not.toHaveBeenCalled();
  });
  it(origin + " asks for the ID when placement times tie", async () => {
    const userId = await user(), generate = offline();
    await place(userId);
    await place(userId);
    const reads = vi.spyOn(s.orders, "track");
    const result = await gateway(generate).processTurn({ ...source, userId, text: previous });
    expect(result.replyText).toMatch(/order ID/);
    expect(result.order).toBeNull();
    expect(reads).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });
  it(origin + " preserves explicit and latest status evidence during provider exhaustion", async () => {
    const userId = await user(), generate = offline(), g = gateway(generate);
    const named = await place(userId);
    const single = await g.processTurn({ ...source, userId, text: "Where is my order?" });
    expect(single.replyText).toContain(named);
    expect(generate).toHaveBeenCalledTimes(1);
    clock.advanceMinutes(1);
    const latest = await place(userId);
    for (const [text, target] of [["Track order " + named, named], ["Where is my order?", latest]]) {
      const result = await g.processTurn({ ...source, userId, text });
      expect(result.order?.order_id).toBe(target);
      expect(result.replyText).toContain(target);
      expect(result.hadError).toBe(false);
      if (target === named) expect(result.replyText).not.toContain(latest);
      else expect(result.orders?.map(o => o.order_id)).toEqual([named, latest]);
    }
    // Only the original single-order and explicit ID requests need the provider.
    expect(generate).toHaveBeenCalledTimes(2);
  });
}

it("first reconciles a recent uncertain placement and never substitutes it for the predecessor", async () => {
  const userId = await user(), g = gateway(offline());
  const prior = await place(userId);
  const source = { userId, text: previous, origin: "text", channel: "web_text" } as const;
  const { conversationId } = await g.processTurn(source);
  clock.advanceMinutes(1);
  const newest = await place(userId);
  const { confirmation_id } = (await pool.query("select confirmation_id from orders where id=$1", [newest])).rows[0];
  const pending = (id: string) => pool.query("update conversations set state=state || $1::jsonb where id=$2",
    [JSON.stringify({ unverifiedPlacement: { confirmation_id: id, turn: 1 } }), conversationId]);
  await pending("00000000-0000-4000-8000-000000000000");
  const unresolved = await g.processTurn({ ...source, conversationId });
  expect(unresolved.order).toBeNull();
  expect(unresolved.replyText).toMatch(/couldn't verify/);
  await pending(confirmation_id);
  const resolved = await g.processTurn({ ...source, conversationId });
  expect(resolved.order?.order_id).toBe(prior);
  expect(JSON.stringify(resolved)).not.toContain(confirmation_id);
  expect(JSON.stringify(resolved)).not.toContain(newest);
});

it("never exposes an incorrect tracking result for a relative request", async () => {
  const userId = await user();
  await place(userId); clock.advanceMinutes(1); await place(userId);
  const wrong = await s.orders.track(userId);
  vi.spyOn(s.orders, "track").mockResolvedValueOnce(wrong);
  const result = await gateway(offline()).processTurn({ userId, text: previous, origin: "text", channel: "web_text" });
  expect(result.replyText).toMatch(/couldn't verify/);
  expect(JSON.stringify(result)).not.toContain(wrong.order_id);
  expect(result.order).toBeNull();
});

it("accepts single positive references only", () => {
  for (const q of [previous, "Please, show my previous order status.", "Can you track my prior order too?", "Where's the order before last?", "What's my previous order's status?"])
    expect(relativeOrderIndex(q), q).toBe(1);
  for (const q of ["Please track my last order", "Where is my current order?", "Status of the most recent order"])
    expect(relativeOrderIndex(q), q).toBe(0);
  for (const q of ["Cancel my previous order", "Don't track my last order", "Track my previous order and cancel it", "Status of previous order 123", "Track last order for my friend", "Track my previous coupon", "Confirm my previous order", "Where is my order?", "Status of previous and current orders"])
    expect(relativeOrderIndex(q), q).toBeNull();
});

it("uses this turn's verified cart when a provider fails mid-reply without replaying", async () => {
  const userId = await user();
  const generate = offline().mockResolvedValueOnce({
    text: "", toolCalls: [{ id: "read", name: "view_cart", args: {} }], usage: { input: 1, output: 0 },
  });
  const result = await gateway(generate).processTurn({ userId, text: "Show my cart", origin: "text", channel: "web_text" });
  expect(result.replyText).toMatch(/cart is currently empty/);
  expect(result.hadError).toBe(false);
  expect(generate).toHaveBeenCalledTimes(2);
});

it("never treats safety refusal as permission to run a lookup", async () => {
  const userId = await user();
  const reads = vi.spyOn(s.orders, "track");
  const result = await gateway(vi.fn().mockRejectedValue(new AppError("LLM_SAFETY_REFUSAL", "Refused", 400)))
    .processTurn({ userId, text: "Where is my order?", origin: "text", channel: "web_text" });
  expect(result.hadError).toBe(true);
  expect(reads).not.toHaveBeenCalled();
});

it("bounds a stuck model, signals cancellation, and never starts a late fallback", async () => {
  vi.useFakeTimers();
  let abort: AbortSignal | undefined;
  let fail!: (e: Error) => void;
  const stuck = new Promise<Reply>((_, reject) => { fail = reject; });
  const fallback = offline();
  const p = createFailoverProvider({ candidates: [
    { target: { provider: "gemini", model: "a" }, provider: { name: "gemini", model: "a", generate: (r) => { abort = r.signal; return stuck; } } },
    { target: { provider: "gemini", model: "b" }, provider: { name: "gemini", model: "b", generate: fallback } },
  ] });
  const check = expect(withinModelDeadline(TURN_MODEL_MS, (signal) => p.generate({ system: "", tools: [], messages: [], signal }))).rejects.toMatchObject({ code: "LLM_UNAVAILABLE" });
  await vi.advanceTimersByTimeAsync(25_000);
  await check;
  expect(abort?.aborted).toBe(true);
  fail(Object.assign(new Error("unavailable"), { status: 503 }));
  await vi.advanceTimersByTimeAsync(1);
  expect(fallback).not.toHaveBeenCalled();
  const never = vi.fn();
  await expect(withinModelDeadline(0, never)).rejects.toMatchObject({ code: "LLM_UNAVAILABLE" });
  expect(never).not.toHaveBeenCalled();
});

it("sets SDK request limits and propagates the turn's signal", async () => {
  const signal = new AbortController().signal;
  const create = vi.fn().mockResolvedValue({ steps: [] });
  const p = geminiProvider("test", "test", { interactions: { create } } as any);
  await p.generate({ system: "test", messages: [], tools: [], signal });
  expect(create.mock.calls[0][1]).toMatchObject({ timeout_ms: 10000, retries: { strategy: "none" }, fetch_options: { signal } });
});

it("aborts stalled speech transcription before the browser times out", async () => {
  vi.useFakeTimers();
  const generateContent = vi.fn().mockReturnValue(new Promise(() => {}));
  const stt = geminiVoiceTranscriber({ GEMINI_API_KEY: "test", GEMINI_MODEL: "test" }, { models: { generateContent } } as any);
  const check = expect(stt.transcribe({ audioBase64: "YQ==", mimeType: "audio/webm", languageHint: "auto", expectingConfirmation: false })).rejects.toMatchObject({ code: "LLM_UNAVAILABLE" });
  await vi.advanceTimersByTimeAsync(17_000);
  await check;
  expect(generateContent.mock.calls[0][0].config.abortSignal.aborted).toBe(true);
});
