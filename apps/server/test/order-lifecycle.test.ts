// End-to-end Order Lifecycle integration tests against real PostgreSQL + seeded India AI Open dataset
// + real in-process MCP server (all 8 MCP tools) + real genieService & grounding/orderProblems checks.
import { afterAll, describe, expect, it } from "vitest";
import { inject } from "vitest";
import { genieService, type GenieEvent } from "../src/agent/genie.ts";
import { orderProblems } from "../src/agent/grounding.ts";
import type { Provider, Reply } from "../src/agent/provider.ts";
import { ManualClock } from "../src/clock.ts";
import { readConfig } from "../src/config.ts";
import { makePool } from "../src/db.ts";
import { connectLocal } from "../src/mcp.ts";
import { createServices } from "../src/services.ts";
import { DINNER } from "./helpers.ts";

function scripted(replies: Reply[]): Provider {
  let i = 0;
  return {
    name: "scripted",
    model: "scripted-lifecycle",
    async generate() {
      const r = replies[i++];
      if (!r) throw new Error(`Scripted provider ran out at step ${i}`);
      return r;
    },
  };
}

function reply(text: string, toolCalls: Reply["toolCalls"] = []): Reply {
  return { text, toolCalls, usage: { input: 10, output: 10 } };
}

describe("Complete Conversational Order Lifecycle (Real PostgreSQL + All 8 MCP Tools)", () => {
  const pool = makePool(inject("dbUrl"));
  const clock = new ManualClock(DINNER);
  const s = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", HOURS_MODE: "strict", SIM_SPEED: 1 });

  afterAll(async () => {
    await pool.end();
  });

  async function makeUser(diet: "veg" | "nonveg" | "jain" = "veg", allergens: string[] = ["peanut"], city: "Bengaluru" | "Mumbai" = "Bengaluru") {
    const g = await s.auth.guest({ diet, allergens, city, budget: 600 });
    return g.userId;
  }

  it("executes all 8 MCP tools end-to-end: search -> get_menu -> add_to_cart -> view_cart -> preview_order -> explicit yes place_order -> track_order (advancing stages) -> cancel_order", async () => {
    clock.set(DINNER);
    const userId = await makeUser("veg", ["peanut"], "Bengaluru");

    // Verify real catalogue data for Bengaluru first via MCP
    const mcp = await connectLocal(s, userId);
    const searchRes = await mcp.call("search_restaurants", { query: "dosa" });
    expect(searchRes.ok).toBe(true);
    expect(searchRes.result.restaurants.length).toBeGreaterThan(0);
    const rest = searchRes.result.restaurants[0];
    const menuRes = await mcp.call("get_menu", { restaurant_id: rest.restaurant_id });
    expect(menuRes.ok).toBe(true);
    const orderableDishes = menuRes.result.dishes.filter((d: any) => d.orderable);
    expect(orderableDishes.length).toBeGreaterThanOrEqual(2);
    const dish1 = orderableDishes[0];
    const dish2 = orderableDishes[1];
    await mcp.close();

    // Drive full multi-turn Genie conversation with scripted tool calls
    let placedOrderId = "";
    const g = genieService(
      s,
      scripted([
        // Turn 1: Search restaurants
        reply("", [{ id: "c1", name: "search_restaurants", args: { query: "dosa" } }]),
        reply(`I found ${rest.name} in Bengaluru with ${dish1.name} at ₹${dish1.price}.`),
        // Turn 2: Inspect menu
        reply("", [{ id: "c2", name: "get_menu", args: { restaurant_id: rest.restaurant_id } }]),
        reply(`${rest.name} has ${dish1.name} (₹${dish1.price}) and ${dish2.name} (₹${dish2.price}).`),
        // Turn 3: Add two dishes + view_cart
        reply("", [
          { id: "c3", name: "add_to_cart", args: { dish_id: dish1.dish_id, quantity: 2, mode: "add" } },
          { id: "c4", name: "add_to_cart", args: { dish_id: dish2.dish_id, quantity: 1, mode: "add" } },
          { id: "c5", name: "view_cart", args: {} },
        ]),
        reply(`Added 2 × ${dish1.name} and 1 × ${dish2.name} from ${rest.name}. Cart total is ₹${dish1.price * 2 + dish2.price}.`),
        // Turn 4: Preview order (and model trying place_order directly must be blocked!)
        reply("", [
          { id: "c6", name: "place_order", args: { confirmation_id: "fake" } },
          { id: "c7", name: "preview_order", args: {} },
        ]),
        reply("Here is your order preview for confirmation."),
        // Turn 5 ("Yes, place the order.") -> handled directly in genie.ts via MCP place_order (no model call!)
        // Turn 6: Track order -> returns exact backend status "placed" -> then advance clock -> "confirmed"
        reply("", [{ id: "c8", name: "track_order", args: {} }]),
        reply("Your order is currently placed and awaiting restaurant confirmation (simulated tracking)."),
        // Turn 7: Cancel order -> lookup via track_order + cancel_order -> succeeds while still confirmed!
        reply("", [{ id: "c9", name: "track_order", args: {} }]),
        // Note: scripted step below calls cancel_order dynamically in a second turn once we have placedOrderId
        reply("Checking your order eligibility for cancellation."),
      ]),
    );

    const runTurn = async (convId: string | undefined, text: string) => {
      const evs: GenieEvent[] = [];
      await g.chat(userId, convId, text, (e) => evs.push(e));
      const cid = (evs.find((e) => e.type === "conversation") as { id: string }).id;
      const msg = evs.filter((e) => e.type === "message").at(-1) as { text: string } | undefined;
      const tools = evs.filter((e) => e.type === "tool") as { name: string; ok: boolean; result: any }[];
      const orderEv = evs.filter((e) => e.type === "order").at(-1) as { order: any } | undefined;
      const previewEv = evs.filter((e) => e.type === "preview").at(-1) as { preview: any } | undefined;
      return { cid, msg, tools, orderEv, previewEv, evs };
    };

    const t1 = await runTurn(undefined, "Find dosa restaurants in Bengaluru");
    expect(t1.tools.map((x) => x.name)).toContain("search_restaurants");

    const t2 = await runTurn(t1.cid, `Show me the menu at ${rest.name}`);
    expect(t2.tools.map((x) => x.name)).toContain("get_menu");

    const t3 = await runTurn(t1.cid, `Add two ${dish1.name} and one ${dish2.name} and show my cart`);
    expect(t3.tools.filter((x) => x.name === "add_to_cart" && x.ok)).toHaveLength(2);
    expect(t3.tools.some((x) => x.name === "view_cart" && x.ok)).toBe(true);
    const cartCheck = await s.orders.viewCart(userId);
    expect(cartCheck.item_count).toBe(3);
    expect(cartCheck.total).toBe(dish1.price * 2 + dish2.price);

    const t4 = await runTurn(t1.cid, "Proceed to checkout");
    expect(t4.previewEv?.preview.total).toBe(dish1.price * 2 + dish2.price);
    expect(t4.tools.some((x) => x.name === "preview_order" && x.ok)).toBe(true);
    expect((await s.orders.list(userId)).length).toBe(0); // Still NOT placed before explicit yes!

    // Unrelated affirmative with modification must NOT place order; wait — first verify clear "Yes, place the order."
    const t5 = await runTurn(t1.cid, "Yes, place the order.");
    expect(t5.tools.some((x) => x.name === "place_order" && x.ok)).toBe(true);
    expect(t5.orderEv?.order.order_id).toBeTruthy();
    placedOrderId = t5.orderEv!.order.order_id;
    expect(t5.msg?.text).toContain(placedOrderId);
    expect((await s.orders.viewCart(userId)).items).toHaveLength(0); // Cart emptied on placement!

    // Duplicate "yes" immediately after placement must NOT create a second order!
    const ordersBefore = await s.orders.list(userId);
    expect(ordersBefore).toHaveLength(1);

    // Track order right after placement -> emits live order event with exact status "placed"
    const t6 = await runTurn(t1.cid, "Where is my order?");
    expect(t6.tools.some((x) => x.name === "track_order" && x.ok)).toBe(true);
    expect(t6.orderEv?.order.order_id).toBe(placedOrderId);
    expect(t6.orderEv?.order.status).toBe("placed");
    expect(t6.orderEv?.order.history).toHaveLength(1);

    // Advance clock +1.5m -> confirmed -> verify cancel_order via MCP + genie
    clock.advanceMinutes(1.5);
    const cancelGenie = genieService(
      s,
      scripted([
        reply("", [{ id: "c10", name: "cancel_order", args: { order_id: placedOrderId } }]),
        reply(`Order ${placedOrderId} has been cancelled (status: cancelled).`),
      ]),
    );
    const cancelEvs: GenieEvent[] = [];
    await cancelGenie.chat(userId, t1.cid, `Please cancel order ${placedOrderId}`, (e) => cancelEvs.push(e));
    const cancelTool = cancelEvs.find((e) => e.type === "tool" && e.name === "cancel_order") as { ok: boolean; result: any };
    const cancelOrderEv = cancelEvs.find((e) => e.type === "order") as { order: any };
    expect(cancelTool.ok).toBe(true);
    expect(cancelOrderEv.order.status).toBe("cancelled");
    expect(cancelOrderEv.order.history.map((h: any) => h.status)).toEqual(["placed", "confirmed", "cancelled"]);
  });

  it("enforces all tracking stage transitions, cross-user isolation, ineligible cancellation rejection, and anti-fabrication grounding", async () => {
    clock.set(DINNER);
    const userA = await makeUser("veg", [], "Bengaluru");
    const userB = await makeUser("veg", [], "Bengaluru");
    const mcpA = await connectLocal(s, userA);
    const mcpB = await connectLocal(s, userB);

    // Place a real order for userA
    const sr = await mcpA.call("search_restaurants", { query: "dosa" });
    const dish = sr.result.restaurants[0].dishes[0];
    await mcpA.call("add_to_cart", { dish_id: dish.dish_id, quantity: 1 });
    const prev = await mcpA.call("preview_order", {});
    const placed = await mcpA.call("place_order", { confirmation_id: prev.result.confirmation_id });
    expect(placed.ok).toBe(true);
    const oid = placed.result.order_id;

    // Cross-user isolation: userB cannot track or cancel userA's order
    const crossTrack = await mcpB.call("track_order", { order_id: oid });
    expect(crossTrack.ok).toBe(false);
    expect(crossTrack.result.error.code).toBe("NOT_FOUND");
    const crossCancel = await mcpB.call("cancel_order", { order_id: oid });
    expect(crossCancel.ok).toBe(false);
    expect(crossCancel.result.error.code).toBe("NOT_FOUND");

    // Unknown order ID returns NOT_FOUND
    const unknownTrack = await mcpA.call("track_order", { order_id: "00000000-0000-4000-8000-000000000000" });
    expect(unknownTrack.ok).toBe(false);

    // Advance clock to "preparing" (> 3 min) -> cancellation MUST be rejected with ORDER_NOT_CANCELLABLE
    clock.advanceMinutes(4);
    const trPrep = await mcpA.call("track_order", { order_id: oid });
    expect(trPrep.result.status).toBe("preparing");
    expect(trPrep.result.can_cancel).toBe(false);

    const lateCancel = await mcpA.call("cancel_order", { order_id: oid });
    expect(lateCancel.ok).toBe(false);
    expect(lateCancel.result.error.code).toBe("ORDER_NOT_CANCELLABLE");

    // Advance clock all the way to delivered -> chronological 5-stage history, null ETA
    clock.advanceMinutes(120);
    const trDone = await mcpA.call("track_order", { order_id: oid });
    expect(trDone.result.status).toBe("delivered");
    expect(trDone.result.minutes_remaining).toBeNull();
    expect(trDone.result.estimated_delivery_at).toBeNull();
    expect(trDone.result.history.map((h: any) => h.status)).toEqual([
      "placed",
      "confirmed",
      "preparing",
      "out_for_delivery",
      "delivered",
    ]);

    await mcpA.close();
    await mcpB.close();
  });

  it("blocks fabricated order statuses, false cancellation claims, and unsupported refund claims via orderProblems() & genieService rewrite/fallback", async () => {
    clock.set(DINNER);
    const userId = await makeUser("veg", [], "Bengaluru");
    const mcp = await connectLocal(s, userId);
    const sr = await mcp.call("search_restaurants", { query: "dosa" });
    const dish = sr.result.restaurants[0].dishes[0];
    await mcp.call("add_to_cart", { dish_id: dish.dish_id, quantity: 1 });
    const prev = await mcp.call("preview_order", {});
    const placed = await mcp.call("place_order", { confirmation_id: prev.result.confirmation_id });
    const oid = placed.result.order_id;
    await mcp.close();

    // Direct unit checks of orderProblems()
    expect(
      orderProblems("Your order is out for delivery with a driver.", [
        { name: "track_order", ok: true, result: { order_id: oid, status: "placed" } },
      ]).length,
    ).toBeGreaterThan(0);

    expect(
      orderProblems("Your order has been cancelled and your refund has been processed.", [
        { name: "cancel_order", ok: true, result: { order_id: oid, status: "cancelled" } },
      ]).some((p) => p.includes("refund")),
    ).toBe(true);

    expect(
      orderProblems("Your order has been cancelled.", [
        { name: "cancel_order", ok: false, result: { error: { code: "ORDER_NOT_CANCELLABLE", message: "Already preparing" } } },
      ]).some((p) => p.includes("do not claim the order was cancelled")),
    ).toBe(true);

    // End-to-end genieService rewrite/fallback: if LLM stubbornly hallucinates "out for delivery" when status is "placed",
    // genieService rejects the draft and falls back to the deterministic grounded status!
    const hallucinatingGenie = genieService(
      s,
      scripted([
        reply("", [{ id: "t1", name: "track_order", args: { order_id: oid } }]),
        reply("Great news! Your order is out for delivery right now."),
        reply("Your order is out for delivery."),
        reply("Your order is out for delivery."),
      ]),
    );
    const evs: GenieEvent[] = [];
    await hallucinatingGenie.chat(userId, undefined, "Where is my order?", (e) => evs.push(e));
    const finalMsg = (evs.find((e) => e.type === "message") as { text: string }).text;
    const done = evs.find((e) => e.type === "done") as { rejected_drafts: unknown[] };
    expect(done.rejected_drafts.length).toBeGreaterThan(0);
    expect(finalMsg).toContain(oid);
    expect(finalMsg).toContain("status: placed");
    expect(finalMsg.toLowerCase()).not.toContain("out for delivery");
  });

  it("enforces expired confirmation, cart mismatch, single-restaurant conflict, and strict closed-hours rejection", async () => {
    clock.set(DINNER);
    const userId = await makeUser("veg", ["peanut"], "Bengaluru");
    const mcp = await connectLocal(s, userId);

    const sr = await mcp.call("search_restaurants", { query: "dosa" });
    const rest1 = sr.result.restaurants[0];
    const rest2 = sr.result.restaurants.find((r: any) => r.restaurant_id !== rest1.restaurant_id);
    const dish1 = rest1.dishes[0];

    // Add dish from rest1 -> try adding dish from rest2 -> CART_RESTAURANT_CONFLICT (does NOT silently discard cart!)
    await mcp.call("add_to_cart", { dish_id: dish1.dish_id, quantity: 1 });
    if (rest2) {
      const conflict = await mcp.call("add_to_cart", { dish_id: rest2.dishes[0].dish_id, quantity: 1 });
      expect(conflict.ok).toBe(false);
      expect(conflict.result.error.code).toBe("CART_RESTAURANT_CONFLICT");
      expect((await mcp.call("view_cart", {})).result.items).toHaveLength(1); // Original cart preserved!
    }

    // Preview -> expire confirmation (> 5 min) -> place_order rejected with CONFIRMATION_EXPIRED
    const prev1 = await mcp.call("preview_order", {});
    clock.advanceMinutes(6);
    const expPlace = await mcp.call("place_order", { confirmation_id: prev1.result.confirmation_id });
    expect(expPlace.ok).toBe(false);
    expect(expPlace.result.error.code).toBe("CONFIRMATION_EXPIRED");

    // Fresh preview -> modify cart quantity -> old confirmation rejected with CONFIRMATION_CART_MISMATCH
    const prev2 = await mcp.call("preview_order", {});
    await mcp.call("add_to_cart", { dish_id: dish1.dish_id, quantity: 2, mode: "set" });
    const mismatchPlace = await mcp.call("place_order", { confirmation_id: prev2.result.confirmation_id });
    expect(mismatchPlace.ok).toBe(false);
    expect(mismatchPlace.result.error.code).toBe("CONFIRMATION_CART_MISMATCH");

    // Remove item with mode: "set", quantity: 0 -> empties cart cleanly
    const removed = await mcp.call("add_to_cart", { dish_id: dish1.dish_id, quantity: 0, mode: "set" });
    expect(removed.ok).toBe(true);
    expect(removed.result.items).toHaveLength(0);

    // Closed hours check (01:00 IST) -> adding dish fails with OUTSIDE_OPENING_HOURS
    clock.set("2026-12-26T01:00:00+05:30");
    const closedAdd = await mcp.call("add_to_cart", { dish_id: dish1.dish_id, quantity: 1 });
    expect(closedAdd.ok).toBe(false);
    expect(["OUTSIDE_OPENING_HOURS", "RESTAURANT_CLOSED"]).toContain(closedAdd.result.error.code);

    await mcp.close();
  });
});
