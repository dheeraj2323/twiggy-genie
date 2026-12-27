import type { Order, OrderStage, ToolEvent } from "../api.ts";
import type { ChatTurn } from "./chatTypes.ts";

const labels: Record<NonNullable<OrderStage["lifecycle_status"]>, string> = {
  PLACED: "Order Placed",
  ACCEPTED: "Accepted",
  PREPARING: "Preparing",
  OUT_FOR_DELIVERY: "Out for Delivery",
  DELIVERED: "Delivered",
  CANCELLED: "Cancelled",
};

/** Keep old order cards readable and never let a conflicting alias override status. */
export function orderStageLabel({ status, lifecycle_status }: OrderStage, compact = false): string {
  if (compact && status !== "confirmed") return status.replaceAll("_", " ");
  const legacy = status === "confirmed" ? "ACCEPTED" : status.toUpperCase();
  if (lifecycle_status && lifecycle_status === legacy) return labels[lifecycle_status];
  return Object.hasOwn(labels, legacy) ? labels[legacy as keyof typeof labels] : status.replaceAll("_", " ");
}

export function isActiveOrder(o: Order): boolean {
  return o.status !== "delivered" && o.status !== "cancelled";
}

/** Replace only an earlier snapshot of the same order, not the other cards. */
export function upsertOrder(orders: Order[], next: Order): Order[] {
  const index = orders.findIndex(o => o.order_id === next.order_id);
  return index < 0 ? [...orders, next] : orders.map((o, i) => i === index ? next : o);
}

export function withOrder(turn: ChatTurn, order: Order, offerCancellation = false): ChatTurn {
  const current = turn.orders ?? (turn.order ? [turn.order] : []);
  const choices = (turn.cancelChoices ?? []).filter(id => id !== order.order_id);
  if (offerCancellation && order.can_cancel) choices.push(order.order_id);
  return { ...turn, order, orders: upsertOrder(current, order), cancelChoices: choices };
}

// Only the current complete response can offer an action. A newer tracking
// update can withdraw it. Server-side authorization is repeated on every click.
export function cancellationCommand(turn: ChatTurn, card: Order, latest: Order[], active: boolean) {
  if (!active || turn.error || !turn.cancelChoices?.includes(card.order_id)) return null;
  const order = latest.find(o => o.order_id === card.order_id);
  if (!order?.can_cancel || !card.can_cancel || !["placed", "confirmed"].includes(order.status)) return null;
  return "Cancel order " + card.order_id;
}

export function sidebarOrders(orders: Order[]): Order[] {
  const sorted = [...orders].sort((a, b) => Date.parse(b.placed_at) - Date.parse(a.placed_at));
  const active = sorted.filter(isActiveOrder);
  return active.length ? active : sorted.slice(0, 1);
}

/** Rebuild published tracking cards only from the same turn's successful, matching reads. */
export function restoredTrackingCards(text: string, tools: ToolEvent[]): Order[] {
  let cards: Order[] = [];
  for (const tool of tools) {
    if (!tool.ok || tool.name !== "track_order") continue;
    const o: Order = tool.result;
    if (!o?.order_id || !text.includes(o.order_id) || (tool.args?.order_id && tool.args.order_id !== o.order_id)) continue;
    if (!o.restaurant?.name || !Array.isArray(o.items) || !o.delivery_to?.label || !Array.isArray(o.history)) continue;
    cards = upsertOrder(cards, o);
  }
  return cards;
}
