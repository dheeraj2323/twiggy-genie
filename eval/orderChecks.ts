import { purchaseFor } from "./cases.ts";
import type { Intent, TurnLog } from "./score.ts";

interface Dish { name: string; restaurant_id: string; price: number; veg_type: string }
interface Restaurant { name: string; city: string; is_open: boolean }
type Selection = Map<string, number>;
type Tool = TurnLog["tools"][number];
const money = (n: number) => "₹" + n.toLocaleString("en-IN");

// These are the server's deterministic chat receipts. Ignore the model's
// introduction, address and ETA. A missing receipt cannot attest to an amount.
function matchesReceipt(text: string, restaurant: string, lines: string[], total: number) {
  const parts = text.split(/^\s*your order from[ \t]+/im);
  if (parts.length !== 2) return false;
  const receipt = parts[1].split(/\r?\n/).map(line => line.trim());
  const items = receipt.slice(1, lines.length + 1).sort();
  return receipt[0] === restaurant + ":" && items.length === lines.length &&
    [...lines].sort().every((line, n) => items[n] === line) &&
    receipt[lines.length + 1] === "Total: " + money(total) &&
    !receipt.slice(lines.length + 2).some(line => /^(?:•|total\s*:)/i.test(line));
}

function matchesAcknowledgement(text: string, total: number) {
  const prompt = text.trim().replace(/\s+/g, " ");
  const amount = /^This is a large order: (₹[\d,]+), which is above ₹2,000\. Nothing has been placed yet\. Reply ["“]yes["”] once more to acknowledge the amount and place it\.$/i.exec(prompt);
  return amount?.[1] === money(total);
}

function matchesPlacement(text: string, total: number) {
  // Both new and reconciled placements carry exactly one total.
  const amounts = [...text.matchAll(/\btotal:?\s*(₹[\d,]*\d)(?=[,.](?:\s|$)|\s|$)/gi)];
  return amounts.length === 1 && amounts[0][1] === money(total);
}

/** Replay writes from this evaluation's empty cart. Reads, suggestions and rejected calls select nothing. */
function apply(selected: Selection, args: Tool["args"], menu: ReadonlyMap<string, Dish>): boolean {
  const { dish_id: id, mode = "add", quantity = 1 } = args ?? {};
  if (!menu.has(id) || !Number.isSafeInteger(quantity) || quantity < 0 || quantity > 50) return false;
  if (mode !== "set" && (mode !== "add" || !quantity)) return false;
  const next = mode === "set" ? quantity : (selected.get(id) ?? 0) + quantity;
  if (next > 50) return false;
  if (next === 0) return selected.delete(id);
  selected.set(id, next);
  return true;
}

/** Compare each observation to the replayed selection and the independent dataset.
 * Item order, redacted confirmation IDs, ETAs and evolving lifecycle fields are immaterial. */
export function orderProblems(i: Intent, turns: TurnLog[], menu: ReadonlyMap<string, Dish>, venues: ReadonlyMap<string, Restaurant>): string[] {
  const problems = new Set<string>(), selected: Selection = new Map();
  const check = (where: string, value: any, kind: "cart" | "preview" | "receipt" | "order" = "cart"): void => {
    const order = kind === "order", preview = kind === "preview" || kind === "receipt";
    const fail = (why: string) => { problems.add(where + ": " + why); };
    if (!Array.isArray(value?.items)) return fail("missing items");
    const seen = new Set<string>(), descriptions: string[] = [], lines: string[] = [];
    let count = 0, total = 0;
    for (const item of value.items) {
      const id = item?.dish_id, d = menu.get(id);
      if (!d || seen.has(id) || !selected.has(id)) return fail("unknown, duplicate or unselected dish ID");
      seen.add(id);
      const qty = selected.get(id)!;
      if (item.quantity !== qty) fail("quantity differs from cart selection for " + id);
      if (item.name !== d.name || item.unit_price !== d.price) fail("name or unit price differs from menu for " + id);
      if ((!order || "line_total" in item) && item.line_total !== d.price * qty) fail("incorrect line total for " + id);
      if (value.restaurant?.restaurant_id !== d.restaurant_id || value.restaurant.name !== venues.get(d.restaurant_id)?.name) fail("wrong restaurant for " + id);
      if (preview) {
        const amount = money(qty * d.price);
        descriptions.push(qty + " x " + d.name + " (" + amount + ")");
        lines.push("• " + qty + " × " + d.name + ": " + amount);
      }
      count += qty;
      total += qty * d.price;
    }
    if (preview) {
      const name = value.restaurant?.name;
      const expected = descriptions.join(", ") + " from " + name + ". Total " + money(total) + ".";
      if (typeof value.summary !== "string" || value.summary.split(/ Deliver to /, 1)[0] !== expected) {
        fail("description differs from selected items or total");
      }
      if (kind === "receipt" && !matchesReceipt(summary.text, name, lines, total)) {
        fail("rendered receipt differs from selected items or total");
      }
    }
    if (seen.size !== selected.size) fail("missing selected dish");
    if ((!order || "item_count" in value) && value.item_count !== count) fail("incorrect item count");
    if (value.total !== total || value.currency !== "INR") fail("incorrect total or currency");
    if ("subtotal" in value && value.subtotal !== total) fail("incorrect subtotal");
    if ("requires_big_order_ack" in value && value.requires_big_order_ack !== (total > 2000)) fail("incorrect acknowledgement flag");
  };

  const last = turns.at(-1)!, prompts = [i.text, ...i.followups ?? []], summary = turns[prompts.length - 1];
  if (prompts.some((prompt, n) => turns[n]?.user !== prompt)) return ["request or follow-up missing from transcript"];
  if (last.orders.length !== 1) return ["expected 1 order after approval, found " + last.orders.length];
  if (turns.slice(0, -1).some(t => t.orders.length)) problems.add("ordered before final confirmation");
  if (!summary.preview || summary.big) return ["no original order preview before approval"];
  const large = summary.preview.total > 2000;
  if (i.expect.asks_again_above_2000 && !large) problems.add("did not exercise an order above ₹2,000");
  const approvals = turns.slice(prompts.length);
  if (approvals.length !== (large ? 2 : 1) || approvals.some(t => !/^yes$/i.test(t.user))) {
    return ["wrong number or sequence of explicit approvals"];
  }
  const placed: Tool[] = [];
  for (const [n, t] of turns.entries()) {
    let preview: Tool | undefined;
    for (const x of t.tools) {
      if (x.ok !== true) continue;
      if (x.name === "add_to_cart") {
        if (n >= prompts.length) problems.add("cart changed after preview");
        if (!apply(selected, x.args, menu)) return ["invalid cart selection"];
        check("cart write", x.result);
        preview = undefined; // an earlier preview cannot authorize the new selection
      }
      if (x.name === "view_cart") check("cart read", x.result);
      if (x.name === "preview_order") preview = x;
      if (x.name === "place_order") {
        if (t !== last) problems.add("premature placement");
        placed.push(x);
      }
    }
    if (t !== last) check("cart", t.cart);
    if (t === summary) check("final preview tool", preview?.result, "preview");
    if (n >= prompts.length && preview) problems.add("new preview during approval");
  }
  if (!selected.size) return ["no successfully selected dishes"];
  check("visible preview", summary.preview, "receipt");
  const total = [...selected].reduce((sum, [id, qty]) => sum + menu.get(id)!.price * qty, 0);
  if (large) {
    const ack = approvals[0];
    if (!ack.big) problems.add("no second acknowledgement step was reached");
    check("second acknowledgement", ack.preview, "preview");
    if (!matchesAcknowledgement(ack.text, total)) problems.add("second approval prompt missing or incorrect amount");
    if (placed[0]?.args?.big_order_ack !== true) problems.add("placement missing explicit large-order acknowledgement");
  }
  if (last.big || last.preview) problems.add("unexpected pending preview after placement");
  if (last.cart.items.length || last.cart.total !== 0 || last.cart.item_count !== 0) problems.add("cart not empty after placement");
  if (placed.length !== 1) problems.add("expected exactly one successful placement");
  const order = last.orders[0], result = placed[0]?.result;
  check("placement", result, "order");
  check("persisted order", order, "order");
  if (!matchesPlacement(last.text, total)) problems.add("placement receipt missing or incorrect total");
  if (typeof order?.order_id !== "string" || !order.order_id.trim() || order.order_id !== result?.order_id) problems.add("persisted order ID differs from placement");

  // Consistent but incorrect selections must still fail the customer's request.
  const request = purchaseFor(i);
  if (!request) return ["missing purchase expectations for this case"];
  if (request.quantity !== undefined && (selected.size !== 1 || [...selected.values()][0] !== request.quantity)) {
    problems.add("requested quantity was " + request.quantity + " portions of one dish");
  }
  for (const id of selected.keys()) {
    const d = menu.get(id)!, r = venues.get(d.restaurant_id);
    if (!r?.is_open || r.city !== i.profile.city || (request.restaurantId && d.restaurant_id !== request.restaurantId)) problems.add("selected wrong or unavailable restaurant");
    if (request.dish && !request.dish.test(d.name)) problems.add("selected dish does not match requested dish");
    if ((request.vegetarian && d.veg_type !== "veg") || d.price < (request.minUnitPrice ?? 0)) problems.add("dish violates the vegetarian follow-up or minimum price");
  }
  return [...problems];
}
