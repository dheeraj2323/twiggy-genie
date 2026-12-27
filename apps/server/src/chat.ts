import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { createConversationGateway, type ConversationGateway } from "./agent/conversationGateway.ts";
import type { Genie } from "./agent/genie.ts";
import { createLiveSessionSchema, type OpenAILiveService } from "./domain/openaiLive.ts";
import { logSafeServerError, toAppError } from "./http.ts";

const input = z.strictObject({
  message: z.string().trim().min(1).max(2000),
  conversation_id: z.uuid().optional(),
  request_id: z.string().trim().min(1).max(120).optional(),
  channel: z.enum(["web_text", "composer_dictation"]).optional(),
  reply_language: z.enum(["en-IN", "hi-IN", "kn-IN", "te-IN"]).optional(),
  voice_choice_ref: z.uuid().optional(),
  // Missing for manual input. Null means automatic speech with no approved preview.
  voice_preview_turn: z.number().int().positive().nullable().optional(),
}).refine(v => v.voice_preview_turn == null || Boolean(v.conversation_id), {
  message: "A spoken confirmation needs its original conversation.",
}).refine(v => !v.voice_choice_ref || (v.conversation_id && v.channel === "web_text" &&
    v.voice_preview_turn === null && v.reply_language === "en-IN"), {
  message: "A spoken choice needs its original voice conversation.",
});

const endSessionBodySchema = z
  .strictObject({
    reason: z.string().trim().min(1).max(60).optional(),
  })
  .optional();

export interface RegisterChatOptions {
  gateway?: ConversationGateway;
  liveVoice?: OpenAILiveService;
}

export function registerChat(
  app: FastifyInstance,
  requireUser: (r: FastifyRequest) => Promise<void>,
  genie: Genie,
  rateLimited: boolean,
  options: RegisterChatOptions = {},
) {
  const gateway = options.gateway ?? createConversationGateway(genie);
  const limit = (max: number) => ({
    preHandler: requireUser,
    config: { rateLimit: { max: rateLimited ? max : 1_000_000, timeWindow: "1 minute" } },
  });

  app.post("/api/chat", limit(30), async (req, reply) => {
    const { message, conversation_id, request_id, channel, voice_preview_turn, voice_choice_ref, reply_language } = input.parse(req.body);
    reply.hijack();
    const res = reply.raw;
    let started = false;
    const send = (e: object) => {
      if (!started) {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
          "x-accel-buffering": "no",
        });
        started = true;
      }
      if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(e)}\n\n`);
    };
    // If the browser disconnects, the turn still finishes and is saved.
    try {
      await gateway.processTurn({
        userId: req.userId,
        conversationId: conversation_id,
        requestId: request_id,
        origin: "text",
        channel: channel ?? "web_text",
        voicePreviewTurn: voice_preview_turn,
        voiceChoiceRef: voice_choice_ref,
        replyLanguage: reply_language,
        text: message,
        emit: send,
      });
    } catch (e) {
      const a = toAppError(e);
      if (a.status >= 500) logSafeServerError(req, a, "Chat request failed");
      if (started) send({ type: "error", ...a.toJSON() });
      else res.writeHead(a.status, { "content-type": "application/json" }).write(JSON.stringify({ error: a.toJSON() }));
    }
    res.end();
  });

  app.get("/api/conversations/:id", { preHandler: requireUser }, (req) =>
    gateway.history(req.userId, z.uuid().parse((req.params as { id: string }).id)),
  );

  // Authenticated SSE stream for live voice-delegated updates on the user's conversation.
  app.get("/api/conversations/:id/events", limit(60), async (req, reply) => {
    const convId = z.uuid().parse((req.params as { id: string }).id);
    let unsubscribe: (() => void) | null = null;
    try {
      unsubscribe = await gateway.subscribe(req.userId, convId, (ev) => {
        if (!reply.raw.writableEnded && !reply.raw.destroyed) {
          reply.raw.write(`data: ${JSON.stringify(ev)}\n\n`);
        }
      });
    } catch (e) {
      const a = toAppError(e);
      return reply.status(a.status).send({ error: a.toJSON() });
    }

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write(`data: ${JSON.stringify({ type: "stream_ready", conversation_id: convId })}\n\n`);

    const keepalive = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) res.write(": keepalive\n\n");
    }, 25_000);
    keepalive.unref?.();

    const cleanup = () => {
      clearInterval(keepalive);
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
      if (!res.writableEnded && !res.destroyed) res.end();
    };

    req.raw.once("close", cleanup);
    req.raw.once("aborted", cleanup);
  });

  if (options.liveVoice) {
    const liveVoice = options.liveVoice;

    app.post("/api/voice/live/session", limit(12), async (req, reply) => {
      const body = createLiveSessionSchema.parse(req.body);
      const session = await liveVoice.createSession(req.userId, body);
      reply.status(201);
      return session;
    });

    app.delete("/api/voice/live/session/:id", { preHandler: requireUser }, async (req) => {
      const liveId = z.string().trim().min(1).max(120).parse((req.params as { id: string }).id);
      const parsedBody = endSessionBodySchema.parse(req.body ?? undefined);
      return liveVoice.endSession(req.userId, liveId, parsedBody?.reason ?? "user_ended");
    });

    app.get("/api/voice/live/session/:id/metrics", { preHandler: requireUser }, (req) => {
      const liveId = z.string().trim().min(1).max(120).parse((req.params as { id: string }).id);
      return liveVoice.getSessionMetrics(req.userId, liveId);
    });
  }
}
