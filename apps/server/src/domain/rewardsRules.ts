// Central, configurable Genie Rewards rules and pure deterministic streak/eligibility logic.
// Never trusts frontend balances, never rewards skipped meals, never deducts points on missed days.
import { resolveActiveDietContext, type DietProfile, type Weekday, type WeeklySchedule } from "./diet.ts";
import { checkDish, dietAllows, type Dish, type Profile } from "./rules.ts";

export interface MilestoneRule {
  code: "streak_3" | "streak_7" | "streak_14" | "streak_30";
  days: number;
  points: number;
  label: string;
}

export interface CouponTierRule {
  code: "COUPON_20" | "COUPON_50" | "COUPON_120";
  points: number;
  discount_inr: number;
  min_order_inr: number;
  expiry_days: number;
  label: string;
}

export const REWARD_RULES = {
  daily_meal_points: 20,
  max_rewarded_meals_per_day: 1,
  max_backdate_days: 7,
  milestones: [
    { code: "streak_3", days: 3, points: 30, label: "3-Day Consistency" },
    { code: "streak_7", days: 7, points: 75, label: "7-Day Consistency" },
    { code: "streak_14", days: 14, points: 150, label: "14-Day Consistency" },
    { code: "streak_30", days: 30, points: 400, label: "30-Day Consistency" },
  ] as readonly MilestoneRule[],
  coupon_tiers: [
    { code: "COUPON_20", points: 200, discount_inr: 20, min_order_inr: 150, expiry_days: 30, label: "₹20 Off Coupon" },
    { code: "COUPON_50", points: 500, discount_inr: 50, min_order_inr: 300, expiry_days: 30, label: "₹50 Off Coupon" },
    { code: "COUPON_120", points: 1000, discount_inr: 120, min_order_inr: 600, expiry_days: 30, label: "₹120 Off Coupon" },
  ] as readonly CouponTierRule[],
} as const;

export const MEAL_SLOTS = ["breakfast", "lunch", "pre_workout", "post_workout", "dinner", "snack", "other"] as const;
export type MealSlot = (typeof MEAL_SLOTS)[number];

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function parseIsoDate(ymd: string): Date | null {
  const m = ISO_DATE_RE.exec(ymd);
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return dt;
}

export function formatIsoDate(dt: Date): string {
  return dt.toISOString().slice(0, 10);
}

export function addIsoDays(ymd: string, delta: number): string {
  const dt = parseIsoDate(ymd);
  if (!dt) throw new Error(`Invalid ISO date: ${ymd}`);
  dt.setUTCDate(dt.getUTCDate() + delta);
  return formatIsoDate(dt);
}

export function diffIsoDays(laterYmd: string, earlierYmd: string): number {
  const a = parseIsoDate(laterYmd), b = parseIsoDate(earlierYmd);
  if (!a || !b) throw new Error(`Invalid ISO date comparison: ${laterYmd} vs ${earlierYmd}`);
  return Math.round((a.getTime() - b.getTime()) / 86_400_000);
}

export function weekdayOfIsoDate(ymd: string): Weekday {
  const dt = parseIsoDate(ymd);
  if (!dt) throw new Error(`Invalid ISO date: ${ymd}`);
  const map: Weekday[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  return map[dt.getUTCDay()];
}

export function isActivePlannedRestDay(ymd: string, schedule: WeeklySchedule | null | undefined): boolean {
  if (!schedule) return false;
  const day = schedule[weekdayOfIsoDate(ymd)];
  if (!day?.rest_day || !day.rest_effective_from) return false;
  // Anti-backdating: a rest day only protects dates on or after the day it was configured.
  return ymd >= day.rest_effective_from;
}

/**
 * Deterministic consistency streak calculator.
 * - Planned rest days (max 2/week, active on or before that date) bridge an existing streak
 *   without incrementing streak count and without awarding points.
 * - Missing a non-rest day resets current_streak_days to 0 (never revokes already-earned points).
 */
export function calculateStreaks(
  qualifiedDates: string[],
  schedule: WeeklySchedule | null | undefined,
  today: string,
): { current_streak_days: number; longest_streak_days: number } {
  const valid = [...new Set(qualifiedDates.filter((d) => Boolean(parseIsoDate(d)) && d <= today))].sort();
  if (valid.length === 0) return { current_streak_days: 0, longest_streak_days: 0 };

  const Q = new Set(valid);
  const earliest = valid[0];
  const latest = valid[valid.length - 1];

  // Current streak: if today already has a qualified meal, include today; otherwise check continuity through yesterday.
  let cursor = Q.has(today) ? today : addIsoDays(today, -1);
  let current = 0;
  while (cursor >= earliest) {
    if (Q.has(cursor)) {
      current++;
    } else if (isActivePlannedRestDay(cursor, schedule)) {
      // Bridge across planned rest day without incrementing streak count.
    } else {
      break;
    }
    cursor = addIsoDays(cursor, -1);
  }

  // Longest historical streak using the same bridging rule.
  let longest = 0;
  let run = 0;
  let walk = earliest;
  while (walk <= latest) {
    if (Q.has(walk)) {
      run++;
      if (run > longest) longest = run;
    } else if (isActivePlannedRestDay(walk, schedule)) {
      // Bridge without incrementing.
    } else {
      run = 0;
    }
    walk = addIsoDays(walk, 1);
  }

  return { current_streak_days: current, longest_streak_days: Math.max(longest, current) };
}

export interface MealEvalResult {
  matched: boolean;
  summary: string;
  veg_type: "veg" | "egg" | "nonveg";
  jain_friendly: boolean;
}

/** Evaluates a confirmed Twiggy order against hard profile restrictions + active Diet Mode schedule. */
export function evaluateTwiggyOrderMeal(
  hardProfile: Pick<Profile, "diet" | "allergens">,
  activeDietProfile: DietProfile | null,
  dietModeEnabled: boolean,
  mealDate: string,
  orderedDishes: Pick<Dish, "id" | "name" | "veg_type" | "jain_friendly" | "allergens" | "is_available">[],
  orderTotal: number,
): MealEvalResult {
  const hasNonVeg = orderedDishes.some((d) => d.veg_type === "nonveg");
  const hasEgg = orderedDishes.some((d) => d.veg_type === "egg");
  const allJain = orderedDishes.length > 0 && orderedDishes.every((d) => d.veg_type === "veg" && d.jain_friendly);
  const aggVeg: "veg" | "egg" | "nonveg" = hasNonVeg ? "nonveg" : hasEgg ? "egg" : "veg";

  // 1. Hard diet and allergen restrictions ALWAYS come first (even on planned rest days).
  for (const d of orderedDishes) {
    const chk = checkDish(hardProfile, { ...d, is_available: true, restaurant_id: "", spice_level: 0, price: 1, prep_minutes: 1, rating: 4 });
    if (chk.blocked.length > 0) {
      return {
        matched: false,
        summary: `Catalog check failed hard restriction: ${chk.blocked[0].message}.`,
        veg_type: aggVeg,
        jain_friendly: allJain,
      };
    }
  }

  // 2. Active Diet Mode preferences & weekday schedule (when Diet Mode is enabled)
  const day = weekdayOfIsoDate(mealDate);
  const ctx = resolveActiveDietContext(hardProfile, activeDietProfile, dietModeEnabled, day);
  if (!ctx) {
    return {
      matched: true,
      summary: `Confirmed Twiggy order matches your hard ${hardProfile.diet} & allergen rules (catalog-verified diet; nutrition unverified).`,
      veg_type: aggVeg,
      jain_friendly: allJain,
    };
  }

  const misses: string[] = [];
  if (ctx.effective_soft_diet === "veg" && aggVeg !== "veg") {
    misses.push(`contains non-vegetarian/egg items on a Vegetarian preference (${day.toUpperCase()})`);
  } else if (ctx.effective_soft_diet === "jain" && !allJain) {
    misses.push(`not all items are Jain-friendly for ${day.toUpperCase()} Jain preference`);
  } else if (ctx.effective_soft_diet === "nonveg" && !hasNonVeg) {
    misses.push(`has no non-vegetarian dish for ${day.toUpperCase()} Non-vegetarian preference`);
  }

  if (ctx.meal_budget !== null && orderTotal > ctx.meal_budget) {
    misses.push(`total ₹${orderTotal} exceeds active "${ctx.profile_name}" meal budget of ₹${ctx.meal_budget}`);
  }

  if (misses.length > 0) {
    return {
      matched: false,
      summary: `Confirmed Twiggy order did not match "${ctx.profile_name}": ${misses.join("; ")}.`,
      veg_type: aggVeg,
      jain_friendly: allJain,
    };
  }

  return {
    matched: true,
    summary: `Confirmed Twiggy order matches "${ctx.profile_name}" (${day.toUpperCase()}) & hard safety rules (catalog-verified diet; nutrition unverified).`,
    veg_type: aggVeg,
    jain_friendly: allJain,
  };
}

/** Evaluates an externally self-reported meal against hard profile diet + active Diet Mode schedule. */
export function evaluateExternalMeal(
  hardProfile: Pick<Profile, "diet">,
  activeDietProfile: DietProfile | null,
  dietModeEnabled: boolean,
  mealDate: string,
  input: { veg_type: "veg" | "egg" | "nonveg"; jain_friendly: boolean; total_price: number | null },
): MealEvalResult {
  // 1. Hard diet restriction cannot be bypassed even for self-reported meals.
  if (!dietAllows(hardProfile.diet, { veg_type: input.veg_type, jain_friendly: input.jain_friendly })) {
    return {
      matched: false,
      summary: `Self-reported meal (${input.veg_type}${input.jain_friendly ? ", Jain" : ""}) conflicts with your hard ${hardProfile.diet} profile.`,
      veg_type: input.veg_type,
      jain_friendly: input.jain_friendly,
    };
  }

  const day = weekdayOfIsoDate(mealDate);
  const ctx = resolveActiveDietContext(hardProfile, activeDietProfile, dietModeEnabled, day);
  if (!ctx) {
    return {
      matched: true,
      summary: `Self-reported external meal matches your ${hardProfile.diet} profile (self-reported; nutrition unverified).`,
      veg_type: input.veg_type,
      jain_friendly: input.jain_friendly,
    };
  }

  const misses: string[] = [];
  if (ctx.effective_soft_diet === "veg" && input.veg_type !== "veg") {
    misses.push(`marked ${input.veg_type} on a Vegetarian preference (${day.toUpperCase()})`);
  } else if (ctx.effective_soft_diet === "jain" && !(input.veg_type === "veg" && input.jain_friendly)) {
    misses.push(`not marked Jain-friendly for ${day.toUpperCase()} Jain preference`);
  } else if (ctx.effective_soft_diet === "nonveg" && input.veg_type !== "nonveg") {
    misses.push(`marked ${input.veg_type} on a Non-vegetarian preference (${day.toUpperCase()})`);
  }

  if (ctx.meal_budget !== null && input.total_price !== null && input.total_price > ctx.meal_budget) {
    misses.push(`cost ₹${input.total_price} exceeds "${ctx.profile_name}" meal budget of ₹${ctx.meal_budget}`);
  }

  if (misses.length > 0) {
    return {
      matched: false,
      summary: `Self-reported meal did not match "${ctx.profile_name}": ${misses.join("; ")}.`,
      veg_type: input.veg_type,
      jain_friendly: input.jain_friendly,
    };
  }

  return {
    matched: true,
    summary: `Self-reported external meal matches "${ctx.profile_name}" (${day.toUpperCase()}) (self-reported; nutrition unverified).`,
    veg_type: input.veg_type,
    jain_friendly: input.jain_friendly,
  };
}
