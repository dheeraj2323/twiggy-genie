// Browser Web Speech API text-to-speech controller + deterministic spoken-text formatter.
// Supports immediate barge-in cancellation, prevents overlapping utterances,
// detects regional OS voices via getVoices() + voiceschanged, and discloses fallbacks honestly.

export type SpeechLanguage = "en-IN" | "hi-IN" | "kn-IN" | "te-IN";

export const SPEECH_LANGUAGE_OPTIONS: { code: SpeechLanguage; label: string }[] = [
  { code: "en-IN", label: "English (India)" },
  { code: "hi-IN", label: "Hindi (India)" },
  { code: "kn-IN", label: "Kannada (India)" },
  { code: "te-IN", label: "Telugu (India)" },
];

export interface VoiceResolution {
  voice: SpeechSynthesisVoice | null;
  requestedLang: SpeechLanguage;
  exactMatch: boolean;
  fallbackUsed: boolean;
  notice: string | null;
}

/**
 * Formats a displayed Genie reply into concise, natural spoken text without modifying the UI text.
 * Strips markdown, bullets, internal IDs, and raw JSON; speaks ₹ currency and abbreviations naturally.
 */
export function formatSpokenText(raw: string, maxChars = 420, lang: SpeechLanguage = "en-IN"): string {
  if (!raw || !raw.trim()) return "";
  const trimmed = raw.trim();
  const hi = lang === "hi-IN";

  // Never read raw JSON objects or arrays aloud
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    return "";
  }

  let s = trimmed
    // Strip fenced code blocks and inline JSON-like tool dumps
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\{[^{}]*"[^"]+"\s*:[^{}]*\}/g, " ")
    // Markdown links [label](url) -> label
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    // Markdown headings, bold, italics, inline code
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_`~]/g, "")
    // Remove internal IDs (UUIDs, confirmation tokens, catalogue IDs like R001 / D0001)
    .replace(/ऑर्डर संख्या\s*[a-f0-9-]{36}।?/gi, "")
    .replace(/\bOrder ID:\s*[a-f0-9-]{8,}\b\.?/gi, "")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "")
    .replace(/\bconf_[A-Za-z0-9_-]{6,}\b/g, "")
    .replace(/\b[RD]\d{3,4}\b/g, "")
    // Bullet points and list prefixes -> natural pauses
    .replace(/^\s*[•‣▪-]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    // Currency ₹1,250 or ₹270 -> "1250 rupees" / "270 rupees"
    .replace(/₹\s*(\d[\d,]*)(?:\.(\d+))?/g, (_m, whole: string, dec?: string) => {
      const clean = whole.replaceAll(",", "");
      return (dec ? `${clean}.${dec}` : clean) + (hi ? " रुपये" : " rupees");
    })
    // Quantity symbol "2 × Dish" -> "2 Dish"
    .replace(/\b(\d+)\s*[×x]\s+/g, "$1 ")
    // Common abbreviations
    .replace(/\b(\d+)\s*mins?\b/gi, hi ? "$1 मिनट" : "$1 minutes")
    .replace(/\bapprox\.?\b/gi, hi ? "लगभग" : "approximately")
    .replace(/\bETA\b/g, hi ? "पहुँचने का अनुमानित समय" : "estimated delivery time")
    // Collapse newlines into sentence pauses
    .replace(/\n+/g, hi ? "। " : ". ")
    .replace(/।\s*।/g, "।")
    .replace(/\.\s*\./g, ".")
    .replace(/\s+/g, " ")
    .trim();

  if (!s) return "";
  if (s.length <= maxChars) return s;

  // Truncate cleanly at a sentence boundary when possible
  const slice = s.slice(0, maxChars);
  const lastPeriod = Math.max(slice.lastIndexOf("। "), slice.lastIndexOf(". "), slice.lastIndexOf("? "), slice.lastIndexOf("! "));
  if (lastPeriod >= Math.floor(maxChars * 0.45)) {
    return slice.slice(0, lastPeriod + 1).trim();
  }
  const lastSpace = slice.lastIndexOf(" ");
  return `${(lastSpace > 40 ? slice.slice(0, lastSpace) : slice).trim()}…`;
}

export function resolveSpeechVoice(voices: SpeechSynthesisVoice[], requestedLang: SpeechLanguage): VoiceResolution {
  const label = SPEECH_LANGUAGE_OPTIONS.find((o) => o.code === requestedLang)?.label ?? requestedLang;
  // Some browsers can synthesize hi-IN even before exposing a matching voice.
  // Pinning an English voice here overrides the language on the utterance.
  if (requestedLang === "hi-IN") {
    const voice = voices.find(v => /^hi[-_]in$/i.test(v.lang)) ?? voices.find(v => /^hi(?:[-_]|$)/i.test(v.lang));
    return { voice: voice ?? null, requestedLang, exactMatch: !!voice, fallbackUsed: !voice,
      notice: voice ? null : "हिंदी की आवाज़ नहीं मिली। अगर आवाज़ न आए तो अपने उपकरण में हिंदी की आवाज़ जोड़ें।" };
  }
  if (!voices.length) {
    return {
      voice: null,
      requestedLang,
      exactMatch: false,
      fallbackUsed: false,
      notice: `No browser speech voices detected yet for ${label}. Browser default voice will be attempted.`,
    };
  }

  const reqLower = requestedLang.toLowerCase();
  const baseLang = reqLower.split("-")[0];

  const exact = voices.find((v) => v.lang.toLowerCase() === reqLower);
  if (exact) {
    return { voice: exact, requestedLang, exactMatch: true, fallbackUsed: false, notice: null };
  }

  const prefix = voices.find((v) => v.lang.toLowerCase().startsWith(`${baseLang}-`) || v.lang.toLowerCase() === baseLang);
  if (prefix) {
    return { voice: prefix, requestedLang, exactMatch: true, fallbackUsed: false, notice: null };
  }

  const enIn = voices.find((v) => v.lang.toLowerCase() === "en-in");
  const anyEn = voices.find((v) => v.lang.toLowerCase().startsWith("en"));
  const fallback = enIn ?? anyEn ?? voices[0];

  return {
    voice: fallback,
    requestedLang,
    exactMatch: false,
    fallbackUsed: true,
    notice: `${label} voice is not installed in this browser. Falling back to ${fallback.name} (${fallback.lang}).`,
  };
}

export interface SpeechEnv {
  speechSynthesis?: SpeechSynthesis;
  UtteranceCtor?: typeof SpeechSynthesisUtterance;
}

export interface SpeakCallbacks {
  onStart?: () => void;
  onEnd?: (completed?: boolean) => void;
  onError?: (message: string) => void;
}

export class VoiceSpeaker {
  private synth: SpeechSynthesis | null;
  private UtteranceCtor: typeof SpeechSynthesisUtterance | null;
  private voices: SpeechSynthesisVoice[] = [];
  private listeners = new Set<(voices: SpeechSynthesisVoice[]) => void>();
  private speaking = false;
  private paused = false;
  private seq = 0;
  private playbackTimer?: ReturnType<typeof setTimeout>;
  private onVoicesChangedBound: (() => void) | null = null;

  constructor(env: SpeechEnv = {}) {
    this.synth = env.speechSynthesis ?? (typeof window !== "undefined" && "speechSynthesis" in window ? window.speechSynthesis : null);
    this.UtteranceCtor =
      env.UtteranceCtor ?? (typeof SpeechSynthesisUtterance !== "undefined" ? SpeechSynthesisUtterance : null);

    if (this.synth) {
      this.refreshVoices();
      this.onVoicesChangedBound = () => this.refreshVoices();
      if (typeof this.synth.addEventListener === "function") {
        this.synth.addEventListener("voiceschanged", this.onVoicesChangedBound);
      } else {
        this.synth.onvoiceschanged = this.onVoicesChangedBound;
      }
    }
  }

  isSupported(): boolean {
    return Boolean(this.synth && this.UtteranceCtor);
  }

  isSpeaking(): boolean {
    return this.speaking;
  }

  isPaused(): boolean {
    return this.paused;
  }

  getVoices(): SpeechSynthesisVoice[] {
    if (this.synth && this.voices.length === 0) this.refreshVoices(false);
    return this.voices;
  }

  subscribeVoices(fn: (voices: SpeechSynthesisVoice[]) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  resolveVoice(lang: SpeechLanguage): VoiceResolution {
    return resolveSpeechVoice(this.getVoices(), lang);
  }

  speak(rawText: string, lang: SpeechLanguage = "en-IN", callbacks: SpeakCallbacks = {}): VoiceResolution {
    // Always cancel prior speech immediately to prevent overlapping utterances (barge-in safe)
    this.stop();

    const resolution = this.resolveVoice(lang);
    const spoken = formatSpokenText(rawText, 420, lang);
    if (!spoken) {
      callbacks.onEnd?.();
      return resolution;
    }

    if (!this.synth || !this.UtteranceCtor) {
      callbacks.onError?.("Text-to-speech is not supported in this browser.");
      return resolution;
    }

    const mySeq = ++this.seq;
    const utterance = new this.UtteranceCtor(spoken);
    if (resolution.voice) {
      utterance.voice = resolution.voice;
      utterance.lang = lang === "hi-IN" ? lang : resolution.voice.lang;
    } else {
      utterance.lang = lang;
    }
    utterance.rate = 1.02;
    utterance.pitch = 1.0;

    // Some browsers accept speak() and never fire start, end or error. A stalled
    // utterance must release listening without ever counting as a spoken preview.
    const waitForPlayback = (ms: number) => {
      clearTimeout(this.playbackTimer);
      this.playbackTimer = setTimeout(() => {
        if (mySeq !== this.seq) return;
        if (this.paused) return waitForPlayback(ms);
        this.stop();
        callbacks.onError?.("Audio playback stalled. Please read Genie's reply on screen.");
      }, ms);
    };
    utterance.onstart = () => {
      if (mySeq !== this.seq) return;
      waitForPlayback(50_000);
      this.speaking = true;
      this.paused = false;
      callbacks.onStart?.();
    };
    utterance.onend = () => {
      if (mySeq !== this.seq) return;
      this.seq++;
      clearTimeout(this.playbackTimer);
      this.speaking = false;
      this.paused = false;
      callbacks.onEnd?.();
    };
    utterance.onerror = (ev: SpeechSynthesisErrorEvent) => {
      if (mySeq !== this.seq) return;
      this.seq++;
      clearTimeout(this.playbackTimer);
      this.speaking = false;
      this.paused = false;
      if (ev.error === "canceled" || ev.error === "interrupted") {
        callbacks.onEnd?.(false);
        return;
      }
      callbacks.onError?.("Could not play spoken response in this browser.");
    };

    this.speaking = true;
    this.paused = false;
    waitForPlayback(8_000);
    try {
      this.synth.speak(utterance);
    } catch {
      if (mySeq === this.seq) {
        this.stop();
        callbacks.onError?.("Could not play spoken response in this browser.");
      }
    }
    return resolution;
  }

  stop(): void {
    this.seq++;
    clearTimeout(this.playbackTimer);
    this.speaking = false;
    this.paused = false;
    if (this.synth) {
      try {
        this.synth.cancel();
      } catch {
        // ignore
      }
    }
  }

  pause(): void {
    if (this.synth && this.speaking && !this.paused) {
      try {
        this.synth.pause();
        this.paused = true;
      } catch {
        // ignore
      }
    }
  }

  resume(): void {
    if (this.synth && this.paused) {
      try {
        this.synth.resume();
        this.paused = false;
      } catch {
        // ignore
      }
    }
  }

  dispose(): void {
    this.stop();
    if (this.synth && this.onVoicesChangedBound) {
      if (typeof this.synth.removeEventListener === "function") {
        this.synth.removeEventListener("voiceschanged", this.onVoicesChangedBound);
      } else if (this.synth.onvoiceschanged === this.onVoicesChangedBound) {
        this.synth.onvoiceschanged = null;
      }
    }
    this.listeners.clear();
  }

  private refreshVoices(notify = true): void {
    if (!this.synth) return;
    try {
      this.voices = this.synth.getVoices() ?? [];
      if (notify) {
        for (const fn of this.listeners) fn(this.voices);
      }
    } catch {
      this.voices = [];
    }
  }
}
