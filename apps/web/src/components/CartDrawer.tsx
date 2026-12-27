import { useEffect, useState } from "react";
import {
  ApiError,
  checkoutPlace,
  checkoutPreview,
  getCheckoutCoupons,
  rupees,
  type Cart,
  type CheckoutCoupon,
  type Order,
  type Preview,
  type Profile,
} from "../api.ts";
import { VegMark } from "./DishCard.tsx";

interface Props {
  cart: Cart | null;
  profile: Profile;
  busy: boolean;
  cartFeedback: string;
  preferredCouponId?: string | null;
  couponRefreshKey?: number;
  onSetQty: (dishId: string, qty: number) => Promise<void>;
  onRemove: (dishId: string) => Promise<void>;
  onClear: () => Promise<void>;
  onOrderPlaced: (order: Order) => void;
  onRefresh: () => Promise<void>;
}

export function CartDrawer({
  cart,
  profile,
  busy,
  cartFeedback,
  preferredCouponId,
  couponRefreshKey = 0,
  onSetQty,
  onRemove,
  onClear,
  onOrderPlaced,
  onRefresh,
}: Props) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [bigStep, setBigStep] = useState(false);
  const [checkoutBusy, setCheckoutBusy] = useState(false);
  const [checkoutErr, setCheckoutErr] = useState("");
  const [secsLeft, setSecsLeft] = useState(0);
  const [coupons, setCoupons] = useState<CheckoutCoupon[]>([]);
  const [selectedCouponId, setSelectedCouponId] = useState<string>("");

  // Invalidate local preview whenever cart items, subtotal, or constraints change
  const cartSig = cart
    ? `${cart.restaurant?.name ?? ""}:${cart.total}:${cart.max_total ?? ""}:${cart.max_eta_minutes ?? ""}:${cart.items
        .map((i) => `${i.dish_id}x${i.quantity}`)
        .join(",")}`
    : "";

  useEffect(() => {
    setPreview(null);
    setBigStep(false);
    setCheckoutErr("");
  }, [cartSig, selectedCouponId]);

  useEffect(() => {
    let alive = true;
    getCheckoutCoupons()
      .then((res) => {
        if (!alive) return;
        setCoupons(res.coupons);
        setSelectedCouponId((cur) => {
          if (cur && res.coupons.some((c) => c.id === cur && c.eligible)) return cur;
          return "";
        });
      })
      .catch(() => {
        if (alive) setCoupons([]);
      });
    return () => {
      alive = false;
    };
  }, [cartSig, couponRefreshKey]);

  useEffect(() => {
    if (!preferredCouponId) return;
    const match = coupons.find((c) => c.id === preferredCouponId && c.eligible);
    if (match) setSelectedCouponId(match.id);
  }, [preferredCouponId, coupons]);

  useEffect(() => {
    if (!preview) return;
    const calc = () => Math.max(0, Math.ceil((new Date(preview.expires_at).getTime() - Date.now()) / 1000));
    setSecsLeft(calc());
    const t = setInterval(() => setSecsLeft(calc()), 1000);
    return () => clearInterval(t);
  }, [preview]);

  const activeCoupon = coupons.find((c) => c.id === selectedCouponId && c.eligible) ?? null;

  async function handlePreview() {
    setCheckoutErr("");
    setCheckoutBusy(true);
    try {
      const p = await checkoutPreview(activeCoupon ? { coupon_id: activeCoupon.id } : {});
      setPreview(p);
      setBigStep(false);
    } catch (e) {
      setCheckoutErr(e instanceof Error ? e.message : "Could not preview order");
      await onRefresh();
    } finally {
      setCheckoutBusy(false);
    }
  }

  async function handleConfirm() {
    if (!preview?.confirmation_id) return;
    setCheckoutErr("");
    setCheckoutBusy(true);
    try {
      const placed = await checkoutPlace(preview.confirmation_id, bigStep);
      setPreview(null);
      setBigStep(false);
      setSelectedCouponId("");
      onOrderPlaced(placed);
      await onRefresh();
    } catch (e) {
      if (e instanceof ApiError && e.code === "BIG_ORDER_ACK_REQUIRED") {
        setBigStep(true);
        setCheckoutErr("");
      } else {
        setCheckoutErr(e instanceof Error ? e.message : "Order placement failed");
        if (
          e instanceof ApiError &&
          ["CONFIRMATION_EXPIRED", "CONFIRMATION_CART_MISMATCH", "COUPON_ALREADY_USED", "COUPON_EXPIRED"].includes(e.code)
        ) {
          setPreview(null);
          setBigStep(false);
          if (e.code.startsWith("COUPON_")) setSelectedCouponId("");
        }
        await onRefresh();
      }
    } finally {
      setCheckoutBusy(false);
    }
  }

  // Budget enforcement ALWAYS checks pre-discount subtotal (coupons never bypass budget caps).
  const applicableBudget = cart?.max_total ?? profile.budget ?? null;
  const isHardCap = cart?.max_total != null;
  const remaining = applicableBudget !== null && cart ? applicableBudget - cart.total : null;
  const budgetPct = applicableBudget && cart ? Math.min(100, Math.round((cart.total / applicableBudget) * 100)) : 0;

  const displaySubtotal = cart?.total ?? 0;
  const displayDiscount = activeCoupon ? activeCoupon.preview_discount_inr : 0;
  const displayPayable = Math.max(0, displaySubtotal - displayDiscount);

  const previewSubtotal = preview?.subtotal ?? preview?.total ?? 0;
  const previewDiscount = preview?.discount_inr ?? 0;
  const previewPayable = preview?.final_total ?? preview?.total ?? 0;

  return (
    <section className="side-card" aria-label="Shopping cart">
      <div className="side-card-head">
        <h2>Your Cart</h2>
        {cart?.item_count ? <span className="count-pill">{cart.item_count} {cart.item_count === 1 ? "item" : "items"}</span> : null}
      </div>

      {cartFeedback && <p className="toast-inline" role="status">{cartFeedback}</p>}

      {!cart?.items.length ? (
        <div className="empty-side">
          <p className="empty-icon" aria-hidden="true">🛒</p>
          <p>Your cart is empty.</p>
          <span className="muted-xs">Explore restaurants manually or ask Genie to add dishes to your cart.</span>
        </div>
      ) : (
        <>
          <div className="cart-rest-bar">
            <div>
              <strong>{cart.restaurant?.name}</strong>
              <span className="muted-xs">{cart.restaurant?.cuisine} · Single restaurant per cart</span>
            </div>
            <button type="button" className="link-btn danger sm" disabled={busy || checkoutBusy} onClick={() => void onClear()}>
              Clear
            </button>
          </div>

          <ul className="cart-lines">
            {cart.items.map((item) => (
              <li key={item.dish_id} className="cart-line">
                <div className="cart-line-top">
                  <span className="cart-dish-name">
                    <VegMark type={item.veg_type} />
                    {item.name}
                  </span>
                  <button
                    type="button"
                    className="icon-remove"
                    disabled={busy || checkoutBusy}
                    aria-label={`Remove ${item.name}`}
                    onClick={() => void onRemove(item.dish_id)}
                  >
                    ✕
                  </button>
                </div>
                <div className="cart-line-bottom">
                  <span className="muted-xs">{rupees(item.unit_price)} each</span>
                  <div className="qty-ctrl">
                    <button
                      type="button"
                      disabled={busy || checkoutBusy}
                      aria-label={`Decrease quantity of ${item.name}`}
                      onClick={() => void onSetQty(item.dish_id, item.quantity - 1)}
                    >
                      −
                    </button>
                    <span>{item.quantity}</span>
                    <button
                      type="button"
                      disabled={busy || checkoutBusy}
                      aria-label={`Increase quantity of ${item.name}`}
                      onClick={() => void onSetQty(item.dish_id, item.quantity + 1)}
                    >
                      +
                    </button>
                  </div>
                  <strong className="line-total">{rupees(item.line_total)}</strong>
                </div>
              </li>
            ))}
          </ul>

          {/* Genie Rewards Coupon Selector */}
          {coupons.length > 0 && (
            <div className="cart-coupon-box">
              <label>
                <span>🏆 Apply Genie Rewards Coupon</span>
                <select
                  aria-label="Select Genie Rewards coupon"
                  disabled={busy || checkoutBusy}
                  value={selectedCouponId}
                  onChange={(e) => setSelectedCouponId(e.target.value)}
                >
                  <option value="">No coupon applied</option>
                  {coupons.map((c) => (
                    <option key={c.id} value={c.id} disabled={!c.eligible}>
                      {c.code} — {rupees(c.discount_inr)} off (min {rupees(c.min_order_inr)})
                      {!c.eligible && c.reason ? ` · ${c.reason}` : ""}
                    </option>
                  ))}
                </select>
              </label>
              {activeCoupon && (
                <p className="coupon-applied-note">
                  ✓ {activeCoupon.code} saves {rupees(activeCoupon.preview_discount_inr)} (validated again at placement)
                </p>
              )}
            </div>
          )}

          <div className="cart-totals">
            <div className="total-row">
              <span>Subtotal</span>
              <strong>{rupees(displaySubtotal)}</strong>
            </div>
            {displayDiscount > 0 && activeCoupon && (
              <>
                <div className="total-row discount">
                  <span>Coupon ({activeCoupon.code})</span>
                  <strong>−{rupees(displayDiscount)}</strong>
                </div>
                <div className="total-row payable">
                  <span>Final Payable</span>
                  <strong>{rupees(displayPayable)}</strong>
                </div>
              </>
            )}
            {cart.eta && (
              <p className="muted-xs">
                ⚡ ~{cart.eta.minutes} min ({cart.eta.prep_minutes}m prep + {cart.eta.travel_minutes}m travel) · {cart.delivery_to.label}
              </p>
            )}
            {cart.max_eta_minutes && <p className="muted-xs">🛡 ETA limit: {cart.max_eta_minutes} min</p>}
          </div>

          {applicableBudget !== null && remaining !== null && (
            <div className={`budget-box${remaining < 0 ? " over" : ""}`}>
              <div className="budget-row">
                <span>{isHardCap ? "🛡 Hard budget limit" : "Usual budget"}: {rupees(applicableBudget)}</span>
                <strong>
                  {remaining >= 0 ? `${rupees(remaining)} left` : `${rupees(Math.abs(remaining))} over`}
                </strong>
              </div>
              <div className="budget-bar">
                <div className={`budget-fill${remaining < 0 ? " over" : ""}`} style={{ width: `${budgetPct}%` }} />
              </div>
            </div>
          )}

          {cart.blocked_reasons.map((b) => (
            <p key={b.message} className="error-banner" role="alert">{b.message}</p>
          ))}
          {[...new Set(cart.warnings.map((w) => w.message))].map((w) => (
            <p key={w} className="warn-inline">{w}</p>
          ))}
          {checkoutErr && <p className="error-banner" role="alert">{checkoutErr}</p>}

          {!preview ? (
            <div className="cart-actions">
              <button
                type="button"
                className="primary full"
                disabled={busy || checkoutBusy || cart.blocked_reasons.length > 0}
                onClick={() => void handlePreview()}
              >
                {checkoutBusy ? "Validating cart…" : "Preview Order"}
              </button>
            </div>
          ) : (
            <div className={`checkout-preview${bigStep ? " big" : ""}`} role="region" aria-label="Order confirmation">
              <div className="preview-badge-row">
                <span className={`status-pill ${bigStep ? "warn" : "ok"}`}>
                  {bigStep ? "Large-Order Acknowledgement Required" : "Preview Ready · Not Placed Yet"}
                </span>
                <span className="muted-xs">
                  {secsLeft > 0 ? `${Math.floor(secsLeft / 60)}:${String(secsLeft % 60).padStart(2, "0")}` : "Expired"}
                </span>
              </div>

              <div className="preview-price-breakdown">
                <div><span>Subtotal</span><span>{rupees(previewSubtotal)}</span></div>
                {previewDiscount > 0 && preview.coupon && (
                  <div className="pts-pos"><span>Coupon ({preview.coupon.code})</span><span>−{rupees(previewDiscount)}</span></div>
                )}
                <div className="preview-final-row"><strong>Final Payable</strong><strong>{rupees(previewPayable)}</strong></div>
              </div>

              {bigStep ? (
                <p className="big-warn">
                  Order subtotal is <strong>{rupees(previewSubtotal)}</strong> (above ₹2,000; final payable{" "}
                  <strong>{rupees(previewPayable)}</strong>). Nothing has been placed yet. Click below once more to explicitly acknowledge and place your order.
                </p>
              ) : (
                <p className="muted-xs">
                  Confirming will place {preview.item_count} {preview.item_count === 1 ? "item" : "items"} from{" "}
                  <strong>{preview.restaurant?.name}</strong> for <strong>{rupees(previewPayable)}</strong>.
                </p>
              )}
              <div className="actions">
                <button
                  type="button"
                  className="primary full"
                  disabled={checkoutBusy || secsLeft === 0}
                  onClick={() => void handleConfirm()}
                >
                  {checkoutBusy
                    ? "Placing order…"
                    : bigStep
                      ? `Acknowledge ${rupees(previewSubtotal)} & Place (${rupees(previewPayable)})`
                      : `Confirm & Place Order (${rupees(previewPayable)})`}
                </button>
                <button
                  type="button"
                  className="btn-ghost sm"
                  disabled={checkoutBusy}
                  onClick={() => {
                    setPreview(null);
                    setBigStep(false);
                  }}
                >
                  Cancel preview
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
