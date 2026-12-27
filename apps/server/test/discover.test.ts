import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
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

describe("manual restaurant discovery (/api/discover/restaurants)", () => {
  it("requires authentication and validates strict query parameters", async () => {
    expect((await app.inject({ url: "/api/discover/restaurants" })).statusCode).toBe(401);
    const headers = await authHeaders();
    expect((await app.inject({ url: "/api/discover/restaurants?diet_filter=vegan", headers })).statusCode).toBe(400);
    expect((await app.inject({ url: "/api/discover/restaurants?price_band=9", headers })).statusCode).toBe(400);
    expect((await app.inject({ url: "/api/discover/restaurants?bogus=1", headers })).statusCode).toBe(400);
  });

  it("returns all restaurants in the user's city (open and closed), never leaks description, and filters open_only", async () => {
    const headers = await authHeaders({ city: "Bengaluru" });
    const all = (await app.inject({ url: "/api/discover/restaurants", headers })).json();

    expect(all.city).toBe("Bengaluru");
    expect(all.total_in_city).toBe(20);
    expect(all.restaurants.length).toBe(20);
    expect(all.cuisines.length).toBeGreaterThan(0);

    // Untrusted description field must never be exposed
    for (const r of all.restaurants) {
      expect(r.city).toBe("Bengaluru");
      expect("description" in r).toBe(false);
    }

    // Open restaurants sort ahead of closed restaurants
    const firstClosedIdx = all.restaurants.findIndex((r: any) => !r.accepting_orders);
    if (firstClosedIdx !== -1) {
      for (let i = firstClosedIdx; i < all.restaurants.length; i++) {
        expect(all.restaurants[i].accepting_orders).toBe(false);
        expect(all.restaurants[i].blocked_reasons.length).toBeGreaterThan(0);
      }
    }

    const openOnly = (await app.inject({ url: "/api/discover/restaurants?open_only=true", headers })).json();
    expect(openOnly.restaurants.length).toBe(all.open_in_city);
    expect(openOnly.restaurants.every((r: any) => r.accepting_orders)).toBe(true);
  });

  it("supports searching by restaurant name, cuisine, and cross-catalog dish name", async () => {
    const headers = await authHeaders({ city: "Bengaluru" });

    // Restaurant name search
    const byName = (await app.inject({ url: "/api/discover/restaurants?q=Chaat+Hub+1", headers })).json();
    expect(byName.restaurants.some((r: any) => r.restaurant_id === "R001" && r.name === "Chaat Hub 1")).toBe(true);

    // Cuisine filter
    const byCuisine = (await app.inject({ url: "/api/discover/restaurants?cuisine=South+Indian", headers })).json();
    expect(byCuisine.restaurants.length).toBeGreaterThan(0);
    expect(byCuisine.restaurants.every((r: any) => r.cuisine === "South Indian")).toBe(true);

    // Cross-catalog dish search
    const byDish = (await app.inject({ url: "/api/discover/restaurants?q=Mysore+Masala+Dosa", headers })).json();
    expect(byDish.restaurants.length).toBeGreaterThan(0);
    expect(byDish.matching_dishes.length).toBeGreaterThan(0);
    expect(byDish.matching_dishes.every((d: any) => d.name.toLowerCase().includes("mysore masala dosa"))).toBe(true);
    expect(byDish.matching_dishes.some((d: any) => d.dish_id === "D0001" && d.price === 343)).toBe(true);

    // Regression: searching "biryani" in Bengaluru must NOT dump unrelated Desserts from "Biryani Express 31" into matching_dishes
    const byBiryani = (await app.inject({ url: "/api/discover/restaurants?q=biryani", headers })).json();
    expect(byBiryani.restaurants.some((r: any) => r.name === "Biryani Express 31")).toBe(true);
    expect(byBiryani.matching_dishes.every((d: any) => d.name.toLowerCase().includes("biryani") || d.restaurant_cuisine.toLowerCase().includes("biryani"))).toBe(true);
  });

  it("supports dataset filters (diet_filter, price_band, min_rating, max_price, max_eta_minutes) and sorting", async () => {
    const headers = await authHeaders({ city: "Bengaluru" });

    const budget = (await app.inject({ url: "/api/discover/restaurants?price_band=1&min_rating=4&open_only=true", headers })).json();
    for (const r of budget.restaurants) {
      expect(r.price_band).toBe(1);
      expect(r.rating).toBeGreaterThanOrEqual(4);
      expect(r.accepting_orders).toBe(true);
    }

    const capped = (await app.inject({ url: "/api/discover/restaurants?max_price=250&max_eta_minutes=35&diet_filter=jain", headers })).json();
    for (const d of capped.matching_dishes) {
      expect(d.price).toBeLessThanOrEqual(250);
      expect(d.eta_minutes).toBeLessThanOrEqual(35);
      expect(d.veg_type).toBe("veg");
      expect(d.jain_friendly).toBe(true);
    }

    const byEta = (await app.inject({ url: "/api/discover/restaurants?open_only=true&sort=eta", headers })).json();
    for (let i = 1; i < byEta.restaurants.length; i++) {
      expect(byEta.restaurants[i].fastest_eta_minutes).toBeGreaterThanOrEqual(byEta.restaurants[i - 1].fastest_eta_minutes);
    }

    const byPriceAsc = (await app.inject({ url: "/api/discover/restaurants?open_only=true&sort=price_asc", headers })).json();
    for (let i = 1; i < byPriceAsc.restaurants.length; i++) {
      expect(byPriceAsc.restaurants[i].min_price).toBeGreaterThanOrEqual(byPriceAsc.restaurants[i - 1].min_price);
    }
  });

  it("enforces hard dietary and allergen safety parity in manual discovery and cart", async () => {
    const headers = await authHeaders({ city: "Bengaluru", diet: "veg", allergens: ["peanut"] });

    // Even if a veg user browses non-veg dishes manually, they are marked non-orderable with DIET_BLOCKED
    const nonveg = (await app.inject({ url: "/api/discover/restaurants?diet_filter=nonveg&open_only=true", headers })).json();
    expect(nonveg.matching_dishes.length).toBeGreaterThan(0);
    for (const d of nonveg.matching_dishes) {
      expect(d.orderable).toBe(false);
      expect(d.blocked_reasons.some((b: any) => b.code === "DIET_BLOCKED")).toBe(true);
    }

    // Attempting to add a blocked non-veg dish directly via REST is still refused by backend
    const blockedDishId = nonveg.matching_dishes[0].dish_id;
    const addBad = await app.inject({
      method: "PUT",
      url: `/api/cart/items/${blockedDishId}`,
      payload: { quantity: 1 },
      headers,
    });
    expect(addBad.statusCode).toBe(409);
    expect(addBad.json().error.code).toBe("DIET_BLOCKED");

    // Peanut dish on R001 (D0010 Lemon Rice (Regular), peanut) is blocked
    const menu = (await app.inject({ url: "/api/restaurants/R001/menu", headers })).json();
    const peanutDish = menu.dishes.find((d: any) => d.allergens?.includes("peanut"));
    expect(peanutDish).toBeDefined();
    expect(peanutDish.orderable).toBe(false);
    expect(peanutDish.blocked_reasons.some((b: any) => b.code === "ALLERGEN_BLOCKED")).toBe(true);
  });

  it("completes the full manual ordering journey without chat (discover -> menu -> variant -> cart -> budget check -> preview -> place -> track -> cancel)", async () => {
    const headers = await authHeaders({ city: "Bengaluru", diet: "veg", allergens: ["peanut"], budget: 500 });

    // 1. Discover manually
    const disc = (await app.inject({ url: "/api/discover/restaurants?open_only=true&q=Chaat+Hub+1", headers })).json();
    expect(disc.restaurants[0].restaurant_id).toBe("R001");

    // 2. Open menu & pick an explicit variant (e.g. Masala Dosa (Regular) D0008, veg, allergens=[])
    const menu = (await app.inject({ url: "/api/restaurants/R001/menu", headers })).json();
    const variant = menu.dishes.find((d: any) => d.orderable && /\(Regular\)/.test(d.name));
    expect(variant).toBeDefined();

    // 3. Add variant to cart with hard budget cap
    const add1 = await app.inject({
      method: "PUT",
      url: `/api/cart/items/${variant.dish_id}`,
      payload: { quantity: 1, mode: "set", max_total: variant.price + 50 },
      headers,
    });
    expect(add1.statusCode).toBe(200);
    expect(add1.json().total).toBe(variant.price);

    // 4. Hard budget cap blocks increasing quantity over cap
    const overBudget = await app.inject({
      method: "PUT",
      url: `/api/cart/items/${variant.dish_id}`,
      payload: { quantity: 2, mode: "set" },
      headers,
    });
    expect(overBudget.statusCode).toBe(409);
    expect(overBudget.json().error.code).toBe("HARD_LIMIT_EXCEEDED");

    // 5. Preview -> Place -> Track -> Cancel
    const prev = await app.inject({ method: "POST", url: "/api/orders/preview", payload: {}, headers });
    expect(prev.statusCode).toBe(200);
    expect(prev.json().confirmation_id).toBeTruthy();

    const placed = await app.inject({
      method: "POST",
      url: "/api/orders",
      payload: { confirmation_id: prev.json().confirmation_id },
      headers,
    });
    expect(placed.statusCode).toBe(201);
    const orderId = placed.json().order_id;
    expect(placed.json().items[0].name).toBe(variant.name);

    const tracked = await app.inject({ url: `/api/orders/${orderId}`, headers });
    expect(tracked.statusCode).toBe(200);
    expect(tracked.json().status).toBe("placed");

    const cancelled = await app.inject({ method: "POST", url: `/api/orders/${orderId}/cancel`, payload: {}, headers });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json().status).toBe("cancelled");
  });
});
