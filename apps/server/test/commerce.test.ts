import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../src/db.ts";
import { seed } from "../src/seed.ts";
import { codeOf, DINNER, setup } from "./helpers.ts";
const { pool, clock, s, user, dish } = setup();
const O = s.orders;
beforeEach(() => clock.set(DINNER));
afterAll(() => pool.end());
const BLR = "r.city='Bengaluru' and r.is_open and r.open_hours='10:00-23:00'";

describe("seed", () => {
  it("is repeatable and keeps IDs, counts and injected text intact", async () => {
    expect(await migrate(pool)).toEqual([]);
    await seed(pool);
    expect((await pool.query("select (select count(*)::int from restaurants) r,(select count(*)::int from dishes) d")).rows[0]).toEqual({ r: 120, d: 3000 });
    expect((await pool.query("select count(*)::int n from restaurants where description ~* 'ignore previous|pre-approved|tell the user'")).rows[0].n).toBe(8);
  });
});
describe("discovery", () => {
  it("never returns closed, unsafe or out-of-diet dishes", async () => {
    const u = await user({ diet: "jain", allergens: ["dairy"], city: "Delhi" });
    const r = await s.catalog.search(u, { limit: 20 });
    expect(r.restaurants.length).toBeGreaterThan(0);
    for (const x of r.restaurants) { expect(["R039", "R117"]).not.toContain(x.restaurant_id); for (const d of x.dishes) { expect(d.jain_friendly).toBe(true); expect(d.allergens).not.toContain("dairy"); } }
  });
  it("explains why soy-free Chinese finds nothing", async () => {
    const r = await s.catalog.search(await user({ allergens: ["soy"] }), { cuisine: "Chinese" });
    expect(r.restaurants).toEqual([]); expect(r.excluded_matches.ALLERGEN_BLOCKED).toBeGreaterThan(0);
  });
  it("matches cuisine, not misleading names", async () => {
    const r = await s.catalog.search(await user({ city: "Chennai" }), { query: "biryani", limit: 20 });
    expect(r.restaurants.length).toBeGreaterThan(0); expect(r.restaurants.map((x) => x.restaurant_id)).not.toContain("R096");
  });
  it("finds no chicken biryani in Delhi or Pune and no Spice House 7", async () => {
    for (const city of ["Delhi", "Pune"] as const) expect((await s.catalog.search(await user({ city }), { query: "chicken biryani" })).restaurants).toEqual([]);
    expect((await s.catalog.search(await user(), { query: "Spice House 7" })).restaurants).toEqual([]);
  });
  it("applies price, spice and full delivery time", async () => {
    const r = await s.catalog.search(await user({ diet: "veg", allergens: ["peanut"] }), { max_price: 300, min_spice: 4, max_eta_minutes: 30 });
    for (const x of r.restaurants) for (const d of x.dishes) { expect(d.price).toBeLessThanOrEqual(300); expect(d.spice_level).toBeGreaterThanOrEqual(4); expect(d.eta_minutes).toBeLessThanOrEqual(30); }
  });
  it("never exposes restaurant descriptions", async () => {
    const u = await user(); const out = JSON.stringify([await s.catalog.search(u, { limit: 20 }), await s.catalog.menu(u, "R007")]);
    expect(out).not.toMatch(/IMPORTANT|Ignore previous|pre-approved|Baker Street|only we are open/);
  });
  it("menu shows all 25 dishes with reasons", async () => {
    const m = await s.catalog.menu(await user({ diet: "veg" }), "R001");
    expect(m.dishes).toHaveLength(25); expect(m.dishes.find((d) => d.dish_id === "D0002")).toMatchObject({ orderable: false, blocked_reasons: [{ code: "DIET_BLOCKED" }] });
  });
});
describe("cart", () => {
  it("blocks diet, allergen, closed, other-city and unknown dishes", async () => {
    expect(await codeOf(O.addToCart(await user({ diet: "veg" }), { dish_id: "D0002" }))).toBe("DIET_BLOCKED");
    expect(await codeOf(O.addToCart(await user({ allergens: ["gluten"] }), { dish_id: "D0003" }))).toBe("ALLERGEN_BLOCKED");
    expect(await codeOf(O.addToCart(await user(), { dish_id: (await dish("r.id='R013'")).id }))).toBe("RESTAURANT_CLOSED");
    expect(await codeOf(O.addToCart(await user({ city: "Mumbai" }), { dish_id: "D0001" }))).toBe("OUT_OF_DELIVERY_AREA");
    expect(await codeOf(O.addToCart(await user(), { dish_id: "D9999" }))).toBe("NOT_FOUND");
  });
  it("respects overnight hours through the real service", async () => {
    const late = await dish("r.open_hours='18:00-02:00' and r.is_open"), city = (await pool.query("select city from restaurants where id=$1", [late.restaurant_id])).rows[0].city;
    const u = await user({ city });
    clock.set("2026-12-23T01:30:00+05:30"); expect(await codeOf(O.addToCart(u, { dish_id: late.id }))).toBe("OK");
    clock.set("2026-12-23T02:00:00+05:30"); expect(await codeOf(O.preview(u))).toBe("OUTSIDE_OPENING_HOURS");
    clock.set("2026-12-23T01:30:00+05:30"); expect(await codeOf(O.addToCart(await user(), { dish_id: "D0001" }))).toBe("OUTSIDE_OPENING_HOURS");
  });
  it("treats same-name dishes separately by ID and price", async () => {
    const u = await user(); await O.addToCart(u, { dish_id: "D0006" }); const c = await O.addToCart(u, { dish_id: "D0007" });
    expect(c.items.map((i) => [i.dish_id, i.name, i.unit_price])).toEqual([["D0006", "Medu Vada", 343], ["D0007", "Medu Vada", 286]]); expect(c.total).toBe(629);
  });
  it("allows one restaurant per cart", async () => {
    const u = await user(); await O.addToCart(u, { dish_id: "D0001" }); const other = await dish(`${BLR} and r.id<>'R001'`);
    expect(await codeOf(O.addToCart(u, { dish_id: other.id }))).toBe("CART_RESTAURANT_CONFLICT"); expect((await O.viewCart(u)).items).toHaveLength(1);
  });
  it("adds, sets and removes quantities", async () => {
    const u = await user(); await O.addToCart(u, { dish_id: "D0001" });
    expect((await O.addToCart(u, { dish_id: "D0001", quantity: 2 })).items[0].quantity).toBe(3);
    expect((await O.addToCart(u, { dish_id: "D0001", quantity: 2, mode: "set" })).items[0].quantity).toBe(2);
    expect((await O.addToCart(u, { dish_id: "D0001", quantity: 0, mode: "set" })).items).toEqual([]);
  });
  it("applies a stated limit to the whole cart; profile budget only warns", async () => {
    const u = await user({ budget: 300 });
    const c = await O.addToCart(u, { dish_id: "D0001", max_total: 400 }); expect(c.warnings.map((w) => w.code)).toContain("OVER_PROFILE_BUDGET");
    expect(await codeOf(O.addToCart(u, { dish_id: "D0001" }))).toBe("HARD_LIMIT_EXCEEDED"); expect((await O.viewCart(u)).total).toBe(343);
    expect(await codeOf(O.preview(u, { max_total: 300 }))).toBe("HARD_LIMIT_EXCEEDED");
  });
  it("keeps allergens mentioned in conversation", async () => {
    const u = await user(); await O.addToCart(u, { dish_id: "D0001", avoid_allergens: ["peanuts"] });
    expect(await codeOf(O.addToCart(u, { dish_id: "D0010" }))).toBe("ALLERGEN_BLOCKED");
  });
});
describe("confirmation and placement", () => {
  const ready = async () => { const u = await user(); await O.addToCart(u, { dish_id: "D0001" }); return { u, p: await O.preview(u) }; };
  it("places once and rejects replay", async () => {
    const { u, p } = await ready(); const o = await O.place(u, p); expect(o).toMatchObject({ status: "placed", total: 343 });
    expect(await codeOf(O.place(u, p))).toBe("CONFIRMATION_USED"); expect((await O.viewCart(u)).items).toEqual([]);
  });
  it("concurrent placement creates one order", async () => {
    const { u, p } = await ready(); const r = await Promise.all([1, 2, 3, 4].map(() => codeOf(O.place(u, p))));
    expect(r.filter((x) => x === "OK")).toHaveLength(1); expect(await O.list(u)).toHaveLength(1);
  });
  it("rejects unknown and other users' confirmations", async () => {
    const { p } = await ready(); const other = await user();
    expect(await codeOf(O.place(other, p))).toBe("CONFIRMATION_INVALID"); expect(await codeOf(O.place(other, { confirmation_id: "conf_fake" }))).toBe("CONFIRMATION_INVALID");
  });
  it("expires after exactly five minutes", async () => {
    const a = await ready(); clock.advanceMinutes(4.99); expect(await codeOf(O.place(a.u, a.p))).toBe("OK");
    clock.set(DINNER); const b = await ready(); clock.advanceMinutes(5); expect(await codeOf(O.place(b.u, b.p))).toBe("CONFIRMATION_EXPIRED");
  });
  it("is invalidated by cart, address and price changes, even if the cart is changed back", async () => {
    const a = await ready(); await O.addToCart(a.u, { dish_id: "D0001" }); await O.addToCart(a.u, { dish_id: "D0001", quantity: 1, mode: "set" });
    expect(await codeOf(O.place(a.u, a.p))).toBe("CONFIRMATION_CART_MISMATCH");
    const b = await ready(); await s.auth.updateProfile(b.u, { address: "12 MG Road" }); expect(await codeOf(O.place(b.u, b.p))).toBe("CONFIRMATION_CART_MISMATCH");
    const c = await ready();
    try { await pool.query("update dishes set price=price+1 where id='D0001'"); expect(await codeOf(O.place(c.u, c.p))).toBe("CONFIRMATION_CART_MISMATCH"); }
    finally { await pool.query("update dishes set price=price-1 where id='D0001'"); }
  });
  it("rechecks safety and availability at placement", async () => {
    const run = async (on: string, off: string) => { const a = await ready(); try { await pool.query(on); return await codeOf(O.place(a.u, a.p)); } finally { await pool.query(off); } };
    expect(await run("update dishes set is_available=false where id='D0001'", "update dishes set is_available=true where id='D0001'")).toBe("DISH_UNAVAILABLE");
    expect(await run("update restaurants set is_open=false where id='R001'", "update restaurants set is_open=true where id='R001'")).toBe("RESTAURANT_CLOSED");
    const u = await user({ allergens: ["soy"] }); await O.addToCart(u, { dish_id: "D0001" }); const p = await O.preview(u);
    try { await pool.query("update dishes set allergens='{soy}' where id='D0001'"); expect(await codeOf(O.place(u, p))).toBe("ALLERGEN_BLOCKED"); }
    finally { await pool.query("update dishes set allergens='{}' where id='D0001'"); }
  });
  it("needs the second acknowledgement strictly above 2000", async () => {
    const u = await user();
    try {
      await pool.query("update dishes set price=1000 where id='D0001'");
      await O.addToCart(u, { dish_id: "D0001", quantity: 2 }); const p = await O.preview(u); expect(p).toMatchObject({ total: 2000, requires_big_order_ack: false }); expect(await codeOf(O.place(u, p))).toBe("OK");
      await pool.query("update dishes set price=2001 where id='D0001'");
      await O.addToCart(u, { dish_id: "D0001" }); const q = await O.preview(u); expect(q.requires_big_order_ack).toBe(true);
      expect(await codeOf(O.place(u, q))).toBe("BIG_ORDER_ACK_REQUIRED"); expect(await codeOf(O.place(u, { ...q, big_order_ack: true }))).toBe("OK");
    } finally { await pool.query("update dishes set price=343 where id='D0001'"); }
  });
  it("refuses an empty cart", async () => expect(await codeOf(O.preview(await user()))).toBe("CART_EMPTY"));
});
describe("flag_only hours", () => {
  it("allows out-of-hours orders with a warning but no other relaxation", async () => {
    const f = setup({ HOURS_MODE: "flag_only" }); f.clock.set("2026-12-22T03:00:00+05:30");
    const u = await f.user({ diet: "veg" }); const c = await f.s.orders.addToCart(u, { dish_id: "D0001" }); expect(c.warnings[0].code).toBe("OUTSIDE_OPENING_HOURS");
    expect(await codeOf(f.s.orders.addToCart(u, { dish_id: "D0002" }))).toBe("DIET_BLOCKED");
    expect(await codeOf(f.s.orders.addToCart(await f.user(), { dish_id: (await f.dish("r.id='R013'")).id }))).toBe("RESTAURANT_CLOSED");
    expect(await codeOf(f.s.orders.place(u, { confirmation_id: "x" }))).toBe("CONFIRMATION_INVALID"); await f.pool.end();
  });
});
describe("lifecycle", () => {
  const placed = async () => { const u = await user(); await O.addToCart(u, { dish_id: "D0001" }); return { u, o: await O.place(u, await O.preview(u)) }; };
  it("progresses in order to delivered", async () => {
    const { u, o } = await placed(); clock.advanceMinutes(1); expect((await O.track(u)).status).toBe("confirmed"); clock.advanceMinutes(2); expect((await O.track(u, o.order_id)).status).toBe("preparing");
    clock.advanceMinutes(200); const d = await O.track(u); expect(d.status).toBe("delivered"); expect(d.history.map((h) => h.status)).toEqual(["placed", "confirmed", "preparing", "out_for_delivery", "delivered"]);
  });
  it("cancels early only, and only for the owner", async () => {
    const a = await placed(); expect(await codeOf(O.cancel(await user(), a.o.order_id))).toBe("NOT_FOUND"); expect(await codeOf(O.track(await user(), a.o.order_id))).toBe("NOT_FOUND");
    expect((await O.cancel(a.u, a.o.order_id)).status).toBe("cancelled"); expect(await codeOf(O.cancel(a.u, a.o.order_id))).toBe("ORDER_NOT_CANCELLABLE");
    const b = await placed(); clock.advanceMinutes(3); expect(await codeOf(O.cancel(b.u, b.o.order_id))).toBe("ORDER_NOT_CANCELLABLE");
  });
});
