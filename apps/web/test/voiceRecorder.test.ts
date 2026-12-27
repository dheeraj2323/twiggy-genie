import { describe, expect, it, vi } from "vitest";
import {
  isVoiceRecordingSupported,
  MAX_VOICE_AUDIO_BYTES,
  pickSupportedMimeType,
  VoiceRecorder,
  VoiceRecorderError,
} from "../src/lib/voiceRecorder.ts";

function makeFakeStream() {
  const track = { stop: vi.fn(), kind: "audio" } as unknown as MediaStreamTrack;
  const stream = {
    getTracks: () => [track],
  } as unknown as MediaStream;
  return { stream, track };
}

function makeFakeAudioContext() {
  const close = vi.fn().mockResolvedValue(undefined);
  const analyser = {
    fftSize: 256,
    getByteTimeDomainData: vi.fn((arr: Uint8Array) => {
      arr.fill(128); // quiet signal
    }),
  };
  const connect = vi.fn();
  const ctor = class FakeAudioContext {
    state = "running";
    close = close;
    createMediaStreamSource = vi.fn(() => ({ connect }));
    createAnalyser = vi.fn(() => analyser);
  } as unknown as typeof AudioContext;
  return { ctor, close, analyser };
}

function makeFakeMediaRecorder(supportedMimes: string[], emittedChunk: Blob) {
  let lastInstance: FakeMR | null = null;
  class FakeMR {
    static isTypeSupported = vi.fn((m: string) => supportedMimes.includes(m));
    state: RecordingState = "inactive";
    mimeType: string;
    ondataavailable: ((e: BlobEvent) => void) | null = null;
    onstop: ((e: Event) => void) | null = null;
    onerror: ((e: Event) => void) | null = null;

    constructor(_stream: MediaStream, opts?: MediaRecorderOptions) {
      this.mimeType = opts?.mimeType ?? "";
      lastInstance = this;
    }

    start = vi.fn(() => {
      this.state = "recording";
    });

    stop = vi.fn(() => {
      this.state = "inactive";
      if (this.ondataavailable) {
        this.ondataavailable({ data: emittedChunk } as BlobEvent);
      }
      this.onstop?.(new Event("stop"));
    });
  }
  return {
    ctor: FakeMR as unknown as typeof MediaRecorder,
    getLast: () => lastInstance,
  };
}

describe("voiceRecorder support & MIME selection", () => {
  it("reports unsupported browser when MediaRecorder or getUserMedia is unavailable", () => {
    expect(isVoiceRecordingSupported({ isSecureContext: true, mediaDevices: undefined, MediaRecorderCtor: undefined })).toMatchObject({
      supported: false,
      code: "UNSUPPORTED_BROWSER",
    });
    expect(isVoiceRecordingSupported({ isSecureContext: false })).toMatchObject({
      supported: false,
      code: "INSECURE_CONTEXT",
    });
  });

  it("prefers WebM/Opus and falls back to audio/mp4 when WebM is unsupported (iOS Safari fallback)", () => {
    const webmCtor = { isTypeSupported: (m: string) => m === "audio/webm;codecs=opus" } as unknown as typeof MediaRecorder;
    expect(pickSupportedMimeType(webmCtor)).toBe("audio/webm;codecs=opus");

    const mp4OnlyCtor = { isTypeSupported: (m: string) => m === "audio/mp4" } as unknown as typeof MediaRecorder;
    expect(pickSupportedMimeType(mp4OnlyCtor)).toBe("audio/mp4");
  });
});

describe("VoiceRecorder lifecycle & safety", () => {
  it("records, stops, returns base64 clip, and releases tracks and AudioContext", async () => {
    const { stream, track } = makeFakeStream();
    const { ctor: AudioCtxCtor, close } = makeFakeAudioContext();
    const payload = new Blob(["0123456789abcdef_voice_clip_data"], { type: "audio/webm" });
    const { ctor: MR } = makeFakeMediaRecorder(["audio/webm;codecs=opus"], payload);

    const recorder = new VoiceRecorder({
      isSecureContext: true,
      mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(stream) },
      MediaRecorderCtor: MR,
      AudioContextCtor: AudioCtxCtor,
    });

    const started = await recorder.start();
    expect(started.mimeType).toBe("audio/webm");
    expect(recorder.isRecording()).toBe(true);

    const clip = await recorder.stop();
    expect(recorder.isRecording()).toBe(false);
    expect(clip.mimeType).toBe("audio/webm");
    expect(clip.byteLength).toBe(payload.size);
    expect(atob(clip.audioBase64)).toBe("0123456789abcdef_voice_clip_data");
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("uses audio/mp4 fallback when browser only supports MP4", async () => {
    const { stream } = makeFakeStream();
    const payload = new Blob(["mp4_encoded_voice_audio_payload_1234"], { type: "audio/mp4" });
    const { ctor: MR } = makeFakeMediaRecorder(["audio/mp4"], payload);

    const recorder = new VoiceRecorder({
      isSecureContext: true,
      mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(stream) },
      MediaRecorderCtor: MR,
    });

    const started = await recorder.start();
    expect(started.mimeType).toBe("audio/mp4");
    const clip = await recorder.stop();
    expect(clip.mimeType).toBe("audio/mp4");
  });

  it("cleans up mic tracks and AudioContext immediately on cancel", async () => {
    const { stream, track } = makeFakeStream();
    const { ctor: AudioCtxCtor, close } = makeFakeAudioContext();
    const payload = new Blob(["0123456789abcdef_voice_clip_data"], { type: "audio/webm" });
    const { ctor: MR } = makeFakeMediaRecorder(["audio/webm"], payload);

    const recorder = new VoiceRecorder({
      isSecureContext: true,
      mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(stream) },
      MediaRecorderCtor: MR,
      AudioContextCtor: AudioCtxCtor,
    });

    await recorder.start();
    recorder.cancel();

    expect(recorder.isRecording()).toBe(false);
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("maps microphone permission denial to PERMISSION_DENIED", async () => {
    const { ctor: MR } = makeFakeMediaRecorder(["audio/webm"], new Blob(["0123456789abcdef"]));
    const recorder = new VoiceRecorder({
      isSecureContext: true,
      mediaDevices: {
        getUserMedia: vi.fn().mockRejectedValue(Object.assign(new Error("Denied"), { name: "NotAllowedError" })),
      },
      MediaRecorderCtor: MR,
    });

    await expect(recorder.start()).rejects.toSatisfy(
      (e: unknown) => e instanceof VoiceRecorderError && e.code === "PERMISSION_DENIED",
    );
  });

  it("enforces the 2 MB upload limit before sending audio", async () => {
    const { stream, track } = makeFakeStream();
    const oversized = new Blob([new Uint8Array(MAX_VOICE_AUDIO_BYTES + 100)], { type: "audio/webm" });
    const { ctor: MR } = makeFakeMediaRecorder(["audio/webm"], oversized);

    const recorder = new VoiceRecorder({
      isSecureContext: true,
      mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(stream) },
      MediaRecorderCtor: MR,
    });

    const onSizeExceeded = vi.fn();
    await recorder.start({ onSizeExceeded });
    await expect(recorder.stop()).rejects.toSatisfy(
      (e: unknown) => e instanceof VoiceRecorderError && e.code === "AUDIO_TOO_LARGE",
    );
    expect(onSizeExceeded).toHaveBeenCalledTimes(1);
    expect(track.stop).toHaveBeenCalledTimes(1);
  });

  it("reports quiet mic hint after sustained silence without auto-stopping", async () => {
    vi.useFakeTimers();
    try {
      const { stream } = makeFakeStream();
      const { ctor: AudioCtxCtor } = makeFakeAudioContext();
      const { ctor: MR } = makeFakeMediaRecorder(["audio/webm"], new Blob(["0123456789abcdef"]));

      const recorder = new VoiceRecorder({
        isSecureContext: true,
        mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(stream) },
        MediaRecorderCtor: MR,
        AudioContextCtor: AudioCtxCtor,
      });

      const levels: { level: number; quiet: boolean }[] = [];
      await recorder.start({
        onLevel: (level, quiet) => levels.push({ level, quiet }),
      });

      vi.advanceTimersByTime(4200);
      // Still recording — never auto-submits on silence
      expect(recorder.isRecording()).toBe(true);
      expect(levels.some((x) => x.quiet)).toBe(true);

      recorder.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
