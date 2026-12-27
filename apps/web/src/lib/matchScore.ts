// Deterministic Explainable Requirement Match Score engine.
// Evaluates hard constraints first (exclusions never receive a percentage),
// then scores eligible items against soft preferences using configurable weights.
// Never uses an LLM and never fabricates unverified attributes.
import type { ActiveDietContext, Diet, Dish, Profile, Restaurant } from "../api.ts";
import {
  formatAllergen,
  LABELLED_ALLERGENS,
  normalizeAllergens,
  type ExtractedRequirements,
  type SpicePreference,
} from "./requirements.ts";

export type CriterionStatus = "match" | "partial" | "not_matched" | "unverified";
export type MatchTier = "exact_match" | "close_match" | "alternative" | "excluded";

export interface MatchWeights {
  dish: number;
  budget: number;
  spice: number;
  preparation: number;
  other: number;
  diet?: number;
  nutrition?: number;
}

export const DEFAULT_MATCH_WEIGHTS: Required<MatchWeights> = {
  dish: 30,
  budget: 25,
  spice: 20,
  preparation: 15,
  other: 10,
  diet: 25,
  nutrition: 20,
};

export interface CriterionEvaluation {
  key: string;
  label: string;
  category: "hard" | keyof MatchWeights;
  status: CriterionStatus;
  detail: string;
  weight?: number;
  earned?: number;
}

export interface DishMatchResult {
  eligible: boolean;
  /** 0–100 integer when eligible and verifiable criteria exist; null when excluded or insufficient verified data. */
  score: number | null;
  scoreAvailable: boolean;
  scoreNote?: string;
  tier: MatchTier;
  tierLabel: string;
  hardChecks: CriterionEvaluation[];
  softChecks: CriterionEvaluation[];
  exclusionReasons: string[];
  matchedReasons: string[];
  unmetPreferences: string[];
  unverifiedAttributes: string[];
  explanation: string;
}

export interface RestaurantMatchSummary {
  eligible: boolean;
  bestScore: number | null;
  scoreAvailable: boolean;
  tier: MatchTier;
  tierLabel: string;
  eligibleDishCount: number;
  totalDishCount: number;
  fastestEta: number | null;
  exclusionReasons: string[];
}

export interface ScoreOptions {
  weights?: Partial<MatchWeights>;
  /** True when the item came from verified_alternatives after exact request returned 0 matches. */
  isAlternative?: boolean;
  /** Backend no_match_reason if exact request was unavailable. */
  noMatchReason?: string;
  /** Active Diet Mode context (when Diet Mode is enabled). Never relaxes hard constraints. */
  dietContext?: ActiveDietContext | null;
}

/** Builds a baseline ExtractedRequirements object for manual browsing / menu viewing without a chat query. */
export function buildBrowseRequirements(
  profile: Profile,
  dietContext?: ActiveDietContext | null,
): ExtractedRequirements {
  const allergens = normalizeAllergens(profile.allergens);
  return {
    rawText: "",
    hard: {
      diet: profile.diet,
      allergens,
      profileAllergens: allergens,
      maxBudget: null,
      maxEta: null,
      city: profile.city,
      mustBeOpen: true,
      dishAvailable: true,
      restaurantName: null,
    },
    soft: {
      requestedDish: null,
      cuisine: null,
      spicePreference: null,
      preparationPreferences: [],
      budgetPreference: dietContext?.meal_budget ?? profile.budget ?? null,
      preferredDiet: null,
      mealType: null,
      quantity: null,
    },
  };
}

const stemWords = (s: string) =>
  s
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map((w) => (w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w));

export function dietAllowsDish(diet: Diet, dish: Pick<Dish, "veg_type" | "jain_friendly">): boolean {
  if (!dish.veg_type) return false;
  switch (diet) {
    case "nonveg":
      return true;
    case "eggetarian":
      return dish.veg_type === "veg" || dish.veg_type === "egg";
    case "veg":
      return dish.veg_type === "veg";
    case "jain":
      return dish.veg_type === "veg" && dish.jain_friendly === true;
    default:
      return false;
  }
}

const DIET_NAMES: Record<Diet, string> = {
  veg: "Vegetarian",
  jain: "Jain",
  eggetarian: "Eggetarian",
  nonveg: "Non-vegetarian",
};

const TIER_LABELS: Record<MatchTier, string> = {
  exact_match: "Exact Match",
  close_match: "Close Match",
  alternative: "Alternative",
  excluded: "Excluded",
};

function evaluateSpice(pref: SpicePreference, level: number | null | undefined): { status: CriterionStatus; ratio: number; detail: string } {
  if (typeof level !== "number" || Number.isNaN(level)) {
    return { status: "unverified", ratio: 0, detail: "Spice level unavailable in menu data" };
  }
  const ranges: Record<SpicePreference, [number, number]> = {
    mild: [0, 1],
    medium: [2, 3],
    spicy: [4, 5],
  };
  const [lo, hi] = ranges[pref];
  if (level >= lo && level <= hi) {
    return { status: "match", ratio: 1, detail: `Spice level ${level}/5 matches ${pref}` };
  }
  const dist = level < lo ? lo - level : level - hi;
  if (dist === 1) {
    return { status: "partial", ratio: 0.5, detail: `Spice level ${level}/5 is close to ${pref}` };
  }
  return { status: "not_matched", ratio: 0, detail: `Spice level ${level}/5 does not match ${pref}` };
}

function evaluateDishName(requested: string, dishName: string): { status: CriterionStatus; ratio: number; detail: string } {
  const need = stemWords(requested);
  const have = stemWords(dishName);
  if (!need.length) return { status: "unverified", ratio: 0, detail: "No dish specified" };
  const matched = need.filter((w) => have.includes(w));
  if (matched.length === need.length) {
    return { status: "match", ratio: 1, detail: `Matches requested dish (${requested})` };
  }
  if (matched.length > 0) {
    return { status: "partial", ratio: 0.5, detail: `Partially matches ${requested}` };
  }
  return { status: "not_matched", ratio: 0, detail: `Not ${requested}` };
}

export function scoreDish(
  dish: Dish,
  restaurant: Pick<Restaurant, "name" | "cuisine" | "city" | "accepting_orders" | "blocked_reasons">,
  req: ExtractedRequirements,
  options: ScoreOptions = {},
): DishMatchResult {
  const weights: Required<MatchWeights> = { ...DEFAULT_MATCH_WEIGHTS, ...options.weights };
  const dietCtx = options.dietContext ?? null;
  const hardChecks: CriterionEvaluation[] = [];
  const exclusionReasons: string[] = [];

  // ---- 1. Hard constraints (must NEVER be violated) ----
  const restBlocked = restaurant.accepting_orders === false || (restaurant.blocked_reasons?.length ?? 0) > 0;
  if (restBlocked) {
    const why = restaurant.blocked_reasons?.[0]?.message ?? `${restaurant.name} is not accepting orders right now`;
    hardChecks.push({ key: "open_status", label: "Restaurant open", category: "hard", status: "not_matched", detail: why });
    exclusionReasons.push(why);
  } else {
    hardChecks.push({ key: "open_status", label: "Restaurant open", category: "hard", status: "match", detail: `${restaurant.name} is open` });
  }

  if (restaurant.city && req.hard.city && restaurant.city.toLowerCase() !== req.hard.city.toLowerCase()) {
    const why = `${restaurant.name} is in ${restaurant.city}, outside ${req.hard.city}`;
    hardChecks.push({ key: "city", label: "Delivery area", category: "hard", status: "not_matched", detail: why });
    exclusionReasons.push(why);
  }

  const dishUnavailable = dish.is_available === false || dish.orderable === false;
  if (dishUnavailable) {
    const why = dish.blocked_reasons?.[0]?.message ?? `${dish.name} is unavailable`;
    hardChecks.push({ key: "availability", label: "Dish available", category: "hard", status: "not_matched", detail: why });
    exclusionReasons.push(why);
  }

  if (!dietAllowsDish(req.hard.diet, dish)) {
    const why = `${dish.name} does not fit a ${DIET_NAMES[req.hard.diet]} diet`;
    hardChecks.push({ key: "diet", label: `Diet (${DIET_NAMES[req.hard.diet]})`, category: "hard", status: "not_matched", detail: why });
    exclusionReasons.push(why);
  } else {
    hardChecks.push({
      key: "diet",
      label: req.hard.diet === "nonveg" ? "Diet compatibility" : `Diet (${DIET_NAMES[req.hard.diet]})`,
      category: "hard",
      status: "match",
      detail: req.hard.diet === "nonveg"
        ? ({ veg: "Vegetarian dish", egg: "Contains egg", nonveg: "Non-vegetarian dish" }[dish.veg_type])
        : `Fits ${DIET_NAMES[req.hard.diet]} requirement`,
    });
  }

  const unverifiedAllergens: CriterionEvaluation[] = [];
  if (req.hard.allergens.length > 0) {
    for (const a of req.hard.allergens) {
      const name = formatAllergen(a);
      if (dish.allergens === null || dish.allergens === undefined) {
        const why = `${dish.name} has missing allergen metadata; ${name.toLowerCase()} cannot be ruled out`;
        hardChecks.push({ key: `allergen:${a}`, label: `No ${name}`, category: "hard", status: "unverified", detail: why });
        exclusionReasons.push(why);
      } else if (dish.allergens.includes(a)) {
        const why = `${dish.name} contains ${name.toLowerCase()}`;
        hardChecks.push({ key: `allergen:${a}`, label: `No ${name}`, category: "hard", status: "not_matched", detail: why });
        exclusionReasons.push(why);
      } else if (!(LABELLED_ALLERGENS as readonly string[]).includes(a)) {
        if (dish.name.toLowerCase().includes(a.replaceAll("_", " "))) {
          const why = `${dish.name} appears to contain ${name.toLowerCase()}`;
          hardChecks.push({ key: `allergen:${a}`, label: `No ${name}`, category: "hard", status: "not_matched", detail: why });
          exclusionReasons.push(why);
        } else {
          unverifiedAllergens.push({
            key: `allergen:${a}`,
            label: `${name} safety`,
            category: "hard",
            status: "unverified",
            detail: `Catalogue does not track ${name.toLowerCase()}; cannot confirm absence`,
          });
        }
      } else {
        hardChecks.push({
          key: `allergen:${a}`,
          label: `No ${name}`,
          category: "hard",
          status: "match",
          detail: `No ${name.toLowerCase()} listed in menu data`,
        });
      }
    }
  }
  hardChecks.push(...unverifiedAllergens);

  if (req.hard.maxBudget !== null) {
    if (typeof dish.price !== "number" || Number.isNaN(dish.price)) {
      const why = `Price unavailable; cannot verify ₹${req.hard.maxBudget} limit`;
      hardChecks.push({ key: "max_budget", label: `Budget (≤ ₹${req.hard.maxBudget})`, category: "hard", status: "unverified", detail: why });
      exclusionReasons.push(why);
    } else if (dish.price > req.hard.maxBudget) {
      const why = `₹${dish.price} exceeds your ₹${req.hard.maxBudget} limit`;
      hardChecks.push({ key: "max_budget", label: `Budget (≤ ₹${req.hard.maxBudget})`, category: "hard", status: "not_matched", detail: why });
      exclusionReasons.push(why);
    } else {
      hardChecks.push({
        key: "max_budget",
        label: `Budget (≤ ₹${req.hard.maxBudget})`,
        category: "hard",
        status: "match",
        detail: `₹${dish.price} is within your ₹${req.hard.maxBudget} limit`,
      });
    }
  }

  if (req.hard.maxEta !== null) {
    if (typeof dish.eta_minutes !== "number" || Number.isNaN(dish.eta_minutes)) {
      const why = `ETA unavailable; cannot verify ${req.hard.maxEta}-minute limit`;
      hardChecks.push({ key: "max_eta", label: `ETA (≤ ${req.hard.maxEta} min)`, category: "hard", status: "unverified", detail: why });
      exclusionReasons.push(why);
    } else if (dish.eta_minutes > req.hard.maxEta) {
      const why = `${dish.eta_minutes} min exceeds your ${req.hard.maxEta}-minute limit`;
      hardChecks.push({ key: "max_eta", label: `ETA (≤ ${req.hard.maxEta} min)`, category: "hard", status: "not_matched", detail: why });
      exclusionReasons.push(why);
    } else {
      hardChecks.push({
        key: "max_eta",
        label: `ETA (≤ ${req.hard.maxEta} min)`,
        category: "hard",
        status: "match",
        detail: `Estimated ${dish.eta_minutes} min fits within ${req.hard.maxEta} min`,
      });
    }
  }

  if (exclusionReasons.length > 0) {
    return {
      eligible: false,
      score: null,
      scoreAvailable: false,
      scoreNote: "Excluded because a hard constraint was not met.",
      tier: "excluded",
      tierLabel: TIER_LABELS.excluded,
      hardChecks,
      softChecks: [],
      exclusionReasons,
      matchedReasons: [],
      unmetPreferences: [],
      unverifiedAttributes: hardChecks.filter((c) => c.status === "unverified").map((c) => c.label),
      explanation: `Excluded: ${exclusionReasons.join("; ")}.`,
    };
  }

  // ---- 2. Soft preference scoring (only for eligible items) ----
  const softChecks: CriterionEvaluation[] = [];
  let activeWeight = 0;
  let earnedWeight = 0;

  // 2a. Requested dish (30%)
  let dishEvalStatus: CriterionStatus | null = null;
  if (req.soft.requestedDish) {
    const res = evaluateDishName(req.soft.requestedDish, dish.name);
    dishEvalStatus = res.status;
    activeWeight += weights.dish;
    const earned = weights.dish * res.ratio;
    earnedWeight += earned;
    softChecks.push({
      key: "dish",
      label: `Requested dish (${req.soft.requestedDish})`,
      category: "dish",
      status: res.status,
      detail: res.detail,
      weight: weights.dish,
      earned,
    });
  }

  // 2b. Budget preference (25%) — uses explicit hard cap, else Diet Mode meal budget, else profile usual budget
  const budgetTarget = req.hard.maxBudget ?? dietCtx?.meal_budget ?? req.soft.budgetPreference;
  const budgetLabel =
    req.hard.maxBudget !== null
      ? `Budget (₹${budgetTarget})`
      : dietCtx?.meal_budget !== null && dietCtx?.meal_budget !== undefined
        ? `Diet meal budget (₹${budgetTarget})`
        : `Budget (₹${budgetTarget})`;
  if (budgetTarget !== null) {
    activeWeight += weights.budget;
    let status: CriterionStatus;
    let ratio: number;
    let detail: string;
    if (typeof dish.price !== "number" || Number.isNaN(dish.price)) {
      status = "unverified";
      ratio = 0;
      detail = "Price unavailable in menu data";
    } else if (dish.price <= budgetTarget) {
      status = "match";
      ratio = 1;
      detail = `₹${dish.price} fits within ₹${budgetTarget}`;
    } else if (dish.price <= budgetTarget * 1.15) {
      status = "partial";
      ratio = 0.5;
      detail = `₹${dish.price} is slightly above ₹${budgetTarget} target`;
    } else {
      status = "not_matched";
      ratio = 0;
      detail = `₹${dish.price} is above ₹${budgetTarget} target`;
    }
    const earned = weights.budget * ratio;
    earnedWeight += earned;
    softChecks.push({
      key: "budget",
      label: budgetLabel,
      category: "budget",
      status,
      detail,
      weight: weights.budget,
      earned,
    });
  }

  // 2c. Spice preference (20%)
  if (req.soft.spicePreference) {
    const res = evaluateSpice(req.soft.spicePreference, dish.spice_level);
    activeWeight += weights.spice;
    const earned = weights.spice * res.ratio;
    earnedWeight += earned;
    softChecks.push({
      key: "spice",
      label: `Spice (${req.soft.spicePreference})`,
      category: "spice",
      status: res.status,
      detail: res.detail,
      weight: weights.spice,
      earned,
    });
  }

  // 2d. Preparation preferences (15%) — NOT tracked in catalog -> ALWAYS Unverified, 0 points!
  if (req.soft.preparationPreferences.length > 0) {
    activeWeight += weights.preparation;
    const perPref = weights.preparation / req.soft.preparationPreferences.length;
    for (const pref of req.soft.preparationPreferences) {
      softChecks.push({
        key: `prep:${pref.toLowerCase()}`,
        label: pref,
        category: "preparation",
        status: "unverified",
        detail: `${pref} is not tracked in menu metadata`,
        weight: perPref,
        earned: 0,
      });
    }
  }

  // 2e. Other preferences (10%): cuisine, meal type, stated non-strict diet, restaurant preference
  const otherItems: { key: string; label: string; status: CriterionStatus; ratio: number; detail: string }[] = [];
  let cuisineEvalStatus: CriterionStatus | null = null;
  if (req.soft.cuisine) {
    if (!restaurant.cuisine) {
      cuisineEvalStatus = "unverified";
      otherItems.push({ key: "cuisine", label: `Cuisine (${req.soft.cuisine})`, status: "unverified", ratio: 0, detail: "Cuisine unavailable" });
    } else if (restaurant.cuisine.toLowerCase() === req.soft.cuisine.toLowerCase()) {
      cuisineEvalStatus = "match";
      otherItems.push({ key: "cuisine", label: `Cuisine (${req.soft.cuisine})`, status: "match", ratio: 1, detail: `${restaurant.cuisine} restaurant` });
    } else {
      cuisineEvalStatus = "not_matched";
      otherItems.push({
        key: "cuisine",
        label: `Cuisine (${req.soft.cuisine})`,
        status: "not_matched",
        ratio: 0,
        detail: `Serves ${restaurant.cuisine}, not ${req.soft.cuisine}`,
      });
    }
  }
  if (req.soft.preferredDiet) {
    const label = DIET_NAMES[req.soft.preferredDiet];
    const exactMatch =
      req.soft.preferredDiet === "nonveg"
        ? dish.veg_type === "nonveg"
        : req.soft.preferredDiet === "eggetarian"
          ? dish.veg_type === "egg" || dish.veg_type === "veg"
          : dietAllowsDish(req.soft.preferredDiet, dish);
    otherItems.push({
      key: "preferred_diet",
      label,
      status: exactMatch ? "match" : "partial",
      ratio: exactMatch ? 1 : 0.5,
      detail: exactMatch ? `Matches ${label.toLowerCase()} preference` : `${dish.veg_type} dish (compatible with profile)`,
    });
  }
  if (req.soft.mealType) {
    const mt = req.soft.mealType;
    if (mt === "light") {
      const isLightCuisine = ["Healthy", "South Indian"].includes(restaurant.cuisine);
      const isMild = typeof dish.spice_level === "number" && dish.spice_level <= 2;
      const status: CriterionStatus = isLightCuisine && isMild ? "match" : isLightCuisine || isMild ? "partial" : "not_matched";
      otherItems.push({
        key: "meal_type",
        label: "Light meal",
        status,
        ratio: status === "match" ? 1 : status === "partial" ? 0.5 : 0,
        detail:
          status === "match"
            ? `${restaurant.cuisine}, mild spice (${dish.spice_level}/5)`
            : status === "partial"
              ? `${restaurant.cuisine}, spice ${dish.spice_level}/5`
              : `Heavier ${restaurant.cuisine} dish (spice ${dish.spice_level}/5)`,
      });
    } else if (mt === "dessert") {
      const ok = restaurant.cuisine === "Desserts";
      otherItems.push({
        key: "meal_type",
        label: "Dessert",
        status: ok ? "match" : "not_matched",
        ratio: ok ? 1 : 0,
        detail: ok ? "From a Desserts menu" : `From ${restaurant.cuisine}, not Desserts`,
      });
    }
  }
  if (req.hard.restaurantName) {
    const exactRest = restaurant.name.toLowerCase() === req.hard.restaurantName.toLowerCase();
    otherItems.push({
      key: "restaurant",
      label: `Restaurant (${req.hard.restaurantName})`,
      status: exactRest ? "match" : "not_matched",
      ratio: exactRest ? 1 : 0,
      detail: exactRest ? `From requested restaurant ${restaurant.name}` : `From ${restaurant.name}, not ${req.hard.restaurantName}`,
    });
  }

  if (otherItems.length > 0) {
    activeWeight += weights.other;
    const perOther = weights.other / otherItems.length;
    for (const item of otherItems) {
      const earned = perOther * item.ratio;
      earnedWeight += earned;
      softChecks.push({
        key: item.key,
        label: item.label,
        category: "other",
        status: item.status,
        detail: item.detail,
        weight: perOther,
        earned,
      });
    }
  }

  // 2f. Active Diet Mode soft preferences (weekly schedule, profile diet pref, meal timing/style)
  // Never weakens hard constraints; explicit current user request may override soft preferences with disclosure.
  if (dietCtx) {
    const dietItems: { key: string; label: string; status: CriterionStatus; ratio: number; detail: string }[] = [];
    const weekdayName = dietCtx.weekday.toUpperCase();
    const explicitRequestOverridesSoftDiet =
      Boolean(req.soft.requestedDish) &&
      req.soft.preferredDiet !== null &&
      ((dietCtx.effective_soft_diet === "veg" && req.soft.preferredDiet === "nonveg") ||
        (dietCtx.effective_soft_diet === "nonveg" && req.soft.preferredDiet === "veg"));

    if (dietCtx.effective_soft_diet !== "any") {
      const prefText =
        dietCtx.today_preference !== "any"
          ? `${weekdayName} schedule (${dietCtx.effective_soft_diet === "veg" ? "Veg only" : dietCtx.effective_soft_diet === "nonveg" ? "Non-veg only" : "Jain only"})`
          : `Diet profile (${dietCtx.effective_soft_diet === "veg" ? "Vegetarian" : dietCtx.effective_soft_diet === "nonveg" ? "Non-vegetarian" : "Jain"})`;

      const ok =
        dietCtx.effective_soft_diet === "veg"
          ? dish.veg_type === "veg"
          : dietCtx.effective_soft_diet === "nonveg"
            ? dish.veg_type === "nonveg"
            : dish.veg_type === "veg" && dish.jain_friendly;

      dietItems.push({
        key: "diet_schedule",
        label: prefText,
        status: ok ? "match" : "not_matched",
        ratio: ok ? 1 : 0,
        detail: ok
          ? `Matches ${prefText}`
          : explicitRequestOverridesSoftDiet
            ? `Differs from ${prefText} (overridden by your explicit request)`
            : `Does not match ${prefText}`,
      });
    }

    // Meal timing & preferred meal types (only score verifiable catalog cues; mark unverified slots honestly)
    const wantsLight = dietCtx.preferred_meal_types.includes("light") || dietCtx.meal_timing === "pre_workout";
    const wantsDessert = dietCtx.preferred_meal_types.includes("dessert");
    if (wantsLight && req.soft.mealType !== "light") {
      const isLightCuisine = restaurant.cuisine === "Healthy" || restaurant.cuisine === "South Indian";
      const isMild = typeof dish.spice_level === "number" && dish.spice_level <= 2;
      const st: CriterionStatus = isLightCuisine && isMild ? "match" : isLightCuisine || isMild ? "partial" : "not_matched";
      dietItems.push({
        key: "diet_light",
        label: dietCtx.meal_timing === "pre_workout" ? "Pre-workout (light/mild)" : "Light meal preference",
        status: st,
        ratio: st === "match" ? 1 : st === "partial" ? 0.5 : 0,
        detail:
          st === "match"
            ? `${restaurant.cuisine} cuisine, mild spice (${dish.spice_level}/5)`
            : st === "partial"
              ? `${restaurant.cuisine}, spice ${dish.spice_level}/5`
              : `Heavier ${restaurant.cuisine} dish (spice ${dish.spice_level}/5)`,
      });
    }
    if (wantsDessert && req.soft.mealType !== "dessert") {
      const ok = restaurant.cuisine === "Desserts";
      dietItems.push({
        key: "diet_dessert",
        label: "Dessert preference",
        status: ok ? "match" : "not_matched",
        ratio: ok ? 1 : 0,
        detail: ok ? "From a Desserts menu" : `From ${restaurant.cuisine}, not Desserts`,
      });
    }
    if (dietCtx.meal_timing === "post_workout") {
      dietItems.push({
        key: "diet_post_workout",
        label: "Post-workout suitability",
        status: "unverified",
        ratio: 0,
        detail: "Protein and recovery macros are not available in menu data (Unverified)",
      });
    } else if (["breakfast", "lunch", "dinner"].includes(dietCtx.meal_timing)) {
      dietItems.push({
        key: "diet_meal_timing",
        label: `${dietCtx.meal_timing[0].toUpperCase()}${dietCtx.meal_timing.slice(1)} timing`,
        status: "unverified",
        ratio: 0,
        detail: "Meal-slot metadata is not tracked in menu data (Unverified)",
      });
    }

    if (dietItems.length > 0) {
      activeWeight += weights.diet;
      const perDiet = weights.diet / dietItems.length;
      for (const item of dietItems) {
        const earned = perDiet * item.ratio;
        earnedWeight += earned;
        softChecks.push({
          key: item.key,
          label: item.label,
          category: "diet",
          status: item.status,
          detail: item.detail,
          weight: perDiet,
          earned,
        });
      }
    }

    // 2g. Optional nutrition targets (calories / protein): ALWAYS Unverified -> 0 points, kept in denominator
    const nutritionItems: { key: string; label: string; detail: string }[] = [];
    if (dietCtx.daily_calorie_target !== null) {
      nutritionItems.push({
        key: "nutrition_calories",
        label: `Calories (${dietCtx.daily_calorie_target} kcal/day target)`,
        detail: "Calorie data is not available in menu catalogue (Unverified — 0 match points)",
      });
    }
    if (dietCtx.daily_protein_target !== null) {
      nutritionItems.push({
        key: "nutrition_protein",
        label: `Protein (${dietCtx.daily_protein_target}g/day target)`,
        detail: "Protein data is not available in menu catalogue (Unverified — 0 match points)",
      });
    }
    if (nutritionItems.length > 0) {
      activeWeight += weights.nutrition;
      const perNutr = weights.nutrition / nutritionItems.length;
      for (const item of nutritionItems) {
        softChecks.push({
          key: item.key,
          label: item.label,
          category: "nutrition",
          status: "unverified",
          detail: item.detail,
          weight: perNutr,
          earned: 0,
        });
      }
    }
  }

  // ---- 3. Score calculation (honest when data is insufficient) ----
  const verifiableSoft = softChecks.filter((c) => c.status !== "unverified");
  const scoreAvailable = activeWeight > 0 && verifiableSoft.length > 0;
  const score = scoreAvailable ? Math.round((earnedWeight / activeWeight) * 100) : null;
  const scoreNote = scoreAvailable
    ? undefined
    : activeWeight === 0
      ? "Matches all hard profile constraints; no soft preferences were specified to score."
      : "Insufficient verified catalog attributes to compute a reliable match percentage.";

  // ---- 4. Tier classification (never label an alternative as an exact match) ----
  const isAlt =
    Boolean(options.isAlternative) ||
    dishEvalStatus === "not_matched" ||
    (!req.soft.requestedDish && cuisineEvalStatus === "not_matched");

  const hasUnmet = softChecks.some((c) => c.status === "not_matched");
  const hasPartial = softChecks.some((c) => c.status === "partial");
  const hasUnverified =
    softChecks.some((c) => c.status === "unverified") || unverifiedAllergens.length > 0;

  let tier: MatchTier;
  if (isAlt) {
    tier = "alternative";
  } else if (!hasUnmet && !hasPartial && !hasUnverified && (score === null || score === 100)) {
    tier = "exact_match";
  } else {
    tier = "close_match";
  }

  // ---- 5. Grounded explanation ----
  const allChecks = [...hardChecks, ...softChecks];
  const matchedReasons = allChecks
    .filter((c) => c.status === "match" && !["open_status", "availability", "city"].includes(c.key))
    .map((c) => c.detail);
  const unmetPreferences = softChecks
    .filter((c) => c.status === "not_matched" || c.status === "partial")
    .map((c) => c.detail);
  const unverifiedAttributes = allChecks.filter((c) => c.status === "unverified").map((c) => c.label);

  const parts: string[] = [];
  if (options.isAlternative) {
    parts.push(
      req.soft.requestedDish
        ? `No open match was available for ${req.soft.requestedDish}.`
        : req.soft.cuisine
          ? `No suitable ${req.soft.cuisine} option was available.`
          : "Showing a verified alternative.",
    );
  }
  if (matchedReasons.length > 0) {
    parts.push(`${dish.name} satisfies: ${matchedReasons.slice(0, 3).join("; ")}.`);
  } else {
    parts.push(`${dish.name} passes all active safety and diet rules.`);
  }
  if (unmetPreferences.length > 0) {
    parts.push(`Differs on: ${unmetPreferences.join("; ")}.`);
  }
  if (unverifiedAttributes.length > 0) {
    parts.push(`Unverified in menu data: ${unverifiedAttributes.join(", ")}.`);
  }

  return {
    eligible: true,
    score,
    scoreAvailable,
    scoreNote,
    tier,
    tierLabel: TIER_LABELS[tier],
    hardChecks,
    softChecks,
    exclusionReasons: [],
    matchedReasons,
    unmetPreferences,
    unverifiedAttributes,
    explanation: parts.join(" "),
  };
}

export function scoreRestaurant(
  restaurant: Restaurant,
  req: ExtractedRequirements,
  options: ScoreOptions = {},
): RestaurantMatchSummary {
  const restBlocked = restaurant.accepting_orders === false || (restaurant.blocked_reasons?.length ?? 0) > 0;
  if (restBlocked) {
    return {
      eligible: false,
      bestScore: null,
      scoreAvailable: false,
      tier: "excluded",
      tierLabel: TIER_LABELS.excluded,
      eligibleDishCount: 0,
      totalDishCount: restaurant.dishes.length,
      fastestEta: null,
      exclusionReasons: restaurant.blocked_reasons?.map((b) => b.message) ?? [`${restaurant.name} is closed`],
    };
  }
  const scored = restaurant.dishes.map((d) => scoreDish(d, restaurant, req, options));
  const eligible = scored.filter((s) => s.eligible);
  const numericScores = eligible.map((s) => s.score).filter((n): n is number => n !== null);
  const bestScore = numericScores.length ? Math.max(...numericScores) : null;
  const fastestEta = restaurant.dishes.length
    ? Math.min(...restaurant.dishes.map((d) => d.eta_minutes).filter((n) => typeof n === "number"))
    : null;
  const tier: MatchTier = !eligible.length
    ? "excluded"
    : eligible.some((s) => s.tier === "exact_match")
      ? "exact_match"
      : eligible.some((s) => s.tier === "close_match")
        ? "close_match"
        : "alternative";

  return {
    eligible: eligible.length > 0 || restaurant.dishes.length === 0,
    bestScore,
    scoreAvailable: bestScore !== null,
    tier,
    tierLabel: TIER_LABELS[tier],
    eligibleDishCount: eligible.length,
    totalDishCount: restaurant.dishes.length,
    fastestEta: fastestEta !== null && Number.isFinite(fastestEta) ? fastestEta : null,
    exclusionReasons: [],
  };
}
