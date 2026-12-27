// Server-side OpenAI GPT-Live 1.2 session manager & sideband client-delegation coordinator.
// Official GPT-Live 1.2 protocol:
//   1. POST https://api.openai.com/v1/live/sessions (WebRTC SDP offer -> SDP answer + session.id)
//      with delegation: { type: "client", acknowledgement_delay_ms }
//   2. Sideband WebSocket attach: wss://api.openai.com/v1/live/sessions/{session_id}/attach
//      (authenticated server-side with Bearer OPENAI_API_KEY; never sends session.start)
//   3. Buffers session.input_transcript.delta, handles session.delegation.created,
//      sends session.thinking.append (quiet progress & silent text-turn sync),
//      executes verified backend turns through ConversationGateway, and sends
//      verified summaries via session.commentary.append.
// Never exposes OPENAI_API_KEY, never exposes unrestricted ordering tools to GPT-Live,
// and never bypasses code-gated order confirmation or dietary/allergen/budget guardrails.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  formatSilentTextContext,
  type ConversationGateway,
  type TextTurnCompletedNotice,
} from "../agent/conversationGateway.ts";
import type { ActiveDietContext } from "./diet.ts";
import type { Profile } from "./rules.ts";
import { AppError, notFound } from "../errors.ts";
import type { Services } from "../services.ts";

export const OPENAI_LIVE_API_BASE = "https://api.openai.com/v1/live/sessions";
export const OPENAI_LIVE_WS_BASE = "wss://api.openai.com/v1/live/sessions";
export const MAX_SDP_BYTES = 32 * 1024;
export const MAX_CONCURRENT_SESSIONS_PER_USER = 1;

export const createLiveSessionSchema = z.strictObject({
  sdp: z
    .string()
    .min(10, "WebRTC SDP offer is required")
    .max(MAX_SDP_BYTES, "WebRTC SDP offer exceeds maximum allowed size")
    .refine((v) => v.includes("v=0"), "Invalid WebRTC SDP offer"),
  conversation_id: z.uuid().optional(),
});

export type CreateLiveSessionInput = z.infer<typeof createLiveSessionSchema>;

export interface SidebandSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: "open", listener: () => void): void;
  on(event: "message", listener: (data: string | Buffer) => void): void;
  on(event: "close", listener: (code: number, reason: Buffer | string) => void): void;
  on(event: "error", listener: (err: Error) => void): void;
}

export type SidebandSocketFactory = (url: string, headers: Record<string, string>) => Promise<SidebandSocket>;

export interface OpenAILiveFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<any>;
  text(): Promise<string>;
}

export type OpenAILiveFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<OpenAILiveFetchResponse>;

export interface LiveSessionMetrics {
  live_session_id: string;
  conversation_id: string;
  model: string;
  started_at: string;
  ended_at: string | null;
  duration_ms: number;
  connection_outcome: "connected" | "failed" | "ended";
  sideband_connected: boolean;
  session_started: boolean;
  delegations_total: number;
  delegations_deduped: number;
  backend_requests: number;
  backend_errors: number;
  thinking_sent: number;
  commentary_sent: number;
  silent_text_syncs: number;
  sideband_disconnects: number;
  end_reason: string | null;
}

interface TranscriptChunk {
  seq: number;
  text: string;
  startMs: number | null;
  endMs: number | null;
  receivedAt: number;
}

interface ActiveLiveSession {
  liveSessionId: string;
  openaiSessionId: string;
  userId: string;
  conversationId: string;
  model: string;
  startedAtMs: number;
  endedAtMs: number | null;
  closed: boolean;
  sessionStarted: boolean;
  sidebandConnected: boolean;
  sideband: SidebandSocket | null;
  pendingSends: string[];
  transcriptBuffer: TranscriptChunk[];
  nextChunkSeq: number;
  consumedUpToSeq: number;
  outputTranscriptChunks: string[];
  processedDelegationIds: Set<string>;
  latestDelegationSeq: number;
  maxDurationTimer: ReturnType<typeof setTimeout> | null;
  metrics: {
    delegations_total: number;
    delegations_deduped: number;
    backend_requests: number;
    backend_errors: number;
    thinking_sent: number;
    commentary_sent: number;
    silent_text_syncs: number;
    sideband_disconnects: number;
    end_reason: string | null;
  };
}

/** Builds minimal, safe voice-layer instructions for GPT-Live 1.2 (client-delegation mode). */
export function buildLiveVoiceInstructions(profile: Profile, dietCtx: ActiveDietContext | null): string {
  const safeCity = profile.city.replace(/[\r\n\t]+/g, " ").trim().slice(0, 60);
  const safeAllergens = profile.allergens.length > 0 ? profile.allergens.join(", ") : "none";
  const dietLine = dietCtx
    ? `Active Diet Mode profile: ${dietCtx.profile_name.replace(/[\r\n\t]+/g, " ").trim().slice(0, 60)} (soft preference; hard profile diet "${profile.diet}" and allergens "${safeAllergens}" always take precedence).`
    : `Hard profile diet: ${profile.diet}; allergens: ${safeAllergens}.`;

  return [
    "You are Genie, the realtime voice interface for Twiggy food ordering.",
    `User city: ${safeCity}. ${dietLine}`,
    "You operate in client delegation mode. Delegate ALL restaurant searches, menu lookups, dietary/allergen checks, weather/time suggestions, cart updates, order previews, order confirmations, order placements, order tracking, order cancellations, rewards, and group-ordering actions to the Twiggy backend.",
    "Never invent restaurant names, dish names, variants, prices, ratings, opening hours, delivery times, allergens, nutritional values, or order statuses.",
    "Never claim an order has been placed or cancelled unless verified commentary from the backend explicitly confirms it.",
    "Never bypass explicit order confirmation. Wait for verified backend commentary before stating factual results.",
    "Keep spoken delivery warm, concise, and natural. Support English, Hindi, Kannada, and Telugu naturally.",
  ].join(" ");
}

/** Default Node server-side WebSocket connector using `ws` with custom Authorization header. */
async function defaultSidebandSocketFactory(url: string, headers: Record<string, string>): Promise<SidebandSocket> {
  const mod = (await import("ws")) as unknown as {
    default?: new (url: string, options?: { headers?: Record<string, string> }) => SidebandSocket;
    WebSocket?: new (url: string, options?: { headers?: Record<string, string> }) => SidebandSocket;
  };
  const WsCtor = mod.WebSocket ?? mod.default;
  if (!WsCtor) {
    throw new AppError("LIVE_VOICE_UNAVAILABLE", "WebSocket transport is unavailable on the server.", 503);
  }
  return new WsCtor(url, { headers });
}

const defaultFetch: OpenAILiveFetch = (url, init) => fetch(url, init);

/** Safe transcript extraction from buffered input_transcript.delta chunks. */
export function resolveBufferedUtterance(
  chunks: TranscriptChunk[],
  consumedUpToSeq: number,
  delegationEvent?: { input_transcript?: string; utterance?: string; text?: string; end_ms?: number },
): { text: string; newConsumedSeq: number } {
  const unconsumed = chunks.filter((c) => c.seq > consumedUpToSeq);
  const filtered =
    typeof delegationEvent?.end_ms === "number"
      ? unconsumed.filter((c) => c.startMs === null || c.startMs <= delegationEvent.end_ms! + 250)
      : unconsumed;

  const joined = filtered
    .map((c) => c.text)
    .join("")
    .replace(/\s+/g, " ")
    .trim();

  if (joined) {
    const lastSeq = filtered.at(-1)?.seq ?? consumedUpToSeq;
    return { text: joined, newConsumedSeq: lastSeq };
  }

  // Fallback only if GPT-Live explicitly attached transcript text on the delegation payload
  const fallback = String(delegationEvent?.input_transcript ?? delegationEvent?.utterance ?? delegationEvent?.text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return { text: fallback, newConsumedSeq: unconsumed.at(-1)?.seq ?? consumedUpToSeq };
}

export interface OpenAILiveOptions {
  fetchFn?: OpenAILiveFetch;
  wsFactory?: SidebandSocketFactory;
  apiBaseUrl?: string;
  wsBaseUrl?: string;
  maxConcurrentPerUser?: number;
}

export function createOpenAILiveService(
  s: Services,
  gateway: ConversationGateway,
  opts: OpenAILiveOptions = {},
) {
  const fetchFn = opts.fetchFn ?? defaultFetch;
  const wsFactory = opts.wsFactory ?? defaultSidebandSocketFactory;
  const apiBaseUrl = opts.apiBaseUrl ?? OPENAI_LIVE_API_BASE;
  const wsBaseUrl = opts.wsBaseUrl ?? OPENAI_LIVE_WS_BASE;
  const maxConcurrent = opts.maxConcurrentPerUser ?? MAX_CONCURRENT_SESSIONS_PER_USER;

  const activeById = new Map<string, ActiveLiveSession>();
  const endedMetricsById = new Map<string, { userId: string; metrics: LiveSessionMetrics }>();

  const snapshotMetrics = (sess: ActiveLiveSession): LiveSessionMetrics => ({
    live_session_id: sess.liveSessionId,
    conversation_id: sess.conversationId,
    model: sess.model,
    started_at: new Date(sess.startedAtMs).toISOString(),
    ended_at: sess.endedAtMs ? new Date(sess.endedAtMs).toISOString() : null,
    duration_ms: Math.max(0, (sess.endedAtMs ?? Date.now()) - sess.startedAtMs),
    connection_outcome: sess.closed ? "ended" : "connected",
    sideband_connected: sess.sidebandConnected,
    session_started: sess.sessionStarted,
    delegations_total: sess.metrics.delegations_total,
    delegations_deduped: sess.metrics.delegations_deduped,
    backend_requests: sess.metrics.backend_requests,
    backend_errors: sess.metrics.backend_errors,
    thinking_sent: sess.metrics.thinking_sent,
    commentary_sent: sess.metrics.commentary_sent,
    silent_text_syncs: sess.metrics.silent_text_syncs,
    sideband_disconnects: sess.metrics.sideband_disconnects,
    end_reason: sess.metrics.end_reason,
  });

  function sendSidebandEvent(sess: ActiveLiveSession, payload: Record<string, unknown>) {
    if (sess.closed) return false;
    const wire = JSON.stringify({ event_id: `evt_${randomUUID()}`, ...payload });
    if (sess.sideband && sess.sidebandConnected && sess.sideband.readyState === 1) {
      try {
        sess.sideband.send(wire);
        return true;
      } catch {
        return false;
      }
    }
    // Queue until sideband open/ready (bounded to avoid unbounded memory growth)
    if (sess.pendingSends.length < 32) {
      sess.pendingSends.push(wire);
      return true;
    }
    return false;
  }

  function flushPendingSends(sess: ActiveLiveSession) {
    if (sess.closed || !sess.sideband || !sess.sidebandConnected || sess.sideband.readyState !== 1) return;
    while (sess.pendingSends.length > 0) {
      const next = sess.pendingSends.shift()!;
      try {
        sess.sideband.send(next);
      } catch {
        break;
      }
    }
  }

  async function handleDelegationCreated(sess: ActiveLiveSession, rawEvent: any) {
    if (sess.closed) return;
    const delegation = rawEvent?.delegation ?? rawEvent;
    const delegationId = typeof delegation?.id === "string" ? delegation.id.trim() : "";
    if (!delegationId) return;

    // Only handle client delegations
    if (delegation?.target && delegation.target !== "client") return;

    // Deduplicate repeated delegation events
    if (sess.processedDelegationIds.has(delegationId)) {
      sess.metrics.delegations_deduped++;
      return;
    }
    sess.processedDelegationIds.add(delegationId);
    sess.metrics.delegations_total++;
    const mySeq = ++sess.latestDelegationSeq;

    // Quiet progress signal prevents GPT-Live from speaking repetitive filler acknowledgements.
    if (
      sendSidebandEvent(sess, {
        type: "session.thinking.append",
        delegation_id: delegationId,
        content: "",
      })
    ) {
      sess.metrics.thinking_sent++;
    }

    const { text: utterance, newConsumedSeq } = resolveBufferedUtterance(
      sess.transcriptBuffer,
      sess.consumedUpToSeq,
      delegation,
    );
    sess.consumedUpToSeq = newConsumedSeq;

    // Keep transcript buffer bounded
    if (sess.transcriptBuffer.length > 200) {
      sess.transcriptBuffer = sess.transcriptBuffer.filter((c) => c.seq > sess.consumedUpToSeq - 20);
    }

    if (!utterance || utterance.length < 2) {
      if (!sess.closed && mySeq === sess.latestDelegationSeq) {
        if (
          sendSidebandEvent(sess, {
            type: "session.commentary.append",
            delegation_id: delegationId,
            content: "I didn't quite catch that. Could you please repeat your request?",
          })
        ) {
          sess.metrics.commentary_sent++;
        }
      }
      return;
    }

    sess.metrics.backend_requests++;
    try {
      const result = await gateway.processTurn({
        userId: sess.userId,
        conversationId: sess.conversationId,
        requestId: `live_${delegationId}`,
        origin: "voice",
        channel: "live_voice",
        text: utterance,
        liveSessionId: sess.liveSessionId,
      });

      // Suppress stale, lease-lost, or post-close commentary
      if (sess.closed || mySeq !== sess.latestDelegationSeq) return;

      if (result.hadError) sess.metrics.backend_errors++;
      if (result.errorCode === "CONVERSATION_LEASE_LOST") return;
      if (
        sendSidebandEvent(sess, {
          type: "session.commentary.append",
          delegation_id: delegationId,
          content: result.spokenSummary,
        })
      ) {
        sess.metrics.commentary_sent++;
      }
    } catch {
      sess.metrics.backend_errors++;
      if (!sess.closed && mySeq === sess.latestDelegationSeq) {
        if (
          sendSidebandEvent(sess, {
            type: "session.commentary.append",
            delegation_id: delegationId,
            content:
              "I ran into a temporary issue checking that with Twiggy and could not verify the result. Please check your cart and Orders before trying again.",
          })
        ) {
          sess.metrics.commentary_sent++;
        }
      }
    }
  }

  function handleSidebandMessage(sess: ActiveLiveSession, rawData: string | Buffer) {
    if (sess.closed) return;
    let ev: any;
    try {
      ev = JSON.parse(typeof rawData === "string" ? rawData : rawData.toString("utf8"));
    } catch {
      return;
    }
    const type = typeof ev?.type === "string" ? ev.type : "";
    if (!type) return;

    if (type === "session.started") {
      sess.sessionStarted = true;
      flushPendingSends(sess);
      return;
    }

    if (type === "session.input_transcript.delta") {
      const delta = typeof ev.delta === "string" ? ev.delta : typeof ev.text === "string" ? ev.text : "";
      if (!delta) return;
      sess.transcriptBuffer.push({
        seq: ++sess.nextChunkSeq,
        text: delta,
        startMs: typeof ev.start_ms === "number" ? ev.start_ms : null,
        endMs: typeof ev.end_ms === "number" ? ev.end_ms : null,
        receivedAt: Date.now(),
      });
      return;
    }

    if (type === "session.output_transcript.delta") {
      const delta = typeof ev.delta === "string" ? ev.delta : "";
      if (delta && sess.outputTranscriptChunks.length < 400) {
        sess.outputTranscriptChunks.push(delta);
      }
      return;
    }

    if (type === "session.delegation.created") {
      void handleDelegationCreated(sess, ev);
      return;
    }
  }

  function closeSessionInternal(sess: ActiveLiveSession, reason: string) {
    if (sess.closed) return;
    sess.closed = true;
    sess.endedAtMs = Date.now();
    sess.metrics.end_reason = reason;
    if (sess.maxDurationTimer) {
      clearTimeout(sess.maxDurationTimer);
      sess.maxDurationTimer = null;
    }
    sess.pendingSends = [];
    const ws = sess.sideband;
    sess.sideband = null;
    sess.sidebandConnected = false;
    if (ws) {
      try {
        ws.close(1000, reason.slice(0, 80));
      } catch {
        // ignore close errors
      }
    }
    activeById.delete(sess.liveSessionId);
    endedMetricsById.set(sess.liveSessionId, { userId: sess.userId, metrics: snapshotMetrics(sess) });
    while (endedMetricsById.size > 200) {
      const oldest = endedMetricsById.keys().next().value;
      if (!oldest) break;
      endedMetricsById.delete(oldest);
    }
  }

  // Subscribe to completed text turns so an active GPT-Live session on the same
  // conversation receives silent context via session.thinking.append (NEVER commentary!).
  const unsubscribeTextHook = gateway.onTextTurnComplete((notice: TextTurnCompletedNotice) => {
    for (const sess of activeById.values()) {
      if (
        !sess.closed &&
        sess.userId === notice.userId &&
        sess.conversationId === notice.conversationId
      ) {
        const sent = sendSidebandEvent(sess, {
          type: "session.thinking.append",
          content: formatSilentTextContext(notice),
        });
        if (sent) {
          sess.metrics.thinking_sent++;
          sess.metrics.silent_text_syncs++;
        }
      }
    }
  });

  async function ensureConversationForUser(userId: string, conversationId?: string): Promise<string> {
    if (conversationId) {
      const res = await s.pool.query("select id from conversations where id=$1 and user_id=$2", [
        conversationId,
        userId,
      ]);
      if (!res.rowCount) throw notFound("Conversation");
      return conversationId;
    }
    const created = await s.pool.query(
      "insert into conversations(user_id, state) values ($1, $2) returning id",
      [userId, JSON.stringify({ turn: 0, avoid: [] })],
    );
    return created.rows[0].id as string;
  }

  return {
    /** Public non-secret configuration payload safe to expose to authenticated clients. */
    getClientConfig() {
      return {
        voice_provider: s.cfg.VOICE_PROVIDER,
        openai_live_enabled: s.cfg.OPENAI_LIVE_ENABLED,
        openai_live_ready: Boolean(s.cfg.OPENAI_LIVE_ENABLED && s.cfg.OPENAI_API_KEY),
        openai_live_model: s.cfg.OPENAI_LIVE_MODEL,
        idle_timeout_ms: s.cfg.VOICE_IDLE_TIMEOUT_MS,
        max_session_minutes: s.cfg.OPENAI_LIVE_MAX_SESSION_MINUTES,
      };
    },

    /**
     * Creates a GPT-Live 1.2 WebRTC session on OpenAI, attaches the server-side sideband
     * WebSocket, and returns the WebRTC SDP answer + session metadata (never any API key).
     */
    async createSession(userId: string, rawInput: CreateLiveSessionInput) {
      const input = createLiveSessionSchema.parse(rawInput);

      if (!s.cfg.OPENAI_LIVE_ENABLED || !s.cfg.OPENAI_API_KEY) {
        throw new AppError(
          "LIVE_VOICE_UNAVAILABLE",
          "Realtime GPT-Live voice is not enabled on this server. You can continue using text Genie or voice dictation.",
          503,
        );
      }

      // Enforce per-user concurrent session limit
      let userActiveCount = 0;
      for (const sess of activeById.values()) {
        if (!sess.closed && sess.userId === userId) userActiveCount++;
      }
      if (userActiveCount >= maxConcurrent) {
        throw new AppError(
          "LIVE_SESSION_LIMIT",
          "You already have an active voice session. End the current session before starting a new one.",
          409,
        );
      }

      // Validate or create canonical conversation owned by this user
      const conversationId = await ensureConversationForUser(userId, input.conversation_id);
      const [profile, dietCtx] = await Promise.all([
        s.profile(userId),
        s.diet.getActiveContext(userId),
      ]);

      const model = s.cfg.OPENAI_LIVE_MODEL;
      const instructions = buildLiveVoiceInstructions(profile, dietCtx);

      // Step 1: Server-side SDP negotiation via POST /v1/live/sessions (client delegation mode)
      let upstream: OpenAILiveFetchResponse;
      try {
        upstream = await fetchFn(apiBaseUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${s.cfg.OPENAI_API_KEY}`,
          },
          body: JSON.stringify({
            session: {
              model,
              instructions,
              delegation: {
                type: "client",
                acknowledgement_delay_ms: s.cfg.OPENAI_LIVE_ACKNOWLEDGEMENT_DELAY_MS,
              },
            },
            transport: {
              type: "webrtc",
              sdp: input.sdp,
            },
          }),
          signal: AbortSignal.timeout(15_000),
        });
      } catch {
        throw new AppError(
          "LIVE_UPSTREAM_UNREACHABLE",
          "Could not reach the realtime voice service. Text Genie and voice dictation remain available.",
          503,
        );
      }

      if (!upstream.ok) {
        if (upstream.status === 401 || upstream.status === 403) {
          throw new AppError(
            "LIVE_VOICE_UNAVAILABLE",
            "Realtime voice credentials are invalid or unauthorized. Text Genie remains available.",
            503,
          );
        }
        if (upstream.status === 429) {
          throw new AppError(
            "LIVE_VOICE_RATE_LIMITED",
            "Realtime voice is temporarily at capacity. Please try again shortly or use text Genie.",
            503,
          );
        }
        throw new AppError(
          "LIVE_SESSION_FAILED",
          "Could not establish a realtime voice connection. Text Genie remains available.",
          502,
        );
      }

      let body: any;
      try {
        body = await upstream.json();
      } catch {
        throw new AppError("LIVE_SESSION_FAILED", "Invalid response from realtime voice provider.", 502);
      }

      const openaiSessionId = typeof body?.session?.id === "string" ? body.session.id.trim() : "";
      const sdpAnswer = typeof body?.transport?.sdp === "string" ? body.transport.sdp : "";
      if (!openaiSessionId || !sdpAnswer) {
        throw new AppError(
          "LIVE_SESSION_FAILED",
          "Realtime voice provider returned an incomplete WebRTC handshake.",
          502,
        );
      }

      const liveSessionId = `ls_${randomUUID()}`;
      const sess: ActiveLiveSession = {
        liveSessionId,
        openaiSessionId,
        userId,
        conversationId,
        model,
        startedAtMs: Date.now(),
        endedAtMs: null,
        closed: false,
        sessionStarted: false,
        sidebandConnected: false,
        sideband: null,
        pendingSends: [],
        transcriptBuffer: [],
        nextChunkSeq: 0,
        consumedUpToSeq: 0,
        outputTranscriptChunks: [],
        processedDelegationIds: new Set(),
        latestDelegationSeq: 0,
        maxDurationTimer: null,
        metrics: {
          delegations_total: 0,
          delegations_deduped: 0,
          backend_requests: 0,
          backend_errors: 0,
          thinking_sent: 0,
          commentary_sent: 0,
          silent_text_syncs: 0,
          sideband_disconnects: 0,
          end_reason: null,
        },
      };

      // Step 2: Attach server-side sideband WebSocket (NEVER sends session.start)
      const attachUrl = `${wsBaseUrl}/${encodeURIComponent(openaiSessionId)}/attach`;
      let ws: SidebandSocket;
      try {
        ws = await wsFactory(attachUrl, {
          authorization: `Bearer ${s.cfg.OPENAI_API_KEY}`,
        });
      } catch {
        throw new AppError(
          "LIVE_SIDEBAND_FAILED",
          "Could not attach realtime voice control channel. Text Genie remains available.",
          503,
        );
      }

      sess.sideband = ws;
      if (ws.readyState === 1) {
        sess.sidebandConnected = true;
      }

      ws.on("open", () => {
        if (sess.closed) {
          try {
            ws.close(1000, "session_closed");
          } catch {
            // ignore
          }
          return;
        }
        sess.sidebandConnected = true;
        flushPendingSends(sess);
      });

      ws.on("message", (data) => handleSidebandMessage(sess, data));

      ws.on("close", () => {
        sess.sidebandConnected = false;
        if (!sess.closed) {
          sess.metrics.sideband_disconnects++;
          closeSessionInternal(sess, "sideband_closed");
        }
      });

      ws.on("error", () => {
        sess.sidebandConnected = false;
        if (!sess.closed) {
          sess.metrics.sideband_disconnects++;
        }
      });

      // Enforce maximum session duration (< 60 min OpenAI Live limit)
      const maxDurationMs = s.cfg.OPENAI_LIVE_MAX_SESSION_MINUTES * 60_000;
      sess.maxDurationTimer = setTimeout(() => {
        closeSessionInternal(sess, "max_duration_reached");
      }, maxDurationMs);
      sess.maxDurationTimer.unref?.();

      activeById.set(liveSessionId, sess);

      return {
        live_session_id: liveSessionId,
        conversation_id: conversationId,
        model,
        sdp_answer: sdpAnswer,
        idle_timeout_ms: s.cfg.VOICE_IDLE_TIMEOUT_MS,
        max_session_minutes: s.cfg.OPENAI_LIVE_MAX_SESSION_MINUTES,
      };
    },

    /** Ends an active Live session owned by `userId` and closes its sideband connection. */
    async endSession(userId: string, liveSessionId: string, reason = "user_ended") {
      const sess = activeById.get(liveSessionId);
      if (!sess) {
        const archived = endedMetricsById.get(liveSessionId);
        if (archived && archived.userId === userId) {
          return { ok: true, already_ended: true, metrics: archived.metrics };
        }
        throw notFound("Voice session");
      }
      if (sess.userId !== userId) {
        throw notFound("Voice session");
      }
      closeSessionInternal(sess, reason);
      return { ok: true, already_ended: false, metrics: snapshotMetrics(sess) };
    },

    /** Returns safe non-sensitive metrics for a session owned by `userId`. */
    getSessionMetrics(userId: string, liveSessionId: string): LiveSessionMetrics {
      const active = activeById.get(liveSessionId);
      if (active) {
        if (active.userId !== userId) throw notFound("Voice session");
        return snapshotMetrics(active);
      }
      const archived = endedMetricsById.get(liveSessionId);
      if (archived && archived.userId === userId) return archived.metrics;
      throw notFound("Voice session");
    },

    /** Number of active sessions (for operational tests/monitoring). */
    activeSessionCount(userId?: string): number {
      if (!userId) return activeById.size;
      let count = 0;
      for (const sess of activeById.values()) {
        if (!sess.closed && sess.userId === userId) count++;
      }
      return count;
    },

    /** Cleanly shuts down all active Live sessions and unregisters gateway hooks. */
    closeAll() {
      unsubscribeTextHook();
      for (const sess of [...activeById.values()]) {
        closeSessionInternal(sess, "server_shutdown");
      }
    },
  };
}

export type OpenAILiveService = ReturnType<typeof createOpenAILiveService>;
