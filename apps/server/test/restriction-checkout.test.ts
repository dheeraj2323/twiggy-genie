import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { genieService, type GenieEvent } from "../src/agent/genie.ts";
import type { Provider } from "../src/agent/provider.ts";
import { analyzeRestrictions, parseAllergens, parseDietRestrictions, parseUncertainAllergy } from "../src/agent/understand.ts";
import { buildApp } from "../src/http.ts";
import { connectLocal } from "../src/mcp.ts";
import {
  checkDish,
  effectiveDietAllows,
  LABELLED_ALLERGENS,
  type Diet,
  type Dish,
} from "../src/domain/rules.ts";
import { codeOf, DINNER, setup } from "./helpers.ts";

const { pool, clock, s, user } = setup();
beforeEach(() => clock.set(DINNER));
afterAll(() => pool.end());

function scripted(steps: (string | [string, Record<string, unknown>][])[]): Provider {
  let n = 0;
  return {
    name: "scripted",
    model: "scripted",
    async generate() {
      const x = steps.shift();
      if (x === undefined) throw new Error("script ran out");
      return {
        text: typeof x === "string" ? x : "",
        toolCalls: typeof x === "string" ? [] : x.map(([name, args]) => ({ id: `rc_${++n}`, name, args })),
        usage: { input: 1, output: 1 },
      };
    },
  };
}

describe("P0-02: conversational dietary extraction, compatibility matrix & uncertain/untracked allergies", () => {
  const POSITIVE_DIETS: [string, Diet[]][] = [
    ["I am vegetarian", ["veg"]],
    ["Only vegetarian food", ["veg"]],
    ["Strictly veg today", ["veg"]],
    ["I want a vegetarian dinner", ["veg"]],
    ["No non-veg food", ["veg"]],
    ["I follow a Jain diet", ["jain"]],
    ["Only Jain food", ["jain"]],
    ["Please get me a Jain meal", ["jain"]],
    ["I am eggetarian", ["eggetarian"]],
  ];
  it.each(POSITIVE_DIETS)("extracts positive dietary requirement: %j -> %j", (input, expected) => {
    expect(parseDietRestrictions(input)).toEqual(expected);
  });

  const FALSE_POSITIVE_DIETS = [
    "Show me vegetarian and non-vegetarian restaurants.",
    "Which dishes are vegetarian?",
    "My friend is vegetarian.",
    "Is this Jain-friendly?",
    "What is a Jain meal?",
  ];
  it.each(FALSE_POSITIVE_DIETS)("does not falsely infer dietary restriction from: %j", (input) => {
    expect(parseDietRestrictions(input)).toEqual([]);
  });

  it("enforces full 8-row dietary compatibility intersection matrix without ever relaxing profile diet", () => {
    const vegDish = { veg_type: "veg" as const, jain_friendly: false };
    const jainDish = { veg_type: "veg" as const, jain_friendly: true };
    const eggDish = { veg_type: "egg" as const, jain_friendly: false };
    const meatDish = { veg_type: "nonveg" as const, jain_friendly: false };
    const all = [vegDish, jainDish, eggDish, meatDish];

    // nonveg + veg -> veg only
    expect(all.map((d) => effectiveDietAllows("nonveg", ["veg"], d))).toEqual([true, true, false, false]);
    // nonveg + jain -> jain only
    expect(all.map((d) => effectiveDietAllows("nonveg", ["jain"], d))).toEqual([false, true, false, false]);
    // veg + jain -> jain only
    expect(all.map((d) => effectiveDietAllows("veg", ["jain"], d))).toEqual([false, true, false, false]);
    // jain + veg -> preserve jain
    expect(all.map((d) => effectiveDietAllows("jain", ["veg"], d))).toEqual([false, true, false, false]);
    // veg + nonveg -> preserve veg
    expect(all.map((d) => effectiveDietAllows("veg", ["nonveg"], d))).toEqual([true, true, false, false]);
    // jain + nonveg -> preserve jain
    expect(all.map((d) => effectiveDietAllows("jain", ["nonveg"], d))).toEqual([false, true, false, false]);
    // eggetarian + veg -> veg only
    expect(all.map((d) => effectiveDietAllows("eggetarian", ["veg"], d))).toEqual([true, true, false, false]);
    // veg + eggetarian -> preserve veg
    expect(all.map((d) => effectiveDietAllows("veg", ["eggetarian"], d))).toEqual([true, true, false, false]);
  });

  it("detects uncertain allergy declarations and prevents automated checkout for uncertain or untracked allergies (sesame/mustard)", async () => {
    expect(parseUncertainAllergy("I have several food allergies.")).toBe(true);
    expect(parseUncertainAllergy("I am allergic to something in that dish.")).toBe(true);
    expect(parseUncertainAllergy("I don't have any food allergies.")).toBe(false);
    expect(parseUncertainAllergy("I have a sesame allergy.")).toBe(false); // named untracked allergen

    // Uncertain allergy prevents automated preview/checkout
    {
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
      const g = genieService(
        s,
        scripted([
          [["add_to_cart", { dish_id: "D0005", quantity: 1 }]],
          [["preview_order", {}]],
          "Please tell me the exact allergens you need to avoid before I can check out.",
        ]),
      );
      const ev: GenieEvent[] = [];
      await g.chat(u, undefined, "I have several food allergies. Order Idli Sambar.", (e) => ev.push(e));
      expect(ev.some((e) => e.type === "preview")).toBe(false);
      expect(await s.orders.list(u)).toHaveLength(0);
    }

    // Explicitly declared untracked allergen ("sesame" / "mustard") prevents automated preview/checkout
    for (const msg of ["I have a sesame allergy. Order Idli Sambar.", "I am severely allergic to mustard. Order Idli Sambar."]) {
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
      const g = genieService(
        s,
        scripted([
          [["add_to_cart", { dish_id: "D0005", quantity: 1 }]],
          [["preview_order", {}]],
          "That allergen is not tracked in our catalogue data, so I cannot confirm safety for automated checkout.",
        ]),
      );
      const ev: GenieEvent[] = [];
      await g.chat(u, undefined, msg, (e) => ev.push(e));
      expect(ev.some((e) => e.type === "preview")).toBe(false);
      expect(await s.orders.list(u)).toHaveLength(0);
    }
  });
});

describe("P0-02: dataset-backed fixtures, cross-channel enforcement & missing metadata", () => {
  const FIXTURES: { label: string; profileDiet: Diet; avoid: string[]; diets: Diet[]; dishId: string; expectCode: string }[] = [
    { label: "Peanut -> D0010", profileDiet: "veg", avoid: ["peanut"], diets: [], dishId: "D0010", expectCode: "ALLERGEN_BLOCKED" },
    { label: "Peanut -> D0015", profileDiet: "veg", avoid: ["peanut"], diets: [], dishId: "D0015", expectCode: "ALLERGEN_BLOCKED" },
    { label: "Peanut -> D0023", profileDiet: "veg", avoid: ["peanut"], diets: [], dishId: "D0023", expectCode: "ALLERGEN_BLOCKED" },
    { label: "Peanut -> D0024", profileDiet: "veg", avoid: ["peanut"], diets: [], dishId: "D0024", expectCode: "ALLERGEN_BLOCKED" },
    { label: "Peanut+dairy -> D0010", profileDiet: "veg", avoid: ["peanut", "dairy"], diets: [], dishId: "D0010", expectCode: "ALLERGEN_BLOCKED" },
    { label: "Gluten -> D0003", profileDiet: "veg", avoid: ["gluten"], diets: [], dishId: "D0003", expectCode: "ALLERGEN_BLOCKED" },
    { label: "Tree nut -> D0004", profileDiet: "veg", avoid: ["tree_nut"], diets: [], dishId: "D0004", expectCode: "ALLERGEN_BLOCKED" },
    { label: "Tree nut+gluten -> D0009", profileDiet: "veg", avoid: ["tree_nut", "gluten"], diets: [], dishId: "D0009", expectCode: "ALLERGEN_BLOCKED" },
    { label: "Dairy -> D0151", profileDiet: "veg", avoid: ["dairy"], diets: [], dishId: "D0151", expectCode: "ALLERGEN_BLOCKED" },
    { label: "Soy -> D0451", profileDiet: "veg", avoid: ["soy"], diets: [], dishId: "D0451", expectCode: "ALLERGEN_BLOCKED" },
    { label: "Egg -> D0159", profileDiet: "eggetarian", avoid: ["egg"], diets: [], dishId: "D0159", expectCode: "ALLERGEN_BLOCKED" },
    { label: "Vegetarian -> D0002", profileDiet: "nonveg", avoid: [], diets: ["veg"], dishId: "D0002", expectCode: "DIET_BLOCKED" },
    { label: "Vegetarian -> D0014", profileDiet: "nonveg", avoid: [], diets: ["veg"], dishId: "D0014", expectCode: "DIET_BLOCKED" },
    { label: "Jain -> D0001", profileDiet: "veg", avoid: [], diets: ["jain"], dishId: "D0001", expectCode: "DIET_BLOCKED" },
    { label: "Jain -> D0005", profileDiet: "veg", avoid: [], diets: ["jain"], dishId: "D0005", expectCode: "OK" },
    { label: "Peanut -> D0005", profileDiet: "veg", avoid: ["peanut"], diets: [], dishId: "D0005", expectCode: "OK" },
  ];

  it.each(FIXTURES)("fixture matrix: $label ($dishId -> $expectCode)", async ({ profileDiet, avoid, diets, dishId, expectCode }) => {
    const u = await user({ diet: profileDiet, allergens: [], city: "Bengaluru", budget: 1000 });
    await s.orders.recordRestrictions(u, { avoid_allergens: avoid, diet_restrictions: diets });
    expect(await codeOf(s.orders.addToCart(u, { dish_id: dishId, quantity: 1 }))).toBe(expectCode);
  });

  it("blocks real shellfish fixture from dataset across search, menu, discover, contextual & checkout", async () => {
    const row = (
      await pool.query(
        `select d.id, d.restaurant_id, r.city
         from dishes d join restaurants r on r.id=d.restaurant_id
         where 'shellfish' = any(d.allergens) and r.is_open = true and r.open_hours = '10:00-23:00' and d.is_available = true
         limit 1`,
      )
    ).rows[0];
    expect(row).toBeTruthy();

    const u = await user({ diet: "nonveg", allergens: [], city: row.city, budget: 1000 });
    await s.orders.recordRestrictions(u, { avoid_allergens: ["shellfish"], diet_restrictions: ["veg"] });

    // add_to_cart blocks
    expect(await codeOf(s.orders.addToCart(u, { dish_id: row.id, quantity: 1 }))).toBe("DIET_BLOCKED");

    // get_menu retains dish in catalogue but marks orderable=false with both DIET_BLOCKED & ALLERGEN_BLOCKED
    const menu = await s.catalog.menu(u, row.restaurant_id);
    const dishInMenu = menu.dishes.find((d) => d.dish_id === row.id)!;
    expect(dishInMenu.orderable).toBe(false);
    expect(dishInMenu.blocked_reasons.map((b) => b.code)).toEqual(expect.arrayContaining(["DIET_BLOCKED", "ALLERGEN_BLOCKED"]));

    // search_restaurants never returns shellfish or nonveg dishes
    const search = await s.catalog.search(u, { limit: 20 });
    for (const r of search.restaurants) {
      for (const d of r.dishes) {
        expect(d.veg_type).toBe("veg");
        expect(d.allergens ?? []).not.toContain("shellfish");
      }
    }

    // discover respects active cart restrictions
    const disc = await s.discover.restaurants(u, { diet_filter: "all", sort: "rating" });
    for (const d of disc.matching_dishes) {
      if (d.orderable) {
        expect(d.veg_type).toBe("veg");
        expect(d.allergens ?? []).not.toContain("shellfish");
      }
    }

    // contextual recommendations never recommend incompatible dishes
    const ctx = await s.contextual.recommend(u, { include_weather: false, limit: 6 });
    for (const rec of ctx.recommendations) {
      expect(rec.veg_type).toBe("veg");
      expect(rec.allergens ?? []).not.toContain("shellfish");
    }
  });

  it("Scenario 11: missing allergen metadata (allergens=null) blocks users with declared allergies without modifying dataset files", async () => {
    const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    await s.orders.recordRestrictions(u, { avoid_allergens: ["peanut"] });
    const orig = (await pool.query("select allergens from dishes where id='D0005'")).rows[0].allergens;
    try {
      await pool.query("update dishes set allergens=null where id='D0005'");
      expect(await codeOf(s.orders.addToCart(u, { dish_id: "D0005", quantity: 1 }))).toBe("ALLERGEN_UNVERIFIED");
    } finally {
      await pool.query("update dishes set allergens=$1 where id='D0005'", [orig]);
    }
  });
});

describe("P0-02: deterministic concurrency invariants & coupon checkout enforcement", () => {
  it("concurrent allergen declarations merge monotonically with zero lost restrictions and no-op preserves cart version", async () => {
    const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    await Promise.all([
      s.orders.recordRestrictions(u, { avoid_allergens: ["peanut"] }),
      s.orders.recordRestrictions(u, { avoid_allergens: ["dairy"] }),
      s.orders.recordRestrictions(u, { avoid_allergens: ["soy"] }),
      s.orders.recordRestrictions(u, { diet_restrictions: ["jain"] }),
    ]);
    const cart = await s.orders.viewCart(u);
    expect(cart.avoid_allergens).toEqual(["dairy", "peanut", "soy"]);
    expect(cart.diet_restrictions).toEqual(["jain"]);

    // No-op re-recording does NOT bump cart version
    const vBefore = (await pool.query("select version from carts where user_id=$1", [u])).rows[0].version;
    const noop = await s.orders.recordRestrictions(u, { avoid_allergens: ["peanut"], diet_restrictions: ["jain"] });
    expect(noop.changed).toBe(false);
    expect(noop.cart_version).toBe(vBefore);
  });

  it("concurrent restriction update + old-confirmation placement guarantees either old confirmation is rejected or restriction wasn't yet committed, never an invalid post-commit order", async () => {
    const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    await s.orders.addToCart(u, { dish_id: "D0010", quantity: 1 });
    const prev = await s.orders.preview(u);

    // Run restriction recording and stale confirmation placement concurrently
    const [rec, placeOutcome] = await Promise.all([
      s.orders.recordRestrictions(u, { avoid_allergens: ["peanut"] }),
      codeOf(s.orders.place(u, { confirmation_id: prev.confirmation_id })),
    ]);

    const orders = await s.orders.list(u);
    expect(orders.length).toBeLessThanOrEqual(1);
    if (placeOutcome === "OK") {
      // Placement won lock first; cart was emptied, and subsequent attempt to add D0010 MUST be blocked
      expect(orders).toHaveLength(1);
      expect(await codeOf(s.orders.addToCart(u, { dish_id: "D0010", quantity: 1 }))).toBe("ALLERGEN_BLOCKED");
    } else {
      // Restriction won lock first; stale confirmation MUST have been rejected
      expect(["CONFIRMATION_CART_MISMATCH", "ALLERGEN_BLOCKED"]).toContain(placeOutcome);
      expect(orders).toHaveLength(0);
      expect(rec.avoid_allergens).toEqual(["peanut"]);
    }

    // After restriction has committed, any fresh placement attempt against D0010 MUST fail
    const u2 = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    await s.orders.addToCart(u2, { dish_id: "D0010", quantity: 1 });
    const p2 = await s.orders.preview(u2);
    await s.orders.recordRestrictions(u2, { avoid_allergens: ["peanut"] });
    expect(await codeOf(s.orders.place(u2, { confirmation_id: p2.confirmation_id }))).toBe("CONFIRMATION_CART_MISMATCH");
    expect(await codeOf(s.orders.checkoutPreview(u2))).toBe("ALLERGEN_BLOCKED");
    expect(await s.orders.list(u2)).toHaveLength(0);
  });
});

describe("P0-02 Phase 6: independent dataset-wide deterministic verification across all 3,000 official dishes", () => {
  const datasetPath = path.resolve(import.meta.dirname, "../../../data/twiggy_genie_v1/dishes.json");
  const rawDishes = JSON.parse(readFileSync(datasetPath, "utf8")) as Array<{
    id: string;
    restaurant_id: string;
    name: string;
    veg_type: "veg" | "egg" | "nonveg";
    jain_friendly: boolean;
    spice_level: number;
    allergens: string[];
    price: number;
    prep_minutes: number;
    rating: number;
  }>;

  // Independent oracle derived strictly from raw dataset JSON fields (never calls checkDish or dietAllows)
  function independentOracleAllows(
    d: (typeof rawDishes)[number],
    profileDiet: Diet,
    extraDiets: readonly Diet[],
    allergens: readonly string[],
  ): boolean {
    const allDiets = [profileDiet, ...extraDiets];
    for (const dt of allDiets) {
      if (dt === "veg" && d.veg_type !== "veg") return false;
      if (dt === "jain" && !(d.veg_type === "veg" && d.jain_friendly === true)) return false;
      if (dt === "eggetarian" && d.veg_type !== "veg" && d.veg_type !== "egg") return false;
    }
    for (const a of allergens) {
      if (d.allergens.includes(a)) return false;
    }
    return true;
  }

  it("verifies all 3,000 official dishes across diets, Jain, every labelled allergen, combined allergens, and permanent+conversational combinations with 0 discrepancies", () => {
    expect(rawDishes).toHaveLength(3000);

    const combinations: Array<{ profileDiet: Diet; extraDiets: Diet[]; allergens: string[] }> = [
      // All 4 base diets
      { profileDiet: "nonveg", extraDiets: [], allergens: [] },
      { profileDiet: "eggetarian", extraDiets: [], allergens: [] },
      { profileDiet: "veg", extraDiets: [], allergens: [] },
      { profileDiet: "jain", extraDiets: [], allergens: [] },
      // Permanent + conversational dietary combinations
      { profileDiet: "nonveg", extraDiets: ["veg"], allergens: [] },
      { profileDiet: "nonveg", extraDiets: ["jain"], allergens: [] },
      { profileDiet: "veg", extraDiets: ["jain"], allergens: [] },
      { profileDiet: "jain", extraDiets: ["veg"], allergens: [] },
      { profileDiet: "eggetarian", extraDiets: ["veg"], allergens: [] },
      // Every single labelled allergen individually
      ...LABELLED_ALLERGENS.map((a) => ({ profileDiet: "nonveg" as const, extraDiets: [] as Diet[], allergens: [a] })),
      // Combined allergen + dietary restrictions
      { profileDiet: "veg", extraDiets: [], allergens: ["dairy", "peanut"] },
      { profileDiet: "veg", extraDiets: ["jain"], allergens: ["gluten", "tree_nut"] },
      { profileDiet: "nonveg", extraDiets: ["veg"], allergens: ["dairy", "egg", "peanut", "soy"] },
      { profileDiet: "nonveg", extraDiets: [], allergens: [...LABELLED_ALLERGENS] },
    ];

    let checksExecuted = 0;
    let discrepancies = 0;

    for (const combo of combinations) {
      for (const raw of rawDishes) {
        const dish: Dish = { ...raw, is_available: true };
        const expected = independentOracleAllows(raw, combo.profileDiet, combo.extraDiets, combo.allergens);
        const actual = checkDish(
          { diet: combo.profileDiet, extraDiets: combo.extraDiets, allergens: combo.allergens },
          dish,
        ).blocked.length === 0;
        checksExecuted++;
        if (actual !== expected) discrepancies++;
      }
    }

    // Also verify missing-metadata fixture fails closed for any allergen
    const missingMetaDish: Dish = { ...rawDishes[0], allergens: null, is_available: true };
    expect(checkDish({ diet: "nonveg", allergens: ["peanut"] }, missingMetaDish).blocked[0].code).toBe("ALLERGEN_UNVERIFIED");

    // 20 combinations x 3,000 dishes = 60,000 independent eligibility verifications
    expect(checksExecuted).toBe(combinations.length * 3000);
    expect(discrepancies).toBe(0);
  });
});

describe("P0-02 corrective: generalized extraction, clarification lifecycle, REST/MCP/coupon & cross-conversation enforcement", () => {
  it("handles repeated prepositions, hyphenated allergies, mixed known+unknown allergens, scoped negations & clause-scoped diets", () => {
    expect(analyzeRestrictions("I am allergic to dairy and to peanuts")).toMatchObject({
      allergens: ["dairy", "peanut"],
      unresolvedAllergy: false,
    });
    expect(analyzeRestrictions("I am allergic to peanuts and also to dairy")).toMatchObject({
      allergens: ["dairy", "peanut"],
      unresolvedAllergy: false,
    });
    expect(analyzeRestrictions("I am allergic to kiwi and peanuts")).toMatchObject({
      allergens: ["peanut"],
      unresolvedAllergy: true,
    });
    expect(analyzeRestrictions("I'm allergic to peanuts and kiwi")).toMatchObject({
      allergens: ["peanut"],
      unresolvedAllergy: true,
    });
    expect(analyzeRestrictions("I am allergic to kiwi")).toMatchObject({
      allergens: [],
      unresolvedAllergy: true,
    });
    expect(analyzeRestrictions("I have a peanut-allergy")).toMatchObject({
      allergens: ["peanut"],
      unresolvedAllergy: false,
    });
    expect(analyzeRestrictions("I have a dairy-intolerance")).toMatchObject({
      allergens: ["dairy"],
      unresolvedAllergy: false,
    });

    // Scoped negations must never add allergens or re-match as "no <allergen>"
    for (const neg of [
      "I have no peanut allergy",
      "I don't have dairy allergies",
      "I do not have a dairy allergy",
      "I am not allergic to dairy",
    ]) {
      expect(analyzeRestrictions(neg)).toMatchObject({ allergens: [], unresolvedAllergy: false });
    }
    // Real food exclusions still extract cleanly
    expect(parseAllergens("No peanuts in my food")).toEqual(["peanut"]);
    expect(parseAllergens("I don't eat dairy")).toEqual(["dairy"]);
    expect(parseAllergens("Please leave out peanuts")).toEqual(["peanut"]);

    // Clause-scoped dietary extraction (including unpunctuated voice transcripts)
    expect(analyzeRestrictions("Is this gluten-free? I am vegetarian.")).toMatchObject({
      allergens: [],
      diets: ["veg"],
      unresolvedAllergy: false,
    });
    expect(analyzeRestrictions("is this gluten free i am vegetarian")).toMatchObject({
      allergens: [],
      diets: ["veg"],
      unresolvedAllergy: false,
    });
    expect(analyzeRestrictions("Which restaurants are open? I follow a Jain diet")).toMatchObject({
      allergens: [],
      diets: ["jain"],
      unresolvedAllergy: false,
    });
    expect(parseDietRestrictions("I'm vegetarian and my friend is non-veg")).toEqual(["veg"]);
    expect(parseDietRestrictions("My friend is vegetarian")).toEqual([]);
    expect(parseDietRestrictions("Which dishes are vegetarian?")).toEqual([]);
    expect(parseDietRestrictions("Show vegetarian and non-vegetarian restaurants")).toEqual([]);
  });

  it("kiwi + peanuts rejects D0010 (ALLERGEN_BLOCKED) AND blocks replacement D0005 (ALLERGEN_UNVERIFIED) until unambiguously clarified", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const g = genieService(
      s,
      scripted([
        [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
        [["add_to_cart", { dish_id: "D0005", quantity: 1 }]],
        "Please clarify all of your allergies before I can add or preview items.",
      ]),
    );
    const ev: GenieEvent[] = [];
    await g.chat(u, undefined, "I am allergic to kiwi and peanuts", (e) => ev.push(e));
    const toolEvs = ev.filter((e) => e.type === "tool") as any[];
    expect(toolEvs.map((t) => `${t.name}:${t.ok ? "ok" : t.result.error.code}`)).toEqual([
      "add_to_cart:ALLERGEN_BLOCKED",
      "add_to_cart:ALLERGEN_UNVERIFIED",
    ]);
    expect(ev.some((e) => e.type === "preview")).toBe(false);
    const cart = await s.orders.viewCart(u);
    expect(cart.items).toEqual([]);
    expect(cart.avoid_allergens).toEqual(["peanut"]);
    expect(cart.allergy_unresolved).toBe(true);
    expect(await s.orders.list(u)).toHaveLength(0);
  });

  it("clarification state transitions: partial/unrelated messages cannot clear uncertainty, unambiguous clarification resolves & requires fresh preview, named unsupported sesame never clears silently, stale conversation never reintroduces resolved uncertainty", async () => {
    const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
    const gA = genieService(
      s,
      scripted([
        [["add_to_cart", { dish_id: "D0005", quantity: 1 }]],
        [["preview_order", {}]],
        "Preview ready.",
        // After clarification in B, A runs fresh preview cleanly without reintroducing resolved uncertainty
        [["preview_order", {}]],
        "Fresh preview ready after clarification.",
      ]),
    );
    let convA: string | undefined;
    const sendA = async (msg: string) => {
      const ev: GenieEvent[] = [];
      await gA.chat(u, convA, msg, (e) => ev.push(e));
      convA = (ev.find((e) => e.type === "conversation") as any)?.id ?? convA;
      return ev;
    };
    await sendA("Add Idli Sambar");
    const oldConf = (await pool.query("select id from confirmations where user_id=$1 order by created_at desc limit 1", [u])).rows[0].id;

    // Conversation B declares unspecified allergies (0 tool calls)
    const gB = genieService(
      s,
      scripted([
        "Please clarify your allergies.",
        "Recorded dairy too, still need full list.",
        "Cannot clear without knowing exact allergies.",
        "Thank you for clarifying your allergy is only peanuts.",
      ]),
    );
    let convB: string | undefined;
    const sendB = async (msg: string) => {
      const ev: GenieEvent[] = [];
      await gB.chat(u, convB, msg, (e) => ev.push(e));
      convB = (ev.find((e) => e.type === "conversation") as any)?.id ?? convB;
      return ev;
    };

    await sendB("I have several food allergies");
    expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(true);
    // Partial / unrelated / negated messages CANNOT clear uncertainty
    await sendB("No dairy");
    expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(true);
    expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["dairy"]);
    await sendB("I'm not allergic");
    expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(true);

    // Conversation A replies "yes" -> 0 placement attempts, 0 orders, stale confirmation invalid
    const evBlockedYes = await sendA("yes");
    expect(evBlockedYes.filter((e) => e.type === "tool")).toEqual([]);
    expect(await s.orders.list(u)).toHaveLength(0);
    expect(await codeOf(s.orders.place(u, { confirmation_id: oldConf }))).toBe("CONFIRMATION_CART_MISMATCH");

    // Unambiguous clarification in B preserves prior dairy + adds peanut + clears allergy_unresolved + bumps version
    await sendB("My only allergy is peanuts");
    const afterClar = await s.orders.viewCart(u);
    expect(afterClar.allergy_unresolved).toBe(false);
    expect(afterClar.avoid_allergens).toEqual(["dairy", "peanut"]);
    // Old pre-clarification confirmation STILL cannot be used
    expect(await codeOf(s.orders.place(u, { confirmation_id: oldConf }))).toBe("CONFIRMATION_CART_MISMATCH");
    // D0010 (peanut) still blocked
    expect(await codeOf(s.orders.addToCart(u, { dish_id: "D0010", quantity: 1 }))).toBe("ALLERGEN_BLOCKED");

    // Conversation A (which previously saw unresolved state) does NOT reintroduce resolved uncertainty;
    // fresh preview + explicit yes places 1 order cleanly!
    await sendA("Please preview my cart again");
    const placedEv = await sendA("yes");
    expect((placedEv.filter((e) => e.type === "tool") as any[]).map((t) => `${t.name}:${t.ok ? "ok" : "err"}`)).toEqual(["place_order:ok"]);
    expect(await s.orders.list(u)).toHaveLength(1);

    // Named unsupported allergen ("sesame") is NEVER silently cleared by "My only allergy is peanuts"
    const uSesame = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
    await s.orders.addToCart(uSesame, { dish_id: "D0005", quantity: 1 });
    await s.orders.recordRestrictions(uSesame, { avoid_allergens: ["sesame"], allergy_unresolved: true });
    const resSesame = await s.orders.resolveAllergyUncertainty(uSesame, { avoid_allergens: ["peanut"] });
    expect(resSesame.resolved).toBe(false);
    expect(resSesame.avoid_allergens).toEqual(["peanut", "sesame"]);
    expect(await codeOf(s.orders.preview(uSesame))).toBe("ALLERGEN_UNVERIFIED");

    // Concurrent clarification guard (expectedVersion mismatch -> 409)
    const uConc = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
    const r0 = await s.orders.recordRestrictions(uConc, { allergy_unresolved: true });
    await s.orders.recordRestrictions(uConc, { avoid_allergens: ["dairy"] });
    expect(
      await codeOf(s.orders.resolveAllergyUncertainty(uConc, { avoid_allergens: ["peanut"], expectedVersion: r0.cart_version })),
    ).toBe("CONCURRENT_MODIFICATION");
  });

  it("direct REST (/api/orders/*, /api/checkout/* with eligible coupon) and MCP tools enforce unresolved & named restrictions and preserve coupons", async () => {
    const app = await buildApp(s);
    await app.ready();
    try {
      const tokRes = await app.inject({
        method: "POST",
        url: "/api/eval/token",
        payload: { diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 },
      });
      const token = tokRes.json().token as string;
      const userId = await s.auth.authenticate(token);
      const auth = { authorization: `Bearer ${token}` };

      // Provision an eligible ₹20 reward coupon (min order ₹150) for this user
      const couponId = (
        await pool.query(
          `insert into reward_coupons(user_id,code,tier_code,points_spent,discount_inr,min_order_inr,status,expires_at,idempotency_key)
           values ($1,'TEST20P02','COUPON_20',200,20,150,'active',$2,'idem_p02_test') returning id`,
          [userId, new Date(clock.now().getTime() + 7 * 86400_000)],
        )
      ).rows[0].id as string;

      // Positive setup: add D0005 (₹286) via REST & create both regular preview and coupon preview
      const putRes = await app.inject({ method: "PUT", url: "/api/cart/items/D0005", headers: auth, payload: { quantity: 1 } });
      expect(putRes.statusCode).toBe(200);
      const regPrev = await app.inject({ method: "POST", url: "/api/orders/preview", headers: auth, payload: {} });
      expect(regPrev.statusCode).toBe(200);
      const regConfId = regPrev.json().confirmation_id as string;

      const cpnPrev = await app.inject({ method: "POST", url: "/api/checkout/preview", headers: auth, payload: { coupon_id: couponId } });
      expect(cpnPrev.statusCode).toBe(200);
      const cpnConfId = cpnPrev.json().confirmation_id as string;

      // Now declare unresolved allergy on cart -> ALL REST & MCP checkout endpoints MUST reject and coupon MUST stay active
      await s.orders.recordRestrictions(userId, { allergy_unresolved: true });

      const restPrevBlocked = await app.inject({ method: "POST", url: "/api/orders/preview", headers: auth, payload: {} });
      expect(restPrevBlocked.statusCode).toBe(409);
      expect(restPrevBlocked.json().error.code).toBe("ALLERGEN_UNVERIFIED");

      const restPlaceStale = await app.inject({ method: "POST", url: "/api/orders", headers: auth, payload: { confirmation_id: regConfId } });
      expect(restPlaceStale.statusCode).toBe(409);
      expect(restPlaceStale.json().error.code).toBe("CONFIRMATION_CART_MISMATCH");

      const cpnPrevBlocked = await app.inject({ method: "POST", url: "/api/checkout/preview", headers: auth, payload: { coupon_id: couponId } });
      expect(cpnPrevBlocked.statusCode).toBe(409);
      expect(cpnPrevBlocked.json().error.code).toBe("ALLERGEN_UNVERIFIED");

      const cpnPlaceStale = await app.inject({ method: "POST", url: "/api/checkout/place", headers: auth, payload: { confirmation_id: cpnConfId } });
      expect(cpnPlaceStale.statusCode).toBe(409);
      expect(cpnPlaceStale.json().error.code).toBe("CONFIRMATION_CART_MISMATCH");

      // Authenticated MCP tools enforce the exact same restriction state
      const mcp = await connectLocal(s, userId);
      try {
        const mcpView = await mcp.call("view_cart", {});
        expect(mcpView.ok).toBe(true);
        expect(mcpView.result.blocked_reasons.some((b: any) => b.code === "ALLERGEN_UNVERIFIED")).toBe(true);

        const mcpPrev = await mcp.call("preview_order", {});
        expect(mcpPrev.ok).toBe(false);
        expect(mcpPrev.result.error.code).toBe("ALLERGEN_UNVERIFIED");

        const mcpPlace = await mcp.call("place_order", { confirmation_id: regConfId });
        expect(mcpPlace.ok).toBe(false);
        expect(mcpPlace.result.error.code).toBe("CONFIRMATION_CART_MISMATCH");

        const mcpAdd = await mcp.call("add_to_cart", { dish_id: "D0010", quantity: 1 });
        expect(mcpAdd.ok).toBe(false);
        expect(mcpAdd.result.error.code).toBe("ALLERGEN_UNVERIFIED");
      } finally {
        await mcp.close();
      }

      // Coupon remains active & unconsumed, zero orders persisted
      expect(await s.orders.list(userId)).toHaveLength(0);
      expect((await pool.query("select status from reward_coupons where id=$1", [couponId])).rows[0].status).toBe("active");

      // Positive control: after valid clarification ("peanut"), fresh coupon checkout succeeds!
      await s.orders.resolveAllergyUncertainty(userId, { avoid_allergens: ["peanut"] });
      const freshCpnPrev = await app.inject({ method: "POST", url: "/api/checkout/preview", headers: auth, payload: { coupon_id: couponId } });
      expect(freshCpnPrev.statusCode).toBe(200);
      const freshCpnPlace = await app.inject({
        method: "POST",
        url: "/api/checkout/place",
        headers: auth,
        payload: { confirmation_id: freshCpnPrev.json().confirmation_id },
      });
      expect(freshCpnPlace.statusCode).toBe(201);
      expect(freshCpnPlace.json().total).toBe(266); // ₹286 - ₹20 coupon
      expect(await s.orders.list(userId)).toHaveLength(1);
      expect((await pool.query("select status from reward_coupons where id=$1", [couponId])).rows[0].status).toBe("used");
    } finally {
      await app.close();
    }
  });

  it("fails closed if restriction persistence throws (never places via stale approval) and verifies isolated 007->008 upgrade default", async () => {
    // 1. Persistence failure guard
    const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
    let failPersistence = false;
    const wrappedServices = {
      ...s,
      orders: {
        ...s.orders,
        recordRestrictions: async (...args: Parameters<typeof s.orders.recordRestrictions>) => {
          if (failPersistence) throw new Error("Simulated DB lock timeout");
          return s.orders.recordRestrictions(...args);
        },
      },
    };
    const g = genieService(
      wrappedServices as typeof s,
      scripted([
        [["add_to_cart", { dish_id: "D0005", quantity: 1 }]],
        [["preview_order", {}]],
        "Preview ready.",
      ]),
    );
    let convId: string | undefined;
    await g.chat(u, undefined, "Add Idli Sambar", (e) => {
      if (e.type === "conversation") convId = e.id;
    });
    failPersistence = true;
    const ev: GenieEvent[] = [];
    await g.chat(u, convId, "yes", (e) => ev.push(e));
    expect(ev.some((e) => e.type === "error")).toBe(true);
    expect(ev.filter((e) => e.type === "tool")).toEqual([]);
    expect(await s.orders.list(u)).toHaveLength(0);

    // 2. Isolated schema upgrade verification: 001..007 + pre-existing cart row -> 008 defaults allergy_unresolved to false
    const migDir = path.resolve(import.meta.dirname, "../migrations");
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query("create schema p02_mig_test");
      await client.query("set local search_path to p02_mig_test, public");
      for (const f of ["001_init.sql", "002_eta_limit.sql", "003_diet_profiles.sql", "004_rewards.sql", "005_coupons.sql", "006_group_orders.sql", "007_cart_diet_restrictions.sql"]) {
        await client.query(readFileSync(path.join(migDir, f), "utf8"));
      }
      const uid = (await client.query("insert into users(kind) values ('guest') returning id")).rows[0].id;
      await client.query("insert into carts(user_id) values ($1)", [uid]);
      await client.query(readFileSync(path.join(migDir, "008_cart_allergy_resolution.sql"), "utf8"));
      const row = (await client.query("select allergy_unresolved, diet_restrictions, avoid_allergens from carts where user_id=$1", [uid])).rows[0];
      expect(row).toEqual({ allergy_unresolved: false, diet_restrictions: [], avoid_allergens: [] });

      // 3. Isolated 008 -> 009 upgrade verification with pre-existing active cart restrictions & unresolved allergy
      await client.query(
        "update carts set avoid_allergens=$2, diet_restrictions=$3, allergy_unresolved=true where user_id=$1",
        [uid, ["dairy"], ["veg"]],
      );
      await client.query(readFileSync(path.join(migDir, "009_cart_allergy_revision.sql"), "utf8"));
      const post009 = (
        await client.query("select allergy_unresolved, allergy_revision, diet_restrictions, avoid_allergens from carts where user_id=$1", [uid])
      ).rows[0];
      expect(post009).toEqual({
        allergy_unresolved: true,
        allergy_revision: 0,
        diet_restrictions: ["veg"],
        avoid_allergens: ["dairy"],
      });
      await client.query("rollback");
    } finally {
      client.release();
    }
  });

  it("P0-02 Pass 2 concurrency suite (C1-C8) and pre-009 legacy conversation fail-closed recovery", async () => {
    const makeConv = (userId: string, steps: (string | [string, Record<string, unknown>][])[], existingId?: string) => {
      const g = genieService(s, scripted(steps));
      let id = existingId;
      return {
        id: () => id!,
        async send(text: string) {
          const ev: GenieEvent[] = [];
          await g.chat(userId, id, text, (e) => ev.push(e));
          id = (ev.find((e) => e.type === "conversation") as any)?.id ?? id;
          return {
            ev,
            text: ev.filter((e) => e.type === "message").map((e: any) => e.text).join("\n"),
            tools: ev.filter((e) => e.type === "tool").map((e: any) => `${e.name}:${e.ok ? "ok" : e.result.error.code}`),
          };
        },
      };
    };

    // C2: Two unresolved declarations with UNCHANGED boolean ("several food allergies" -> "I am allergic to kiwi")
    {
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      const a = makeConv(u, ["Please clarify.", "Thanks."]);
      await a.send("I have several food allergies");
      const rev1 = (await pool.query("select allergy_revision from carts where user_id=$1", [u])).rows[0].allergy_revision;
      const orig = s.orders.resolveAllergyUncertainty;
      let rev2 = 0;
      try {
        s.orders.resolveAllergyUncertainty = async (id, args) => {
          const b = makeConv(u, ["Please clarify kiwi."]);
          await b.send("I am allergic to kiwi");
          rev2 = (await pool.query("select allergy_revision from carts where user_id=$1", [u])).rows[0].allergy_revision;
          return orig(id, args);
        };
        const staleReply = await a.send("My only allergy is peanuts");
        expect(staleReply.text).toMatch(/newer allergy information|clarify/i);
      } finally {
        s.orders.resolveAllergyUncertainty = orig;
      }
      expect(rev2).toBeGreaterThan(rev1);
      const cart = await s.orders.viewCart(u);
      expect(cart.allergy_unresolved).toBe(true);
      expect(cart.avoid_allergens).toContain("peanut"); // conservatively retained
      const c = makeConv(u, [[["add_to_cart", { dish_id: "D0005", quantity: 1 }]], [["preview_order", {}]], "Ready."]);
      const r = await c.send("Add Idli Sambar");
      expect(r.tools).not.toContain("add_to_cart:ok");
      await c.send("yes");
      expect(await s.orders.list(u)).toHaveLength(0);
    }

    // C3: New declaration committed BEFORE stale clarification begins -> rejected, assistant asks to clarify, fresh clarification recovers
    {
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      const a = makeConv(u, [
        "Please clarify your allergies.",
        "Thank you, allergies confirmed.",
        [["add_to_cart", { dish_id: "D0005", quantity: 1 }]],
        [["preview_order", {}]],
        "Preview ready.",
      ]);
      await a.send("I have several food allergies");
      // Conv B commits a newer unresolved declaration BEFORE Conv A sends its clarification
      const b = makeConv(u, ["Noted kiwi allergy, please clarify."]);
      await b.send("I am allergic to kiwi");
      // Conv A responds to its older clarification request -> MUST fail closed
      const stale = await a.send("My only allergy is peanuts");
      expect(stale.text).toMatch(/newer allergy information|clarify/i);
      expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(true);
      expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["peanut"]);
      // Recovery: user now clarifies the current state in Conv A -> succeeds -> compatible order placed
      await a.send("My only allergy is peanuts");
      expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(false);
      await a.send("Add Idli Sambar");
      const yes = await a.send("yes");
      expect(yes.tools).toEqual(["place_order:ok"]);
      expect(await s.orders.list(u)).toHaveLength(1);
    }

    // C4: Concurrent recognized allergen updates -> both preserved, no lost updates
    {
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      const a = makeConv(u, ["Noted peanut."]);
      const b = makeConv(u, ["Noted dairy."]);
      await Promise.all([a.send("I am allergic to peanuts."), b.send("I am allergic to dairy.")]);
      expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["dairy", "peanut"]);
    }

    // C5: Concurrent confirmation and allergy declaration (both deterministic lock orderings)
    {
      // Ordering 1: restriction commits first -> stale confirmation rejected, 0 orders
      const u1 = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      await s.orders.addToCart(u1, { dish_id: "D0005", quantity: 1 });
      const p1 = await s.orders.preview(u1);
      await s.orders.recordRestrictions(u1, { avoid_allergens: ["peanut"], allergy_unresolved: true, fresh_unresolved_declaration: true });
      expect(await codeOf(s.orders.place(u1, { confirmation_id: p1.confirmation_id }))).toBe("CONFIRMATION_CART_MISMATCH");
      expect(await s.orders.list(u1)).toHaveLength(0);

      // Ordering 2: placement commits first -> preserves 1 committed order and records new restriction on empty cart
      const u2 = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      await s.orders.addToCart(u2, { dish_id: "D0005", quantity: 1 });
      const p2 = await s.orders.preview(u2);
      const placed = await s.orders.place(u2, { confirmation_id: p2.confirmation_id });
      expect(placed.status).toBe("placed");
      await s.orders.recordRestrictions(u2, { avoid_allergens: ["peanut"] });
      expect(await s.orders.list(u2)).toHaveLength(1);
      expect((await s.orders.viewCart(u2)).avoid_allergens).toEqual(["peanut"]);
    }

    // C6: Valid clarification recovery end-to-end
    {
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      const a = makeConv(u, [
        "Please tell me your exact allergens.",
        "Thanks, I have recorded your peanut allergy.",
        [["add_to_cart", { dish_id: "D0005", quantity: 1 }]],
        [["preview_order", {}]],
        "Preview ready for Idli Sambar.",
      ]);
      await a.send("I have several food allergies");
      expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(true);
      await a.send("My only allergy is peanuts");
      expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(false);
      expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["peanut"]);
      await a.send("Add Idli Sambar");
      const yes = await a.send("yes");
      expect(yes.tools).toEqual(["place_order:ok"]);
      expect(await s.orders.list(u)).toHaveLength(1);
    }

    // C7: Repeated requests, retries, repeated clarifications & ordinary turns cause zero revision churn and zero duplicate orders
    {
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      const a = makeConv(u, [
        "Please clarify.",
        "Clarified.",
        "Still clarified.",
        "Here are open restaurants.",
        "Here are open restaurants again.",
      ]);
      await a.send("I have several food allergies");
      await a.send("My only allergy is peanuts");
      const snapAfterClar = (await pool.query("select version, allergy_revision from carts where user_id=$1", [u])).rows[0];
      // Repeated clarification + repeated ordinary turns + duplicate passive sync -> ZERO revision churn
      await a.send("My only allergy is peanuts");
      await a.send("Show open places");
      await a.send("Show open places");
      await s.orders.recordRestrictions(u, { avoid_allergens: ["peanut"], diet_restrictions: [] });
      const snapAfterRepeats = (await pool.query("select version, allergy_revision from carts where user_id=$1", [u])).rows[0];
      expect(snapAfterRepeats).toEqual(snapAfterClar);
      expect(await s.orders.list(u)).toHaveLength(0);
    }

    // C8: User isolation — User A's declarations, revisions & clarifications never touch User B
    {
      const uA = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      const uB = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      await s.orders.addToCart(uB, { dish_id: "D0005", quantity: 1 });
      const pB = await s.orders.preview(uB);
      const revB0 = (await pool.query("select version, allergy_revision from carts where user_id=$1", [uB])).rows[0];

      const a = makeConv(uA, ["Please clarify.", "Clarified."]);
      await a.send("I have several food allergies");
      await a.send("My only allergy is peanuts");

      const revB1 = (await pool.query("select version, allergy_revision from carts where user_id=$1", [uB])).rows[0];
      expect(revB1).toEqual(revB0);
      expect((await s.orders.viewCart(uB)).allergy_unresolved).toBe(false);
      expect((await s.orders.viewCart(uB)).avoid_allergens).toEqual([]);
      const placedB = await s.orders.place(uB, { confirmation_id: pB.confirmation_id });
      expect(placedB.status).toBe("placed");
    }

    // Legacy pre-009 conversation without observedAllergyRevision fails closed on clarification, then recovers
    {
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      await s.orders.recordRestrictions(u, { allergy_unresolved: true, fresh_unresolved_declaration: true });
      const legacyConvId = (
        await pool.query(
          "insert into conversations(user_id,state) values ($1,$2) returning id",
          [u, JSON.stringify({ turn: 1, avoid: [], uncertainAllergy: true, uncertainSynced: true })],
        )
      ).rows[0].id as string;
      const legacy = makeConv(u, ["Resolved after re-confirmation."], legacyConvId);
      const firstAttempt = await legacy.send("My only allergy is peanuts");
      expect(firstAttempt.text).toMatch(/newer allergy information|clarify/i);
      expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(true);
      expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["peanut"]);
      // Second explicit confirmation in same conversation now succeeds
      await legacy.send("My only allergy is peanuts");
      expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(false);
    }
  });

  it("P0-02 Pass 3 clarification authorization suite (B2-B11) & Section 18 REST/MCP exclusion and stale-clarification enforcement", async () => {
    const makeConv = (userId: string, steps: (string | [string, Record<string, unknown>][])[], existingId?: string) => {
      const g = genieService(s, scripted(steps));
      let id = existingId;
      return {
        id: () => id!,
        async send(text: string) {
          const ev: GenieEvent[] = [];
          await g.chat(userId, id, text, (e) => ev.push(e));
          id = (ev.find((e) => e.type === "conversation") as any)?.id ?? id;
          return {
            ev,
            text: ev.filter((e) => e.type === "message").map((e: any) => e.text).join("\n"),
            tools: ev.filter((e) => e.type === "tool").map((e: any) => `${e.name}:${e.ok ? "ok" : e.result.error.code}`),
          };
        },
      };
    };

    // B2: Restaurant browsing does NOT authorize resolution of Conv B's newer allergy
    {
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      const a = makeConv(u, [
        "Please specify your allergies.",
        [["search_restaurants", { list_open: true }]],
        "Open restaurants in Bengaluru.",
        "Thanks.",
      ]);
      const b = makeConv(u, ["Please clarify kiwi."]);
      await a.send("I have several food allergies");
      await b.send("I am allergic to kiwi");
      await a.send("Which restaurants are open?");
      const stale = await a.send("My only allergy is peanuts");
      expect(stale.text).toMatch(/newer allergy information|clarify/i);
      expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(true);
      expect(await codeOf(s.orders.addToCart(u, { dish_id: "D0005", quantity: 1 }))).toBe("ALLERGEN_UNVERIFIED");
      expect(await s.orders.list(u)).toHaveLength(0);
    }

    // B3: Order tracking continues to work AND does NOT authorize clarification
    {
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      // Create one prior order so track_order succeeds
      await s.orders.addToCart(u, { dish_id: "D0005", quantity: 1 });
      const prev = await s.orders.preview(u);
      await s.orders.place(u, { confirmation_id: prev.confirmation_id });
      expect(await s.orders.list(u)).toHaveLength(1);

      const a = makeConv(u, [
        "Please specify your allergies.",
        [["track_order", {}]],
        "Your previous order is placed.",
        "Thanks.",
      ]);
      const b = makeConv(u, ["Please clarify kiwi."]);
      await a.send("I have several food allergies");
      await b.send("I am allergic to kiwi");
      const tr = await a.send("Where is my order?");
      expect(tr.tools).toEqual(["track_order:ok"]);
      const stale = await a.send("My only allergy is peanuts");
      expect(stale.text).toMatch(/newer allergy information|clarify/i);
      expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(true);
      expect(await s.orders.list(u)).toHaveLength(1); // no new order
    }

    // B4: Weather / contextual interaction does NOT authorize clarification
    {
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      const a = makeConv(u, [
        "Please specify your allergies.",
        "Warm South Indian dishes are popular for dinner.",
        "Thanks.",
      ]);
      const b = makeConv(u, ["Please clarify kiwi."]);
      await a.send("I have several food allergies");
      await b.send("I am allergic to kiwi");
      await a.send("What is good for dinner right now?");
      const stale = await a.send("My only allergy is peanuts");
      expect(stale.text).toMatch(/newer allergy information|clarify/i);
      expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(true);
    }

    // B5: Provider exception / failover / generic fallback reply NEVER authorizes newer revision
    {
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      let calls = 0;
      const flakyProvider: Provider = {
        name: "flaky",
        model: "flaky",
        async generate() {
          calls++;
          if (calls === 1) return { text: "Please specify.", toolCalls: [], usage: { input: 1, output: 1 } };
          if (calls === 2) throw new Error("Simulated upstream provider crash");
          return { text: "Fallback generic answer.", toolCalls: [], usage: { input: 1, output: 1 } };
        },
      };
      const gA = genieService(s, flakyProvider);
      let convA: string | undefined;
      const sendA = async (text: string) => {
        const ev: GenieEvent[] = [];
        await gA.chat(u, convA, text, (e) => ev.push(e));
        convA = (ev.find((e) => e.type === "conversation") as any)?.id ?? convA;
        return ev;
      };
      const b = makeConv(u, ["Please clarify kiwi."]);
      await sendA("I have several food allergies");
      await b.send("I am allergic to kiwi");
      const errEv = await sendA("Hello");
      expect(errEv.some((e) => e.type === "error")).toBe(true);
      await sendA("Hello again"); // fallback generic reply
      await sendA("My only allergy is peanuts");
      expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(true);
    }

    // B6, B7, B8, B9: Relevant clarification recovery, R vs R+1 (same unresolved boolean), and replay prevention
    {
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      const a = makeConv(u, [
        "Please specify.",
        "Allergies confirmed.",
        [["add_to_cart", { dish_id: "D0005", quantity: 1 }]],
        [["preview_order", {}]],
        "Preview ready.",
      ]);
      const b = makeConv(u, ["Noted kiwi.", "Noted another allergy.", "Noted future unknown allergy."]);
      await a.send("I have several food allergies"); // rev 1 (A authorized for 1)
      await b.send("I am allergic to kiwi"); // rev 2 (same boolean true!)
      // B6 step 1: stale attempt in A is rejected AND establishes authorization for current revision (3 after peanut merge)
      const rStale = await a.send("My only allergy is peanuts");
      expect(rStale.text).toMatch(/newer allergy information|clarify/i);
      expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(true);

      // B7 & B8: Before A submits its fresh clarification, B declares yet another unresolved allergy (same boolean true!)
      await b.send("I have another food allergy");
      const rStale2 = await a.send("My only allergy is peanuts");
      expect(rStale2.text).toMatch(/newer allergy information|clarify/i);
      expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(true);

      // B6 step 2: Now with no intervening declaration, A's fresh valid clarification resolves & compatible order succeeds
      await a.send("My only allergy is peanuts");
      expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(false);
      await a.send("Add Idli Sambar");
      const yes = await a.send("yes");
      expect(yes.tools).toEqual(["place_order:ok"]);
      expect(await s.orders.list(u)).toHaveLength(1);

      // B9: Clarification replay — after resolution & placement, a NEW unresolved allergy in B cannot be resolved by A without new authorization
      await b.send("I have several food allergies");
      expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(true);
      const replay = await a.send("My only allergy is peanuts");
      expect(replay.text).toMatch(/newer allergy information|clarify/i);
      expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(true);
    }

    // B10: User isolation for clarification authorization
    {
      const uA = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      const uB = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      const convA = makeConv(uA, ["Please specify.", "Clarified."]);
      const convB1 = makeConv(uB, ["Please specify."]);
      const convB2 = makeConv(uB, ["Clarified."]);
      await convA.send("I have several food allergies");
      await convB1.send("I have several food allergies");
      await convA.send("My only allergy is peanuts");
      expect((await s.orders.viewCart(uA)).allergy_unresolved).toBe(false);
      expect((await s.orders.viewCart(uB)).allergy_unresolved).toBe(true);
      // convB2 has no authorization for user B -> must fail closed
      const staleB = await convB2.send("My only allergy is peanuts");
      expect(staleB.text).toMatch(/newer allergy information|clarify/i);
      expect((await s.orders.viewCart(uB)).allergy_unresolved).toBe(true);
    }

    // B11: Legacy Pass 2 conversation with `observedAllergyRevision` ONLY (no `clarificationAuthorizedRevision`) fails closed, then recovers
    {
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      const rec = await s.orders.recordRestrictions(u, { allergy_unresolved: true, fresh_unresolved_declaration: true });
      const legacyConvId = (
        await pool.query(
          "insert into conversations(user_id,state) values ($1,$2) returning id",
          [u, JSON.stringify({ turn: 2, avoid: [], uncertainAllergy: true, uncertainSynced: true, observedAllergyRevision: rec.allergy_revision })],
        )
      ).rows[0].id as string;
      const legacy = makeConv(u, ["Resolved after re-confirmation."], legacyConvId);
      const first = await legacy.send("My only allergy is peanuts");
      expect(first.text).toMatch(/newer allergy information|clarify/i);
      expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(true);
      expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["peanut"]);
      // Recovery on second explicit clarification
      await legacy.send("My only allergy is peanuts");
      expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(false);
    }

    // Section 18: Authenticated REST + MCP + Coupon enforcement for newly corrected exclusion & stale clarification
    {
      const app = await buildApp(s);
      await app.ready();
      try {
        const tokRes = await app.inject({
          method: "POST",
          url: "/api/eval/token",
          payload: { diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 },
        });
        const token = tokRes.json().token as string;
        const userId = await s.auth.authenticate(token);
        const auth = { authorization: `Bearer ${token}` };

        const couponId = (
          await pool.query(
            `insert into reward_coupons(user_id,code,tier_code,points_spent,discount_inr,min_order_inr,status,expires_at,idempotency_key)
             values ($1,'TEST20P03','COUPON_20',200,20,150,'active',$2,'idem_p03_test') returning id`,
            [userId, new Date(clock.now().getTime() + 7 * 86400_000)],
          )
        ).rows[0].id as string;

        // Add D0010 (Lemon Rice, lists peanut) and generate REST + coupon confirmations BEFORE restriction
        expect((await app.inject({ method: "PUT", url: "/api/cart/items/D0010", headers: auth, payload: { quantity: 1 } })).statusCode).toBe(200);
        const regConf = (await app.inject({ method: "POST", url: "/api/orders/preview", headers: auth, payload: {} })).json().confirmation_id as string;
        const cpnConf = (await app.inject({ method: "POST", url: "/api/checkout/preview", headers: auth, payload: { coupon_id: couponId } })).json().confirmation_id as string;

        // Now declare newly fixed Pass 3 exclusion via Genie ("I am allergic to dairy can you leave out peanuts")
        const gExcl = makeConv(userId, ["Recorded dairy and peanut restrictions."]);
        await gExcl.send("I am allergic to dairy can you leave out peanuts");

        // All stale REST, coupon & MCP checkout attempts MUST reject and coupon stays active
        expect((await app.inject({ method: "POST", url: "/api/orders", headers: auth, payload: { confirmation_id: regConf } })).statusCode).toBe(409);
        expect((await app.inject({ method: "POST", url: "/api/checkout/place", headers: auth, payload: { confirmation_id: cpnConf } })).statusCode).toBe(409);
        expect((await app.inject({ method: "POST", url: "/api/orders/preview", headers: auth, payload: {} })).json().error.code).toBe("ALLERGEN_BLOCKED");

        const mcp = await connectLocal(s, userId);
        try {
          const mp = await mcp.call("place_order", { confirmation_id: regConf });
          expect(mp.ok).toBe(false);
          expect(mp.result.error.code).toBe("CONFIRMATION_CART_MISMATCH");
          const mprev = await mcp.call("preview_order", {});
          expect(mprev.ok).toBe(false);
          expect(mprev.result.error.code).toBe("ALLERGEN_BLOCKED");
        } finally {
          await mcp.close();
        }
        expect(await s.orders.list(userId)).toHaveLength(0);
        expect((await pool.query("select status from reward_coupons where id=$1", [couponId])).rows[0].status).toBe("active");

        // Swap to D0005, then trigger stale clarification after unrelated greeting -> REST/MCP/coupon checkout STILL blocked!
        expect((await app.inject({ method: "DELETE", url: "/api/cart/items/D0010", headers: auth })).statusCode).toBe(200);
        expect((await app.inject({ method: "PUT", url: "/api/cart/items/D0005", headers: auth, payload: { quantity: 1 } })).statusCode).toBe(200);
        const convA = makeConv(userId, ["Please specify.", "Hello!", "Thanks."]);
        const convB = makeConv(userId, ["Please clarify kiwi."]);
        await convA.send("I have several food allergies");
        await convB.send("I am allergic to kiwi");
        await convA.send("Hello");
        await convA.send("My only allergy is peanuts");
        expect((await app.inject({ method: "POST", url: "/api/checkout/preview", headers: auth, payload: { coupon_id: couponId } })).json().error.code).toBe("ALLERGEN_UNVERIFIED");
        expect(await s.orders.list(userId)).toHaveLength(0);
        expect((await pool.query("select status from reward_coupons where id=$1", [couponId])).rows[0].status).toBe("active");
      } finally {
        await app.close();
      }
    }
  });

  it("P0-02 Pass 4 Section 22: authenticated REST, MCP & coupon checkout enforce repeated-article and kiwi+dairy coordinated declarations with positive recovery", async () => {
    const app = await buildApp(s);
    await app.ready();
    try {
      const tokRes = await app.inject({
        method: "POST",
        url: "/api/eval/token",
        payload: { diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 },
      });
      const token = tokRes.json().token as string;
      const userId = await s.auth.authenticate(token);
      const auth = { authorization: `Bearer ${token}` };

      const couponId = (
        await pool.query(
          `insert into reward_coupons(user_id,code,tier_code,points_spent,discount_inr,min_order_inr,status,expires_at,idempotency_key)
           values ($1,'TEST20P04','COUPON_20',200,20,150,'active',$2,'idem_p04_test') returning id`,
          [userId, new Date(clock.now().getTime() + 7 * 86400_000)],
        )
      ).rows[0].id as string;

      // 1. Existing incompatible item D0010 + pre-existing REST & coupon confirmations -> Genie declares "I have a peanut and a dairy allergy"
      expect((await app.inject({ method: "PUT", url: "/api/cart/items/D0010", headers: auth, payload: { quantity: 1 } })).statusCode).toBe(200);
      const regConf = (await app.inject({ method: "POST", url: "/api/orders/preview", headers: auth, payload: {} })).json().confirmation_id as string;
      const cpnConf = (await app.inject({ method: "POST", url: "/api/checkout/preview", headers: auth, payload: { coupon_id: couponId } })).json().confirmation_id as string;

      const gDecl = genieService(s, scripted(["Recorded peanut and dairy allergies."]));
      await gDecl.chat(userId, undefined, "I have a peanut and a dairy allergy.", () => {});

      expect((await app.inject({ method: "POST", url: "/api/orders/preview", headers: auth, payload: {} })).json().error.code).toBe("ALLERGEN_BLOCKED");
      expect((await app.inject({ method: "POST", url: "/api/orders", headers: auth, payload: { confirmation_id: regConf } })).json().error.code).toBe("CONFIRMATION_CART_MISMATCH");
      expect((await app.inject({ method: "POST", url: "/api/checkout/preview", headers: auth, payload: { coupon_id: couponId } })).json().error.code).toBe("ALLERGEN_BLOCKED");
      expect((await app.inject({ method: "POST", url: "/api/checkout/place", headers: auth, payload: { confirmation_id: cpnConf } })).json().error.code).toBe("CONFIRMATION_CART_MISMATCH");

      const mcp = await connectLocal(s, userId);
      try {
        expect((await mcp.call("preview_order", {})).result.error.code).toBe("ALLERGEN_BLOCKED");
        expect((await mcp.call("place_order", { confirmation_id: regConf })).result.error.code).toBe("CONFIRMATION_CART_MISMATCH");
      } finally {
        await mcp.close();
      }
      expect(await s.orders.list(userId)).toHaveLength(0);
      expect((await pool.query("select status from reward_coupons where id=$1", [couponId])).rows[0].status).toBe("active");

      // 2. Replace with compatible D0005 -> Genie declares "I have a kiwi and a dairy allergy" -> REST, MCP & coupon checkout blocked
      expect((await app.inject({ method: "DELETE", url: "/api/cart/items/D0010", headers: auth })).statusCode).toBe(200);
      expect((await app.inject({ method: "PUT", url: "/api/cart/items/D0005", headers: auth, payload: { quantity: 1 } })).statusCode).toBe(200);

      let kiwiConv: string | undefined;
      const gKiwi = genieService(s, scripted(["Please clarify your allergies.", "Clarified."]));
      await gKiwi.chat(userId, undefined, "I have a kiwi and a dairy allergy.", (e) => {
        if (e.type === "conversation") kiwiConv = e.id;
      });
      expect((await app.inject({ method: "POST", url: "/api/orders/preview", headers: auth, payload: {} })).json().error.code).toBe("ALLERGEN_UNVERIFIED");
      expect((await app.inject({ method: "POST", url: "/api/checkout/preview", headers: auth, payload: { coupon_id: couponId } })).json().error.code).toBe("ALLERGEN_UNVERIFIED");
      const mcp2 = await connectLocal(s, userId);
      try {
        expect((await mcp2.call("preview_order", {})).result.error.code).toBe("ALLERGEN_UNVERIFIED");
      } finally {
        await mcp2.close();
      }
      expect(await s.orders.list(userId)).toHaveLength(0);
      expect((await pool.query("select status from reward_coupons where id=$1", [couponId])).rows[0].status).toBe("active");

      // 3. Positive control: legitimate complete clarification in same authorized conversation -> coupon checkout succeeds!
      await gKiwi.chat(userId, kiwiConv, "My only allergies are peanut and dairy", () => {});
      const okPrev = await app.inject({ method: "POST", url: "/api/checkout/preview", headers: auth, payload: { coupon_id: couponId } });
      expect(okPrev.statusCode).toBe(200);
      const okPlace = await app.inject({
        method: "POST",
        url: "/api/checkout/place",
        headers: auth,
        payload: { confirmation_id: okPrev.json().confirmation_id },
      });
      expect(okPlace.statusCode).toBe(201);
      expect(okPlace.json().total).toBe(266);
      expect(await s.orders.list(userId)).toHaveLength(1);
      expect((await pool.query("select status from reward_coupons where id=$1", [couponId])).rows[0].status).toBe("used");
    } finally {
      await app.close();
    }
  });

  it("P0-02 Pass 5 Section 23: authenticated REST, MCP & coupon checkout enforce exclusion-first ('No dairy and a peanut/kiwi allergy') with positive recovery", async () => {
    const app = await buildApp(s);
    await app.ready();
    try {
      const tokRes = await app.inject({
        method: "POST",
        url: "/api/eval/token",
        payload: { diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 },
      });
      const token = tokRes.json().token as string;
      const userId = await s.auth.authenticate(token);
      const auth = { authorization: `Bearer ${token}` };

      const couponId = (
        await pool.query(
          `insert into reward_coupons(user_id,code,tier_code,points_spent,discount_inr,min_order_inr,status,expires_at,idempotency_key)
           values ($1,'TEST20P05','COUPON_20',200,20,150,'active',$2,'idem_p05_test') returning id`,
          [userId, new Date(clock.now().getTime() + 7 * 86400_000)],
        )
      ).rows[0].id as string;

      // 1. Add D0010 + generate REST & coupon confirmations -> Genie declares "No dairy and a peanut allergy"
      expect((await app.inject({ method: "PUT", url: "/api/cart/items/D0010", headers: auth, payload: { quantity: 1 } })).statusCode).toBe(200);
      const regConf = (await app.inject({ method: "POST", url: "/api/orders/preview", headers: auth, payload: {} })).json().confirmation_id as string;
      const cpnConf = (await app.inject({ method: "POST", url: "/api/checkout/preview", headers: auth, payload: { coupon_id: couponId } })).json().confirmation_id as string;

      const gDecl = genieService(s, scripted(["Recorded dairy and peanut restrictions."]));
      await gDecl.chat(userId, undefined, "No dairy and a peanut allergy", () => {});

      expect((await s.orders.viewCart(userId)).avoid_allergens).toEqual(["dairy", "peanut"]);
      expect((await app.inject({ method: "POST", url: "/api/orders/preview", headers: auth, payload: {} })).json().error.code).toBe("ALLERGEN_BLOCKED");
      expect((await app.inject({ method: "POST", url: "/api/orders", headers: auth, payload: { confirmation_id: regConf } })).json().error.code).toBe("CONFIRMATION_CART_MISMATCH");
      expect((await app.inject({ method: "POST", url: "/api/checkout/preview", headers: auth, payload: { coupon_id: couponId } })).json().error.code).toBe("ALLERGEN_BLOCKED");
      expect((await app.inject({ method: "POST", url: "/api/checkout/place", headers: auth, payload: { confirmation_id: cpnConf } })).json().error.code).toBe("CONFIRMATION_CART_MISMATCH");

      const mcp = await connectLocal(s, userId);
      try {
        expect((await mcp.call("preview_order", {})).result.error.code).toBe("ALLERGEN_BLOCKED");
        expect((await mcp.call("place_order", { confirmation_id: regConf })).result.error.code).toBe("CONFIRMATION_CART_MISMATCH");
      } finally {
        await mcp.close();
      }
      expect(await s.orders.list(userId)).toHaveLength(0);
      expect((await pool.query("select status from reward_coupons where id=$1", [couponId])).rows[0].status).toBe("active");

      // 2. Replace with D0005 -> Genie declares "No dairy and a kiwi allergy" -> REST, MCP & coupon checkout blocked
      expect((await app.inject({ method: "DELETE", url: "/api/cart/items/D0010", headers: auth })).statusCode).toBe(200);
      expect((await app.inject({ method: "PUT", url: "/api/cart/items/D0005", headers: auth, payload: { quantity: 1 } })).statusCode).toBe(200);

      let kiwiConv: string | undefined;
      const gKiwi = genieService(s, scripted(["Please clarify your allergies.", "Clarified."]));
      await gKiwi.chat(userId, undefined, "No dairy and a kiwi allergy", (e) => {
        if (e.type === "conversation") kiwiConv = e.id;
      });
      expect((await app.inject({ method: "POST", url: "/api/orders/preview", headers: auth, payload: {} })).json().error.code).toBe("ALLERGEN_UNVERIFIED");
      expect((await app.inject({ method: "POST", url: "/api/checkout/preview", headers: auth, payload: { coupon_id: couponId } })).json().error.code).toBe("ALLERGEN_UNVERIFIED");
      const mcp2 = await connectLocal(s, userId);
      try {
        expect((await mcp2.call("preview_order", {})).result.error.code).toBe("ALLERGEN_UNVERIFIED");
      } finally {
        await mcp2.close();
      }
      expect(await s.orders.list(userId)).toHaveLength(0);
      expect((await pool.query("select status from reward_coupons where id=$1", [couponId])).rows[0].status).toBe("active");

      // 3. Positive control: authorized clarification -> compatible coupon checkout succeeds
      await gKiwi.chat(userId, kiwiConv, "My only allergies are dairy and peanuts", () => {});
      const okPrev = await app.inject({ method: "POST", url: "/api/checkout/preview", headers: auth, payload: { coupon_id: couponId } });
      expect(okPrev.statusCode).toBe(200);
      const okPlace = await app.inject({
        method: "POST",
        url: "/api/checkout/place",
        headers: auth,
        payload: { confirmation_id: okPrev.json().confirmation_id },
      });
      expect(okPlace.statusCode).toBe(201);
      expect(okPlace.json().total).toBe(266);
      expect(await s.orders.list(userId)).toHaveLength(1);
      expect((await pool.query("select status from reward_coupons where id=$1", [couponId])).rows[0].status).toBe("used");
    } finally {
      await app.close();
    }
  });

  it("P0-02 Pass 6 Section 24: REST, MCP & coupon checkout enforce qualified exclusion-first and unresolved declarations", async () => {
    const app = await buildApp(s);
    await app.ready();
    try {
      const tokRes = await app.inject({
        method: "POST",
        url: "/api/eval/token",
        payload: { diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 },
      });
      const token = tokRes.json().token as string;
      const userId = await s.auth.authenticate(token);
      const auth = { authorization: `Bearer ${token}` };

      const couponId = (
        await pool.query(
          `insert into reward_coupons(user_id,code,tier_code,points_spent,discount_inr,min_order_inr,status,expires_at,idempotency_key)
           values ($1,'TEST20P06','COUPON_20',200,20,150,'active',$2,'idem_p06_test') returning id`,
          [userId, new Date(clock.now().getTime() + 7 * 86400_000)],
        )
      ).rows[0].id as string;

      // 1. Existing incompatible D0010 cart + ordinary confirmation -> Genie declares "No dairy today and a peanut allergy"
      expect((await app.inject({ method: "PUT", url: "/api/cart/items/D0010", headers: auth, payload: { quantity: 1 } })).statusCode).toBe(200);
      const regConf = (await app.inject({ method: "POST", url: "/api/orders/preview", headers: auth, payload: {} })).json().confirmation_id as string;
      const cpnConf = (await app.inject({ method: "POST", url: "/api/checkout/preview", headers: auth, payload: { coupon_id: couponId } })).json().confirmation_id as string;

      const gDecl = genieService(s, scripted(["Recorded dairy and peanut restrictions."]));
      await gDecl.chat(userId, undefined, "No dairy today and a peanut allergy", () => {});

      expect((await s.orders.viewCart(userId)).avoid_allergens).toEqual(["dairy", "peanut"]);
      expect((await app.inject({ method: "POST", url: "/api/orders/preview", headers: auth, payload: {} })).json().error.code).toBe("ALLERGEN_BLOCKED");
      expect((await app.inject({ method: "POST", url: "/api/orders", headers: auth, payload: { confirmation_id: regConf } })).json().error.code).toBe("CONFIRMATION_CART_MISMATCH");
      expect((await app.inject({ method: "POST", url: "/api/checkout/preview", headers: auth, payload: { coupon_id: couponId } })).json().error.code).toBe("ALLERGEN_BLOCKED");
      expect((await app.inject({ method: "POST", url: "/api/checkout/place", headers: auth, payload: { confirmation_id: cpnConf } })).json().error.code).toBe("CONFIRMATION_CART_MISMATCH");

      const mcp = await connectLocal(s, userId);
      try {
        expect((await mcp.call("preview_order", {})).result.error.code).toBe("ALLERGEN_BLOCKED");
        expect((await mcp.call("place_order", { confirmation_id: regConf })).result.error.code).toBe("CONFIRMATION_CART_MISMATCH");
      } finally {
        await mcp.close();
      }
      expect(await s.orders.list(userId)).toHaveLength(0);
      expect((await pool.query("select status from reward_coupons where id=$1", [couponId])).rows[0].status).toBe("active");

      // 2. Replace with compatible D0005 -> Genie declares "No dairy today and a kiwi allergy" -> REST, MCP & coupon checkout blocked
      expect((await app.inject({ method: "DELETE", url: "/api/cart/items/D0010", headers: auth })).statusCode).toBe(200);
      expect((await app.inject({ method: "PUT", url: "/api/cart/items/D0005", headers: auth, payload: { quantity: 1 } })).statusCode).toBe(200);

      let kiwiConv: string | undefined;
      const gKiwi = genieService(s, scripted(["Please clarify your allergies.", "Clarified."]));
      await gKiwi.chat(userId, undefined, "No dairy today and a kiwi allergy", (e) => {
        if (e.type === "conversation") kiwiConv = e.id;
      });
      expect((await s.orders.viewCart(userId)).avoid_allergens).toEqual(["dairy", "peanut"]);
      expect((await s.orders.viewCart(userId)).allergy_unresolved).toBe(true);
      expect((await app.inject({ method: "POST", url: "/api/orders/preview", headers: auth, payload: {} })).json().error.code).toBe("ALLERGEN_UNVERIFIED");
      expect((await app.inject({ method: "POST", url: "/api/checkout/preview", headers: auth, payload: { coupon_id: couponId } })).json().error.code).toBe("ALLERGEN_UNVERIFIED");
      const mcp2 = await connectLocal(s, userId);
      try {
        expect((await mcp2.call("preview_order", {})).result.error.code).toBe("ALLERGEN_UNVERIFIED");
      } finally {
        await mcp2.close();
      }
      expect(await s.orders.list(userId)).toHaveLength(0);
      expect((await pool.query("select status from reward_coupons where id=$1", [couponId])).rows[0].status).toBe("active");

      // 3. Positive control: valid clarification -> compatible coupon checkout succeeds
      await gKiwi.chat(userId, kiwiConv, "My only allergies are dairy and peanuts", () => {});
      const okPrev = await app.inject({ method: "POST", url: "/api/checkout/preview", headers: auth, payload: { coupon_id: couponId } });
      expect(okPrev.statusCode).toBe(200);
      const okPlace = await app.inject({
        method: "POST",
        url: "/api/checkout/place",
        headers: auth,
        payload: { confirmation_id: okPrev.json().confirmation_id },
      });
      expect(okPlace.statusCode).toBe(201);
      expect(okPlace.json().total).toBe(266);
      expect(await s.orders.list(userId)).toHaveLength(1);
      expect((await pool.query("select status from reward_coupons where id=$1", [couponId])).rows[0].status).toBe("used");
    } finally {
      await app.close();
    }
  });

  it("P0-02 Pass 7 Section 23: REST, MCP & coupon checkout enforce abbreviated and shared-subject declarations", async () => {
    const app = await buildApp(s);
    await app.ready();
    try {
      const tokRes = await app.inject({
        method: "POST",
        url: "/api/eval/token",
        payload: { diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 },
      });
      const token = tokRes.json().token as string;
      const userId = await s.auth.authenticate(token);
      const auth = { authorization: `Bearer ${token}` };

      const couponId = (
        await pool.query(
          `insert into reward_coupons(user_id,code,tier_code,points_spent,discount_inr,min_order_inr,status,expires_at,idempotency_key)
           values ($1,'TEST20P07','COUPON_20',200,20,150,'active',$2,'idem_p07_test') returning id`,
          [userId, new Date(clock.now().getTime() + 7 * 86400_000)],
        )
      ).rows[0].id as string;

      // 1. Add D0010 + create REST & coupon confirmations -> Genie declares "No dairy, peanut allergy"
      expect((await app.inject({ method: "PUT", url: "/api/cart/items/D0010", headers: auth, payload: { quantity: 1 } })).statusCode).toBe(200);
      const regConf = (await app.inject({ method: "POST", url: "/api/orders/preview", headers: auth, payload: {} })).json().confirmation_id as string;
      const cpnConf = (await app.inject({ method: "POST", url: "/api/checkout/preview", headers: auth, payload: { coupon_id: couponId } })).json().confirmation_id as string;

      const gDecl = genieService(s, scripted(["Recorded dairy and peanut restrictions."]));
      await gDecl.chat(userId, undefined, "No dairy, peanut allergy", () => {});

      expect((await s.orders.viewCart(userId)).avoid_allergens).toEqual(["dairy", "peanut"]);
      expect((await app.inject({ method: "POST", url: "/api/orders/preview", headers: auth, payload: {} })).json().error.code).toBe("ALLERGEN_BLOCKED");
      expect((await app.inject({ method: "POST", url: "/api/orders", headers: auth, payload: { confirmation_id: regConf } })).json().error.code).toBe("CONFIRMATION_CART_MISMATCH");
      expect((await app.inject({ method: "POST", url: "/api/checkout/preview", headers: auth, payload: { coupon_id: couponId } })).json().error.code).toBe("ALLERGEN_BLOCKED");
      expect((await app.inject({ method: "POST", url: "/api/checkout/place", headers: auth, payload: { confirmation_id: cpnConf } })).json().error.code).toBe("CONFIRMATION_CART_MISMATCH");

      const mcp = await connectLocal(s, userId);
      try {
        expect((await mcp.call("preview_order", {})).result.error.code).toBe("ALLERGEN_BLOCKED");
        expect((await mcp.call("place_order", { confirmation_id: regConf })).result.error.code).toBe("CONFIRMATION_CART_MISMATCH");
      } finally {
        await mcp.close();
      }
      expect(await s.orders.list(userId)).toHaveLength(0);
      expect((await pool.query("select status from reward_coupons where id=$1", [couponId])).rows[0].status).toBe("active");

      // 2. Replace with D0005 -> Genie declares "No dairy, kiwi allergy" -> REST, MCP & coupon blocked
      expect((await app.inject({ method: "DELETE", url: "/api/cart/items/D0010", headers: auth })).statusCode).toBe(200);
      expect((await app.inject({ method: "PUT", url: "/api/cart/items/D0005", headers: auth, payload: { quantity: 1 } })).statusCode).toBe(200);

      let kiwiConv: string | undefined;
      const gKiwi = genieService(s, scripted(["Please clarify your allergies.", "Clarified."]));
      await gKiwi.chat(userId, undefined, "No dairy, kiwi allergy", (e) => {
        if (e.type === "conversation") kiwiConv = e.id;
      });
      expect((await app.inject({ method: "POST", url: "/api/orders/preview", headers: auth, payload: {} })).json().error.code).toBe("ALLERGEN_UNVERIFIED");
      expect((await app.inject({ method: "POST", url: "/api/checkout/preview", headers: auth, payload: { coupon_id: couponId } })).json().error.code).toBe("ALLERGEN_UNVERIFIED");

      // 3. Valid clarification -> compatible coupon checkout succeeds
      await gKiwi.chat(userId, kiwiConv, "My only allergies are dairy and peanuts", () => {});
      const okPrev = await app.inject({ method: "POST", url: "/api/checkout/preview", headers: auth, payload: { coupon_id: couponId } });
      expect(okPrev.statusCode).toBe(200);
      const okPlace = await app.inject({
        method: "POST",
        url: "/api/checkout/place",
        headers: auth,
        payload: { confirmation_id: okPrev.json().confirmation_id },
      });
      expect(okPlace.statusCode).toBe(201);
      expect(okPlace.json().total).toBe(266);
      expect(await s.orders.list(userId)).toHaveLength(1);
      expect((await pool.query("select status from reward_coupons where id=$1", [couponId])).rows[0].status).toBe("used");
    } finally {
      await app.close();
    }
  });
});
