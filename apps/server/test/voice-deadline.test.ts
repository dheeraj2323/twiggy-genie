import { afterEach, describe, expect, it, vi } from "vitest";
import { geminiVoiceTranscriber, voiceService } from "../src/domain/voice.ts";

const config = { GEMINI_API_KEY: "offline-test", GEMINI_MODEL: "gemini-3.5-flash-lite" };
const clip = {
  audio_base64: Buffer.from("synthetic-audio-payload-for-transport-test").toString("base64"),
  mime_type: "audio/webm;codecs=opus",
  language_hint: "auto",
} as const;
const transcript = "Show me lemon rice under three hundred rupees.";
const speech = JSON.stringify({ transcript, english_text: transcript, detected_language: "en-IN", confidence: 0.98, confirm_intent: "none" });
const models = [config.GEMINI_MODEL, "gemini-3.1-flash-lite", "gemini-3.8-flash"];
const service = () => voiceService(config, geminiVoiceTranscriber(config, undefined, { models }));
function ok() {
  return Response.json({ candidates: [{ content: { role: "model", parts: [{ text: speech }] } }] });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Gemini microphone transport", () => {
  // Exercise the installed SDK through request serialization. Mocking
  // generateContent alone missed its X-Server-Timeout header.
  it.each([false, true])("sends no short server deadline (continuous voice = %s)", async (continuous) => {
    const transport = vi.fn(async (_url: unknown, init: RequestInit) => {
      const seconds = new Headers(init.headers).get("x-server-timeout");
      if (seconds !== null && Number(seconds) < 10) {
        return Response.json({ error: { code: 400, status: "INVALID_ARGUMENT", message: "Minimum allowed deadline is 10s." } }, { status: 400 });
      }
      return ok();
    });
    vi.stubGlobal("fetch", transport);
    const result = await service().transcribe({ ...clip, include_intelligence: continuous });
    expect(transport).toHaveBeenCalledTimes(1);
    const init = transport.mock.calls[0][1];
    expect(new Headers(init.headers).has("x-server-timeout")).toBe(false);
    expect(init.signal).toBeDefined();
    expect(JSON.parse(String(init.body)).contents[0].parts[0].inlineData).toEqual({ mimeType: "audio/webm", data: clip.audio_base64 });
    expect(result).toMatchObject({ transcript, confirm_intent: "none", low_confidence: false });
    expect(Boolean(result.validation)).toBe(continuous);
  });

  it("aborts a stalled attempt locally, then accepts just the fallback transcription", async () => {
    vi.useFakeTimers();
    const transport = vi.fn(async (_url: unknown, _init: RequestInit) => ok())
      .mockImplementationOnce(() => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", transport);
    const pending = service().transcribe(clip);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(transport.mock.calls[0][1].signal?.aborted).toBe(true);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(String(transport.mock.calls[1][0])).toContain(models[1]);
    await expect(pending).resolves.toMatchObject({ transcript });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds the entire fallback chain to 17 seconds even when fetch ignores cancellation", async () => {
    vi.useFakeTimers();
    const transport = vi.fn((_url: unknown, _init: RequestInit) => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", transport);
    const check = expect(service().transcribe(clip)).rejects.toMatchObject({ code: "LLM_UNAVAILABLE" });
    await vi.advanceTimersByTimeAsync(17_000);
    await check;
    expect(transport.mock.calls.length).toBeGreaterThan(1);
    expect(transport.mock.calls.length).toBeLessThanOrEqual(models.length);
    for (const [, init] of transport.mock.calls) expect(init.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not retry a truly invalid recording or echo provider details", async () => {
    const transport = vi.fn(async () => Response.json({
      error: { code: 400, status: "INVALID_ARGUMENT", message: "Rejected private recording details" },
    }, { status: 400 }));
    vi.stubGlobal("fetch", transport);
    await expect(service().transcribe(clip)).rejects.toMatchObject({
      code: "LLM_INVALID_REQUEST", status: 502,
      message: "I couldn't transcribe that recording. Please try speaking again or type your message.",
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });
});
