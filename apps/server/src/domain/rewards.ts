// Genie Rewards backend service (Phase 3A: meal logging, points ledger, streaks, milestones).
// All point balances, daily caps, streaks, and milestones are backend-controlled inside transactions.
import { randomBytes } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import type { Clock } from "../clock.ts";
import { tx, type Db } from "../db.ts";
import { AppError, notFound } from "../errors.ts";
import { getProfile } from "./auth.ts";
import { todayIstDate, type dietService } from "./diet.ts";
import { orderStatusFields } from "./rules.ts";
import {
  calculateStreaks,
  diffIsoDays,
  evaluateExternalMeal,
  evaluateTwiggyOrderMeal,
  MEAL_SLOTS,
  parseIsoDate,
  REWARD_RULES,
  type MilestoneRule,
} from "./rewardsRules.ts";

const isoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD")
  .refine((s) => parseIsoDate(s) !== null, "Invalid calendar date");

export const logMealSchema = z.discriminatedUnion("source", [
  z.strictObject({
    source: z.literal("twiggy_order"),
    order_id: z.uuid(),
    meal_date: isoDateSchema.optional(),
    meal_slot: z.enum(MEAL_SLOTS).default("lunch"),
    idempotency_key: z.string().trim().min(1).max(100).optional(),
  }),
  z.strictObject({
    source: z.literal("external_self_reported"),
    title: z.string().trim().min(1, "Meal name is required").max(140),
    meal_date: isoDateSchema,
    meal_slot: z.enum(MEAL_SLOTS).default("lunch"),
    veg_type: z.enum(["veg", "egg", "nonveg"]),
    jain_friendly: z.boolean().optional().default(false),
    total_price: z.number().int().min(0).max(1_000_000).nullable().optional(),
    idempotency_key: z.string().trim().min(1).max(100).optional(),
  }),
]);

export type LogMealInput = z.output<typeof logMealSchema>;

export const todayQuerySchema = isoDateSchema;

export const redeemCouponSchema = z.strictObject({
  tier_code: z.enum(["COUPON_20", "COUPON_50", "COUPON_120"]),
  idempotency_key: z.string().trim().min(1, "idempotency_key is required").max(100),
});

export type RedeemCouponInput = z.output<typeof redeemCouponSchema>;

function toCouponView(row: any, now: Date) {
  const expiresAt = row.expires_at instanceof Date ? row.expires_at : new Date(row.expires_at);
  const effectiveStatus: "active" | "used" | "expired" =
    row.status === "active" && expiresAt <= now ? "expired" : row.status;
  return {
    id: row.id as string,
    code: row.code as string,
    tier_code: row.tier_code as "COUPON_20" | "COUPON_50" | "COUPON_120",
    points_spent: Number(row.points_spent),
    discount_inr: Number(row.discount_inr),
    min_order_inr: Number(row.min_order_inr),
    status: effectiveStatus,
    used_order_id: (row.used_order_id ?? null) as string | null,
    issued_at: row.issued_at instanceof Date ? row.issued_at.toISOString() : String(row.issued_at),
    expires_at: expiresAt.toISOString(),
    used_at: row.used_at ? (row.used_at instanceof Date ? row.used_at.toISOString() : String(row.used_at)) : null,
  };
}

function formatMealDate(v: unknown): string {
  if (v instanceof Date) {
    // pg returns DATE columns as local-midnight Date objects; read local year/month/day cleanly.
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, "0");
    const d = String(v.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  return String(v).slice(0, 10);
}

function toMealView(row: any) {
  return {
    id: row.id as string,
    source: row.source as "twiggy_order" | "external_self_reported",
    order_id: (row.order_id ?? null) as string | null,
    diet_profile_id: (row.diet_profile_id ?? null) as string | null,
    meal_date: formatMealDate(row.meal_date),
    meal_slot: row.meal_slot as string,
    title: row.title as string,
    veg_type: (row.veg_type ?? null) as "veg" | "egg" | "nonveg" | null,
    jain_friendly: row.jain_friendly === null ? null : Boolean(row.jain_friendly),
    total_price: row.total_price === null ? null : Number(row.total_price),
    matched_preferences: Boolean(row.matched_preferences),
    match_summary: row.match_summary as string,
    verification_level: row.verification_level as "catalog_verified_diet" | "self_reported",
    points_awarded: Number(row.points_awarded),
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

function toLedgerView(row: any) {
  return {
    id: Number(row.id),
    event_type: row.event_type as "meal_match" | "streak_milestone" | "coupon_redeem",
    points_delta: Number(row.points_delta),
    balance_after: Number(row.balance_after),
    reference_id: row.reference_id as string,
    note: row.note as string,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

export function rewardsService(pool: pg.Pool, clock: Clock, diet: ReturnType<typeof dietService>) {
  const lockUser = (c: pg.PoolClient, userId: string) => c.query("select 1 from users where id=$1 for update", [userId]);

  async function currentBalance(db: Db, userId: string): Promise<number> {
    const row = (
      await db.query("select balance_after from reward_ledger where user_id=$1 order by id desc limit 1", [userId])
    ).rows[0];
    return row ? Number(row.balance_after) : 0;
  }

  async function appendLedger(
    c: pg.PoolClient,
    userId: string,
    entry: {
      event_type: "meal_match" | "streak_milestone" | "coupon_redeem";
      points_delta: number;
      reference_id: string;
      idempotency_key: string;
      note: string;
    },
  ): Promise<{ inserted: boolean; balance: number }> {
    const existing = (
      await c.query("select balance_after from reward_ledger where user_id=$1 and idempotency_key=$2", [
        userId,
        entry.idempotency_key,
      ])
    ).rows[0];
    if (existing) return { inserted: false, balance: Number(existing.balance_after) };

    const cur = await currentBalance(c, userId);
    const next = cur + entry.points_delta;
    if (next < 0) {
      throw new AppError("INSUFFICIENT_POINTS", `Not enough Genie Rewards points (have ${cur}, need ${Math.abs(entry.points_delta)})`, 409);
    }
    await c.query(
      `insert into reward_ledger(user_id, event_type, points_delta, balance_after, reference_id, idempotency_key, note, created_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [userId, entry.event_type, entry.points_delta, next, entry.reference_id, entry.idempotency_key, entry.note, clock.now()],
    );
    return { inserted: true, balance: next };
  }

  async function buildSummary(db: Db, userId: string, todayOverride?: string) {
    const today = todayOverride ?? todayIstDate(clock.now());
    const dietState = await diet.getState(userId);
    const activeSchedule = dietState.diet_mode_enabled ? (dietState.active_profile?.weekly_schedule ?? null) : null;

    const balance = await currentBalance(db, userId);

    const qualifiedRows = (
      await db.query("select distinct meal_date from meal_logs where user_id=$1 and matched_preferences=true order by meal_date asc", [
        userId,
      ])
    ).rows;
    const qualifiedDates = qualifiedRows.map((r) => formatMealDate(r.meal_date));
    const streaks = calculateStreaks(qualifiedDates, activeSchedule, today);

    const counts = (
      await db.query(
        `select
           count(*)::int as total_meals,
           count(*) filter (where matched_preferences)::int as matched_meals,
           exists(select 1 from meal_logs where user_id=$1 and meal_date=$2::date and points_awarded > 0) as earned_today
         from meal_logs where user_id=$1`,
        [userId, today],
      )
    ).rows[0];

    const achievedRows = (
      await db.query("select milestone_code, streak_days, points_awarded, achieved_at from reward_milestones where user_id=$1", [
        userId,
      ])
    ).rows;
    const achievedMap = new Map<string, { achieved_at: string }>(
      achievedRows.map((r) => [
        r.milestone_code,
        { achieved_at: r.achieved_at instanceof Date ? r.achieved_at.toISOString() : String(r.achieved_at) },
      ]),
    );

    const milestones = REWARD_RULES.milestones.map((m) => {
      const done = achievedMap.get(m.code);
      return {
        code: m.code,
        label: m.label,
        days: m.days,
        points: m.points,
        achieved: Boolean(done),
        achieved_at: done?.achieved_at ?? null,
        progress_days: done ? m.days : Math.min(streaks.current_streak_days, m.days),
      };
    });

    const recentMeals = (
      await db.query("select * from meal_logs where user_id=$1 order by meal_date desc, created_at desc limit 30", [userId])
    ).rows.map(toMealView);

    const ledger = (
      await db.query("select * from reward_ledger where user_id=$1 order by id desc limit 50", [userId])
    ).rows.map(toLedgerView);

    // Recent non-cancelled Twiggy orders not yet confirmed as consumed meals
    const eligibleOrderRows = (
      await db.query(
        `select o.id, o.total, o.status, o.placed_at, r.name as restaurant_name,
                coalesce(json_agg(json_build_object('name', oi.name, 'quantity', oi.quantity, 'unit_price', oi.unit_price) order by oi.dish_id)
                  filter (where oi.dish_id is not null), '[]'::json) as items
         from orders o
         join restaurants r on r.id = o.restaurant_id
         left join order_items oi on oi.order_id = o.id
         left join meal_logs ml on ml.order_id = o.id
         where o.user_id = $1 and o.status <> 'cancelled' and ml.id is null
         group by o.id, r.name
         order by o.placed_at desc
         limit 15`,
        [userId],
      )
    ).rows;

    const eligibleOrders = eligibleOrderRows.map((o) => ({
      order_id: o.id as string,
      restaurant_name: o.restaurant_name as string,
      total: Number(o.total),
      ...orderStatusFields(o.status),
      placed_at: o.placed_at instanceof Date ? o.placed_at.toISOString() : String(o.placed_at),
      order_date: todayIstDate(o.placed_at instanceof Date ? o.placed_at : new Date(o.placed_at)),
      items: o.items as { name: string; quantity: number; unit_price: number }[],
    }));

    const couponRows = (
      await db.query("select * from reward_coupons where user_id=$1 order by issued_at desc limit 50", [userId])
    ).rows;
    const now = clock.now();
    const coupons = couponRows.map((r) => toCouponView(r, now));

    return {
      today_date: today,
      points_balance: balance,
      daily_reward_earned_today: Boolean(counts?.earned_today),
      current_streak_days: streaks.current_streak_days,
      longest_streak_days: streaks.longest_streak_days,
      total_recorded_meals: Number(counts?.total_meals ?? 0),
      matched_meals_count: Number(counts?.matched_meals ?? 0),
      rules: REWARD_RULES,
      milestones,
      recent_meals: recentMeals,
      ledger,
      coupons,
      eligible_orders: eligibleOrders,
    };
  }

  return {
    currentBalance,
    appendLedger,
    buildSummary,

    async getSummary(userId: string, today?: string) {
      return buildSummary(pool, userId, today);
    },

    async logMeal(userId: string, input: LogMealInput) {
      return tx(pool, async (c) => {
        await lockUser(c, userId);

        const today = todayIstDate(clock.now());

        // 1. Idempotency check on client-supplied idempotency_key
        if (input.idempotency_key) {
          const existing = (
            await c.query("select * from meal_logs where user_id=$1 and idempotency_key=$2", [userId, input.idempotency_key])
          ).rows[0];
          if (existing) {
            return {
              meal: toMealView(existing),
              duplicate: true,
              daily_points_awarded: 0,
              milestones_awarded: [] as MilestoneRule[],
              summary: await buildSummary(c, userId, today),
            };
          }
        }

        const hardProfile = await getProfile(c, userId);
        const dietState = await diet.getState(userId);
        const activeProfile = dietState.diet_mode_enabled ? dietState.active_profile : null;

        let mealDate: string;
        let title: string;
        let orderId: string | null = null;
        let totalPrice: number | null = null;
        let verificationLevel: "catalog_verified_diet" | "self_reported";
        let evalResult: ReturnType<typeof evaluateExternalMeal>;

        if (input.source === "twiggy_order") {
          const orderRow = (
            await c.query(
              `select o.id, o.total, o.status, o.placed_at, r.name as restaurant_name
               from orders o join restaurants r on r.id=o.restaurant_id
               where o.id=$1 and o.user_id=$2`,
              [input.order_id, userId],
            )
          ).rows[0];
          if (!orderRow) throw notFound("Order");
          if (orderRow.status === "cancelled") {
            throw new AppError("ORDER_CANCELLED", "Cancelled orders cannot be logged as consumed meals.", 409);
          }

          const alreadyLogged = (await c.query("select 1 from meal_logs where order_id=$1", [orderRow.id])).rowCount;
          if (alreadyLogged) {
            throw new AppError("ORDER_ALREADY_LOGGED", "This Twiggy order has already been logged as a consumed meal.", 409);
          }

          const orderDate = todayIstDate(orderRow.placed_at instanceof Date ? orderRow.placed_at : new Date(orderRow.placed_at));
          mealDate = input.meal_date ?? orderDate;

          if (mealDate > today) {
            throw new AppError("INVALID_MEAL_DATE", "Meal date cannot be in the future.", 400);
          }
          if (diffIsoDays(today, mealDate) > REWARD_RULES.max_backdate_days) {
            throw new AppError(
              "INVALID_MEAL_DATE",
              `Meals can only be logged within the last ${REWARD_RULES.max_backdate_days} days.`,
              400,
            );
          }
          if (mealDate < orderDate) {
            throw new AppError("INVALID_MEAL_DATE", "Meal date cannot be earlier than the order date.", 400);
          }

          const itemRows = (
            await c.query(
              `select oi.dish_id as id, oi.name, oi.unit_price, oi.quantity, d.veg_type, d.jain_friendly, d.allergens, d.is_available
               from order_items oi
               join dishes d on d.id = oi.dish_id
               where oi.order_id = $1
               order by oi.dish_id`,
              [orderRow.id],
            )
          ).rows;

          const subtotal = itemRows.reduce((s, r) => s + Number(r.unit_price) * Number(r.quantity), 0);
          const itemNames = itemRows.map((r) => (Number(r.quantity) > 1 ? `${r.quantity}x ${r.name}` : r.name)).join(", ");
          title = `${itemNames} (${orderRow.restaurant_name})`.slice(0, 140);
          orderId = orderRow.id;
          const computedTotal = subtotal > 0 ? subtotal : Number(orderRow.total);
          totalPrice = computedTotal;
          verificationLevel = "catalog_verified_diet";
          evalResult = evaluateTwiggyOrderMeal(
            hardProfile,
            activeProfile,
            dietState.diet_mode_enabled,
            mealDate,
            itemRows,
            computedTotal,
          );
        } else {
          mealDate = input.meal_date;
          if (mealDate > today) {
            throw new AppError("INVALID_MEAL_DATE", "Meal date cannot be in the future.", 400);
          }
          if (diffIsoDays(today, mealDate) > REWARD_RULES.max_backdate_days) {
            throw new AppError(
              "INVALID_MEAL_DATE",
              `Meals can only be logged within the last ${REWARD_RULES.max_backdate_days} days.`,
              400,
            );
          }
          title = input.title;
          totalPrice = input.total_price ?? null;
          verificationLevel = "self_reported";
          evalResult = evaluateExternalMeal(hardProfile, activeProfile, dietState.diet_mode_enabled, mealDate, {
            veg_type: input.veg_type,
            jain_friendly: Boolean(input.jain_friendly),
            total_price: totalPrice,
          });
        }

        // 2. Enforce strictly ONE +20 daily consistency reward per calendar day
        const alreadyRewardedToday = Boolean(
          (
            await c.query("select 1 from meal_logs where user_id=$1 and meal_date=$2::date and points_awarded > 0", [
              userId,
              mealDate,
            ])
          ).rowCount,
        );

        const dailyPoints = evalResult.matched && !alreadyRewardedToday ? REWARD_RULES.daily_meal_points : 0;
        const finalSummary =
          evalResult.matched && alreadyRewardedToday
            ? `${evalResult.summary} Saved to meal history — daily +${REWARD_RULES.daily_meal_points} consistency reward already earned for ${mealDate}.`
            : evalResult.summary;

        const insertedMeal = (
          await c.query(
            `insert into meal_logs(
               user_id, source, order_id, diet_profile_id, meal_date, meal_slot, title,
               veg_type, jain_friendly, total_price, matched_preferences, match_summary,
               verification_level, points_awarded, idempotency_key, created_at
             ) values ($1,$2,$3,$4,$5::date,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) returning *`,
            [
              userId,
              input.source,
              orderId,
              activeProfile?.id ?? null,
              mealDate,
              input.meal_slot,
              title,
              evalResult.veg_type,
              evalResult.jain_friendly,
              totalPrice,
              evalResult.matched,
              finalSummary,
              verificationLevel,
              dailyPoints,
              input.idempotency_key ?? null,
              clock.now(),
            ],
          )
        ).rows[0];

        if (dailyPoints > 0) {
          await appendLedger(c, userId, {
            event_type: "meal_match",
            points_delta: dailyPoints,
            reference_id: insertedMeal.id,
            idempotency_key: `daily_meal:${mealDate}`,
            note: `Daily consistency reward (${mealDate}): ${title}`,
          });
        }

        // 3. Evaluate streaks & award any newly achieved milestones (once per user ever)
        const milestonesAwarded: MilestoneRule[] = [];
        if (evalResult.matched) {
          const qDates = (
            await c.query(
              "select distinct meal_date from meal_logs where user_id=$1 and matched_preferences=true order by meal_date asc",
              [userId],
            )
          ).rows.map((r) => formatMealDate(r.meal_date));

          const activeSchedule = dietState.diet_mode_enabled ? (dietState.active_profile?.weekly_schedule ?? null) : null;
          const streaks = calculateStreaks(qDates, activeSchedule, today);

          for (const m of REWARD_RULES.milestones) {
            if (streaks.current_streak_days < m.days) continue;
            const ins = await c.query(
              `insert into reward_milestones(user_id, milestone_code, streak_days, points_awarded, achieved_at)
               values ($1,$2,$3,$4,$5)
               on conflict (user_id, milestone_code) do nothing
               returning milestone_code`,
              [userId, m.code, m.days, m.points, clock.now()],
            );
            if (ins.rowCount) {
              await appendLedger(c, userId, {
                event_type: "streak_milestone",
                points_delta: m.points,
                reference_id: m.code,
                idempotency_key: `milestone:${m.code}`,
                note: `${m.label} milestone achieved (+${m.points} pts)`,
              });
              milestonesAwarded.push(m);
            }
          }
        }

        return {
          meal: toMealView(insertedMeal),
          duplicate: false,
          daily_points_awarded: dailyPoints,
          milestones_awarded: milestonesAwarded,
          summary: await buildSummary(c, userId, today),
        };
      });
    },

    async redeemCoupon(userId: string, input: RedeemCouponInput) {
      const tier = REWARD_RULES.coupon_tiers.find((t) => t.code === input.tier_code);
      if (!tier) throw new AppError("VALIDATION_ERROR", "Unknown coupon tier", 400);

      return tx(pool, async (c) => {
        await lockUser(c, userId);
        const now = clock.now();

        const existing = (
          await c.query("select * from reward_coupons where user_id=$1 and idempotency_key=$2", [
            userId,
            input.idempotency_key,
          ])
        ).rows[0];
        if (existing) {
          return {
            coupon: toCouponView(existing, now),
            duplicate: true,
            summary: await buildSummary(c, userId),
          };
        }

        const code = `GENIE-${randomBytes(2).toString("hex").toUpperCase()}-${randomBytes(2).toString("hex").toUpperCase()}`;
        const expiresAt = new Date(now.getTime() + tier.expiry_days * 86_400_000);

        // Deduct points atomically before inserting the coupon (throws 409 INSUFFICIENT_POINTS if balance is too low).
        await appendLedger(c, userId, {
          event_type: "coupon_redeem",
          points_delta: -tier.points,
          reference_id: code,
          idempotency_key: `coupon_redeem:${input.idempotency_key}`,
          note: `Redeemed ${tier.points} pts for ${tier.label} (${code})`,
        });

        const inserted = (
          await c.query(
            `insert into reward_coupons(
               user_id, code, tier_code, points_spent, discount_inr, min_order_inr,
               status, issued_at, expires_at, idempotency_key
             ) values ($1,$2,$3,$4,$5,$6,'active',$7,$8,$9) returning *`,
            [
              userId,
              code,
              tier.code,
              tier.points,
              tier.discount_inr,
              tier.min_order_inr,
              now,
              expiresAt,
              input.idempotency_key,
            ],
          )
        ).rows[0];

        return {
          coupon: toCouponView(inserted, now),
          duplicate: false,
          summary: await buildSummary(c, userId),
        };
      });
    },

    async listCheckoutCoupons(userId: string, cartSubtotal: number, cartHasItems: boolean, cartBlocked: boolean) {
      const now = clock.now();
      await pool.query(
        "update reward_coupons set status='expired' where user_id=$1 and status='active' and expires_at <= $2",
        [userId, now],
      );
      const rows = (
        await pool.query(
          "select * from reward_coupons where user_id=$1 and status='active' and expires_at > $2 order by discount_inr desc, expires_at asc",
          [userId, now],
        )
      ).rows;

      return rows.map((r) => {
        const c = toCouponView(r, now);
        let eligible = true;
        let reason: string | null = null;
        if (!cartHasItems) {
          eligible = false;
          reason = "Add items to your cart first";
        } else if (cartBlocked) {
          eligible = false;
          reason = "Resolve cart restrictions before applying a coupon";
        } else if (cartSubtotal < c.min_order_inr) {
          eligible = false;
          reason = `Add ₹${c.min_order_inr - cartSubtotal} more to meet the ₹${c.min_order_inr} minimum`;
        }
        const previewDiscount = eligible ? Math.min(c.discount_inr, Math.max(0, cartSubtotal - 1)) : 0;
        return {
          ...c,
          eligible,
          reason,
          preview_discount_inr: previewDiscount,
          preview_final_total: Math.max(0, cartSubtotal - previewDiscount),
        };
      });
    },
  };
}
