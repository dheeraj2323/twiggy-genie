// Cart, confirmation and order lifecycle. Every write locks the user's cart row first.
import { randomBytes } from "node:crypto";
import type pg from "pg";
import type { Clock } from "../clock.ts";
import type { Config } from "../config.ts";
import { tx, type Db } from "../db.ts";
import { AppError, notFound } from "../errors.ts";
import { getProfile } from "./auth.ts";
import { getDish, getRestaurant } from "./catalog.ts";
import { deepFreezeClone, getTurnAuthority, type GuardedTurnOperation } from "./turnContext.ts";
import { BIG_ORDER_LIMIT, LABELLED_ALLERGENS, STAGES, cartHash, checkDish, checkRestaurant, destination, normalizeAllergens, normalizeDietRestrictions, orderStatusFields, stageOffsets, travelMinutes, type Diet, type Dish, type Issue, type LifecycleStatus, type OrderStatus } from "./rules.ts";

// Older mutable receipt snapshots can contain history entries without the new field.
type HistoryEntry = { status: OrderStatus; at: string; lifecycle_status?: LifecycleStatus };

function lifecycleView(status: OrderStatus, history: { status: OrderStatus; at: Date }[]) {
  return {
    ...orderStatusFields(status),
    can_cancel: status === "placed" || status === "confirmed",
    history: history.map((h): HistoryEntry => ({ ...orderStatusFields(h.status), at: h.at.toISOString() })),
  };
}

export interface Constraints {
  max_total?: number | null;
  max_eta_minutes?: number | null;
  avoid_allergens?: string[];
  diet_restrictions?: Diet[];
  allergy_unresolved?: boolean;
  /** True ONLY when the current user turn explicitly declared an unresolved/unknown allergy (not passive sync). */
  fresh_unresolved_declaration?: boolean;
}
const CONFIRM_MINUTES = 5;
const rupees = (n: number) => `₹${n.toLocaleString("en-IN")}`;

export function orderService(pool: pg.Pool, clock: Clock, cfg: Pick<Config, "HOURS_MODE" | "SIM_SPEED">) {
  const lockCart = (c: pg.PoolClient, userId: string) => c.query("select 1 from carts where user_id=$1 for update", [userId]);

  async function applyConstraints(c: pg.PoolClient, userId: string, k: Constraints) {
    // Allergens, hard dietary restrictions, and unresolved-allergy state merge monotonically.
    // allergy_revision increments whenever recognized allergens change, unresolved flips false->true,
    // or a fresh explicit unresolved declaration arrives (even if allergy_unresolved was already true),
    // while passive state syncs and retries with no new declaration cause zero revision churn.
    const cart = (
      await c.query("select max_total,max_eta_minutes,avoid_allergens,diet_restrictions,allergy_unresolved,allergy_revision from carts where user_id=$1", [userId])
    ).rows[0] as { max_total: number | null; max_eta_minutes: number | null; avoid_allergens: string[]; diet_restrictions: Diet[]; allergy_unresolved: boolean; allergy_revision: number };
    const cap = k.max_total === undefined ? cart.max_total : k.max_total;
    const eta = k.max_eta_minutes === undefined ? cart.max_eta_minutes : k.max_eta_minutes;
    const existingAvoid = normalizeAllergens(cart.avoid_allergens ?? []);
    const avoid = [...new Set([...existingAvoid, ...normalizeAllergens(k.avoid_allergens ?? [])])].sort();
    const existingDiets = normalizeDietRestrictions(cart.diet_restrictions ?? []);
    const diets = normalizeDietRestrictions([...existingDiets, ...(k.diet_restrictions ?? [])]);
    const existingUnresolved = Boolean(cart.allergy_unresolved);
    const freshUnresolved = Boolean(k.fresh_unresolved_declaration);
    const unresolved = existingUnresolved || Boolean(k.allergy_unresolved) || freshUnresolved;
    const avoidChanged = avoid.length !== existingAvoid.length || avoid.some((v, i) => v !== existingAvoid[i]);
    const dietsChanged = diets.length !== existingDiets.length || diets.some((v, i) => v !== existingDiets[i]);
    const unresolvedChanged = unresolved !== existingUnresolved;
    const allergyRevBump = avoidChanged || unresolvedChanged || freshUnresolved ? 1 : 0;
    if (cap !== cart.max_total || eta !== cart.max_eta_minutes || avoidChanged || dietsChanged || unresolvedChanged || freshUnresolved) {
      await c.query(
        "update carts set max_total=$2, avoid_allergens=$3, max_eta_minutes=$4, diet_restrictions=$5, allergy_unresolved=$6, allergy_revision=allergy_revision+$7, version=version+1 where user_id=$1",
        [userId, cap, avoid, eta, diets, unresolved, allergyRevBump],
      );
      return true;
    }
    return false;
  }

  /** Loads the cart and re-evaluates every rule against live data. */
  async function evaluate(db: Db, userId: string) {
    const profile = await getProfile(db, userId);
    const cart = (
      await db.query("select restaurant_id,version,max_total,max_eta_minutes,avoid_allergens,diet_restrictions,allergy_unresolved,allergy_revision from carts where user_id=$1", [userId])
    ).rows[0] as { restaurant_id: string | null; version: number; max_total: number | null; max_eta_minutes: number | null; avoid_allergens: string[]; diet_restrictions: Diet[]; allergy_unresolved: boolean; allergy_revision: number };
    const rows = (await db.query("select d.*, i.quantity from cart_items i join dishes d on d.id=i.dish_id where i.user_id=$1 order by d.id", [userId])).rows as (Dish & { quantity: number })[];
    const dest = destination(profile), blocked: Issue[] = [], warnings: Issue[] = [];
    const items = rows.map((d) => ({ dish_id: d.id, name: d.name, quantity: d.quantity, unit_price: d.price, line_total: d.price * d.quantity, veg_type: d.veg_type, allergens: d.allergens }));
    const total = items.reduce((s, i) => s + i.line_total, 0);
    const restaurant = cart.restaurant_id && items.length ? await getRestaurant(db, cart.restaurant_id) : null;
    const untrackedCartAllergens = (cart.avoid_allergens ?? []).filter((a) => !LABELLED_ALLERGENS.includes(a));
    let prep = 0, travel = 0;
    if (restaurant) {
      prep = Math.max(...rows.map((d) => d.prep_minutes)); travel = travelMinutes(restaurant, dest);
      const checks = [
        checkRestaurant(profile, restaurant, clock.now(), cfg.HOURS_MODE),
        ...rows.map((d) =>
          checkDish(
            {
              diet: profile.diet,
              extraDiets: cart.diet_restrictions ?? [],
              allergens: [...new Set([...profile.allergens, ...(cart.avoid_allergens ?? [])])],
            },
            d,
          ),
        ),
      ];
      for (const c of checks) { blocked.push(...c.blocked); warnings.push(...c.warnings); }
      if (cart.allergy_unresolved) {
        blocked.push({
          code: "ALLERGEN_UNVERIFIED",
          message: "An unresolved allergy was declared. Please clarify your exact allergens before previewing or placing an order.",
        });
      }
      for (const a of untrackedCartAllergens) {
        blocked.push({
          code: "ALLERGEN_UNVERIFIED",
          message: `Cannot verify ${a.replaceAll("_", " ")} because it is not tracked in the available catalogue allergen data.`,
        });
      }
      if (cart.max_total !== null && total > cart.max_total) blocked.push({ code: "HARD_LIMIT_EXCEEDED", message: `Cart total ${rupees(total)} is over the stated limit of ${rupees(cart.max_total)}` });
      if (cart.max_eta_minutes !== null && prep + travel > cart.max_eta_minutes) blocked.push({ code: "ETA_LIMIT_EXCEEDED", message: `Delivery would take about ${prep + travel} minutes, over the stated limit of ${cart.max_eta_minutes} minutes` });
      if (profile.budget !== null && total > profile.budget) warnings.push({ code: "OVER_PROFILE_BUDGET", message: `Total ${rupees(total)} is over the usual budget of ${rupees(profile.budget)}` });
    }
    return { cart, items, total, restaurant, dest, blocked, warnings, prep, travel, untrackedCartAllergens };
  }
  type State = Awaited<ReturnType<typeof evaluate>>;
  const view = (s: State) => ({
    restaurant: s.restaurant && { restaurant_id: s.restaurant.id, name: s.restaurant.name, cuisine: s.restaurant.cuisine },
    items: s.items, item_count: s.items.reduce((n, i) => n + i.quantity, 0), total: s.total, currency: "INR" as const,
    max_total: s.cart.max_total, max_eta_minutes: s.cart.max_eta_minutes, avoid_allergens: s.cart.avoid_allergens, diet_restrictions: s.cart.diet_restrictions ?? [],
    allergy_unresolved: Boolean(s.cart.allergy_unresolved),
    delivery_to: { label: s.dest.label, approximate: s.dest.approximate },
    eta: s.restaurant ? { minutes: s.prep + s.travel, prep_minutes: s.prep, travel_minutes: s.travel, approximate: s.dest.approximate } : null,
    requires_big_order_ack: s.total > BIG_ORDER_LIMIT, blocked_reasons: s.blocked, warnings: s.warnings,
  });
  function assertOrderable(s: State) {
    if (!s.items.length) throw new AppError("CART_EMPTY", "The cart is empty");
    if (s.blocked.length) throw new AppError(s.blocked[0].code, s.blocked[0].message, 409, { blocked_reasons: s.blocked });
  }
  async function emptyCart(c: pg.PoolClient, userId: string) {
    await c.query("delete from cart_items where user_id=$1", [userId]);
    await c.query("update carts set restaurant_id=null, max_total=null, max_eta_minutes=null, avoid_allergens='{}', diet_restrictions='{}', allergy_unresolved=false, allergy_revision=allergy_revision+1, version=version+1 where user_id=$1", [userId]);
  }

  /**
   * Verifies server-issued conversation lease ownership inside the actual order-mutating or
   * lifecycle-advancing SQL transaction before locking carts/orders or writing any state.
   * Preserves global lock order: conversations -> carts -> confirmations -> orders -> order_discounts -> reward_coupons.
   * Samples fresh database wall-clock time (`clock_timestamp()`) in a separate statement AFTER acquiring
   * the conversation `FOR UPDATE` row lock so lease expiry during BEGIN or lock waits is always caught.
   * Direct REST/stateless-MCP calls run without a conversation turn authority and are unaffected.
   */
  async function assertConversationAuthority(
    c: pg.PoolClient,
    userId: string,
    operation: GuardedTurnOperation,
  ): Promise<void> {
    const auth = getTurnAuthority();
    if (!auth) return;
    if (auth.userId !== userId || auth.operation !== operation) {
      throw new AppError(
        "CONVERSATION_LEASE_LOST",
        "Your conversation moved on before I could complete that action, so nothing was changed.",
        409,
      );
    }
    const locked = (
      await c.query(
        "select state, busy_until from conversations where id=$1 and user_id=$2 for update",
        [auth.conversationId, userId],
      )
    ).rows[0] as { state: any; busy_until: Date | null } | undefined;
    const currentLease = typeof locked?.state?.lease_id === "string" ? locked.state.lease_id : null;
    const currentTurn = Number(locked?.state?.turn ?? 0);
    if (!locked || !locked.busy_until || currentLease !== auth.leaseId || currentTurn !== auth.turn) {
      throw new AppError(
        "CONVERSATION_LEASE_LOST",
        "Your conversation moved on before I could complete that action, so nothing was changed.",
        409,
      );
    }
    // Re-evaluate deadline against live database wall-clock time AFTER acquiring the FOR UPDATE row lock.
    const fresh = (
      await c.query(
        "select (busy_until is not null and busy_until >= clock_timestamp()) as lease_active from conversations where id=$1 and user_id=$2",
        [auth.conversationId, userId],
      )
    ).rows[0] as { lease_active: boolean } | undefined;
    if (!fresh?.lease_active) {
      throw new AppError(
        "CONVERSATION_LEASE_LOST",
        "Your conversation lease expired before I could complete that action, so nothing was changed.",
        409,
      );
    }
  }

  async function txReadOnly<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    try {
      await c.query("begin transaction isolation level repeatable read read only");
      const out = await fn(c);
      await c.query("commit");
      return out;
    } catch (e) {
      await c.query("rollback").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  /** Pure in-memory simulated lifecycle projection using one consistent clock sample (zero DB writes, zero row locks). */
  function projectOrderState(o: any, persistedHistory: { status: OrderStatus; at: Date }[], now: Date) {
    const history = persistedHistory.map((h) => ({
      status: h.status,
      at: h.at instanceof Date ? h.at : new Date(h.at),
    }));
    let status = o.status as OrderStatus;
    if (status !== "cancelled" && status !== "delivered") {
      const offs = stageOffsets(o.prep_minutes, o.travel_minutes);
      const placedMs = (o.placed_at instanceof Date ? o.placed_at : new Date(o.placed_at)).getTime();
      const elapsed = ((now.getTime() - placedMs) / 60_000) * cfg.SIM_SPEED;
      const seen = new Set(history.map((h) => h.status));
      for (const st of STAGES.slice(STAGES.indexOf(status) + 1)) {
        if (elapsed < offs[st]) break;
        const at = new Date(placedMs + (offs[st] * 60_000) / cfg.SIM_SPEED);
        if (!seen.has(st)) {
          history.push({ status: st, at });
          seen.add(st);
        }
        status = st;
      }
    }
    return { status, history };
  }

  /** Builds a coherent public order view from an already-fetched order row within one snapshot and one clock sample. */
  async function projectOrderView(db: Db, o: any, now: Date = clock.now()) {
    const r = await getRestaurant(db, o.restaurant_id);
    const items = (await db.query("select dish_id,name,unit_price,quantity from order_items where order_id=$1 order by dish_id", [o.id])).rows;
    const rawHistory = (await db.query("select status,at from order_status_history where order_id=$1 order by at", [o.id])).rows;
    const discountRow = (
      await db.query("select coupon_id,coupon_code,subtotal,discount_inr,final_total,restored_at from order_discounts where order_id=$1", [o.id])
    ).rows[0];
    const { status, history } = projectOrderState(o, rawHistory, now);
    const placedAt = o.placed_at instanceof Date ? o.placed_at : new Date(o.placed_at);
    const done = status === "delivered" || status === "cancelled";
    const eta = new Date(placedAt.getTime() + (stageOffsets(o.prep_minutes, o.travel_minutes).delivered * 60_000) / cfg.SIM_SPEED);
    return {
      order_id: o.id as string,
      ...lifecycleView(status, history),
      restaurant: { restaurant_id: r.id, name: r.name },
      items,
      total: o.total as number,
      currency: "INR" as const,
      ...(discountRow
        ? {
            subtotal: Number(discountRow.subtotal),
            discount_inr: Number(discountRow.discount_inr),
            coupon_code: discountRow.coupon_code as string,
            coupon_restored: discountRow.restored_at !== null,
          }
        : {}),
      delivery_to: { label: o.address.label as string, approximate: o.address.approximate as boolean },
      placed_at: placedAt.toISOString(),
      estimated_delivery_at: done ? null : eta.toISOString(),
      minutes_remaining: done ? null : Math.max(0, Math.ceil((eta.getTime() - now.getTime()) / 60_000)),
    };
  }

  /** Moves an order through every stage that is due, recording when each one happened. */
  async function advance(c: pg.PoolClient, userId: string, orderId: string) {
    const o = (await c.query("select * from orders where id=$1 and user_id=$2 for update", [orderId, userId])).rows[0];
    if (!o) throw notFound("Order");
    if (o.status === "cancelled" || o.status === "delivered") return o;
    const offs = stageOffsets(o.prep_minutes, o.travel_minutes), elapsed = ((clock.now().getTime() - o.placed_at.getTime()) / 60_000) * cfg.SIM_SPEED;
    for (const s of STAGES.slice(STAGES.indexOf(o.status) + 1)) {
      if (elapsed < offs[s]) break;
      await c.query("insert into order_status_history values ($1,$2,$3)", [o.id, s, new Date(o.placed_at.getTime() + (offs[s] * 60_000) / cfg.SIM_SPEED)]);
      o.status = s;
    }
    await c.query("update orders set status=$2 where id=$1", [o.id, o.status]);
    return o;
  }
  async function orderView(db: Db, o: any) {
    const r = await getRestaurant(db, o.restaurant_id);
    const items = (await db.query("select dish_id,name,unit_price,quantity from order_items where order_id=$1 order by dish_id", [o.id])).rows;
    const history = (await db.query("select status,at from order_status_history where order_id=$1 order by at", [o.id])).rows;
    const discountRow = (
      await db.query("select coupon_id,coupon_code,subtotal,discount_inr,final_total,restored_at from order_discounts where order_id=$1", [o.id])
    ).rows[0];
    const done = o.status === "delivered" || o.status === "cancelled";
    const eta = new Date(o.placed_at.getTime() + (stageOffsets(o.prep_minutes, o.travel_minutes).delivered * 60_000) / cfg.SIM_SPEED);
    return {
      order_id: o.id as string, ...lifecycleView(o.status, history), restaurant: { restaurant_id: r.id, name: r.name }, items, total: o.total as number, currency: "INR" as const,
      ...(discountRow
        ? {
            subtotal: Number(discountRow.subtotal),
            discount_inr: Number(discountRow.discount_inr),
            coupon_code: discountRow.coupon_code as string,
            coupon_restored: discountRow.restored_at !== null,
          }
        : {}),
      delivery_to: { label: o.address.label as string, approximate: o.address.approximate as boolean }, placed_at: o.placed_at.toISOString() as string,
      estimated_delivery_at: done ? null : eta.toISOString(), minutes_remaining: done ? null : Math.max(0, Math.ceil((eta.getTime() - clock.now().getTime()) / 60_000)),
    };
  }

  return {
    /**
     * Authoritatively records hard allergen, dietary, and unresolved-allergy restrictions
     * on the user's cart in its own locked transaction (so subsequent rolled-back mutations,
     * provider failures, or zero-tool-call turns never erase them, and stale confirmations
     * are invalidated across all conversations and REST/MCP/coupon channels).
     */
    async recordRestrictions(
      userId: string,
      k: Pick<Constraints, "avoid_allergens" | "diet_restrictions" | "allergy_unresolved" | "fresh_unresolved_declaration">,
    ) {
      return tx(pool, async (c) => {
        await lockCart(c, userId);
        const prevRev = Number(
          (await c.query("select allergy_revision from carts where user_id=$1", [userId])).rows[0]?.allergy_revision ?? 0,
        );
        const changed = await applyConstraints(c, userId, k);
        const s = await evaluate(c, userId);
        return {
          changed,
          cart_version: s.cart.version,
          prev_allergy_revision: prevRev,
          allergy_revision: s.cart.allergy_revision,
          avoid_allergens: s.cart.avoid_allergens,
          diet_restrictions: s.cart.diet_restrictions ?? [],
          allergy_unresolved: Boolean(s.cart.allergy_unresolved),
          untracked_allergens: s.untrackedCartAllergens,
          blocked_reasons: s.blocked,
        };
      });
    },
    /**
     * Resolves cart-level unresolved-allergy uncertainty ONLY when given a complete, unambiguous
     * set of tracked catalogue allergens matching the exact observed allergy_revision.
     * Preserves every previously established restriction, never silently removes named unsupported
     * allergens, rejects stale clarifications while conservatively retaining any newly recognized
     * allergens, guards against concurrent updates via expectedVersion / expectedAllergyRevision,
     * and always bumps cart version when safety state changes so a fresh preview is required.
     */
    async resolveAllergyUncertainty(
      userId: string,
      k: {
        avoid_allergens: string[];
        diet_restrictions?: Diet[];
        expectedVersion?: number;
        /** Authoritative allergy_revision observed by the clarifying conversation; null means no unresolved revision was observed. */
        expectedAllergyRevision?: number | null;
      },
    ) {
      return tx(pool, async (c) => {
        await lockCart(c, userId);
        const cart = (
          await c.query("select version,avoid_allergens,diet_restrictions,allergy_unresolved,allergy_revision from carts where user_id=$1", [userId])
        ).rows[0] as { version: number; avoid_allergens: string[]; diet_restrictions: Diet[]; allergy_unresolved: boolean; allergy_revision: number };
        if (k.expectedVersion !== undefined && cart.version !== k.expectedVersion) {
          throw new AppError("CONCURRENT_MODIFICATION", "Cart restrictions changed concurrently. Please clarify again.", 409);
        }

        const existingAvoid = normalizeAllergens(cart.avoid_allergens ?? []);
        const existingDiets = normalizeDietRestrictions(cart.diet_restrictions ?? []);
        const incoming = normalizeAllergens(k.avoid_allergens);
        const mergedAvoid = [...new Set([...existingAvoid, ...incoming])].sort();
        const mergedDiets = normalizeDietRestrictions([...existingDiets, ...(k.diet_restrictions ?? [])]);
        const avoidChanged = mergedAvoid.length !== existingAvoid.length || mergedAvoid.some((v, i) => v !== existingAvoid[i]);
        const dietsChanged = mergedDiets.length !== existingDiets.length || mergedDiets.some((v, i) => v !== existingDiets[i]);

        const isStaleRevision =
          Boolean(cart.allergy_unresolved) &&
          k.expectedAllergyRevision !== undefined &&
          (k.expectedAllergyRevision === null || cart.allergy_revision !== k.expectedAllergyRevision);

        if (isStaleRevision) {
          // Stale clarification: NEVER clear unresolved uncertainty, but conservatively retain
          // any newly recognized allergens/diets and invalidate older confirmations.
          const changed = avoidChanged || dietsChanged;
          if (changed) {
            await c.query(
              "update carts set avoid_allergens=$2, diet_restrictions=$3, allergy_revision=allergy_revision+$4, version=version+1 where user_id=$1",
              [userId, mergedAvoid, mergedDiets, avoidChanged ? 1 : 0],
            );
          }
          const s = await evaluate(c, userId);
          return {
            resolved: false,
            stale: true,
            changed,
            cart_version: s.cart.version,
            allergy_revision: s.cart.allergy_revision,
            avoid_allergens: s.cart.avoid_allergens,
            diet_restrictions: s.cart.diet_restrictions ?? [],
            allergy_unresolved: Boolean(s.cart.allergy_unresolved),
            untracked_allergens: s.untrackedCartAllergens,
            blocked_reasons: s.blocked,
          };
        }

        const hasUntracked = mergedAvoid.some((a) => !LABELLED_ALLERGENS.includes(a));
        const canResolve = incoming.length > 0 && !hasUntracked;
        const nextUnresolved = canResolve ? false : Boolean(cart.allergy_unresolved);
        const unresolvedChanged = nextUnresolved !== Boolean(cart.allergy_unresolved);
        const changed = unresolvedChanged || avoidChanged || dietsChanged;
        const allergyRevBump = unresolvedChanged || avoidChanged ? 1 : 0;

        if (changed) {
          await c.query(
            "update carts set avoid_allergens=$2, diet_restrictions=$3, allergy_unresolved=$4, allergy_revision=allergy_revision+$5, version=version+1 where user_id=$1",
            [userId, mergedAvoid, mergedDiets, nextUnresolved, allergyRevBump],
          );
        }
        const s = await evaluate(c, userId);
        return {
          resolved: canResolve && !nextUnresolved,
          stale: false,
          changed,
          cart_version: s.cart.version,
          allergy_revision: s.cart.allergy_revision,
          avoid_allergens: s.cart.avoid_allergens,
          diet_restrictions: s.cart.diet_restrictions ?? [],
          allergy_unresolved: Boolean(s.cart.allergy_unresolved),
          untracked_allergens: s.untrackedCartAllergens,
          blocked_reasons: s.blocked,
        };
      });
    },
    async viewCart(userId: string) { return view(await evaluate(pool, userId)); },
    async clearCart(userId: string) {
      return tx(pool, async (c) => { await lockCart(c, userId); await emptyCart(c, userId); return view(await evaluate(c, userId)); });
    },
    async addToCart(userId: string, a: { dish_id: string; quantity?: number; mode?: "add" | "set" } & Constraints) {
      const qty = a.quantity ?? 1, mode = a.mode ?? "add";
      if (mode === "add" && qty < 1) throw new AppError("VALIDATION_ERROR", "quantity must be at least 1 when adding", 400);
      return tx(pool, async (c) => {
        await lockCart(c, userId);
        const dish = await getDish(c, a.dish_id);
        const cart = (await c.query("select restaurant_id from carts where user_id=$1", [userId])).rows[0];
        const existing = (await c.query("select dish_id,quantity from cart_items where user_id=$1", [userId])).rows;
        const have: number = existing.find((i) => i.dish_id === dish.id)?.quantity ?? 0;
        const next = mode === "set" ? qty : have + qty;
        if (next > 50) throw new AppError("QUANTITY_LIMIT", "At most 50 of one dish per order");
        if (next === 0) { // removal is always allowed, even if the dish is now blocked; preserve active hard restrictions during substitutions
          if (!have) throw new AppError("NOT_IN_CART", `${dish.name} is not in the cart`, 404);
          await c.query("delete from cart_items where user_id=$1 and dish_id=$2", [userId, dish.id]);
          if (existing.length === 1) await c.query("update carts set restaurant_id=null, version=version+1 where user_id=$1", [userId]);
          else await c.query("update carts set version=version+1 where user_id=$1", [userId]);
          return view(await evaluate(c, userId));
        }
        if (existing.length && cart.restaurant_id !== dish.restaurant_id) {
          const cur = await getRestaurant(c, cart.restaurant_id), other = await getRestaurant(c, dish.restaurant_id);
          throw new AppError("CART_RESTAURANT_CONFLICT", `The cart has items from ${cur.name}. Empty it before ordering from ${other.name}.`, 409, { current_restaurant_id: cur.id, requested_restaurant_id: other.id });
        }
        await applyConstraints(c, userId, a);
        await c.query("insert into cart_items values ($1,$2,$3) on conflict (user_id,dish_id) do update set quantity=excluded.quantity", [userId, dish.id, next]);
        await c.query("update carts set restaurant_id=$2, version=version+1 where user_id=$1", [userId, dish.restaurant_id]);
        const s = await evaluate(c, userId);
        assertOrderable(s); // throws and rolls back if any rule blocks this cart
        return view(s);
      });
    },
    async preview(userId: string, k: Constraints = {}) {
      const res = await tx(pool, async (c) => {
        await lockCart(c, userId);
        await applyConstraints(c, userId, k);
        const s = await evaluate(c, userId);
        // Keep the newly stated constraint even when the preview is refused.
        if (!s.items.length || s.blocked.length) return { s };
        const now = clock.now(), id = `conf_${randomBytes(18).toString("base64url")}`, expires = new Date(now.getTime() + CONFIRM_MINUTES * 60_000);
        const hash = cartHash({ restaurantId: s.restaurant!.id, items: s.items, address: s.dest });
        await c.query("insert into confirmations(id,user_id,cart_version,cart_hash,total,created_at,expires_at) values ($1,$2,$3,$4,$5,$6,$7)", [id, userId, s.cart.version, hash, s.total, now, expires]);
        return { s, id, expires };
      });
      assertOrderable(res.s);
      const v = view(res.s);
      return {
        confirmation_id: res.id!, expires_at: res.expires!.toISOString(), ...v,
        summary: `${v.items.map((i) => `${i.quantity} x ${i.name} (${rupees(i.line_total)})`).join(", ")} from ${v.restaurant!.name}. Total ${rupees(v.total)}. Deliver to ${v.delivery_to.label}. About ${v.eta!.minutes} minutes.`,
      };
    },
    async place(userId: string, a: { confirmation_id: string; big_order_ack?: boolean }) {
      const committed = await tx(pool, async (c) => {
        await assertConversationAuthority(c, userId, "place_order");
        await lockCart(c, userId);
        const k = (await c.query("select * from confirmations where id=$1 and user_id=$2 for update", [a.confirmation_id, userId])).rows[0];
        if (!k) throw new AppError("CONFIRMATION_INVALID", "Unknown confirmation_id. Preview the order first.");
        // Guard MCP / legacy place_order against coupon-bound and group-order confirmations
        const hasCoupon = (await c.query("select 1 from confirmation_coupons where confirmation_id=$1", [k.id])).rowCount;
        if (hasCoupon) {
          throw new AppError(
            "CHECKOUT_CHANNEL_MISMATCH",
            "This confirmation includes a reward coupon and must be placed through /api/checkout/place.",
            409,
          );
        }
        const isGroupConf = (await c.query("select 1 from group_order_confirmations where confirmation_id=$1", [k.id])).rowCount;
        if (isGroupConf) {
          throw new AppError(
            "CHECKOUT_CHANNEL_MISMATCH",
            "This confirmation belongs to a group order and must be placed through /api/groups/:id/confirm.",
            409,
          );
        }
        if (k.consumed_at) throw new AppError("CONFIRMATION_USED", "This confirmation was already used");
        if (k.expires_at <= clock.now()) throw new AppError("CONFIRMATION_EXPIRED", "This confirmation has expired. Preview the order again.");
        const s = await evaluate(c, userId);
        if (!s.items.length || k.cart_version !== s.cart.version || k.total !== s.total || k.cart_hash !== cartHash({ restaurantId: s.restaurant!.id, items: s.items, address: s.dest }))
          throw new AppError("CONFIRMATION_CART_MISMATCH", "The cart, price or address changed after the preview. Preview the order again.");
        assertOrderable(s);
        if (s.total > BIG_ORDER_LIMIT && a.big_order_ack !== true)
          throw new AppError("BIG_ORDER_ACK_REQUIRED", `Total ${rupees(s.total)} is above ${rupees(BIG_ORDER_LIMIT)}. Ask the user for a separate explicit acknowledgement.`, 409, { total: s.total, limit: BIG_ORDER_LIMIT });
        const now = clock.now();
        await c.query("update confirmations set consumed_at=$2 where id=$1", [k.id, now]);
        const o = (await c.query("insert into orders(user_id,restaurant_id,confirmation_id,total,address,prep_minutes,travel_minutes,status,placed_at) values ($1,$2,$3,$4,$5,$6,$7,'placed',$8) returning *", [userId, s.restaurant!.id, k.id, s.total, JSON.stringify(s.dest), s.prep, s.travel, now])).rows[0];
        for (const i of s.items) await c.query("insert into order_items values ($1,$2,$3,$4,$5)", [o.id, i.dish_id, i.name, i.unit_price, i.quantity]);
        await c.query("insert into order_status_history values ($1,'placed',$2)", [o.id, now]);
        await emptyCart(c, userId);
        return orderView(c, o);
      });
      // Capture a detached, deeply frozen server-only commit receipt strictly AFTER PostgreSQL COMMIT
      // and BEFORE returning the normal mutable DTO to callers/adapters (T11, S14, same-ID nested mutation).
      const auth = getTurnAuthority();
      if (auth && auth.userId === userId && auth.operation === "place_order") {
        auth.committedPlaceReceipt = Object.freeze({
          userId,
          confirmationId: a.confirmation_id,
          orderId: String(committed.order_id),
          snapshot: deepFreezeClone(committed),
        });
      }
      return committed;
    },
    /** REST-only checkout preview with optional Genie Rewards coupon binding (does NOT alter MCP preview_order). */
    async checkoutPreview(userId: string, a: Constraints & { coupon_id?: string | null } = {}) {
      const res = await tx(pool, async (c) => {
        await lockCart(c, userId);
        await applyConstraints(c, userId, a);
        const s = await evaluate(c, userId);
        if (!s.items.length || s.blocked.length) return { s };

        const now = clock.now();
        let coupon: { id: string; code: string; discount_inr: number; min_order_inr: number; expires_at: string } | null = null;
        let discountInr = 0;

        if (a.coupon_id) {
          const row = (
            await c.query("select * from reward_coupons where id=$1 and user_id=$2 for update", [a.coupon_id, userId])
          ).rows[0];
          if (!row) throw new AppError("COUPON_NOT_FOUND", "Coupon not found for this account.", 404);
          const exp = row.expires_at instanceof Date ? row.expires_at : new Date(row.expires_at);
          if (row.status === "active" && exp <= now) {
            await c.query("update reward_coupons set status='expired' where id=$1", [row.id]);
            throw new AppError("COUPON_EXPIRED", "This coupon has expired.", 409);
          }
          if (row.status !== "active") {
            throw new AppError("COUPON_NOT_ACTIVE", `This coupon is ${row.status} and cannot be used.`, 409);
          }
          if (s.total < Number(row.min_order_inr)) {
            throw new AppError(
              "COUPON_MIN_ORDER_NOT_MET",
              `Order subtotal ${rupees(s.total)} is below the ${rupees(Number(row.min_order_inr))} minimum for coupon ${row.code}.`,
              409,
            );
          }
          discountInr = Math.min(Number(row.discount_inr), Math.max(0, s.total - 1));
          coupon = {
            id: row.id as string,
            code: row.code as string,
            discount_inr: discountInr,
            min_order_inr: Number(row.min_order_inr),
            expires_at: exp.toISOString(),
          };
        }

        const finalTotal = s.total - discountInr;
        const id = `conf_${randomBytes(18).toString("base64url")}`;
        const expires = new Date(now.getTime() + CONFIRM_MINUTES * 60_000);
        const hash = cartHash({ restaurantId: s.restaurant!.id, items: s.items, address: s.dest });

        // confirmations.total stays bound to pre-discount subtotal so cart price checks stay airtight.
        await c.query(
          "insert into confirmations(id,user_id,cart_version,cart_hash,total,created_at,expires_at) values ($1,$2,$3,$4,$5,$6,$7)",
          [id, userId, s.cart.version, hash, s.total, now, expires],
        );

        if (coupon && discountInr > 0) {
          await c.query(
            `insert into confirmation_coupons(confirmation_id,user_id,coupon_id,coupon_code,subtotal,discount_inr,final_total)
             values ($1,$2,$3,$4,$5,$6,$7)`,
            [id, userId, coupon.id, coupon.code, s.total, discountInr, finalTotal],
          );
        }

        return { s, id, expires, coupon, discountInr, finalTotal };
      });

      assertOrderable(res.s);
      const v = view(res.s);
      const subtotal = v.total;
      const discountInr = res.discountInr ?? 0;
      const finalTotal = res.finalTotal ?? subtotal;
      return {
        confirmation_id: res.id!,
        expires_at: res.expires!.toISOString(),
        ...v,
        subtotal,
        discount_inr: discountInr,
        final_total: finalTotal,
        coupon: res.coupon ?? null,
        summary: `${v.items.map((i) => `${i.quantity} x ${i.name} (${rupees(i.line_total)})`).join(", ")} from ${v.restaurant!.name}. Subtotal ${rupees(subtotal)}${discountInr > 0 && res.coupon ? `, Coupon ${res.coupon.code} −${rupees(discountInr)}, Final Payable ${rupees(finalTotal)}` : `, Total ${rupees(finalTotal)}`}. Deliver to ${v.delivery_to.label}. About ${v.eta!.minutes} minutes.`,
      };
    },

    /** REST-only atomic order placement honoring coupon bound to confirmation_id without weakening any safety checks. */
    async checkoutPlace(userId: string, a: { confirmation_id: string; big_order_ack?: boolean }) {
      return tx(pool, async (c) => {
        await lockCart(c, userId);
        const k = (
          await c.query("select * from confirmations where id=$1 and user_id=$2 for update", [a.confirmation_id, userId])
        ).rows[0];
        if (!k) throw new AppError("CONFIRMATION_INVALID", "Unknown confirmation_id. Preview the order first.");
        const isGroupConf = (await c.query("select 1 from group_order_confirmations where confirmation_id=$1", [k.id])).rowCount;
        if (isGroupConf) {
          throw new AppError(
            "CHECKOUT_CHANNEL_MISMATCH",
            "This confirmation belongs to a group order and must be placed through /api/groups/:id/confirm.",
            409,
          );
        }
        if (k.consumed_at) throw new AppError("CONFIRMATION_USED", "This confirmation was already used");
        const now = clock.now();
        if (k.expires_at <= now) throw new AppError("CONFIRMATION_EXPIRED", "This confirmation has expired. Preview the order again.");

        const s = await evaluate(c, userId);
        if (
          !s.items.length ||
          k.cart_version !== s.cart.version ||
          k.total !== s.total ||
          k.cart_hash !== cartHash({ restaurantId: s.restaurant!.id, items: s.items, address: s.dest })
        ) {
          throw new AppError("CONFIRMATION_CART_MISMATCH", "The cart, price or address changed after the preview. Preview the order again.");
        }

        // Re-verify ALL hard rules against pre-discount subtotal (coupons can NEVER bypass hard budget limits).
        assertOrderable(s);

        // ₹2,000 large-order acknowledgement ALWAYS checks pre-discount subtotal (coupons can NEVER bypass big_order_ack).
        if (s.total > BIG_ORDER_LIMIT && a.big_order_ack !== true) {
          throw new AppError(
            "BIG_ORDER_ACK_REQUIRED",
            `Order subtotal ${rupees(s.total)} is above ${rupees(BIG_ORDER_LIMIT)}. Ask the user for a separate explicit acknowledgement.`,
            409,
            { total: s.total, limit: BIG_ORDER_LIMIT },
          );
        }

        const cc = (
          await c.query("select * from confirmation_coupons where confirmation_id=$1 and user_id=$2", [k.id, userId])
        ).rows[0];

        let payableTotal = s.total;
        if (cc) {
          const couponRow = (
            await c.query("select * from reward_coupons where id=$1 and user_id=$2 for update", [cc.coupon_id, userId])
          ).rows[0];
          if (!couponRow) throw new AppError("COUPON_NOT_FOUND", "Coupon is no longer available.", 409);
          const exp = couponRow.expires_at instanceof Date ? couponRow.expires_at : new Date(couponRow.expires_at);
          if (couponRow.status !== "active") {
            throw new AppError("COUPON_ALREADY_USED", `Coupon ${couponRow.code} is already ${couponRow.status}. Preview again without it.`, 409);
          }
          if (exp <= now) {
            throw new AppError("COUPON_EXPIRED", `Coupon ${couponRow.code} has expired. Preview again without it.`, 409);
          }
          if (s.total < Number(couponRow.min_order_inr)) {
            throw new AppError("COUPON_MIN_ORDER_NOT_MET", `Order subtotal no longer meets minimum for coupon ${couponRow.code}.`, 409);
          }
          const expectedDiscount = Math.min(Number(couponRow.discount_inr), Math.max(0, s.total - 1));
          if (s.total !== Number(cc.subtotal) || expectedDiscount !== Number(cc.discount_inr) || s.total - expectedDiscount !== Number(cc.final_total)) {
            throw new AppError("CONFIRMATION_CART_MISMATCH", "Discount calculation changed after preview. Preview the order again.", 409);
          }
          payableTotal = Number(cc.final_total);
        }

        await c.query("update confirmations set consumed_at=$2 where id=$1", [k.id, now]);
        const o = (
          await c.query(
            "insert into orders(user_id,restaurant_id,confirmation_id,total,address,prep_minutes,travel_minutes,status,placed_at) values ($1,$2,$3,$4,$5,$6,$7,'placed',$8) returning *",
            [userId, s.restaurant!.id, k.id, payableTotal, JSON.stringify(s.dest), s.prep, s.travel, now],
          )
        ).rows[0];
        for (const i of s.items) {
          await c.query("insert into order_items values ($1,$2,$3,$4,$5)", [o.id, i.dish_id, i.name, i.unit_price, i.quantity]);
        }
        await c.query("insert into order_status_history values ($1,'placed',$2)", [o.id, now]);

        if (cc) {
          await c.query(
            `insert into order_discounts(order_id,coupon_id,coupon_code,subtotal,discount_inr,final_total)
             values ($1,$2,$3,$4,$5,$6)`,
            [o.id, cc.coupon_id, cc.coupon_code, cc.subtotal, cc.discount_inr, cc.final_total],
          );
          await c.query(
            "update reward_coupons set status='used', used_order_id=$2, used_at=$3 where id=$1 and user_id=$4",
            [cc.coupon_id, o.id, now, userId],
          );
        }

        await emptyCart(c, userId);
        return orderView(c, o);
      });
    },

    async track(userId: string, orderId?: string, opts?: { readOnly?: boolean }) {
      if (opts?.readOnly) {
        const now = clock.now();
        return txReadOnly(async (c) => {
          const o = orderId
            ? (await c.query("select * from orders where id=$1 and user_id=$2", [orderId, userId])).rows[0]
            : (await c.query("select * from orders where user_id=$1 order by placed_at desc limit 1", [userId])).rows[0];
          if (!o) throw orderId ? notFound("Order") : new AppError("NO_ORDERS", "There are no orders yet", 404);
          return projectOrderView(c, o, now);
        });
      }
      return tx(pool, async (c) => {
        await assertConversationAuthority(c, userId, "track_order");
        const id = orderId ?? (await c.query("select id from orders where user_id=$1 order by placed_at desc limit 1", [userId])).rows[0]?.id;
        if (!id) throw new AppError("NO_ORDERS", "There are no orders yet", 404);
        return orderView(c, await advance(c, userId, id));
      });
    },
    /**
     * Exact-match genuinely non-writing lookup for post-fault placement reconciliation.
     * Runs inside a PostgreSQL REPEATABLE READ READ ONLY transaction without FOR UPDATE or lifecycle writes,
     * projecting effective simulated state from one snapshot and one clock sample, never exposing confirmation_id.
     */
    async findByConfirmation(userId: string, confirmationId: string) {
      const now = clock.now();
      return txReadOnly(async (c) => {
        const o = (
          await c.query("select * from orders where user_id=$1 and confirmation_id=$2", [userId, confirmationId])
        ).rows[0];
        if (!o) return null;
        return projectOrderView(c, o, now);
      });
    },
    /**
     * Non-writing read-only snapshot of recent owned orders for internal target disambiguation.
     * Uses one consistent REPEATABLE READ READ ONLY snapshot and one clock sample; never locks or mutates state.
     */
    async listSnapshots(userId: string, limit = 20) {
      const now = clock.now();
      return txReadOnly(async (c) => {
        const rows = (
          await c.query("select * from orders where user_id=$1 order by placed_at desc limit $2", [userId, limit])
        ).rows;
        const out = [];
        for (const o of rows) out.push(await projectOrderView(c, o, now));
        return out;
      });
    },
    // Read only the fields needed for selection. A stored open status can
    // already be delivered in simulated time. Don't hide an older active
    // order behind a more recent delivery or cancellation.
    async statusTargets(userId: string) {
      const now = clock.now();
      const { rows } = await pool.query<{
        id: string; status: OrderStatus; placed_at: Date; prep_minutes: number; travel_minutes: number;
      }>(
        `select id, status, placed_at, prep_minutes, travel_minutes from orders
         where user_id=$1 and (status not in ('delivered','cancelled') or id in (
           select id from orders where user_id=$1 order by placed_at desc, id desc limit 2
         )) order by placed_at desc, id desc`, [userId],
      );
      const active = rows.filter(o => {
        const { status } = projectOrderState(o, [], now);
        return status !== "delivered" && status !== "cancelled";
      });
      return { recent: rows.slice(0, 2).map(o => o.id), active: active.map(o => o.id) };
    },
    async list(userId: string) {
      return tx(pool, async (c) => {
        const out = [];
        for (const { id } of (await c.query("select id from orders where user_id=$1 order by placed_at desc limit 20", [userId])).rows) out.push(await orderView(c, await advance(c, userId, id)));
        return out;
      });
    },
    async cancel(userId: string, orderId: string) {
      const cancelled = await tx(pool, async (c) => {
        await assertConversationAuthority(c, userId, "cancel_order");
        const o = await advance(c, userId, orderId);
        if (o.status !== "placed" && o.status !== "confirmed") throw new AppError("ORDER_NOT_CANCELLABLE", `This order is ${o.status.replaceAll("_", " ")} and can no longer be cancelled`, 409, { status: o.status });
        const now = clock.now();
        await c.query("update orders set status='cancelled' where id=$1", [o.id]);
        await c.query("insert into order_status_history values ($1,'cancelled',$2)", [o.id, now]);

        // Transactional coupon restoration: only when cancellation is permitted and coupon belongs to user & is unexpired.
        const disc = (
          await c.query("select * from order_discounts where order_id=$1 and restored_at is null for update", [o.id])
        ).rows[0];
        if (disc) {
          const couponRow = (
            await c.query("select * from reward_coupons where id=$1 and user_id=$2 for update", [disc.coupon_id, userId])
          ).rows[0];
          if (couponRow && couponRow.used_order_id === o.id) {
            const exp = couponRow.expires_at instanceof Date ? couponRow.expires_at : new Date(couponRow.expires_at);
            if (exp > now) {
              await c.query(
                "update reward_coupons set status='active', used_order_id=null, used_at=null where id=$1 and user_id=$2",
                [couponRow.id, userId],
              );
            } else {
              await c.query(
                "update reward_coupons set status='expired', used_order_id=null where id=$1 and user_id=$2",
                [couponRow.id, userId],
              );
            }
            await c.query("update order_discounts set restored_at=$2 where order_id=$1", [o.id, now]);
          }
        }

        return orderView(c, { ...o, status: "cancelled" });
      });
      // Capture a detached, deeply frozen server-only cancellation receipt strictly AFTER PostgreSQL COMMIT.
      const auth = getTurnAuthority();
      if (auth && auth.userId === userId && auth.operation === "cancel_order") {
        auth.committedCancelReceipt = Object.freeze({
          userId,
          orderId: String(cancelled.order_id),
          snapshot: deepFreezeClone(cancelled),
        });
      }
      return cancelled;
    },
  };
}
