// Deterministic 20-point regression suite for Automatic Voice Session Termination After Inactivity.
// Uses fake timers exclusively (zero real 20-second waits).
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FloatingGenieWidgetView } from "../src/components/FloatingGenieWidget.tsx";
import { VoiceAssistantBar, type VoiceController } from "../src/components/VoiceAssistantBar.tsx";
import {
  ContinuousVoiceEngine,
  DEFAULT_VOICE_INACTIVITY_TIMEOUT_MS,
  VOICE_INACTIVITY_ENDED_MESSAGE,
  type VoiceSubmissionMeta,
} from "../src/lib/continuousVoiceEngine.ts";
import { VoiceRecorder } from "../src/lib/voiceRecorder.ts";
import { VoiceSpeaker } from "../src/lib/voiceSpeech.ts";
import type { Profile, VoiceTranscribeResult } from "../src/api.ts";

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

const SAMPLE_PROFILE: Profile = {
  user_id: "usr-timeout-test",
  email: "timeout@twiggy.test",
  name: "Timeout Tester",
  city: "Bengaluru",
  diet: "veg",
  allergens: [],
  address: { label: "Home", line: "Indiranagar", lat: 12.97, lng: 77.64 },
};

function makeHarness() {
  let amplitude = 0;
  let liveStreams = 0;
  let totalTrackStops = 0;
  let totalAudioCtxCloses = 0;
  let openAudioContexts = 0;
  const utterances: MockUtterance[] = [];

  const getUserMedia = vi.fn(async () => {
    liveStreams++;
    let stopped = false;
    const track = {
      kind: "audio",
      stop: vi.fn(() => {
        if (!stopped) {
          stopped = true;
          liveStreams = Math.max(0, liveStreams - 1);
          totalTrackStops++;
        }
      }),
      onended: null,
    } as unknown as MediaStreamTrack;
    return { getTracks: () => [track] } as unknown as MediaStream;
  });

  const AudioContextCtor = class FakeAudioContext {
    state = "running";
    constructor() {
      openAudioContexts++;
    }
    close = vi.fn(async () => {
      if (this.state !== "closed") {
        this.state = "closed";
        openAudioContexts = Math.max(0, openAudioContexts - 1);
        totalAudioCtxCloses++;
      }
    });
    createMediaStreamSource = vi.fn(() => ({ connect: vi.fn() }));
    createAnalyser = vi.fn(() => ({
      fftSize: 256,
      getByteTimeDomainData: (arr: Uint8Array) => {
        const delta = Math.round(amplitude * 127);
        for (let i = 0; i < arr.length; i++) arr[i] = i % 2 === 0 ? 128 + delta : 128 - delta;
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
      this.ondataavailable?.({ data: new Blob(["voice_inactivity_audio_1234567890"], { type: "audio/webm" }) } as BlobEvent);
      this.onstop?.(new Event("stop"));
    });
  }

  const recorder = new VoiceRecorder({
    isSecureContext: true,
    mediaDevices: { getUserMedia },
    MediaRecorderCtor: FakeMR as unknown as typeof MediaRecorder,
    AudioContextCtor,
  });

  const synth = {
    getVoices: vi.fn(() => [
      { name: "Rishi", lang: "en-IN", default: true, localService: true, voiceURI: "rishi" } as SpeechSynthesisVoice,
    ]),
    speak: vi.fn((u: MockUtterance) => {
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
    getUserMedia,
    liveStreams: () => liveStreams,
    totalTrackStops: () => totalTrackStops,
    openAudioContexts: () => openAudioContexts,
    totalAudioCtxCloses: () => totalAudioCtxCloses,
    setAmp: (a: number) => {
      amplitude = a;
    },
  };
}

function readyTranscribe(transcript: string): VoiceTranscribeResult {
  return {
    transcript,
    english_text: transcript,
    detected_language: "en-IN",
    confidence: 0.96,
    low_confidence: false,
    confirm_intent: "none",
    language: {
      detected_language: "en-IN",
      script: "latin",
      code_switched: false,
      reliable: true,
      provider_confidence: 0.96,
      note: null,
    },
    validation: {
      status: "ready",
      reasons: [],
      clarification_prompt: null,
      matched_dishes: [],
      matched_restaurants: [],
      ambiguous_quantity: false,
      incomplete_utterance: false,
      requires_explicit_confirmation: false,
    },
  };
}

function toMockController(engine: ContinuousVoiceEngine): VoiceController {
  const snap = engine.getSnapshot();
  return {
    ...snap,
    setLanguageHint: vi.fn(),
    setSpeechLang: vi.fn(),
    setAutoSpeak: vi.fn(),
    setSilenceDurationMs: vi.fn(),
    setTranscript: vi.fn(),
    startSession: vi.fn(() => engine.startSession()),
    endSession: vi.fn(() => engine.endSession()),
    toggleMute: vi.fn(() => engine.toggleMute()),
    interruptGenie: vi.fn(() => engine.interruptGenie()),
    resumeListening: vi.fn(() => engine.resumeListening()),
    startRecording: vi.fn(() => engine.startRecording()),
    stopRecording: vi.fn(() => engine.stopRecording()),
    cancelVoice: vi.fn(() => engine.cancelVoice()),
    stopSpeaking: vi.fn(() => engine.stopSpeaking()),
    speakText: vi.fn((t: string) => engine.speakText(t)),
    submitTranscript: vi.fn((o?: string) => engine.submitTranscript(o)),
    useEnglishInterpretation: vi.fn(() => engine.useEnglishInterpretation()),
    recordToolDuration: vi.fn((ms: number) => engine.recordToolDuration(ms)),
  };
}

async function flush(n = 8) {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Automatic Voice Session Termination After Inactivity (20s Default)", () => {
  it("starts normally with 20s default timeout, runs NO timeout during speaking/transcribing/thinking/TTS, counts down 20s after TTS, and cleanly tears down tracks & AudioContext (Items 1–7, 12–16)", async () => {
    vi.useFakeTimers();
    expect(DEFAULT_VOICE_INACTIVITY_TIMEOUT_MS).toBe(20_000);

    const h = makeHarness();
    const submitted: { text: string; meta: VoiceSubmissionMeta }[] = [];
    const states: string[] = [];

    let resolveTranscribe!: (v: VoiceTranscribeResult) => void;
    const transcribeFn = vi.fn(
      () =>
        new Promise<VoiceTranscribeResult>((resolve) => {
          resolveTranscribe = resolve;
        }),
    );

    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn,
      relistenDelayMs: 200,
      vadConfig: { maxDurationMs: 60_000 },
      onSubmitTranscript: async (text, meta) => {
        submitted.push({ text, meta });
      },
    });
    engine.subscribe(() => states.push(engine.getSnapshot().state));

    // 1. Voice session starts normally — no inactivity countdown yet before Genie's first reply
    await engine.startSession();
    expect(engine.getSnapshot().sessionActive).toBe(true);
    expect(engine.getSnapshot().state).toBe("listening");
    expect(engine.getSnapshot().inactivityTimeoutMs).toBe(20_000);
    expect(engine.getSnapshot().inactivityRemainingSec).toBeNull();

    // 2. User speaks continuously for > 22s -> NO inactivity timer fires while speaking!
    h.setAmp(0.32);
    await vi.advanceTimersByTimeAsync(22_000);
    expect(engine.getSnapshot().state).toBe("recording");
    expect(engine.getSnapshot().sessionActive).toBe(true);
    expect(engine.getSnapshot().inactivityRemainingSec).toBeNull();

    // Silence ends long utterance (adaptive VAD extends silence up to 2200ms) -> enters transcribing
    h.setAmp(0);
    await vi.advanceTimersByTimeAsync(2500);
    await flush();
    expect(engine.getSnapshot().state).toBe("transcribing");

    // 3. Transcription runs for 10s -> NO inactivity timeout during transcription!
    await vi.advanceTimersByTimeAsync(10_000);
    expect(engine.getSnapshot().state).toBe("transcribing");
    expect(engine.getSnapshot().sessionActive).toBe(true);
    expect(engine.getSnapshot().inactivityRemainingSec).toBeNull();

    resolveTranscribe(readyTranscribe("Find vegetarian restaurants in Bengaluru"));
    await flush();
    expect(submitted).toHaveLength(1);
    expect(engine.getSnapshot().state).toBe("thinking");

    // 4. Genie thinks / processes tools for 25s -> NO inactivity timeout while thinking!
    engine.setExternalContext({ chatBusy: true, expectingConfirmation: false, activeToolsBusy: true });
    await vi.advanceTimersByTimeAsync(25_000);
    expect(engine.getSnapshot().state).toBe("processing_tools");
    expect(engine.getSnapshot().sessionActive).toBe(true);
    expect(engine.getSnapshot().inactivityRemainingSec).toBeNull();

    // 5. Genie speaks for 25s -> NO inactivity timeout while speaking!
    engine.setExternalContext({ chatBusy: false, expectingConfirmation: false, activeToolsBusy: false });
    engine.handleAssistantReply({
      id: 1,
      text: "Chaat Hub 1 and Sweet Corner 85 are open nearby.",
      origin: "voice",
      requestId: submitted[0].meta.requestId,
      voiceSessionId: submitted[0].meta.voiceSessionId,
    });
    expect(engine.getSnapshot().state).toBe("speaking");
    await vi.advanceTimersByTimeAsync(25_000);
    expect(engine.getSnapshot().state).toBe("speaking");
    expect(engine.getSnapshot().sessionActive).toBe(true);
    expect(engine.getSnapshot().inactivityRemainingSec).toBeNull();

    // 6. TTS finishes -> resumes listening -> starts 20s inactivity countdown!
    const finishedUtterance = h.utterances[0];
    finishedUtterance.onend?.();
    await vi.advanceTimersByTimeAsync(200);
    await flush();

    expect(engine.getSnapshot().state).toBe("listening");
    expect(engine.getSnapshot().inactivityRemainingSec).toBe(20);
    expect(h.liveStreams()).toBe(1);
    expect(h.openAudioContexts()).toBe(1);

    // Countdown ticks cleanly: 20 -> 15 -> 10 -> 5
    await vi.advanceTimersByTimeAsync(5_000);
    expect(engine.getSnapshot().inactivityRemainingSec).toBe(15);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(engine.getSnapshot().inactivityRemainingSec).toBe(10);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(engine.getSnapshot().inactivityRemainingSec).toBe(5);

    // 7, 12, 13, 14, 16. Remaining 5s expire -> automatic teardown via endSession!
    await vi.advanceTimersByTimeAsync(5_000);
    await flush();

    expect(states).toContain("ended");
    expect(engine.getSnapshot().sessionActive).toBe(false);
    expect(engine.getSnapshot().state).toBe("idle");
    expect(engine.getSnapshot().voiceSessionId).toBeNull();
    expect(engine.getSnapshot().activeVoiceRequestId).toBeNull();
    expect(engine.getSnapshot().inactivityRemainingSec).toBeNull();
    expect(engine.getSnapshot().inactivityNotice).toBe(VOICE_INACTIVITY_ENDED_MESSAGE);
    expect(h.liveStreams()).toBe(0); // Mic tracks stopped!
    expect(h.totalTrackStops()).toBeGreaterThanOrEqual(2);
    expect(h.openAudioContexts()).toBe(0); // AudioContext closed!
    expect(h.totalAudioCtxCloses()).toBeGreaterThanOrEqual(2);
    expect(transcribeFn).toHaveBeenCalledTimes(1); // No empty audio submitted!
    expect(submitted).toHaveLength(1); // No empty transcript submitted!

    // 14 & 15. Advance 60s and fire stale callbacks -> session stays dead and mic stays closed!
    const gumBefore = h.getUserMedia.mock.calls.length;
    finishedUtterance.onend?.();
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();

    expect(engine.getSnapshot().sessionActive).toBe(false);
    expect(engine.getSnapshot().state).toBe("idle");
    expect(h.getUserMedia.mock.calls.length).toBe(gumBefore);
    expect(h.liveStreams()).toBe(0);

    // 18. Stale/late reply after automatic termination is rejected by canSpeakReply()
    expect(
      engine.canSpeakReply({
        id: 99,
        text: "Late stale reply",
        origin: "voice",
        requestId: submitted[0].meta.requestId,
        voiceSessionId: submitted[0].meta.voiceSessionId,
      }),
    ).toBe(false);

    engine.dispose();
  });

  it("cancels countdown on valid new speech before timeout, starts a fresh 20s countdown after next Genie response, and ignores ambient background noise (Items 8, 9, 10)", async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    const submitted: { text: string; meta: VoiceSubmissionMeta }[] = [];

    const transcribeFn = vi
      .fn()
      .mockResolvedValueOnce(readyTranscribe("Show south indian restaurants"))
      .mockResolvedValueOnce(readyTranscribe("Add masala dosa"));

    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn,
      relistenDelayMs: 200,
      onSubmitTranscript: async (text, meta) => {
        submitted.push({ text, meta });
      },
    });

    await engine.startSession();
    // Turn 1
    h.setAmp(0.32);
    await vi.advanceTimersByTimeAsync(250);
    h.setAmp(0);
    await vi.advanceTimersByTimeAsync(1600);
    await flush();

    engine.handleAssistantReply({
      id: 1,
      text: "Chaat Hub 1 is open.",
      origin: "voice",
      requestId: submitted[0].meta.requestId,
      voiceSessionId: submitted[0].meta.voiceSessionId,
    });
    h.utterances[0].onend?.();
    await vi.advanceTimersByTimeAsync(200);
    await flush();
    expect(engine.getSnapshot().inactivityRemainingSec).toBe(20);

    // Wait 12 seconds -> countdown at 8s -> user speaks valid Turn 2 -> cancels countdown!
    await vi.advanceTimersByTimeAsync(12_000);
    expect(engine.getSnapshot().inactivityRemainingSec).toBe(8);

    h.setAmp(0.34);
    await vi.advanceTimersByTimeAsync(250);
    expect(engine.getSnapshot().state).toBe("recording");
    expect(engine.getSnapshot().inactivityRemainingSec).toBeNull(); // Cancelled immediately!

    h.setAmp(0);
    await vi.advanceTimersByTimeAsync(1600);
    await flush();
    expect(submitted).toHaveLength(2);

    // 9. Turn 2 reply finishes -> starts a FRESH 20-second countdown!
    engine.handleAssistantReply({
      id: 2,
      text: "Added Masala Dosa to your cart.",
      origin: "voice",
      requestId: submitted[1].meta.requestId,
      voiceSessionId: submitted[1].meta.voiceSessionId,
    });
    h.utterances[1].onend?.();
    await vi.advanceTimersByTimeAsync(200);
    await flush();
    expect(engine.getSnapshot().state).toBe("listening");
    expect(engine.getSnapshot().inactivityRemainingSec).toBe(20);

    // 10. Low-level ambient noise + brief <140ms click does NOT reset or cancel the 20s timer!
    h.setAmp(0.014); // below speech threshold (0.04)
    await vi.advanceTimersByTimeAsync(10_000);
    expect(engine.getSnapshot().state).toBe("listening");
    expect(engine.getSnapshot().inactivityRemainingSec).toBe(10);

    // Brief 60ms ambient click (below 140ms minSpeechMs) -> still does NOT reset timer!
    h.setAmp(0.12);
    await vi.advanceTimersByTimeAsync(60);
    h.setAmp(0.012);
    await vi.advanceTimersByTimeAsync(9_940);
    await flush();

    // Total 20s elapsed -> automatically terminates despite ambient noise!
    expect(engine.getSnapshot().sessionActive).toBe(false);
    expect(engine.getSnapshot().inactivityNotice).toBe(VOICE_INACTIVITY_ENDED_MESSAGE);
    expect(h.liveStreams()).toBe(0);
    expect(submitted).toHaveLength(2);
    engine.dispose();
  });

  it("preserves manual End Session, keeps text-originated messages unaffected, and syncs countdown & notice consistently across full Genie page and floating widget (Items 11, 17, 19, 20)", async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    const submitted: { text: string; meta: VoiceSubmissionMeta }[] = [];

    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn: vi.fn().mockResolvedValueOnce(readyTranscribe("Show open restaurants")),
      relistenDelayMs: 200,
      onSubmitTranscript: async (text, meta) => {
        submitted.push({ text, meta });
      },
    });

    // 17. Text-originated reply while idle never starts inactivity timer or TTS
    engine.handleAssistantReply({
      id: 100,
      text: "Here are open restaurants.",
      origin: "text",
      requestId: "txt-100",
      voiceSessionId: null,
    });
    expect(engine.getSnapshot().sessionActive).toBe(false);
    expect(engine.getSnapshot().inactivityRemainingSec).toBeNull();
    expect(h.synth.speak).not.toHaveBeenCalled();

    // Start session & finish 1 voice turn -> countdown active (20s)
    await engine.startSession();
    h.setAmp(0.32);
    await vi.advanceTimersByTimeAsync(250);
    h.setAmp(0);
    await vi.advanceTimersByTimeAsync(1600);
    await flush();

    // Verify countdown is HIDDEN during thinking & speaking in both UI components
    const thinkingCtrl = toMockController(engine);
    const barThinking = renderToStaticMarkup(<VoiceAssistantBar voice={thinkingCtrl} />);
    expect(barThinking).not.toContain("until automatic stop");

    engine.handleAssistantReply({
      id: 1,
      text: "Chaat Hub 1 is open.",
      origin: "voice",
      requestId: submitted[0].meta.requestId,
      voiceSessionId: submitted[0].meta.voiceSessionId,
    });
    const barSpeaking = renderToStaticMarkup(<VoiceAssistantBar voice={toMockController(engine)} />);
    expect(barSpeaking).not.toContain("until automatic stop");

    // Finish TTS -> enters post-response listening with 20s countdown
    h.utterances[0].onend?.();
    await vi.advanceTimersByTimeAsync(200);
    await flush();

    // 20. Full Genie page (VoiceAssistantBar) & Floating Genie widget render identical countdown
    const liveCtrl = toMockController(engine);
    const barListening = renderToStaticMarkup(<VoiceAssistantBar voice={liveCtrl} />);
    expect(barListening).toContain("Listening · 20s");
    expect(barListening).toContain("Listening · 20s until automatic stop");

    const widgetOpen = renderToStaticMarkup(
      <FloatingGenieWidgetView
        profile={SAMPLE_PROFILE}
        turns={[]}
        voice={liveCtrl}
        chatBusy={false}
        addingDishId={null}
        addedDishId={null}
        onSendMessage={vi.fn()}
        onOpenFullGenie={vi.fn()}
        onViewMenu={vi.fn()}
        onAddDish={vi.fn()}
        open={true}
        draft=""
        onDraftChange={vi.fn()}
        onSubmitDraft={vi.fn()}
        onToggleOpen={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(widgetOpen).toContain("Listening · 20s");
    expect(widgetOpen).toContain("Listening · 20s until automatic stop");

    // 19. Minimized floating widget shows countdown & still terminates cleanly at 20s
    await vi.advanceTimersByTimeAsync(5_000);
    const minimizedCtrl = toMockController(engine);
    const widgetMin = renderToStaticMarkup(
      <FloatingGenieWidgetView
        profile={SAMPLE_PROFILE}
        turns={[]}
        voice={minimizedCtrl}
        chatBusy={false}
        addingDishId={null}
        addedDishId={null}
        onSendMessage={vi.fn()}
        onOpenFullGenie={vi.fn()}
        onViewMenu={vi.fn()}
        onAddDish={vi.fn()}
        open={false}
        draft=""
        onDraftChange={vi.fn()}
        onSubmitDraft={vi.fn()}
        onToggleOpen={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(widgetMin).toContain("Genie · Listening · 15s");

    // Let remaining 15s expire while minimized -> releases mic and shows consistent notice in BOTH UIs
    await vi.advanceTimersByTimeAsync(15_000);
    await flush();
    expect(h.liveStreams()).toBe(0);

    const endedCtrl = toMockController(engine);
    const barEnded = renderToStaticMarkup(<VoiceAssistantBar voice={endedCtrl} />);
    expect(barEnded).toContain(VOICE_INACTIVITY_ENDED_MESSAGE);
    expect(barEnded).toContain("Start Voice Assistant");

    const widgetEnded = renderToStaticMarkup(
      <FloatingGenieWidgetView
        profile={SAMPLE_PROFILE}
        turns={[]}
        voice={endedCtrl}
        chatBusy={false}
        addingDishId={null}
        addedDishId={null}
        onSendMessage={vi.fn()}
        onOpenFullGenie={vi.fn()}
        onViewMenu={vi.fn()}
        onAddDish={vi.fn()}
        open={true}
        draft=""
        onDraftChange={vi.fn()}
        onSubmitDraft={vi.fn()}
        onToggleOpen={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(widgetEnded).toContain(VOICE_INACTIVITY_ENDED_MESSAGE);
    expect(widgetEnded).toContain('aria-label="Talk to Genie"');
    expect(widgetEnded).toContain('aria-label="Dictate message"');
    expect(widgetEnded).not.toContain("floating-genie-launcher live");

    // 11. Manual End Session clears inactivity notice and stops immediately
    await engine.startSession();
    expect(engine.getSnapshot().inactivityNotice).toBeNull();
    engine.endSession();
    expect(engine.getSnapshot().sessionActive).toBe(false);
    expect(engine.getSnapshot().inactivityNotice).toBeNull();
    expect(h.liveStreams()).toBe(0);

    engine.dispose();
  });
});
