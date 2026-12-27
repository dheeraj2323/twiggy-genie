// Compact, dismissible Homepage Weather & Time-of-Day Contextual Suggestions card.
// Displays real IST daypart, optional Open-Meteo weather (with CC BY 4.0 attribution),
// and up to 3 grounded open-catalogue dishes without dominating Explore.
import { useCallback, useEffect, useState } from "react";
import {
  getContextualSuggestions,
  rupees,
  type ContextualSuggestionsResult,
  type Profile,
} from "../api.ts";
import { VegMark } from "./DishCard.tsx";

export interface ContextualSuggestionsProps {
  profile: Profile;
  onViewMenu: (restaurantId: string) => void;
  onAskGenie: (prompt: string) => void;
  /** Optional preloaded data for deterministic tests. */
  initialData?: ContextualSuggestionsResult | null;
}

export function ContextualSuggestionsView({
  data,
  loading,
  dismissed,
  onRefresh,
  onDismiss,
  onRestore,
  onViewMenu,
  onAskGenie,
}: {
  data: ContextualSuggestionsResult | null;
  loading: boolean;
  dismissed: boolean;
  onRefresh: () => void;
  onDismiss: () => void;
  onRestore: () => void;
  onViewMenu: (restaurantId: string) => void;
  onAskGenie: (prompt: string) => void;
}) {
  if (dismissed) {
    return (
      <div className="ctx-restore-row">
        <button type="button" className="btn-ghost sm" onClick={onRestore}>
          Show right-now suggestions
        </button>
      </div>
    );
  }

  if (loading && !data) {
    return (
      <section className="ctx-card" aria-label="Good for right now">
        <div className="ctx-head">
          <span className="muted-xs">Loading weather &amp; time suggestions…</span>
        </div>
      </section>
    );
  }

  if (!data) return null;

  const geniePrompt = data.weather
    ? `Suggest something good to eat for ${data.daypart.label.toLowerCase()} in ${data.city} given the current ${data.weather.condition_label.toLowerCase()} weather (${data.weather.temperature_c}°C).`
    : `Suggest something good to eat for ${data.daypart.label.toLowerCase()} in ${data.city} right now.`;

  return (
    <section className="ctx-card" aria-label="Good for right now">
      <div className="ctx-head">
        <div className="ctx-title-wrap">
          <div className="ctx-kicker-row">
            <span className="ctx-badge">{data.daypart.label}</span>
            <span className="muted-xs">{data.daypart.ist_time_label}</span>
            {data.weather && (
              <span className="ctx-weather-pill">
                {data.weather.condition_label} · {data.weather.temperature_c}°C
                {data.weather.is_stale ? " (cached)" : ""}
              </span>
            )}
          </div>
          <h2>{data.headline}</h2>
        </div>

        <div className="ctx-actions">
          <button
            type="button"
            className="btn-outline sm"
            onClick={() => onAskGenie(geniePrompt)}
          >
            Ask Genie
          </button>
          <button
            type="button"
            className="btn-ghost sm"
            disabled={loading}
            onClick={onRefresh}
            aria-label="Refresh contextual suggestions"
            title="Refresh"
          >
            {loading ? "…" : "↻"}
          </button>
          <button
            type="button"
            className="btn-ghost sm"
            onClick={onDismiss}
            aria-label="Dismiss contextual suggestions"
            title="Dismiss"
          >
            ✕
          </button>
        </div>
      </div>

      {data.recommendations.length > 0 ? (
        <div className="ctx-grid">
          {data.recommendations.map((rec) => (
            <article key={rec.dish_id} className="ctx-rec-item">
              <div className="ctx-rec-top">
                <span className="ctx-dish-name">
                  <VegMark type={rec.veg_type} />
                  <strong>{rec.name}</strong>
                </span>
                <span className="ctx-price">{rupees(rec.price)}</span>
              </div>
              <p className="muted-xs">
                {rec.restaurant_name} · {rec.cuisine} · ~{rec.eta_minutes} min
              </p>
              <p className="ctx-reason">{rec.reason}</p>
              <div className="ctx-rec-foot">
                <button
                  type="button"
                  className="btn-outline sm"
                  onClick={() => onViewMenu(rec.restaurant_id)}
                >
                  View Menu
                </button>
              </div>
            </article>
          ))}
        </div>
      ) : (
        <p className="muted-xs ctx-empty">
          {data.empty_reason ?? `No open dishes match your preferences in ${data.city} right now.`}
        </p>
      )}

      {data.weather && (
        <p className="ctx-attribution">
          <a href={data.weather.attribution.url} target="_blank" rel="noreferrer">
            {data.weather.attribution.label}
          </a>
          {" (CC BY 4.0) · Based on your saved city ("}
          {data.city}
          {")"}
        </p>
      )}
    </section>
  );
}

export function ContextualSuggestions({
  profile,
  onViewMenu,
  onAskGenie,
  initialData = null,
}: ContextualSuggestionsProps) {
  const [data, setData] = useState<ContextualSuggestionsResult | null>(initialData);
  const [loading, setLoading] = useState(!initialData);
  const [dismissed, setDismissed] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await getContextualSuggestions({ limit: 3 });
      setData(res);
    } catch {
      // Never block Explore on contextual recommendation errors
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (initialData) return;
    void load();
  }, [load, profile.city, profile.diet, profile.budget, profile.allergens.join(","), initialData]);

  return (
    <ContextualSuggestionsView
      data={data}
      loading={loading}
      dismissed={dismissed}
      onRefresh={() => void load()}
      onDismiss={() => setDismissed(true)}
      onRestore={() => setDismissed(false)}
      onViewMenu={onViewMenu}
      onAskGenie={onAskGenie}
    />
  );
}
