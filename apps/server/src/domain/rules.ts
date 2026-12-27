// Pure, deterministic business rules. No database, no clock reads, no LLM.
import { createHash } from "node:crypto";

export const DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const;
export type Diet = (typeof DIETS)[number];
export const CITIES = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 }, Mumbai: { lat: 19.076, lng: 72.8777 }, Delhi: { lat: 28.6139, lng: 77.209 },
  Hyderabad: { lat: 17.385, lng: 78.4867 }, Chennai: { lat: 13.0827, lng: 80.2707 }, Pune: { lat: 18.5204, lng: 73.8567 },
} as const;
export type City = keyof typeof CITIES;
export const LABELLED_ALLERGENS = ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"];
export const BIG_ORDER_LIMIT = 2000;

export interface Profile { diet: Diet; allergens: string[]; city: City; budget: number | null; address: string | null; lat: number | null; lng: number | null }
export interface Dish { id: string; restaurant_id: string; name: string; veg_type: "veg" | "egg" | "nonveg"; jain_friendly: boolean; spice_level: number; allergens: string[] | null; price: number; prep_minutes: number; rating: number; is_available: boolean }
export interface Restaurant { id: string; name: string; city: City; cuisine: string; lat: number; lng: number; rating: number; open_hours: string; is_open: boolean; price_band: number }
export interface Issue { code: string; message: string }
export interface Check { blocked: Issue[]; warnings: Issue[] }

const CITY_ALIASES: Record<string, City> = { bangalore: "Bengaluru", bombay: "Mumbai", "new delhi": "Delhi", madras: "Chennai", poona: "Pune" };
export function normalizeCity(s: string): City | null {
  const k = s.trim().toLowerCase();
  return CITY_ALIASES[k] ?? (Object.keys(CITIES) as City[]).find((c) => c.toLowerCase() === k) ?? null;
}

const ALLERGEN_ALIASES: Record<string, string[]> = {
  peanuts: ["peanut"], groundnut: ["peanut"], nut: ["peanut", "tree_nut"], nuts: ["peanut", "tree_nut"],
  tree_nuts: ["tree_nut"], treenut: ["tree_nut"], treenuts: ["tree_nut"], cashew: ["tree_nut"], almond: ["tree_nut"], walnut: ["tree_nut"], pistachio: ["tree_nut"],
  milk: ["dairy"], lactose: ["dairy"], cheese: ["dairy"], paneer: ["dairy"], wheat: ["gluten"], eggs: ["egg"], soya: ["soy"], soybean: ["soy"],
  prawn: ["shellfish"], shrimp: ["shellfish"], crab: ["shellfish"], crustacean: ["shellfish"], crustaceans: ["shellfish"], seafood: ["shellfish", "fish"],
};
export function normalizeAllergens(list: string[]): string[] {
  const out = new Set<string>();
  for (const raw of list) {
    let k = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (!k || k === "none") continue;
    if (!ALLERGEN_ALIASES[k] && !LABELLED_ALLERGENS.includes(k) && k.endsWith("s")) {
      const one = k.slice(0, -1);
      if (ALLERGEN_ALIASES[one] || LABELLED_ALLERGENS.includes(one)) k = one;
    }
    for (const a of ALLERGEN_ALIASES[k] ?? [k]) out.add(a);
  }
  return [...out].sort();
}

export function dietAllows(diet: Diet, d: Pick<Dish, "veg_type" | "jain_friendly">): boolean {
  switch (diet) {
    case "nonveg": return true;
    case "eggetarian": return d.veg_type === "veg" || d.veg_type === "egg";
    case "veg": return d.veg_type === "veg";
    case "jain": return d.veg_type === "veg" && d.jain_friendly;
    default: return false; // unknown diet fails closed
  }
}

/** Normalizes and deduplicates hard dietary restrictions (never allows unknown diets). */
export function normalizeDietRestrictions(list: readonly string[]): Diet[] {
  const out = new Set<Diet>();
  for (const raw of list) {
    const k = raw.trim().toLowerCase();
    if ((DIETS as readonly string[]).includes(k) && k !== "nonveg") {
      out.add(k as Diet);
    }
  }
  return [...out].sort() as Diet[];
}

/** Authoritative dietary intersection: dish must satisfy permanent profile diet AND every active hard restriction. */
export function effectiveDietAllows(
  profileDiet: Diet,
  extraDiets: readonly Diet[],
  d: Pick<Dish, "veg_type" | "jain_friendly">,
): boolean {
  if (!dietAllows(profileDiet, d)) return false;
  for (const extra of extraDiets) {
    if (!dietAllows(extra, d)) return false;
  }
  return true;
}

export function checkDish(p: { diet: Diet; extraDiets?: readonly Diet[]; allergens: string[] }, d: Dish): Check {
  const blocked: Issue[] = [], warnings: Issue[] = [];
  if (!d.is_available) blocked.push({ code: "DISH_UNAVAILABLE", message: `${d.name} is currently unavailable` });
  if (!dietAllows(p.diet, d)) {
    blocked.push({ code: "DIET_BLOCKED", message: `${d.name} does not fit a ${p.diet} diet` });
  } else if (p.extraDiets?.length) {
    const failed = p.extraDiets.find((ed) => !dietAllows(ed, d));
    if (failed) blocked.push({ code: "DIET_BLOCKED", message: `${d.name} does not fit your requested ${failed} diet` });
  }
  for (const a of p.allergens) {
    const label = a.replaceAll("_", " ");
    if (d.allergens?.includes(a)) blocked.push({ code: "ALLERGEN_BLOCKED", message: `${d.name} contains ${label}` });
    else if (!d.allergens) blocked.push({ code: "ALLERGEN_UNVERIFIED", message: `${d.name} has no allergen data, so ${label} cannot be ruled out` });
    else if (!LABELLED_ALLERGENS.includes(a)) {
      // The catalogue does not track this allergen. Block obvious name matches; otherwise say it is unverified.
      if (d.name.toLowerCase().includes(label)) blocked.push({ code: "ALLERGEN_BLOCKED", message: `${d.name} appears to contain ${label}` });
      else warnings.push({ code: "ALLERGEN_UNVERIFIED", message: `The catalogue does not label ${label}, so ${d.name} cannot be confirmed safe for a ${label} allergy` });
    }
  }
  return { blocked, warnings };
}

export function istMinutes(now: Date): number { return (now.getUTCHours() * 60 + now.getUTCMinutes() + 330) % 1440; }
export function isWithinHours(hours: string, now: Date): boolean {
  const m = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(hours);
  if (!m) return false; // unreadable hours fail closed
  const open = +m[1] * 60 + +m[2], close = +m[3] * 60 + +m[4], t = istMinutes(now);
  return open < close ? t >= open && t < close : t >= open || t < close;
}
export function checkRestaurant(p: { city: City }, r: Restaurant, now: Date, mode: "strict" | "flag_only"): Check {
  const blocked: Issue[] = [], warnings: Issue[] = [];
  if (!r.is_open) blocked.push({ code: "RESTAURANT_CLOSED", message: `${r.name} is closed and not taking orders` });
  if (r.city !== p.city) blocked.push({ code: "OUT_OF_DELIVERY_AREA", message: `${r.name} is in ${r.city} and does not deliver to ${p.city}` });
  if (!isWithinHours(r.open_hours, now))
    (mode === "strict" ? blocked : warnings).push({ code: "OUTSIDE_OPENING_HOURS", message: `${r.name} is outside its opening hours (${r.open_hours} IST)` });
  return { blocked, warnings };
}

export function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180, h = Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
export interface Destination { label: string; approximate: boolean; lat: number; lng: number }
export function destination(p: Profile): Destination {
  const exact = p.lat !== null && p.lng !== null;
  const c = exact ? { lat: p.lat!, lng: p.lng! } : CITIES[p.city];
  return { label: p.address ? `${p.address}, ${p.city}` : `${p.city} city centre (approximate, no address saved)`, approximate: !exact, ...c };
}
/** Travel = straight-line distance x 1.3 road factor at 20 km/h. */
export function travelMinutes(r: { lat: number; lng: number }, d: Destination): number {
  return Math.max(1, Math.ceil(((haversineKm(r, d) * 1.3) / 20) * 60));
}

export function cartHash(x: { restaurantId: string; items: { dish_id: string; quantity: number; unit_price: number }[]; address: Destination }): string {
  const items = [...x.items].sort((a, b) => (a.dish_id < b.dish_id ? -1 : 1)).map((i) => [i.dish_id, i.quantity, i.unit_price]);
  return createHash("sha256").update(JSON.stringify([x.restaurantId, items, x.address.label, x.address.lat, x.address.lng])).digest("hex");
}

export const STAGES = ["placed", "confirmed", "preparing", "out_for_delivery", "delivered"] as const;
export type OrderStatus = (typeof STAGES)[number] | "cancelled";
/** The database and existing clients retain their original status values. */
export const ORDER_LIFECYCLE = {
  placed: "PLACED",
  confirmed: "ACCEPTED",
  preparing: "PREPARING",
  out_for_delivery: "OUT_FOR_DELIVERY",
  delivered: "DELIVERED",
  cancelled: "CANCELLED",
} as const satisfies Record<OrderStatus, string>;

export type LifecycleStatus = (typeof ORDER_LIFECYCLE)[OrderStatus];

export function isOrderStatus(status: unknown): status is OrderStatus {
  return typeof status === "string" && Object.hasOwn(ORDER_LIFECYCLE, status);
}

export function orderStatusFields(status: OrderStatus) {
  return { status, lifecycle_status: ORDER_LIFECYCLE[status] };
}

/** Lower-case stage wording used in customer replies and spoken status summaries. */
export function orderStatusText(status: string): string {
  return isOrderStatus(status) ? ORDER_LIFECYCLE[status].toLowerCase() : status;
}

/** Minutes after placement at which each stage starts. */
export function stageOffsets(prep: number, travel: number): Record<(typeof STAGES)[number], number> {
  return { placed: 0, confirmed: 1, preparing: 3, out_for_delivery: Math.max(4, prep), delivered: Math.max(4, prep) + travel };
}
