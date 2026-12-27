// Modular automatic language detection and code-switching analysis for Voice Intelligence.
// Supports English (en-IN), Hindi (hi-IN), Kannada (kn-IN), Telugu (te-IN), and Hinglish/code-switching.
// Never invents confidence metadata: relies strictly on provider-supplied confidence plus deterministic script/lexical inspection.

export type SupportedVoiceLanguage = "en-IN" | "hi-IN" | "kn-IN" | "te-IN" | "unknown";
export type DetectedScript = "latin" | "devanagari" | "kannada" | "telugu" | "mixed" | "none";

export interface LanguageAnalysis {
  detected_language: SupportedVoiceLanguage;
  script: DetectedScript;
  code_switched: boolean;
  reliable: boolean;
  /** Strictly echoes provider-supplied confidence — never fabricated. */
  provider_confidence: number;
  note: string | null;
}

const RE_DEVANAGARI = /[\u0900-\u097F]/;
const RE_KANNADA = /[\u0C80-\u0CFF]/;
const RE_TELUGU = /[\u0C00-\u0C7F]/;
const RE_LATIN = /[A-Za-z]/;

// Conservative romanized function-word markers (distinct from English dish loanwords like biryani/dosa/paneer)
const HINGLISH_MARKERS = new Set([
  "mujhe",
  "mujhko",
  "chahiye",
  "chahie",
  "bhej",
  "bhejo",
  "mangwa",
  "mangwao",
  "dikhao",
  "dikhaiye",
  "batao",
  "bataiye",
  "khana",
  "khaana",
  "teekha",
  "tikha",
  "kam",
  "zyada",
  "jyada",
  "rupaye",
  "kahan",
  "kaise",
  "kya",
  "shukriya",
  "namaste",
  "mere",
  "dono",
  "pichle",
  "pichla",
  "andar",
  "wala",
  "wali",
  "haan",
  "nahi",
  "nahin",
  "kardo",
  "karo",
  "karna",
  "mera",
  "meri",
  "ek",
  "chaar",
]);

const KANGLISH_MARKERS = new Set([
  "nanage",
  "beku",
  "beda",
  "ondu",
  "eradu",
  "mooru",
  "kodi",
  "torsi",
  "torisi",
  "oota",
  "houdu",
  "illa",
  "khara",
  "kadime",
  "olage",
]);

const TENGLISH_MARKERS = new Set([
  "naaku",
  "naku",
  "kaavali",
  "kavali",
  "vaddhu",
  "vaddu",
  "okati",
  "rendu",
  "moodu",
  "ivvandi",
  "chupinchandi",
  "avunu",
  "ledu",
  "kaaram",
  "karam",
  "takkkuva",
  "takkuva",
  "lopala",
]);

const ENGLISH_MARKERS = new Set([
  "i",
  "want",
  "need",
  "order",
  "get",
  "show",
  "find",
  "under",
  "below",
  "within",
  "minutes",
  "min",
  "spicy",
  "mild",
  "less",
  "more",
  "please",
  "open",
  "restaurants",
  "restaurant",
  "menu",
  "cart",
  "yes",
  "no",
  "cancel",
  "confirm",
  "with",
  "without",
  "and",
  "from",
  "for",
  "me",
  "something",
  "veg",
  "vegetarian",
  "nonveg",
  "jain",
  "budget",
  "price",
  "rupees",
]);

export function detectScript(text: string): DetectedScript {
  const s = text.trim();
  if (!s) return "none";
  const hasDev = RE_DEVANAGARI.test(s);
  const hasKan = RE_KANNADA.test(s);
  const hasTel = RE_TELUGU.test(s);
  const hasLat = RE_LATIN.test(s);

  const count = [hasDev, hasKan, hasTel, hasLat].filter(Boolean).length;
  if (count > 1) return "mixed";
  if (hasDev) return "devanagari";
  if (hasKan) return "kannada";
  if (hasTel) return "telugu";
  if (hasLat) return "latin";
  return "none";
}

function tokenizeLatin(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Analyzes an utterance's language using deterministic Unicode script inspection,
 * conservative romanized Indian code-switching markers, and the provider's actual detection/confidence.
 */
export function analyzeUtteranceLanguage(input: {
  transcript: string;
  providerLanguage: SupportedVoiceLanguage;
  providerConfidence: number;
  lowConfidenceThreshold: number;
}): LanguageAnalysis {
  const text = input.transcript.trim();
  const providerConfidence = Math.max(0, Math.min(1, Number(input.providerConfidence) || 0));

  if (!text) {
    return {
      detected_language: "unknown",
      script: "none",
      code_switched: false,
      reliable: false,
      provider_confidence: providerConfidence,
      note: "No speech detected to identify language.",
    };
  }

  const script = detectScript(text);
  const tokens = tokenizeLatin(text);
  const hiHits = tokens.filter((t) => HINGLISH_MARKERS.has(t)).length;
  const knHits = tokens.filter((t) => KANGLISH_MARKERS.has(t)).length;
  const teHits = tokens.filter((t) => TENGLISH_MARKERS.has(t)).length;
  const enHits = tokens.filter((t) => ENGLISH_MARKERS.has(t)).length;

  let detected: SupportedVoiceLanguage = input.providerLanguage;
  let codeSwitched = false;

  // Unambiguous native scripts override noisy/unknown provider tags
  if (script === "devanagari") {
    detected = "hi-IN";
  } else if (script === "kannada") {
    detected = "kn-IN";
  } else if (script === "telugu") {
    detected = "te-IN";
  } else if (script === "mixed") {
    codeSwitched = true;
    if (RE_DEVANAGARI.test(text)) detected = "hi-IN";
    else if (RE_KANNADA.test(text)) detected = "kn-IN";
    else if (RE_TELUGU.test(text)) detected = "te-IN";
  } else if (script === "latin") {
    // Detect Hinglish / Kanglish / Tenglish code-switching
    if (hiHits >= 1 && enHits >= 1) {
      detected = "hi-IN";
      codeSwitched = true;
    } else if (knHits >= 1 && enHits >= 1) {
      detected = "kn-IN";
      codeSwitched = true;
    } else if (teHits >= 1 && enHits >= 1) {
      detected = "te-IN";
      codeSwitched = true;
    } else if (detected === "en-IN" && (hiHits >= 2 ||
        /\b(?:mujhe|mujhko|chahiye|chahie|dikhao|dikhaiye|batao|bataiye|mangwao|shukriya|dhanyavaad|dhanyawad)\b/i.test(text) ||
        /^(?:namaste|hindi (?:mein|me) (?:bolo|boliye|baat karo|jawab do))[.! ]*$/i.test(text))) {
      // A dish name plus one distinctive Hindi verb is enough even if the provider
      // labelled the Latin transcription English. Don't relax unknown-language holds.
      detected = "hi-IN";
    } else if (hiHits >= 2 && detected === "unknown") {
      detected = "hi-IN";
    } else if (knHits >= 2 && detected === "unknown") {
      detected = "kn-IN";
    } else if (teHits >= 2 && detected === "unknown") {
      detected = "te-IN";
    }
  }

  const reliable = detected !== "unknown" && providerConfidence >= input.lowConfidenceThreshold;
  const note = !reliable
    ? detected === "unknown"
      ? "Language could not be reliably identified — please repeat clearly."
      : "Transcription confidence is low — please confirm or repeat your request."
    : codeSwitched
      ? `Detected code-switched speech (${detected} + English).`
      : null;

  return {
    detected_language: detected,
    script,
    code_switched: codeSwitched,
    reliable,
    provider_confidence: providerConfidence,
    note,
  };
}
