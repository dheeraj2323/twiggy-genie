import { useState } from "react";
import {
  localIsoDate,
  logRewardMeal,
  redeemRewardCoupon,
  rupees,
  type CouponTierCode,
  type DietState,
  type MealSlot,
  type RewardsSummary,
  type VegType,
} from "../api.ts";

interface Props {
  summary: RewardsSummary | null;
  dietState: DietState | null;
  loading: boolean;
  onUpdated: (summary: RewardsSummary) => void;
  onRefresh: () => Promise<void>;
  onUseCouponInCart: (couponId: string) => void;
}

const SLOTS: { value: MealSlot; label: string }[] = [
  { value: "breakfast", label: "Breakfast" },
  { value: "lunch", label: "Lunch" },
  { value: "pre_workout", label: "Pre-workout" },
  { value: "post_workout", label: "Post-workout" },
  { value: "dinner", label: "Dinner" },
  { value: "snack", label: "Snack" },
  { value: "other", label: "Other" },
];

function makeKey(prefix: string) {
  const rand = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}:${rand}`;
}

export function RewardsView({ summary, dietState, loading, onUpdated, onRefresh, onUseCouponInCart }: Props) {
  const [logTab, setLogTab] = useState<"twiggy" | "external">("twiggy");
  const [slotByOrder, setSlotByOrder] = useState<Record<string, MealSlot>>({});
  const [extTitle, setExtTitle] = useState("");
  const [extDate, setExtDate] = useState(() => localIsoDate());
  const [extSlot, setExtSlot] = useState<MealSlot>("lunch");
  const [extVeg, setExtVeg] = useState<VegType>("veg");
  const [extJain, setExtJain] = useState(false);
  const [extPrice, setExtPrice] = useState("");

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState("");
  const [err, setErr] = useState("");

  async function handleConfirmOrder(orderId: string, orderDate: string) {
    setErr("");
    setFeedback("");
    setBusyKey(orderId);
    try {
      const slot = slotByOrder[orderId] ?? "dinner";
      const res = await logRewardMeal({
        source: "twiggy_order",
        order_id: orderId,
        meal_date: orderDate,
        meal_slot: slot,
        idempotency_key: makeKey(`order-${orderId}`),
      });
      onUpdated(res.summary);
      const bonus = res.milestones_awarded.map((m) => `+${m.points} (${m.label})`).join(", ");
      setFeedback(
        res.daily_points_awarded > 0
          ? `Confirmed consumed meal! Earned +${res.daily_points_awarded} pts${bonus ? ` + ${bonus}` : ""}.`
          : res.meal.matched_preferences
            ? `Recorded in meal history (daily +20 consistency reward already earned for ${res.meal.meal_date}).`
            : `Recorded in meal history (0 pts — did not match active preferences).`,
      );
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not confirm consumed meal");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleLogExternal(e: React.FormEvent) {
    e.preventDefault();
    setErr("");
    setFeedback("");
    if (!extTitle.trim()) {
      setErr("Please enter a meal name.");
      return;
    }
    const priceNum = extPrice.trim() ? Number(extPrice) : null;
    if (priceNum !== null && (!Number.isInteger(priceNum) || priceNum < 0)) {
      setErr("Meal cost must be a whole number in ₹ (or leave blank).");
      return;
    }
    setBusyKey("external");
    try {
      const res = await logRewardMeal({
        source: "external_self_reported",
        title: extTitle.trim(),
        meal_date: extDate,
        meal_slot: extSlot,
        veg_type: extVeg,
        jain_friendly: extVeg === "veg" ? extJain : false,
        total_price: priceNum,
        idempotency_key: makeKey("ext"),
      });
      onUpdated(res.summary);
      setExtTitle("");
      setExtPrice("");
      const bonus = res.milestones_awarded.map((m) => `+${m.points} (${m.label})`).join(", ");
      setFeedback(
        res.daily_points_awarded > 0
          ? `External meal recorded! Earned +${res.daily_points_awarded} pts${bonus ? ` + ${bonus}` : ""}.`
          : res.meal.matched_preferences
            ? `External meal saved to history (daily +20 consistency reward already earned for ${res.meal.meal_date}).`
            : `External meal saved to history (0 pts — did not match active preferences).`,
      );
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not log external meal");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRedeem(tierCode: CouponTierCode) {
    setErr("");
    setFeedback("");
    setBusyKey(tierCode);
    try {
      const res = await redeemRewardCoupon(tierCode, makeKey(`redeem-${tierCode}`));
      onUpdated(res.summary);
      setFeedback(`Issued coupon ${res.coupon.code} (${rupees(res.coupon.discount_inr)} off orders ≥ ${rupees(res.coupon.min_order_inr)}). Select it in your Cart!`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not redeem coupon");
    } finally {
      setBusyKey(null);
    }
  }

  const activeCoupons = summary?.coupons.filter((c) => c.status === "active") ?? [];
  const pastCoupons = summary?.coupons.filter((c) => c.status !== "active") ?? [];
  const todayMax = summary?.today_date ?? localIsoDate();

  return (
    <section className="rewards-pane" aria-label="Genie Rewards dashboard">
      <div className="rewards-inner">
        <header className="rewards-hero">
          <div className="rewards-hero-top">
            <div>
              <span className="hero-badge">🏆 Backend-Verified Ledger · Healthy Consistency</span>
              <h1>Genie Rewards — Eat Smart, Earn Rewards</h1>
              <p className="explore-sub">
                Earn +20 points once per calendar day when you confirm a meal matching your preferences. Log extra meals anytime for your history — missed days never remove already-earned points.
              </p>
            </div>
            <button type="button" className="btn-outline sm" onClick={() => void onRefresh()} disabled={loading}>
              {loading ? "Refreshing…" : "Refresh"}
            </button>
          </div>

          {summary && (
            <div className="rewards-stats">
              <div className="stat-card accent">
                <span className="muted-xs">Available Points</span>
                <strong className="stat-big">{summary.points_balance.toLocaleString("en-IN")} pts</strong>
              </div>
              <div className="stat-card">
                <span className="muted-xs">Consistency Streak</span>
                <strong className="stat-big">{summary.current_streak_days} {summary.current_streak_days === 1 ? "day" : "days"}</strong>
                <span className="muted-xs">
                  Longest: {summary.longest_streak_days}d
                  {dietState?.active_context?.is_rest_day ? " · Planned rest day today" : ""}
                </span>
              </div>
              <div className="stat-card">
                <span className="muted-xs">Daily +20 Reward ({summary.today_date})</span>
                <strong className={summary.daily_reward_earned_today ? "stat-ok" : "stat-open"}>
                  {summary.daily_reward_earned_today ? "Earned today ✓" : "Available today"}
                </strong>
                <span className="muted-xs">Max 1 daily consistency reward/day</span>
              </div>
              <div className="stat-card">
                <span className="muted-xs">Recorded Meals</span>
                <strong className="stat-big">{summary.total_recorded_meals}</strong>
                <span className="muted-xs">{summary.matched_meals_count} matched preferences</span>
              </div>
            </div>
          )}
        </header>

        {feedback && <p className="toast-inline" role="status">{feedback}</p>}
        {err && <p className="error-banner" role="alert">{err}</p>}

        {loading && !summary ? (
          <div className="state-box">
            <span className="pulse-dot" />
            <p>Loading your Genie Rewards ledger…</p>
          </div>
        ) : summary ? (
          <>
            {/* 1. Meal Logging (Twiggy Order Confirmation vs External Self-Report) */}
            <section className="rewards-card">
              <div className="section-head">
                <div>
                  <h2>Record a Consumed Meal</h2>
                  <span className="muted-xs">
                    Placing a Twiggy order never auto-awards points — confirm consumption once eaten, or log an outside meal.
                  </span>
                </div>
                <div className="view-switch" role="tablist" aria-label="Meal logging source">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={logTab === "twiggy"}
                    className={logTab === "twiggy" ? "active" : ""}
                    onClick={() => setLogTab("twiggy")}
                  >
                    Confirm Twiggy Order ({summary.eligible_orders.length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={logTab === "external"}
                    className={logTab === "external" ? "active" : ""}
                    onClick={() => setLogTab("external")}
                  >
                    Log Outside Meal
                  </button>
                </div>
              </div>

              {logTab === "twiggy" ? (
                summary.eligible_orders.length === 0 ? (
                  <div className="state-box compact">
                    <span>No unlogged Twiggy orders found. Place an order or switch to &ldquo;Log Outside Meal&rdquo;.</span>
                  </div>
                ) : (
                  <div className="eligible-orders-list">
                    {summary.eligible_orders.map((ord) => (
                      <div key={ord.order_id} className="eligible-order-row">
                        <div>
                          <div className="eligible-order-title">
                            <strong>{ord.restaurant_name}</strong>
                            <span className="status-pill ok">Catalog-verified diet</span>
                            <span className="muted-xs">{ord.order_date} · {rupees(ord.total)}</span>
                          </div>
                          <p className="muted-xs">
                            {ord.items.map((i) => `${i.quantity} × ${i.name}`).join(", ")}
                          </p>
                        </div>
                        <div className="eligible-order-actions">
                          <select
                            aria-label={`Meal slot for ${ord.restaurant_name}`}
                            value={slotByOrder[ord.order_id] ?? "dinner"}
                            onChange={(e) => setSlotByOrder((p) => ({ ...p, [ord.order_id]: e.target.value as MealSlot }))}
                          >
                            {SLOTS.map((s) => (
                              <option key={s.value} value={s.value}>{s.label}</option>
                            ))}
                          </select>
                          <button
                            type="button"
                            className="primary sm"
                            disabled={busyKey === ord.order_id}
                            onClick={() => void handleConfirmOrder(ord.order_id, ord.order_date)}
                          >
                            {busyKey === ord.order_id ? "Confirming…" : "Confirm I Ate This"}
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )
              ) : (
                <form className="external-meal-form" onSubmit={(e) => void handleLogExternal(e)}>
                  <p className="diet-honesty-note">
                    ℹ Outside meals are clearly labelled <strong>Self-reported</strong>. Nutritional macros remain unverified and are never fabricated.
                  </p>
                  <div className="two-col">
                    <label>
                      Meal description
                      <input
                        required
                        maxLength={140}
                        placeholder="e.g. Home-cooked Dal Khichdi & Curd"
                        value={extTitle}
                        onChange={(e) => setExtTitle(e.target.value)}
                      />
                    </label>
                    <label>
                      Meal date (max today, up to 7 days back)
                      <input
                        type="date"
                        required
                        max={todayMax}
                        value={extDate}
                        onChange={(e) => setExtDate(e.target.value)}
                      />
                    </label>
                  </div>
                  <div className="three-col">
                    <label>
                      Meal slot
                      <select value={extSlot} onChange={(e) => setExtSlot(e.target.value as MealSlot)}>
                        {SLOTS.map((s) => (
                          <option key={s.value} value={s.value}>{s.label}</option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Diet type (self-reported)
                      <select value={extVeg} onChange={(e) => setExtVeg(e.target.value as VegType)}>
                        <option value="veg">Vegetarian</option>
                        <option value="egg">Contains egg</option>
                        <option value="nonveg">Non-vegetarian</option>
                      </select>
                    </label>
                    <label>
                      Approx. cost (₹, optional)
                      <input
                        type="number"
                        min={0}
                        max={1000000}
                        placeholder="Optional"
                        value={extPrice}
                        onChange={(e) => setExtPrice(e.target.value)}
                      />
                    </label>
                  </div>
                  {extVeg === "veg" && (
                    <label className="check-pill activate-check">
                      <input type="checkbox" checked={extJain} onChange={(e) => setExtJain(e.target.checked)} />
                      <span>Jain-friendly (self-reported)</span>
                    </label>
                  )}
                  <div className="actions">
                    <button type="submit" className="primary sm" disabled={busyKey === "external"}>
                      {busyKey === "external" ? "Saving…" : "Record Self-Reported Meal"}
                    </button>
                  </div>
                </form>
              )}
            </section>

            {/* 2. Consistency Milestones */}
            <section className="rewards-card">
              <div className="section-head">
                <h2>Consistency Milestones</h2>
                <span className="muted-xs">Each milestone is awarded once per account · Planned rest days bridge streaks without penalty</span>
              </div>
              <div className="milestones-grid">
                {summary.milestones.map((m) => {
                  const pct = Math.min(100, Math.round((m.progress_days / m.days) * 100));
                  return (
                    <div key={m.code} className={`milestone-card${m.achieved ? " done" : ""}`}>
                      <div className="milestone-head">
                        <strong>{m.label}</strong>
                        <span className={`status-pill ${m.achieved ? "ok" : "warn"}`}>
                          {m.achieved ? "Achieved ✓" : `+${m.points} pts`}
                        </span>
                      </div>
                      <div className="match-bar">
                        <div className={`match-fill ${m.achieved ? "exact_match" : "close_match"}`} style={{ width: `${pct}%` }} />
                      </div>
                      <span className="muted-xs">
                        {m.achieved ? `Earned +${m.points} pts` : `${m.progress_days} / ${m.days} streak days`}
                      </span>
                    </div>
                  );
                })}
              </div>
            </section>

            {/* 3. Redeem Points for Coupons & My Coupons */}
            <section className="rewards-card">
              <div className="section-head">
                <div>
                  <h2>Redeem Points for Coupons</h2>
                  <span className="muted-xs">
                    Proposed Genie Rewards promotional coupons (valid 30 days, single-use, selectable in Cart before preview/checkout).
                  </span>
                </div>
              </div>

              <div className="coupon-tiers-grid">
                {summary.rules.coupon_tiers.map((tier) => {
                  const canAfford = summary.points_balance >= tier.points;
                  return (
                    <div key={tier.code} className="coupon-tier-card">
                      <div className="coupon-tier-top">
                        <strong>{rupees(tier.discount_inr)} OFF</strong>
                        <span className="count-pill">{tier.points} pts</span>
                      </div>
                      <p className="muted-xs">
                        Min order {rupees(tier.min_order_inr)} · Valid {tier.expiry_days} days
                      </p>
                      <button
                        type="button"
                        className={canAfford ? "primary sm full" : "btn-outline sm full"}
                        disabled={!canAfford || busyKey === tier.code}
                        onClick={() => void handleRedeem(tier.code)}
                      >
                        {busyKey === tier.code
                          ? "Issuing…"
                          : canAfford
                            ? `Redeem ${tier.points} pts`
                            : `Need ${tier.points - summary.points_balance} more pts`}
                      </button>
                    </div>
                  );
                })}
              </div>

              {activeCoupons.length > 0 && (
                <div className="my-coupons-block">
                  <h3>Available Coupons ({activeCoupons.length})</h3>
                  <div className="coupons-list">
                    {activeCoupons.map((c) => (
                      <div key={c.id} className="coupon-item active">
                        <div>
                          <div className="coupon-code-row">
                            <code className="coupon-code">{c.code}</code>
                            <span className="status-pill ok">Active</span>
                          </div>
                          <p className="muted-xs">
                            {rupees(c.discount_inr)} off · Min subtotal {rupees(c.min_order_inr)} · Expires{" "}
                            {new Date(c.expires_at).toLocaleDateString("en-IN")}
                          </p>
                        </div>
                        <button type="button" className="btn-outline sm" onClick={() => onUseCouponInCart(c.id)}>
                          Use in Cart →
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {pastCoupons.length > 0 && (
                <div className="my-coupons-block">
                  <h3>Used &amp; Expired Coupons ({pastCoupons.length})</h3>
                  <div className="coupons-list">
                    {pastCoupons.map((c) => (
                      <div key={c.id} className="coupon-item">
                        <div>
                          <div className="coupon-code-row">
                            <code className="coupon-code">{c.code}</code>
                            <span className={`status-pill ${c.status === "used" ? "warn" : "bad"}`}>{c.status}</span>
                          </div>
                          <p className="muted-xs">
                            {rupees(c.discount_inr)} off · Min {rupees(c.min_order_inr)}
                            {c.used_at ? ` · Used ${new Date(c.used_at).toLocaleDateString("en-IN")}` : ""}
                          </p>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </section>

            {/* 4. Meal History & Points Ledger */}
            <div className="rewards-bottom-grid">
              <section className="rewards-card">
                <h2>Meal History ({summary.recent_meals.length})</h2>
                {summary.recent_meals.length === 0 ? (
                  <p className="muted-xs">No recorded meals yet.</p>
                ) : (
                  <ul className="history-list">
                    {summary.recent_meals.map((m) => (
                      <li key={m.id} className="history-row">
                        <div className="history-row-top">
                          <strong>{m.title}</strong>
                          <span className={`status-pill ${m.points_awarded > 0 ? "ok" : m.matched_preferences ? "warn" : "bad"}`}>
                            {m.points_awarded > 0 ? `+${m.points_awarded} pts` : "0 pts"}
                          </span>
                        </div>
                        <div className="history-badges">
                          <span className="cap-tag">
                            {m.verification_level === "catalog_verified_diet" ? "Catalog-verified diet" : "Self-reported"}
                          </span>
                          <span className="muted-xs">
                            {m.meal_date} · {m.meal_slot.replaceAll("_", " ")}
                          </span>
                        </div>
                        <p className="muted-xs">{m.match_summary}</p>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="rewards-card">
                <h2>Points Ledger ({summary.ledger.length})</h2>
                {summary.ledger.length === 0 ? (
                  <p className="muted-xs">No point transactions yet.</p>
                ) : (
                  <ul className="history-list">
                    {summary.ledger.map((l) => (
                      <li key={l.id} className="history-row">
                        <div className="history-row-top">
                          <span className={l.points_delta >= 0 ? "pts-pos" : "pts-neg"}>
                            {l.points_delta >= 0 ? `+${l.points_delta}` : l.points_delta} pts
                          </span>
                          <span className="muted-xs">Balance: {l.balance_after} pts</span>
                        </div>
                        <p className="muted-xs">{l.note}</p>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          </>
        ) : null}
      </div>
    </section>
  );
}
