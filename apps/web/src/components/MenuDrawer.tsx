import { useEffect, useMemo, useState } from "react";
import { getMenu, rupees, type ActiveDietContext, type Dish, type MenuResult, type Profile } from "../api.ts";
import { cuisineImage, priceBandLabel } from "../lib/imagery.ts";
import { buildBrowseRequirements, scoreDish, type DishMatchResult } from "../lib/matchScore.ts";
import type { ExtractedRequirements } from "../lib/requirements.ts";
import { groupDishVariants, type DishGroup } from "../lib/variants.ts";
import { DishCard } from "./DishCard.tsx";

interface Props {
  restaurantId: string | null;
  profile: Profile;
  dietContext?: ActiveDietContext | null;
  requirements?: ExtractedRequirements | null;
  addingDishId: string | null;
  addedDishId: string | null;
  onAdd: (dish: Dish, restaurantName: string) => void;
  onStartGroupOrder?: (restaurantId: string) => void;
  onClose: () => void;
}

type DietTab = "orderable" | "all" | "veg" | "jain" | "nonveg";
type SpiceFilter = "any" | "mild" | "medium" | "spicy";
type MenuSort = "recommended" | "price_asc" | "price_desc" | "rating";

export function MenuDrawer({
  restaurantId,
  profile,
  dietContext,
  requirements,
  addingDishId,
  addedDishId,
  onAdd,
  onStartGroupOrder,
  onClose,
}: Props) {
  const [menu, setMenu] = useState<MenuResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<DietTab>("orderable");
  const [spiceFilter, setSpiceFilter] = useState<SpiceFilter>("any");
  const [maxPrice, setMaxPrice] = useState<number | null>(null);
  const [sort, setSort] = useState<MenuSort>("recommended");
  const [groupVariants, setGroupVariants] = useState(true);
  const [selectedVariantByGroup, setSelectedVariantByGroup] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!restaurantId) {
      setMenu(null);
      return;
    }
    let alive = true;
    setLoading(true);
    setErr("");
    setQuery("");
    setFilter("orderable");
    setSpiceFilter("any");
    setMaxPrice(null);
    setSort("recommended");
    setSelectedVariantByGroup({});
    getMenu(restaurantId)
      .then((res) => {
        if (alive) {
          setMenu(res);
          // If the restaurant is closed or has 0 orderable dishes, show all dishes so the user can inspect the menu & blocked reasons
          if (res.dishes.every((d) => d.orderable === false)) {
            setFilter("all");
          }
        }
      })
      .catch((e) => {
        if (alive) setErr(e instanceof Error ? e.message : "Could not load menu");
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [restaurantId]);

  const filteredDishes = useMemo(() => {
    if (!menu) return [];
    return menu.dishes.filter((d) => {
      if (query.trim() && !d.name.toLowerCase().includes(query.trim().toLowerCase())) return false;
      if (filter === "orderable" && d.orderable === false) return false;
      if (filter === "veg" && d.veg_type !== "veg") return false;
      if (filter === "jain" && !(d.veg_type === "veg" && d.jain_friendly)) return false;
      if (filter === "nonveg" && d.veg_type !== "nonveg") return false;
      if (spiceFilter === "mild" && d.spice_level > 1) return false;
      if (spiceFilter === "medium" && (d.spice_level < 2 || d.spice_level > 3)) return false;
      if (spiceFilter === "spicy" && d.spice_level < 4) return false;
      if (maxPrice !== null && d.price > maxPrice) return false;
      return true;
    });
  }, [menu, query, filter, spiceFilter, maxPrice]);

  const effectiveReq = useMemo(
    () => requirements ?? (dietContext ? buildBrowseRequirements(profile, dietContext) : null),
    [requirements, dietContext, profile],
  );

  const matchByDishId = useMemo(() => {
    const map = new Map<string, DishMatchResult>();
    if (!menu || !effectiveReq) return map;
    for (const d of menu.dishes) {
      map.set(d.dish_id, scoreDish(d, menu.restaurant, effectiveReq, { dietContext }));
    }
    return map;
  }, [menu, effectiveReq, dietContext]);

  const sortedFlatDishes = useMemo(() => {
    return [...filteredDishes].sort((a, b) => {
      const ma = matchByDishId.get(a.dish_id);
      const mb = matchByDishId.get(b.dish_id);
      if (sort === "price_asc") return a.price - b.price || (b.rating ?? 0) - (a.rating ?? 0);
      if (sort === "price_desc") return b.price - a.price || (b.rating ?? 0) - (a.rating ?? 0);
      if (sort === "rating") return (b.rating ?? 0) - (a.rating ?? 0) || a.price - b.price;
      const ae = a.orderable !== false && (!ma || ma.eligible) ? 1 : 0;
      const be = b.orderable !== false && (!mb || mb.eligible) ? 1 : 0;
      if (ae !== be) return be - ae;
      return (mb?.score ?? -1) - (ma?.score ?? -1) || (b.rating ?? 0) - (a.rating ?? 0) || a.price - b.price;
    });
  }, [filteredDishes, matchByDishId, sort]);

  const groupedDishes = useMemo<DishGroup[]>(() => {
    const groups = groupDishVariants(filteredDishes);
    return groups.sort((a, b) => {
      const da = a.variants[0].dish;
      const db = b.variants[0].dish;
      const ma = matchByDishId.get(da.dish_id);
      const mb = matchByDishId.get(db.dish_id);
      if (sort === "price_asc") {
        return Math.min(...a.variants.map((v) => v.dish.price)) - Math.min(...b.variants.map((v) => v.dish.price));
      }
      if (sort === "price_desc") {
        return Math.max(...b.variants.map((v) => v.dish.price)) - Math.max(...a.variants.map((v) => v.dish.price));
      }
      if (sort === "rating") {
        return Math.max(...b.variants.map((v) => v.dish.rating ?? 0)) - Math.max(...a.variants.map((v) => v.dish.rating ?? 0));
      }
      const ae = a.variants.some((v) => v.dish.orderable !== false) ? 1 : 0;
      const be = b.variants.some((v) => v.dish.orderable !== false) ? 1 : 0;
      if (ae !== be) return be - ae;
      return (mb?.score ?? -1) - (ma?.score ?? -1) || (db.rating ?? 0) - (da.rating ?? 0);
    });
  }, [filteredDishes, matchByDishId, sort]);

  if (!restaurantId) return null;

  const hasNonVeg = menu?.dishes.some((d) => d.veg_type === "nonveg") ?? false;
  const hasJain = menu?.dishes.some((d) => d.veg_type === "veg" && d.jain_friendly) ?? false;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Restaurant menu"
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="menu-sheet">
        <div className="menu-topbar">
          <h2>{menu ? menu.restaurant.name : "Menu"}</h2>
          <button type="button" className="btn-ghost sm" onClick={onClose} aria-label="Close menu">✕ Close</button>
        </div>

        {loading && (
          <div className="state-box">
            <span className="pulse-dot" />
            <p>Loading menu &amp; checking dietary rules…</p>
          </div>
        )}

        {err && <p className="error-banner" role="alert">{err}</p>}

        {menu && !loading && (
          <>
            <div className="menu-hero">
              <img src={cuisineImage(menu.restaurant.cuisine)} alt={`${menu.restaurant.cuisine} cuisine at ${menu.restaurant.name}`} />
              <div className="menu-hero-info">
                <div className="menu-hero-badges">
                  <span className={`avail-pill ${menu.restaurant.accepting_orders ? "open" : "closed"}`}>
                    {menu.restaurant.accepting_orders ? "Open & accepting orders" : "Closed / Unavailable"}
                  </span>
                  <span className="cuisine-tag">{menu.restaurant.cuisine}</span>
                  <span className="rating-badge">★ {menu.restaurant.rating.toFixed(1)}</span>
                  {dietContext && (
                    <span className="status-pill ok">🥗 {dietContext.profile_name}</span>
                  )}
                </div>
                <p className="rest-facts">
                  {menu.restaurant.open_hours && <span>🕒 {menu.restaurant.open_hours} IST</span>}
                  {priceBandLabel(menu.restaurant.price_band) && <span>{priceBandLabel(menu.restaurant.price_band)}</span>}
                  <span>{menu.dishes.filter((d) => d.orderable !== false).length} of {menu.dishes.length} dishes orderable for you</span>
                </p>
                {menu.restaurant.blocked_reasons.map((b) => (
                  <p key={b.message} className="error-inline">{b.message}</p>
                ))}
                {menu.restaurant.warnings.map((w) => (
                  <p key={w.message} className="warn-inline">{w.message}</p>
                ))}
                {onStartGroupOrder && menu.restaurant.accepting_orders && (
                  <div className="menu-group-cta">
                    <button
                      type="button"
                      className="btn-outline sm"
                      onClick={() => onStartGroupOrder(menu.restaurant.restaurant_id)}
                    >
                      Start Group Order
                    </button>
                  </div>
                )}
              </div>
            </div>

            <div className="menu-controls">
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search dishes on this menu…"
                aria-label="Search menu dishes"
              />
              <div className="filter-pills" role="group" aria-label="Menu dietary filter">
                {(
                  [
                    ["orderable", "Safe for me"],
                    ["all", "All dishes"],
                    ["veg", "Veg"],
                    ...(hasJain ? [["jain", "Jain"] as const] : []),
                    ...(hasNonVeg ? [["nonveg", "Non-veg"] as const] : []),
                  ] as const
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    className={filter === k ? "pill active" : "pill"}
                    onClick={() => setFilter(k)}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className="menu-subfilters">
                <label className="inline-select">
                  <span>Spice</span>
                  <select
                    aria-label="Filter menu by spice"
                    value={spiceFilter}
                    onChange={(e) => setSpiceFilter(e.target.value as SpiceFilter)}
                  >
                    <option value="any">Any spice</option>
                    <option value="mild">Mild (0–1/5)</option>
                    <option value="medium">Medium (2–3/5)</option>
                    <option value="spicy">Spicy (4–5/5)</option>
                  </select>
                </label>

                <label className="inline-select">
                  <span>Price</span>
                  <select
                    aria-label="Filter menu by max price"
                    value={maxPrice ?? ""}
                    onChange={(e) => setMaxPrice(e.target.value ? Number(e.target.value) : null)}
                  >
                    <option value="">Any price</option>
                    <option value="200">Under ₹200</option>
                    <option value="300">Under ₹300</option>
                    <option value="400">Under ₹400</option>
                  </select>
                </label>

                <label className="inline-select">
                  <span>Sort</span>
                  <select
                    aria-label="Sort menu dishes"
                    value={sort}
                    onChange={(e) => setSort(e.target.value as MenuSort)}
                  >
                    <option value="recommended">Recommended</option>
                    <option value="price_asc">Price: Low → High</option>
                    <option value="price_desc">Price: High → Low</option>
                    <option value="rating">Top rated</option>
                  </select>
                </label>

                <button
                  type="button"
                  className={groupVariants ? "pill active" : "pill"}
                  onClick={() => setGroupVariants((v) => !v)}
                  title="Group variants like Regular, Large, Combo, and Special onto one card"
                >
                  {groupVariants ? "Variants grouped" : "All items flat"}
                </button>
              </div>
            </div>

            {filteredDishes.length === 0 ? (
              <div className="state-box">
                <p>No dishes match these filters on {menu.restaurant.name}&apos;s menu.</p>
                <button
                  type="button"
                  className="btn-outline sm"
                  onClick={() => {
                    setFilter("all");
                    setSpiceFilter("any");
                    setMaxPrice(null);
                    setQuery("");
                  }}
                >
                  Show all {menu.dishes.length} dishes
                </button>
              </div>
            ) : groupVariants ? (
              <div className="menu-grid">
                {groupedDishes.map((group) => {
                  const chosenId = selectedVariantByGroup[group.key];
                  const activeOpt =
                    group.variants.find((v) => v.dish.dish_id === chosenId) ?? group.variants[0];
                  const dish = activeOpt.dish;
                  return (
                    <div key={group.key} className="variant-card-wrap">
                      {group.variants.length > 1 && (
                        <div className="variant-bar" role="group" aria-label={`Select variant for ${group.baseName}`}>
                          <span className="variant-bar-label">Variant ({group.variants.length}):</span>
                          <div className="variant-pills">
                            {group.variants.map((opt) => {
                              const selected = opt.dish.dish_id === dish.dish_id;
                              const dishBlocked = (opt.dish.blocked_reasons?.length ?? 0) > 0 || opt.dish.is_available === false;
                              return (
                                <button
                                  key={opt.dish.dish_id}
                                  type="button"
                                  className={`variant-pill${selected ? " active" : ""}${dishBlocked ? " blocked" : ""}`}
                                  aria-pressed={selected}
                                  onClick={() =>
                                    setSelectedVariantByGroup((prev) => ({
                                      ...prev,
                                      [group.key]: opt.dish.dish_id,
                                    }))
                                  }
                                >
                                  <span>{opt.label}</span>
                                  <strong>{rupees(opt.dish.price)}</strong>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}
                      <DishCard
                        dish={dish}
                        restaurantName={menu.restaurant.name}
                        cuisine={menu.restaurant.cuisine}
                        match={matchByDishId.get(dish.dish_id)}
                        showNutritionUnverified={Boolean(dietContext)}
                        adding={addingDishId === dish.dish_id}
                        addedRecently={addedDishId === dish.dish_id}
                        onAdd={(d) => onAdd(d, menu.restaurant.name)}
                      />
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="menu-grid">
                {sortedFlatDishes.map((dish) => (
                  <DishCard
                    key={dish.dish_id}
                    dish={dish}
                    restaurantName={menu.restaurant.name}
                    cuisine={menu.restaurant.cuisine}
                    match={matchByDishId.get(dish.dish_id)}
                    showNutritionUnverified={Boolean(dietContext)}
                    adding={addingDishId === dish.dish_id}
                    addedRecently={addedDishId === dish.dish_id}
                    onAdd={(d) => onAdd(d, menu.restaurant.name)}
                  />
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
