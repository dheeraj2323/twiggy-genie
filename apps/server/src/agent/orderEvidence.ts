// Centralized turn-scoped order evidence, claim verification, and deterministic
// server-built order replies. Every order confirmation, lifecycle stage, cancellation,
// ETA, total, or order identity claim is checked against authenticated backend evidence
// for the exact user, operation, and order ID.
import { isOrderStatus, ORDER_LIFECYCLE, orderStatusText, type OrderStatus } from "../domain/rules.ts";

export interface VerifiedOrderItem {
  dish_id: string;
  name: string;
  unit_price: number;
  quantity: number;
}

export interface VerifiedOrderView {
  order_id: string;
  status: OrderStatus | string;
  lifecycle_status?: string;
  restaurant?: { restaurant_id?: string; name?: string } | null;
  items?: VerifiedOrderItem[];
  total?: number;
  subtotal?: number;
  discount_inr?: number;
  coupon_code?: string;
  coupon_restored?: boolean;
  currency?: string;
  delivery_to?: { label?: string; approximate?: boolean };
  placed_at?: string;
  estimated_delivery_at?: string | null;
  minutes_remaining?: number | null;
  can_cancel?: boolean;
  history?: { status: string; lifecycle_status?: string; at: string }[];
}

export type OrderOperationKind = "place_order" | "track_order" | "cancel_order" | "preview_order";

export interface OrderObservation {
  seq: number;
  op: OrderOperationKind;
  ok: boolean;
  requestedOrderId?: string;
  order?: VerifiedOrderView;
  reconciled?: boolean;
  uncertain?: boolean;
  asOfOrder?: VerifiedOrderView;
  errorCode?: string;
  errorMessage?: string;
}

export interface OrderRecordEntry {
  view: VerifiedOrderView;
  lastOp: "place_order" | "track_order" | "cancel_order";
  reconciled?: boolean;
}

export interface OrderTurnEvidence {
  observations: OrderObservation[];
  byOrderId: Map<string, OrderRecordEntry>;
  placedThisTurn: Map<string, VerifiedOrderView>;
  cancelledThisTurn: Map<string, VerifiedOrderView>;
  hasPreview: boolean;
  preview?: any;
  verifiedNoOrders: boolean;
  uncertainOutcomes: OrderObservation[];
  failures: OrderObservation[];
  blockedActions: { op: "cancel_order" | "track_order"; code: string; message: string; requestedOrderId?: string }[];
}

export interface CancelTemporalQualifier {
  kind: "yesterday" | "past_date_or_period";
  raw: string;
}

export type CancelTargetMode =
  | "none"
  | "unqualified"
  | "explicit"
  | "date_qualified"
  | "invalid_ref"
  | "alternative"
  | "pronoun_unresolved"
  | "unresolved";

export interface CustomerOrderIntent {
  /** Unique lowercased valid order UUIDs explicitly requested by the customer across the turn (excluding explicitly excluded IDs). */
  explicitOrderIds: string[];
  /** Valid order UUIDs specifically bound to tracking / status-read clauses. */
  trackExplicitIds: string[];
  /** Valid order UUIDs specifically bound to affirmative cancellation clauses (including resolved pronoun/correction targets). */
  cancelExplicitIds: string[];
  /** Valid order UUIDs explicitly excluded or superseded by the customer (e.g. "not order <uuid>", "keep order <uuid>", "Sorry, I meant order B"). */
  excludedOrderIds: string[];
  /** Explicit non-UUID order references across the turn (e.g. "order 12345", "order ID: 12345", partial UUIDs). */
  invalidOrderRefs: string[];
  /** Explicit non-UUID order references specifically attached to cancellation clauses. */
  cancelInvalidRefs: string[];
  /** Explicit non-UUID order references specifically attached to tracking clauses. */
  trackInvalidRefs: string[];
  /** Customer's immediate cancellation intent derived strictly from the full authenticated current turn. */
  cancelIntent: "authorized" | "prohibited" | "informational" | "retracted" | "deferred" | "ambiguous" | "none";
  /** Explicit target-binding classification distinguishing omitted targets from unresolved/pronoun/alternative/invalid targets. */
  cancelTargetMode: CancelTargetMode;
  /** Unified server-side order read authorization derived from customer intent. */
  readPolicy: "forbidden" | "explicit_ids" | "unverified_or_latest" | "none";
  /** Temporal/date qualifier attached to a cancel request (e.g. "from yesterday", "from last week"). */
  cancelTemporalQualifier: CancelTemporalQualifier | null;
  /** True when a cancel clause includes an unresolved non-UUID target qualifier (unsupported date, restaurant, ordinal, etc.). */
  hasUnresolvedCancelQualifier: boolean;
  /** True when the customer asks to track, inspect, or check an order's status. */
  trackIntent: boolean;
  /** True when the customer asks about order status or whether an order went through. */
  asksOrderStatus: boolean;
  /** True when the customer asks a short pronoun status follow-up like "Did it go through?". */
  asksAboutPronounStatus: boolean;
  /** True when the customer explicitly excludes a previous/earlier/older order ("not the previous one"). */
  excludesPreviousOrder: boolean;
  /** True when the customer refers specifically to a just-placed / most recent attempt ("order from just now"). */
  refersToRecentAttempt: boolean;
  /** True when the message is about a non-order subject (cart, menu, address, profile, rewards, restaurant location). */
  nonOrderSubject: boolean;
  /** True when the customer asks whether a new / second / another order was placed. */
  isSecondOrNewOrderQuestion: boolean;
}

export interface LegacyOrderToolCall {
  name: string;
  ok: boolean;
  result: any;
  args?: Record<string, unknown>;
}

export const ORDER_STATUS_LABEL: Record<string, string> = {
  placed: "Order placed (awaiting restaurant confirmation)",
  confirmed: "Accepted by the restaurant",
  preparing: "Currently being prepared by the restaurant",
  out_for_delivery: "Out for delivery",
  delivered: "Delivered",
  cancelled: "Cancelled",
};

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

interface UuidOccurrence {
  id: string;
  index: number;
  end: number;
}

/** Retains every UUID occurrence in order with its exact character span before deduplication (U05). */
function extractOrderUuidOccurrences(text: string): UuidOccurrence[] {
  const out: UuidOccurrence[] = [];
  const re = new RegExp(UUID_RE.source, "gi");
  for (const m of text.matchAll(re)) {
    if (m.index === undefined) continue;
    out.push({ id: m[0].toLowerCase(), index: m.index, end: m.index + m[0].length });
  }
  return out;
}

export function extractOrderUuids(text: string): string[] {
  return [...new Set((text.match(UUID_RE) ?? []).map((u) => u.toLowerCase()))];
}

export function formatRupees(n: number): string {
  return `₹${Number(n).toLocaleString("en-IN")}`;
}

// Older tool records have only status. A conflicting display field must never count as evidence.
function consistentStage(stage: { status?: unknown; lifecycle_status?: unknown } | null): boolean {
  return isOrderStatus(stage?.status) &&
    (stage.lifecycle_status === undefined || stage.lifecycle_status === ORDER_LIFECYCLE[stage.status]);
}

export function isVerifiedOrderView(v: any): v is VerifiedOrderView {
  return Boolean(v && typeof v === "object" && typeof v.order_id === "string" && consistentStage(v) &&
    (v.history === undefined || (Array.isArray(v.history) && v.history.every(consistentStage))));
}

/**
 * Complete operation-specific verification for cancellation outcomes (T10 & S13):
 * validates the full `outputs.cancel_order` / `orderOut` domain contract:
 * - valid UUID `order_id` matching `expectedOrderId`
 * - terminal `status === "cancelled"` and explicit `can_cancel === false`
 * - zero active ETA claims (`minutes_remaining === null`, `estimated_delivery_at === null`)
 * - finite non-negative `total` and valid `delivery_to` object
 * - nonempty chronological `history` of valid statuses with valid timestamps ending in `"cancelled"`
 *   (and no transitions after `"cancelled"`).
 */
export function isVerifiedCancelledOrderView(v: any, expectedOrderId?: string): v is VerifiedOrderView {
  if (!isVerifiedOrderView(v)) return false;
  UUID_RE.lastIndex = 0;
  const isUuid = UUID_RE.test(v.order_id);
  UUID_RE.lastIndex = 0;
  if (!isUuid) return false;
  if (expectedOrderId && v.order_id.toLowerCase() !== expectedOrderId.toLowerCase()) return false;
  if (v.status !== "cancelled") return false;
  if (v.can_cancel !== false) return false;
  if (v.minutes_remaining !== null) return false;
  if (v.estimated_delivery_at !== null) return false;
  if (typeof v.total !== "number" || !Number.isFinite(v.total) || v.total < 0) return false;
  if (
    !v.delivery_to ||
    typeof v.delivery_to !== "object" ||
    typeof v.delivery_to.label !== "string" ||
    typeof v.delivery_to.approximate !== "boolean"
  ) {
    return false;
  }
  if (!Array.isArray(v.history) || v.history.length === 0) return false;
  let prevMs = -Infinity;
  for (let i = 0; i < v.history.length; i++) {
    const h = v.history[i];
    if (!h || typeof h !== "object" || typeof h.status !== "string" || !isOrderStatus(h.status)) {
      return false;
    }
    if (typeof h.at !== "string") return false;
    const ms = Date.parse(h.at);
    if (!Number.isFinite(ms) || ms < prevMs) return false;
    prevMs = ms;
    if (h.status === "cancelled" && i !== v.history.length - 1) return false;
  }
  if (v.history[v.history.length - 1]?.status !== "cancelled") return false;
  return true;
}

/** Turn-scoped mutable ledger recording authenticated order tool observations in execution order. */
export class OrderTurnLedger {
  private seq = 0;
  private observations: OrderObservation[] = [];
  private byOrderId = new Map<string, OrderRecordEntry>();
  private placedThisTurn = new Map<string, VerifiedOrderView>();
  private cancelledThisTurn = new Map<string, VerifiedOrderView>();
  private hasPreview = false;
  private preview: any = null;
  private verifiedNoOrders = false;
  private uncertainOutcomes: OrderObservation[] = [];
  private failures: OrderObservation[] = [];
  private blockedActions: { op: "cancel_order" | "track_order"; code: string; message: string; requestedOrderId?: string }[] = [];

  recordBlockedAction(op: "cancel_order" | "track_order", code: string, message: string, requestedOrderId?: string) {
    this.blockedActions.push({ op, code, message, requestedOrderId });
  }

  setPreview(preview: any | null) {
    this.preview = preview;
    this.hasPreview = Boolean(preview);
  }

  recordPlaceSuccess(order: VerifiedOrderView, reconciled = false) {
    const id = order.order_id.toLowerCase();
    const obs: OrderObservation = { seq: ++this.seq, op: "place_order", ok: true, order, reconciled };
    this.observations.push(obs);
    this.byOrderId.set(id, { view: order, lastOp: "place_order", reconciled });
    this.placedThisTurn.set(id, order);
    this.verifiedNoOrders = false;
    this.hasPreview = false;
    this.preview = null;
  }

  recordPlaceUncertain(errorCode = "MUTATION_OUTCOME_UNKNOWN", errorMessage?: string) {
    const obs: OrderObservation = {
      seq: ++this.seq,
      op: "place_order",
      ok: false,
      uncertain: true,
      errorCode,
      errorMessage,
    };
    this.observations.push(obs);
    this.uncertainOutcomes.push(obs);
    this.hasPreview = false;
    this.preview = null;
  }

  recordPlaceFailure(errorCode: string, errorMessage: string) {
    const obs: OrderObservation = { seq: ++this.seq, op: "place_order", ok: false, errorCode, errorMessage };
    this.observations.push(obs);
    this.failures.push(obs);
  }

  recordTrackSuccess(order: VerifiedOrderView, requestedOrderId?: string) {
    const id = order.order_id.toLowerCase();
    const obs: OrderObservation = {
      seq: ++this.seq,
      op: "track_order",
      ok: true,
      requestedOrderId,
      order,
    };
    this.observations.push(obs);
    this.byOrderId.set(id, { view: order, lastOp: "track_order" });
    this.verifiedNoOrders = false;
  }

  recordTrackFailure(errorCode: string, errorMessage: string, requestedOrderId?: string) {
    const obs: OrderObservation = {
      seq: ++this.seq,
      op: "track_order",
      ok: false,
      requestedOrderId,
      errorCode,
      errorMessage,
    };
    this.observations.push(obs);
    this.failures.push(obs);
    if (errorCode === "NO_ORDERS" && this.byOrderId.size === 0) {
      this.verifiedNoOrders = true;
    }
  }

  recordCancelSuccess(order: VerifiedOrderView, requestedOrderId?: string, reconciled = false) {
    const id = order.order_id.toLowerCase();
    const obs: OrderObservation = {
      seq: ++this.seq,
      op: "cancel_order",
      ok: true,
      requestedOrderId: requestedOrderId ?? order.order_id,
      order,
      reconciled,
    };
    this.observations.push(obs);
    this.byOrderId.set(id, { view: order, lastOp: "cancel_order", reconciled });
    this.cancelledThisTurn.set(id, order);
    this.verifiedNoOrders = false;
  }

  recordCancelUncertain(requestedOrderId?: string, asOfOrder?: VerifiedOrderView, errorCode = "MUTATION_OUTCOME_UNKNOWN") {
    const obs: OrderObservation = {
      seq: ++this.seq,
      op: "cancel_order",
      ok: false,
      requestedOrderId,
      uncertain: true,
      asOfOrder,
      errorCode,
    };
    this.observations.push(obs);
    this.uncertainOutcomes.push(obs);
  }

  recordCancelFailure(errorCode: string, errorMessage: string, requestedOrderId?: string) {
    const obs: OrderObservation = {
      seq: ++this.seq,
      op: "cancel_order",
      ok: false,
      requestedOrderId,
      errorCode,
      errorMessage,
    };
    this.observations.push(obs);
    this.failures.push(obs);
  }

  snapshot(): OrderTurnEvidence {
    return {
      observations: [...this.observations],
      byOrderId: new Map(this.byOrderId),
      placedThisTurn: new Map(this.placedThisTurn),
      cancelledThisTurn: new Map(this.cancelledThisTurn),
      hasPreview: this.hasPreview,
      preview: this.preview,
      verifiedNoOrders: this.verifiedNoOrders,
      uncertainOutcomes: [...this.uncertainOutcomes],
      failures: [...this.failures],
      blockedActions: [...this.blockedActions],
    };
  }
}

/** Converts legacy OrderToolCall[] (used by direct unit tests) into typed OrderTurnEvidence. */
export function evidenceFromToolCalls(
  turnTools: LegacyOrderToolCall[],
  opts: { hasPreview?: boolean; preview?: any } = {},
): OrderTurnEvidence {
  const ledger = new OrderTurnLedger();
  if (opts.hasPreview) ledger.setPreview(opts.preview ?? {});
  for (const t of turnTools) {
    const reqId = typeof t.args?.order_id === "string" ? t.args.order_id : undefined;
    if (t.name === "place_order") {
      if (t.ok && isVerifiedOrderView(t.result)) ledger.recordPlaceSuccess(t.result);
      else if (t.result?.error?.code === "MUTATION_OUTCOME_UNKNOWN") ledger.recordPlaceUncertain(t.result.error.code, t.result.error.message);
      else ledger.recordPlaceFailure(t.result?.error?.code ?? "ERROR", t.result?.error?.message ?? "Could not place order");
    } else if (t.name === "track_order") {
      if (t.ok && isVerifiedOrderView(t.result)) ledger.recordTrackSuccess(t.result, reqId);
      else ledger.recordTrackFailure(t.result?.error?.code ?? "ERROR", t.result?.error?.message ?? "Could not track order", reqId);
    } else if (t.name === "cancel_order") {
      if (t.ok && isVerifiedOrderView(t.result)) ledger.recordCancelSuccess(t.result, reqId);
      else if (t.result?.error?.code === "MUTATION_OUTCOME_UNKNOWN") ledger.recordCancelUncertain(reqId, undefined, t.result.error.code);
      else ledger.recordCancelFailure(t.result?.error?.code ?? "ERROR", t.result?.error?.message ?? "Could not cancel order", reqId);
    }
  }
  return ledger.snapshot();
}

/**
 * Normalizes typographic apostrophes inside contractions/possessives to ASCII `'` while
 * stripping ONLY balanced quotation spans (never intra-word apostrophes like `don’t`).
 */
export function normalizeIntentText(raw: string): { normalized: string; unquoted: string } {
  // Normalize intra-word curly/modifier apostrophes first so `don’t`, `didn’t`, `can’t`, `it’s` stay intact.
  const normalized = raw
    .trim()
    .replace(/(?<=[\p{L}\p{N}])[’‘ʼ`′](?=[\p{L}\p{N}])/gu, "'")
    .replace(/(?<=[\p{L}])s[’‘ʼ](?![\p{L}\p{N}])/gu, "s'");
  // Strip balanced double quotes and whitespace/punctuation-bounded single-quoted spans only.
  const unquoted = normalized
    .replace(/"[^"\n]{1,220}"/g, " ")
    .replace(/“[^“”\n]{1,220}”/g, " ")
    .replace(/(?<![\p{L}\p{N}])['‘][^'‘’\n]{1,220}['’](?![\p{L}\p{N}])/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return { normalized, unquoted };
}

const NON_ORDER_SUBJECT_RE =
  /\b(?:cart|basket|bag|menu|address(?:es)?|profile|diet|rewards?|points?|coupons?|vouchers?|invites?|invitations?|restaurants?|places?|settings?|account|group\s+(?:link|cart|session))\b/i;

const PRONOUN_STATUS_RE =
  /\b(?:did\s+(?:it|that)\s+(?:go\s+through|get\s+placed|succeed|work|place)|was\s+(?:it|that)\s+(?:placed|confirmed|accepted|submitted|cancell?ed)|is\s+(?:it|that)\s+(?:placed|confirmed|accepted|ordered|on\s+(?:its|the)\s+way|out\s+for\s+delivery|delivered|cancell?ed)|has\s+(?:it|that)\s+been\s+(?:placed|confirmed|accepted|prepared|dispatched|delivered|cancell?ed)|what\s+happened\s+(?:to|with)\s+(?:it|that))\b/i;

const FOOD_OR_UNIT_AFTER_NUM_RE =
  /^\s*(?:x\b|×|plates?|bowls?|pieces?|pcs?|items?|dishes?|meals?|dosas?|idlis?|biryanis?|curries?|rolls?|rotis?|naans?|parathas?|samosas?|chaats?|minutes?|mins?|hours?|hrs?|rupees?|rs\b|inr\b|more\b|extra\b)/i;

const NON_ID_AFTER_ORDER_WORDS = new Set([
  "id", "number", "num", "no", "ref", "reference", "from", "to", "for", "at", "in", "on", "of", "with", "by", "as",
  "is", "was", "are", "were", "has", "have", "had", "be", "been", "being", "will", "would",
  "can", "could", "should", "may", "might", "do", "does", "did", "not", "no", "never",
  "status", "history", "details", "summary", "preview", "tracking", "update", "eta", "total",
  "price", "items", "item", "food", "meal", "please", "now", "immediately", "asap", "kindly",
  "thanks", "yet", "still", "again", "today", "yesterday", "tomorrow", "soon", "later",
  "wait", "actually", "sorry", "oops", "keep", "leave", "don't", "dont",
  "tonight", "instead", "alone", "active", "open", "placed", "confirmed", "accepted", "preparing",
  "delivered", "cancelled", "canceled", "cancellable", "cancelable", "eligible", "policy",
  "process", "steps", "that", "this", "it", "my", "the", "a", "an", "and", "or", "but", "if",
  "unless", "when", "where", "while", "because", "since", "before", "after", "just", "right",
  "only", "already", "went", "go", "going", "got", "get", "here", "there", "please",
]);

function extractInvalidOrderRefs(unquoted: string): string[] {
  const refs = new Set<string>();
  // 1. Explicit ID/number/no./ref./# label after "order" requiring a real word boundary + separator
  // (whitespace, period, or punctuation) so natural words like "order now" NEVER split into "no"+"w" (T14).
  const labeledRe =
    /\border\s+(?:(id|number|num|no|ref|reference)(\.\s*[:=#-]?\s*|\s*[:=#-]\s*|\s+)|(#\s*))([a-z0-9][a-z0-9_-]{0,40})\b/gi;
  for (const m of unquoted.matchAll(labeledRe)) {
    const labelWord = (m[1] ?? "").toLowerCase();
    const sep = m[2] ?? m[3] ?? "";
    const tok = m[4];
    const lower = tok.toLowerCase();
    UUID_RE.lastIndex = 0;
    if (UUID_RE.test(lower)) {
      UUID_RE.lastIndex = 0;
      continue;
    }
    UUID_RE.lastIndex = 0;
    if (NON_ID_AFTER_ORDER_WORDS.has(lower)) continue;
    // Plain unpunctuated "order no <word>" without digits/hex-hyphen is English prose ("order no longer"), not an ID.
    const hasPunctSep = /[.=#:-]/.test(sep);
    if (labelWord === "no" && !hasPunctSep && !/\d/.test(tok) && !/^[0-9a-f]{4,}-[0-9a-f-]{2,}$/i.test(tok)) {
      continue;
    }
    refs.add(tok);
  }
  // 1b. Punctuated direct label ("order: 12345", "order=12345")
  const punctRe = /\border\s*[:=#]\s*([a-z0-9][a-z0-9_-]{0,40})\b/gi;
  for (const m of unquoted.matchAll(punctRe)) {
    const tok = m[1];
    const lower = tok.toLowerCase();
    UUID_RE.lastIndex = 0;
    if (!UUID_RE.test(lower) && !NON_ID_AFTER_ORDER_WORDS.has(lower)) {
      refs.add(tok);
    }
    UUID_RE.lastIndex = 0;
  }
  // 2. Reference-contextual "cancel/track/check/keep/leave/or/meant/my/the order <code-or-token>" (covers T05 "or order 12345")
  const contextRe =
    /\b(cancell?(?:ing)?|track(?:ing)?|check(?:ing)?|keep|leave|show|find|status\s+(?:of|for)|about|for|or|meant|mean|my|the|this|that)\s+order\s+#?([a-z0-9][a-z0-9_-]{0,40})\b/gi;
  for (const m of unquoted.matchAll(contextRe)) {
    const verbOrDet = m[1].toLowerCase();
    const tok = m[2];
    const lower = tok.toLowerCase();
    const after = unquoted.slice((m.index ?? 0) + m[0].length);
    UUID_RE.lastIndex = 0;
    if (UUID_RE.test(lower)) {
      UUID_RE.lastIndex = 0;
      continue;
    }
    UUID_RE.lastIndex = 0;
    if (NON_ID_AFTER_ORDER_WORDS.has(lower)) continue;
    if (FOOD_OR_UNIT_AFTER_NUM_RE.test(after)) continue;
    const isDirectActionTarget = /^(?:cancell?|track|check|or|meant|mean)/i.test(verbOrDet);
    if (/\d/.test(tok) || /^[0-9a-f]{4,}-[0-9a-f-]{2,}$/i.test(tok) || isDirectActionTarget) {
      refs.add(tok);
    }
  }
  return [...refs];
}

function extractCancelTemporalQualifier(clause: string): CancelTemporalQualifier | null {
  if (/\byesterday(?:'s)?\b/i.test(clause)) {
    return { kind: "yesterday", raw: "yesterday" };
  }
  const pastMatch =
    /\b(?:last\s+(?:night|week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|(?:\d+|two|three|four|five|six|seven)\s+days?\s+ago|earlier\s+this\s+week|this\s+morning|on\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|from\s+(?:\d{4}-\d{2}-\d{2}|\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}))\b/i.exec(
      clause,
    );
  if (pastMatch) {
    return { kind: "past_date_or_period", raw: pastMatch[0] };
  }
  return null;
}

const ORDER_LABEL_SRC = "(?:(?:id\\.?|number|num\\.?|no\\.?|ref(?:erence)?\\.?)\\s*[:=#-]?\\s*|#\\s*)";

// When the customer asks about acceptance, a coupon or invitation ID must not
// become a tracking target (or a pronoun antecedent) just because it is a UUID.
const NON_ORDER_REFERENCE = new RegExp(
  "(\\b(?:coupon|voucher|invite|invitation)\\b\\s*[:=]?\\s*(?:" + ORDER_LABEL_SRC + ")?)" + UUID_RE.source, "gi",
);
function orderRequestText(raw: string): string {
  const { unquoted } = normalizeIntentText(raw);
  return /\baccept(?:ed)?\b/i.test(unquoted) ? unquoted.replace(NON_ORDER_REFERENCE, "$1[reference]") : unquoted;
}

// Bind both passive and active acceptance questions to an explicit order reference.
const LABELED_ID = "(?:" + ORDER_LABEL_SRC + ")?" + UUID_RE.source;
const ACCEPTANCE_QUESTION = new RegExp(
  "\\border\\b\\s*[:=]?\\s*" + LABELED_ID +
    "\\s+(?:(?:is|was|has|been|already|now|yet|not|cancell?ed|or)\\s+){0,6}accepted\\b" +
  "|\\b(?:did|has|have)\\s+(?:(?:the\\s+)?(?:restaurant|kitchen|store)|they)\\s+(?:already\\s+)?accept(?:ed)?\\s+" +
    "(?:(?:my|the|this|that)\\s+)?(?:order\\b\\s*[:=]?\\s*)?" + LABELED_ID,
  "i",
);

/** Detects explicit customer questions about order status, tracking, or whether an order went through. */
export function asksOrderStatus(userText: string): boolean {
  const t = orderRequestText(userText);
  if (!t) return false;
  if (
    extractOrderUuids(t).length > 0 &&
    (ACCEPTANCE_QUESTION.test(t) ||
      /\b(?:track|status|where|check|confirmed|placed|delivered|preparing|out\s+for\s+delivery|go\s+through|latest|update|show)\b/i.test(t))
  ) {
    return true;
  }
  const nonOrderSubject =
    extractOrderUuids(t).length === 0 && !/\border(?:s|'s)?\b/i.test(t) && NON_ORDER_SUBJECT_RE.test(t);
  if (nonOrderSubject) return false;
  if (PRONOUN_STATUS_RE.test(t)) return true;
  if (/\b(?:has\s+the\s+restaurant\s+accepted|did\s+the\s+restaurant\s+accept)\s+(?:my|the)\s+order\b/i.test(t)) return true;
  return (
    /\b(?:where(?:'s|\s+is|\s+are)\s+(?:my|the)\s+(?:orders?|food|delivery|meal)|how\s+far\s+away\s+is\s+(?:my|the)\s+(?:order|food)|when\s+will\s+(?:my|the)\s+(?:orders?|food|delivery|meal)\s+(?:arrive|get\s+here|be\s+(?:here|delivered))|how\s+long\s+(?:until|till|before)\s+(?:my|the)\s+(?:orders?|food|delivery|meal)\s+(?:arrives?|gets?\s+here)|what(?:'s|\s+is)\s+(?:the\s+)?(?:latest|status|update|eta)\s+(?:on|of|for)\s+(?:my|the)\s+(?:orders?|delivery)|(?:my\s+|the\s+|latest\s+|current\s+)?order(?:'s)?\s+(?:status|update|tracking|eta)|status\s+(?:of|on|for)\s+(?:my\s+|the\s+)?orders?|any\s+update\s+on\s+(?:my|the)\s+(?:orders?|delivery)|track\s+(?:my|the|this|that)\s+(?:orders?|delivery|food|meal)|track\s+order\b|check\s+(?:on\s+)?(?:my|the|both)\s+orders?)\b/i.test(t) ||
    /\b(?:did\s+(?:my|the|that)\s+(?:second\s+|new\s+|another\s+|recent\s+|latest\s+)?order\s+(?:go\s+through|get\s+placed|succeed)|did\s+you\s+place\s+(?:my|the|a|another)\s+(?:second\s+|new\s+)?order|is\s+(?:my|the)\s+(?:order|food)\s+(?:confirmed|accepted|placed|ready|preparing|delivered|cancell?ed|here|on\s+(?:its|the)\s+way|out\s+for\s+delivery)|was\s+(?:my|the)\s+order\s+(?:placed|confirmed|accepted|cancell?ed|delivered)|has\s+(?:my|the)\s+(?:order|food)\s+(?:arrived|been\s+(?:placed|confirmed|accepted|prepared|dispatched|delivered|cancell?ed)))\b/i.test(t)
  );
}

/** Detects questions specifically asking whether the assistant just placed a new / second / another order. */
export function asksAboutNewOrSecondOrder(userText: string): boolean {
  const { unquoted } = normalizeIntentText(userText);
  return /\b(?:did\s+you\s+place\s+(?:my|the|a|another)\s+(?:second|new|next|other|additional)?\s*order|second\s+order|another\s+order|new\s+order\s+(?:placed|go\s+through))\b/i.test(unquoted);
}

/**
 * Server-side positive complete-turn customer intent and target analyzer derived strictly from
 * the authenticated current user message.
 *
 * Positive authorization invariant (P1-01 Pass 4):
 * - Separates read targets from write targets per clause while carrying pronoun antecedents ("it")
 *   from prior clauses so "Track order A. Cancel it." binds to A and never falls back to B (T08).
 * - Resolves explicit corrections ("Sorry, I meant order B") by superseding the prior target A (T07).
 * - Validates the full cancel clause positively: any unresolved trailing modifier, deferral,
 *   future-approval gate, reversal, alternative target ("A or 12345"), or unrecognized accompanying
 *   clause fails closed without relying on an expanding phrase blacklist (T01–T05).
 * - Explicitly distinguishes omitted/unqualified targets (`cancelTargetMode === "unqualified"`) from
 *   explicit, date-qualified, invalid, alternative, pronoun-unresolved, and unresolved targets (T05–T08, T14).
 */
export function analyzeOrderIntent(userText: string): CustomerOrderIntent {
  const t = orderRequestText(userText);
  const allUnquotedUuids = extractOrderUuids(t);
  const excludedSet = new Set<string>();
  const explicitSet = new Set<string>();
  const trackExplicitSet = new Set<string>();
  const cancelExplicitSet = new Set<string>();
  const cancelInvalidSet = new Set<string>();
  const trackInvalidSet = new Set<string>();

  // Split into ordered clauses without breaking label abbreviations ("no.=99", "ref. 42", "id. 12").
  // Also split compound sentences on target-followed action verbs ("Track A and cancel B") and
  // comma- or space-introduced corrections/reversals/holds ("Cancel my order, please wait", "Cancel order A, sorry, I meant order B").
  const actionClauses = t
    .split(/(?<!\b(?:no|ref|num|id))\.|[!?;—\n]+/i)
    .flatMap((part) =>
      part.split(
        /(?<=\b(?:orders?|it|that|this|[0-9a-f]{12}|\d{2,}))(?:\s*,\s*|\s+(?:and|but)\s+)(?=(?:(?:please|kindly)\s+)?(?:(?:do\s+not|don't|dont|never)\s+)?(?:cancell?|track|check)\b)/i,
      ),
    )
    .flatMap((part) =>
      part.split(
        /(?<=\b(?:orders?|it|that|this|[0-9a-f]{12}|\d{2,}))(?:\s*,\s*(?=(?:(?:sorry|actually|oops|wait|no|nope|nah|my\s+bad|hold\s+on|hang\s+on|pause|instead|one\s+(?:sec(?:ond)?|moment)|just\s+a\s+(?:sec(?:ond)?|moment)|give\s+me\s+a)\b|(?:please|kindly)\s+(?:wait|hold\s+on|hang\s+on|don't|do\s+not|dont|stop|pause)\b|(?:i\s+)?(?:meant|mean|make\s+that|still\s+want|changed\s+my\s+mind)\b))|\s+(?=(?:sorry|actually|oops|my\s+bad)\b|(?:i\s+)?(?:meant|mean)\s+(?:order|to\s+(?:track|check|keep|leave|show))\b))/i,
      ),
    )
    .map((c) => c.trim())
    .filter(Boolean);

  let cancelTemporalQualifier: CancelTemporalQualifier | null = null;
  let hasUnresolvedCancelQualifier = false;
  let anyCancelClause = false;
  let anyAnchoredAffirmativeCancel = false;
  let anyDeferredCancel = false;
  let anyGlobalProhibition = false;
  let anyTargetedProhibition = false;
  let anyInformationalCancel = false;
  let anyQuestionOrConditionalCancel = false;
  let anyRetraction = false;
  let anyUnqualifiedKeep = false;
  let anyKeepClause = false;
  let anyAlternativeTarget = false;
  let anyUnresolvedTurnModifier = false;
  let anyPronounUnresolved = false;
  let anyPronounTrack = false;
  let sawUnqualifiedCancelTarget = false;
  let allCancelCartOnly = true;
  // Governing-instruction context (P1-01 pass 6): every actionable clause records its action kind, polarity and
  // referenced targets so a later target-only correction binds to the instruction it actually corrects (V05, V06).
  type GoverningAction = "none" | "cancel_affirmative" | "track" | "prohibit_cancel" | "keep" | "ambiguous";
  let governingAction = "none" as GoverningAction;
  let governingTargets: string[] = [];
  let lastClauseOrderIds: string[] = [];

  const UUID_SINGLE_SRC = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

  // Positive cancel-clause directive grammar: parses start-to-end so ANY unrecognized trailing modifier,
  // reversal, future-approval gate, or alternative fails closed without relying on phrase blacklists.
  const positiveCancelHeadRe = new RegExp(
    "^(?:(?:please|kindly|hey\\s+genie|genie|ok(?:ay)?|yes|hi|hello)\\s*,?\\s*)*" +
      "(?:(?:go\\s+ahead\\s+and|check\\s+and|track\\s+and|please|kindly)\\s+)*" +
      "(?:(?:i\\s+(?:want|would\\s+like|'d\\s+like|need)\\s+to|(?:can|could|would)\\s+you\\s+(?:please\\s+)?)\\s*)?" +
      "cancell?\\s+" +
      `(?:` +
      `(?:(?:my|the|this|that)\\s+)?(?:order\\s+)?(?:${ORDER_LABEL_SRC})?(?<uuid>${UUID_SINGLE_SRC})` +
      `|(?<pronoun>it|that(?:\\s+one)?|this(?:\\s+one)?)\\b` +
      `|(?:my|the|this|that)\\s+(?:(?:most\\s+recent|latest|newest|just[- ]placed|brand\\s+new|new|second|recent)\\s+)?(?<nounOrder>order)\\b` +
      `)` +
      `(?<tail>.*)$`,
    "i",
  );

  // Positive tail consumer for cancel clauses: only immediacy/politeness, explicit temporal qualifiers,
  // recent-attempt phrases, or explicit exclusions are accepted after the target.
  const allowedTailTokenRe = new RegExp(
    "^\\s*(?:,\\s*)?(?:" +
      "(?:right\\s+now|now|immediately|asap|please|kindly|thanks|thank\\s+you|for\\s+me)\\b" +
      "|(?:from\\s+)?yesterday(?:'s)?\\b" +
      "|from\\s+(?:just\\s+now|a\\s+(?:moment|second|minute)\\s+ago|moments?\\s+ago|seconds?\\s+ago)\\b" +
      "|(?:from\\s+)?(?:last\\s+(?:night|week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|(?:\\d+|two|three|four|five|six|seven)\\s+days?\\s+ago|earlier\\s+this\\s+week|this\\s+morning|on\\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday))\\b" +
      "|from\\s+(?:\\d{4}-\\d{2}-\\d{2}|\\d{1,2}[/-]\\d{1,2}(?:[/-]\\d{2,4})?|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\s+\\d{1,2})\\b" +
      `|(?:not|except|excluding|skip|keep|leave)\\s+(?:(?:my|the|this|that)\\s+)?(?:(?:previous|earlier|older|old|first|prior|last|existing|other)\\s+(?:one|order|purchase)|(?:order\\s+)?(?:${ORDER_LABEL_SRC})?${UUID_SINGLE_SRC})(?:\\s+(?:active|alone|as\\s+is|open|going|in\\s+place))?\\b` +
      ")",
    "i",
  );

  const hasOnlyAllowedCancelTail = (rawTail: string): boolean => {
    let rem = rawTail.replace(/[.!?]+$/g, "").trim();
    while (rem.length > 0) {
      const m = allowedTailTokenRe.exec(rem);
      if (!m || m[0].length === 0) return false;
      rem = rem.slice(m[0].length).trim();
    }
    return true;
  };

  // Limiting / replacement modifiers bound to a read or keep action (V01–V03, V07, V08). Evaluated over the whole
  // clause after order references are consumed, so the modifier's position ("only track it" vs "track it only") and the
  // length or spelling of an equivalent ID label ("#B", "# B", "ID: B", "ref. B", "number B") cannot change authority.
  // "just" used as a recency adverb ("the order I just placed") is not a limiting modifier.
  const limitingActionModifierRe =
    /\b(?:only|instead|exclusively|rather|just(?!\s+(?:now|placed|made|ordered|submitted|tried|got|received)\b))\b/i;
  const orderReferenceSpanRe = new RegExp(
    `(?:(?:my|the|this|that)\\s+)?(?:order\\s+)?(?:${ORDER_LABEL_SRC})?${UUID_SINGLE_SRC}`,
    "gi",
  );
  const readOrKeepVerbRe = /\b(?:keep|leave|show|view|look\s+up)\b/i;

  // Explicitly excluded UUID spans ("keep order B", "leave order B", "do not cancel order B"). Removing ONLY these spans
  // lets holds, refusals and conditions elsewhere in the same clause be evaluated independently (V04, V09).
  const specificExcludedUuidSpanRe = new RegExp(
    `\\b(?:not|except|excluding|skip|keep|leave|don't\\s+(?:cancell?|touch)|do\\s+not\\s+(?:cancell?|touch))\\s+(?:(?:my|the|this|that)\\s+)?(?:order\\s+)?(?:${ORDER_LABEL_SRC})?${UUID_SINGLE_SRC}(?:\\s+(?:active|alone|as\\s+is|open|going|in\\s+place))?\\b`,
    "gi",
  );

  // Correction clause ("Sorry, I meant order B" vs "Sorry, I meant to track order B" vs "Sorry, I meant to keep order B"):
  // Distinguish pure target-only replacement (U09, U10, T07) from action replacement (U03, U04) by validating BOTH sides of the reference.
  const targetCorrectionRe = new RegExp(
    "^(?:(?:sorry|actually|oops|wait|no|nope|nah|my\\s+bad|correction)\\s*,?\\s*)*(?:i\\s+)?(?:meant|mean|make\\s+that|switch\\s+to|change\\s+(?:it|that)\\s+to)\\s+(.+)$",
    "i",
  );

  const pureTargetReplacementRe = new RegExp(
    `^(?:(?:my|the|this|that)\\s+)?(?:order\\s+)?(?:${ORDER_LABEL_SRC})?(?<uuid>${UUID_SINGLE_SRC})(?:\\s*,?\\s*(?:please|kindly|thanks|thank\\s+you|instead))?$`,
    "i",
  );

  const pureInvalidTargetReplacementRe = new RegExp(
    `^(?:(?:my|the|this|that)\\s+)?order\\s+(?:${ORDER_LABEL_SRC})?(?<ref>[a-z0-9][a-z0-9_-]{0,40})(?:\\s*,?\\s*(?:please|kindly|thanks|thank\\s+you|instead))?$`,
    "i",
  );

  const correctionTrackActionRe =
    /^(?:to\s+)?(?:just\s+|only\s+)?(?:track(?:ing)?|check(?:\s+(?:on|the\s+status\s+of|status\s+of))?|show(?:\s+(?:me|the\s+status\s+of))?|view(?:\s+the\s+status\s+of)?|get\s+(?:an?\s+)?(?:update|status)\s+(?:on|of|for))\b/i;

  const correctionKeepActionRe =
    /^(?:to\s+)?(?:just\s+|only\s+)?(?:keep|leave)\b/i;

  const pureExclusionSubclauseRe = new RegExp(
    `^(?:not|except|excluding|skip|keep|leave|don't\\s+(?:cancell?|touch)|do\\s+not\\s+(?:cancell?|touch))\\s+(?:(?:my|the|this|that)\\s+)?(?:order\\s+)?(?:${ORDER_LABEL_SRC})?${UUID_SINGLE_SRC}(?:\\s+(?:active|alone|as\\s+is|open|going|in\\s+place))?$`,
    "i",
  );

  const pureTrackSubclauseRe = new RegExp(
    `^(?:(?:please|kindly)\\s+)?(?:track|check(?:\\s+on)?)\\s+(?:(?:my|the|this|that)\\s+)?(?:order\\s+)?(?:${ORDER_LABEL_SRC})?${UUID_SINGLE_SRC}(?:\\s*,?\\s*(?:please|kindly))?$`,
    "i",
  );

  const alternativeTargetRe = new RegExp(
    `\\b(?:or|/)\\s+(?:order\\b|my\\s+other\\b|the\\s+other\\b|another\\b|${UUID_SINGLE_SRC}|#?[a-z0-9]*\\d[a-z0-9_-]*)`,
    "i",
  );

  const purePoliteFillerRe =
    /^(?:hi|hello|hey|hey\s+genie|genie|please|kindly|thanks|thank\s+you|ok(?:ay)?|yes|sure|alright|all\s+right)$/i;

  const directProhibitionRe =
    /\b(?:do\s+not|don't|dont|never|stop|avoid|no\s+need\s+to|without|not\s+to|rather\s+not|better\s+not|please\s+don't|please\s+do\s+not)\s+(?:(?:actually|really|ever|please|just|yet|accidentally|mistakenly|automatically)\s+)*(?:try\s+to\s+|want\s+to\s+|go\s+ahead\s+and\s+)?cancell?(?:ing)?\b/i;

  const indirectProhibitionRe =
    /\b(?:i\s+)?(?:do\s+not|don't|dont|did\s+not|didn't|would\s+not|wouldn't|will\s+not|won't|cannot|can't|couldn't)\s+(?:(?:actually|really|ever)\s+)*(?:want|wish|mean|intend|need|plan|like|ask(?:ing)?)\s+(?:you\s+)?to\s+cancell?\b|\b(?:no\s+longer|not)\s+(?:want(?:ing)?|need(?:ing)?|looking|asking|trying)\s+to\s+cancell?\b|\b(?:no\s+cancell?ation|don't\s+want\s+(?:a\s+)?cancell?ation|do\s+not\s+want\s+(?:a\s+)?cancell?ation)\b/i;

  // Deferrals, holds, scheduling, and future-approval gates (S03, S04, T03, U02 & unseen variants)
  const deferredCancelRe =
    /\b(?:only\s+(?:when|after|if)|(?:when|once|after|until|till)\s+i\s+[a-z]+|wait\s+(?:until|till|for\s+me\s+to)|(?:(?:please|kindly)\s+)?(?:wait|hold\s+on|hang\s+on|pause|stand\s+by|give\s+me\s+a\s+(?:sec(?:ond)?|min(?:ute)?|moment)|(?:one|just\s+a)\s+(?:sec(?:ond)?|moment))\b|before\s+you\s+cancell?|ask\s+(?:me\s+)?first|not\s+now|not\s+yet|not\s+right\s+now|later\b|in\s+(?:\d+|a\s+few|a\s+couple(?:\s+of)?|one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty|thirty|forty|fifty|sixty|half\s+an?)\s*(?:sec(?:ond)?s?|min(?:ute)?s?|hours?|hrs?)|after\s+(?:\d+|five|ten|fifteen|twenty|thirty)\s*(?:min(?:ute)?s?|hours?|hrs?)|at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)\b|tomorrow\b|schedule\s+(?:a\s+)?cancell?ation|delay\s+(?:the\s+)?cancell?ation)\b/i;

  const informationalRe =
    /\b(?:how\s+(?:do|can|could|would|should|to)\s+(?:i|we|one|you)?\s*cancell?|how\s+(?:does|do|is)\s+(?:order\s+)?cancell?ation\s+work|what(?:'s|\s+is|\s+are)\s+(?:the\s+)?(?:cancell?ation\s+(?:policy|window|rules?|process|steps)|steps\s+to\s+cancell?|way\s+to\s+cancell?)|what\s+happens\s+when\s+(?:you|i|we|someone)\s+cancell?|where\s+(?:do\s+i|can\s+i|to)\s+cancell?|when\s+can\s+(?:i|an?\s+order|orders?)\s+(?:be\s+)?cancell?|why\s+(?:can't|cannot|couldn't|won't|isn't|is\s+not)\b[^.!?\n]{0,35}\bcancell?)\b/i;

  const questionOrConditionalRe =
    /\b(?:can\s+i|could\s+i|am\s+i\s+able\s+to|is\s+it\s+possible\s+to|would\s+i\s+be\s+able\s+to|is\s+(?:my|the|this|that|order)\b[^.!?\n]{0,45}\bcancell?able|can\s+(?:it|this|that|my\s+order|the\s+order|order\b[^.!?\n]{0,45})\s+be\s+cancell?ed|what\s+(?:if|happens\s+if)\s+i\s+cancell?|should\s+i\s+cancell?|if\s+i\s+cancell?|whether\s+(?:i\s+can|it\s+can|to)\s+cancell?)\b|\b(?:if|unless|maybe|perhaps|might|possibly|only\s+if|in\s+case|thinking\s+(?:of|about)|wondering\s+(?:if|whether))\b/i;

  // Complete-turn retraction & trailing refusal recognition (S01 "Wait, don't.", S02 "Actually, keep it.", R04 "Actually, no, leave it alone.", "Hold on, leave it.")
  const retractionRe =
    /\b(?:actually\s*,?\s*(?:no|don't|do\s+not|dont|keep\s+(?:it|that)|leave\s+(?:it|that)|never\s*mind|stop)|wait\s*,?\s*(?:no|don't|do\s+not|dont|stop|keep\s+(?:it|that)|leave\s+(?:it|that)|never\s*mind)|hold\s+on\s*,?\s*(?:no|don't|do\s+not|dont|stop|keep\s+(?:it|that)|leave\s+(?:it|that))|hang\s+on\s*,?\s*(?:no|don't|do\s+not|dont|keep\s+(?:it|that)|leave\s+(?:it|that))|no\s*,?\s*(?:actually|wait|please\s+don't|don't|do\s+not|dont|keep\s+(?:it|that)|leave\s+(?:it|that)|i\s+still\s+want|i\s+want\s+(?:it|to\s+keep))|i\s+still\s+want\s+(?:it|that|my\s+order|the\s+order)|never\s*mind|nevermind|scratch\s+that|forget\s+(?:it|that|about\s+it)|disregard\s+(?:that|this)|ignore\s+(?:that|this)|just\s+kidding|\bjk\b|changed\s+my\s+mind|on\s+second\s+thought|hold\s+off|belay\s+that|please\s+(?:don't|do\s+not|dont)(?!\s+(?:(?:actually|really|ever|just|yet|accidentally|mistakenly|automatically)\s+)*(?:try\s+to\s+|want\s+to\s+|go\s+ahead\s+and\s+)?cancell?)\b|don't\s+(?:do\s+it|do\s+that|bother|proceed)|do\s+not\s+(?:do\s+it|do\s+that|proceed)|(?:leave|keep)\s+(?:it|that)\b(?:\s+(?:alone|as\s+is|active|going|open|in\s+place))?)\b/i;

  const standaloneRefusalClauseRe =
    /^(?:(?:wait|hold\s+on|hang\s+on|actually|no|sorry|oops|please|kindly)\s*,?\s*)*(?:don't|do\s+not|dont|stop|no|never\s*mind|not\s+now|keep\s+(?:it|that|my\s+order|the\s+order)|leave\s+(?:it|that|my\s+order|the\s+order))$/i;

  const nonCancelUnrecognizedClauses: string[] = [];

  for (const clause of actionClauses) {
    const clOccs = extractOrderUuidOccurrences(clause);
    const clInvalid = extractInvalidOrderRefs(clause);
    // In "accepted or cancelled?" both words describe states of the named order.
    // An actual cancel verb, condition or prohibition still goes through the cancellation rules.
    const acceptanceQuery = clOccs.length > 0 && ACCEPTANCE_QUESTION.test(clause);
    const comparesCancellation = acceptanceQuery && /\bcancell?ed\b/i.test(clause);
    const clMentionsCancel = /\bcancell?(?:ing|ation|able)?\b/i.test(clause) ||
      (!acceptanceQuery && /\bcancell?ed\b/i.test(clause));
    const trackingDirective =
      /\b(?:track(?:ing)?|status|where(?:'s|\s+is|\s+are)|check(?:\s+on)?|show\s+(?:my|the)\s+order|update\s+on)\b/i.test(clause);
    const clIsTrack = acceptanceQuery || trackingDirective;

    // Keep P1-01's cancellation gate independent of the expanded read grammar.
    // A new "did ... accept?" or "accepted or cancelled?" lookup must not turn
    // a previously ambiguous mixed request into permission to cancel an order.
    if (comparesCancellation || (acceptanceQuery && !trackingDirective && !/\baccepted\b/i.test(clause))) {
      anyUnresolvedTurnModifier = true;
    }

    // Ordered per-occurrence role resolution BEFORE deduplication (U05: "Cancel order A, keep order A.")
    const clReqUuids: string[] = [];
    const clExclUuids: string[] = [];
    let prevOccEnd = 0;
    for (const occ of clOccs) {
      const windowStart = Math.max(prevOccEnd, occ.index - 56);
      const prefix = clause.slice(windowStart, occ.index);
      const isExcluded =
        /\b(?:not|except|excluding|skip|keep|leave|don't\s+(?:cancell?|touch)|do\s+not\s+(?:cancell?|touch))(?:\s+(?:my|the|this|that))?(?:\s+order)?(?:\s*(?:(?:id\.?|number|num\.?|no\.?|ref(?:erence)?\.?)\s*[:=#-]?|#))?$/i.test(
          prefix.trim(),
        );
      if (isExcluded) {
        clExclUuids.push(occ.id);
        excludedSet.add(occ.id);
      } else {
        clReqUuids.push(occ.id);
        explicitSet.add(occ.id);
      }
      prevOccEnd = occ.end;
    }

    // Correction clause ("Sorry, I meant order B" vs "Sorry, I meant to track order B" vs "Sorry, I meant to keep order B"):
    // Only a pure target-only replacement inherits an active cancellation (U09, U10, T07).
    // Any action replacement (e.g. "to track B", "to check the status of B", "to keep B") revokes cancellation (U03, U04).
    // Pass 6: the governing instruction is resolved BEFORE any target set changes (V05, V06):
    //   affirmative cancel -> target transfer; read -> read correction only; prohibition/keep -> protective polarity kept.
    const corrMatch = !clMentionsCancel ? targetCorrectionRe.exec(clause.trim()) : null;
    const corrBody = corrMatch?.[1].replace(/[.!?]+$/g, "").trim() ?? "";
    const pureTarget = corrBody ? pureTargetReplacementRe.exec(corrBody) : null;
    const pureInvalid = corrBody && !pureTarget ? pureInvalidTargetReplacementRe.exec(corrBody) : null;
    const explicitTrackCorrection = !!corrBody && correctionTrackActionRe.test(corrBody);
    // A customer can correct a tracking request even without mentioning cancellation.
    const correctsRead = governingAction === "track" && (!!pureTarget || !!pureInvalid || explicitTrackCorrection);
    if (corrMatch && (anyCancelClause || correctsRead)) {
      if (alternativeTargetRe.test(corrBody)) {
        anyAlternativeTarget = true;
        for (const prev of cancelExplicitSet) excludedSet.add(prev);
        cancelExplicitSet.clear();
        sawUnqualifiedCancelTarget = false;
        governingAction = "ambiguous";
        governingTargets = [];
      } else {
        // Both "I meant C" and "I meant to track C" replace the governing read.
        // Retain earlier independent reads and remove a superseded ID even on an invalid replacement.
        if (correctsRead && (clReqUuids.length > 0 || clInvalid.length > 0)) {
          for (const prev of governingTargets) trackExplicitSet.delete(prev);
        }
        if (pureTarget?.groups?.uuid && clInvalid.length === 0) {
          const replacementId = pureTarget.groups.uuid.toLowerCase();
          if (governingAction === "cancel_affirmative" && !anyRetraction) {
            // Target-only correction of an affirmative cancellation: supersede the prior target(s) and bind the
            // replacement, subject to every downstream check (U09, U10, T07, V11).
            for (const prev of cancelExplicitSet) excludedSet.add(prev);
            cancelExplicitSet.clear();
            sawUnqualifiedCancelTarget = false;
            cancelExplicitSet.add(replacementId);
            governingAction = "cancel_affirmative";
            governingTargets = [replacementId];
          } else if (governingAction === "track") {
            // Target-only correction of an intervening read (V05): correct only the read so the superseded target is
            // never looked up, and grant NO cancellation authority to the replacement. Any earlier, independently
            // authorized cancellation remains bound to its own target and can never be redirected to the replacement.
            trackExplicitSet.add(replacementId);
            governingAction = "track";
            governingTargets = [replacementId];
          } else if (governingAction === "prohibit_cancel" || governingAction === "keep") {
            // Target-only correction of a prohibition or keep instruction (V06): preserve the negative/protective
            // meaning for the replacement (excluded from any write) and grant NO new read authority.
            excludedSet.add(replacementId);
            governingTargets = [replacementId];
          } else {
            // Held, retracted or unresolved antecedent: fail closed and withhold any write.
            anyUnresolvedTurnModifier = true;
            for (const prev of cancelExplicitSet) excludedSet.add(prev);
            cancelExplicitSet.clear();
            sawUnqualifiedCancelTarget = false;
            governingAction = "ambiguous";
            governingTargets = [];
          }
        } else if (pureInvalid && clInvalid.length > 0 && clReqUuids.length === 0) {
          if (governingAction === "cancel_affirmative" && !anyRetraction) {
            for (const prev of cancelExplicitSet) excludedSet.add(prev);
            cancelExplicitSet.clear();
            sawUnqualifiedCancelTarget = false;
            for (const ref of clInvalid) cancelInvalidSet.add(ref);
            governingTargets = [];
          } else if (governingAction === "track") {
            for (const ref of clInvalid) trackInvalidSet.add(ref);
            governingTargets = [];
          } else {
            anyUnresolvedTurnModifier = true;
            for (const prev of cancelExplicitSet) excludedSet.add(prev);
            cancelExplicitSet.clear();
            sawUnqualifiedCancelTarget = false;
            governingAction = "ambiguous";
            governingTargets = [];
          }
        } else if (explicitTrackCorrection) {
          // Revoke a previous cancellation without vetoing a later independent request.
          if (anyCancelClause) anyRetraction = true;
          for (const prev of cancelExplicitSet) excludedSet.add(prev);
          cancelExplicitSet.clear();
          sawUnqualifiedCancelTarget = false;
          const newReadTargets: string[] = [];
          for (const id of clReqUuids) {
            trackExplicitSet.add(id);
            newReadTargets.push(id);
          }
          for (const ref of clInvalid) trackInvalidSet.add(ref);
          if (clReqUuids.length === 0 && /\b(?:it|that|this|my\s+order|the\s+order)\b/i.test(corrBody)) {
            if (lastClauseOrderIds.length === 1) {
              trackExplicitSet.add(lastClauseOrderIds[0]);
              newReadTargets.push(lastClauseOrderIds[0]);
            } else anyPronounTrack = true;
          }
          governingAction = "track";
          governingTargets = newReadTargets;
        } else if (correctionKeepActionRe.test(corrBody)) {
          // Action replacement -> keep/preserve ONLY; revokes cancellation and grants NO new read authority.
          anyRetraction = true;
          anyKeepClause = true;
          for (const prev of cancelExplicitSet) excludedSet.add(prev);
          cancelExplicitSet.clear();
          sawUnqualifiedCancelTarget = false;
          for (const id of clReqUuids) excludedSet.add(id);
          governingAction = "keep";
          governingTargets = [...clReqUuids];
        } else {
          // Unrecognized or incomplete action/target correction: fail closed and revoke cancellation.
          anyRetraction = true;
          anyUnresolvedTurnModifier = true;
          for (const prev of cancelExplicitSet) excludedSet.add(prev);
          cancelExplicitSet.clear();
          sawUnqualifiedCancelTarget = false;
          governingAction = "ambiguous";
          governingTargets = [];
        }
      }
      if (clReqUuids.length > 0) lastClauseOrderIds = [...clReqUuids];
      continue;
    }

    const resolvedReadTargets: string[] = [];
    if (clIsTrack) {
      for (const id of clReqUuids) {
        trackExplicitSet.add(id);
        resolvedReadTargets.push(id);
      }
      for (const ref of clInvalid) trackInvalidSet.add(ref);
      if (
        clReqUuids.length === 0 &&
        /\b(?:track|check(?:\s+on)?|show)\s+(?:(?:only|just)\s+)?(?:it|that|this)\b/i.test(clause)
      ) {
        if (lastClauseOrderIds.length === 1) {
          trackExplicitSet.add(lastClauseOrderIds[0]);
          resolvedReadTargets.push(lastClauseOrderIds[0]);
        } else anyPronounTrack = true;
      }
    }

    // Clause-level reversal to another action: a reversal opener ("No, just track it." — U01) or a limiting /
    // replacement modifier bound to a read or keep action in ANY position, independent of reference length (V01–V03).
    // An unmodified read ("Cancel A. Track B." — V10, T15) stays an independent operation.
    const hasSpecificExcludedUuid = clExclUuids.length > 0;
    const clauseWithoutRefs = clause.replace(orderReferenceSpanRe, " ");
    const limitsOrReplacesAction =
      (clIsTrack || readOrKeepVerbRe.test(clauseWithoutRefs)) && limitingActionModifierRe.test(clauseWithoutRefs);
    const isReversalToOtherAction =
      !clMentionsCancel &&
      anyCancelClause &&
      (/^(?:no|nope|nah|actually|wait|hold\s+on|hang\s+on|never\s*mind|nevermind|sorry|oops|instead)\b/i.test(clause.trim()) ||
        limitsOrReplacesAction);

    if (isReversalToOtherAction) {
      anyRetraction = true;
      for (const prev of cancelExplicitSet) excludedSet.add(prev);
      cancelExplicitSet.clear();
      sawUnqualifiedCancelTarget = false;
      governingAction = clIsTrack ? "track" : "ambiguous";
      governingTargets = clIsTrack ? resolvedReadTargets : [];
    }

    let isClassifiedNonCancelClause =
      (clIsTrack && !isReversalToOtherAction) ||
      isReversalToOtherAction ||
      purePoliteFillerRe.test(clause.trim());

    if (hasSpecificExcludedUuid && !clMentionsCancel && clReqUuids.length === 0) {
      // Pure explicit UUID exclusion clause (e.g. "Keep order B.", "Keep order A.")
      if (/\b(?:keep|leave)\b/i.test(clause)) anyKeepClause = true;
      isClassifiedNonCancelClause = true;
    }

    // Holds, refusals, keep-active and conditions are evaluated on the clause with ONLY the explicitly excluded UUID
    // spans removed, so "Please wait, keep order B" still holds (V04) while "Cancel order A, keep order B" remains a
    // clean distinct-target cancellation (U07, S19) and "Cancel order A, keep order A" remains a veto (U05).
    const clauseRemainder = hasSpecificExcludedUuid
      ? clause
          .replace(specificExcludedUuidSpanRe, " ")
          .replace(/\s+/g, " ")
          .replace(/^[\s,;:—-]+|[\s,;:—-]+$/g, "")
          .trim()
      : clause;
    let clHasHoldOrConstraint = false;
    if (clauseRemainder.length > 0) {
      if (retractionRe.test(clauseRemainder) || standaloneRefusalClauseRe.test(clauseRemainder.trim())) {
        anyRetraction = true;
        clHasHoldOrConstraint = true;
        isClassifiedNonCancelClause = true;
      }
      if (
        /\b(?:keep|leave)\s+(?:my|the|this|that)\s+order(?:\s+(?:as\s+is|active|alone|going|open|in\s+place))?\b/i.test(
          clauseRemainder,
        )
      ) {
        anyUnqualifiedKeep = true;
        anyKeepClause = true;
        clHasHoldOrConstraint = true;
        isClassifiedNonCancelClause = true;
      }
      if (deferredCancelRe.test(clauseRemainder)) {
        anyDeferredCancel = true;
        clHasHoldOrConstraint = true;
        isClassifiedNonCancelClause = true;
      }
      if (questionOrConditionalRe.test(clauseRemainder)) {
        anyQuestionOrConditionalCancel = true;
        clHasHoldOrConstraint = true;
        isClassifiedNonCancelClause = true;
      }
    }

    if (clMentionsCancel) {
      const clCartOnly =
        /\b(?:cart|basket|item|dish)\b/i.test(clause) &&
        clOccs.length === 0 &&
        clInvalid.length === 0 &&
        !/\border\b/i.test(clause);

      if (!clCartOnly) {
        anyCancelClause = true;
        allCancelCartOnly = false;
        const clDirectProhib = directProhibitionRe.test(clause) || indirectProhibitionRe.test(clause);
        if (clDirectProhib) {
          if (clExclUuids.length > 0 && clReqUuids.length <= 1) {
            anyTargetedProhibition = true;
          } else {
            anyGlobalProhibition = true;
          }
        }
        if (deferredCancelRe.test(clause)) {
          anyDeferredCancel = true;
        }
        if (informationalRe.test(clause)) {
          anyInformationalCancel = true;
        }
        if (questionOrConditionalRe.test(clause)) {
          anyQuestionOrConditionalCancel = true;
        }
        if (alternativeTargetRe.test(clause)) {
          anyAlternativeTarget = true;
        }

        // Temporal / historical / non-UUID qualifiers on cancel clauses (S07, T06)
        const tempQual = extractCancelTemporalQualifier(clause);
        if (tempQual) {
          cancelTemporalQualifier = tempQual;
          if (tempQual.kind !== "yesterday") {
            hasUnresolvedCancelQualifier = true;
          }
        } else if (
          clReqUuids.length === 0 &&
          /\border\s+from\s+(?!just\s+now\b|a\s+(?:moment|second|minute)\s+ago|moments?\s+ago|seconds?\s+ago)[a-z0-9]/i.test(
            clause,
          )
        ) {
          hasUnresolvedCancelQualifier = true;
        }

        // Positive full-clause directive parsing (start-to-end) requiring EVERY fragment to be accounted for (U02).
        const subClauses = clause
          .split(
            /,\s*(?=(?:(?:please|kindly)\s+(?:cancell?|track|check|do\s+not|don't|dont|wait|hold|stop)|(?:can|could|would)\s+you|cancell?|track|check)\b)/i,
          )
          .map((s) => s.trim())
          .filter(Boolean);
        let matchedPositiveSub = false;
        let allSubsAccounted = subClauses.length > 0;
        for (const sub of subClauses) {
          const cleanSub = sub.replace(/[.!?]+$/g, "").trim();
          const pm = positiveCancelHeadRe.exec(cleanSub);
          if (pm && pm.groups && hasOnlyAllowedCancelTail(pm.groups.tail ?? "")) {
            matchedPositiveSub = true;
            if (pm.groups.uuid) {
              cancelExplicitSet.add(pm.groups.uuid.toLowerCase());
            } else if (pm.groups.pronoun) {
              // Pronoun target ("Cancel it.") MUST bind strictly to a single antecedent UUID from the prior clause (T08);
              // never allow an unresolved pronoun to fall back to a different single-eligible order.
              if (lastClauseOrderIds.length === 1) {
                cancelExplicitSet.add(lastClauseOrderIds[0]);
              } else {
                anyPronounUnresolved = true;
              }
            } else if (pm.groups.nounOrder) {
              if (!tempQual && !hasUnresolvedCancelQualifier) {
                sawUnqualifiedCancelTarget = true;
              }
            }
          } else if (
            purePoliteFillerRe.test(cleanSub) ||
            pureExclusionSubclauseRe.test(cleanSub) ||
            pureTrackSubclauseRe.test(cleanSub)
          ) {
            // Harmless polite filler, explicit UUID exclusion, or explicit track fragment — accounted for.
          } else {
            allSubsAccounted = false;
          }
        }
        if (matchedPositiveSub && allSubsAccounted) {
          anyAnchoredAffirmativeCancel = true;
          if (clDirectProhib) {
            governingAction = "prohibit_cancel";
            governingTargets = clExclUuids.length > 0 ? [...clExclUuids] : [...clReqUuids];
          } else if (!anyRetraction) {
            // A cancellation clause that also carries an exclusion has two candidate antecedents for a later
            // target-only correction, so such a correction must clarify rather than guess.
            governingAction = clExclUuids.length > 0 ? "ambiguous" : "cancel_affirmative";
            governingTargets = clExclUuids.length > 0 ? [] : [...clReqUuids];
          }
          if (clInvalid.length > 0) {
            for (const ref of clInvalid) cancelInvalidSet.add(ref);
          }
        } else {
          // Preserve explicit/invalid refs found on the cancel clause even when a fragment/tail failed positive validation.
          for (const id of clReqUuids) {
            if (!clDirectProhib) cancelExplicitSet.add(id);
          }
          for (const ref of clInvalid) cancelInvalidSet.add(ref);
          if (clDirectProhib) {
            // Targeted or global prohibition ("Do not cancel order B") governs any following correction (V06).
            governingAction = "prohibit_cancel";
            governingTargets = clExclUuids.length > 0 ? [...clExclUuids] : [...clReqUuids];
          } else {
            governingAction = "ambiguous";
            governingTargets = [];
          }
          if (
            clInvalid.length === 0 &&
            !clDirectProhib &&
            !anyDeferredCancel &&
            !anyInformationalCancel &&
            !anyQuestionOrConditionalCancel &&
            !anyRetraction &&
            !anyAlternativeTarget
          ) {
            anyUnresolvedTurnModifier = true;
          }
        }
      }
    } else {
      // Advance the governing-instruction context for every actionable non-cancel clause (V05, V06).
      if (clHasHoldOrConstraint && !(isReversalToOtherAction && clIsTrack)) {
        governingAction = "ambiguous";
        governingTargets = [];
      } else if (!isReversalToOtherAction && clIsTrack) {
        governingAction = "track";
        governingTargets = resolvedReadTargets;
      } else if (!isReversalToOtherAction && hasSpecificExcludedUuid && clReqUuids.length === 0) {
        governingAction = "keep";
        governingTargets = [...clExclUuids];
      }
      if (!isClassifiedNonCancelClause) {
        nonCancelUnrecognizedClauses.push(clause);
        governingAction = "ambiguous";
        governingTargets = [];
      }
    }

    if (clReqUuids.length > 0) {
      lastClauseOrderIds = [...clReqUuids];
    } else if (clIsTrack && clInvalid.length > 0) {
      lastClauseOrderIds = [];
    }
  }

  // Whole-turn positive completeness: if the turn requests cancellation AND contains any unrecognized
  // accompanying clause (e.g. an unseen reversal, deferral, or condition), fail closed.
  if (anyCancelClause && !allCancelCartOnly && nonCancelUnrecognizedClauses.length > 0) {
    anyUnresolvedTurnModifier = true;
  }

  // Same-target contradiction across clauses (S08: "Cancel order A. Do not cancel order A." and opposite order)
  for (const excl of excludedSet) {
    if (cancelExplicitSet.has(excl)) {
      anyGlobalProhibition = true;
      cancelExplicitSet.delete(excl);
    }
  }
  // A targeted prohibition ("Do not cancel order B") only acts as an exclusion when a distinct single
  // explicit UUID was affirmatively authorized; otherwise it prohibits cancellation globally (R19, etc.).
  const anyDirectProhibition =
    anyGlobalProhibition || (anyTargetedProhibition && cancelExplicitSet.size !== 1);

  const explicitOrderIds = [...explicitSet];
  const excludedOrderIds = [...excludedSet];
  const trackExplicitIds = [...trackExplicitSet];
  const cancelExplicitIds = [...cancelExplicitSet];
  const cancelInvalidRefs = [...cancelInvalidSet];
  const trackInvalidRefs = [...trackInvalidSet];
  const invalidOrderRefs = extractInvalidOrderRefs(t);

  const nonOrderSubject =
    allUnquotedUuids.length === 0 && !/\border(?:s|'s)?\b/i.test(t) && NON_ORDER_SUBJECT_RE.test(t);
  const asksAboutPronounStatus = !nonOrderSubject && PRONOUN_STATUS_RE.test(t);
  const statusQ = asksOrderStatus(userText);
  const secondOrderQ = asksAboutNewOrSecondOrder(userText);

  const trackIntent =
    statusQ ||
    trackExplicitIds.length > 0 ||
    (!nonOrderSubject && anyPronounTrack) ||
    (!nonOrderSubject &&
      /\b(?:track\s+(?:my\s+|the\s+|this\s+|that\s+)?(?:orders?|delivery|food|meal)|track\s+order\b|(?:my\s+|the\s+|latest\s+|current\s+)?order(?:'s)?\s+(?:status|update|tracking)|status\s+(?:of|on|for)\s+(?:my\s+|the\s+)?orders?|check\s+(?:on\s+)?(?:my\s+|the\s+|both\s+)?orders?|show\s+(?:my\s+|the\s+)?orders?)\b/i.test(
        t,
      ));

  const excludesPreviousOrder =
    /\b(?:not|except|excluding|skip|keep|leave|don't\s+(?:cancel|touch)|do\s+not\s+(?:cancel|touch))\s+(?:the\s+|my\s+)?(?:previous|earlier|older|old|first|prior|last|existing|other)\s*(?:one|order|purchase)?\b/i.test(
      t,
    );

  const refersToRecentAttempt =
    /\b(?:(?:my|the|that)\s+(?:order|one|purchase)\s+(?:from\s+)?(?:just\s+now|a\s+(?:moment|second|minute)\s+ago|moments?\s+ago|seconds?\s+ago|(?:that\s+)?i\s+just\s+(?:placed|tried|ordered|submitted|made))|(?:the\s+|my\s+)?(?:most\s+recent|latest|newest|just[- ]placed|brand\s+new|new|second)\s+(?:order|one|purchase|attempt))\b/i.test(
      t,
    );

  // Explicit cancelTargetMode distinguishing genuinely omitted targets from unresolved/alternative/pronoun/invalid ones.
  let cancelTargetMode: CancelTargetMode = "none";
  if (anyCancelClause && !allCancelCartOnly) {
    if (anyAlternativeTarget || (cancelExplicitIds.length > 0 && cancelInvalidRefs.length > 0)) {
      cancelTargetMode = "alternative";
    } else if (cancelInvalidRefs.length > 0 && cancelExplicitIds.length === 0) {
      cancelTargetMode = "invalid_ref";
    } else if (cancelExplicitIds.length > 1) {
      cancelTargetMode = "alternative";
    } else if (cancelExplicitIds.length === 1) {
      cancelTargetMode = "explicit";
    } else if (anyPronounUnresolved) {
      cancelTargetMode = "pronoun_unresolved";
    } else if (hasUnresolvedCancelQualifier) {
      cancelTargetMode = "unresolved";
    } else if (cancelTemporalQualifier) {
      cancelTargetMode = "date_qualified";
    } else if (sawUnqualifiedCancelTarget) {
      cancelTargetMode = "unqualified";
    } else {
      cancelTargetMode = "unresolved";
    }
  }

  let cancelIntent: CustomerOrderIntent["cancelIntent"] = "none";
  if (anyCancelClause && !allCancelCartOnly) {
    if (anyRetraction || anyUnqualifiedKeep) {
      cancelIntent = "retracted";
    } else if (anyDirectProhibition) {
      cancelIntent = "prohibited";
    } else if (anyDeferredCancel) {
      cancelIntent = "deferred";
    } else if (anyInformationalCancel) {
      cancelIntent = "informational";
    } else if (anyQuestionOrConditionalCancel || anyAlternativeTarget || anyUnresolvedTurnModifier) {
      cancelIntent = "ambiguous";
    } else if (anyAnchoredAffirmativeCancel) {
      cancelIntent =
        cancelTargetMode === "alternative" || cancelTargetMode === "pronoun_unresolved"
          ? "ambiguous"
          : "authorized";
    } else {
      cancelIntent = "ambiguous";
    }
  } else if (anyUnqualifiedKeep || anyKeepClause) {
    cancelIntent = "prohibited";
  }

  // Unified customer-authorized read policy (shared across provider dispatch, recovery, and fallback).
  let readPolicy: CustomerOrderIntent["readPolicy"] = "none";
  if (nonOrderSubject) {
    readPolicy = "forbidden";
  } else if (trackExplicitIds.length > 0) {
    readPolicy = "explicit_ids";
  } else if (statusQ || trackIntent || asksAboutPronounStatus) {
    readPolicy = "unverified_or_latest";
  }

  return {
    explicitOrderIds,
    trackExplicitIds,
    cancelExplicitIds,
    excludedOrderIds,
    invalidOrderRefs,
    cancelInvalidRefs,
    trackInvalidRefs,
    cancelIntent,
    cancelTargetMode,
    readPolicy,
    cancelTemporalQualifier,
    hasUnresolvedCancelQualifier,
    trackIntent,
    asksOrderStatus: statusQ,
    asksAboutPronounStatus,
    excludesPreviousOrder,
    refersToRecentAttempt,
    nonOrderSubject,
    isSecondOrNewOrderQuestion: secondOrderQ,
  };
}

const NUMBER_WORDS: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50,
  sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};

function parseSpokenMinutes(token: string): number | null {
  const clean = token.trim().toLowerCase().replace(/-/g, " ").replace(/\s+/g, " ");
  if (/^\d{1,4}$/.test(clean)) return Number(clean);
  if (clean === "a" || clean === "an") return 1;
  if (clean === "couple" || clean === "a couple" || clean === "a couple of") return 2;
  if (clean === "few" || clean === "a few") return 3;
  if (clean in NUMBER_WORDS) return NUMBER_WORDS[clean];
  const parts = clean.split(" ");
  if (parts.length === 2 && parts[0] in NUMBER_WORDS && parts[1] in NUMBER_WORDS && NUMBER_WORDS[parts[0]] >= 20 && NUMBER_WORDS[parts[1]] < 10) {
    return NUMBER_WORDS[parts[0]] + NUMBER_WORDS[parts[1]];
  }
  return null;
}

const WORD_NUM_PATTERN =
  "(?:\\d{1,4}|(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[\\s-](?:one|two|three|four|five|six|seven|eight|nine))?|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|a\\s+couple(?:\\s+of)?|couple|a\\s+few|few|an?)";

function splitClauses(text: string): string[] {
  return text
    .replace(/[*_`]/g, "")
    .replace(/’/g, "'")
    .split(/[.!?;\n]+|\s+-\s+|,?\s+\b(?:but|however|though|instead)\b,?/i)
    .map((c) => c.trim())
    .filter(Boolean);
}

/** Strips quoted user questions like `You asked "..."` so echoing a user's question is not misclassified as an assertion. */
function stripQuotedUserEcho(clause: string): string {
  return clause
    .replace(/\b(?:you\s+(?:asked|said|wrote|mentioned|typed)|asking\s+whether|wondering\s+(?:if|whether))\s*[:,-]?\s*["'][^"']+["']/gi, " ")
    .replace(/\b(?:reply|say|type|respond(?:\s+with)?)\s+["'][^"']+["']\s+to\s+(?:place|confirm|proceed|order)\b/gi, " ");
}

function isQuestionClause(rawClause: string, fullText: string): boolean {
  const trimmed = rawClause.trim();
  if (!trimmed) return true;
  // Check if this clause ends with '?' in the original text.
  const idx = fullText.indexOf(trimmed);
  if (idx >= 0 && fullText[idx + trimmed.length] === "?") {
    // Only treat as a non-assertive question if it starts with interrogative/offer phrasing.
    if (/^(?:would|could|can|shall|should|do|does|did|will|want|are|is|have|has|may|let\s+me\s+know\s+if|if\s+you)\b/i.test(trimmed)) {
      return true;
    }
  }
  return /^(?:would\s+you\s+like\s+(?:me\s+)?to|should\s+i|shall\s+i|do\s+you\s+want\s+(?:me\s+)?to|want\s+me\s+to)\b/i.test(trimmed);
}

function isPendingInstructionClause(c: string): boolean {
  return (
    /\b(?:reply|say|type|respond)\s+(?:["']?yes["']?|confirm)\s+to\s+(?:place|confirm|acknowledge|order)\b/i.test(c) ||
    /\b(?:ready\s+to\s+(?:place|confirm|order)|awaiting\s+(?:your\s+)?(?:explicit\s+)?confirmation|order\s+preview\s+for\s+confirmation|summary\s+for\s+(?:your\s+)?(?:review|confirmation)|let\s+me\s+know\s+if\s+you(?:'d| would)\s+like\s+(?:me\s+)?to\s+(?:place|confirm|cancel|order)|ask\s+me\s+to\s+preview)\b/i.test(c)
  );
}

const CLAUSE_NEGATION =
  /\b(?:not|no|never|isn't|aren't|wasn't|weren't|hasn't|haven't|didn't|doesn't|don't|cannot|can't|couldn't|could\s+not|won't|wouldn't|unable\s+to|failed\s+to|no\s+longer|without|before|once|when|until|yet\s+to|awaiting|pending)\b/i;

function hasLocalNegation(clause: string, matchIndex: number): boolean {
  const prefix = clause.slice(Math.max(0, matchIndex - 42), matchIndex);
  if (CLAUSE_NEGATION.test(prefix)) return true;
  // Also catch post-verb negation like "is not delivered" / "has not been placed"
  const window = clause.slice(Math.max(0, matchIndex - 20), Math.min(clause.length, matchIndex + 40));
  return /\b(?:is|are|was|were|has|have|had|been|will|would|can|could)\s+(?:not|never|no\s+longer|not\s+yet)\b/i.test(window);
}

export interface CheckOrderClaimsOptions {
  userText?: string;
  hadPendingPreview?: boolean;
}

/**
 * Verifies every order-related claim in `text` against turn-scoped authenticated `evidence`.
 * Returns an array of specific factual problems (empty array = safe to publish).
 */
export function checkOrderClaims(
  text: string,
  evidence: OrderTurnEvidence,
  opts: CheckOrderClaimsOptions = {},
): string[] {
  const problems: string[] = [];
  // Strip quoted user echoes BEFORE clause splitting so question marks inside quotes do not break the quote boundary.
  const sanitizedText = stripQuotedUserEcho(text);
  const rawClauses = splitClauses(sanitizedText);

  const verifiedIds = new Set(evidence.byOrderId.keys());
  const failedRequestedIds = new Set(
    evidence.failures
      .map((f) => f.requestedOrderId?.toLowerCase())
      .filter((id): id is string => Boolean(id)),
  );
  const uncertainRequestedIds = new Set(
    evidence.uncertainOutcomes
      .map((u) => u.requestedOrderId?.toLowerCase())
      .filter((id): id is string => Boolean(id)),
  );
  const knownIds = new Set([...verifiedIds, ...failedRequestedIds, ...uncertainRequestedIds]);

  // 0. Exact order ID grounding across the whole reply
  const mentionedUuids = extractOrderUuids(text);
  for (const uuid of mentionedUuids) {
    if (!knownIds.has(uuid)) {
      problems.push(`order ID "${uuid}" was not returned by any authenticated order tool in this turn`);
    }
  }

  // Helper: resolve which verified order(s) a clause applies to.
  const resolveClauseOrders = (clause: string): { targetId: string | null; entry: OrderRecordEntry | null; ambiguous: boolean } => {
    const ids = extractOrderUuids(clause);
    if (ids.length === 1) {
      return { targetId: ids[0], entry: evidence.byOrderId.get(ids[0]) ?? null, ambiguous: false };
    }
    if (ids.length > 1) {
      // Multiple UUIDs in one clause: cannot safely bind a single status unless all share it.
      return { targetId: null, entry: null, ambiguous: true };
    }
    if (evidence.byOrderId.size === 1) {
      const [onlyId, onlyEntry] = [...evidence.byOrderId.entries()][0];
      return { targetId: onlyId, entry: onlyEntry, ambiguous: false };
    }
    return { targetId: null, entry: null, ambiguous: evidence.byOrderId.size > 1 };
  };

  for (const raw of rawClauses) {
    if (isQuestionClause(raw, sanitizedText)) continue;
    const c = raw.trim();
    if (!c || isPendingInstructionClause(c)) continue;

    const { targetId, entry, ambiguous } = resolveClauseOrders(c);

    // 1. Refund / payment capture claims (Twiggy never processes payments or refunds)
    if (
      !/\b(?:no|not|cannot|can't|doesn't|does\s+not|don't|do\s+not|unable)\b[^.!?\n]{0,35}\b(?:refund|payment|charge)/i.test(c) &&
      (/\brefund\b[^.!?\n]{0,35}\b(?:processed|issued|initiated|credited|completed|sent|on\s+its\s+way|will\s+be|has\s+been|is\s+being)\b/i.test(c) ||
        /\b(?:will\s+be|has\s+been|was|is\s+being|been)\s+refunded\b/i.test(c) ||
        /\bpayment\b[^.!?\n]{0,30}\b(?:captured|processed|charged|completed|settled|refunded)\b/i.test(c))
    ) {
      problems.push("do not claim a refund or payment was processed or will be issued; Twiggy does not process payments or refunds");
    }

    // 2. Driver / rider / delivery partner / live GPS claims (NEVER supported — tracking is simulated)
    const driverMatch =
      /\b(?:your\s+|the\s+|a\s+)?(?:driver|delivery\s+partner|delivery\s+agent|rider|courier)\b[^.!?\n]{0,40}\b(?:is|was|has|will|arriving|heading|headed|on\s+the\s+way|on\s+their\s+way|picked\s+up|assigned|approaching|nearby|minutes?)\b|\b(?:picked\s+up\s+by\s+(?:a|the|your)\s+(?:driver|rider|delivery\s+partner|courier)|live\s+gps|gps\s+tracking\s+shows)\b/i.exec(
        c,
      );
    if (driverMatch && !hasLocalNegation(c, driverMatch.index) && !/\bsimulated\b/i.test(c)) {
      problems.push("do not claim a driver/delivery partner is assigned or assert live GPS tracking; Twiggy order tracking is simulated");
    }

    // 3. First-person placement / kitchen-submission action claims
    // Catches "I placed the order for you", "I've put your order through", "I've sent your order to the kitchen",
    // "Forwarded your order to the restaurant", "Your order has been sent to the kitchen", "Your second order is placed", etc.
    const firstPersonPlaceMatch =
      /\b(?:(?:i|we)(?:'ve|\s+have)?\s+(?:just\s+|already\s+|successfully\s+)?(?:placed|submitted|completed|confirmed|accepted|processed|finalized|booked|logged|fired|queued|locked\s+in|rang\s+in|punched\s+in|taken\s+care\s+of)\s+(?:the|your|a|another|that|this)\s+(?:order|meal|purchase|request)|(?:i|we)(?:'ve|\s+have)?\s+(?:just\s+|already\s+|successfully\s+)?(?:put|sent|pushed|forwarded|transmitted|passed|routed|dispatched|got)\s+(?:the|your|a|another|that|this|it)\s*(?:order|meal|purchase|request)?\s+(?:through|in|to\s+(?:the\s+)?(?:kitchen|restaurant|chef))|(?:i|we)(?:'ve|\s+have)?\s+(?:just\s+)?(?:placed|ordered|submitted|sent)\s+(?:it|the\s+order|your\s+order)\b|(?:your\s+|the\s+)?(?:second|new|next|another)?\s*(?:order|meal|request)(?:'s|\s+has\s+been|\s+is|\s+was)\s+(?:just\s+|already\s+|successfully\s+)?(?:sent|forwarded|transmitted|passed|routed|submitted|fired|queued|locked\s+in|underway|put\s+in)\s*(?:(?:to|with)\s+(?:the\s+)?(?:kitchen|restaurant|chef))?|(?:your\s+)?(?:second|new|next|another)\s+order(?:'s|\s+has\s+been|\s+is|\s+was)\s+(?:successfully\s+)?(?:placed|confirmed|submitted|put\s+through)|(?:order|food|meal|it)(?:'s|\s+is|\s+has\s+been)\s+(?:now\s+)?(?:all\s+set|in\s+with|in\s+the\s+kitchen|with\s+(?:the\s+)?(?:kitchen|chef|restaurant)))\b/i.exec(
        c,
      );
    if (firstPersonPlaceMatch && !hasLocalNegation(c, firstPersonPlaceMatch.index)) {
      const hasMatchingPlace = targetId ? evidence.placedThisTurn.has(targetId) : evidence.placedThisTurn.size > 0;
      if (!hasMatchingPlace) {
        problems.push("no place_order succeeded in this turn; do not claim that an order was placed or sent to the kitchen/restaurant");
      }
    }

    // 4. General placement / confirmation assertions ("Order confirmed!", "Order <id> is placed", "Order's placed!", "Your order went through", "Confirmed!")
    const orderRef = "(?:\\s+#?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?(?:\\s+from\\s+[^,.!?\\n]{1,40})?";
    const genericPlacedMatch = new RegExp(
      `\\b(?:order${orderRef}(?:'s\\s+(?:been\\s+)?|\\s+is\\s+(?:currently\\s+)?|\\s+has\\s+been\\s+|\\s+was\\s+|\\s+)(?:successfully\\s+)?(?:placed|submitted)|order\\s+went\\s+through|purchase(?:'s|\\s+is|\\s+has\\s+been)?\\s+(?:complete|completed|confirmed|placed))\\b`,
      "i",
    ).exec(c);
    const genericConfirmedMatch = new RegExp(
      `\\b(?:order${orderRef}(?:'s\\s+(?:been\\s+)?|\\s+is\\s+(?:currently\\s+)?|\\s+has\\s+been\\s+|\\s+was\\s+|\\s+)(?:successfully\\s+)?(?:confirmed|accepted)|booking\\s+confirmed)\\b`,
      "i",
    ).exec(c);
    const standaloneConfirmMatch =
      (evidence.hasPreview || asksOrderStatus(opts.userText ?? "")) &&
      /^(?:all\s+)?(?:confirmed|placed|ordered|booked|cancell?ed)[!.\s]*$/i.exec(c);

    if (standaloneConfirmMatch && evidence.placedThisTurn.size === 0 && evidence.cancelledThisTurn.size === 0) {
      problems.push("do not emit an unsupported order confirmation or completion statement");
    }

    if (genericPlacedMatch && !hasLocalNegation(c, genericPlacedMatch.index)) {
      if (evidence.hasPreview && evidence.placedThisTurn.size === 0) {
        problems.push("only a preview was created and no order has been placed yet; do not claim the order is placed");
      } else if (targetId) {
        if (!entry || (entry.view.status !== "placed" && !evidence.placedThisTurn.has(targetId))) {
          problems.push(
            entry
              ? `order ${targetId} has verified status "${entry.view.status}", not "placed"`
              : `no authenticated evidence confirms order ${targetId} is placed`,
          );
        }
      } else if (evidence.placedThisTurn.size === 0) {
        const trackedPlaced = !ambiguous && entry?.lastOp === "track_order" && entry.view.status === "placed";
        if (!trackedPlaced) {
          problems.push("no authenticated tool confirmed this order is placed in this turn");
        }
      }
    }

    if (genericConfirmedMatch && !hasLocalNegation(c, genericConfirmedMatch.index)) {
      // Allow "Order placed (awaiting restaurant confirmation)" — "confirmation" != "confirmed"
      if (evidence.hasPreview && evidence.placedThisTurn.size === 0) {
        problems.push("only a preview was created and no order has been placed or confirmed yet; ask for explicit confirmation");
      } else if (targetId) {
        if (!entry || entry.view.status !== "confirmed") {
          problems.push(
            entry
              ? `order ${targetId} has verified status "${entry.view.status}", not "confirmed"`
              : `no authenticated evidence confirms order ${targetId} is confirmed`,
          );
        }
      } else if (evidence.placedThisTurn.size === 0) {
        const trackedConfirmed = !ambiguous && entry?.lastOp === "track_order" && entry.view.status === "confirmed";
        if (!trackedConfirmed) {
          problems.push(
            entry
              ? `the tracked order status is "${entry.view.status}", not "confirmed"`
              : "no authenticated tool confirmed this order in this turn",
          );
        }
      }
    }

    // 5. Restaurant / kitchen / store receipt, acceptance & fulfillment claims (S16, S17, S18 & unseen paraphrases)
    // Structural check across receipt/acceptance/acknowledgement/processing verbs so restaurant receipt statements
    // ("The restaurant has received your order", "Kitchen got your order", "Your order was acknowledged by the restaurant",
    //  "The store is working on your meal", etc.) cannot bypass on search, preview, or plain turns.
    const acceptanceMatch =
      /\b(?:(?:the\s+|your\s+)?(?:restaurant|kitchen|chef|store|place|outlet|staff|team|cook|vendor|partner)(?:'s|\s+has|\s+have|\s+is|\s+was|\s+are|\s+just|\s+already|\s+now|\s+will)?\s+(?:just\s+|already\s+|now\s+)?(?:accepted|confirmed|received|got|gotten|acknowledged|logged|taken|picked\s+up|working\s+on|handling|processing|packing|packed)\b[^.!?\n]{0,35}\b(?:order|meal|food|request|it)\b|(?:the\s+|your\s+)?(?:restaurant|kitchen|chef)(?:'s|\s+has|\s+just)?\s+(?:accepted|confirmed|received|acknowledged)\b|(?:accepted|confirmed|received|acknowledged|logged)\s+by\s+(?:the\s+)?(?:restaurant|kitchen|chef|store|partner)|(?:your\s+|the\s+|this\s+|that\s+)?(?:order|purchase|meal|request)(?:'s\s+(?:been\s+)?|\s+has\s+been\s+|\s+is\s+(?:now\s+|already\s+)?|\s+was\s+(?:just\s+)?|\s+got\s+)(?:accepted|received|acknowledged|logged|taken|ticketed|queued|confirmed))\b/i.exec(
        c,
      );
    // Check the stage itself, including "marked as accepted" and "status shows
    // Accepted". A placed order, an unrelated tool result or a preview is insufficient.
    const acceptedStage = /\baccepted\b/i.exec(c);
    const stageSubject = acceptedStage && c.slice(0, acceptedStage.index).trim();
    if (acceptedStage && (!stageSubject || /^all$/i.test(stageSubject) ||
        /\b(?:order|it|(?:lifecycle_?)?status)\b/i.test(stageSubject)) &&
        !hasLocalNegation(c, acceptedStage.index) && (ambiguous || entry?.view.status !== "confirmed")) {
      problems.push("no verified restaurant acceptance for this order");
    }
    if (acceptanceMatch && !hasLocalNegation(c, acceptanceMatch.index)) {
      const mentionsConfirmedOrAccepted = /\b(?:accepted|confirmed)\b/i.test(acceptanceMatch[0]);
      const okStatus = mentionsConfirmedOrAccepted
        ? Boolean(entry && entry.view.status === "confirmed" && !ambiguous)
        : Boolean(
            entry &&
              !ambiguous &&
              ["confirmed", "preparing", "out_for_delivery", "delivered"].includes(String(entry.view.status)),
          );
      if (!okStatus) {
        problems.push(
          entry
            ? `the verified order status is "${entry.view.status}", not confirmed/received by the restaurant`
            : "no authenticated order tool verified restaurant receipt or acceptance in this turn",
        );
      }
    }

    // 6. Preparation / cooking claims
    const preparingMatch =
      /\b(?:(?:is|are|currently|'s)\s+(?:being\s+)?(?:prepar(?:ed|ing)|made|packed|assembled)|(?:kitchen|restaurant|chef|they)(?:'s|'ve|'re|\s+has|\s+have|\s+is|\s+are|\s+just)?\s+(?:started\s+|begun\s+|now\s+|currently\s+)?(?:cooking|preparing|making|packing)\b(?:\s+(?:your|the)\s+(?:meal|food|order|dishes?))?|cooking\s+your\s+(?:meal|food|order)|in\s+preparation|being\s+cooked)\b/i.exec(
        c,
      );
    if (preparingMatch && !hasLocalNegation(c, preparingMatch.index)) {
      const okStatus = entry && entry.view.status === "preparing" && !ambiguous;
      if (!okStatus) {
        problems.push(
          entry
            ? `the verified order status is "${entry.view.status}", not "preparing"`
            : "no authenticated track_order result confirmed the order is being prepared",
        );
      }
    }

    // 7. Dispatch / out for delivery claims
    const dispatchMatch =
      /\b(?:(?:is|are|now|'s)\s+out\s+for\s+delivery|(?:your\s+)?(?:food|order|meal|delivery|it)(?:'s|\s+is|\s+are)\s+on\s+(?:its|the)\s+way|(?:someone|courier|rider|driver|delivery)\s+(?:is\s+)?on\s+(?:their|the|his|her)\s+way\s+with\s+(?:your\s+)?(?:food|order|meal)|\bon\s+(?:its|the)\s+way\s+(?:to\s+you|now|with)|\ben\s+route\b|\bheaded\s+(?:your|to\s+your)\s+way\b|(?:order|food|meal|delivery)\b[^.!?\n]{0,25}\b(?:has\s+been\s+|is\s+|was\s+)?(?:picked\s+up|leaving\s+the\s+restaurant)|\b(?:has|is|'s)\s+(?:been\s+dispatched|dispatched|left\s+the\s+restaurant)\b)\b/i.exec(
        c,
      );
    if (dispatchMatch && !hasLocalNegation(c, dispatchMatch.index)) {
      const okStatus = entry && entry.view.status === "out_for_delivery" && !ambiguous;
      if (!okStatus) {
        problems.push(
          entry
            ? `the verified order status is "${entry.view.status}", not "out_for_delivery"`
            : "no authenticated track_order result confirmed the order is out for delivery",
        );
      }
    }

    // 8. Delivery / arrival claims
    const deliveredMatch =
      /\b(?:(?:order|food|meal|delivery|it)\b[^.!?\n]{0,30}\b(?:has\s+been|'s\s+been|is|was)\s+delivered|(?:your\s+)?(?:food|order|meal)(?:'s|\s+has)\s+arrived|\bdelivery\s+(?:is\s+)?complete|\bdelivered\s+to\s+your\b)\b/i.exec(
        c,
      );
    if (deliveredMatch && !hasLocalNegation(c, deliveredMatch.index)) {
      const okStatus = entry && entry.view.status === "delivered" && !ambiguous;
      if (!okStatus) {
        problems.push(
          entry
            ? `the verified order status is "${entry.view.status}", not "delivered"`
            : "no authenticated track_order result confirmed the order was delivered",
        );
      }
    }

    // 9. Cancellation claims (action vs state, bound to exact order ID!)
    const firstPersonCancelMatch = /\b(?:(?:i|we)(?:'ve|\s+have)?\s+(?:just\s+|successfully\s+)?cancell?ed|successfully\s+cancell?ed)\b/i.exec(c);
    const stateCancelMatch =
      /\b(?:(?:order|it)\b[^.!?\n]{0,50}\b(?:has\s+been|'s\s+been|is\s+now|is|'s|was)\s+(?:successfully\s+)?cancell?ed|\bcancell?ed\s+(?:your\s+order|successfully)|\bcancellation\s+(?:is\s+|was\s+)?(?:confirmed|successful|complete|completed|done)|\bcancel\s+succeeded|\border\s+cancell?ed\b)\b/i.exec(c);

    if (firstPersonCancelMatch && !hasLocalNegation(c, firstPersonCancelMatch.index)) {
      const cancelledOk = targetId
        ? evidence.cancelledThisTurn.has(targetId)
        : evidence.cancelledThisTurn.size > 0;
      if (!cancelledOk) {
        const failReason = evidence.failures.find((f) => f.op === "cancel_order")?.errorMessage;
        problems.push(
          failReason
            ? `cancel_order failed (${failReason}); do not claim the order was cancelled`
            : "no cancel_order succeeded in this turn; do not claim the order was cancelled",
        );
      }
    } else if (stateCancelMatch && !hasLocalNegation(c, stateCancelMatch.index)) {
      if (targetId) {
        if (!entry || entry.view.status !== "cancelled") {
          problems.push(
            entry
              ? `order ${targetId} has verified status "${entry.view.status}", not "cancelled"`
              : `no authenticated evidence confirms order ${targetId} is cancelled`,
          );
        }
      } else {
        const singleCancelled = !ambiguous && entry?.view.status === "cancelled";
        const cancelFailed = evidence.failures.some((f) => f.op === "cancel_order");
        if (!singleCancelled || (cancelFailed && evidence.cancelledThisTurn.size === 0)) {
          const failReason = evidence.failures.find((f) => f.op === "cancel_order")?.errorMessage;
          problems.push(
            failReason
              ? `cancel_order failed (${failReason}); do not claim the order was cancelled`
              : "no tool confirmed order cancellation; do not claim the order was cancelled",
          );
        }
      }
    }

    // 10. Contradicting a verified cancellation (e.g., Case 19: "I couldn't cancel your order. It's still active.")
    if (evidence.cancelledThisTurn.size > 0) {
      const deniesCancel =
        /\b(?:couldn't|could\s+not|unable\s+to|failed\s+to|cannot|can't)\s+cancel\b|\b(?:is\s+)?still\s+active\b|\bnot\s+cancell?ed\b/i.test(
          c,
        );
      if (deniesCancel) {
        const matchesCancelled = !targetId || evidence.cancelledThisTurn.has(targetId);
        if (matchesCancelled) {
          problems.push("the order is verified cancelled; do not claim cancellation failed or that the order is still active");
        }
      }
    }

    // 10b. Uncertain mutation outcome: never turn unknown outcome into categorical denial/active assertion without noting uncertainty
    if (evidence.uncertainOutcomes.length > 0) {
      const acknowledgesUncertainty = /\b(?:couldn't\s+verify|could\s+not\s+verify|unable\s+to\s+verify|cannot\s+verify|uncertain|check\s+(?:your\s+)?orders|as\s+of\s+my\s+last\s+check)\b/i.test(text);
      if (!acknowledgesUncertainty) {
        problems.push("the mutation outcome could not be verified; disclose uncertainty and advise checking Orders instead of making a categorical claim");
      }
    }

    // 10c. Collective claim ("both orders are ...") when fewer than 2 orders share that verified state
    const collective = /\bboth\s+orders\b[^.!?\n]{0,35}\b(?:are|were|have\s+been)\s+(placed|confirmed|accepted|preparing|out\s+for\s+delivery|delivered|cancell?ed)\b/i.exec(c);
    if (
      collective && (evidence.byOrderId.size < 2 ||
        new Set([...evidence.byOrderId.values()].map((x) => x.view.status)).size > 1 ||
        (collective[1].toLowerCase() === "accepted" && [...evidence.byOrderId.values()].some(x => x.view.status !== "confirmed")))
    ) {
      problems.push("do not group multiple orders under a single status when they were not all verified in that same status");
    }

    // 10d. Symmetric false denial against a verified existing order (e.g., A16: "Your order hasn't been placed.")
    if (evidence.byOrderId.size > 0) {
      const deniesPlacement =
        /\b(?:(?:your\s+|the\s+)?order\b[^.!?\n]{0,35}\b(?:hasn't|has\s+not|wasn't|was\s+not|isn't|is\s+not|never)\s+(?:been\s+)?placed|\b(?:your\s+|the\s+)?order\s+(?:didn't|did\s+not)\s+go\s+through|\bno\s+order\s+(?:has\s+been|was)\s+placed|\byou\s+(?:have|don't\s+have)\s+no\s+orders|\bthere\s+are\s+no\s+orders)\b/i.test(
          c,
        );
      if (deniesPlacement) {
        const targetExists = targetId ? evidence.byOrderId.has(targetId) : true;
        if (targetExists && !/\b(?:second|new|another)\s+order\b/i.test(c)) {
          problems.push("authenticated evidence confirms an existing order; do not deny that the order was placed");
        }
      }
    }

    // 11. ETA / minutes_remaining grounding for tracked/placed orders (digits AND number words; omit on delivered/cancelled!)
    if (!evidence.hasPreview && evidence.byOrderId.size > 0) {
      const etaRe = new RegExp(
        `\\b(?:arriving\\s+in|arrive\\s+in|about|around|approximately|estimated(?:\\s+time(?:\\s+remaining)?)?(?:\\s*:\\s*|\\s+of\\s+)?|eta(?:\\s*:\\s*|\\s+is\\s+|\\s+of\\s+)?|in)\\s+(${WORD_NUM_PATTERN})\\s*(?:min(?:ute)?s?)\\b|\\b(${WORD_NUM_PATTERN})\\s*(?:min(?:ute)?s?)\\s+(?:remaining|away|left)\\b|\\b(?:in\\s+)?(half\\s+an\\s+hour|an\\s+hour|one\\s+hour)\\b`,
        "gi",
      );
      const etaMatches = [...c.matchAll(etaRe)];
      if (etaMatches.length > 0 && !/\b(?:limit|under|within|max)\b/i.test(c)) {
        for (const m of etaMatches) {
          let claimedMin: number | null = null;
          if (m[3]) {
            claimedMin = /half/i.test(m[3]) ? 30 : 60;
          } else {
            claimedMin = parseSpokenMinutes(m[1] ?? m[2] ?? "");
          }
          if (claimedMin === null) continue;
          if (entry && !ambiguous) {
            const actualMin = entry.view.minutes_remaining;
            if (entry.view.status === "delivered" || entry.view.status === "cancelled" || typeof actualMin !== "number") {
              problems.push(`order ${entry.view.order_id} has status "${entry.view.status}" with no active delivery ETA`);
            } else if (claimedMin !== actualMin) {
              problems.push(`order ${entry.view.order_id} has verified minutes_remaining=${actualMin}, not ${claimedMin} minutes`);
            }
          } else if (ambiguous) {
            const anyMatches = [...evidence.byOrderId.values()].some(
              (x) => x.view.status !== "delivered" && x.view.status !== "cancelled" && x.view.minutes_remaining === claimedMin,
            );
            if (!anyMatches) {
              problems.push(`delivery estimate of ${claimedMin} minutes does not match any verified order's minutes_remaining`);
            }
          }
        }
      }
    }

    // 12. Order total grounding when a specific order is referenced with a ₹ amount
    if (!evidence.hasPreview && entry && !ambiguous && typeof entry.view.total === "number") {
      const totalMatch = /\btotal(?:\s+(?:is|of|was))?\s*[:\-]?\s*₹\s*([\d,]+)\b/i.exec(c);
      if (totalMatch) {
        const claimed = Number(totalMatch[1].replace(/,/g, ""));
        const allowed = new Set<number>([entry.view.total]);
        if (typeof entry.view.subtotal === "number") allowed.add(entry.view.subtotal);
        if (!allowed.has(claimed)) {
          problems.push(`order ${entry.view.order_id} has verified total ${formatRupees(entry.view.total)}, not ${formatRupees(claimed)}`);
        }
      }
    }

    // 13. Categorical "no orders" denial without verified NO_ORDERS lookup (when user asked about existing order status)
    if (
      !evidence.verifiedNoOrders &&
      !evidence.hasPreview &&
      !opts.hadPendingPreview &&
      evidence.placedThisTurn.size === 0 &&
      asksOrderStatus(opts.userText ?? "")
    ) {
      if (
        /\b(?:no\s+order\s+(?:has\s+been|was)\s+placed|you\s+(?:have|don't\s+have)\s+no\s+orders|there\s+are\s+no\s+orders|nothing\s+has\s+been\s+(?:ordered|placed))\b/i.test(
          c,
        )
      ) {
        problems.push("do not state that no order exists or was placed without an authenticated lookup confirming NO_ORDERS");
      }
    }
  }

  return [...new Set(problems)];
}

/** Formats a verified placement (committed directly or recovered via exact user+confirmation reconciliation). */
export function formatPlacedReply(
  order: VerifiedOrderView,
  opts: { reconciled?: boolean; alreadyPlaced?: boolean } = {},
): string {
  const restName = order.restaurant?.name ?? "the restaurant";
  const totalStr = typeof order.total === "number" ? ` Total ${formatRupees(order.total)}` : "";
  const isDone = order.status === "delivered" || order.status === "cancelled";
  const etaPart =
    !isDone && typeof order.minutes_remaining === "number"
      ? `, arriving in about ${order.minutes_remaining} minutes`
      : "";

  if (order.status === "placed" && !opts.alreadyPlaced) {
    return `Your order is placed with ${restName}.${totalStr}${etaPart}. Order ID: ${order.order_id}.`;
  }
  if (opts.alreadyPlaced) {
    const statusDesc = ORDER_STATUS_LABEL[order.status] ?? String(order.status);
    return `This order was already placed with ${restName} and is currently: ${statusDesc} (status: ${orderStatusText(order.status)}).${totalStr}${etaPart}. Order ID: ${order.order_id}.`;
  }
  const statusDesc = ORDER_STATUS_LABEL[order.status] ?? String(order.status);
  return `Your order with ${restName} went through and is currently: ${statusDesc} (status: ${orderStatusText(order.status)}).${totalStr}${etaPart}. Order ID: ${order.order_id}.`;
}

/** Deterministic server-built single-order tracking or cancellation summary. */
export function formatSingleOrderReply(order: VerifiedOrderView, action: "track" | "cancel"): string {
  const statusDesc = ORDER_STATUS_LABEL[order.status] ?? String(order.status);
  const restName = order.restaurant?.name ?? "the restaurant";
  const etaPart =
    typeof order.minutes_remaining === "number" && order.status !== "delivered" && order.status !== "cancelled"
      ? ` Estimated time remaining: about ${order.minutes_remaining} minutes (simulated tracking).`
      : "";
  // Never assert cancellation unless the verified order status is genuinely "cancelled" (S13 defense-in-depth).
  if (action === "cancel" && order.status === "cancelled") {
    return `Order ${order.order_id} from ${restName} has been cancelled (status: ${orderStatusText(order.status)}). Note: Twiggy does not process payments or refunds.`;
  }
  const totalPart = typeof order.total === "number" ? ` Total: ${formatRupees(order.total)}.` : "";
  return `Order ${order.order_id} from ${restName} is currently: ${statusDesc} (status: ${orderStatusText(order.status)}).${totalPart}${etaPart}`;
}

export function formatUnknownPlacementReply(): string {
  return "I couldn't verify whether your order went through. Please check Orders before trying again to avoid a duplicate.";
}

export function formatUnknownCancellationReply(requestedOrderId?: string, asOfOrder?: VerifiedOrderView): string {
  if (asOfOrder) {
    const restName = asOfOrder.restaurant?.name ?? "the restaurant";
    return `As of my last check, order ${asOfOrder.order_id} from ${restName} still shows status: ${orderStatusText(asOfOrder.status)}, but I couldn't verify whether the cancellation went through. Please check Orders before trying again.`;
  }
  return `I couldn't verify whether ${requestedOrderId ? `order ${requestedOrderId}` : "your order"} was cancelled. Please check Orders before trying again.`;
}

/** Safe server-built preview introduction when a model's preview intro makes an unsupported order claim. */
export const SAFE_PREVIEW_INTRO = "Here is your order summary for review — nothing has been placed yet.";

/**
 * Checks whether a model-generated preview intro makes any unsafe or ambiguous commerce-completion,
 * kitchen-submission, or dispatch claim when only a pending preview exists.
 */
export function hasUnsafePreviewIntro(text: string): boolean {
  const { normalized } = normalizeIntentText(text);
  if (!normalized) return false;
  for (const rawClause of splitClauses(normalized)) {
    const c = rawClause.trim();
    if (!c || isPendingInstructionClause(c) || isQuestionClause(rawClause, normalized)) continue;
    // Allow explicit "nothing has been placed" / "not placed yet" / "not confirmed" statements.
    const m =
      /\b(?:order\s+(?:is\s+|has\s+been\s+|was\s+)?(?:confirmed|accepted|placed|submitted|complete|completed|put\s+through|went\s+through|sent|forwarded|queued|fired|booked|locked\s+in|underway|all\s+set|in\s+progress)|(?:i|we)(?:'ve|\s+have)?\s+(?:placed|confirmed|accepted|submitted|sent|forwarded|pushed|fired|booked|locked\s+in|rang\s+in|punched\s+in|taken\s+care\s+of|put\s+(?:your|the)\s+order\s+through)|(?:sent|forwarded|submitted|fired|queued|passed|routed)\b[^.!?\n]{0,40}\b(?:kitchen|restaurant|chef)|(?:kitchen|chef)\s+(?:has|is|'s)\s+(?:got|received|cooking|preparing|started))\b/i.exec(
        c,
      );
    if (m && !hasLocalNegation(c, m.index)) return true;
  }
  return false;
}

/**
 * Positive allowlist for preview introductions: permits only neutral cart-addition / review-prompt
 * statements that contain zero completion, kitchen, submission, or enjoyment assertions.
 * Any other provider text (including completely unseen placement paraphrases) falls back to SAFE_PREVIEW_INTRO.
 */
export function isSafePreviewIntro(text: string): boolean {
  const { normalized } = normalizeIntentText(text);
  if (!normalized) return true;
  if (hasUnsafePreviewIntro(normalized)) return false;
  for (const rawClause of splitClauses(normalized)) {
    const c = rawClause.trim();
    if (!c) continue;
    if (isPendingInstructionClause(c) || isQuestionClause(rawClause, normalized)) continue;
    // Any positive mention of kitchen dispatch/cooking, chef, dispatched, delivered, enjoyment, or done-ness is disallowed on a pending preview.
    // Note: avoid flagging proper restaurant names like "Masala Kitchen 17" — require kitchen action/preposition phrasing.
    if (
      /\b(?:(?:to|in|with|at)\s+(?:the\s+)?kitchen|the\s+kitchen\b|\bchef\b|cook(?:ing|ed)?|dispatched|delivered|enjoy\s+your|bon\s+appetit|all\s+set|all\s+done|done\s+and\s+dusted|taken\s+care\s+of|squared\s+away|locked\s+in|booked|submitted|went\s+through|on\s+(?:its|the)\s+way)\b/i.test(
        c,
      ) &&
      !CLAUSE_NEGATION.test(c)
    ) {
      return false;
    }
    // Positive allowlist: must be a cart-add/update fact, allergen/diet/note disclaimer, or neutral review/summary lead-in.
    const allowedClause =
      /\b(?:added|updated|removed|in\s+your\s+cart|to\s+your\s+cart|review|summary|preview|here\s+you\s+go|here\s+is|here's|ready\.?$|nothing\s+(?:has\s+been|was)\s+placed|not\s+(?:been\s+)?placed|not\s+(?:been\s+)?confirmed|listed|allergen|note|option)\b/i.test(
        c,
      );
    if (!allowedClause) return false;
  }
  return true;
}

export const CANCELLATION_HOWTO_REPLY =
  "No order was cancelled. You can cancel an eligible order while its status is placed or accepted (before preparation begins) from the Orders tab, or by asking me explicitly to cancel a specific order ID (for example: \"Cancel order <order-id>\").";

export const CANCELLATION_DEFERRED_REPLY =
  "No order was cancelled. I can't schedule or delay cancellations for later or wait on a conditional trigger — please ask me again directly with the order ID when you want me to cancel immediately.";

/** Natural, safe non-order fallback when a plain conversational draft made an unsupported commerce assertion (S18). */
export function formatSafeSocialOrNeutralFallback(userText: string): string {
  const t = userText.trim();
  if (/\b(?:thanks?|thank\s+you|thx|appreciate|cheers)\b/i.test(t)) {
    return "You're welcome! Let me know if you'd like to browse restaurants, check your cart, or place an order.";
  }
  if (/^(?:hi|hello|hey|good\s+(?:morning|afternoon|evening)|namaste)\b/i.test(t)) {
    return "Hello! Let me know what you'd like to eat, or ask if you'd like to check your cart or orders.";
  }
  return "How can I help you today? I can help you browse restaurants, manage your cart, or check your orders.";
}

/** Builds a complete, truthful, deterministic reply from all authenticated order observations on this turn. */
export function formatOrderEvidenceReply(
  evidence: OrderTurnEvidence,
  opts: { userText?: string; isSecondOrderQuestion?: boolean; intent?: CustomerOrderIntent } = {},
): string {
  if (evidence.hasPreview && evidence.placedThisTurn.size === 0) {
    return SAFE_PREVIEW_INTRO;
  }

  const lines: string[] = [];
  const intent = opts.intent ?? (opts.userText ? analyzeOrderIntent(opts.userText) : undefined);
  const isNewOrderQ = Boolean(opts.isSecondOrderQuestion || intent?.isSecondOrNewOrderQuestion);

  if (isNewOrderQ && evidence.placedThisTurn.size === 0) {
    lines.push("I did not place a new order in this turn.");
  }

  // 1. Verified placements this turn
  for (const [, order] of evidence.placedThisTurn) {
    lines.push(formatPlacedReply(order));
  }

  // 2. Uncertain placement outcomes
  if (evidence.uncertainOutcomes.some((u) => u.op === "place_order")) {
    lines.push(formatUnknownPlacementReply());
  }

  // 3. Verified tracked / cancelled orders (each bound to its exact ID and latest status)
  for (const [id, entry] of evidence.byOrderId) {
    if (evidence.placedThisTurn.has(id)) continue;
    lines.push(formatSingleOrderReply(entry.view, entry.lastOp === "cancel_order" ? "cancel" : "track"));
  }

  // 4. Uncertain cancellations
  for (const u of evidence.uncertainOutcomes) {
    if (u.op === "cancel_order") {
      lines.push(formatUnknownCancellationReply(u.requestedOrderId, u.asOfOrder));
    }
  }

  // 5. Definitive rejections / failures
  for (const f of evidence.failures) {
    if (f.op === "cancel_order") {
      const target = f.requestedOrderId ? `Order ${f.requestedOrderId}` : "That order";
      lines.push(`${target} could not be cancelled: ${f.errorMessage ?? f.errorCode ?? "cancellation is not allowed"}.`);
    } else if (f.op === "track_order") {
      if (f.errorCode === "NO_ORDERS") {
        if (evidence.byOrderId.size === 0) {
          lines.push("I checked your account and there are no orders on file yet.");
        }
      } else if (f.requestedOrderId) {
        lines.push(`I couldn't verify order ${f.requestedOrderId}: ${f.errorMessage ?? f.errorCode ?? "not found"}.`);
      } else {
        lines.push(`I couldn't verify your order status: ${f.errorMessage ?? f.errorCode ?? "lookup failed"}.`);
      }
    } else if (f.op === "place_order") {
      lines.push(`I couldn't place that order: ${f.errorMessage ?? f.errorCode ?? "request rejected"}.`);
    }
  }

  // 6. Blocked / unauthorized / ambiguous order actions.
  // Target-scoped reconciliation (R17): when an authorized cancellation ALREADY succeeded in this turn
  // for the customer's requested cancel target, do NOT contradict it by appending "No order was cancelled..."
  // or asking to re-confirm for an irrelevant blocked proposal against another order ID.
  const cancelTargets = intent?.cancelExplicitIds?.length ? intent.cancelExplicitIds : intent?.explicitOrderIds ?? [];
  const requestedCancelSatisfied =
    evidence.cancelledThisTurn.size > 0 &&
    (cancelTargets.length ? cancelTargets.every((rid) => evidence.cancelledThisTurn.has(rid)) : true);

  if (!requestedCancelSatisfied) {
    for (const b of evidence.blockedActions) {
      if (b.op === "cancel_order") {
        if (evidence.cancelledThisTurn.size > 0) {
          // Never emit global "No order was cancelled" when another cancellation already succeeded.
          continue;
        }
        if (b.code === "CANCELLATION_INFORMATIONAL") {
          lines.push(CANCELLATION_HOWTO_REPLY);
        } else if (b.code === "CANCELLATION_DEFERRED") {
          lines.push(CANCELLATION_DEFERRED_REPLY);
        } else if (b.code === "CANCELLATION_RETRACTED") {
          lines.push("Understood — I kept your order as is and no order was cancelled.");
        } else if (b.code === "CANCELLATION_PROHIBITED") {
          lines.push("No order was cancelled.");
        } else if (
          b.code === "INVALID_ORDER_REFERENCE" ||
          b.code === "NO_MATCHING_ORDER_TARGET" ||
          b.code === "DATE_TARGET_MISMATCH" ||
          b.code === "UNRESOLVED_ORDER_QUALIFIER" ||
          b.code === "RECENT_ORDER_UNVERIFIED" ||
          b.code === "EXCLUDED_ORDER_TARGET" ||
          b.code === "AMBIGUOUS_CANCEL_TARGET"
        ) {
          lines.push(b.message);
        } else if (b.code === "ORDER_TARGET_MISMATCH") {
          const singleWanted = cancelTargets.length === 1 ? cancelTargets[0] : null;
          const trackedWanted = singleWanted ? evidence.byOrderId.get(singleWanted)?.view : undefined;
          if (singleWanted && trackedWanted && trackedWanted.can_cancel === false) {
            lines.push(
              `Order ${singleWanted} cannot be cancelled because it is already ${String(trackedWanted.status).replaceAll("_", " ")}. No other order was cancelled.`,
            );
          } else {
            const req = singleWanted ? `order ${singleWanted}` : "the order you specified";
            lines.push(`No order was cancelled because the proposed target did not match ${req}. Please confirm if you would like to cancel ${req}.`);
          }
        } else {
          lines.push("No order was cancelled. Please tell me explicitly which single order ID you would like to cancel.");
        }
      }
    }
  }

  if (lines.length > 0) {
    return [...new Set(lines)].join("\n");
  }

  if (intent?.cancelIntent === "informational") {
    return CANCELLATION_HOWTO_REPLY;
  }
  if (intent?.cancelIntent === "deferred") {
    return CANCELLATION_DEFERRED_REPLY;
  }
  if (intent?.cancelIntent === "retracted") {
    return "Understood — I kept your order as is and no order was cancelled.";
  }
  if (intent?.cancelIntent === "prohibited") {
    return "No order was cancelled.";
  }
  if (intent?.cancelIntent === "ambiguous") {
    return "No order was cancelled. Please confirm explicitly if you want me to cancel a specific order and include its order ID.";
  }

  // Zero authenticated order observations available -> honest uncertainty, NEVER a categorical denial!
  return "I couldn't verify your order status right now. Please check the Orders tab for the latest status.";
}
