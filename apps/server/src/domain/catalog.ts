import type pg from "pg";
import type { Clock } from "../clock.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db.ts";
import { notFound } from "../errors.ts";
import { getProfile } from "./auth.ts";
import { checkDish, checkRestaurant, destination, effectiveDietAllows, isWithinHours, normalizeAllergens, normalizeDietRestrictions, travelMinutes, type City, type Diet, type Dish, type Restaurant } from "./rules.ts";

// `description` is deliberately never selected: it is untrusted and contains prompt injections.
const R = "id,name,city,cuisine,lat,lng,round(rating::numeric,1)::float8 rating,open_hours,is_open,price_band";
const D = "id,restaurant_id,name,veg_type,jain_friendly,spice_level,allergens,price,prep_minutes,round(rating::numeric,1)::float8 rating,is_available";
export async function getRestaurant(db: Db, id: string): Promise<Restaurant> {
  const r = (await db.query(`select ${R} from restaurants where id=$1`, [id])).rows[0];
  if (!r) throw notFound(`Restaurant ${id}`);
  return r;
}
export async function getDish(db: Db, id: string): Promise<Dish> {
  const d = (await db.query(`select ${D} from dishes where id=$1`, [id])).rows[0];
  if (!d) throw notFound(`Dish ${id}`);
  return d;
}
export interface SearchArgs {
  query?: string; city?: City; cuisine?: string; dish?: string; diet?: Diet; max_price?: number; min_spice?: number; max_spice?: number;
  max_eta_minutes?: number; avoid_allergens?: string[]; list_open?: boolean; limit?: number;
}
const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map((w) => (w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w));
const hasAll = (needle: string, hay: string) => { const h = words(hay); return words(needle).every((w) => h.includes(w)); };
const about = (r: Restaurant) => `${r.cuisine} restaurant in ${r.city}`;

const DESCRIPTORS = new Set("spicy mild hot light healthy-ish veg vegetarian vegan nonveg non jain food meal lunch dinner breakfast snack something anything nice good best quick fast cheap tasty near me a an the some for with and or under order get want".split(" "));

export function catalogService(pool: pg.Pool, clock: Clock, cfg: Pick<Config, "HOURS_MODE">) {
  /** Null if the text is not a restaurant name; otherwise real open restaurants the user may have meant (possibly none). */
  async function unknownRestaurant(query: string, city: string) {
    const all = (await pool.query("select id,name,city,cuisine,open_hours,is_open from restaurants order by id")).rows;
    const split = (n: string) => n.toLowerCase().split(/\s+/), nameWords = new Set(all.flatMap((r) => split(r.name).slice(0, -1)));
    const food = new Set((await pool.query("select distinct name from dishes")).rows.flatMap((d) => words(d.name)));
    const q = split(query.trim()), number = /^\d+$/.test(q.at(-1)!) ? q.at(-1)! : null, text = number ? q.slice(0, -1) : q;
    // At least one word must not be a food word, so "masala dosa" and "chicken biryani 2" stay food searches.
    if (text.length < 2 || !text.some((w) => !food.has(w)) || !(number || text.every((w) => nameWords.has(w)))) return null;
    return all.filter((r) => r.city === city && r.is_open && isWithinHours(r.open_hours, clock.now())).flatMap((r) => {
      const n = split(r.name), why = number && n.at(-1) === number ? "same number, different name" : text.every((w) => n.includes(w)) ? "same words, different number" : null;
      return why ? [{ restaurant_id: r.id as string, name: r.name as string, cuisine: r.cuisine as string, why }] : [];
    }).slice(0, 5);
  }
  return {
    async search(userId: string, a: SearchArgs) {
      const profile = await getProfile(pool, userId), now = clock.now(), dest = destination(profile);
      const city = a.city ?? profile.city;
      const cartRow = (await pool.query("select avoid_allergens,diet_restrictions from carts where user_id=$1", [userId])).rows[0] as { avoid_allergens?: string[]; diet_restrictions?: Diet[] } | undefined;
      const allergens = [...new Set([...profile.allergens, ...(cartRow?.avoid_allergens ?? []), ...normalizeAllergens(a.avoid_allergens ?? [])])].sort();
      const extraDiets = normalizeDietRestrictions([...(cartRow?.diet_restrictions ?? []), ...(a.diet ? [a.diet] : [])]);
      const restaurants: Restaurant[] = (await pool.query(`select ${R} from restaurants where city=$1 order by rating desc, id`, [city])).rows;
      const byR = new Map<string, Dish[]>();
      for (const d of (await pool.query(`select ${D} from dishes where restaurant_id = any($1) order by price, id`, [restaurants.map((r) => r.id)])).rows as Dish[])
        byR.set(d.restaurant_id, [...(byR.get(d.restaurant_id) ?? []), d]);

      // Words like "spicy" or "dinner" are in no dish name. Matching on them would wrongly report that nothing is available.
      const exact = restaurants.find((r) => r.name.toLowerCase() === a.query?.trim().toLowerCase());
      const qWords = a.query && !exact ? a.query.split(/\s+/) : [], ignored = qWords.filter((w) => words(w).every((x) => DESCRIPTORS.has(x)));
      const query = exact ? undefined : qWords.filter((w) => !ignored.includes(w)).join(" ") || undefined;
      const unknownName = a.query && !exact ? await unknownRestaurant(a.query, city) : null;

      const collect = (f: Pick<SearchArgs, "cuisine" | "dish" | "min_spice" | "max_spice"> & { query?: string; only?: string }) => {
        const excluded: Record<string, number> = {}; // why matching dishes were left out
        const skip = (code: string, n = 1) => { excluded[code] = (excluded[code] ?? 0) + n; };
        const byAllergen: Record<string, number> = {}, selling = new Set<string>(); let byDiet = 0, closed = 0; // facts about every match, whichever rule stopped it first
        const found = [];
        for (const r of restaurants) {
          if (f.only && r.id !== f.only) continue;
          if (f.cuisine && !hasAll(f.cuisine, r.cuisine)) continue;
          const matches = byR.get(r.id)!.filter((d) => (!f.dish || hasAll(f.dish, d.name)) && (!f.query || hasAll(f.query, `${d.name} ${r.cuisine}`)));
          if (!matches.length) continue;
          const rc = checkRestaurant(profile, r, now, cfg.HOURS_MODE);
          if (rc.blocked.length) { skip(rc.blocked[0].code, matches.length); closed += matches.length; continue; }
          selling.add(r.id);
          for (const d of matches) { for (const x of allergens) if (d.allergens?.includes(x)) byAllergen[x] = (byAllergen[x] ?? 0) + 1; if (!effectiveDietAllows(profile.diet, extraDiets, d)) byDiet++; }
          const travel = travelMinutes(r, dest);
          const ok = matches.filter((d) => {
            const c = checkDish({ diet: profile.diet, extraDiets, allergens }, d);
            if (c.blocked.length) { skip(c.blocked[0].code); return false; }
            if (a.max_price !== undefined && d.price > a.max_price) { skip("OVER_MAX_PRICE"); return false; }
            if ((f.min_spice !== undefined && d.spice_level < f.min_spice) || (f.max_spice !== undefined && d.spice_level > f.max_spice)) { skip("SPICE_MISMATCH"); return false; }
            if (a.max_eta_minutes !== undefined && d.prep_minutes + travel > a.max_eta_minutes) { skip("TOO_SLOW"); return false; }
            return true;
          });
          if (!ok.length) continue;
          const distinct = [...new Map([...ok].reverse().map((d) => [d.name, d])).values()].sort((x, y) => y.rating - x.rating).slice(0, 6);
          found.push({
            restaurant_id: r.id, name: r.name, city: r.city, cuisine: r.cuisine, about: about(r), rating: r.rating, open_hours: r.open_hours, price_band: r.price_band,
            matching_dish_count: ok.length,
            dishes: distinct.map((d) => ({ dish_id: d.id, name: d.name, price: d.price, veg_type: d.veg_type, jain_friendly: d.jain_friendly, spice_level: d.spice_level, allergens: d.allergens, rating: d.rating, eta_minutes: d.prep_minutes + travel, warnings: checkDish({ diet: profile.diet, extraDiets, allergens }, d).warnings })),
            warnings: rc.warnings,
          });
        }
        return { found, excluded, byAllergen, byDiet, closed, selling: selling.size };
      };
      const { found, excluded, byAllergen, byDiet, closed, selling } = unknownName ? { found: [], excluded: {} as Record<string, number>, byAllergen: {}, byDiet: 0, closed: 0, selling: 0 } : collect({ ...a, cuisine: exact ? undefined : a.cuisine, query, only: exact?.id });
      const reallyOpen = restaurants.filter((r) => r.is_open && isWithinHours(r.open_hours, now)), openAny = [...new Set(reallyOpen.map((r) => r.cuisine))].sort();
      const LIMITS: Record<string, string> = { OVER_MAX_PRICE: "cost more than the price limit", TOO_SLOW: "take longer than the time limit", SPICE_MISMATCH: "have a different spice level", DISH_UNAVAILABLE: "are out of stock", ALLERGEN_UNVERIFIED: "have no allergen data" };
      const reason = found.length || unknownName ? undefined
        : selling ? `${selling} open ${selling === 1 ? "restaurant" : "restaurants"} in ${city} ${selling === 1 ? "sells" : "sell"} this, so it is not closed. Every matching dish was excluded: ${[...Object.entries(byAllergen).map(([k, n]) => `${n} contain ${k.replaceAll("_", " ")}`), ...(byDiet ? [`${byDiet} do not fit the diet`] : []), ...Object.entries(LIMITS).filter(([k]) => excluded[k]).map(([k, t]) => `${excluded[k]} ${t}`)].join("; ")}.`
        : closed ? `The restaurants in ${city} that sell this are closed right now. Allergens and diet are not the reason.`
        : `No restaurant in ${city} sells this. Nothing was excluded for an allergen or diet.`;
      const openCuisines = [...new Set(restaurants.filter((r) => !checkRestaurant(profile, r, now, cfg.HOURS_MODE).blocked.length
        && byR.get(r.id)!.some((d) => !checkDish({ diet: profile.diet, extraDiets, allergens }, d).blocked.length)).map((r) => r.cuisine))].sort();
      // Open means the dataset flag and the current time agree. Listed whether or not the user can eat there; the dish count says that.
      const openList = !a.list_open ? undefined : restaurants.filter((r) => r.is_open && isWithinHours(r.open_hours, now) && (!a.cuisine || hasAll(a.cuisine, r.cuisine)))
        .map((r) => ({ restaurant_id: r.id, name: r.name, city: r.city, cuisine: r.cuisine, open_hours: r.open_hours, open_now: true as const, orderable_dish_count: byR.get(r.id)!.filter((d) => !checkDish({ diet: profile.diet, extraDiets, allergens }, d).blocked.length).length }));
      // Alternatives drop only what the user asked to eat. Price, time, diet and allergen limits still apply. One per cuisine first.
      let alternatives: typeof found = [];
      if (!found.length && !unknownName) {
        const all = collect({}).found, first = all.filter((x, i) => all.findIndex((y) => y.cuisine === x.cuisine) === i);
        alternatives = [...first, ...all.filter((x) => !first.includes(x))].slice(0, 4).map((x) => ({ ...x, dishes: x.dishes.slice(0, 3) }));
      }
      const note = unknownName ? `No restaurant is called "${a.query}". ${unknownName.length ? "similar_restaurants may be what the user meant, but that is uncertain: ask, and do not order until they confirm." : "Ask the user which restaurant they mean."}`
        : found.length ? undefined
        : `${reason} ${alternatives.length ? "verified_alternatives are open now and meet the same price, time, diet and allergen limits." : "Nothing else meets the same limits either."}`;
      return {
        city, delivery_to: { label: dest.label, approximate: dest.approximate }, total_restaurants: found.length, restaurants: found.slice(0, a.limit ?? 5), excluded_matches: excluded,
        excluded_by_allergen: byAllergen, open_restaurants_matched: selling, searched_for: { query: query ?? null, dish: a.dish ?? null, cuisine: exact ? null : a.cuisine ?? null, restaurant: exact?.name ?? null }, cuisines_with_open_restaurants: openAny, ...(reason ? { no_match_reason: reason } : {}),
        ...(exact ? { asked_restaurant: { restaurant_id: exact.id, name: exact.name, city: exact.city, open_hours: exact.open_hours, open_now: exact.is_open && isWithinHours(exact.open_hours, now) } } : {}),
        ...(openList ? { open_restaurants: openList, open_restaurant_count: openList.length, ...(a.cuisine ? { open_restaurants_cuisine: a.cuisine } : {}) } : {}),
        open_now_cuisines: openCuisines, limits_applied: { max_price: a.max_price ?? null, max_eta_minutes: a.max_eta_minutes ?? null, avoid_allergens: allergens },
        ...(ignored.length ? { ignored_query_words: ignored } : {}), ...(unknownName ? { restaurant_name_not_found: a.query, similar_restaurants: unknownName } : {}),
        ...(alternatives.length ? { verified_alternatives: alternatives } : {}), ...(note ? { note } : {}),
      };
    },
    async menu(userId: string, restaurantId: string) {
      const profile = await getProfile(pool, userId), r = await getRestaurant(pool, restaurantId), dest = destination(profile), travel = travelMinutes(r, dest);
      const cartRow = (await pool.query("select avoid_allergens,diet_restrictions from carts where user_id=$1", [userId])).rows[0] as { avoid_allergens?: string[]; diet_restrictions?: Diet[] } | undefined;
      const avoid: string[] = cartRow?.avoid_allergens ?? [];
      const extraDiets: Diet[] = cartRow?.diet_restrictions ?? [];
      const rc = checkRestaurant(profile, r, clock.now(), cfg.HOURS_MODE);
      const dishes: Dish[] = (await pool.query(`select ${D} from dishes where restaurant_id=$1 order by id`, [r.id])).rows;
      return {
        restaurant: { restaurant_id: r.id, name: r.name, city: r.city, cuisine: r.cuisine, about: about(r), rating: r.rating, open_hours: r.open_hours, price_band: r.price_band, accepting_orders: !rc.blocked.length, blocked_reasons: rc.blocked, warnings: rc.warnings },
        dishes: dishes.map((d) => {
          const c = checkDish({ diet: profile.diet, extraDiets, allergens: [...new Set([...profile.allergens, ...avoid])] }, d);
          return { dish_id: d.id, name: d.name, price: d.price, veg_type: d.veg_type, jain_friendly: d.jain_friendly, spice_level: d.spice_level, allergens: d.allergens, rating: d.rating, prep_minutes: d.prep_minutes, eta_minutes: d.prep_minutes + travel, is_available: d.is_available, orderable: !c.blocked.length && !rc.blocked.length, blocked_reasons: c.blocked, warnings: c.warnings };
        }),
      };
    },
  };
}
