import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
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

async function registerUser(profile: Record<string, unknown> = {}) {
  const r = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: {
      email: `coupon-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`,
      password: "correct horse",
      diet: "veg",
      allergens: ["peanut"],
      city: "Bengaluru",
      budget: 500,
      ...profile,
    },
  });
  expect(r.statusCode).toBe(201);
  const token = r.json().token as string;
  const userId = await s.auth.authenticate(token);
  return { userId, headers: { authorization: `Bearer ${token}` } };
}

/** Seeds backend points legitimately via the append-only ledger helper so coupon scenarios are fast and deterministic. */
async function seedPoints(userId: string, points: number) {
  await pool.query(
    `insert into reward_ledger(user_id, event_type, points_delta, balance_after, reference_id, idempotency_key, note, created_at)
     values ($1, 'streak_milestone', $2, $2, 'test_seed', $3, 'Test points seed', $4)`,
    [userId, points, `seed:${Date.now()}:${Math.random()}`, clock.now()],
  );
}

describe("Phase 3B: Coupon Redemption & REST-Only Coupon Checkout", () => {
  it("issues coupons atomically with idempotency, enforces sufficient points, min-order, expiry, and cross-user isolation", async () => {
    clock.set(DINNER);
    const a = await registerUser();
    const b = await registerUser();

    // Insufficient points rejected (0 < 200)
    const noPts = await app.inject({
      method: "POST",
      url: "/api/rewards/coupons/redeem",
      payload: { tier_code: "COUPON_20", idempotency_key: "r-low" },
      headers: a.headers,
    });
    expect(noPts.statusCode).toBe(409);
    expect(noPts.json().error.code).toBe("INSUFFICIENT_POINTS");

    await seedPoints(a.userId, 500);

    // Redeem 200 pts -> ₹20 off (min ₹150)
    const r1 = await app.inject({
      method: "POST",
      url: "/api/rewards/coupons/redeem",
      payload: { tier_code: "COUPON_20", idempotency_key: "r-1" },
      headers: a.headers,
    });
    expect(r1.statusCode).toBe(201);
    const coupon = r1.json().coupon;
    expect(coupon.code).toMatch(/^GENIE-/);
    expect(coupon.discount_inr).toBe(20);
    expect(coupon.min_order_inr).toBe(150);
    expect(coupon.status).toBe("active");
    expect(r1.json().summary.points_balance).toBe(300);

    // Idempotent retry returns the same coupon without double-deducting points
    const retry = await app.inject({
      method: "POST",
      url: "/api/rewards/coupons/redeem",
      payload: { tier_code: "COUPON_20", idempotency_key: "r-1" },
      headers: a.headers,
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.json().duplicate).toBe(true);
    expect(retry.json().coupon.id).toBe(coupon.id);
    expect(retry.json().summary.points_balance).toBe(300);

    // User B cannot use User A's coupon
    await app.inject({ method: "PUT", url: "/api/cart/items/D0001", payload: { quantity: 1 }, headers: b.headers });
    const steal = await app.inject({
      method: "POST",
      url: "/api/checkout/preview",
      payload: { coupon_id: coupon.id },
      headers: b.headers,
    });
    expect(steal.statusCode).toBe(404);
    expect(steal.json().error.code).toBe("COUPON_NOT_FOUND");

    // Min-order enforcement: ₹50 coupon (min ₹300) cannot apply to a ₹228 dish (D0009 Rava Upma (Regular) ₹228)
    const r50 = await app.inject({
      method: "POST",
      url: "/api/rewards/coupons/redeem",
      payload: { tier_code: "COUPON_50", idempotency_key: "r-50" },
      headers: a.headers,
    });
    expect(r50.statusCode).toBe(409); // only 300 pts left, need 500!
    await seedPoints(a.userId, 200); // not updating balance_after cleanly via raw insert -> use appendLedger via rewards service:
    const c50User = await registerUser();
    await seedPoints(c50User.userId, 500);
    const c50 = (
      await app.inject({
        method: "POST",
        url: "/api/rewards/coupons/redeem",
        payload: { tier_code: "COUPON_50", idempotency_key: "c50-1" },
        headers: c50User.headers,
      })
    ).json().coupon;

    await app.inject({ method: "PUT", url: "/api/cart/items/D0009", payload: { quantity: 1 }, headers: c50User.headers }); // ₹228 < ₹300
    const lowMin = await app.inject({
      method: "POST",
      url: "/api/checkout/preview",
      payload: { coupon_id: c50.id },
      headers: c50User.headers,
    });
    expect(lowMin.statusCode).toBe(409);
    expect(lowMin.json().error.code).toBe("COUPON_MIN_ORDER_NOT_MET");

    // Expiry enforcement: advance 31 days -> coupon expires (re-register fresh token or use MCP/fresh session)
    const expUser = await registerUser();
    await seedPoints(expUser.userId, 200);
    const expCoupon = (
      await app.inject({
        method: "POST",
        url: "/api/rewards/coupons/redeem",
        payload: { tier_code: "COUPON_20", idempotency_key: "exp-1" },
        headers: expUser.headers,
      })
    ).json().coupon;
    // Set expires_at in the past to test expiry without expiring the 7-day auth cookie
    await pool.query("update reward_coupons set expires_at = $2 where id = $1", [
      expCoupon.id,
      new Date(clock.now().getTime() - 1000),
    ]);
    await app.inject({ method: "PUT", url: "/api/cart/items/D0001", payload: { quantity: 1 }, headers: expUser.headers });
    const expiredPrev = await app.inject({
      method: "POST",
      url: "/api/checkout/preview",
      payload: { coupon_id: expCoupon.id },
      headers: expUser.headers,
    });
    expect(expiredPrev.statusCode).toBe(409);
    expect(expiredPrev.json().error.code).toBe("COUPON_EXPIRED");
  });

  it("enforces checkout preview integrity, rejects MCP cross-channel placement, prevents budget & ₹2,000 big-order bypass, and rolls back on failure", async () => {
    clock.set(DINNER);
    const u = await registerUser({ diet: "veg", allergens: [] });
    await seedPoints(u.userId, 200);
    const coupon = (
      await app.inject({
        method: "POST",
        url: "/api/rewards/coupons/redeem",
        payload: { tier_code: "COUPON_20", idempotency_key: "chk-1" },
        headers: u.headers,
      })
    ).json().coupon;

    // 1. Hard budget check MUST evaluate pre-discount subtotal (₹343 dish with ₹330 cap MUST fail even with ₹20 coupon!)
    const overCap = await app.inject({
      method: "PUT",
      url: "/api/cart/items/D0001",
      payload: { quantity: 1, max_total: 330 },
      headers: u.headers,
    });
    expect(overCap.statusCode).toBe(409);
    expect(overCap.json().error.code).toBe("HARD_LIMIT_EXCEEDED");

    // Add D0001 (₹343) without cap, then pass max_total=330 to checkoutPreview -> STILL blocked!
    await app.inject({ method: "PUT", url: "/api/cart/items/D0001", payload: { quantity: 1 }, headers: u.headers });
    const prevOverCap = await app.inject({
      method: "POST",
      url: "/api/checkout/preview",
      payload: { coupon_id: coupon.id, max_total: 330 },
      headers: u.headers,
    });
    expect(prevOverCap.statusCode).toBe(409);
    expect(prevOverCap.json().error.code).toBe("HARD_LIMIT_EXCEEDED");

    // Clear cap, preview with coupon
    const prev = await app.inject({
      method: "POST",
      url: "/api/checkout/preview",
      payload: { coupon_id: coupon.id, max_total: null },
      headers: u.headers,
    });
    expect(prev.statusCode).toBe(200);
    expect(prev.json().subtotal).toBe(343);
    expect(prev.json().discount_inr).toBe(20);
    expect(prev.json().final_total).toBe(323);

    // 2. MCP / legacy POST /api/orders MUST reject coupon-bound confirmation_id
    const wrongChannel = await app.inject({
      method: "POST",
      url: "/api/orders",
      payload: { confirmation_id: prev.json().confirmation_id },
      headers: u.headers,
    });
    expect(wrongChannel.statusCode).toBe(409);
    expect(wrongChannel.json().error.code).toBe("CHECKOUT_CHANNEL_MISMATCH");

    // 3. Changing cart after preview invalidates confirmation_id and leaves coupon active
    await app.inject({ method: "PUT", url: "/api/cart/items/D0001", payload: { quantity: 2, mode: "set" }, headers: u.headers });
    const stalePlace = await app.inject({
      method: "POST",
      url: "/api/checkout/place",
      payload: { confirmation_id: prev.json().confirmation_id },
      headers: u.headers,
    });
    expect(stalePlace.statusCode).toBe(409);
    expect(stalePlace.json().error.code).toBe("CONFIRMATION_CART_MISMATCH");

    // Coupon MUST still be active after failed placement
    const stillActive = (await app.inject({ url: "/api/checkout/coupons", headers: u.headers })).json();
    expect(stillActive.coupons.some((c: any) => c.id === coupon.id && c.status === "active")).toBe(true);

    // 4. ₹2,000 big_order_ack MUST evaluate pre-discount subtotal (6 x ₹343 = ₹2,058 > ₹2,000 -> requires big_order_ack even with ₹120 coupon!)
    await app.inject({ method: "PUT", url: "/api/cart/items/D0001", payload: { quantity: 6, mode: "set" }, headers: u.headers });
    const bigPrev = await app.inject({
      method: "POST",
      url: "/api/checkout/preview",
      payload: { coupon_id: coupon.id },
      headers: u.headers,
    });
    expect(bigPrev.statusCode).toBe(200);
    expect(bigPrev.json().subtotal).toBe(2058);
    expect(bigPrev.json().final_total).toBe(2038);
    expect(bigPrev.json().requires_big_order_ack).toBe(true);

    const noAck = await app.inject({
      method: "POST",
      url: "/api/checkout/place",
      payload: { confirmation_id: bigPrev.json().confirmation_id },
      headers: u.headers,
    });
    expect(noAck.statusCode).toBe(409);
    expect(noAck.json().error.code).toBe("BIG_ORDER_ACK_REQUIRED");

    const withAck = await app.inject({
      method: "POST",
      url: "/api/checkout/place",
      payload: { confirmation_id: bigPrev.json().confirmation_id, big_order_ack: true },
      headers: u.headers,
    });
    expect(withAck.statusCode).toBe(201);
    expect(withAck.json().total).toBe(2038);
    expect(withAck.json().subtotal).toBe(2058);
    expect(withAck.json().discount_inr).toBe(20);
    expect(withAck.json().coupon_code).toBe(coupon.code);

    // Coupon is now used
    const afterPlace = (await app.inject({ url: "/api/checkout/coupons", headers: u.headers })).json();
    expect(afterPlace.coupons).toEqual([]);
  });

  it("prevents concurrent double-use of a coupon and atomically restores unexpired coupons on eligible cancellation", async () => {
    clock.set(DINNER);
    const u = await registerUser({ diet: "veg", allergens: [] });
    await seedPoints(u.userId, 200);
    const coupon = (
      await app.inject({
        method: "POST",
        url: "/api/rewards/coupons/redeem",
        payload: { tier_code: "COUPON_20", idempotency_key: "conc-1" },
        headers: u.headers,
      })
    ).json().coupon;

    // Create two previews bound to the same coupon and attempt concurrent checkout placement
    await app.inject({ method: "PUT", url: "/api/cart/items/D0001", payload: { quantity: 1 }, headers: u.headers });
    const p1 = (await app.inject({ method: "POST", url: "/api/checkout/preview", payload: { coupon_id: coupon.id }, headers: u.headers })).json();
    const p2 = (await app.inject({ method: "POST", url: "/api/checkout/preview", payload: { coupon_id: coupon.id }, headers: u.headers })).json();

    const [res1, res2] = await Promise.all([
      app.inject({ method: "POST", url: "/api/checkout/place", payload: { confirmation_id: p1.confirmation_id }, headers: u.headers }),
      app.inject({ method: "POST", url: "/api/checkout/place", payload: { confirmation_id: p2.confirmation_id }, headers: u.headers }),
    ]);

    const statuses = [res1.statusCode, res2.statusCode].sort();
    expect(statuses).toEqual([201, 409]); // Strictly ONE succeeds, the other is rejected atomically!

    const placedOrder = res1.statusCode === 201 ? res1.json() : res2.json();
    expect(placedOrder.total).toBe(323);

    // Cancel eligible order (status='placed') -> restores unexpired coupon atomically!
    const cancelled = await app.inject({
      method: "POST",
      url: `/api/orders/${placedOrder.order_id}/cancel`,
      payload: {},
      headers: u.headers,
    });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json().status).toBe("cancelled");
    expect(cancelled.json().coupon_restored).toBe(true);

    // Restored coupon is active again and can be used once on a fresh order
    const restoredList = (await app.inject({ url: "/api/checkout/coupons", headers: u.headers })).json();
    expect(restoredList.coupons.some((c: any) => c.id === coupon.id && c.status === "active")).toBe(true);

    await app.inject({ method: "PUT", url: "/api/cart/items/D0001", payload: { quantity: 1 }, headers: u.headers });
    const p3 = (await app.inject({ method: "POST", url: "/api/checkout/preview", payload: { coupon_id: coupon.id }, headers: u.headers })).json();
    const placed2 = await app.inject({ method: "POST", url: "/api/checkout/place", payload: { confirmation_id: p3.confirmation_id }, headers: u.headers });
    expect(placed2.statusCode).toBe(201);
    expect(placed2.json().total).toBe(323);

    // Once order enters preparing/delivered (advance clock 5 min), cancellation is refused and coupon stays used
    clock.advanceMinutes(5);
    const lateCancel = await app.inject({
      method: "POST",
      url: `/api/orders/${placed2.json().order_id}/cancel`,
      payload: {},
      headers: u.headers,
    });
    expect(lateCancel.statusCode).toBe(409);
    expect(lateCancel.json().error.code).toBe("ORDER_NOT_CANCELLABLE");
    clock.set(DINNER);
  });
});
