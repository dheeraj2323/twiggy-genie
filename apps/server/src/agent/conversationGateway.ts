// Unified ConversationGateway: single backend entry point for ALL Genie turns
// (web text chat, composer dictation, and OpenAI GPT-Live client delegations).
// Guarantees identical Genie agent execution, MCP tools, guardrails, failover,
// persistence, request deduplication, live UI event fanout, and text-turn silence.
import { orderStatusText } from "../domain/rules.ts";
import type { Genie, GenieEvent } from "./genie.ts";
import type { VerifiedOrderView } from "./orderEvidence.ts";

export type TurnOrigin = "text" | "voice";
export type TurnChannel = "web_text" | "live_voice" | "composer_dictation";

export interface GatewayTurnRequest {
  userId: string;
  conversationId?: string;
  requestId?: string;
  origin: TurnOrigin;
  channel: TurnChannel;
  text: string;
  liveSessionId?: string;
  voicePreviewTurn?: number | null;
  voiceChoiceRef?: string;
  replyLanguage?: "en-IN" | "hi-IN" | "kn-IN" | "te-IN";
  emit?: (event: GenieEvent) => void;
}

export interface GatewayTurnResult {
  conversationId: string;
  requestId: string;
  origin: TurnOrigin;
  channel: TurnChannel;
  replyText: string;
  spokenSummary: string;
  /** All verified cards for this turn, preserving the single-order field for older clients. */
  orders?: VerifiedOrderView[];
  preview: any | null;
  bigOrderStep: boolean;
  order: any | null;
  hadError: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  toolCalls: number;
  model: string | null;
  provider: string | null;
  failoverUsed: boolean;
  deduplicated: boolean;
}

export type ConversationStreamEvent =
  | {
      type: "turn_start";
      conversation_id: string;
      request_id: string;
      origin: TurnOrigin;
      channel: TurnChannel;
      text: string;
      live_session_id?: string;
    }
  | (GenieEvent & {
      origin?: TurnOrigin;
      channel?: TurnChannel;
      request_id?: string;
    });

export interface TextTurnCompletedNotice {
  userId: string;
  conversationId: string;
  requestId: string;
  userText: string;
  replyText: string;
  preview: any | null;
  order: any | null;
  orders?: any[];
}

const DEDUP_TTL_MS = 10 * 60_000;
const DEDUP_MAX_ENTRIES = 500;
const MAX_SPOKEN_CHARS = 1400; // safely <= 500 tokens for GPT-Live commentary.append

function cleanSpokenText(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[*_`#]+/g, "")
    .replace(/[•▪◦]/g, "")
    .replace(/\s*\n+\s*/g, ". ")
    .replace(/\.{2,}/g, ".")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/**
 * Formats a verified Genie backend response into a concise, safe spoken summary
 * for GPT-Live `session.commentary.append`. Preserves exact dish names, prices,
 * order IDs, tracking disclaimers, refusal reasons, and uncertainty warnings; strips markdown syntax.
 */
export function formatSpokenCommentary(
  replyText: string,
  opts: {
    preview?: any | null;
    bigOrderStep?: boolean;
    order?: any | null;
    hadError?: boolean;
    errorCode?: string | null;
    errorMessage?: string | null;
    canRetry?: boolean;
  } = {},
): string {
  if (opts.hadError) {
    // If a verified order outcome was still captured, prioritize the verified reply.
    if (opts.order?.order_id && replyText.trim()) {
      return formatSpokenCommentary(replyText, { ...opts, hadError: false });
    }
    if (opts.canRetry === false || opts.errorCode === "MUTATION_OUTCOME_UNKNOWN") {
      const cleanedErr = cleanSpokenText(opts.errorMessage ?? "");
      if (cleanedErr && cleanedErr.length <= MAX_SPOKEN_CHARS) return cleanedErr;
      return "I couldn't verify whether your order action completed. Please check Orders before trying again to avoid a duplicate.";
    }
    return "I ran into a temporary issue checking that with Twiggy. Please try again in a moment.";
  }
  const clean = cleanSpokenText(replyText);

  if (!clean) {
    return "I finished checking that for you. Let me know how you would like to proceed.";
  }
  if (clean.length <= MAX_SPOKEN_CHARS) return clean;

  // Preserve essential order ID and status if truncation would drop them.
  const orderTail =
    opts.order?.order_id && !clean.slice(0, MAX_SPOKEN_CHARS - 80).includes(opts.order.order_id)
      ? ` Order ID: ${opts.order.order_id} (status: ${orderStatusText(opts.order.status)}).`
      : "";
  const budget = Math.max(200, MAX_SPOKEN_CHARS - orderTail.length - 3);
  const cut = clean.slice(0, budget);
  const lastPeriod = cut.lastIndexOf(". ");
  const head = lastPeriod > budget * 0.6 ? cut.slice(0, lastPeriod + 1) : `${cut}...`;
  return `${head}${orderTail}`;
}

/**
 * Builds a concise factual summary of a typed text turn so an active GPT-Live
 * session can stay synchronized via silent `session.thinking.append` without
 * speaking aloud.
 */
export function formatSilentTextContext(notice: TextTurnCompletedNotice): string {
  const parts: string[] = [
    `User typed in text chat (already answered silently in UI — do NOT speak unless user speaks next): "${notice.userText.slice(0, 200)}".`,
    `Verified backend reply: "${notice.replyText.replace(/\s+/g, " ").trim().slice(0, 320)}".`,
  ];
  if (notice.preview?.restaurant?.name) {
    parts.push(
      `Pending order preview: ${notice.preview.restaurant.name}, total ₹${notice.preview.total} (awaiting explicit confirmation).`,
    );
  }
  const trackedOrders = notice.orders?.length ? notice.orders : notice.order ? [notice.order] : [];
  for (const o of trackedOrders) {
    if (o?.order_id) {
      parts.push(`Order ${o.order_id} status: ${orderStatusText(o.status)}.`);
    }
  }
  return parts.join(" ");
}

export function createConversationGateway(genie: Genie) {
  const subscribers = new Map<string, Set<(event: ConversationStreamEvent) => void>>();
  const completedRequests = new Map<string, { at: number; result: GatewayTurnResult }>();
  const inFlightRequests = new Map<string, Promise<GatewayTurnResult>>();
  const textTurnHooks = new Set<(notice: TextTurnCompletedNotice) => void>();

  const subKey = (userId: string, conversationId: string) => `${userId}:${conversationId}`;
  const dedupKey = (userId: string, conversationId: string | undefined, requestId: string) =>
    `${userId}:${conversationId ?? "new"}:${requestId}`;

  function pruneDedup() {
    const now = Date.now();
    for (const [k, v] of completedRequests) {
      if (now - v.at > DEDUP_TTL_MS) completedRequests.delete(k);
    }
    while (completedRequests.size > DEDUP_MAX_ENTRIES) {
      const first = completedRequests.keys().next().value;
      if (!first) break;
      completedRequests.delete(first);
    }
  }

  function broadcast(userId: string, conversationId: string, event: ConversationStreamEvent) {
    const set = subscribers.get(subKey(userId, conversationId));
    if (!set || set.size === 0) return;
    for (const fn of set) {
      try {
        fn(event);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  return {
    /**
     * Subscribe an authenticated user's UI stream to live events on a conversation
     * (e.g. turns initiated via OpenAI GPT-Live sideband delegation).
     * Verifies conversation ownership first.
     */
    async subscribe(
      userId: string,
      conversationId: string,
      listener: (event: ConversationStreamEvent) => void,
    ): Promise<() => void> {
      // Throws 404 Not Found if conversation does not exist or belongs to another user.
      await genie.history(userId, conversationId);
      const key = subKey(userId, conversationId);
      let set = subscribers.get(key);
      if (!set) {
        set = new Set();
        subscribers.set(key, set);
      }
      set.add(listener);
      return () => {
        const cur = subscribers.get(key);
        if (!cur) return;
        cur.delete(listener);
        if (cur.size === 0) subscribers.delete(key);
      };
    },

    /** Register a silent observer invoked after text-originated turns complete. */
    onTextTurnComplete(hook: (notice: TextTurnCompletedNotice) => void): () => void {
      textTurnHooks.add(hook);
      return () => textTurnHooks.delete(hook);
    },

    /** Read canonical conversation history with ownership check. */
    history(userId: string, conversationId: string) {
      return genie.history(userId, conversationId);
    },

    /**
     * Execute one canonical Genie turn regardless of modality (text or GPT-Live voice).
     * Guarantees identical agent logic, MCP tools, guardrails, and persistence.
     */
    async processTurn(req: GatewayTurnRequest): Promise<GatewayTurnResult> {
      pruneDedup();
      const requestId = req.requestId?.trim() || `gw_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const dKey = req.requestId ? dedupKey(req.userId, req.conversationId, requestId) : null;

      if (dKey) {
        const existing = completedRequests.get(dKey);
        if (existing) {
          return { ...existing.result, deduplicated: true };
        }
        const pending = inFlightRequests.get(dKey);
        if (pending) {
          const res = await pending;
          return { ...res, deduplicated: true };
        }
      }

      const run = async (): Promise<GatewayTurnResult> => {
        let resolvedConvId = req.conversationId ?? "";
        let replyText = "";
        let preview: any | null = null;
        let bigOrderStep = false;
        let order: any | null = null;
        const observedOrders = new Map<string, any>();
        let hadError = false;
        let errorCode: string | null = null;
        let errorMessage: string | null = null;
        let canRetry: boolean | undefined = undefined;
        let toolCalls = 0;
        let model: string | null = null;
        let providerName: string | null = null;
        let failoverUsed = false;
        let startBroadcasted = false;

        const maybeBroadcastStart = (convId: string) => {
          if (startBroadcasted || !convId) return;
          startBroadcasted = true;
          if (req.origin === "voice") {
            broadcast(req.userId, convId, {
              type: "turn_start",
              conversation_id: convId,
              request_id: requestId,
              origin: req.origin,
              channel: req.channel,
              text: req.text,
              ...(req.liveSessionId ? { live_session_id: req.liveSessionId } : {}),
            });
          }
        };

        if (resolvedConvId) {
          maybeBroadcastStart(resolvedConvId);
        }

        const emit = (ev: GenieEvent) => {
          if (ev.type === "conversation") {
            resolvedConvId = ev.id;
            maybeBroadcastStart(resolvedConvId);
          } else if (ev.type === "message") {
            replyText = ev.text;
          } else if (ev.type === "preview") {
            preview = ev.preview;
            bigOrderStep = ev.big_order_step;
          } else if (ev.type === "order") {
            order = ev.order;
            if (ev.order?.order_id) observedOrders.set(ev.order.order_id, ev.order);
          } else if (ev.type === "error") {
            hadError = true;
            errorCode = ev.code;
            errorMessage = ev.message;
            canRetry = ev.can_retry;
          } else if (ev.type === "done") {
            toolCalls = ev.tool_calls;
            model = ev.model;
            providerName = ev.provider ?? null;
            failoverUsed = Boolean(ev.failover_used);
          }

          req.emit?.(ev);

          if (
            req.origin === "voice" &&
            resolvedConvId &&
            errorCode !== "CONVERSATION_LEASE_LOST" &&
            !(ev.type === "error" && ev.code === "CONVERSATION_LEASE_LOST")
          ) {
            broadcast(req.userId, resolvedConvId, {
              ...ev,
              origin: req.origin,
              channel: req.channel,
              request_id: requestId,
            });
          }
        };

        await genie.chat(req.userId, req.conversationId, req.text, emit, req.voicePreviewTurn, req.replyLanguage, req.voiceChoiceRef);

        const result: GatewayTurnResult = {
          conversationId: resolvedConvId,
          requestId,
          origin: req.origin,
          channel: req.channel,
          replyText,
          spokenSummary: formatSpokenCommentary(replyText, {
            preview,
            bigOrderStep,
            order,
            hadError,
            errorCode,
            errorMessage,
            canRetry,
          }),
          preview,
          bigOrderStep,
          order,
          orders: [...observedOrders.values()],
          hadError,
          errorCode,
          errorMessage,
          toolCalls,
          model,
          provider: providerName,
          failoverUsed,
          deduplicated: false,
        };

        if (dKey) {
          completedRequests.set(dKey, { at: Date.now(), result });
        }

        if (req.origin === "text" && !hadError && resolvedConvId) {
          const notice: TextTurnCompletedNotice = {
            userId: req.userId,
            conversationId: resolvedConvId,
            requestId,
            userText: req.text,
            replyText,
            preview,
            order,
            orders: [...observedOrders.values()],
          };
          for (const hook of textTurnHooks) {
            try {
              hook(notice);
            } catch {
              // keep text chat completely isolated from live voice hooks
            }
          }
        }

        return result;
      };

      const promise = run();
      if (dKey) inFlightRequests.set(dKey, promise);
      try {
        return await promise;
      } finally {
        if (dKey) inFlightRequests.delete(dKey);
      }
    },
  };
}

export type ConversationGateway = ReturnType<typeof createConversationGateway>;
