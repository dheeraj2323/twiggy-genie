import { describe, expect, it } from "vitest";
import type { Dish } from "../src/api.ts";
import { groupDishVariants, parseDishVariant } from "../src/lib/variants.ts";

const makeDish = (over: Partial<Dish>): Dish => ({
  dish_id: "D0001",
  name: "Veg Dum Biryani (Regular)",
  price: 228,
  veg_type: "veg",
  jain_friendly: false,
  spice_level: 2,
  allergens: [],
  rating: 4.3,
  eta_minutes: 25,
  orderable: true,
  warnings: [],
  ...over,
});

describe("variant parsing and grouping", () => {
  it("extracts base dish name and parenthesized variant accurately", () => {
    expect(parseDishVariant("Veg Dum Biryani (Regular)")).toEqual({
      baseName: "Veg Dum Biryani",
      variant: "Regular",
    });
    expect(parseDishVariant("Hyderabadi Chicken Biryani (Combo)")).toEqual({
      baseName: "Hyderabadi Chicken Biryani",
      variant: "Combo",
    });
    expect(parseDishVariant("Idli Sambar")).toEqual({
      baseName: "Idli Sambar",
      variant: null,
    });
  });

  it("groups variants sharing a base name while preserving exact dish_id and price", () => {
    const dishes: Dish[] = [
      makeDish({ dish_id: "D0084", name: "Veg Dum Biryani (Special)", price: 228 }),
      makeDish({ dish_id: "D0085", name: "Veg Dum Biryani (Large)", price: 286 }),
      makeDish({ dish_id: "D0080", name: "Veg Dum Biryani", price: 343 }),
      makeDish({ dish_id: "D0005", name: "Idli Sambar", price: 180 }),
    ];

    const groups = groupDishVariants(dishes);
    expect(groups).toHaveLength(2);

    const biryani = groups.find((g) => g.baseName === "Veg Dum Biryani")!;
    expect(biryani.variants.map((v) => v.label)).toEqual(["Standard", "Large", "Special"]);
    expect(biryani.variants.map((v) => v.dish.dish_id)).toEqual(["D0080", "D0085", "D0084"]);
    expect(biryani.variants.map((v) => v.dish.price)).toEqual([343, 286, 228]);
  });

  it("disambiguates duplicate same-name dishes and prioritizes orderable variants first", () => {
    const dishes: Dish[] = [
      makeDish({ dish_id: "D0003", name: "Rava Upma", price: 343, orderable: false }),
      makeDish({ dish_id: "D0004", name: "Rava Upma", price: 286, orderable: true }),
    ];

    const groups = groupDishVariants(dishes);
    expect(groups).toHaveLength(1);
    expect(groups[0].variants[0].dish.dish_id).toBe("D0004");
    expect(groups[0].variants[0].label).toBe("Standard #2");
    expect(groups[0].variants[1].dish.dish_id).toBe("D0003");
    expect(groups[0].variants[1].label).toBe("Standard #1");
  });
});
