// Regression tests for Homepage default layout, Meet Genie entry,
// Homepage Talk-to-Genie automatic navigation, persistent voice session across navigation,
// and strict voice/text isolation guarantees (Part 6 checklist).
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FloatingGenieWidget, FloatingGenieWidgetView } from "../src/components/FloatingGenieWidget.tsx";
import type { VoiceController } from "../src/components/VoiceAssistantBar.tsx";
import {
  ContinuousVoiceEngine,
  type VoiceSubmissionMeta,
} from "../src/lib/continuousVoiceEngine.ts";
import { VoiceNavigationCoordinator, type AppSection } from "../src/lib/voiceNavigation.ts";
import { VoiceRecorder } from "../src/lib/voiceRecorder.ts";
import { VoiceSpeaker } from "../src/lib/voiceSpeech.ts";
import { cuisineImage, dishImage } from "../src/lib/imagery.ts";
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

function makeController(overrides: Partial<VoiceController> = {}): VoiceController {
  return {
    state: "idle",
    sessionActive: false,
    voiceSessionId: null,
    activeVoiceRequestId: null,
    muted: false,
    recordingSupport: { supported: true },
    ttsSupported: true,
    languageHint: "auto",
    setLanguageHint: vi.fn(),
    speechLang: "en-IN",
    setSpeechLang: vi.fn(),
    autoSpeak: false,
    setAutoSpeak: vi.fn(),
    silenceDurationMs: 1500,
    setSilenceDurationMs: vi.fn(),
    level: 0,
    silentHint: false,
    elapsedSec: 0,
    transcript: "",
    setTranscript: vi.fn(),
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
    voiceResolution: null,
    metrics: {
      sampleCount: 0,
      meanTotalMs: null,
      p50TotalMs: null,
      p95TotalMs: null,
      meanTranscriptionMs: null,
      meanChatMs: null,
      meanMcpToolMs: null,
      meanInterruptionMs: null,
      lastTurn: null,
    },
    inactivityTimeoutMs: 20_000,
    inactivityRemainingSec: null,
    inactivityNotice: null,
    startSession: vi.fn().mockResolvedValue(undefined),
    endSession: vi.fn(),
    toggleMute: vi.fn().mockResolvedValue(undefined),
    interruptGenie: vi.fn().mockResolvedValue(undefined),
    resumeListening: vi.fn().mockResolvedValue(undefined),
    startRecording: vi.fn().mockResolvedValue(undefined),
    stopRecording: vi.fn().mockResolvedValue(undefined),
    cancelVoice: vi.fn(),
    stopSpeaking: vi.fn(),
    speakText: vi.fn(),
    submitTranscript: vi.fn().mockResolvedValue(undefined),
    useEnglishInterpretation: vi.fn(),
    recordToolDuration: vi.fn(),
    ...overrides,
  };
}

function findElements(
  node: unknown,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>>[] {
  const out: ReactElement<Record<string, unknown>>[] = [];
  const walk = (n: unknown) => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) {
      for (const child of n) walk(child);
      return;
    }
    const el = n as ReactElement<Record<string, unknown>>;
    if ("type" in el && "props" in el) {
      if (predicate(el)) out.push(el);
      walk(el.props?.children);
    }
  };
  walk(node);
  return out;
}

function makeHarness(opts: { denyPermission?: boolean } = {}) {
  let amplitude = 0;
  let gumCalls = 0;
  let liveStreamCount = 0;
  let maxConcurrentStreams = 0;
  const utterances: MockUtterance[] = [];

  const getUserMedia = vi.fn(async () => {
    gumCalls++;
    if (opts.denyPermission) {
      throw Object.assign(new Error("Permission denied"), { name: "NotAllowedError" });
    }
    liveStreamCount++;
    maxConcurrentStreams = Math.max(maxConcurrentStreams, liveStreamCount);
    let stopped = false;
    const track = {
      kind: "audio",
      stop: vi.fn(() => {
        if (!stopped) {
          stopped = true;
          liveStreamCount = Math.max(0, liveStreamCount - 1);
        }
      }),
      onended: null,
    } as unknown as MediaStreamTrack;
    return { getTracks: () => [track] } as unknown as MediaStream;
  });

  const AudioContextCtor = class FakeAudioContext {
    state = "running";
    close = vi.fn(async () => {
      this.state = "closed";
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
      this.ondataavailable?.({ data: new Blob(["homepage_voice_audio_payload_123456"], { type: "audio/webm" }) } as BlobEvent);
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
    gumCalls: () => gumCalls,
    maxConcurrentStreams: () => maxConcurrentStreams,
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
    confidence: 0.95,
    low_confidence: false,
    confirm_intent: "none",
    language: {
      detected_language: "en-IN",
      script: "latin",
      code_switched: false,
      reliable: true,
      provider_confidence: 0.95,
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

async function flush(n = 8) {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Homepage Floating Genie Widget & Realistic Imagery", () => {
  it("maps every cuisine and dish to optimized local photographic assets", () => {
    expect(cuisineImage("Biryani")).toBe("/images/biryani.jpg");
    expect(cuisineImage("South Indian")).toBe("/images/south_indian.jpg");
    expect(cuisineImage("North Indian")).toBe("/images/north_indian.jpg");
    expect(cuisineImage("Chinese")).toBe("/images/chinese.jpg");
    expect(cuisineImage("Street Food")).toBe("/images/street_food.jpg");
    expect(cuisineImage("Seafood")).toBe("/images/seafood.jpg");
    expect(cuisineImage("Healthy")).toBe("/images/healthy.jpg");
    expect(cuisineImage("Desserts")).toBe("/images/desserts.jpg");
    expect(dishImage("Gulab Jamun")).toBe("/images/dishes/gulab-jamun.jpg");
    expect(dishImage("Masala Dosa (Regular)")).toBe("/images/dishes/masala-dosa.jpg");
  });

  it("renders Floating Genie mini-chat with Open full Genie and microphone voice trigger and wires both cleanly", () => {
    const onOpenFullGenie = vi.fn();
    const startSession = vi.fn().mockResolvedValue(undefined);
    const sampleProfile: Profile = {
      user_id: "usr-home-test",
      email: "home@twiggy.test",
      name: "Home Tester",
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
      address: { label: "Home", line: "Indiranagar", lat: 12.97, lng: 77.64 },
    };
    const tree = FloatingGenieWidgetView({
      profile: sampleProfile,
      turns: [],
      voice: makeController({ startSession }),
      chatBusy: false,
      addingDishId: null,
      addedDishId: null,
      onSendMessage: vi.fn(),
      onOpenFullGenie,
      onViewMenu: vi.fn(),
      onAddDish: vi.fn(),
      open: true,
      draft: "",
      onDraftChange: vi.fn(),
      onSubmitDraft: vi.fn(),
      onToggleOpen: vi.fn(),
      onClose: vi.fn(),
    });
    const html = renderToStaticMarkup(tree);
    expect(html).toContain("Genie");
    expect(html).toContain("Ask Genie anything...");
    expect(html).toContain("Online");

    const [fullBtn] = findElements(tree, (el) => el.type === "button" && el.props["aria-label"] === "Open full Genie");
    (fullBtn.props.onClick as () => void)();
    expect(onOpenFullGenie).toHaveBeenCalledTimes(1);

    const [talkBtn] = findElements(tree, (el) => el.type === "button" && el.props["aria-label"] === "Talk to Genie");
    (talkBtn.props.onClick as () => void)();
    expect(startSession).toHaveBeenCalledTimes(1);
    expect(html).toContain('aria-label="Dictate message"');
  });

  it("shows microphone permission error cleanly inside mini-chat while keeping text composer usable", () => {
    const sampleProfile: Profile = {
      user_id: "usr-home-test",
      email: "home@twiggy.test",
      name: "Home Tester",
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
      address: { label: "Home", line: "Indiranagar", lat: 12.97, lng: 77.64 },
    };
    const html = renderToStaticMarkup(
      <FloatingGenieWidget
        profile={sampleProfile}
        turns={[]}
        voice={makeController({
          state: "error",
          error: "Microphone permission was denied.",
        })}
        chatBusy={false}
        addingDishId={null}
        addedDishId={null}
        onSendMessage={vi.fn()}
        onOpenFullGenie={vi.fn()}
        onViewMenu={vi.fn()}
        onAddDish={vi.fn()}
        defaultOpen
      />,
    );
    expect(html).toContain("Microphone permission was denied.");
    expect(html).toContain("Ask Genie anything...");
  });
});

describe("Homepage Voice Entry, One-Time Auto-Navigation & Persistent Session", () => {
  it("stays on homepage while listening/recording, navigates ONCE after valid first transcript, preserves conversation_id/voiceSessionId, speaks reply, and continues listening without re-navigating", async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    let currentSection: AppSection = "explore";
    let navigationCount = 0;
    const conversationId = "conv-persisted-001";
    const nav = new VoiceNavigationCoordinator();
    const submittedTurns: { conv: string; text: string; meta: VoiceSubmissionMeta }[] = [];

    const transcribeFn = vi
      .fn()
      .mockResolvedValueOnce(readyTranscribe("Find me some good vegetarian restaurants nearby"))
      .mockResolvedValueOnce(readyTranscribe("I want something high in protein under 300 rupees"));

    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn,
      relistenDelayMs: 200,
      onSubmitTranscript: async (text, meta) => {
        if (nav.shouldAutoNavigateToGenie(currentSection, meta)) {
          currentSection = "genie";
          navigationCount++;
        }
        submittedTurns.push({ conv: conversationId, text, meta });
      },
    });

    // 1. User taps "Talk to Genie" on homepage ("explore")
    await engine.startSession();
    const sessionId = engine.getSnapshot().voiceSessionId;
    expect(sessionId).toBeTruthy();
    expect(currentSection).toBe("explore"); // Must NOT navigate before transcription!
    expect(navigationCount).toBe(0);

    // 2. User speaks first utterance
    h.setAmp(0.32);
    await vi.advanceTimersByTimeAsync(250);
    expect(engine.getSnapshot().state).toBe("recording");
    expect(currentSection).toBe("explore"); // Still on homepage while recording!

    // 3. VAD detects end of utterance -> transcribes -> auto-navigates ONCE to Genie
    h.setAmp(0);
    await vi.advanceTimersByTimeAsync(1600);
    await flush();

    expect(currentSection).toBe("genie");
    expect(navigationCount).toBe(1);
    expect(submittedTurns).toHaveLength(1);
    expect(submittedTurns[0].text).toBe("Find me some good vegetarian restaurants nearby");
    expect(submittedTurns[0].conv).toBe(conversationId);
    expect(submittedTurns[0].meta.voiceSessionId).toBe(sessionId);
    expect(engine.getSnapshot().voiceSessionId).toBe(sessionId); // Same persistent session!
    expect(h.maxConcurrentStreams()).toBe(1); // No duplicate microphone streams!

    // 4. Genie responds on Genie page -> spoken via TTS -> continuous listening resumes
    engine.handleAssistantReply({
      id: 1,
      text: "Chaat Hub 1 and Sweet Corner 85 are open nearby.",
      origin: "voice",
      requestId: submittedTurns[0].meta.requestId,
      voiceSessionId: submittedTurns[0].meta.voiceSessionId,
    });
    expect(h.synth.speak).toHaveBeenCalledTimes(1);
    h.utterances[0].onend?.();
    await vi.advanceTimersByTimeAsync(220);
    await flush();
    expect(engine.getSnapshot().state).toBe("listening");

    // 5. Subsequent utterance (even if user temporarily browsed Explore) must NOT re-trigger navigation
    currentSection = "explore";
    h.setAmp(0.3);
    await vi.advanceTimersByTimeAsync(250);
    h.setAmp(0);
    await vi.advanceTimersByTimeAsync(1600);
    await flush();

    expect(submittedTurns).toHaveLength(2);
    expect(submittedTurns[1].text).toBe("I want something high in protein under 300 rupees");
    expect(submittedTurns[1].conv).toBe(conversationId);
    expect(submittedTurns[1].meta.voiceSessionId).toBe(sessionId);
    expect(navigationCount).toBe(1); // Still navigated ONLY ONCE!
    expect(h.maxConcurrentStreams()).toBe(1);

    engine.dispose();
  });

  it("does NOT navigate or auto-submit on low-confidence transcription from homepage", async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    let currentSection: AppSection = "explore";
    const nav = new VoiceNavigationCoordinator();
    const onSubmit = vi.fn(async (_text: string, meta: VoiceSubmissionMeta) => {
      if (nav.shouldAutoNavigateToGenie(currentSection, meta)) currentSection = "genie";
    });

    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn: vi.fn().mockResolvedValueOnce({
        transcript: "uh maybe",
        english_text: "uh maybe",
        detected_language: "en-IN",
        confidence: 0.38,
        low_confidence: true,
        confirm_intent: "none",
      }),
      onSubmitTranscript: onSubmit,
    });

    await engine.startSession();
    h.setAmp(0.32);
    await vi.advanceTimersByTimeAsync(250);
    h.setAmp(0);
    await vi.advanceTimersByTimeAsync(1600);
    await flush();

    expect(currentSection).toBe("explore"); // Remains on homepage!
    expect(engine.getSnapshot().state).toBe("transcript_ready");
    expect(onSubmit).not.toHaveBeenCalled();
    engine.dispose();
  });

  it("prevents stale navigation and submission if user presses End Voice Session during homepage transcription", async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    let currentSection: AppSection = "explore";
    const nav = new VoiceNavigationCoordinator();
    const onSubmit = vi.fn(async (_text: string, meta: VoiceSubmissionMeta) => {
      if (nav.shouldAutoNavigateToGenie(currentSection, meta)) currentSection = "genie";
    });

    let resolveLate!: (v: VoiceTranscribeResult) => void;
    const transcribeFn = vi.fn(
      (_body, signal?: AbortSignal) =>
        new Promise<VoiceTranscribeResult>((resolve, reject) => {
          resolveLate = resolve;
          signal?.addEventListener("abort", () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" })));
        }),
    );

    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn,
      onSubmitTranscript: onSubmit,
    });

    await engine.startSession();
    h.setAmp(0.32);
    await vi.advanceTimersByTimeAsync(250);
    h.setAmp(0);
    await vi.advanceTimersByTimeAsync(1600);
    await flush();
    expect(engine.getSnapshot().state).toBe("transcribing");

    // End session mid-transcription
    engine.endSession();
    resolveLate(readyTranscribe("Find biryani"));
    await flush();

    expect(currentSection).toBe("explore");
    expect(onSubmit).not.toHaveBeenCalled();
    expect(h.synth.speak).not.toHaveBeenCalled();
    engine.dispose();
  });

  it("handles microphone permission denial cleanly on homepage without navigating", async () => {
    const h = makeHarness({ denyPermission: true });
    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      onSubmitTranscript: vi.fn(async () => {}),
    });

    await engine.startSession();
    expect(engine.getSnapshot().state).toBe("error");
    expect(engine.getSnapshot().sessionActive).toBe(false);
    expect(engine.getSnapshot().error).toMatch(/permission was denied/i);
    engine.dispose();
  });
});
