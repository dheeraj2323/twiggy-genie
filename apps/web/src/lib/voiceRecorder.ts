// Native browser audio recorder using MediaRecorder + Web Audio AnalyserNode.
// Implements Adaptive Voice Activity Detection (VAD) and endpointing:
// - Adaptive ambient noise-floor estimation (quiet-speech friendly, noisy-room conservative)
// - Dynamic onset threshold + continuation hysteresis
// - Minimum speech duration to reject brief clicks/pops
// - Adaptive silence endpointing (adjusts silence window by speech duration & internal pauses;
//   note: acoustic VAD cannot guarantee semantic sentence completion on its own)
// - Maximum utterance duration cap + 2 MB upload cap + idle buffer rollover
// - Audio device disconnection detection (track.onended) + iOS Safari audio/mp4 fallback

export const MAX_VOICE_AUDIO_BYTES = 2 * 1024 * 1024; // 2 MB
const MIN_VOICE_AUDIO_BYTES = 16;
const SILENCE_LEVEL_THRESHOLD = 0.015;
const SILENCE_HINT_MS = 4000;
const IDLE_ROLLOVER_BYTES = 512 * 1024;

export const DEFAULT_VAD_SILENCE_MS = 1500;
export const DEFAULT_VAD_MIN_SILENCE_MS = 1100;
export const DEFAULT_VAD_MAX_SILENCE_MS = 1850;
export const DEFAULT_VAD_MAX_DURATION_MS = 25_000;
export const DEFAULT_VAD_SPEECH_THRESHOLD = 0.018;
export const DEFAULT_VAD_MIN_SPEECH_MS = 200;
export const DEFAULT_VAD_NOISE_FLOOR_MULTIPLIER = 2.3;

export const PREFERRED_RECORDING_MIMES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4",
  "audio/ogg;codecs=opus",
  "audio/ogg",
  "audio/wav",
] as const;

export type VoiceRecorderErrorCode =
  | "UNSUPPORTED_BROWSER"
  | "INSECURE_CONTEXT"
  | "PERMISSION_DENIED"
  | "NO_MICROPHONE"
  | "DEVICE_DISCONNECTED"
  | "ALREADY_RECORDING"
  | "NOT_RECORDING"
  | "AUDIO_TOO_LARGE"
  | "AUDIO_TOO_SHORT"
  | "RECORDING_FAILED";

export class VoiceRecorderError extends Error {
  code: VoiceRecorderErrorCode;
  constructor(code: VoiceRecorderErrorCode, message: string) {
    super(message);
    this.name = "VoiceRecorderError";
    this.code = code;
  }
}

export interface VoiceActivityConfig {
  enabled: boolean;
  /** Base silence duration after speech before automatic stop (default: 1500 ms). */
  silenceDurationMs?: number;
  /** Enable adaptive silence endpointing based on speech duration & pause cadence (default: false unless opted in). */
  adaptiveSilence?: boolean;
  /** Lower bound for adaptive silence endpointing on crisp/rapid utterances (default: 1100 ms). */
  minSilenceMs?: number;
  /** Upper bound for adaptive silence endpointing on longer multi-clause utterances (default: 1850 ms). */
  maxSilenceMs?: number;
  /** Maximum active speech duration before automatic stop (default: 25000 ms). */
  maxDurationMs?: number;
  /** Minimum RMS amplitude floor to count as speech onset in quiet rooms (default: 0.018). */
  speechThreshold?: number;
  /** Minimum sustained speech duration to ignore brief clicks/pops (default: 200 ms). */
  minSpeechMs?: number;
  /** Adaptive ambient noise floor multiplier (default: 2.3). */
  noiseFloorMultiplier?: number;
}

export type AutoStopReason = "silence" | "max_duration";

export interface RecordedAudioClip {
  audioBase64: string;
  mimeType: string;
  byteLength: number;
  durationMs: number;
  speechDetected: boolean;
  effectiveSilenceMs?: number;
}

export interface VoiceRecorderCallbacks {
  vad?: VoiceActivityConfig;
  onLevel?: (level: number, silentHint: boolean) => void;
  onSpeechStart?: () => void;
  onAutoStop?: (reason: AutoStopReason) => void;
  onSizeExceeded?: () => void;
  onDeviceDisconnected?: () => void;
}

export interface RecorderEnv {
  isSecureContext?: boolean;
  mediaDevices?: Pick<MediaDevices, "getUserMedia">;
  MediaRecorderCtor?: typeof MediaRecorder;
  AudioContextCtor?: typeof AudioContext;
}

/**
 * Pure deterministic adaptive silence endpoint calculation.
 * Rapid, crisp utterances close sooner; longer multi-clause utterances with internal pauses
 * receive a slightly wider silence window to reduce mid-sentence cutoffs.
 * Note: acoustic VAD cannot guarantee semantic completeness on its own.
 */
export function computeAdaptiveSilenceMs(input: {
  speechDurationMs: number;
  internalPauseCount: number;
  baseSilenceMs: number;
  minSilenceMs: number;
  maxSilenceMs: number;
}): number {
  const { speechDurationMs, internalPauseCount, baseSilenceMs, minSilenceMs, maxSilenceMs } = input;
  let target = baseSilenceMs;

  if (speechDurationMs < 1400 && internalPauseCount === 0) {
    // Crisp short command / rapid speech -> slightly faster endpointing
    target = Math.max(minSilenceMs, baseSilenceMs - 300);
  } else if (speechDurationMs > 4500 || internalPauseCount >= 2) {
    // Multi-clause order or speaker using multiple natural pauses -> slightly wider endpointing
    target = Math.min(maxSilenceMs, baseSilenceMs + 250);
  }

  return Math.max(minSilenceMs, Math.min(maxSilenceMs, Math.round(target)));
}

export function pickSupportedMimeType(MediaRecorderCtor?: typeof MediaRecorder): string {
  if (!MediaRecorderCtor) return "";
  if (typeof MediaRecorderCtor.isTypeSupported !== "function") return "audio/webm";
  for (const mime of PREFERRED_RECORDING_MIMES) {
    try {
      if (MediaRecorderCtor.isTypeSupported(mime)) return mime;
    } catch {
      // ignore browser quirks on exotic MIME probes
    }
  }
  return "";
}

export function normalizeBaseMime(mime: string): string {
  const base = (mime || "audio/webm").split(";")[0].trim().toLowerCase();
  if (["audio/webm", "audio/mp4", "audio/ogg", "audio/wav"].includes(base)) return base;
  return "audio/webm";
}

export async function blobToBase64(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function isVoiceRecordingSupported(env?: RecorderEnv): { supported: boolean; reason?: string; code?: VoiceRecorderErrorCode } {
  const win = typeof window !== "undefined" ? window : undefined;
  const secure = env?.isSecureContext ?? (win ? win.isSecureContext !== false : true);
  if (!secure) {
    return {
      supported: false,
      code: "INSECURE_CONTEXT",
      reason: "Microphone access requires HTTPS or localhost.",
    };
  }
  const md = env?.mediaDevices ?? (typeof navigator !== "undefined" ? navigator.mediaDevices : undefined);
  const MR = env?.MediaRecorderCtor ?? (typeof MediaRecorder !== "undefined" ? MediaRecorder : undefined);
  if (!md || typeof md.getUserMedia !== "function" || !MR) {
    return {
      supported: false,
      code: "UNSUPPORTED_BROWSER",
      reason: "This browser does not support voice recording. You can continue typing your request below.",
    };
  }
  return { supported: true };
}

export class VoiceRecorder {
  private env: RecorderEnv;
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private audioCtx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private levelTimer: ReturnType<typeof setInterval> | null = null;
  private chunks: Blob[] = [];
  private totalBytes = 0;
  private startedAt = 0;
  private lastSoundAt = 0;
  private activeMime = "audio/webm";
  private chosenRecorderMime = "";
  private recording = false;
  private cancelled = false;
  private stopPromise: Promise<RecordedAudioClip> | null = null;

  // Adaptive VAD state
  private vadEnabled = false;
  private speechDetected = false;
  private speechAccumMs = 0;
  private speechStartedAt = 0;
  private lastSpeechAt = 0;
  private lastSampleAt = 0;
  private noiseFloor = 0.006;
  private inInternalPause = false;
  private internalPauseCount = 0;
  private lastEffectiveSilenceMs = DEFAULT_VAD_SILENCE_MS;
  private autoStopFired = false;

  constructor(env: RecorderEnv = {}) {
    this.env = env;
  }

  isRecording(): boolean {
    return this.recording;
  }

  hasDetectedSpeech(): boolean {
    return this.speechDetected;
  }

  getNoiseFloor(): number {
    return this.noiseFloor;
  }

  private createMediaRecorder(
    MR: typeof MediaRecorder,
    stream: MediaStream,
    callbacks: VoiceRecorderCallbacks,
  ): MediaRecorder {
    const mr = this.chosenRecorderMime ? new MR(stream, { mimeType: this.chosenRecorderMime }) : new MR(stream);
    mr.ondataavailable = (ev: BlobEvent) => {
      if (ev.data && ev.data.size > 0) {
        this.chunks.push(ev.data);
        this.totalBytes += ev.data.size;
        if (this.vadEnabled && !this.speechDetected && this.totalBytes > IDLE_ROLLOVER_BYTES) {
          this.rolloverIdleBuffer(MR, stream, callbacks);
          return;
        }
        if (this.totalBytes > MAX_VOICE_AUDIO_BYTES) {
          callbacks.onSizeExceeded?.();
        }
      }
    };
    return mr;
  }

  private rolloverIdleBuffer(
    MR: typeof MediaRecorder,
    stream: MediaStream,
    callbacks: VoiceRecorderCallbacks,
  ): void {
    const oldMr = this.recorder;
    if (oldMr && oldMr.state !== "inactive") {
      try {
        oldMr.ondataavailable = null;
        oldMr.onstop = null;
        oldMr.onerror = null;
        oldMr.stop();
      } catch {
        // ignore
      }
    }
    this.chunks = [];
    this.totalBytes = 0;
    try {
      const fresh = this.createMediaRecorder(MR, stream, callbacks);
      this.recorder = fresh;
      fresh.start(250);
    } catch {
      // keep clean state
    }
  }

  async start(callbacks: VoiceRecorderCallbacks = {}): Promise<{ mimeType: string }> {
    if (this.recording) {
      throw new VoiceRecorderError("ALREADY_RECORDING", "A voice recording is already in progress.");
    }
    const support = isVoiceRecordingSupported(this.env);
    if (!support.supported) {
      throw new VoiceRecorderError(support.code ?? "UNSUPPORTED_BROWSER", support.reason ?? "Voice recording is not supported.");
    }

    const md = this.env.mediaDevices ?? navigator.mediaDevices;
    const MR = this.env.MediaRecorderCtor ?? MediaRecorder;
    const AC =
      this.env.AudioContextCtor ??
      (typeof AudioContext !== "undefined"
        ? AudioContext
        : typeof window !== "undefined"
          ? ((window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext ?? undefined)
          : undefined);

    let stream: MediaStream;
    try {
      stream = await md.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (e: unknown) {
      const name = (e as { name?: string })?.name ?? "";
      if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
        throw new VoiceRecorderError(
          "PERMISSION_DENIED",
          "Microphone permission was denied. Allow microphone access in your browser settings or type your request instead.",
        );
      }
      if (name === "NotFoundError" || name === "DevicesNotFoundError") {
        throw new VoiceRecorderError("NO_MICROPHONE", "No microphone was detected on this device.");
      }
      throw new VoiceRecorderError("RECORDING_FAILED", "Could not access the microphone. Please try again or type instead.");
    }

    // Monitor unexpected audio device disconnection (e.g. unplugged headset/mic)
    for (const track of stream.getTracks()) {
      track.onended = () => {
        if (this.recording && !this.cancelled) {
          this.cleanupResources();
          callbacks.onDeviceDisconnected?.();
        }
      };
    }

    const chosenMime = pickSupportedMimeType(MR);
    this.chosenRecorderMime = chosenMime;
    this.activeMime = normalizeBaseMime(chosenMime);
    this.stream = stream;
    this.chunks = [];
    this.totalBytes = 0;
    this.cancelled = false;
    this.startedAt = Date.now();
    this.lastSoundAt = this.startedAt;
    this.lastSampleAt = this.startedAt;

    const vad = callbacks.vad;
    this.vadEnabled = Boolean(vad?.enabled);
    this.speechDetected = false;
    this.speechAccumMs = 0;
    this.speechStartedAt = 0;
    this.lastSpeechAt = 0;
    this.noiseFloor = 0.006;
    this.inInternalPause = false;
    this.internalPauseCount = 0;
    this.lastEffectiveSilenceMs = vad?.silenceDurationMs ?? DEFAULT_VAD_SILENCE_MS;
    this.autoStopFired = false;

    let mr: MediaRecorder;
    try {
      mr = this.createMediaRecorder(MR, stream, callbacks);
    } catch {
      this.cleanupResources();
      throw new VoiceRecorderError("UNSUPPORTED_BROWSER", "Could not initialize browser audio recorder.");
    }

    this.recorder = mr;
    this.recording = true;

    if (AC) {
      try {
        const ctx = new AC();
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        source.connect(analyser);
        this.audioCtx = ctx;
        this.analyser = analyser;
        const data = new Uint8Array(analyser.fftSize);

        const baseThreshold = vad?.speechThreshold ?? DEFAULT_VAD_SPEECH_THRESHOLD;
        const minSpeechMs = vad?.minSpeechMs ?? DEFAULT_VAD_MIN_SPEECH_MS;
        const baseSilenceMs = vad?.silenceDurationMs ?? DEFAULT_VAD_SILENCE_MS;
        const adaptiveSilence = Boolean(vad?.adaptiveSilence);
        const minSilenceMs = vad?.minSilenceMs ?? DEFAULT_VAD_MIN_SILENCE_MS;
        const maxSilenceMs = vad?.maxSilenceMs ?? DEFAULT_VAD_MAX_SILENCE_MS;
        const maxDurationMs = vad?.maxDurationMs ?? DEFAULT_VAD_MAX_DURATION_MS;
        const noiseMultiplier = vad?.noiseFloorMultiplier ?? DEFAULT_VAD_NOISE_FLOOR_MULTIPLIER;

        this.levelTimer = setInterval(() => {
          if (!this.analyser || !this.recording) return;
          this.analyser.getByteTimeDomainData(data);
          let sumSq = 0;
          for (let i = 0; i < data.length; i++) {
            const v = (data[i] - 128) / 128;
            sumSq += v * v;
          }
          const rms = Math.sqrt(sumSq / data.length);
          const now = Date.now();
          const dt = Math.max(1, now - this.lastSampleAt);
          this.lastSampleAt = now;

          if (rms >= SILENCE_LEVEL_THRESHOLD) this.lastSoundAt = now;
          const silentHint = now - this.lastSoundAt >= SILENCE_HINT_MS;
          callbacks.onLevel?.(Math.min(1, rms * 3.2), silentHint);

          if (this.vadEnabled && !this.autoStopFired) {
            const onsetThreshold = Math.min(0.2, Math.max(baseThreshold, this.noiseFloor * noiseMultiplier));
            const holdThreshold = onsetThreshold * 0.72;

            if (!this.speechDetected) {
              if (rms >= onsetThreshold) {
                this.speechAccumMs += dt;
                if (this.speechAccumMs >= minSpeechMs) {
                  this.speechDetected = true;
                  this.speechStartedAt = now;
                  this.lastSpeechAt = now;
                  callbacks.onSpeechStart?.();
                }
              } else {
                // Conservative adaptive ambient noise floor tracking
                this.noiseFloor = Math.min(0.08, this.noiseFloor * 0.88 + rms * 0.12);
                this.speechAccumMs = 0;
              }
            } else {
              if (rms >= holdThreshold) {
                if (this.inInternalPause && now - this.lastSpeechAt >= 250) {
                  this.internalPauseCount++;
                }
                this.inInternalPause = false;
                this.lastSpeechAt = now;
              } else if (now - this.lastSpeechAt >= 250) {
                this.inInternalPause = true;
              }

              const speechDurationMs = now - this.speechStartedAt;
              const effectiveSilenceMs = adaptiveSilence
                ? computeAdaptiveSilenceMs({
                    speechDurationMs,
                    internalPauseCount: this.internalPauseCount,
                    baseSilenceMs,
                    minSilenceMs,
                    maxSilenceMs,
                  })
                : baseSilenceMs;
              this.lastEffectiveSilenceMs = effectiveSilenceMs;

              if (speechDurationMs >= maxDurationMs) {
                this.autoStopFired = true;
                callbacks.onAutoStop?.("max_duration");
              } else if (now - this.lastSpeechAt >= effectiveSilenceMs) {
                this.autoStopFired = true;
                callbacks.onAutoStop?.("silence");
              }
            }
          }
        }, 50);
      } catch {
        // AnalyserNode is non-critical; fallback manual stop still works
      }
    }

    try {
      mr.start(250);
    } catch {
      this.cleanupResources();
      throw new VoiceRecorderError("RECORDING_FAILED", "Could not start voice recording.");
    }

    return { mimeType: this.activeMime };
  }

  async stop(): Promise<RecordedAudioClip> {
    if (!this.recording || !this.recorder) {
      throw new VoiceRecorderError("NOT_RECORDING", "No active recording to stop.");
    }
    if (this.stopPromise) return this.stopPromise;

    const mr = this.recorder;
    const durationMs = Math.max(0, Date.now() - this.startedAt);
    const mime = this.activeMime;
    const hadSpeech = this.vadEnabled ? this.speechDetected : true;
    const effectiveSilenceMs = this.lastEffectiveSilenceMs;

    this.stopPromise = new Promise<RecordedAudioClip>((resolve, reject) => {
      mr.onerror = () => {
        this.cleanupResources();
        reject(new VoiceRecorderError("RECORDING_FAILED", "Voice recording encountered an error."));
      };
      mr.onstop = async () => {
        const chunks = this.chunks.slice();
        const wasCancelled = this.cancelled;
        this.cleanupResources();
        if (wasCancelled) {
          reject(new VoiceRecorderError("NOT_RECORDING", "Recording was cancelled."));
          return;
        }
        const blob = new Blob(chunks, { type: mime });
        if (blob.size < MIN_VOICE_AUDIO_BYTES) {
          reject(new VoiceRecorderError("AUDIO_TOO_SHORT", "No audio was captured. Please speak clearly."));
          return;
        }
        if (blob.size > MAX_VOICE_AUDIO_BYTES) {
          reject(new VoiceRecorderError("AUDIO_TOO_LARGE", "Recording exceeded the 2 MB limit. Try a shorter message."));
          return;
        }
        try {
          const audioBase64 = await blobToBase64(blob);
          resolve({
            audioBase64,
            mimeType: mime,
            byteLength: blob.size,
            durationMs,
            speechDetected: hadSpeech,
            effectiveSilenceMs,
          });
        } catch {
          reject(new VoiceRecorderError("RECORDING_FAILED", "Could not encode recorded audio."));
        }
      };

      try {
        if (mr.state !== "inactive") mr.stop();
        else mr.onstop?.(new Event("stop"));
      } catch {
        this.cleanupResources();
        reject(new VoiceRecorderError("RECORDING_FAILED", "Could not stop recording cleanly."));
      }
    });

    return this.stopPromise;
  }

  cancel(): void {
    this.cancelled = true;
    const mr = this.recorder;
    if (mr && mr.state !== "inactive") {
      try {
        mr.onstop = null;
        mr.onerror = null;
        mr.ondataavailable = null;
        mr.stop();
      } catch {
        // ignore
      }
    }
    this.cleanupResources();
  }

  dispose(): void {
    this.cancel();
  }

  private cleanupResources(): void {
    this.recording = false;
    this.stopPromise = null;
    this.vadEnabled = false;
    this.speechDetected = false;
    this.speechAccumMs = 0;
    this.inInternalPause = false;
    this.internalPauseCount = 0;
    this.autoStopFired = false;
    if (this.levelTimer !== null) {
      clearInterval(this.levelTimer);
      this.levelTimer = null;
    }
    if (this.stream) {
      for (const t of this.stream.getTracks()) {
        try {
          t.onended = null;
          t.stop();
        } catch {
          // ignore
        }
      }
      this.stream = null;
    }
    if (this.audioCtx) {
      try {
        if (this.audioCtx.state !== "closed") void this.audioCtx.close();
      } catch {
        // ignore
      }
      this.audioCtx = null;
    }
    this.analyser = null;
    this.recorder = null;
    this.chunks = [];
    this.totalBytes = 0;
  }
}
