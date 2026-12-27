import { describe, expect, it, vi } from "vitest";
import { ContinuousVoiceEngine, type RecorderLike, type SpeakerLike } from "../src/lib/continuousVoiceEngine.ts";

function makeFakeRecorder(): RecorderLike {
  return {
    isSupported: () => true,
    isRecording: () => false,
    start: vi.fn(async () => {}),
    stop: vi.fn(),
    cancel: vi.fn(),
    setMuted: vi.fn(),
  };
}

function makeFakeSpeaker(): SpeakerLike {
  return {
    isSupported: () => false,
    speak: vi.fn(),
    stop: vi.fn(),
    subscribeVoices: vi.fn(() => () => {}),
    resolveVoice: vi.fn(() => ({
      requestedLang: "en-IN",
      effectiveLang: "en-IN",
      voiceName: null,
      exactMatch: false,
      fallbackUsed: false,
      notice: null,
    })),
  } as unknown as SpeakerLike;
}

describe("P1-01 frontend post-submission voice error wording", () => {
  it("does not assert cart is unchanged when post-submission chat call rejects with a non-Error value", async () => {
    const engine = new ContinuousVoiceEngine({
      recorder: makeFakeRecorder(),
      speaker: makeFakeSpeaker(),
      transcribe: vi.fn(),
      onSubmitTranscript: vi.fn(async () => {
        throw "network_drop";
      }),
    });

    await engine.submitTranscript("yes");
    const snap = engine.getSnapshot();
    expect(snap.state).toBe("error");
    expect(snap.error).not.toMatch(/cart is unchanged/i);
    expect(snap.error).toMatch(/could not confirm|check your cart and Orders/i);
  });
});
