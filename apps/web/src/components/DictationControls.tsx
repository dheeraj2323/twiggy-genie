// Reusable ChatGPT-style One-Shot Voice Dictation controls for message composers
// (Full Genie page and Floating Genie mini-chat). Completely separate from VoiceAssistantBar.
import type { VoiceDictationController } from "../lib/useVoiceDictation.ts";

function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export interface DictationMicButtonProps {
  dictation: VoiceDictationController;
  disabled?: boolean;
  continuousVoiceActive?: boolean;
  className?: string;
}

export function DictationMicButton({
  dictation,
  disabled = false,
  continuousVoiceActive = false,
  className = "composer-mic-btn",
}: DictationMicButtonProps) {
  const isRecording = dictation.state === "recording";
  const isTranscribing = dictation.state === "transcribing";
  const isBlocked = disabled || isTranscribing || continuousVoiceActive || !dictation.supported;

  const ariaLabel = isRecording
    ? "Stop dictation"
    : isTranscribing
      ? "Transcribing dictation"
      : continuousVoiceActive
        ? "Voice session active — end voice session to dictate"
        : !dictation.supported
          ? "Voice dictation unavailable in this browser"
          : "Dictate message";

  const title = isRecording
    ? "Click to finish recording (or pause speaking to stop automatically)"
    : isTranscribing
      ? "Transcribing…"
      : continuousVoiceActive
        ? "End Voice Session to use one-shot dictation"
        : !dictation.supported
          ? dictation.supportReason ?? "Voice dictation unavailable"
          : "Dictate a message";

  return (
    <button
      type="button"
      className={`${className}${isRecording ? " recording" : ""}${isTranscribing ? " transcribing" : ""}`}
      disabled={!isRecording && isBlocked}
      aria-pressed={isRecording}
      aria-label={ariaLabel}
      title={title}
      onClick={() => {
        if (isRecording) {
          if (dictation.speechDetected) void dictation.stopAndTranscribe();
          else dictation.cancel();
        } else {
          void dictation.start();
        }
      }}
    >
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <rect x="9" y="2" width="6" height="12" rx="3" />
        <path d="M5 10a7 7 0 0 0 14 0" />
        <line x1="12" y1="17" x2="12" y2="21" />
        <line x1="8" y1="21" x2="16" y2="21" />
      </svg>
    </button>
  );
}

export interface DictationStatusStripProps {
  dictation: VoiceDictationController;
  continuousVoiceActive?: boolean;
  compact?: boolean;
}

export function DictationStatusStrip({
  dictation,
  continuousVoiceActive = false,
  compact = false,
}: DictationStatusStripProps) {
  if (dictation.state === "idle") return null;

  if (dictation.state === "recording") {
    return (
      <div
        className={`dictation-strip recording${compact ? " compact" : ""}`}
        role="status"
        aria-live="polite"
      >
        <div className="dictation-strip-main">
          <span className="rec-dot" aria-hidden="true" />
          <span className="dictation-label">
            {dictation.speechDetected ? "Recording…" : "Listening…"}
          </span>
          <span className="dictation-timer" aria-label="Recording duration">
            {formatDuration(dictation.elapsedSec)}
          </span>
          <div className="dictation-waveform" aria-label="Dictation audio level">
            <span
              className="voice-level-fill"
              style={{ width: `${Math.max(10, Math.min(100, Math.round(dictation.level * 100)))}%` }}
            />
          </div>
        </div>
        <button
          type="button"
          className="btn-ghost sm dictation-cancel-btn"
          aria-label="Cancel dictation"
          onClick={dictation.cancel}
        >
          Cancel
        </button>
      </div>
    );
  }

  if (dictation.state === "transcribing") {
    return (
      <div
        className={`dictation-strip transcribing${compact ? " compact" : ""}`}
        role="status"
        aria-live="polite"
      >
        <div className="dictation-strip-main">
          <span className="dictation-spinner" aria-hidden="true" />
          <span className="dictation-label">Transcribing…</span>
        </div>
        <button
          type="button"
          className="btn-ghost sm dictation-cancel-btn"
          aria-label="Cancel dictation"
          onClick={dictation.cancel}
        >
          Cancel
        </button>
      </div>
    );
  }

  return (
    <div
      className={`dictation-strip error${compact ? " compact" : ""}`}
      role="alert"
    >
      <span className="dictation-error-text">{dictation.error}</span>
      <div className="dictation-strip-actions">
        {dictation.supported && !continuousVoiceActive && (
          <button
            type="button"
            className="btn-outline sm"
            onClick={() => void dictation.start()}
          >
            Retry
          </button>
        )}
        <button
          type="button"
          className="btn-ghost sm"
          onClick={dictation.dismissError}
        >
          Dismiss
        </button>
      </div>
    </div>
  );
}
