// Lightweight, dedicated ChatGPT-style One-Shot Voice Dictation Controller.
// Completely independent from ContinuousVoiceEngine:
// - Captures a single spoken prompt using Web Audio VAD (1300 ms silence endpoint, 250 ms min speech, 30s max duration)
// - Stops all MediaStreamTracks and closes AudioContext IMMEDIATELY after capture (before transcription runs)
// - Submits audio to the existing secured POST /api/voice/transcribe endpoint with automatic language detection
// - Inserts recognized text into the editable composer input (NEVER auto-submits, NEVER triggers TTS, NEVER loops)
// - Prevents duplicate sessions, stale draft overwrites, and simultaneous mic ownership with Continuous Voice Mode
import { transcribeVoice, type VoiceDetectedLanguage } from "../api.ts";
import {
  isVoiceRecordingSupported,
  VoiceRecorder,
  VoiceRecorderError,
  type AutoStopReason,
  type RecordedAudioClip,
} from "./voiceRecorder.ts";

export type DictationState = "idle" | "recording" | "transcribing" | "error";

export const DICTATION_SILENCE_MS = 1300;
export const DICTATION_MIN_SPEECH_MS = 250;
export const DICTATION_MAX_DURATION_MS = 30_000;
export const DICTATION_NO_SPEECH_TIMEOUT_MS = 8_000;
export const DICTATION_TRANSCRIBE_TIMEOUT_MS = 20_000;

export interface DictationSnapshot {
  state: DictationState;
  supported: boolean;
  supportReason: string | null;
  speechDetected: boolean;
  level: number;
  elapsedSec: number;
  detectedLanguage: VoiceDetectedLanguage;
  error: string;
}

export interface OneShotDictationOptions {
  /** Called when a valid transcript completes. Must insert into the editable input without submitting. */
  onTranscript: (text: string, meta: { detectedLanguage: VoiceDetectedLanguage; confidence: number }) => void;
  /** Returns a monotonic version number for the current composer draft (bumped on every user edit/submit). */
  getDraftVersion?: () => number;
  /** Returns true when Continuous Voice Mode (Talk to Genie) owns the microphone; prevents dual mic ownership. */
  isContinuousVoiceActive?: () => boolean;
  recorder?: VoiceRecorder;
  transcribeFn?: typeof transcribeVoice;
  silenceDurationMs?: number;
  minSpeechMs?: number;
  maxDurationMs?: number;
  noSpeechTimeoutMs?: number;
  transcribeTimeoutMs?: number;
}

export class OneShotDictationController {
  private recorder: VoiceRecorder;
  private transcribeFn: typeof transcribeVoice;
  private onTranscript: OneShotDictationOptions["onTranscript"];
  private getDraftVersion: () => number;
  private isContinuousVoiceActive: () => boolean;
  private silenceDurationMs: number;
  private minSpeechMs: number;
  private maxDurationMs: number;
  private noSpeechTimeoutMs: number;
  private transcribeTimeoutMs: number;

  private listeners = new Set<() => void>();
  private snap: DictationSnapshot;
  private attemptSeq = 0;
  private startingLock = false;
  private finishingLock = false;
  private startedAt = 0;
  private elapsedTimer: ReturnType<typeof setInterval> | null = null;
  private noSpeechTimer: ReturnType<typeof setTimeout> | null = null;
  private maxDurationTimer: ReturnType<typeof setTimeout> | null = null;
  private transcribeTimer: ReturnType<typeof setTimeout> | null = null;
  private abortController: AbortController | null = null;
  private draftVersionAtStart = 0;

  constructor(opts: OneShotDictationOptions) {
    this.recorder = opts.recorder ?? new VoiceRecorder();
    this.transcribeFn = opts.transcribeFn ?? transcribeVoice;
    this.onTranscript = opts.onTranscript;
    this.getDraftVersion = opts.getDraftVersion ?? (() => 0);
    this.isContinuousVoiceActive = opts.isContinuousVoiceActive ?? (() => false);
    this.silenceDurationMs = opts.silenceDurationMs ?? DICTATION_SILENCE_MS;
    this.minSpeechMs = opts.minSpeechMs ?? DICTATION_MIN_SPEECH_MS;
    this.maxDurationMs = opts.maxDurationMs ?? DICTATION_MAX_DURATION_MS;
    this.noSpeechTimeoutMs = opts.noSpeechTimeoutMs ?? DICTATION_NO_SPEECH_TIMEOUT_MS;
    this.transcribeTimeoutMs = opts.transcribeTimeoutMs ?? DICTATION_TRANSCRIBE_TIMEOUT_MS;

    const support = isVoiceRecordingSupported();
    this.snap = {
      state: "idle",
      supported: support.supported,
      supportReason: support.reason ?? null,
      speechDetected: false,
      level: 0,
      elapsedSec: 0,
      detectedLanguage: "unknown",
      error: "",
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): DictationSnapshot {
    return this.snap;
  }

  setCallbacks(opts: {
    onTranscript?: OneShotDictationOptions["onTranscript"];
    getDraftVersion?: () => number;
    isContinuousVoiceActive?: () => boolean;
  }): void {
    if (opts.onTranscript) this.onTranscript = opts.onTranscript;
    if (opts.getDraftVersion) this.getDraftVersion = opts.getDraftVersion;
    if (opts.isContinuousVoiceActive) this.isContinuousVoiceActive = opts.isContinuousVoiceActive;
  }

  private update(patch: Partial<DictationSnapshot>): void {
    this.snap = { ...this.snap, ...patch };
    for (const fn of this.listeners) fn();
  }

  private clearTimers(): void {
    if (this.elapsedTimer !== null) {
      clearInterval(this.elapsedTimer);
      this.elapsedTimer = null;
    }
    if (this.noSpeechTimer !== null) {
      clearTimeout(this.noSpeechTimer);
      this.noSpeechTimer = null;
    }
    if (this.maxDurationTimer !== null) {
      clearTimeout(this.maxDurationTimer);
      this.maxDurationTimer = null;
    }
    if (this.transcribeTimer !== null) {
      clearTimeout(this.transcribeTimer);
      this.transcribeTimer = null;
    }
  }

  private clearCaptureTimers(): void {
    if (this.elapsedTimer !== null) {
      clearInterval(this.elapsedTimer);
      this.elapsedTimer = null;
    }
    if (this.noSpeechTimer !== null) {
      clearTimeout(this.noSpeechTimer);
      this.noSpeechTimer = null;
    }
    if (this.maxDurationTimer !== null) {
      clearTimeout(this.maxDurationTimer);
      this.maxDurationTimer = null;
    }
  }

  /** Starts a single-utterance dictation capture. Prevents duplicate or overlapping mic sessions. */
  async start(): Promise<void> {
    if (this.startingLock || this.finishingLock) return;
    if (this.snap.state === "recording" || this.snap.state === "transcribing") return;
    if (this.recorder.isRecording()) return;

    // Never interfere with an already active continuous Talk to Genie voice session
    if (this.isContinuousVoiceActive()) {
      this.update({
        state: "error",
        error: "Voice session is active. End the voice session first to use one-shot dictation.",
      });
      return;
    }

    this.startingLock = true;
    this.attemptSeq++;
    const mySeq = this.attemptSeq;
    this.draftVersionAtStart = this.getDraftVersion();
    this.clearTimers();
    this.abortController?.abort();
    this.abortController = null;

    try {
      await this.recorder.start({
        vad: {
          enabled: true,
          silenceDurationMs: this.silenceDurationMs,
          adaptiveSilence: false,
          minSpeechMs: this.minSpeechMs,
          maxDurationMs: this.maxDurationMs,
        },
        onLevel: (level) => {
          if (mySeq !== this.attemptSeq || this.snap.state !== "recording") return;
          this.update({ level });
        },
        onSpeechStart: () => {
          if (mySeq !== this.attemptSeq || this.snap.state !== "recording") return;
          if (this.noSpeechTimer !== null) {
            clearTimeout(this.noSpeechTimer);
            this.noSpeechTimer = null;
          }
          this.update({ speechDetected: true });
        },
        onAutoStop: (reason: AutoStopReason) => {
          if (mySeq !== this.attemptSeq) return;
          void this.finishCapture(mySeq, reason);
        },
        onSizeExceeded: () => {
          if (mySeq !== this.attemptSeq) return;
          void this.finishCapture(mySeq, "max_duration");
        },
        onDeviceDisconnected: () => {
          if (mySeq !== this.attemptSeq) return;
          this.clearTimers();
          this.update({
            state: "error",
            speechDetected: false,
            level: 0,
            elapsedSec: 0,
            error: "Microphone disconnected. Please reconnect or type your request.",
          });
        },
      });

      if (mySeq !== this.attemptSeq) {
        this.recorder.cancel();
        return;
      }

      this.startedAt = Date.now();
      this.update({
        state: "recording",
        speechDetected: false,
        level: 0,
        elapsedSec: 0,
        error: "",
      });

      this.elapsedTimer = setInterval(() => {
        if (mySeq !== this.attemptSeq || this.snap.state !== "recording") {
          if (this.elapsedTimer !== null) {
            clearInterval(this.elapsedTimer);
            this.elapsedTimer = null;
          }
          return;
        }
        const elapsedSec = Math.floor((Date.now() - this.startedAt) / 1000);
        if (elapsedSec !== this.snap.elapsedSec) {
          this.update({ elapsedSec });
        }
      }, 250);

      // If the user stays silent without valid speech, stop safely without submitting empty audio
      this.noSpeechTimer = setTimeout(() => {
        if (mySeq !== this.attemptSeq || this.snap.state !== "recording") return;
        if (!this.recorder.hasDetectedSpeech()) {
          this.clearCaptureTimers();
          this.recorder.cancel();
          this.update({
            state: "error",
            speechDetected: false,
            level: 0,
            elapsedSec: 0,
            error: "No speech was detected. Tap the microphone to try again or type your request.",
          });
        }
      }, this.noSpeechTimeoutMs);

      // Hard wall-clock cap (default 30s) so background noise can never keep dictation open indefinitely
      this.maxDurationTimer = setTimeout(() => {
        if (mySeq !== this.attemptSeq || this.snap.state !== "recording") return;
        void this.finishCapture(mySeq, "max_duration");
      }, this.maxDurationMs);
    } catch (e: unknown) {
      this.clearTimers();
      this.recorder.cancel();
      if (mySeq !== this.attemptSeq) return;
      const msg =
        e instanceof VoiceRecorderError
          ? e.message
          : e instanceof Error
            ? e.message
            : "Could not access microphone. Please try again or type your request.";
      this.update({
        state: "error",
        speechDetected: false,
        level: 0,
        elapsedSec: 0,
        error: msg,
      });
    } finally {
      this.startingLock = false;
    }
  }

  /** Stops an active recording early and transcribes it if valid speech was captured. */
  async stopAndTranscribe(): Promise<void> {
    if (this.snap.state !== "recording") return;
    await this.finishCapture(this.attemptSeq, "manual");
  }

  /** Cancels recording or in-flight transcription immediately and releases all resources. */
  cancel(): void {
    this.attemptSeq++;
    this.startingLock = false;
    this.finishingLock = false;
    this.clearTimers();
    this.abortController?.abort();
    this.abortController = null;
    this.recorder.cancel();
    if (
      this.snap.state !== "idle" ||
      this.snap.error !== "" ||
      this.snap.level !== 0 ||
      this.snap.speechDetected
    ) {
      this.update({
        state: "idle",
        speechDetected: false,
        level: 0,
        elapsedSec: 0,
        error: "",
      });
    }
  }

  dismissError(): void {
    if (this.snap.state === "error") {
      this.update({ state: "idle", error: "" });
    }
  }

  dispose(): void {
    this.cancel();
    this.recorder.dispose();
  }

  private async finishCapture(mySeq: number, reason: AutoStopReason | "manual"): Promise<void> {
    if (mySeq !== this.attemptSeq || this.finishingLock || this.snap.state !== "recording") return;
    this.finishingLock = true;
    this.clearCaptureTimers();

    // Check whether valid speech was actually detected before sending anything to backend
    const hadSpeech = this.recorder.hasDetectedSpeech();
    if (!hadSpeech) {
      this.recorder.cancel();
      this.finishingLock = false;
      if (mySeq !== this.attemptSeq) return;
      this.update({
        state: "error",
        speechDetected: false,
        level: 0,
        elapsedSec: 0,
        error:
          reason === "max_duration"
            ? "Maximum recording time reached with no speech detected. Please try again."
            : "No speech was detected. Tap the microphone to try again or type your request.",
      });
      return;
    }

    let clip: RecordedAudioClip;
    try {
      // VoiceRecorder.stop() immediately stops all MediaStreamTracks & closes AudioContext inside onstop!
      clip = await this.recorder.stop();
    } catch (e: unknown) {
      this.finishingLock = false;
      if (mySeq !== this.attemptSeq) return;
      const msg =
        e instanceof VoiceRecorderError
          ? e.message
          : "Could not capture audio. Please try again or type your request.";
      this.update({
        state: "error",
        speechDetected: false,
        level: 0,
        elapsedSec: 0,
        error: msg,
      });
      return;
    }

    if (mySeq !== this.attemptSeq) {
      this.finishingLock = false;
      return;
    }

    if (!clip.speechDetected || !clip.audioBase64) {
      this.finishingLock = false;
      this.update({
        state: "error",
        speechDetected: false,
        level: 0,
        elapsedSec: 0,
        error: "No speech was detected. Tap the microphone to try again or type your request.",
      });
      return;
    }

    // Mic tracks & AudioContext are now closed; enter transcribing state
    this.update({
      state: "transcribing",
      speechDetected: false,
      level: 0,
      error: "",
    });

    const controller = new AbortController();
    this.abortController = controller;
    let timedOut = false;
    this.transcribeTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.transcribeTimeoutMs);

    try {
      const res = await this.transcribeFn(
        {
          audio_base64: clip.audioBase64,
          mime_type: clip.mimeType,
          language_hint: "auto",
          expecting_confirmation: false,
          include_intelligence: false,
        },
        controller.signal,
      );

      if (this.transcribeTimer !== null) {
        clearTimeout(this.transcribeTimer);
        this.transcribeTimer = null;
      }
      this.abortController = null;
      this.finishingLock = false;

      if (mySeq !== this.attemptSeq) return;

      const text = (res.transcript || "").trim();
      if (!text || res.low_confidence || res.detected_language === "unknown") {
        this.update({
          state: "error",
          elapsedSec: 0,
          detectedLanguage: res.detected_language,
          error: !text
            ? "No speech could be recognized. Tap the microphone to try again or type your request."
            : "Transcription confidence was too low. Please try speaking clearly or type your request.",
        });
        return;
      }

      // Guard against stale transcription overwriting a newer manual draft or submitted message
      if (this.getDraftVersion() !== this.draftVersionAtStart) {
        this.update({
          state: "idle",
          elapsedSec: 0,
          detectedLanguage: res.detected_language,
          error: "",
        });
        return;
      }

      this.update({
        state: "idle",
        elapsedSec: 0,
        detectedLanguage: res.detected_language,
        error: "",
      });

      // Deliver editable text into the composer input ONLY — never auto-submits, never triggers TTS
      this.onTranscript(text, {
        detectedLanguage: res.detected_language,
        confidence: res.confidence,
      });
    } catch (e: unknown) {
      if (this.transcribeTimer !== null) {
        clearTimeout(this.transcribeTimer);
        this.transcribeTimer = null;
      }
      this.abortController = null;
      this.finishingLock = false;

      if (mySeq !== this.attemptSeq) return;
      if (timedOut) {
        this.update({
          state: "error",
          elapsedSec: 0,
          error: "Transcription timed out. Tap the microphone to retry or type your request.",
        });
        return;
      }
      if ((e as { name?: string })?.name === "AbortError") {
        this.update({ state: "idle", elapsedSec: 0, error: "" });
        return;
      }
      const msg = e instanceof Error ? e.message : "Could not transcribe audio. Please try again or type instead.";
      this.update({
        state: "error",
        elapsedSec: 0,
        error: msg,
      });
    }
  }
}
