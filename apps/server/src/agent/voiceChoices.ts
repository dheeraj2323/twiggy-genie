import { randomUUID } from "node:crypto";
import { voiceSelection, type VoiceChoice, type VoiceSelection } from "../../../shared/voiceChoice.ts";
import type { Services } from "../services.ts";
import type { VerifiedOrderView } from "./orderEvidence.ts";

type Search = Awaited<ReturnType<Services["catalog"]["search"]>>;
export interface VoiceOffer extends VoiceChoice {
  turn: number;
  expires: number;
  targets: string[];
}

function offer(kind: VoiceChoice["kind"], turn: number, targets: string[], now: number): VoiceOffer {
  return { ref: randomUUID(), kind, turn, targets, expires: now + 120_000 };
}

export function spokenOptions(search: Search, turn: number, now: number) {
  // Use the very same ordered rows for speech and lookup, even when two
  // restaurants list a dish with the same name or the UI re-sorts its cards.
  const options = search.restaurants.slice(0, 3).flatMap(r => {
    const dish = r.dishes[0];
    return dish ? [{ dish, restaurant: r.name }] : [];
  });
  if (!options.length) return null;
  const lines = options.map(({ dish, restaurant }, i) =>
    "Option " + (i + 1) + ". " + dish.name + " from " + restaurant + " for ₹" + dish.price + ".");
  lines.push("To select a dish, say “Add option one to my cart” using its number.");
  return { text: lines.join("\n"), choice: offer("add", turn, options.map(row => row.dish.dish_id), now) };
}

export function spokenCancellations(cards: VerifiedOrderView[], turn: number, now: number) {
  if (!cards.length || cards.length > 3 || cards.some(o => !o.can_cancel ||
    !["placed", "confirmed"].includes(o.status) || !o.restaurant?.name || !o.items?.length ||
    !Number.isFinite(o.total))) return null;
  const lines = cards.map((o, i) => "Order " + (i + 1) + ". " +
    o.items!.map(item => item.quantity + " × " + item.name).join(", ") + " from " + o.restaurant!.name + ", total ₹" + o.total + ".");
  if (new Set(lines.map(s => s.replace(/^Order \d+\. /, ""))).size < cards.length) {
    // Identical orders still need to be distinguishable by the customer.
    return null;
  }
  lines.push(cards.length === 1 ? "To cancel this entire order, say “Confirm cancellation”. To keep it, say “Keep my order”."
    : "To cancel one entire order, say “Confirm cancellation of order one” using its number.");
  return { text: lines.join("\n"), choice: offer("cancel", turn, cards.map(o => o.order_id), now) };
}

export function resolveVoiceChoice(input: string, ref: string | undefined, previous: VoiceOffer | undefined,
  turn: number, now: number): { kind: VoiceSelection["kind"]; id: string } | null {
  const selection = voiceSelection(input);
  if (!selection || !previous || !ref || ref !== previous.ref || previous.turn !== turn - 1 ||
      previous.expires <= now || previous.kind !== selection.kind) return null;
  if (selection.index === null && previous.targets.length !== 1) return null;
  const id = previous.targets[selection.index ?? 0];
  return id ? { kind: selection.kind, id } : null;
}
