import { describe, expect, it } from "vitest";
import type { ActiveDietContext, Dish, Profile, Restaurant } from "../src/api.ts";
import { buildBrowseRequirements, DEFAULT_MATCH_WEIGHTS, scoreDish, scoreRestaurant } from "../src/lib/matchScore.ts";
import { extractRequirements } from "../src/lib/requirements.ts";

const makeProfile = (o: Partial<Profile> = {}): Profile => ({
  diet: "nonveg",
  allergens: [],
  city: "Bengaluru",
  budget: null,
  address: null,
  ...o,
});

const makeDish = (o: Partial<Dish> = {}): Dish => ({
  dish_id: "D1001",
  name: "Hyderabadi Chicken Biryani (Regular)",
  price: 272,
  veg_type: "nonveg",
  jain_friendly: false,
  spice_level: 4,
  allergens: [],
  rating: 4.6,
  eta_minutes: 28,
  is_available: true,
  orderable: true,
  warnings: [],
  ...o,
});

const makeRestaurant = (o: Partial<Restaurant> = {}): Restaurant => ({
  restaurant_id: "R001",
  name: "Tiffin Express 76",
  city: "Bengaluru",
  cuisine: "Biryani",
  rating: 4.7,
  open_hours: "10:00-23:00",
  price_band: 2,
  accepting_orders: true,
  blocked_reasons: [],
  dishes: [makeDish()],
  ...o,
});

describe("Explainable Requirement Match Score engine", () => {
  it("gives 100% Exact Match when every verifiable requirement matches", () => {
    const req = extractRequirements("spicy chicken biryani under ₹300", makeProfile());
    const res = scoreDish(makeDish(), makeRestaurant(), req);
    expect(res.eligible).toBe(true);
    expect(res.score).toBe(100);
    expect(res.tier).toBe("exact_match");
    expect(res.unmetPreferences).toEqual([]);
    expect(res.unverifiedAttributes).toEqual([]);
  });

  it("marks 'less masala' as Unverified with 0 points (Close Match, never inflated to 100%)", () => {
    const req = extractRequirements("I need spicy chicken biryani under ₹300, with less masala.", makeProfile());
    const res = scoreDish(makeDish(), makeRestaurant(), req);
    expect(res.eligible).toBe(true);
    // Dish 30 + Budget 25 + Spice 20 + Other(cuisine+diet) 10 = 85; Prep(less masala) 15 = 0 -> 85%
    expect(res.score).toBe(85);
    expect(res.tier).toBe("close_match");
    const prep = res.softChecks.find((c) => c.label === "Less masala");
    expect(prep?.status).toBe("unverified");
    expect(prep?.earned).toBe(0);
    expect(res.unverifiedAttributes).toContain("Less masala");
    expect(res.explanation).toContain("Unverified in menu data: Less masala");
  });

  it("distinguishes alternatives from exact matches and scores partial matches accurately", () => {
    const req = extractRequirements("I need spicy chicken biryani under ₹300, with less masala.", makeProfile());
    const rogan = makeDish({ dish_id: "D1802", name: "Rogan Josh", price: 272, spice_level: 4 });
    const rest = makeRestaurant({ name: "Tadka Cafe 73", cuisine: "North Indian", dishes: [rogan] });
    const res = scoreDish(rogan, rest, req, { isAlternative: true });
    expect(res.eligible).toBe(true);
    expect(res.tier).toBe("alternative");
    expect(res.tierLabel).toBe("Alternative");
    expect(res.softChecks.find((c) => c.key === "dish")?.status).toBe("not_matched");
    expect(res.softChecks.find((c) => c.key === "budget")?.status).toBe("match");
    expect(res.softChecks.find((c) => c.key === "spice")?.status).toBe("match");
    expect(res.softChecks.find((c) => c.label === "Less masala")?.status).toBe("unverified");
    // Budget 25 + Spice 20 + Other(preferredDiet match 5, cuisine not_matched 0) = 50 / 100 = 50%
    expect(res.score).toBe(50);
    expect(res.explanation).toContain("No open match was available for Chicken Biryani");
  });

  it("excludes hard-constraint violations completely with score=null (never a low %)", () => {
    const req = extractRequirements("spicy paneer under ₹300 in 30 minutes, no peanuts", makeProfile({ diet: "veg", allergens: ["peanut"] }));

    // Allergen conflict
    const peanutDish = makeDish({ name: "Kadai Paneer", veg_type: "veg", allergens: ["peanut"], price: 250, eta_minutes: 20 });
    const aRes = scoreDish(peanutDish, makeRestaurant({ cuisine: "North Indian" }), req);
    expect(aRes.eligible).toBe(false);
    expect(aRes.score).toBeNull();
    expect(aRes.tier).toBe("excluded");
    expect(aRes.exclusionReasons.join()).toContain("peanut");

    // Diet violation
    const meatDish = makeDish({ name: "Butter Chicken", veg_type: "nonveg", allergens: [], price: 250, eta_minutes: 20 });
    const dRes = scoreDish(meatDish, makeRestaurant({ cuisine: "North Indian" }), req);
    expect(dRes.eligible).toBe(false);
    expect(dRes.score).toBeNull();

    // Budget violation
    const priceyDish = makeDish({ name: "Kadai Paneer", veg_type: "veg", allergens: [], price: 340, eta_minutes: 20 });
    const bRes = scoreDish(priceyDish, makeRestaurant({ cuisine: "North Indian" }), req);
    expect(bRes.eligible).toBe(false);
    expect(bRes.score).toBeNull();
    expect(bRes.exclusionReasons.join()).toContain("exceeds your ₹300 limit");

    // ETA violation
    const slowDish = makeDish({ name: "Kadai Paneer", veg_type: "veg", allergens: [], price: 250, eta_minutes: 42 });
    const eRes = scoreDish(slowDish, makeRestaurant({ cuisine: "North Indian" }), req);
    expect(eRes.eligible).toBe(false);
    expect(eRes.score).toBeNull();
    expect(eRes.exclusionReasons.join()).toContain("exceeds your 30-minute limit");

    // Closed restaurant
    const closedRes = scoreDish(
      makeDish({ name: "Kadai Paneer", veg_type: "veg", allergens: [], price: 250, eta_minutes: 20 }),
      makeRestaurant({ accepting_orders: false, blocked_reasons: [{ code: "RESTAURANT_CLOSED", message: "Closed right now" }] }),
      req,
    );
    expect(closedRes.eligible).toBe(false);
    expect(closedRes.score).toBeNull();

    // Unavailable dish
    const unavailRes = scoreDish(
      makeDish({ name: "Kadai Paneer", veg_type: "veg", allergens: [], price: 250, eta_minutes: 20, is_available: false }),
      makeRestaurant(),
      req,
    );
    expect(unavailRes.eligible).toBe(false);
    expect(unavailRes.score).toBeNull();
  });

  it("fails closed on missing allergen metadata (null) for users with allergies", () => {
    const req = extractRequirements("idli sambar", makeProfile({ diet: "veg", allergens: ["dairy"] }));
    const missingMeta = makeDish({ name: "Idli Sambar", veg_type: "veg", allergens: null });
    const res = scoreDish(missingMeta, makeRestaurant({ cuisine: "South Indian" }), req);
    expect(res.eligible).toBe(false);
    expect(res.score).toBeNull();
    expect(res.exclusionReasons.join()).toContain("missing allergen metadata");
  });

  it("flags untracked allergens (e.g. fish) as Unverified unless name matches", () => {
    const req = extractRequirements("pulao, allergic to fish", makeProfile({ diet: "nonveg" }));
    const fishDish = makeDish({ name: "Fish Fry (Regular)", allergens: [] });
    expect(scoreDish(fishDish, makeRestaurant({ cuisine: "Seafood" }), req).eligible).toBe(false);

    const chickenDish = makeDish({ name: "Butter Chicken", allergens: [] });
    const res = scoreDish(chickenDish, makeRestaurant({ cuisine: "North Indian" }), req);
    expect(res.eligible).toBe(true);
    expect(res.unverifiedAttributes).toContain("Fish safety");
    expect(res.tier).not.toBe("exact_match");
  });

  it("enforces Jain diet strictly", () => {
    const req = extractRequirements("jain food", makeProfile({ diet: "jain" }));
    const nonJainVeg = makeDish({ name: "Masala Dosa", veg_type: "veg", jain_friendly: false });
    const jainDish = makeDish({ name: "Jeera Rice", veg_type: "veg", jain_friendly: true });
    expect(scoreDish(nonJainVeg, makeRestaurant({ cuisine: "South Indian" }), req).eligible).toBe(false);
    expect(scoreDish(jainDish, makeRestaurant({ cuisine: "North Indian" }), req).eligible).toBe(true);
  });

  it("returns score=null transparently when only unverified or no soft preferences exist", () => {
    const reqOnlyPrep = extractRequirements("something with less oil", makeProfile({ diet: "veg" }));
    const dish = makeDish({ name: "Jeera Rice", veg_type: "veg", allergens: [] });
    const r1 = scoreDish(dish, makeRestaurant({ cuisine: "North Indian" }), reqOnlyPrep);
    expect(r1.eligible).toBe(true);
    expect(r1.score).toBeNull();
    expect(r1.scoreAvailable).toBe(false);
    expect(r1.scoreNote).toContain("Insufficient verified");

    const reqNoSoft = extractRequirements("something nice", makeProfile({ diet: "veg" }));
    const r2 = scoreDish(dish, makeRestaurant({ cuisine: "North Indian" }), reqNoSoft);
    expect(r2.eligible).toBe(true);
    expect(r2.score).toBeNull();
    expect(r2.scoreAvailable).toBe(false);
  });

  it("is 100% deterministic and supports configurable weights", () => {
    const req = extractRequirements("spicy chicken biryani under ₹300, less masala", makeProfile());
    const d = makeDish({ spice_level: 3 }); // partial spice match (0.5)
    const r = makeRestaurant();
    const a = scoreDish(d, r, req);
    const b = scoreDish(d, r, req);
    expect(a).toEqual(b);

    const custom = scoreDish(d, r, req, { weights: { ...DEFAULT_MATCH_WEIGHTS, spice: 50, preparation: 0 } });
    expect(custom.score).not.toBe(a.score);
  });

  it("summarizes restaurant match scores deterministically from eligible dishes", () => {
    const req = extractRequirements("spicy chicken biryani under ₹300", makeProfile());
    const rest = makeRestaurant({
      dishes: [
        makeDish({ dish_id: "D1", price: 272, spice_level: 4, eta_minutes: 25 }),
        makeDish({ dish_id: "D2", price: 450, spice_level: 4, eta_minutes: 20 }), // excluded by budget
      ],
    });
    const summary = scoreRestaurant(rest, req);
    expect(summary.eligible).toBe(true);
    expect(summary.eligibleDishCount).toBe(1);
    expect(summary.bestScore).toBe(100);
    expect(summary.tier).toBe("exact_match");
    expect(summary.fastestEta).toBe(20);
  });

  describe("Diet Mode scoring, weekly schedule, rest days, and unverified nutrition", () => {
    const wedVegCtx: ActiveDietContext = {
      profile_id: "dp-1",
      profile_name: "Fat Loss Cut",
      profile_type: "fat_loss",
      weekday: "wed",
      today_preference: "veg_only",
      is_rest_day: false,
      diet_preference: "any",
      effective_soft_diet: "veg",
      conflict_with_hard_diet: false,
      conflict_note: null,
      meal_budget: 280,
      daily_calorie_target: 1800,
      daily_protein_target: 120,
      meal_timing: "any_time",
      preferred_meal_types: ["light"],
      nutrition_verified_in_catalog: false,
    };

    it("scores weekly schedule and meal budget deterministically while marking calories/protein Unverified (0 points)", () => {
      const req = buildBrowseRequirements(makeProfile(), wedVegCtx);
      const vegDish = makeDish({ name: "Idli Sambar", veg_type: "veg", price: 220, spice_level: 1 });
      const nonvegDish = makeDish({ name: "Chicken Biryani", veg_type: "nonveg", price: 320, spice_level: 4 });
      const healthyRest = makeRestaurant({ cuisine: "Healthy" });

      const vegScore = scoreDish(vegDish, healthyRest, req, { dietContext: wedVegCtx });
      const nonvegScore = scoreDish(nonvegDish, healthyRest, req, { dietContext: wedVegCtx });

      expect(vegScore.eligible).toBe(true);
      expect(nonvegScore.eligible).toBe(true);
      expect(vegScore.score!).toBeGreaterThan(nonvegScore.score!);

      // Unverified calorie & protein targets MUST earn 0 points and cap score below 100%
      const calCheck = vegScore.softChecks.find((c) => c.key === "nutrition_calories");
      const protCheck = vegScore.softChecks.find((c) => c.key === "nutrition_protein");
      expect(calCheck?.status).toBe("unverified");
      expect(calCheck?.earned).toBe(0);
      expect(protCheck?.status).toBe("unverified");
      expect(protCheck?.earned).toBe(0);
      expect(vegScore.score!).toBeLessThan(100);
      expect(vegScore.tier).not.toBe("exact_match");
    });

    it("allows an explicit current user request to override soft weekly schedule with transparent disclosure", () => {
      const req = extractRequirements("I want spicy chicken biryani under ₹300", makeProfile());
      const dish = makeDish({ name: "Chicken Biryani (Regular)", veg_type: "nonveg", price: 270, spice_level: 4 });
      const res = scoreDish(dish, makeRestaurant({ cuisine: "Biryani" }), req, { dietContext: wedVegCtx });

      expect(res.eligible).toBe(true);
      expect(res.softChecks.find((c) => c.key === "dish")?.status).toBe("match");
      const sched = res.softChecks.find((c) => c.key === "diet_schedule");
      expect(sched?.status).toBe("not_matched");
      expect(sched?.detail).toContain("overridden by your explicit request");
    });

    it("never relaxes hard dietary or allergen restrictions even on a planned rest day", () => {
      const restDayCtx: ActiveDietContext = {
        ...wedVegCtx,
        is_rest_day: true,
        today_preference: "any",
        effective_soft_diet: "any",
      };
      const vegUser = makeProfile({ diet: "veg", allergens: ["peanut"] });
      const req = buildBrowseRequirements(vegUser, restDayCtx);

      const chicken = scoreDish(makeDish({ veg_type: "nonveg" }), makeRestaurant(), req, { dietContext: restDayCtx });
      expect(chicken.eligible).toBe(false);
      expect(chicken.score).toBeNull();

      const peanutDish = scoreDish(makeDish({ veg_type: "veg", allergens: ["peanut"] }), makeRestaurant(), req, {
        dietContext: restDayCtx,
      });
      expect(peanutDish.eligible).toBe(false);
      expect(peanutDish.score).toBeNull();
    });

    it("scores restaurants reproducibly in Diet Mode for Explore Manually", () => {
      const req = buildBrowseRequirements(makeProfile(), wedVegCtx);
      const r = makeRestaurant({
        cuisine: "South Indian",
        dishes: [
          makeDish({ dish_id: "D1", name: "Idli Sambar", veg_type: "veg", price: 200, spice_level: 1 }),
          makeDish({ dish_id: "D2", name: "Chicken Curry", veg_type: "nonveg", price: 340, spice_level: 4 }),
        ],
      });
      const s1 = scoreRestaurant(r, req, { dietContext: wedVegCtx });
      const s2 = scoreRestaurant(r, req, { dietContext: wedVegCtx });
      expect(s1.eligible).toBe(true);
      expect(s1.scoreAvailable).toBe(true);
      expect(s1.bestScore).toBe(s2.bestScore);
    });
  });
});
