import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { DishCard } from "../src/components/DishCard.tsx";
import { dishImage } from "../src/lib/imagery.ts";
import { buildBrowseRequirements, scoreDish } from "../src/lib/matchScore.ts";
import type { Dish, Profile, Restaurant } from "../src/api.ts";

it("covers every catalogue dish, with a distinct bundled JPEG for each base dish", () => {
  const rows: { name: string }[] = JSON.parse(readFileSync("data/twiggy_genie_v1/dishes.json", "utf8"));
  expect(rows).toHaveLength(3000);
  const assets = new Set<string>();
  for (const { name } of rows) {
    const expected = name.split(" (")[0].toLowerCase().replaceAll(" ", "-");
    const uri = dishImage(name);
    expect(uri, name).toBe("/images/dishes/" + expected + ".jpg");
    assets.add(uri!);
  }
  expect(assets.size).toBe(46);
  const hashes = new Set<string>();
  for (const path of assets) {
    const data = readFileSync("apps/web/public" + path);
    expect(data.readUInt16BE()).toBe(0xffd8);
    expect(data.readUInt16BE(data.length - 2)).toBe(0xffd9);
    hashes.add(createHash("sha256").update(data).digest("hex"));
  }
  expect(hashes.size).toBe(46);
});

const rice: Dish = { name: "Lemon Rice (Large)", dish_id: "D1", price: 231, veg_type: "veg",
  spice_level: 0, jain_friendly: true, rating: 4.8, eta_minutes: 32, allergens: ["peanut"],
  is_available: true, orderable: true, warnings: [] };
const restaurant: Restaurant = { restaurant_id: "R1", name: "Chaat Darbar 34", city: "Bengaluru",
  cuisine: "South Indian", rating: 4.6, open_hours: "10:00-23:00", price_band: 2,
  accepting_orders: true, blocked_reasons: [], dishes: [rice] };
const profile: Profile = { diet: "nonveg", city: "Bengaluru", allergens: [], budget: null, address: null };
function render(dish: Dish, p = profile) {
  const match = scoreDish(dish, restaurant, buildBrowseRequirements(p));
  return renderToStaticMarkup(<DishCard dish={dish} restaurantName={restaurant.name} cuisine={restaurant.cuisine} match={match} onAdd={() => {}} />);
}

it("renders rice, chicken and dosa as different dishes regardless of restaurant cuisine", () => {
  const html = render(rice);
  expect(html).toContain('src="/images/dishes/lemon-rice.jpg"');
  expect(html).not.toContain("dosa");
  expect(html).toContain("Vegetarian dish");
  expect(html).not.toContain("Fits Non-vegetarian requirement");
  expect(html).toContain("Contains: Peanut");
  expect(render(rice, { ...profile, allergens: ["peanut"] })).toContain("disabled");
  const chicken = render({ ...rice, name: "Chettinad Chicken (Large)", veg_type: "nonveg", jain_friendly: false });
  expect(chicken).toContain('src="/images/dishes/chettinad-chicken.jpg"');
  expect(chicken).not.toContain("lemon-rice");
  expect(dishImage("  Mysore   Masala Dosa (Regular) ")).toBe("/images/dishes/mysore-masala-dosa.jpg");
  expect(dishImage("Prawn Curry (Coastal) (Combo)")).toBe("/images/dishes/prawn-curry.jpg");
  expect(dishImage("Rava Upma", "Desserts")).toBe("/images/dishes/rava-upma.jpg");
});

it("does not pass off a cuisine photo or a partial name as an unknown dish", () => {
  for (const name of ["New dish", "Lemon Rice (Chicken)", "Special dosas", ""]) {
    const html = render({ ...rice, name });
    expect(html).not.toContain("<img");
    expect(html).toContain("Photo unavailable");
  }
});
