// Input schemas shared by REST and MCP. These parameter names are this project's own design, not an official contract.
import { z } from "zod";
import { CITIES, DIETS, ORDER_LIFECYCLE, STAGES, normalizeCity, type City } from "./domain/rules.ts";

const cityEnum = z.enum(Object.keys(CITIES) as [City, ...City[]]);
const city = z.string().transform((v) => normalizeCity(v) ?? v).pipe(cityEnum);
const allergens = z.array(z.string().trim().min(1).max(40)).max(20);
const diet = z.enum(DIETS);
export const profileInput = z.object({ diet, allergens: allergens.default([]), city, budget: z.number().int().positive().max(1_000_000).nullish() });
export const registerInput = profileInput.extend({ email: z.email().max(200), password: z.string().min(8).max(200) });
export const loginInput = z.object({ email: z.string().max(200), password: z.string().max(200) });
export const profilePatch = z.strictObject({
  diet: diet.optional(), allergens: allergens.optional(), city: city.optional(), budget: z.number().int().positive().max(1_000_000).nullable().optional(),
  address: z.string().trim().min(3).max(300).nullable().optional(), lat: z.number().min(-90).max(90).nullable().optional(), lng: z.number().min(-180).max(180).nullable().optional(),
});

const maxTotal = z.number().int().positive().nullable().optional().describe("Hard limit in rupees for the WHOLE cart, only when the user states one (e.g. 'under 300'). It stays on the cart until changed; null removes it.");
const maxEta = z.number().int().positive().nullable().optional().describe("Hard delivery-time limit in minutes, only when the user states one (e.g. 'within 30 minutes'). It stays on the cart until changed; null removes it.");
const avoid = allergens.optional().describe("Extra allergens the user mentioned that are not in their profile. They stay on the cart until it is emptied.");
export const tools = {
  search_restaurants: z.strictObject({
    query: z.string().trim().min(1).max(100).optional().describe("A dish or cuisine word, or an exact restaurant name. Not adjectives: use min_spice for spicy, diet for vegetarian"),
    city: city.optional().describe("Defaults to the user's city, which is the only one that can be delivered to"),
    cuisine: z.string().trim().min(1).max(50).optional().describe("South Indian, North Indian, Chinese, Street Food, Healthy, Seafood, Biryani or Desserts"),
    dish: z.string().trim().min(1).max(100).optional().describe("Words that must appear in the dish name"),
    diet: diet.optional().describe("Narrow further than the profile diet for this search, e.g. a non-veg user asking for vegetarian food"),
    max_price: z.number().int().positive().optional().describe("Highest price per dish in rupees"),
    min_spice: z.number().int().min(0).max(5).optional().describe("Spice level 0 to 5; 4 or more is spicy"),
    max_spice: z.number().int().min(0).max(5).optional(),
    max_eta_minutes: z.number().int().positive().optional().describe("Longest acceptable delivery time, including travel"),
    avoid_allergens: allergens.optional().describe("Allergens to exclude in addition to the profile's"),
    list_open: z.boolean().optional().describe("true when the user asks which restaurants are open: also returns open_restaurants, every restaurant open now in the city"),
    limit: z.number().int().min(1).max(20).optional().describe("Restaurants to return, default 5"),
  }),
  get_menu: z.strictObject({ restaurant_id: z.string().min(1).max(20).describe("Restaurant ID such as R001") }),
  add_to_cart: z.strictObject({
    dish_id: z.string().min(1).max(20).describe("Dish ID such as D0001, never a name"),
    quantity: z.number().int().min(0).max(50).optional().describe("Default 1"),
    mode: z.enum(["add", "set"]).optional().describe("add (default) increases the quantity; set replaces it, and set with 0 removes the dish"),
    max_total: maxTotal, max_eta_minutes: maxEta, avoid_allergens: avoid,
  }),
  view_cart: z.strictObject({}),
  preview_order: z.strictObject({ max_total: maxTotal, max_eta_minutes: maxEta, avoid_allergens: avoid }),
  place_order: z.strictObject({
    confirmation_id: z.string().min(1).max(100).describe("From the preview the user just agreed to"),
    big_order_ack: z.boolean().optional().describe("true only after the user separately acknowledged a total above 2000 rupees"),
  }),
  track_order: z.strictObject({ order_id: z.uuid().optional().describe("Defaults to the latest order") }),
  cancel_order: z.strictObject({ order_id: z.uuid() }),
};
export type ToolName = keyof typeof tools;
export const cartItemInput = tools.add_to_cart.omit({ dish_id: true });

// Output schemas (looseObject: extra fields may be added later without breaking clients).
const issue = z.object({ code: z.string(), message: z.string() });
const place = z.object({ label: z.string(), approximate: z.boolean() });
const dishOut = z.looseObject({ dish_id: z.string(), name: z.string(), price: z.number(), veg_type: z.enum(["veg", "egg", "nonveg"]), jain_friendly: z.boolean(), spice_level: z.number(), allergens: z.array(z.string()).nullable(), eta_minutes: z.number(), warnings: z.array(issue) });
const cartOut = z.looseObject({
  restaurant: z.looseObject({ restaurant_id: z.string(), name: z.string() }).nullable(),
  items: z.array(z.looseObject({ dish_id: z.string(), name: z.string(), quantity: z.number(), unit_price: z.number(), line_total: z.number() })),
  total: z.number(), currency: z.literal("INR"), delivery_to: place, eta: z.looseObject({ minutes: z.number(), approximate: z.boolean() }).nullable(),
  requires_big_order_ack: z.boolean(), blocked_reasons: z.array(issue), warnings: z.array(issue),
});
const orderStage = { status: z.enum([...STAGES, "cancelled"]), lifecycle_status: z.enum(ORDER_LIFECYCLE) };
const orderOut = z.looseObject({
  order_id: z.string(), ...orderStage, total: z.number(), delivery_to: place,
  estimated_delivery_at: z.string().nullable(), minutes_remaining: z.number().nullable(), can_cancel: z.boolean(), history: z.array(z.object({ ...orderStage, at: z.string() })),
});
export const outputs: Record<ToolName, z.ZodType> = {
  search_restaurants: z.looseObject({ city: z.string(), total_restaurants: z.number(), restaurants: z.array(z.looseObject({ restaurant_id: z.string(), name: z.string(), cuisine: z.string(), dishes: z.array(dishOut) })), excluded_matches: z.record(z.string(), z.number()),
    excluded_by_allergen: z.record(z.string(), z.number()), open_restaurants_matched: z.number(), cuisines_with_open_restaurants: z.array(z.string()), no_match_reason: z.string().optional(), open_now_cuisines: z.array(z.string()),
    open_restaurants: z.array(z.looseObject({ restaurant_id: z.string(), name: z.string(), city: z.string(), cuisine: z.string(), open_hours: z.string(), open_now: z.literal(true), orderable_dish_count: z.number() })).optional(), open_restaurant_count: z.number().optional() }),
  get_menu: z.looseObject({ restaurant: z.looseObject({ restaurant_id: z.string(), name: z.string(), accepting_orders: z.boolean() }), dishes: z.array(dishOut.extend({ orderable: z.boolean(), blocked_reasons: z.array(issue) })) }),
  add_to_cart: cartOut, view_cart: cartOut,
  preview_order: cartOut.extend({ confirmation_id: z.string(), expires_at: z.string(), summary: z.string() }),
  place_order: orderOut, track_order: orderOut, cancel_order: orderOut,
};
