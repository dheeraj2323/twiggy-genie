// Comprehensive 20-point regression suite verifying automatic submission of valid
// high-confidence voice utterances without unnecessary transcript/quantity confirmation,
// stale clarification cleanup, preserved explicit order confirmation, TTS, inactivity timeout,
// and strict voice/text isolation.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { validateVoiceUtterance } from "../../server/src/domain/voiceIntelligence.ts";
import { FloatingGenieWidgetView } from "../src/components/FloatingGenieWidget.tsx";
import { VoiceAssistantBar, type VoiceController } from "../src/components/VoiceAssistantBar.tsx";
import {
  ContinuousVoiceEngine,
  DEFAULT_LOW_CONFIDENCE_THRESHOLD,
  VOICE_INACTIVITY_ENDED_MESSAGE,
  type VoiceSubmissionMeta,
} from "../src/lib/continuousVoiceEngine.ts";
import { VoiceRecorder } from "../src/lib/voiceRecorder.ts";
import { voiceCheckoutPrompt } from "../src/lib/voiceCheckout.ts";
import { VoiceSpeaker } from "../src/lib/voiceSpeech.ts";
import type { Preview, Profile, VoiceTranscribeResult } from "../src/api.ts";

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
  user_id: "usr-autosubmit-test",
  email: "auto@twiggy.test",
  name: "Auto Tester",
  city: "Bengaluru",
  diet: "veg",
  allergens: [],
  address: { label: "Home", line: "Indiranagar", lat: 12.97, lng: 77.64 },
};

function makeHarness() {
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
      this.ondataavailable?.({ data: new Blob(["voice_auto_submit_audio_1234567890"], { type: "audio/webm" }) } as BlobEvent);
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

function readyTranscribe(transcript: string, confidence = 0.98): VoiceTranscribeResult {
  return {
    transcript,
    english_text: transcript,
    detected_language: "en-IN",
    confidence,
    low_confidence: false,
    confirm_intent: "none",
    language: {
      detected_language: "en-IN",
      script: "latin",
      code_switched: false,
      reliable: true,
      provider_confidence: confidence,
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
  return {
    ...engine.getSnapshot(),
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

async function speakUtterance(h: ReturnType<typeof makeHarness>) {
  h.setAmp(0.32);
  await vi.advanceTimersByTimeAsync(250);
  h.setAmp(0);
  await vi.advanceTimersByTimeAsync(1600);
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Hands-free transcript handoff", () => {
  function setup(transcribeFn: () => Promise<VoiceTranscribeResult>) {
    vi.useFakeTimers();
    const h = makeHarness();
    const submit = vi.fn(async (_text: string, _meta: VoiceSubmissionMeta) => {});
    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder, speaker: h.speaker, transcribeFn, onSubmitTranscript: submit,
    });
    return { h, engine, submit };
  }

  function orderPrompt(turn: number, big = false) {
    const preview = {
      restaurant: { name: "Dosa House" }, items: [{ quantity: 6, name: "Masala Dosa" }],
      total: 2058, expires_at: new Date(Date.now() + 300_000).toISOString(),
    } as Preview;
    return voiceCheckoutPrompt({ type: "preview", preview, big_order_step: big, preview_turn: turn }, "conversation")!;
  }

  function checkoutSession(answer = "Yes", confidence = 1, intent: "yes" | "no" | "none" = "yes") {
    let first = true;
    return setup(async () => {
      if (first) {
        first = false;
        return readyTranscribe("Order six dosas");
      }
      const res = readyTranscribe(answer, confidence);
      res.confirm_intent = intent;
      res.validation = validateVoiceUtterance({
        transcript: answer, englishText: answer, language: res.language!,
        expectingConfirmation: true, providerAffirmative: intent === "yes", providerNegative: intent === "no",
        catalogue: { restaurants: [], dishes: [] },
      });
      return res;
    });
  }

  it("accepts the screenshot's 100% Yes without a tap, with a new prompt and fresh recording for the large order", async () => {
    const { h, engine, submit } = checkoutSession();
    const states: string[] = [];
    engine.subscribe(() => states.push(engine.getSnapshot().state));
    await engine.startSession();
    await speakUtterance(h);
    expect(submit.mock.calls[0][1].voicePreview).toBeNull();
    for (const turn of [1, 2]) {
      const { text, preview } = orderPrompt(turn, turn === 2);
      const meta = submit.mock.calls[turn - 1][1];
      engine.setExternalContext({ chatBusy: false, expectingConfirmation: true, currentVoicePreview: preview });
      engine.handleAssistantReply({ ...meta, id: turn, text, preview });
      const utterance = h.utterances[turn - 1];
      expect(utterance.text).toContain("6 Masala Dosa");
      expect(utterance.text).toContain("2058 rupees");
      expect(utterance.text).toContain(turn === 1 ? "Say yes to place" : "Say yes again");
      expect(h.liveStreams()).toBe(0);
      utterance.onend?.();
      await vi.advanceTimersByTimeAsync(350);
      expect(submit).toHaveBeenCalledTimes(turn);
      await speakUtterance(h);
      expect(submit).toHaveBeenCalledTimes(turn + 1);
      expect(submit.mock.calls[turn][0]).toBe("Yes");
      expect(submit.mock.calls[turn][1].voicePreview).toBe(preview);
      expect(engine.getSnapshot().state).toBe("thinking");
      expect(renderToStaticMarkup(<VoiceAssistantBar voice={toMockController(engine)} />)).not.toContain("Send to Genie");
    }
    expect(states).not.toContain("transcript_ready");
    expect(states).not.toContain("waiting_for_clarification");
    expect(h.maxConcurrentStreams()).toBe(1);
    engine.dispose();
  });

  it("accepts Yes after a visible current preview when voice playback is off", async () => {
    const { h, engine, submit } = checkoutSession("Yes", 1, "none");
    await engine.startSession();
    engine.setAutoSpeak(false);
    await speakUtterance(h);
    const prompt = orderPrompt(1);
    engine.setExternalContext({ chatBusy: false, expectingConfirmation: true, currentVoicePreview: prompt.preview });
    engine.handleAssistantReply({ ...submit.mock.calls[0][1], id: 1, ...prompt });
    await vi.advanceTimersByTimeAsync(350);
    await speakUtterance(h);
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls[1][1].voicePreview).toBe(prompt.preview);
    expect(h.utterances).toHaveLength(0);
    engine.dispose();
  });

  it.each(["interrupted", "cancelled", "stalled", "expired", "replaced", "low confidence", "contradiction", "question", "modification", "unrelated affirmative"])(
    "does not automatically approve an order on %s", async (scenario) => {
      const text = scenario === "question" ? "Yes?" : scenario === "modification" ? "Yes but add fries"
        : scenario === "unrelated affirmative" ? "Okay" : "Yes";
      const { h, engine, submit } = checkoutSession(text, scenario === "low confidence" ? 0.8 : 1,
        scenario === "contradiction" ? "no" : "yes");
      await engine.startSession();
      await speakUtterance(h);
      const prompt = orderPrompt(1);
      if (scenario === "expired") prompt.preview.expiresAt = Date.now() + 100;
      const context = { chatBusy: false, expectingConfirmation: true, currentVoicePreview: prompt.preview };
      engine.setExternalContext(context);
      engine.handleAssistantReply({ ...submit.mock.calls[0][1], id: 1, ...prompt });
      if (scenario === "interrupted") await engine.interruptGenie();
      else if (scenario === "cancelled") h.utterances[0].onerror?.({ error: "canceled" });
      else if (scenario === "stalled") {
        await vi.advanceTimersByTimeAsync(50_000);
        h.utterances[0].onend?.(); // a stale end must never arm checkout
      }
      else h.utterances[0].onend?.();
      await vi.advanceTimersByTimeAsync(350);
      if (scenario === "replaced") engine.setExternalContext({ ...context, currentVoicePreview: orderPrompt(2).preview });
      await speakUtterance(h);
      expect(submit).toHaveBeenCalledTimes(1);
      expect(engine.getSnapshot().confirmationHold).toBe(true);
      engine.dispose();
    },
  );

  it("uses real validation across consecutive turns, clears preview questions and holds an unbound approval", async () => {
    const phrases = ["Hello", "Suggest something nice to eat", "Track my order", "What is the total?", "yes"];
    let i = 0;
    const { h, engine, submit } = setup(async () => {
      const res = readyTranscribe(phrases[i]);
      res.validation = validateVoiceUtterance({
        transcript: res.transcript, englishText: res.english_text, language: res.language!,
        expectingConfirmation: i >= 3, catalogue: {
          restaurants: [], dishes: [{ id: "1", name: "Lemon Rice", restaurant_name: "Sample" }],
        },
      });
      return res;
    });
    const states: string[] = [];
    engine.subscribe(() => states.push(engine.getSnapshot().state));
    await engine.startSession();
    for (; i < 4; i++) {
      engine.setExternalContext({ chatBusy: false, expectingConfirmation: i >= 3 });
      await speakUtterance(h);
      expect(submit).toHaveBeenCalledTimes(i + 1);
      const [text, meta] = submit.mock.calls[i];
      expect(text).toBe(phrases[i]);
      expect(meta.origin).toBe("voice");
      engine.handleAssistantReply({ ...meta, id: i + 1, text: "Here you go." });
      h.utterances[i].onend?.();
      await vi.advanceTimersByTimeAsync(350);
      expect(engine.getSnapshot().state).toBe("listening");
    }
    expect(states).not.toContain("transcript_ready");
    expect(states).not.toContain("waiting_for_clarification");
    await speakUtterance(h);
    await vi.advanceTimersByTimeAsync(5000);
    expect(submit).toHaveBeenCalledTimes(4);
    expect(engine.getSnapshot().confirmationHold).toBe(true);
    expect(h.maxConcurrentStreams()).toBe(1);
    engine.dispose();
  });

  it.each(["missing clearance", "new preview", "provider affirmative"])("keeps a preview held on %s", async (scenario) => {
    const { h, engine, submit } = setup(async () => {
      const response = readyTranscribe("yes");
      if (scenario === "new preview") engine.setExternalContext({ chatBusy: false, expectingConfirmation: true });
      if (scenario === "provider affirmative") {
        response.validation!.preview_non_confirmation = true;
        response.confirm_intent = "yes";
      }
      return response;
    });
    engine.setExternalContext({ chatBusy: false, expectingConfirmation: scenario !== "new preview" });
    await engine.startSession();
    await speakUtterance(h);
    await vi.advanceTimersByTimeAsync(5000);
    expect(submit).not.toHaveBeenCalled();
    expect(engine.getSnapshot().confirmationHold).toBe(true);
    expect(h.utterances).toHaveLength(0);
    engine.dispose();
  });

  it("only uses a fresh recording after a dish clarification and restores the inactivity timeout", async () => {
    const res = readyTranscribe("Order panir briyani");
    res.validation = { ...res.validation!, status: "clarify", reasons: ["AMBIGUOUS_DISH"] };
    const { h, engine, submit } = setup(async () => res);
    await engine.startSession();
    await speakUtterance(h);
    expect(engine.getSnapshot().state).toBe("waiting_for_clarification");
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.utterances[0].text).toContain("full dish name");
    h.utterances[0].onend?.();
    await vi.advanceTimersByTimeAsync(350);
    expect(engine.getSnapshot().state).toBe("listening");
    expect(h.liveStreams()).toBe(1);
    await vi.advanceTimersByTimeAsync(20000);
    expect(engine.getSnapshot().inactivityNotice).toBe(VOICE_INACTIVITY_ENDED_MESSAGE);
    expect(h.liveStreams()).toBe(0);
    expect(submit).not.toHaveBeenCalled();
    engine.dispose();
  });

  it("asks once for a fresh utterance without reading or sending uncertain words, then forwards only the clear repeat", async () => {
    let attempt = 0;
    const { h, engine, submit } = setup(async () =>
      attempt++ === 0 ? readyTranscribe("mumbled words", 0.4) : readyTranscribe("Find a dosa place"));
    await engine.startSession();
    await speakUtterance(h);
    expect(renderToStaticMarkup(<VoiceAssistantBar voice={toMockController(engine)} />)).not.toContain("Send to Genie");
    await vi.advanceTimersByTimeAsync(3000);
    expect(submit).not.toHaveBeenCalled();
    expect(h.liveStreams()).toBe(0);
    expect(h.utterances).toHaveLength(1);
    expect(h.utterances[0].text).not.toContain("mumbled words");
    h.utterances[0].onend?.();
    await vi.advanceTimersByTimeAsync(350);
    expect(engine.getSnapshot().state).toBe("listening");
    await speakUtterance(h);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0][0]).toBe("Find a dosa place");
    engine.dispose();
  });

  it.each(["end", "mute", "edit", "busy"])("cancels a pending voice retry on %s", async (action) => {
    const { h, engine, submit } = setup(async () => readyTranscribe("uncertain", 0.35));
    await engine.startSession();
    await speakUtterance(h);
    if (action === "end") engine.endSession();
    if (action === "mute") await engine.toggleMute();
    if (action === "edit") engine.setTranscript("Edited manually");
    if (action === "busy") engine.setExternalContext({ chatBusy: true, expectingConfirmation: false });
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.utterances).toHaveLength(0);
    expect(h.liveStreams()).toBe(0);
    expect(submit).not.toHaveBeenCalled();
    engine.dispose();
  });

  it("falls back to editing after a second unclear utterance instead of looping", async () => {
    const { h, engine, submit } = setup(async () => readyTranscribe("uncertain", 0.3));
    await engine.startSession();
    engine.setAutoSpeak(false);
    await speakUtterance(h);
    await vi.advanceTimersByTimeAsync(3000);
    expect(engine.getSnapshot().state).toBe("listening");
    await speakUtterance(h);
    await vi.advanceTimersByTimeAsync(5000);
    expect(engine.getSnapshot().state).toBe("transcript_ready");
    expect(renderToStaticMarkup(<VoiceAssistantBar voice={toMockController(engine)} />)).toContain("Send to Genie");
    expect(submit).not.toHaveBeenCalled();
    expect(h.utterances).toHaveLength(0);
    expect(h.liveStreams()).toBe(0);
    engine.dispose();
  });
});

describe("Automatic Submission of Valid Voice Utterances (Items 1–20)", () => {
  it("auto-submits exact screenshot sentence & all natural recommendation/ordering requests without confirmation card, speaks Genie replies, resumes listening, preserves 20s timeout, and creates zero duplicate streams (Items 1–5, 10–13, 19–20)", async () => {
    vi.useFakeTimers();
    expect(DEFAULT_LOW_CONFIDENCE_THRESHOLD).toBe(0.65);

    const h = makeHarness();
    const submitted: { text: string; meta: VoiceSubmissionMeta }[] = [];

    const utterancesToTest: { res: VoiceTranscribeResult; reply: string }[] = [
      // 2 & 3. Exact screenshot sentence at 98% confidence — even if legacy AMBIGUOUS_QUANTITY were attached, MUST auto-submit!
      {
        res: {
          ...readyTranscribe("Hey Jenny, suggest me some restaurants that are available right now.", 0.98),
          validation: {
            status: "clarify",
            reasons: ["AMBIGUOUS_QUANTITY"],
            clarification_prompt: "The quantity sounded unclear. How many portions would you like?",
            matched_dishes: [],
            matched_restaurants: [],
            ambiguous_quantity: true,
            incomplete_utterance: false,
            requires_explicit_confirmation: false,
          },
        },
        reply: "Chaat Hub 1 and Sweet Corner 85 are available right now in Bengaluru.",
      },
      // 1. Standard vegetarian recommendation
      {
        res: readyTranscribe("Find me vegetarian restaurants in Bengaluru.", 0.96),
        reply: "Here are vegetarian restaurants in Bengaluru.",
      },
      // 4 & 5. Ordering request without quantity -> auto-submits, then Genie asks conversationally!
      {
        res: readyTranscribe("Add biryani to my cart.", 0.95),
        reply: "How many portions of Veg Biryani would you like?",
      },
      // Explicit quantity ordering request -> auto-submits!
      {
        res: readyTranscribe("I want to order two chicken biryanis.", 0.97),
        reply: "I checked chicken biryani options for you.",
      },
    ];

    let idx = 0;
    const transcribeFn = vi.fn(async () => utterancesToTest[idx++].res);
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

    for (let i = 0; i < utterancesToTest.length; i++) {
      await speakUtterance(h);

      // 10. Auto-submitted immediately & exactly once without entering transcript_ready/waiting_for_clarification!
      expect(submitted).toHaveLength(i + 1);
      expect(submitted[i].text).toBe(utterancesToTest[i].res.transcript);
      expect(engine.getSnapshot().state).toBe("thinking");
      expect(engine.getSnapshot().clarificationPrompt).toBeNull();

      // 19. Neither VoiceAssistantBar nor FloatingGenieWidget shows "Send to Genie" / "Clarify your request"
      const ctrl = toMockController(engine);
      const barHtml = renderToStaticMarkup(<VoiceAssistantBar voice={ctrl} />);
      expect(barHtml).not.toContain("Clarify your request");
      expect(barHtml).not.toContain("Send to Genie");

      const miniHtml = renderToStaticMarkup(
        <FloatingGenieWidgetView
          profile={SAMPLE_PROFILE}
          turns={[]}
          voice={ctrl}
          chatBusy={true}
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
      expect(miniHtml).not.toContain("Clarify request");

      // Duplicate submitTranscript() while already submitted must NOT duplicate
      await engine.submitTranscript();
      expect(submitted).toHaveLength(i + 1);

      // 11. Genie response is spoken via TTS
      engine.handleAssistantReply({
        id: i + 1,
        text: utterancesToTest[i].reply,
        origin: "voice",
        requestId: submitted[i].meta.requestId,
        voiceSessionId: submitted[i].meta.voiceSessionId,
      });
      expect(h.synth.speak).toHaveBeenCalledTimes(i + 1);
      expect(engine.getSnapshot().state).toBe("speaking");

      // 12. Listening resumes automatically after TTS finishes
      h.utterances[i].onend?.();
      await vi.advanceTimersByTimeAsync(200);
      for (let k = 0; k < 8; k++) await Promise.resolve();
      expect(engine.getSnapshot().state).toBe("listening");
      expect(engine.getSnapshot().inactivityRemainingSec).toBe(20);
      expect(h.maxConcurrentStreams()).toBe(1); // 20. Zero duplicate mic streams!
    }

    // 13. 20-second inactivity timeout still terminates the session cleanly
    await vi.advanceTimersByTimeAsync(20_000);
    for (let k = 0; k < 8; k++) await Promise.resolve();
    expect(engine.getSnapshot().sessionActive).toBe(false);
    expect(engine.getSnapshot().inactivityNotice).toBe(VOICE_INACTIVITY_ENDED_MESSAGE);
    expect(h.liveStreams()).toBe(0);

    engine.dispose();
  });

  it("holds empty & low-confidence transcripts safely, clears stale clarification state on every new utterance, preserves explicit order confirmation, and maintains voice/text isolation (Items 6–9, 14–19)", async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    const submitted: { text: string; meta: VoiceSubmissionMeta }[] = [];

    const scripted: VoiceTranscribeResult[] = [
      // 6. Empty transcript -> NOT submitted
      {
        transcript: "",
        english_text: null,
        detected_language: "unknown",
        confidence: 0,
        low_confidence: true,
        confirm_intent: "none",
      },
      // 7. Low-confidence transcript (0.42 < 0.65) -> held for safe clarification, NOT submitted
      {
        transcript: "mumble something",
        english_text: "mumble something",
        detected_language: "en-IN",
        confidence: 0.42,
        low_confidence: false, // Even if flag omitted, provider confidence < 0.65 catches it!
        confirm_intent: "none",
      },
      // 8 & 9. Next valid recommendation utterance MUST clear previous stale clarification state & auto-submit!
      readyTranscribe("Suggest some desserts.", 0.95),
      // 17 & 18. Spoken "yes" while an order preview awaits confirmation MUST be held — NEVER auto-place order!
      {
        ...readyTranscribe("yes", 0.99),
        confirm_intent: "yes",
        validation: {
          status: "clarify",
          reasons: ["CHECKOUT_CONFIRMATION_REQUIRED"],
          clarification_prompt: "Order confirmation requires your explicit approval.",
          matched_dishes: [],
          matched_restaurants: [],
          ambiguous_quantity: false,
          incomplete_utterance: false,
          requires_explicit_confirmation: true,
        },
      },
    ];

    let idx = 0;
    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn: vi.fn(async () => scripted[idx++]),
      relistenDelayMs: 200,
      onSubmitTranscript: async (text, meta) => {
        submitted.push({ text, meta });
      },
    });

    await engine.startSession();

    // 6. Empty transcript held safely
    await speakUtterance(h);
    expect(submitted).toHaveLength(0);
    expect(engine.getSnapshot().state).toBe("transcript_ready");

    // 7. Low-confidence transcript held safely; both UIs show clarification consistently
    await engine.resumeListening();
    await speakUtterance(h);
    expect(submitted).toHaveLength(0);
    expect(engine.getSnapshot().state).toBe("transcript_ready");
    expect(engine.getSnapshot().clarificationPrompt).toBeTruthy();

    const lowConfCtrl = toMockController(engine);
    expect(renderToStaticMarkup(<VoiceAssistantBar voice={lowConfCtrl} />)).toContain("Clarify your request");
    expect(
      renderToStaticMarkup(
        <FloatingGenieWidgetView
          profile={SAMPLE_PROFILE}
          turns={[]}
          voice={lowConfCtrl}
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
      ),
    ).toContain("Clarify request");

    // 8 & 9. Next valid recommendation clears stale clarification state immediately on speech onset & auto-submits!
    await engine.resumeListening();
    h.setAmp(0.32);
    await vi.advanceTimersByTimeAsync(250);
    expect(engine.getSnapshot().clarificationPrompt).toBeNull();
    expect(engine.getSnapshot().validation).toBeNull();
    expect(engine.getSnapshot().transcript).toBe("");
    h.setAmp(0);
    await vi.advanceTimersByTimeAsync(1600);
    for (let k = 0; k < 10; k++) await Promise.resolve();

    expect(submitted).toHaveLength(1);
    expect(submitted[0].text).toBe("Suggest some desserts.");
    expect(engine.getSnapshot().clarificationPrompt).toBeNull();

    // 15 & 16. Text-originated response stays silent even while voice session is active!
    engine.handleAssistantReply({
      id: 50,
      text: "Here are text-only suggestions.",
      origin: "text",
      requestId: "txt-50",
      voiceSessionId: null,
    });
    expect(h.synth.speak).not.toHaveBeenCalled();

    // Speak voice reply & resume listening
    engine.handleAssistantReply({
      id: 51,
      text: "Biryani Express 31 has Gulab Jamun for ₹187.",
      origin: "voice",
      requestId: submitted[0].meta.requestId,
      voiceSessionId: submitted[0].meta.voiceSessionId,
    });
    expect(h.synth.speak).toHaveBeenCalledTimes(1);
    h.utterances[0].onend?.();
    await vi.advanceTimersByTimeAsync(200);
    for (let k = 0; k < 8; k++) await Promise.resolve();

    // 17 & 18. Order preview is now active -> spoken "yes" MUST NOT auto-submit or place order!
    engine.setExternalContext({ chatBusy: false, expectingConfirmation: true });
    await speakUtterance(h);
    expect(submitted).toHaveLength(1); // Still 1 — spoken "yes" was NOT auto-submitted!
    expect(engine.getSnapshot().state).toBe("transcript_ready");
    expect(engine.getSnapshot().confirmationHold).toBe(true);

    // 14. Manual End Session still works cleanly
    engine.endSession();
    expect(engine.getSnapshot().sessionActive).toBe(false);
    expect(engine.getSnapshot().state).toBe("idle");
    expect(h.liveStreams()).toBe(0);

    engine.dispose();
  });
});

it("speaks the exact Hindi checkout amount and budget warning, and withholds approval on an unknown warning", () => {
  const preview = {
    restaurant: { name: "Chaat Hub 1" }, items: [{ quantity: 6, name: "Mysore Masala Dosa" }],
    total: 2058, expires_at: new Date(Date.now() + 300_000).toISOString(),
    warnings: [{ code:"OVER_PROFILE_BUDGET", message:"Total ₹2,058 is over the usual budget of ₹500" }],
  } as Preview;
  const prompt = () => voiceCheckoutPrompt({ type:"preview", preview, big_order_step:true, preview_turn:2 }, "conversation", "hi-IN");
  const result = prompt()!;
  expect(result.text).toContain("6 × मैसूर मसाला डोसा");
  expect(result.text).toContain("कुल ₹2058");
  expect(result.text).toContain("₹500");
  expect(result.text).toContain("एक बार और");
  expect(result.text).not.toMatch(/[a-z]/i);
  expect(result.preview.turn).toBe(2);
  preview.warnings = [{ code:"ALLERGEN_UNVERIFIED", message:"Unable to verify" }];
  expect(prompt()).toBeNull();
  preview.warnings = [];
  preview.items = Array(40).fill(preview.items[0]);
  expect(prompt()).toBeNull();
});
