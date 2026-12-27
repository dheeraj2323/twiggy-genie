// Browser WebRTC client for OpenAI GPT-Live 1.2 realtime voice sessions.
// Connects directly to OpenAI WebRTC via server-brokered SDP negotiation
// (POST /api/voice/live/session). Never handles OpenAI API keys, never calls
// browser speechSynthesis, and enforces a 20-second post-response inactivity timeout.
import {
  createOpenAILiveSession,
  endOpenAILiveSession,
  type OpenAILiveSessionResponse,
} from "../api.ts";

const errMsg = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong");

export type LiveVoiceState =
  | "idle"
  | "requesting_mic"
  | "connecting"
  | "listening"
  | "user_speaking"
  | "delegating"
  | "processing_tools"
  | "speaking"
  | "interrupted"
  | "reconnecting"
  | "error"
  | "ended";

export interface LiveVoiceSnapshot {
  state: LiveVoiceState;
  sessionActive: boolean;
  liveSessionId: string | null;
  conversationId: string | null;
  model: string | null;
  muted: boolean;
  level: number;
  liveTranscript: string;
  outputTranscript: string;
  error: string;
  recoveryNote: string | null;
  inactivityRemainingSec: number | null;
  inactivityNotice: string | null;
  supported: boolean;
  supportReason: string | null;
}

export interface LiveAudioTrackLike {
  enabled: boolean;
  stop(): void;
}

export interface LiveMediaStreamLike {
  getTracks(): LiveAudioTrackLike[];
  getAudioTracks(): LiveAudioTrackLike[];
}

export interface LiveDataChannelLike {
  readyState: string;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: string }) => void) | null;
  onclose: (() => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface LivePeerConnectionLike {
  connectionState?: string;
  iceConnectionState?: string;
  ontrack: ((ev: { streams: LiveMediaStreamLike[] }) => void) | null;
  onconnectionstatechange: (() => void) | null;
  addTrack(track: LiveAudioTrackLike, stream: LiveMediaStreamLike): unknown;
  createDataChannel(label: string): LiveDataChannelLike;
  createOffer(): Promise<{ type?: string; sdp?: string }>;
  setLocalDescription(desc: { type?: string; sdp?: string }): Promise<void>;
  setRemoteDescription(desc: { type: string; sdp: string }): Promise<void>;
  close(): void;
}

export interface LiveAudioElementLike {
  autoplay: boolean;
  muted: boolean;
  srcObject: unknown;
  play?: () => Promise<void> | void;
  pause?: () => void;
}

export interface OpenAILiveClientOptions {
  idleTimeoutMs?: number;
  getConversationId?: () => string | null;
  onConversationBound?: (conversationId: string) => void;
  onDelegationEvent?: (delegationId: string) => void;
  createSessionFn?: typeof createOpenAILiveSession;
  endSessionFn?: typeof endOpenAILiveSession;
  getUserMediaFn?: (constraints: MediaStreamConstraints) => Promise<LiveMediaStreamLike>;
  createPeerConnectionFn?: () => LivePeerConnectionLike;
  createAudioElementFn?: () => LiveAudioElementLike;
  isSupportedFn?: () => { supported: boolean; reason: string | null };
}

export const DEFAULT_LIVE_IDLE_TIMEOUT_MS = 20_000;
const INACTIVITY_NOTICE_TEXT = "Voice session ended due to inactivity.";

export function detectLiveVoiceSupport(): { supported: boolean; reason: string | null } {
  if (typeof window === "undefined") {
    return { supported: false, reason: "Voice requires a browser environment." };
  }
  if (typeof RTCPeerConnection === "undefined") {
    return { supported: false, reason: "This browser does not support WebRTC realtime voice." };
  }
  if (!navigator?.mediaDevices?.getUserMedia) {
    return { supported: false, reason: "Microphone access is not available in this browser." };
  }
  return { supported: true, reason: null };
}

export class OpenAILiveVoiceClient {
  private snap: LiveVoiceSnapshot;
  private listeners = new Set<() => void>();
  private opts: OpenAILiveClientOptions;
  private idleTimeoutMs: number;
  private pc: LivePeerConnectionLike | null = null;
  private dc: LiveDataChannelLike | null = null;
  private localStream: LiveMediaStreamLike | null = null;
  private remoteAudio: LiveAudioElementLike | null = null;
  private inactivityTimer: ReturnType<typeof setTimeout> | null = null;
  private inactivityTick: ReturnType<typeof setInterval> | null = null;
  private inactivityDeadlineMs: number | null = null;
  private opSeq = 0;
  private disposed = false;

  constructor(opts: OpenAILiveClientOptions = {}) {
    this.opts = opts;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_LIVE_IDLE_TIMEOUT_MS;
    const support = (opts.isSupportedFn ?? detectLiveVoiceSupport)();
    this.snap = {
      state: "idle",
      sessionActive: false,
      liveSessionId: null,
      conversationId: null,
      model: null,
      muted: false,
      level: 0,
      liveTranscript: "",
      outputTranscript: "",
      error: "",
      recoveryNote: null,
      inactivityRemainingSec: null,
      inactivityNotice: null,
      supported: support.supported,
      supportReason: support.reason,
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getSnapshot(): LiveVoiceSnapshot {
    return this.snap;
  }

  setIdleTimeoutMs(ms: number) {
    if (Number.isFinite(ms) && ms >= 1_000) {
      this.idleTimeoutMs = ms;
    }
  }

  /** External backend tool-execution indicator synced from SSE stream. */
  setProcessingTools(active: boolean) {
    if (!this.snap.sessionActive) return;
    if (active) {
      this.clearInactivityTimer();
      if (this.snap.state !== "speaking") {
        this.patch({ state: "processing_tools" });
      }
    } else if (this.snap.state === "processing_tools") {
      this.patch({ state: "delegating" });
    }
  }

  private patch(next: Partial<LiveVoiceSnapshot>) {
    this.snap = { ...this.snap, ...next };
    for (const l of this.listeners) l();
  }

  private clearInactivityTimer() {
    if (this.inactivityTimer) {
      clearTimeout(this.inactivityTimer);
      this.inactivityTimer = null;
    }
    if (this.inactivityTick) {
      clearInterval(this.inactivityTick);
      this.inactivityTick = null;
    }
    this.inactivityDeadlineMs = null;
    if (this.snap.inactivityRemainingSec !== null) {
      this.patch({ inactivityRemainingSec: null });
    }
  }

  private startInactivityTimer() {
    this.clearInactivityTimer();
    if (!this.snap.sessionActive || this.snap.muted || this.snap.state !== "listening") return;
    const timeoutMs = this.idleTimeoutMs;
    this.inactivityDeadlineMs = Date.now() + timeoutMs;
    this.patch({ inactivityRemainingSec: Math.max(1, Math.ceil(timeoutMs / 1000)) });

    this.inactivityTick = setInterval(() => {
      if (!this.inactivityDeadlineMs || !this.snap.sessionActive || this.snap.state !== "listening") {
        this.clearInactivityTimer();
        return;
      }
      const rem = Math.max(0, Math.ceil((this.inactivityDeadlineMs - Date.now()) / 1000));
      if (rem !== this.snap.inactivityRemainingSec) {
        this.patch({ inactivityRemainingSec: rem });
      }
    }, 1000);

    this.inactivityTimer = setTimeout(() => {
      if (!this.snap.sessionActive || this.snap.state !== "listening") return;
      void this.endSession("inactivity_timeout", INACTIVITY_NOTICE_TEXT);
    }, timeoutMs);
  }

  private teardownTransport() {
    this.clearInactivityTimer();
    const dc = this.dc;
    this.dc = null;
    if (dc) {
      dc.onopen = null;
      dc.onmessage = null;
      dc.onclose = null;
      dc.onerror = null;
      try {
        dc.close();
      } catch {
        // ignore
      }
    }
    const pc = this.pc;
    this.pc = null;
    if (pc) {
      pc.ontrack = null;
      pc.onconnectionstatechange = null;
      try {
        pc.close();
      } catch {
        // ignore
      }
    }
    const stream = this.localStream;
    this.localStream = null;
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
    }
    const audio = this.remoteAudio;
    this.remoteAudio = null;
    if (audio) {
      try {
        audio.pause?.();
        audio.srcObject = null;
      } catch {
        // ignore
      }
    }
  }

  private handleDataChannelEvent(raw: string) {
    if (!this.snap.sessionActive) return;
    let ev: any;
    try {
      ev = JSON.parse(raw);
    } catch {
      return;
    }
    const type = typeof ev?.type === "string" ? ev.type : "";
    if (!type) return;

    if (type === "session.started") {
      this.patch({ state: "listening", error: "", recoveryNote: null });
      this.startInactivityTimer();
      return;
    }

    if (type === "input_audio_buffer.speech_started" || type === "session.input_audio.speech_started") {
      // Valid speech onset cancels the inactivity countdown and interrupts playback if active.
      this.clearInactivityTimer();
      if (this.snap.state === "speaking") {
        this.patch({ state: "interrupted", liveTranscript: "", level: 0.45 });
      }
      this.patch({ state: "user_speaking", liveTranscript: "", level: 0.65 });
      return;
    }

    if (type === "session.input_transcript.delta") {
      const delta = typeof ev.delta === "string" ? ev.delta : "";
      if (delta) {
        this.clearInactivityTimer();
        this.patch({
          state: this.snap.state === "listening" ? "user_speaking" : this.snap.state,
          liveTranscript: `${this.snap.liveTranscript}${delta}`,
        });
      }
      return;
    }

    if (type === "input_audio_buffer.speech_stopped" || type === "session.input_audio.speech_stopped") {
      this.clearInactivityTimer();
      this.patch({ level: 0 });
      return;
    }

    if (type === "session.delegation.created") {
      this.clearInactivityTimer();
      const id = typeof ev?.delegation?.id === "string" ? ev.delegation.id : "";
      this.patch({ state: "delegating", level: 0 });
      if (id) this.opts.onDelegationEvent?.(id);
      return;
    }

    if (
      type === "session.output_audio.started" ||
      type === "output_audio_buffer.started" ||
      type === "response.audio.started" ||
      type === "session.commentary.appended"
    ) {
      this.clearInactivityTimer();
      if (this.remoteAudio) this.remoteAudio.muted = false;
      this.patch({ state: "speaking", outputTranscript: "", level: 0 });
      return;
    }

    if (type === "session.output_transcript.delta") {
      const delta = typeof ev.delta === "string" ? ev.delta : "";
      if (delta) {
        this.clearInactivityTimer();
        this.patch({
          state: "speaking",
          outputTranscript: `${this.snap.outputTranscript}${delta}`,
        });
      }
      return;
    }

    if (
      type === "session.output_audio.done" ||
      type === "output_audio_buffer.stopped" ||
      type === "output_audio_buffer.cleared" ||
      type === "response.audio.done" ||
      type === "response.done"
    ) {
      if (this.snap.sessionActive) {
        this.patch({ state: "listening", level: 0 });
        this.startInactivityTimer();
      }
      return;
    }

    if (type === "error") {
      const msg =
        typeof ev?.error?.message === "string" && ev.error.message.trim()
          ? ev.error.message.trim()
          : "Realtime voice encountered an unexpected error.";
      this.clearInactivityTimer();
      this.patch({ state: "error", error: msg });
    }
  }

  async startSession(): Promise<void> {
    if (this.disposed) return;
    if (!this.snap.supported) {
      this.patch({
        state: "error",
        error: this.snap.supportReason ?? "Realtime voice is not supported in this browser.",
      });
      return;
    }
    if (this.snap.sessionActive) return;

    const myOp = ++this.opSeq;
    this.teardownTransport();
    this.patch({
      state: "requesting_mic",
      sessionActive: false,
      error: "",
      recoveryNote: null,
      inactivityNotice: null,
      liveTranscript: "",
      outputTranscript: "",
      muted: false,
    });

    // 1. Capture microphone with echo cancellation & noise suppression
    const getUserMedia =
      this.opts.getUserMediaFn ??
      ((constraints: MediaStreamConstraints) =>
        navigator.mediaDevices.getUserMedia(constraints) as Promise<LiveMediaStreamLike>);

    let stream: LiveMediaStreamLike;
    try {
      stream = await getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (e) {
      if (myOp !== this.opSeq) return;
      const name = (e as { name?: string })?.name;
      const msg =
        name === "NotAllowedError" || name === "PermissionDeniedError"
          ? "Microphone permission was denied. Allow microphone access or continue with text chat."
          : "Could not access microphone. You can continue using text Genie.";
      this.patch({ state: "error", sessionActive: false, error: msg });
      return;
    }

    if (myOp !== this.opSeq || this.disposed) {
      for (const t of stream.getTracks()) t.stop();
      return;
    }

    this.localStream = stream;
    this.patch({ state: "connecting" });

    // 2. Establish WebRTC PeerConnection + DataChannel + SDP Offer
    const createPc =
      this.opts.createPeerConnectionFn ??
      (() => new RTCPeerConnection() as unknown as LivePeerConnectionLike);
    const createAudio =
      this.opts.createAudioElementFn ??
      (() => {
        const el = document.createElement("audio");
        el.autoplay = true;
        return el as unknown as LiveAudioElementLike;
      });

    const pc = createPc();
    this.pc = pc;
    const remoteAudio = createAudio();
    remoteAudio.autoplay = true;
    this.remoteAudio = remoteAudio;

    pc.ontrack = (ev) => {
      const firstStream = ev.streams?.[0];
      if (firstStream && this.remoteAudio) {
        this.remoteAudio.srcObject = firstStream;
        try {
          void this.remoteAudio.play?.();
        } catch {
          // autoplay policy fallback
        }
      }
    };

    pc.onconnectionstatechange = () => {
      if (myOp !== this.opSeq || !this.snap.sessionActive) return;
      const cs = pc.connectionState;
      if (cs === "disconnected") {
        this.clearInactivityTimer();
        this.patch({ state: "reconnecting", recoveryNote: "Voice connection interrupted — reconnecting…" });
      } else if (cs === "failed") {
        this.clearInactivityTimer();
        this.patch({
          state: "error",
          error: "Realtime voice connection dropped. Tap Retry to reconnect or continue with text chat.",
        });
      } else if (cs === "connected" && this.snap.state === "reconnecting") {
        this.patch({ state: "listening", recoveryNote: null, error: "" });
        this.startInactivityTimer();
      }
    };

    for (const track of stream.getAudioTracks()) {
      pc.addTrack(track, stream);
    }

    const dc = pc.createDataChannel("oai-events");
    this.dc = dc;
    dc.onmessage = (ev) => this.handleDataChannelEvent(ev.data);
    dc.onclose = () => {
      if (myOp !== this.opSeq || !this.snap.sessionActive) return;
      this.clearInactivityTimer();
      this.patch({ state: "error", error: "Realtime voice control channel closed." });
    };

    let offerSdp = "";
    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      offerSdp = offer.sdp ?? "";
      if (!offerSdp) throw new Error("Empty WebRTC SDP offer");
    } catch {
      if (myOp !== this.opSeq) return;
      this.teardownTransport();
      this.patch({
        state: "error",
        sessionActive: false,
        error: "Could not initialize WebRTC audio offer. Text Genie remains available.",
      });
      return;
    }

    if (myOp !== this.opSeq || this.disposed) {
      this.teardownTransport();
      return;
    }

    // 3. Negotiate SDP answer through authenticated Twiggy backend (never directly to OpenAI)
    const createSessionFn = this.opts.createSessionFn ?? createOpenAILiveSession;
    let sessionResp: OpenAILiveSessionResponse;
    try {
      sessionResp = await createSessionFn({
        sdp: offerSdp,
        conversation_id: this.opts.getConversationId?.() ?? null,
      });
    } catch (e) {
      if (myOp !== this.opSeq) return;
      this.teardownTransport();
      this.patch({
        state: "error",
        sessionActive: false,
        error: errMsg(e),
      });
      return;
    }

    if (myOp !== this.opSeq || this.disposed) {
      this.teardownTransport();
      const endFn = this.opts.endSessionFn ?? endOpenAILiveSession;
      void endFn(sessionResp.live_session_id, "cancelled_during_connect").catch(() => {});
      return;
    }

    // 4. Complete WebRTC handshake with SDP answer
    try {
      await pc.setRemoteDescription({ type: "answer", sdp: sessionResp.sdp_answer });
    } catch {
      if (myOp !== this.opSeq) return;
      this.teardownTransport();
      const endFn = this.opts.endSessionFn ?? endOpenAILiveSession;
      void endFn(sessionResp.live_session_id, "sdp_answer_failed").catch(() => {});
      this.patch({
        state: "error",
        sessionActive: false,
        error: "Could not complete WebRTC handshake. Text Genie remains available.",
      });
      return;
    }

    if (sessionResp.idle_timeout_ms) {
      this.idleTimeoutMs = sessionResp.idle_timeout_ms;
    }
    this.opts.onConversationBound?.(sessionResp.conversation_id);

    this.patch({
      state: "listening",
      sessionActive: true,
      liveSessionId: sessionResp.live_session_id,
      conversationId: sessionResp.conversation_id,
      model: sessionResp.model,
      error: "",
      recoveryNote: null,
    });
    // Start initial inactivity timer once connected & listening
    this.startInactivityTimer();
  }

  async toggleMute(): Promise<void> {
    if (!this.snap.sessionActive) return;
    const nextMuted = !this.snap.muted;
    if (this.localStream) {
      for (const track of this.localStream.getAudioTracks()) {
        track.enabled = !nextMuted;
      }
    }
    this.patch({ muted: nextMuted });
    if (nextMuted) {
      this.clearInactivityTimer();
    } else if (this.snap.state === "listening") {
      this.startInactivityTimer();
    }
  }

  /** Interrupts current GPT-Live speech playback without duplicating backend mutations. */
  async interruptGenie(): Promise<void> {
    if (!this.snap.sessionActive) return;
    this.clearInactivityTimer();
    if (this.remoteAudio) {
      this.remoteAudio.muted = true;
    }
    if (this.dc && this.dc.readyState === "open") {
      try {
        this.dc.send(JSON.stringify({ type: "output_audio_buffer.clear" }));
      } catch {
        // ignore transient dc errors
      }
    }
    this.patch({ state: "interrupted", level: 0 });
    // Immediately return to listening so user can speak next utterance
    this.patch({ state: "listening" });
    this.startInactivityTimer();
  }

  async reconnect(): Promise<void> {
    const prevId = this.snap.liveSessionId;
    this.opSeq++;
    this.teardownTransport();
    if (prevId) {
      const endFn = this.opts.endSessionFn ?? endOpenAILiveSession;
      await endFn(prevId, "reconnecting").catch(() => {});
    }
    this.patch({
      state: "reconnecting",
      sessionActive: false,
      liveSessionId: null,
      recoveryNote: "Reconnecting realtime voice…",
      error: "",
    });
    await this.startSession();
  }

  async endSession(reason = "user_ended", notice: string | null = null): Promise<void> {
    const liveId = this.snap.liveSessionId;
    this.opSeq++;
    this.teardownTransport();
    this.patch({
      state: "idle",
      sessionActive: false,
      liveSessionId: null,
      muted: false,
      level: 0,
      liveTranscript: "",
      outputTranscript: "",
      error: "",
      recoveryNote: null,
      inactivityRemainingSec: null,
      inactivityNotice: notice,
    });
    if (liveId) {
      const endFn = this.opts.endSessionFn ?? endOpenAILiveSession;
      await endFn(liveId, reason).catch(() => {});
    }
  }

  dispose() {
    this.disposed = true;
    void this.endSession("component_unmount");
  }
}
