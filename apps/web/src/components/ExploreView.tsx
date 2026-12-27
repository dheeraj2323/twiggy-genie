import { useCallback, useEffect, useMemo, useState } from "react";
import {
  discoverRestaurants,
  rupees,
  type ActiveDietContext,
  type DietState,
  type DiscoverParams,
  type DiscoverResult,
  type Dish,
  type Profile,
} from "../api.ts";
import type { ChatTurn } from "../lib/chatTypes.ts";
import { buildBrowseRequirements, scoreDish, scoreRestaurant } from "../lib/matchScore.ts";
import { formatAllergen } from "../lib/requirements.ts";
import { ContextualSuggestions } from "./ContextualSuggestions.tsx";
import { DishCard } from "./DishCard.tsx";
import { FloatingGenieWidget } from "./FloatingGenieWidget.tsx";
import { RestaurantCard } from "./RestaurantCard.tsx";
import type { VoiceController } from "./VoiceAssistantBar.tsx";
import { DIETS } from "./WelcomeScreen.tsx";

export interface ExploreFilters {
  query: string;
  cuisine: string;
  dietFilter: DietFilter;
  openOnly: boolean;
  budgetFriendly: boolean;
  rating4Plus: boolean;
  maxPrice: number | null;
  maxEta: number | null;
  sort: SortOption;
}

export const DEFAULT_EXPLORE_FILTERS: ExploreFilters = {
  query: "",
  cuisine: "",
  dietFilter: "all",
  openOnly: false,
  budgetFriendly: false,
  rating4Plus: false,
  maxPrice: null,
  maxEta: null,
  sort: "rating",
};

export function countSecondaryFilters(f: ExploreFilters): number {
  return [
    f.openOnly,
    f.dietFilter !== "all",
    Boolean(f.cuisine),
    f.budgetFriendly,
    f.rating4Plus,
    f.maxPrice !== null,
    f.maxEta !== null,
  ].filter(Boolean).length;
}

export function hasAnyExploreFilters(f: ExploreFilters): boolean {
  return Boolean(f.query.trim() || countSecondaryFilters(f) > 0);
}

export function resetExploreFilters(): ExploreFilters {
  return { ...DEFAULT_EXPLORE_FILTERS };
}

export function buildExploreDiscoverParams(f: ExploreFilters): DiscoverParams {
  const trimmed = f.query.trim();
  return {
    sort: f.sort,
    ...(trimmed ? { q: trimmed } : {}),
    ...(f.cuisine ? { cuisine: f.cuisine } : {}),
    ...(f.dietFilter !== "all" ? { diet_filter: f.dietFilter } : {}),
    ...(f.openOnly ? { open_only: true } : {}),
    ...(f.budgetFriendly ? { price_band: 1 } : {}),
    ...(f.rating4Plus ? { min_rating: 4 } : {}),
    ...(f.maxPrice !== null ? { max_price: f.maxPrice } : {}),
    ...(f.maxEta !== null ? { max_eta_minutes: f.maxEta } : {}),
  };
}

interface Props {
  profile: Profile;
  dietState: DietState | null;
  turns: ChatTurn[];
  voice: VoiceController;
  chatBusy: boolean;
  miniChatOpen: boolean;
  onMiniChatOpenChange: (next: boolean) => void;
  onSendMessage: (text: string) => Promise<void> | void;
  addingDishId: string | null;
  addedDishId: string | null;
  onViewMenu: (restaurantId: string) => void;
  onAddDish: (dish: Dish, restaurantName: string) => void;
  onOpenProfile: () => void;
  onOpenDietProfiles: () => void;
  onAskGenie: (prompt?: string) => void;
  /** Optional initial state for the collapsible secondary filters panel (useful in tests). */
  defaultFiltersOpen?: boolean;
}

type DietFilter = "all" | "veg" | "nonveg" | "jain";
type SortOption = "rating" | "eta" | "price_asc" | "price_desc" | "diet_match";

export function ExploreView({
  profile,
  dietState,
  turns,
  voice,
  chatBusy,
  miniChatOpen,
  onMiniChatOpenChange,
  onSendMessage,
  addingDishId,
  addedDishId,
  onViewMenu,
  onAddDish,
  onOpenProfile,
  onOpenDietProfiles,
  onAskGenie,
  defaultFiltersOpen = false,
}: Props) {
  const [searchInput, setSearchInput] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [cuisine, setCuisine] = useState("");
  const [dietFilter, setDietFilter] = useState<DietFilter>("all");
  const [openOnly, setOpenOnly] = useState(false);
  const [budgetFriendly, setBudgetFriendly] = useState(false);
  const [rating4Plus, setRating4Plus] = useState(false);
  const [maxPrice, setMaxPrice] = useState<number | null>(null);
  const [maxEta, setMaxEta] = useState<number | null>(null);
  const [sort, setSort] = useState<SortOption>("rating");
  const [browseTab, setBrowseTab] = useState<"restaurants" | "dishes">("restaurants");
  const [filtersOpen, setFiltersOpen] = useState(defaultFiltersOpen);

  const [data, setData] = useState<DiscoverResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(searchInput.trim()), 200);
    return () => clearTimeout(t);
  }, [searchInput]);

  const fetchDiscovery = useCallback(async () => {
    setLoading(true);
    setErr("");
    try {
      const params = buildExploreDiscoverParams({
        query: debouncedQuery,
        cuisine,
        dietFilter,
        openOnly,
        budgetFriendly,
        rating4Plus,
        maxPrice,
        maxEta,
        sort,
      });
      const res = await discoverRestaurants(params);
      setData(res);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not load restaurants");
    } finally {
      setLoading(false);
    }
  }, [
    debouncedQuery,
    cuisine,
    dietFilter,
    openOnly,
    budgetFriendly,
    rating4Plus,
    maxPrice,
    maxEta,
    sort,
    profile.city,
    profile.diet,
    profile.allergens.join(","),
    profile.address,
    dietState?.diet_mode_enabled,
    dietState?.active_profile_id,
    dietState?.active_profile?.updated_at,
  ]);

  const activeDietContext: ActiveDietContext | null = data?.diet_context ?? dietState?.active_context ?? null;
  const browseReq = useMemo(
    () => (activeDietContext ? buildBrowseRequirements(profile, activeDietContext) : null),
    [profile, activeDietContext],
  );

  useEffect(() => {
    void fetchDiscovery();
  }, [fetchDiscovery]);

  const currentFilters: ExploreFilters = {
    query: debouncedQuery,
    cuisine,
    dietFilter,
    openOnly,
    budgetFriendly,
    rating4Plus,
    maxPrice,
    maxEta,
    sort,
  };
  const activeFilterCount = countSecondaryFilters(currentFilters);
  const hasActiveFilters = hasAnyExploreFilters(currentFilters);

  function resetFilters() {
    const clean = resetExploreFilters();
    setSearchInput(clean.query);
    setDebouncedQuery(clean.query);
    setCuisine(clean.cuisine);
    setDietFilter(clean.dietFilter);
    setOpenOnly(clean.openOnly);
    setBudgetFriendly(clean.budgetFriendly);
    setRating4Plus(clean.rating4Plus);
    setMaxPrice(clean.maxPrice);
    setMaxEta(clean.maxEta);
    setSort(clean.sort);
  }

  const dietLabel = DIETS.find(([k]) => k === profile.diet)?.[1] ?? profile.diet;

  return (
    <section className="explore-pane" aria-label="Explore restaurants manually">
      <div className="explore-inner">
        <header className="explore-hero">
          <div className="explore-hero-top">
            <div>
              <h1>Order food in {data?.city ?? profile.city}</h1>
              <p className="explore-sub">
                {data
                  ? `${data.open_in_city} open now · ${data.total_in_city} restaurants · Delivering to ${data.delivery_to.label}`
                  : `Browse real local menus, compare ratings and delivery times, and order directly.`}
              </p>
            </div>
            <div className="explore-safety-pill">
              <span>Dietary filter: <strong>{dietLabel}</strong></span>
              {profile.allergens.length > 0 && (
                <span>· Avoiding {profile.allergens.map(formatAllergen).join(", ")}</span>
              )}
              <button type="button" className="link-btn sm" onClick={onOpenProfile}>
                Change
              </button>
            </div>
          </div>

          {activeDietContext && (
            <div className="diet-active-banner" role="status">
              <div className="diet-banner-main">
                <span className="status-pill ok">🥗 Diet Mode</span>
                <span>
                  <strong>{activeDietContext.profile_name}</strong>
                  {" · "}
                  {activeDietContext.weekday.toUpperCase()}:{" "}
                  {activeDietContext.today_preference === "veg_only"
                    ? "Vegetarian only"
                    : activeDietContext.today_preference === "nonveg_only"
                      ? "Non-vegetarian only"
                      : activeDietContext.today_preference === "jain_only"
                        ? "Jain only"
                        : "Any"}
                  {activeDietContext.is_rest_day ? " (Planned Rest Day)" : ""}
                  {activeDietContext.meal_budget !== null ? ` · Target ≤ ${rupees(activeDietContext.meal_budget)}` : ""}
                </span>
              </div>
              <button type="button" className="link-btn sm" onClick={onOpenDietProfiles}>
                Manage profiles
              </button>
              {activeDietContext.conflict_note && (
                <p className="warn-inline">{activeDietContext.conflict_note}</p>
              )}
            </div>
          )}

          <ContextualSuggestions
            profile={profile}
            onViewMenu={onViewMenu}
            onAskGenie={(prompt) => onAskGenie(prompt)}
          />

          <div className="explore-search-row">
            <div className="search-input-wrap">
              <label className="sr" htmlFor="explore-search">Search restaurants, cuisines, or dishes</label>
              <input
                id="explore-search"
                type="search"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Search restaurants, cuisines, or dishes (e.g. biryani, dosa, Chaat Hub)…"
              />
              {searchInput && (
                <button
                  type="button"
                  className="btn-ghost sm clear-search"
                  onClick={() => {
                    setSearchInput("");
                    setDebouncedQuery("");
                  }}
                  aria-label="Clear search"
                >
                  ✕
                </button>
              )}
            </div>

            <div className="view-switch" role="tablist" aria-label="Browse view">
              <button
                type="button"
                role="tab"
                aria-selected={browseTab === "restaurants"}
                className={browseTab === "restaurants" ? "active" : ""}
                onClick={() => setBrowseTab("restaurants")}
              >
                Restaurants {data ? `(${data.restaurants.length})` : ""}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={browseTab === "dishes"}
                className={browseTab === "dishes" ? "active" : ""}
                onClick={() => setBrowseTab("dishes")}
              >
                Dishes {data ? `(${data.total_matching_dishes})` : ""}
              </button>
            </div>

            <button
              type="button"
              className={`filters-toggle-btn${filtersOpen || activeFilterCount > 0 ? " active" : ""}`}
              aria-expanded={filtersOpen}
              aria-controls="explore-filter-panel"
              onClick={() => setFiltersOpen((v) => !v)}
            >
              <span>Filters</span>
              {activeFilterCount > 0 && <span className="filter-count-badge">{activeFilterCount}</span>}
            </button>

            <label className="inline-select explore-sort-inline">
              <span className="sr">Sort by</span>
              <select
                aria-label="Sort discovery results"
                value={sort}
                onChange={(e) => setSort(e.target.value as SortOption)}
              >
                {activeDietContext && <option value="diet_match">Sort: Best Diet Match</option>}
                <option value="rating">Sort: Top rated</option>
                <option value="eta">Sort: Fastest delivery</option>
                <option value="price_asc">Sort: Price Low → High</option>
                <option value="price_desc">Sort: Price High → Low</option>
              </select>
            </label>

            {hasActiveFilters && (
              <button type="button" className="btn-ghost sm" onClick={resetFilters}>
                Reset filters
              </button>
            )}
          </div>

          {filtersOpen && (
            <div id="explore-filter-panel" className="explore-filter-drawer" role="region" aria-label="Restaurant and dish filters">
              <div className="filter-group">
                <span className="filter-group-label">Availability, Diet &amp; Quality</span>
                <div className="filter-pills" role="group" aria-label="Quick restaurant filters">
                  <button
                    type="button"
                    className={openOnly ? "pill active" : "pill"}
                    aria-pressed={openOnly}
                    onClick={() => setOpenOnly((v) => !v)}
                  >
                    Open now
                  </button>

                  {(
                    [
                      ["all", "All diets"],
                      ["veg", "Veg-friendly"],
                      ["nonveg", "Non-veg"],
                      ["jain", "Jain options"],
                    ] as const
                  ).map(([k, label]) => (
                    <button
                      key={k}
                      type="button"
                      className={dietFilter === k ? "pill active" : "pill"}
                      aria-pressed={dietFilter === k}
                      onClick={() => setDietFilter(k)}
                    >
                      {label}
                    </button>
                  ))}

                  <button
                    type="button"
                    className={budgetFriendly ? "pill active" : "pill"}
                    aria-pressed={budgetFriendly}
                    onClick={() => setBudgetFriendly((v) => !v)}
                  >
                    Budget-friendly (₹)
                  </button>

                  <button
                    type="button"
                    className={rating4Plus ? "pill active" : "pill"}
                    aria-pressed={rating4Plus}
                    onClick={() => setRating4Plus((v) => !v)}
                  >
                    ★ 4.0+
                  </button>
                </div>
              </div>

              {data && data.cuisines.length > 0 && (
                <div className="filter-group">
                  <span className="filter-group-label">Cuisine</span>
                  <div className="filter-pills" role="group" aria-label="Cuisine filter">
                    <button
                      type="button"
                      className={!cuisine ? "pill active" : "pill"}
                      aria-pressed={!cuisine}
                      onClick={() => setCuisine("")}
                    >
                      All cuisines
                    </button>
                    {data.cuisines.map((c) => (
                      <button
                        key={c}
                        type="button"
                        className={cuisine === c ? "pill active" : "pill"}
                        aria-pressed={cuisine === c}
                        onClick={() => setCuisine((cur) => (cur === c ? "" : c))}
                      >
                        {c}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="explore-subcontrols">
                <label className="inline-select">
                  <span>Dish price</span>
                  <select
                    aria-label="Filter by max dish price"
                    value={maxPrice ?? ""}
                    onChange={(e) => setMaxPrice(e.target.value ? Number(e.target.value) : null)}
                  >
                    <option value="">Any price</option>
                    <option value="200">Under ₹200</option>
                    <option value="300">Under ₹300</option>
                    <option value="400">Under ₹400</option>
                    <option value="500">Under ₹500</option>
                  </select>
                </label>

                <label className="inline-select">
                  <span>Max ETA</span>
                  <select
                    aria-label="Filter by maximum delivery ETA"
                    value={maxEta ?? ""}
                    onChange={(e) => setMaxEta(e.target.value ? Number(e.target.value) : null)}
                  >
                    <option value="">Any ETA</option>
                    <option value="25">Under 25 min</option>
                    <option value="35">Under 35 min</option>
                    <option value="45">Under 45 min</option>
                  </select>
                </label>

                <div className="filter-drawer-actions">
                  {hasActiveFilters && (
                    <button type="button" className="btn-ghost sm" onClick={resetFilters}>
                      Reset filters
                    </button>
                  )}
                  <button type="button" className="btn-outline sm" onClick={() => setFiltersOpen(false)}>
                    Done
                  </button>
                </div>
              </div>
            </div>
          )}
        </header>

        {err && (
          <div className="error-banner explore-err" role="alert">
            <span>{err}</span>
            <button type="button" className="btn-outline sm" onClick={() => void fetchDiscovery()}>
              Retry
            </button>
          </div>
        )}

        {loading && !data && (
          <div className="state-box">
            <span className="pulse-dot" />
            <p>Loading restaurants in {profile.city}…</p>
          </div>
        )}

        {data && (
          <>
            {loading && (
              <div className="state-box compact">
                <span className="pulse-dot" />
                <span>Updating catalog results…</span>
              </div>
            )}

            {browseTab === "restaurants" ? (
              data.restaurants.length === 0 ? (
                <div className="state-box">
                  <p>No restaurants in {data.city} match your current search and filters.</p>
                  {hasActiveFilters && (
                    <button type="button" className="btn-outline sm" onClick={resetFilters}>
                      Reset filters
                    </button>
                  )}
                </div>
              ) : (
                <div className="explore-results">
                  <div className="section-head">
                    <h2>
                      {debouncedQuery
                        ? `Restaurants matching "${debouncedQuery}"`
                        : cuisine
                          ? `${cuisine} Restaurants in ${data.city}`
                          : `All Restaurants in ${data.city}`}
                    </h2>
                    <span className="muted-xs">
                      Showing {data.restaurants.length} {data.restaurants.length === 1 ? "restaurant" : "restaurants"}
                      {data.total_matching_dishes > 0 && debouncedQuery && (
                        <>
                          {" · "}
                          <button type="button" className="link-btn sm" onClick={() => setBrowseTab("dishes")}>
                            View {data.total_matching_dishes} matching dishes
                          </button>
                        </>
                      )}
                    </span>
                  </div>

                  <div className="rest-grid">
                    {data.restaurants.map((r) => (
                      <RestaurantCard
                        key={r.restaurant_id}
                        restaurant={r}
                        match={browseReq && activeDietContext ? scoreRestaurant(r, browseReq, { dietContext: activeDietContext }) : undefined}
                        onViewMenu={onViewMenu}
                      />
                    ))}
                  </div>
                </div>
              )
            ) : data.matching_dishes.length === 0 ? (
              <div className="state-box">
                <p>No dishes in {data.city} match your current search and filters.</p>
                {hasActiveFilters && (
                  <button type="button" className="btn-outline sm" onClick={resetFilters}>
                    Reset filters
                  </button>
                )}
              </div>
            ) : (
              <div className="explore-results">
                <div className="section-head">
                  <h2>
                    {debouncedQuery
                      ? `Dishes matching "${debouncedQuery}"`
                      : `Catalog Dishes in ${data.city}`}
                  </h2>
                  <span className="muted-xs">
                    Showing {data.matching_dishes.length} of {data.total_matching_dishes} dishes · Exact prices &amp; variants
                  </span>
                </div>

                <div className="dish-grid">
                  {data.matching_dishes.map((d) => (
                    <DishCard
                      key={d.dish_id}
                      dish={d}
                      restaurantName={d.restaurant_name}
                      cuisine={d.restaurant_cuisine}
                      match={
                        browseReq && activeDietContext
                          ? scoreDish(
                              d,
                              {
                                name: d.restaurant_name,
                                cuisine: d.restaurant_cuisine,
                                city: data.city,
                                accepting_orders: d.restaurant_accepting_orders,
                              },
                              browseReq,
                              { dietContext: activeDietContext },
                            )
                          : undefined
                      }
                      hideMatchSummary
                      showNutritionUnverified={Boolean(activeDietContext)}
                      adding={addingDishId === d.dish_id}
                      addedRecently={addedDishId === d.dish_id}
                      onAdd={(dish) => onAddDish(dish, d.restaurant_name)}
                      onViewMenu={() => onViewMenu(d.restaurant_id)}
                    />
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </div>

      <FloatingGenieWidget
        profile={profile}
        turns={turns}
        voice={voice}
        chatBusy={chatBusy}
        addingDishId={addingDishId}
        addedDishId={addedDishId}
        open={miniChatOpen}
        onOpenChange={onMiniChatOpenChange}
        onSendMessage={onSendMessage}
        onOpenFullGenie={onAskGenie}
        onViewMenu={onViewMenu}
        onAddDish={onAddDish}
      />
    </section>
  );
}
