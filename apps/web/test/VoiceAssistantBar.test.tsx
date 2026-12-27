import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { VoiceAssistantBar, type VoiceController } from "../src/components/VoiceAssistantBar.tsx";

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
    autoSpeak: true,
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
    voiceResolution: {
      voice: null,
      requestedLang: "en-IN",
      exactMatch: true,
      fallbackUsed: false,
      notice: null,
    },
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

describe("One-Button VoiceAssistantBar UI & Accessibility", () => {
  it("shows ONLY the Start Voice Assistant button before starting and hides manual language/silence/PTT/auto-speak controls", () => {
    const voice = makeController();
    const html = renderToStaticMarkup(<VoiceAssistantBar voice={voice} />);

    expect(html).toContain('aria-label="Genie Voice Assistant"');
    expect(html).toContain('aria-label="Start Voice Assistant"');
    expect(html).toContain("Start Voice Assistant");
    expect(html).toContain("Audio is sent securely for transcription and is never stored");

    // Removed manual/developer controls must NOT appear in normal UI
    expect(html).not.toContain("Spoken input language");
    expect(html).not.toContain("Silence auto-stop delay");
    expect(html).not.toContain("Spoken reply voice language");
    expect(html).not.toContain("Auto-speak");
    expect(html).not.toContain("Start voice recording");
  });

  it("renders all simplified active status labels cleanly: Listening, Recording, Understanding, Genie thinking, Genie speaking, Interrupted, Recovering", () => {
    const cases: { state: VoiceController["state"]; expectedLabel: string }[] = [
      { state: "listening", expectedLabel: "Listening" },
      { state: "recording", expectedLabel: "Recording" },
      { state: "transcribing", expectedLabel: "Understanding" },
      { state: "understanding", expectedLabel: "Understanding" },
      { state: "thinking", expectedLabel: "Genie thinking" },
      { state: "processing_tools", expectedLabel: "Genie thinking" },
      { state: "speaking", expectedLabel: "Genie speaking" },
      { state: "interrupted", expectedLabel: "Interrupted" },
      { state: "recovering", expectedLabel: "Recovering" },
    ];

    for (const c of cases) {
      const html = renderToStaticMarkup(
        <VoiceAssistantBar voice={makeController({ sessionActive: true, state: c.state })} />,
      );
      expect(html).toContain(c.expectedLabel);
      expect(html).toContain("End Voice Session");
    }
  });

  it("renders calm horizontal level bar during listening/recording and wires Interrupt Genie + End Voice Session + Mute", () => {
    const toggleMute = vi.fn().mockResolvedValue(undefined);
    const interruptGenie = vi.fn().mockResolvedValue(undefined);
    const endSession = vi.fn();

    const recHtml = renderToStaticMarkup(
      <VoiceAssistantBar voice={makeController({ sessionActive: true, state: "recording", level: 0.65 })} />,
    );
    expect(recHtml).toContain('aria-label="Live microphone audio level"');
    expect(recHtml).toContain("voice-level-fill");

    const speakingTree = VoiceAssistantBar({
      voice: makeController({
        sessionActive: true,
        state: "speaking",
        detectedLanguage: "hi-IN",
        languageAnalysis: {
          detected_language: "hi-IN",
          script: "latin",
          code_switched: true,
          reliable: true,
          provider_confidence: 0.93,
          note: null,
        },
        toggleMute,
        interruptGenie,
        endSession,
      }),
    });
    const speakingHtml = renderToStaticMarkup(speakingTree);
    expect(speakingHtml).toContain("Hindi · Mixed");
    expect(speakingHtml).toContain("Interrupt Genie");
    expect(speakingHtml).toContain("End Voice Session");
    expect(speakingHtml).toContain("microphone paused to prevent echo");

    const [muteBtn] = findElements(speakingTree, (el) => el.type === "button" && el.props["aria-label"] === "Mute microphone");
    (muteBtn.props.onClick as () => void)();
    expect(toggleMute).toHaveBeenCalledTimes(1);

    const [intBtn] = findElements(speakingTree, (el) => el.type === "button" && el.props["aria-label"] === "Interrupt Genie");
    (intBtn.props.onClick as () => void)();
    expect(interruptGenie).toHaveBeenCalledTimes(1);

    const [endBtn] = findElements(speakingTree, (el) => el.type === "button" && el.props["aria-label"] === "End Voice Session");
    (endBtn.props.onClick as () => void)();
    expect(endSession).toHaveBeenCalledTimes(1);
  });

  it("renders catalogue clarification suggestions, low-confidence warning, editable transcript, and prevents duplicate submission", () => {
    const setTranscript = vi.fn();
    const submitTranscript = vi.fn().mockResolvedValue(undefined);
    const useEnglishInterpretation = vi.fn();

    const tree = VoiceAssistantBar({
      voice: makeController({
        sessionActive: true,
        state: "waiting_for_clarification",
        transcript: "paneer birani",
        englishText: "paneer biryani",
        detectedLanguage: "en-IN",
        confidence: 0.54,
        lowConfidence: true,
        clarificationPrompt: "Did you mean Paneer Biryani (Regular)? Please clarify.",
        validation: {
          status: "clarify",
          reasons: ["AMBIGUOUS_DISH"],
          clarification_prompt: "Did you mean Paneer Biryani (Regular)? Please clarify.",
          matched_dishes: [{ id: "D0010", name: "Paneer Biryani (Regular)", restaurant_name: "Spice Kitchen 12" }],
          matched_restaurants: [],
          ambiguous_quantity: false,
          incomplete_utterance: false,
          requires_explicit_confirmation: false,
        },
        setTranscript,
        submitTranscript,
        useEnglishInterpretation,
      }),
    });

    const html = renderToStaticMarkup(tree);
    expect(html).toContain("54% confidence");
    expect(html).toContain("Did you mean Paneer Biryani (Regular)?");
    expect(html).toContain("Paneer Biryani (Regular) · Spice Kitchen 12");
    expect(html).toContain("Use English wording");
    expect(html).toContain("Resume Listening");

    const [textarea] = findElements(tree, (el) => el.type === "textarea");
    (textarea.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "Order Paneer Biryani (Regular)" },
    });
    expect(setTranscript).toHaveBeenCalledWith("Order Paneer Biryani (Regular)");

    const [sendBtn] = findElements(tree, (el) => el.type === "button" && el.props.children === "Send to Genie");
    (sendBtn.props.onClick as () => void)();
    expect(submitTranscript).toHaveBeenCalledTimes(1);

    // Disabled when busy or blank
    const busyTree = VoiceAssistantBar({
      voice: makeController({ sessionActive: true, state: "transcript_ready", transcript: "Masala Dosa" }),
      disabled: true,
    });
    const [busySend] = findElements(busyTree, (el) => el.type === "button" && el.props.children === "Send to Genie");
    expect(busySend.props.disabled).toBe(true);
  });

  it("renders checkout confirmation safety banner, regional fallback notice, unsupported browser notice, and error alert", () => {
    const confirmHtml = renderToStaticMarkup(
      <VoiceAssistantBar
        voice={makeController({
          sessionActive: true,
          state: "transcript_ready",
          transcript: "yes",
          confidence: 0.98,
          confirmationHold: true,
        })}
      />,
    );
    expect(confirmHtml).toContain("Order confirmation requires your explicit approval");

    const fallbackHtml = renderToStaticMarkup(
      <VoiceAssistantBar
        voice={makeController({
          sessionActive: true,
          state: "listening",
          voiceResolution: {
            voice: null,
            requestedLang: "kn-IN",
            exactMatch: false,
            fallbackUsed: true,
            notice: "Kannada (India) voice is not installed in this browser. Falling back to Rishi (en-IN).",
          },
        })}
      />,
    );
    expect(fallbackHtml).toContain("Kannada (India) voice is not installed");

    const unsupportedHtml = renderToStaticMarkup(
      <VoiceAssistantBar
        voice={makeController({
          recordingSupport: {
            supported: false,
            code: "UNSUPPORTED_BROWSER",
            reason: "This browser does not support voice recording.",
          },
        })}
      />,
    );
    expect(unsupportedHtml).toContain("does not support voice recording");

    const errHtml = renderToStaticMarkup(
      <VoiceAssistantBar voice={makeController({ state: "error", error: "Microphone permission was denied." })} />,
    );
    expect(errHtml).toContain('role="alert"');
    expect(errHtml).toContain("Microphone permission was denied.");
  });
});
