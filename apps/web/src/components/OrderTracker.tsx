import { useState } from "react";
import { cancelOrder, rupees, trackOrder, type Order } from "../api.ts";
import { orderStageLabel } from "../lib/orderLifecycle.ts";

const STAGES: [string, string][] = [
  ["placed", "Order Placed"],
  ["confirmed", orderStageLabel({ status: "confirmed" })],
  ["preparing", "Preparing Food"],
  ["out_for_delivery", "Out for Delivery"],
  ["delivered", "Delivered"],
];

interface Props {
  order: Order;
  onUpdated: (o: Order) => void;
}

export function OrderTracker({ order, onUpdated }: Props) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  async function refreshStatus() {
    setBusy(true);
    setErr("");
    try {
      const fresh = await trackOrder(order.order_id);
      onUpdated(fresh);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not refresh order status");
    } finally {
      setBusy(false);
    }
  }

  async function handleCancel() {
    setBusy(true);
    setErr("");
    try {
      const cancelled = await cancelOrder(order.order_id);
      onUpdated(cancelled);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not cancel order");
    } finally {
      setBusy(false);
    }
  }

  const stageAt = (k: string) => order.history.find((h) => h.status === k)?.at;
  const stages =
    order.status === "cancelled"
      ? [...STAGES.filter(([k]) => stageAt(k)), ["cancelled", "Cancelled"] as [string, string]]
      : STAGES;

  return (
    <section className="side-card order-card" aria-label="Order tracking">
      <div className="side-card-head">
        <h2>Order Tracking</h2>
        <span className={`status-pill ${order.status === "cancelled" ? "bad" : order.status === "delivered" ? "ok" : "warn"}`}>
          {orderStageLabel(order, true)}
        </span>
      </div>

      <div className="order-meta">
        <strong>{order.restaurant.name}</strong>
        <span>{rupees(order.total)}</span>
      </div>

      {typeof order.discount_inr === "number" && order.discount_inr > 0 && (
        <p className="order-discount-line">
          <span>
            Subtotal {rupees(order.subtotal ?? order.total + order.discount_inr)} · Coupon <code>{order.coupon_code}</code>{" "}
            −{rupees(order.discount_inr)}
          </span>
          {order.coupon_restored && <span className="status-pill ok">Coupon restored</span>}
        </p>
      )}

      <p className="muted-xs">
        Order ID: <code>{order.order_id.slice(0, 8)}…</code>
        {order.minutes_remaining !== null && ` · About ${order.minutes_remaining} min remaining`}
      </p>
      <p className="muted-xs">Deliver to: {order.delivery_to.label}</p>

      <ul className="order-items-mini">
        {order.items.map((i) => (
          <li key={i.dish_id}>
            <span>{i.quantity} × {i.name}</span>
            {typeof i.unit_price === "number" && <span>{rupees(i.unit_price * i.quantity)}</span>}
          </li>
        ))}
      </ul>

      <ol className="timeline">
        {stages.map(([k, label]) => {
          const ts = stageAt(k);
          const current = order.status === k;
          return (
            <li key={k} className={`${ts ? "done" : ""}${current ? " current" : ""}`} aria-current={current ? "step" : undefined}>
              <span className="tl-label">{label}</span>
              {ts && (
                <time dateTime={ts}>
                  {new Date(ts).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" })}
                </time>
              )}
            </li>
          );
        })}
      </ol>

      {err && <p className="error-banner" role="alert">{err}</p>}

      <div className="actions">
        <button type="button" className="btn-outline sm" disabled={busy} onClick={() => void refreshStatus()}>
          {busy ? "Checking…" : "Refresh status"}
        </button>
        {order.can_cancel && (
          <button type="button" className="btn-danger sm" disabled={busy} onClick={() => void handleCancel()}>
            Cancel order
          </button>
        )}
      </div>
    </section>
  );
}
