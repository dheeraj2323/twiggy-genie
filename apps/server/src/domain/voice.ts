// Stateless backend speech-to-text transcription using the existing @google/genai SDK.
// Never persists audio to disk or PostgreSQL, never logs audio payloads, and never authorizes order placement.
import { GoogleGenAI } from "@google/genai";
import type pg from "pg";
import { z } from "zod";
import { classifyProviderError, type ProviderHealthManager } from "../agent/failover.ts";
import { providerError } from "../agent/provider.ts";
import { withinModelDeadline } from "../agent/modelDeadline.ts";
import { resolveProviderChain, type Config } from "../config.ts";
import { AppError } from "../errors.ts";
import {
  loadUserCityCatalogue,
  validateVoiceUtterance,
  type VoiceValidationResult,
} from "./voiceIntelligence.ts";
import { analyzeUtteranceLanguage, type LanguageAnalysis } from "./voiceLanguage.ts";

export const MAX_AUDIO_BYTES = 2 * 1024 * 1024; // 2 MB decoded limit
export const LOW_CONFIDENCE_THRESHOLD = 0.65;

export const ALLOWED_AUDIO_MIMES = ["audio/webm", "audio/mp4", "audio/ogg", "audio/wav"] as const;
export type AllowedAudioMime = (typeof ALLOWED_AUDIO_MIMES)[number];

export const VOICE_LANGUAGE_HINTS = ["auto", "en-IN", "hi-IN", "kn-IN", "te-IN"] as const;
export type VoiceLanguageHint = (typeof VOICE_LANGUAGE_HINTS)[number];

export const DETECTED_LANGUAGES = ["en-IN", "hi-IN", "kn-IN", "te-IN", "unknown"] as const;
export type DetectedLanguage = (typeof DETECTED_LANGUAGES)[number];

export const CONFIRM_INTENTS = ["yes", "no", "none"] as const;
export type ConfirmIntent = (typeof CONFIRM_INTENTS)[number];

export const transcribeRequestSchema = z.strictObject({
  audio_base64: z.string().min(1, "Audio payload is required"),
  mime_type: z.string().trim().min(1, "MIME type is required").max(100),
  language_hint: z.enum(VOICE_LANGUAGE_HINTS).default("auto"),
  expecting_confirmation: z.boolean().optional().default(false),
  include_intelligence: z.boolean().optional().default(false),
});

export type TranscribeRequest = z.input<typeof transcribeRequestSchema>;

export interface TranscribeResult {
  transcript: string;
  english_text: string | null;
  detected_language: DetectedLanguage;
  confidence: number;
  low_confidence: boolean;
  /** Informational hint only — NEVER authorizes order placement. */
  confirm_intent: ConfirmIntent;
  /** Optional additive Voice Intelligence metadata returned when include_intelligence=true. */
  language?: LanguageAnalysis;
  validation?: VoiceValidationResult;
}

const modelResponseSchema = z.object({
  transcript: z.string().trim().max(1000).default(""),
  english_text: z.string().trim().max(1000).nullable().optional(),
  detected_language: z.enum(DETECTED_LANGUAGES).catch("unknown"),
  confidence: z.coerce.number().min(0).max(1).catch(0),
  confirm_intent: z.enum(CONFIRM_INTENTS).catch("none"),
});

export interface VoiceTranscriber {
  transcribe(input: {
    audioBase64: string;
    mimeType: AllowedAudioMime;
    languageHint: VoiceLanguageHint;
    expectingConfirmation: boolean;
  }): Promise<Omit<TranscribeResult, "low_confidence">>;
}

/** Strips optional codec params (e.g. "audio/webm;codecs=opus") and validates against the strict allowlist. */
export function normalizeAudioMime(raw: string): AllowedAudioMime {
  const base = raw.split(";")[0].trim().toLowerCase();
  if ((ALLOWED_AUDIO_MIMES as readonly string[]).includes(base)) {
    return base as AllowedAudioMime;
  }
  throw new AppError(
    "UNSUPPORTED_MIME",
    `Unsupported audio MIME type "${base || raw}". Allowed: ${ALLOWED_AUDIO_MIMES.join(", ")}.`,
    415,
  );
}

/** Validates base64 format and decoded size <= 2 MB without logging or persisting audio bytes. */
export function validateAudioBase64(raw: string): { normalizedBase64: string; byteLength: number } {
  const trimmed = raw.trim();
  const maxB64Len = Math.ceil((MAX_AUDIO_BYTES * 4) / 3) + 64;
  if (trimmed.length > maxB64Len) {
    throw new AppError("PAYLOAD_TOO_LARGE", "Audio clip exceeds the 2 MB maximum size limit.", 413);
  }
  if (!trimmed || trimmed.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    throw new AppError("INVALID_AUDIO", "Audio payload is not valid base64.", 400);
  }
  const buf = Buffer.from(trimmed, "base64");
  if (buf.length < 16) {
    throw new AppError("INVALID_AUDIO", "Audio clip is empty or too short to transcribe.", 400);
  }
  if (buf.length > MAX_AUDIO_BYTES) {
    throw new AppError("PAYLOAD_TOO_LARGE", "Audio clip exceeds the 2 MB maximum size limit.", 413);
  }
  // Canonical check catches corrupted padding / non-canonical trailing bits
  if (buf.toString("base64").replace(/=+$/, "") !== trimmed.replace(/=+$/, "")) {
    throw new AppError("INVALID_AUDIO", "Audio payload is not valid base64.", 400);
  }
  return { normalizedBase64: trimmed, byteLength: buf.length };
}

function buildTranscriptionPrompt(languageHint: VoiceLanguageHint, expectingConfirmation: boolean): string {
  const langLine =
    languageHint === "auto"
      ? "The speaker may use English (en-IN), Hindi (hi-IN), Kannada (kn-IN), Telugu (te-IN), or Indian code-switching."
      : `Preferred language hint: ${languageHint}. Still detect the actual spoken language accurately.`;

  return [
    "Transcribe the user's food-ordering voice clip accurately and return ONLY valid JSON.",
    langLine,
    expectingConfirmation
      ? "Context: the user may be responding to an order preview (confirming, declining, or requesting a change). Still never guess or invent words."
      : "",
    "Rules:",
    "- Never invent missing words, dish names, quantities, prices, or allergens.",
    "- If audio is silent, unintelligible, or background noise, return transcript \"\", english_text null, confidence 0.0, confirm_intent \"none\".",
    "- Preserve the original spoken language in `transcript`. For Hindi use Devanagari, keeping English words actually spoken. Tag Hindi sentences containing English food names hi-IN. Never translate an affirmative into yes in the transcript.",
    "- Provide a faithful canonical English version in `english_text` (or null if uncertain/silent). Keep dish names, quantities, rupee numbers, and allergens exact.",
    "- Set `detected_language` to one of: \"en-IN\", \"hi-IN\", \"kn-IN\", \"te-IN\", \"unknown\".",
    "- Set `confidence` to a realistic number between 0.0 and 1.0.",
    "- Set `confirm_intent` to \"yes\" ONLY if the utterance is unmistakably an affirmative confirmation, \"no\" if unmistakably a refusal/cancellation, otherwise \"none\".",
    'JSON schema: {"transcript": string, "english_text": string | null, "detected_language": "en-IN"|"hi-IN"|"kn-IN"|"te-IN"|"unknown", "confidence": number, "confirm_intent": "yes"|"no"|"none"}',
  ]
    .filter(Boolean)
    .join("\n");
}

function parseModelJson(rawText: string): Omit<TranscribeResult, "low_confidence"> {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    throw new AppError("TRANSCRIPTION_FAILED", "Could not parse transcription result. Please try again or type your request.", 502);
  }
  const safe = modelResponseSchema.safeParse(parsed);
  if (!safe.success) {
    throw new AppError("TRANSCRIPTION_FAILED", "Transcription returned an invalid format. Please try again.", 502);
  }
  const d = safe.data;
  return {
    transcript: d.transcript,
    english_text: d.english_text && d.english_text.length > 0 ? d.english_text : d.transcript && d.detected_language === "en-IN" ? d.transcript : null,
    detected_language: d.detected_language,
    confidence: Number(d.confidence.toFixed(2)),
    confirm_intent: d.confirm_intent,
  };
}

export function geminiVoiceTranscriber(
  cfg: Pick<Config, "GEMINI_API_KEY" | "GEMINI_MODEL"> & Partial<Config>,
  client?: Pick<GoogleGenAI, "models">,
  opts: { health?: ProviderHealthManager; models?: string[] } = {},
): VoiceTranscriber {
  let cachedClient = client;
  const resolveGeminiModels = (): string[] => {
    if (opts.models?.length) return opts.models;
    if ("AI_FAILOVER_ENABLED" in cfg && "LLM_PROVIDER" in cfg) {
      const chainModels = resolveProviderChain(cfg as Config)
        .filter((t) => t.provider === "gemini")
        .map((t) => t.model);
      if (chainModels.length) return chainModels;
    }
    return [cfg.GEMINI_MODEL];
  };

  return {
    async transcribe({ audioBase64, mimeType, languageHint, expectingConfirmation }) {
      if (!cachedClient) {
        if (!cfg.GEMINI_API_KEY) {
          throw new AppError("LLM_NOT_CONFIGURED", "Voice transcription requires GEMINI_API_KEY in .env.", 503);
        }
        cachedClient = new GoogleGenAI({ apiKey: cfg.GEMINI_API_KEY });
      }
      const models = resolveGeminiModels();
      const cooldownMs = cfg.AI_PROVIDER_COOLDOWN_MS ?? 900_000;
      let lastErr: unknown = null;
      const deadline = performance.now() + 17_000; // Leave room inside the browser's 20s transcription timeout.
      const client = cachedClient;

      for (let i = 0; i < models.length; i++) {
        const model = models[i];
        const target = { provider: "gemini", model };
        if (opts.health && models.length > 1 && !opts.health.isHealthy(target)) {
          continue;
        }
        try {
          // Keep the per-attempt limit local. The SDK converts httpOptions.timeout
          // into X-Server-Timeout, and Gemini rejects deadlines below 10 seconds.
          const attemptMs = Math.min(8_000, deadline - performance.now());
          const res = await withinModelDeadline(attemptMs, (signal) => client.models.generateContent({
            model,
            contents: [
              {
                role: "user",
                parts: [
                  { inlineData: { data: audioBase64, mimeType } },
                  { text: buildTranscriptionPrompt(languageHint, expectingConfirmation) },
                ],
              },
            ],
            config: {
              abortSignal: signal,
              responseMimeType: "application/json",
              temperature: 0,
            },
          }));
          const text = typeof res.text === "string" ? res.text : "";
          if (!text.trim()) {
            throw new AppError("TRANSCRIPTION_FAILED", "No speech could be transcribed. Please try speaking again.", 502);
          }
          opts.health?.markHealthy(target);
          if (i > 0) {
            console.info(
              `AI_FAILOVER: voice transcription fallback selected successfully. ${JSON.stringify({
                primary_model: models[0],
                fallback_model: model,
              })}`,
            );
          }
          return parseModelJson(text);
        } catch (e) {
          if (e instanceof AppError) {
            // A local timeout can use the next model without marking the shared
            // chat provider unhealthy. Never retry transcription validation errors.
            if (e.code !== "LLM_UNAVAILABLE" || performance.now() >= deadline) throw e;
            lastErr = e;
            continue;
          }
          const wrapped = providerError("gemini", e, cooldownMs);
          if (wrapped.code === "LLM_INVALID_REQUEST") {
            throw new AppError(wrapped.code, "I couldn't transcribe that recording. Please try speaking again or type your message.", wrapped.status);
          }
          const classification = classifyProviderError(wrapped, "gemini", cooldownMs);
          if (!classification.shouldFailover) throw wrapped;
          if (classification.markUnhealthy) opts.health?.markUnhealthy(target, classification);
          lastErr = wrapped;
          if (i < models.length - 1) {
            console.warn(
              `AI_FAILOVER: voice transcription failed on gemini/${model} (${classification.category}); trying fallback.`,
            );
          }
        }
      }
      if (lastErr) throw lastErr;
      throw new AppError("LLM_UNAVAILABLE", "Genie voice transcription is temporarily unavailable. Please try again shortly.", 503);
    },
  };
}

export function voiceService(
  cfg: Pick<Config, "GEMINI_API_KEY" | "GEMINI_MODEL"> & Partial<Config>,
  transcriber?: VoiceTranscriber,
  pool?: pg.Pool,
  health?: ProviderHealthManager,
) {
  const activeTranscriber = transcriber ?? geminiVoiceTranscriber(cfg, undefined, { health });
  return {
    async transcribe(input: TranscribeRequest, userId?: string): Promise<TranscribeResult> {
      const mimeType = normalizeAudioMime(input.mime_type);
      const { normalizedBase64 } = validateAudioBase64(input.audio_base64);
      const raw = await activeTranscriber.transcribe({
        audioBase64: normalizedBase64,
        mimeType,
        languageHint: input.language_hint ?? "auto",
        expectingConfirmation: Boolean(input.expecting_confirmation),
      });

      const transcript = raw.transcript.trim();
      const englishText = raw.english_text?.trim() || null;
      const confidence = Math.max(0, Math.min(1, raw.confidence));

      const langAnalysis = analyzeUtteranceLanguage({
        transcript,
        providerLanguage: raw.detected_language,
        providerConfidence: confidence,
        lowConfidenceThreshold: LOW_CONFIDENCE_THRESHOLD,
      });

      const detectedLanguage = input.include_intelligence ? langAnalysis.detected_language : raw.detected_language;
      const lowConfidence = !transcript || confidence < LOW_CONFIDENCE_THRESHOLD || detectedLanguage === "unknown";

      const base: TranscribeResult = {
        transcript,
        english_text: englishText,
        detected_language: detectedLanguage,
        confidence,
        low_confidence: lowConfidence,
        // Never flag confirm_intent="yes" on low-confidence or empty audio.
        confirm_intent: lowConfidence ? "none" : raw.confirm_intent,
      };

      if (input.include_intelligence) {
        const catalogue = pool && userId ? await loadUserCityCatalogue(pool, userId) : { restaurants: [], dishes: [] };
        base.language = langAnalysis;
        base.validation = validateVoiceUtterance({
          transcript,
          englishText,
          language: langAnalysis,
          expectingConfirmation: Boolean(input.expecting_confirmation),
          providerAffirmative: raw.confirm_intent === "yes",
          providerNegative: raw.confirm_intent === "no",
          catalogue,
        });
      }

      return base;
    },
  };
}
