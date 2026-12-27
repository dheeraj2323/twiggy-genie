import type { Event } from "../api.ts";
import { hindiConfirm, hindiItems, hindiName, hindiWarning } from "../../../shared/hindi.ts";
import { formatSpokenText, type SpeechLanguage } from "./voiceSpeech.ts";

// Only a reference to a displayed conversation turn. The actual confirmation
// ID, cart binding and large-order step stay on the server.
export interface VoicePreview {
  conversationId: string;
  turn: number;
  expiresAt: number;
}

export function voiceCheckoutPrompt(event: Extract<Event, { type: "preview" }>, conversationId: string | null, lang: SpeechLanguage = "en-IN") {
  const { preview: p, preview_turn: turn, big_order_step: large } = event;
  const expiresAt = Date.parse(p.expires_at);
  const total = p.final_total ?? p.total;
  if (!conversationId || !turn || !Number.isSafeInteger(turn) || turn < 1 ||
      !Number.isFinite(expiresAt) || !Number.isFinite(total) || total < 0 ||
      !p.restaurant?.name || !p.items?.length || p.blocked_reasons?.length) return null;

  const items = p.items.map(item => item.quantity + " × " + item.name).join(", ");
  const warnings = p.warnings?.map(w => w.message).join(". ") || "";
  const summary = items + " from " + p.restaurant.name + ". Total ₹" + total + ". ";
  const question = large
    ? "This is above ₹2,000. Nothing has been placed yet. Say yes again to place this large order."
    : "Say yes to place this order, or tell me what to change.";
  let prompt = summary + (warnings ? warnings + ". " : "") + question;
  if (lang === "hi-IN") {
    const notices = (p.warnings ?? []).map(hindiWarning);
    if (notices.includes(null)) return null;
    prompt = [hindiName(p.restaurant.name) + " से " + hindiItems(p.items) + "। कुल ₹" + total + "।",
      ...notices, hindiConfirm(large)].join(" ");
  }
  // The speech formatter truncates long replies. Never lose the total or ask
  // for a hands-free yes on a summary with missing items or warnings.
  if (formatSpokenText(prompt, 420, lang) !== formatSpokenText(prompt, Infinity, lang)) return null;
  return { text: prompt, preview: { conversationId, turn, expiresAt } };
}
