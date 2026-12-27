// Frontend UI + Voice/Text Parity Integration Tests for Group Ordering & Weather/Time Suggestions
// Covers items 57, 63–67.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ContextualSuggestionsResult, GroupOrder, Profile, VoiceTranscribeResult } from "../src/api.ts";
import { ContextualSuggestionsView } from "../src/components/ContextualSuggestions.tsx";
import { GroupOrderView } from "../src/components/GroupOrderView.tsx";
import {
  ContinuousVoiceEngine,
  VOICE_INACTIVITY_ENDED_MESSAGE,
  type VoiceSubmissionMeta,
} from "../src/lib/continuousVoiceEngine.ts";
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

const SAMPLE_CONTEXTUAL: ContextualSuggestionsResult = {
  city: "Bengaluru",
  daypart: { id: "dinner", label: "Dinner time", ist_time_label: "7:30 PM IST", ist_minutes: 1170 },
  headline: "Good for right now in Bengaluru",
  subtitle: "Dinner time (7:30 PM IST) · Rain, 21.2°C",
  weather: {
    city: "Bengaluru",
    temperature_c: 21.2,
    apparent_temperature_c: 21.5,
    precipitation_mm: 2.8,
    relative_humidity: 86,
    weather_code: 61,
    condition_label: "Rain",
    weather_bucket: "rainy",
    observed_at: "2026-12-22T19:30+05:30",
    source: "open-meteo",
    is_stale: false,
    attribution: { label: "Weather data by Open-Meteo", url: "https://open-meteo.com/" },
  },
  weather_mode: "live",
  recommendations: [
    {
      dish_id: "D0001",
      name: "Mysore Masala Dosa (Regular)",
      price: 343,
      veg_type: "veg",
      jain_friendly: false,
      spice_level: 2,
      allergens: [],
      rating: 4.6,
      eta_minutes: 28,
      restaurant_id: "R001",
      restaurant_name: "Chaat Hub 1",
      cuisine: "South Indian",
      open_hours: "10:00-23:00",
      reason: "Hearty dinner pick · Comforting choice for rain",
    },
  ],
  empty_reason: null,
};

const SAMPLE_GROUP: GroupOrder = {
  group_id: "11111111-1111-1111-1111-111111111111",
  status: "OPEN",
  revision: 3,
  viewer_role: "HOST",
  is_host: true,
  restaurant: {
    restaurant_id: "R001",
    name: "Chaat Hub 1",
    city: "Bengaluru",
    cuisine: "South Indian",
    rating: 4.5,
    open_hours: "10:00-23:00",
    accepting_orders: true,
  },
  group_budget: 1200,
  currency: "INR",
  combined_total: 523,
  total_item_count: 2,
  requires_big_order_ack: false,
  delivery_to: { label: "Indiranagar, Bengaluru", approximate: false },
  eta: { minutes: 32, prep_minutes: 20, travel_minutes: 12, approximate: false },
  participants: [
    {
      user_id: "u-host",
      display_label: "host (Host)",
      role: "HOST",
      is_self: true,
      joined_at: "2026-12-22T13:30:00.000Z",
      item_count: 1,
      subtotal: 343,
      personal_budget: 500,
      has_blocked_items: false,
      items: [
        { item_id: "i1", dish_id: "D0001", name: "Mysore Masala Dosa (Regular)", quantity: 1, unit_price: 343, line_total: 343, veg_type: "veg", is_available: true },
      ],
    },
    {
      user_id: "u-friend",
      display_label: "friend1",
      role: "MEMBER",
      is_self: false,
      joined_at: "2026-12-22T13:31:00.000Z",
      item_count: 1,
      subtotal: 180,
      has_blocked_items: false,
      items: [
        { item_id: "i2", dish_id: "D0004", name: "Idli Sambar (Regular)", quantity: 1, unit_price: 180, line_total: 180, veg_type: "veg", is_available: true },
      ],
    },
  ],
  blocked_reasons: [],
  warnings: [],
  invite_expires_at: "2026-12-22T14:30:00.000Z",
  invite_active: true,
  expires_at: "2026-12-22T15:30:00.000Z",
  locked_at: null,
  order_id: null,
  order: null,
  invite_url: "http://localhost:3001/group/grp_example_token",
};

function makeVoiceHarness() {
  let amplitude = 0;
  const utterances: MockUtterance[] = [];
  const getUserMedia = vi.fn(async () => {
    const track = { kind: "audio", stop: vi.fn(), onended: null } as unknown as MediaStreamTrack;
    return { getTracks: () => [track] } as unknown as MediaStream;
  });
  const AudioContextCtor = class FakeAudioContext {
    state = "running";
    close = vi.fn(async () => { this.state = "closed"; });
    createMediaStreamSource = vi.fn(() => ({ connect: vi.fn() }));
    createAnalyser = vi.fn(() => ({
      fftSize: 256,
      getByteTimeDomainData: (arr: Uint8Array) => {
        const d = Math.round(amplitude * 127);
        for (let i = 0; i < arr.length; i++) arr[i] = i % 2 === 0 ? 128 + d : 128 - d;
      },
    }));
  } as unknown as typeof AudioContext;
  class FakeMR {
    static isTypeSupported = vi.fn((m: string) => m === "audio/webm;codecs=opus");
    state: RecordingState = "inactive";
    ondataavailable: ((e: BlobEvent) => void) | null = null;
    onstop: ((e: Event) => void) | null = null;
    onerror: ((e: Event) => void) | null = null;
    start = vi.fn(() => { this.state = "recording"; });
    stop = vi.fn(() => {
      this.state = "inactive";
      this.ondataavailable?.({ data: new Blob(["bonus_voice_audio_1234567890"], { type: "audio/webm" }) } as BlobEvent);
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
    getVoices: vi.fn(() => [{ name: "Rishi", lang: "en-IN", default: true, localService: true, voiceURI: "rishi" } as SpeechSynthesisVoice]),
    speak: vi.fn((u: MockUtterance) => { utterances.push(u); u.onstart?.(); }),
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
  return { recorder, speaker, utterances, setAmp: (a: number) => { amplitude = a; } };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Bonus Features Frontend UI & Voice/Text Isolation (items 57, 63–67)", () => {
  it("57. renders homepage contextual suggestions with Open-Meteo CC BY 4.0 attribution and time-only fallback", () => {
    const html = renderToStaticMarkup(
      <ContextualSuggestionsView
        data={SAMPLE_CONTEXTUAL}
        loading={false}
        dismissed={false}
        onRefresh={vi.fn()}
        onDismiss={vi.fn()}
        onRestore={vi.fn()}
        onViewMenu={vi.fn()}
        onAskGenie={vi.fn()}
      />,
    );
    expect(html).toContain("Good for right now in Bengaluru");
    expect(html).toContain("Dinner time");
    expect(html).toContain("Rain · 21.2°C");
    expect(html).toContain("Mysore Masala Dosa (Regular)");
    expect(html).toContain("Weather data by Open-Meteo");
    expect(html).toContain("https://open-meteo.com/");

    // Time-only fallback omits weather pill and attribution without fabricating weather
    const timeOnlyHtml = renderToStaticMarkup(
      <ContextualSuggestionsView
        data={{ ...SAMPLE_CONTEXTUAL, weather: null, weather_mode: "time_only" }}
        loading={false}
        dismissed={false}
        onRefresh={vi.fn()}
        onDismiss={vi.fn()}
        onRestore={vi.fn()}
        onViewMenu={vi.fn()}
        onAskGenie={vi.fn()}
      />,
    );
    expect(timeOnlyHtml).toContain("Dinner time");
    expect(timeOnlyHtml).not.toContain("Weather data by Open-Meteo");
  });

  it("renders GroupOrderView with shareable invite link, per-participant subtotals, combined total, and Lock Group CTA", () => {
    const html = renderToStaticMarkup(
      <GroupOrderView
        initialGroup={SAMPLE_GROUP}
        pendingInviteToken={null}
        onConsumePendingInvite={vi.fn()}
        onOrderUpdated={vi.fn()}
        onBrowseExplore={vi.fn()}
      />,
    );
    expect(html).toContain("Chaat Hub 1");
    expect(html).toContain("http://localhost:3001/group/grp_example_token");
    expect(html).toContain("Copy Invite Link");
    expect(html).toContain("host (Host)");
    expect(html).toContain("friend1");
    expect(html).toContain("₹523");
    expect(html).toContain("Lock Group");
  });

  it("63–67. text & voice weather/group conversations keep text silent, bind voice TTS to active session, and preserve 20s inactivity timeout", async () => {
    vi.useFakeTimers();
    const h = makeVoiceHarness();
    const submitted: { text: string; meta: VoiceSubmissionMeta }[] = [];
    const transcribeFn = vi.fn(async (): Promise<VoiceTranscribeResult> => ({
      transcript: "What should I eat on a rainy evening in Bengaluru?",
      english_text: "What should I eat on a rainy evening in Bengaluru?",
      detected_language: "en-IN",
      confidence: 0.96,
      low_confidence: false,
      confirm_intent: "none",
      language: { detected_language: "en-IN", script: "latin", code_switched: false, reliable: true, provider_confidence: 0.96, note: null },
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

    await engine.startSession();
    const sid = engine.getSnapshot().voiceSessionId!;
    h.setAmp(0.2);
    await vi.advanceTimersByTimeAsync(250);
    h.setAmp(0.0);
    await vi.advanceTimersByTimeAsync(1800);
    expect(submitted).toHaveLength(1);

    // 65. Text-originated response remains completely silent
    engine.handleAssistantReply({
      id: 201,
      text: "Text reply about group ordering or rainy dinner.",
      origin: "text",
      requestId: "txt_group_1",
      voiceSessionId: null,
    });
    expect(h.utterances).toHaveLength(0);

    // 66. Voice-originated response speaks via TTS when bound to active session + requestId
    engine.handleAssistantReply({
      id: 202,
      text: "For this rainy evening in Bengaluru, Chaat Hub 1 has Mysore Masala Dosa for ₹343.",
      origin: "voice",
      requestId: submitted[0].meta.requestId,
      voiceSessionId: sid,
    });
    expect(h.utterances).toHaveLength(1);

    // 67. 20-second post-response inactivity timeout remains functional
    h.utterances[0].onend?.();
    await vi.advanceTimersByTimeAsync(100);
    expect(engine.getSnapshot().state).toBe("listening");
    await vi.advanceTimersByTimeAsync(20_100);
    expect(engine.getSnapshot().sessionActive).toBe(false);
    expect(engine.getSnapshot().inactivityNotice).toBe(VOICE_INACTIVITY_ENDED_MESSAGE);
    engine.dispose();
  });
});
