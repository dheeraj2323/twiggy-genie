import { afterEach, describe, expect, it, vi } from "vitest";
import { ContinuousVoiceEngine, type VoiceState } from "../src/lib/continuousVoiceEngine.ts";
import { VoiceRecorder } from "../src/lib/voiceRecorder.ts";
import { VoiceSpeaker } from "../src/lib/voiceSpeech.ts";

class MockUtterance {
  text: string;
  lang = "";
  voice: SpeechSynthesisVoice | null = null;
  rate = 1;
  pitch = 1;
  onstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  onerror: ((ev: { error: string }) => void) | null = null;
  constructor(text: string) {
    this.text = text;
  }
}

function makeControllableHarness() {
  let currentAmplitude = 0; // 0 = silent (128), 0.35 = loud speech
  const trackStops: ReturnType<typeof vi.fn>[] = [];
  const audioCtxCloses: ReturnType<typeof vi.fn>[] = [];
  let getUserMediaCalls = 0;
  const activeTracks: { stopped: boolean }[] = [];

  const getUserMedia = vi.fn(async () => {
    getUserMediaCalls++;
    const state = { stopped: false };
    activeTracks.push(state);
    const stop = vi.fn(() => {
      state.stopped = true;
    });
    trackStops.push(stop);
    const track = { stop, kind: "audio" } as unknown as MediaStreamTrack;
    return { getTracks: () => [track] } as unknown as MediaStream;
  });

  const AudioContextCtor = class FakeAudioContext {
    state = "running";
    close = vi.fn(async () => {
      this.state = "closed";
    });
    constructor() {
      audioCtxCloses.push(this.close);
    }
    createMediaStreamSource = vi.fn(() => ({ connect: vi.fn() }));
    createAnalyser = vi.fn(() => ({
      fftSize: 256,
      getByteTimeDomainData: (arr: Uint8Array) => {
        const delta = Math.round(currentAmplitude * 127);
        for (let i = 0; i < arr.length; i++) {
          arr[i] = i % 2 === 0 ? 128 + delta : 128 - delta;
        }
      },
    }));
  } as unknown as typeof AudioContext;

  class FakeMR {
    static isTypeSupported = vi.fn((m: string) => m === "audio/webm;codecs=opus");
    state: RecordingState = "inactive";
    ondataavailable: ((e: BlobEvent) => void) | null = null;
    onstop: ((e: Event) => void) | null = null;
    onerror: ((e: Event) => void) | null = null;
    start = vi.fn(() => {
      this.state = "recording";
    });
    stop = vi.fn(() => {
      this.state = "inactive";
      this.ondataavailable?.({
        data: new Blob(["recorded_speech_audio_payload_123456"], { type: "audio/webm" }),
      } as BlobEvent);
      this.onstop?.(new Event("stop"));
    });
  }

  const recorder = new VoiceRecorder({
    isSecureContext: true,
    mediaDevices: { getUserMedia },
    MediaRecorderCtor: FakeMR as unknown as typeof MediaRecorder,
    AudioContextCtor,
  });

  // Controllable speechSynthesis
  const utterances: MockUtterance[] = [];
  const micActiveWhenSpeakCalled: boolean[] = [];
  const synth = {
    getVoices: vi.fn(() => [
      { name: "Rishi", lang: "en-IN", default: true, localService: true, voiceURI: "rishi" } as SpeechSynthesisVoice,
    ]),
    speak: vi.fn((u: MockUtterance) => {
      // Record whether ANY mic track or recorder is still live when TTS begins (feedback-loop check!)
      const anyTrackLive = activeTracks.some((t) => !t.stopped);
      micActiveWhenSpeakCalled.push(recorder.isRecording() || anyTrackLive);
      utterances.push(u);
      u.onstart?.();
    }),
    cancel: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as SpeechSynthesis;

  const speaker = new VoiceSpeaker({
    speechSynthesis: synth,
    UtteranceCtor: MockUtterance as unknown as typeof SpeechSynthesisUtterance,
  });

  return {
    recorder,
    speaker,
    synth,
    utterances,
    micActiveWhenSpeakCalled,
    getUserMedia,
    getUserMediaCalls: () => getUserMediaCalls,
    trackStops,
    audioCtxCloses,
    anyTrackLive: () => activeTracks.some((t) => !t.stopped),
    setAmplitude: (amp: number) => {
      currentAmplitude = amp;
    },
  };
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Continuous Conversational Voice Mode (VAD + State Machine)", () => {
  it("automatically starts listening on session activation, detects speech onset, ignores brief clicks & natural pauses, and auto-stops after 1500ms silence", async () => {
    vi.useFakeTimers();
    const h = makeControllableHarness();
    const transcribeFn = vi.fn().mockResolvedValue({
      transcript: "Show spicy paneer biryani under 300",
      english_text: "Show spicy paneer biryani under 300",
      detected_language: "en-IN",
      confidence: 0.96,
      low_confidence: false,
      confirm_intent: "none",
    });
    const submitted: string[] = [];
    let lastMeta: { origin: "voice"; requestId: string; voiceSessionId: string } | null = null;
    const onSubmitTranscript = vi.fn(async (text: string, meta: { origin: "voice"; requestId: string; voiceSessionId: string }) => {
      submitted.push(text);
      lastMeta = meta;
    });

    const states: VoiceState[] = [];
    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn,
      onSubmitTranscript,
      relistenDelayMs: 250,
    });
    engine.subscribe(() => {
      const st = engine.getSnapshot().state;
      if (states.at(-1) !== st) states.push(st);
    });

    // 1. Tap "Start Voice Assistant" once -> automatically starts listening
    await engine.startSession();
    expect(engine.getSnapshot().sessionActive).toBe(true);
    expect(engine.getSnapshot().state).toBe("listening");
    expect(h.getUserMediaCalls()).toBe(1);

    // 2. Brief 100ms noise click must NOT trigger speech onset (< 200ms minSpeechMs)
    h.setAmplitude(0.18);
    await vi.advanceTimersByTimeAsync(100);
    h.setAmplitude(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(engine.getSnapshot().state).toBe("listening");

    // 3. Steady low ambient noise must be ignored conservatively
    h.setAmplitude(0.012);
    await vi.advanceTimersByTimeAsync(600);
    expect(engine.getSnapshot().state).toBe("listening");

    // 4. Real sustained speech triggers onset -> listening -> recording
    h.setAmplitude(0.32);
    await vi.advanceTimersByTimeAsync(250);
    expect(engine.getSnapshot().state).toBe("recording");
    expect(h.recorder.hasDetectedSpeech()).toBe(true);

    // 5. Natural mid-sentence pause (800ms < 1500ms) must NOT stop recording
    h.setAmplitude(0);
    await vi.advanceTimersByTimeAsync(800);
    expect(engine.getSnapshot().state).toBe("recording");
    expect(transcribeFn).not.toHaveBeenCalled();

    // User resumes speaking -> resets silence timer
    h.setAmplitude(0.3);
    await vi.advanceTimersByTimeAsync(300);
    expect(engine.getSnapshot().state).toBe("recording");

    // 6. User stops speaking for 1500ms -> auto-stops, transcribes, and submits via /api/chat
    h.setAmplitude(0);
    await vi.advanceTimersByTimeAsync(1550);
    await flushMicrotasks();

    expect(transcribeFn).toHaveBeenCalledTimes(1);
    expect(submitted).toEqual(["Show spicy paneer biryani under 300"]);
    expect(engine.getSnapshot().state).toBe("thinking");
    // Mic is already closed while transcribing/thinking
    expect(h.anyTrackLive()).toBe(false);

    // 7. Genie replies -> speaks with ZERO mic capture active (no feedback loop!)
    engine.handleAssistantReply({
      id: 1,
      text: "Spice Kitchen has Paneer Biryani for ₹270.",
      origin: lastMeta!.origin,
      requestId: lastMeta!.requestId,
      voiceSessionId: lastMeta!.voiceSessionId,
    });
    expect(engine.getSnapshot().state).toBe("speaking");
    expect(h.utterances).toHaveLength(1);
    expect(h.micActiveWhenSpeakCalled).toEqual([false]);
    expect(h.anyTrackLive()).toBe(false);

    // 8. After Genie finishes speaking + 250ms acoustic tail guard -> automatically listens again!
    h.utterances[0].onend?.();
    expect(h.getUserMediaCalls()).toBe(1); // still waiting 250ms echo cooldown
    await vi.advanceTimersByTimeAsync(260);
    await flushMicrotasks();

    expect(engine.getSnapshot().state).toBe("listening");
    expect(h.getUserMediaCalls()).toBe(2);
    expect(states).toContain("listening");
    expect(states).toContain("recording");
    expect(states).toContain("transcribing");
    expect(states).toContain("thinking");
    expect(states).toContain("speaking");

    engine.dispose();
  });

  it("enforces maximum recording duration so recordings cannot run indefinitely", async () => {
    vi.useFakeTimers();
    const h = makeControllableHarness();
    const transcribeFn = vi.fn().mockResolvedValue({
      transcript: "Long food order request",
      english_text: "Long food order request",
      detected_language: "en-IN",
      confidence: 0.92,
      low_confidence: false,
      confirm_intent: "none",
    });
    const onSubmitTranscript = vi.fn().mockResolvedValue(undefined);

    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn,
      onSubmitTranscript,
      vadConfig: { maxDurationMs: 3000, silenceDurationMs: 1500 },
    });

    await engine.startSession();
    h.setAmplitude(0.35); // continuous non-stop talking
    await vi.advanceTimersByTimeAsync(3400);
    await flushMicrotasks();

    expect(transcribeFn).toHaveBeenCalledTimes(1);
    expect(onSubmitTranscript).toHaveBeenCalledWith(
      "Long food order request",
      expect.objectContaining({ origin: "voice" }),
    );
    engine.dispose();
  });

  it("supports Interrupt Genie during TTS and immediately resumes listening", async () => {
    vi.useFakeTimers();
    const h = makeControllableHarness();
    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn: vi.fn(),
      onSubmitTranscript: vi.fn().mockResolvedValue(undefined),
    });

    const seen: VoiceState[] = [];
    engine.subscribe(() => seen.push(engine.getSnapshot().state));

    await engine.startSession();
    // Simulate Genie replying while session is active
    h.recorder.cancel();
    engine.speakText("Here are three restaurants open right now.");
    expect(engine.getSnapshot().state).toBe("speaking");
    expect(h.micActiveWhenSpeakCalled).toEqual([false]);

    await engine.interruptGenie();
    expect(h.synth.cancel).toHaveBeenCalled();
    expect(seen).toContain("interrupted");
    expect(engine.getSnapshot().state).toBe("listening");
    expect(h.recorder.isRecording()).toBe(true);

    engine.dispose();
  });

  it("End Session cleans up recording, TTS, pending transcription, timers, and stops automatic relistening", async () => {
    vi.useFakeTimers();
    const h = makeControllableHarness();
    let capturedSignal: AbortSignal | undefined;
    const transcribeFn = vi.fn(
      (_payload, signal?: AbortSignal) =>
        new Promise<never>((_resolve, reject) => {
          capturedSignal = signal;
          signal?.addEventListener("abort", () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" })));
        }),
    );
    const onSubmitTranscript = vi.fn().mockResolvedValue(undefined);

    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn,
      onSubmitTranscript,
      relistenDelayMs: 250,
    });

    await engine.startSession();
    h.setAmplitude(0.3);
    await vi.advanceTimersByTimeAsync(250);
    h.setAmplitude(0);
    await vi.advanceTimersByTimeAsync(1550);
    await flushMicrotasks();
    expect(engine.getSnapshot().state).toBe("transcribing");

    // End Session mid-transcription
    engine.endSession();
    expect(capturedSignal?.aborted).toBe(true);
    expect(engine.getSnapshot().sessionActive).toBe(false);
    expect(engine.getSnapshot().state).toBe("idle");
    expect(h.anyTrackLive()).toBe(false);
    expect(h.synth.cancel).toHaveBeenCalled();

    // Even after timers advance, it must NEVER relisten or submit
    await vi.advanceTimersByTimeAsync(5000);
    await flushMicrotasks();
    expect(engine.getSnapshot().state).toBe("idle");
    expect(h.getUserMediaCalls()).toBe(1);
    expect(onSubmitTranscript).not.toHaveBeenCalled();
    engine.dispose();
  });

  it("holds low-confidence transcriptions in transcript_ready and never auto-submits", async () => {
    vi.useFakeTimers();
    const h = makeControllableHarness();
    const transcribeFn = vi.fn().mockResolvedValue({
      transcript: "uh biryani maybe",
      english_text: "uh biryani maybe",
      detected_language: "en-IN",
      confidence: 0.42,
      low_confidence: true,
      confirm_intent: "none",
    });
    const onSubmitTranscript = vi.fn().mockResolvedValue(undefined);

    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn,
      onSubmitTranscript,
    });

    await engine.startSession();
    h.setAmplitude(0.3);
    await vi.advanceTimersByTimeAsync(250);
    h.setAmplitude(0);
    await vi.advanceTimersByTimeAsync(1550);
    await flushMicrotasks();

    expect(engine.getSnapshot().state).toBe("transcript_ready");
    expect(engine.getSnapshot().lowConfidence).toBe(true);
    expect(onSubmitTranscript).not.toHaveBeenCalled();
    engine.dispose();
  });

  it("enforces checkout confirmation safety: never auto-submits even high-confidence 'yes' when expectingConfirmation is true", async () => {
    vi.useFakeTimers();
    const h = makeControllableHarness();
    const transcribeFn = vi.fn().mockResolvedValue({
      transcript: "yes place the order",
      english_text: "yes place the order",
      detected_language: "en-IN",
      confidence: 0.99,
      low_confidence: false,
      confirm_intent: "yes",
    });
    const onSubmitTranscript = vi.fn().mockResolvedValue(undefined);

    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn,
      onSubmitTranscript,
    });

    // Order preview is currently waiting for explicit confirmation
    engine.setExternalContext({ chatBusy: false, expectingConfirmation: true });
    await engine.startSession();
    h.setAmplitude(0.32);
    await vi.advanceTimersByTimeAsync(250);
    h.setAmplitude(0);
    await vi.advanceTimersByTimeAsync(1550);
    await flushMicrotasks();

    expect(engine.getSnapshot().state).toBe("transcript_ready");
    expect(engine.getSnapshot().confirmationHold).toBe(true);
    expect(onSubmitTranscript).not.toHaveBeenCalled();
    engine.dispose();
  });

  it("prevents duplicate submissions and supports Mute/Unmute cleanly", async () => {
    vi.useFakeTimers();
    const h = makeControllableHarness();
    let resolveSubmit!: () => void;
    const onSubmitTranscript = vi.fn(
      () =>
        new Promise<void>((r) => {
          resolveSubmit = r;
        }),
    );

    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn: vi.fn(),
      onSubmitTranscript,
    });

    await engine.startSession();
    expect(h.anyTrackLive()).toBe(true);

    // Mute releases mic tracks immediately without ending session
    await engine.toggleMute();
    expect(engine.getSnapshot().sessionActive).toBe(true);
    expect(engine.getSnapshot().muted).toBe(true);
    expect(h.anyTrackLive()).toBe(false);

    // Unmute re-opens listening cleanly
    await engine.toggleMute();
    expect(engine.getSnapshot().muted).toBe(false);
    expect(engine.getSnapshot().state).toBe("listening");

    // Concurrent duplicate submitTranscript calls only invoke onSubmitTranscript once
    const p1 = engine.submitTranscript("Order masala dosa");
    const p2 = engine.submitTranscript("Order masala dosa");
    resolveSubmit();
    await Promise.all([p1, p2]);
    expect(onSubmitTranscript).toHaveBeenCalledTimes(1);

    engine.dispose();
  });
});
