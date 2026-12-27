import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { Order, ToolEvent } from "../src/api.ts";
import { OrderTracker } from "../src/components/OrderTracker.tsx";
import type { ChatTurn } from "../src/lib/chatTypes.ts";
import { cancellationCommand, restoredTrackingCards, sidebarOrders, upsertOrder, withOrder } from "../src/lib/orderLifecycle.ts";
import { formatSpokenText } from "../src/lib/voiceSpeech.ts";

const a: Order = {
  order_id: "11111111-0000-4000-8000-000000000001", status: "confirmed", lifecycle_status: "ACCEPTED",
  restaurant: { name: "Chaat Hub" }, items: [{ dish_id: "D1", quantity: 1, name: "Lemon Rice" }],
  total: 231, delivery_to: { label: "Home" }, placed_at: "2026-12-22T15:00:00Z",
  minutes_remaining: 17, can_cancel: true, history: [],
};
const b: Order = {
  ...a, order_id: "22222222-0000-4000-8000-000000000002", status: "placed", lifecycle_status: "PLACED",
  placed_at: "2026-12-22T15:01:00Z", minutes_remaining: 23,
};
const done: Order = { ...b, status: "delivered", lifecycle_status: "DELIVERED", minutes_remaining: null, can_cancel: false };
const tool = (o: Order): ToolEvent => ({ name: "track_order", args: { order_id: o.order_id }, result: o, ok: true, latency_ms: 1 });

it("keeps multiple cards in one chat turn and updates only the matching ID", () => {
  const turn: ChatTurn = { id: 4, who: "genie", tools: [] };
  const both = withOrder(withOrder(turn, a), b);
  expect(both.orders).toEqual([a, b]);
  expect(both.order).toBe(b);
  expect(withOrder(both, done).orders).toEqual([a, done]);
  expect(withOrder({ ...turn, order: a }, b).orders).toEqual([a, b]);
  expect(both.orders).toEqual([a, b]);
});

it("restores only successful verified results published in the message for that turn", () => {
  const text = [a.order_id, b.order_id].join(" ");
  expect(restoredTrackingCards(text, [tool(a), tool(b), tool(b)])).toEqual([a, b]);
  expect(restoredTrackingCards(text, [{ ...tool(a), ok: false }, { ...tool(b), args: { order_id: a.order_id } }])).toEqual([]);
  expect(restoredTrackingCards(a.order_id, [tool(a), tool(b)])).toEqual([a]);
});

it("tracks each active order independently and keeps the latest when both finish", () => {
  const trackers = sidebarOrders([a, b]);
  expect(trackers).toEqual([b, a]);
  const html = renderToStaticMarkup(<>{trackers.map(o => <OrderTracker key={o.order_id} order={o} onUpdated={vi.fn()} />)}</>);
  for (const o of trackers) {
    expect(html).toContain(o.order_id.slice(0, 8));
    expect(html).toContain(o.minutes_remaining + " min remaining");
  }
  expect(html).toContain("Accepted");
  expect(html.match(/Cancel order/g)).toHaveLength(2);
  expect(sidebarOrders(upsertOrder(trackers, done))).toEqual([a]);
  expect(sidebarOrders([{ ...done, order_id: a.order_id, placed_at: a.placed_at }, done])).toEqual([done]);
  expect(sidebarOrders([])).toEqual([]);
});

it("speaks both statuses and ETAs without reading the IDs aloud", () => {
  const text = "You have 2 active orders.\nOrder 1 from Chaat Hub is accepted. About 17 min remaining. Order ID: " +
    a.order_id + ".\nOrder 2 from Chaat Hub is placed. About 23 min remaining. Order ID: " + b.order_id + ".";
  const spoken = formatSpokenText(text);
  expect(spoken).toMatch(/Order 1.*accepted.*17 minutes.*Order 2.*placed.*23 minutes/);
  expect(spoken).not.toContain(a.order_id);
  expect(spoken).not.toContain(b.order_id);
});

it("offers a new exact-ID command only for the selected current cancellable card", () => {
  const turn = withOrder(withOrder({ id: 2, who: "genie", tools: [] }, a, true), b, true);
  expect(cancellationCommand(turn, a, [b, a], true)).toBe("Cancel order " + a.order_id);
  expect(cancellationCommand(turn, b, [b, a], true)).toBe("Cancel order " + b.order_id);
  expect(cancellationCommand(turn, b, [a, done], true)).toBeNull();
  expect(cancellationCommand(turn, b, [a, b], false)).toBeNull();
  expect(cancellationCommand({ ...turn, error: true }, b, [b], true)).toBeNull();
  expect(cancellationCommand(withOrder(turn, b), b, [b], true)).toBeNull();
  expect(cancellationCommand({ ...turn, cancelChoices: undefined }, a, [a], true)).toBeNull();
});
