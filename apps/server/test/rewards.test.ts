import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { defaultWeeklySchedule } from "../src/domain/diet.ts";
import { calculateStreaks, REWARD_RULES } from "../src/domain/rewardsRules.ts";
import { buildApp } from "../src/http.ts";
import { DINNER, setup } from "./helpers.ts";

const { pool, clock, s } = setup();
let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp(s);
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

async function authHeaders(profile: Record<string, unknown> = {}) {
  const r = await app.inject({
    method: "POST",
    url: "/api/eval/token",
    payload: { diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500, ...profile },
  });
  expect(r.statusCode).toBe(200);
  return { authorization: `Bearer ${r.json().token}` };
}

async function placeSimpleOrder(headers: Record<string, string>, dishId = "D0001") {
  const add = await app.inject({ method: "PUT", url: `/api/cart/items/${dishId}`, payload: { quantity: 1 }, headers });
  expect(add.statusCode).toBe(200);
  const prev = await app.inject({ method: "POST", url: "/api/orders/preview", payload: {}, headers });
  expect(prev.statusCode).toBe(200);
  const placed = await app.inject({
    method: "POST",
    url: "/api/orders",
    payload: { confirmation_id: prev.json().confirmation_id },
    headers,
  });
  expect(placed.statusCode).toBe(201);
  return placed.json();
}

describe("Phase 3A: Genie Rewards — meals, daily +20 limit, streaks, milestones, rest days & safety", () => {
  it("requires authentication and does NOT auto-award points on cart add or order placement", async () => {
    expect((await app.inject({ url: "/api/rewards/summary" })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/api/rewards/meals", payload: {} })).statusCode).toBe(401);

    clock.set(DINNER); // 2026-12-22 IST
    const headers = await authHeaders();
    const order = await placeSimpleOrder(headers, "D0001"); // veg, Mysore Masala Dosa

    // Placing an order alone MUST NOT award points or auto-create a meal log
    const summary = (await app.inject({ url: "/api/rewards/summary", headers })).json();
    expect(summary.points_balance).toBe(0);
    expect(summary.total_recorded_meals).toBe(0);
    expect(summary.current_streak_days).toBe(0);
    expect(summary.eligible_orders.some((o: any) => o.order_id === order.order_id)).toBe(true);
  });

  it("confirms a Twiggy order with catalog-verified diet, prevents duplicate order logging & cross-user theft, and enforces 1 daily +20 reward", async () => {
    clock.set(DINNER); // 2026-12-22
    const userA = await authHeaders({ diet: "veg", allergens: ["peanut"] });
    const userB = await authHeaders({ diet: "veg", allergens: ["peanut"] });

    const orderA = await placeSimpleOrder(userA, "D0001"); // Mysore Masala Dosa ₹343, veg, allergens=[]

    // User B cannot log User A's order
    const steal = await app.inject({
      method: "POST",
      url: "/api/rewards/meals",
      payload: { source: "twiggy_order", order_id: orderA.order_id, meal_slot: "dinner" },
      headers: userB,
    });
    expect(steal.statusCode).toBe(404);

    // User A confirms consuming orderA -> earns +20, catalog_verified_diet
    const log1 = await app.inject({
      method: "POST",
      url: "/api/rewards/meals",
      payload: { source: "twiggy_order", order_id: orderA.order_id, meal_slot: "dinner", idempotency_key: "k-order-1" },
      headers: userA,
    });
    expect(log1.statusCode).toBe(201);
    expect(log1.json().daily_points_awarded).toBe(20);
    expect(log1.json().meal.verification_level).toBe("catalog_verified_diet");
    expect(log1.json().meal.matched_preferences).toBe(true);
    expect(log1.json().summary.points_balance).toBe(20);
    expect(log1.json().summary.daily_reward_earned_today).toBe(true);

    // Same idempotency_key returns existing record with 0 extra points
    const retry = await app.inject({
      method: "POST",
      url: "/api/rewards/meals",
      payload: { source: "twiggy_order", order_id: orderA.order_id, meal_slot: "dinner", idempotency_key: "k-order-1" },
      headers: userA,
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.json().duplicate).toBe(true);
    expect(retry.json().daily_points_awarded).toBe(0);
    expect(retry.json().summary.points_balance).toBe(20);

    // Logging the SAME order with a new idempotency key is rejected (409 ORDER_ALREADY_LOGGED)
    const dupOrder = await app.inject({
      method: "POST",
      url: "/api/rewards/meals",
      payload: { source: "twiggy_order", order_id: orderA.order_id, meal_slot: "lunch", idempotency_key: "k-order-2" },
      headers: userA,
    });
    expect(dupOrder.statusCode).toBe(409);
    expect(dupOrder.json().error.code).toBe("ORDER_ALREADY_LOGGED");

    // Second meal on the SAME calendar day (external self-reported) is saved to history with 0 extra daily points
    const meal2 = await app.inject({
      method: "POST",
      url: "/api/rewards/meals",
      payload: {
        source: "external_self_reported",
        title: "Home Dal & Roti",
        meal_date: "2026-12-22",
        meal_slot: "lunch",
        veg_type: "veg",
      },
      headers: userA,
    });
    expect(meal2.statusCode).toBe(201);
    expect(meal2.json().daily_points_awarded).toBe(0);
    expect(meal2.json().meal.verification_level).toBe("self_reported");
    expect(meal2.json().meal.points_awarded).toBe(0);
    expect(meal2.json().summary.points_balance).toBe(20);
    expect(meal2.json().summary.total_recorded_meals).toBe(2);

    // Cancelled orders cannot be logged
    const orderCancel = await placeSimpleOrder(userA, "D0005");
    await app.inject({ method: "POST", url: `/api/orders/${orderCancel.order_id}/cancel`, payload: {}, headers: userA });
    const logCancelled = await app.inject({
      method: "POST",
      url: "/api/rewards/meals",
      payload: { source: "twiggy_order", order_id: orderCancel.order_id, meal_slot: "snack" },
      headers: userA,
    });
    expect(logCancelled.statusCode).toBe(409);
    expect(logCancelled.json().error.code).toBe("ORDER_CANCELLED");
  });

  it("rejects future dates, excessive backdating (>7d), and enforces hard dietary restrictions on self-reported meals", async () => {
    clock.set(DINNER); // 2026-12-22
    const headers = await authHeaders({ diet: "veg", allergens: ["peanut"] });

    // Future date rejected
    const future = await app.inject({
      method: "POST",
      url: "/api/rewards/meals",
      payload: { source: "external_self_reported", title: "Future Salad", meal_date: "2026-12-23", meal_slot: "lunch", veg_type: "veg" },
      headers,
    });
    expect(future.statusCode).toBe(400);
    expect(future.json().error.code).toBe("INVALID_MEAL_DATE");

    // Backdating > 7 days rejected
    const old = await app.inject({
      method: "POST",
      url: "/api/rewards/meals",
      payload: { source: "external_self_reported", title: "Old Salad", meal_date: "2026-12-10", meal_slot: "lunch", veg_type: "veg" },
      headers,
    });
    expect(old.statusCode).toBe(400);
    expect(old.json().error.code).toBe("INVALID_MEAL_DATE");

    // Invalid calendar date rejected
    const badDate = await app.inject({
      method: "POST",
      url: "/api/rewards/meals",
      payload: { source: "external_self_reported", title: "Leap Test", meal_date: "2026-02-30", meal_slot: "lunch", veg_type: "veg" },
      headers,
    });
    expect(badDate.statusCode).toBe(400);

    // Non-veg meal logged by a hard-Vegetarian user does NOT qualify & awards 0 points
    const conflict = await app.inject({
      method: "POST",
      url: "/api/rewards/meals",
      payload: { source: "external_self_reported", title: "Grilled Chicken", meal_date: "2026-12-22", meal_slot: "dinner", veg_type: "nonveg" },
      headers,
    });
    expect(conflict.statusCode).toBe(201);
    expect(conflict.json().meal.matched_preferences).toBe(false);
    expect(conflict.json().daily_points_awarded).toBe(0);
    expect(conflict.json().summary.points_balance).toBe(0);
  });

  it("awards 3-day milestone once, preserves points after missed day, and never re-awards an achieved milestone", async () => {
    clock.set("2026-12-20T14:00:00+05:30"); // Day 1
    // Use a registered session token (7-day TTL) so advancing the clock across 7 days stays authenticated.
    const reg = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email: `streak-${Date.now()}@example.com`, password: "correct horse", diet: "veg", allergens: [], city: "Bengaluru" },
    });
    expect(reg.statusCode).toBe(201);
    const headers = { authorization: `Bearer ${reg.json().token}` };

    // Day 1 (Dec 20): +20
    const d1 = (
      await app.inject({
        method: "POST",
        url: "/api/rewards/meals",
        payload: { source: "external_self_reported", title: "Day 1 Bowl", meal_date: "2026-12-20", meal_slot: "lunch", veg_type: "veg" },
        headers,
      })
    ).json();
    expect(d1.summary.points_balance).toBe(20);
    expect(d1.summary.current_streak_days).toBe(1);

    // Day 2 (Dec 21): +20 -> 40
    clock.set("2026-12-21T14:00:00+05:30");
    const d2 = (
      await app.inject({
        method: "POST",
        url: "/api/rewards/meals",
        payload: { source: "external_self_reported", title: "Day 2 Bowl", meal_date: "2026-12-21", meal_slot: "lunch", veg_type: "veg" },
        headers,
      })
    ).json();
    expect(d2.summary.points_balance).toBe(40);
    expect(d2.summary.current_streak_days).toBe(2);

    // Day 3 (Dec 22): +20 + 30 (3-day milestone) = 90
    clock.set("2026-12-22T14:00:00+05:30");
    const d3 = (
      await app.inject({
        method: "POST",
        url: "/api/rewards/meals",
        payload: { source: "external_self_reported", title: "Day 3 Bowl", meal_date: "2026-12-22", meal_slot: "lunch", veg_type: "veg" },
        headers,
      })
    ).json();
    expect(d3.daily_points_awarded).toBe(20);
    expect(d3.milestones_awarded.map((m: any) => m.code)).toEqual(["streak_3"]);
    expect(d3.summary.points_balance).toBe(90);
    expect(d3.summary.current_streak_days).toBe(3);

    // Miss Dec 23 -> on Dec 24 streak breaks to 0, but already-earned 90 pts are NEVER revoked
    clock.set("2026-12-24T14:00:00+05:30");
    const afterMiss = (await app.inject({ url: "/api/rewards/summary", headers })).json();
    expect(afterMiss.current_streak_days).toBe(0);
    expect(afterMiss.longest_streak_days).toBe(3);
    expect(afterMiss.points_balance).toBe(90);

    // Rebuild a new 3-day streak (Dec 24, 25, 26) -> earns 3 x +20 = +60 (150 total), MUST NOT re-award +30 streak_3 milestone!
    for (const day of ["2026-12-24", "2026-12-25", "2026-12-26"]) {
      clock.set(`${day}T14:00:00+05:30`);
      const res = (
        await app.inject({
          method: "POST",
          url: "/api/rewards/meals",
          payload: { source: "external_self_reported", title: `Rebuild ${day}`, meal_date: day, meal_slot: "lunch", veg_type: "veg" },
          headers,
        })
      ).json();
      expect(res.milestones_awarded).toEqual([]);
    }
    const rebuilt = (await app.inject({ url: "/api/rewards/summary", headers })).json();
    expect(rebuilt.current_streak_days).toBe(3);
    expect(rebuilt.points_balance).toBe(150); // 90 + 60, no duplicate +30!

    clock.set(DINNER);
  });

  it("bridges streaks across planned rest days without inflating count, blocks retroactive rest days, and preserves historical eligibility across profile edits", async () => {
    // Pure streak unit check: Fri (2026-12-18) + Sat (2026-12-19), Sun (2026-12-20) is planned rest day effective 2026-12-18, Mon (2026-12-21) logged
    const sched = defaultWeeklySchedule();
    sched.sun = { preference: "any", rest_day: true, rest_effective_from: "2026-12-18" };

    // On Sunday (rest day, no meal logged yet): bridges to Fri+Sat = 2 (does NOT increment to 3!)
    expect(calculateStreaks(["2026-12-18", "2026-12-19"], sched, "2026-12-20")).toEqual({
      current_streak_days: 2,
      longest_streak_days: 2,
    });

    // On Monday (logged): Fri + Sat + (Sun rest bridge) + Mon = 3!
    expect(calculateStreaks(["2026-12-18", "2026-12-19", "2026-12-21"], sched, "2026-12-21")).toEqual({
      current_streak_days: 3,
      longest_streak_days: 3,
    });

    // Anti-backdating: if rest_effective_from was set AFTER Sunday (on Monday 2026-12-21), Sunday does NOT retroactively bridge!
    const retroactive = defaultWeeklySchedule();
    retroactive.sun = { preference: "any", rest_day: true, rest_effective_from: "2026-12-21" };
    expect(calculateStreaks(["2026-12-18", "2026-12-19", "2026-12-21"], retroactive, "2026-12-21")).toEqual({
      current_streak_days: 1,
      longest_streak_days: 2,
    });

    // Historical eligibility snapshot: editing diet profile later must NOT retroactively change already-logged meal eligibility
    clock.set(DINNER); // 2026-12-22
    const headers = await authHeaders({ diet: "nonveg" });
    const prof = (
      await app.inject({
        method: "POST",
        url: "/api/diet/profiles",
        payload: { name: "Budget 400", profile_type: "custom", meal_budget: 400, activate: true },
        headers,
      })
    ).json();
    await app.inject({ method: "PATCH", url: "/api/diet/mode", payload: { diet_mode_enabled: true }, headers });

    const logged = (
      await app.inject({
        method: "POST",
        url: "/api/rewards/meals",
        payload: { source: "external_self_reported", title: "Chicken Thali", meal_date: "2026-12-22", meal_slot: "lunch", veg_type: "nonveg", total_price: 350 },
        headers,
      })
    ).json();
    expect(logged.meal.matched_preferences).toBe(true);
    expect(logged.daily_points_awarded).toBe(REWARD_RULES.daily_meal_points);

    // Now tighten profile to meal_budget=150 & veg preference -> historical logged meal remains matched=true and points remain 20
    await app.inject({
      method: "PATCH",
      url: `/api/diet/profiles/${prof.profile.id}`,
      payload: { meal_budget: 150, diet_preference: "veg" },
      headers,
    });
    const afterEdit = (await app.inject({ url: "/api/rewards/summary", headers })).json();
    expect(afterEdit.points_balance).toBe(20);
    expect(afterEdit.recent_meals[0].matched_preferences).toBe(true);
    expect(afterEdit.recent_meals[0].points_awarded).toBe(20);
  });
});
