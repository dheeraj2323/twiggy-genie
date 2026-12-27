import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { inject } from "vitest";
import type { FastifyInstance } from "fastify";
import { ManualClock } from "../src/clock.ts";
import { readConfig } from "../src/config.ts";
import { makePool } from "../src/db.ts";
import { analyzeUtteranceLanguage } from "../src/domain/voiceLanguage.ts";
import { validateVoiceUtterance } from "../src/domain/voiceIntelligence.ts";
import type { VoiceTranscriber } from "../src/domain/voice.ts";
import { buildApp } from "../src/http.ts";
import { createServices } from "../src/services.ts";
import { DINNER } from "./helpers.ts";

const SAMPLE_B64 = Buffer.from("RIFF____WAVEfmt_voice_intel_payload_1234567890").toString("base64");

describe("Modular automatic language detection (voiceLanguage.ts)", () => {
  it("detects English, Hindi, Kannada, Telugu, and Hinglish code-switching without inventing confidence", () => {
    const en = analyzeUtteranceLanguage({
      transcript: "I want spicy veg biryani under 300 rupees",
      providerLanguage: "en-IN",
      providerConfidence: 0.94,
      lowConfidenceThreshold: 0.65,
    });
    expect(en).toMatchObject({ detected_language: "en-IN", script: "latin", code_switched: false, reliable: true, provider_confidence: 0.94 });

    const hi = analyzeUtteranceLanguage({
      transcript: "मुझे 300 रुपये के अंदर पनीर बिरयानी चाहिए",
      providerLanguage: "hi-IN",
      providerConfidence: 0.91,
      lowConfidenceThreshold: 0.65,
    });
    expect(hi).toMatchObject({ detected_language: "hi-IN", script: "devanagari", reliable: true, provider_confidence: 0.91 });

    const kn = analyzeUtteranceLanguage({
      transcript: "ನನಗೆ ಮಸಾಲೆ ದೋಸೆ ಬೇಕು",
      providerLanguage: "kn-IN",
      providerConfidence: 0.89,
      lowConfidenceThreshold: 0.65,
    });
    expect(kn).toMatchObject({ detected_language: "kn-IN", script: "kannada", reliable: true });

    const te = analyzeUtteranceLanguage({
      transcript: "నాకు స్పైసీ బిర్యానీ కావాలి",
      providerLanguage: "te-IN",
      providerConfidence: 0.9,
      lowConfidenceThreshold: 0.65,
    });
    expect(te).toMatchObject({ detected_language: "te-IN", script: "telugu", reliable: true });

    const hinglish = analyzeUtteranceLanguage({
      transcript: "Mujhe spicy paneer biryani under 300 chahiye",
      providerLanguage: "en-IN",
      providerConfidence: 0.88,
      lowConfidenceThreshold: 0.65,
    });
    expect(hinglish).toMatchObject({ detected_language: "hi-IN", code_switched: true, reliable: true, provider_confidence: 0.88 });
  });

  it("marks unreliable language detection cleanly and asks for clarification", () => {
    const unknown = analyzeUtteranceLanguage({
      transcript: "blargle foo",
      providerLanguage: "unknown",
      providerConfidence: 0.4,
      lowConfidenceThreshold: 0.65,
    });
    expect(unknown.reliable).toBe(false);
    expect(unknown.provider_confidence).toBe(0.4);
    expect(unknown.note).toMatch(/Language could not be reliably identified/i);
  });
});

describe("Seeded PostgreSQL Catalogue Voice Entity & Safety Validation", () => {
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
  let headers: Record<string, string> = {};

  beforeAll(async () => {
    app = await buildApp(services);
    const tokenRes = await app.inject({
      method: "POST",
      url: "/api/eval/token",
      payload: { diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 600 },
    });
    headers = { authorization: `Bearer ${tokenRes.json().token}` };
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  async function transcribe(text: string, preview = false, intent: "yes" | "none" = "none", english = text, confidence = 0.98) {
    mockTranscribe.mockResolvedValueOnce({
      transcript: text, english_text: english, detected_language: "en-IN", confidence, confirm_intent: intent,
    });
    const r = await app.inject({
      method: "POST", url: "/api/voice/transcribe", headers,
      payload: {
        audio_base64: SAMPLE_B64, mime_type: "audio/webm", include_intelligence: true, expecting_confirmation: preview,
      },
    });
    expect(r.statusCode).toBe(200);
    return r.json();
  }

  it.each([
    "Hello", "Hi", "Hey!", "I want to order", "What can I order?", "Track my order", "Check my order",
    "Status of the order.", "Show me both my orders.", "Where are my orders?", "Order status?",
    "Cancel my order", "Suggest something nice to eat", "Show me fries", "Can I get something nice for lunch?",
  ])("forwards complete conversational speech unchanged with the full city catalogue — %s", async (text) => {
    const result = await transcribe(text);
    expect(result.transcript).toBe(text);
    expect(result.validation).toMatchObject({ status: "ready", reasons: [], requires_explicit_confirmation: false });
  });

  it.each(["What is the total?", "Remove the dosa", "No, change the quantity", "Track my order"])(
    "distinguishes a non-approval during preview — %s", async (text) => {
      expect((await transcribe(text, true)).validation).toMatchObject({
        status: "ready", preview_non_confirmation: true, requires_explicit_confirmation: false,
      });
    },
  );

  it.each([
    "Can I get some fries?", "Add two dosas to my cart", "Order a burger",
    "I want to order some fries", "Remove the fries",
  ])("does not mistake plurals or unrelated items for a menu typo — %s", (text) => {
    const language = analyzeUtteranceLanguage({
      transcript: text, providerLanguage: "en-IN", providerConfidence: 0.95, lowConfidenceThreshold: 0.65,
    });
    const result = validateVoiceUtterance({
      language, transcript: text, englishText: text, expectingConfirmation: false,
      catalogue: {
        restaurants: [],
        dishes: ["Schezwan Fried Rice", "Mysore Masala Dosa", "Paneer Butter Masala", "Hakka Noodles"].map(
          (name, i) => ({ id: String(i), name, restaurant_name: "Sample" }),
        ),
      },
    });
    expect(result.status).toBe("ready");
    expect(result.matched_dishes.map(d => d.name)).toEqual(text.includes("dosas") ? ["Mysore Masala Dosa"] : []);
  });

  it.each([
    ["yes", "none", "please change it"], ["haan", "none", "yes"], ["Okay!", "none", "Okay!"],
    ["Yes, place the order", "none", "Yes, place the order"], ["go ahead", "yes", "go ahead"],
    ["sounds fine", "none", "yes"],
  ] as const)("keeps possible preview approvals behind explicit confirmation — %s", async (text, intent, english) => {
    const { validation } = await transcribe(text, true, intent, english);
    expect(validation.requires_explicit_confirmation).toBe(true);
    expect(validation.reasons).toContain("CHECKOUT_CONFIRMATION_REQUIRED");
    expect(validation.preview_non_confirmation).not.toBe(true);
  });

  it("does not clear garbled, cut-off or uncertain speech for automatic submission", async () => {
    for (const text of ["Order from.", "Add...", "um", "Order panir briyani"]) {
      expect((await transcribe(text)).validation.status, text).toBe("clarify");
    }
    const { validation } = await transcribe("Check my order", true, "none", "Check my order", 0.35);
    expect(validation.status).toBe("clarify");
    expect(validation.preview_non_confirmation).not.toBe(true);
  });

  it("validates clear real catalogue dish requests as ready", async () => {
    mockTranscribe.mockResolvedValueOnce({
      transcript: "Order Masala Dosa under 300",
      english_text: "Order Masala Dosa under 300",
      detected_language: "en-IN",
      confidence: 0.95,
      confirm_intent: "none",
    });

    const r = await app.inject({
      method: "POST",
      url: "/api/voice/transcribe",
      headers,
      payload: { audio_base64: SAMPLE_B64, mime_type: "audio/webm", language_hint: "auto", include_intelligence: true },
    });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.validation.status).toBe("ready");
    expect(body.validation.matched_dishes.length).toBeGreaterThan(0);
    expect(body.language.reliable).toBe(true);
  });

  it("flags misrecognized dishes with real diet-safe catalogue suggestions instead of silently substituting", async () => {
    mockTranscribe.mockResolvedValueOnce({
      transcript: "Order panir briyani",
      english_text: "Order panir briyani",
      detected_language: "en-IN",
      confidence: 0.88,
      confirm_intent: "none",
    });

    const r = await app.inject({
      method: "POST",
      url: "/api/voice/transcribe",
      headers,
      payload: { audio_base64: SAMPLE_B64, mime_type: "audio/webm", language_hint: "auto", include_intelligence: true },
    });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.validation.status).toBe("clarify");
    expect(body.validation.reasons).toContain("AMBIGUOUS_DISH");
    expect(body.validation.matched_dishes.length).toBeGreaterThan(0);
    // Must respect user's hard veg restriction (no chicken/mutton suggestions!)
    for (const d of body.validation.matched_dishes) {
      expect(d.name.toLowerCase()).not.toContain("chicken");
      expect(d.name.toLowerCase()).not.toContain("fish");
    }
  });

  it("flags ambiguous restaurant branch names when multiple branches exist in the city", () => {
    const res = validateVoiceUtterance({
      transcript: "Show menu from Dosa House",
      englishText: "Show menu from Dosa House",
      language: analyzeUtteranceLanguage({
        transcript: "Show menu from Dosa House",
        providerLanguage: "en-IN",
        providerConfidence: 0.94,
        lowConfidenceThreshold: 0.65,
      }),
      expectingConfirmation: false,
      catalogue: {
        restaurants: [
          { id: "R014", name: "Dosa House 14" },
          { id: "R041", name: "Dosa House 41" },
        ],
        dishes: [],
      },
    });
    expect(res.status).toBe("clarify");
    expect(res.reasons).toContain("AMBIGUOUS_RESTAURANT");
    expect(res.matched_restaurants.map((r) => r.name)).toEqual(["Dosa House 14", "Dosa House 41"]);
  });

  it("auto-allows recommendation and ordering utterances without quantity clarification while keeping incomplete-speech and checkout-confirmation holds", () => {
    const lang = analyzeUtteranceLanguage({
      transcript: "Hey Jenny, suggest me some restaurants that are available right now.",
      providerLanguage: "en-IN",
      providerConfidence: 0.98,
      lowConfidenceThreshold: 0.65,
    });

    // Exact screenshot sentence & natural prompts with "some" or no quantity must be ready for auto-submit
    for (const phrase of [
      "Hey Jenny, suggest me some restaurants that are available right now.",
      "Find me vegetarian restaurants in Bengaluru.",
      "I want something high in protein under 300 rupees.",
      "Show me South Indian restaurants.",
      "Find a good dosa place nearby.",
      "I want to order two chicken biryanis.",
      "Add biryani to my cart.",
      "Suggest some desserts.",
    ]) {
      const check = validateVoiceUtterance({
        transcript: phrase,
        englishText: phrase,
        language: lang,
        expectingConfirmation: false,
        catalogue: {
          restaurants: [{ id: "R001", name: "Chaat Hub 1" }],
          dishes: [{ id: "D001", name: "Masala Dosa (Regular)", restaurant_name: "Chaat Hub 1" }],
        },
      });
      expect(check.status, phrase).toBe("ready");
      expect(check.ambiguous_quantity, phrase).toBe(false);
      expect(check.reasons, phrase).not.toContain("AMBIGUOUS_QUANTITY");
    }

    const inc = validateVoiceUtterance({
      transcript: "Order from",
      englishText: "Order from",
      language: lang,
      expectingConfirmation: false,
      catalogue: { restaurants: [], dishes: [] },
    });
    expect(inc.status).toBe("clarify");
    expect(inc.reasons).toContain("INCOMPLETE_UTTERANCE");

    const conf = validateVoiceUtterance({
      transcript: "yes",
      englishText: "yes",
      language: lang,
      expectingConfirmation: true,
      catalogue: { restaurants: [], dishes: [] },
    });
    expect(conf.status).toBe("clarify");
    expect(conf.reasons).toContain("CHECKOUT_CONFIRMATION_REQUIRED");
    expect(conf.requires_explicit_confirmation).toBe(true);
  });
});
