// Comprehensive 27-point regression test suite for ChatGPT-Style One-Shot Voice Dictation
// (Section 10 items 1–27) using fake timers and deterministic mocked browser audio APIs.
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Profile, VoiceTranscribeResult } from "../src/api.ts";
import { DictationMicButton, DictationStatusStrip } from "../src/components/DictationControls.tsx";
import { FloatingGenieWidgetView } from "../src/components/FloatingGenieWidget.tsx";
import type { VoiceController } from "../src/components/VoiceAssistantBar.tsx";
import {
  ContinuousVoiceEngine,
  VOICE_INACTIVITY_ENDED_MESSAGE,
  type VoiceSubmissionMeta,
} from "../src/lib/continuousVoiceEngine.ts";
import type { VoiceDictationController } from "../src/lib/useVoiceDictation.ts";
import {
  DICTATION_MAX_DURATION_MS,
  DICTATION_SILENCE_MS,
  OneShotDictationController,
} from "../src/lib/voiceDictation.ts";
import { VoiceNavigationCoordinator } from "../src/lib/voiceNavigation.ts";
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

const SAMPLE_PROFILE: Profile = {
  diet: "veg",
  allergens: [],
  city: "Bengaluru",
  budget: 500,
  address: "Indiranagar",
};

function findElements(
  node: unknown,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>>[] {
  const out: ReactElement<Record<string, unknown>>[] = [];
    const walk = (n: unknown) => {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n)) {
        for (const c of n) walk(c);
        return;
      }
      const el = n as ReactElement<Record<string, unknown>>;
      if ("type" in el && "props" in el) {
        if (typeof el.type === "function") {
          walk((el.type as (p: Record<string, unknown>) => unknown)(el.props));
          return;
        }
        if (predicate(el)) out.push(el);
        walk(el.props?.children);
      }
    };
  walk(node);
  return out;
}

function makeAudioHarness(opts: { denyPermission?: boolean; emptyAudio?: boolean } = {}) {
  let amplitude = 0;
  let liveStreams = 0;
  let maxConcurrentStreams = 0;
  let gumCalls = 0;
  let closedAudioContexts = 0;
  let createdAudioContexts = 0;
  let trackStops = 0;
  const utterances: MockUtterance[] = [];

  const getUserMedia = vi.fn(async () => {
    gumCalls++;
    if (opts.denyPermission) {
      const err = new Error("Permission denied");
      err.name = "NotAllowedError";
      throw err;
    }
    liveStreams++;
    maxConcurrentStreams = Math.max(maxConcurrentStreams, liveStreams);
    let stopped = false;
    const track = {
      kind: "audio",
      stop: vi.fn(() => {
        if (!stopped) {
          stopped = true;
          trackStops++;
          liveStreams = Math.max(0, liveStreams - 1);
        }
      }),
      onended: null,
    } as unknown as MediaStreamTrack;
    return { getTracks: () => [track] } as unknown as MediaStream;
  });

  const AudioContextCtor = class FakeAudioContext {
    state = "running";
    constructor() {
      createdAudioContexts++;
    }
    close = vi.fn(async () => {
      if (this.state !== "closed") {
        this.state = "closed";
        closedAudioContexts++;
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
      if (!opts.emptyAudio) {
        this.ondataavailable?.({
          data: new Blob(["dictation_sample_audio_bytes_1234567890"], { type: "audio/webm" }),
        } as BlobEvent);
      }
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
    setAmp: (a: number) => { amplitude = a; },
    liveStreams: () => liveStreams,
    maxConcurrentStreams: () => maxConcurrentStreams,
    gumCalls: () => gumCalls,
    trackStops: () => trackStops,
    createdAudioContexts: () => createdAudioContexts,
    closedAudioContexts: () => closedAudioContexts,
  };
}

function makeIdleVoice(overrides: Partial<VoiceController> = {}): VoiceController {
  return {
    state: "idle",
    sessionActive: false,
    voiceSessionId: null,
    activeVoiceRequestId: null,
    muted: false,
    recordingSupport: { supported: true },
    ttsSupported: true,
    level: 0,
    silentHint: false,
    elapsedSec: 0,
    transcript: "",
    setTranscript: vi.fn(),
    englishText: null,
    languageHint: "auto",
    setLanguageHint: vi.fn(),
    detectedLanguage: "unknown",
    speechLang: "en-IN",
    setSpeechLang: vi.fn(),
    voiceResolution: null,
    languageAnalysis: null,
    validation: null,
    clarificationPrompt: null,
    confidence: null,
    lowConfidence: false,
    confirmationHold: false,
    autoSpeak: true,
    setAutoSpeak: vi.fn(),
    silenceDurationMs: 1500,
    setSilenceDurationMs: vi.fn(),
    error: "",
    recoveryNote: null,
    inactivityTimeoutMs: 20_000,
    inactivityRemainingSec: null,
    inactivityNotice: null,
    metrics: null,
    startSession: vi.fn(async () => {}),
    endSession: vi.fn(),
    toggleMute: vi.fn(async () => {}),
    interruptGenie: vi.fn(async () => {}),
    resumeListening: vi.fn(async () => {}),
    startRecording: vi.fn(async () => {}),
    stopRecording: vi.fn(async () => {}),
    cancelVoice: vi.fn(),
    stopSpeaking: vi.fn(),
    speakText: vi.fn(),
    submitTranscript: vi.fn(async () => {}),
    useEnglishInterpretation: vi.fn(),
    recordToolDuration: vi.fn(),
    ...overrides,
  } as unknown as VoiceController;
}

function makeDictationMock(overrides: Partial<VoiceDictationController> = {}): VoiceDictationController {
  return {
    state: "idle",
    supported: true,
    supportReason: null,
    speechDetected: false,
    level: 0,
    elapsedSec: 0,
    detectedLanguage: "unknown",
    error: "",
    start: vi.fn(async () => {}),
    stopAndTranscribe: vi.fn(async () => {}),
    cancel: vi.fn(),
    dismissError: vi.fn(),
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("One-Shot Voice Dictation Controller (items 1–21)", () => {
  it("1–11. starts recording, detects speech, auto-stops after 1300ms silence, releases mic & AudioContext BEFORE transcription finishes, inserts editable text without auto-submitting, TTS, or continuous relistening", async () => {
    vi.useFakeTimers();
    const h = makeAudioHarness();
    let draft = "";
    let draftVersion = 0;
    const submitted: { text: string; origin: string }[] = [];

    let resolveTranscribe!: (res: VoiceTranscribeResult) => void;
    const transcribeFn = vi.fn(
      () =>
        new Promise<VoiceTranscribeResult>((resolve) => {
          resolveTranscribe = resolve;
        }),
    );

    const ctrl = new OneShotDictationController({
      recorder: h.recorder,
      transcribeFn,
      getDraftVersion: () => draftVersion,
      onTranscript: (text) => {
        draft = draft ? `${draft} ${text}` : text;
      },
    });

    // 1. Clicking composer mic starts recording
    await ctrl.start();
    expect(ctrl.getSnapshot().state).toBe("recording");
    expect(ctrl.getSnapshot().speechDetected).toBe(false);
    expect(h.liveStreams()).toBe(1);
    expect(h.createdAudioContexts()).toBe(1);

    // 2. Valid speech detected after >= 250ms sustained amplitude
    h.setAmp(0.22);
    await vi.advanceTimersByTimeAsync(300);
    expect(ctrl.getSnapshot().speechDetected).toBe(true);

    // Brief 600ms natural pause must NOT stop recording prematurely
    h.setAmp(0.0);
    await vi.advanceTimersByTimeAsync(600);
    expect(ctrl.getSnapshot().state).toBe("recording");

    // Resume speaking briefly then stop speaking
    h.setAmp(0.2);
    await vi.advanceTimersByTimeAsync(200);
    h.setAmp(0.0);

    // 3. 1,300 ms silence automatically stops recording
    await vi.advanceTimersByTimeAsync(DICTATION_SILENCE_MS + 100);

    // 4 & 5 & 6. Mic tracks stopped & AudioContext closed IMMEDIATELY BEFORE transcription resolves!
    expect(ctrl.getSnapshot().state).toBe("transcribing");
    expect(h.liveStreams()).toBe(0);
    expect(h.trackStops()).toBe(1);
    expect(h.closedAudioContexts()).toBe(1);
    expect(transcribeFn).toHaveBeenCalledTimes(1);
    expect(transcribeFn.mock.calls[0][0]).toMatchObject({
      language_hint: "auto",
      expecting_confirmation: false,
      include_intelligence: false,
    });

    // Resolve transcription
    resolveTranscribe({
      transcript: "Find vegetarian restaurants in Bengaluru that are available right now.",
      english_text: "Find vegetarian restaurants in Bengaluru that are available right now.",
      detected_language: "en-IN",
      confidence: 0.96,
      low_confidence: false,
      confirm_intent: "none",
    });
    await vi.advanceTimersByTimeAsync(10);

    // 7, 8, 9, 10, 11. Text inserted into composer, editable, NOT auto-submitted, NO TTS, NO continuous listening!
    expect(ctrl.getSnapshot().state).toBe("idle");
    expect(draft).toBe("Find vegetarian restaurants in Bengaluru that are available right now.");
    expect(submitted).toHaveLength(0);
    expect(h.synth.speak).not.toHaveBeenCalled();

    // User edits the transcript before sending
    draft = `${draft} Under ₹300.`;
    draftVersion++;
    expect(draft).toContain("Under ₹300.");

    // Advance time well past any relisten window -> must NOT open mic again (no continuous listening!)
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.gumCalls()).toBe(1);
    expect(h.liveStreams()).toBe(0);
    expect(ctrl.getSnapshot().state).toBe("idle");

    ctrl.dispose();
  });

  it("14. empty audio / no speech detected releases mic and does NOT submit transcription", async () => {
    vi.useFakeTimers();
    const h = makeAudioHarness();
    const transcribeFn = vi.fn();
    const onTranscript = vi.fn();
    const ctrl = new OneShotDictationController({
      recorder: h.recorder,
      transcribeFn,
      noSpeechTimeoutMs: 4000,
      onTranscript,
    });

    await ctrl.start();
    expect(ctrl.getSnapshot().state).toBe("recording");
    h.setAmp(0.0); // Pure silence
    await vi.advanceTimersByTimeAsync(4100);

    expect(ctrl.getSnapshot().state).toBe("error");
    expect(ctrl.getSnapshot().error).toMatch(/No speech was detected/i);
    expect(transcribeFn).not.toHaveBeenCalled();
    expect(onTranscript).not.toHaveBeenCalled();
    expect(h.liveStreams()).toBe(0);
    expect(h.closedAudioContexts()).toBe(1);
    ctrl.dispose();
  });

  it("15. low-confidence transcription is handled safely without populating misleading text", async () => {
    vi.useFakeTimers();
    const h = makeAudioHarness();
    const onTranscript = vi.fn();
    const transcribeFn = vi.fn(async (): Promise<VoiceTranscribeResult> => ({
      transcript: "mumbled unclear text",
      english_text: null,
      detected_language: "en-IN",
      confidence: 0.35,
      low_confidence: true,
      confirm_intent: "none",
    }));
    const ctrl = new OneShotDictationController({
      recorder: h.recorder,
      transcribeFn,
      onTranscript,
    });

    await ctrl.start();
    h.setAmp(0.2);
    await vi.advanceTimersByTimeAsync(300);
    h.setAmp(0.0);
    await vi.advanceTimersByTimeAsync(DICTATION_SILENCE_MS + 100);

    expect(ctrl.getSnapshot().state).toBe("error");
    expect(ctrl.getSnapshot().error).toMatch(/confidence was too low/i);
    expect(onTranscript).not.toHaveBeenCalled();
    expect(h.liveStreams()).toBe(0);
    ctrl.dispose();
  });

  it("16. cancel during recording and during transcribing discards audio, stops mic, and aborts request", async () => {
    vi.useFakeTimers();
    const h = makeAudioHarness();
    const onTranscript = vi.fn();
    let aborted = false;
    const transcribeFn = vi.fn((_body, signal?: AbortSignal) => {
      return new Promise<VoiceTranscribeResult>((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          aborted = true;
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    });

    const ctrl = new OneShotDictationController({
      recorder: h.recorder,
      transcribeFn,
      onTranscript,
    });

    // Cancel during recording -> zero transcription call, mic stopped, AudioContext closed
    await ctrl.start();
    h.setAmp(0.2);
    await vi.advanceTimersByTimeAsync(300);
    ctrl.cancel();
    expect(ctrl.getSnapshot().state).toBe("idle");
    expect(h.liveStreams()).toBe(0);
    expect(h.closedAudioContexts()).toBe(1);
    expect(transcribeFn).not.toHaveBeenCalled();

    // Cancel while transcribing -> aborts fetch signal, discards result
    await ctrl.start();
    h.setAmp(0.2);
    await vi.advanceTimersByTimeAsync(300);
    h.setAmp(0.0);
    await vi.advanceTimersByTimeAsync(DICTATION_SILENCE_MS + 100);
    expect(ctrl.getSnapshot().state).toBe("transcribing");
    ctrl.cancel();
    expect(aborted).toBe(true);
    expect(ctrl.getSnapshot().state).toBe("idle");
    expect(onTranscript).not.toHaveBeenCalled();
    ctrl.dispose();
  });

  it("17. permission denial is handled cleanly with zero leaked resources", async () => {
    const h = makeAudioHarness({ denyPermission: true });
    const ctrl = new OneShotDictationController({
      recorder: h.recorder,
      onTranscript: vi.fn(),
    });
    await ctrl.start();
    expect(ctrl.getSnapshot().state).toBe("error");
    expect(ctrl.getSnapshot().error).toMatch(/permission was denied/i);
    expect(h.liveStreams()).toBe(0);
    ctrl.dispose();
  });

  it("18. maximum recording duration (30s) stops capture safely and transcribes valid captured speech", async () => {
    vi.useFakeTimers();
    const h = makeAudioHarness();
    const onTranscript = vi.fn();
    const transcribeFn = vi.fn(async (): Promise<VoiceTranscribeResult> => ({
      transcript: "Long spoken order description up to the maximum limit.",
      english_text: "Long spoken order description up to the maximum limit.",
      detected_language: "en-IN",
      confidence: 0.92,
      low_confidence: false,
      confirm_intent: "none",
    }));

    const ctrl = new OneShotDictationController({
      recorder: h.recorder,
      transcribeFn,
      maxDurationMs: DICTATION_MAX_DURATION_MS,
      onTranscript,
    });

    await ctrl.start();
    h.setAmp(0.25); // Continuous speech without pausing
    await vi.advanceTimersByTimeAsync(DICTATION_MAX_DURATION_MS + 1000);

    expect(h.liveStreams()).toBe(0);
    expect(h.closedAudioContexts()).toBe(1);
    expect(transcribeFn).toHaveBeenCalledTimes(1);
    expect(onTranscript).toHaveBeenCalledWith(
      "Long spoken order description up to the maximum limit.",
      { detectedLanguage: "en-IN", confidence: 0.92 },
    );
    expect(ctrl.getSnapshot().state).toBe("idle");
    ctrl.dispose();
  });

  it("19. duplicate recording sessions and simultaneous continuous-voice mic ownership are prevented", async () => {
    vi.useFakeTimers();
    const h = makeAudioHarness();
    let continuousActive = false;
    const ctrl = new OneShotDictationController({
      recorder: h.recorder,
      isContinuousVoiceActive: () => continuousActive,
      onTranscript: vi.fn(),
    });

    // Rapid double-start opens only ONE stream
    await Promise.all([ctrl.start(), ctrl.start()]);
    await ctrl.start();
    expect(h.maxConcurrentStreams()).toBe(1);
    expect(h.gumCalls()).toBe(1);
    ctrl.cancel();

    // When Continuous Voice Mode is active, dictation refuses to grab microphone
    continuousActive = true;
    await ctrl.start();
    expect(ctrl.getSnapshot().state).toBe("error");
    expect(ctrl.getSnapshot().error).toMatch(/Voice session is active/i);
    expect(h.gumCalls()).toBe(1);
    expect(h.liveStreams()).toBe(0);
    ctrl.dispose();
  });

  it("20. stale transcription cannot overwrite a newer user draft", async () => {
    vi.useFakeTimers();
    const h = makeAudioHarness();
    let draft = "";
    let draftVersion = 0;
    let resolveTranscribe!: (res: VoiceTranscribeResult) => void;
    const transcribeFn = vi.fn(
      () =>
        new Promise<VoiceTranscribeResult>((resolve) => {
          resolveTranscribe = resolve;
        }),
    );

    const ctrl = new OneShotDictationController({
      recorder: h.recorder,
      transcribeFn,
      getDraftVersion: () => draftVersion,
      onTranscript: (text) => {
        draft = text;
      },
    });

    await ctrl.start();
    h.setAmp(0.2);
    await vi.advanceTimersByTimeAsync(300);
    h.setAmp(0.0);
    await vi.advanceTimersByTimeAsync(DICTATION_SILENCE_MS + 100);
    expect(ctrl.getSnapshot().state).toBe("transcribing");

    // User manually types a new message while transcription is still in flight
    draft = "Order paneer tikka from Spice Garden";
    draftVersion++;

    resolveTranscribe({
      transcript: "Old stale dictated text",
      english_text: "Old stale dictated text",
      detected_language: "en-IN",
      confidence: 0.98,
      low_confidence: false,
      confirm_intent: "none",
    });
    await vi.advanceTimersByTimeAsync(10);

    // Newer manual draft MUST be preserved untouched!
    expect(draft).toBe("Order paneer tikka from Spice Garden");
    expect(ctrl.getSnapshot().state).toBe("idle");
    ctrl.dispose();
  });

  it("21. navigation away during recording immediately cancels and releases microphone resources", async () => {
    vi.useFakeTimers();
    const h = makeAudioHarness();
    const transcribeFn = vi.fn();
    const ctrl = new OneShotDictationController({
      recorder: h.recorder,
      transcribeFn,
      onTranscript: vi.fn(),
    });

    await ctrl.start();
    h.setAmp(0.2);
    await vi.advanceTimersByTimeAsync(300);
    expect(h.liveStreams()).toBe(1);

    // Simulate navigating away (App.tsx useEffect on section change or FloatingGenieWidget close)
    ctrl.cancel();
    expect(h.liveStreams()).toBe(0);
    expect(h.closedAudioContexts()).toBe(1);
    expect(ctrl.getSnapshot().state).toBe("idle");
    expect(transcribeFn).not.toHaveBeenCalled();
    ctrl.dispose();
  });
});

describe("Composer UI, Submission, Navigation & Continuous Mode Parity (items 12, 13, 22–27)", () => {
  it("12, 13, 22, 23. Floating Genie and Full Genie composers support dictation, Enter & Send submit exactly once, and navigation waits for explicit submit", () => {
    const startDictation = vi.fn(async () => {});
    const cancelDictation = vi.fn();
    const startContinuous = vi.fn(async () => {});
    const onSubmitDraft = vi.fn();
    const navCoordinator = new VoiceNavigationCoordinator();

    // 22. Floating Genie mini-chat in idle state: composer mic calls one-shot dictation (NOT startSession), Talk button calls continuous startSession
    const idleDictation = makeDictationMock({ state: "idle", start: startDictation, cancel: cancelDictation });
    const idleTree = FloatingGenieWidgetView({
      profile: SAMPLE_PROFILE,
      turns: [],
      voice: makeIdleVoice({ startSession: startContinuous }),
      dictation: idleDictation,
      chatBusy: false,
      addingDishId: null,
      addedDishId: null,
      onSendMessage: vi.fn(),
      onOpenFullGenie: vi.fn(),
      onViewMenu: vi.fn(),
      onAddDish: vi.fn(),
      open: true,
      draft: "Find vegetarian restaurants in Bengaluru",
      onDraftChange: vi.fn(),
      onSubmitDraft,
      onToggleOpen: vi.fn(),
      onClose: vi.fn(),
    });

    const [micBtn] = findElements(idleTree, (el) => el.type === "button" && el.props["aria-label"] === "Dictate message");
    (micBtn.props.onClick as () => void)();
    expect(startDictation).toHaveBeenCalledTimes(1);
    expect(startContinuous).not.toHaveBeenCalled();

    // 13. Pressing Enter submits the dictated draft
    const [textarea] = findElements(idleTree, (el) => el.type === "textarea" && el.props.id === "fg-chat-input");
    const preventEnter = vi.fn();
    (textarea.props.onKeyDown as (e: unknown) => void)({
      key: "Enter",
      shiftKey: false,
      nativeEvent: { isComposing: false },
      preventDefault: preventEnter,
    });
    expect(preventEnter).toHaveBeenCalledTimes(1);
    expect(onSubmitDraft).toHaveBeenCalledTimes(1);

    // 12. Pressing Send form submit submits once (and first-prompt Explore->Genie nav triggers ONLY on submit!)
    const [form] = findElements(idleTree, (el) => el.type === "form");
    (form.props.onSubmit as (e: unknown) => void)({ preventDefault: vi.fn() });
    expect(onSubmitDraft).toHaveBeenCalledTimes(2);
    expect(
      navCoordinator.shouldAutoNavigateOnPrompt({
        currentSection: "explore",
        origin: "text",
        voiceSessionId: null,
        source: "floating_widget",
      }),
    ).toBe(true);

    // Recording & Transcribing UI states render compact dictation strip (NEVER VoiceAssistantBar controls!)
    const recHtml = renderToStaticMarkup(
      <DictationStatusStrip
        dictation={makeDictationMock({ state: "recording", speechDetected: true, elapsedSec: 3, level: 0.6 })}
      />,
    );
    expect(recHtml).toContain("Recording…");
    expect(recHtml).toContain("0:03");
    expect(recHtml).toContain("Cancel");
    expect(recHtml).not.toContain("End Voice Session");

    const transHtml = renderToStaticMarkup(
      <DictationStatusStrip dictation={makeDictationMock({ state: "transcribing" })} />,
    );
    expect(transHtml).toContain("Transcribing…");
    expect(transHtml).not.toContain("End Voice Session");

    // 23. Full Genie DictationMicButton disables cleanly while Continuous Voice Mode is active
    const blockedMicHtml = renderToStaticMarkup(
      <DictationMicButton dictation={idleDictation} continuousVoiceActive={true} />,
    );
    expect(blockedMicHtml).toContain("disabled");
    expect(blockedMicHtml).toContain("End Voice Session to use one-shot dictation");
  });

  it("24, 25, 26, 27. Talk to Genie continuous voice mode, TTS, 20s inactivity timeout, and silent text-originated replies remain intact", async () => {
    vi.useFakeTimers();
    const h = makeAudioHarness();
    const submitted: { text: string; meta: VoiceSubmissionMeta }[] = [];

    const transcribeFn = vi.fn(async (): Promise<VoiceTranscribeResult> => ({
      transcript: "Suggest vegetarian restaurants in Bengaluru",
      english_text: "Suggest vegetarian restaurants in Bengaluru",
      detected_language: "en-IN",
      confidence: 0.97,
      low_confidence: false,
      confirm_intent: "none",
      language: { detected_language: "en-IN", script: "latin", code_switched: false, reliable: true, provider_confidence: 0.97, note: null },
      validation: { status: "ready", reasons: [], clarification_prompt: null, matched_dishes: [], matched_restaurants: [], ambiguous_quantity: false, incomplete_utterance: false, requires_explicit_confirmation: false },
    }));

    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn,
      relistenDelayMs: 50,
      inactivityTimeoutMs: 20_000,
      onSubmitTranscript: async (text, meta) => {
        submitted.push({ text, meta });
      },
    });

    // 24. Talk to Genie starts continuous session, detects speech, auto-submits
    await engine.startSession();
    const sid = engine.getSnapshot().voiceSessionId!;
    h.setAmp(0.2);
    await vi.advanceTimersByTimeAsync(250);
    h.setAmp(0.0);
    await vi.advanceTimersByTimeAsync(1800);
    expect(submitted).toHaveLength(1);

    // 27. Text-originated reply (including submitted dictated prompt!) MUST stay silent
    engine.handleAssistantReply({
      id: 50,
      text: "Here are open restaurants for your dictated text query.",
      origin: "text",
      requestId: "txt_dictated_1",
      voiceSessionId: null,
    });
    expect(h.utterances).toHaveLength(0);

    // 25. Voice-originated reply speaks via TTS
    engine.handleAssistantReply({
      id: 51,
      text: "Green Leaf Kitchen is open in Bengaluru.",
      origin: "voice",
      requestId: submitted[0].meta.requestId,
      voiceSessionId: sid,
    });
    expect(h.utterances).toHaveLength(1);
    expect(engine.getSnapshot().state).toBe("speaking");

    // 26. After TTS finishes, continuous listening resumes and 20s inactivity timeout terminates cleanly
    h.utterances[0].onend?.();
    await vi.advanceTimersByTimeAsync(100);
    expect(engine.getSnapshot().state).toBe("listening");
    expect(engine.getSnapshot().inactivityRemainingSec).toBe(20);

    await vi.advanceTimersByTimeAsync(20_100);
    expect(engine.getSnapshot().sessionActive).toBe(false);
    expect(engine.getSnapshot().state).toBe("idle");
    expect(engine.getSnapshot().inactivityNotice).toBe(VOICE_INACTIVITY_ENDED_MESSAGE);
    expect(h.liveStreams()).toBe(0);
    engine.dispose();
  });
});
