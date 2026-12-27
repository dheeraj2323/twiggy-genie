// Mandatory 12-case regression test suite for Voice & Text Conversation Isolation.
// Proves that normal text chat, manual browsing, manual cart actions, ended/interrupted sessions,
// stale voice responses, and duplicate voice responses NEVER trigger unwanted speechSynthesis playback,
// while active voice-originated requests speak once and automatically resume listening.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ContinuousVoiceEngine,
  type AssistantReplyPayload,
  type VoiceSubmissionMeta,
} from "../src/lib/continuousVoiceEngine.ts";
import { VoiceRecorder } from "../src/lib/voiceRecorder.ts";
import { VoiceSpeaker } from "../src/lib/voiceSpeech.ts";
import type { VoiceTranscribeResult } from "../src/api.ts";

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

function makeHarness() {
  let amplitude = 0;
  const utterances: MockUtterance[] = [];
  const tracks: { stopped: boolean }[] = [];

  const getUserMedia = vi.fn(async () => {
    const t = { stopped: false };
    tracks.push(t);
    const track = {
      kind: "audio",
      stop: vi.fn(() => {
        t.stopped = true;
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
      this.ondataavailable?.({ data: new Blob(["voice_audio_payload_1234567890"], { type: "audio/webm" }) } as BlobEvent);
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
    setAmp: (a: number) => {
      amplitude = a;
    },
    anyTrackLive: () => tracks.some((t) => !t.stopped),
  };
}

function makeReadyTranscribe(transcript: string): VoiceTranscribeResult {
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

describe("Voice and Text Conversation Isolation (12 Mandatory Cases)", () => {
  it("1. Normal text message -> no TTS", () => {
    const h = makeHarness();
    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      onSubmitTranscript: vi.fn(async () => {}),
    });

    // Voice Assistant is inactive; user sends a normal text chat message
    expect(engine.getSnapshot().sessionActive).toBe(false);
    expect(engine.getSnapshot().autoSpeak).toBe(false);

    engine.handleAssistantReply({
      id: 1,
      text: "Here are open vegetarian restaurants in Bengaluru.",
      origin: "text",
      requestId: "txt_1",
      voiceSessionId: null,
    });

    expect(h.synth.speak).not.toHaveBeenCalled();
    expect(h.utterances).toHaveLength(0);
    engine.dispose();
  });

  it("2. Voice message -> TTS plays", async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    let meta!: VoiceSubmissionMeta;
    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn: vi.fn(async () => makeReadyTranscribe("Show open veg restaurants")),
      onSubmitTranscript: async (_t, m) => {
        meta = m;
      },
      relistenDelayMs: 250,
    });

    await engine.startSession();
    h.setAmp(0.32);
    await vi.advanceTimersByTimeAsync(250);
    h.setAmp(0);
    await vi.advanceTimersByTimeAsync(1600);
    await flush();

    expect(meta.origin).toBe("voice");
    expect(meta.voiceSessionId).toBe(engine.getSnapshot().voiceSessionId);

    engine.handleAssistantReply({
      id: 2,
      text: "Chaat Hub 1 is open right now.",
      origin: meta.origin,
      requestId: meta.requestId,
      voiceSessionId: meta.voiceSessionId,
    });

    expect(h.synth.speak).toHaveBeenCalledTimes(1);
    expect(h.utterances[0].text).toContain("Chaat Hub 1");
    engine.dispose();
  });

  it("3. Text response during active voice session -> no TTS", async () => {
    const h = makeHarness();
    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      onSubmitTranscript: vi.fn(async () => {}),
    });

    await engine.startSession();
    expect(engine.getSnapshot().sessionActive).toBe(true);

    // User types a text message while voice session is active -> reply carries origin: "text"
    engine.handleAssistantReply({
      id: 3,
      text: "Showing dosa options under ₹250.",
      origin: "text",
      requestId: "txt_3",
      voiceSessionId: null,
    });

    expect(h.synth.speak).not.toHaveBeenCalled();
    expect(engine.getSnapshot().state).toBe("listening");
    engine.dispose();
  });

  it("4. Voice response during active voice session -> TTS plays and relistens automatically", async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    let meta!: VoiceSubmissionMeta;
    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn: vi.fn(async () => makeReadyTranscribe("Spicy paneer under 300")),
      onSubmitTranscript: async (_t, m) => {
        meta = m;
      },
      relistenDelayMs: 200,
    });

    await engine.startSession();
    h.setAmp(0.3);
    await vi.advanceTimersByTimeAsync(250);
    h.setAmp(0);
    await vi.advanceTimersByTimeAsync(1600);
    await flush();

    engine.handleAssistantReply({
      id: 4,
      text: "Spice Kitchen has Paneer Tikka for ₹260.",
      origin: meta.origin,
      requestId: meta.requestId,
      voiceSessionId: meta.voiceSessionId,
    });
    expect(h.synth.speak).toHaveBeenCalledTimes(1);
    expect(engine.getSnapshot().state).toBe("speaking");

    // TTS finishes -> relistens automatically
    h.utterances[0].onend?.();
    await vi.advanceTimersByTimeAsync(220);
    await flush();
    expect(engine.getSnapshot().state).toBe("listening");
    engine.dispose();
  });

  it("5. Voice response arriving after End Voice Session -> no TTS", async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    let meta!: VoiceSubmissionMeta;
    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn: vi.fn(async () => makeReadyTranscribe("Find veg biryani")),
      onSubmitTranscript: async (_t, m) => {
        meta = m;
      },
    });

    await engine.startSession();
    h.setAmp(0.32);
    await vi.advanceTimersByTimeAsync(250);
    h.setAmp(0);
    await vi.advanceTimersByTimeAsync(1600);
    await flush();

    // User clicks End Voice Session BEFORE the chat response arrives
    engine.endSession();
    expect(engine.getSnapshot().sessionActive).toBe(false);
    expect(engine.getSnapshot().voiceSessionId).toBeNull();

    // Delayed response arrives after session ended -> MUST NOT SPEAK
    engine.handleAssistantReply({
      id: 5,
      text: "Found Veg Biryani for ₹240.",
      origin: meta.origin,
      requestId: meta.requestId,
      voiceSessionId: meta.voiceSessionId,
    });

    expect(h.synth.speak).not.toHaveBeenCalled();
    expect(engine.getSnapshot().state).toBe("idle");
    engine.dispose();
  });

  it("6. Stale voice response from an older request -> no TTS", async () => {
    const h = makeHarness();
    const metas: VoiceSubmissionMeta[] = [];
    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      onSubmitTranscript: async (_t, m) => {
        metas.push(m);
      },
    });

    await engine.startSession();
    await engine.submitTranscript("First voice query");
    await engine.submitTranscript("Second voice query");
    expect(metas).toHaveLength(2);

    // Late/stale reply from request 1 arrives while request 2 is current -> blocked!
    engine.handleAssistantReply({
      id: 61,
      text: "Stale answer for first query.",
      origin: "voice",
      requestId: metas[0].requestId,
      voiceSessionId: metas[0].voiceSessionId,
    });
    expect(h.synth.speak).not.toHaveBeenCalled();

    // Reply for current request 2 arrives -> speaks!
    engine.handleAssistantReply({
      id: 62,
      text: "Fresh answer for second query.",
      origin: "voice",
      requestId: metas[1].requestId,
      voiceSessionId: metas[1].voiceSessionId,
    });
    expect(h.synth.speak).toHaveBeenCalledTimes(1);
    expect(h.utterances[0].text).toContain("Fresh answer");
    engine.dispose();
  });

  it("7. Duplicate voice response -> spoken only once", async () => {
    const h = makeHarness();
    let meta!: VoiceSubmissionMeta;
    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      onSubmitTranscript: async (_t, m) => {
        meta = m;
      },
    });

    await engine.startSession();
    await engine.submitTranscript("Show dessert options");

    const reply: AssistantReplyPayload = {
      id: 7,
      text: "Gulab Jamun is ₹120.",
      origin: meta.origin,
      requestId: meta.requestId,
      voiceSessionId: meta.voiceSessionId,
    };

    engine.handleAssistantReply(reply);
    engine.handleAssistantReply(reply);
    engine.handleAssistantReply({ ...reply, id: 700 }); // same requestId duplicate

    expect(h.synth.speak).toHaveBeenCalledTimes(1);
    engine.dispose();
  });

  it("8. Manual restaurant browsing -> no TTS", () => {
    const h = makeHarness();
    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      onSubmitTranscript: vi.fn(async () => {}),
    });

    // External UI state updates (browsing restaurants/menus/filters) never trigger speech
    engine.setExternalContext({ chatBusy: false, expectingConfirmation: false });
    engine.speakText("Should never speak when voice session is inactive");

    expect(h.synth.speak).not.toHaveBeenCalled();
    engine.dispose();
  });

  it("9. Manual cart operation -> no TTS", () => {
    const h = makeHarness();
    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      onSubmitTranscript: vi.fn(async () => {}),
    });

    // Cart update + preview ready in UI while Voice Assistant is inactive
    engine.setExternalContext({ chatBusy: false, expectingConfirmation: true });
    engine.handleAssistantReply({
      id: 9,
      text: "Cart preview ready: ₹187.",
      origin: "text",
      requestId: "txt_cart_9",
      voiceSessionId: null,
    });

    expect(h.synth.speak).not.toHaveBeenCalled();
    engine.dispose();
  });

  it("10. Voice-originated cart request -> response spoken", async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    let meta!: VoiceSubmissionMeta;
    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn: vi.fn(async () => makeReadyTranscribe("Add one masala dosa to my cart")),
      onSubmitTranscript: async (_t, m) => {
        meta = m;
      },
    });

    await engine.startSession();
    h.setAmp(0.32);
    await vi.advanceTimersByTimeAsync(250);
    h.setAmp(0);
    await vi.advanceTimersByTimeAsync(1600);
    await flush();

    // Simulate MCP add_to_cart tool latency + Genie reply
    engine.recordToolDuration(42);
    engine.handleAssistantReply({
      id: 10,
      text: "Added Masala Dosa (Regular) for ₹228 to your cart.",
      origin: meta.origin,
      requestId: meta.requestId,
      voiceSessionId: meta.voiceSessionId,
    });

    expect(h.synth.speak).toHaveBeenCalledTimes(1);
    expect(h.utterances[0].text).toContain("228 rupees");
    engine.dispose();
  });

  it("11. Text and voice messages in the same conversation -> strict origin isolation", async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    const conversationId = "conv-shared-123";
    const log: { conv: string; origin: "text" | "voice"; text: string }[] = [];
    let lastVoiceMeta: VoiceSubmissionMeta | null = null;

    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      onSubmitTranscript: async (text, meta) => {
        log.push({ conv: conversationId, origin: meta.origin, text });
        lastVoiceMeta = meta;
      },
      relistenDelayMs: 100,
    });

    // Turn 1: Text message before voice starts -> silent
    log.push({ conv: conversationId, origin: "text", text: "Show vegetarian restaurants" });
    engine.handleAssistantReply({
      id: 111,
      text: "Found 18 open restaurants.",
      origin: "text",
      requestId: "txt_111",
      voiceSessionId: null,
    });
    expect(h.synth.speak).toHaveBeenCalledTimes(0);

    // Turn 2: Start voice session and submit voice message -> spoken
    await engine.startSession();
    await engine.submitTranscript("Any under 250 rupees?");
    engine.handleAssistantReply({
      id: 112,
      text: "Yes, Chaat Hub 1 starts from ₹228.",
      origin: lastVoiceMeta!.origin,
      requestId: lastVoiceMeta!.requestId,
      voiceSessionId: lastVoiceMeta!.voiceSessionId,
    });
    expect(h.synth.speak).toHaveBeenCalledTimes(1);
    h.utterances[0].onend?.();
    await vi.advanceTimersByTimeAsync(120);
    await flush();

    // Turn 3: Typed text message in same conversation while voice session active -> silent
    log.push({ conv: conversationId, origin: "text", text: "What about desserts?" });
    engine.handleAssistantReply({
      id: 113,
      text: "Biryani Express 31 has Gulab Jamun for ₹187.",
      origin: "text",
      requestId: "txt_113",
      voiceSessionId: null,
    });
    expect(h.synth.speak).toHaveBeenCalledTimes(1); // still only 1!

    // Turn 4: End voice session, then another text message -> silent
    engine.endSession();
    log.push({ conv: conversationId, origin: "text", text: "Thanks" });
    engine.handleAssistantReply({
      id: 114,
      text: "You're welcome!",
      origin: "text",
      requestId: "txt_114",
      voiceSessionId: null,
    });
    expect(h.synth.speak).toHaveBeenCalledTimes(1);
    expect(new Set(log.map((x) => x.conv))).toEqual(new Set([conversationId]));
    engine.dispose();
  });

  it("12. Interrupted voice response -> old response is not spoken again", async () => {
    const h = makeHarness();
    let meta!: VoiceSubmissionMeta;
    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      onSubmitTranscript: async (_t, m) => {
        meta = m;
      },
    });

    await engine.startSession();
    await engine.submitTranscript("Tell me about open places");

    const reply: AssistantReplyPayload = {
      id: 12,
      text: "Here is a long list of open places in Bengaluru.",
      origin: meta.origin,
      requestId: meta.requestId,
      voiceSessionId: meta.voiceSessionId,
    };

    // Start speaking, then user interrupts
    engine.handleAssistantReply(reply);
    expect(h.synth.speak).toHaveBeenCalledTimes(1);
    await engine.interruptGenie();
    expect(h.synth.cancel).toHaveBeenCalled();

    // Re-delivering the interrupted response must NOT replay it
    engine.handleAssistantReply(reply);
    engine.handleAssistantReply({ ...reply, id: 1200 });
    expect(h.synth.speak).toHaveBeenCalledTimes(1);

    // Also test interrupting BEFORE a slow voice response arrives -> delayed reply never speaks
    let slowMeta!: VoiceSubmissionMeta;
    engine.setExternalContext({
      chatBusy: false,
      expectingConfirmation: false,
      onSubmitTranscript: async (_t, m) => {
        slowMeta = m;
      },
    });
    await engine.submitTranscript("Slow query");
    await engine.interruptGenie();
    engine.handleAssistantReply({
      id: 1201,
      text: "Late reply after interruption.",
      origin: slowMeta.origin,
      requestId: slowMeta.requestId,
      voiceSessionId: slowMeta.voiceSessionId,
    });
    expect(h.synth.speak).toHaveBeenCalledTimes(1);
    engine.dispose();
  });
});

describe("Cancelling from a voice order card", () => {
  async function replayCard() {
    vi.useFakeTimers();
    const h = makeHarness();
    let meta!: VoiceSubmissionMeta;
    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder, speaker: h.speaker, relistenDelayMs: 250,
      transcribeFn: vi.fn(async () => makeReadyTranscribe("Please cancel biryani from Tiffin Express 76")),
      onSubmitTranscript: async (_, m) => { meta = m; },
    });
    await engine.startSession();
    h.setAmp(0.3);
    await vi.advanceTimersByTimeAsync(250);
    h.setAmp(0);
    await vi.advanceTimersByTimeAsync(1600);
    engine.handleAssistantReply({
      id: 37, text: "Review the order and choose Cancel order.", origin: "voice",
      requestId: meta.requestId, voiceSessionId: meta.voiceSessionId,
    });
    expect(engine.getSnapshot().state).toBe("speaking");
    return { engine, h };
  }

  for (const when of ["during speech", "immediately after speech", "already listening"]) {
    it("resumes once with a silent result when tapped " + when, async () => {
      const { engine, h } = await replayCard();
      if (when !== "during speech") h.utterances[0].onend?.();
      if (when === "already listening") await vi.advanceTimersByTimeAsync(310);
      engine.stopSpeaking("cancel-order");
      engine.setExternalContext({ chatBusy: true, expectingConfirmation: false });
      await vi.advanceTimersByTimeAsync(450);
      if (when !== "already listening") expect(h.anyTrackLive()).toBe(false);
      engine.setExternalContext({ chatBusy: false, expectingConfirmation: false });
      engine.handleAssistantReply({ id: 39, text: "Cancelled", origin: "text", requestId: "txt39", voiceSessionId: null });
      h.utterances[0].onend?.(); // Late playback event must not reopen the microphone twice.
      await vi.advanceTimersByTimeAsync(500);
      expect(engine.getSnapshot().state).toBe("listening");
      expect(h.anyTrackLive()).toBe(true);
      expect(h.synth.speak).toHaveBeenCalledTimes(1);
      expect(engine.getSnapshot().inactivityRemainingSec).toBeGreaterThan(0);
      await vi.advanceTimersByTimeAsync(21_000);
      expect(h.anyTrackLive()).toBe(false);
      engine.dispose();
    });
  }

  for (const stop of ["mute", "end"]) {
    it("never restarts listening after " + stop + " during cancellation", async () => {
      const { engine, h } = await replayCard();
      h.utterances[0].onend?.();
      engine.stopSpeaking("cancel-order");
      engine.setExternalContext({ chatBusy: true, expectingConfirmation: false });
      await vi.advanceTimersByTimeAsync(400);
      if (stop === "mute") await engine.toggleMute();
      else engine.endSession();
      engine.setExternalContext({ chatBusy: false, expectingConfirmation: false });
      await vi.advanceTimersByTimeAsync(700);
      expect(h.anyTrackLive()).toBe(false);
      expect(h.synth.speak).toHaveBeenCalledTimes(1);
      engine.dispose();
    });
  }

  it("does not start a voice session for an ordinary order card", async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    const engine = new ContinuousVoiceEngine({ recorder: h.recorder, speaker: h.speaker, onSubmitTranscript: async () => {} });
    engine.stopSpeaking("cancel-order");
    engine.setExternalContext({ chatBusy: true, expectingConfirmation: false });
    engine.setExternalContext({ chatBusy: false, expectingConfirmation: false });
    await vi.advanceTimersByTimeAsync(700);
    expect(h.anyTrackLive()).toBe(false);
    expect(engine.getSnapshot().sessionActive).toBe(false);
    engine.dispose();
  });
});

describe("Voice-only cart and cancellation choices", () => {
  for (const testCase of ["add", "cancel", "interrupted", "truncated", "translated", "low confidence", "unrelated", "wrong kind"]) {
    it("binds only a reliable original command after playback — " + testCase, async () => {
      vi.useFakeTimers();
      const h = makeHarness();
      const choice = { ref: "ref", kind: testCase === "add" ? "add" as const : "cancel" as const, conversationId: "conversation" };
      const replies: VoiceSubmissionMeta[] = [];
      const second = makeReadyTranscribe(testCase === "add" || testCase === "wrong kind" ? "Add option 1 to my cart." :
        testCase === "translated" ? "Keep it" : testCase === "unrelated" ? "Yes." : "Confirm cancellation.");
      if (testCase === "translated") second.english_text = "Confirm cancellation";
      if (testCase === "low confidence") second.confidence = 0.84;
      const engine = new ContinuousVoiceEngine({
        recorder: h.recorder, speaker: h.speaker, relistenDelayMs: 250,
        transcribeFn: async () => replies.length ? second : makeReadyTranscribe("Show options"),
        onSubmitTranscript: async (_, m) => { replies.push(m); },
      });
      async function speak() {
        h.setAmp(0.3);
        await vi.advanceTimersByTimeAsync(250);
        h.setAmp(0);
        await vi.advanceTimersByTimeAsync(1600);
      }
      await engine.startSession();
      await speak();
      const [meta] = replies;
      expect(meta.choice).toBeUndefined();
      engine.handleAssistantReply({
        id: 71, text: testCase === "truncated" ? "Order details. ".repeat(50) : "Please review these options.", origin: "voice",
        requestId: meta.requestId, voiceSessionId: meta.voiceSessionId, choice,
      });
      if (testCase === "interrupted") h.utterances[0].onerror?.({ error: "interrupted" });
      h.utterances[0].onend?.();
      await vi.advanceTimersByTimeAsync(350);
      await speak();
      if (testCase === "low confidence") expect(replies).toHaveLength(1);
      else {
        expect(replies).toHaveLength(2);
        expect(replies[1].choice).toBe(testCase === "add" || testCase === "cancel" ? choice : undefined);
      }
      engine.dispose();
    });
  }
});
