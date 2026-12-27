import { useState } from "react";
import { rupees, type Dish } from "../api.ts";
import { dishImage } from "../lib/imagery.ts";
import type { CriterionStatus, DishMatchResult } from "../lib/matchScore.ts";
import { formatAllergen } from "../lib/requirements.ts";

const STATUS_BADGE: Record<CriterionStatus, { text: string; cls: string }> = {
  match: { text: "Match", cls: "ok" },
  partial: { text: "Partial", cls: "partial" },
  not_matched: { text: "Not matched", cls: "bad" },
  unverified: { text: "Unverified", cls: "unverified" },
};

export function VegMark({ type }: { type: Dish["veg_type"] }) {
  const label = { veg: "Vegetarian", egg: "Contains egg", nonveg: "Non-vegetarian" }[type];
  return <span className={`mark ${type}`} role="img" aria-label={label} title={label} />;
}

interface Props {
  dish: Dish;
  restaurantName: string;
  cuisine?: string;
  match?: DishMatchResult;
  hideMatchSummary?: boolean;
  showNutritionUnverified?: boolean;
  adding?: boolean;
  addedRecently?: boolean;
  onAdd: (dish: Dish) => void;
  onViewMenu?: () => void;
}

export function DishCard({
  dish,
  restaurantName,
  cuisine,
  match,
  hideMatchSummary = false,
  showNutritionUnverified,
  adding,
  addedRecently,
  onAdd,
  onViewMenu,
}: Props) {
  const [showWhy, setShowWhy] = useState(false);
  const [failedPhoto, setFailedPhoto] = useState<string | null>(null);
  const photo = dishImage(dish.name, cuisine);
  const blocked = dish.orderable === false || dish.is_available === false || (match && !match.eligible);
  const blockedReason = dish.blocked_reasons?.[0]?.message ?? match?.exclusionReasons[0];

  const allergenText =
    dish.allergens === null || dish.allergens === undefined
      ? "Allergens: Unverified"
      : dish.allergens.length > 0
        ? `Contains: ${dish.allergens.map(formatAllergen).join(", ")}`
        : "No allergens listed";

  return (
    <article className={`dish-card${blocked ? " blocked" : ""}`}>
      <div className="dish-media">
        {photo && photo !== failedPhoto ? (
          <img key={photo} src={photo} alt={dish.name} title="AI-generated dish image"
            width={464} height={260} loading="lazy" decoding="async" onError={() => setFailedPhoto(photo)} />
        ) : (
          <span className="dish-photo-unavailable">Photo unavailable</span>
        )}
        <div className="dish-badges-top">
          <span className={`diet-pill ${dish.veg_type}`}>
            <VegMark type={dish.veg_type} />
            {dish.veg_type === "veg" ? "Veg" : dish.veg_type === "egg" ? "Egg" : "Non-veg"}
          </span>
          {dish.jain_friendly && <span className="diet-pill jain">Jain</span>}
        </div>
      </div>

      <div className="dish-body">
        <div className="dish-header">
          <div>
            <h4>{dish.name}</h4>
            <p className="dish-rest">
              {onViewMenu ? (
                <button type="button" className="link-btn" onClick={onViewMenu}>{restaurantName}</button>
              ) : (
                restaurantName
              )}
              {typeof dish.rating === "number" && <span className="dish-rating"> · ★ {dish.rating.toFixed(1)}</span>}
            </p>
          </div>
          <span className="dish-price">{rupees(dish.price)}</span>
        </div>

        <div className="dish-specs">
          <span>
            {typeof dish.spice_level === "number"
              ? dish.spice_level === 0
                ? "Mild · 0/5"
                : `🌶 ${dish.spice_level}/5`
              : "Spice: Unverified"}
          </span>
          {typeof dish.eta_minutes === "number" && <span>⚡ ~{dish.eta_minutes} min</span>}
        </div>

        <p className={`dish-allergen${dish.allergens === null ? " unverified" : ""}`}>{allergenText}</p>
        {showNutritionUnverified && (
          <p className="dish-nutrition-note">Nutrition (calories / protein): Not available (Unverified)</p>
        )}

        {dish.warnings?.map((w) => (
          <p key={w.message} className="warn-inline">{w.message}</p>
        ))}

        {match && !hideMatchSummary && (
          <div className={`match-box ${match.tier}`}>
            <div className="match-head">
              <span className={`tier-badge ${match.tier}`}>{match.tierLabel}</span>
              {match.scoreAvailable && match.score !== null ? (
                <strong className="match-pct">{match.score}% Match</strong>
              ) : (
                <span className="match-na">{match.eligible ? "Verified safe" : "Excluded"}</span>
              )}
            </div>

            {match.scoreAvailable && match.score !== null && (
              <div className="match-bar" role="progressbar" aria-valuenow={match.score} aria-valuemin={0} aria-valuemax={100}>
                <div className={`match-fill ${match.tier}`} style={{ width: `${match.score}%` }} />
              </div>
            )}

            <p className="match-explain">{match.explanation}</p>
            {match.scoreNote && !match.scoreAvailable && <p className="muted-xs">{match.scoreNote}</p>}

            {(match.softChecks.length > 0 || match.hardChecks.length > 0) && (
              <div className="match-toggle">
                <button type="button" className="link-btn sm" onClick={() => setShowWhy((v) => !v)}>
                  {showWhy ? "Hide breakdown ▲" : "Why this score? ▼"}
                </button>
              </div>
            )}

            {showWhy && (
              <ul className="match-breakdown">
                {match.hardChecks
                  .filter((c) => !["open_status", "availability", "city"].includes(c.key) || c.status !== "match")
                  .map((c) => {
                    const b = STATUS_BADGE[c.status];
                    return (
                      <li key={c.key}>
                        <span>🛡 {c.label}</span>
                        <span className={`crit-pill ${b.cls}`} title={c.detail}>{b.text}</span>
                      </li>
                    );
                  })}
                {match.softChecks.map((c) => {
                  const b = STATUS_BADGE[c.status];
                  return (
                    <li key={c.key}>
                      <span>{c.label}</span>
                      <span className={`crit-pill ${b.cls}`} title={c.detail}>{b.text}</span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

        {blocked && blockedReason && <p className="blocked-reason">{blockedReason}</p>}

        <div className="dish-foot">
          <button
            type="button"
            className={addedRecently ? "btn-added sm" : "primary sm"}
            disabled={blocked || adding}
            onClick={() => onAdd(dish)}
            aria-label={`Add ${dish.name} from ${restaurantName} to cart`}
          >
            {adding ? "Adding…" : addedRecently ? "Added ✓" : blocked ? "Unavailable" : "+ Add to Cart"}
          </button>
        </div>
      </div>
    </article>
  );
}
