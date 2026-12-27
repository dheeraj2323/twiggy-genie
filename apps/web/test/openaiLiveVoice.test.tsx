// Deterministic frontend test suite for OpenAI GPT-Live 1.2 WebRTC client,
// 20-second inactivity timeout, barge-in/mute/reconnect/cleanup, zero browser TTS,
// one-shot dictation mutual exclusion, feature-flag isolation, and VoiceAssistantBar UI.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VoiceAssistantBar, type VoiceController } from "../src/components/VoiceAssistantBar.tsx";
import {
  OpenAILiveVoiceClient,
  type LiveAudioElementLike,
  type LiveAudioTrackLike,
  type LiveDataChannelLike,
  type LiveMediaStreamLike,
  type LivePeerConnectionLike,
} from "../src/lib/openaiLiveClient.ts";
import { OneShotDictationController } from "../src/lib/voiceDictation.ts";
import { VoiceNavigationCoordinator } from "../src/lib/voiceNavigation.ts";

function makeFakeWebRTCEnv() {
  const tracks: (LiveAudioTrackLike & { stopped: boolean })[] = [];
  const dataChannels: (LiveDataChannelLike & { sent: string[]; emitMsg: (ev: object) => void })[] = [];
  const peerConnections: (LivePeerConnectionLike & {
    closed: boolean;
    localDesc: any;
    remoteDesc: any;
    addedTracks: any[];
  })[] = [];
  const audioElements: (LiveAudioElementLike & { paused: boolean; played: boolean })[] = [];

  const getUserMediaFn = vi.fn(async (): Promise<LiveMediaStreamLike> => {
    const track = {
      enabled: true,
      stopped: false,
      stop() {
        this.stopped = true;
      },
    };
    tracks.push(track);
    return {
      getTracks: () => [track],
      getAudioTracks: () => [track],
    };
  });

  const createPeerConnectionFn = vi.fn(() => {
    const pc = {
      connectionState: "new",
      iceConnectionState: "new",
      ontrack: null as LivePeerConnectionLike["ontrack"],
      onconnectionstatechange: null as LivePeerConnectionLike["onconnectionstatechange"],
      closed: false,
      localDesc: null as any,
      remoteDesc: null as any,
      addedTracks: [] as any[],
      addTrack(track: LiveAudioTrackLike) {
        this.addedTracks.push(track);
      },
      createDataChannel(_label: string) {
        const dc = {
          readyState: "open",
          onopen: null as LiveDataChannelLike["onopen"],
          onmessage: null as LiveDataChannelLike["onmessage"],
          onclose: null as LiveDataChannelLike["onclose"],
          onerror: null as LiveDataChannelLike["onerror"],
          sent: [] as string[],
          send(data: string) {
            this.sent.push(data);
          },
          close() {
            this.readyState = "closed";
          },
          emitMsg(ev: object) {
            this.onmessage?.({ data: JSON.stringify(ev) });
          },
        };
        dataChannels.push(dc);
        return dc;
      },
      async createOffer() {
        return { type: "offer", sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n" };
      },
      async setLocalDescription(desc: any) {
        this.localDesc = desc;
      },
      async setRemoteDescription(desc: any) {
        this.remoteDesc = desc;
        this.connectionState = "connected";
      },
      close() {
        this.closed = true;
        this.connectionState = "closed";
      },
    };
    peerConnections.push(pc);
    return pc;
  });

  const createAudioElementFn = vi.fn(() => {
    const el = {
      autoplay: true,
      muted: false,
      srcObject: null as unknown,
      paused: false,
      played: false,
      play() {
        this.played = true;
        return Promise.resolve();
      },
      pause() {
        this.paused = true;
      },
    };
    audioElements.push(el);
    return el;
  });

  return {
    tracks,
    dataChannels,
    peerConnections,
    audioElements,
    getUserMediaFn,
    createPeerConnectionFn,
    createAudioElementFn,
  };
}

function makeMockVoiceController(overrides: Partial<VoiceController> = {}): VoiceController {
  return {
    state: "idle",
    sessionActive: false,
    sessionId: null,
    muted: false,
    languageHint: "auto",
    speechLang: "en-IN",
    autoSpeak: true,
    silenceDurationMs: 1500,
    recordingSupport: { supported: true },
    ttsSupported: false,
    level: 0,
    transcript: "",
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
    voiceResolution: null,
    inactivityRemainingSec: null,
    inactivityNotice: null,
    setLanguageHint: () => {},
    setSpeechLang: () => {},
    setAutoSpeak: () => {},
    setSilenceDurationMs: () => {},
    setTranscript: () => {},
    startSession: async () => {},
    endSession: () => {},
    toggleMute: async () => {},
    interruptGenie: async () => {},
    resumeListening: async () => {},
    startRecording: async () => {},
    stopRecording: async () => {},
    cancelVoice: () => {},
    stopSpeaking: () => {},
    speakText: () => {},
    submitTranscript: async () => {},
    useEnglishInterpretation: () => {},
    recordToolDuration: () => {},
    voiceProvider: "openai_live",
    liveState: "idle",
    liveSessionId: null,
    liveModel: "gpt-live-1.2",
    reconnect: async () => {},
    ...overrides,
  };
}

describe("OpenAI GPT-Live 1.2 WebRTC Client, UI States & Voice/Text Isolation", () => {
  const speakSpy = vi.fn();
  const cancelSpy = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as any).window = {
      speechSynthesis: {
        speak: speakSpy,
        cancel: cancelSpy,
        getVoices: () => [],
        speaking: false,
      },
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (globalThis as any).window;
  });

  it("31-37. completes WebRTC SDP handshake, attaches remote audio, drives realtime states, handles barge-in & mute, and NEVER invokes browser speechSynthesis", async () => {
    const env = makeFakeWebRTCEnv();
    const boundConv = vi.fn();
    const createSessionFn = vi.fn(async () => ({
      live_session_id: "ls_test_1",
      conversation_id: "11111111-1111-4111-8111-111111111111",
      model: "gpt-live-1.2",
      sdp_answer: "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n",
      idle_timeout_ms: 20_000,
      max_session_minutes: 55,
    }));
    const endSessionFn = vi.fn(async () => ({ ok: true, already_ended: false }));

    const client = new OpenAILiveVoiceClient({
      ...env,
      isSupportedFn: () => ({ supported: true, reason: null }),
      createSessionFn,
      endSessionFn,
      onConversationBound: boundConv,
    });

    await client.startSession();
    expect(createSessionFn).toHaveBeenCalledTimes(1);
    expect(boundConv).toHaveBeenCalledWith("11111111-1111-4111-8111-111111111111");
    expect(client.getSnapshot().sessionActive).toBe(true);
    expect(client.getSnapshot().state).toBe("listening");
    expect(env.peerConnections[0].remoteDesc).toEqual({
      type: "answer",
      sdp: "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n",
    });

    // Attach remote audio track
    const remoteStream = { getTracks: () => [], getAudioTracks: () => [] };
    env.peerConnections[0].ontrack?.({ streams: [remoteStream] });
    expect(env.audioElements[0].srcObject).toBe(remoteStream);
    expect(env.audioElements[0].played).toBe(true);

    // Drive native GPT-Live events over WebRTC data channel
    const dc = env.dataChannels[0];
    dc.emitMsg({ type: "session.started" });
    expect(client.getSnapshot().state).toBe("listening");

    dc.emitMsg({ type: "input_audio_buffer.speech_started" });
    expect(client.getSnapshot().state).toBe("user_speaking");

    dc.emitMsg({ type: "session.input_transcript.delta", delta: "Find dosa" });
    expect(client.getSnapshot().liveTranscript).toBe("Find dosa");

    dc.emitMsg({ type: "session.delegation.created", delegation: { id: "del_99" } });
    expect(client.getSnapshot().state).toBe("delegating");

    client.setProcessingTools(true);
    expect(client.getSnapshot().state).toBe("processing_tools");

    dc.emitMsg({ type: "session.output_audio.started" });
    expect(client.getSnapshot().state).toBe("speaking");

    // Natural barge-in / interrupt clears remote audio buffer and returns to listening
    await client.interruptGenie();
    expect(dc.sent.some((s) => s.includes("output_audio_buffer.clear"))).toBe(true);
    expect(client.getSnapshot().state).toBe("listening");

    // Mute/unmute toggles track.enabled without tearing down peer connection
    await client.toggleMute();
    expect(client.getSnapshot().muted).toBe(true);
    expect(env.tracks[0].enabled).toBe(false);
    expect(env.peerConnections[0].closed).toBe(false);

    await client.toggleMute();
    expect(client.getSnapshot().muted).toBe(false);
    expect(env.tracks[0].enabled).toBe(true);

    // Browser speechSynthesis is NEVER called during GPT-Live
    expect(speakSpy).not.toHaveBeenCalled();

    // Clean manual end stops mic tracks, closes PC, and calls DELETE endpoint
    await client.endSession("user_ended");
    expect(env.tracks[0].stopped).toBe(true);
    expect(env.peerConnections[0].closed).toBe(true);
    expect(endSessionFn).toHaveBeenCalledWith("ls_test_1", "user_ended");
    expect(client.getSnapshot().sessionActive).toBe(false);
    expect(client.getSnapshot().state).toBe("idle");
  });

  it("38-42. enforces 20-second post-response inactivity timeout, cancels on speech, never fires during speaking, and cleans up on failure/reconnect", async () => {
    vi.useFakeTimers();
    const env = makeFakeWebRTCEnv();
    let seq = 0;
    const createSessionFn = vi.fn(async () => ({
      live_session_id: `ls_timer_${++seq}`,
      conversation_id: "22222222-2222-4222-8222-222222222222",
      model: "gpt-live-1.2",
      sdp_answer: "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n",
      idle_timeout_ms: 20_000,
      max_session_minutes: 55,
    }));
    const endSessionFn = vi.fn(async () => ({ ok: true, already_ended: false }));

    const client = new OpenAILiveVoiceClient({
      ...env,
      isSupportedFn: () => ({ supported: true, reason: null }),
      createSessionFn,
      endSessionFn,
    });

    await client.startSession();
    const dc = env.dataChannels[0];
    dc.emitMsg({ type: "session.started" });

    // Advance 15s -> still listening, NOT ended
    await vi.advanceTimersByTimeAsync(15_000);
    expect(client.getSnapshot().sessionActive).toBe(true);

    // Valid speech onset cancels countdown!
    dc.emitMsg({ type: "input_audio_buffer.speech_started" });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(client.getSnapshot().sessionActive).toBe(true);
    expect(client.getSnapshot().state).toBe("user_speaking");

    // Delegation & speaking must NOT timeout either
    dc.emitMsg({ type: "session.delegation.created", delegation: { id: "del_t1" } });
    await vi.advanceTimersByTimeAsync(25_000);
    expect(client.getSnapshot().sessionActive).toBe(true);

    dc.emitMsg({ type: "session.output_audio.started" });
    await vi.advanceTimersByTimeAsync(25_000);
    expect(client.getSnapshot().sessionActive).toBe(true);

    // After playback finishes -> fresh 20s inactivity countdown starts -> auto-ends at 20s
    dc.emitMsg({ type: "session.output_audio.done" });
    expect(client.getSnapshot().state).toBe("listening");
    expect(client.getSnapshot().inactivityRemainingSec).toBe(20);

    await vi.advanceTimersByTimeAsync(20_100);
    expect(client.getSnapshot().sessionActive).toBe(false);
    expect(client.getSnapshot().inactivityNotice).toBe("Voice session ended due to inactivity.");
    expect(env.tracks[0].stopped).toBe(true);
    expect(env.peerConnections[0].closed).toBe(true);
    expect(endSessionFn).toHaveBeenCalledWith("ls_timer_1", "inactivity_timeout");

    // Reconnect starts cleanly with a single new session and closes prior transport
    await client.reconnect();
    expect(client.getSnapshot().sessionActive).toBe(true);
    expect(client.getSnapshot().liveSessionId).toBe("ls_timer_2");
    await client.endSession("user_ended");

    // Handshake failure releases microphone immediately and surfaces safe error
    const failingClient = new OpenAILiveVoiceClient({
      ...env,
      isSupportedFn: () => ({ supported: true, reason: null }),
      createSessionFn: async () => {
        throw new Error("Realtime GPT-Live voice is not enabled on this server.");
      },
      endSessionFn,
    });
    await failingClient.startSession();
    expect(failingClient.getSnapshot().state).toBe("error");
    expect(failingClient.getSnapshot().sessionActive).toBe(false);
    expect(failingClient.getSnapshot().error).toMatch(/not enabled/i);
    expect(env.tracks.at(-1)!.stopped).toBe(true);
  });

  it("43-55. renders GPT-Live UI states cleanly, preserves one-shot dictation mutual exclusion, and auto-navigates Explore->Genie once on first live utterance", async () => {
    const env = makeFakeWebRTCEnv();
    const createSessionFn = vi.fn(async () => ({
      live_session_id: "ls_ui_1",
      conversation_id: "33333333-3333-4333-8333-333333333333",
      model: "gpt-live-1.2",
      sdp_answer: "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n",
      idle_timeout_ms: 20_000,
      max_session_minutes: 55,
    }));
    const endSessionFn = vi.fn(async () => ({ ok: true, already_ended: false }));

    const liveClient = new OpenAILiveVoiceClient({
      ...env,
      isSupportedFn: () => ({ supported: true, reason: null }),
      createSessionFn,
      endSessionFn,
    });

    // One-shot composer dictation MUST refuse to start while GPT-Live is active (no dual mic ownership)
    const dictation = new OneShotDictationController({
      onTranscript: vi.fn(),
      getDraftVersion: () => 0,
      isContinuousVoiceActive: () => liveClient.getSnapshot().sessionActive,
    });

    await liveClient.startSession();
    await dictation.start();
    expect(dictation.getSnapshot().error).toMatch(/End the voice session/i);
    expect(dictation.getSnapshot().state).toBe("error");
    await liveClient.endSession("user_ended");

    // VoiceAssistantBar renders clean GPT-Live states & controls (zero API keys, zero legacy clutter)
    const idleHtml = renderToStaticMarkup(<VoiceAssistantBar voice={makeMockVoiceController()} />);
    expect(idleHtml).toContain("Start Voice Assistant");
    expect(idleHtml).toContain("Genie Live");
    expect(idleHtml).not.toContain("OPENAI_API_KEY");

    const activeListeningHtml = renderToStaticMarkup(
      <VoiceAssistantBar
        voice={makeMockVoiceController({
          sessionActive: true,
          state: "listening",
          liveState: "listening",
          inactivityRemainingSec: 18,
        })}
      />,
    );
    expect(activeListeningHtml).toContain("Listening · 18s");
    expect(activeListeningHtml).toContain("Typed messages remain silent");
    expect(activeListeningHtml).toContain("Mute");
    expect(activeListeningHtml).toContain("End Voice Session");

    const speakingHtml = renderToStaticMarkup(
      <VoiceAssistantBar
        voice={makeMockVoiceController({
          sessionActive: true,
          state: "speaking",
          liveState: "speaking",
        })}
      />,
    );
    expect(speakingHtml).toContain("Genie speaking");
    expect(speakingHtml).toContain("Interrupt Genie");

    const delegatingHtml = renderToStaticMarkup(
      <VoiceAssistantBar
        voice={makeMockVoiceController({
          sessionActive: true,
          state: "understanding",
          liveState: "delegating",
        })}
      />,
    );
    expect(delegatingHtml).toContain("Delegating");

    // Explore -> Genie first-utterance auto-navigation works for Live voice & deduplicates by requestId
    const nav = new VoiceNavigationCoordinator();
    expect(nav.claimRequest("live_del_1")).toBe(true);
    expect(nav.claimRequest("live_del_1")).toBe(false);
    expect(
      nav.shouldAutoNavigateOnPrompt({
        currentSection: "explore",
        origin: "voice",
        voiceSessionId: "ls_ui_1",
      }),
    ).toBe(true);
    // Second utterance in the same session does NOT re-trigger navigation
    expect(
      nav.shouldAutoNavigateOnPrompt({
        currentSection: "explore",
        origin: "voice",
        voiceSessionId: "ls_ui_1",
      }),
    ).toBe(false);

    // Browser speechSynthesis was NEVER invoked throughout
    expect(speakSpy).not.toHaveBeenCalled();
  });
});
