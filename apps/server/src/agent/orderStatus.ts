import type { VerifiedOrderView } from "./orderEvidence.ts";
import type { OrderStatus } from "../domain/rules.ts";

export type StatusScope = "general" | "plural" | "active" | "both";

// Match a whole status question. A trailing ID, exclusion, correction, named
// restaurant, change or cancellation must stay with the order evidence parser.
export function orderStatusScope(input: string): StatusScope | null {
  const clean = input.trim().toLowerCase().replace(/’/g, "'").replace(/\s+/g, " ");
  const pair = /^i(?: have|'ve)? (?:just )?placed (?:two|2) orders[.,]? (?:and )?/;
  const q = clean
    .replace(/[?!.]+$/, "")
    .replace(pair, "")
    .replace(/^(?:(?:hey genie|genie|please|can you|could you|would you|can i get|i want to know|let me know),? )+/, "")
    .replace(/,? (?:please|right now|now|also)$/, "")
    .replace(/^(what|where)s /, "$1's ")
    .replace(/(orders?) (?:that )?i(?: have|'ve)? (?:just )?placed$/, "$1");
  if (pair.test(clean) && /^(?:what(?:'s| is) their status|where are they|track them|what(?:'s| is) the status of (?:them|both))$/.test(q)) return "both";
  const subject =
    q.match(/^(?:(?:what is|what's|what are|any|(?:get|give|show|tell|provide|check|update)(?: me)?) )?(?:(?:the|an|a) )?(?:tracking status|status|statuses|update|updates|eta|latest) (?:of|on|for|about) (.+)$/)?.[1] ??
    q.match(/^(?:(?:what is|what's|what are|(?:show|give|tell|provide|get|check)(?: me)?) )?(.+?)(?:'s)? (?:tracking status|status|statuses|tracking|update|updates|eta)$/)?.[1] ??
    q.match(/^(?:track|check(?: on)?|show(?: me)?|where is|where's|where are|how far away (?:is|are)|how long (?:until|till|before)) (.+)$/)?.[1] ??
    q.match(/^when will (.+) (?:arrive|get here|be delivered|be here)$/)?.[1];
  if (!subject) return null;
  if (/^(?:my |the )?order$/.test(subject)) return "general";
  if (/^(?:both(?: of)? (?:my |the )?|(?:my |the )(?:two|2) )orders$/.test(subject)) return "both";
  const plural = subject.match(/^(?:(?:all|all of) )?(?:my |the )?(?:(active|ongoing|open|pending|current|live) )?orders$/);
  return plural ? (plural[1] ? "active" : "plural") : null;
}

export function planStatus(
  scope: StatusScope,
  { recent, active }: { recent: string[]; active: string[] },
  limit: number,
  hindi = false,
  includeSingle = false,
): { targets: string[]; intro: string } | null {
  // Keep the existing single-order workflow including unsupported-claim checks.
  if (!hindi && !includeSingle && scope === "general" && recent.length < 2) return null;
  if (scope === "both" && active.length > 2) {
    return { targets: [], intro: hindi ? "आपके " + active.length + " ऑर्डर चल रहे हैं। आप किन दो की स्थिति जानना चाहेंगे?" : "You have " + active.length + " active orders. Which two should I check? You can also ask for all active orders." };
  }
  if (!active.length && scope === "active") return { targets: [], intro: hindi ? "अभी आपका कोई ऑर्डर चल नहीं रहा है।" : "You have no active orders." };
  if (!recent.length) return { targets: [], intro: hindi ? "आपके खाते में अभी कोई ऑर्डर नहीं है।" : "I checked your account and there are no orders on file yet." };
  if (scope === "both" && active.length < 2) {
    return { targets: recent.slice().reverse(), intro: hindi ? (recent.length === 1 ? "सिर्फ़ एक ऑर्डर मिला।" : "ये आपके सबसे हाल के दो ऑर्डर हैं।") : recent.length === 1 ? "I found only one order." : "Here are your two most recent orders." };
  }
  if (!active.length) {
    if (scope === "plural" && recent.length === 2) {
      return { targets: recent.slice().reverse(), intro: hindi ? "अभी कोई ऑर्डर नहीं चल रहा है। ये आपके दो सबसे हाल के ऑर्डर हैं।" : "No orders are active. Here are your two most recent orders." };
    }
    return { targets: recent.slice(0, 1), intro: hindi ? "अभी कोई ऑर्डर नहीं चल रहा है। आपका सबसे हाल का ऑर्डर यह है।" : "No orders are active. Here's your latest order." };
  }
  // Oldest first so the legacy singular result is the newest verified order.
  const targets = active.slice(0, limit).reverse();
  if (hindi) return { targets, intro: active.length > limit
    ? "आपके " + active.length + " चालू ऑर्डर में से सबसे हाल के " + limit + " की जानकारी यहाँ है।"
    : active.length === 1 ? "आपका एक ऑर्डर चल रहा है।" : "आपके " + active.length + " ऑर्डर चल रहे हैं।" };
  const intro = active.length > limit ? "Showing the " + limit + " most recent of " + active.length + " active orders."
    : "You have " + active.length + " active " + (active.length === 1 ? "order." : "orders.");
  return { targets, intro };
}

const stagePhrase: Record<OrderStatus, string> = {
  placed: "has been placed and is awaiting acceptance",
  confirmed: "has been accepted",
  preparing: "is being prepared",
  out_for_delivery: "is out for delivery",
  delivered: "has been delivered",
  cancelled: "has been cancelled",
};

export function statusLine(order: VerifiedOrderView, position: number): string {
  const restaurant = order.restaurant?.name;
  const item = order.items?.[0];
  const food = item ? " (" + item.quantity + " × " + item.name + ((order.items?.length ?? 0) > 1 ? " and more" : "") + ")" : "";
  const stage = stagePhrase[order.status as OrderStatus];
  const total = typeof order.total === "number" ? "Total ₹" + order.total.toLocaleString("en-IN") + ". " : "";
  const eta = order.status !== "delivered" && order.status !== "cancelled" && typeof order.minutes_remaining === "number"
    ? "About " + order.minutes_remaining + " min remaining. " : "";
  return "Order " + position + (restaurant ? " from " + restaurant : "") + food + " " + stage + ". " +
    total + eta + "Order ID: " + order.order_id + ".";
}
