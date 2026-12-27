import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { Order } from "../src/api.ts";
import { OrderTracker } from "../src/components/OrderTracker.tsx";
import { orderStageLabel } from "../src/lib/orderLifecycle.ts";

const base: Order = {
  order_id: "10101010-0000-4000-8000-000000000001", status: "confirmed",
  restaurant: { name: "Restaurant" }, items: [], total: 150, delivery_to: { label: "Home" },
  placed_at: "2026-12-22T15:00:00Z", minutes_remaining: 15, can_cancel: true,
  history: [{ status: "placed", at: "2026-12-22T15:00:00Z" }, { status: "confirmed", at: "2026-12-22T15:01:00Z" }],
};
const render = (order: Order) => renderToStaticMarkup(<OrderTracker order={order} onUpdated={() => {}} />);
it("renders the order card stage for old history while keeping the stored status authoritative", () => {
  expect(base.history.map(h => orderStageLabel(h))).toEqual(["Order Placed", "Accepted"]);
  expect(orderStageLabel({ status: "placed", lifecycle_status: "ACCEPTED" })).toBe("Order Placed");
  expect(orderStageLabel({ status: "confirmed", lifecycle_status: "ACCEPTED" })).toBe("Accepted");
});

it("shows preparation as current and preserves acceptance in the completed steps", () => {
  const html = render({ ...base, status: "preparing", lifecycle_status: "PREPARING", can_cancel: false,
    history: [...base.history, { status: "preparing", lifecycle_status: "PREPARING", at: "2026-12-22T15:03:00Z" }] });
  expect(html).toMatch(/aria-current="step"><span class="tl-label">Preparing Food/);
  expect(html).toMatch(/Accepted[^<]*<\/span><time/i);
  expect(html).not.toMatch(/confirmed|Cancel order/i);
});
it.each([true, false])("renders Accepted for the current step and pill, with or without the new fields (%s)", modern => {
  const html = render(modern ? { ...base, lifecycle_status: "ACCEPTED", history: [
    { ...base.history[0], lifecycle_status: "PLACED" }, { ...base.history[1], lifecycle_status: "ACCEPTED" },
  ] } : base);
  expect(html).toMatch(/class="status-pill warn">Accepted</);
  expect(html).toMatch(/aria-current="step"><span class="tl-label">[^<]*Accepted/);
  expect(html).not.toMatch(/confirmed/i);
  expect(html).toContain("Cancel order");
});
it("retains the accepted timestamp after cancellation without offering another cancellation", () => {
  const html = render({ ...base, status: "cancelled", lifecycle_status: "CANCELLED", can_cancel: false, minutes_remaining: null,
    history: [...base.history, { status: "cancelled", lifecycle_status: "CANCELLED", at: "2026-12-22T15:02:00Z" }] });
  expect(html).toMatch(/Accepted[^<]*<\/span><time dateTime="2026-12-22T15:01:00Z"/i);
  expect(html).toMatch(/aria-current="step"><span class="tl-label">Cancelled/);
  expect(html).not.toMatch(/confirmed|Cancel order|Preparing Food/i);
});
