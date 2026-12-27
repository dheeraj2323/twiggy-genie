import type { useVoiceController } from "../lib/useVoiceController.ts";
import type { LiveVoiceState } from "../lib/openaiLiveClient.ts";

export type VoiceController = ReturnType<typeof useVoiceController> & {
  voiceProvider?: "legacy" | "openai_live";
  liveState?: LiveVoiceState | null;
  liveSessionId?: string | null;
  liveModel?: string | null;
  reconnect?: () => Promise<void>;
};

interface Props {
  voice: VoiceController;
  disabled?: boolean;
}

const LANG_LABELS: Record<string, string> = {
  "en-IN": "English",
  "hi-IN": "Hindi",
  "kn-IN": "Kannada",
  "te-IN": "Telugu",
};

export function VoiceAssistantBar({ voice, disabled }: Props) {
  const {
    state,
    sessionActive,
    muted,
    recordingSupport,
    ttsSupported,
    level,
    transcript,
    setTranscript,
    englishText,
    detectedLanguage,
    languageAnalysis,
    validation,
    clarificationPrompt,
    confidence,
    lowConfidence,
    confirmationHold,
    recoveryNote,
    error,
    voiceResolution,
    inactivityRemainingSec,
    inactivityNotice,
    startSession,
    endSession,
    toggleMute,
    interruptGenie,
    resumeListening,
    submitTranscript,
    useEnglishInterpretation,
  } = voice;

  const isLiveMode = voice.voiceProvider === "openai_live";
  const isListening = state === "listening";
  const isRecording = state === "recording";
  const isCapturing = isListening || isRecording;
  const isUnderstanding = state === "transcribing" || state === "understanding";
  const isThinking = state === "thinking" || state === "processing_tools";
  const isSpeaking = state === "speaking";
  const isInterrupted = state === "interrupted";
  const isRecovering = state === "recovering";
  const isReviewing = state === "transcript_ready" || state === "waiting_for_clarification";

  const showEnglishSwitch =
    Boolean(englishText) &&
    englishText!.trim().toLowerCase() !== transcript.trim().toLowerCase();

  const statusInfo = (() => {
    if (!sessionActive) {
      if (isLiveMode && (voice.liveState === "requesting_mic" || voice.liveState === "connecting")) {
        return {
          cls: "info",
          label: voice.liveState === "requesting_mic" ? "Requesting mic" : "Connecting",
          detail: recoveryNote ?? "Connecting realtime voice…",
        };
      }
      return null;
    }
    if (muted) return { cls: "warn", label: "Muted", detail: "Microphone is muted. Tap Unmute to resume." };
    if (isListening) {
      return {
        cls: "ok",
        label: inactivityRemainingSec !== null ? `Listening · ${inactivityRemainingSec}s` : "Listening",
        detail:
          inactivityRemainingSec !== null
            ? `Listening · ${inactivityRemainingSec}s until automatic stop`
            : "Listening — speak naturally in English, Hindi, Kannada, or Telugu.",
      };
    }
    if (isRecording) return { cls: "live", label: isLiveMode ? "Speaking" : "Recording", detail: isLiveMode ? "Hearing your request…" : "Recording your request…" };
    if (isUnderstanding) return { cls: "info", label: isLiveMode ? "Delegating" : "Understanding", detail: isLiveMode ? "Sending request to Genie backend…" : "Transcribing and checking your request…" };
    if (isThinking) return { cls: "info", label: "Genie thinking", detail: "Checking real restaurants and preparing your answer…" };
    if (isSpeaking) return { cls: "speak", label: "Genie speaking", detail: isLiveMode ? "Genie is speaking via live audio. Speak naturally or tap Interrupt to barge in." : "Genie is speaking (microphone paused to prevent echo). Press Space or Interrupt to speak." };
    if (isInterrupted) return { cls: "warn", label: "Interrupted", detail: "Interrupted — resuming listening…" };
    if (isRecovering) return { cls: "warn", label: isLiveMode ? "Reconnecting" : "Recovering", detail: recoveryNote ?? "Recovering voice connection…" };
    if (isReviewing && voice.retryPending) return { cls: "warn", label: "Clarify your request", detail: "I’ll listen again automatically. Please repeat your full request." };
    if (isReviewing) return { cls: "warn", label: "Understanding", detail: clarificationPrompt ?? "Please review your request before sending." };
    if (state === "error") return { cls: "err", label: "Error", detail: error || "Voice session encountered an error." };
    return { cls: "ok", label: "Listening", detail: "Voice assistant ready." };
  })();

  const detectedLangLabel = LANG_LABELS[detectedLanguage] ?? null;

  return (
    <section
      className={`voice-bar${sessionActive ? " session-active" : ""}`}
      aria-label="Genie Voice Assistant"
    >
      <div className="voice-row">
        <div className="voice-primary-controls">
          {!sessionActive ? (
            <button
              type="button"
              className="voice-session-btn"
              disabled={disabled || !recordingSupport.supported || isUnderstanding}
              onClick={() => void startSession()}
              aria-label="Start Voice Assistant"
            >
              <span aria-hidden="true">🎙</span>
              <span>Start Voice Assistant</span>
            </button>
          ) : (
            <>
              {statusInfo && (
                <span className={`voice-state-badge ${statusInfo.cls}`} role="status">
                  {statusInfo.label}
                </span>
              )}

              {detectedLangLabel && (
                <span className="cap-tag" aria-label="Detected language">
                  {detectedLangLabel}
                  {languageAnalysis?.code_switched ? " · Mixed" : ""}
                </span>
              )}

              <button
                type="button"
                className={muted ? "voice-mute-btn muted" : "voice-mute-btn"}
                aria-pressed={muted}
                aria-label={muted ? "Unmute microphone" : "Mute microphone"}
                onClick={() => void toggleMute()}
              >
                {muted ? "Unmute" : "Mute"}
              </button>

              {isSpeaking && (
                <button
                  type="button"
                  className="voice-mic-btn interrupt"
                  onClick={() => void interruptGenie()}
                  aria-label="Interrupt Genie"
                >
                  Interrupt Genie
                </button>
              )}

              {(state === "idle" || isRecovering) && !muted && !disabled && (
                <button
                  type="button"
                  className="btn-outline sm"
                  onClick={() => void resumeListening()}
                  aria-label="Resume listening"
                >
                  Resume Listening
                </button>
              )}

              <button
                type="button"
                className="btn-danger sm"
                onClick={endSession}
                aria-label="End Voice Session"
              >
                End Voice Session
              </button>
            </>
          )}
        </div>
      </div>

      {/* Browser support or concise privacy notice */}
      {!recordingSupport.supported ? (
        <p className="voice-notice warn" role="status">
          {recordingSupport.reason}
        </p>
      ) : (
        <p className="voice-privacy-note">
          {isLiveMode
            ? sessionActive
              ? "Live voice session active · Real-time WebRTC audio · Typed messages remain silent."
              : "Real-time voice ordering with Genie Live. Audio is streamed securely and never stored."
            : sessionActive
              ? "Voice session active · Automatic language detection (English, Hindi, Kannada, Telugu) · Audio is never stored."
              : "Hands-free voice ordering in English, Hindi, Kannada, or Telugu. Audio is sent securely for transcription and is never stored."}
        </p>
      )}

      {/* Automatic inactivity termination notice */}
      {!sessionActive && inactivityNotice && (
        <p className="voice-notice info" role="status">
          {inactivityNotice}
        </p>
      )}

      {/* Honest regional TTS voice fallback notice */}
      {sessionActive && ttsSupported && voiceResolution && !voiceResolution.exactMatch && voiceResolution.notice && (
        <p className="voice-notice info" role="status">
          {voiceResolution.notice}
        </p>
      )}

      {/* Clean calm live status bar during active session */}
      {sessionActive && statusInfo && (!isReviewing || voice.retryPending) && state !== "error" && (
        <div className="voice-live-panel" role="status" aria-live="polite">
          <span
            className={isRecording ? "rec-dot" : isSpeaking ? "speak-dot" : "listen-dot"}
            aria-hidden="true"
          />
          <span className="voice-live-label">{statusInfo.detail}</span>
          {isCapturing && (
            <div className="voice-waveform" aria-label="Live microphone audio level">
              <span
                className="voice-level-fill"
                style={{ width: `${Math.max(8, Math.min(100, Math.round(level * 100)))}%` }}
              />
            </div>
          )}
        </div>
      )}

      {/* Clarification / Confidence / Checkout Confirmation Safety Panel */}
      {isReviewing && voice.retryPending && transcript && (
        <button type="button" className="btn-outline sm" onClick={() => setTranscript(transcript)}>
          Edit transcript
        </button>
      )}
      {isReviewing && !voice.retryPending && (
        <div className="voice-transcript-box" role="region" aria-label="Review voice transcript">
          <div className="voice-transcript-head">
            <div className="voice-transcript-meta">
              <strong>{confirmationHold ? "Confirm order action" : "Clarify your request"}</strong>
              {detectedLangLabel && <span className="cap-tag">{detectedLangLabel}</span>}
              {confidence !== null && (
                <span className={`status-pill ${lowConfidence ? "warn" : "ok"}`}>
                  {Math.round(confidence * 100)}% confidence
                </span>
              )}
            </div>
            {showEnglishSwitch && (
              <button type="button" className="link-btn sm" onClick={useEnglishInterpretation}>
                Use English wording
              </button>
            )}
          </div>

          {confirmationHold ? (
            <p className="warn-inline" role="alert">
              {voice.speechLang === "hi-IN" ? "ऑर्डर देने से पहले कृपया पूरा विवरण देखकर स्क्रीन पर पुष्टि करें।" :
                "Order confirmation requires your explicit approval — review and tap Send to Genie, or use the Confirm button on the order preview."}
            </p>
          ) : clarificationPrompt ? (
            <p className="warn-inline" role="alert">
              {clarificationPrompt}
            </p>
          ) : null}

          {/* Grounded real catalogue candidates when dish or restaurant name was ambiguous */}
          {validation && (validation.matched_restaurants.length > 1 || (validation.reasons.includes("AMBIGUOUS_DISH") && validation.matched_dishes.length > 0)) && (
            <div className="filter-pills" aria-label="Catalogue clarification suggestions">
              {validation.reasons.includes("AMBIGUOUS_RESTAURANT") &&
                validation.matched_restaurants.map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    className="pill"
                    onClick={() => setTranscript(`${transcript.trim()} (${r.name})`.trim())}
                  >
                    {r.name}
                  </button>
                ))}
              {validation.reasons.includes("AMBIGUOUS_DISH") &&
                validation.matched_dishes.map((d) => (
                  <button
                    key={d.id}
                    type="button"
                    className="pill"
                    onClick={() => setTranscript(`Order ${d.name} from ${d.restaurant_name}`)}
                  >
                    {d.name} · {d.restaurant_name}
                  </button>
                ))}
            </div>
          )}

          <label>
            <span className="sr">Editable voice transcript</span>
            <textarea
              rows={2}
              maxLength={2000}
              value={transcript}
              onChange={(e) => setTranscript(e.target.value)}
              placeholder="Edit or clarify your request before sending…"
            />
          </label>

          <div className="actions">
            <button
              type="button"
              className="primary sm"
              disabled={disabled || !transcript.trim()}
              onClick={() => void submitTranscript()}
            >
              Send to Genie
            </button>
            {sessionActive && (
              <button type="button" className="btn-outline sm" onClick={() => void resumeListening()}>
                Resume Listening
              </button>
            )}
            <button type="button" className="btn-ghost sm" onClick={endSession}>
              End Voice Session
            </button>
          </div>
        </div>
      )}

      {/* Recoverable error notice without losing typed draft */}
      {state === "error" && error && (
        <div className="voice-error-row" role="alert">
          <span>{error}</span>
          <div className="actions">
            {recordingSupport.supported && (
              <button
                type="button"
                className="btn-outline sm"
                onClick={() => void (sessionActive ? resumeListening() : startSession())}
              >
                Retry
              </button>
            )}
            <button type="button" className="btn-ghost sm" onClick={endSession}>
              Dismiss
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
