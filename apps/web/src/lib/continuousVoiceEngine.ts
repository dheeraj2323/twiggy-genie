// Deterministic Voice Intelligence Engine for Twiggy Genie.
// Explicit states:
//   idle | listening | recording | transcribing | understanding | waiting_for_clarification |
//   transcript_ready | thinking | processing_tools | speaking | interrupted | recovering | ended | error
// Core invariants:
// - Automatic language detection per turn (en-IN, hi-IN, kn-IN, te-IN + Hinglish/code-switching).
// - Adaptive VAD + endpointing; mic physically stopped before TTS to prevent acoustic feedback loops.
// - Only a clear spoken yes to the just-presented preview can approve checkout hands-free.
//   Uncertain transcripts and unbound approvals stay on the review path.
// - Never blindly retries non-idempotent chat/order operations; prevents duplicate submissions and stale responses.
// - Tracks aggregate latency diagnostics strictly in memory without storing raw audio.
import {
  transcribeVoice,
  type VoiceDetectedLanguage,
  type VoiceLanguageAnalysis,
  type VoiceLanguageHint,
  type VoiceTranscribeResult,
  type VoiceValidationResult,
} from "../api.ts";
import {
  DEFAULT_VAD_MAX_DURATION_MS,
  DEFAULT_VAD_MAX_SILENCE_MS,
  DEFAULT_VAD_MIN_SILENCE_MS,
  DEFAULT_VAD_SILENCE_MS,
  isVoiceRecordingSupported,
  VoiceRecorder,
  VoiceRecorderError,
  type VoiceActivityConfig,
} from "./voiceRecorder.ts";
import { VoiceMetricsTracker, type LatencySummary } from "./voiceMetrics.ts";
import { voiceSelection, type VoiceChoice } from "../../../shared/voiceChoice.ts";
import type { VoicePreview } from "./voiceCheckout.ts";
import { formatSpokenText, VoiceSpeaker, type SpeechLanguage, type VoiceResolution } from "./voiceSpeech.ts";

export const DEFAULT_VOICE_INACTIVITY_TIMEOUT_MS = 20_000;
export const DEFAULT_LOW_CONFIDENCE_THRESHOLD = 0.65;
export const VOICE_INACTIVITY_ENDED_MESSAGE = "Voice session ended due to inactivity";

export type ChatRequestOrigin = "text" | "voice";

type SpokenChoice = VoiceChoice & { conversationId: string };

export interface VoiceSubmissionMeta {
  choice?: SpokenChoice;
  origin: "voice";
  requestId: string;
  voiceSessionId: string;
  /** Undefined for manual sends. Automatic speech explicitly carries a preview or null. */
  voicePreview?: VoicePreview | null;
  replyLanguage?: SpeechLanguage;
}

export interface AssistantReplyPayload {
  choice?: SpokenChoice;
  id: number;
  text: string;
  origin: ChatRequestOrigin;
  requestId: string;
  voiceSessionId: string | null;
  preview?: VoicePreview;
}

export type VoiceState =
  | "idle"
  | "listening"
  | "recording"
  | "transcribing"
  | "understanding"
  | "waiting_for_clarification"
  | "transcript_ready"
  | "thinking"
  | "processing_tools"
  | "speaking"
  | "interrupted"
  | "recovering"
  | "ended"
  | "error";

export interface VoiceSnapshot {
  state: VoiceState;
  sessionActive: boolean;
  voiceSessionId: string | null;
  activeVoiceRequestId: string | null;
  muted: boolean;
  recordingSupport: ReturnType<typeof isVoiceRecordingSupported>;
  ttsSupported: boolean;
  languageHint: VoiceLanguageHint;
  speechLang: SpeechLanguage;
  autoSpeak: boolean;
  silenceDurationMs: number;
  level: number;
  silentHint: boolean;
  elapsedSec: number;
  transcript: string;
  englishText: string | null;
  detectedLanguage: VoiceDetectedLanguage;
  languageAnalysis: VoiceLanguageAnalysis | null;
  validation: VoiceValidationResult | null;
  clarificationPrompt: string | null;
  retryPending?: boolean;
  confidence: number | null;
  lowConfidence: boolean;
  confirmationHold: boolean;
  recoveryNote: string | null;
  error: string;
  voiceResolution: VoiceResolution | null;
  metrics: LatencySummary;
  /** Configured inactivity timeout (ms) after Genie finishes a response and returns to listening. */
  inactivityTimeoutMs: number;
  /** Seconds remaining in the active post-response inactivity countdown, or null when not counting down. */
  inactivityRemainingSec: number | null;
  /** Notice shown when a voice session was automatically terminated due to inactivity. */
  inactivityNotice: string | null;
}

export interface ContinuousVoiceEngineOptions {
  onSubmitTranscript: (text: string, meta: VoiceSubmissionMeta) => Promise<void>;
  recorder?: VoiceRecorder;
  speaker?: VoiceSpeaker;
  transcribeFn?: typeof transcribeVoice;
  vadConfig?: Partial<Omit<VoiceActivityConfig, "enabled">>;
  /** Post-TTS acoustic tail guard before reopening the mic (default: 250 ms). */
  relistenDelayMs?: number;
  /** Network timeout for transcription calls (default: 20000 ms). */
  transcribeTimeoutMs?: number;
  /** Delay before safe automatic device-disconnect recovery attempt (default: 500 ms). */
  recoveryDelayMs?: number;
  /** Automatic session termination timeout after Genie finishes responding and resumes listening (default: 20000 ms). */
  inactivityTimeoutMs?: number;
  /** Configurable minimum provider confidence [0..1] required for automatic submission (default: 0.65). */
  lowConfidenceThreshold?: number;
  initialSpokenReplyId?: number | null;
}

function toSpeechLang(lang: VoiceDetectedLanguage, fallback: SpeechLanguage, text: string): SpeechLanguage {
  const words = text.trim().toLowerCase().replace(/[.!?।]+$/, "");
  if (/^(?:please )?(?:speak|reply|respond|answer|switch to)(?: in)? english$|^(?:अंग्रेज़?ी|इंग्लिश) में (?:बोलो|बोलिए|बात करो|जवाब दो)$/.test(words)) return "en-IN";
  if (/^(?:please )?(?:speak|reply|respond|answer|switch to)(?: in)? hindi$/.test(words)) return "hi-IN";
  // A short answer, quantity or dish name alone doesn't change the language of a conversation.
  if (fallback === "hi-IN" && lang === "en-IN" && /^(?:yes|no|okay|ok)(?:,? (?:please|thanks|thank you))?$/.test(words)) return fallback;
  if (fallback === "hi-IN" && lang === "en-IN" && words.split(/\s+/).length <= 4 &&
      !/\b(?:english|what|where|when|how|which|why|can|could|would|show|give|find|tell|i|my|please|track|check|cancel|add|remove|change|want|need|recommend|suggest)\b/.test(words)) return fallback;
  if (lang === "en-IN" || lang === "hi-IN" || lang === "kn-IN" || lang === "te-IN") return lang;
  return fallback;
}

function hindiClarification(reasons: string[]) {
  if (reasons.includes("CHECKOUT_CONFIRMATION_REQUIRED")) return "ऑर्डर देने से पहले कृपया पूरा विवरण देखकर स्क्रीन पर पुष्टि करें।";
  if (reasons.includes("AMBIGUOUS_RESTAURANT")) return "कृपया रेस्तराँ का पूरा नाम और उसकी शाखा बताइए।";
  if (reasons.includes("AMBIGUOUS_DISH")) return "कृपया पकवान का पूरा नाम फिर से बताइए।";
  return "मुझे साफ़ सुनाई नहीं दिया। कृपया फिर से कहिए।";
}

export class ContinuousVoiceEngine {
  private recorder: VoiceRecorder;
  private speaker: VoiceSpeaker;
  private transcribeFn: typeof transcribeVoice;
  private onSubmitTranscript: (text: string, meta: VoiceSubmissionMeta) => Promise<void>;
  private vadBase: Partial<Omit<VoiceActivityConfig, "enabled">>;
  private relistenDelayMs: number;
  private transcribeTimeoutMs: number;
  private recoveryDelayMs: number;
  private inactivityTimeoutMs: number;
  private lowConfidenceThreshold: number;
  private metrics = new VoiceMetricsTracker();

  private listeners = new Set<() => void>();
  private unsubVoices: (() => void) | null = null;
  private abortController: AbortController | null = null;
  private elapsedTimer: ReturnType<typeof setInterval> | null = null;
  private relistenTimer: ReturnType<typeof setTimeout> | null = null;
  private resumeAfterCard: number | null = null;
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private transcribeTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private inactivityTimer: ReturnType<typeof setTimeout> | null = null;
  private inactivityTickTimer: ReturnType<typeof setInterval> | null = null;
  private inactivityDeadlineAt: number | null = null;
  private armInactivityOnNextListen = false;

  private sessionSeq = 0;
  private sessionIdCounter = 0;
  private requestIdCounter = 0;
  private voiceSessionId: string | null = null;
  private activeVoiceRequestId: string | null = null;
  private speakingRequestId: string | null = null;
  private spokenRequestIds = new Set<string>();
  private spokenReplyIds = new Set<number>();
  private interruptedRequestIds = new Set<string>();

  private transcribingLock = false;
  private submittingLock = false;
  private chatBusy = false;
  private activeToolsBusy = false;
  private expectingConfirmation = false;
  private currentVoicePreview?: VoicePreview;
  private presentedPreview?: VoicePreview;
  private presentedChoice?: SpokenChoice;
  private replyArrivedForTurn = false;
  private recoveryAttempts = 0;
  private voiceRetryUsed = false;

  private snap: VoiceSnapshot;

  constructor(options: ContinuousVoiceEngineOptions) {
    this.recorder = options.recorder ?? new VoiceRecorder();
    this.speaker = options.speaker ?? new VoiceSpeaker();
    this.transcribeFn = options.transcribeFn ?? transcribeVoice;
    this.onSubmitTranscript = options.onSubmitTranscript;
    this.vadBase = options.vadConfig ?? {};
    this.relistenDelayMs = options.relistenDelayMs ?? 250;
    this.transcribeTimeoutMs = options.transcribeTimeoutMs ?? 20_000;
    this.recoveryDelayMs = options.recoveryDelayMs ?? 500;
    this.inactivityTimeoutMs = Math.max(1000, Math.round(options.inactivityTimeoutMs ?? DEFAULT_VOICE_INACTIVITY_TIMEOUT_MS));
    this.lowConfidenceThreshold = Math.max(0, Math.min(1, options.lowConfidenceThreshold ?? DEFAULT_LOW_CONFIDENCE_THRESHOLD));
    if (options.initialSpokenReplyId !== undefined && options.initialSpokenReplyId !== null) {
      this.spokenReplyIds.add(options.initialSpokenReplyId);
    }

    const ttsSupported = this.speaker.isSupported();
    this.snap = {
      state: "idle",
      sessionActive: false,
      voiceSessionId: null,
      activeVoiceRequestId: null,
      muted: false,
      recordingSupport: isVoiceRecordingSupported(),
      ttsSupported,
      languageHint: "auto",
      speechLang: "en-IN",
      autoSpeak: false,
      silenceDurationMs: options.vadConfig?.silenceDurationMs ?? DEFAULT_VAD_SILENCE_MS,
      level: 0,
      silentHint: false,
      elapsedSec: 0,
      transcript: "",
      englishText: null,
      detectedLanguage: "unknown",
      languageAnalysis: null,
      validation: null,
      clarificationPrompt: null,
      confidence: null,
      lowConfidence: false,
      confirmationHold: false,
      recoveryNote: null,
      error: "",
      voiceResolution: ttsSupported ? this.speaker.resolveVoice("en-IN") : null,
      metrics: this.metrics.getSummary(),
      inactivityTimeoutMs: this.inactivityTimeoutMs,
      inactivityRemainingSec: null,
      inactivityNotice: null,
    };

    this.unsubVoices = this.speaker.subscribeVoices(() => {
      if (this.snap.ttsSupported) {
        this.update({ voiceResolution: this.speaker.resolveVoice(this.snap.speechLang) });
      }
    });
  }

  getSnapshot(): VoiceSnapshot {
    return this.snap;
  }

  getMetricsTracker(): VoiceMetricsTracker {
    return this.metrics;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private update(patch: Partial<VoiceSnapshot>): void {
    this.snap = {
      ...this.snap,
      ...patch,
      metrics: this.metrics.getSummary(),
    };
    for (const fn of this.listeners) fn();
  }

  private clearElapsedTimer(): void {
    if (this.elapsedTimer !== null) {
      clearInterval(this.elapsedTimer);
      this.elapsedTimer = null;
    }
  }

  private clearRelistenTimer(): void {
    this.resumeAfterCard = null;
    if (this.relistenTimer !== null) {
      clearTimeout(this.relistenTimer);
      this.relistenTimer = null;
    }
    if (this.snap.retryPending) this.update({ retryPending: false });
  }

  // One fresh recording, never a retry of a chat request. Leave time to choose
  // manual editing and fall back to it if the repeat is also unclear.
  private scheduleClarification(mySeq: number): void {
    this.clearRelistenTimer();
    this.relistenTimer = setTimeout(() => {
      this.relistenTimer = null;
      if (mySeq !== this.sessionSeq || !this.snap.retryPending) return;
      if (!this.snap.sessionActive || this.snap.muted || this.chatBusy || this.expectingConfirmation ||
          this.speaker.isSpeaking() || this.submittingLock || this.transcribingLock) {
        this.update({ retryPending: false });
        return;
      }
      this.voiceRetryUsed = true;
      // Release the previous clip as on manual resume, even if recording
      // stopped synchronously. The next cycle must capture fresh audio.
      this.recorder.cancel();
      const reasons = this.snap.validation?.reasons ?? [];
      const prompt = this.snap.speechLang === "hi-IN"
        ? hindiClarification(reasons)
        : reasons.includes("AMBIGUOUS_RESTAURANT")
        ? "Please repeat your request with the full restaurant name and branch."
        : reasons.includes("AMBIGUOUS_DISH")
          ? "Please repeat your request with the full dish name."
          : "I didn't catch that. Please say your request again.";
      this.update({ retryPending: false, state: "idle", transcript: "", englishText: null,
        clarificationPrompt: null, validation: null, confidence: null, lowConfidence: false });
      if (this.snap.autoSpeak && this.snap.ttsSupported) {
        this.speakText(prompt);
      } else {
        this.armInactivityOnNextListen = true;
        this.scheduleRelisten(mySeq);
      }
    }, 1800);
  }

  private clearRecoveryTimer(): void {
    if (this.recoveryTimer !== null) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }
  }

  private clearTranscribeTimeout(): void {
    if (this.transcribeTimeoutTimer !== null) {
      clearTimeout(this.transcribeTimeoutTimer);
      this.transcribeTimeoutTimer = null;
    }
  }

  private clearInactivityTimer(emitClear = false): void {
    if (this.inactivityTimer !== null) {
      clearTimeout(this.inactivityTimer);
      this.inactivityTimer = null;
    }
    if (this.inactivityTickTimer !== null) {
      clearInterval(this.inactivityTickTimer);
      this.inactivityTickTimer = null;
    }
    this.inactivityDeadlineAt = null;
    if (emitClear && this.snap.inactivityRemainingSec !== null) {
      this.update({ inactivityRemainingSec: null });
    }
  }

  /**
   * Starts a single managed post-response inactivity countdown when the engine has returned
   * to the listening state and the microphone is ready for a follow-up utterance.
   * Prevents duplicate timers and automatically calls terminateSession("inactivity") on expiry.
   */
  private startInactivityTimer(mySeq: number): void {
    this.clearInactivityTimer(false);
    if (
      mySeq !== this.sessionSeq ||
      !this.snap.sessionActive ||
      this.snap.muted ||
      this.snap.state !== "listening" ||
      this.chatBusy ||
      this.transcribingLock ||
      this.submittingLock
    ) {
      return;
    }

    const totalMs = this.inactivityTimeoutMs;
    const deadline = Date.now() + totalMs;
    this.inactivityDeadlineAt = deadline;
    const initialSec = Math.max(1, Math.ceil(totalMs / 1000));
    this.update({ inactivityRemainingSec: initialSec });

    this.inactivityTickTimer = setInterval(() => {
      if (mySeq !== this.sessionSeq || !this.snap.sessionActive || this.snap.state !== "listening") {
        this.clearInactivityTimer(true);
        return;
      }
      if (this.inactivityDeadlineAt === null) return;
      const remainingMs = Math.max(0, this.inactivityDeadlineAt - Date.now());
      const remainingSec = Math.ceil(remainingMs / 1000);
      if (remainingSec > 0 && remainingSec !== this.snap.inactivityRemainingSec) {
        this.update({ inactivityRemainingSec: remainingSec });
      }
    }, 250);

    this.inactivityTimer = setTimeout(() => {
      this.handleInactivityTimeout(mySeq);
    }, totalMs);
  }

  private handleInactivityTimeout(mySeq: number): void {
    this.clearInactivityTimer(false);
    if (mySeq !== this.sessionSeq) return;
    if (!this.snap.sessionActive || this.snap.state !== "listening") return;
    if (this.chatBusy || this.transcribingLock || this.submittingLock) return;
    this.terminateSession("inactivity");
  }

  setExternalContext(ctx: {
    chatBusy: boolean;
    expectingConfirmation: boolean;
    currentVoicePreview?: VoicePreview;
    activeToolsBusy?: boolean;
    onSubmitTranscript?: (text: string, meta: VoiceSubmissionMeta) => Promise<void>;
  }): void {
    const prevBusy = this.chatBusy;
    this.chatBusy = ctx.chatBusy;
    if (ctx.chatBusy || ctx.expectingConfirmation) this.presentedChoice = undefined;
    this.expectingConfirmation = ctx.expectingConfirmation;
    this.currentVoicePreview = ctx.expectingConfirmation && !ctx.chatBusy ? ctx.currentVoicePreview : undefined;
    if (this.presentedPreview !== this.currentVoicePreview) this.presentedPreview = undefined;
    if (this.snap.retryPending && (ctx.chatBusy || ctx.expectingConfirmation)) this.clearRelistenTimer();
    this.activeToolsBusy = Boolean(ctx.activeToolsBusy);
    if (ctx.onSubmitTranscript) this.onSubmitTranscript = ctx.onSubmitTranscript;

    if (!ctx.chatBusy && this.resumeAfterCard === this.sessionSeq) {
      this.resumeAfterCard = null;
      if (this.snap.sessionActive && !this.snap.muted && this.snap.state === "idle") {
        this.scheduleRelisten(this.sessionSeq);
      }
    }

    if (ctx.chatBusy && this.activeToolsBusy && this.snap.state === "thinking") {
      this.update({ state: "processing_tools" });
    } else if (ctx.chatBusy && !this.activeToolsBusy && this.snap.state === "processing_tools") {
      this.update({ state: "thinking" });
    }

    if (prevBusy && !ctx.chatBusy && (this.snap.state === "thinking" || this.snap.state === "processing_tools") && !this.replyArrivedForTurn) {
      this.metrics.markChatEnd();
      this.metrics.commitWithoutTts();
      this.update({
        state: "idle",
        recoveryNote: this.snap.sessionActive ? "Genie did not return a reply. Tap Resume Listening to try again." : null,
      });
    }
  }

  recordToolDuration(ms: number): void {
    this.metrics.recordToolDuration(ms);
  }

  setLanguageHint(hint: VoiceLanguageHint): void {
    this.update({ languageHint: hint });
  }

  setSpeechLang(lang: SpeechLanguage): void {
    this.update({
      speechLang: lang,
      voiceResolution: this.snap.ttsSupported ? this.speaker.resolveVoice(lang) : null,
    });
  }

  setAutoSpeak(enabled: boolean): void {
    this.update({ autoSpeak: enabled });
    if (!enabled && this.snap.state === "speaking") {
      this.stopSpeaking();
    }
  }

  setSilenceDurationMs(ms: number): void {
    const clamped = Math.max(700, Math.min(4000, Math.round(ms)));
    this.update({ silenceDurationMs: clamped });
  }

  setTranscript(text: string): void {
    if (this.snap.retryPending) this.clearRelistenTimer();
    this.update({ transcript: text });
  }

  useEnglishInterpretation(): void {
    if (this.snap.englishText) {
      this.setSpeechLang("en-IN");
      this.setTranscript(this.snap.englishText);
    }
  }

  /**
   * One-button entry: starts Continuous Voice Intelligence session.
   * Requests microphone permission if needed, activates adaptive VAD, and loops cleanly until End Voice Session.
   */
  async startSession(): Promise<void> {
    if (this.snap.sessionActive && (this.snap.state === "listening" || this.snap.state === "recording")) {
      return;
    }
    if (this.chatBusy) return;

    this.sessionSeq++;
    const mySeq = this.sessionSeq;
    const newSessionId = `vs_${++this.sessionIdCounter}_${Date.now()}`;
    this.voiceSessionId = newSessionId;
    this.presentedChoice = undefined;
    this.presentedPreview = undefined;
    this.voiceRetryUsed = false;
    this.activeVoiceRequestId = null;
    this.speakingRequestId = null;
    this.recoveryAttempts = 0;
    this.clearRelistenTimer();
    this.clearRecoveryTimer();
    this.clearElapsedTimer();
    this.clearTranscribeTimeout();
    this.clearInactivityTimer(false);
    this.armInactivityOnNextListen = false;
    this.abortController?.abort();
    this.abortController = null;
    this.transcribingLock = false;
    this.speaker.stop();
    this.recorder.cancel();

    this.update({
      sessionActive: true,
      voiceSessionId: newSessionId,
      activeVoiceRequestId: null,
      muted: false,
      autoSpeak: true,
      languageHint: "auto",
      speechLang: "en-IN",
      detectedLanguage: "unknown",
      voiceResolution: this.snap.ttsSupported ? this.speaker.resolveVoice("en-IN") : null,
      error: "",
      recoveryNote: null,
      inactivityRemainingSec: null,
      inactivityNotice: null,
      transcript: "",
      englishText: null,
      languageAnalysis: null,
      validation: null,
      clarificationPrompt: null,
      confidence: null,
      lowConfidence: false,
      confirmationHold: false,
      level: 0,
      silentHint: false,
      elapsedSec: 0,
    });

    await this.beginListeningCycle(mySeq, true);
  }

  /**
   * Ends Voice Intelligence session cleanly: stops recording, stops TTS, aborts in-flight requests,
   * clears timers, emits explicit `ended` transition, and settles in `idle` with zero relistening.
   */
  endSession(): void {
    this.terminateSession("manual");
  }

  private terminateSession(reason: "manual" | "inactivity"): void {
    this.presentedChoice = undefined;
    const wasActive = this.snap.sessionActive || this.snap.state !== "idle";
    if (this.activeVoiceRequestId) this.interruptedRequestIds.add(this.activeVoiceRequestId);
    if (this.speakingRequestId) this.interruptedRequestIds.add(this.speakingRequestId);
    this.sessionSeq++;
    this.voiceSessionId = null;
    this.activeVoiceRequestId = null;
    this.speakingRequestId = null;
    this.transcribingLock = false;
    this.recoveryAttempts = 0;
    this.armInactivityOnNextListen = false;
    this.clearRelistenTimer();
    this.clearRecoveryTimer();
    this.clearElapsedTimer();
    this.clearTranscribeTimeout();
    this.clearInactivityTimer(false);
    this.abortController?.abort();
    this.abortController = null;
    this.recorder.cancel();
    this.speaker.stop();

    const inactivityNotice = reason === "inactivity" ? VOICE_INACTIVITY_ENDED_MESSAGE : null;

    if (wasActive) {
      this.update({
        state: "ended",
        sessionActive: false,
        voiceSessionId: null,
        activeVoiceRequestId: null,
        autoSpeak: false,
        muted: false,
        level: 0,
        silentHint: false,
        elapsedSec: 0,
        recoveryNote: null,
        inactivityRemainingSec: null,
        inactivityNotice,
      });
    }

    this.update({
      state: "idle",
      sessionActive: false,
      voiceSessionId: null,
      activeVoiceRequestId: null,
      autoSpeak: false,
      muted: false,
      level: 0,
      silentHint: false,
      elapsedSec: 0,
      transcript: "",
      englishText: null,
      languageAnalysis: null,
      validation: null,
      clarificationPrompt: null,
      confidence: null,
      lowConfidence: false,
      confirmationHold: false,
      recoveryNote: null,
      error: "",
      inactivityRemainingSec: null,
      inactivityNotice,
    });
  }

  cancelVoice(): void {
    this.endSession();
  }

  async resumeListening(): Promise<void> {
    if (!this.snap.sessionActive || this.snap.muted || this.chatBusy) return;
    this.voiceRetryUsed = false;
    const mySeq = ++this.sessionSeq;
    this.clearRelistenTimer();
    this.clearRecoveryTimer();
    this.clearElapsedTimer();
    this.clearInactivityTimer(false);
    this.speaker.stop();
    this.recorder.cancel();
    this.transcribingLock = false;
    this.update({
      error: "",
      recoveryNote: null,
      inactivityRemainingSec: null,
      inactivityNotice: null,
      transcript: "",
      englishText: null,
      languageAnalysis: null,
      validation: null,
      clarificationPrompt: null,
      confidence: null,
      lowConfidence: false,
      confirmationHold: false,
    });
    await this.beginListeningCycle(mySeq, true);
  }

  async toggleMute(): Promise<void> {
    if (!this.snap.sessionActive) return;
    if (!this.snap.muted) {
      this.presentedChoice = undefined;
      this.presentedPreview = undefined;
      this.clearRelistenTimer();
      this.clearRecoveryTimer();
      this.clearElapsedTimer();
      this.clearInactivityTimer(false);
      if (this.snap.state === "listening" || this.snap.state === "recording") {
        this.recorder.cancel();
        this.update({ muted: true, state: "idle", level: 0, silentHint: false, elapsedSec: 0, inactivityRemainingSec: null });
      } else {
        this.update({ muted: true, level: 0, silentHint: false, inactivityRemainingSec: null });
      }
      return;
    }

    this.update({ muted: false, error: "", recoveryNote: null });
    if (this.snap.state === "idle" && !this.chatBusy) {
      const mySeq = ++this.sessionSeq;
      await this.beginListeningCycle(mySeq, true);
    }
  }

  /**
   * Immediate barge-in interruption while Genie is speaking.
   * Stops TTS, cancels stale audio, measures interruption latency, and immediately resumes listening.
   */
  async interruptGenie(): Promise<void> {
    this.presentedChoice = undefined;
    this.presentedPreview = undefined;
    const t0 = Date.now();
    if (this.activeVoiceRequestId) this.interruptedRequestIds.add(this.activeVoiceRequestId);
    if (this.speakingRequestId) this.interruptedRequestIds.add(this.speakingRequestId);
    this.activeVoiceRequestId = null;
    this.speakingRequestId = null;
    this.clearRelistenTimer();
    this.clearRecoveryTimer();
    this.clearInactivityTimer(false);
    this.armInactivityOnNextListen = false;
    this.speaker.stop();

    if (this.snap.sessionActive) {
      const mySeq = ++this.sessionSeq;
      this.update({ state: "interrupted", activeVoiceRequestId: null, error: "", recoveryNote: null, inactivityRemainingSec: null });
      if (!this.snap.muted && !this.chatBusy) {
        await this.beginListeningCycle(mySeq, true);
      } else {
        this.update({ state: "idle" });
      }
      this.metrics.recordInterruption(Date.now() - t0);
      this.update({});
      return;
    }

    this.update({ state: "interrupted", activeVoiceRequestId: null });
    this.metrics.recordInterruption(Date.now() - t0);
    this.update({ state: "idle" });
  }

  /** Retained for backward-compatible programmatic/unit-test usage. */
  async startRecording(): Promise<void> {
    if (this.snap.state === "listening" || this.snap.state === "recording" || this.snap.state === "transcribing" || this.chatBusy) {
      return;
    }
    if (this.snap.state === "speaking" || this.speaker.isSpeaking()) {
      this.speaker.stop();
    }
    const mySeq = ++this.sessionSeq;
    this.clearRelistenTimer();
    this.update({
      sessionActive: false,
      muted: false,
      error: "",
      recoveryNote: null,
      confirmationHold: false,
      clarificationPrompt: null,
      silentHint: false,
      level: 0,
      elapsedSec: 0,
    });
    await this.beginListeningCycle(mySeq, false);
  }

  private async beginListeningCycle(mySeq: number, continuous: boolean): Promise<void> {
    // Guarantee zero TTS playback before opening microphone (prevents acoustic feedback)
    if (this.speaker.isSpeaking()) {
      this.speaker.stop();
    }

    try {
      await this.recorder.start({
        vad: continuous
          ? {
              enabled: true,
              adaptiveSilence: this.vadBase.adaptiveSilence ?? true,
              silenceDurationMs: this.snap.silenceDurationMs,
              minSilenceMs: this.vadBase.minSilenceMs ?? DEFAULT_VAD_MIN_SILENCE_MS,
              maxSilenceMs: this.vadBase.maxSilenceMs ?? DEFAULT_VAD_MAX_SILENCE_MS,
              maxDurationMs: this.vadBase.maxDurationMs ?? DEFAULT_VAD_MAX_DURATION_MS,
              speechThreshold: this.vadBase.speechThreshold,
              minSpeechMs: this.vadBase.minSpeechMs,
              noiseFloorMultiplier: this.vadBase.noiseFloorMultiplier,
            }
          : { enabled: false },
        onLevel: (level, silentHint) => {
          if (mySeq !== this.sessionSeq) return;
          this.update({ level, silentHint });
        },
        onSpeechStart: () => {
          if (mySeq !== this.sessionSeq) return;
          // Valid VAD speech onset cancels the inactivity countdown and clears any stale clarification state
          this.clearInactivityTimer(false);
          this.armInactivityOnNextListen = false;
          if (this.snap.state === "listening") {
            this.update({
              state: "recording",
              silentHint: false,
              recoveryNote: null,
              inactivityRemainingSec: null,
              transcript: "",
              englishText: null,
              languageAnalysis: null,
              validation: null,
              clarificationPrompt: null,
              confidence: null,
              lowConfidence: false,
              confirmationHold: false,
              error: "",
            });
          }
        },
        onAutoStop: () => {
          if (mySeq !== this.sessionSeq) return;
          this.metrics.markEndOfSpeech();
          void this.finishCaptureAndTranscribe(mySeq, true);
        },
        onSizeExceeded: () => {
          if (mySeq !== this.sessionSeq) return;
          this.recorder.cancel();
          this.clearElapsedTimer();
          this.update({
            state: "error",
            error: "Recording exceeded the 2 MB limit. Please try a shorter message.",
            level: 0,
          });
        },
        onDeviceDisconnected: () => {
          if (mySeq !== this.sessionSeq) return;
          this.handleDeviceDisconnect(mySeq);
        },
      });

      if (mySeq !== this.sessionSeq) {
        this.recorder.cancel();
        return;
      }

      this.recoveryAttempts = 0;
      this.update({
        state: "listening",
        error: "",
        recoveryNote: null,
        level: 0,
        silentHint: false,
        elapsedSec: 0,
        inactivityRemainingSec: null,
      });
      if (continuous && this.armInactivityOnNextListen) {
        this.startInactivityTimer(mySeq);
      }
      const started = Date.now();
      this.clearElapsedTimer();
      this.elapsedTimer = setInterval(() => {
        if (mySeq !== this.sessionSeq) return;
        this.update({ elapsedSec: Math.floor((Date.now() - started) / 1000) });
      }, 250);
    } catch (e) {
      this.clearElapsedTimer();
      if (mySeq !== this.sessionSeq) return;
      const msg = e instanceof VoiceRecorderError || e instanceof Error ? e.message : "Could not start recording.";
      const fatalPerm =
        e instanceof VoiceRecorderError &&
        (e.code === "PERMISSION_DENIED" || e.code === "UNSUPPORTED_BROWSER" || e.code === "INSECURE_CONTEXT" || e.code === "NO_MICROPHONE");
      if (fatalPerm) {
        this.voiceSessionId = null;
        this.activeVoiceRequestId = null;
      }
      this.update({
        state: "error",
        sessionActive: fatalPerm ? false : this.snap.sessionActive,
        voiceSessionId: fatalPerm ? null : this.voiceSessionId,
        activeVoiceRequestId: fatalPerm ? null : this.activeVoiceRequestId,
        autoSpeak: fatalPerm ? false : this.snap.autoSpeak,
        error: msg,
        recoveryNote: null,
        level: 0,
      });
    }
  }

  private handleDeviceDisconnect(mySeq: number): void {
    this.clearElapsedTimer();
    this.clearRelistenTimer();
    this.clearRecoveryTimer();
    this.clearInactivityTimer(false);

    if (!this.snap.sessionActive || this.snap.muted || this.recoveryAttempts >= 1) {
      this.voiceSessionId = null;
      this.activeVoiceRequestId = null;
      this.update({
        state: "error",
        sessionActive: false,
        voiceSessionId: null,
        activeVoiceRequestId: null,
        autoSpeak: false,
        error: "Microphone disconnected. Reconnect your audio device or continue typing.",
        recoveryNote: null,
        level: 0,
      });
      return;
    }

    this.recoveryAttempts++;
    this.update({
      state: "recovering",
      recoveryNote: "Microphone disconnected — attempting to reconnect…",
      level: 0,
    });

    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      if (mySeq !== this.sessionSeq || !this.snap.sessionActive || this.snap.muted) return;
      void this.beginListeningCycle(mySeq, true);
    }, this.recoveryDelayMs);
  }

  async stopRecording(): Promise<void> {
    if (this.snap.state !== "listening" && this.snap.state !== "recording") return;
    this.metrics.markEndOfSpeech();
    await this.finishCaptureAndTranscribe(this.sessionSeq, this.snap.sessionActive);
  }

  private async finishCaptureAndTranscribe(mySeq: number, autoSubmitEligible: boolean): Promise<void> {
    if (this.transcribingLock || mySeq !== this.sessionSeq) return;
    if (!this.recorder.isRecording()) return;

    this.transcribingLock = true;
    const presented = this.presentedPreview;
    const choice = this.presentedChoice;
    this.clearElapsedTimer();
    this.clearInactivityTimer(false);
    // Clear any stale clarification / validation metadata from previous utterances before evaluating this clip
    this.update({
      level: 0,
      silentHint: false,
      state: "transcribing",
      inactivityRemainingSec: null,
      transcript: "",
      englishText: null,
      languageAnalysis: null,
      validation: null,
      clarificationPrompt: null,
      confidence: null,
      lowConfidence: false,
      confirmationHold: false,
      error: "",
    });

    let clip;
    try {
      clip = await this.recorder.stop();
    } catch (e) {
      this.transcribingLock = false;
      if (mySeq !== this.sessionSeq) return;
      if (
        autoSubmitEligible &&
        this.snap.sessionActive &&
        !this.snap.muted &&
        e instanceof VoiceRecorderError &&
        e.code === "AUDIO_TOO_SHORT"
      ) {
        this.scheduleRelisten(mySeq);
        return;
      }
      const msg = e instanceof Error ? e.message : "Could not finish recording.";
      this.update({ state: "error", error: msg });
      return;
    }

    if (mySeq !== this.sessionSeq) {
      this.transcribingLock = false;
      return;
    }

    if (autoSubmitEligible && !clip.speechDetected) {
      this.transcribingLock = false;
      if (this.snap.sessionActive && !this.snap.muted) {
        this.scheduleRelisten(mySeq);
      } else {
        this.update({ state: "idle" });
      }
      return;
    }

    this.abortController?.abort();
    const ac = new AbortController();
    this.abortController = ac;
    let timedOut = false;
    this.clearTranscribeTimeout();
    this.transcribeTimeoutTimer = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, this.transcribeTimeoutMs);

    this.metrics.markTranscribeStart();
    const previewAtRequest = this.expectingConfirmation;

    try {
      const res: VoiceTranscribeResult = await this.transcribeFn(
        {
          audio_base64: clip.audioBase64,
          mime_type: clip.mimeType,
          language_hint: this.snap.languageHint,
          expecting_confirmation: previewAtRequest,
          include_intelligence: true,
        },
        ac.signal,
      );

      this.clearTranscribeTimeout();
      this.metrics.markTranscribeEnd();
      this.transcribingLock = false;
      if (ac.signal.aborted || mySeq !== this.sessionSeq) return;

      // Explicit Understanding state while evaluating language reliability, confidence, and catalogue entities
      this.update({ state: "understanding" });

      const text = res.transcript.trim();
      const detectedLang = res.language?.detected_language ?? res.detected_language;
      const nextSpeechLang = toSpeechLang(detectedLang, this.snap.speechLang, text);
      const nextVoiceRes = this.snap.ttsSupported ? this.speaker.resolveVoice(nextSpeechLang) : null;

      const validation = res.validation ?? null;
      // A provider's intent flag or an English translation cannot approve an order.
      // Require a clear original yes, plus the same unexpired preview from this session.
      const spokenApproval = autoSubmitEligible && this.snap.sessionActive && !this.snap.muted && !this.chatBusy &&
        previewAtRequest && this.expectingConfirmation && presented && presented === this.presentedPreview &&
        presented === this.currentVoicePreview && presented.expiresAt > Date.now() &&
        res.language?.reliable === true && res.confidence >= 0.9 && res.confidence <= 1 &&
        !res.low_confidence && res.confirm_intent !== "no" && /^yes\b/i.test(text) &&
        validation?.spoken_yes_candidate === true && validation.requires_explicit_confirmation &&
        validation.reasons.length === 1 && validation.reasons[0] === "CHECKOUT_CONFIRMATION_REQUIRED"
          ? presented : null;
      const previewCleared = previewAtRequest && this.expectingConfirmation &&
        validation?.status === "ready" && validation.preview_non_confirmation === true &&
        res.confirm_intent !== "yes";
      const needsConfirmationHold = autoSubmitEligible && !spokenApproval && (
        Boolean(validation?.requires_explicit_confirmation) ||
        ((previewAtRequest || this.expectingConfirmation) && !previewCleared)
      );
      const belowConfidenceThreshold =
        typeof res.confidence === "number" && Number.isFinite(res.confidence) && res.confidence < this.lowConfidenceThreshold;
      const selected = voiceSelection(text);
      const uncertainChoice = !!selected && (!Number.isFinite(res.confidence) || res.confidence < 0.9 || res.confidence > 1);
      const uncertain = uncertainChoice || res.low_confidence || belowConfidenceThreshold || !text || (res.language ? !res.language.reliable : false);
      // Never block valid utterances solely for pre-submission quantity validation (Genie handles quantities conversationally)
      const blockingValidationReasons = (validation?.reasons ?? []).filter((r) => r !== "AMBIGUOUS_QUANTITY");
      const needsEntityOrIntentClarification = Boolean(
        !spokenApproval && validation && validation.status === "clarify" && blockingValidationReasons.length > 0,
      );

      // Hold ONLY for non-continuous mode, explicit order-placement confirmation, empty/low-confidence speech,
      // unreliable language, cut-off incomplete utterances, or genuine dish/restaurant disambiguation.
      if (!autoSubmitEligible || uncertain || needsConfirmationHold || needsEntityOrIntentClarification) {
        const clarificationPrompt =
          validation?.clarification_prompt ??
          (needsConfirmationHold
            ? "Order confirmation requires your explicit approval — review and tap Send to Genie, or use the Confirm button on the order preview."
            : !text
              ? "I didn't catch any speech. Please try speaking again."
              : "Low transcription confidence — please review or edit your request before sending.");

        const holdState: VoiceState = autoSubmitEligible && needsEntityOrIntentClarification && !needsConfirmationHold && !uncertain
          ? "waiting_for_clarification"
          : "transcript_ready";

        const retryPending = autoSubmitEligible && this.snap.sessionActive && !this.snap.muted && !this.chatBusy &&
          !needsConfirmationHold && !this.voiceRetryUsed && mySeq === this.sessionSeq;
        if (retryPending) this.scheduleClarification(mySeq);
        this.metrics.commitWithoutTts();
        this.update({
          retryPending,
          transcript: res.transcript,
          englishText: res.english_text,
          detectedLanguage: detectedLang,
          speechLang: nextSpeechLang,
          voiceResolution: nextVoiceRes,
          languageAnalysis: res.language ?? null,
          validation,
          clarificationPrompt: nextSpeechLang === "hi-IN" ? hindiClarification(validation?.reasons ?? []) : clarificationPrompt,
          confidence: res.confidence,
          lowConfidence: uncertain,
          confirmationHold: needsConfirmationHold,
          error: "",
          state: holdState,
        });
        return;
      }

      // High-confidence validated utterance -> submit cleanly through existing POST /api/chat
      this.update({
        transcript: text,
        englishText: res.english_text,
        detectedLanguage: detectedLang,
        speechLang: nextSpeechLang,
        voiceResolution: nextVoiceRes,
        languageAnalysis: res.language ?? null,
        validation,
        clarificationPrompt: null,
        confidence: res.confidence,
        lowConfidence: false,
        confirmationHold: false,
        error: "",
      });
      const readyChoice = autoSubmitEligible && choice && choice === this.presentedChoice && selected?.kind === choice.kind &&
        !previewAtRequest && !this.expectingConfirmation && !this.snap.muted && this.snap.sessionActive &&
        res.language?.reliable === true && validation?.status === "ready" && detectedLang === "en-IN" ? choice : undefined;
      await this.submitTranscript(text, spokenApproval, readyChoice);
    } catch (e) {
      this.clearTranscribeTimeout();
      this.transcribingLock = false;
      if (mySeq !== this.sessionSeq) return;
      if (timedOut) {
        this.metrics.commitWithoutTts();
        this.update({
          state: "recovering",
          recoveryNote: "Transcription timed out. Tap Resume Listening or type your request.",
          error: "Transcription request timed out. Please try speaking again.",
        });
        return;
      }
      if ((e as { name?: string })?.name === "AbortError") return;
      const msg = e instanceof Error ? e.message : "Could not transcribe audio. Please retry or type instead.";
      this.metrics.commitWithoutTts();
      this.update({
        state: this.snap.sessionActive ? "recovering" : "error",
        recoveryNote: this.snap.sessionActive ? "Voice service temporarily unavailable — no order was placed." : null,
        error: msg,
      });
    }
  }

  async submitTranscript(overrideText?: string, voicePreview?: VoicePreview | null, choice?: SpokenChoice): Promise<void> {
    const finalText = (overrideText ?? this.snap.transcript).trim();
    if (!finalText || this.submittingLock || this.chatBusy) return;

    this.submittingLock = true;
    this.presentedChoice = undefined;
    this.presentedPreview = undefined;
    this.voiceRetryUsed = false;
    this.replyArrivedForTurn = false;
    this.armInactivityOnNextListen = false;
    this.clearRelistenTimer();
    this.clearRecoveryTimer();
    this.clearInactivityTimer(false);
    this.speaker.stop();
    if (this.recorder.isRecording()) this.recorder.cancel();

    const requestId = `vr_${++this.requestIdCounter}_${Date.now()}`;
    const sessionId = this.snap.sessionActive && this.voiceSessionId ? this.voiceSessionId : "";
    this.activeVoiceRequestId = sessionId ? requestId : null;

    this.metrics.markChatStart();
    this.update({
      error: "",
      recoveryNote: null,
      confirmationHold: false,
      clarificationPrompt: null,
      activeVoiceRequestId: this.activeVoiceRequestId,
      inactivityRemainingSec: null,
      inactivityNotice: null,
      state: "thinking",
    });
    try {
      await this.onSubmitTranscript(finalText, {
        origin: "voice",
        requestId,
        voiceSessionId: sessionId,
        replyLanguage: this.snap.speechLang,
        voicePreview,
        ...(choice ? { choice } : {}),
      });
      this.update({
        transcript: "",
        englishText: null,
        validation: null,
        clarificationPrompt: null,
        confidence: null,
        lowConfidence: false,
        confirmationHold: false,
      });
    } catch (e) {
      // Never blindly retry non-idempotent chat/order submissions
      if (this.activeVoiceRequestId === requestId) this.activeVoiceRequestId = null;
      this.metrics.markChatEnd();
      this.metrics.commitWithoutTts();
      this.update({
        error:
          e instanceof Error
            ? e.message
            : "Could not confirm whether your request went through. Please check your cart and Orders before trying again.",
        recoveryNote: this.snap.sessionActive ? "Request failed safely without retrying." : null,
        activeVoiceRequestId: this.activeVoiceRequestId,
        state: "error",
      });
    } finally {
      this.submittingLock = false;
    }
  }

  stopSpeaking(action?: "cancel-order"): void {
    this.presentedChoice = undefined;
    // The manual card response stays silent, so it has no speech-end callback
    // to restart the microphone. Preserve only an existing voice reply cycle.
    const resume = action === "cancel-order" && this.snap.sessionActive && !this.snap.muted &&
      (this.snap.state === "speaking" ||
        (this.snap.state === "idle" && this.relistenTimer !== null && this.armInactivityOnNextListen));
    if (this.speakingRequestId) this.interruptedRequestIds.add(this.speakingRequestId);
    this.speakingRequestId = null;
    this.clearRelistenTimer();
    this.speaker.stop();
    if (this.snap.state === "speaking") {
      this.update({ state: "idle" });
    }
    if (resume) {
      this.activeVoiceRequestId = null;
      this.presentedPreview = undefined;
      this.armInactivityOnNextListen = true;
      this.update({ activeVoiceRequestId: null });
      this.scheduleRelisten(this.sessionSeq, true);
    }
  }

  /**
   * Speaks a response ONLY when an active Voice Assistant session is live.
   * Never speaks when the Voice Assistant is inactive.
   */
  speakText(text: string, requestId?: string, preview?: VoicePreview, choice?: SpokenChoice): void {
    if (!this.snap.sessionActive || !this.voiceSessionId) return;
    const mySeq = this.sessionSeq;
    // Physically stop microphone capture BEFORE starting TTS playback to prevent acoustic feedback loops
    if (this.recorder.isRecording()) {
      this.recorder.cancel();
    }
    this.clearRelistenTimer();
    this.clearInactivityTimer(false);

    const formatted = formatSpokenText(text);
    if (!this.speaker.isSupported() || !formatted) {
      this.metrics.commitWithoutTts();
      if (this.snap.sessionActive && !this.snap.muted) {
        this.armInactivityOnNextListen = true;
        this.scheduleRelisten(mySeq);
      } else if (this.snap.state === "thinking" || this.snap.state === "processing_tools") {
        this.update({ state: "idle", inactivityRemainingSec: null });
      }
      return;
    }

    this.speakingRequestId = requestId ?? this.activeVoiceRequestId;

    const res = this.speaker.speak(text, this.snap.speechLang, {
      onStart: () => {
        if (mySeq !== this.sessionSeq) return;
        this.clearInactivityTimer(false);
        this.metrics.markTtsStart();
        this.update({ state: "speaking", inactivityRemainingSec: null });
      },
      onEnd: (completed = true) => {
        if (mySeq !== this.sessionSeq) return;
        // Never arm a choice on interrupted, truncated, muted or failed playback.
        if (completed && choice && !preview && requestId === this.activeVoiceRequestId &&
            this.snap.sessionActive && !this.snap.muted && !this.chatBusy && !this.expectingConfirmation &&
            formatSpokenText(text, 420, this.snap.speechLang) === formatSpokenText(text, Infinity, this.snap.speechLang)) {
          this.presentedChoice = choice;
        }
        if (completed && preview && preview === this.currentVoicePreview &&
            requestId === this.activeVoiceRequestId && !this.snap.muted && !this.chatBusy) {
          this.presentedPreview = preview;
        }
        if (this.activeVoiceRequestId && this.activeVoiceRequestId === this.speakingRequestId) {
          this.activeVoiceRequestId = null;
        }
        this.speakingRequestId = null;
        if (this.snap.sessionActive && !this.snap.muted) {
          this.armInactivityOnNextListen = true;
          this.update({ state: "idle", activeVoiceRequestId: this.activeVoiceRequestId, inactivityRemainingSec: null });
          this.scheduleRelisten(mySeq);
        } else if (this.snap.state === "speaking") {
          this.update({ state: "idle", activeVoiceRequestId: this.activeVoiceRequestId, inactivityRemainingSec: null });
        }
      },
      onError: (msg) => {
        if (mySeq !== this.sessionSeq) return;
        this.speakingRequestId = null;
        this.metrics.commitWithoutTts();
        if (this.snap.sessionActive && !this.snap.muted) {
          // Recover cleanly from browser TTS failure without breaking the session
          this.armInactivityOnNextListen = true;
          this.update({
            state: "recovering",
            recoveryNote: `${msg} Resuming listening…`,
            inactivityRemainingSec: null,
          });
          this.scheduleRelisten(mySeq);
        } else {
          this.update({ error: msg, state: "error", inactivityRemainingSec: null });
        }
      },
    });

    this.update({
      voiceResolution: res,
      ...(this.speaker.isSpeaking() ? { state: "speaking" as const } : {}),
    });
  }

  /**
   * Strict 5-point playback eligibility gate:
   * 1. Request origin is explicitly "voice" (text-originated replies are ALWAYS silent).
   * 2. Originating voice session is still active and matches active voiceSessionId.
   * 3. Response belongs to the current activeVoiceRequestId (stale responses blocked).
   * 4. Response/request has not already been spoken (duplicates blocked).
   * 5. Session/request has not been interrupted or ended.
   */
  canSpeakReply(reply: AssistantReplyPayload | null): boolean {
    if (!reply || !reply.text.trim()) return false;
    if (reply.origin !== "voice") return false;
    if (!this.snap.sessionActive || !this.voiceSessionId) return false;
    if (!reply.voiceSessionId || reply.voiceSessionId !== this.voiceSessionId) return false;
    if (!this.activeVoiceRequestId || reply.requestId !== this.activeVoiceRequestId) return false;
    if (this.spokenRequestIds.has(reply.requestId) || this.spokenReplyIds.has(reply.id)) return false;
    if (this.interruptedRequestIds.has(reply.requestId)) return false;
    if (this.snap.state === "interrupted" || this.snap.state === "ended") return false;
    return true;
  }

  handleAssistantReply(reply: AssistantReplyPayload | null): void {
    if (!reply || this.chatBusy) return;
    // Strict origin & session isolation: text replies, stale voice replies, ended/interrupted replies are ignored
    if (!this.canSpeakReply(reply)) return;

    this.spokenRequestIds.add(reply.requestId);
    this.spokenReplyIds.add(reply.id);
    this.replyArrivedForTurn = true;
    this.metrics.markChatEnd();

    // With playback switched off or unavailable the fresh, visible card is
    // the presentation. A cancelled or interrupted utterance never qualifies.
    if ((!this.snap.autoSpeak || !this.snap.ttsSupported) && !this.snap.muted &&
        reply.preview && reply.preview === this.currentVoicePreview) {
      this.presentedPreview = reply.preview;
    }

    if (
      this.snap.autoSpeak &&
      this.snap.state !== "listening" &&
      this.snap.state !== "recording" &&
      this.snap.state !== "transcribing"
    ) {
      this.speakText(reply.text, reply.requestId, reply.preview, reply.choice);
      return;
    }

    this.activeVoiceRequestId = null;
    this.metrics.commitWithoutTts();
    if (this.snap.sessionActive && !this.snap.muted) {
      this.armInactivityOnNextListen = true;
      this.scheduleRelisten(this.sessionSeq);
    } else if (this.snap.state === "thinking" || this.snap.state === "processing_tools") {
      this.update({ state: "idle", activeVoiceRequestId: null, inactivityRemainingSec: null });
    }
  }

  private scheduleRelisten(mySeq: number, afterCard = false): void {
    this.clearRelistenTimer();
    const go = () => {
      this.relistenTimer = null;
      if (mySeq !== this.sessionSeq) return;
      if (!this.snap.sessionActive || this.snap.muted) return;
      if (this.chatBusy) {
        if (afterCard && this.snap.state === "idle") this.resumeAfterCard = mySeq;
        return;
      }
      if (this.speaker.isSpeaking()) return;
      void this.beginListeningCycle(mySeq, true);
    };

    if (this.relistenDelayMs <= 0) {
      go();
    } else {
      this.relistenTimer = setTimeout(go, this.relistenDelayMs);
    }
  }

  dispose(): void {
    this.endSession();
    this.unsubVoices?.();
    this.unsubVoices = null;
    this.recorder.dispose();
    this.speaker.dispose();
    this.listeners.clear();
  }
}
