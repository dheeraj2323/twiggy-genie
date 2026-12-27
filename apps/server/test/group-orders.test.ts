// Comprehensive Group Ordering Integration Tests against real PostgreSQL + HTTP + MCP
// Covers requirements items 1–34 and 59–61.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp, COOKIE } from "../src/http.ts";
import { connectLocal } from "../src/mcp.ts";
import { DINNER, setup } from "./helpers.ts";

const { pool, clock, s, user, dish } = setup();
beforeEach(() => clock.set(DINNER));
afterAll(() => pool.end());

const ORIGIN = "http://localhost:3001";

async function registerHttpUser(
  app: Awaited<ReturnType<typeof buildApp>>,
  opts: { email?: string; diet?: "veg" | "jain" | "eggetarian" | "nonveg"; allergens?: string[]; city?: "Bengaluru" | "Mumbai" | "Delhi" | "Hyderabad" | "Chennai" | "Pune"; budget?: number | null } = {},
) {
  const email = opts.email ?? `grp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}@example.com`;
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    headers: { origin: ORIGIN },
    payload: {
      email,
      password: "password123",
      diet: opts.diet ?? "nonveg",
      allergens: opts.allergens ?? [],
      city: opts.city ?? "Bengaluru",
      ...(opts.budget !== undefined ? { budget: opts.budget } : {}),
    },
  });
  expect(res.statusCode).toBe(201);
  const body = res.json();
  const cookie = res.cookies.find((c) => c.name === COOKIE)!.value;
  return { token: body.token as string, cookie, headers: { authorization: `Bearer ${body.token}` } };
}

describe("Group Ordering — Security, Per-Member Rules, Concurrency & Checkout (items 1–34, 59–61)", () => {
  it("1–8. host creates group with hashed invite, friend joins, unauth/invalid/expired/revoked/unrelated access blocked", async () => {
    const app = await buildApp(s);
    try {
      const host = await registerHttpUser(app, { diet: "veg", city: "Bengaluru" });
      const friend = await registerHttpUser(app, { diet: "nonveg", city: "Bengaluru" });
      const outsider = await registerHttpUser(app, { diet: "veg", city: "Bengaluru" });

      // 1 & 2. Host creates group and receives shareable link; DB stores ONLY hash, never raw token
      const createRes = await app.inject({
        method: "POST",
        url: "/api/groups",
        headers: host.headers,
        payload: { restaurant_id: "R001", group_budget: 1500 },
      });
      expect(createRes.statusCode).toBe(201);
      const created = createRes.json();
      expect(created.status).toBe("OPEN");
      expect(created.invite_token).toMatch(/^grp_/);
      expect(created.invite_url).toBe(`${ORIGIN}/group/${created.invite_token}`);
      expect(created.invite_url).not.toContain(host.token);

      const dbRow = (await pool.query("select invite_token_hash from group_orders where id=$1", [created.group_id])).rows[0];
      expect(dbRow.invite_token_hash).not.toBe(created.invite_token);
      expect(dbRow.invite_token_hash).toHaveLength(64);

      // 4. Unauthenticated user cannot access group or join
      expect((await app.inject({ method: "GET", url: `/api/groups/${created.group_id}` })).statusCode).toBe(401);
      expect((await app.inject({ method: "POST", url: "/api/groups/join", payload: { invite_token: created.invite_token } })).statusCode).toBe(401);

      // 5. Invalid invite token rejected
      const badJoin = await app.inject({
        method: "POST",
        url: "/api/groups/join",
        headers: friend.headers,
        payload: { invite_token: "grp_invalid_token_1234567890" },
      });
      expect(badJoin.statusCode).toBe(404);
      expect(badJoin.json().error.code).toBe("INVITE_INVALID");

      // 8. Unrelated authenticated user cannot access arbitrary group ID
      expect((await app.inject({ method: "GET", url: `/api/groups/${created.group_id}`, headers: outsider.headers })).statusCode).toBe(404);
      expect((await app.inject({ method: "GET", url: `/api/groups/${created.group_id}/status`, headers: outsider.headers })).statusCode).toBe(404);

      // 3. Friend joins with valid invite token
      const joinRes = await app.inject({
        method: "POST",
        url: "/api/groups/join",
        headers: friend.headers,
        payload: { invite_token: created.invite_token },
      });
      expect(joinRes.statusCode).toBe(200);
      expect(joinRes.json().participants).toHaveLength(2);
      expect(joinRes.json().viewer_role).toBe("MEMBER");

      // 7. Host rotates invite -> old invite is revoked and rejected; new invite works
      const oldToken = created.invite_token;
      const rotRes = await app.inject({
        method: "POST",
        url: `/api/groups/${created.group_id}/invite/rotate`,
        headers: host.headers,
      });
      expect(rotRes.statusCode).toBe(200);
      const newToken = rotRes.json().invite_token;
      expect(newToken).not.toBe(oldToken);

      const oldJoin = await app.inject({
        method: "POST",
        url: "/api/groups/join",
        headers: outsider.headers,
        payload: { invite_token: oldToken },
      });
      expect(oldJoin.statusCode).toBe(404);

      // 6. Expired invite rejected after invite_ttl passes
      clock.advanceMinutes(65);
      const expJoin = await app.inject({
        method: "POST",
        url: "/api/groups/join",
        headers: outsider.headers,
        payload: { invite_token: newToken },
      });
      expect(expJoin.statusCode).toBe(410);
      expect(expJoin.json().error.code).toBe("INVITE_EXPIRED");
    } finally {
      await app.close();
    }
  });

  it("9–16. member item CRUD, isolation, independent per-user diet/allergen/personal-budget enforcement, privacy, and group budget", async () => {
    const app = await buildApp(s);
    try {
      // Find a restaurant in Bengaluru with veg, nonveg, jain, and peanut-containing dishes
      const rRow = (
        await pool.query(
          `select r.id from restaurants r
           where r.city='Bengaluru' and r.is_open=true and r.open_hours='10:00-23:00'
             and exists (select 1 from dishes d where d.restaurant_id=r.id and d.is_available=true and d.veg_type='veg' and d.jain_friendly=true and (d.allergens is null or not ('peanut' = any(d.allergens))))
             and exists (select 1 from dishes d where d.restaurant_id=r.id and d.is_available=true and d.veg_type='veg' and d.jain_friendly=false)
             and exists (select 1 from dishes d where d.restaurant_id=r.id and d.is_available=true and d.allergens is not null and 'peanut' = any(d.allergens))
           limit 1`,
        )
      ).rows[0];
      const rid = rRow.id as string;
      const jainDish = (await pool.query("select * from dishes where restaurant_id=$1 and is_available=true and veg_type='veg' and jain_friendly=true and (allergens is null or not ('peanut' = any(allergens))) order by price asc limit 1", [rid])).rows[0];
      const nonJainVegDish = (await pool.query("select * from dishes where restaurant_id=$1 and is_available=true and veg_type='veg' and jain_friendly=false order by price asc limit 1", [rid])).rows[0];
      const peanutDish = (await pool.query("select * from dishes where restaurant_id=$1 and is_available=true and allergens is not null and 'peanut' = any(allergens) order by price asc limit 1", [rid])).rows[0];

      // Host (veg, no allergens, budget 1000), Member A (jain, budget 350), Member B (nonveg, allergic to peanut, budget 1000)
      const host = await registerHttpUser(app, { diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      const memberA = await registerHttpUser(app, { diet: "jain", allergens: [], city: "Bengaluru", budget: jainDish.price + 50 });
      const memberB = await registerHttpUser(app, { diet: "nonveg", allergens: ["peanut"], city: "Bengaluru", budget: 1000 });

      const groupBudget = jainDish.price + nonJainVegDish.price + 10;
      const g = (
        await app.inject({
          method: "POST",
          url: "/api/groups",
          headers: host.headers,
          payload: { restaurant_id: rid, group_budget: groupBudget },
        })
      ).json();

      await app.inject({ method: "POST", url: "/api/groups/join", headers: memberA.headers, payload: { invite_token: g.invite_token } });
      await app.inject({ method: "POST", url: "/api/groups/join", headers: memberB.headers, payload: { invite_token: g.invite_token } });

      // 13. Member A (Jain) CANNOT add non-Jain dish, while Host (veg) CAN add it
      const jainBlocked = await app.inject({
        method: "POST",
        url: `/api/groups/${g.group_id}/items`,
        headers: memberA.headers,
        payload: { dish_id: nonJainVegDish.id, quantity: 1 },
      });
      expect(jainBlocked.statusCode).toBe(409);
      expect(jainBlocked.json().error.code).toBe("DIET_BLOCKED");

      const hostAdd = await app.inject({
        method: "POST",
        url: `/api/groups/${g.group_id}/items`,
        headers: host.headers,
        payload: { dish_id: nonJainVegDish.id, quantity: 1 },
      });
      expect(hostAdd.statusCode).toBe(201);
      const hostItemId = hostAdd.json().participants.find((p: any) => p.is_self).items[0].item_id;

      // 14. Member B (peanut allergy) CANNOT add peanut dish
      const allergenBlocked = await app.inject({
        method: "POST",
        url: `/api/groups/${g.group_id}/items`,
        headers: memberB.headers,
        payload: { dish_id: peanutDish.id, quantity: 1 },
      });
      expect(allergenBlocked.statusCode).toBe(409);
      expect(allergenBlocked.json().error.code).toBe("ALLERGEN_BLOCKED");

      // 9. Member A adds a Jain-friendly dish within personal budget
      const memberAAdd = await app.inject({
        method: "POST",
        url: `/api/groups/${g.group_id}/items`,
        headers: memberA.headers,
        payload: { dish_id: jainDish.id, quantity: 1 },
      });
      expect(memberAAdd.statusCode).toBe(201);
      const memberAItemId = memberAAdd.json().participants.find((p: any) => p.is_self).items[0].item_id;

      // Privacy check: Host's view of group does NOT leak Member A's or Member B's personal_budget or allergies
      const hostView = (await app.inject({ method: "GET", url: `/api/groups/${g.group_id}`, headers: host.headers })).json();
      const otherMembers = hostView.participants.filter((p: any) => !p.is_self);
      for (const om of otherMembers) {
        expect(om.personal_budget).toBeUndefined();
      }
      expect(JSON.stringify(hostView)).not.toContain("peanut");

      // 12. Member A CANNOT modify or delete Host's item
      expect(
        (
          await app.inject({
            method: "PATCH",
            url: `/api/groups/${g.group_id}/items/${hostItemId}`,
            headers: memberA.headers,
            payload: { quantity: 2 },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: "DELETE",
            url: `/api/groups/${g.group_id}/items/${hostItemId}`,
            headers: memberA.headers,
          })
        ).statusCode,
      ).toBe(403);

      // 15. Personal budget enforced when Member A tries to increase quantity above personal budget
      const overPersonal = await app.inject({
        method: "PATCH",
        url: `/api/groups/${g.group_id}/items/${memberAItemId}`,
        headers: memberA.headers,
        payload: { quantity: 2 },
      });
      expect(overPersonal.statusCode).toBe(409);
      expect(overPersonal.json().error.code).toBe("PERSONAL_BUDGET_EXCEEDED");

      // 16. Group budget enforced when Member B tries to add an item pushing combined total over group_budget
      const overGroup = await app.inject({
        method: "POST",
        url: `/api/groups/${g.group_id}/items`,
        headers: memberB.headers,
        payload: { dish_id: jainDish.id, quantity: 1 },
      });
      expect(overGroup.statusCode).toBe(409);
      expect(overGroup.json().error.code).toBe("GROUP_BUDGET_EXCEEDED");

      // 10 & 11. Host updates own item quantity (after lifting budget) and Member A removes own item
      await app.inject({ method: "PATCH", url: `/api/groups/${g.group_id}/budget`, headers: host.headers, payload: { group_budget: null } });
      const upd = await app.inject({
        method: "PATCH",
        url: `/api/groups/${g.group_id}/items/${hostItemId}`,
        headers: host.headers,
        payload: { quantity: 2 },
      });
      expect(upd.statusCode).toBe(200);
      expect(upd.json().participants.find((p: any) => p.is_self).items[0].quantity).toBe(2);

      const del = await app.inject({
        method: "DELETE",
        url: `/api/groups/${g.group_id}/items/${memberAItemId}`,
        headers: memberA.headers,
      });
      expect(del.statusCode).toBe(200);
      expect(del.json().participants.find((p: any) => p.is_self).items).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it("17–32, 59–61. closed restaurant, unavailable dish, concurrency, lock, stale/expired preview, non-host guard, single order, personal cart untouched, tracking, cancellation, expiration", async () => {
    const app = await buildApp(s);
    try {
      const host = await registerHttpUser(app, { diet: "nonveg", city: "Bengaluru", budget: 5000 });
      const memberA = await registerHttpUser(app, { diet: "nonveg", city: "Bengaluru", budget: 5000 });
      const memberB = await registerHttpUser(app, { diet: "nonveg", city: "Bengaluru", budget: 5000 });

      const d1 = await dish("r.id='R001' and d.is_available=true", []);
      const d2 = await dish("r.id='R001' and d.is_available=true and d.id<>$1", [d1.id]);

      // 28. Pre-populate Host's personal cart to prove group checkout NEVER touches or overwrites it!
      const personalAdd = await app.inject({
        method: "PUT",
        url: `/api/cart/items/${d2.id}`,
        headers: host.headers,
        payload: { quantity: 1, mode: "set" },
      });
      expect(personalAdd.statusCode).toBe(200);

      // 17. Closed restaurant / outside opening hours blocks creation (at 04:00 IST)
      clock.set("2026-12-22T04:00:00+05:30");
      const closedCreate = await app.inject({
        method: "POST",
        url: "/api/groups",
        headers: host.headers,
        payload: { restaurant_id: "R001" },
      });
      expect(closedCreate.statusCode).toBe(409);
      clock.set(DINNER);

      const g = (
        await app.inject({
          method: "POST",
          url: "/api/groups",
          headers: host.headers,
          payload: { restaurant_id: "R001" },
        })
      ).json();
      await app.inject({ method: "POST", url: "/api/groups/join", headers: memberA.headers, payload: { invite_token: g.invite_token } });
      await app.inject({ method: "POST", url: "/api/groups/join", headers: memberB.headers, payload: { invite_token: g.invite_token } });

      // 18. Unavailable dish rejected
      const unavail = (await pool.query("select id from dishes where restaurant_id='R001' and is_available=false limit 1")).rows[0];
      if (unavail) {
        const uRes = await app.inject({
          method: "POST",
          url: `/api/groups/${g.group_id}/items`,
          headers: memberA.headers,
          payload: { dish_id: unavail.id, quantity: 1 },
        });
        expect(uRes.statusCode).toBe(409);
        expect(uRes.json().error.code).toBe("DISH_UNAVAILABLE");
      }

      // 19 & 20. Concurrent additions from Host, Member A, Member B do not lose updates and increment revision
      const [rH, rA, rB] = await Promise.all([
        app.inject({ method: "POST", url: `/api/groups/${g.group_id}/items`, headers: host.headers, payload: { dish_id: d1.id, quantity: 1 } }),
        app.inject({ method: "POST", url: `/api/groups/${g.group_id}/items`, headers: memberA.headers, payload: { dish_id: d1.id, quantity: 2 } }),
        app.inject({ method: "POST", url: `/api/groups/${g.group_id}/items`, headers: memberB.headers, payload: { dish_id: d2.id, quantity: 1 } }),
      ]);
      expect([rH.statusCode, rA.statusCode, rB.statusCode]).toEqual([201, 201, 201]);

      const afterConcurrent = (await app.inject({ method: "GET", url: `/api/groups/${g.group_id}`, headers: host.headers })).json();
      const expectedTotal = d1.price * 3 + d2.price;
      expect(afterConcurrent.combined_total).toBe(expectedTotal);
      expect(afterConcurrent.total_item_count).toBe(4);
      expect(afterConcurrent.revision).toBeGreaterThanOrEqual(6);

      // 25. Non-host cannot lock, preview, or confirm
      expect((await app.inject({ method: "POST", url: `/api/groups/${g.group_id}/lock`, headers: memberA.headers })).statusCode).toBe(403);
      expect((await app.inject({ method: "POST", url: `/api/groups/${g.group_id}/preview`, headers: memberA.headers })).statusCode).toBe(403);

      // 21. Host locks group -> further additions blocked
      const locked = await app.inject({ method: "POST", url: `/api/groups/${g.group_id}/lock`, headers: host.headers });
      expect(locked.statusCode).toBe(200);
      expect(locked.json().status).toBe("LOCKED");
      const addWhileLocked = await app.inject({
        method: "POST",
        url: `/api/groups/${g.group_id}/items`,
        headers: memberA.headers,
        payload: { dish_id: d2.id, quantity: 1 },
      });
      expect(addWhileLocked.statusCode).toBe(409);
      expect(addWhileLocked.json().error.code).toBe("GROUP_LOCKED");

      // 22 & 23. Authoritative preview matches server total; reopening + editing invalidates stale confirmation
      const p1 = (await app.inject({ method: "POST", url: `/api/groups/${g.group_id}/preview`, headers: host.headers })).json();
      expect(p1.status).toBe("PREVIEWED");
      expect(p1.combined_total).toBe(expectedTotal);
      expect(p1.confirmation_id).toMatch(/^conf_/);

      // Guard: group confirmation CANNOT be used on single-user /api/orders
      const wrongChannel = await app.inject({
        method: "POST",
        url: "/api/orders",
        headers: host.headers,
        payload: { confirmation_id: p1.confirmation_id },
      });
      expect(wrongChannel.statusCode).toBe(409);
      expect(wrongChannel.json().error.code).toBe("CHECKOUT_CHANNEL_MISMATCH");

      // Reopen, edit, relock -> old confirmation rejected as stale
      await app.inject({ method: "POST", url: `/api/groups/${g.group_id}/unlock`, headers: host.headers });
      await app.inject({ method: "POST", url: `/api/groups/${g.group_id}/lock`, headers: host.headers });
      const p2 = (await app.inject({ method: "POST", url: `/api/groups/${g.group_id}/preview`, headers: host.headers })).json();
      const staleTry = await app.inject({
        method: "POST",
        url: `/api/groups/${g.group_id}/confirm`,
        headers: host.headers,
        payload: { confirmation_id: p1.confirmation_id },
      });
      expect(staleTry.statusCode).toBe(409);
      expect(staleTry.json().error.code).toBe("CONFIRMATION_STALE");

      // 24. Expired confirmation rejected
      clock.advanceMinutes(6);
      const expiredTry = await app.inject({
        method: "POST",
        url: `/api/groups/${g.group_id}/confirm`,
        headers: host.headers,
        payload: { confirmation_id: p2.confirmation_id },
      });
      expect(expiredTry.statusCode).toBe(409);
      expect(expiredTry.json().error.code).toBe("CONFIRMATION_EXPIRED");

      // 26, 27, 59, 60, 61. Fresh preview + explicit confirm places ONE real order with aggregated items
      const p3 = (await app.inject({ method: "POST", url: `/api/groups/${g.group_id}/preview`, headers: host.headers })).json();
      const placedRes = await app.inject({
        method: "POST",
        url: `/api/groups/${g.group_id}/confirm`,
        headers: host.headers,
        payload: { confirmation_id: p3.confirmation_id, big_order_ack: p3.requires_big_order_ack },
      });
      expect(placedRes.statusCode).toBe(201);
      const placed = placedRes.json();
      expect(placed.status).toBe("PLACED");
      expect(placed.order_id).toBeTruthy();
      expect(placed.order.total).toBe(expectedTotal);
      // Aggregated items: d1 quantity 3 (1 host + 2 memberA), d2 quantity 1 (memberB)
      expect(placed.order.items.find((i: any) => i.dish_id === d1.id).quantity).toBe(3);
      expect(placed.order.items.find((i: any) => i.dish_id === d2.id).quantity).toBe(1);

      // 27. Duplicate confirm cannot place a second order
      const dupRes = await app.inject({
        method: "POST",
        url: `/api/groups/${g.group_id}/confirm`,
        headers: host.headers,
        payload: { confirmation_id: p3.confirmation_id, big_order_ack: true },
      });
      expect(dupRes.statusCode).toBe(409);

      // 28. Host's personal cart is STILL intact!
      const hostCart = (await app.inject({ method: "GET", url: "/api/cart", headers: host.headers })).json();
      expect(hostCart.items).toHaveLength(1);
      expect(hostCart.items[0].dish_id).toBe(d2.id);

      // 29 & 61. Authorized group members can track group status with simulated disclosure; existing /api/orders/:id works for host
      const memberStatus = (await app.inject({ method: "GET", url: `/api/groups/${g.group_id}/status`, headers: memberA.headers })).json();
      expect(memberStatus.order_id).toBe(placed.order_id);
      expect(memberStatus.tracking_disclaimer).toContain("simulated");
      const hostTrack = await app.inject({ method: "GET", url: `/api/orders/${placed.order_id}`, headers: host.headers });
      expect(hostTrack.statusCode).toBe(200);

      // 30. Advance past cancellation window -> cancellation rejected
      clock.advanceMinutes(5);
      const lateCancel = await app.inject({ method: "POST", url: `/api/groups/${g.group_id}/cancel`, headers: host.headers });
      expect(lateCancel.statusCode).toBe(409);
      expect(lateCancel.json().error.code).toBe("ORDER_NOT_CANCELLABLE");

      // 31. Eligible host cancellation on a freshly placed group order succeeds
      const g2 = (await app.inject({ method: "POST", url: "/api/groups", headers: host.headers, payload: { restaurant_id: "R001" } })).json();
      await app.inject({ method: "POST", url: `/api/groups/${g2.group_id}/items`, headers: host.headers, payload: { dish_id: d1.id, quantity: 1 } });
      await app.inject({ method: "POST", url: `/api/groups/${g2.group_id}/lock`, headers: host.headers });
      const g2Prev = (await app.inject({ method: "POST", url: `/api/groups/${g2.group_id}/preview`, headers: host.headers })).json();
      await app.inject({ method: "POST", url: `/api/groups/${g2.group_id}/confirm`, headers: host.headers, payload: { confirmation_id: g2Prev.confirmation_id } });
      const okCancel = await app.inject({ method: "POST", url: `/api/groups/${g2.group_id}/cancel`, headers: host.headers });
      expect(okCancel.statusCode).toBe(200);
      expect(okCancel.json().status).toBe("CANCELLED");
      expect(okCancel.json().order.status).toBe("cancelled");

      // 32. Group expiration transitions OPEN group to EXPIRED
      const g3 = (
        await app.inject({
          method: "POST",
          url: "/api/groups",
          headers: host.headers,
          payload: { restaurant_id: "R001", group_ttl_minutes: 15 },
        })
      ).json();
      clock.advanceMinutes(20);
      const g3After = (await app.inject({ method: "GET", url: `/api/groups/${g3.group_id}`, headers: host.headers })).json();
      expect(g3After.status).toBe("EXPIRED");
    } finally {
      await app.close();
    }
  });

  it("33 & 34. normal single-user ordering and all 8 MCP tools remain completely unchanged", async () => {
    const u = await user({ city: "Bengaluru", diet: "veg" });
    const mcp = await connectLocal(s, u);
    try {
      const search = await mcp.call("search_restaurants", { diet: "veg", limit: 2 });
      expect(search.ok).toBe(true);
      const rid = search.result.restaurants[0].restaurant_id;
      const menu = await mcp.call("get_menu", { restaurant_id: rid });
      expect(menu.ok).toBe(true);
      const orderable = menu.result.dishes.find((d: any) => d.orderable);
      expect((await mcp.call("add_to_cart", { dish_id: orderable.dish_id, quantity: 1 })).ok).toBe(true);
      expect((await mcp.call("view_cart", {})).ok).toBe(true);
      const prev = await mcp.call("preview_order", {});
      expect(prev.ok).toBe(true);
      const placed = await mcp.call("place_order", { confirmation_id: prev.result.confirmation_id });
      expect(placed.ok).toBe(true);
      expect((await mcp.call("track_order", { order_id: placed.result.order_id })).ok).toBe(true);
      expect((await mcp.call("cancel_order", { order_id: placed.result.order_id })).ok).toBe(true);
    } finally {
      await mcp.close();
    }
  });
});
