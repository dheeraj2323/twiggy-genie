// React hook binding ContinuousVoiceEngine to Ask Genie.
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import type { transcribeVoice, VoiceLanguageHint } from "../api.ts";
import {
  ContinuousVoiceEngine,
  type AssistantReplyPayload,
  type ChatRequestOrigin,
  type VoiceState,
  type VoiceSubmissionMeta,
} from "./continuousVoiceEngine.ts";
import type { VoiceRecorder } from "./voiceRecorder.ts";
import type { VoicePreview } from "./voiceCheckout.ts";
import type { SpeechLanguage, VoiceSpeaker } from "./voiceSpeech.ts";

export type { AssistantReplyPayload, ChatRequestOrigin, VoiceState, VoiceSubmissionMeta };

export interface UseVoiceControllerOptions {
  chatBusy: boolean;
  expectingConfirmation: boolean;
  currentVoicePreview?: VoicePreview;
  activeToolsBusy?: boolean;
  latestAssistantReply: AssistantReplyPayload | null;
  onSubmitTranscript: (text: string, meta: VoiceSubmissionMeta) => Promise<void>;
  recorder?: VoiceRecorder;
  speaker?: VoiceSpeaker;
  transcribeFn?: typeof transcribeVoice;
  relistenDelayMs?: number;
  inactivityTimeoutMs?: number;
}

const isEditableElement = (el: Element | null): boolean => {
  if (!el || !(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return el.isContentEditable;
};

export function useVoiceController({
  chatBusy,
  expectingConfirmation,
  currentVoicePreview,
  activeToolsBusy = false,
  latestAssistantReply,
  onSubmitTranscript,
  recorder,
  speaker,
  transcribeFn,
  relistenDelayMs,
  inactivityTimeoutMs,
}: UseVoiceControllerOptions) {
  const engineRef = useRef<ContinuousVoiceEngine | null>(null);
  if (!engineRef.current) {
    engineRef.current = new ContinuousVoiceEngine({
      onSubmitTranscript,
      recorder,
      speaker,
      transcribeFn,
      relistenDelayMs,
      inactivityTimeoutMs,
      initialSpokenReplyId: latestAssistantReply?.id ?? null,
    });
  }
  const engine = engineRef.current;

  const snap = useSyncExternalStore(
    useCallback((cb) => engine.subscribe(cb), [engine]),
    useCallback(() => engine.getSnapshot(), [engine]),
    useCallback(() => engine.getSnapshot(), [engine]),
  );

  useEffect(() => {
    engine.setExternalContext({ chatBusy, expectingConfirmation, currentVoicePreview, activeToolsBusy, onSubmitTranscript });
  }, [engine, chatBusy, expectingConfirmation, currentVoicePreview, activeToolsBusy, onSubmitTranscript]);

  useEffect(() => {
    if (!chatBusy && latestAssistantReply) {
      engine.handleAssistantReply(latestAssistantReply);
    }
  }, [engine, chatBusy, latestAssistantReply]);

  useEffect(() => {
    const onBeforeUnload = () => engine.dispose();
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      engine.dispose();
    };
  }, [engine]);

  // Space-bar barge-in: interrupts Genie ONLY when focus is outside editable fields
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== "Space" && e.key !== " ") return;
      if (snap.state !== "speaking") return;
      if (isEditableElement(document.activeElement)) return;
      e.preventDefault();
      if (snap.sessionActive) void engine.interruptGenie();
      else engine.stopSpeaking();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [engine, snap.state, snap.sessionActive]);

  return {
    ...snap,
    setLanguageHint: useCallback((h: VoiceLanguageHint) => engine.setLanguageHint(h), [engine]),
    setSpeechLang: useCallback((l: SpeechLanguage) => engine.setSpeechLang(l), [engine]),
    setAutoSpeak: useCallback((b: boolean) => engine.setAutoSpeak(b), [engine]),
    setSilenceDurationMs: useCallback((ms: number) => engine.setSilenceDurationMs(ms), [engine]),
    setTranscript: useCallback((t: string) => engine.setTranscript(t), [engine]),
    startSession: useCallback(() => engine.startSession(), [engine]),
    endSession: useCallback(() => engine.endSession(), [engine]),
    toggleMute: useCallback(() => engine.toggleMute(), [engine]),
    interruptGenie: useCallback(() => engine.interruptGenie(), [engine]),
    resumeListening: useCallback(() => engine.resumeListening(), [engine]),
    startRecording: useCallback(() => engine.startRecording(), [engine]),
    stopRecording: useCallback(() => engine.stopRecording(), [engine]),
    cancelVoice: useCallback(() => engine.cancelVoice(), [engine]),
    stopSpeaking: useCallback((action?: "cancel-order") => engine.stopSpeaking(action), [engine]),
    speakText: useCallback((t: string) => engine.speakText(t), [engine]),
    submitTranscript: useCallback((override?: string) => engine.submitTranscript(override), [engine]),
    useEnglishInterpretation: useCallback(() => engine.useEnglishInterpretation(), [engine]),
    recordToolDuration: useCallback((ms: number) => engine.recordToolDuration(ms), [engine]),
  };
}
