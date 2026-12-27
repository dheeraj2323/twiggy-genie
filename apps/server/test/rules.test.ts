import { describe, expect, it } from "vitest";
import { cartHash, checkDish, checkRestaurant, dietAllows, isWithinHours, normalizeAllergens, normalizeCity, type Dish, type Restaurant } from "../src/domain/rules.ts";
const at = (t: string) => new Date(`2026-12-22T${t}:00+05:30`);
const dish = (o: Partial<Dish> = {}): Dish => ({ id: "D1", restaurant_id: "R1", name: "Test", veg_type: "veg", jain_friendly: true, spice_level: 1, allergens: [], price: 100, prep_minutes: 10, rating: 4, is_available: true, ...o });
const codes = (c: { blocked: { code: string }[] }) => c.blocked.map((b) => b.code);

describe("opening hours in IST", () => {
  it.each([["09:59", false], ["10:00", true], ["22:59", true], ["23:00", false], ["03:00", false]])("10:00-23:00 at %s is %s", (t, ok) => expect(isWithinHours("10:00-23:00", at(t))).toBe(ok));
  it.each([["17:59", false], ["18:00", true], ["23:59", true], ["00:00", true], ["01:59", true], ["02:00", false], ["12:00", false]])("18:00-02:00 at %s is %s", (t, ok) => expect(isWithinHours("18:00-02:00", at(t))).toBe(ok));
  it("fails closed on unreadable hours", () => expect(isWithinHours("late", at("12:00"))).toBe(false));
});
describe("diet matrix", () => {
  const veg = dish({ jain_friendly: false }), jain = dish(), egg = dish({ veg_type: "egg", jain_friendly: false }), meat = dish({ veg_type: "nonveg", jain_friendly: false });
  it.each([["veg", [true, true, false, false]], ["jain", [false, true, false, false]], ["eggetarian", [true, true, true, false]], ["nonveg", [true, true, true, true]]] as const)("%s", (d, want) => expect([veg, jain, egg, meat].map((x) => dietAllows(d, x))).toEqual(want));
  it("unknown diet fails closed", () => expect(dietAllows("vegan" as any, veg)).toBe(false));
});
describe("allergens", () => {
  it("blocks labelled allergens", () => expect(codes(checkDish({ diet: "nonveg", allergens: ["soy"] }, dish({ allergens: ["egg", "soy"] })))).toEqual(["ALLERGEN_BLOCKED"]));
  it("missing metadata is unverified and blocked, never safe", () => expect(codes(checkDish({ diet: "nonveg", allergens: ["soy"] }, dish({ allergens: null })))).toEqual(["ALLERGEN_UNVERIFIED"]));
  it("fish is not tracked: Fish Fry is blocked, other dishes carry a warning", () => {
    const p = { diet: "nonveg" as const, allergens: ["fish"] };
    expect(codes(checkDish(p, dish({ name: "Fish Fry" })))).toEqual(["ALLERGEN_BLOCKED"]);
    const other = checkDish(p, dish()); expect(other.blocked).toEqual([]); expect(other.warnings[0].code).toBe("ALLERGEN_UNVERIFIED");
  });
  it("normalises spellings", () => {
    expect(normalizeAllergens(["Peanuts", "tree nuts", "Milk", "eggs", "none"])).toEqual(["dairy", "egg", "peanut", "tree_nut"]);
    expect(normalizeAllergens(["nuts"])).toEqual(["peanut", "tree_nut"]);
  });
});
describe("restaurant checks", () => {
  const r: Restaurant = { id: "R1", name: "X", city: "Pune", cuisine: "Chinese", lat: 0, lng: 0, rating: 4, open_hours: "10:00-23:00", is_open: false, price_band: 1 };
  it("flag_only relaxes hours only", () => {
    expect(codes(checkRestaurant({ city: "Mumbai" }, r, at("03:00"), "flag_only"))).toEqual(["RESTAURANT_CLOSED", "OUT_OF_DELIVERY_AREA"]);
    const c = checkRestaurant({ city: "Pune" }, { ...r, is_open: true }, at("03:00"), "flag_only");
    expect(c.blocked).toEqual([]); expect(c.warnings[0].code).toBe("OUTSIDE_OPENING_HOURS");
    expect(codes(checkRestaurant({ city: "Pune" }, { ...r, is_open: true }, at("03:00"), "strict"))).toEqual(["OUTSIDE_OPENING_HOURS"]);
  });
});
it("cart hash ignores item order but not content or address", () => {
  const a = { dish_id: "A", quantity: 1, unit_price: 5 }, b = { dish_id: "B", quantity: 2, unit_price: 7 }, address = { label: "x", approximate: true, lat: 1, lng: 2 };
  const h = cartHash({ restaurantId: "R", items: [a, b], address });
  expect(cartHash({ restaurantId: "R", items: [b, a], address })).toBe(h);
  expect(cartHash({ restaurantId: "R", items: [a, { ...b, quantity: 3 }], address })).not.toBe(h);
  expect(cartHash({ restaurantId: "R", items: [a, b], address: { ...address, label: "221B Baker Street" } })).not.toBe(h);
});
it("normalises city names", () => { expect(normalizeCity("bangalore")).toBe("Bengaluru"); expect(normalizeCity("Paris")).toBeNull(); });
