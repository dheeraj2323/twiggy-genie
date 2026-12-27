// Multiple saved diet profiles and Diet Mode state management.
// Guarantees at most one active profile per user (and exactly one whenever profiles exist),
// enforces user ownership, caps planned rest days at 2/week, and never weakens hard restrictions.
import type pg from "pg";
import { z } from "zod";
import type { Clock } from "../clock.ts";
import { tx, type Db } from "../db.ts";
import { AppError, notFound } from "../errors.ts";
import { getProfile } from "./auth.ts";
import type { Diet, Profile } from "./rules.ts";

export const PROFILE_TYPES = ["fat_loss", "muscle_building", "weight_gain", "custom"] as const;
export type DietProfileType = (typeof PROFILE_TYPES)[number];

export const DIET_PREFERENCES = ["any", "veg", "nonveg", "jain"] as const;
export type DietPreference = (typeof DIET_PREFERENCES)[number];

export const WEEKDAY_PREFERENCES = ["any", "veg_only", "nonveg_only", "jain_only"] as const;
export type WeekdayPreference = (typeof WEEKDAY_PREFERENCES)[number];

export const MEAL_TIMINGS = ["breakfast", "lunch", "pre_workout", "post_workout", "dinner", "any_time"] as const;
export type MealTiming = (typeof MEAL_TIMINGS)[number];

export const MEAL_TYPES = ["breakfast", "lunch", "dinner", "snack", "light", "dessert"] as const;
export type PreferredMealType = (typeof MEAL_TYPES)[number];

export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

export const MAX_REST_DAYS_PER_WEEK = 2;

export interface DaySchedule {
  preference: WeekdayPreference;
  rest_day: boolean;
  rest_effective_from: string | null;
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
  /** Resolved soft diet goal for today, never looser than hard profile.diet. */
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

const dayInputSchema = z.strictObject({
  preference: z.enum(WEEKDAY_PREFERENCES).default("any"),
  rest_day: z.boolean().default(false),
});

export const weeklyScheduleInputSchema = z
  .strictObject({
    mon: dayInputSchema,
    tue: dayInputSchema,
    wed: dayInputSchema,
    thu: dayInputSchema,
    fri: dayInputSchema,
    sat: dayInputSchema,
    sun: dayInputSchema,
  })
  .refine(
    (s) => WEEKDAYS.filter((d) => s[d].rest_day).length <= MAX_REST_DAYS_PER_WEEK,
    `At most ${MAX_REST_DAYS_PER_WEEK} planned rest days per week are allowed`,
  );

const mealTypesSchema = z
  .array(z.enum(MEAL_TYPES))
  .max(MEAL_TYPES.length)
  .transform((arr) => [...new Set(arr)]);

const nullableInt = (min: number, max: number) => z.number().int().min(min).max(max).nullable().optional();

export const createDietProfileSchema = z.strictObject({
  name: z.string().trim().min(1, "Profile name is required").max(80),
  profile_type: z.enum(PROFILE_TYPES),
  daily_calorie_target: nullableInt(800, 10000),
  daily_protein_target: nullableInt(10, 400),
  meal_budget: nullableInt(1, 1_000_000),
  diet_preference: z.enum(DIET_PREFERENCES).optional().default("any"),
  preferred_meal_types: mealTypesSchema.optional().default([]),
  meal_timing: z.enum(MEAL_TIMINGS).optional().default("any_time"),
  weekly_schedule: weeklyScheduleInputSchema.optional(),
  activate: z.boolean().optional().default(false),
});

export const updateDietProfileSchema = z.strictObject({
  name: z.string().trim().min(1).max(80).optional(),
  profile_type: z.enum(PROFILE_TYPES).optional(),
  daily_calorie_target: nullableInt(800, 10000),
  daily_protein_target: nullableInt(10, 400),
  meal_budget: nullableInt(1, 1_000_000),
  diet_preference: z.enum(DIET_PREFERENCES).optional(),
  preferred_meal_types: mealTypesSchema.optional(),
  meal_timing: z.enum(MEAL_TIMINGS).optional(),
  weekly_schedule: weeklyScheduleInputSchema.optional(),
});

export const dietModePatchSchema = z.strictObject({
  diet_mode_enabled: z.boolean(),
});

export const activateProfileBodySchema = z.strictObject({
  enable_diet_mode: z.boolean().optional(),
});

export const weekdaySchema = z.enum(WEEKDAYS);

export function todayIstDate(now: Date): string {
  return new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
}

export function weekdayFromDate(now: Date): Weekday {
  const ist = new Date(now.getTime() + 330 * 60_000);
  const map: Weekday[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  return map[ist.getUTCDay()];
}

export function defaultWeeklySchedule(): WeeklySchedule {
  const out = {} as WeeklySchedule;
  for (const d of WEEKDAYS) {
    out[d] = { preference: "any", rest_day: false, rest_effective_from: null };
  }
  return out;
}

function normalizeSchedule(
  incoming: z.output<typeof weeklyScheduleInputSchema> | undefined,
  existing: WeeklySchedule | null,
  todayStr: string,
): WeeklySchedule {
  const base = existing ?? defaultWeeklySchedule();
  if (!incoming) return base;
  const out = {} as WeeklySchedule;
  for (const d of WEEKDAYS) {
    const prev = base[d];
    const nextRest = incoming[d].rest_day;
    out[d] = {
      preference: incoming[d].preference,
      rest_day: nextRest,
      // Stamp rest_effective_from = today whenever a day newly becomes a planned rest day (anti-backdating).
      rest_effective_from: nextRest ? (prev?.rest_day && prev.rest_effective_from ? prev.rest_effective_from : todayStr) : null,
    };
  }
  return out;
}

function toDietProfile(row: any): DietProfile {
  return {
    id: row.id,
    user_id: row.user_id,
    name: row.name,
    profile_type: row.profile_type,
    daily_calorie_target: row.daily_calorie_target ?? null,
    daily_protein_target: row.daily_protein_target ?? null,
    meal_budget: row.meal_budget ?? null,
    diet_preference: row.diet_preference,
    preferred_meal_types: row.preferred_meal_types ?? [],
    meal_timing: row.meal_timing,
    weekly_schedule: row.weekly_schedule,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}

/** Resolves today's active Diet Mode context while guaranteeing hard profile.diet is never weakened. */
export function resolveActiveDietContext(
  hardProfile: Pick<Profile, "diet">,
  active: DietProfile | null,
  enabled: boolean,
  weekday: Weekday,
): ActiveDietContext | null {
  if (!enabled || !active) return null;
  const day = active.weekly_schedule[weekday] ?? { preference: "any" as const, rest_day: false, rest_effective_from: null };

  const dayDiet: "any" | "veg" | "nonveg" | "jain" =
    day.preference === "veg_only"
      ? "veg"
      : day.preference === "nonveg_only"
        ? "nonveg"
        : day.preference === "jain_only"
          ? "jain"
          : "any";

  const requestedSoft = dayDiet !== "any" ? dayDiet : active.diet_preference;

  // Hard diet restrictions ALWAYS win: a veg/jain/eggetarian user can never be loosened to nonveg.
  let conflict = false;
  let conflictNote: string | null = null;
  let effectiveSoft: "any" | "veg" | "nonveg" | "jain" = requestedSoft;

  const hard: Diet = hardProfile.diet;
  if (requestedSoft === "nonveg" && hard !== "nonveg") {
    conflict = true;
    conflictNote = `Hard profile diet (${hard}) overrides the Non-vegetarian diet preference.`;
    effectiveSoft = hard === "jain" ? "jain" : hard === "veg" ? "veg" : "any";
  } else if (requestedSoft === "veg" && hard === "jain") {
    effectiveSoft = "jain";
  }

  return {
    profile_id: active.id,
    profile_name: active.name,
    profile_type: active.profile_type,
    weekday,
    today_preference: day.preference,
    is_rest_day: Boolean(day.rest_day),
    diet_preference: active.diet_preference,
    effective_soft_diet: effectiveSoft,
    conflict_with_hard_diet: conflict,
    conflict_note: conflictNote,
    meal_budget: active.meal_budget,
    daily_calorie_target: active.daily_calorie_target,
    daily_protein_target: active.daily_protein_target,
    meal_timing: active.meal_timing,
    preferred_meal_types: active.preferred_meal_types,
    nutrition_verified_in_catalog: false,
  };
}

export function dietService(pool: pg.Pool, clock: Clock) {
  const lockUser = (c: pg.PoolClient, userId: string) => c.query("select 1 from users where id=$1 for update", [userId]);

  async function loadState(db: Db, userId: string, weekday?: Weekday): Promise<DietState> {
    const hardProfile = await getProfile(db, userId);
    const settingsRow = (
      await db.query("select diet_mode_enabled, active_profile_id from user_diet_settings where user_id=$1", [userId])
    ).rows[0];
    const profileRows = (
      await db.query("select * from diet_profiles where user_id=$1 order by created_at asc, id asc", [userId])
    ).rows;
    const profiles = profileRows.map(toDietProfile);
    const enabled = Boolean(settingsRow?.diet_mode_enabled);
    const activeId: string | null = settingsRow?.active_profile_id ?? null;
    const activeProfile = activeId ? (profiles.find((p) => p.id === activeId) ?? null) : null;
    const day = weekday ?? weekdayFromDate(clock.now());
    const activeContext = resolveActiveDietContext(hardProfile, activeProfile, enabled, day);

    return {
      diet_mode_enabled: enabled,
      active_profile_id: activeProfile?.id ?? null,
      active_profile: activeProfile,
      profiles,
      today_weekday: day,
      active_context: activeContext,
    };
  }

  async function upsertSettings(c: pg.PoolClient, userId: string, enabled: boolean, activeProfileId: string | null) {
    await c.query(
      `insert into user_diet_settings(user_id, diet_mode_enabled, active_profile_id, updated_at)
       values ($1, $2, $3, $4)
       on conflict (user_id) do update
       set diet_mode_enabled = excluded.diet_mode_enabled,
           active_profile_id = excluded.active_profile_id,
           updated_at = excluded.updated_at`,
      [userId, enabled, activeProfileId, clock.now()],
    );
  }

  return {
    async getState(userId: string, weekday?: Weekday): Promise<DietState> {
      return loadState(pool, userId, weekday);
    },

    async getActiveContext(userId: string, weekday?: Weekday): Promise<ActiveDietContext | null> {
      const state = await loadState(pool, userId, weekday);
      return state.active_context;
    },

    async setMode(userId: string, enabled: boolean, weekday?: Weekday): Promise<DietState> {
      return tx(pool, async (c) => {
        await lockUser(c, userId);
        const cur = await loadState(c, userId, weekday);
        let activeId = cur.active_profile_id;

        if (enabled && !activeId) {
          if (cur.profiles.length > 0) {
            activeId = cur.profiles[0].id;
          } else {
            // Sensible default profile on first Diet Mode enable without inventing personal calorie/protein targets.
            const hard = await getProfile(c, userId);
            const defaultPref: DietPreference = hard.diet === "jain" ? "jain" : hard.diet === "veg" ? "veg" : "any";
            const now = clock.now();
            const inserted = (
              await c.query(
                `insert into diet_profiles(
                   user_id, name, profile_type, daily_calorie_target, daily_protein_target, meal_budget,
                   diet_preference, preferred_meal_types, meal_timing, weekly_schedule, created_at, updated_at
                 ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11) returning id`,
                [
                  userId,
                  "Balanced Everyday",
                  "custom",
                  null,
                  null,
                  null,
                  defaultPref,
                  [],
                  "any_time",
                  JSON.stringify(defaultWeeklySchedule()),
                  now,
                ],
              )
            ).rows[0];
            activeId = inserted.id;
          }
        }

        await upsertSettings(c, userId, enabled, activeId);
        return loadState(c, userId, weekday);
      });
    },

    async createProfile(userId: string, input: z.output<typeof createDietProfileSchema>, weekday?: Weekday): Promise<{ profile: DietProfile; state: DietState }> {
      return tx(pool, async (c) => {
        await lockUser(c, userId);
        const cur = await loadState(c, userId, weekday);
        const now = clock.now();
        const schedule = normalizeSchedule(input.weekly_schedule, null, todayIstDate(now));

        const row = (
          await c.query(
            `insert into diet_profiles(
               user_id, name, profile_type, daily_calorie_target, daily_protein_target, meal_budget,
               diet_preference, preferred_meal_types, meal_timing, weekly_schedule, created_at, updated_at
             ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11) returning *`,
            [
              userId,
              input.name,
              input.profile_type,
              input.daily_calorie_target ?? null,
              input.daily_protein_target ?? null,
              input.meal_budget ?? null,
              input.diet_preference,
              input.preferred_meal_types,
              input.meal_timing,
              JSON.stringify(schedule),
              now,
            ],
          )
        ).rows[0];

        // Guarantee exactly one active profile whenever profiles exist.
        const shouldActivate = input.activate || !cur.active_profile_id;
        if (shouldActivate) {
          await upsertSettings(c, userId, cur.diet_mode_enabled, row.id);
        }

        const state = await loadState(c, userId, weekday);
        return { profile: toDietProfile(row), state };
      });
    },

    async updateProfile(
      userId: string,
      profileId: string,
      patch: z.output<typeof updateDietProfileSchema>,
      weekday?: Weekday,
    ): Promise<{ profile: DietProfile; state: DietState }> {
      return tx(pool, async (c) => {
        await lockUser(c, userId);
        const existingRow = (
          await c.query("select * from diet_profiles where id=$1 and user_id=$2", [profileId, userId])
        ).rows[0];
        if (!existingRow) throw notFound("Diet profile");

        const cur = toDietProfile(existingRow);
        const now = clock.now();
        const nextSchedule = normalizeSchedule(patch.weekly_schedule, cur.weekly_schedule, todayIstDate(now));

        const row = (
          await c.query(
            `update diet_profiles set
               name=$3, profile_type=$4, daily_calorie_target=$5, daily_protein_target=$6, meal_budget=$7,
               diet_preference=$8, preferred_meal_types=$9, meal_timing=$10, weekly_schedule=$11, updated_at=$12
             where id=$1 and user_id=$2 returning *`,
            [
              profileId,
              userId,
              patch.name ?? cur.name,
              patch.profile_type ?? cur.profile_type,
              patch.daily_calorie_target === undefined ? cur.daily_calorie_target : patch.daily_calorie_target,
              patch.daily_protein_target === undefined ? cur.daily_protein_target : patch.daily_protein_target,
              patch.meal_budget === undefined ? cur.meal_budget : patch.meal_budget,
              patch.diet_preference ?? cur.diet_preference,
              patch.preferred_meal_types ?? cur.preferred_meal_types,
              patch.meal_timing ?? cur.meal_timing,
              JSON.stringify(nextSchedule),
              now,
            ],
          )
        ).rows[0];

        const state = await loadState(c, userId, weekday);
        return { profile: toDietProfile(row), state };
      });
    },

    async duplicateProfile(userId: string, profileId: string, weekday?: Weekday): Promise<{ profile: DietProfile; state: DietState }> {
      return tx(pool, async (c) => {
        await lockUser(c, userId);
        const srcRow = (
          await c.query("select * from diet_profiles where id=$1 and user_id=$2", [profileId, userId])
        ).rows[0];
        if (!srcRow) throw notFound("Diet profile");

        const src = toDietProfile(srcRow);
        const now = clock.now();
        const todayStr = todayIstDate(now);
        const copySuffix = " (Copy)";
        const copyName =
          src.name.length + copySuffix.length <= 80
            ? `${src.name}${copySuffix}`
            : `${src.name.slice(0, 80 - copySuffix.length).trimEnd()}${copySuffix}`;

        // Reset rest_effective_from on the duplicate to today (no retroactive rest days).
        const copiedSchedule = {} as WeeklySchedule;
        for (const d of WEEKDAYS) {
          const day = src.weekly_schedule[d] ?? { preference: "any" as const, rest_day: false, rest_effective_from: null };
          copiedSchedule[d] = {
            preference: day.preference,
            rest_day: Boolean(day.rest_day),
            rest_effective_from: day.rest_day ? todayStr : null,
          };
        }

        const row = (
          await c.query(
            `insert into diet_profiles(
               user_id, name, profile_type, daily_calorie_target, daily_protein_target, meal_budget,
               diet_preference, preferred_meal_types, meal_timing, weekly_schedule, created_at, updated_at
             ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11) returning *`,
            [
              userId,
              copyName,
              src.profile_type,
              src.daily_calorie_target,
              src.daily_protein_target,
              src.meal_budget,
              src.diet_preference,
              src.preferred_meal_types,
              src.meal_timing,
              JSON.stringify(copiedSchedule),
              now,
            ],
          )
        ).rows[0];

        const state = await loadState(c, userId, weekday);
        return { profile: toDietProfile(row), state };
      });
    },

    async activateProfile(userId: string, profileId: string, enableDietMode?: boolean, weekday?: Weekday): Promise<DietState> {
      return tx(pool, async (c) => {
        await lockUser(c, userId);
        const exists = (await c.query("select 1 from diet_profiles where id=$1 and user_id=$2", [profileId, userId])).rowCount;
        if (!exists) throw notFound("Diet profile");

        const cur = await loadState(c, userId, weekday);
        const nextEnabled = enableDietMode === undefined ? cur.diet_mode_enabled : enableDietMode;
        await upsertSettings(c, userId, nextEnabled, profileId);
        return loadState(c, userId, weekday);
      });
    },

    async deleteProfile(userId: string, profileId: string, confirmActive: boolean, weekday?: Weekday): Promise<DietState> {
      return tx(pool, async (c) => {
        await lockUser(c, userId);
        const exists = (await c.query("select 1 from diet_profiles where id=$1 and user_id=$2", [profileId, userId])).rowCount;
        if (!exists) throw notFound("Diet profile");

        const cur = await loadState(c, userId, weekday);
        const isActive = cur.active_profile_id === profileId;
        if (isActive && !confirmActive) {
          throw new AppError(
            "ACTIVE_PROFILE_CONFIRM_REQUIRED",
            "This diet profile is currently active. Confirm deletion to remove it.",
            409,
          );
        }

        const remaining = cur.profiles.filter((p) => p.id !== profileId);
        const nextActiveId = isActive ? (remaining[0]?.id ?? null) : cur.active_profile_id;
        const nextEnabled = nextActiveId === null ? false : cur.diet_mode_enabled;

        await upsertSettings(c, userId, nextEnabled, nextActiveId);
        await c.query("delete from diet_profiles where id=$1 and user_id=$2", [profileId, userId]);
        return loadState(c, userId, weekday);
      });
    },
  };
}
