// Full Voice & Text Parity Order Lifecycle Tests (Search -> Menu -> Add -> Cart -> Preview ->
// Explicit Confirmation Hold -> Place -> Track -> Cancel -> 20s Inactivity Timeout).
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ContinuousVoiceEngine,
  VOICE_INACTIVITY_ENDED_MESSAGE,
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
      this.ondataavailable?.({ data: new Blob(["voice_lifecycle_audio_1234567890"], { type: "audio/webm" }) } as BlobEvent);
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

function ready(transcript: string, opts: { confirmHold?: boolean; confidence?: number } = {}): VoiceTranscribeResult {
  const conf = opts.confidence ?? 0.97;
  return {
    transcript,
    english_text: transcript,
    detected_language: "en-IN",
    confidence: conf,
    low_confidence: conf < 0.65,
    confirm_intent: opts.confirmHold ? "yes" : "none",
    language: {
      detected_language: "en-IN",
      script: "latin",
      code_switched: false,
      reliable: conf >= 0.65,
      provider_confidence: conf,
      note: null,
    },
    validation: {
      status: opts.confirmHold ? "clarify" : "ready",
      reasons: opts.confirmHold ? ["CHECKOUT_CONFIRMATION_REQUIRED"] : [],
      clarification_prompt: opts.confirmHold ? "Order confirmation requires explicit approval." : null,
      matched_dishes: [],
      matched_restaurants: [],
      ambiguous_quantity: false,
      incomplete_utterance: false,
      requires_explicit_confirmation: Boolean(opts.confirmHold),
    },
  };
}

async function speakOnce(h: ReturnType<typeof makeHarness>) {
  h.setAmp(0.32);
  await vi.advanceTimersByTimeAsync(250);
  h.setAmp(0);
  await vi.advanceTimersByTimeAsync(1600);
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Voice & Text Order Lifecycle Parity (Items 39–47)", () => {
  it("completes Search -> Add -> Cart -> Preview -> Explicit Confirmation -> Track -> Cancel via voice with TTS, relistening, silence for text, and 20s inactivity timeout", async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    const convId = "conv-lifecycle-voice-001";
    const turns: { convId: string; text: string; meta: VoiceSubmissionMeta }[] = [];

    const steps: { res: VoiceTranscribeResult; reply: string; autoSubmit: boolean; expectingConfirmation?: boolean }[] = [
      { res: ready("Find vegetarian restaurants in Bengaluru"), reply: "Chaat Hub 1 is open in Bengaluru.", autoSubmit: true },
      { res: ready("Add two masala dosas"), reply: "Added 2 × Masala Dosa (Regular) to your cart.", autoSubmit: true },
      { res: ready("Show my cart and proceed to checkout"), reply: "Your order totals ₹360. Reply yes to place it.", autoSubmit: true },
      // Ambiguous/low-confidence confirmation during pending preview MUST NOT place order!
      { res: ready("uh maybe yes", { confirmHold: true, confidence: 0.48 }), reply: "", autoSubmit: false, expectingConfirmation: true },
      // After user explicitly approves preview, tracking & cancellation auto-submit cleanly!
      { res: ready("Where is my order?"), reply: "Order ord-123 is currently placed (simulated tracking).", autoSubmit: true },
      { res: ready("Cancel my order"), reply: "Order ord-123 has been cancelled.", autoSubmit: true },
    ];

    let idx = 0;
    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      relistenDelayMs: 200,
      transcribeFn: vi.fn(async () => steps[idx++].res),
      onSubmitTranscript: async (text, meta) => {
        turns.push({ convId, text, meta });
      },
    });

    await engine.startSession();
    const sessionId = engine.getSnapshot().voiceSessionId!;
    let replySeq = 1;

    for (const st of steps) {
      engine.setExternalContext({ chatBusy: false, expectingConfirmation: Boolean(st.expectingConfirmation) });
      const beforeCount = turns.length;
      await speakOnce(h);

      if (!st.autoSubmit) {
        // Explicit order confirmation hold: MUST NOT auto-submit!
        expect(turns).toHaveLength(beforeCount);
        expect(engine.getSnapshot().state).toBe("transcript_ready");
        expect(engine.getSnapshot().confirmationHold).toBe(true);
        // Simulate explicit user approval via Submit/Confirm button -> places order!
        engine.setExternalContext({ chatBusy: false, expectingConfirmation: false });
        await engine.submitTranscript("yes");
        expect(turns).toHaveLength(beforeCount + 1);
        engine.handleAssistantReply({
          id: replySeq++,
          text: "Your order is placed. Order ID: ord-123.",
          origin: "voice",
          requestId: turns.at(-1)!.meta.requestId,
          voiceSessionId: sessionId,
        });
      } else {
        expect(turns).toHaveLength(beforeCount + 1);
        expect(turns.at(-1)!.convId).toBe(convId);
        expect(turns.at(-1)!.meta.voiceSessionId).toBe(sessionId);

        // Interleaved text message reply must stay completely silent!
        const spokenBefore = (h.synth.speak as ReturnType<typeof vi.fn>).mock.calls.length;
        engine.handleAssistantReply({
          id: 9000 + replySeq,
          text: "Silent text message reply",
          origin: "text",
          requestId: `txt-${replySeq}`,
          voiceSessionId: null,
        });
        expect((h.synth.speak as ReturnType<typeof vi.fn>).mock.calls.length).toBe(spokenBefore);

        // Voice reply IS spoken via TTS
        engine.handleAssistantReply({
          id: replySeq++,
          text: st.reply,
          origin: "voice",
          requestId: turns.at(-1)!.meta.requestId,
          voiceSessionId: sessionId,
        });
        expect((h.synth.speak as ReturnType<typeof vi.fn>).mock.calls.length).toBe(spokenBefore + 1);
      }

      // TTS ends -> resumes listening with 20s inactivity countdown
      h.utterances.at(-1)?.onend?.();
      await vi.advanceTimersByTimeAsync(200);
      for (let k = 0; k < 8; k++) await Promise.resolve();
      expect(engine.getSnapshot().state).toBe("listening");
      expect(engine.getSnapshot().inactivityRemainingSec).toBe(20);
      expect(h.maxConcurrentStreams()).toBe(1);
    }

    // After final Cancel response, 20s of silence automatically terminates session & releases mic!
    await vi.advanceTimersByTimeAsync(20_000);
    for (let k = 0; k < 8; k++) await Promise.resolve();
    expect(engine.getSnapshot().sessionActive).toBe(false);
    expect(engine.getSnapshot().inactivityNotice).toBe(VOICE_INACTIVITY_ENDED_MESSAGE);
    expect(h.liveStreams()).toBe(0);

    engine.dispose();
  });
});
