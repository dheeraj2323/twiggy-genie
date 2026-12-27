// React hook binding OneShotDictationController to message composers (Full Genie & Floating Genie mini-chat).
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import type { transcribeVoice, VoiceDetectedLanguage } from "../api.ts";
import { OneShotDictationController } from "./voiceDictation.ts";
import type { VoiceRecorder } from "./voiceRecorder.ts";

export interface UseVoiceDictationOptions {
  onTranscript: (text: string, meta: { detectedLanguage: VoiceDetectedLanguage; confidence: number }) => void;
  getDraftVersion: () => number;
  isContinuousVoiceActive: () => boolean;
  recorder?: VoiceRecorder;
  transcribeFn?: typeof transcribeVoice;
  silenceDurationMs?: number;
  minSpeechMs?: number;
  maxDurationMs?: number;
  noSpeechTimeoutMs?: number;
}

export function useVoiceDictation({
  onTranscript,
  getDraftVersion,
  isContinuousVoiceActive,
  recorder,
  transcribeFn,
  silenceDurationMs,
  minSpeechMs,
  maxDurationMs,
  noSpeechTimeoutMs,
}: UseVoiceDictationOptions) {
  const ctrlRef = useRef<OneShotDictationController | null>(null);
  if (!ctrlRef.current) {
    ctrlRef.current = new OneShotDictationController({
      onTranscript,
      getDraftVersion,
      isContinuousVoiceActive,
      recorder,
      transcribeFn,
      silenceDurationMs,
      minSpeechMs,
      maxDurationMs,
      noSpeechTimeoutMs,
    });
  }
  const ctrl = ctrlRef.current;

  const snap = useSyncExternalStore(
    useCallback((cb) => ctrl.subscribe(cb), [ctrl]),
    useCallback(() => ctrl.getSnapshot(), [ctrl]),
    useCallback(() => ctrl.getSnapshot(), [ctrl]),
  );

  useEffect(() => {
    ctrl.setCallbacks({ onTranscript, getDraftVersion, isContinuousVoiceActive });
  }, [ctrl, onTranscript, getDraftVersion, isContinuousVoiceActive]);

  useEffect(() => {
    const onBeforeUnload = () => ctrl.dispose();
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      ctrl.dispose();
    };
  }, [ctrl]);

  return {
    ...snap,
    start: useCallback(() => ctrl.start(), [ctrl]),
    stopAndTranscribe: useCallback(() => ctrl.stopAndTranscribe(), [ctrl]),
    cancel: useCallback(() => ctrl.cancel(), [ctrl]),
    dismissError: useCallback(() => ctrl.dismissError(), [ctrl]),
  };
}

export type VoiceDictationController = ReturnType<typeof useVoiceDictation>;
