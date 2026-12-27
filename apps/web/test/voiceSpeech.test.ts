import { describe, expect, it, vi } from "vitest";
import { formatSpokenText, resolveSpeechVoice, VoiceSpeaker } from "../src/lib/voiceSpeech.ts";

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

function makeVoice(name: string, lang: string): SpeechSynthesisVoice {
  return {
    name,
    lang,
    default: false,
    localService: true,
    voiceURI: `${name}-${lang}`,
  };
}

function makeMockSynth(initialVoices: SpeechSynthesisVoice[]) {
  let voices = initialVoices;
  const utterances: MockUtterance[] = [];
  const listeners = new Set<() => void>();

  const synth = {
    getVoices: vi.fn(() => voices),
    speak: vi.fn((u: MockUtterance) => {
      utterances.push(u);
      u.onstart?.();
    }),
    cancel: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    addEventListener: vi.fn((ev: string, fn: () => void) => {
      if (ev === "voiceschanged") listeners.add(fn);
    }),
    removeEventListener: vi.fn((ev: string, fn: () => void) => {
      if (ev === "voiceschanged") listeners.delete(fn);
    }),
  } as unknown as SpeechSynthesis;

  return {
    synth,
    utterances,
    setVoices(next: SpeechSynthesisVoice[]) {
      voices = next;
      for (const fn of listeners) fn();
    },
  };
}

describe("formatSpokenText", () => {
  it("strips markdown, bullets, internal IDs, and converts currency and abbreviations", () => {
    const raw = [
      "### Top Picks",
      "- **Paneer Biryani** (D0042 at R012) — ₹270, arrives in 25 mins (ETA ~25 min).",
      "- Combo Meal: 2 × ₹1,250. Order ID: 123e4567-e89b-12d3-a456-426614174000",
    ].join("\n");

    const spoken = formatSpokenText(raw);
    expect(spoken).not.toContain("**");
    expect(spoken).not.toContain("###");
    expect(spoken).not.toContain("D0042");
    expect(spoken).not.toContain("R012");
    expect(spoken).not.toContain("123e4567");
    expect(spoken).toContain("270 rupees");
    expect(spoken).toContain("1250 rupees");
    expect(spoken).toContain("25 minutes");
    expect(spoken).toContain("estimated delivery time");
  });

  it("refuses to read raw JSON payloads aloud", () => {
    expect(formatSpokenText('{"restaurants":[{"id":"R001"}]}')).toBe("");
    expect(formatSpokenText('[1, 2, 3]')).toBe("");
  });

  it("truncates overly long replies cleanly at a sentence boundary", () => {
    const longReply = `${"Paneer tikka is ₹240 and matches your diet. ".repeat(18)}End.`;
    const spoken = formatSpokenText(longReply, 180);
    expect(spoken.length).toBeLessThanOrEqual(181);
    expect(spoken.endsWith(".") || spoken.endsWith("…")).toBe(true);
  });
});

describe("resolveSpeechVoice & VoiceSpeaker", () => {
  it.each(["never starts", "never ends", "throws"])("releases stalled playback once if the browser %s", (mode) => {
    vi.useFakeTimers();
    const { synth, utterances } = makeMockSynth([]);
    const speaker = new VoiceSpeaker({ speechSynthesis: synth, UtteranceCtor: MockUtterance as unknown as typeof SpeechSynthesisUtterance });
    const onError = vi.fn(), onEnd = vi.fn();
    try {
      if (mode !== "never ends") vi.mocked(synth.speak).mockImplementationOnce((u) => {
        utterances.push(u as unknown as MockUtterance);
        if (mode === "throws") throw new Error("unavailable");
      });
      speaker.speak("Order summary", "en-IN", { onError, onEnd });
      vi.advanceTimersByTime(mode === "never ends" ? 50_000 : 8_000);
      expect(speaker.isSpeaking()).toBe(false);
      expect(onError).toHaveBeenCalledTimes(1);
      utterances[0].onend?.();
      expect(onEnd).not.toHaveBeenCalled();
    } finally {
      speaker.dispose();
      vi.useRealTimers();
    }
  });

  it("selects exact regional voice when installed and honestly discloses fallback when missing", () => {
    const voices = [makeVoice("Rishi", "en-IN"), makeVoice("Lekha", "hi-IN")];

    const hi = resolveSpeechVoice(voices, "hi-IN");
    expect(hi.exactMatch).toBe(true);
    expect(hi.fallbackUsed).toBe(false);
    expect(hi.voice?.name).toBe("Lekha");
    expect(hi.notice).toBeNull();

    const kn = resolveSpeechVoice(voices, "kn-IN");
    expect(kn.exactMatch).toBe(false);
    expect(kn.fallbackUsed).toBe(true);
    expect(kn.voice?.name).toBe("Rishi");
    expect(kn.notice).toMatch(/Kannada \(India\) voice is not installed/i);
  });

  it("supports speak, pause, resume, stop, and immediate barge-in with no overlapping utterances", () => {
    const { synth, utterances } = makeMockSynth([makeVoice("Rishi", "en-IN")]);
    const speaker = new VoiceSpeaker({
      speechSynthesis: synth,
      UtteranceCtor: MockUtterance as unknown as typeof SpeechSynthesisUtterance,
    });

    const onEnd1 = vi.fn();
    const onStart2 = vi.fn();
    const onEnd2 = vi.fn();

    speaker.speak("First response ₹250", "en-IN", { onEnd: onEnd1 });
    expect(speaker.isSpeaking()).toBe(true);
    expect(utterances).toHaveLength(1);
    expect(utterances[0].text).toBe("First response 250 rupees");

    speaker.pause();
    expect(speaker.isPaused()).toBe(true);
    speaker.resume();
    expect(speaker.isPaused()).toBe(false);

    // Second speak triggers immediate barge-in cancellation so utterances never overlap
    speaker.speak("Second response in 20 min", "en-IN", { onStart: onStart2, onEnd: onEnd2 });
    expect(synth.cancel).toHaveBeenCalledTimes(2);
    expect(onStart2).toHaveBeenCalledTimes(1);

    // Late onend from first cancelled utterance must be ignored
    utterances[0].onend?.();
    expect(onEnd1).not.toHaveBeenCalled();
    expect(speaker.isSpeaking()).toBe(true);

    // Explicit stop immediately cancels playback
    speaker.stop();
    expect(speaker.isSpeaking()).toBe(false);
    utterances[1].onend?.();
    expect(onEnd2).not.toHaveBeenCalled();
  });

  it("handles asynchronous voiceschanged updates and cleans up listeners on dispose", () => {
    const { synth, setVoices } = makeMockSynth([]);
    const speaker = new VoiceSpeaker({
      speechSynthesis: synth,
      UtteranceCtor: MockUtterance as unknown as typeof SpeechSynthesisUtterance,
    });

    const onChange = vi.fn();
    speaker.subscribeVoices(onChange);
    expect(speaker.resolveVoice("te-IN").voice).toBeNull();

    setVoices([makeVoice("Telugu Voice", "te-IN")]);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(speaker.resolveVoice("te-IN").exactMatch).toBe(true);

    speaker.dispose();
    expect(synth.removeEventListener).toHaveBeenCalledWith("voiceschanged", expect.any(Function));
    expect(synth.cancel).toHaveBeenCalled();
  });
});

it("keeps Hindi speech, including currency and time, when only English voices are listed", () => {
  const { synth, utterances } = makeMockSynth([makeVoice("Rishi", "en-IN")]);
  const speaker = new VoiceSpeaker({ speechSynthesis: synth, UtteranceCtor: MockUtterance as unknown as typeof SpeechSynthesisUtterance });
  const resolution = speaker.speak("कुल ₹1,250। ETA 20 min।", "hi-IN");
  expect(utterances[0].lang).toBe("hi-IN");
  expect(utterances[0].voice).toBeNull();
  expect(utterances[0].text).toContain("1250 रुपये");
  expect(utterances[0].text).toContain("20 मिनट");
  expect(utterances[0].text).not.toMatch(/[a-z]/i);
  expect(resolution.notice).toBeTruthy();
  speaker.dispose();
});
