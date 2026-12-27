import type { VoiceChoice } from "../../shared/voiceChoice.ts";

export type Diet = "veg" | "jain" | "eggetarian" | "nonveg";
export type VegType = "veg" | "egg" | "nonveg";
export type DietProfileType = "fat_loss" | "muscle_building" | "weight_gain" | "custom";
export type DietPreference = "any" | "veg" | "nonveg" | "jain";
export type WeekdayPreference = "any" | "veg_only" | "nonveg_only" | "jain_only";
export type MealTiming = "breakfast" | "lunch" | "pre_workout" | "post_workout" | "dinner" | "any_time";
export type PreferredMealType = "breakfast" | "lunch" | "dinner" | "snack" | "light" | "dessert";
export type Weekday = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";

export interface DaySchedule {
  preference: WeekdayPreference;
  rest_day: boolean;
  rest_effective_from?: string | null;
}

export type WeeklySchedule = Record<Weekday, DaySchedule>;

export interface DietProfile {
  id: string;
  user_id: string;
  name: string;
  profile_type: DietProfileType;
  daily_calorie_target: number | null;
  daily_protein_target: number | null;
  meal_budget: number | null;
  diet_preference: DietPreference;
  preferred_meal_types: PreferredMealType[];
  meal_timing: MealTiming;
  weekly_schedule: WeeklySchedule;
  created_at: string;
  updated_at: string;
}

export interface ActiveDietContext {
  profile_id: string;
  profile_name: string;
  profile_type: DietProfileType;
  weekday: Weekday;
  today_preference: WeekdayPreference;
  is_rest_day: boolean;
  diet_preference: DietPreference;
  effective_soft_diet: "any" | "veg" | "nonveg" | "jain";
  conflict_with_hard_diet: boolean;
  conflict_note: string | null;
  meal_budget: number | null;
  daily_calorie_target: number | null;
  daily_protein_target: number | null;
  meal_timing: MealTiming;
  preferred_meal_types: PreferredMealType[];
  nutrition_verified_in_catalog: false;
}

export interface DietState {
  diet_mode_enabled: boolean;
  active_profile_id: string | null;
  active_profile: DietProfile | null;
  profiles: DietProfile[];
  today_weekday: Weekday;
  active_context: ActiveDietContext | null;
}

export interface DietProfileInput {
  name: string;
  profile_type: DietProfileType;
  daily_calorie_target?: number | null;
  daily_protein_target?: number | null;
  meal_budget?: number | null;
  diet_preference?: DietPreference;
  preferred_meal_types?: PreferredMealType[];
  meal_timing?: MealTiming;
  weekly_schedule?: Record<Weekday, { preference: WeekdayPreference; rest_day: boolean }>;
  activate?: boolean;
}

export function localWeekday(now = new Date()): Weekday {
  const map: Weekday[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  return map[now.getDay()];
}

export interface Issue {
  code: string;
  message: string;
}

export interface Dish {
  dish_id: string;
  name: string;
  price: number;
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[] | null;
  rating?: number;
  prep_minutes?: number;
  eta_minutes: number;
  is_available?: boolean;
  orderable?: boolean;
  blocked_reasons?: Issue[];
  warnings: Issue[];
}

export interface Restaurant {
  restaurant_id: string;
  name: string;
  city?: string;
  cuisine: string;
  about?: string;
  rating: number;
  open_hours?: string;
  price_band?: number;
  matching_dish_count?: number;
  orderable_dish_count?: number;
  total_dish_count?: number;
  fastest_eta_minutes?: number | null;
  min_price?: number | null;
  max_price?: number | null;
  diet_capabilities?: {
    has_veg: boolean;
    has_nonveg: boolean;
    has_egg: boolean;
    has_jain: boolean;
  };
  dishes: Dish[];
  warnings?: Issue[];
  accepting_orders?: boolean;
  open_now?: boolean;
  blocked_reasons?: Issue[];
}

export interface DiscoverDish extends Dish {
  restaurant_id: string;
  restaurant_name: string;
  restaurant_cuisine: string;
  restaurant_rating: number;
  restaurant_open_hours: string;
  restaurant_accepting_orders: boolean;
}

export interface DiscoverParams {
  q?: string;
  cuisine?: string;
  diet_filter?: "all" | "veg" | "nonveg" | "jain";
  open_only?: boolean;
  price_band?: 1 | 2 | 3;
  min_rating?: number;
  max_price?: number;
  max_eta_minutes?: number;
  sort?: "rating" | "eta" | "price_asc" | "price_desc" | "diet_match";
  weekday?: Weekday;
}

export interface DiscoverResult {
  city: string;
  delivery_to: { label: string; approximate: boolean };
  total_in_city: number;
  open_in_city: number;
  cuisines: string[];
  diet_context?: ActiveDietContext | null;
  restaurants: Restaurant[];
  total_matching_dishes: number;
  matching_dishes: DiscoverDish[];
  filters_applied: {
    q: string | null;
    cuisine: string | null;
    diet_filter: "all" | "veg" | "nonveg" | "jain";
    open_only: boolean;
    price_band: number | null;
    min_rating: number | null;
    max_price: number | null;
    max_eta_minutes: number | null;
    sort: "rating" | "eta" | "price_asc" | "price_desc" | "diet_match";
  };
}

export interface OpenRestaurant {
  restaurant_id: string;
  name: string;
  city: string;
  cuisine: string;
  open_hours: string;
  open_now: boolean;
  orderable_dish_count?: number;
}

export interface AskedRestaurant {
  restaurant_id: string;
  name: string;
  city: string;
  open_hours: string;
  open_now: boolean;
}

export interface SimilarRestaurant {
  restaurant_id: string;
  name: string;
  cuisine: string;
  why: string;
}

export interface SearchResult {
  city: string;
  delivery_to: { label: string; approximate: boolean };
  total_restaurants: number;
  restaurants: Restaurant[];
  verified_alternatives?: Restaurant[];
  open_restaurants?: OpenRestaurant[];
  open_restaurant_count?: number;
  asked_restaurant?: AskedRestaurant;
  excluded_matches: Record<string, number>;
  excluded_by_allergen: Record<string, number>;
  open_restaurants_matched: number;
  searched_for: {
    query: string | null;
    dish: string | null;
    cuisine: string | null;
    restaurant: string | null;
  };
  cuisines_with_open_restaurants: string[];
  open_now_cuisines: string[];
  no_match_reason?: string;
  limits_applied?: {
    max_price: number | null;
    max_eta_minutes: number | null;
    avoid_allergens: string[];
  };
  restaurant_name_not_found?: string;
  similar_restaurants?: SimilarRestaurant[];
  note?: string;
}

export interface MenuResult {
  restaurant: Omit<Restaurant, "dishes"> & {
    accepting_orders: boolean;
    blocked_reasons: Issue[];
    warnings: Issue[];
  };
  dishes: Dish[];
}

export interface CartItem {
  dish_id: string;
  name: string;
  quantity: number;
  unit_price: number;
  line_total: number;
  veg_type: VegType;
  allergens?: string[] | null;
}

export interface Cart {
  restaurant: { restaurant_id?: string; name: string; cuisine: string } | null;
  items: CartItem[];
  item_count: number;
  total: number;
  currency?: string;
  max_total: number | null;
  max_eta_minutes: number | null;
  avoid_allergens?: string[];
  delivery_to: { label: string; approximate: boolean };
  eta: { minutes: number; prep_minutes: number; travel_minutes: number } | null;
  requires_big_order_ack?: boolean;
  blocked_reasons: Issue[];
  warnings: Issue[];
}

export interface Preview extends Cart {
  confirmation_id?: string;
  expires_at: string;
  summary?: string;
  subtotal?: number;
  discount_inr?: number;
  final_total?: number;
  coupon?: {
    id: string;
    code: string;
    discount_inr: number;
    min_order_inr: number;
    expires_at: string;
  } | null;
}

export interface OrderStage {
  status: string;
  // Older conversation snapshots and servers may supply only the legacy status.
  lifecycle_status?: "PLACED" | "ACCEPTED" | "PREPARING" | "OUT_FOR_DELIVERY" | "DELIVERED" | "CANCELLED";
}

export interface Order extends OrderStage {
  order_id: string;
  restaurant: { restaurant_id?: string; name: string };
  items: { dish_id: string; name: string; unit_price?: number; quantity: number }[];
  total: number;
  subtotal?: number;
  discount_inr?: number;
  coupon_code?: string;
  coupon_restored?: boolean;
  currency?: string;
  delivery_to: { label: string; approximate?: boolean };
  placed_at: string;
  estimated_delivery_at?: string | null;
  minutes_remaining: number | null;
  can_cancel: boolean;
  history: (OrderStage & { at: string })[];
}

export type VoiceLanguageHint = "auto" | "en-IN" | "hi-IN" | "kn-IN" | "te-IN";
export type VoiceDetectedLanguage = "en-IN" | "hi-IN" | "kn-IN" | "te-IN" | "unknown";

export interface VoiceConfig {
  voice_provider: "legacy" | "openai_live";
  openai_live_enabled: boolean;
  openai_live_ready: boolean;
  openai_live_model: string;
  idle_timeout_ms: number;
  max_session_minutes: number;
}

export interface OpenAILiveSessionResponse {
  live_session_id: string;
  conversation_id: string;
  model: string;
  sdp_answer: string;
  idle_timeout_ms: number;
  max_session_minutes: number;
}

export type ConversationLiveEvent =
  | { type: "stream_ready"; conversation_id: string }
  | {
      type: "turn_start";
      conversation_id: string;
      request_id: string;
      origin: "text" | "voice";
      channel: "web_text" | "live_voice" | "composer_dictation";
      text: string;
      live_session_id?: string;
    }
  | (Event & { origin?: "text" | "voice"; channel?: string; request_id?: string });

export interface VoiceLanguageAnalysis {
  detected_language: VoiceDetectedLanguage;
  script: "latin" | "devanagari" | "kannada" | "telugu" | "mixed" | "none";
  code_switched: boolean;
  reliable: boolean;
  provider_confidence: number;
  note: string | null;
}

export interface VoiceValidationResult {
  status: "ready" | "clarify";
  reasons: string[];
  clarification_prompt: string | null;
  matched_dishes: { id: string; name: string; restaurant_name: string }[];
  matched_restaurants: { id: string; name: string }[];
  ambiguous_quantity: boolean;
  incomplete_utterance: boolean;
  requires_explicit_confirmation: boolean;
  preview_non_confirmation?: true;
  spoken_yes_candidate?: true;
}

export interface VoiceTranscribeResult {
  transcript: string;
  english_text: string | null;
  detected_language: VoiceDetectedLanguage;
  confidence: number;
  low_confidence: boolean;
  confirm_intent: "yes" | "no" | "none";
  language?: VoiceLanguageAnalysis;
  validation?: VoiceValidationResult;
}

export type MealSlot = "breakfast" | "lunch" | "pre_workout" | "post_workout" | "dinner" | "snack" | "other";
export type CouponTierCode = "COUPON_20" | "COUPON_50" | "COUPON_120";

export interface RewardMilestone {
  code: "streak_3" | "streak_7" | "streak_14" | "streak_30";
  label: string;
  days: number;
  points: number;
  achieved: boolean;
  achieved_at: string | null;
  progress_days: number;
}

export interface MealLog {
  id: string;
  source: "twiggy_order" | "external_self_reported";
  order_id: string | null;
  diet_profile_id: string | null;
  meal_date: string;
  meal_slot: MealSlot;
  title: string;
  veg_type: VegType | null;
  jain_friendly: boolean | null;
  total_price: number | null;
  matched_preferences: boolean;
  match_summary: string;
  verification_level: "catalog_verified_diet" | "self_reported";
  points_awarded: number;
  created_at: string;
}

export interface RewardLedgerEntry {
  id: number;
  event_type: "meal_match" | "streak_milestone" | "coupon_redeem";
  points_delta: number;
  balance_after: number;
  reference_id: string;
  note: string;
  created_at: string;
}

export interface RewardCoupon {
  id: string;
  code: string;
  tier_code: CouponTierCode;
  points_spent: number;
  discount_inr: number;
  min_order_inr: number;
  status: "active" | "used" | "expired";
  used_order_id: string | null;
  issued_at: string;
  expires_at: string;
  used_at: string | null;
}

export interface CheckoutCoupon extends RewardCoupon {
  eligible: boolean;
  reason: string | null;
  preview_discount_inr: number;
  preview_final_total: number;
}

export interface EligibleOrder extends OrderStage {
  order_id: string;
  restaurant_name: string;
  total: number;
  placed_at: string;
  order_date: string;
  items: { name: string; quantity: number; unit_price: number }[];
}

export interface RewardsSummary {
  today_date: string;
  points_balance: number;
  daily_reward_earned_today: boolean;
  current_streak_days: number;
  longest_streak_days: number;
  total_recorded_meals: number;
  matched_meals_count: number;
  rules: {
    daily_meal_points: number;
    max_rewarded_meals_per_day: number;
    max_backdate_days: number;
    milestones: { code: string; days: number; points: number; label: string }[];
    coupon_tiers: {
      code: CouponTierCode;
      points: number;
      discount_inr: number;
      min_order_inr: number;
      expiry_days: number;
      label: string;
    }[];
  };
  milestones: RewardMilestone[];
  recent_meals: MealLog[];
  ledger: RewardLedgerEntry[];
  coupons: RewardCoupon[];
  eligible_orders: EligibleOrder[];
}

export function localIsoDate(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export interface WeatherContext {
  city: string;
  temperature_c: number;
  apparent_temperature_c: number;
  precipitation_mm: number;
  relative_humidity: number | null;
  weather_code: number;
  condition_label: string;
  weather_bucket: "rainy" | "hot" | "cool" | "mild";
  observed_at: string;
  source: string;
  is_stale: boolean;
  attribution: {
    label: string;
    url: string;
  };
}

export interface ContextualRecommendation {
  dish_id: string;
  name: string;
  price: number;
  veg_type: VegType;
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
  city: string;
  daypart: {
    id: "breakfast" | "lunch" | "evening_snacks" | "dinner" | "late_night";
    label: string;
    ist_time_label: string;
    ist_minutes: number;
  };
  headline: string;
  subtitle: string;
  weather: WeatherContext | null;
  weather_mode: "live" | "stale_cache" | "time_only";
  recommendations: ContextualRecommendation[];
  empty_reason: string | null;
}

export type GroupStatus = "OPEN" | "LOCKED" | "PREVIEWED" | "PLACED" | "CANCELLED" | "EXPIRED";

export interface GroupParticipantItem {
  item_id: string;
  dish_id: string;
  name: string;
  quantity: number;
  unit_price: number;
  line_total: number;
  veg_type: VegType;
  is_available: boolean;
}

export interface GroupParticipant {
  user_id: string;
  display_label: string;
  role: "HOST" | "MEMBER";
  is_self: boolean;
  joined_at: string;
  item_count: number;
  subtotal: number;
  personal_budget?: number | null;
  has_blocked_items: boolean;
  personal_blocked_reasons?: Issue[];
  items: GroupParticipantItem[];
}

export interface GroupOrder {
  group_id: string;
  status: GroupStatus;
  revision: number;
  viewer_role: "HOST" | "MEMBER";
  is_host: boolean;
  restaurant: {
    restaurant_id: string;
    name: string;
    city: string;
    cuisine: string;
    rating: number;
    open_hours: string;
    accepting_orders: boolean;
  };
  group_budget: number | null;
  currency: "INR";
  combined_total: number;
  total_item_count: number;
  requires_big_order_ack: boolean;
  delivery_to: { label: string; approximate: boolean };
  eta: { minutes: number; prep_minutes: number; travel_minutes: number; approximate: boolean } | null;
  participants: GroupParticipant[];
  blocked_reasons: Issue[];
  warnings: Issue[];
  invite_expires_at: string;
  invite_active: boolean;
  expires_at: string;
  locked_at: string | null;
  order_id: string | null;
  order: Order | null;
  invite_token?: string;
  invite_url?: string;
}

export interface GroupPreview extends GroupOrder {
  confirmation_id: string;
  confirmation_expires_at: string;
  summary: string;
}

export interface GroupOrderListItem {
  group_id: string;
  status: GroupStatus;
  viewer_role: "HOST" | "MEMBER";
  is_host: boolean;
  restaurant: { restaurant_id: string; name: string; cuisine: string; city: string };
  member_count: number;
  combined_total: number;
  group_budget: number | null;
  order_id: string | null;
  updated_at: string;
}

export interface Profile {
  diet: Diet;
  allergens: string[];
  city: string;
  budget: number | null;
  address: string | null;
}

export interface ToolEvent {
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  result: any;
  latency_ms: number;
}

export interface ConversationHistory {
  id: string;
  messages: { role: string; text: string }[];
  tool_calls?: (ToolEvent & { turn: number })[];
}

export type Event =
  | { type: "conversation"; id: string }
  | ({ type: "tool" } & ToolEvent)
  | { type: "preview"; preview: Preview; big_order_step: boolean; preview_turn?: number }
  | { type: "order"; order: Order; offer_cancellation?: true }
  | { type: "message"; text: string; short?: string; voice_choice?: VoiceChoice }
  | { type: "error"; code: string; message: string; recoverable?: boolean; can_retry?: boolean }
  | { type: "done"; provider?: string; model?: string; failover_used?: boolean; failover_notice?: string };

export interface SearchParams {
  query?: string;
  city?: string;
  cuisine?: string;
  dish?: string;
  diet?: Diet;
  max_price?: number;
  min_spice?: number;
  max_spice?: number;
  max_eta_minutes?: number;
  avoid_allergens?: string[];
  list_open?: boolean;
  limit?: number;
}

export class ApiError extends Error {
  code: string;
  status: number;
  constructor(code: string, m: string, status: number) {
    super(m);
    this.code = code;
    this.status = status;
  }
}

async function fail(r: Response): Promise<never> {
  const b = await r.json().catch(() => null);
  throw new ApiError(
    b?.error?.code ?? "NETWORK",
    b?.error?.message ?? "The server is not reachable. Check that it is running.",
    r.status,
  );
}

export async function api<T>(method: string, url: string, body?: unknown): Promise<T> {
  const r = await fetch(`/api${url}`, {
    method,
    ...(method === "GET" || method === "DELETE"
      ? {}
      : { headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) }),
  });
  return r.ok ? r.json() : fail(r);
}

export async function searchRestaurants(params: SearchParams): Promise<SearchResult> {
  const sp = new URLSearchParams();
  if (params.query) sp.set("query", params.query);
  if (params.city) sp.set("city", params.city);
  if (params.cuisine) sp.set("cuisine", params.cuisine);
  if (params.dish) sp.set("dish", params.dish);
  if (params.diet) sp.set("diet", params.diet);
  if (params.max_price !== undefined) sp.set("max_price", String(params.max_price));
  if (params.min_spice !== undefined) sp.set("min_spice", String(params.min_spice));
  if (params.max_spice !== undefined) sp.set("max_spice", String(params.max_spice));
  if (params.max_eta_minutes !== undefined) sp.set("max_eta_minutes", String(params.max_eta_minutes));
  if (params.avoid_allergens?.length) sp.set("avoid_allergens", params.avoid_allergens.join(","));
  if (params.list_open) sp.set("list_open", "true");
  if (params.limit !== undefined) sp.set("limit", String(params.limit));
  const qs = sp.toString();
  return api<SearchResult>("GET", `/restaurants${qs ? `?${qs}` : ""}`);
}

export async function discoverRestaurants(params: DiscoverParams = {}): Promise<DiscoverResult> {
  const sp = new URLSearchParams();
  if (params.q?.trim()) sp.set("q", params.q.trim());
  if (params.cuisine) sp.set("cuisine", params.cuisine);
  if (params.diet_filter && params.diet_filter !== "all") sp.set("diet_filter", params.diet_filter);
  if (params.open_only) sp.set("open_only", "true");
  if (params.price_band !== undefined) sp.set("price_band", String(params.price_band));
  if (params.min_rating !== undefined) sp.set("min_rating", String(params.min_rating));
  if (params.max_price !== undefined) sp.set("max_price", String(params.max_price));
  if (params.max_eta_minutes !== undefined) sp.set("max_eta_minutes", String(params.max_eta_minutes));
  if (params.sort) sp.set("sort", params.sort);
  sp.set("weekday", params.weekday ?? localWeekday());
  const qs = sp.toString();
  return api<DiscoverResult>("GET", `/discover/restaurants${qs ? `?${qs}` : ""}`);
}

export const getDietState = (weekday = localWeekday()) =>
  api<DietState>("GET", `/diet/state?weekday=${weekday}`);

export const setDietMode = (diet_mode_enabled: boolean, weekday = localWeekday()) =>
  api<DietState>("PATCH", `/diet/mode?weekday=${weekday}`, { diet_mode_enabled });

export const createDietProfile = (body: DietProfileInput, weekday = localWeekday()) =>
  api<{ profile: DietProfile; state: DietState }>("POST", `/diet/profiles?weekday=${weekday}`, body);

export const updateDietProfile = (id: string, body: Partial<Omit<DietProfileInput, "activate">>, weekday = localWeekday()) =>
  api<{ profile: DietProfile; state: DietState }>("PATCH", `/diet/profiles/${encodeURIComponent(id)}?weekday=${weekday}`, body);

export const duplicateDietProfile = (id: string, weekday = localWeekday()) =>
  api<{ profile: DietProfile; state: DietState }>("POST", `/diet/profiles/${encodeURIComponent(id)}/duplicate?weekday=${weekday}`, {});

export const activateDietProfile = (id: string, enable_diet_mode?: boolean, weekday = localWeekday()) =>
  api<DietState>(
    "POST",
    `/diet/profiles/${encodeURIComponent(id)}/activate?weekday=${weekday}`,
    enable_diet_mode === undefined ? {} : { enable_diet_mode },
  );

export const deleteDietProfile = (id: string, confirmActive = false, weekday = localWeekday()) =>
  api<DietState>(
    "DELETE",
    `/diet/profiles/${encodeURIComponent(id)}?weekday=${weekday}${confirmActive ? "&confirm_active=true" : ""}`,
  );

export const getMenu = (restaurantId: string) =>
  api<MenuResult>("GET", `/restaurants/${encodeURIComponent(restaurantId)}/menu`);

export const addCartItem = (
  dishId: string,
  body: {
    quantity?: number;
    mode?: "add" | "set";
    max_total?: number | null;
    max_eta_minutes?: number | null;
    avoid_allergens?: string[];
  },
) => api<Cart>("PUT", `/cart/items/${encodeURIComponent(dishId)}`, body);

export const removeCartItem = (dishId: string) =>
  api<Cart>("DELETE", `/cart/items/${encodeURIComponent(dishId)}`);

export const clearCart = () => api<Cart>("DELETE", "/cart");

export const previewOrder = (body?: {
  max_total?: number | null;
  max_eta_minutes?: number | null;
  avoid_allergens?: string[];
}) => api<Preview>("POST", "/orders/preview", body ?? {});

export const placeOrder = (confirmation_id: string, big_order_ack?: boolean) =>
  api<Order>("POST", "/orders", {
    confirmation_id,
    ...(big_order_ack ? { big_order_ack: true } : {}),
  });

export const trackOrder = (orderId: string) =>
  api<Order>("GET", `/orders/${encodeURIComponent(orderId)}`);

export const cancelOrder = (orderId: string) =>
  api<Order>("POST", `/orders/${encodeURIComponent(orderId)}/cancel`);

export const getRewardsSummary = (today = localIsoDate()) =>
  api<RewardsSummary>("GET", `/rewards/summary?today=${encodeURIComponent(today)}`);

export const logRewardMeal = (
  body:
    | { source: "twiggy_order"; order_id: string; meal_date?: string; meal_slot: MealSlot; idempotency_key?: string }
    | {
        source: "external_self_reported";
        title: string;
        meal_date: string;
        meal_slot: MealSlot;
        veg_type: VegType;
        jain_friendly?: boolean;
        total_price?: number | null;
        idempotency_key?: string;
      },
) =>
  api<{
    meal: MealLog;
    duplicate: boolean;
    daily_points_awarded: number;
    milestones_awarded: { code: string; label: string; points: number }[];
    summary: RewardsSummary;
  }>("POST", "/rewards/meals", body);

export const redeemRewardCoupon = (tier_code: CouponTierCode, idempotency_key: string) =>
  api<{ coupon: RewardCoupon; duplicate: boolean; summary: RewardsSummary }>("POST", "/rewards/coupons/redeem", {
    tier_code,
    idempotency_key,
  });

export const getCheckoutCoupons = () =>
  api<{ cart_subtotal: number; coupons: CheckoutCoupon[] }>("GET", "/checkout/coupons");

export const checkoutPreview = (body?: {
  coupon_id?: string | null;
  max_total?: number | null;
  max_eta_minutes?: number | null;
  avoid_allergens?: string[];
}) => api<Preview>("POST", "/checkout/preview", body ?? {});

export const checkoutPlace = (confirmation_id: string, big_order_ack?: boolean) =>
  api<Order>("POST", "/checkout/place", {
    confirmation_id,
    ...(big_order_ack ? { big_order_ack: true } : {}),
  });

export async function transcribeVoice(
  body: {
    audio_base64: string;
    mime_type: string;
    language_hint: VoiceLanguageHint;
    expecting_confirmation?: boolean;
    include_intelligence?: boolean;
  },
  signal?: AbortSignal,
): Promise<VoiceTranscribeResult> {
  const r = await fetch("/api/voice/transcribe", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  return r.ok ? r.json() : fail(r);
}

export const getVoiceConfig = () => api<VoiceConfig>("GET", "/voice/config");

export const createOpenAILiveSession = (body: { sdp: string; conversation_id?: string | null }) =>
  api<OpenAILiveSessionResponse>("POST", "/voice/live/session", {
    sdp: body.sdp,
    ...(body.conversation_id ? { conversation_id: body.conversation_id } : {}),
  });

export const endOpenAILiveSession = (liveSessionId: string, reason = "user_ended") =>
  api<{ ok: boolean; already_ended: boolean }>(
    "DELETE",
    `/voice/live/session/${encodeURIComponent(liveSessionId)}`,
    { reason },
  );

export async function subscribeConversationEvents(
  conversationId: string,
  onEvent: (e: ConversationLiveEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const r = await fetch(`/api/conversations/${encodeURIComponent(conversationId)}/events`, {
    method: "GET",
    headers: { accept: "text/event-stream" },
    signal,
  });
  if (!r.ok || !r.body) return fail(r);
  const rd = r.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  try {
    for (;;) {
      const { done, value } = await rd.read();
      if (done) return;
      buf += value;
      const parts = buf.split("\n\n");
      buf = parts.pop()!;
      for (const p of parts) {
        if (p.startsWith("data: ")) {
          try {
            onEvent(JSON.parse(p.slice(6)));
          } catch {
            // ignore malformed keepalive chunk
          }
        }
      }
    }
  } finally {
    try {
      await rd.cancel();
    } catch {
      // ignore cancel errors on abort
    }
  }
}

// Includes time to connect and stream the result, with headroom for the server's
// 25s inference budget. A lost connection does not imply the turn was rolled back.
const CHAT_TIMEOUT_MS = 40_000;
export async function chat(
  message: string,
  conversation_id: string | null,
  on: (e: Event) => void,
  opts?: { request_id?: string; channel?: "web_text" | "composer_dictation"; voice_preview_turn?: number | null; voice_choice_ref?: string; reply_language?: Exclude<VoiceDetectedLanguage, "unknown"> },
) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new ApiError("CHAT_TIMEOUT", "Genie took too long to respond.", 504));
      controller.abort();
    }, CHAT_TIMEOUT_MS);
  });
  const body = JSON.stringify({
    message,
    ...(conversation_id ? { conversation_id } : {}),
    ...(opts?.request_id ? { request_id: opts.request_id } : {}),
    ...(opts?.channel ? { channel: opts.channel } : {}),
    ...(opts?.reply_language ? { reply_language: opts.reply_language } : {}),
    ...(opts?.voice_choice_ref ? { voice_choice_ref: opts.voice_choice_ref } : {}),
    ...(opts?.voice_preview_turn !== undefined ? { voice_preview_turn: opts.voice_preview_turn } : {}),
  });
  try {
    await Promise.race([readChat(body, controller.signal, on), deadline]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function readChat(body: string, signal: AbortSignal, on: (e: Event) => void) {
  const r = await fetch("/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body, signal,
  });
  signal.throwIfAborted();
  if (!r.ok) return fail(r);
  const incomplete = new ApiError("CHAT_INCOMPLETE", "Genie's reply was interrupted.", 502);
  if (!r.body) throw incomplete;
  const rd = r.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  let answered = false;
  const cancel = () => { void rd.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      const { done, value } = await rd.read();
      signal.throwIfAborted();
      buf += value ?? "";
      const parts = buf.split(/\r?\n\r?\n/);
      buf = done ? "" : parts.pop()!;
      for (const part of parts) {
        if (!part.startsWith("data:")) continue;
        let e: Event;
        try { e = JSON.parse(part.slice(5)); } catch { throw incomplete; }
        if (e?.type === "message") {
          if (typeof e.text !== "string" || !e.text.trim()) continue;
          answered = true;
        } else if (e?.type === "error" || e?.type === "preview" || e?.type === "order") {
          if (e.type === "preview" && (!Array.isArray(e.preview?.items) || !e.preview.restaurant)) throw incomplete;
          if (e.type === "order" && (!e.order?.order_id || !Array.isArray(e.order.items))) throw incomplete;
          answered = true;
        } else if (e?.type === "done") {
          if (!answered) throw incomplete;
          on(e);
          return;
        } else if (e?.type !== "conversation" && e?.type !== "tool") continue;
        on(e);
      }
      if (done) throw incomplete;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

export const getContextualSuggestions = (opts: { include_weather?: boolean; limit?: number } = {}) => {
  const sp = new URLSearchParams();
  if (opts.include_weather === false) sp.set("include_weather", "false");
  if (opts.limit !== undefined) sp.set("limit", String(opts.limit));
  const qs = sp.toString();
  return api<ContextualSuggestionsResult>("GET", `/recommendations/contextual${qs ? `?${qs}` : ""}`);
};

export const createGroupOrder = (body: { restaurant_id: string; group_budget?: number | null }) =>
  api<GroupOrder>("POST", "/groups", body);

export const listGroupOrders = () => api<{ groups: GroupOrderListItem[] }>("GET", "/groups");

export const getGroupOrder = (groupId: string) =>
  api<GroupOrder>("GET", `/groups/${encodeURIComponent(groupId)}`);

export const joinGroupByToken = (invite_token: string) =>
  api<GroupOrder>("POST", "/groups/join", { invite_token });

export const rotateGroupInvite = (groupId: string) =>
  api<{ group_id: string; invite_token: string; invite_url: string; invite_expires_at: string }>(
    "POST",
    `/groups/${encodeURIComponent(groupId)}/invite/rotate`,
    {},
  );

export const updateGroupBudget = (groupId: string, group_budget: number | null) =>
  api<GroupOrder>("PATCH", `/groups/${encodeURIComponent(groupId)}/budget`, { group_budget });

export const removeGroupMember = (groupId: string, memberUserId: string) =>
  api<GroupOrder>("DELETE", `/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(memberUserId)}`);

export const addGroupItem = (groupId: string, body: { dish_id: string; quantity?: number; mode?: "add" | "set" }) =>
  api<GroupOrder>("POST", `/groups/${encodeURIComponent(groupId)}/items`, body);

export const updateGroupItem = (groupId: string, itemId: string, quantity: number) =>
  api<GroupOrder>("PATCH", `/groups/${encodeURIComponent(groupId)}/items/${encodeURIComponent(itemId)}`, { quantity });

export const removeGroupItem = (groupId: string, itemId: string) =>
  api<GroupOrder>("DELETE", `/groups/${encodeURIComponent(groupId)}/items/${encodeURIComponent(itemId)}`);

export const leaveGroupOrder = (groupId: string) =>
  api<{ ok: boolean; group_id: string }>("POST", `/groups/${encodeURIComponent(groupId)}/leave`, {});

export const lockGroupOrder = (groupId: string) =>
  api<GroupOrder>("POST", `/groups/${encodeURIComponent(groupId)}/lock`, {});

export const unlockGroupOrder = (groupId: string) =>
  api<GroupOrder>("POST", `/groups/${encodeURIComponent(groupId)}/unlock`, {});

export const previewGroupOrder = (groupId: string) =>
  api<GroupPreview>("POST", `/groups/${encodeURIComponent(groupId)}/preview`, {});

export const confirmGroupOrder = (groupId: string, confirmation_id: string, big_order_ack?: boolean) =>
  api<GroupOrder>("POST", `/groups/${encodeURIComponent(groupId)}/confirm`, {
    confirmation_id,
    ...(big_order_ack ? { big_order_ack: true } : {}),
  });

export const cancelGroupOrder = (groupId: string) =>
  api<GroupOrder>("POST", `/groups/${encodeURIComponent(groupId)}/cancel`, {});

export const rupees = (n: number) => `₹${n.toLocaleString("en-IN")}`;
