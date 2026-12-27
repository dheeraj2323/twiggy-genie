import { rupees, type Restaurant } from "../api.ts";
import { cuisineImage, priceBandLabel } from "../lib/imagery.ts";
import type { RestaurantMatchSummary } from "../lib/matchScore.ts";

interface Props {
  restaurant: Restaurant;
  match?: RestaurantMatchSummary;
  isAlternative?: boolean;
  onViewMenu: (restaurantId: string) => void;
}

export function RestaurantCard({ restaurant, match, onViewMenu }: Props) {
  const isClosed = restaurant.accepting_orders === false || (restaurant.blocked_reasons?.length ?? 0) > 0;
  const priceBand = priceBandLabel(restaurant.price_band);
  const fastestEta =
    restaurant.fastest_eta_minutes ??
    match?.fastestEta ??
    (restaurant.dishes?.length
      ? Math.min(...restaurant.dishes.map((d) => d.eta_minutes).filter((n) => typeof n === "number"))
      : null);

  return (
    <article className={`rest-card${isClosed ? " closed" : ""}`}>
      <div className="card-media">
        <img
          src={cuisineImage(restaurant.cuisine)}
          alt={`${restaurant.cuisine} cuisine at ${restaurant.name}`}
          width={640}
          height={360}
          loading="lazy"
        />
        <span className={`avail-pill ${isClosed ? "closed" : "open"}`}>
          {isClosed ? "Closed / Unavailable" : "Open now"}
        </span>
      </div>

      <div className="rest-body">
        <div className="rest-top">
          <h3>{restaurant.name}</h3>
          {typeof restaurant.rating === "number" && (
            <span className="rating-badge" aria-label={`Rated ${restaurant.rating} out of 5`}>
              ★ {restaurant.rating.toFixed(1)}
            </span>
          )}
        </div>

        <p className="rest-meta">
          <span className="cuisine-tag">{restaurant.cuisine}</span>
          {priceBand && <span>{priceBand}</span>}
          {typeof restaurant.min_price === "number" && (
            <span className="muted-xs">From {rupees(restaurant.min_price)}</span>
          )}
        </p>

        <div className="rest-facts">
          {restaurant.open_hours && <span>🕒 {restaurant.open_hours} IST</span>}
          {fastestEta !== null && Number.isFinite(fastestEta) && <span>⚡ ~{fastestEta} min</span>}
        </div>

        {restaurant.diet_capabilities && (
          <div className="rest-caps">
            {restaurant.diet_capabilities.has_veg && <span className="cap-tag veg">Veg</span>}
            {restaurant.diet_capabilities.has_jain && <span className="cap-tag jain">Jain</span>}
            {restaurant.diet_capabilities.has_nonveg && <span className="cap-tag nonveg">Non-veg</span>}
          </div>
        )}

        {isClosed && restaurant.blocked_reasons?.[0] && (
          <p className="error-inline">{restaurant.blocked_reasons[0].message}</p>
        )}

        {restaurant.warnings?.map((w) => (
          <p key={w.message} className="warn-inline">{w.message}</p>
        ))}

        <div className="rest-foot">
          <button
            type="button"
            className="btn-outline sm"
            onClick={() => onViewMenu(restaurant.restaurant_id)}
          >
            View Menu
          </button>
        </div>
      </div>
    </article>
  );
}
