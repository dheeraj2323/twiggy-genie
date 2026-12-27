import type { Services } from "../services.ts";
import type { CustomerOrderIntent, VerifiedOrderView } from "./orderEvidence.ts";

type Orders = Services["orders"];
type Selection =
  | { kind: "answer"; text: string }
  | { kind: "review"; targets: string[] }
  | { kind: "propose"; orderId: string };

const normalize = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
const canCancel = (o: VerifiedOrderView) => o.can_cancel && (o.status === "placed" || o.status === "confirmed");

export function reviewInstructions(cards: VerifiedOrderView[], hi: boolean): string {
  if (!cards.length) return hi ? "ऑर्डर की पुष्टि नहीं हो सकी। कोई ऑर्डर रद्द नहीं किया गया।"
    : "I couldn't verify that order. Nothing was cancelled. Please check Order Tracking.";
  if (!cards.some(canCancel)) return hi ? "इनमें से कोई भी ऑर्डर अब रद्द नहीं किया जा सकता।"
    : "Cancellation is only available while an order is Placed or Accepted.";
  return hi ? "अभी कोई ऑर्डर रद्द नहीं किया गया। नीचे सही ऑर्डर चुनें। रद्द करने पर उसके सभी पकवान हट जाएँगे।"
    : "Nothing has been cancelled yet. Check the details below, then choose “Cancel order” to cancel the whole order, including all its items.";
}

// A dish and restaurant are search terms, never authority to cancel. Only the
// existing authorization gate and transactional tool can accept a proposal.
export async function cancellationPlan(
  orders: Orders, userId: string, input: string, intent: CustomerOrderIntent, hi: boolean, limit: number, requireReview = false,
): Promise<Selection | null> {
  const text = normalize(input).replace(/[.!?।]+$/, "");
  const answer = (en: string, hindi: string): Selection => ({ kind: "answer", text: hi ? hindi : en });
  if (/^(?:(?:hi|hey|hello) )?(?:zomato|swiggy),? (?:i (?:want|need) to |please |can you )?cancel my order$/.test(text)) {
    return answer("This is Twiggy Genie. I can only help with Twiggy orders. Nothing was cancelled. For a Twiggy order, open Order Tracking and choose Cancel order on the order you mean.",
      "मैं ट्विगी जीनी हूँ। मैं सिर्फ़ ट्विगी के ऑर्डर रद्द कर सकता हूँ। अभी कोई ऑर्डर रद्द नहीं हुआ। अपने ऑर्डर की सूची में सही ऑर्डर चुनें।");
  }
  const q = text.replace(/^(?:(?:hi |hey |hello )?genie,? )?/, "")
    .replace(/^(?:i (?:want|need|would like) to |(?:can|could|would) you )?(?:please )?/, "").replace(/,? please$/, "");
  const authorized = intent.cancelIntent === "authorized" && !intent.hasUnresolvedCancelQualifier &&
    !intent.cancelTemporalQualifier && !intent.excludedOrderIds.length && !intent.cancelInvalidRefs.length;
  if (authorized && intent.cancelTargetMode === "explicit" && intent.cancelExplicitIds.length === 1) {
    const orderId = intent.cancelExplicitIds[0];
    if (q === "cancel order " + orderId || q === "cancel my order " + orderId) {
      return requireReview ? { kind: "review", targets: [orderId] } : { kind: "propose", orderId };
    }
  }
  const plain = authorized && intent.cancelTargetMode === "unqualified" && q === "cancel my order";
  const named = intent.cancelIntent === "ambiguous" && intent.cancelTargetMode === "unresolved" &&
    !intent.cancelExplicitIds.length && !intent.trackExplicitIds.length &&
    q.match(/^cancel (?:my |the )?([a-z0-9 &()'-]{1,100}?) from ([a-z0-9 &()'-]{1,100})$/);
  const hindiReview = hi && /^(?:कृपया )?(?:मेरा |मेरे )?(?:ऑर्डर|आर्डर) (?:रद्द|कैंसिल) (?:करो|करना है|कर दो|कर दीजिए|करें)$/.test(text);
  if (!plain && !named && !hindiReview) return null;
  const snapshots = await orders.listSnapshots(userId, 21);
  if (plain && requireReview && snapshots.length > 20) {
    // Many completed demo orders must not hide a verifiable active set.
    // Never narrow a review to just the newest order or a partial list.
    const { active } = await orders.statusTargets(userId);
    if (active.length && active.every(id => snapshots.slice(0, 20).some(o => o.order_id === id))) {
      const targets = snapshots.slice(0, 20).filter(o => active.includes(o.order_id) && canCancel(o));
      if (targets.length && targets.length <= limit) return { kind: "review", targets: targets.map(o => o.order_id) };
    }
  }
  if (!named && snapshots.length > 20) {
    return answer("Please choose the exact order in Order Tracking or send its full order ID. Nothing was cancelled.",
      "कृपया अपनी सूची से सही ऑर्डर चुनें या उसकी पूरी संख्या भेजें। कोई ऑर्डर रद्द नहीं हुआ।");
  }
  if (plain && !requireReview && snapshots.length === 1 && canCancel(snapshots[0])) return { kind: "propose", orderId: snapshots[0].order_id };
  const matches = (view: { restaurant?: { name?: string } | null; items?: { name: string }[] }) =>
    !named || (normalize(view.restaurant?.name ?? "") === named[2] && view.items?.some(item => {
      const name = normalize(item.name);
      return name === named[1] || name.replace(/ \((?:small|regular|medium|large|special|combo|coastal)\)$/, "") === named[1];
    }));
  const found = snapshots.slice(0, 20).filter(matches);
  if (!found.length) {
    if (named && matches(await orders.viewCart(userId))) {
      return answer("I found that dish in your cart, but no matching recent order. You can remove it in Cart & Orders. Nothing was cancelled.",
        "यह पकवान आपकी टोकरी में है। ऐसा कोई हाल का ऑर्डर नहीं मिला। आप इसे टोकरी से हटा सकते हैं।");
    }
    return answer("I couldn't find a matching recent order. Nothing was cancelled. Please check Order Tracking or send the full Twiggy order ID.",
      "ऐसा कोई हाल का ऑर्डर नहीं मिला। कोई ऑर्डर रद्द नहीं हुआ। कृपया अपनी ऑर्डर सूची जाँचें।");
  }
  const active = found.filter(canCancel);
  return { kind: "review", targets: (active.length ? active.slice(0, limit) : found.slice(0, 1)).map(o => o.order_id) };
}

// Only complete, simple requests. Keep mixed requests, additions, coupons,
// qualifiers and all placement decisions with their normal safeguards.
export async function shoppingCommand(
  input: string, vocabulary: () => Promise<{ dishBases: string[] }>,
): Promise<{ name: "view_cart" | "preview_order" | "search_restaurants"; args: Record<string, unknown> } | null> {
  const q = normalize(input).replace(/[.!?।]+$/, "").replace(/^please /, "");
  if (/^(?:(?:show(?: me)?|view|check|open|what's in|what is in) (?:my |the )?cart|my cart|मेरी टोकरी दिखाओ)$/.test(q)) {
    return { name: "view_cart", args: {} };
  }
  if (/^(?:check ?out|(?:review|preview) (?:my |the )?(?:cart|order)|(?:proceed to |start )checkout)$/.test(q)) {
    return { name: "preview_order", args: {} };
  }
  const match = q.match(/^(?:show(?: me)?|find(?: me)?|search for) (?:some )?(spicy )?([a-z -]{2,65}?)(?: (?:under|below|within) (?:₹|rs\.? *)?(?:[2-9]\d|[1-9]\d{2,5})(?: rupees)?)?$/);
  if (!match) return null;
  const dish = match[2];
  if (!["biryani", "dosa", "pizza", "pasta", "burger", "chicken biryani"].includes(dish) &&
      !(await vocabulary()).dishBases.some(base => normalize(base) === dish)) return null;
  return { name: "search_restaurants", args: { dish, ...(match[1] ? { min_spice: 4 } : {}) } };
}
