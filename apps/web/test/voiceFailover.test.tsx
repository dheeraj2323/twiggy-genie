// Frontend SSE Failover, Recovery UI, and Voice Assistant Continuity Tests (Part 11 items 22-31).
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chat, type Event, type Profile, type VoiceTranscribeResult } from "../src/api.ts";
import { FloatingGenieWidgetView } from "../src/components/FloatingGenieWidget.tsx";
import type { VoiceController } from "../src/components/VoiceAssistantBar.tsx";
import type { ChatTurn } from "../src/lib/chatTypes.ts";
import {
  ContinuousVoiceEngine,
  VOICE_INACTIVITY_ENDED_MESSAGE,
  type VoiceSubmissionMeta,
} from "../src/lib/continuousVoiceEngine.ts";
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

function makeIdleVoiceController(): VoiceController {
  return {
    state: "idle",
    sessionActive: false,
    voiceSessionId: null,
    activeVoiceRequestId: null,
    muted: false,
    recordingSupport: { supported: true, mimeType: "audio/webm", reason: null },
    ttsSupported: true,
    level: 0,
    elapsedSec: 0,
    silentHint: false,
    transcript: "",
    englishText: null,
    languageHint: "auto",
    detectedLanguage: "en-IN",
    speechLang: "en-IN",
    voiceResolution: null,
    languageAnalysis: null,
    validation: null,
    clarificationPrompt: null,
    confidence: null,
    lowConfidence: false,
    confirmationHold: false,
    autoSpeak: true,
    silenceDurationMs: 1500,
    error: "",
    recoveryNote: null,
    inactivityRemainingSec: null,
    inactivityNotice: null,
    metrics: null,
    setLanguageHint: vi.fn(),
    setSpeechLang: vi.fn(),
    setAutoSpeak: vi.fn(),
    setSilenceDurationMs: vi.fn(),
    setTranscript: vi.fn(),
    startSession: vi.fn(async () => {}),
    endSession: vi.fn(),
    toggleMute: vi.fn(),
    interruptGenie: vi.fn(async () => {}),
    resumeListening: vi.fn(async () => {}),
    startRecording: vi.fn(async () => {}),
    stopRecording: vi.fn(),
    cancelVoice: vi.fn(),
    stopSpeaking: vi.fn(),
    speakText: vi.fn(),
    submitTranscript: vi.fn(async () => {}),
    useEnglishInterpretation: vi.fn(),
    recordToolDuration: vi.fn(),
  } as unknown as VoiceController;
}

function makeVoiceHarness() {
  let amplitude = 0;
  let liveStreams = 0;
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
        }
      }),
      onended: null,
    } as unknown as MediaStreamTrack;
    return { getTracks: () => [track] } as unknown as MediaStream;
  });

  const AudioContextCtor = class FakeAudioContext {
    state = "running";
    close = vi.fn(async () => { this.state = "closed"; });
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
    start = vi.fn(() => { this.state = "recording"; });
    stop = vi.fn(() => {
      this.state = "inactive";
      this.ondataavailable?.({ data: new Blob(["voice_failover_audio_1234567890"], { type: "audio/webm" }) } as BlobEvent);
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
    setAmp: (a: number) => { amplitude = a; },
  };
}

function makeSseResponse(events: object[]): Response {
  const payload = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(payload));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Frontend SSE failover & recovery UI (items 22-24)", () => {
  it("22 & 24. SSE chat() receives complete fallback response and subtle failover notice in strict order", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        makeSseResponse([
          { type: "conversation", id: "11111111-1111-1111-1111-111111111111" },
          { type: "message", text: "Here are open vegetarian restaurants in Bengaluru." },
          {
            type: "done",
            provider: "gemini",
            model: "gemini-3.8-flash",
            failover_used: true,
            failover_notice: "Genie switched to an alternative AI model to continue your request.",
          },
        ]),
      ),
    );

    const received: Event[] = [];
    await chat("Find vegetarian restaurants", null, (e) => received.push(e));
    expect(received.map((e) => e.type)).toEqual(["conversation", "message", "done"]);
    const done = received[2] as Extract<Event, { type: "done" }>;
    expect(done.failover_used).toBe(true);
    expect(done.failover_notice).toBe("Genie switched to an alternative AI model to continue your request.");

    // Verify subtle failover notice renders cleanly without alarming error styling
    const turns: ChatTurn[] = [
      { id: 1, who: "user", text: "Find vegetarian restaurants", tools: [] },
      {
        id: 2,
        who: "genie",
        userQuery: "Find vegetarian restaurants",
        text: "Here are open vegetarian restaurants in Bengaluru.",
        failoverNotice: done.failover_notice,
        tools: [],
      },
    ];
    const html = renderToStaticMarkup(
      <FloatingGenieWidgetView
        profile={SAMPLE_PROFILE}
        turns={turns}
        voice={makeIdleVoiceController()}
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
    expect(html).toContain("Here are open vegetarian restaurants in Bengaluru.");
    expect(html).toContain("Genie switched to an alternative AI model to continue your request.");
    expect(html).not.toContain("Try again");
  });

  it("23. SSE all-provider error delivers recoverable message + Try again button (and hides retry when unsafe)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        makeSseResponse([
          { type: "conversation", id: "22222222-2222-2222-2222-222222222222" },
          {
            type: "error",
            code: "LLM_QUOTA_EXHAUSTED",
            message: "Genie is temporarily unavailable. Your cart and current order information are safe. Please try again shortly.",
            recoverable: true,
            can_retry: true,
          },
          { type: "done", provider: "gemini", model: "gemini-3.5-flash-lite" },
        ]),
      ),
    );

    const received: Event[] = [];
    await chat("Suggest South Indian food", null, (e) => received.push(e));
    const err = received.find((e) => e.type === "error") as Extract<Event, { type: "error" }>;
    expect(err.recoverable).toBe(true);
    expect(err.can_retry).toBe(true);
    expect(err.message).toBe("Genie is temporarily unavailable. Your cart and current order information are safe. Please try again shortly.");

    // Recoverable non-mutating error renders Try again button
    const htmlRetryable = renderToStaticMarkup(
      <FloatingGenieWidgetView
        profile={SAMPLE_PROFILE}
        turns={[
          { id: 1, who: "user", text: "Suggest South Indian food", tools: [] },
          { id: 2, who: "genie", userQuery: "Suggest South Indian food", text: err.message, error: true, retryable: true, tools: [] },
        ]}
        voice={makeIdleVoiceController()}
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
    expect(htmlRetryable).toContain("Genie is temporarily unavailable. Your cart and current order information are safe.");
    expect(htmlRetryable).toContain("Try again");

    // Non-retryable error (after mutating tool) must NOT render blind Try again button
    const htmlNonRetryable = renderToStaticMarkup(
      <FloatingGenieWidgetView
        profile={SAMPLE_PROFILE}
        turns={[
          { id: 1, who: "user", text: "Add dosa", tools: [] },
          { id: 2, who: "genie", userQuery: "Add dosa", text: err.message, error: true, retryable: false, tools: [] },
        ]}
        voice={makeIdleVoiceController()}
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
    expect(htmlNonRetryable).not.toContain("Try again");
  });
});

describe("Voice Assistant continuity across provider failover (items 25-31)", () => {
  it("25, 26, 27, 28, 29, 30, 31. voice fallback speaks via TTS, keeps text silent, resumes listening, preserves 20s timeout, barge-in, End Session, and exactly-once requests", async () => {
    vi.useFakeTimers();
    const h = makeVoiceHarness();
    const submitted: { text: string; meta: VoiceSubmissionMeta }[] = [];
    const navCoordinator = new VoiceNavigationCoordinator();

    const transcribeFn = vi.fn(async (): Promise<VoiceTranscribeResult> => ({
      transcript: "Find vegetarian dosa restaurants",
      english_text: "Find vegetarian dosa restaurants",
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
        // 31. Exactly-once request claim check
        expect(navCoordinator.claimRequest(meta.requestId)).toBe(true);
        expect(navCoordinator.claimRequest(meta.requestId)).toBe(false);
        submitted.push({ text, meta });
      },
    });

    await engine.startSession();
    expect(engine.getSnapshot().state).toBe("listening");
    const sessionId = engine.getSnapshot().voiceSessionId!;

    // Speech onset + 1.5s silence -> automatic transcription -> automatic submission
    h.setAmp(0.2);
    await vi.advanceTimersByTimeAsync(250);
    h.setAmp(0.0);
    await vi.advanceTimersByTimeAsync(1800);
    expect(submitted).toHaveLength(1);
    const req1 = submitted[0].meta;
    expect(req1.origin).toBe("voice");
    expect(req1.voiceSessionId).toBe(sessionId);

    // 27. Text-originated fallback reply arriving during active voice session MUST stay silent!
    engine.handleAssistantReply({
      id: 99,
      text: "This is a text-originated fallback reply",
      origin: "text",
      requestId: "txt_1",
      voiceSessionId: null,
    });
    expect(h.utterances).toHaveLength(0);

    // 25 & 26. Voice-originated fallback reply speaks via TTS!
    engine.handleAssistantReply({
      id: 100,
      text: "Fallback model found Green Leaf Dosa open now in Bengaluru.",
      origin: "voice",
      requestId: req1.requestId,
      voiceSessionId: sessionId,
    });
    expect(h.utterances).toHaveLength(1);
    expect(h.utterances[0].text).toContain("Green Leaf Dosa");
    expect(engine.getSnapshot().state).toBe("speaking");

    // 28. Finishing TTS automatically resumes listening and keeps session active
    h.utterances[0].onend?.();
    await vi.advanceTimersByTimeAsync(100);
    expect(engine.getSnapshot().sessionActive).toBe(true);
    expect(engine.getSnapshot().state).toBe("listening");
    expect(engine.getSnapshot().inactivityRemainingSec).toBe(20);

    // 29. 20-second inactivity timeout still terminates the session cleanly
    await vi.advanceTimersByTimeAsync(20_100);
    expect(engine.getSnapshot().sessionActive).toBe(false);
    expect(engine.getSnapshot().state).toBe("idle");
    expect(engine.getSnapshot().inactivityNotice).toBe(VOICE_INACTIVITY_ENDED_MESSAGE);
    expect(h.liveStreams()).toBe(0);

    // 30. Interruption (barge-in) and End Session work cleanly during fallback TTS
    await engine.startSession();
    const sessionId2 = engine.getSnapshot().voiceSessionId!;
    await engine.submitTranscript("Check my order status");
    const req2 = submitted[1].meta;
    engine.handleAssistantReply({
      id: 101,
      text: "Your order is being prepared.",
      origin: "voice",
      requestId: req2.requestId,
      voiceSessionId: sessionId2,
    });
    expect(engine.getSnapshot().state).toBe("speaking");
    await engine.interruptGenie();
    expect(h.synth.cancel).toHaveBeenCalled();
    expect(engine.getSnapshot().state).toBe("listening");

    engine.endSession();
    expect(engine.getSnapshot().sessionActive).toBe(false);
    expect(engine.getSnapshot().state).toBe("idle");
    expect(h.liveStreams()).toBe(0);
    engine.dispose();
  });

  it("23 (voice). all-provider failure exits thinking state cleanly without getting stuck", async () => {
    const h = makeVoiceHarness();
    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      relistenDelayMs: 50,
      onSubmitTranscript: async () => {
        engine.setExternalContext({ chatBusy: true, expectingConfirmation: false });
        engine.setExternalContext({ chatBusy: false, expectingConfirmation: false });
      },
    });
    await engine.startSession();
    await engine.submitTranscript("Suggest biryani");
    expect(engine.getSnapshot().state).toBe("idle");
    expect(engine.getSnapshot().state).not.toBe("thinking");
    expect(engine.getSnapshot().state).not.toBe("speaking");
    expect(h.utterances).toHaveLength(0);
    engine.endSession();
    engine.dispose();
  });
});
