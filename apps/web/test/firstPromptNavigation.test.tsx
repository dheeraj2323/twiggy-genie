// Comprehensive 20-point regression suite for Automatic Explore-to-Genie Navigation
// on the first valid text or voice prompt, preserving single-source conversation state,
// active voice session, and strict voice/text isolation.
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExploreView } from "../src/components/ExploreView.tsx";
import { FloatingGenieWidgetView } from "../src/components/FloatingGenieWidget.tsx";
import { RestaurantCard } from "../src/components/RestaurantCard.tsx";
import type { VoiceController } from "../src/components/VoiceAssistantBar.tsx";
import type { ChatTurn } from "../src/lib/chatTypes.ts";
import {
  ContinuousVoiceEngine,
  type ChatRequestOrigin,
  type VoiceSubmissionMeta,
} from "../src/lib/continuousVoiceEngine.ts";
import { VoiceNavigationCoordinator, type AppSection, type PromptSource } from "../src/lib/voiceNavigation.ts";
import { VoiceRecorder } from "../src/lib/voiceRecorder.ts";
import { VoiceSpeaker } from "../src/lib/voiceSpeech.ts";
import type { Profile, Restaurant, VoiceTranscribeResult } from "../src/api.ts";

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
  user_id: "usr-nav-test",
  email: "nav@twiggy.test",
  name: "Nav Tester",
  city: "Bengaluru",
  diet: "veg",
  allergens: [],
  address: { label: "Home", line: "Indiranagar", lat: 12.97, lng: 77.64 },
};

const SAMPLE_RESTAURANT: Restaurant = {
  restaurant_id: "R001",
  name: "Chaat Hub 1",
  cuisine: "South Indian",
  city: "Bengaluru",
  rating: 4.7,
  price_band: 2,
  open_hours: "10:00-23:00",
  accepting_orders: true,
  fastest_eta_minutes: 25,
  min_price: 180,
  diet_capabilities: { has_veg: true, has_jain: true, has_nonveg: false },
  dishes: [
    {
      dish_id: "D001",
      name: "Masala Dosa (Regular)",
      price: 180,
      veg_type: "veg",
      jain_friendly: true,
      spice_level: 2,
      allergens: [],
      eta_minutes: 25,
      rating: 4.6,
      is_available: true,
      orderable: true,
    },
  ],
};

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

function makeVoiceHarness() {
  let amplitude = 0;
  let liveStreams = 0;
  let maxConcurrentStreams = 0;
  const utterances: MockUtterance[] = [];

  const getUserMedia = vi.fn(async () => {
    liveStreams++;
    maxConcurrentStreams = Math.max(maxConcurrentStreams, liveStreams);
    let stopped = false;
    const track = {
      kind: "audio",
      stop: vi.fn(() => {
        if (!stopped) {
          stopped = true;
          liveStreams = Math.max(0, liveStreams - 1);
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
      this.ondataavailable?.({ data: new Blob(["first_prompt_nav_audio_123456"], { type: "audio/webm" }) } as BlobEvent);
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
    liveStreams: () => liveStreams,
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

/**
 * Mirrors App.tsx Shop's single-source-of-truth send() + coordinator pipeline
 * for deterministic integration testing of text & voice first-prompt navigation.
 */
function createAppFlowHarness(opts: {
  chatImpl?: (text: string, convId: string | null) => Promise<{ convId: string; reply: string; restaurants?: Restaurant[] }>;
} = {}) {
  let section: AppSection = "explore";
  let miniChatOpen = false;
  let convId: string | null = null;
  let busy = false;
  let inFlight = false;
  let navCount = 0;
  let seq = 0;
  let turnSeq = 0;
  const turns: ChatTurn[] = [];
  const coordinator = new VoiceNavigationCoordinator();
  const chatCalls: { text: string; convId: string | null; origin: ChatRequestOrigin; requestId: string }[] = [];

  const chatImpl =
    opts.chatImpl ??
    (async (_text, existingConv) => ({
      convId: existingConv ?? "conv-first-nav-001",
      reply: "Chaat Hub 1 is open in Bengaluru with vegetarian South Indian dishes.",
      restaurants: [SAMPLE_RESTAURANT],
    }));

  async function send(
    rawText: string,
    reqMeta?: { origin: "text"; requestId?: string; source?: PromptSource } | VoiceSubmissionMeta,
    engine?: ContinuousVoiceEngine,
  ) {
    const text = rawText.trim();
    if (!text || busy || inFlight) return;
    const origin: ChatRequestOrigin = reqMeta?.origin ?? "text";
    const source: PromptSource | undefined = reqMeta && reqMeta.origin === "text" ? reqMeta.source : undefined;
    const requestId =
      reqMeta && reqMeta.origin === "voice"
        ? reqMeta.requestId
        : reqMeta?.requestId ?? `txt_${++seq}`;
    const voiceSessionId = reqMeta && reqMeta.origin === "voice" ? reqMeta.voiceSessionId : null;

    if (!coordinator.claimRequest(requestId)) return;
    inFlight = true;

    if (
      coordinator.shouldAutoNavigateOnPrompt({
        currentSection: section,
        origin,
        voiceSessionId,
        source,
      })
    ) {
      miniChatOpen = false;
      section = "genie";
      navCount++;
    }

    busy = true;
    const userId = ++turnSeq;
    const genieId = ++turnSeq;
    turns.push({ id: userId, who: "user", text, tools: [] });
    turns.push({ id: genieId, who: "genie", userQuery: text, tools: [] });
    chatCalls.push({ text, convId, origin, requestId });

    try {
      const res = await chatImpl(text, convId);
      convId = res.convId;
      const genieTurn = turns.find((t) => t.id === genieId)!;
      genieTurn.text = res.reply;
      if (res.restaurants?.length) {
        genieTurn.tools.push({
          name: "search_restaurants",
          args: { city: "Bengaluru" },
          ok: true,
          result: { city: "Bengaluru", restaurants: res.restaurants },
        });
      }
      if (engine && res.reply.trim()) {
        engine.handleAssistantReply({
          id: genieId,
          text: res.reply,
          origin,
          requestId,
          voiceSessionId,
        });
      }
    } finally {
      inFlight = false;
      busy = false;
    }
  }

  return {
    get section() {
      return section;
    },
    setSection(s: AppSection) {
      section = s;
    },
    get miniChatOpen() {
      return miniChatOpen;
    },
    openMiniChat() {
      miniChatOpen = true;
    },
    closeMiniChat() {
      miniChatOpen = false;
    },
    get convId() {
      return convId;
    },
    get busy() {
      return busy;
    },
    get navCount() {
      return navCount;
    },
    turns,
    chatCalls,
    coordinator,
    send,
  };
}

async function flush(n = 8) {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Automatic Explore-to-Genie Navigation — Text Prompts (Items 1–8, 14–16, 18, 20)", () => {
  it("does NOT navigate when opening or closing the floating widget without sending a prompt", () => {
    const flow = createAppFlowHarness();
    const voice = makeController();

    // 1. Opening floating widget does not navigate
    const collapsed = FloatingGenieWidgetView({
      profile: SAMPLE_PROFILE,
      turns: flow.turns,
      voice,
      chatBusy: false,
      addingDishId: null,
      addedDishId: null,
      onSendMessage: (t) => void flow.send(t, { origin: "text" }),
      onOpenFullGenie: () => flow.setSection("genie"),
      onViewMenu: vi.fn(),
      onAddDish: vi.fn(),
      open: false,
      draft: "",
      onDraftChange: vi.fn(),
      onSubmitDraft: vi.fn(),
      onToggleOpen: () => flow.openMiniChat(),
      onClose: () => flow.closeMiniChat(),
    });
    const [launcher] = findElements(collapsed, (el) => el.type === "button" && el.props["aria-label"] === "Open Genie assistant");
    (launcher.props.onClick as () => void)();
    expect(flow.miniChatOpen).toBe(true);
    expect(flow.section).toBe("explore");
    expect(flow.navCount).toBe(0);

    // 2. Closing widget without sending does not navigate
    const expanded = FloatingGenieWidgetView({
      profile: SAMPLE_PROFILE,
      turns: flow.turns,
      voice,
      chatBusy: false,
      addingDishId: null,
      addedDishId: null,
      onSendMessage: (t) => void flow.send(t, { origin: "text" }),
      onOpenFullGenie: () => flow.setSection("genie"),
      onViewMenu: vi.fn(),
      onAddDish: vi.fn(),
      open: true,
      draft: "",
      onDraftChange: vi.fn(),
      onSubmitDraft: vi.fn(),
      onToggleOpen: () => flow.closeMiniChat(),
      onClose: () => flow.closeMiniChat(),
    });
    const [closeBtn] = findElements(expanded, (el) => el.type === "button" && el.props["aria-label"] === "Close Genie panel");
    (closeBtn.props.onClick as () => void)();
    expect(flow.miniChatOpen).toBe(false);
    expect(flow.section).toBe("explore");
    expect(flow.navCount).toBe(0);
    expect(flow.chatCalls).toHaveLength(0);
  });

  it("navigates IMMEDIATELY on first text prompt before response resolves, shows loading state, submits exactly once, renders full Genie response & cards, stays silent, and never re-navigates", async () => {
    const h = makeVoiceHarness();
    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      onSubmitTranscript: vi.fn(async () => {}),
    });

    let resolveFirst!: (val: { convId: string; reply: string; restaurants: Restaurant[] }) => void;
    const flow = createAppFlowHarness({
      chatImpl: (text, existingConv) => {
        if (text.includes("vegetarian restaurants")) {
          return new Promise((resolve) => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve({
          convId: existingConv ?? "conv-first-nav-001",
          reply: "Chaat Hub 1 also has Masala Dosa (Regular) for ₹180.",
          restaurants: [SAMPLE_RESTAURANT],
        });
      },
    });

    flow.openMiniChat();
    expect(flow.section).toBe("explore");

    // 3 & 4 & 8 & 20. Submit first text prompt + attempt immediate same-tick duplicate submission
    const p1 = flow.send("Find me vegetarian restaurants in Bengaluru.", { origin: "text", requestId: "txt-1" }, engine);
    const p1Dup = flow.send("Find me vegetarian restaurants in Bengaluru.", { origin: "text", requestId: "txt-1" }, engine);

    // Must navigate IMMEDIATELY before assistant response resolves, close mini-chat, and show loading state!
    expect(flow.section).toBe("genie");
    expect(flow.miniChatOpen).toBe(false);
    expect(flow.navCount).toBe(1);
    expect(flow.busy).toBe(true); // Loading state active while waiting for response!
    expect(flow.chatCalls).toHaveLength(1); // Submitted EXACTLY ONCE!
    expect(flow.turns.filter((t) => t.who === "user")).toHaveLength(1);
    expect(flow.turns[0].text).toBe("Find me vegetarian restaurants in Bengaluru.");
    expect(flow.turns[1].who).toBe("genie");
    expect(flow.turns[1].text).toBeUndefined(); // Pending loading turn on full Genie page

    // Resolve assistant response
    resolveFirst({
      convId: "conv-first-nav-001",
      reply: "Chaat Hub 1 is open in Bengaluru with vegetarian dishes.",
      restaurants: [SAMPLE_RESTAURANT],
    });
    await Promise.all([p1, p1Dup]);

    // 5, 6, 7, 18. User message, assistant response, and restaurant cards present; ZERO TTS for text!
    expect(flow.busy).toBe(false);
    expect(flow.convId).toBe("conv-first-nav-001");
    expect(flow.turns).toHaveLength(2);
    expect(flow.turns[1].text).toContain("Chaat Hub 1");
    expect(flow.turns[1].tools[0].name).toBe("search_restaurants");
    const cardHtml = renderToStaticMarkup(<RestaurantCard restaurant={SAMPLE_RESTAURANT} onViewMenu={vi.fn()} />);
    expect(cardHtml).toContain("Chaat Hub 1");
    expect(cardHtml).toContain("South Indian");
    expect(h.synth.speak).not.toHaveBeenCalled(); // Text remains completely silent!

    // 14, 15, 16, 20. Send second prompt on full Genie page -> preserves history & convId, no extra navigation
    await flow.send("Show dishes under ₹200", { origin: "text" }, engine);
    expect(flow.section).toBe("genie");
    expect(flow.navCount).toBe(1);
    expect(flow.convId).toBe("conv-first-nav-001");
    expect(flow.turns).toHaveLength(4);
    expect(flow.chatCalls).toHaveLength(2);
    expect(flow.chatCalls[1].convId).toBe("conv-first-nav-001");
    expect(h.synth.speak).not.toHaveBeenCalled();

    // Returning to Explore preserves conversation & does not trigger accidental duplicate navigation
    flow.setSection("explore");
    flow.openMiniChat();
    expect(flow.turns).toHaveLength(4);
    expect(flow.convId).toBe("conv-first-nav-001");
    expect(flow.coordinator.shouldAutoNavigateOnPrompt({ currentSection: "explore", origin: "text", voiceSessionId: null })).toBe(false);

    engine.dispose();
  });
});

describe("Automatic Explore-to-Genie Navigation — Voice Prompts & Isolation (Items 9–20)", () => {
  it("waits for valid completed transcript, navigates ONCE, submits once, preserves voice session & convId, speaks via TTS, and continues on full Genie without re-navigating", async () => {
    vi.useFakeTimers();
    const h = makeVoiceHarness();
    const flow = createAppFlowHarness();
    let engine!: ContinuousVoiceEngine;

    const transcribeFn = vi
      .fn()
      .mockResolvedValueOnce(readyTranscribe("Find vegetarian restaurants in Bengaluru"))
      .mockResolvedValueOnce(readyTranscribe("Show dosa under 250"));

    engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn,
      relistenDelayMs: 200,
      onSubmitTranscript: async (text, meta) => {
        await flow.send(text, meta, engine);
      },
    });

    // Open floating mini-chat & start voice session on Explore -> must NOT navigate yet!
    flow.openMiniChat();
    await engine.startSession();
    const sessionId = engine.getSnapshot().voiceSessionId;
    expect(sessionId).toBeTruthy();
    expect(flow.section).toBe("explore");
    expect(flow.navCount).toBe(0);

    // While recording -> still on Explore!
    h.setAmp(0.32);
    await vi.advanceTimersByTimeAsync(250);
    expect(engine.getSnapshot().state).toBe("recording");
    expect(flow.section).toBe("explore");

    // 9, 10, 17, 19. Silence ends utterance -> valid transcript ready -> auto-navigates ONCE to full Genie!
    h.setAmp(0);
    await vi.advanceTimersByTimeAsync(1600);
    await flush();

    expect(flow.section).toBe("genie");
    expect(flow.miniChatOpen).toBe(false);
    expect(flow.navCount).toBe(1);
    expect(flow.chatCalls).toHaveLength(1);
    expect(flow.turns).toHaveLength(2);
    expect(flow.turns[0].text).toBe("Find vegetarian restaurants in Bengaluru");
    expect(flow.convId).toBe("conv-first-nav-001");
    expect(engine.getSnapshot().voiceSessionId).toBe(sessionId); // Preserved across navigation!
    expect(h.maxConcurrentStreams()).toBe(1); // Zero duplicate mic streams!
    expect(h.synth.speak).toHaveBeenCalledTimes(1); // Voice reply spoken once!

    // Duplicate submitTranscript() does NOT duplicate request or message
    await engine.submitTranscript();
    expect(flow.chatCalls).toHaveLength(1);
    expect(flow.turns).toHaveLength(2);

    // Complete TTS -> relistens -> 2nd voice utterance continues on full Genie with zero extra navigation!
    h.utterances[0].onend?.();
    await vi.advanceTimersByTimeAsync(220);
    await flush();
    expect(engine.getSnapshot().state).toBe("listening");

    h.setAmp(0.32);
    await vi.advanceTimersByTimeAsync(250);
    h.setAmp(0);
    await vi.advanceTimersByTimeAsync(1600);
    await flush();

    expect(flow.section).toBe("genie");
    expect(flow.navCount).toBe(1);
    expect(flow.chatCalls).toHaveLength(2);
    expect(flow.chatCalls[1].convId).toBe("conv-first-nav-001");
    expect(flow.turns).toHaveLength(4);
    expect(engine.getSnapshot().voiceSessionId).toBe(sessionId);
    expect(h.synth.speak).toHaveBeenCalledTimes(2);

    // 18. Text message during active voice session still remains silent!
    await flow.send("What are their hours?", { origin: "text" }, engine);
    expect(h.synth.speak).toHaveBeenCalledTimes(2); // Did NOT speak text reply!

    engine.endSession();
    expect(h.liveStreams()).toBe(0);
    engine.dispose();
  });

  it("does NOT navigate on low-confidence transcript (item 11)", async () => {
    vi.useFakeTimers();
    const h = makeVoiceHarness();
    const flow = createAppFlowHarness();

    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn: vi.fn().mockResolvedValueOnce({
        transcript: "hmm maybe",
        english_text: "hmm maybe",
        detected_language: "en-IN",
        confidence: 0.35,
        low_confidence: true,
        confirm_intent: "none",
      }),
      onSubmitTranscript: async (text, meta) => {
        await flow.send(text, meta, engine);
      },
    });

    flow.openMiniChat();
    await engine.startSession();
    h.setAmp(0.32);
    await vi.advanceTimersByTimeAsync(250);
    h.setAmp(0);
    await vi.advanceTimersByTimeAsync(1600);
    await flush();

    expect(flow.section).toBe("explore");
    expect(flow.miniChatOpen).toBe(true);
    expect(flow.navCount).toBe(0);
    expect(flow.chatCalls).toHaveLength(0);
    expect(engine.getSnapshot().state).toBe("transcript_ready");
    engine.dispose();
  });

  it("does NOT navigate when transcription fails (item 12)", async () => {
    vi.useFakeTimers();
    const h = makeVoiceHarness();
    const flow = createAppFlowHarness();

    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn: vi.fn().mockRejectedValueOnce(new Error("Voice service unavailable")),
      onSubmitTranscript: async (text, meta) => {
        await flow.send(text, meta, engine);
      },
    });

    flow.openMiniChat();
    await engine.startSession();
    h.setAmp(0.32);
    await vi.advanceTimersByTimeAsync(250);
    h.setAmp(0);
    await vi.advanceTimersByTimeAsync(1600);
    await flush();

    expect(flow.section).toBe("explore");
    expect(flow.miniChatOpen).toBe(true);
    expect(flow.navCount).toBe(0);
    expect(flow.chatCalls).toHaveLength(0);
    engine.dispose();
  });

  it("prevents stale navigation and submission when End Voice Session is pressed during transcription (item 13)", async () => {
    vi.useFakeTimers();
    const h = makeVoiceHarness();
    const flow = createAppFlowHarness();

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
      onSubmitTranscript: async (text, meta) => {
        await flow.send(text, meta, engine);
      },
    });

    flow.openMiniChat();
    await engine.startSession();
    h.setAmp(0.32);
    await vi.advanceTimersByTimeAsync(250);
    h.setAmp(0);
    await vi.advanceTimersByTimeAsync(1600);
    await flush();
    expect(engine.getSnapshot().state).toBe("transcribing");

    // End session before transcription completes
    engine.endSession();
    resolveLate(readyTranscribe("Find vegetarian restaurants"));
    await flush();

    expect(flow.section).toBe("explore");
    expect(flow.navCount).toBe(0);
    expect(flow.chatCalls).toHaveLength(0);
    expect(h.synth.speak).not.toHaveBeenCalled();
    engine.dispose();
  });
});

describe("UI-level FloatingGenieWidget Text-to-Genie Navigation (Send, Enter, Starters & Post-Voice Regression)", () => {
  function renderWidgetTree(opts: {
    flow: ReturnType<typeof createAppFlowHarness>;
    engine: ContinuousVoiceEngine;
    draft: string;
    setDraft: (s: string) => void;
  }) {
    const { flow, engine, draft, setDraft } = opts;
    const submitDraft = () => {
      const trimmed = draft.trim();
      if (!trimmed || flow.busy) return;
      setDraft("");
      void flow.send(trimmed, { origin: "text", source: "floating_widget" }, engine);
    };
    return FloatingGenieWidgetView({
      profile: SAMPLE_PROFILE,
      turns: flow.turns,
      voice: makeController(),
      chatBusy: flow.busy,
      addingDishId: null,
      addedDishId: null,
      onSendMessage: (t) => void flow.send(t, { origin: "text", source: "floating_widget" }, engine),
      onOpenFullGenie: () => flow.setSection("genie"),
      onViewMenu: vi.fn(),
      onAddDish: vi.fn(),
      open: flow.miniChatOpen,
      draft,
      onDraftChange: setDraft,
      onSubmitDraft: submitDraft,
      onToggleOpen: () => (flow.miniChatOpen ? flow.closeMiniChat() : flow.openMiniChat()),
      onClose: () => flow.closeMiniChat(),
    });
  }

  it("exercises actual FloatingGenieWidget textarea + Send button, navigates immediately even after a prior voice turn, submits once, renders cards, and stays silent", async () => {
    const h = makeVoiceHarness();
    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      onSubmitTranscript: vi.fn(async () => {}),
    });
    const flow = createAppFlowHarness();
    let draft = "";
    const setDraft = (s: string) => {
      draft = s;
    };

    // Reproduce exact user scenario: an earlier voice turn already navigated to Genie,
    // then the user returned to Explore and opened the Floating Genie mini-chat.
    await flow.send(
      "Show me biryani",
      { origin: "voice", requestId: "vreq-prior", voiceSessionId: "vs-prior" },
      engine,
    );
    expect(flow.section).toBe("genie");
    expect(flow.navCount).toBe(1);

    flow.setSection("explore");
    flow.openMiniChat();
    expect(flow.section).toBe("explore");
    expect(flow.navCount).toBe(1); // Opening mini-chat does NOT navigate

    // Type into actual #fg-chat-input textarea
    const treeBeforeType = renderWidgetTree({ flow, engine, draft, setDraft });
    const [textarea] = findElements(treeBeforeType, (el) => el.type === "textarea" && el.props.id === "fg-chat-input");
    (textarea.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "Find vegetarian restaurants in Bengaluru." },
    });
    expect(draft).toBe("Find vegetarian restaurants in Bengaluru.");

    // Submit via actual <form> / Send button
    const treeWithDraft = renderWidgetTree({ flow, engine, draft, setDraft });
    const [sendBtn] = findElements(treeWithDraft, (el) => el.type === "button" && el.props["aria-label"] === "Send message");
    expect(sendBtn.props.disabled).toBe(false);
    const [form] = findElements(treeWithDraft, (el) => el.type === "form");
    const preventDefault = vi.fn();
    (form.props.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault });
    await flush();

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(flow.section).toBe("genie"); // Immediately navigated to full Genie!
    expect(flow.miniChatOpen).toBe(false); // Mini-chat closed!
    expect(flow.navCount).toBe(2);
    expect(flow.chatCalls.filter((c) => c.text === "Find vegetarian restaurants in Bengaluru.")).toHaveLength(1);
    expect(flow.turns.filter((t) => t.who === "user" && t.text === "Find vegetarian restaurants in Bengaluru.")).toHaveLength(1);
    expect(flow.turns.at(-1)?.text).toContain("Chaat Hub 1");
    expect(renderToStaticMarkup(<RestaurantCard restaurant={SAMPLE_RESTAURANT} onViewMenu={vi.fn()} />)).toContain("Chaat Hub 1");
    expect(h.synth.speak).not.toHaveBeenCalled(); // Text response remains completely silent!

    // Subsequent message on full Genie page does NOT trigger repeated navigation
    await flow.send("Any South Indian ones?", { origin: "text", source: "genie_page" }, engine);
    expect(flow.section).toBe("genie");
    expect(flow.navCount).toBe(2);
    expect(h.synth.speak).not.toHaveBeenCalled();
    engine.dispose();
  });

  it("navigates automatically on Enter key inside FloatingGenieWidget textarea and on Starter prompt click, while ordinary Explore search never navigates", async () => {
    const h = makeVoiceHarness();
    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      onSubmitTranscript: vi.fn(async () => {}),
    });

    // 8. Enter key submission from FloatingGenieWidget
    const enterFlow = createAppFlowHarness();
    let draft = "Find vegetarian restaurants in Bengaluru.";
    enterFlow.openMiniChat();
    const enterTree = renderWidgetTree({
      flow: enterFlow,
      engine,
      draft,
      setDraft: (s) => {
        draft = s;
      },
    });
    const [textarea] = findElements(enterTree, (el) => el.type === "textarea" && el.props.id === "fg-chat-input");
    const preventEnter = vi.fn();
    (textarea.props.onKeyDown as (e: unknown) => void)({
      key: "Enter",
      shiftKey: false,
      nativeEvent: { isComposing: false },
      preventDefault: preventEnter,
    });
    await flush();

    expect(preventEnter).toHaveBeenCalledTimes(1);
    expect(enterFlow.section).toBe("genie");
    expect(enterFlow.miniChatOpen).toBe(false);
    expect(enterFlow.navCount).toBe(1);
    expect(enterFlow.chatCalls).toHaveLength(1);
    expect(h.synth.speak).not.toHaveBeenCalled();

    // 9. Starter prompt click from FloatingGenieWidget
    const starterFlow = createAppFlowHarness();
    starterFlow.openMiniChat();
    const starterTree = renderWidgetTree({ flow: starterFlow, engine, draft: "", setDraft: vi.fn() });
    const [firstStarter] = findElements(starterTree, (el) => el.type === "button" && el.props.className === "fg-starter-chip");
    (firstStarter.props.onClick as () => void)();
    await flush();

    expect(starterFlow.section).toBe("genie");
    expect(starterFlow.miniChatOpen).toBe(false);
    expect(starterFlow.navCount).toBe(1);
    expect(starterFlow.chatCalls).toHaveLength(1);
    expect(starterFlow.chatCalls[0].text).toBe("Find vegetarian restaurants");
    expect(h.synth.speak).not.toHaveBeenCalled();

    // 11. Ordinary Explore search input does NOT trigger Genie navigation
    const onAskGenie = vi.fn();
    const onSendMessage = vi.fn();
    const exploreHtml = renderToStaticMarkup(
      <ExploreView
        profile={SAMPLE_PROFILE}
        dietState={null}
        turns={[]}
        voice={makeController()}
        chatBusy={false}
        miniChatOpen={false}
        onMiniChatOpenChange={vi.fn()}
        onSendMessage={onSendMessage}
        addingDishId={null}
        addedDishId={null}
        onViewMenu={vi.fn()}
        onAddDish={vi.fn()}
        onOpenProfile={vi.fn()}
        onOpenDietProfiles={vi.fn()}
        onAskGenie={onAskGenie}
      />,
    );
    expect(exploreHtml).toContain('id="explore-search"');
    expect(onAskGenie).not.toHaveBeenCalled();
    expect(onSendMessage).not.toHaveBeenCalled();

    engine.dispose();
  });
});
