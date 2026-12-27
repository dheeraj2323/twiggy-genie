import { useCallback, useEffect, useRef, useState } from "react";
import { rupees, type Dish, type Profile, type Restaurant, type SearchResult } from "../api.ts";
import type { ChatTurn } from "../lib/chatTypes.ts";
import { useVoiceDictation, type VoiceDictationController } from "../lib/useVoiceDictation.ts";
import { DictationMicButton, DictationStatusStrip } from "./DictationControls.tsx";
import { VegMark } from "./DishCard.tsx";
import type { VoiceController } from "./VoiceAssistantBar.tsx";

const FALLBACK_IDLE_DICTATION: VoiceDictationController = {
  state: "idle",
  supported: true,
  supportReason: null,
  speechDetected: false,
  level: 0,
  elapsedSec: 0,
  detectedLanguage: "unknown",
  error: "",
  start: async () => {},
  stopAndTranscribe: async () => {},
  cancel: () => {},
  dismissError: () => {},
};

export interface FloatingGenieWidgetProps {
  profile: Profile;
  turns: ChatTurn[];
  voice: VoiceController;
  dictation?: VoiceDictationController;
  chatBusy: boolean;
  addingDishId: string | null;
  addedDishId: string | null;
  onSendMessage: (text: string) => Promise<void> | void;
  onOpenFullGenie: () => void;
  onViewMenu: (restaurantId: string) => void;
  onAddDish: (dish: Dish, restaurantName: string) => void;
  /** Controlled expanded state (optional; falls back to internal state). */
  open?: boolean;
  onOpenChange?: (next: boolean) => void;
  /** Optional initial expanded state for uncontrolled usage / tests. */
  defaultOpen?: boolean;
}

export interface FloatingGenieWidgetViewProps
  extends Omit<FloatingGenieWidgetProps, "open" | "onOpenChange" | "defaultOpen"> {
  open: boolean;
  draft: string;
  onDraftChange: (next: string) => void;
  onSubmitDraft: () => void;
  onToggleOpen: () => void;
  onClose: () => void;
  endRef?: React.RefObject<HTMLDivElement | null>;
  inputRef?: React.RefObject<HTMLTextAreaElement | null>;
}

const LANG_LABELS: Record<string, string> = {
  "en-IN": "English",
  "hi-IN": "Hindi",
  "kn-IN": "Kannada",
  "te-IN": "Telugu",
};

export function getStarterPrompts(diet: Profile["diet"]): string[] {
  if (diet === "jain") {
    return [
      "Find Jain-friendly restaurants",
      "Suggest high-protein meals",
      "Find something under ₹300",
    ];
  }
  return [
    "Find vegetarian restaurants",
    "Suggest high-protein meals",
    "Find something under ₹300",
  ];
}

export function extractTurnRecommendations(turn: ChatTurn): {
  restaurants: { restaurant_id: string; name: string; cuisine: string; rating?: number; open: boolean; open_hours?: string }[];
  dishes: { dish: Dish; restaurant_id: string; restaurant_name: string }[];
} {
  const lastSearchTool = turn.tools.filter((x) => x.name === "search_restaurants" && x.ok).at(-1);
  const search = (turn.editedSearch ?? lastSearchTool?.result) as SearchResult | undefined;
  if (!search) return { restaurants: [], dishes: [] };

  if (search.open_restaurants?.length) {
    return {
      restaurants: search.open_restaurants.slice(0, 3).map((r) => ({
        restaurant_id: r.restaurant_id,
        name: r.name,
        cuisine: r.cuisine,
        open: true,
        open_hours: r.open_hours,
      })),
      dishes: [],
    };
  }

  const list: Restaurant[] = search.restaurants.length > 0 ? search.restaurants : (search.verified_alternatives ?? []);
  const restaurants = list.slice(0, 3).map((r) => ({
    restaurant_id: r.restaurant_id,
    name: r.name,
    cuisine: r.cuisine,
    rating: r.rating,
    open: r.accepting_orders !== false && (r.blocked_reasons?.length ?? 0) === 0,
    open_hours: r.open_hours,
  }));

  const dishes: { dish: Dish; restaurant_id: string; restaurant_name: string }[] = [];
  for (const r of list) {
    for (const d of r.dishes ?? []) {
      if (d.orderable === false || d.is_available === false) continue;
      dishes.push({ dish: d, restaurant_id: r.restaurant_id, restaurant_name: r.name });
      if (dishes.length >= 3) break;
    }
    if (dishes.length >= 3) break;
  }

  return { restaurants, dishes };
}

export function FloatingGenieWidget({
  profile,
  turns,
  voice,
  dictation: injectedDictation,
  chatBusy,
  addingDishId,
  addedDishId,
  onSendMessage,
  onOpenFullGenie,
  onViewMenu,
  onAddDish,
  open: controlledOpen,
  onOpenChange,
  defaultOpen = false,
}: FloatingGenieWidgetProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const [draft, setDraft] = useState("");
  const draftVersionRef = useRef(0);
  const voiceActiveRef = useRef(false);
  voiceActiveRef.current = voice.sessionActive;
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const isControlled = controlledOpen !== undefined;
  const open = isControlled ? controlledOpen : uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (!isControlled) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  const handleDraftChange = useCallback((next: string) => {
    draftVersionRef.current++;
    setDraft(next);
  }, []);

  const handleDictationTranscript = useCallback((text: string) => {
    setDraft((prev) => {
      const trimmed = prev.trim();
      return trimmed ? `${trimmed} ${text}` : text;
    });
    inputRef.current?.focus();
  }, []);

  const ownDictation = useVoiceDictation({
    onTranscript: handleDictationTranscript,
    getDraftVersion: useCallback(() => draftVersionRef.current, []),
    isContinuousVoiceActive: useCallback(() => voiceActiveRef.current, []),
  });
  const activeDictation = injectedDictation ?? ownDictation;

  // Release microphone immediately if mini-chat is closed/minimized during dictation
  useEffect(() => {
    if (!open) {
      activeDictation.cancel();
    }
  }, [open, activeDictation.cancel]);

  const isClarifying = !voice.retryPending && (voice.state === "transcript_ready" || voice.state === "waiting_for_clarification");

  // Automatically surface the panel if clarification or a voice error requires user attention
  useEffect(() => {
    if (isClarifying || (voice.state === "error" && voice.error)) {
      setOpen(true);
    }
  }, [isClarifying, voice.state, voice.error]);

  useEffect(() => {
    if (open) {
      endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [open, turns.length, chatBusy, voice.state]);

  function submitDraft() {
    const trimmed = draft.trim();
    if (!trimmed || chatBusy) return;
    activeDictation.cancel();
    draftVersionRef.current++;
    setDraft("");
    void onSendMessage(trimmed);
  }

  return (
    <FloatingGenieWidgetView
      profile={profile}
      turns={turns}
      voice={voice}
      dictation={activeDictation}
      chatBusy={chatBusy}
      addingDishId={addingDishId}
      addedDishId={addedDishId}
      onSendMessage={onSendMessage}
      onOpenFullGenie={onOpenFullGenie}
      onViewMenu={onViewMenu}
      onAddDish={onAddDish}
      open={open}
      draft={draft}
      onDraftChange={handleDraftChange}
      onSubmitDraft={submitDraft}
      onToggleOpen={() => setOpen(!open)}
      onClose={() => setOpen(false)}
      endRef={endRef}
      inputRef={inputRef}
    />
  );
}

export function FloatingGenieWidgetView({
  profile,
  turns,
  voice,
  dictation = FALLBACK_IDLE_DICTATION,
  chatBusy,
  addingDishId,
  addedDishId,
  onSendMessage,
  onOpenFullGenie,
  onViewMenu,
  onAddDish,
  open,
  draft,
  onDraftChange,
  onSubmitDraft,
  onToggleOpen,
  onClose,
  endRef,
  inputRef,
}: FloatingGenieWidgetViewProps) {
  const {
    state,
    sessionActive,
    muted,
    recordingSupport,
    level,
    transcript,
    setTranscript,
    clarificationPrompt,
    detectedLanguage,
    confidence,
    lowConfidence,
    error,
    recoveryNote,
    inactivityRemainingSec,
    inactivityNotice,
    startSession,
    endSession,
    toggleMute,
    interruptGenie,
    resumeListening,
    submitTranscript,
  } = voice;

  const isListening = state === "listening";
  const isRecording = state === "recording";
  const isCapturing = isListening || isRecording;
  const isUnderstanding = state === "transcribing" || state === "understanding";
  const isThinking = state === "thinking" || state === "processing_tools";
  const isSpeaking = state === "speaking";
  const isRecovering = state === "recovering";
  const isClarifying = state === "transcript_ready" || state === "waiting_for_clarification";

  const statusLabel = muted
    ? "Muted"
    : isRecording
      ? "Recording"
      : isListening
        ? inactivityRemainingSec !== null
          ? `Listening · ${inactivityRemainingSec}s`
          : "Listening"
        : isUnderstanding
          ? "Understanding"
          : isThinking
            ? "Genie thinking"
            : isSpeaking
              ? "Genie speaking"
              : isRecovering
                ? "Recovering"
                : "Active";

  const statusCls =
    muted || isRecovering || isClarifying
      ? "warn"
      : isRecording
        ? "live"
        : isUnderstanding || isThinking
          ? "info"
          : isSpeaking
            ? "speak"
            : "ok";

  const langLabel = LANG_LABELS[detectedLanguage] ?? null;
  const starters = getStarterPrompts(profile.diet);
  const lastTurnId = turns.at(-1)?.id;

  return (
    <div className="floating-genie-wrap" aria-label="Genie quick assistant">
      {open && (
        <section
          className={`floating-genie-panel fg-chat-panel${sessionActive ? " voice-live" : ""}`}
          role="dialog"
          aria-label="Genie mini-chat"
        >
          <header className="fg-chat-head">
            <div className="fg-title-group">
              <span className="genie-avatar sm" aria-hidden="true">G</span>
              <div className="fg-head-meta">
                <h2>Genie</h2>
                {sessionActive ? (
                  <span className={`voice-state-badge ${statusCls}`} role="status">
                    {statusLabel}
                  </span>
                ) : (
                  <span className="fg-online-status">
                    <span className="fg-online-dot" aria-hidden="true" />
                    Online
                  </span>
                )}
              </div>
            </div>
            <div className="fg-head-actions">
              <button
                type="button"
                className={`btn-ghost sm fg-talk-btn${sessionActive ? " active" : ""}`}
                disabled={chatBusy || (!sessionActive && !recordingSupport.supported)}
                aria-pressed={sessionActive}
                aria-label={sessionActive ? "End Voice Session" : "Talk to Genie"}
                title={sessionActive ? "End continuous voice session" : "Start continuous hands-free voice conversation"}
                onClick={() => {
                  if (sessionActive) {
                    endSession();
                  } else {
                    dictation.cancel();
                    void startSession();
                  }
                }}
              >
                {sessionActive ? "Stop Voice" : "Talk"}
              </button>
              <button
                type="button"
                className="btn-ghost sm fg-expand-btn"
                onClick={onOpenFullGenie}
                aria-label="Open full Genie"
                title="Open full Genie conversation page"
              >
                ↗ Full view
              </button>
              <button
                type="button"
                className="btn-ghost sm fg-close-btn"
                onClick={onClose}
                aria-label="Close Genie panel"
                title="Minimize"
              >
                ✕
              </button>
            </div>
          </header>

          <div className="fg-messages" aria-live="polite" aria-busy={chatBusy}>
            <div className="fg-bubble genie fg-welcome">
              <p>Hi! Tell me what you&apos;re craving, and I&apos;ll help you find the right food.</p>
            </div>

            {turns.length === 0 && (
              <div className="fg-starters" role="group" aria-label="Suggested starter prompts">
                {starters.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    className="fg-starter-chip"
                    disabled={chatBusy}
                    onClick={() => void onSendMessage(prompt)}
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            )}

            {turns.map((turn) => {
              const isCurrent = turn.id === lastTurnId;
              if (turn.who === "user") {
                return (
                  <div key={turn.id} className="fg-msg-row user">
                    <div className="fg-bubble user">{turn.text}</div>
                  </div>
                );
              }

              const recs = extractTurnRecommendations(turn);

              return (
                <div key={turn.id} className="fg-msg-row genie">
                  {turn.text ? (
                    <div className={`fg-bubble genie${turn.error ? " err" : ""}`}>
                      <p className="fg-msg-text">{turn.text.replaceAll("**", "")}</p>
                      {turn.failoverNotice && !turn.error && (
                        <p className="failover-notice" role="status">{turn.failoverNotice}</p>
                      )}
                      {turn.error && turn.retryable && turn.userQuery && !chatBusy && (
                        <div className="turn-retry-row">
                          <button
                            type="button"
                            className="btn-ghost sm retry-turn-btn"
                            onClick={() => void onSendMessage(turn.userQuery!)}
                          >
                            Try again
                          </button>
                        </div>
                      )}
                    </div>
                  ) : (
                    !turn.preview &&
                    chatBusy &&
                    isCurrent && (
                      <div className="fg-bubble genie fg-thinking" role="status">
                        <span className="typing-dots" aria-label="Genie is thinking">
                          <i /><i /><i />
                        </span>
                        <span>
                          {turn.tools.length > 0 ? "Checking menus & options…" : "Understanding your request…"}
                        </span>
                      </div>
                    )
                  )}

                  {recs.restaurants.length > 0 && (
                    <div className="fg-rec-list" aria-label="Recommended restaurants">
                      {recs.restaurants.map((r) => (
                        <div key={r.restaurant_id} className="fg-rec-item">
                          <div className="fg-rec-info">
                            <strong>{r.name}</strong>
                            <span className="muted-xs">
                              {r.cuisine}
                              {typeof r.rating === "number" ? ` · ★ ${r.rating.toFixed(1)}` : ""}
                              {r.open ? " · Open" : " · Closed"}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="btn-outline sm"
                            onClick={() => onViewMenu(r.restaurant_id)}
                          >
                            Menu
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  {recs.dishes.length > 0 && (
                    <div className="fg-rec-list" aria-label="Recommended dishes">
                      {recs.dishes.map(({ dish, restaurant_name }) => {
                        const isAdding = addingDishId === dish.dish_id;
                        const isAdded = addedDishId === dish.dish_id;
                        return (
                          <div key={dish.dish_id} className="fg-rec-item">
                            <div className="fg-rec-info">
                              <span className="fg-dish-title">
                                <VegMark type={dish.veg_type} />
                                <strong>{dish.name}</strong>
                              </span>
                              <span className="muted-xs">
                                {restaurant_name} · {rupees(dish.price)}
                              </span>
                            </div>
                            <button
                              type="button"
                              className={isAdded ? "btn-added sm" : "primary sm"}
                              disabled={isAdding}
                              onClick={() => onAddDish(dish, restaurant_name)}
                              aria-label={`Add ${dish.name} from ${restaurant_name} to cart`}
                            >
                              {isAdding ? "…" : isAdded ? "Added" : "+ Add"}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {turn.preview && (
                    <div className="fg-preview-card" role="region" aria-label="Order preview">
                      <div className="fg-preview-head">
                        <strong>{turn.big ? `Confirm large order: ${rupees(turn.preview.total)}` : turn.preview.restaurant?.name ?? "Order Preview"}</strong>
                        <span className="muted-xs">{rupees(turn.preview.total)}</span>
                      </div>
                      <ul className="fg-preview-items">
                        {turn.preview.items.map((item) => (
                          <li key={item.dish_id}>
                            <span>{item.quantity} × {item.name}</span>
                            <span>{rupees(item.line_total)}</span>
                          </li>
                        ))}
                      </ul>
                      {isCurrent && !chatBusy && (
                        <button
                          type="button"
                          className="primary sm"
                          onClick={() => void onSendMessage("yes")}
                        >
                          {turn.big ? `Yes, I accept ${rupees(turn.preview.total)}` : "Yes, place order"}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
            <div ref={endRef} />
          </div>

          {sessionActive && !isClarifying && state !== "error" && (
            <div className="fg-voice-strip" role="status" aria-live="polite">
              <div className="fg-voice-strip-top">
                <span
                  className={isRecording ? "rec-dot" : isSpeaking ? "speak-dot" : "listen-dot"}
                  aria-hidden="true"
                />
                <span className="fg-voice-strip-text">
                  {muted
                    ? "Mic muted"
                    : isRecording
                      ? "Recording…"
                      : isUnderstanding
                        ? "Transcribing…"
                        : isThinking
                          ? "Genie thinking…"
                          : isSpeaking
                            ? "Genie speaking…"
                            : isRecovering
                              ? recoveryNote ?? "Recovering voice…"
                              : inactivityRemainingSec !== null
                                ? `Listening · ${inactivityRemainingSec}s until automatic stop`
                                : "Listening — speak naturally"}
                </span>
                {langLabel && <span className="cap-tag">{langLabel}</span>}
                {isCapturing && (
                  <div className="voice-waveform" aria-label="Live microphone audio level">
                    <span
                      className="voice-level-fill"
                      style={{ width: `${Math.max(8, Math.min(100, Math.round(level * 100)))}%` }}
                    />
                  </div>
                )}
              </div>
              <div className="fg-voice-strip-actions">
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
                  >
                    Interrupt
                  </button>
                )}
                <button
                  type="button"
                  className="btn-danger sm"
                  onClick={endSession}
                  aria-label="End Voice Session"
                >
                  End Session
                </button>
              </div>
            </div>
          )}

          {sessionActive && isClarifying && voice.retryPending && (
            <div className="fg-info-strip" role="status">
              <strong>Clarify request</strong> · I’ll listen again automatically. Please repeat your full request.
              {transcript && (
                <button type="button" className="btn-outline sm" onClick={() => setTranscript(transcript)}>
                  Edit transcript
                </button>
              )}
              <button type="button" className="btn-ghost sm" onClick={endSession}>End</button>
            </div>
          )}
          {sessionActive && isClarifying && !voice.retryPending && (
            <div className="fg-clarify-box" role="region" aria-label="Clarify voice request">
              <div className="voice-transcript-head">
                <strong>Clarify request</strong>
                {confidence !== null && (
                  <span className={`status-pill ${lowConfidence ? "warn" : "ok"}`}>
                    {Math.round(confidence * 100)}%
                  </span>
                )}
              </div>
              {clarificationPrompt && (
                <p className="warn-inline" role="alert">
                  {clarificationPrompt}
                </p>
              )}
              <label>
                <span className="sr">Edit your spoken request</span>
                <textarea
                  rows={2}
                  maxLength={2000}
                  value={transcript}
                  onChange={(e) => setTranscript(e.target.value)}
                  placeholder="Edit your request or resume listening…"
                />
              </label>
              <div className="actions">
                <button
                  type="button"
                  className="primary sm"
                  disabled={chatBusy || !transcript.trim()}
                  onClick={() => void submitTranscript()}
                >
                  Send
                </button>
                <button type="button" className="btn-outline sm" onClick={() => void resumeListening()}>
                  Resume
                </button>
                <button type="button" className="btn-ghost sm" onClick={endSession}>
                  End
                </button>
              </div>
            </div>
          )}

          {!sessionActive && inactivityNotice && (
            <div className="fg-info-strip" role="status">
              <span>{inactivityNotice}</span>
            </div>
          )}

          {state === "error" && error && (
            <div className="fg-error-strip" role="alert">
              <span>{error}</span>
              <button type="button" className="btn-ghost sm" onClick={endSession}>
                Dismiss
              </button>
            </div>
          )}

          {!recordingSupport.supported && (
            <p className="fg-support-note" role="status">
              {recordingSupport.reason} You can type your request below.
            </p>
          )}

          <DictationStatusStrip dictation={dictation} continuousVoiceActive={sessionActive} compact />

          <form
            className="fg-composer"
            onSubmit={(e) => {
              e.preventDefault();
              onSubmitDraft();
            }}
          >
            <label className="sr" htmlFor="fg-chat-input">Ask Genie anything</label>
            <textarea
              id="fg-chat-input"
              ref={inputRef}
              rows={1}
              maxLength={2000}
              placeholder="Ask Genie anything..."
              value={draft}
              onChange={(e) => onDraftChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent?.isComposing) {
                  e.preventDefault();
                  onSubmitDraft();
                }
              }}
            />
            <DictationMicButton
              dictation={dictation}
              disabled={chatBusy}
              continuousVoiceActive={sessionActive}
              className="fg-mic-btn"
            />
            <button
              type="submit"
              className="primary fg-send-btn"
              disabled={chatBusy || !draft.trim()}
              aria-label="Send message"
            >
              {chatBusy ? "…" : "Send"}
            </button>
          </form>
        </section>
      )}

      <button
        type="button"
        className={`floating-genie-launcher${sessionActive ? " live" : ""}`}
        onClick={onToggleOpen}
        aria-expanded={open}
        aria-label={open ? "Minimize Genie assistant" : "Open Genie assistant"}
      >
        <span className="fg-launcher-mark" aria-hidden="true">G</span>
        <span className="fg-launcher-label">
          {sessionActive ? `Genie · ${statusLabel}` : "Genie"}
        </span>
        <span className="fg-launcher-mic" aria-hidden="true">🎙</span>
      </button>
    </div>
  );
}
