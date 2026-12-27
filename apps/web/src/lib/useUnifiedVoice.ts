// Unified voice controller hook: selects EXCLUSIVELY EITHER OpenAI GPT-Live 1.2
// (when VOICE_PROVIDER=openai_live & OPENAI_LIVE_ENABLED=true) OR the existing
// legacy ContinuousVoiceEngine (when VOICE_PROVIDER=legacy).
// Guarantees the two engines never run concurrently and preserves full VoiceController parity.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { getVoiceConfig, type VoiceConfig } from "../api.ts";
import {
  OpenAILiveVoiceClient,
  type LiveVoiceState,
  type OpenAILiveClientOptions,
} from "./openaiLiveClient.ts";
import {
  useVoiceController,
  type AssistantReplyPayload,
  type UseVoiceControllerOptions,
  type VoiceState,
} from "./useVoiceController.ts";
import type { VoiceController } from "../components/VoiceAssistantBar.tsx";

export interface UseUnifiedVoiceOptions extends UseVoiceControllerOptions {
  conversationId: string | null;
  onConversationBound?: (conversationId: string) => void;
  voiceConfigOverride?: VoiceConfig | null;
  liveClientOptions?: Omit<OpenAILiveClientOptions, "getConversationId" | "onConversationBound">;
}

export type UnifiedVoiceController = VoiceController & {
  voiceProvider: "legacy" | "openai_live";
  liveState: LiveVoiceState | null;
  liveSessionId: string | null;
  liveModel: string | null;
  reconnect: () => Promise<void>;
};

const DEFAULT_VOICE_CONFIG: VoiceConfig = {
  voice_provider: "legacy",
  openai_live_enabled: false,
  openai_live_ready: false,
  openai_live_model: "gpt-live-1.2",
  idle_timeout_ms: 20_000,
  max_session_minutes: 55,
};

function mapLiveStateToVoiceState(s: LiveVoiceState): VoiceState {
  switch (s) {
    case "requesting_mic":
    case "connecting":
      return "recovering";
    case "listening":
      return "listening";
    case "user_speaking":
      return "recording";
    case "delegating":
      return "understanding";
    case "processing_tools":
      return "processing_tools";
    case "speaking":
      return "speaking";
    case "interrupted":
      return "interrupted";
    case "reconnecting":
      return "recovering";
    case "error":
      return "error";
    case "idle":
    case "ended":
    default:
      return "idle";
  }
}

export function useUnifiedVoice(opts: UseUnifiedVoiceOptions): UnifiedVoiceController {
  const [config, setConfig] = useState<VoiceConfig>(opts.voiceConfigOverride ?? DEFAULT_VOICE_CONFIG);

  useEffect(() => {
    if (opts.voiceConfigOverride) {
      setConfig(opts.voiceConfigOverride);
      return;
    }
    let cancelled = false;
    getVoiceConfig()
      .then((c) => {
        if (!cancelled) setConfig(c);
      })
      .catch(() => {
        // Safe fallback: legacy mode if config endpoint is unavailable
      });
    return () => {
      cancelled = true;
    };
  }, [opts.voiceConfigOverride]);

  const useLive = config.voice_provider === "openai_live" && config.openai_live_enabled;

  // Legacy engine (NEVER started when useLive is true; latestAssistantReply suppressed when useLive)
  const legacyReply: AssistantReplyPayload | null = useLive ? null : opts.latestAssistantReply;
  const legacy = useVoiceController({
    ...opts,
    latestAssistantReply: legacyReply,
  });

  // Live WebRTC client (NEVER started when useLive is false)
  const convIdRef = useRef<string | null>(opts.conversationId);
  convIdRef.current = opts.conversationId;
  const onConvBoundRef = useRef(opts.onConversationBound);
  onConvBoundRef.current = opts.onConversationBound;

  const liveClientRef = useRef<OpenAILiveVoiceClient | null>(null);
  if (!liveClientRef.current) {
    liveClientRef.current = new OpenAILiveVoiceClient({
      ...opts.liveClientOptions,
      idleTimeoutMs: opts.liveClientOptions?.idleTimeoutMs ?? config.idle_timeout_ms,
      getConversationId: () => convIdRef.current,
      onConversationBound: (id) => onConvBoundRef.current?.(id),
    });
  }
  const liveClient = liveClientRef.current;

  useEffect(() => {
    liveClient.setIdleTimeoutMs(config.idle_timeout_ms);
  }, [liveClient, config.idle_timeout_ms]);

  useEffect(() => {
    if (useLive) {
      liveClient.setProcessingTools(Boolean(opts.activeToolsBusy));
    }
  }, [liveClient, useLive, opts.activeToolsBusy]);

  // If provider switches, stop the inactive engine immediately so they never coexist
  useEffect(() => {
    if (useLive) {
      legacy.cancelVoice();
    } else {
      void liveClient.endSession("provider_switched");
    }
  }, [useLive, legacy.cancelVoice, liveClient]);

  useEffect(() => {
    const onBeforeUnload = () => liveClient.dispose();
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      liveClient.dispose();
    };
  }, [liveClient]);

  const liveSnap = useSyncExternalStore(
    useCallback((cb) => liveClient.subscribe(cb), [liveClient]),
    useCallback(() => liveClient.getSnapshot(), [liveClient]),
    useCallback(() => liveClient.getSnapshot(), [liveClient]),
  );

  // Space-bar barge-in during GPT-Live speaking (outside editable inputs)
  useEffect(() => {
    if (!useLive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== "Space" && e.key !== " ") return;
      if (liveSnap.state !== "speaking") return;
      const el = document.activeElement;
      if (
        el instanceof HTMLElement &&
        (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      void liveClient.interruptGenie();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [useLive, liveSnap.state, liveClient]);

  const liveStart = useCallback(async () => {
    legacy.cancelVoice();
    await liveClient.startSession();
  }, [legacy.cancelVoice, liveClient]);

  const liveEnd = useCallback(() => {
    void liveClient.endSession("user_ended");
  }, [liveClient]);

  const liveToggleMute = useCallback(async () => {
    await liveClient.toggleMute();
  }, [liveClient]);

  const liveInterrupt = useCallback(async () => {
    await liveClient.interruptGenie();
  }, [liveClient]);

  const liveReconnect = useCallback(async () => {
    await liveClient.reconnect();
  }, [liveClient]);

  if (!useLive) {
    return {
      ...legacy,
      voiceProvider: "legacy",
      liveState: null,
      liveSessionId: null,
      liveModel: null,
      reconnect: legacy.resumeListening,
    };
  }

  const recoveryNote =
    liveSnap.state === "requesting_mic"
      ? "Requesting microphone access…"
      : liveSnap.state === "connecting"
        ? "Connecting to Genie Live voice…"
        : liveSnap.recoveryNote;

  return {
    ...legacy,
    voiceProvider: "openai_live",
    liveState: liveSnap.state,
    liveSessionId: liveSnap.liveSessionId,
    liveModel: liveSnap.model,
    state: mapLiveStateToVoiceState(liveSnap.state),
    sessionActive: liveSnap.sessionActive,
    muted: liveSnap.muted,
    level: liveSnap.level,
    transcript: liveSnap.liveTranscript,
    englishText: null,
    detectedLanguage: "unknown",
    languageAnalysis: null,
    validation: null,
    clarificationPrompt: null,
    confidence: null,
    lowConfidence: false,
    confirmationHold: false,
    recoveryNote,
    error: liveSnap.error,
    voiceResolution: null,
    ttsSupported: false, // Browser speechSynthesis is strictly disabled in GPT-Live mode
    inactivityRemainingSec: liveSnap.inactivityRemainingSec,
    inactivityNotice: liveSnap.inactivityNotice,
    recordingSupport: {
      supported: liveSnap.supported,
      reason: liveSnap.supportReason ?? undefined,
    },
    startSession: liveStart,
    endSession: liveEnd,
    cancelVoice: liveEnd,
    toggleMute: liveToggleMute,
    interruptGenie: liveInterrupt,
    resumeListening: liveReconnect,
    reconnect: liveReconnect,
    // Browser TTS is NEVER used during GPT-Live; stopSpeaking is a safe no-op
    stopSpeaking: () => {},
    speakText: () => {},
  };
}
