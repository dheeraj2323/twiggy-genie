import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { z, ZodError } from "zod";
import { AppError, notFound } from "./errors.ts";
import { safeAppErrorCode, safeErrorType, safeHttpStatus, safeOptionalErrorCode } from "./logging.ts";
import * as S from "./schemas.ts";
import { getRestaurant } from "./domain/catalog.ts";
import { contextualQuerySchema } from "./domain/contextual.ts";
import {
  activateProfileBodySchema,
  createDietProfileSchema,
  dietModePatchSchema,
  updateDietProfileSchema,
  weekdaySchema,
} from "./domain/diet.ts";
import { discoverQuerySchema } from "./domain/discover.ts";
import {
  addGroupItemSchema,
  confirmGroupSchema,
  createGroupSchema,
  joinGroupSchema,
  updateGroupBudgetSchema,
  updateGroupItemSchema,
} from "./domain/groupOrders.ts";
import { logMealSchema, redeemCouponSchema, todayQuerySchema } from "./domain/rewards.ts";
import { transcribeRequestSchema } from "./domain/voice.ts";
import type { Services } from "./services.ts";

export const COOKIE = "twiggy_claude_session";
declare module "fastify" { interface FastifyRequest { userId: string; authToken: string } }

export function toAppError(e: unknown): AppError {
  if (e instanceof AppError) return e;
  if (e instanceof ZodError) return new AppError("VALIDATION_ERROR", z.prettifyError(e), 400);
  const x = e as { statusCode?: number; message?: string; code?: string };
  if (x?.statusCode === 413) return new AppError("PAYLOAD_TOO_LARGE", "Request payload exceeds the maximum allowed size.", 413);
  if (x?.statusCode === 429) return new AppError("RATE_LIMITED", "Too many requests. Try again shortly.", 429);
  if (x?.statusCode && x.statusCode < 500) return new AppError("BAD_REQUEST", x.message ?? "Bad request", x.statusCode);
  return new AppError("INTERNAL", "Something went wrong", 500);
}
export const bearer = (req: FastifyRequest) => /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1];

const SAFE_REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  "req.body.audio_base64",
  "req.body.invite_token",
  "req.body.sdp",
  "req.body.password",
  "req.body.access_token",
  "req.body.refresh_token",
  "invite_token",
  "invite_url",
  "authorization",
  "cookie",
  "password",
  "access_token",
  "refresh_token",
  "audio_base64",
  "sdp",
  "*.invite_token",
  "*.invite_url",
  "*.authorization",
  "*.cookie",
  "*.password",
  "*.access_token",
  "*.refresh_token",
  "*.audio_base64",
  "*.sdp",
];

function serializeRequest(request: unknown): { method: string; route: string } {
  const req = request as { method?: unknown; routeOptions?: { url?: unknown } | null } | null | undefined;
  const method = typeof req?.method === "string" && req.method.length > 0 ? req.method : "UNKNOWN";
  const route =
    typeof req?.routeOptions?.url === "string" && req.routeOptions.url.length > 0
      ? req.routeOptions.url
      : "unmatched";
  return { method, route };
}

const TRUSTED_SERVER_ERROR_MESSAGES = new Set([
  "HTTP request failed",
  "Chat request failed",
  "MCP request failed",
]);

function serializeError(error: unknown): {
  type: string;
  message: string;
  stack: string;
  code?: string;
  status?: number;
} {
  const err = error as { name?: unknown; code?: unknown; status?: unknown; statusCode?: unknown } | null | undefined;
  const type = safeErrorType(err?.name);
  const code = safeOptionalErrorCode(err?.code);
  const status = safeHttpStatus(err?.status) ?? safeHttpStatus(err?.statusCode);
  return {
    type,
    message: "[REDACTED]",
    stack: "",
    ...(code !== undefined ? { code } : {}),
    ...(status !== undefined ? { status } : {}),
  };
}

/**
 * Logs 5xx server failures using strictly allowlisted metadata so raw exception messages,
 * stacks, causes, URLs, query parameters, untrusted codes, and request credentials never
 * enter application logs.
 */
export function logSafeServerError(req: FastifyRequest, err: AppError, msg = "HTTP request failed"): void {
  const safeReq = serializeRequest(req);
  const safeMsg = TRUSTED_SERVER_ERROR_MESSAGES.has(msg) ? msg : "HTTP request failed";
  req.log.error(
    {
      status: safeHttpStatus(err?.status) ?? 500,
      code: safeAppErrorCode(err?.code),
      method: safeReq.method,
      route: safeReq.route,
    },
    safeMsg,
  );
}

export async function buildApp(s: Services, opts: { logger?: boolean; extend?: (app: FastifyInstance, requireUser: (req: FastifyRequest) => Promise<void>) => void | Promise<void> } = {}) {
  const app = Fastify({
    bodyLimit: 64 * 1024,
    logger: opts.logger
      ? {
          redact: SAFE_REDACT_PATHS,
          serializers: {
            req: serializeRequest,
            err: serializeError,
          },
          level: "info",
        }
      : false,
  });
  await app.register(cookie);
  await app.register(rateLimit, { global: true, max: s.cfg.RATE_LIMITS === "on" ? 600 : 1_000_000, timeWindow: "1 minute" });
  const limit = (max: number) => ({ config: { rateLimit: { max: s.cfg.RATE_LIMITS === "on" ? max : 1_000_000, timeWindow: "1 minute" } } });

  app.setErrorHandler((e, req, reply) => {
    const a = toAppError(e);
    if (a.status >= 500) logSafeServerError(req, a);
    reply.status(a.status).send({ error: a.toJSON() });
  });
  app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: { code: "NOT_FOUND", message: "Route not found" } }));
  app.addHook("onSend", async (_req, reply) => { reply.header("x-content-type-options", "nosniff").header("referrer-policy", "same-origin").header("x-frame-options", "DENY"); });
  app.decorateRequest("userId", ""); app.decorateRequest("authToken", "");

  const checkOrigin = (req: FastifyRequest) => {
    if (req.headers.origin !== s.cfg.WEB_ORIGIN) throw new AppError("BAD_ORIGIN", "Request origin is not allowed", 403);
  };
  const requireUser = async (req: FastifyRequest) => {
    const b = bearer(req), token = b ?? req.cookies[COOKIE];
    // Cookie sessions need a matching Origin on writes (CSRF protection). Bearer callers do not.
    if (!b && token && req.method !== "GET") checkOrigin(req);
    req.userId = await s.auth.authenticate(token);
    req.authToken = token!;
  };
  const auth = { preHandler: requireUser };
  const setCookie = (reply: any, token: string) => reply.setCookie(COOKIE, token, { httpOnly: true, sameSite: "lax", path: "/", secure: s.cfg.WEB_ORIGIN.startsWith("https:"), maxAge: 7 * 86400 });
  const id = (req: FastifyRequest, k = "id") => (req.params as Record<string, string>)[k];
  const uuid = (v: string, entity = "Order") => { if (!z.uuid().safeParse(v).success) throw notFound(entity); return v; };
  const queryWeekday = (req: FastifyRequest) => {
    const raw = (req.query as Record<string, unknown> | undefined)?.weekday;
    return raw === undefined || raw === "" ? undefined : weekdaySchema.parse(raw);
  };

  app.get("/healthz", async () => { await s.pool.query("select 1"); return { ok: true }; });

  app.post("/api/eval/token", limit(120), async (req) => {
    if (!s.cfg.EVAL_TOKEN_ENABLED) throw notFound("Route");
    return { token: await s.auth.evalToken(S.profileInput.parse(req.body)) };
  });
  app.post("/api/auth/register", limit(20), async (req, reply) => {
    const { email, password, ...p } = S.registerInput.parse(req.body);
    const r = await s.auth.register(email, password, p);
    setCookie(reply, r.token).status(201);
    return { token: r.token, profile: await s.profile(r.userId) };
  });
  app.post("/api/auth/guest", limit(20), async (req, reply) => {
    checkOrigin(req);
    const r = await s.auth.guest(S.profileInput.parse(req.body));
    setCookie(reply, r.token).status(201);
    return { profile: await s.profile(r.userId) };
  });
  app.post("/api/auth/login", limit(10), async (req, reply) => {
    const { email, password } = S.loginInput.parse(req.body);
    const r = await s.auth.login(email, password);
    setCookie(reply, r.token);
    return { token: r.token, profile: await s.profile(r.userId) };
  });
  app.post("/api/auth/logout", auth, async (req, reply) => { await s.auth.logout(req.authToken); reply.clearCookie(COOKIE, { path: "/" }); return { ok: true }; });
  app.post("/api/auth/mcp-token", { ...auth, ...limit(10) }, async (req) => ({ token: await s.auth.mcpToken(req.userId) }));

  app.get("/api/profile", auth, (req) => s.profile(req.userId));
  app.patch("/api/profile", auth, (req) => s.auth.updateProfile(req.userId, S.profilePatch.parse(req.body)));

  app.get("/api/diet/state", auth, (req) => s.diet.getState(req.userId, queryWeekday(req)));
  app.patch("/api/diet/mode", auth, (req) => {
    const { diet_mode_enabled } = dietModePatchSchema.parse(req.body);
    return s.diet.setMode(req.userId, diet_mode_enabled, queryWeekday(req));
  });
  app.post("/api/diet/profiles", auth, async (req, reply) => {
    const res = await s.diet.createProfile(req.userId, createDietProfileSchema.parse(req.body), queryWeekday(req));
    reply.status(201);
    return res;
  });
  app.patch("/api/diet/profiles/:id", auth, (req) =>
    s.diet.updateProfile(req.userId, uuid(id(req), "Diet profile"), updateDietProfileSchema.parse(req.body), queryWeekday(req)),
  );
  app.post("/api/diet/profiles/:id/duplicate", auth, async (req, reply) => {
    const res = await s.diet.duplicateProfile(req.userId, uuid(id(req), "Diet profile"), queryWeekday(req));
    reply.status(201);
    return res;
  });
  app.post("/api/diet/profiles/:id/activate", auth, (req) => {
    const { enable_diet_mode } = activateProfileBodySchema.parse(req.body ?? {});
    return s.diet.activateProfile(req.userId, uuid(id(req), "Diet profile"), enable_diet_mode, queryWeekday(req));
  });
  app.delete("/api/diet/profiles/:id", auth, (req) => {
    const qConfirm = String((req.query as Record<string, unknown> | undefined)?.confirm_active ?? "").toLowerCase() === "true";
    const bConfirm = Boolean((req.body as { confirm_active?: boolean } | undefined)?.confirm_active);
    return s.diet.deleteProfile(req.userId, uuid(id(req), "Diet profile"), qConfirm || bConfirm, queryWeekday(req));
  });

  app.get("/api/discover/restaurants", auth, (req) => {
    const q = discoverQuerySchema.parse(req.query ?? {});
    return s.discover.restaurants(req.userId, q);
  });

  app.get("/api/restaurants", auth, (req) => {
    const q = { ...(req.query as Record<string, unknown>) };
    for (const k of ["max_price", "min_spice", "max_spice", "max_eta_minutes", "limit"]) if (q[k] !== undefined) q[k] = Number(q[k]);
    if (typeof q.avoid_allergens === "string") q.avoid_allergens = q.avoid_allergens.split(",");
    return s.catalog.search(req.userId, S.tools.search_restaurants.parse(q));
  });
  app.get("/api/restaurants/:id", auth, async (req) => (await s.catalog.menu(req.userId, (await getRestaurant(s.pool, id(req))).id)).restaurant);
  app.get("/api/restaurants/:id/menu", auth, (req) => s.catalog.menu(req.userId, id(req)));

  app.get("/api/cart", auth, (req) => s.orders.viewCart(req.userId));
  app.delete("/api/cart", auth, (req) => s.orders.clearCart(req.userId));
  app.put("/api/cart/items/:dishId", auth, (req) => s.orders.addToCart(req.userId, { mode: "set", ...S.cartItemInput.parse(req.body ?? {}), dish_id: id(req, "dishId") }));
  app.delete("/api/cart/items/:dishId", auth, (req) => s.orders.addToCart(req.userId, { dish_id: id(req, "dishId"), mode: "set", quantity: 0 }));

  app.post("/api/orders/preview", auth, (req) => s.orders.preview(req.userId, S.tools.preview_order.parse(req.body ?? {})));
  app.post("/api/orders", auth, async (req, reply) => { const o = await s.orders.place(req.userId, S.tools.place_order.parse(req.body)); reply.status(201); return o; });
  app.get("/api/orders", auth, async (req) => ({ orders: await s.orders.list(req.userId) }));
  app.get("/api/orders/:id", auth, (req) => s.orders.track(req.userId, uuid(id(req))));
  app.post("/api/orders/:id/cancel", auth, (req) => s.orders.cancel(req.userId, uuid(id(req))));

  const restCheckoutPreviewInput = S.tools.preview_order.extend({
    coupon_id: z.uuid().nullable().optional(),
  });
  const restCheckoutPlaceInput = S.tools.place_order;

  app.get("/api/rewards/summary", auth, (req) => {
    const rawToday = (req.query as Record<string, unknown> | undefined)?.today;
    const today = rawToday === undefined || rawToday === "" ? undefined : todayQuerySchema.parse(rawToday);
    return s.rewards.getSummary(req.userId, today);
  });
  app.post("/api/rewards/meals", auth, async (req, reply) => {
    const res = await s.rewards.logMeal(req.userId, logMealSchema.parse(req.body));
    reply.status(res.duplicate ? 200 : 201);
    return res;
  });
  app.post("/api/rewards/coupons/redeem", auth, async (req, reply) => {
    const res = await s.rewards.redeemCoupon(req.userId, redeemCouponSchema.parse(req.body));
    reply.status(res.duplicate ? 200 : 201);
    return res;
  });

  app.get("/api/checkout/coupons", auth, async (req) => {
    const cart = await s.orders.viewCart(req.userId);
    const coupons = await s.rewards.listCheckoutCoupons(
      req.userId,
      cart.total,
      cart.items.length > 0,
      cart.blocked_reasons.length > 0,
    );
    return { cart_subtotal: cart.total, coupons };
  });
  app.post("/api/checkout/preview", auth, (req) =>
    s.orders.checkoutPreview(req.userId, restCheckoutPreviewInput.parse(req.body ?? {})),
  );
  app.post("/api/checkout/place", auth, async (req, reply) => {
    const o = await s.orders.checkoutPlace(req.userId, restCheckoutPlaceInput.parse(req.body));
    reply.status(201);
    return o;
  });

  app.get("/api/voice/config", auth, () => ({
    voice_provider: s.cfg.VOICE_PROVIDER,
    openai_live_enabled: s.cfg.OPENAI_LIVE_ENABLED,
    openai_live_ready: Boolean(s.cfg.OPENAI_LIVE_ENABLED && s.cfg.OPENAI_API_KEY),
    openai_live_model: s.cfg.OPENAI_LIVE_MODEL,
    idle_timeout_ms: s.cfg.VOICE_IDLE_TIMEOUT_MS,
    max_session_minutes: s.cfg.OPENAI_LIVE_MAX_SESSION_MINUTES,
  }));

  app.post(
    "/api/voice/transcribe",
    { ...auth, ...limit(20), bodyLimit: 3 * 1024 * 1024 },
    (req) => s.voice.transcribe(transcribeRequestSchema.parse(req.body), req.userId),
  );

  // Bonus Feature B: Weather & Time-of-Day Contextual Suggestions
  app.get("/api/recommendations/contextual", auth, (req) => {
    const q = contextualQuerySchema.parse(req.query ?? {});
    return s.contextual.recommend(req.userId, q);
  });

  // Bonus Feature A: Group Ordering via Shareable Invite Links
  app.post("/api/groups", { ...auth, ...limit(20) }, async (req, reply) => {
    const g = await s.groups.create(req.userId, createGroupSchema.parse(req.body));
    reply.status(201);
    return g;
  });
  app.get("/api/groups", auth, (req) => s.groups.listForUser(req.userId));
  app.post("/api/groups/join", { ...auth, ...limit(15) }, (req) => {
    const { invite_token } = joinGroupSchema.parse(req.body);
    return s.groups.joinByToken(req.userId, invite_token);
  });
  app.get("/api/groups/:id", auth, (req) => s.groups.get(req.userId, uuid(id(req), "Group order")));
  app.post("/api/groups/:id/join", { ...auth, ...limit(15) }, (req) => {
    const { invite_token } = joinGroupSchema.parse(req.body);
    return s.groups.joinByToken(req.userId, invite_token, uuid(id(req), "Group order"));
  });
  app.post("/api/groups/:id/invite/rotate", { ...auth, ...limit(15) }, (req) =>
    s.groups.rotateInvite(req.userId, uuid(id(req), "Group order")),
  );
  app.patch("/api/groups/:id/budget", auth, (req) => {
    const { group_budget } = updateGroupBudgetSchema.parse(req.body);
    return s.groups.updateBudget(req.userId, uuid(id(req), "Group order"), group_budget);
  });
  app.delete("/api/groups/:id/members/:memberUserId", auth, (req) =>
    s.groups.removeMember(req.userId, uuid(id(req), "Group order"), uuid(id(req, "memberUserId"), "Member")),
  );
  app.post("/api/groups/:id/items", auth, async (req, reply) => {
    const g = await s.groups.addItem(req.userId, uuid(id(req), "Group order"), addGroupItemSchema.parse(req.body));
    reply.status(201);
    return g;
  });
  app.patch("/api/groups/:id/items/:itemId", auth, (req) =>
    s.groups.updateItem(req.userId, uuid(id(req), "Group order"), uuid(id(req, "itemId"), "Group item"), updateGroupItemSchema.parse(req.body)),
  );
  app.delete("/api/groups/:id/items/:itemId", auth, (req) =>
    s.groups.removeItem(req.userId, uuid(id(req), "Group order"), uuid(id(req, "itemId"), "Group item")),
  );
  app.post("/api/groups/:id/leave", auth, (req) => s.groups.leave(req.userId, uuid(id(req), "Group order")));
  app.post("/api/groups/:id/lock", auth, (req) => s.groups.lock(req.userId, uuid(id(req), "Group order")));
  app.post("/api/groups/:id/unlock", auth, (req) => s.groups.unlock(req.userId, uuid(id(req), "Group order")));
  app.post("/api/groups/:id/preview", auth, (req) => s.groups.preview(req.userId, uuid(id(req), "Group order")));
  app.post("/api/groups/:id/confirm", auth, async (req, reply) => {
    const g = await s.groups.confirm(req.userId, uuid(id(req), "Group order"), confirmGroupSchema.parse(req.body));
    reply.status(201);
    return g;
  });
  app.post("/api/groups/:id/cancel", auth, (req) => s.groups.cancel(req.userId, uuid(id(req), "Group order")));
  app.get("/api/groups/:id/status", auth, (req) => s.groups.status(req.userId, uuid(id(req), "Group order")));

  await opts.extend?.(app, requireUser);
  return app;
}
