import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { inject } from "vitest";
import type { FastifyInstance } from "fastify";
import { ManualClock } from "../src/clock.ts";
import { readConfig } from "../src/config.ts";
import { makePool } from "../src/db.ts";
import {
  geminiVoiceTranscriber,
  MAX_AUDIO_BYTES,
  normalizeAudioMime,
  validateAudioBase64,
  voiceService,
  type VoiceTranscriber,
} from "../src/domain/voice.ts";
import { buildApp, COOKIE } from "../src/http.ts";
import { createServices } from "../src/services.ts";
import { DINNER } from "./helpers.ts";

const VALID_SAMPLE_B64 = Buffer.from("RIFF____WAVEfmt_test_audio_payload_1234567890").toString("base64");
const ORIGIN = "http://localhost:3001";
const PROFILE = { diet: "veg" as const, allergens: ["peanut"], city: "Bengaluru" as const, budget: 500 };

describe("voice domain validation", () => {
  it("normalizes allowlisted MIME types and strips codec parameters", () => {
    expect(normalizeAudioMime("audio/webm;codecs=opus")).toBe("audio/webm");
    expect(normalizeAudioMime("audio/mp4")).toBe("audio/mp4");
    expect(normalizeAudioMime("AUDIO/OGG; codecs=opus")).toBe("audio/ogg");
    expect(normalizeAudioMime("audio/wav")).toBe("audio/wav");
  });

  it("rejects unsupported MIME types", () => {
    for (const mime of ["audio/mpeg", "audio/flac", "application/octet-stream", "text/plain", ""]) {
      expect(() => normalizeAudioMime(mime)).toThrow(/Unsupported audio MIME type/);
    }
  });

  it("rejects invalid base64, too-short clips, and > 2 MB audio", () => {
    expect(() => validateAudioBase64("not-base64!!!")).toThrow(/not valid base64/);
    expect(() => validateAudioBase64("YWJj")).toThrow(/empty or too short/); // 3 bytes
    const overLimit = Buffer.alloc(MAX_AUDIO_BYTES + 4, 1).toString("base64");
    expect(() => validateAudioBase64(overLimit)).toThrow(/2 MB/);
  });

  it("wraps Gemini provider errors without exposing API keys or stack traces", async () => {
    const fakeSecret = "AIzaSyFAKE_SECRET_KEY_NEVER_LEAK_987654";
    const transcriber = geminiVoiceTranscriber(
      { GEMINI_API_KEY: fakeSecret, GEMINI_MODEL: "gemini-2.5-flash" },
      {
        models: {
          generateContent: vi.fn().mockRejectedValue(
            Object.assign(new Error(`Upstream auth failed for key ${fakeSecret} at /internal/stack.ts:99`), { status: 503 }),
          ),
        } as unknown as NonNullable<Parameters<typeof geminiVoiceTranscriber>[1]>["models"],
      },
    );

    const svc = voiceService({ GEMINI_API_KEY: fakeSecret, GEMINI_MODEL: "gemini-2.5-flash" }, transcriber);
    await expect(
      svc.transcribe({
        audio_base64: VALID_SAMPLE_B64,
        mime_type: "audio/webm",
        language_hint: "auto",
        expecting_confirmation: false,
      }),
    ).rejects.toMatchObject({
      code: expect.stringMatching(/LLM_/),
    });

    try {
      await svc.transcribe({
        audio_base64: VALID_SAMPLE_B64,
        mime_type: "audio/webm",
        language_hint: "auto",
        expecting_confirmation: false,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).not.toContain(fakeSecret);
      expect(msg).not.toContain("/internal/stack.ts");
    }
  });
});

describe("POST /api/voice/transcribe HTTP contract", () => {
  const pool = makePool(inject("dbUrl"));
  const clock = new ManualClock(DINNER);
  const mockTranscribe = vi.fn<VoiceTranscriber["transcribe"]>();
  const services = createServices(
    pool,
    clock,
    { ...readConfig({}), RATE_LIMITS: "off" },
    { voiceTranscriber: { transcribe: mockTranscribe } },
  );

  let app: FastifyInstance;
  let token = "";
  let headers: Record<string, string> = {};

  beforeAll(async () => {
    app = await buildApp(services);
    const res = await app.inject({ method: "POST", url: "/api/eval/token", payload: PROFILE });
    token = res.json().token;
    headers = { authorization: `Bearer ${token}` };
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  it("transcribes valid audio across allowed MIME types and detects languages", async () => {
    const cases = [
      { mime: "audio/webm;codecs=opus", hint: "en-IN", lang: "en-IN" as const, transcript: "Spicy paneer tikka under 300 rupees", eng: "Spicy paneer tikka under 300 rupees" },
      { mime: "audio/mp4", hint: "hi-IN", lang: "hi-IN" as const, transcript: "मुझे 300 रुपये के अंदर पनीर बिरयानी चाहिए", eng: "I want paneer biryani under 300 rupees" },
      { mime: "audio/ogg", hint: "kn-IN", lang: "kn-IN" as const, transcript: "ನನಗೆ ಮಸಾಲೆ ದೋಸೆ ಬೇಕು", eng: "I want masala dosa" },
      { mime: "audio/wav", hint: "te-IN", lang: "te-IN" as const, transcript: "నాకు స్పైసీ బిర్యానీ కావాలి", eng: "I want spicy biryani" },
    ];

    for (const c of cases) {
      mockTranscribe.mockResolvedValueOnce({
        transcript: c.transcript,
        english_text: c.eng,
        detected_language: c.lang,
        confidence: 0.94,
        confirm_intent: "none",
      });

      const r = await app.inject({
        method: "POST",
        url: "/api/voice/transcribe",
        headers,
        payload: { audio_base64: VALID_SAMPLE_B64, mime_type: c.mime, language_hint: c.hint },
      });

      expect(r.statusCode).toBe(200);
      expect(r.json()).toEqual({
        transcript: c.transcript,
        english_text: c.eng,
        detected_language: c.lang,
        confidence: 0.94,
        low_confidence: false,
        confirm_intent: "none",
      });
    }
  });

  it("flags low-confidence transcriptions and clears confirm_intent", async () => {
    mockTranscribe.mockResolvedValueOnce({
      transcript: "uh maybe yes",
      english_text: "uh maybe yes",
      detected_language: "en-IN",
      confidence: 0.41,
      confirm_intent: "yes",
    });

    const r = await app.inject({
      method: "POST",
      url: "/api/voice/transcribe",
      headers,
      payload: {
        audio_base64: VALID_SAMPLE_B64,
        mime_type: "audio/webm",
        language_hint: "auto",
        expecting_confirmation: true,
      },
    });

    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({
      transcript: "uh maybe yes",
      confidence: 0.41,
      low_confidence: true,
      confirm_intent: "none",
    });
  });

  it("rejects invalid base64, unsupported MIME, and oversized audio payloads", async () => {
    const badB64 = await app.inject({
      method: "POST",
      url: "/api/voice/transcribe",
      headers,
      payload: { audio_base64: "%%%invalid%%%", mime_type: "audio/webm", language_hint: "auto" },
    });
    expect(badB64.statusCode).toBe(400);
    expect(badB64.json().error.code).toBe("INVALID_AUDIO");

    const badMime = await app.inject({
      method: "POST",
      url: "/api/voice/transcribe",
      headers,
      payload: { audio_base64: VALID_SAMPLE_B64, mime_type: "audio/mpeg", language_hint: "auto" },
    });
    expect(badMime.statusCode).toBe(415);
    expect(badMime.json().error.code).toBe("UNSUPPORTED_MIME");

    const overDecoded = Buffer.alloc(MAX_AUDIO_BYTES + 128, 7).toString("base64");
    const tooLarge = await app.inject({
      method: "POST",
      url: "/api/voice/transcribe",
      headers,
      payload: { audio_base64: overDecoded, mime_type: "audio/webm", language_hint: "auto" },
    });
    expect(tooLarge.statusCode).toBe(413);
    expect(tooLarge.json().error.code).toBe("PAYLOAD_TOO_LARGE");
  });

  it("enforces authentication and CSRF protection on cookie requests", async () => {
    const unauth = await app.inject({
      method: "POST",
      url: "/api/voice/transcribe",
      payload: { audio_base64: VALID_SAMPLE_B64, mime_type: "audio/webm", language_hint: "auto" },
    });
    expect(unauth.statusCode).toBe(401);

    const guest = await app.inject({ method: "POST", url: "/api/auth/guest", payload: PROFILE, headers: { origin: ORIGIN } });
    const cookieVal = guest.cookies.find((c) => c.name === COOKIE)!.value;
    const csrfBlocked = await app.inject({
      method: "POST",
      url: "/api/voice/transcribe",
      headers: { cookie: `${COOKIE}=${cookieVal}`, origin: "https://evil.example" },
      payload: { audio_base64: VALID_SAMPLE_B64, mime_type: "audio/webm", language_hint: "auto" },
    });
    expect(csrfBlocked.statusCode).toBe(403);
  });

  it("handles Gemini provider failure gracefully via HTTP error", async () => {
    mockTranscribe.mockRejectedValueOnce(Object.assign(new Error("Upstream unavailable"), { status: 503 }));
    const r = await app.inject({
      method: "POST",
      url: "/api/voice/transcribe",
      headers,
      payload: { audio_base64: VALID_SAMPLE_B64, mime_type: "audio/webm", language_hint: "auto" },
    });
    expect(r.statusCode).toBeGreaterThanOrEqual(500);
    expect(r.json().error).toBeDefined();
    expect(JSON.stringify(r.json())).not.toContain("GEMINI_API_KEY");
  });

  it("never persists audio to PostgreSQL or disk and never logs audio payloads", async () => {
    const uniqueMarker = `VOICE_PRIVACY_MARKER_${Date.now()}`;
    const markedAudioB64 = Buffer.from(`${uniqueMarker}_audio_bytes_padding_123456`).toString("base64");
    const tmpBefore = new Set(fs.readdirSync(os.tmpdir()));
    const tablesBefore = (await pool.query("select tablename from pg_tables where schemaname='public' order by tablename")).rows.map(
      (r) => r.tablename,
    );

    const loggedLines: string[] = [];
    const origLog = console.log;
    const origInfo = console.info;
    const origErr = console.error;
    console.log = (...a: unknown[]) => loggedLines.push(a.map(String).join(" "));
    console.info = (...a: unknown[]) => loggedLines.push(a.map(String).join(" "));
    console.error = (...a: unknown[]) => loggedLines.push(a.map(String).join(" "));

    try {
      mockTranscribe.mockResolvedValueOnce({
        transcript: "Show open veg restaurants",
        english_text: "Show open veg restaurants",
        detected_language: "en-IN",
        confidence: 0.91,
        confirm_intent: "none",
      });

      const r = await app.inject({
        method: "POST",
        url: "/api/voice/transcribe",
        headers,
        payload: { audio_base64: markedAudioB64, mime_type: "audio/webm", language_hint: "en-IN" },
      });
      expect(r.statusCode).toBe(200);
    } finally {
      console.log = origLog;
      console.info = origInfo;
      console.error = origErr;
    }

    const tmpAfter = fs.readdirSync(os.tmpdir()).filter((f) => !tmpBefore.has(f) && f.includes("voice"));
    expect(tmpAfter).toEqual([]);

    const tablesAfter = (await pool.query("select tablename from pg_tables where schemaname='public' order by tablename")).rows.map(
      (r) => r.tablename,
    );
    expect(tablesAfter).toEqual(tablesBefore);
    expect(tablesAfter.some((t) => t.includes("voice") || t.includes("audio"))).toBe(false);

    const combinedLogs = loggedLines.join("\n");
    expect(combinedLogs).not.toContain(markedAudioB64);
    expect(combinedLogs).not.toContain(uniqueMarker);
    // Also verify no audio files written under workspace
    const projectAudioFiles = fs.readdirSync(path.resolve(process.cwd())).filter((f) => /\.(webm|mp4|ogg|wav)$/i.test(f));
    expect(projectAudioFiles).toEqual([]);
  });
});

describe("POST /api/voice/transcribe rate limiting", () => {
  const pool = makePool(inject("dbUrl"));
  const clock = new ManualClock(DINNER);
  const mockTranscribe = vi.fn<VoiceTranscriber["transcribe"]>().mockResolvedValue({
    transcript: "Biryani",
    english_text: "Biryani",
    detected_language: "en-IN",
    confidence: 0.95,
    confirm_intent: "none",
  });
  const services = createServices(
    pool,
    clock,
    { ...readConfig({}), RATE_LIMITS: "on" },
    { voiceTranscriber: { transcribe: mockTranscribe } },
  );

  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildApp(services);
  });
  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  it("returns 429 RATE_LIMITED when exceeding 20 voice transcriptions per minute", async () => {
    const tokenRes = await app.inject({ method: "POST", url: "/api/eval/token", payload: PROFILE });
    const headers = { authorization: `Bearer ${tokenRes.json().token}` };

    for (let i = 0; i < 20; i++) {
      const r = await app.inject({
        method: "POST",
        url: "/api/voice/transcribe",
        headers,
        payload: { audio_base64: VALID_SAMPLE_B64, mime_type: "audio/webm", language_hint: "auto" },
      });
      expect(r.statusCode).toBe(200);
    }

    const blocked = await app.inject({
      method: "POST",
      url: "/api/voice/transcribe",
      headers,
      payload: { audio_base64: VALID_SAMPLE_B64, mime_type: "audio/webm", language_hint: "auto" },
    });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe("RATE_LIMITED");
  });
});
