import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { createConversationGateway } from "../src/agent/conversationGateway.ts";
import { genieService, type GenieEvent } from "../src/agent/genie.ts";
import { ProviderChainExhaustedError } from "../src/agent/failover.ts";
import type { Provider } from "../src/agent/provider.ts";
import { AppError } from "../src/errors.ts";
import { DINNER, setup } from "./helpers.ts";

const { pool, s, user, clock } = setup({ SIM_SPEED: 1 });
beforeEach(() => clock.set(DINNER));
afterEach(() => { vi.restoreAllMocks(); });
afterAll(() => pool.end());
const guest = () => user({ city: "Hyderabad" });
async function place(uid: string, ...dishes: string[]) {
  for (const dish_id of dishes) await s.orders.addToCart(uid, { dish_id, quantity: 1 });
  const { confirmation_id } = await s.orders.preview(uid);
  return s.orders.place(uid, { confirmation_id });
}
const typed = { origin: "text", channel: "web_text" } as const;
const spoken = { origin: "voice", channel: "live_voice" } as const;
const named = "Please cancel Hyderabadi chicken biryani from tiffin express 76.";
const otherService = "Hi Zomato, I want to cancel my order.";
function offline() {
  const generate = vi.fn<Provider["generate"]>().mockRejectedValue(new ProviderChainExhaustedError([], 0));
  const gateway = createConversationGateway(genieService(s, { name: "fixture", model: "offline", generate }, { interactive: true }));
  const events: GenieEvent[] = [];
  const emit = (e: GenieEvent) => events.push(e);
  const choices = () => events.filter(e => e.type === "order" && e.offer_cancellation).map(e => e.type === "order" && e.order.order_id);
  return { gateway, generate, events, emit, choices };
}

for (const source of [typed, spoken]) {
  it(source.origin + " resolves the three screenshot prompts without inference or changing the wrong order", async () => {
    const userId = await guest(), { gateway, generate, events, emit, choices } = offline();
    const a = await place(userId, "D1877"), b = await place(userId, "D1878");
    const other = await place(await guest(), "D1880");
    const cancel = vi.spyOn(s.orders, "cancel");
    let conversationId: string | undefined;
    for (const text of [named, named.replace("tiffin express", "Tiffin Express"), otherService]) {
      events.length = 0;
      const r = await gateway.processTurn({ ...source, userId, conversationId, text, emit });
      conversationId = r.conversationId;
      expect(r.replyText).toMatch(/cancel/i);
      expect(r.replyText).not.toContain(other.order_id);
      expect(events.filter(e => e.type === "error")).toEqual([]);
      expect(events.at(-1)?.type).toBe("done");
      expect(choices().sort()).toEqual(text === otherService ? [] : [a.order_id, b.order_id].sort());
    }
    expect(cancel).not.toHaveBeenCalled();
    const result = await gateway.processTurn({ ...typed, userId, conversationId, text: "Cancel order " + a.order_id, emit });
    expect(result.order).toMatchObject({ order_id: a.order_id, status: "cancelled" });
    expect(result.replyText).toMatch(/cancelled/i);
    expect(cancel).toHaveBeenCalledTimes(1);
    const duplicate = await gateway.processTurn({ ...typed, userId, conversationId, text: "Cancel order " + a.order_id, emit });
    expect(duplicate.replyText).toMatch(/cancel/i);
    expect((await s.orders.track(userId, b.order_id)).can_cancel).toBe(true);
    expect(generate).not.toHaveBeenCalled();
  });
  it(source.origin + " offers the full order for an omitted size and never silently cancels other items", async () => {
    const userId = await guest(), { gateway, generate, emit, choices } = offline();
    const a = await place(userId, "D1897", "D1889");
    const r = await gateway.processTurn({ ...source, userId, text: named, emit });
    expect(r.replyText).toMatch(/whole order|entire order/i);
    expect(choices()).toEqual([a.order_id]);
    expect(r.order.items).toHaveLength(2);
    expect((await s.orders.track(userId, a.order_id)).can_cancel).toBe(true);
    expect(generate).not.toHaveBeenCalled();
  });
  it(source.origin + " does not offer cancellation once preparation starts", async () => {
    const userId = await guest(), { gateway, generate, emit, choices } = offline();
    await place(userId, "D1877");
    clock.advanceMinutes(6);
    const r = await gateway.processTurn({ ...source, userId, text: named, emit });
    expect(r.replyText).toMatch(/prepar/i);
    expect(choices()).toEqual([]);
    expect(generate).not.toHaveBeenCalled();
  });
  it(source.origin + " refuses to pick among multiple cancellable orders", async () => {
    const userId = await guest(), { gateway, generate, emit, choices } = offline();
    await place(userId, "D1877"); await place(userId, "D1880");
    const cancel = vi.spyOn(s.orders, "cancel");
    await gateway.processTurn({ ...source, userId, text: "Please cancel my order.", emit });
    expect(choices()).toHaveLength(2);
    expect(cancel).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });
  it(source.origin + " gets status and handles a single unambiguous cancellation offline", async () => {
    const userId = await guest(), { gateway, generate, emit } = offline();
    const a = await place(userId, "D1877");
    const check = await gateway.processTurn({ ...source, userId, text: "Where is my order?", emit });
    expect(check.order.order_id).toBe(a.order_id);
    const r = await gateway.processTurn({ ...source, userId, text: "Cancel my order", emit });
    expect(r.order).toMatchObject({ order_id: a.order_id, status: "cancelled" });
    expect(generate).not.toHaveBeenCalled();
  });
}
it("keeps cart contents intact if the dish hasn't been ordered or restaurant differs", async () => {
  const userId = await guest(), { gateway, generate, emit, choices } = offline();
  await s.orders.addToCart(userId, { dish_id: "D1877", quantity: 1 });
  const r = await gateway.processTurn({ ...typed, userId, text: named, emit });
  expect(r.replyText).toMatch(/cart/i);
  expect((await s.orders.viewCart(userId)).items).toHaveLength(1);
  await place(userId, "D1878");
  const miss = await gateway.processTurn({ ...typed, userId, text: named.replace("76", "7"), emit });
  expect(miss.replyText).toMatch(/couldn't find|didn't find|no matching/i);
  expect(choices()).toEqual([]);
  expect(generate).not.toHaveBeenCalled();
});
it("cannot cancel another user's ID, infer a correction, ignore negation or retry on timeout", async () => {
  const userId = await guest(), { gateway, generate, emit, events, choices } = offline();
  const owner = await guest(), a = await place(userId, "D1877"), other = await place(owner, "D1877");
  generate.mockRejectedValue(new AppError("LLM_UNAVAILABLE", "timed out", 503));
  const cancel = vi.spyOn(s.orders, "cancel");
  for (const text of ["Cancel order " + other.order_id, "Do not cancel my order", "Cancel my order. Actually, don't.",
      "Can I cancel my order?", "Cancel it", "Cancel order " + a.order_id + " or " + other.order_id]) {
    const r = await gateway.processTurn({ ...typed, userId, text, emit });
    expect(r.replyText, text).toBeTruthy();
    expect(r.order, text).toBeNull();
  }
  expect(choices()).toEqual([]);
  expect(events.filter(e => e.type === "error")).toEqual([]);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect((await s.orders.track(userId, a.order_id)).can_cancel).toBe(true);
  expect((await s.orders.track(owner, other.order_id)).can_cancel).toBe(true);
});

it("uses verified catalog, cart and checkout data without a provider or an automatic purchase", async () => {
  const userId = await guest(), { gateway, generate, emit, events } = offline();
  const send = (text: string) => gateway.processTurn({ ...typed, userId, text, emit });
  const placeSpy = vi.spyOn(s.orders, "place");
  const r = await send("Show me Hyderabadi chicken biryani under ₹400");
  expect(r.replyText).toMatch(/biryani/i);
  expect(events).toContainEqual(expect.objectContaining({ type: "tool", name: "search_restaurants",
    args: expect.objectContaining({ max_price: 400, dish: "hyderabadi chicken biryani" }) }));
  expect((await send("Checkout")).replyText).toMatch(/empty/i);
  await s.orders.addToCart(userId, { dish_id: "D1877", quantity: 1 });
  expect((await send("Show my cart")).replyText).toContain("Hyderabadi Chicken Biryani");
  await send("Preview my order");
  expect(events.some(e => e.type === "preview")).toBe(true);
  expect(placeSpy).not.toHaveBeenCalled();
  expect(generate).not.toHaveBeenCalled();
});

it("keeps unresolved allergies blocking direct preview", async () => {
  const userId = await guest(), { gateway, generate, emit, events } = offline();
  await s.orders.addToCart(userId, { dish_id: "D1877", quantity: 1 });
  await s.orders.recordRestrictions(userId, { allergy_unresolved: true, fresh_unresolved_declaration: true });
  const result = await gateway.processTurn({ ...typed, userId, text: "Check out", emit });
  expect(result.replyText).toMatch(/allergen/i);
  expect(events.some(e => e.type === "preview")).toBe(false);
  expect(generate).not.toHaveBeenCalled();
});

it("provides usable routes on quota exhaustion without retrying a mutation or suppressing safety refusals", async () => {
  const userId = await guest(), { gateway, generate, emit, events } = offline();
  const result = await gateway.processTurn({ ...typed, userId, text: "Suggest something new for tonight", emit });
  expect(result.replyText).toContain("Explore Restaurants");
  expect(events.some(e => e.type === "error")).toBe(false);
  generate.mockRejectedValueOnce(new AppError("LLM_SAFETY_REFUSAL", "Refused", 400));
  await gateway.processTurn({ ...typed, userId, text: "Suggest dinner", emit });
  expect(events.some(e => e.type === "error" && e.code === "LLM_SAFETY_REFUSAL")).toBe(true);
  expect(generate).toHaveBeenCalledTimes(2);
});

it("requires a fresh explicit confirmation after a provider-free preview, even in the same conversation", async () => {
  const userId = await guest(), { gateway, generate, emit, events } = offline();
  await s.orders.addToCart(userId, { dish_id: "D1877", quantity: 1 });
  const placeSpy = vi.spyOn(s.orders, "place");
  const preview = await gateway.processTurn({ ...typed, userId, text: "Checkout", emit });
  expect(events.some(e => e.type === "preview")).toBe(true);
  expect(placeSpy).not.toHaveBeenCalled();
  const result = await gateway.processTurn({ ...typed, userId, text: "Yes", conversationId: preview.conversationId, emit });
  expect(result.order?.status).toBe("placed");
  expect(placeSpy).toHaveBeenCalledTimes(1);
  expect(generate).not.toHaveBeenCalled();
});

it("keeps a Hindi voice cancellation in review and uses real data without translating it into consent", async () => {
  const userId = await guest(), { gateway, generate, emit, choices } = offline();
  const a = await place(userId, "D1877");
  const cancel = vi.spyOn(s.orders, "cancel");
  const result = await gateway.processTurn({ ...spoken, userId, text: "मेरा ऑर्डर रद्द कर दो।", replyLanguage: "hi-IN", emit });
  expect(result.replyText).toContain("रद्द नहीं");
  expect(choices()).toEqual([a.order_id]);
  expect(cancel).not.toHaveBeenCalled();
  expect(generate).not.toHaveBeenCalled();
});

it("matches omitted Combo and Special labels for review, but respects an explicitly named variant", async () => {
  const userId = await guest(), { gateway, generate, emit, events, choices } = offline();
  const combo = await place(userId, "D1898"), special = await place(userId, "D1889");
  const cancel = vi.spyOn(s.orders, "cancel");
  await gateway.processTurn({ ...typed, userId, text: named, emit });
  expect(choices().sort()).toEqual([combo.order_id, special.order_id].sort());
  events.length = 0;
  await gateway.processTurn({ ...typed, userId, text: named.replace("biryani", "biryani (Combo)"), emit });
  expect(choices()).toEqual([combo.order_id]);
  expect(cancel).not.toHaveBeenCalled();
  expect(generate).not.toHaveBeenCalled();
});

const biryani = "Show me Hyderabadi chicken biryani under 400 rupees";
function handsFree(userId: string) {
  const { gateway, generate, events, emit } = offline();
  let conversationId: string | undefined;
  const ask = async (text: string, voiceChoiceRef?: string, voicePreviewTurn: number | null = null) => {
    events.length = 0;
    const result = await gateway.processTurn({ ...typed, userId, conversationId, text, emit,
      voicePreviewTurn, voiceChoiceRef, replyLanguage: "en-IN" });
    conversationId = result.conversationId;
    expect(events.at(-1)?.type).toBe("done");
    expect(events.some(e => e.type === "error")).toBe(false);
    const choice = events.find(e => e.type === "message")?.voice_choice;
    return { ...result, choice };
  };
  return { ask, generate, events };
}

it("completes the seven spoken turns, binds the actual first dish and cancels only after a separate approval", async () => {
  const userId = await guest(), { ask, generate, events } = handsFree(userId);
  const add = vi.spyOn(s.orders, "addToCart"), cancel = vi.spyOn(s.orders, "cancel");
  const search = await ask(biryani);
  expect(search.choice?.kind).toBe("add");
  const first = events.find(e => e.type === "tool")!.result.restaurants[0].dishes[0];
  expect(search.replyText).toContain("Option 1. " + first.name);
  expect(add).not.toHaveBeenCalled();
  await ask("Add option one to my cart.", search.choice!.ref);
  expect((await s.orders.viewCart(userId)).items).toMatchObject([{ dish_id: first.dish_id, quantity: 1 }]);
  expect(add).toHaveBeenCalledTimes(1);
  await ask("Preview my order.");
  const preview = events.find(e => e.type === "preview")!;
  expect(await s.orders.listSnapshots(userId, 10)).toHaveLength(0);
  const placed = await ask("Yes.", undefined, preview.preview_turn);
  expect(placed.order.status).toBe("placed");
  expect((await ask("Where is my order?")).order.order_id).toBe(placed.order.order_id);
  const review = await ask("Cancel my order.");
  expect(review.choice?.kind).toBe("cancel");
  expect(review.replyText).toContain("Confirm cancellation");
  expect(cancel).not.toHaveBeenCalled();
  const result = await ask("Confirm cancellation.", review.choice!.ref);
  expect(result.order).toMatchObject({ order_id: placed.order.order_id, status: "cancelled" });
  await ask("Confirm cancellation", review.choice!.ref);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(generate).not.toHaveBeenCalled();
});

it("addresses option two once, rejects a stale replay and keeps a foreign restaurant cart intact", async () => {
  const userId = await guest(), { ask, events } = handsFree(userId);
  const search = await ask(biryani);
  const dish = events.find(e => e.type === "tool")!.result.restaurants[1].dishes[0];
  await ask("Please add the second option", search.choice!.ref);
  await ask("Add option 2", search.choice!.ref);
  const next = await ask(biryani);
  await ask("Add option 1 to my cart", next.choice!.ref);
  expect((await s.orders.viewCart(userId)).items).toMatchObject([{ dish_id: dish.dish_id, quantity: 1 }]);
});

it("rejects missing, unrelated, superseded, expired and cross-conversation dish selections", async () => {
  const userId = await guest(), { ask, generate } = handsFree(userId);
  const add = vi.spyOn(s.orders, "addToCart");
  const a = await ask(biryani);
  await handsFree(userId).ask("Add option 1", a.choice!.ref);
  await handsFree(await guest()).ask("Add option 1", a.choice!.ref);
  await ask("Add option one to my cart");
  const b = await ask(biryani);
  await ask("Add option two", a.choice!.ref);
  await ask("Add option two", b.choice!.ref);
  const c = await ask(biryani);
  clock.advanceMinutes(3);
  await ask("Add option one", c.choice!.ref);
  for (const text of ["Add option four", "Don't add option two", "Add option 2 or 3", "Add option one, actually no", "Add option 1?"]) {
    await ask(text, (await ask(biryani)).choice!.ref);
  }
  expect(add).not.toHaveBeenCalled();
  expect(generate).not.toHaveBeenCalled();
});

it("never treats a checkout yes, a correction, a question or an unbound confirmation as cancellation", async () => {
  const userId = await guest(), { ask, generate } = handsFree(userId);
  const a = await place(userId, "D1877"), cancel = vi.spyOn(s.orders, "cancel");
  for (const text of ["Yes", "No.", "Keep my order", "Confirm cancellation?", "Confirm cancellation of order two",
    "Don't confirm cancellation", "Confirm cancellation, actually no", "Confirm cancellation and place my order"]) {
    const review = await ask("Cancel my order");
    expect(review.choice?.kind).toBe("cancel");
    await ask(text);
    await ask("Confirm cancellation", review.choice!.ref);
  }
  await ask("Cancel my order");
  await ask("Confirm cancellation");
  const last = await ask("Cancel my order");
  clock.advanceMinutes(3);
  await ask("Confirm cancellation", last.choice!.ref);
  expect(cancel).not.toHaveBeenCalled();
  expect((await s.orders.track(userId, a.order_id)).status).not.toBe("cancelled");
  expect(generate).not.toHaveBeenCalled();
});

it("requires a number when reviewing two distinct orders and never selects by recency alone", async () => {
  const userId = await guest(), { ask, events } = handsFree(userId);
  await place(userId, "D1877");
  await place(userId, "D1878");
  const cancel = vi.spyOn(s.orders, "cancel");
  await ask("Confirm cancellation", (await ask("Cancel my order")).choice!.ref);
  expect(cancel).not.toHaveBeenCalled();
  const review = await ask(named);
  const [first, second] = events.filter(e => e.type === "order");
  const result = await ask("Confirm cancellation of order two.", review.choice!.ref);
  expect(result.order).toMatchObject({ order_id: second.order.order_id, status: "cancelled" });
  expect((await s.orders.track(userId, first.order.order_id)).can_cancel).toBe(true);
  expect(cancel).toHaveBeenCalledTimes(1);
});

it("does not offer an indistinguishable duplicate order or accept a choice from another voice conversation", async () => {
  const userId = await guest(), { ask } = handsFree(userId);
  await place(userId, "D1877");
  const cancel = vi.spyOn(s.orders, "cancel");
  const review = await ask(named);
  await handsFree(userId).ask("Confirm cancellation", review.choice!.ref);
  await place(userId, "D1877");
  expect((await ask(named)).choice).toBeUndefined();
  await ask("Confirm cancellation", review.choice!.ref);
  expect(cancel).not.toHaveBeenCalled();
});

it("reviews an explicit spoken order ID and checks eligibility again when the customer responds", async () => {
  const userId = await guest(), { ask } = handsFree(userId);
  const a = await place(userId, "D1877");
  clock.advanceMinutes(2);
  const review = await ask("Cancel order " + a.order_id);
  expect(review.choice?.kind).toBe("cancel");
  expect((await s.orders.track(userId, a.order_id)).can_cancel).toBe(true);
  clock.advanceMinutes(1);
  await ask("Confirm cancellation.", review.choice!.ref);
  expect((await s.orders.track(userId, a.order_id)).status).not.toBe("cancelled");
});

it("finds an active order among more than twenty past orders without cancelling on the first turn", async () => {
  const userId = await guest(), { ask } = handsFree(userId);
  for (let i = 0; i < 20; ++i) {
    const previous = await place(userId, "D1877");
    await s.orders.cancel(userId, previous.order_id);
  }
  clock.advanceMinutes(1);
  const current = await place(userId, "D1877");
  const review = await ask("Cancel my order");
  expect(review.order.order_id).toBe(current.order_id);
  expect(review.choice?.kind).toBe("cancel");
  expect((await s.orders.track(userId, current.order_id)).can_cancel).toBe(true);
  const result = await ask("Confirm cancellation", review.choice!.ref);
  expect(result.order).toMatchObject({ status: "cancelled", order_id: current.order_id });
});
