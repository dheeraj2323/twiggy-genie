import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { genieService } from "../src/agent/genie.ts";
import type { Provider } from "../src/agent/provider.ts";
import { defaultWeeklySchedule } from "../src/domain/diet.ts";
import { buildApp } from "../src/http.ts";
import { setup } from "./helpers.ts";

const { pool, s } = setup();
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
    payload: { diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500, ...profile },
  });
  expect(r.statusCode).toBe(200);
  return { authorization: `Bearer ${r.json().token}` };
}

function makeSchedule(overrides: Partial<Record<"mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun", { preference: "any" | "veg_only" | "nonveg_only" | "jain_only"; rest_day: boolean }>> = {}) {
  const base = defaultWeeklySchedule();
  const out: Record<string, { preference: string; rest_day: boolean }> = {};
  for (const [k, v] of Object.entries(base)) {
    const ov = overrides[k as keyof typeof overrides];
    out[k] = ov ? { preference: ov.preference, rest_day: ov.rest_day } : { preference: v.preference, rest_day: v.rest_day };
  }
  return out;
}

describe("Phase 2: Diet Mode & Multiple Saved Diet Profiles", () => {
  it("requires auth and enforces strict cross-user profile isolation", async () => {
    expect((await app.inject({ url: "/api/diet/state" })).statusCode).toBe(401);
    expect((await app.inject({ method: "PATCH", url: "/api/diet/mode", payload: { diet_mode_enabled: true } })).statusCode).toBe(401);

    const userA = await authHeaders();
    const userB = await authHeaders();

    const created = await app.inject({
      method: "POST",
      url: "/api/diet/profiles",
      payload: { name: "User A Fat Loss", profile_type: "fat_loss", meal_budget: 280 },
      headers: userA,
    });
    expect(created.statusCode).toBe(201);
    const idA = created.json().profile.id;

    // User B cannot see, update, duplicate, activate, or delete User A's profile
    const stateB = (await app.inject({ url: "/api/diet/state", headers: userB })).json();
    expect(stateB.profiles).toEqual([]);
    expect((await app.inject({ method: "PATCH", url: `/api/diet/profiles/${idA}`, payload: { name: "Hijacked" }, headers: userB })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: `/api/diet/profiles/${idA}/duplicate`, payload: {}, headers: userB })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: `/api/diet/profiles/${idA}/activate`, payload: {}, headers: userB })).statusCode).toBe(404);
    expect((await app.inject({ method: "DELETE", url: `/api/diet/profiles/${idA}?confirm_active=true`, headers: userB })).statusCode).toBe(404);
  });

  it("defaults to Normal Mode and auto-creates a sensible default profile without invented nutrition targets on first enable", async () => {
    const headers = await authHeaders({ diet: "veg" });
    const initial = (await app.inject({ url: "/api/diet/state", headers })).json();
    expect(initial.diet_mode_enabled).toBe(false);
    expect(initial.profiles).toEqual([]);
    expect(initial.active_profile).toBeNull();
    expect(initial.active_context).toBeNull();

    const enabled = (
      await app.inject({ method: "PATCH", url: "/api/diet/mode", payload: { diet_mode_enabled: true }, headers })
    ).json();
    expect(enabled.diet_mode_enabled).toBe(true);
    expect(enabled.profiles).toHaveLength(1);
    expect(enabled.active_profile.id).toBe(enabled.profiles[0].id);
    expect(enabled.active_profile.daily_calorie_target).toBeNull();
    expect(enabled.active_profile.daily_protein_target).toBeNull();
    expect(enabled.active_profile.diet_preference).toBe("veg");
    expect(enabled.active_context.nutrition_verified_in_catalog).toBe(false);
  });

  it("supports full CRUD, duplication, single-active switching, mode toggle preservation, and confirmed active deletion", async () => {
    const headers = await authHeaders({ diet: "nonveg" });

    // Create 3 profiles of distinct types
    const p1 = (
      await app.inject({
        method: "POST",
        url: "/api/diet/profiles",
        payload: {
          name: "Fat Loss Cut",
          profile_type: "fat_loss",
          daily_calorie_target: 1800,
          meal_budget: 260,
          preferred_meal_types: ["light"],
          weekly_schedule: makeSchedule({ wed: { preference: "veg_only", rest_day: false }, sun: { preference: "any", rest_day: true } }),
        },
        headers,
      })
    ).json();
    expect(p1.state.active_profile_id).toBe(p1.profile.id); // First profile auto-activates

    const p2 = (
      await app.inject({
        method: "POST",
        url: "/api/diet/profiles",
        payload: {
          name: "Gym Muscle Build",
          profile_type: "muscle_building",
          daily_protein_target: 130,
          meal_timing: "post_workout",
          diet_preference: "nonveg",
        },
        headers,
      })
    ).json();
    expect(p2.state.profiles).toHaveLength(2);
    expect(p2.state.active_profile_id).toBe(p1.profile.id); // Still p1 until switched

    // Activate p2 + enable Diet Mode
    const switched = (
      await app.inject({
        method: "POST",
        url: `/api/diet/profiles/${p2.profile.id}/activate`,
        payload: { enable_diet_mode: true },
        headers,
      })
    ).json();
    expect(switched.diet_mode_enabled).toBe(true);
    expect(switched.active_profile_id).toBe(p2.profile.id);

    // Edit p2 without affecting p1
    const edited = (
      await app.inject({
        method: "PATCH",
        url: `/api/diet/profiles/${p2.profile.id}`,
        payload: { name: "Gym Hypertrophy", meal_budget: 380 },
        headers,
      })
    ).json();
    expect(edited.profile.name).toBe("Gym Hypertrophy");
    expect(edited.profile.meal_budget).toBe(380);
    expect(edited.state.profiles.find((x: any) => x.id === p1.profile.id).name).toBe("Fat Loss Cut");
    expect(edited.state.profiles.find((x: any) => x.id === p1.profile.id).meal_budget).toBe(260);

    // Duplicate p1
    const dup = (
      await app.inject({ method: "POST", url: `/api/diet/profiles/${p1.profile.id}/duplicate`, payload: {}, headers })
    ).json();
    expect(dup.profile.name).toBe("Fat Loss Cut (Copy)");
    expect(dup.profile.meal_budget).toBe(260);
    expect(dup.state.profiles).toHaveLength(3);
    expect(dup.state.active_profile_id).toBe(p2.profile.id); // Active stayed on p2

    // Turning Diet Mode OFF preserves all 3 profiles and active_profile_id
    const modeOff = (
      await app.inject({ method: "PATCH", url: "/api/diet/mode", payload: { diet_mode_enabled: false }, headers })
    ).json();
    expect(modeOff.diet_mode_enabled).toBe(false);
    expect(modeOff.profiles).toHaveLength(3);
    expect(modeOff.active_profile_id).toBe(p2.profile.id);
    expect(modeOff.active_context).toBeNull();

    // Deleting active profile without confirm_active fails with 409
    const delUnconfirmed = await app.inject({ method: "DELETE", url: `/api/diet/profiles/${p2.profile.id}`, headers });
    expect(delUnconfirmed.statusCode).toBe(409);
    expect(delUnconfirmed.json().error.code).toBe("ACTIVE_PROFILE_CONFIRM_REQUIRED");

    // Deleting active profile WITH confirm_active=true succeeds and selects another remaining profile automatically
    const delConfirmed = (
      await app.inject({ method: "DELETE", url: `/api/diet/profiles/${p2.profile.id}?confirm_active=true`, headers })
    ).json();
    expect(delConfirmed.profiles).toHaveLength(2);
    expect(delConfirmed.active_profile_id).toBeTruthy();
    expect(delConfirmed.active_profile_id).not.toBe(p2.profile.id);

    // Deleting remaining profiles sets active_profile_id=null and diet_mode_enabled=false
    for (const rem of delConfirmed.profiles) {
      await app.inject({ method: "DELETE", url: `/api/diet/profiles/${rem.id}?confirm_active=true`, headers });
    }
    const empty = (await app.inject({ url: "/api/diet/state", headers })).json();
    expect(empty.profiles).toEqual([]);
    expect(empty.active_profile_id).toBeNull();
    expect(empty.diet_mode_enabled).toBe(false);
  });

  it("rejects invalid profile payloads including > 2 rest days, vegan_only, and out-of-range targets", async () => {
    const headers = await authHeaders();

    // > 2 planned rest days per week
    const threeRest = await app.inject({
      method: "POST",
      url: "/api/diet/profiles",
      payload: {
        name: "Too Many Rest Days",
        profile_type: "custom",
        weekly_schedule: makeSchedule({
          fri: { preference: "any", rest_day: true },
          sat: { preference: "any", rest_day: true },
          sun: { preference: "any", rest_day: true },
        }),
      },
      headers,
    });
    expect(threeRest.statusCode).toBe(400);

    // Unsupported vegan_only weekday preference
    const vegan = await app.inject({
      method: "POST",
      url: "/api/diet/profiles",
      payload: {
        name: "Vegan Attempt",
        profile_type: "custom",
        weekly_schedule: { ...makeSchedule(), mon: { preference: "vegan_only", rest_day: false } },
      },
      headers,
    });
    expect(vegan.statusCode).toBe(400);

    // Invalid calories / protein / empty name / extra unknown field
    expect(
      (await app.inject({ method: "POST", url: "/api/diet/profiles", payload: { name: "   ", profile_type: "custom" }, headers })).statusCode,
    ).toBe(400);
    expect(
      (await app.inject({ method: "POST", url: "/api/diet/profiles", payload: { name: "Low Cal", profile_type: "fat_loss", daily_calorie_target: 300 }, headers })).statusCode,
    ).toBe(400);
    expect(
      (await app.inject({ method: "POST", url: "/api/diet/profiles", payload: { name: "Bad Prot", profile_type: "muscle_building", daily_protein_target: 999 }, headers })).statusCode,
    ).toBe(400);
    expect(
      (await app.inject({ method: "POST", url: "/api/diet/profiles", payload: { name: "Weight", profile_type: "custom", weight_kg: 75 }, headers })).statusCode,
    ).toBe(400);
  });

  it("enforces hard dietary and allergen rules even on a planned rest day or conflicting weekly schedule", async () => {
    const headers = await authHeaders({ diet: "veg", allergens: ["peanut"], city: "Bengaluru" });

    // Veg user configures a profile with Wednesday nonveg_only + rest_day=true
    const created = await app.inject({
      method: "POST",
      url: "/api/diet/profiles",
      payload: {
        name: "Conflicting Schedule",
        profile_type: "weight_gain",
        diet_preference: "nonveg",
        weekly_schedule: makeSchedule({ wed: { preference: "nonveg_only", rest_day: true } }),
        activate: true,
      },
      headers,
    });
    expect(created.statusCode).toBe(201);
    await app.inject({ method: "PATCH", url: "/api/diet/mode", payload: { diet_mode_enabled: true }, headers });

    const wedState = (await app.inject({ url: "/api/diet/state?weekday=wed", headers })).json();
    expect(wedState.active_context.is_rest_day).toBe(true);
    expect(wedState.active_context.conflict_with_hard_diet).toBe(true);
    expect(wedState.active_context.effective_soft_diet).toBe("veg");
    expect(wedState.active_profile.weekly_schedule.wed.rest_effective_from).toBe("2026-12-22");

    // Hard diet (non-veg dish D0002) and hard allergen (peanut dish D0010) are STILL blocked by backend
    const addNonVeg = await app.inject({ method: "PUT", url: "/api/cart/items/D0002", payload: { quantity: 1 }, headers });
    expect(addNonVeg.statusCode).toBe(409);
    expect(addNonVeg.json().error.code).toBe("DIET_BLOCKED");

    const addPeanut = await app.inject({ method: "PUT", url: "/api/cart/items/D0010", payload: { quantity: 1 }, headers });
    expect(addPeanut.statusCode).toBe(409);
    expect(addPeanut.json().error.code).toBe("ALLERGEN_BLOCKED");
  });

  it("integrates Diet Mode into Explore Manually (/api/discover/restaurants) and Ask Genie system prompt while keeping Normal Mode unchanged", async () => {
    const headers = await authHeaders({ diet: "nonveg", city: "Bengaluru" });
    const userId = await s.auth.authenticate(headers.authorization.replace("Bearer ", ""));

    // Capture prompts sent to LLM provider
    const seenSystems: string[] = [];
    const stubProvider: Provider = {
      name: "stub",
      model: "stub-1",
      async generate(req) {
        seenSystems.push(req.system);
        return { text: "What kind of food or budget are you looking for?", toolCalls: [], usage: { input: 10, output: 10 } };
      },
    };
    const genie = genieService(s, stubProvider);

    // 1. Normal Mode: discover has diet_context=null, Genie system prompt has NO Diet Mode block
    const discNormal = (await app.inject({ url: "/api/discover/restaurants?open_only=true&weekday=wed", headers })).json();
    expect(discNormal.diet_context).toBeNull();

    await genie.chat(userId, undefined, "I am hungry", () => {});
    expect(seenSystems.at(-1)).not.toContain("Diet Mode");

    // 2. Enable Diet Mode with Wednesday Vegetarian-only profile
    const pVegWed = (
      await app.inject({
        method: "POST",
        url: "/api/diet/profiles",
        payload: {
          name: "Midweek Light Veg",
          profile_type: "fat_loss",
          meal_budget: 250,
          daily_calorie_target: 1800,
          weekly_schedule: makeSchedule({ wed: { preference: "veg_only", rest_day: false } }),
          activate: true,
        },
        headers,
      })
    ).json();
    await app.inject({ method: "PATCH", url: "/api/diet/mode", payload: { diet_mode_enabled: true }, headers });

    // Explore Manually receives active Diet Mode context and sorts veg / <= ₹250 dishes first under sort=diet_match
    const discDiet = (await app.inject({ url: "/api/discover/restaurants?open_only=true&weekday=wed&sort=diet_match", headers })).json();
    expect(discDiet.diet_context.profile_name).toBe("Midweek Light Veg");
    expect(discDiet.diet_context.today_preference).toBe("veg_only");
    expect(discDiet.diet_context.nutrition_verified_in_catalog).toBe(false);
    expect(discDiet.matching_dishes[0].veg_type).toBe("veg");
    expect(discDiet.matching_dishes[0].price).toBeLessThanOrEqual(250);

    // Ask Genie receives Diet Mode context with strict no-fabricated-nutrition guardrail
    await genie.chat(userId, undefined, "I am hungry", () => {});
    const dietSys = seenSystems.at(-1)!;
    expect(dietSys).toContain("Diet Mode");
    expect(dietSys).toContain("Midweek Light Veg");
    expect(dietSys).toContain("NOT in the catalogue");
    expect(dietSys).toContain("never invent or estimate");

    // 3. Switch active profile -> Ask Genie immediately uses newly active profile
    const pGym = (
      await app.inject({
        method: "POST",
        url: "/api/diet/profiles",
        payload: { name: "Gym Bulk Mode", profile_type: "muscle_building", daily_protein_target: 140, activate: true },
        headers,
      })
    ).json();
    expect(pGym.state.active_profile_id).toBe(pGym.profile.id);
    expect(pGym.state.profiles.some((x: any) => x.id === pVegWed.profile.id)).toBe(true);

    await genie.chat(userId, undefined, "I am hungry", () => {});
    expect(seenSystems.at(-1)).toContain("Gym Bulk Mode");
    expect(seenSystems.at(-1)).not.toContain("Midweek Light Veg");
  });
});
