// Group Ordering via shareable invite links.
// Server-enforced state machine: OPEN -> LOCKED -> PREVIEWED -> PLACED (plus CANCELLED, EXPIRED).
// Enforces per-participant dietary, allergen, personal budget, optional group budget, and restaurant rules.
// Reuses the existing confirmations + orders + order_items + order_status_history tables without touching personal carts.
import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import type { Clock } from "../clock.ts";
import type { Config } from "../config.ts";
import { tx, type Db } from "../db.ts";
import { AppError, notFound } from "../errors.ts";
import { getProfile } from "./auth.ts";
import { getDish, getRestaurant } from "./catalog.ts";
import type { orderService } from "./orders.ts";
import {
  BIG_ORDER_LIMIT,
  checkDish,
  checkRestaurant,
  destination,
  travelMinutes,
  type Dish,
  type Issue,
  type Profile,
  type Restaurant,
} from "./rules.ts";

export type GroupStatus = "OPEN" | "LOCKED" | "PREVIEWED" | "PLACED" | "CANCELLED" | "EXPIRED";
export type GroupRole = "HOST" | "MEMBER";

const CONFIRM_MINUTES = 5;
const DEFAULT_GROUP_TTL_MINUTES = 120;
const DEFAULT_INVITE_TTL_MINUTES = 60;
const MAX_GROUP_MEMBERS = 20;

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const generateInviteToken = () => `grp_${randomBytes(24).toString("base64url")}`;
const rupees = (n: number) => `₹${n.toLocaleString("en-IN")}`;

export const createGroupSchema = z.strictObject({
  restaurant_id: z.string().trim().min(1).max(40),
  group_budget: z.number().int().positive().max(200_000).nullable().optional(),
  invite_ttl_minutes: z.number().int().min(5).max(240).optional(),
  group_ttl_minutes: z.number().int().min(15).max(480).optional(),
});

export const joinGroupSchema = z.strictObject({
  invite_token: z.string().trim().min(12).max(128),
});

export const addGroupItemSchema = z.strictObject({
  dish_id: z.string().trim().min(1).max(40),
  quantity: z.number().int().min(1).max(50).default(1),
  mode: z.enum(["add", "set"]).default("add"),
});

export const updateGroupItemSchema = z.strictObject({
  quantity: z.number().int().min(0).max(50),
});

export const updateGroupBudgetSchema = z.strictObject({
  group_budget: z.number().int().positive().max(200_000).nullable(),
});

export const confirmGroupSchema = z.strictObject({
  confirmation_id: z.string().trim().min(8).max(120),
  big_order_ack: z.boolean().optional(),
});

export function groupItemsHash(input: {
  groupId: string;
  restaurantId: string;
  revision: number;
  items: { member_user_id: string; dish_id: string; quantity: number; unit_price: number }[];
  address: { label: string; lat: number; lng: number };
}): string {
  const canonical = [...input.items]
    .sort((a, b) =>
      a.member_user_id !== b.member_user_id
        ? a.member_user_id < b.member_user_id
          ? -1
          : 1
        : a.dish_id < b.dish_id
          ? -1
          : 1,
    )
    .map((i) => [i.member_user_id, i.dish_id, i.quantity, i.unit_price]);
  return createHash("sha256")
    .update(JSON.stringify([input.groupId, input.restaurantId, input.revision, canonical, input.address.label, input.address.lat, input.address.lng]))
    .digest("hex");
}

function safeDisplayLabel(email: string | null | undefined, role: GroupRole, memberIndex: number): string {
  if (email && email.includes("@")) {
    const local = email.split("@")[0].replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 24);
    if (local) return role === "HOST" ? `${local} (Host)` : local;
  }
  return role === "HOST" ? "Host" : `Friend ${memberIndex}`;
}

function shareUrl(webOrigin: string, inviteToken: string): string {
  return `${webOrigin.replace(/\/+$/, "")}/group/${inviteToken}`;
}

export function groupOrderService(
  pool: pg.Pool,
  clock: Clock,
  cfg: Pick<Config, "HOURS_MODE" | "SIM_SPEED" | "WEB_ORIGIN" | "GROUP_ORDERS_ENABLED">,
  orders: ReturnType<typeof orderService>,
) {
  function assertEnabled() {
    if (!cfg.GROUP_ORDERS_ENABLED) {
      throw new AppError("FEATURE_DISABLED", "Group ordering is currently disabled by server configuration.", 503);
    }
  }

  async function lockGroup(c: pg.PoolClient, groupId: string) {
    const row = (await c.query("select * from group_orders where id=$1 for update", [groupId])).rows[0];
    if (!row) throw notFound("Group order");
    return expireIfNeeded(c, row);
  }

  async function expireIfNeeded(db: Db, row: any) {
    const now = clock.now();
    const exp = row.expires_at instanceof Date ? row.expires_at : new Date(row.expires_at);
    if (["OPEN", "LOCKED", "PREVIEWED"].includes(row.status) && exp <= now) {
      const updated = (
        await db.query("update group_orders set status='EXPIRED', updated_at=$2 where id=$1 returning *", [row.id, now])
      ).rows[0];
      return updated ?? { ...row, status: "EXPIRED" };
    }
    return row;
  }

  async function requireMembership(db: Db, groupId: string, userId: string, requireHost = false) {
    const member = (
      await db.query(
        "select * from group_order_members where group_order_id=$1 and user_id=$2 and status='ACTIVE'",
        [groupId, userId],
      )
    ).rows[0];
    if (!member) {
      // Do not leak existence of arbitrary group IDs to unauthorized users
      throw notFound("Group order");
    }
    if (requireHost && member.role !== "HOST") {
      throw new AppError("FORBIDDEN", "Only the group host can perform this action.", 403);
    }
    return member;
  }

  async function evaluateGroup(db: Db, groupRow: any, viewerUserId: string) {
    const now = clock.now();
    const restaurant: Restaurant = await getRestaurant(db, groupRow.restaurant_id);
    const hostProfile: Profile = await getProfile(db, groupRow.host_user_id);
    const hostDest = destination(hostProfile);
    const restCheck = checkRestaurant(hostProfile, restaurant, now, cfg.HOURS_MODE);

    const memberRows = (
      await db.query(
        `select m.id, m.user_id, m.role, m.status, m.display_label, m.joined_at
         from group_order_members m
         where m.group_order_id=$1 and m.status='ACTIVE'
         order by case when m.role='HOST' then 0 else 1 end, m.joined_at asc`,
        [groupRow.id],
      )
    ).rows;

    const itemRows = (
      await db.query(
        `select i.id as item_id, i.member_user_id, i.dish_id, i.quantity, i.created_at, i.updated_at,
                d.restaurant_id, d.name, d.veg_type, d.jain_friendly, d.spice_level, d.allergens,
                d.price, d.prep_minutes, d.rating, d.is_available
         from group_order_items i
         join dishes d on d.id=i.dish_id
         where i.group_order_id=$1
         order by i.created_at asc, d.id asc`,
        [groupRow.id],
      )
    ).rows;

    const profileByUser = new Map<string, Profile>();
    for (const m of memberRows) {
      profileByUser.set(m.user_id, await getProfile(db, m.user_id));
    }

    const blocked: Issue[] = [...restCheck.blocked];
    const warnings: Issue[] = [...restCheck.warnings];
    const viewerPersonalBlocked: Issue[] = [];
    let combinedTotal = 0;
    let totalItemCount = 0;
    let maxPrep = 0;

    const flatItems: {
      item_id: string;
      member_user_id: string;
      dish_id: string;
      name: string;
      quantity: number;
      unit_price: number;
      line_total: number;
      veg_type: Dish["veg_type"];
      allergens: string[] | null;
    }[] = [];

    const participants = memberRows.map((m) => {
      const p = profileByUser.get(m.user_id)!;
      const isSelf = m.user_id === viewerUserId;
      const memberItems = itemRows.filter((i) => i.member_user_id === m.user_id);
      let subtotal = 0;
      const memberIssues: Issue[] = [];
      const memberRestCheck = checkRestaurant(p, restaurant, now, cfg.HOURS_MODE);
      // City mismatch for a member is only checked if they have items; delivery goes to host destination
      const items = memberItems.map((row) => {
        const dish: Dish = {
          id: row.dish_id,
          restaurant_id: row.restaurant_id,
          name: row.name,
          veg_type: row.veg_type,
          jain_friendly: row.jain_friendly,
          spice_level: row.spice_level,
          allergens: row.allergens,
          price: row.price,
          prep_minutes: row.prep_minutes,
          rating: row.rating,
          is_available: row.is_available,
        };
        const lineTotal = dish.price * row.quantity;
        subtotal += lineTotal;
        combinedTotal += lineTotal;
        totalItemCount += row.quantity;
        if (dish.prep_minutes > maxPrep) maxPrep = dish.prep_minutes;

        const dc = checkDish({ diet: p.diet, allergens: p.allergens }, dish);
        for (const b of dc.blocked) {
          memberIssues.push(b);
          if (isSelf) viewerPersonalBlocked.push(b);
          // Privacy: never leak another member's specific allergy or diet profile to others
          blocked.push(
            isSelf || b.code === "DISH_UNAVAILABLE"
              ? b
              : {
                  code: "MEMBER_ITEM_RESTRICTED",
                  message: `${m.display_label} has an item (${dish.name}) that no longer meets their personal preferences and must be updated before checkout.`,
                },
          );
        }
        for (const w of dc.warnings) {
          if (isSelf) warnings.push(w);
        }
        flatItems.push({
          item_id: row.item_id,
          member_user_id: m.user_id,
          dish_id: dish.id,
          name: dish.name,
          quantity: row.quantity,
          unit_price: dish.price,
          line_total: lineTotal,
          veg_type: dish.veg_type,
          allergens: dish.allergens,
        });
        return {
          item_id: row.item_id as string,
          dish_id: dish.id,
          name: dish.name,
          quantity: row.quantity as number,
          unit_price: dish.price,
          line_total: lineTotal,
          veg_type: dish.veg_type,
          is_available: dish.is_available,
        };
      });

      if (memberItems.length > 0 && p.budget !== null && subtotal > p.budget) {
        const selfIssue: Issue = {
          code: "PERSONAL_BUDGET_EXCEEDED",
          message: `Your group contribution (${rupees(subtotal)}) exceeds your personal budget of ${rupees(p.budget)}.`,
        };
        memberIssues.push(selfIssue);
        if (isSelf) viewerPersonalBlocked.push(selfIssue);
        blocked.push(
          isSelf
            ? selfIssue
            : {
                code: "MEMBER_BUDGET_EXCEEDED",
                message: `${m.display_label}'s items exceed their personal limit and must be adjusted before checkout.`,
              },
        );
      }

      if (memberItems.length > 0 && memberRestCheck.blocked.some((b) => b.code === "OUT_OF_DELIVERY_AREA") && !isSelf) {
        // Delivery is to host's city; restaurant check against host already enforces city delivery area.
      }

      return {
        user_id: m.user_id as string,
        display_label: m.display_label as string,
        role: m.role as GroupRole,
        is_self: isSelf,
        joined_at: (m.joined_at instanceof Date ? m.joined_at : new Date(m.joined_at)).toISOString(),
        item_count: items.reduce((acc, i) => acc + i.quantity, 0),
        subtotal,
        // Privacy: expose exact personal budget ONLY to the authenticated member themselves
        ...(isSelf ? { personal_budget: p.budget } : {}),
        has_blocked_items: memberIssues.length > 0,
        ...(isSelf ? { personal_blocked_reasons: memberIssues } : {}),
        items,
      };
    });

    if (groupRow.group_budget !== null && combinedTotal > Number(groupRow.group_budget)) {
      blocked.push({
        code: "GROUP_BUDGET_EXCEEDED",
        message: `Combined group total ${rupees(combinedTotal)} exceeds the group budget of ${rupees(Number(groupRow.group_budget))}.`,
      });
    }

    const travel = travelMinutes(restaurant, hostDest);
    const eta =
      totalItemCount > 0
        ? { minutes: maxPrep + travel, prep_minutes: maxPrep, travel_minutes: travel, approximate: hostDest.approximate }
        : null;

    let orderSummary: any = null;
    if (groupRow.order_id) {
      try {
        orderSummary = await orders.track(groupRow.host_user_id, groupRow.order_id);
      } catch {
        orderSummary = null;
      }
    }

    const viewerMember = memberRows.find((m) => m.user_id === viewerUserId);
    const inviteExp = groupRow.invite_expires_at instanceof Date ? groupRow.invite_expires_at : new Date(groupRow.invite_expires_at);
    const groupExp = groupRow.expires_at instanceof Date ? groupRow.expires_at : new Date(groupRow.expires_at);

    return {
      group_id: groupRow.id as string,
      status: groupRow.status as GroupStatus,
      revision: Number(groupRow.revision),
      viewer_role: (viewerMember?.role ?? "MEMBER") as GroupRole,
      is_host: viewerMember?.role === "HOST",
      restaurant: {
        restaurant_id: restaurant.id,
        name: restaurant.name,
        city: restaurant.city,
        cuisine: restaurant.cuisine,
        rating: restaurant.rating,
        open_hours: restaurant.open_hours,
        accepting_orders: restCheck.blocked.length === 0,
      },
      group_budget: groupRow.group_budget !== null ? Number(groupRow.group_budget) : null,
      currency: "INR" as const,
      combined_total: combinedTotal,
      total_item_count: totalItemCount,
      requires_big_order_ack: combinedTotal > BIG_ORDER_LIMIT,
      delivery_to: { label: hostDest.label, approximate: hostDest.approximate },
      eta,
      participants,
      blocked_reasons: blocked,
      warnings,
      invite_expires_at: inviteExp.toISOString(),
      invite_active: groupRow.status === "OPEN" && inviteExp > now,
      expires_at: groupExp.toISOString(),
      locked_at: groupRow.locked_at ? new Date(groupRow.locked_at).toISOString() : null,
      order_id: (groupRow.order_id as string | null) ?? null,
      order: orderSummary,
      // Internal helpers for hashing & checkout
      _internal: { flatItems, hostDest, maxPrep, travel, restaurant, viewerPersonalBlocked },
    };
  }

  function stripInternal<T extends { _internal: unknown }>(obj: T): Omit<T, "_internal"> {
    const { _internal: _, ...rest } = obj;
    return rest;
  }

  return {
    async create(
      hostUserId: string,
      input: z.input<typeof createGroupSchema>,
    ) {
      assertEnabled();
      const parsed = createGroupSchema.parse(input);
      const inviteToken = generateInviteToken();
      const inviteHash = sha256(inviteToken);

      const view = await tx(pool, async (c) => {
        const now = clock.now();
        const hostProfile = await getProfile(c, hostUserId);
        const restaurant = await getRestaurant(c, parsed.restaurant_id);
        const restCheck = checkRestaurant(hostProfile, restaurant, now, cfg.HOURS_MODE);
        if (restCheck.blocked.length) {
          throw new AppError(restCheck.blocked[0].code, restCheck.blocked[0].message, 409, { blocked_reasons: restCheck.blocked });
        }

        const userRow = (await c.query("select email from users where id=$1", [hostUserId])).rows[0];
        const inviteExpires = new Date(now.getTime() + (parsed.invite_ttl_minutes ?? DEFAULT_INVITE_TTL_MINUTES) * 60_000);
        const groupExpires = new Date(now.getTime() + (parsed.group_ttl_minutes ?? DEFAULT_GROUP_TTL_MINUTES) * 60_000);

        const groupRow = (
          await c.query(
            `insert into group_orders(
               host_user_id, restaurant_id, status, group_budget, currency, revision,
               invite_token_hash, invite_expires_at, created_at, updated_at, expires_at
             ) values ($1,$2,'OPEN',$3,'INR',1,$4,$5,$6,$6,$7) returning *`,
            [hostUserId, restaurant.id, parsed.group_budget ?? null, inviteHash, inviteExpires, now, groupExpires],
          )
        ).rows[0];

        await c.query(
          `insert into group_order_members(group_order_id, user_id, role, status, display_label, joined_at)
           values ($1,$2,'HOST','ACTIVE',$3,$4)`,
          [groupRow.id, hostUserId, safeDisplayLabel(userRow?.email, "HOST", 0), now],
        );

        return stripInternal(await evaluateGroup(c, groupRow, hostUserId));
      });

      return {
        ...view,
        invite_token: inviteToken,
        invite_url: shareUrl(cfg.WEB_ORIGIN, inviteToken),
      };
    },

    async listForUser(userId: string) {
      assertEnabled();
      const rows = (
        await pool.query(
          `select g.*, m.role as viewer_role, r.name as restaurant_name, r.cuisine as restaurant_cuisine, r.city as restaurant_city,
                  (select count(*)::int from group_order_members gm where gm.group_order_id=g.id and gm.status='ACTIVE') as member_count,
                  coalesce((select sum(i.quantity * d.price)::int from group_order_items i join dishes d on d.id=i.dish_id where i.group_order_id=g.id), 0) as combined_total
           from group_order_members m
           join group_orders g on g.id=m.group_order_id
           join restaurants r on r.id=g.restaurant_id
           where m.user_id=$1 and m.status='ACTIVE'
           order by g.updated_at desc
           limit 20`,
          [userId],
        )
      ).rows;

      const out = [];
      for (const r of rows) {
        const checked = await expireIfNeeded(pool, r);
        out.push({
          group_id: checked.id as string,
          status: checked.status as GroupStatus,
          viewer_role: r.viewer_role as GroupRole,
          is_host: r.viewer_role === "HOST",
          restaurant: {
            restaurant_id: checked.restaurant_id as string,
            name: r.restaurant_name as string,
            cuisine: r.restaurant_cuisine as string,
            city: r.restaurant_city as string,
          },
          member_count: Number(r.member_count),
          combined_total: Number(r.combined_total),
          group_budget: checked.group_budget !== null ? Number(checked.group_budget) : null,
          order_id: (checked.order_id as string | null) ?? null,
          updated_at: new Date(checked.updated_at).toISOString(),
        });
      }
      return { groups: out };
    },

    async get(userId: string, groupId: string) {
      assertEnabled();
      return tx(pool, async (c) => {
        await requireMembership(c, groupId, userId, false);
        const row = (await c.query("select * from group_orders where id=$1", [groupId])).rows[0];
        if (!row) throw notFound("Group order");
        const checked = await expireIfNeeded(c, row);
        return stripInternal(await evaluateGroup(c, checked, userId));
      });
    },

    async joinByToken(userId: string, inviteToken: string, expectedGroupId?: string) {
      assertEnabled();
      const tokenHash = sha256(inviteToken.trim());
      return tx(pool, async (c) => {
        const row = (await c.query("select * from group_orders where invite_token_hash=$1 for update", [tokenHash])).rows[0];
        if (!row || (expectedGroupId && row.id !== expectedGroupId)) {
          throw new AppError("INVITE_INVALID", "This group invitation link is invalid or has been revoked.", 404);
        }
        const checked = await expireIfNeeded(c, row);
        const now = clock.now();
        const inviteExp = checked.invite_expires_at instanceof Date ? checked.invite_expires_at : new Date(checked.invite_expires_at);
        if (checked.status === "EXPIRED" || inviteExp <= now) {
          throw new AppError("INVITE_EXPIRED", "This group invitation has expired.", 410);
        }
        if (checked.status !== "OPEN") {
          throw new AppError("GROUP_NOT_OPEN", `This group order is ${checked.status.toLowerCase()} and no longer accepting new members.`, 409);
        }

        const existing = (
          await c.query("select * from group_order_members where group_order_id=$1 and user_id=$2", [checked.id, userId])
        ).rows[0];

        if (existing?.status === "REMOVED") {
          throw new AppError("MEMBER_REMOVED", "You were removed from this group order by the host.", 403);
        }

        if (!existing) {
          const activeCount = Number(
            (await c.query("select count(*)::int as cnt from group_order_members where group_order_id=$1 and status='ACTIVE'", [checked.id])).rows[0].cnt,
          );
          if (activeCount >= MAX_GROUP_MEMBERS) {
            throw new AppError("GROUP_FULL", `This group already has the maximum of ${MAX_GROUP_MEMBERS} members.`, 409);
          }
          const userRow = (await c.query("select email from users where id=$1", [userId])).rows[0];
          await c.query(
            `insert into group_order_members(group_order_id, user_id, role, status, display_label, joined_at)
             values ($1,$2,'MEMBER','ACTIVE',$3,$4)`,
            [checked.id, userId, safeDisplayLabel(userRow?.email, "MEMBER", activeCount), now],
          );
          const updated = (
            await c.query("update group_orders set revision=revision+1, updated_at=$2 where id=$1 returning *", [checked.id, now])
          ).rows[0];
          return stripInternal(await evaluateGroup(c, updated, userId));
        }

        if (existing.status === "LEFT") {
          await c.query(
            "update group_order_members set status='ACTIVE', left_at=null, joined_at=$3 where group_order_id=$1 and user_id=$2",
            [checked.id, userId, now],
          );
          const updated = (
            await c.query("update group_orders set revision=revision+1, updated_at=$2 where id=$1 returning *", [checked.id, now])
          ).rows[0];
          return stripInternal(await evaluateGroup(c, updated, userId));
        }

        // Already an active member (idempotent join)
        return stripInternal(await evaluateGroup(c, checked, userId));
      });
    },

    async rotateInvite(hostUserId: string, groupId: string, ttlMinutes = DEFAULT_INVITE_TTL_MINUTES) {
      assertEnabled();
      const newToken = generateInviteToken();
      const newHash = sha256(newToken);
      const res = await tx(pool, async (c) => {
        const g = await lockGroup(c, groupId);
        await requireMembership(c, groupId, hostUserId, true);
        if (g.status !== "OPEN") {
          throw new AppError("GROUP_NOT_OPEN", "Invite links can only be rotated while the group is OPEN.", 409);
        }
        const now = clock.now();
        const inviteExpires = new Date(now.getTime() + ttlMinutes * 60_000);
        await c.query(
          "update group_orders set invite_token_hash=$2, invite_expires_at=$3, updated_at=$4 where id=$1",
          [groupId, newHash, inviteExpires, now],
        );
        return { group_id: groupId, invite_expires_at: inviteExpires.toISOString() };
      });
      return {
        ...res,
        invite_token: newToken,
        invite_url: shareUrl(cfg.WEB_ORIGIN, newToken),
      };
    },

    async updateBudget(hostUserId: string, groupId: string, groupBudget: number | null) {
      assertEnabled();
      return tx(pool, async (c) => {
        const g = await lockGroup(c, groupId);
        await requireMembership(c, groupId, hostUserId, true);
        if (g.status !== "OPEN") {
          throw new AppError("GROUP_NOT_OPEN", "Group budget can only be changed while the group is OPEN.", 409);
        }
        const now = clock.now();
        const updated = (
          await c.query("update group_orders set group_budget=$2, revision=revision+1, updated_at=$3 where id=$1 returning *", [groupId, groupBudget, now])
        ).rows[0];
        return stripInternal(await evaluateGroup(c, updated, hostUserId));
      });
    },

    async removeMember(hostUserId: string, groupId: string, targetUserId: string) {
      assertEnabled();
      return tx(pool, async (c) => {
        const g = await lockGroup(c, groupId);
        await requireMembership(c, groupId, hostUserId, true);
        if (g.status !== "OPEN") {
          throw new AppError("GROUP_NOT_OPEN", "Participants can only be removed while the group is OPEN.", 409);
        }
        if (targetUserId === hostUserId) {
          throw new AppError("VALIDATION_ERROR", "The host cannot remove themselves. Cancel the group instead.", 400);
        }
        const now = clock.now();
        const res = await c.query(
          "update group_order_members set status='REMOVED', left_at=$3 where group_order_id=$1 and user_id=$2 and status='ACTIVE'",
          [groupId, targetUserId, now],
        );
        if (!res.rowCount) throw notFound("Member");
        await c.query("delete from group_order_items where group_order_id=$1 and member_user_id=$2", [groupId, targetUserId]);
        const updated = (
          await c.query("update group_orders set revision=revision+1, updated_at=$2 where id=$1 returning *", [groupId, now])
        ).rows[0];
        return stripInternal(await evaluateGroup(c, updated, hostUserId));
      });
    },

    async addItem(userId: string, groupId: string, input: z.input<typeof addGroupItemSchema>) {
      assertEnabled();
      const parsed = addGroupItemSchema.parse(input);
      return tx(pool, async (c) => {
        const g = await lockGroup(c, groupId);
        await requireMembership(c, groupId, userId, false);
        if (g.status !== "OPEN") {
          throw new AppError("GROUP_LOCKED", `Cannot modify items because this group order is ${g.status.toLowerCase()}.`, 409);
        }
        const now = clock.now();
        const dish = await getDish(c, parsed.dish_id);
        if (dish.restaurant_id !== g.restaurant_id) {
          throw new AppError("GROUP_RESTAURANT_MISMATCH", "All dishes in a group order must come from the selected restaurant.", 409);
        }

        const restaurant = await getRestaurant(c, g.restaurant_id);
        const hostProfile = await getProfile(c, g.host_user_id);
        const memberProfile = await getProfile(c, userId);

        // Enforce restaurant open/hours (using host delivery city)
        const restCheck = checkRestaurant(hostProfile, restaurant, now, cfg.HOURS_MODE);
        if (restCheck.blocked.length) {
          throw new AppError(restCheck.blocked[0].code, restCheck.blocked[0].message, 409, { blocked_reasons: restCheck.blocked });
        }

        // Enforce THIS member's own hard dietary restrictions, allergens, and dish availability
        const dishCheck = checkDish({ diet: memberProfile.diet, allergens: memberProfile.allergens }, dish);
        if (dishCheck.blocked.length) {
          throw new AppError(dishCheck.blocked[0].code, dishCheck.blocked[0].message, 409, { blocked_reasons: dishCheck.blocked });
        }

        const existingRow = (
          await c.query("select id, quantity from group_order_items where group_order_id=$1 and member_user_id=$2 and dish_id=$3", [groupId, userId, dish.id])
        ).rows[0];
        const prevQty = existingRow ? Number(existingRow.quantity) : 0;
        const nextQty = parsed.mode === "set" ? parsed.quantity : prevQty + parsed.quantity;
        if (nextQty > 50) throw new AppError("QUANTITY_LIMIT", "At most 50 of one dish per participant.", 400);

        // Enforce member's personal budget & optional group budget atomically before commit
        const otherMemberSubtotal = Number(
          (
            await c.query(
              `select coalesce(sum(i.quantity * d.price), 0)::int as subtotal
               from group_order_items i join dishes d on d.id=i.dish_id
               where i.group_order_id=$1 and i.member_user_id=$2 and i.dish_id<>$3`,
              [groupId, userId, dish.id],
            )
          ).rows[0].subtotal,
        );
        const nextMemberSubtotal = otherMemberSubtotal + dish.price * nextQty;
        if (memberProfile.budget !== null && nextMemberSubtotal > memberProfile.budget) {
          throw new AppError(
            "PERSONAL_BUDGET_EXCEEDED",
            `Adding ${dish.name} brings your contribution to ${rupees(nextMemberSubtotal)}, exceeding your personal budget of ${rupees(memberProfile.budget)}.`,
            409,
          );
        }

        const otherGroupTotal = Number(
          (
            await c.query(
              `select coalesce(sum(i.quantity * d.price), 0)::int as total
               from group_order_items i join dishes d on d.id=i.dish_id
               where i.group_order_id=$1 and not (i.member_user_id=$2 and i.dish_id=$3)`,
              [groupId, userId, dish.id],
            )
          ).rows[0].total,
        );
        const nextGroupTotal = otherGroupTotal + dish.price * nextQty;
        if (g.group_budget !== null && nextGroupTotal > Number(g.group_budget)) {
          throw new AppError(
            "GROUP_BUDGET_EXCEEDED",
            `Adding ${dish.name} brings the combined group total to ${rupees(nextGroupTotal)}, exceeding the group budget of ${rupees(Number(g.group_budget))}.`,
            409,
          );
        }

        await c.query(
          `insert into group_order_items(group_order_id, member_user_id, dish_id, quantity, created_at, updated_at)
           values ($1,$2,$3,$4,$5,$5)
           on conflict (group_order_id, member_user_id, dish_id)
           do update set quantity=excluded.quantity, updated_at=excluded.updated_at`,
          [groupId, userId, dish.id, nextQty, now],
        );

        const updated = (
          await c.query("update group_orders set revision=revision+1, updated_at=$2 where id=$1 returning *", [groupId, now])
        ).rows[0];
        return stripInternal(await evaluateGroup(c, updated, userId));
      });
    },

    async updateItem(userId: string, groupId: string, itemId: string, input: z.input<typeof updateGroupItemSchema>) {
      assertEnabled();
      const parsed = updateGroupItemSchema.parse(input);
      return tx(pool, async (c) => {
        const g = await lockGroup(c, groupId);
        await requireMembership(c, groupId, userId, false);
        if (g.status !== "OPEN") {
          throw new AppError("GROUP_LOCKED", `Cannot modify items because this group order is ${g.status.toLowerCase()}.`, 409);
        }
        const item = (
          await c.query("select * from group_order_items where id=$1 and group_order_id=$2", [itemId, groupId])
        ).rows[0];
        if (!item) throw notFound("Group item");
        if (item.member_user_id !== userId) {
          throw new AppError("FORBIDDEN", "You can only edit your own items in the group order.", 403);
        }

        const now = clock.now();
        if (parsed.quantity === 0) {
          await c.query("delete from group_order_items where id=$1", [itemId]);
          const updated = (
            await c.query("update group_orders set revision=revision+1, updated_at=$2 where id=$1 returning *", [groupId, now])
          ).rows[0];
          return stripInternal(await evaluateGroup(c, updated, userId));
        }

        const dish = await getDish(c, item.dish_id);
        const memberProfile = await getProfile(c, userId);
        const dishCheck = checkDish({ diet: memberProfile.diet, allergens: memberProfile.allergens }, dish);
        if (dishCheck.blocked.length) {
          throw new AppError(dishCheck.blocked[0].code, dishCheck.blocked[0].message, 409, { blocked_reasons: dishCheck.blocked });
        }

        const otherMemberSubtotal = Number(
          (
            await c.query(
              `select coalesce(sum(i.quantity * d.price), 0)::int as subtotal
               from group_order_items i join dishes d on d.id=i.dish_id
               where i.group_order_id=$1 and i.member_user_id=$2 and i.id<>$3`,
              [groupId, userId, itemId],
            )
          ).rows[0].subtotal,
        );
        const nextMemberSubtotal = otherMemberSubtotal + dish.price * parsed.quantity;
        if (memberProfile.budget !== null && nextMemberSubtotal > memberProfile.budget) {
          throw new AppError(
            "PERSONAL_BUDGET_EXCEEDED",
            `Updating quantity brings your contribution to ${rupees(nextMemberSubtotal)}, exceeding your personal budget of ${rupees(memberProfile.budget)}.`,
            409,
          );
        }

        const otherGroupTotal = Number(
          (
            await c.query(
              `select coalesce(sum(i.quantity * d.price), 0)::int as total
               from group_order_items i join dishes d on d.id=i.dish_id
               where i.group_order_id=$1 and i.id<>$2`,
              [groupId, itemId],
            )
          ).rows[0].total,
        );
        const nextGroupTotal = otherGroupTotal + dish.price * parsed.quantity;
        if (g.group_budget !== null && nextGroupTotal > Number(g.group_budget)) {
          throw new AppError(
            "GROUP_BUDGET_EXCEEDED",
            `Updating quantity brings the combined total to ${rupees(nextGroupTotal)}, exceeding the group budget of ${rupees(Number(g.group_budget))}.`,
            409,
          );
        }

        await c.query("update group_order_items set quantity=$2, updated_at=$3 where id=$1", [itemId, parsed.quantity, now]);
        const updated = (
          await c.query("update group_orders set revision=revision+1, updated_at=$2 where id=$1 returning *", [groupId, now])
        ).rows[0];
        return stripInternal(await evaluateGroup(c, updated, userId));
      });
    },

    async removeItem(userId: string, groupId: string, itemId: string) {
      return this.updateItem(userId, groupId, itemId, { quantity: 0 });
    },

    async leave(userId: string, groupId: string) {
      assertEnabled();
      return tx(pool, async (c) => {
        const g = await lockGroup(c, groupId);
        const member = await requireMembership(c, groupId, userId, false);
        if (member.role === "HOST") {
          throw new AppError("VALIDATION_ERROR", "The host cannot leave the group. Cancel the group instead.", 400);
        }
        if (g.status !== "OPEN") {
          throw new AppError("GROUP_LOCKED", "You can only leave a group order while it is OPEN.", 409);
        }
        const now = clock.now();
        await c.query("update group_order_members set status='LEFT', left_at=$3 where group_order_id=$1 and user_id=$2", [groupId, userId, now]);
        await c.query("delete from group_order_items where group_order_id=$1 and member_user_id=$2", [groupId, userId]);
        await c.query("update group_orders set revision=revision+1, updated_at=$2 where id=$1", [groupId, now]);
        return { ok: true, group_id: groupId };
      });
    },

    async lock(hostUserId: string, groupId: string) {
      assertEnabled();
      return tx(pool, async (c) => {
        const g = await lockGroup(c, groupId);
        await requireMembership(c, groupId, hostUserId, true);
        if (g.status !== "OPEN") {
          throw new AppError("INVALID_STATE_TRANSITION", `Cannot lock a group order that is ${g.status}.`, 409);
        }
        const now = clock.now();
        const updated = (
          await c.query("update group_orders set status='LOCKED', locked_at=$2, revision=revision+1, updated_at=$2 where id=$1 returning *", [groupId, now])
        ).rows[0];
        return stripInternal(await evaluateGroup(c, updated, hostUserId));
      });
    },

    async unlock(hostUserId: string, groupId: string) {
      assertEnabled();
      return tx(pool, async (c) => {
        const g = await lockGroup(c, groupId);
        await requireMembership(c, groupId, hostUserId, true);
        if (g.status !== "LOCKED" && g.status !== "PREVIEWED") {
          throw new AppError("INVALID_STATE_TRANSITION", `Cannot reopen a group order that is ${g.status}.`, 409);
        }
        const now = clock.now();
        const updated = (
          await c.query("update group_orders set status='OPEN', locked_at=null, revision=revision+1, updated_at=$2 where id=$1 returning *", [groupId, now])
        ).rows[0];
        return stripInternal(await evaluateGroup(c, updated, hostUserId));
      });
    },

    async preview(hostUserId: string, groupId: string) {
      assertEnabled();
      return tx(pool, async (c) => {
        const g = await lockGroup(c, groupId);
        await requireMembership(c, groupId, hostUserId, true);
        if (g.status !== "LOCKED" && g.status !== "PREVIEWED") {
          throw new AppError("GROUP_MUST_BE_LOCKED", "Lock the group order before generating the final preview.", 409);
        }
        const state = await evaluateGroup(c, g, hostUserId);
        if (state.total_item_count === 0) {
          throw new AppError("GROUP_EMPTY", "Add at least one dish to the group order before previewing.", 409);
        }
        if (state.blocked_reasons.length) {
          throw new AppError(state.blocked_reasons[0].code, state.blocked_reasons[0].message, 409, {
            blocked_reasons: state.blocked_reasons,
          });
        }

        const now = clock.now();
        const confirmationId = `conf_${randomBytes(18).toString("base64url")}`;
        const expiresAt = new Date(now.getTime() + CONFIRM_MINUTES * 60_000);
        const hash = groupItemsHash({
          groupId: g.id,
          restaurantId: g.restaurant_id,
          revision: Number(g.revision),
          items: state._internal.flatItems,
          address: state._internal.hostDest,
        });

        await c.query(
          "insert into confirmations(id,user_id,cart_version,cart_hash,total,created_at,expires_at) values ($1,$2,$3,$4,$5,$6,$7)",
          [confirmationId, hostUserId, Number(g.revision), hash, state.combined_total, now, expiresAt],
        );
        await c.query(
          `insert into group_order_confirmations(confirmation_id, group_order_id, host_user_id, group_revision, group_hash, total, created_at)
           values ($1,$2,$3,$4,$5,$6,$7)`,
          [confirmationId, g.id, hostUserId, Number(g.revision), hash, state.combined_total, now],
        );

        const updated = (
          await c.query("update group_orders set status='PREVIEWED', updated_at=$2 where id=$1 returning *", [g.id, now])
        ).rows[0];
        const fresh = stripInternal(await evaluateGroup(c, updated, hostUserId));
        return {
          ...fresh,
          confirmation_id: confirmationId,
          confirmation_expires_at: expiresAt.toISOString(),
          summary: `Group order (${fresh.participants.length} participants, ${fresh.total_item_count} items) from ${fresh.restaurant.name}. Total ${rupees(fresh.combined_total)}. Deliver to ${fresh.delivery_to.label}. About ${fresh.eta!.minutes} minutes.`,
        };
      });
    },

    async confirm(hostUserId: string, groupId: string, input: z.input<typeof confirmGroupSchema>) {
      assertEnabled();
      const parsed = confirmGroupSchema.parse(input);
      await tx(pool, async (c) => {
        const g = await lockGroup(c, groupId);
        await requireMembership(c, groupId, hostUserId, true);
        if (g.status === "PLACED") {
          throw new AppError("GROUP_ALREADY_PLACED", "This group order has already been placed.", 409);
        }
        if (g.status !== "PREVIEWED") {
          throw new AppError("PREVIEW_REQUIRED", "Generate a fresh group order preview before confirming.", 409);
        }

        const k = (
          await c.query("select * from confirmations where id=$1 and user_id=$2 for update", [parsed.confirmation_id, hostUserId])
        ).rows[0];
        const gc = (
          await c.query(
            "select * from group_order_confirmations where confirmation_id=$1 and group_order_id=$2 and host_user_id=$3",
            [parsed.confirmation_id, groupId, hostUserId],
          )
        ).rows[0];
        if (!k || !gc) {
          throw new AppError("CONFIRMATION_INVALID", "Unknown or invalid confirmation_id for this group order. Preview again.", 409);
        }
        if (k.consumed_at) {
          throw new AppError("CONFIRMATION_USED", "This confirmation was already used.", 409);
        }
        const now = clock.now();
        if (k.expires_at <= now) {
          throw new AppError("CONFIRMATION_EXPIRED", "This confirmation has expired. Generate a fresh group preview.", 409);
        }

        const state = await evaluateGroup(c, g, hostUserId);
        const currentHash = groupItemsHash({
          groupId: g.id,
          restaurantId: g.restaurant_id,
          revision: Number(g.revision),
          items: state._internal.flatItems,
          address: state._internal.hostDest,
        });

        if (
          state.total_item_count === 0 ||
          Number(gc.group_revision) !== Number(g.revision) ||
          Number(gc.total) !== state.combined_total ||
          gc.group_hash !== currentHash
        ) {
          throw new AppError("CONFIRMATION_STALE", "The group order changed after preview. Generate a fresh preview first.", 409);
        }
        if (state.blocked_reasons.length) {
          throw new AppError(state.blocked_reasons[0].code, state.blocked_reasons[0].message, 409, {
            blocked_reasons: state.blocked_reasons,
          });
        }
        if (state.combined_total > BIG_ORDER_LIMIT && parsed.big_order_ack !== true) {
          throw new AppError(
            "BIG_ORDER_ACK_REQUIRED",
            `Combined group total ${rupees(state.combined_total)} is above ${rupees(BIG_ORDER_LIMIT)}. Please explicitly acknowledge this large order before placing.`,
            409,
            { total: state.combined_total, limit: BIG_ORDER_LIMIT },
          );
        }

        // Consume confirmation atomically and create genuine canonical order owned by host_user_id.
        // Host's personal cart (`carts` / `cart_items`) is NOT touched!
        await c.query("update confirmations set consumed_at=$2 where id=$1", [k.id, now]);
        const orderRow = (
          await c.query(
            `insert into orders(user_id,restaurant_id,confirmation_id,total,address,prep_minutes,travel_minutes,status,placed_at)
             values ($1,$2,$3,$4,$5,$6,$7,'placed',$8) returning *`,
            [
              hostUserId,
              g.restaurant_id,
              k.id,
              state.combined_total,
              JSON.stringify(state._internal.hostDest),
              state._internal.maxPrep,
              state._internal.travel,
              now,
            ],
          )
        ).rows[0];

        // Aggregate identical dish_ids across participants cleanly for canonical order_items PK(order_id, dish_id)
        const byDish = new Map<string, { dish_id: string; name: string; unit_price: number; quantity: number }>();
        for (const item of state._internal.flatItems) {
          const prev = byDish.get(item.dish_id);
          if (prev) prev.quantity += item.quantity;
          else byDish.set(item.dish_id, { dish_id: item.dish_id, name: item.name, unit_price: item.unit_price, quantity: item.quantity });
        }
        for (const row of byDish.values()) {
          await c.query("insert into order_items(order_id,dish_id,name,unit_price,quantity) values ($1,$2,$3,$4,$5)", [
            orderRow.id,
            row.dish_id,
            row.name,
            row.unit_price,
            row.quantity,
          ]);
        }
        await c.query("insert into order_status_history(order_id,status,at) values ($1,'placed',$2)", [orderRow.id, now]);

        await c.query("update group_orders set status='PLACED', order_id=$2, updated_at=$3 where id=$1", [
          g.id,
          orderRow.id,
          now,
        ]);
      });

      // Return committed group view with canonical order summary populated
      return this.get(hostUserId, groupId);
    },

    async cancel(hostUserId: string, groupId: string) {
      assertEnabled();
      const row = await tx(pool, async (c) => {
        const g = await lockGroup(c, groupId);
        await requireMembership(c, groupId, hostUserId, true);
        if (g.status === "CANCELLED") {
          throw new AppError("ALREADY_CANCELLED", "This group order is already cancelled.", 409);
        }
        if (g.status === "EXPIRED") {
          throw new AppError("GROUP_EXPIRED", "This group order has already expired.", 409);
        }
        if (g.status === "PLACED") {
          return { placedOrderId: g.order_id as string };
        }
        const now = clock.now();
        const updated = (
          await c.query("update group_orders set status='CANCELLED', updated_at=$2 where id=$1 returning *", [g.id, now])
        ).rows[0];
        return { view: stripInternal(await evaluateGroup(c, updated, hostUserId)) };
      });

      if ("view" in row) return row.view;

      // Placed group order: delegate strictly to authoritative orderService.cancel (enforces placed/confirmed window!)
      await orders.cancel(hostUserId, row.placedOrderId);
      return tx(pool, async (c) => {
        const now = clock.now();
        const updated = (
          await c.query("update group_orders set status='CANCELLED', updated_at=$2 where id=$1 returning *", [groupId, now])
        ).rows[0];
        return stripInternal(await evaluateGroup(c, updated, hostUserId));
      });
    },

    async status(userId: string, groupId: string) {
      assertEnabled();
      const full = await this.get(userId, groupId);
      return {
        group_id: full.group_id,
        status: full.status,
        revision: full.revision,
        viewer_role: full.viewer_role,
        restaurant: full.restaurant,
        combined_total: full.combined_total,
        total_item_count: full.total_item_count,
        participant_count: full.participants.length,
        order_id: full.order_id,
        order: full.order,
        tracking_disclaimer: "Order status updates are simulated, not live courier GPS tracking.",
      };
    },
  };
}
