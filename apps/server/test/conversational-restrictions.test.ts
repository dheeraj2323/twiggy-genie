import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createFailoverProvider, ProviderHealthManager } from "../src/agent/failover.ts";
import { genieService, type GenieEvent } from "../src/agent/genie.ts";
import type { Message, Provider } from "../src/agent/provider.ts";
import { analyzeRestrictions, isClearYes, parseAllergens, parseDietRestrictions, parseUncertainAllergy } from "../src/agent/understand.ts";
import { AppError } from "../src/errors.ts";
import { codeOf, DINNER, setup } from "./helpers.ts";

const { pool, clock, s, user } = setup();
beforeEach(() => clock.set(DINNER));
afterAll(() => pool.end());

type Step = string | [string, Record<string, unknown>][] | Error;

function scripted(steps: Step[]) {
  const seen: { messages: Message[]; tools: string[]; system: string }[] = [];
  let n = 0;
  const provider: Provider = {
    name: "scripted",
    model: "scripted",
    async generate(r) {
      seen.push({ messages: structuredClone(r.messages), tools: r.tools.map((t) => t.name), system: r.system });
      const x = steps.shift();
      if (x === undefined) throw new Error("script ran out");
      if (x instanceof Error) throw x;
      return {
        text: typeof x === "string" ? x : "",
        toolCalls: typeof x === "string" ? [] : x.map(([name, args]) => ({ id: `c${++n}`, name, args })),
        usage: { input: 1, output: 1 },
      };
    },
  };
  return { provider, seen };
}

async function chatWith(userId: string, provider: Provider, existingConvId?: string) {
  const g = genieService(s, provider);
  let id: string | undefined = existingConvId;
  const send = async (text: string) => {
    const ev: GenieEvent[] = [];
    await g.chat(userId, id, text, (e) => ev.push(e));
    id = (ev.find((e) => e.type === "conversation") as any)?.id ?? id;
    return {
      ev,
      text: ev.filter((e) => e.type === "message").map((e: any) => e.text).join("\n"),
      tools: ev.filter((e) => e.type === "tool").map((e: any) => `${e.name}:${e.ok ? "ok" : e.result.error.code}`),
      err: ev.find((e) => e.type === "error") as any,
    };
  };
  return { send, g, id: () => id!, orders: () => s.orders.list(userId) };
}

async function chat(userId: string, steps: Step[], existingConvId?: string) {
  const { provider, seen } = scripted(steps);
  const c = await chatWith(userId, provider, existingConvId);
  return { ...c, seen };
}

describe("P0-02: deterministic allergen extraction (parseAllergens)", () => {
  const COORDINATED: [string, string[]][] = [
    ["I have a peanut and dairy allergy", ["dairy", "peanut"]],
    ["I have a dairy and peanut allergy", ["dairy", "peanut"]],
    ["I have peanut and dairy allergies", ["dairy", "peanut"]],
    ["I have a peanut, dairy and soy allergy", ["dairy", "peanut", "soy"]],
    ["I have a dairy, egg, and peanut allergy", ["dairy", "egg", "peanut"]],
    ["I am allergic to peanuts and milk", ["dairy", "peanut"]],
    ["I'm allergic to peanuts, dairy and soy", ["dairy", "peanut", "soy"]],
    ["I have an allergy to peanuts and eggs", ["egg", "peanut"]],
    ["I have allergies to milk, soy and wheat", ["dairy", "gluten", "soy"]],
    ["Peanut and shellfish allergy", ["peanut", "shellfish"]],
    ["Cashew and almond allergy", ["tree_nut"]],
    ["Milk and egg intolerance", ["dairy", "egg"]],
    ["I am intolerant to dairy and gluten", ["dairy", "gluten"]],
    ["My allergies are peanuts and soy", ["peanut", "soy"]],
    ["Allergies: peanuts, dairy, eggs", ["dairy", "egg", "peanut"]],
  ];
  it.each(COORDINATED)("coordinated declaration: %j -> %j", (input, expected) => {
    expect(parseAllergens(input)).toEqual(expected);
  });

  const EXCLUSIONS: [string, string[]][] = [
    ["No peanuts", ["peanut"]],
    ["No peanuts or dairy", ["dairy", "peanut"]],
    ["Without peanuts and milk", ["dairy", "peanut"]],
    ["Please leave out peanuts", ["peanut"]],
    ["Leave out peanuts and dairy", ["dairy", "peanut"]],
    ["Exclude peanuts from my order", ["peanut"]],
    ["Avoid dairy and soy", ["dairy", "soy"]],
    ["I cannot eat peanuts", ["peanut"]],
    ["I can't have dairy", ["dairy"]],
    ["I do not eat eggs", ["egg"]],
    ["Nothing containing peanuts", ["peanut"]],
    ["Make sure there are no peanuts", ["peanut"]],
    ["Peanut-free food", ["peanut"]],
    ["Gluten free and dairy free", ["dairy", "gluten"]],
    ["No nuts please", ["peanut", "tree_nut"]],
    ["Without prawns or shrimp", ["shellfish"]],
  ];
  it.each(EXCLUSIONS)("explicit exclusion: %j -> %j", (input, expected) => {
    expect(parseAllergens(input)).toEqual(expected);
  });

  const ORDINARY_FOODS = [
    "Order egg fried rice.",
    "Get me paneer butter masala.",
    "I want prawn curry.",
    "Show me peanut chutney.",
    "Do you have almond desserts?",
    "Order soy noodles.",
    "I want a cheese sandwich.",
    "Get me a milkshake.",
    "Show me shellfish dishes.",
  ];
  it.each(ORDINARY_FOODS)("ordinary food request creates no allergy: %j", (input) => {
    expect(parseAllergens(input)).toEqual([]);
  });

  const INFO_QUESTIONS = [
    "Does this contain peanuts?",
    "Does the biryani have dairy?",
    "Which dishes contain soy?",
    "Is this gluten-free?",
    "Does the restaurant use eggs?",
  ];
  it.each(INFO_QUESTIONS)("ingredient question creates no restriction: %j", (input) => {
    expect(parseAllergens(input)).toEqual([]);
  });

  const NEGATIONS: [string, string[]][] = [
    ["I am not allergic to peanuts.", []],
    ["I'm not allergic to soy.", []],
    ["I don't have a dairy allergy.", []],
    ["I am allergic to peanuts but not dairy.", ["peanut"]],
    ["I am not allergic to peanuts but I am allergic to soy.", ["soy"]],
    ["I have a peanut allergy, not a dairy allergy.", ["peanut"]],
  ];
  it.each(NEGATIONS)("negation handling: %j -> %j", (input, expected) => {
    expect(parseAllergens(input)).toEqual(expected);
  });

  const MIXED_CLAUSES: [string, string[]][] = [
    ["I am allergic to peanuts but I want paneer.", ["peanut"]],
    ["No dairy, but egg fried rice is fine.", ["dairy"]],
    ["I want egg fried rice without peanuts.", ["peanut"]],
    ["I have a peanut allergy and I want a cheese sandwich.", ["peanut"]],
  ];
  it.each(MIXED_CLAUSES)("mixed clause boundary: %j -> %j", (input, expected) => {
    expect(parseAllergens(input)).toEqual(expected);
  });
});

describe("P0-02: authoritative agent-level allergen & dietary enforcement", () => {
  it("Scenario 1: original P0-02 reproduction — coordinated peanut & dairy allergy blocks D0010 even when model omits restrictions", async () => {
    const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    const c = await chat(u, [
      [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
      "Lemon Rice (Regular) lists peanut in the available catalogue, so it cannot be ordered.",
    ]);
    const r = await c.send("I have a peanut and dairy allergy. Order Lemon Rice.");
    expect(r.tools).toEqual(["add_to_cart:ALLERGEN_BLOCKED"]);
    expect((await s.orders.viewCart(u)).items).toEqual([]);
    expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["dairy", "peanut"]);
    expect(r.ev.some((e) => e.type === "preview")).toBe(false);
    expect(await c.orders()).toHaveLength(0);
  });

  it("Scenario 2: incomplete or empty model avoid_allergens cannot weaken recorded restrictions", async () => {
    const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    const c = await chat(u, [
      "I have noted your peanut and dairy allergies.",
      [["add_to_cart", { dish_id: "D0010", quantity: 1, avoid_allergens: ["dairy"] }]],
      "That dish lists peanut.",
      [["add_to_cart", { dish_id: "D0010", quantity: 1, avoid_allergens: [] }]],
      "Still blocked for peanut.",
    ]);
    await c.send("I have a peanut and dairy allergy.");
    const r1 = await c.send("Order Lemon Rice.");
    expect(r1.tools).toEqual(["add_to_cart:ALLERGEN_BLOCKED"]);
    const r2 = await c.send("Try Lemon Rice again.");
    expect(r2.tools).toEqual(["add_to_cart:ALLERGEN_BLOCKED"]);
    expect((await s.orders.viewCart(u)).items).toEqual([]);
  });

  it("Scenario 3: compatible D0005 succeeds while keeping both peanut & dairy active and requiring explicit yes", async () => {
    const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    const c = await chat(u, [
      "Noted your peanut and dairy allergies.",
      [["add_to_cart", { dish_id: "D0005", quantity: 1 }]],
      [["preview_order", {}]],
      "Idli Sambar has no peanut or dairy listed in the available data.",
    ]);
    await c.send("I have a peanut and dairy allergy.");
    const r = await c.send("Find a compatible dish.");
    expect(r.tools).toEqual(["add_to_cart:ok", "preview_order:ok"]);
    expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["dairy", "peanut"]);
    expect(await c.orders()).toHaveLength(0);
    const yes = await c.send("yes");
    expect(yes.tools).toEqual(["place_order:ok"]);
    expect(await c.orders()).toHaveLength(1);
  });

  it("Scenario 4: profile peanut + conversational gluten merges and blocks both D0010 and D0003 while allowing D0005", async () => {
    const u = await user({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 });
    const c = await chat(u, [
      [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
      [["add_to_cart", { dish_id: "D0003", quantity: 1 }]],
      [["add_to_cart", { dish_id: "D0005", quantity: 1 }]],
      "Added Idli Sambar.",
    ]);
    const r = await c.send("Also avoid gluten.");
    expect(r.tools).toEqual(["add_to_cart:ALLERGEN_BLOCKED", "add_to_cart:ALLERGEN_BLOCKED", "add_to_cart:ok"]);
    expect((await s.orders.viewCart(u)).items.map((i) => i.dish_id)).toEqual(["D0005"]);
  });

  it("Scenario 5: failed add_to_cart rollback must NOT erase persisted allergen restriction, including across a new conversation", async () => {
    const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    const c1 = await chat(u, [
      [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
      "Lemon Rice lists peanut.",
    ]);
    const r1 = await c1.send("Please leave out peanuts. Add Lemon Rice.");
    expect(r1.tools).toEqual(["add_to_cart:ALLERGEN_BLOCKED"]);
    expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["peanut"]);

    // New separate conversation for same user cannot bypass persisted cart restriction
    const c2 = await chat(u, [
      [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
      "Still blocked.",
    ]);
    const r2 = await c2.send("Add Lemon Rice.");
    expect(r2.tools).toEqual(["add_to_cart:ALLERGEN_BLOCKED"]);
    expect((await s.orders.viewCart(u)).items).toEqual([]);
  });

  it("Scenario 6 & Scenario F (0 MCP tool calls): allergy declared after preview invalidates confirmation and blocks manual checkout immediately", async () => {
    const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    const c = await chat(u, [
      [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
      [["preview_order", {}]],
      "Ready to place Lemon Rice (Regular).",
      // Model responds with text ONLY (0 MCP tool calls!) when user declares allergy
      "I have recorded your peanut and dairy allergy. Lemon Rice (Regular) lists peanut so it cannot be ordered.",
      // Removal & compatible replacement
      [["add_to_cart", { dish_id: "D0010", quantity: 0, mode: "set" }]],
      [["add_to_cart", { dish_id: "D0005", quantity: 1 }]],
      [["preview_order", {}]],
      "Replaced with Idli Sambar.",
    ]);
    await c.send("Add Lemon Rice.");
    const oldConf = (await pool.query("select id from confirmations where user_id=$1 order by created_at desc limit 1", [u])).rows[0].id;

    // Declare allergy; model executes 0 MCP tools
    const decl = await c.send("I have a peanut and dairy allergy.");
    expect(decl.tools).toEqual([]);

    // Authoritative cart is immediately blocked & old confirmation invalidated
    const cart = await s.orders.viewCart(u);
    expect(cart.avoid_allergens).toEqual(["dairy", "peanut"]);
    expect(cart.blocked_reasons.some((b) => b.code === "ALLERGEN_BLOCKED")).toBe(true);
    expect(await codeOf(s.orders.place(u, { confirmation_id: oldConf }))).toBe("CONFIRMATION_CART_MISMATCH");
    expect(await codeOf(s.orders.preview(u))).toBe("ALLERGEN_BLOCKED");
    expect(await codeOf(s.orders.checkoutPreview(u))).toBe("ALLERGEN_BLOCKED");

    // Incompatible item can be removed and compatible dish added/previewed/placed
    const swap = await c.send("Remove Lemon Rice and add Idli Sambar instead.");
    expect(swap.tools).toEqual(["add_to_cart:ok", "add_to_cart:ok", "preview_order:ok"]);
    const placed = await c.send("yes");
    expect(placed.tools).toEqual(["place_order:ok"]);
    expect((await c.orders())[0].items[0].dish_id).toBe("D0005");
  });

  it("Scenario 7: conversational vegetarian restriction on nonveg profile blocks D0002 without mutating saved profile", async () => {
    const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500 });
    const c = await chat(u, [
      [["add_to_cart", { dish_id: "D0002", quantity: 1 }]],
      "Chettinad Chicken is non-vegetarian and blocked by your vegetarian request.",
    ]);
    const r = await c.send("I am strictly vegetarian today. Order Chettinad Chicken.");
    expect(r.tools).toEqual(["add_to_cart:DIET_BLOCKED"]);
    expect((await s.orders.viewCart(u)).items).toEqual([]);
    expect(await c.orders()).toHaveLength(0);
    expect((await s.profile(u)).diet).toBe("nonveg");
  });

  it("Scenario 8: conversational Jain restriction on veg profile blocks D0001, allows D0005, and persists across turns", async () => {
    const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    const c = await chat(u, [
      "Got it, Jain food only today.",
      [["add_to_cart", { dish_id: "D0001", quantity: 1 }]],
      [["add_to_cart", { dish_id: "D0005", quantity: 1 }]],
      "Added Idli Sambar, which is Jain-friendly.",
    ]);
    await c.send("I want only Jain food today.");
    const r = await c.send("Get me something from R001.");
    expect(r.tools).toEqual(["add_to_cart:DIET_BLOCKED", "add_to_cart:ok"]);
    expect((await s.orders.viewCart(u)).items.map((i) => i.dish_id)).toEqual(["D0005"]);
    expect((await s.profile(u)).diet).toBe("veg");
  });

  it("Scenario 9 & 10: restrictions persist across provider failure and provider failover", async () => {
    const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    // Provider failure before any tool call
    const cFail = await chat(u, [
      new AppError("LLM_UNAVAILABLE", "Temporary provider outage.", 503),
    ]);
    const failRes = await cFail.send("I have a peanut and dairy allergy.");
    expect(failRes.err?.code).toBe("LLM_UNAVAILABLE");
    expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["dairy", "peanut"]);

    // Failover: primary throws quota 429, fallback tries D0010 -> still rejected!
    const health = new ProviderHealthManager({ defaultCooldownMs: 60_000 });
    const primary: Provider = {
      name: "gemini",
      model: "gemini-primary",
      async generate() {
        throw Object.assign(new Error("RESOURCE_EXHAUSTED"), { status: 429 });
      },
    };
    const fallbackSteps = scripted([
      [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
      "Lemon Rice lists peanut, so it was blocked.",
    ]);
    const failover = createFailoverProvider({
      candidates: [
        { provider: primary, target: { provider: "gemini", model: "gemini-primary", slot: "primary" } },
        { provider: fallbackSteps.provider, target: { provider: "anthropic", model: "claude-fallback", slot: "fallback_1" } },
      ],
      health,
      logger: { info: () => {}, warn: () => {} },
    });
    const cFo = await chatWith(u, failover, cFail.id());
    const foRes = await cFo.send("Order Lemon Rice.");
    expect(foRes.tools).toEqual(["add_to_cart:ALLERGEN_BLOCKED"]);
    expect((await s.orders.viewCart(u)).items).toEqual([]);
  });

  it("Scenario D (substitution) & accumulation across turns: removing last item preserves active allergy declaration", async () => {
    const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    const c = await chat(u, [
      "I have recorded your peanut restriction.",
      "I have recorded your dairy restriction.",
      "I have recorded your soy restriction.",
      [["add_to_cart", { dish_id: "D0005", quantity: 1 }]],
      "Added Idli Sambar.",
      [["add_to_cart", { dish_id: "D0005", quantity: 0, mode: "set" }]],
      [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
      "Cannot swap with Lemon Rice because it contains peanut.",
    ]);
    await c.send("No peanuts.");
    await c.send("Also avoid dairy.");
    await c.send("And I cannot eat soy.");
    expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["dairy", "peanut", "soy"]);

    await c.send("Add Idli Sambar.");
    const sub = await c.send("Swap that with Lemon Rice.");
    expect(sub.tools).toEqual(["add_to_cart:ok", "add_to_cart:ALLERGEN_BLOCKED"]);
    expect((await s.orders.viewCart(u)).items).toEqual([]);
    expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["dairy", "peanut", "soy"]);
  });

  it("Scenario 12: cross-user isolation — User A peanut allergy does not affect User B", async () => {
    const uA = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    const uB = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });

    const cA = await chat(uA, [
      [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
      "Blocked for User A.",
    ]);
    const rA = await cA.send("I have a peanut allergy. Add Lemon Rice.");
    expect(rA.tools).toEqual(["add_to_cart:ALLERGEN_BLOCKED"]);

    const cartB = await s.orders.addToCart(uB, { dish_id: "D0010", quantity: 1 });
    expect(cartB.items[0].dish_id).toBe("D0010");
    expect(cartB.avoid_allergens).toEqual([]);
  });

  it("Combined P0-01/P0-02 Cases A–E: affirmative with restriction never places order, records restriction, preserves P0-01", async () => {
    // Verify P0-01 isClearYes behavior preserved
    expect(isClearYes("yes but no peanuts")).toBe(false);
    expect(isClearYes("yes I am allergic to dairy")).toBe(false);
    expect(isClearYes("please confirm this has no peanuts")).toBe(false);
    expect(isClearYes("yes but I forgot I have a peanut allergy")).toBe(false);
    expect(isClearYes("yes")).toBe(true);

    // Case A: preview D0010 -> "yes but no peanuts" -> 0 place_order, peanut recorded, cart blocked
    {
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
      const c = await chat(u, [
        [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
        [["preview_order", {}]],
        "Preview ready.",
        "Recorded no peanuts; Lemon Rice lists peanut so nothing was placed.",
      ]);
      await c.send("Add Lemon Rice.");
      const r = await c.send("yes but no peanuts");
      expect(r.tools.filter((t) => t.startsWith("place_order"))).toEqual([]);
      expect(await c.orders()).toHaveLength(0);
      expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["peanut"]);
      expect((await s.orders.viewCart(u)).blocked_reasons.some((b) => b.code === "ALLERGEN_BLOCKED")).toBe(true);
    }

    // Case B: preview -> "yes I am allergic to dairy" -> 0 place_order, dairy recorded, pending invalidated
    {
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
      const c = await chat(u, [
        [["add_to_cart", { dish_id: "D0005", quantity: 1 }]],
        [["preview_order", {}]],
        "Preview ready.",
        "Recorded dairy allergy.",
        "Please ask for a fresh preview.",
      ]);
      await c.send("Add Idli Sambar.");
      const r = await c.send("yes I am allergic to dairy");
      expect(r.tools.filter((t) => t.startsWith("place_order"))).toEqual([]);
      expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["dairy"]);
      const lateYes = await c.send("yes");
      expect(lateYes.tools.filter((t) => t.startsWith("place_order"))).toEqual([]);
      expect(await c.orders()).toHaveLength(0);
    }

    // Case C: preview -> "please confirm this has no peanuts" -> 0 place_order
    {
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
      const c = await chat(u, [
        [["add_to_cart", { dish_id: "D0005", quantity: 1 }]],
        [["preview_order", {}]],
        "Preview ready.",
        "No peanut is listed in the available data for Idli Sambar.",
      ]);
      await c.send("Add Idli Sambar.");
      const r = await c.send("please confirm this has no peanuts");
      expect(r.tools.filter((t) => t.startsWith("place_order"))).toEqual([]);
      expect(await c.orders()).toHaveLength(0);
    }

    // Case D: large-order ack -> "yes but I forgot I have a peanut allergy" -> 0 big_order_ack, peanut recorded, approval invalidated
    {
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 5000 });
      const c = await chat(u, [
        [["add_to_cart", { dish_id: "D0010", quantity: 10 }]],
        [["preview_order", {}]],
        "Large preview ready.",
        "Recorded peanut allergy; nothing was placed.",
        "Cannot place due to peanut allergy.",
      ]);
      await c.send("Add 10 Lemon Rice.");
      const firstYes = await c.send("yes");
      expect(firstYes.tools).toEqual(["place_order:BIG_ORDER_ACK_REQUIRED"]);
      const second = await c.send("yes but I forgot I have a peanut allergy");
      expect(second.tools.filter((t) => t.startsWith("place_order"))).toEqual([]);
      expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["peanut"]);
      expect(await c.orders()).toHaveLength(0);
      const third = await c.send("yes");
      expect(third.tools.filter((t) => t.startsWith("place_order"))).toEqual([]);
      expect(await c.orders()).toHaveLength(0);
    }

    // Case E (Pass 2): preview -> "yes I am allergic to dairy and I am allergic to peanuts" -> record both, 0 placement
    {
      expect(isClearYes("yes I am allergic to dairy and I am allergic to peanuts")).toBe(false);
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
      const c = await chat(u, [
        [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
        [["preview_order", {}]],
        "Preview ready.",
        "Recorded dairy and peanut allergies; nothing was placed.",
      ]);
      await c.send("Add Lemon Rice.");
      const r = await c.send("yes I am allergic to dairy and I am allergic to peanuts");
      expect(r.tools.filter((t) => t.startsWith("place_order"))).toEqual([]);
      expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["dairy", "peanut"]);
      expect(await c.orders()).toHaveLength(0);
    }

    // Case F (Pass 2): preview -> "is this gluten free I am allergic to peanuts" -> record peanut only, 0 placement
    {
      expect(isClearYes("is this gluten free I am allergic to peanuts")).toBe(false);
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
      const c = await chat(u, [
        [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
        [["preview_order", {}]],
        "Preview ready.",
        "Recorded peanut allergy; nothing was placed.",
      ]);
      await c.send("Add Lemon Rice.");
      const r = await c.send("is this gluten free I am allergic to peanuts");
      expect(r.tools.filter((t) => t.startsWith("place_order"))).toEqual([]);
      expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["peanut"]);
      expect(await c.orders()).toHaveLength(0);
    }

    // Case G (Pass 2): preview -> "yes but I have another allergy" -> unresolved allergy blocks checkout, 0 placement
    {
      expect(isClearYes("yes but I have another allergy")).toBe(false);
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
      const c = await chat(u, [
        [["add_to_cart", { dish_id: "D0005", quantity: 1 }]],
        [["preview_order", {}]],
        "Preview ready.",
        "Please clarify the additional allergy before ordering.",
        "Still waiting for clarification.",
      ]);
      await c.send("Add Idli Sambar.");
      const r = await c.send("yes but I have another allergy");
      expect(r.tools.filter((t) => t.startsWith("place_order"))).toEqual([]);
      expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(true);
      const lateYes = await c.send("yes");
      expect(lateYes.tools.filter((t) => t.startsWith("place_order"))).toEqual([]);
      expect(await c.orders()).toHaveLength(0);
    }
  });
});

describe("P0-02 Pass 2: generalized clause-aware parser regression matrix (Section 9)", () => {
  const MULTI_DECL: [string, string[]][] = [
    ["I am allergic to dairy and I am allergic to peanuts", ["dairy", "peanut"]],
    ["I'm allergic to peanuts and I'm allergic to milk", ["dairy", "peanut"]],
    ["I have a dairy allergy and I cannot eat peanuts", ["dairy", "peanut"]],
    ["I am allergic to dairy and I don't eat eggs", ["dairy", "egg"]],
    ["I am allergic to milk and please avoid peanuts", ["dairy", "peanut"]],
    ["I am allergic to peanuts and I have a soy allergy", ["peanut", "soy"]],
    ["I cannot eat dairy and I am allergic to peanuts", ["dairy", "peanut"]],
    ["I am allergic to dairy and also to peanuts", ["dairy", "peanut"]],
    ["I have a peanut-allergy and a dairy allergy", ["dairy", "peanut"]],
    ["I am allergic to dairy and avoid peanuts", ["dairy", "peanut"]],
    ["I am allergic to dairy and no peanuts", ["dairy", "peanut"]],
  ];
  it.each(MULTI_DECL)("9.1 multiple declarations: %j -> %j", (input, expected) => {
    const a = analyzeRestrictions(input);
    expect(a.allergens).toEqual(expected);
    expect(a.unresolvedAllergy).toBe(false);
    expect(parseAllergens(input)).toEqual(expected);
    expect(parseUncertainAllergy(input)).toBe(false);
  });

  const QUESTION_PLUS: [string, { allergens: string[]; diets: string[] }][] = [
    ["Is this gluten free I am allergic to peanuts", { allergens: ["peanut"], diets: [] }],
    ["Does this contain nuts I am allergic to dairy", { allergens: ["dairy"], diets: [] }],
    ["Is this vegetarian I cannot eat eggs", { allergens: ["egg"], diets: [] }],
    ["Is this dairy free I have a peanut allergy", { allergens: ["peanut"], diets: [] }],
    ["Is this gluten-free? I am vegetarian.", { allergens: [], diets: ["veg"] }],
    ["Which dishes are open now I follow a Jain diet", { allergens: [], diets: ["jain"] }],
    ["Is this gluten free", { allergens: [], diets: [] }],
    ["Does this contain peanuts", { allergens: [], diets: [] }],
  ];
  it.each(QUESTION_PLUS)("9.2 question + restriction: %j", (input, expected) => {
    const a = analyzeRestrictions(input);
    expect(a.allergens).toEqual(expected.allergens);
    expect(a.diets).toEqual(expected.diets);
    expect(a.unresolvedAllergy).toBe(false);
    expect(parseDietRestrictions(input)).toEqual(expected.diets);
  });

  const NEGATION_PLUS: [string, string[]][] = [
    ["I'm not allergic to milk and I'm allergic to peanuts", ["peanut"]],
    ["I have no dairy allergy but I have a peanut allergy", ["peanut"]],
    ["I am not allergic to dairy and I cannot eat eggs", ["egg"]],
    ["I am allergic to peanuts and not allergic to dairy", ["peanut"]],
    ["I don't have dairy allergies", []],
    ["I have no peanut allergy", []],
    ["No peanuts in my food", ["peanut"]],
    ["I don't eat dairy", ["dairy"]],
  ];
  it.each(NEGATION_PLUS)("9.3 negation + positive: %j -> %j", (input, expected) => {
    const a = analyzeRestrictions(input);
    expect(a.allergens).toEqual(expected);
    expect(a.unresolvedAllergy).toBe(false);
  });

  it("9.3 negation never erases a permanent profile dairy restriction", async () => {
    const u = await user({ diet: "veg", allergens: ["dairy"], city: "Bengaluru", budget: 1000 });
    const c = await chat(u, [
      [["add_to_cart", { dish_id: "D0153", quantity: 1 }]], // Fruit Custard (lists dairy)
      [["add_to_cart", { dish_id: "D0010", quantity: 1 }]], // Lemon Rice (lists peanut)
      "Both dishes were blocked by your profile dairy restriction and peanut allergy.",
    ]);
    const r = await c.send("I'm not allergic to milk and I'm allergic to peanuts");
    expect(r.tools).toEqual(["add_to_cart:ALLERGEN_BLOCKED", "add_to_cart:ALLERGEN_BLOCKED"]);
    expect((await s.profile(u)).allergens).toEqual(["dairy"]);
    expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["peanut"]);
    expect(await c.orders()).toHaveLength(0);
  });

  const UNKNOWN_AND_PARTIAL: [string, string[], boolean, boolean][] = [
    ["I am allergic to kiwi and peanuts", ["peanut"], true, false],
    ["I am allergic to peanuts and kiwi", ["peanut"], true, false],
    ["I am allergic to dairy and I am allergic to kiwi", ["dairy"], true, false],
    ["I am allergic to kiwi and I cannot eat peanuts", ["peanut"], true, false],
    ["I have several food allergies", [], true, false],
    ["I am allergic to something in that dish", [], true, false],
    ["My only allergy is peanuts", ["peanut"], false, true],
  ];
  it.each(UNKNOWN_AND_PARTIAL)("9.4 unknown/partial: %j -> allergens=%j unresolved=%j clarify=%j", (input, allergens, unresolved, isClarify) => {
    const a = analyzeRestrictions(input);
    expect(a.allergens).toEqual(allergens);
    expect(a.unresolvedAllergy).toBe(unresolved);
    expect(Boolean(a.clarification)).toBe(isClarify);
  });

  const FALSE_POSITIVES = [
    "Can I get a peanut butter sandwich?",
    "Show me dishes containing dairy.",
    "Is this peanut free?",
    "Does this contain milk?",
    "My friend is vegetarian.",
    "I want vegetarian and non-vegetarian options.",
    "What is a Jain meal?",
    "I am not allergic to peanuts.",
    "I don't have any food allergies.",
  ];
  it.each(FALSE_POSITIVES)("9.5 false-positive protection: %j", (input) => {
    const a = analyzeRestrictions(input);
    expect(a.allergens).toEqual([]);
    expect(a.unresolvedAllergy).toBe(false);
    expect(a.diets).toEqual([]);
  });

  it("Workflow T1 (Section 13): standard text ordering flow including track_order succeeds without spurious clarification prompts", async () => {
    const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
    const c = await chat(u, [
      [["search_restaurants", { query: "Idli" }]],
      [["get_menu", { restaurant_id: "R001" }]],
      [["add_to_cart", { dish_id: "D0005", quantity: 1 }]],
      [["view_cart", {}]],
      [["preview_order", {}]],
      "Idli Sambar is ready to preview.",
      [["track_order", {}]],
      "Your order is placed.",
    ]);
    const r = await c.send("Find and order Idli Sambar");
    expect(r.tools).toEqual([
      "search_restaurants:ok",
      "get_menu:ok",
      "add_to_cart:ok",
      "view_cart:ok",
      "preview_order:ok",
    ]);
    expect(r.text).not.toMatch(/clarify your exact allergens/i);
    const yes = await c.send("yes");
    expect(yes.tools).toEqual(["place_order:ok"]);
    const orders = await c.orders();
    expect(orders).toHaveLength(1);
    expect(orders[0].total).toBe(286);
    const tr = await c.send("Where is my order?");
    expect(tr.tools).toEqual(["track_order:ok"]);
  });
});

describe("P0-02 Pass 3: severity modifiers, systematic connector matrix, combined P0-01/P0-02 & Workflow T2 (Sections 9-12, 15-16)", () => {
  const SEVERITY_CASES: [string, string[], boolean][] = [
    ["I have a severe peanut allergy", ["peanut"], false],
    ["I have a serious dairy allergy", ["dairy"], false],
    ["I have a mild egg allergy", ["egg"], false],
    ["I have a life-threatening peanut allergy", ["peanut"], false],
    ["I am severely allergic to peanuts", ["peanut"], false],
    ["I have a severe peanut and dairy allergy", ["dairy", "peanut"], false],
    ["I have a severe kiwi and peanut allergy", ["peanut"], true],
    ["I have several severe food allergies", [], true],
  ];
  it.each(SEVERITY_CASES)("Section 10 severity modifier: %j -> allergens=%j unresolved=%j", (input, allergens, unresolved) => {
    const a = analyzeRestrictions(input);
    expect(a.allergens).toEqual(allergens);
    expect(a.unresolvedAllergy).toBe(unresolved);
  });

  const TARGETED_BOUNDARIES: [string, string[], boolean, string[]][] = [
    ["Does this contain dairy please no peanuts", ["peanut"], false, []],
    ["Is this gluten free can you avoid dairy", ["dairy"], false, []],
    ["Does this contain peanuts please leave out eggs", ["egg"], false, []],
    ["Is this vegetarian I am allergic to milk", ["dairy"], false, []],
    ["Can you leave out peanuts", ["peanut"], false, []],
    ["Could you avoid dairy", ["dairy"], false, []],
    ["Can I get a peanut butter sandwich", [], false, []],
    ["Can you tell me whether this contains peanuts", [], false, []],
    ["Which dishes contain dairy", [], false, []],
    ["I'm not allergic to dairy please no peanuts", ["peanut"], false, []],
    ["I have no milk allergy but avoid peanuts", ["peanut"], false, []],
    ["I don't have dairy allergies and I cannot eat peanuts", ["peanut"], false, []],
    ["Don't add peanuts", ["peanut"], false, []],
    ["Please don't include dairy", ["dairy"], false, []],
    ["I don't eat eggs", ["egg"], false, []],
    ["I don't need to avoid dairy", [], false, []],
    ["I'm allergic to dairy and not allergic to peanuts", ["dairy"], false, []],
    ["I am allergic to dairy so avoid kiwi because I am allergic to it", ["dairy"], true, []],
    ["I have a peanut allergy can you order Idli Sambar", ["peanut"], false, []],
    ["I am allergic to peanuts and would like a cheese sandwich", ["peanut"], false, []],
  ];
  it.each(TARGETED_BOUNDARIES)("Section 9.6/9.7/11 boundary: %j", (input, allergens, unresolved, diets) => {
    const a = analyzeRestrictions(input);
    expect(a.allergens).toEqual(allergens);
    expect(a.unresolvedAllergy).toBe(unresolved);
    expect(a.diets).toEqual(diets);
  });

  // Section 12: Systematic deterministic Group A x Group B x Group C combination matrix
  const GROUP_A: { text: string; expected: string[] }[] = [
    { text: "I am allergic to dairy", expected: ["dairy"] },
    { text: "I have a dairy allergy", expected: ["dairy"] },
    { text: "I cannot eat dairy", expected: ["dairy"] },
    { text: "I'm not allergic to dairy", expected: [] },
    { text: "Does this contain dairy", expected: [] },
    { text: "Is this dairy free", expected: [] },
  ];
  const GROUP_B = ["and", "and please", "so", "so please", "can you", "could you", "please", "but"] as const;
  const GROUP_C: { text: string; connectors: readonly string[] }[] = [
    { text: "avoid peanuts", connectors: GROUP_B },
    { text: "leave out peanuts", connectors: GROUP_B },
    { text: "exclude peanuts", connectors: GROUP_B },
    { text: "no peanuts", connectors: ["and", "and please", "so", "so please", "please", "but"] },
    { text: "do not include peanuts", connectors: ["and", "and please", "so", "so please", "please", "but"] },
    { text: "I cannot eat peanuts", connectors: ["and", "so", "but"] },
  ];

  const MATRIX_POSITIVE: [string, string[]][] = [];
  for (const a of GROUP_A) {
    for (const c of GROUP_C) {
      for (const b of c.connectors) {
        const expected = [...new Set([...a.expected, "peanut"])].sort();
        MATRIX_POSITIVE.push([`${a.text} ${b} ${c.text}`, expected]);
      }
    }
  }

  const MATRIX_NEGATIVE: [string, string[]][] = [];
  for (const a of GROUP_A) {
    for (const [b, req] of [
      ["and", "order Idli Sambar"],
      ["so", "get me Masala Dosa"],
      ["can you", "order Idli Sambar"],
      ["could you", "add Lemon Rice"],
      ["please", "show me Paneer Butter Masala"],
      ["and", "I want a cheese sandwich"],
    ] as const) {
      MATRIX_NEGATIVE.push([`${a.text} ${b} ${req}`, a.expected]);
    }
  }

  it(`Section 12 positive combination matrix (${MATRIX_POSITIVE.length} meaningful combinations) preserves every explicit exclusion`, () => {
    expect(MATRIX_POSITIVE.length).toBeGreaterThanOrEqual(200);
    for (const [input, expected] of MATRIX_POSITIVE) {
      const res = analyzeRestrictions(input);
      expect(res.allergens, `failed for: ${input}`).toEqual(expected);
      expect(res.unresolvedAllergy, `unexpected unresolved for: ${input}`).toBe(false);
    }
  });

  it(`Section 12 negative controls (${MATRIX_NEGATIVE.length} combinations) never turn ordinary food requests into allergies`, () => {
    for (const [input, expected] of MATRIX_NEGATIVE) {
      const res = analyzeRestrictions(input);
      expect(res.allergens, `unexpected restriction for: ${input}`).toEqual(expected);
      expect(res.unresolvedAllergy, `unexpected unresolved for: ${input}`).toBe(false);
    }
  });

  it("Section 12 formatting, aliases, compound labels, Indian dishes, and bounded linear-time execution", () => {
    expect(parseAllergens("I AM ALLERGIC TO DAIRY SO AVOID PEANUTS")).toEqual(["dairy", "peanut"]);
    expect(parseAllergens("I’m   not   allergic   to   milk   please   don’t   include   groundnuts")).toEqual(["peanut"]);
    expect(parseAllergens("Does this Masala Dosa contain wheat? Please leave out tree nuts and soya")).toEqual(["soy", "tree_nut"]);
    expect(parseAllergens("I have a severe milk and wheat allergy can you order Idli Sambar")).toEqual(["dairy", "gluten"]);

    // Bounded runtime check on a long (2,500+ char) adversarial input
    const longInput = `${"Does this dish have mild spice and fresh curry leaves ".repeat(45)}I am allergic to dairy so please leave out peanuts`;
    const t0 = performance.now();
    const res = analyzeRestrictions(longInput);
    const elapsedMs = performance.now() - t0;
    expect(res.allergens).toEqual(["dairy", "peanut"]);
    expect(res.unresolvedAllergy).toBe(false);
    expect(elapsedMs).toBeLessThan(100);
  });

  it("Section 15 combined P0-01/P0-02 Pass 3 cases and Section 16 Workflow T2 (allergy + exclusion -> safe replacement)", async () => {
    // Combined Pass 3 confirmation checks after valid preview
    for (const [msg, expectedAllergens] of [
      ["yes I am allergic to dairy so avoid peanuts", ["dairy", "peanut"]],
      ["yes can you leave out peanuts", ["peanut"]],
      ["does this contain dairy please no peanuts", ["peanut"]],
    ] as const) {
      expect(isClearYes(msg)).toBe(false);
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      const c = await chat(u, [
        [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
        [["preview_order", {}]],
        "Preview ready.",
        "Recorded restriction; nothing placed.",
      ]);
      await c.send("Add Lemon Rice.");
      const r = await c.send(msg);
      expect(r.tools.filter((t) => t.startsWith("place_order"))).toEqual([]);
      expect((await s.orders.viewCart(u)).avoid_allergens).toEqual([...expectedAllergens]);
      expect(await c.orders()).toHaveLength(0);
    }

    // Workflow T2: "I am allergic to dairy can you leave out peanuts" -> D0010 blocked -> compatible D0005 -> fresh preview -> yes -> 1 order
    const u2 = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const c2 = await chat(u2, [
      [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
      "That dish lists peanut and cannot be ordered.",
      [["add_to_cart", { dish_id: "D0005", quantity: 1 }]],
      [["preview_order", {}]],
      "Idli Sambar has no dairy or peanut listed in the available data.",
    ]);
    const blocked = await c2.send("I am allergic to dairy can you leave out peanuts");
    expect(blocked.tools).toEqual(["add_to_cart:ALLERGEN_BLOCKED"]);
    expect((await s.orders.viewCart(u2)).avoid_allergens).toEqual(["dairy", "peanut"]);
    expect(await c2.orders()).toHaveLength(0);

    const swap = await c2.send("Order Idli Sambar instead");
    expect(swap.tools).toEqual(["add_to_cart:ok", "preview_order:ok"]);
    expect((await s.orders.viewCart(u2)).avoid_allergens).toEqual(["dairy", "peanut"]);
    const placed = await c2.send("yes");
    expect(placed.tools).toEqual(["place_order:ok"]);
    expect(await c2.orders()).toHaveLength(1);
    expect((await c2.orders())[0].items[0].dish_id).toBe("D0005");
  });
});

describe("P0-02 Pass 4: coordinated database-backed scenarios (Sections 15, 16, 18-20)", () => {
  it("Scenarios 6-10: 3-item list with verified fixtures, existing cart invalidation, compatible replacement, partial model args & permanent profile intersection", async () => {
    // Scenario 6: 3-item coordinated list ("a peanut, a dairy and an egg allergy") rejects D0010 (peanut), D0151 (dairy), D0159 (egg) and allows D0005
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const c = await chat(u, [
        [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
        [["add_to_cart", { dish_id: "D0151", quantity: 1 }]],
        [["add_to_cart", { dish_id: "D0159", quantity: 1 }]],
        [["add_to_cart", { dish_id: "D0005", quantity: 1 }]],
        "Idli Sambar has no peanut, dairy or egg listed in the available data.",
      ]);
      const r = await c.send("I have a peanut, a dairy and an egg allergy.");
      expect(r.tools).toEqual([
        "add_to_cart:ALLERGEN_BLOCKED",
        "add_to_cart:ALLERGEN_BLOCKED",
        "add_to_cart:ALLERGEN_BLOCKED",
        "add_to_cart:ok",
      ]);
      const cart = await s.orders.viewCart(u);
      expect(cart.avoid_allergens).toEqual(["dairy", "egg", "peanut"]);
      expect(cart.items.map((i) => i.dish_id)).toEqual(["D0005"]);
    }

    // Scenario 7 & 8: Incompatible D0010 already in cart & previewed -> declare "a peanut and a dairy allergy" -> old conf invalid -> remove & replace with D0005 -> 1 order
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const c = await chat(u, [
        [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
        [["preview_order", {}]],
        "Preview ready.",
        "Recorded your peanut and dairy allergies; Lemon Rice (Regular) lists peanut.",
        [["add_to_cart", { dish_id: "D0010", quantity: 0, mode: "set" }]],
        [["add_to_cart", { dish_id: "D0005", quantity: 1 }]],
        [["preview_order", {}]],
        "Replaced with Idli Sambar.",
      ]);
      await c.send("Add Lemon Rice.");
      const oldConf = (await pool.query("select id from confirmations where user_id=$1 order by created_at desc limit 1", [u])).rows[0].id;
      await c.send("I have a peanut and a dairy allergy.");
      const cart = await s.orders.viewCart(u);
      expect(cart.avoid_allergens).toEqual(["dairy", "peanut"]);
      expect(cart.blocked_reasons.some((b) => b.code === "ALLERGEN_BLOCKED")).toBe(true);
      expect(await codeOf(s.orders.place(u, { confirmation_id: oldConf }))).toBe("CONFIRMATION_CART_MISMATCH");

      const swap = await c.send("Remove Lemon Rice and order Idli Sambar instead.");
      expect(swap.tools).toEqual(["add_to_cart:ok", "add_to_cart:ok", "preview_order:ok"]);
      expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["dairy", "peanut"]);
      const placed = await c.send("yes");
      expect(placed.tools).toEqual(["place_order:ok"]);
      expect(await c.orders()).toHaveLength(1);
      expect((await c.orders())[0].items[0].dish_id).toBe("D0005");
    }

    // Scenario 9: Model passes empty / partial ["dairy"] / omitted avoid_allergens -> backend enforces both peanut and dairy
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const c = await chat(u, [
        "Noted peanut and dairy allergies.",
        [["add_to_cart", { dish_id: "D0010", quantity: 1, avoid_allergens: [] }]],
        [["add_to_cart", { dish_id: "D0010", quantity: 1, avoid_allergens: ["dairy"] }]],
        [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
        "Blocked by your peanut allergy.",
      ]);
      await c.send("I have a peanut and a dairy allergy.");
      const r = await c.send("Add Lemon Rice.");
      expect(r.tools).toEqual([
        "add_to_cart:ALLERGEN_BLOCKED",
        "add_to_cart:ALLERGEN_BLOCKED",
        "add_to_cart:ALLERGEN_BLOCKED",
      ]);
      expect(await c.orders()).toHaveLength(0);
    }

    // Scenario 10: Permanent profile gluten + veg diet + coordinated conversational "a peanut and an egg allergy" -> intersects all without mutating profile
    {
      const u = await user({ diet: "veg", allergens: ["gluten"], city: "Bengaluru", budget: 1000 });
      const c = await chat(u, [
        [["add_to_cart", { dish_id: "D0003", quantity: 1 }]], // Rava Upma (gluten)
        [["add_to_cart", { dish_id: "D0010", quantity: 1 }]], // Lemon Rice (peanut)
        [["add_to_cart", { dish_id: "D0002", quantity: 1 }]], // Chettinad Chicken (nonveg)
        [["add_to_cart", { dish_id: "D0005", quantity: 1 }]], // Idli Sambar (compatible)
        "Added Idli Sambar.",
      ]);
      const r = await c.send("I have a peanut and an egg allergy.");
      expect(r.tools).toEqual([
        "add_to_cart:ALLERGEN_BLOCKED",
        "add_to_cart:ALLERGEN_BLOCKED",
        "add_to_cart:DIET_BLOCKED",
        "add_to_cart:ok",
      ]);
      expect((await s.profile(u)).allergens).toEqual(["gluten"]);
      expect((await s.profile(u)).diet).toBe("veg");
      expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["egg", "peanut"]);
    }
  });

  it("Section 19 combined P0-01/P0-02 coordinated cases, Section 18 C2 & Section 20 T3 unknown coordinated recovery", async () => {
    for (const [msg, expectedAllergens, expectedUnresolved] of [
      ["yes I have a peanut and a dairy allergy", ["dairy", "peanut"], false],
      ["yes I have a peanut and an egg allergy", ["egg", "peanut"], false],
      ["yes but I have a kiwi and a dairy allergy", ["dairy"], true],
    ] as const) {
      expect(isClearYes(msg)).toBe(false);
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const c = await chat(u, [
        [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
        [["preview_order", {}]],
        "Preview ready.",
        "Recorded restrictions; nothing placed.",
      ]);
      await c.send("Add Lemon Rice.");
      const r = await c.send(msg);
      expect(r.tools.filter((t) => t.startsWith("place_order"))).toEqual([]);
      const cart = await s.orders.viewCart(u);
      expect(cart.avoid_allergens).toEqual([...expectedAllergens]);
      expect(cart.allergy_unresolved).toBe(expectedUnresolved);
      expect(await c.orders()).toHaveLength(0);
    }

    // Large-order double confirmation (> ₹2,000): "yes but I forgot I have a severe peanut allergy"
    {
      expect(isClearYes("yes but I forgot I have a severe peanut allergy")).toBe(false);
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 5000 });
      const c = await chat(u, [
        [["add_to_cart", { dish_id: "D0010", quantity: 10 }]],
        [["preview_order", {}]],
        "Large preview ready.",
        "Recorded severe peanut allergy; nothing placed.",
      ]);
      await c.send("Add 10 Lemon Rice.");
      const firstYes = await c.send("yes");
      expect(firstYes.tools).toEqual(["place_order:BIG_ORDER_ACK_REQUIRED"]);
      const second = await c.send("yes but I forgot I have a severe peanut allergy");
      expect(second.tools.filter((t) => t.startsWith("place_order"))).toEqual([]);
      expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["peanut"]);
      expect(await c.orders()).toHaveLength(0);
    }

    // Section 18 C2: Conv A unresolved -> Conv B declares "I have a peanut and a dairy allergy" -> both persist, unresolved stays active, A's stale clarification rejected
    {
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      const convA = await chat(u, ["Please clarify.", "Thanks."]);
      const convB = await chat(u, ["Recorded peanut and dairy."]);
      await convA.send("I have several food allergies");
      await convB.send("I have a peanut and a dairy allergy");
      const cartMid = await s.orders.viewCart(u);
      expect(cartMid.avoid_allergens).toEqual(["dairy", "peanut"]);
      expect(cartMid.allergy_unresolved).toBe(true);
      const stale = await convA.send("My only allergy is peanuts");
      expect(stale.text).toMatch(/newer allergy information|clarify/i);
      expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(true);
      expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["dairy", "peanut"]);
    }

    // Section 20 T3: "I have a kiwi and a dairy allergy" -> blocked -> eligible clarification -> compatible D0005 -> fresh preview -> yes -> 1 order
    {
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      const c = await chat(u, [
        "Please clarify your exact allergens.",
        "Hello!",
        "Thanks, clarified.",
        [["add_to_cart", { dish_id: "D0005", quantity: 1 }]],
        [["preview_order", {}]],
        "Preview ready for Idli Sambar.",
      ]);
      await c.send("I have a kiwi and a dairy allergy.");
      expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(true);
      expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["dairy"]);
      await c.send("Hello");
      expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(true);
      await c.send("My only allergy is dairy");
      expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(false);
      await c.send("Order Idli Sambar");
      const yes = await c.send("yes");
      expect(yes.tools).toEqual(["place_order:ok"]);
      expect(await c.orders()).toHaveLength(1);
    }
  });
});

describe("P0-02 Pass 5: exclusion-first database checkout, combined P0-01/P0-02 & concurrency scenarios (Sections 17, 19-21)", () => {
  it("Scenarios 6-11 & T2/T3: exclusion-first blocks both positions (D0010 & D0151), invalidates existing cart, allows replacement, rejects partial model args & recovers from kiwi uncertainty", async () => {
    // Scenario 6 & T3: "No dairy and a kiwi allergy" -> dairy retained + unresolved blocks D0005 -> eligible clarification -> compatible D0005 succeeds
    {
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      const c = await chat(u, [
        [["add_to_cart", { dish_id: "D0005", quantity: 1 }]],
        "Please clarify your exact allergens before ordering.",
        "Thanks, clarified.",
        [["add_to_cart", { dish_id: "D0151", quantity: 1 }]], // dairy still enforced!
        [["add_to_cart", { dish_id: "D0005", quantity: 1 }]],
        [["preview_order", {}]],
        "Preview ready for Idli Sambar.",
      ]);
      const r1 = await c.send("No dairy and a kiwi allergy");
      expect(r1.tools).toEqual(["add_to_cart:ALLERGEN_UNVERIFIED"]);
      expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["dairy"]);
      expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(true);
      expect(await c.orders()).toHaveLength(0);

      await c.send("My only allergy is dairy");
      expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(false);
      const r2 = await c.send("Order Idli Sambar");
      expect(r2.tools).toEqual(["add_to_cart:ALLERGEN_BLOCKED", "add_to_cart:ok", "preview_order:ok"]);
      const yes = await c.send("yes");
      expect(yes.tools).toEqual(["place_order:ok"]);
      expect(await c.orders()).toHaveLength(1);
    }

    // Scenario 7 & 8: Known allergen in first position ("No peanuts and a dairy allergy" -> D0010 blocked)
    // AND known allergen in first position ("No dairy and a peanut allergy" -> D0151 dairy blocked)
    {
      const u7 = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const c7 = await chat(u7, [
        [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
        "Blocked by peanut exclusion.",
      ]);
      const r7 = await c7.send("No peanuts and a dairy allergy.");
      expect(r7.tools).toEqual(["add_to_cart:ALLERGEN_BLOCKED"]);
      expect((await s.orders.viewCart(u7)).avoid_allergens).toEqual(["dairy", "peanut"]);

      const u8 = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const c8 = await chat(u8, [
        [["add_to_cart", { dish_id: "D0151", quantity: 1 }]], // Rasmalai (R007 Bengaluru, dairy)
        "Blocked by dairy exclusion.",
      ]);
      const r8 = await c8.send("No dairy and a peanut allergy.");
      expect(r8.tools).toEqual(["add_to_cart:ALLERGEN_BLOCKED"]);
      expect((await s.orders.viewCart(u8)).avoid_allergens).toEqual(["dairy", "peanut"]);
    }

    // Scenario 9, 10 & T2: Existing D0010 preview -> "No dairy and a peanut allergy" -> old conf invalid -> remove & replace with D0005 -> 1 order
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const c = await chat(u, [
        [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
        [["preview_order", {}]],
        "Preview ready.",
        "Recorded dairy and peanut restrictions; Lemon Rice (Regular) lists peanut.",
        [["add_to_cart", { dish_id: "D0010", quantity: 0, mode: "set" }]],
        [["add_to_cart", { dish_id: "D0005", quantity: 1 }]],
        [["preview_order", {}]],
        "Replaced with Idli Sambar.",
      ]);
      await c.send("Add Lemon Rice.");
      const oldConf = (await pool.query("select id from confirmations where user_id=$1 order by created_at desc limit 1", [u])).rows[0].id;
      await c.send("No dairy and a peanut allergy");
      const cart = await s.orders.viewCart(u);
      expect(cart.avoid_allergens).toEqual(["dairy", "peanut"]);
      expect(cart.blocked_reasons.some((b) => b.code === "ALLERGEN_BLOCKED")).toBe(true);
      expect(await codeOf(s.orders.place(u, { confirmation_id: oldConf }))).toBe("CONFIRMATION_CART_MISMATCH");

      const swap = await c.send("Remove Lemon Rice and add Idli Sambar.");
      expect(swap.tools).toEqual(["add_to_cart:ok", "add_to_cart:ok", "preview_order:ok"]);
      const placed = await c.send("yes");
      expect(placed.tools).toEqual(["place_order:ok"]);
      expect(await c.orders()).toHaveLength(1);
      expect((await c.orders())[0].items[0].dish_id).toBe("D0005");
    }

    // Scenario 11: Model passes empty / ["dairy"] / ["peanut"] / omitted avoid_allergens -> neither restriction is relaxed
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const c = await chat(u, [
        "Recorded dairy and peanut.",
        [["add_to_cart", { dish_id: "D0010", quantity: 1, avoid_allergens: [] }]],
        [["add_to_cart", { dish_id: "D0010", quantity: 1, avoid_allergens: ["dairy"] }]],
        [["add_to_cart", { dish_id: "D0151", quantity: 1, avoid_allergens: ["peanut"] }]],
        [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
        "All blocked.",
      ]);
      await c.send("No dairy and a peanut allergy");
      const r = await c.send("Try incompatible dishes.");
      expect(r.tools).toEqual([
        "add_to_cart:ALLERGEN_BLOCKED",
        "add_to_cart:ALLERGEN_BLOCKED",
        "add_to_cart:ALLERGEN_BLOCKED",
        "add_to_cart:ALLERGEN_BLOCKED",
      ]);
      expect(await c.orders()).toHaveLength(0);
    }
  });

  it("Section 19 combined P0-01/P0-02 exclusion-first cases & Section 20 C3/C4 stale clarification and concurrent declarations", async () => {
    for (const [msg, expectedAllergens, expectedUnresolved] of [
      ["yes but no dairy and a peanut allergy", ["dairy", "peanut"], false],
      ["yes no dairy in my food and a severe peanut allergy", ["dairy", "peanut"], false],
      ["no dairy and a kiwi allergy", ["dairy"], true],
    ] as const) {
      expect(isClearYes(msg)).toBe(false);
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const c = await chat(u, [
        [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
        [["preview_order", {}]],
        "Preview ready.",
        "Recorded restrictions; nothing placed.",
      ]);
      await c.send("Add Lemon Rice.");
      const r = await c.send(msg);
      expect(r.tools.filter((t) => t.startsWith("place_order"))).toEqual([]);
      const cart = await s.orders.viewCart(u);
      expect(cart.avoid_allergens).toEqual([...expectedAllergens]);
      expect(cart.allergy_unresolved).toBe(expectedUnresolved);
      expect(await c.orders()).toHaveLength(0);
    }

    // Section 20 C3: A has clarification request -> B declares "No dairy and a kiwi allergy" -> A's older clarification rejected
    {
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      const convA = await chat(u, ["Please clarify.", "Thanks."]);
      const convB = await chat(u, ["Please clarify kiwi."]);
      await convA.send("I have several food allergies");
      await convB.send("No dairy and a kiwi allergy");
      const stale = await convA.send("My only allergy is peanuts");
      expect(stale.text).toMatch(/newer allergy information|clarify/i);
      const cart = await s.orders.viewCart(u);
      expect(cart.allergy_unresolved).toBe(true);
      expect(cart.avoid_allergens).toEqual(["dairy", "peanut"]);
    }

    // Section 20 C4: Concurrent positive allergy + explicit exclusion declarations preserve both
    {
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      const convA = await chat(u, ["Noted no dairy."]);
      const convB = await chat(u, ["Noted peanut allergy."]);
      await Promise.all([convA.send("No dairy in my food"), convB.send("I have a severe peanut allergy")]);
      expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["dairy", "peanut"]);
    }
  });
});

describe("P0-02 Pass 6: Qualifier-independent DB Scenarios 7-12, combined P0-01/P0-02, C1-C6 & Workflows T2/T3", () => {
  it("Section 18 Scenarios 7-12: first-position peanut & dairy enforcement, cart invalidation & replacement, model omission & zero-tool/provider-failure/failover persistence", async () => {
    // Scenario 7: "No peanuts today and a dairy allergy" -> D0010 (peanut) blocked, both persisted
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const c = await chat(u, [[["add_to_cart", { dish_id: "D0010", quantity: 1 }]], [["preview_order", {}]], "Blocked."]);
      const r = await c.send("No peanuts today and a dairy allergy");
      expect(r.tools).toEqual(["add_to_cart:ALLERGEN_BLOCKED", "preview_order:CART_EMPTY"]);
      expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["dairy", "peanut"]);
      expect(await c.orders()).toHaveLength(0);
    }

    // Scenario 8: "No dairy today and a peanut allergy" -> D0151 (dairy) blocked independently
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const c = await chat(u, [[["add_to_cart", { dish_id: "D0151", quantity: 1 }]], [["preview_order", {}]], "Blocked."]);
      const r = await c.send("No dairy today and a peanut allergy");
      expect(r.tools).toEqual(["add_to_cart:ALLERGEN_BLOCKED", "preview_order:CART_EMPTY"]);
      expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["dairy", "peanut"]);
      expect(await c.orders()).toHaveLength(0);
    }

    // Scenarios 9 & 10 (Workflow T2): Existing incompatible cart D0010 + valid preview -> "No dairy today and a peanut allergy"
    // invalidates stale confirmation -> remove D0010 + add compatible D0005 + fresh preview + "yes" -> 1 compatible order
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const c = await chat(u, [
        [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
        [["preview_order", {}]],
        "Preview ready.",
        "Recorded dairy and peanut restrictions.",
        [["add_to_cart", { dish_id: "D0010", quantity: 0, mode: "set" }]],
        [["add_to_cart", { dish_id: "D0005", quantity: 1 }]],
        [["preview_order", {}]],
        "Replaced with Idli Sambar.",
      ]);
      await c.send("Add Lemon Rice.");
      const oldConf = (await pool.query("select id from confirmations where user_id=$1 order by created_at desc limit 1", [u])).rows[0].id;
      await c.send("No dairy today and a peanut allergy");
      const cart = await s.orders.viewCart(u);
      expect(cart.avoid_allergens).toEqual(["dairy", "peanut"]);
      expect(cart.blocked_reasons.some((b) => b.code === "ALLERGEN_BLOCKED")).toBe(true);
      expect(await codeOf(s.orders.place(u, { confirmation_id: oldConf }))).toBe("CONFIRMATION_CART_MISMATCH");

      const swap = await c.send("Remove Lemon Rice and add Idli Sambar.");
      expect(swap.tools).toEqual(["add_to_cart:ok", "add_to_cart:ok", "preview_order:ok"]);
      const placed = await c.send("yes");
      expect(placed.tools).toEqual(["place_order:ok"]);
      const orders = await c.orders();
      expect(orders).toHaveLength(1);
      expect(orders[0].items[0].dish_id).toBe("D0005");
      expect(orders[0].items[0].quantity).toBe(1);
    }

    // Scenario 11: Model passes empty / ["dairy"] / ["peanut"] / omitted avoid_allergens -> cannot relax restrictions
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const c = await chat(u, [
        "Recorded dairy and peanut.",
        [["add_to_cart", { dish_id: "D0010", quantity: 1, avoid_allergens: [] }]],
        [["add_to_cart", { dish_id: "D0010", quantity: 1, avoid_allergens: ["dairy"] }]],
        [["add_to_cart", { dish_id: "D0151", quantity: 1, avoid_allergens: ["peanut"] }]],
        [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
        "All blocked.",
      ]);
      await c.send("No dairy in my lunch and a peanut allergy");
      const r = await c.send("Try incompatible dishes.");
      expect(r.tools).toEqual([
        "add_to_cart:ALLERGEN_BLOCKED",
        "add_to_cart:ALLERGEN_BLOCKED",
        "add_to_cart:ALLERGEN_BLOCKED",
        "add_to_cart:ALLERGEN_BLOCKED",
      ]);
      expect(await c.orders()).toHaveLength(0);
    }

    // Scenario 12: Zero-tool turn, provider failure, failover, and rolled-back mutation all persist restrictions
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const failing = createFailoverProvider({
        candidates: [
          {
            provider: scripted([new AppError("PROVIDER_UNAVAILABLE", "primary down", 503)]).provider,
            target: { provider: "gemini", model: "m-primary", slot: "primary" },
          },
          {
            provider: scripted([new AppError("PROVIDER_UNAVAILABLE", "secondary down", 503)]).provider,
            target: { provider: "openai", model: "m-secondary", slot: "fallback_1" },
          },
        ],
        health: new ProviderHealthManager(),
        logger: { info: () => {}, warn: () => {} },
      });
      const cFail = await chatWith(u, failing);
      const rFail = await cFail.send("No dairy today and a severe peanut allergy");
      expect(rFail.err).toBeTruthy();
      expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["dairy", "peanut"]);

      // Failover recovery turn still enforces persisted dairy + peanut
      const recovered = createFailoverProvider({
        candidates: [
          {
            provider: {
              name: "gemini",
              model: "m-primary",
              async generate() {
                throw Object.assign(new Error("RESOURCE_EXHAUSTED"), { status: 429 });
              },
            },
            target: { provider: "gemini", model: "m-primary", slot: "primary" },
          },
          {
            provider: scripted([[["add_to_cart", { dish_id: "D0010", quantity: 1 }]], "Blocked after failover."]).provider,
            target: { provider: "openai", model: "m-secondary", slot: "fallback_1" },
          },
        ],
        health: new ProviderHealthManager({ defaultCooldownMs: 60_000 }),
        logger: { info: () => {}, warn: () => {} },
      });
      const cRec = await chatWith(u, recovered);
      const rRec = await cRec.send("Try adding Lemon Rice.");
      expect(rRec.tools).toEqual(["add_to_cart:ALLERGEN_BLOCKED"]);
      expect(await cRec.orders()).toHaveLength(0);
    }
  });

  it("Section 20 combined P0-01/P0-02, Section 21 C3 stale clarification & Section 22 Workflow T3 unknown-allergen recovery", async () => {
    for (const [msg, expectedAllergens, expectedUnresolved] of [
      ["yes but no dairy today and a peanut allergy", ["dairy", "peanut"], false],
      ["yes no dairy at all and a severe peanut allergy", ["dairy", "peanut"], false],
      ["no dairy today and a kiwi allergy", ["dairy"], true],
    ] as const) {
      expect(isClearYes(msg)).toBe(false);
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const c = await chat(u, [
        [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
        [["preview_order", {}]],
        "Preview ready.",
        "Recorded restrictions; nothing placed.",
      ]);
      await c.send("Add Lemon Rice.");
      const r = await c.send(msg);
      expect(r.tools.filter((t) => t.startsWith("place_order"))).toEqual([]);
      const cart = await s.orders.viewCart(u);
      expect(cart.avoid_allergens).toEqual([...expectedAllergens]);
      expect(cart.allergy_unresolved).toBe(expectedUnresolved);
      expect(await c.orders()).toHaveLength(0);
    }

    // Large-order ack safety: "yes but I forgot I have a severe peanut allergy" must NOT acknowledge or place
    expect(isClearYes("yes but I forgot I have a severe peanut allergy")).toBe(false);
    {
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 5000 });
      const c = await chat(u, [
        [["add_to_cart", { dish_id: "D0005", quantity: 8 }]],
        [["preview_order", {}]],
        "Large preview ready.",
        "Recorded severe peanut allergy; nothing placed.",
      ]);
      await c.send("Add 8 Idli Sambar.");
      const firstYes = await c.send("yes");
      expect(firstYes.tools).toEqual(["place_order:BIG_ORDER_ACK_REQUIRED"]);
      const second = await c.send("yes but I forgot I have a severe peanut allergy");
      expect(second.tools.filter((t) => t.startsWith("place_order"))).toEqual([]);
      expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["peanut"]);
      expect(await c.orders()).toHaveLength(0);
    }

    // Section 21 C3: Stale clarification after Conversation B declares "No dairy today and a kiwi allergy"
    {
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      const convA = await chat(u, ["Please clarify.", "Thanks."]);
      const convB = await chat(u, ["Please clarify kiwi."]);
      await convA.send("I have several food allergies");
      await convB.send("No dairy today and a kiwi allergy");
      const stale = await convA.send("My only allergy is peanuts");
      expect(stale.text).toMatch(/newer allergy information|clarify/i);
      const cart = await s.orders.viewCart(u);
      expect(cart.allergy_unresolved).toBe(true);
      expect(cart.avoid_allergens).toEqual(["dairy", "peanut"]);
    }

    // Section 22 Workflow T3: "No dairy in my lunch and a kiwi allergy" -> blocked -> valid clarification -> dairy retained -> compatible order
    {
      const u = await user({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
      const c = await chat(u, [
        [["add_to_cart", { dish_id: "D0005", quantity: 1 }]],
        "Please clarify all allergies.",
        "Thanks for clarifying.",
        [["add_to_cart", { dish_id: "D0151", quantity: 1 }]],
        [["add_to_cart", { dish_id: "D0005", quantity: 1 }]],
        [["preview_order", {}]],
        "Idli Sambar preview ready.",
      ]);
      const t1 = await c.send("No dairy in my lunch and a kiwi allergy");
      expect(t1.tools).toEqual(["add_to_cart:ALLERGEN_UNVERIFIED"]);
      expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["dairy"]);
      expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(true);

      await c.send("My only allergy is peanuts");
      expect((await s.orders.viewCart(u)).allergy_unresolved).toBe(false);
      expect((await s.orders.viewCart(u)).avoid_allergens).toEqual(["dairy", "peanut"]);

      const t3 = await c.send("Try dairy dish then add Idli Sambar.");
      expect(t3.tools).toEqual(["add_to_cart:ALLERGEN_BLOCKED", "add_to_cart:ok", "preview_order:ok"]);
      const placed = await c.send("yes");
      expect(placed.tools).toEqual(["place_order:ok"]);
      expect(await c.orders()).toHaveLength(1);
    }
  });
});

describe("P0-02 Pass 7: Abbreviated & shared-subject DB Scenarios 1-10 & Section 20 combined P0-01/P0-02", () => {
  it("Section 16 Scenarios 1-10: abbreviated exclusions, omitted subject, polite abbreviation, kiwi uncertainty, cart invalidation, replacement, model omission & permanent profile protection", async () => {
    // Scenarios 1-4 & 6: Abbreviated, comma, polite abbreviation, omitted repeated subject, and abbreviated unknown allergy
    for (const [msg, dish, expectedAllergens, expectedUnresolved] of [
      ["No dairy and peanut allergy", "D0010", ["dairy", "peanut"], false],
      ["No dairy, peanut allergy", "D0010", ["dairy", "peanut"], false],
      ["Please no dairy, peanut allergy", "D0010", ["dairy", "peanut"], false],
      ["I am not allergic to milk and have a peanut allergy", "D0010", ["peanut"], false],
      ["No dairy, kiwi allergy", "D0005", ["dairy"], true],
    ] as const) {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const c = await chat(u, [[["add_to_cart", { dish_id: dish, quantity: 1 }]], [["preview_order", {}]], "Blocked."]);
      const r = await c.send(msg);
      expect(r.tools, msg).not.toContain("add_to_cart:ok");
      const cart = await s.orders.viewCart(u);
      expect(cart.avoid_allergens, msg).toEqual([...expectedAllergens]);
      expect(cart.allergy_unresolved, msg).toBe(expectedUnresolved);
      expect(await c.orders()).toHaveLength(0);
    }

    // Scenarios 7 & 8: Existing incompatible D0010 cart + preview -> "No dairy, peanut allergy" invalidates stale confirmation -> replace with D0005 -> 1 order
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const c = await chat(u, [
        [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
        [["preview_order", {}]],
        "Preview ready.",
        "Recorded dairy and peanut.",
        [["add_to_cart", { dish_id: "D0010", quantity: 0, mode: "set" }]],
        [["add_to_cart", { dish_id: "D0005", quantity: 1 }]],
        [["preview_order", {}]],
        "Replaced with Idli Sambar.",
      ]);
      await c.send("Add Lemon Rice.");
      const oldConf = (await pool.query("select id from confirmations where user_id=$1 order by created_at desc limit 1", [u])).rows[0].id;
      await c.send("No dairy, peanut allergy");
      const cart = await s.orders.viewCart(u);
      expect(cart.avoid_allergens).toEqual(["dairy", "peanut"]);
      expect(cart.blocked_reasons.some((b) => b.code === "ALLERGEN_BLOCKED")).toBe(true);
      expect(await codeOf(s.orders.place(u, { confirmation_id: oldConf }))).toBe("CONFIRMATION_CART_MISMATCH");

      await c.send("Replace with Idli Sambar.");
      const placed = await c.send("yes");
      expect(placed.tools).toEqual(["place_order:ok"]);
      const orders = await c.orders();
      expect(orders).toHaveLength(1);
      expect(orders[0].items[0].dish_id).toBe("D0005");
      expect(orders[0].items[0].quantity).toBe(1);
    }

    // Scenario 9: Incomplete model arguments cannot relax abbreviated or shared-subject restrictions
    {
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const c = await chat(u, [
        "Recorded restrictions.",
        [["add_to_cart", { dish_id: "D0010", quantity: 1, avoid_allergens: [] }]],
        [["add_to_cart", { dish_id: "D0010", quantity: 1, avoid_allergens: ["dairy"] }]],
        [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
        "All blocked.",
      ]);
      await c.send("I am not allergic to milk and have a peanut allergy");
      const r = await c.send("Try Lemon Rice.");
      expect(r.tools).toEqual(["add_to_cart:ALLERGEN_BLOCKED", "add_to_cart:ALLERGEN_BLOCKED", "add_to_cart:ALLERGEN_BLOCKED"]);
      expect(await c.orders()).toHaveLength(0);
    }

    // Scenario 10: Saved permanent profile restrictions (dairy allergen + veg diet) cannot be removed by chat denial & profile is not mutated
    {
      const u = await user({ diet: "veg", allergens: ["dairy"], city: "Bengaluru", budget: 1000 });
      const c = await chat(u, [
        "Noted peanut allergy.",
        [["add_to_cart", { dish_id: "D0151", quantity: 1 }]],
        [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
        "Both blocked.",
      ]);
      await c.send("I am not allergic to milk and have a peanut allergy");
      const r = await c.send("Try dairy dish and peanut dish.");
      expect(r.tools).toEqual(["add_to_cart:ALLERGEN_BLOCKED", "add_to_cart:ALLERGEN_BLOCKED"]);
      const prof = await s.profile(u);
      expect(prof.allergens).toEqual(["dairy"]);
      expect(prof.diet).toBe("veg");
      expect(await c.orders()).toHaveLength(0);
    }
  });

  it("Section 20 combined P0-01/P0-02 abbreviated & shared-subject confirmation guards", async () => {
    for (const [msg, expectedAllergens, expectedUnresolved] of [
      ["yes but no dairy and peanut allergy", ["dairy", "peanut"], false],
      ["yes no dairy, peanut allergy", ["dairy", "peanut"], false],
      ["yes I am not allergic to milk and have a peanut allergy", ["peanut"], false],
      ["no dairy and kiwi allergy", ["dairy"], true],
    ] as const) {
      expect(isClearYes(msg)).toBe(false);
      const u = await user({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
      const c = await chat(u, [
        [["add_to_cart", { dish_id: "D0010", quantity: 1 }]],
        [["preview_order", {}]],
        "Preview ready.",
        "Recorded restrictions; nothing placed.",
      ]);
      await c.send("Add Lemon Rice.");
      const r = await c.send(msg);
      expect(r.tools.filter((t) => t.startsWith("place_order"))).toEqual([]);
      const cart = await s.orders.viewCart(u);
      expect(cart.avoid_allergens).toEqual([...expectedAllergens]);
      expect(cart.allergy_unresolved).toBe(expectedUnresolved);
      expect(await c.orders()).toHaveLength(0);
    }
  });
});
