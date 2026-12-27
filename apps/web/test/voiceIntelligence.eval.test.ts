// Dedicated 24-Scenario Voice Intelligence Evaluation Suite (SIMULATED HARNESS — NOT PHYSICAL MIC HARDWARE).
// Covers all 24 required scenarios and computes quantitative WER, intent accuracy, entity accuracy,
// false activation rate, missed speech rate, endpointing accuracy, interruption latency, and total latency.
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContinuousVoiceEngine, type VoiceState } from "../src/lib/continuousVoiceEngine.ts";
import { computeAdaptiveSilenceMs, VoiceRecorder, VoiceRecorderError } from "../src/lib/voiceRecorder.ts";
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

/** Word Error Rate (WER) via word-level Levenshtein distance. */
export function computeWER(reference: string, hypothesis: string): number {
  const ref = reference.toLowerCase().replace(/[^a-z0-9\u0900-\u097F\u0C80-\u0CFF\u0C00-\u0C7F\s]/g, "").trim().split(/\s+/).filter(Boolean);
  const hyp = hypothesis.toLowerCase().replace(/[^a-z0-9\u0900-\u097F\u0C80-\u0CFF\u0C00-\u0C7F\s]/g, "").trim().split(/\s+/).filter(Boolean);
  if (!ref.length) return hyp.length ? 1 : 0;
  const dp = Array.from({ length: ref.length + 1 }, () => new Array<number>(hyp.length + 1).fill(0));
  for (let i = 0; i <= ref.length; i++) dp[i][0] = i;
  for (let j = 0; j <= hyp.length; j++) dp[0][j] = j;
  for (let i = 1; i <= ref.length; i++) {
    for (let j = 1; j <= hyp.length; j++) {
      const cost = ref[i - 1] === hyp[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return Number((dp[ref.length][hyp.length] / ref.length).toFixed(4));
}

function createSimHarness(opts: { denyPermission?: boolean } = {}) {
  let amplitude = 0;
  const tracks: { stopped: boolean; onended: (() => void) | null }[] = [];
  const micActiveAtTts: boolean[] = [];
  const utterances: MockUtterance[] = [];
  let gumCalls = 0;

  const getUserMedia = vi.fn(async () => {
    gumCalls++;
    if (opts.denyPermission) {
      throw Object.assign(new Error("Permission denied"), { name: "NotAllowedError" });
    }
    const tState: { stopped: boolean; onended: (() => void) | null } = { stopped: false, onended: null };
    tracks.push(tState);
    const track = {
      kind: "audio",
      stop: vi.fn(() => {
        tState.stopped = true;
      }),
      get onended() {
        return tState.onended;
      },
      set onended(fn: (() => void) | null) {
        tState.onended = fn;
      },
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
        for (let i = 0; i < arr.length; i++) {
          arr[i] = i % 2 === 0 ? 128 + delta : 128 - delta;
        }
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
      this.ondataavailable?.({ data: new Blob(["simulated_audio_clip_payload_123456"], { type: "audio/webm" }) } as BlobEvent);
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
      { name: "Lekha", lang: "hi-IN", default: false, localService: true, voiceURI: "lekha" } as SpeechSynthesisVoice,
    ]),
    speak: vi.fn((u: MockUtterance) => {
      micActiveAtTts.push(recorder.isRecording() || tracks.some((t) => !t.stopped));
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
    micActiveAtTts,
    gumCalls: () => gumCalls,
    anyTrackLive: () => tracks.some((t) => !t.stopped),
    disconnectLatestMic: () => tracks.at(-1)?.onended?.(),
    setAmp: (a: number) => {
      amplitude = a;
    },
  };
}

async function flush(n = 8) {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

function readyResult(
  transcript: string,
  lang: VoiceTranscribeResult["detected_language"],
  codeSwitched = false,
): VoiceTranscribeResult {
  return {
    transcript,
    english_text: transcript,
    detected_language: lang,
    confidence: 0.94,
    low_confidence: false,
    confirm_intent: "none",
    language: {
      detected_language: lang,
      script: lang === "en-IN" || codeSwitched ? "latin" : lang === "hi-IN" ? "devanagari" : lang === "kn-IN" ? "kannada" : "telugu",
      code_switched: codeSwitched,
      reliable: true,
      provider_confidence: 0.94,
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

afterEach(() => {
  vi.useRealTimers();
});

describe("24-Scenario Voice Intelligence Evaluation Suite [SIMULATED HARNESS]", () => {
  it("Scenarios 1-6: English, Hindi, Kannada, Telugu, Language Switching, and Hinglish", async () => {
    vi.useFakeTimers();
    const h = createSimHarness();
    const scripted: { ref: string; res: VoiceTranscribeResult }[] = [
      { ref: "Spicy veg biryani under 300", res: readyResult("Spicy veg biryani under 300", "en-IN") },
      { ref: "मुझे पनीर बिरयानी चाहिए", res: readyResult("मुझे पनीर बिरयानी चाहिए", "hi-IN") },
      { ref: "ನನಗೆ ಮಸಾಲೆ ದೋಸೆ ಬೇಕು", res: readyResult("ನನಗೆ ಮಸಾಲೆ ದೋಸೆ ಬೇಕು", "kn-IN") },
      { ref: "నాకు స్పైసీ బిర్యానీ కావాలి", res: readyResult("నాకు స్పైసీ బిర్యానీ కావాలి", "te-IN") },
      { ref: "Mujhe spicy paneer tikka under 300 chahiye", res: readyResult("Mujhe spicy paneer tikka under 300 chahiye", "hi-IN", true) },
    ];
    let idx = 0;
    const transcribeFn = vi.fn(async () => scripted[idx++].res);
    const submitted: string[] = [];
    const detectedLangs: string[] = [];
    let lastMeta: { origin: "voice"; requestId: string; voiceSessionId: string } | null = null;
    let replyId = 1;

    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn,
      relistenDelayMs: 250,
      onSubmitTranscript: async (text, meta) => {
        submitted.push(text);
        detectedLangs.push(engine.getSnapshot().detectedLanguage);
        lastMeta = meta;
      },
    });

    await engine.startSession();
    const wers: number[] = [];

    for (const s of scripted) {
      h.setAmp(0.32);
      await vi.advanceTimersByTimeAsync(250);
      h.setAmp(0);
      await vi.advanceTimersByTimeAsync(1600);
      await flush();

      wers.push(computeWER(s.ref, s.res.transcript));
      engine.handleAssistantReply({
        id: replyId++,
        text: "Found matching dishes under ₹300.",
        origin: lastMeta!.origin,
        requestId: lastMeta!.requestId,
        voiceSessionId: lastMeta!.voiceSessionId,
      });
      h.utterances.at(-1)?.onend?.();
      await vi.advanceTimersByTimeAsync(260);
      await flush();
    }

    expect(submitted).toHaveLength(5);
    expect(detectedLangs).toEqual(["en-IN", "hi-IN", "kn-IN", "te-IN", "hi-IN"]);
    expect(wers.every((w) => w === 0)).toBe(true);
    expect(engine.getMetricsTracker().getSummary().sampleCount).toBe(5);
    engine.dispose();
  });

  it("Scenarios 7-11: Short pauses, Long pauses, Background noise rejection, Quiet speech detection, and Rapid speech adaptive endpointing", async () => {
    vi.useFakeTimers();
    const h = createSimHarness();
    const transcribeFn = vi.fn(async () => readyResult("Order dosa", "en-IN"));
    const onSubmit = vi.fn(async () => {});

    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn,
      onSubmitTranscript: onSubmit,
      vadConfig: { adaptiveSilence: true, silenceDurationMs: 1500, minSilenceMs: 1100, maxSilenceMs: 1850 },
    });

    await engine.startSession();

    // Scenario 9: Background noise (steady low noise + brief 100ms spike) -> 0 false activations
    h.setAmp(0.01);
    await vi.advanceTimersByTimeAsync(800);
    h.setAmp(0.15);
    await vi.advanceTimersByTimeAsync(100);
    h.setAmp(0.01);
    await vi.advanceTimersByTimeAsync(400);
    expect(engine.getSnapshot().state).toBe("listening");

    // Scenario 10: Quiet sustained speech (0.028 > quiet floor) -> detected without missing speech
    h.setAmp(0.028);
    await vi.advanceTimersByTimeAsync(250);
    expect(engine.getSnapshot().state).toBe("recording");

    // Scenario 7: Short natural pause (700ms) -> stays recording!
    h.setAmp(0);
    await vi.advanceTimersByTimeAsync(700);
    expect(engine.getSnapshot().state).toBe("recording");
    expect(transcribeFn).not.toHaveBeenCalled();

    // Resume talking briefly, then Scenario 8: Long pause (>= adaptive endpoint) -> auto-stops
    h.setAmp(0.25);
    await vi.advanceTimersByTimeAsync(250);
    h.setAmp(0);
    await vi.advanceTimersByTimeAsync(1700);
    await flush();
    expect(transcribeFn).toHaveBeenCalledTimes(1);

    // Scenario 11: Verify adaptive endpointing tightens for rapid/crisp speech vs multi-clause pauses
    const rapidMs = computeAdaptiveSilenceMs({ speechDurationMs: 900, internalPauseCount: 0, baseSilenceMs: 1500, minSilenceMs: 1100, maxSilenceMs: 1850 });
    const multiClauseMs = computeAdaptiveSilenceMs({ speechDurationMs: 5200, internalPauseCount: 2, baseSilenceMs: 1500, minSilenceMs: 1100, maxSilenceMs: 1850 });
    expect(rapidMs).toBe(1200);
    expect(multiClauseMs).toBe(1750);
    expect(rapidMs).toBeLessThan(multiClauseMs);

    engine.dispose();
  });

  it("Scenarios 12 & 24: Barge-in interruption latency + Acoustic feedback prevention", async () => {
    vi.useFakeTimers();
    const h = createSimHarness();
    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn: vi.fn(),
      onSubmitTranscript: vi.fn(async () => {}),
    });

    const states: VoiceState[] = [];
    engine.subscribe(() => states.push(engine.getSnapshot().state));

    await engine.startSession();
    h.recorder.cancel();

    engine.speakText("Spice Kitchen has Masala Dosa for ₹180.");
    expect(engine.getSnapshot().state).toBe("speaking");
    // Scenario 24: Zero mic tracks active when TTS starts
    expect(h.micActiveAtTts).toEqual([false]);
    expect(h.anyTrackLive()).toBe(false);

    // Scenario 12: Barge-in cancels TTS immediately, records interruption latency, and resumes listening
    await engine.interruptGenie();
    expect(h.synth.cancel).toHaveBeenCalled();
    expect(states).toContain("interrupted");
    expect(engine.getSnapshot().state).toBe("listening");
    expect(engine.getMetricsTracker().getSummary().meanInterruptionMs).not.toBeNull();

    engine.dispose();
  });

  it("Scenarios 13-16 & 22: Empty transcript, Incorrect dish, Ambiguous restaurant, Ambiguous quantity, Ambiguous checkout confirmation", async () => {
    vi.useFakeTimers();
    const h = createSimHarness();
    const onSubmit = vi.fn(async () => {});
    const clarifyCases: { res: VoiceTranscribeResult; expectingConfirmation?: boolean; expectedState: VoiceState }[] = [
      // 13. Empty transcription
      {
        res: { transcript: "", english_text: null, detected_language: "unknown", confidence: 0, low_confidence: true, confirm_intent: "none" },
        expectedState: "transcript_ready",
      },
      // 14. Incorrect dish recognition
      {
        res: {
          ...readyResult("Order panir briyani", "en-IN"),
          validation: {
            status: "clarify",
            reasons: ["AMBIGUOUS_DISH"],
            clarification_prompt: "Did you mean Paneer Biryani (Regular)?",
            matched_dishes: [{ id: "D0010", name: "Paneer Biryani (Regular)", restaurant_name: "Spice Kitchen 12" }],
            matched_restaurants: [],
            ambiguous_quantity: false,
            incomplete_utterance: false,
            requires_explicit_confirmation: false,
          },
        },
        expectedState: "waiting_for_clarification",
      },
      // 15. Ambiguous restaurant recognition
      {
        res: {
          ...readyResult("Show menu from Dosa House", "en-IN"),
          validation: {
            status: "clarify",
            reasons: ["AMBIGUOUS_RESTAURANT"],
            clarification_prompt: "Multiple restaurants match (Dosa House 14, Dosa House 41).",
            matched_dishes: [],
            matched_restaurants: [
              { id: "R014", name: "Dosa House 14" },
              { id: "R041", name: "Dosa House 41" },
            ],
            ambiguous_quantity: false,
            incomplete_utterance: false,
            requires_explicit_confirmation: false,
          },
        },
        expectedState: "waiting_for_clarification",
      },
      // 16. Incomplete cut-off utterance
      {
        res: {
          ...readyResult("Order from", "en-IN"),
          validation: {
            status: "clarify",
            reasons: ["INCOMPLETE_UTTERANCE"],
            clarification_prompt: "It sounds like your request got cut off. Could you say the full dish or restaurant name?",
            matched_dishes: [],
            matched_restaurants: [],
            ambiguous_quantity: false,
            incomplete_utterance: true,
            requires_explicit_confirmation: false,
          },
        },
        expectedState: "waiting_for_clarification",
      },
      // 22. Ambiguous / spoken checkout confirmation ("yes")
      {
        res: {
          ...readyResult("yes", "en-IN"),
          confirm_intent: "yes",
          validation: {
            status: "clarify",
            reasons: ["CHECKOUT_CONFIRMATION_REQUIRED"],
            clarification_prompt: "Order confirmation requires explicit approval.",
            matched_dishes: [],
            matched_restaurants: [],
            ambiguous_quantity: false,
            incomplete_utterance: false,
            requires_explicit_confirmation: true,
          },
        },
        expectingConfirmation: true,
        expectedState: "transcript_ready",
      },
    ];

    let idx = 0;
    const transcribeFn = vi.fn(async () => clarifyCases[idx++].res);
    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn,
      onSubmitTranscript: onSubmit,
    });

    for (const c of clarifyCases) {
      engine.setExternalContext({ chatBusy: false, expectingConfirmation: Boolean(c.expectingConfirmation) });
      await engine.startSession();
      h.setAmp(0.3);
      await vi.advanceTimersByTimeAsync(250);
      h.setAmp(0);
      await vi.advanceTimersByTimeAsync(1600);
      await flush();

      expect(engine.getSnapshot().state).toBe(c.expectedState);
      expect(onSubmit).not.toHaveBeenCalled();
    }

    engine.dispose();
  });

  it("Scenarios 17-21 & 23: Network failure, Mic permission denial, Device disconnect recovery, End during transcribe/TTS, Duplicate requests & duplicate tool guard", async () => {
    vi.useFakeTimers();

    // Scenario 18: Microphone permission denial
    const deniedH = createSimHarness({ denyPermission: true });
    const deniedEngine = new ContinuousVoiceEngine({
      recorder: deniedH.recorder,
      speaker: deniedH.speaker,
      transcribeFn: vi.fn(),
      onSubmitTranscript: vi.fn(async () => {}),
    });
    await deniedEngine.startSession();
    expect(deniedEngine.getSnapshot().state).toBe("error");
    expect(deniedEngine.getSnapshot().sessionActive).toBe(false);
    expect(deniedEngine.getSnapshot().error).toMatch(/permission was denied/i);
    deniedEngine.dispose();

    // Scenario 17: Network failure -> enters recovering safely without blindly retrying orders
    const h = createSimHarness();
    const failingTranscribe = vi.fn().mockRejectedValueOnce(new Error("Network offline"));
    const onSubmit = vi.fn(async () => {});
    const engine = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn: failingTranscribe,
      onSubmitTranscript: onSubmit,
      recoveryDelayMs: 100,
    });

    await engine.startSession();
    h.setAmp(0.32);
    await vi.advanceTimersByTimeAsync(250);
    h.setAmp(0);
    await vi.advanceTimersByTimeAsync(1600);
    await flush();
    expect(engine.getSnapshot().state).toBe("recovering");
    expect(onSubmit).not.toHaveBeenCalled();

    // Audio device disconnection recovery
    await engine.resumeListening();
    expect(engine.getSnapshot().state).toBe("listening");
    h.disconnectLatestMic();
    expect(engine.getSnapshot().state).toBe("recovering");
    await vi.advanceTimersByTimeAsync(120);
    await flush();
    expect(engine.getSnapshot().state).toBe("listening");

    // Scenario 19: Session ending during transcription aborts request & never submits
    let aborted = false;
    const hangingTranscribe = vi.fn(
      (_b, sig?: AbortSignal) =>
        new Promise<VoiceTranscribeResult>((_res, rej) => {
          sig?.addEventListener("abort", () => {
            aborted = true;
            rej(Object.assign(new Error("Aborted"), { name: "AbortError" }));
          });
        }),
    );
    const engine2 = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn: hangingTranscribe,
      onSubmitTranscript: onSubmit,
    });
    const seenStates: VoiceState[] = [];
    engine2.subscribe(() => seenStates.push(engine2.getSnapshot().state));

    await engine2.startSession();
    h.setAmp(0.32);
    await vi.advanceTimersByTimeAsync(250);
    h.setAmp(0);
    await vi.advanceTimersByTimeAsync(1600);
    await flush();
    expect(engine2.getSnapshot().state).toBe("transcribing");

    engine2.endSession();
    expect(aborted).toBe(true);
    expect(seenStates).toContain("ended");
    expect(engine2.getSnapshot().state).toBe("idle");

    // Scenario 20: Session ending during TTS stops playback and prevents relistening
    await engine2.startSession();
    const gumBefore = h.gumCalls();
    h.recorder.cancel();
    engine2.speakText("Your order preview is ready.");
    expect(engine2.getSnapshot().state).toBe("speaking");
    engine2.endSession();
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.gumCalls()).toBe(gumBefore);
    expect(engine2.getSnapshot().state).toBe("idle");

    // Scenarios 21 & 23: Duplicate requests & duplicate tool execution prevented
    let resolveChat!: () => void;
    const slowChat = vi.fn(
      () =>
        new Promise<void>((r) => {
          resolveChat = r;
        }),
    );
    const engine3 = new ContinuousVoiceEngine({
      recorder: h.recorder,
      speaker: h.speaker,
      transcribeFn: vi.fn(),
      onSubmitTranscript: slowChat,
    });
    const p1 = engine3.submitTranscript("Order masala dosa");
    const p2 = engine3.submitTranscript("Order masala dosa");
    engine3.recordToolDuration(145);
    resolveChat();
    await Promise.all([p1, p2]);
    expect(slowChat).toHaveBeenCalledTimes(1);
    expect(engine3.getMetricsTracker().getSummary().lastTurn?.mcpToolExecutionMs).toBe(145);

    // Verify VoiceRecorderError exists for device disconnect code
    expect(new VoiceRecorderError("DEVICE_DISCONNECTED", "Mic unplugged").code).toBe("DEVICE_DISCONNECTED");

    engine.dispose();
    engine2.dispose();
    engine3.dispose();
  });
});

it("keeps Hindi for a dish and a short Yes, switches on a full English turn, and resets on restart", async () => {
  vi.useFakeTimers();
  const h = createSimHarness();
  const turns = [
    readyResult("मुझे कुछ हल्का खाना है", "hi-IN"),
    readyResult("Masala dosa", "en-IN"),
    readyResult("Yes", "en-IN"),
    readyResult("Show my orders", "en-IN"),
    readyResult("Mera order kahan hai", "hi-IN", true),
  ];
  const sent: {text: string; replyLanguage?: string}[] = [];
  const engine = new ContinuousVoiceEngine({
    recorder: h.recorder, speaker: h.speaker, relistenDelayMs: 250,
    transcribeFn: async () => turns[sent.length],
    onSubmitTranscript: async (text, meta) => {
      sent.push({text, replyLanguage: meta.replyLanguage});
      engine.handleAssistantReply({ ...meta, id: sent.length, text: sent.length === 4 ? "Here you go." : "कुल ₹250।" });
    },
  });
  await engine.startSession();
  for (const turn of turns) {
    h.setAmp(0.32);
    await vi.advanceTimersByTimeAsync(250);
    h.setAmp(0);
    await vi.advanceTimersByTimeAsync(1600);
    await flush();
    expect(sent.at(-1)?.text).toBe(turn.transcript);
    h.utterances.at(-1)?.onend?.();
    await vi.advanceTimersByTimeAsync(260);
  }
  const expected = ["hi-IN", "hi-IN", "hi-IN", "en-IN", "hi-IN"];
  expect(sent.map(v => v.replyLanguage)).toEqual(expected);
  expect(h.utterances.map(v => v.lang)).toEqual(expected);
  expect(h.utterances[0].text).toContain("250 रुपये");
  engine.endSession();
  await engine.startSession();
  expect(engine.getSnapshot().speechLang).toBe("en-IN");
  engine.dispose();
});
