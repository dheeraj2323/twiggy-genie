// Server-side IST (Asia/Kolkata) Daypart + Weather-Aware Grounded Food Recommendations.
// Strict ranking pipeline:
//   1. Enforce ALL hard profile restrictions (diet, allergens, dish availability).
//   2. Enforce authenticated user's city & restaurant availability + IST opening hours (including overnight).
//   3. Enforce budget and ETA limits.
//   4. Rank remaining verified catalogue candidates conservatively using weather & daypart signals.
// Never overrides safety rules, never fabricates weather or dish nutrition/temperature, never mutates cart.
import type pg from "pg";
import { z } from "zod";
import type { Clock } from "../clock.ts";
import type { Config } from "../config.ts";
import { getProfile } from "./auth.ts";
import {
  checkDish,
  checkRestaurant,
  destination,
  istMinutes,
  travelMinutes,
  type City,
  type Diet,
  type Dish,
  type Restaurant,
} from "./rules.ts";
import type { WeatherBucket, WeatherContext, weatherService } from "./weather.ts";

export type DaypartId = "breakfast" | "lunch" | "evening_snacks" | "dinner" | "late_night";

export interface DaypartInfo {
  id: DaypartId;
  label: string;
  ist_time_label: string;
  ist_minutes: number;
}

export interface DaypartBoundaries {
  breakfastStart: number; // 05:00 = 300
  lunchStart: number; // 11:30 = 690
  eveningStart: number; // 16:00 = 960
  dinnerStart: number; // 19:00 = 1140
  lateNightStart: number; // 22:30 = 1350
}

export const DEFAULT_DAYPART_BOUNDARIES: DaypartBoundaries = {
  breakfastStart: 5 * 60,
  lunchStart: 11 * 60 + 30,
  eveningStart: 16 * 60,
  dinnerStart: 19 * 60,
  lateNightStart: 22 * 60 + 30,
};

export function resolveDaypart(now: Date, bounds: DaypartBoundaries = DEFAULT_DAYPART_BOUNDARIES): DaypartInfo {
  const mins = istMinutes(now);
  const hh = Math.floor(mins / 60);
  const mm = mins % 60;
  const hour12 = hh % 12 === 0 ? 12 : hh % 12;
  const ampm = hh >= 12 ? "PM" : "AM";
  const ist_time_label = `${hour12}:${String(mm).padStart(2, "0")} ${ampm} IST`;

  if (mins >= bounds.breakfastStart && mins < bounds.lunchStart) {
    return { id: "breakfast", label: "Breakfast time", ist_time_label, ist_minutes: mins };
  }
  if (mins >= bounds.lunchStart && mins < bounds.eveningStart) {
    return { id: "lunch", label: "Lunch time", ist_time_label, ist_minutes: mins };
  }
  if (mins >= bounds.eveningStart && mins < bounds.dinnerStart) {
    return { id: "evening_snacks", label: "Evening snacks", ist_time_label, ist_minutes: mins };
  }
  if (mins >= bounds.dinnerStart && mins < bounds.lateNightStart) {
    return { id: "dinner", label: "Dinner time", ist_time_label, ist_minutes: mins };
  }
  return { id: "late_night", label: "Late night", ist_time_label, ist_minutes: mins };
}

export const contextualQuerySchema = z.object({
  max_price: z.coerce.number().int().positive().optional(),
  max_eta_minutes: z.coerce.number().int().positive().optional(),
  include_weather: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v !== "false"),
  limit: z.coerce.number().int().min(1).max(6).default(3),
});

// Conservative catalogue-grounded keyword patterns based strictly on the 47 real dish names & 8 cuisines in the official dataset.
const BREAKFAST_PATTERN = /\b(idli|dosa|vada|upma|paratha|chole bhature|khichdi|lemon rice)\b/i;
const SNACK_PATTERN = /\b(pav bhaji|vada pav|pani puri|bhel puri|dabeli|chaat|kathi roll|vada|chikki|manchurian|chilli paneer)\b/i;
const REFRESHING_LIGHT_PATTERN = /\b(salad|fruit custard|rasmalai|sprouts chaat|bhel puri|pani puri|grilled chicken bowl|idli|lemon rice)\b/i;
const COMFORT_WARM_PATTERN = /\b(dal makhani|khichdi|pav bhaji|vada pav|paratha|idli sambar|butter chicken|paneer butter masala|rogan josh|kadai paneer|noodles|manchurian|chilli paneer|biryani|gulab jamun|brownie)\b/i;
const HEARTY_MEAL_PATTERN = /\b(thali|biryani|dal makhani|butter chicken|paneer butter masala|kadai paneer|rogan josh|chettinad|prawn curry|crab masala|fried rice|noodles|grilled chicken bowl|jeera rice)\b/i;

function scoreCandidate(
  dish: Dish,
  restaurant: Restaurant,
  daypart: DaypartId,
  weather: WeatherContext | null,
): { score: number; reason: string } {
  let score = dish.rating * 10 + restaurant.rating * 5;
  const reasons: string[] = [];

  // Daypart ranking signals
  if (daypart === "breakfast" && (BREAKFAST_PATTERN.test(dish.name) || restaurant.cuisine === "South Indian")) {
    score += 30;
    reasons.push("Popular morning dish");
  } else if (daypart === "evening_snacks" && (SNACK_PATTERN.test(dish.name) || restaurant.cuisine === "Street Food")) {
    score += 30;
    reasons.push("Great for evening snacks");
  } else if ((daypart === "lunch" || daypart === "dinner") && HEARTY_MEAL_PATTERN.test(dish.name)) {
    score += 24;
    reasons.push(daypart === "lunch" ? "Filling lunch option" : "Hearty dinner pick");
  } else if (daypart === "late_night" && (HEARTY_MEAL_PATTERN.test(dish.name) || SNACK_PATTERN.test(dish.name))) {
    score += 22;
    reasons.push("Available late night");
  }

  // Weather ranking signals (only when real weather context is available)
  const bucket: WeatherBucket | null = weather?.weather_bucket ?? null;
  if (bucket === "rainy" && COMFORT_WARM_PATTERN.test(dish.name)) {
    score += 28;
    reasons.push(`Comforting choice for ${weather!.condition_label.toLowerCase()}`);
  } else if (bucket === "cool" && COMFORT_WARM_PATTERN.test(dish.name)) {
    score += 24;
    reasons.push(`Comforting pick for cool weather (${weather!.temperature_c}°C)`);
  } else if (bucket === "hot" && (REFRESHING_LIGHT_PATTERN.test(dish.name) || restaurant.cuisine === "Healthy")) {
    score += 28;
    reasons.push(`Lighter choice for warm weather (${weather!.temperature_c}°C)`);
  }

  if (reasons.length === 0) {
    reasons.push(`Open now in ${restaurant.city} · ${restaurant.cuisine}`);
  }

  return { score, reason: reasons.slice(0, 2).join(" · ") };
}

export interface ContextualRecommendation {
  dish_id: string;
  name: string;
  price: number;
  veg_type: Dish["veg_type"];
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[] | null;
  rating: number;
  eta_minutes: number;
  restaurant_id: string;
  restaurant_name: string;
  cuisine: string;
  open_hours: string;
  reason: string;
}

export interface ContextualSuggestionsResult {
  city: City;
  daypart: DaypartInfo;
  headline: string;
  subtitle: string;
  weather: WeatherContext | null;
  weather_mode: "live" | "stale_cache" | "time_only";
  recommendations: ContextualRecommendation[];
  empty_reason: string | null;
}

export function contextualService(
  pool: pg.Pool,
  clock: Clock,
  cfg: Pick<Config, "HOURS_MODE">,
  weather: ReturnType<typeof weatherService>,
  boundaries: DaypartBoundaries = DEFAULT_DAYPART_BOUNDARIES,
) {
  return {
    resolveDaypart: () => resolveDaypart(clock.now(), boundaries),
    getWeatherContext: (city: City) => weather.getCurrentWeather(city),

    async recommend(
      userId: string,
      opts: { max_price?: number; max_eta_minutes?: number; include_weather?: boolean; limit?: number } = {},
    ): Promise<ContextualSuggestionsResult> {
      const now = clock.now();
      const profile = await getProfile(pool, userId);
      const cartRow = (
        await pool.query("select avoid_allergens,diet_restrictions from carts where user_id=$1", [userId])
      ).rows[0] as { avoid_allergens?: string[]; diet_restrictions?: Diet[] } | undefined;
      const effectiveAllergens = [...new Set([...profile.allergens, ...(cartRow?.avoid_allergens ?? [])])];
      const extraDiets: Diet[] = cartRow?.diet_restrictions ?? [];
      const daypart = resolveDaypart(now, boundaries);
      const currentWeather = opts.include_weather === false ? null : await weather.getCurrentWeather(profile.city);

      const dest = destination(profile);
      const restRows = (
        await pool.query("select id,name,city,cuisine,lat,lng,rating,open_hours,is_open,price_band from restaurants where city=$1", [profile.city])
      ).rows as Restaurant[];

      const openRests = restRows.filter((r) => checkRestaurant(profile, r, now, cfg.HOURS_MODE).blocked.length === 0);
      const limit = opts.limit ?? 3;
      const effectiveMaxPrice = opts.max_price ?? profile.budget ?? null;

      const weatherMode: ContextualSuggestionsResult["weather_mode"] = !currentWeather
        ? "time_only"
        : currentWeather.is_stale
          ? "stale_cache"
          : "live";

      const headline = `Good for right now in ${profile.city}`;
      const subtitle = currentWeather
        ? `${daypart.label} (${daypart.ist_time_label}) · ${currentWeather.condition_label}, ${currentWeather.temperature_c}°C`
        : `${daypart.label} (${daypart.ist_time_label})`;

      if (openRests.length === 0) {
        return {
          city: profile.city,
          daypart,
          headline,
          subtitle,
          weather: currentWeather,
          weather_mode: weatherMode,
          recommendations: [],
          empty_reason: `No restaurants in ${profile.city} are currently open at ${daypart.ist_time_label}.`,
        };
      }

      const restMap = new Map(openRests.map((r) => [r.id, r]));
      const dishRows = (
        await pool.query(
          "select id,restaurant_id,name,veg_type,jain_friendly,spice_level,allergens,price,prep_minutes,rating,is_available from dishes where restaurant_id = any($1) and is_available = true",
          [openRests.map((r) => r.id)],
        )
      ).rows as Dish[];

      const scored: { rec: ContextualRecommendation; score: number }[] = [];
      for (const d of dishRows) {
        const r = restMap.get(d.restaurant_id);
        if (!r) continue;
        // Step 1: Hard diet & allergen restrictions (profile + active cart restrictions; never overridden by weather/time)
        const dc = checkDish({ diet: profile.diet, extraDiets, allergens: effectiveAllergens }, d);
        if (dc.blocked.length > 0) continue;
        // Step 2: Budget & ETA constraints
        if (effectiveMaxPrice !== null && d.price > effectiveMaxPrice) continue;
        const etaMinutes = d.prep_minutes + travelMinutes(r, dest);
        if (opts.max_eta_minutes !== undefined && etaMinutes > opts.max_eta_minutes) continue;

        const { score, reason } = scoreCandidate(d, r, daypart.id, currentWeather);
        scored.push({
          score,
          rec: {
            dish_id: d.id,
            name: d.name,
            price: d.price,
            veg_type: d.veg_type,
            jain_friendly: d.jain_friendly,
            spice_level: d.spice_level,
            allergens: d.allergens,
            rating: d.rating,
            eta_minutes: etaMinutes,
            restaurant_id: r.id,
            restaurant_name: r.name,
            cuisine: r.cuisine,
            open_hours: r.open_hours,
            reason,
          },
        });
      }

      scored.sort((a, b) => b.score - a.score || a.rec.price - b.rec.price || a.rec.dish_id.localeCompare(b.rec.dish_id));

      // Diversify across restaurants so the user gets up to 3 varied grounded options
      const picked: ContextualRecommendation[] = [];
      const usedRests = new Set<string>();
      for (const item of scored) {
        if (usedRests.has(item.rec.restaurant_id)) continue;
        picked.push(item.rec);
        usedRests.add(item.rec.restaurant_id);
        if (picked.length >= limit) break;
      }
      if (picked.length < limit) {
        const pickedIds = new Set(picked.map((p) => p.dish_id));
        for (const item of scored) {
          if (pickedIds.has(item.rec.dish_id)) continue;
          picked.push(item.rec);
          pickedIds.add(item.rec.dish_id);
          if (picked.length >= limit) break;
        }
      }

      return {
        city: profile.city,
        daypart,
        headline,
        subtitle,
        weather: currentWeather,
        weather_mode: weatherMode,
        recommendations: picked,
        empty_reason:
          picked.length === 0
            ? `No open dishes in ${profile.city} match your current dietary, allergen, and budget preferences right now.`
            : null,
      };
    },
  };
}
