import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { createConversationGateway, formatSilentTextContext } from "../src/agent/conversationGateway.ts";
import { genieService, type GenieEvent } from "../src/agent/genie.ts";
import { orderStatusScope, planStatus } from "../src/agent/orderStatus.ts";
import { ProviderChainExhaustedError } from "../src/agent/failover.ts";
import type { Provider } from "../src/agent/provider.ts";
import { DINNER, setup } from "./helpers.ts";

const { pool, s, user, clock } = setup({ SIM_SPEED: 1 });
beforeEach(() => clock.set(DINNER));
afterEach(() => { vi.restoreAllMocks(); });
afterAll(() => pool.end());

async function place(userId: string, dish_id = "D0005") {
  await s.orders.addToCart(userId, { dish_id, quantity: 1 });
  const { confirmation_id } = await s.orders.preview(userId);
  return s.orders.place(userId, { confirmation_id });
}
function offline() {
  const generate = vi.fn<Provider["generate"]>().mockRejectedValue(new ProviderChainExhaustedError([], 0));
  const gateway = createConversationGateway(genieService(s, { name: "fixture", model: "offline", generate }));
  return { gateway, generate };
}
const typed = { origin: "text", channel: "web_text" } as const;
const spoken = { origin: "voice", channel: "live_voice" } as const;

it("limits the broad lookup to standalone, positive requests", () => {
  for (const text of ["Track my latest order", "Where is my previous order?", "Where is the order from Chaat Hub?",
    "Don't track my orders", "Track my order except the first one", "Cancel both orders", "Cancel one and track my order",
    "Track my order 123", "Track my order 00000000-0000-4000-8000-000000000000", "Did my order go through?",
    "Track my coupon", "Yes", "Track my order and add a dosa", "He said 'track my orders'"]) {
    expect(orderStatusScope(text), text).toBeNull();
  }
  for (const text of ["Please show me the status of the order.", "Genie, where's my order?", "What is my order status?", "Any update on my order?", "Whats the status of the order I placed?"]) {
    expect(orderStatusScope(text), text).toBe("general");
  }
  expect(orderStatusScope("I placed 2 orders. What's the status of my orders?")).toBe("plural");
  expect(orderStatusScope("I placed two orders, what is their status?")).toBe("both");
  for (const text of ["Where are both my orders?", "Track my 2 orders", "Track both of my orders", "Status of both orders"]) {
    expect(orderStatusScope(text), text).toBe("both");
  }
  const ids = Array.from({ length: 12 }, (_, i) => String(i));
  const plan = planStatus("plural", { active: ids, recent: ids.slice(0, 2) }, 10);
  expect(plan?.targets).toEqual(ids.slice(0, 10).reverse());
  expect(plan?.intro).toContain("10 most recent of 12");
});

it("lists three active orders and asks which pair if the customer only wants two", async () => {
  const userId = await user(), { gateway } = offline();
  const orders = [];
  for (let i = 0; i < 3; i++) {
    orders.push(await place(userId));
    clock.advanceMinutes(1);
  }
  const result = await gateway.processTurn({ ...typed, text: "Check all my active orders", userId });
  expect(result.orders?.map(o => o.order_id)).toEqual(orders.map(o => o.order_id));
  expect(result.replyText).toContain("3 active orders");
  const pair = await gateway.processTurn({ ...typed, text: "Show both orders", userId });
  expect(pair.replyText).toMatch(/which two/i);
  expect(pair.toolCalls).toBe(0);
});

for (const source of [typed, spoken]) {
  for (const text of ["Status of the order", "What's the status of my order?", "Track my order", "Where are my orders?", "Show me the status of both my orders.", "Order status?"]) {
    it(source.origin + " includes both owned orders for " + text, async () => {
      const userId = await user();
      const a = await place(userId);
      clock.advanceMinutes(1);
      const other = await place(await user());
      const b = await place(userId, "D0001");
      const { gateway, generate } = offline();
      const events: GenieEvent[] = [];
      const contexts: string[] = [];
      gateway.onTextTurnComplete(notice => { contexts.push(formatSilentTextContext(notice)); });
      const cancel = vi.spyOn(s.orders, "cancel");
      const add = vi.spyOn(s.orders, "addToCart");
      const submit = vi.spyOn(s.orders, "place");
      const result = await gateway.processTurn({ ...source, userId, text, emit: e => events.push(e) });
      const cards = events.filter(e => e.type === "order").map(e => e.order);
      expect(cards.map(o => o.order_id)).toEqual([a.order_id, b.order_id]);
      expect(cards.map(o => o.lifecycle_status)).toEqual(["ACCEPTED", "PLACED"]);
      expect(result.order?.order_id).toBe(b.order_id);
      expect(result.toolCalls).toBe(2);
      const history = await gateway.history(userId, result.conversationId);
      const summaries = [result.replyText, result.spokenSummary, history.messages.at(-1)?.text ?? "", ...contexts];
      for (const reply of summaries) {
        expect(reply).toContain(a.order_id);
        expect(reply).toContain(b.order_id);
        expect(reply).toMatch(/accepted/i);
        expect(reply).toMatch(/placed/i);
      }
      for (const card of cards) {
        expect(result.replyText).toContain(card.restaurant.name);
        expect(result.replyText).toContain(card.items[0].name);
        expect(result.replyText).toContain(card.minutes_remaining + " min");
      }
      expect(JSON.stringify([events, history, result, contexts])).not.toContain(other.order_id);
      expect(history.tool_calls?.map((t: any) => t.args.order_id)).toEqual([a.order_id, b.order_id]);
      expect(generate).not.toHaveBeenCalled();
      for (const spy of [cancel, add, submit]) expect(spy).not.toHaveBeenCalled();
    });
  }
}

it("keeps an earlier live order visible after the newest one was cancelled", async () => {
  const userId = await user(), { gateway } = offline();
  const a = await place(userId);
  clock.advanceMinutes(1);
  const b = await place(userId);
  await s.orders.cancel(userId, b.order_id);
  const check = (text: string) => gateway.processTurn({ userId, ...typed, text });
  const active = await check("Where is my order?");
  expect(active.replyText).toContain(a.order_id);
  expect(active.replyText).not.toContain(b.order_id);
  const both = await check("Track both orders");
  expect(both.replyText).toContain(a.order_id);
  expect(both.replyText).toContain(b.order_id);
  expect(both.replyText).toMatch(/cancelled/i);
  const latest = await check("Track my latest order");
  expect(latest.replyText).toContain(b.order_id);
  expect(latest.replyText).not.toContain(a.order_id);
});

it("keeps the no-order, one-order and delivered cases honest", async () => {
  const userId = await user(), { gateway } = offline();
  const ask = (text: string) => gateway.processTurn({ userId, ...spoken, text });
  expect((await ask("Track my active orders")).replyText).toMatch(/no active orders/i);
  const only = await place(userId);
  const one = await ask("Status of both orders");
  expect(one.replyText).toContain(only.order_id);
  expect(one.replyText).toMatch(/only one order/i);
  clock.advanceMinutes(100);
  const second = await place(userId);
  const active = await ask("Status of my orders");
  expect(active.replyText).toContain(second.order_id);
  expect(active.replyText).not.toContain(only.order_id);
  clock.advanceMinutes(100);
  expect((await ask("Status of my active orders")).replyText).toMatch(/no active orders/i);
  expect((await ask("Order status?")).replyText).toContain(second.order_id);
});

it("distinguishes simultaneous orders even with the same restaurant, items and total", async () => {
  const userId = await user(), { gateway } = offline();
  const a = await place(userId), b = await place(userId);
  const result = await gateway.processTurn({ userId, ...typed, text: "Check my orders" });
  expect(result.toolCalls).toBe(2);
  expect(result.replyText).toContain(a.order_id);
  expect(result.replyText).toContain(b.order_id);
  expect(result.replyText).toMatch(/order 1/i);
  expect(result.replyText).toMatch(/order 2/i);
});

it("doesn't publish a substituted order if one of two reads is inconsistent", async () => {
  const userId = await user(), { gateway } = offline();
  await place(userId);
  clock.advanceMinutes(1);
  const b = await place(userId);
  const other = await place(await user());
  vi.spyOn(s.orders, "track").mockResolvedValueOnce(other);
  const events: GenieEvent[] = [];
  const r = await gateway.processTurn({ userId, ...typed, text: "Track my orders", emit: e => events.push(e) });
  expect(r.replyText).toContain(b.order_id);
  expect(r.replyText).toMatch(/couldn't verify/i);
  expect(JSON.stringify([events, r])).not.toContain(other.order_id);
  expect(events.filter(e => e.type === "order").map(e => e.order.order_id)).toEqual([b.order_id]);
});

it("unverified placement takes precedence over a general status request", async () => {
  const userId = await user(), { gateway } = offline();
  await place(userId);
  clock.advanceMinutes(1);
  await place(userId);
  const { conversationId } = await gateway.processTurn({ userId, ...typed, text: "Track my latest order" });
  await pool.query("update conversations set state=state || $1::jsonb where id=$2", [
    JSON.stringify({ unverifiedPlacement: { confirmation_id: "00000000-0000-4000-8000-000000000000", turn: 1 } }), conversationId,
  ]);
  const track = vi.spyOn(s.orders, "track");
  const r = await gateway.processTurn({ userId, conversationId, ...spoken, text: "Where are both my orders?" });
  expect(r.replyText).toMatch(/couldn't verify/i);
  expect(r.order).toBeNull();
  expect(track).not.toHaveBeenCalled();
});
