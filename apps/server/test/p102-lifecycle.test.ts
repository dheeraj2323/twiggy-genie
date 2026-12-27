import { afterAll, beforeEach, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { analyzeOrderIntent, asksOrderStatus, checkOrderClaims, formatSingleOrderReply, hasUnsafePreviewIntro, isVerifiedOrderView, isVerifiedCancelledOrderView, OrderTurnLedger } from "../src/agent/orderEvidence.ts";
import { formatSpokenCommentary } from "../src/agent/conversationGateway.ts";
import { buildApp } from "../src/http.ts";
import { registerMcp } from "../src/mcp.ts";
import { DINNER, setup, codeOf } from "./helpers.ts";

const { pool, clock, s, user } = setup({ SIM_SPEED: 1 });
beforeEach(() => clock.set(DINNER));
afterAll(() => pool.end());

const placed = { status: "placed", lifecycle_status: "PLACED" };
const accepted = { status: "confirmed", lifecycle_status: "ACCEPTED" };
const preparing = { status: "preparing", lifecycle_status: "PREPARING" };
const dispatched = { status: "out_for_delivery", lifecycle_status: "OUT_FOR_DELIVERY" };
const delivered = { status: "delivered", lifecycle_status: "DELIVERED" };
const cancelled = { status: "cancelled", lifecycle_status: "CANCELLED" };
const add = { dish_id: "D0005", quantity: 1 };
const at = (minutes: number) => new Date(Date.parse(DINNER) + minutes * 60_000).toISOString();
async function seed() {
  const uid = await user({ budget: 1000 });
  await s.orders.addToCart(uid, add);
  const { confirmation_id } = await s.orders.preview(uid);
  const order = await s.orders.place(uid, { confirmation_id });
  return { uid, confirmation_id, order, id: order.order_id };
}

it("publishes each stage at its original boundary with the same ETA and no duplicate history", async () => {
  const { uid, id, order } = await seed();
  expect(order).toMatchObject({ ...placed, history: [{ ...placed, at: at(0) }] });
  clock.advanceMinutes(59 / 60);
  expect(await s.orders.track(uid, id)).toMatchObject(placed);
  clock.set(at(1));
  const view = await s.orders.track(uid, id);
  expect(view).toMatchObject({ ...accepted, can_cancel: true, estimated_delivery_at: order.estimated_delivery_at,
    history: [{ ...placed, at: at(0) }, { ...accepted, at: at(1) }] });
  expect(await s.orders.track(uid, id)).toEqual(view);
  const raw = (await pool.query("select status,prep_minutes from orders where id=$1", [id])).rows[0];
  expect(raw.status).toBe("confirmed");
  clock.set(at(3));
  expect(await s.orders.track(uid, id)).toMatchObject({ ...preparing, can_cancel: false });
  expect(await codeOf(s.orders.cancel(uid, id))).toBe("ORDER_NOT_CANCELLABLE");
  clock.set(at(Math.max(4, raw.prep_minutes)));
  expect(await s.orders.track(uid, id)).toMatchObject(dispatched);
  clock.set(order.estimated_delivery_at!);
  expect(await s.orders.track(uid, id)).toMatchObject({ ...delivered, can_cancel: false,
    minutes_remaining: null, estimated_delivery_at: null, history: [placed, accepted, preparing, dispatched, delivered] });
});

it("projects accepted on every recovery path without persisting it or revealing another user's order", async () => {
  const { uid, id, confirmation_id } = await seed();
  clock.advanceMinutes(1);
  const projected = await s.orders.track(uid, id, { readOnly: true });
  expect(projected).toMatchObject({ ...accepted, history: [placed, accepted] });
  expect(await s.orders.findByConfirmation(uid, confirmation_id)).toEqual(projected);
  expect(await s.orders.listSnapshots(uid)).toEqual([projected]);
  const other = await user();
  expect(await s.orders.findByConfirmation(other, confirmation_id)).toBeFalsy();
  expect(await s.orders.listSnapshots(other)).toEqual([]);
  expect((await pool.query("select status from orders where id=$1", [id])).rows).toEqual([{ status: "placed" }]);
  expect((await pool.query("select status from order_status_history where order_id=$1", [id])).rows).toEqual([{ status: "placed" }]);
  expect(await s.orders.list(uid)).toEqual([projected]);
  expect((await s.rewards.getSummary(uid)).eligible_orders).toMatchObject([{ order_id: id, ...accepted }]);
});

it("keeps acceptance cancellable and preserves the terminal history after time advances", async () => {
  const { uid, id } = await seed();
  clock.set(at(2));
  const view = await s.orders.cancel(uid, id);
  expect(view).toMatchObject({ ...cancelled, history: [placed, accepted, cancelled], can_cancel: false });
  clock.set(at(100));
  expect(await s.orders.track(uid, id)).toEqual(view);
  expect(await s.orders.listSnapshots(uid)).toEqual([view]);
});

it("backfills skipped stages in read-only and persisted history identically", async () => {
  const { uid, id } = await seed();
  clock.set(at(150));
  const projected = await s.orders.track(uid, id, { readOnly: true });
  expect(projected).toMatchObject({ ...delivered, history: [placed, accepted, preparing, dispatched, delivered] });
  expect(await s.orders.track(uid, id)).toEqual(projected);
});

it("preserves group PLACED separately from the nested accepted order", async () => {
  const uid = await user({ budget: 1000 });
  const { group_id } = await s.groups.create(uid, { restaurant_id: "R001" });
  await s.groups.addItem(uid, group_id, add);
  await s.groups.lock(uid, group_id);
  const { confirmation_id } = await s.groups.preview(uid, group_id);
  await s.groups.confirm(uid, group_id, { confirmation_id });
  clock.set(at(1));
  expect(await s.groups.get(uid, group_id)).toMatchObject({ status: "PLACED", order: { ...accepted, history: [placed, accepted] } });
});

it("returns both fields over HTTP for checkout, list, individual order and cancellation", async () => {
  const app = await buildApp(s);
  try {
    const token = await s.auth.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const uid = await s.auth.authenticate(token);
    const headers = { authorization: "Bearer " + token };
    await s.orders.addToCart(uid, add);
    const { confirmation_id } = await s.orders.checkoutPreview(uid, {});
    const result = await app.inject({ method: "POST", url: "/api/checkout/place", headers, payload: { confirmation_id } });
    expect(result.statusCode).toBe(201);
    const url = "/api/orders/" + result.json().order_id;
    clock.set(at(1));
    const tracked = (await app.inject({ url, headers })).json();
    expect(tracked).toMatchObject({ ...accepted, history: [placed, accepted] });
    expect(result.json()).toMatchObject({ ...placed, history: [placed] });
    expect((await app.inject({ url: "/api/orders", headers })).json().orders).toEqual([tracked]);
    clock.set(at(2));
    const end = await app.inject({ method: "POST", url: url + "/cancel", headers });
    expect(end.json()).toMatchObject({ ...cancelled, history: [placed, accepted, cancelled] });
  } finally { await app.close(); }
});

it("advertises and returns canonical order and history values through all three MCP order tools", async () => {
  const app = await buildApp(s, { extend: a => registerMcp(a, s) });
  const client = new Client({ name: "lifecycle-test", version: "1" });
  try {
    const url = await app.listen({ port: 0, host: "127.0.0.1" });
    const token = await s.auth.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 1000 });
    const uid = await s.auth.authenticate(token);
    await s.orders.addToCart(uid, add);
    const { confirmation_id } = await s.orders.preview(uid);
    await client.connect(new StreamableHTTPClientTransport(new URL(url + "/mcp"), {
      requestInit: { headers: { Authorization: "Bearer " + token } },
    }));
    const { tools } = await client.listTools();
    for (const name of ["place_order", "track_order", "cancel_order"]) {
      const schema = tools.find(t => t.name === name)?.outputSchema;
      const lifecycle = { enum: ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED", "CANCELLED"] };
      expect(schema).toMatchObject({ required: expect.arrayContaining(["status", "lifecycle_status"]),
        properties: { lifecycle_status: lifecycle, history: { items: {
          required: expect.arrayContaining(["status", "lifecycle_status"]), properties: { lifecycle_status: lifecycle },
        } } } });
    }
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBeFalsy();
      return result.structuredContent as Record<string, unknown>;
    };
    const order = await call("place_order", { confirmation_id });
    expect(order).toMatchObject({ ...placed, history: [placed] });
    clock.set(at(1));
    expect(await call("track_order", { order_id: order.order_id })).toMatchObject({ ...accepted, history: [placed, accepted] });
    clock.set(at(2));
    expect(await call("cancel_order", { order_id: order.order_id })).toMatchObject({ ...cancelled, history: [placed, accepted, cancelled] });
  } finally { await client.close(); await app.close(); }
});

it("requires authenticated acceptance evidence and recognizes the public stage in questions", () => {
  const ledger = new OrderTurnLedger();
  const order_id = "10101010-0000-4000-8000-000000000001";
  for (const claim of ["Accepted!", "Your order is accepted.", "The restaurant accepted your order."]) {
    expect(checkOrderClaims(claim, ledger.snapshot())).not.toEqual([]);
  }
  expect(hasUnsafePreviewIntro("Order accepted!")).toBe(true);
  ledger.recordTrackSuccess({ order_id, ...placed }, order_id);
  expect(checkOrderClaims("Your order is accepted.", ledger.snapshot())).not.toEqual([]);
  const pair = new OrderTurnLedger();
  pair.recordTrackSuccess({ order_id, ...placed });
  pair.recordTrackSuccess({ order_id: "10101010-0000-4000-8000-000000000002", ...placed });
  expect(checkOrderClaims("Both orders are accepted.", pair.snapshot())).not.toEqual([]);
  const view = { order_id, ...accepted };
  ledger.recordTrackSuccess(view, order_id);
  expect(checkOrderClaims("Your order is accepted.", ledger.snapshot())).toEqual([]);
  expect(formatSingleOrderReply(view, "track")).toContain("Accepted by the restaurant");
  expect(asksOrderStatus("Is my order accepted?")).toBe(true);
  expect(asksOrderStatus("Has the restaurant accepted my order?")).toBe(true);
});

it("binds acceptance questions to the requested order, with no cancellation authority", () => {
  const id = "10101010-0000-4000-8000-000000000001";
  expect(analyzeOrderIntent("Is order " + id + " accepted?")).toMatchObject({
    trackExplicitIds: [id], readPolicy: "explicit_ids", cancelIntent: "none", cancelExplicitIds: [],
  });
  expect(asksOrderStatus("Is my coupon accepted?")).toBe(false);
  expect(analyzeOrderIntent("Is my coupon " + id + " accepted?").readPolicy).not.toBe("unverified_or_latest");
  expect(asksOrderStatus("Was it accepted?")).toBe(true);
});

it("rejects conflicting lifecycle aliases as evidence and still accepts original snapshots", async () => {
  const { uid, id } = await seed();
  clock.set(at(2));
  const order = await s.orders.cancel(uid, id);
  const { lifecycle_status, ...legacy } = order;
  legacy.history = order.history.map(({ status, at }) => ({ status, at }));
  expect(isVerifiedCancelledOrderView(legacy, id)).toBe(true);
  expect(isVerifiedCancelledOrderView({ ...order, lifecycle_status: "ACCEPTED" }, id)).toBe(false);
  expect(isVerifiedOrderView({ order_id: id, status: "placed", lifecycle_status: "ACCEPTED" })).toBe(false);
  expect(isVerifiedOrderView({ order_id: id, lifecycle_status: "ACCEPTED" })).toBe(false);
  expect(isVerifiedCancelledOrderView({ ...order, history: [
    order.history[0], { ...order.history[1], lifecycle_status: "DELIVERED" }, order.history[2],
  ] }, id)).toBe(false);
});

it("keeps the order ID and accepted status in truncated voice commentary", () => {
  const order = { order_id: "10101010-0000-4000-8000-000000000001", ...accepted };
  const text = formatSpokenCommentary("Details about the meal. ".repeat(200), { order });
  expect(text).toContain(order.order_id + " (status: accepted)");
  expect(text).not.toMatch(/confirmed/i);
});
