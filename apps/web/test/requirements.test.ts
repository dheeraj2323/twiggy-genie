import { describe, expect, it } from "vitest";
import type { Profile } from "../src/api.ts";
import { extractRequirements, requirementsToSearchParams } from "../src/lib/requirements.ts";

const baseProfile = (o: Partial<Profile> = {}): Profile => ({
  diet: "nonveg",
  allergens: [],
  city: "Bengaluru",
  budget: null,
  address: null,
  ...o,
});

describe("extractRequirements", () => {
  it("extracts the brief's example request into hard constraints and soft preferences", () => {
    const req = extractRequirements(
      "I need spicy chicken biryani under ₹300, with less masala.",
      baseProfile({ diet: "nonveg", city: "Hyderabad" }),
    );
    expect(req.hard.diet).toBe("nonveg");
    expect(req.hard.maxBudget).toBe(300);
    expect(req.hard.mustBeOpen).toBe(true);
    expect(req.hard.dishAvailable).toBe(true);
    expect(req.soft.requestedDish).toBe("Chicken Biryani");
    expect(req.soft.spicePreference).toBe("spicy");
    expect(req.soft.preparationPreferences).toContain("Less masala");
    expect(req.soft.preferredDiet).toBe("nonveg");
  });

  it("never loosens a stricter profile diet when text mentions meat", () => {
    const req = extractRequirements("chicken biryani please", baseProfile({ diet: "veg" }));
    expect(req.hard.diet).toBe("veg");
  });

  it("tightens hard diet when user asks for stricter diet than profile", () => {
    const req = extractRequirements("jain food, gluten free", baseProfile({ diet: "nonveg" }));
    expect(req.hard.diet).toBe("jain");
    expect(req.hard.allergens).toContain("gluten");
  });

  it("combines profile allergens with stated allergens and normalizes aliases", () => {
    const req = extractRequirements(
      "order something spicy under 300 that arrives in 30 minutes, no peanuts or milk",
      baseProfile({ diet: "veg", allergens: ["soy"] }),
    );
    expect(req.hard.allergens).toEqual(["dairy", "peanut", "soy"]);
    expect(req.hard.maxBudget).toBe(300);
    expect(req.hard.maxEta).toBe(30);
    expect(req.soft.spicePreference).toBe("spicy");
  });

  it("extracts preparation preferences and keeps them as soft preferences", () => {
    const req = extractRequirements(
      "light jain dinner with less oil, no onion and low sodium",
      baseProfile({ diet: "jain" }),
    );
    expect(req.soft.preparationPreferences).toEqual(expect.arrayContaining(["Less oil", "No onion/garlic", "Low sodium"]));
    expect(req.soft.mealType).toBe("light");
    expect(req.soft.spicePreference).toBe("mild");
  });

  it("extracts explicit restaurant name without guessing cuisine", () => {
    const req = extractRequirements("Order one paneer dish from Dosa House 41", baseProfile({ city: "Pune" }));
    expect(req.hard.restaurantName).toBe("Dosa House 41");
    expect(req.soft.requestedDish).toBe("Paneer");
    const params = requirementsToSearchParams(req, baseProfile({ city: "Pune" }));
    expect(params.query).toBe("Dosa House 41");
    expect(params.cuisine).toBeUndefined();
    expect(params.dish).toBe("Paneer");
  });

  it("extracts quantities from 'for two' and explicit counts", () => {
    expect(extractRequirements("chicken biryani for two", baseProfile()).soft.quantity).toBe(2);
    expect(extractRequirements("order 12 paneer biryanis for the office", baseProfile()).soft.quantity).toBe(12);
  });
});
