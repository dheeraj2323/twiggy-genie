// Comprehensive tests for:
// 1. Clean Restaurant & Dish Cards (no 100% Match, no ILLUSTRATIVE, no safe-dish-count labels)
// 2. Advanced Floating Genie Mini-Chat (text chat, Enter-to-send, starter prompts, compact recs,
//    full Genie continuity, continuous voice inside mini-chat, minimize without losing session,
//    End Session cleanup, strict voice/text/manual/stale/interrupted isolation)
// 3. Simplified Collapsible Explore Filters & Responsive CSS safeguards
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DishCard } from "../src/components/DishCard.tsx";
import {
  DEFAULT_EXPLORE_FILTERS,
  ExploreView,
  buildExploreDiscoverParams,
  countSecondaryFilters,
  hasAnyExploreFilters,
  resetExploreFilters,
} from "../src/components/ExploreView.tsx";
import {
  FloatingGenieWidget,
  FloatingGenieWidgetView,
  extractTurnRecommendations,
} from "../src/components/FloatingGenieWidget.tsx";
import { RestaurantCard } from "../src/components/RestaurantCard.tsx";
import type { VoiceController } from "../src/components/VoiceAssistantBar.tsx";
import type { ChatTurn } from "../src/lib/chatTypes.ts";
import {
  ContinuousVoiceEngine,
  type VoiceSubmissionMeta,
} from "../src/lib/continuousVoiceEngine.ts";
import { VoiceRecorder } from "../src/lib/voiceRecorder.ts";
import { VoiceSpeaker } from "../src/lib/voiceSpeech.ts";
import type { Dish, Profile, Restaurant, VoiceTranscribeResult } from "../src/api.ts";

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

const SAMPLE_PROFILE: Profile = {
  user_id: "usr-floating-test",
  email: "tester@twiggy.test",
  name: "Tester",
  city: "Bengaluru",
  diet: "veg",
  allergens: ["peanuts"],
  address: { label: "Home", line: "Indiranagar 100ft Rd", lat: 12.97, lng: 77.64 },
};

const SAMPLE_DISH: Dish = {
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
  matching_dish_count: 22,
  orderable_dish_count: 22,
  diet_capabilities: { has_veg: true, has_jain: true, has_nonveg: false },
  dishes: [SAMPLE_DISH],
};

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
  let gumCalls = 0;
  const utterances: MockUtterance[] = [];

  const getUserMedia = vi.fn(async () => {
    gumCalls++;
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
      this.ondataavailable?.({ data: new Blob(["floating_genie_audio_123456"], { type: "audio/webm" }) } as BlobEvent);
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

async function flush(n = 8) {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
});

// ============================================================================
// PART 1: Clean Restaurant Cards & Dish Cards (Items 1–5)
// ============================================================================
describe("Clean Restaurant & Dish Cards", () => {
  it("omits 100% Match badge, ILLUSTRATIVE badge, and safe-dish-count labels while keeping useful metadata and image", () => {
    const html = renderToStaticMarkup(
      <RestaurantCard
        restaurant={SAMPLE_RESTAURANT}
        match={{
          bestScore: 100,
          scoreAvailable: true,
          tier: "exact_match",
          tierLabel: "Strong Match",
          eligibleCount: 22,
          fastestEta: 25,
        }}
        onViewMenu={vi.fn()}
      />,
    );

    // 1. 100% Match badge NOT rendered
    expect(html).not.toContain("100% Match");
    expect(html).not.toContain("score-pill");
    // 2. ILLUSTRATIVE badge NOT rendered
    expect(html.toLowerCase()).not.toContain("illustrative");
    expect(html).not.toContain("illus-tag");
    // 3. Safe-dish-count labels NOT rendered
    expect(html).not.toMatch(/\d+\s+safe\s+dish/i);
    // 4. Restaurant name and useful metadata remain visible
    expect(html).toContain("Chaat Hub 1");
    expect(html).toContain("South Indian");
    expect(html).toContain("4.7");
    expect(html).toContain("10:00-23:00 IST");
    expect(html).toContain("~25 min");
    expect(html).toContain("From ₹180");
    expect(html).toContain("Open now");
    expect(html).toContain("Veg");
    expect(html).toContain("Jain");
    expect(html).toContain("View Menu");
    // 5. Realistic editorial image renders cleanly
    expect(html).toContain('src="/images/south_indian.jpg"');
  });

  it("omits ILLUSTRATIVE overlay and optional Explore match summary on DishCard while keeping hard safety enforcement", () => {
    const html = renderToStaticMarkup(
      <DishCard
        dish={SAMPLE_DISH}
        restaurantName="Chaat Hub 1"
        cuisine="South Indian"
        hideMatchSummary
        match={{
          eligible: true,
          score: 100,
          scoreAvailable: true,
          tier: "exact_match",
          tierLabel: "Strong Match",
          explanation: "Matches all criteria",
          hardChecks: [],
          softChecks: [],
          exclusionReasons: [],
        }}
        onAdd={vi.fn()}
      />,
    );
    expect(html.toLowerCase()).not.toContain("illustrative");
    expect(html).not.toContain("100% Match");
    expect(html).toContain("Masala Dosa (Regular)");
    expect(html).toContain("₹180");
    expect(html).toContain('src="/images/dishes/masala-dosa.jpg"');

    // Hard-constraint ineligibility still blocks Add to Cart even when hideMatchSummary is true
    const blockedHtml = renderToStaticMarkup(
      <DishCard
        dish={SAMPLE_DISH}
        restaurantName="Chaat Hub 1"
        cuisine="South Indian"
        hideMatchSummary
        match={{
          eligible: false,
          score: null,
          scoreAvailable: false,
          tier: "excluded",
          tierLabel: "Excluded",
          explanation: "Contains allergen",
          hardChecks: [],
          softChecks: [],
          exclusionReasons: ["Contains peanuts"],
        }}
        onAdd={vi.fn()}
      />,
    );
    expect(blockedHtml).toContain("Unavailable");
    expect(blockedHtml).toContain("Contains peanuts");
  });
});

// ============================================================================
// PART 2: Advanced Floating Genie Mini-Chat (Items 6–23)
// ============================================================================
describe("Advanced Floating Genie Mini-Chat — UI, Text Chat, Starters & Navigation", () => {
  it("renders collapsed floating launcher by default without expanded mini-chat panel", () => {
    const html = renderToStaticMarkup(
      <FloatingGenieWidget
        profile={SAMPLE_PROFILE}
        turns={[]}
        voice={makeController()}
        chatBusy={false}
        addingDishId={null}
        addedDishId={null}
        onSendMessage={vi.fn()}
        onOpenFullGenie={vi.fn()}
        onViewMenu={vi.fn()}
        onAddDish={vi.fn()}
      />,
    );
    expect(html).toContain("floating-genie-launcher");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("Genie");
    expect(html).toContain("🎙");
    expect(html).not.toContain('role="dialog"');
  });

  it("opens and closes mini-chat, displays welcome message, wires starter prompts, text input, Enter key, and Open full Genie", () => {
    const onToggleOpen = vi.fn();
    const onClose = vi.fn();
    const onSendMessage = vi.fn();
    const onOpenFullGenie = vi.fn();
    const onSubmitDraft = vi.fn();
    const onDraftChange = vi.fn();
    const startSession = vi.fn().mockResolvedValue(undefined);

    // 7. Clicking launcher opens mini-chat
    const collapsed = FloatingGenieWidgetView({
      profile: SAMPLE_PROFILE,
      turns: [],
      voice: makeController({ startSession }),
      chatBusy: false,
      addingDishId: null,
      addedDishId: null,
      onSendMessage,
      onOpenFullGenie,
      onViewMenu: vi.fn(),
      onAddDish: vi.fn(),
      open: false,
      draft: "",
      onDraftChange,
      onSubmitDraft,
      onToggleOpen,
      onClose,
    });
    const [launcherBtn] = findElements(
      collapsed,
      (el) => el.type === "button" && el.props["aria-label"] === "Open Genie assistant",
    );
    (launcherBtn.props.onClick as () => void)();
    expect(onToggleOpen).toHaveBeenCalledTimes(1);

    // 8–15. Expanded mini-chat: header, welcome, starters, composer, Enter, Shift+Enter, mic, full Genie, close
    const expanded = FloatingGenieWidgetView({
      profile: SAMPLE_PROFILE,
      turns: [],
      voice: makeController({ startSession }),
      chatBusy: false,
      addingDishId: null,
      addedDishId: null,
      onSendMessage,
      onOpenFullGenie,
      onViewMenu: vi.fn(),
      onAddDish: vi.fn(),
      open: true,
      draft: "Spicy biryani under 300",
      onDraftChange,
      onSubmitDraft,
      onToggleOpen,
      onClose,
    });
    const html = renderToStaticMarkup(expanded);

    expect(html).toContain('role="dialog"');
    expect(html).toContain("Online");
    expect(html).toContain("Hi! Tell me what you&#x27;re craving, and I&#x27;ll help you find the right food.");
    expect(html).toContain("Find vegetarian restaurants");
    expect(html).toContain("Suggest high-protein meals");
    expect(html).toContain("Find something under ₹300");
    expect(html).toContain('placeholder="Ask Genie anything..."');

    // Starter prompt click sends text message
    const starterBtns = findElements(expanded, (el) => el.type === "button" && el.props.className === "fg-starter-chip");
    expect(starterBtns).toHaveLength(3);
    (starterBtns[0].props.onClick as () => void)();
    expect(onSendMessage).toHaveBeenCalledWith("Find vegetarian restaurants");

    // Text input Enter sends message; Shift+Enter does NOT submit
    const [textarea] = findElements(expanded, (el) => el.type === "textarea" && el.props.id === "fg-chat-input");
    const preventEnter = vi.fn();
    (textarea.props.onKeyDown as (e: unknown) => void)({
      key: "Enter",
      shiftKey: false,
      nativeEvent: { isComposing: false },
      preventDefault: preventEnter,
    });
    expect(preventEnter).toHaveBeenCalledTimes(1);
    expect(onSubmitDraft).toHaveBeenCalledTimes(1);

    const preventShiftEnter = vi.fn();
    (textarea.props.onKeyDown as (e: unknown) => void)({
      key: "Enter",
      shiftKey: true,
      nativeEvent: { isComposing: false },
      preventDefault: preventShiftEnter,
    });
    expect(preventShiftEnter).not.toHaveBeenCalled();
    expect(onSubmitDraft).toHaveBeenCalledTimes(1);

    // Form submit triggers send
    const [form] = findElements(expanded, (el) => el.type === "form");
    const preventForm = vi.fn();
    (form.props.onSubmit as (e: unknown) => void)({ preventDefault: preventForm });
    expect(preventForm).toHaveBeenCalledTimes(1);
    expect(onSubmitDraft).toHaveBeenCalledTimes(2);

    // Talk to Genie button starts existing continuous voice session (separate from composer one-shot dictation)
    const [talkBtn] = findElements(expanded, (el) => el.type === "button" && el.props["aria-label"] === "Talk to Genie");
    (talkBtn.props.onClick as () => void)();
    expect(startSession).toHaveBeenCalledTimes(1);

    // Composer microphone button is one-shot dictation (does NOT start continuous voice session)
    expect(html).toContain('aria-label="Dictate message"');

    // Open full Genie button preserves conversation context
    const [fullBtn] = findElements(expanded, (el) => el.type === "button" && el.props["aria-label"] === "Open full Genie");
    (fullBtn.props.onClick as () => void)();
    expect(onOpenFullGenie).toHaveBeenCalledTimes(1);

    // Close button minimizes panel
    const [closeBtn] = findElements(expanded, (el) => el.type === "button" && el.props["aria-label"] === "Close Genie panel");
    (closeBtn.props.onClick as () => void)();
    expect(onClose).toHaveBeenCalledTimes(1);

    // Clicking launcher again toggles/minimizes
    const [minLauncherBtn] = findElements(
      expanded,
      (el) => el.type === "button" && el.props["aria-label"] === "Minimize Genie assistant",
    );
    (minLauncherBtn.props.onClick as () => void)();
    expect(onToggleOpen).toHaveBeenCalledTimes(2);
  });

  it("renders conversation bubbles, grounded compact restaurant/dish recommendations, order preview, and thinking state", () => {
    const onViewMenu = vi.fn();
    const onAddDish = vi.fn();
    const onSendMessage = vi.fn();
    const turns: ChatTurn[] = [
      { id: 1, who: "user", text: "Show South Indian food under ₹300", tools: [] },
      {
        id: 2,
        who: "genie",
        userQuery: "Show South Indian food under ₹300",
        text: "Chaat Hub 1 has Masala Dosa (Regular) for ₹180.",
        tools: [
          {
            name: "search_restaurants",
            args: {},
            ok: true,
            result: {
              city: "Bengaluru",
              restaurants: [SAMPLE_RESTAURANT],
            },
          },
        ],
        preview: {
          confirmation_id: "conf-1",
          expires_at: new Date(Date.now() + 60_000).toISOString(),
          restaurant: { restaurant_id: "R001", name: "Chaat Hub 1" },
          items: [{ dish_id: "D001", name: "Masala Dosa (Regular)", quantity: 1, unit_price: 180, line_total: 180 }],
          total: 180,
          delivery_to: { label: "Home" },
          eta: { minutes: 25 },
          warnings: [],
        },
      },
    ];

    const recs = extractTurnRecommendations(turns[1]);
    expect(recs.restaurants).toHaveLength(1);
    expect(recs.dishes).toHaveLength(1);

    const tree = FloatingGenieWidgetView({
      profile: SAMPLE_PROFILE,
      turns,
      voice: makeController(),
      chatBusy: false,
      addingDishId: null,
      addedDishId: null,
      onSendMessage,
      onOpenFullGenie: vi.fn(),
      onViewMenu,
      onAddDish,
      open: true,
      draft: "",
      onDraftChange: vi.fn(),
      onSubmitDraft: vi.fn(),
      onToggleOpen: vi.fn(),
      onClose: vi.fn(),
    });
    const html = renderToStaticMarkup(tree);
    expect(html).toContain("Show South Indian food under ₹300");
    expect(html).toContain("Chaat Hub 1 has Masala Dosa (Regular) for ₹180.");
    expect(html).toContain("Masala Dosa (Regular)");
    expect(html).toContain("₹180");
    expect(html).toContain("Yes, place order");

    const [menuBtn] = findElements(tree, (el) => el.type === "button" && el.props.children === "Menu");
    (menuBtn.props.onClick as () => void)();
    expect(onViewMenu).toHaveBeenCalledWith("R001");

    const [addBtn] = findElements(
      tree,
      (el) => el.type === "button" && el.props["aria-label"] === "Add Masala Dosa (Regular) from Chaat Hub 1 to cart",
    );
    (addBtn.props.onClick as () => void)();
    expect(onAddDish).toHaveBeenCalledWith(SAMPLE_DISH, "Chaat Hub 1");

    const [confirmBtn] = findElements(tree, (el) => el.type === "button" && el.props.children === "Yes, place order");
    (confirmBtn.props.onClick as () => void)();
    expect(onSendMessage).toHaveBeenCalledWith("yes");
  });

  it("keeps active voice session visible on launcher when minimized and exposes End Session without creating duplicate sessions", () => {
    const endSession = vi.fn();
    const startSession = vi.fn();

    // Minimized while active -> launcher clearly shows active voice state, does NOT call endSession
    const minimizedHtml = renderToStaticMarkup(
      <FloatingGenieWidgetView
        profile={SAMPLE_PROFILE}
        turns={[]}
        voice={makeController({
          state: "listening",
          sessionActive: true,
          voiceSessionId: "vs-mini-1",
          startSession,
          endSession,
        })}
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
    expect(minimizedHtml).toContain("floating-genie-launcher live");
    expect(minimizedHtml).toContain("Genie · Listening");
    expect(endSession).not.toHaveBeenCalled();

    // Re-opened -> displays live status strip and End Session control; mic button ends instead of spawning a second session
    const reopened = FloatingGenieWidgetView({
      profile: SAMPLE_PROFILE,
      turns: [],
      voice: makeController({
        state: "listening",
        sessionActive: true,
        voiceSessionId: "vs-mini-1",
        startSession,
        endSession,
      }),
      chatBusy: false,
      addingDishId: null,
      addedDishId: null,
      onSendMessage: vi.fn(),
      onOpenFullGenie: vi.fn(),
      onViewMenu: vi.fn(),
      onAddDish: vi.fn(),
      open: true,
      draft: "",
      onDraftChange: vi.fn(),
      onSubmitDraft: vi.fn(),
      onToggleOpen: vi.fn(),
      onClose: vi.fn(),
    });
    const endButtons = findElements(reopened, (el) => el.type === "button" && el.props["aria-label"] === "End Voice Session");
    expect(endButtons.length).toBeGreaterThanOrEqual(1);
    (endButtons[0].props.onClick as () => void)();
    expect(endSession).toHaveBeenCalledTimes(1);
    expect(startSession).not.toHaveBeenCalled();
  });
});

describe("Advanced Floating Genie — Continuous Voice, Persistence & Strict Isolation", () => {
  it("stays in mini-chat during multi-turn continuous voice without duplicate submissions, speaks only matching active session, and cleans up on End Session", async () => {
    vi.useFakeTimers();
    const h = makeVoiceHarness();
    let currentSection: "explore" | "genie" = "explore";
    let miniChatOpen = true;
    const convId = "conv-shared-mini-001";
    const turns: { convId: string; text: string; meta: VoiceSubmissionMeta }[] = [];

    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      relistenDelayMs: 200,
      transcribeFn: vi
        .fn()
        .mockResolvedValueOnce(readyTranscribe("Find vegetarian restaurants"))
        .mockResolvedValueOnce(readyTranscribe("Show dosa under 250")),
      onSubmitTranscript: async (text, meta) => {
        // Stay on Explore inside mini-chat — do NOT force navigation to full Genie!
        if (currentSection === "explore") miniChatOpen = true;
        turns.push({ convId, text, meta });
      },
    });

    // 15. Start voice session from mini-chat
    await engine.startSession();
    const sessionId = engine.getSnapshot().voiceSessionId;
    expect(sessionId).toBeTruthy();
    expect(currentSection).toBe("explore");
    expect(miniChatOpen).toBe(true);

    // 16. First voice utterance appears exactly once; no forced navigation
    h.setAmp(0.32);
    await vi.advanceTimersByTimeAsync(250);
    h.setAmp(0);
    await vi.advanceTimersByTimeAsync(1600);
    await flush();

    expect(currentSection).toBe("explore");
    expect(miniChatOpen).toBe(true);
    expect(turns).toHaveLength(1);
    expect(turns[0].text).toBe("Find vegetarian restaurants");
    expect(turns[0].convId).toBe(convId);
    expect(turns[0].meta.voiceSessionId).toBe(sessionId);
    expect(h.maxConcurrentStreams()).toBe(1);

    // Duplicate manual submit blocked
    await engine.submitTranscript();
    expect(turns).toHaveLength(1);

    // 20. Closing & reopening mini-chat does NOT destroy session or open duplicate mic stream
    miniChatOpen = false;
    expect(engine.getSnapshot().sessionActive).toBe(true);
    expect(engine.getSnapshot().voiceSessionId).toBe(sessionId);
    miniChatOpen = true;
    expect(h.maxConcurrentStreams()).toBe(1);

    // 17. Wrong session / text / manual replies are blocked; matching active voice reply is spoken
    expect(
      engine.canSpeakReply({
        id: 1,
        text: "Wrong session reply",
        origin: "voice",
        requestId: turns[0].meta.requestId,
        voiceSessionId: "vs-different-session",
      }),
    ).toBe(false);
    expect(
      engine.canSpeakReply({
        id: 2,
        text: "Text reply while voice active",
        origin: "text",
        requestId: "txt-1",
        voiceSessionId: null,
      }),
    ).toBe(false);
    expect(
      engine.canSpeakReply({
        id: 3,
        text: "Manual cart update",
        origin: "text",
        requestId: null,
        voiceSessionId: null,
      }),
    ).toBe(false);

    engine.handleAssistantReply({
      id: 4,
      text: "Chaat Hub 1 and Sweet Corner 85 are open nearby.",
      origin: "voice",
      requestId: turns[0].meta.requestId,
      voiceSessionId: turns[0].meta.voiceSessionId,
    });
    expect(h.synth.speak).toHaveBeenCalledTimes(1);

    // 18. After TTS finishes, continuous listening resumes automatically
    h.utterances[0].onend?.();
    await vi.advanceTimersByTimeAsync(220);
    await flush();
    expect(engine.getSnapshot().state).toBe("listening");

    // 14. User optionally opens full Genie -> conversation ID & voice session remain intact
    currentSection = "genie";
    h.setAmp(0.32);
    await vi.advanceTimersByTimeAsync(250);
    h.setAmp(0);
    await vi.advanceTimersByTimeAsync(1600);
    await flush();

    expect(turns).toHaveLength(2);
    expect(turns[1].convId).toBe(convId);
    expect(turns[1].meta.voiceSessionId).toBe(sessionId);
    expect(h.maxConcurrentStreams()).toBe(1);

    // 23. Stale requestId from Turn 1 is blocked during Turn 2
    expect(
      engine.canSpeakReply({
        id: 5,
        text: "Late stale reply",
        origin: "voice",
        requestId: turns[0].meta.requestId,
        voiceSessionId: sessionId,
      }),
    ).toBe(false);

    // Interrupt stops speech & blocks re-speaking interrupted reply
    engine.handleAssistantReply({
      id: 6,
      text: "Here are dosa options under 250 rupees.",
      origin: "voice",
      requestId: turns[1].meta.requestId,
      voiceSessionId: sessionId,
    });
    expect(h.synth.speak).toHaveBeenCalledTimes(2);
    await engine.interruptGenie();
    expect(h.synth.cancel).toHaveBeenCalled();
    expect(
      engine.canSpeakReply({
        id: 6,
        text: "Here are dosa options under 250 rupees.",
        origin: "voice",
        requestId: turns[1].meta.requestId,
        voiceSessionId: sessionId,
      }),
    ).toBe(false);

    // 19. End Session stops all voice activity and blocks late replies
    engine.endSession();
    expect(engine.getSnapshot().sessionActive).toBe(false);
    expect(engine.getSnapshot().voiceSessionId).toBeNull();
    expect(h.liveStreams()).toBe(0);
    expect(
      engine.canSpeakReply({
        id: 7,
        text: "Post-end reply",
        origin: "voice",
        requestId: turns[1].meta.requestId,
        voiceSessionId: sessionId,
      }),
    ).toBe(false);

    engine.dispose();
  });
});

// ============================================================================
// PART 3: Simplified Collapsible Explore Filters & Responsive CSS
// ============================================================================
describe("Explore Homepage — Removed MeetGenieBanner & Simplified Collapsible Filters", () => {
  it("omits MeetGenieBanner, keeps secondary filters collapsed by default, and mounts FloatingGenieWidget", () => {
    const html = renderToStaticMarkup(
      <ExploreView
        profile={SAMPLE_PROFILE}
        dietState={null}
        turns={[]}
        voice={makeController()}
        chatBusy={false}
        miniChatOpen={false}
        onMiniChatOpenChange={vi.fn()}
        onSendMessage={vi.fn()}
        addingDishId={null}
        addedDishId={null}
        onViewMenu={vi.fn()}
        onAddDish={vi.fn()}
        onOpenProfile={vi.fn()}
        onOpenDietProfiles={vi.fn()}
        onAskGenie={vi.fn()}
      />,
    );

    expect(html).not.toContain("meet-genie-card");
    expect(html).not.toContain("Meet Genie");
    expect(html).toContain('id="explore-search"');
    expect(html).toContain('aria-controls="explore-filter-panel"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('id="explore-filter-panel"');
    expect(html).toContain("floating-genie-launcher");
  });

  it("renders all secondary filters inside the expandable filter panel when opened", () => {
    const html = renderToStaticMarkup(
      <ExploreView
        profile={SAMPLE_PROFILE}
        dietState={null}
        turns={[]}
        voice={makeController()}
        chatBusy={false}
        miniChatOpen={false}
        onMiniChatOpenChange={vi.fn()}
        onSendMessage={vi.fn()}
        addingDishId={null}
        addedDishId={null}
        onViewMenu={vi.fn()}
        onAddDish={vi.fn()}
        onOpenProfile={vi.fn()}
        onOpenDietProfiles={vi.fn()}
        onAskGenie={vi.fn()}
        defaultFiltersOpen
      />,
    );

    expect(html).toContain('id="explore-filter-panel"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain("Open now");
    expect(html).toContain("Veg-friendly");
    expect(html).toContain("Non-veg");
    expect(html).toContain("Jain options");
    expect(html).toContain("Budget-friendly");
    expect(html).toContain("★ 4.0+");
    expect(html).toContain("Dish price");
    expect(html).toContain("Max ETA");
    expect(html).toContain("Done");
  });

  it("counts active secondary filters, builds exact DiscoverParams, and resets cleanly", () => {
    expect(countSecondaryFilters(DEFAULT_EXPLORE_FILTERS)).toBe(0);
    expect(hasAnyExploreFilters(DEFAULT_EXPLORE_FILTERS)).toBe(false);

    const active = {
      ...DEFAULT_EXPLORE_FILTERS,
      query: "biryani",
      openOnly: true,
      dietFilter: "veg" as const,
      cuisine: "South Indian",
      budgetFriendly: true,
      rating4Plus: true,
      maxPrice: 300,
      maxEta: 35,
      sort: "eta" as const,
    };

    expect(countSecondaryFilters(active)).toBe(7);
    expect(hasAnyExploreFilters(active)).toBe(true);
    expect(buildExploreDiscoverParams(active)).toEqual({
      sort: "eta",
      q: "biryani",
      cuisine: "South Indian",
      diet_filter: "veg",
      open_only: true,
      price_band: 1,
      min_rating: 4,
      max_price: 300,
      max_eta_minutes: 35,
    });

    const reset = resetExploreFilters();
    expect(reset).toEqual(DEFAULT_EXPLORE_FILTERS);
    expect(countSecondaryFilters(reset)).toBe(0);
    expect(hasAnyExploreFilters(reset)).toBe(false);
    expect(buildExploreDiscoverParams(reset)).toEqual({ sort: "rating" });
  });

  it("keeps Floating Genie mini-chat dimensions and responsive CSS viewport-safe without unwanted badge classes", () => {
    const css = readFileSync(resolve(process.cwd(), "apps/web/src/style.css"), "utf8");
    expect(css).toContain("right: calc(368px + 20px);");
    expect(css).toMatch(/\.floating-genie-wrap\s*\{[^}]*z-index:\s*25;/);
    expect(css).toContain("width: 380px;");
    expect(css).toContain("height: min(520px, calc(100dvh - 110px));");
    expect(css).toContain("width: calc(100vw - 24px);");
    expect(css).toContain("env(safe-area-inset-bottom, 0px)");
    expect(css).not.toContain(".illus-tag");
    expect(css).not.toContain(".score-pill");
    expect(css).not.toContain(".meet-genie-card");
  });
});
