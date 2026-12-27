// Read-only manual restaurant and cross-catalog dish discovery.
// Reuses the exact same authoritative diet, allergen, hours, and ETA rules as MCP search/menu.
// Deliberately never selects `restaurants.description` (untrusted prompt-injection field).
import type pg from "pg";
import { z } from "zod";
import type { Clock } from "../clock.ts";
import type { Config } from "../config.ts";
import { getProfile } from "./auth.ts";
import { weekdaySchema, type ActiveDietContext, type dietService } from "./diet.ts";
import {
  checkDish,
  checkRestaurant,
  destination,
  isWithinHours,
  travelMinutes,
  type Diet,
  type Dish,
  type Restaurant,
} from "./rules.ts";

const R = "id,name,city,cuisine,lat,lng,round(rating::numeric,1)::float8 rating,open_hours,is_open,price_band";
const D =
  "id,restaurant_id,name,veg_type,jain_friendly,spice_level,allergens,price,prep_minutes,round(rating::numeric,1)::float8 rating,is_available";

const boolParam = z.preprocess((v) => {
  if (v === undefined || v === "") return undefined;
  if (typeof v === "boolean") return v;
  if (typeof v === "string") {
    const s = v.toLowerCase();
    if (s === "true" || s === "1") return true;
    if (s === "false" || s === "0") return false;
  }
  return v;
}, z.boolean().optional());

const numParam = (schema: z.ZodNumber) =>
  z.preprocess((v) => (v === undefined || v === "" ? undefined : Number(v)), schema.optional());

export const discoverQuerySchema = z.strictObject({
  q: z.string().trim().max(100).optional(),
  cuisine: z.string().trim().max(50).optional(),
  diet_filter: z.enum(["all", "veg", "nonveg", "jain"]).optional().default("all"),
  open_only: boolParam,
  price_band: numParam(z.number().int().min(1).max(3)),
  min_rating: numParam(z.number().min(0).max(5)),
  max_price: numParam(z.number().int().positive().max(1_000_000)),
  max_eta_minutes: numParam(z.number().int().positive().max(300)),
  sort: z.enum(["rating", "eta", "price_asc", "price_desc", "diet_match"]).optional().default("rating"),
  weekday: weekdaySchema.optional(),
});

export type DiscoverQuery = z.output<typeof discoverQuerySchema>;

const stemWords = (s: string) =>
  s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map((w) => (w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w));

const matchesText = (needle: string, hay: string): boolean => {
  const n = needle.trim().toLowerCase();
  if (!n) return true;
  if (hay.toLowerCase().includes(n)) return true;
  const hWords = stemWords(hay);
  return stemWords(needle).every((w) => hWords.some((hw) => hw === w || hw.includes(w)));
};

const dishMatchesDietFilter = (d: Dish, filter: DiscoverQuery["diet_filter"]): boolean => {
  switch (filter) {
    case "veg":
      return d.veg_type === "veg";
    case "nonveg":
      return d.veg_type === "nonveg";
    case "jain":
      return d.veg_type === "veg" && d.jain_friendly === true;
    case "all":
    default:
      return true;
  }
};

/** Lightweight deterministic fit ratio for server-side sorting when Diet Mode is active.
 *  Uses ONLY verified catalog attributes; unknown nutrition earns 0 and never inflates rank. */
function verifiableDietFit(d: Dish, cuisine: string, ctx: ActiveDietContext | null): number {
  if (!ctx) return 0;
  let total = 0;
  let earned = 0;
  if (ctx.effective_soft_diet !== "any") {
    total += 3;
    const ok =
      ctx.effective_soft_diet === "veg"
        ? d.veg_type === "veg"
        : ctx.effective_soft_diet === "nonveg"
          ? d.veg_type === "nonveg"
          : d.veg_type === "veg" && d.jain_friendly;
    if (ok) earned += 3;
  }
  if (ctx.meal_budget !== null) {
    total += 2;
    if (d.price <= ctx.meal_budget) earned += 2;
    else if (d.price <= ctx.meal_budget * 1.15) earned += 1;
  }
  if (ctx.preferred_meal_types.includes("light") || ctx.meal_timing === "pre_workout") {
    total += 1;
    const isLightCuisine = cuisine === "Healthy" || cuisine === "South Indian";
    const isMild = d.spice_level <= 2;
    if (isLightCuisine && isMild) earned += 1;
    else if (isLightCuisine || isMild) earned += 0.5;
  }
  if (ctx.preferred_meal_types.includes("dessert")) {
    total += 1;
    if (cuisine === "Desserts") earned += 1;
  }
  return total > 0 ? earned / total : 0;
}

export function discoverService(
  pool: pg.Pool,
  clock: Clock,
  cfg: Pick<Config, "HOURS_MODE">,
  diet?: ReturnType<typeof dietService>,
) {
  return {
    async restaurants(userId: string, q: DiscoverQuery) {
      const profile = await getProfile(pool, userId);
      const dietContext = diet ? await diet.getActiveContext(userId, q.weekday) : null;
      const now = clock.now();
      const dest = destination(profile);
      const cartRow = (
        await pool.query("select avoid_allergens,diet_restrictions from carts where user_id=$1", [userId])
      ).rows[0] as { avoid_allergens?: string[]; diet_restrictions?: Diet[] } | undefined;
      const cartAvoid: string[] = cartRow?.avoid_allergens ?? [];
      const extraDiets: Diet[] = cartRow?.diet_restrictions ?? [];
      const effectiveAllergens = [...new Set([...profile.allergens, ...cartAvoid])];

      const cityRestaurants: Restaurant[] = (
        await pool.query(`select ${R} from restaurants where city=$1 order by rating desc, id`, [profile.city])
      ).rows;

      const byR = new Map<string, Dish[]>();
      if (cityRestaurants.length > 0) {
        const allDishes: Dish[] = (
          await pool.query(`select ${D} from dishes where restaurant_id = any($1) order by price, id`, [
            cityRestaurants.map((r) => r.id),
          ])
        ).rows;
        for (const d of allDishes) {
          const arr = byR.get(d.restaurant_id);
          if (arr) arr.push(d);
          else byR.set(d.restaurant_id, [d]);
        }
      }

      const cuisines = [...new Set(cityRestaurants.map((r) => r.cuisine))].sort();
      const openInCity = cityRestaurants.filter((r) => !checkRestaurant(profile, r, now, cfg.HOURS_MODE).blocked.length).length;
      const searchText = q.q?.trim() || "";

      const restaurantsOut = [];
      const matchingDishesOut = [];

      for (const r of cityRestaurants) {
        const rc = checkRestaurant(profile, r, now, cfg.HOURS_MODE);
        const openNow = r.is_open && isWithinHours(r.open_hours, now);
        const acceptingOrders = rc.blocked.length === 0;

        if (q.open_only && !acceptingOrders) continue;
        if (q.cuisine && r.cuisine.toLowerCase() !== q.cuisine.toLowerCase()) continue;
        if (q.price_band !== undefined && r.price_band !== q.price_band) continue;
        if (q.min_rating !== undefined && r.rating < q.min_rating) continue;

        const travel = travelMinutes(r, dest);
        const menuDishes = byR.get(r.id) ?? [];

        const evaluated = menuDishes.map((d) => {
          const dc = checkDish({ diet: profile.diet, extraDiets, allergens: effectiveAllergens }, d);
          const eta = d.prep_minutes + travel;
          const safeForUser = dc.blocked.length === 0;
          const orderable = safeForUser && acceptingOrders;
          return {
            raw: d,
            eta,
            safeForUser,
            orderable,
            blocked_reasons: [...rc.blocked, ...dc.blocked],
            dish_blocked_reasons: dc.blocked,
            warnings: dc.warnings,
          };
        });

        const orderableDishes = evaluated.filter((x) => x.orderable);
        const safeDishes = evaluated.filter((x) => x.safeForUser);
        const dietCapabilities = {
          has_veg: menuDishes.some((d) => d.veg_type === "veg"),
          has_nonveg: menuDishes.some((d) => d.veg_type === "nonveg"),
          has_egg: menuDishes.some((d) => d.veg_type === "egg"),
          has_jain: menuDishes.some((d) => d.veg_type === "veg" && d.jain_friendly),
        };

        const restTextMatch = searchText ? matchesText(searchText, `${r.name} ${r.cuisine}`) : false;

        // Dishes matching the active manual filters (diet_filter, max_price, max_eta_minutes, and q if dish-level)
        const filteredDishes = evaluated.filter((x) => {
          if (!dishMatchesDietFilter(x.raw, q.diet_filter)) return false;
          if (q.max_price !== undefined && x.raw.price > q.max_price) return false;
          if (q.max_eta_minutes !== undefined && x.eta > q.max_eta_minutes) return false;
          if (searchText && !restTextMatch && !matchesText(searchText, x.raw.name)) return false;
          return true;
        });

        const hasDishCriteria =
          q.diet_filter !== "all" || q.max_price !== undefined || q.max_eta_minutes !== undefined;

        if (searchText && !restTextMatch && filteredDishes.length === 0) continue;
        if (hasDishCriteria && filteredDishes.length === 0) continue;

        const dishSourceForStats =
          filteredDishes.filter((x) => x.safeForUser).length > 0
            ? filteredDishes.filter((x) => x.safeForUser)
            : safeDishes.length > 0
              ? safeDishes
              : evaluated;

        const fastestEta = dishSourceForStats.length
          ? Math.min(...dishSourceForStats.map((x) => x.eta))
          : null;
        const minPrice = menuDishes.length ? Math.min(...menuDishes.map((d) => d.price)) : null;
        const maxPrice = menuDishes.length ? Math.max(...menuDishes.map((d) => d.price)) : null;

        // Preview dishes on the restaurant card (safe matching dishes first; diet-fit prioritized when Diet Mode is active)
        const safeMatching = filteredDishes
          .filter((x) => x.safeForUser)
          .sort((a, b) => {
            if (dietContext) {
              const df = verifiableDietFit(b.raw, r.cuisine, dietContext) - verifiableDietFit(a.raw, r.cuisine, dietContext);
              if (df !== 0) return df;
            }
            return b.raw.rating - a.raw.rating || a.raw.price - b.raw.price;
          });
        const bestDietFit =
          dietContext && safeMatching.length > 0
            ? Math.max(...safeMatching.map((x) => verifiableDietFit(x.raw, r.cuisine, dietContext)))
            : 0;

        const previewDishes = safeMatching.slice(0, 4).map((x) => ({
          dish_id: x.raw.id,
          name: x.raw.name,
          price: x.raw.price,
          veg_type: x.raw.veg_type,
          jain_friendly: x.raw.jain_friendly,
          spice_level: x.raw.spice_level,
          allergens: x.raw.allergens,
          rating: x.raw.rating,
          prep_minutes: x.raw.prep_minutes,
          eta_minutes: x.eta,
          is_available: x.raw.is_available,
          orderable: x.orderable,
          blocked_reasons: x.dish_blocked_reasons,
          warnings: x.warnings,
        }));

        restaurantsOut.push({
          restaurant_id: r.id,
          name: r.name,
          city: r.city,
          cuisine: r.cuisine,
          about: `${r.cuisine} restaurant in ${r.city}`,
          rating: r.rating,
          open_hours: r.open_hours,
          price_band: r.price_band,
          is_open: r.is_open,
          open_now: openNow,
          accepting_orders: acceptingOrders,
          blocked_reasons: rc.blocked,
          warnings: rc.warnings,
          travel_minutes: travel,
          fastest_eta_minutes: fastestEta,
          min_price: minPrice,
          max_price: maxPrice,
          total_dish_count: menuDishes.length,
          orderable_dish_count: orderableDishes.length,
          matching_dish_count: safeMatching.length,
          diet_capabilities: dietCapabilities,
          dishes: previewDishes,
          _diet_fit: bestDietFit,
        });

        // Cross-catalog dish results:
        // Match by dish name or restaurant cuisine (or explicit numbered restaurant search like "Chaat Hub 1").
        // Never leak unrelated dishes (e.g. Desserts at "Biryani Express 31") into a food search for "biryani".
        const isSpecificRestaurantQuery = searchText ? /\d/.test(searchText) && restTextMatch : false;
        const dishCandidates = !searchText
          ? filteredDishes
          : isSpecificRestaurantQuery || matchesText(searchText, r.cuisine)
            ? filteredDishes
            : filteredDishes.filter((x) => matchesText(searchText, x.raw.name));

        for (const x of dishCandidates) {
          matchingDishesOut.push({
            dish_id: x.raw.id,
            name: x.raw.name,
            price: x.raw.price,
            veg_type: x.raw.veg_type,
            jain_friendly: x.raw.jain_friendly,
            spice_level: x.raw.spice_level,
            allergens: x.raw.allergens,
            rating: x.raw.rating,
            prep_minutes: x.raw.prep_minutes,
            eta_minutes: x.eta,
            is_available: x.raw.is_available,
            orderable: x.orderable,
            blocked_reasons: x.blocked_reasons,
            warnings: x.warnings,
            restaurant_id: r.id,
            restaurant_name: r.name,
            restaurant_cuisine: r.cuisine,
            restaurant_rating: r.rating,
            restaurant_open_hours: r.open_hours,
            restaurant_accepting_orders: acceptingOrders,
            _diet_fit: verifiableDietFit(x.raw, r.cuisine, dietContext),
          });
        }
      }

      // Deterministic sorting: open & accepting orders first, then user's chosen metric
      restaurantsOut.sort((a, b) => {
        if (a.accepting_orders !== b.accepting_orders) return a.accepting_orders ? -1 : 1;
        switch (q.sort) {
          case "diet_match":
            return b._diet_fit - a._diet_fit || b.rating - a.rating;
          case "eta":
            return (a.fastest_eta_minutes ?? 999) - (b.fastest_eta_minutes ?? 999) || b.rating - a.rating;
          case "price_asc":
            return (a.min_price ?? 99999) - (b.min_price ?? 99999) || b.rating - a.rating;
          case "price_desc":
            return (b.min_price ?? 0) - (a.min_price ?? 0) || b.rating - a.rating;
          case "rating":
          default:
            return b.rating - a.rating || (a.fastest_eta_minutes ?? 999) - (b.fastest_eta_minutes ?? 999);
        }
      });

      matchingDishesOut.sort((a, b) => {
        if (a.orderable !== b.orderable) return a.orderable ? -1 : 1;
        switch (q.sort) {
          case "diet_match":
            return b._diet_fit - a._diet_fit || b.rating - a.rating || a.price - b.price;
          case "eta":
            return a.eta_minutes - b.eta_minutes || b.rating - a.rating;
          case "price_asc":
            return a.price - b.price || b.rating - a.rating;
          case "price_desc":
            return b.price - a.price || b.rating - a.rating;
          case "rating":
          default:
            return b.rating - a.rating || a.price - b.price;
        }
      });

      return {
        city: profile.city,
        delivery_to: { label: dest.label, approximate: dest.approximate },
        total_in_city: cityRestaurants.length,
        open_in_city: openInCity,
        cuisines,
        diet_context: dietContext,
        restaurants: restaurantsOut.map(({ _diet_fit: _, ...rest }) => rest),
        total_matching_dishes: matchingDishesOut.length,
        matching_dishes: matchingDishesOut.slice(0, 48).map(({ _diet_fit: _, ...dish }) => dish),
        filters_applied: {
          q: searchText || null,
          cuisine: q.cuisine || null,
          diet_filter: q.diet_filter,
          open_only: Boolean(q.open_only),
          price_band: q.price_band ?? null,
          min_rating: q.min_rating ?? null,
          max_price: q.max_price ?? null,
          max_eta_minutes: q.max_eta_minutes ?? null,
          sort: q.sort,
        },
      };
    },
  };
}
