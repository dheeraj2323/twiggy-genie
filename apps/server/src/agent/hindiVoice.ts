import { hindiConfirm, hindiItems, hindiName, hindiUncertain, hindiWarning } from "../../../shared/hindi.ts";
import type { OrderStatus } from "../domain/rules.ts";
import type { Services } from "../services.ts";
import type { OrderTurnEvidence, VerifiedOrderView } from "./orderEvidence.ts";
import type { StatusScope } from "./orderStatus.ts";

export const hindiInstruction = `
The user is speaking Hindi. Reply in natural, concise Hindi in Devanagari only, even if prior messages or dish names are English. No English sentences, Roman Hindi or Hinglish. Use plain Hindi like “आप क्या खाना चाहेंगे?”.
Use the original user words as the only request. Keep tool schemas, enum values, exact catalogue names and IDs unchanged. Search using the catalogue's English spellings for dish names. Never translate a response into consent. The server supplies all order facts, warnings and confirmation questions.`;

// Only a complete, unqualified tracking question can select these read-only targets.
// Never use the transcription provider's translation to select a customer order.
export function hindiTracking(input: string): StatusScope | 0 | 1 | null {
  const text = input.trim().toLowerCase().replace(/[।.!?]+$/, "").replace(/\s+/g, " ")
    .replace(/^(?:कृपया |मुझे |जीनी,? )+/, "")
    .replace(/ भी (बताओ|बताइए|दिखाओ|दिखाइए)$/, " $1");
  const match = text.match(/^(?:(?:मेरा|मेरे|mera|mere) )?(?:(दोनों|दोनो|सभी|सारे|पिछला|पिछले|आखिरी|आख़िरी|नया|नए|dono|pichla|pichle|latest) )?(?:ऑर्डर(?:ों|्स)?|आर्डर(?:ों|्स)?|orders?)(?: (?:का|की|का क्या|ka|ki))? (?:कहाँ|कहां|कब आएगा|कब आएंगे|कब आएँगे|कब पहुँचेगा|कब पहुंचेगा|स्टेटस|स्थिति|क्या स्थिति|क्या स्टेटस|status|kahan?|kab aayega)(?: (?:क्या है|क्या हैं|है|हैं|बताओ|बताइए|दिखाओ|दिखाइए|है बताओ|kya hai|hai|hain|batao|bataiye))?$/);
  if (!match) return null;
  switch (match[1]) {
    case "दोनों": case "दोनो": case "dono": return "both";
    case "सभी": case "सारे": return "plural";
    case "पिछला": case "पिछले": case "pichla": case "pichle": return 1;
    case "आखिरी": case "आख़िरी": case "नया": case "नए": case "latest": return 0;
    default: return "general";
  }
}

type Cart = Awaited<ReturnType<Services["orders"]["viewCart"]>>;
type Search = Awaited<ReturnType<Services["catalog"]["search"]>>;
type Menu = Awaited<ReturnType<Services["catalog"]["menu"]>>;
const money = (total: number) => "₹" + total.toLocaleString("en-IN");
export const hindiPreviewIntro = "कृपया अपना ऑर्डर जाँच लें। अभी आपकी पुष्टि बाकी है।";
export const hindiAllergy = "ऑर्डर देने से पहले कृपया उन सभी चीज़ों के नाम बताइए जिनसे आपको एलर्जी है।";
export const hindiNoOrders = "आपके खाते में अभी कोई ऑर्डर नहीं है।";
export const hindiUnknownOrder = "इस ऑर्डर की स्थिति की पुष्टि नहीं हो सकी। कृपया अपने ऑर्डर की सूची देख लें।";
export const hindiSimulated = "यह अनुमान है, वास्तविक समय की निगरानी नहीं।";

export function hindiPreview(p: Cart & { final_total?: number }, large = false): string {
  const location = p.delivery_to.label.replace(/ city centre \(approximate, no address saved\)$/, " का केंद्र (अनुमानित, पता दर्ज नहीं है)");
  const lines = [
    hindiName(p.restaurant!.name) + " से आपका ऑर्डर",
    ...p.items.map(i => "• " + i.quantity + " × " + hindiName(i.name) + " — " + money(i.line_total)),
    "कुल " + money(p.final_total ?? p.total) + "।",
    "पता — " + (p.delivery_to.label === location ? location : hindiName(location)),
    "पहुँचने में लगभग " + p.eta!.minutes + " मिनट लगेंगे।",
    ...p.warnings.map(issue => hindiWarning(issue) ?? issue.message),
    hindiConfirm(large),
  ];
  return lines.join("\n");
}

const stages: Record<OrderStatus, string> = {
  placed: "ऑर्डर दर्ज हो गया है। रेस्तराँ की स्वीकृति बाकी है।",
  confirmed: "रेस्तराँ ने ऑर्डर स्वीकार कर लिया है।",
  preparing: "खाना तैयार हो रहा है।",
  out_for_delivery: "खाना आपके पते के लिए निकल चुका है।",
  delivered: "खाना पहुँच गया है।",
  cancelled: "ऑर्डर रद्द हो गया है।",
};

export function hindiOrder(order: VerifiedOrderView, position?: number) {
  const lines = [];
  if (position) lines.push("ऑर्डर " + position + "।");
  if (order.restaurant?.name) lines.push(hindiName(order.restaurant.name) + (order.items?.length ? " से " + hindiItems(order.items) : "") + "।");
  lines.push(stages[order.status as OrderStatus]);
  if (typeof order.total === "number") lines.push("कुल " + money(order.total) + "।");
  if (order.status !== "cancelled" && order.status !== "delivered" && typeof order.minutes_remaining === "number") {
    lines.push("लगभग " + order.minutes_remaining + " मिनट बाकी हैं।");
  }
  lines.push("ऑर्डर संख्या " + order.order_id + "।");
  return lines.join(" ");
}

function hindiEvidence(e: OrderTurnEvidence): string {
  const lines = [...e.byOrderId.values()].map(entry => hindiOrder(entry.view));
  if ([...e.byOrderId.values()].some(entry => typeof entry.view.minutes_remaining === "number")) lines.push(hindiSimulated);
  if (e.cancelledThisTurn.size) lines.push("ट्विगी भुगतान या पैसे वापस करने की सुविधा नहीं देता।");
  if (e.uncertainOutcomes.length) lines.push(hindiUncertain);
  if (!e.uncertainOutcomes.length && !e.cancelledThisTurn.size &&
      [...e.blockedActions, ...e.failures].some(f => f.op === "cancel_order")) {
    lines.push("ऑर्डर रद्द नहीं हुआ। कृपया सही ऑर्डर संख्या और उसकी स्थिति जाँच लें।");
  }
  if (e.verifiedNoOrders && !e.byOrderId.size && !e.uncertainOutcomes.length) lines.push(hindiNoOrders);
  else if (e.failures.some(f => f.op === "track_order")) lines.push(hindiUnknownOrder);
  return lines.join("\n") || hindiUnknownOrder;
}

function hindiSearch(search: Search) {
  if (search.restaurant_name_not_found) return "इस नाम का रेस्तराँ नहीं मिला। कृपया उसका पूरा नाम बताइए।";
  if (search.open_restaurants) {
    const city = hindiName(search.city);
    return search.open_restaurants.length
      ? city + " में अभी ये रेस्तराँ खुले हैं।\n" + search.open_restaurants.map(r =>
          hindiName(r.name) + " — " + hindiName(r.cuisine) + " खाना, " + r.open_hours).join("\n")
      : city + " में इस खोज के लिए अभी कोई रेस्तराँ खुला नहीं मिला।";
  }
  const exact = search.restaurants.length > 0;
  const matches = exact ? search.restaurants : search.verified_alternatives ?? [];
  const excluded = search.excluded_matches;
  const reason = excluded.ALLERGEN_BLOCKED || excluded.ALLERGEN_UNVERIFIED || excluded.DIET_BLOCKED
    ? "आपकी खाने से जुड़ी पाबंदियों के कारण यह ऑर्डर नहीं दिया जा सकता।"
    : "आपकी शर्तों के अनुसार अभी कोई पकवान नहीं मिला।";
  if (!matches.length) return reason + " क्या आप कुछ और देखना चाहेंगे?";
  const options = matches.slice(0, 3).map(r => {
    const d = r.dishes[0];
    const warning = d.warnings.length || r.warnings.length ? " कृपया पहले चेतावनी पढ़ लें।" : "";
    return hindiName(r.name) + " से " + hindiName(d.name) + " — " + money(d.price) + " में, लगभग " + d.eta_minutes + " मिनट में।" + warning;
  });
  return [exact ? "ये विकल्प मिले हैं।" : reason + " कुछ दूसरे विकल्प हैं।", ...options, "आप क्या लेना चाहेंगे?"].join("\n");
}

// Transactional content is rendered from authenticated results. An English,
// mixed or unsupported model draft cannot substitute a status or a total.
export function hindiReply(input: {
  original: string; draft: string; evidence: OrderTurnEvidence; orderQuestion: boolean;
  cart: Cart | null; menu: Menu | null; search: Search | null;
  errorCode?: string; unresolved: boolean; uncertain: boolean;
}) {
  const { original, draft, evidence, cart, menu, search, errorCode } = input;
  if (evidence.observations.length || evidence.blockedActions.length) return hindiEvidence(evidence);
  if (input.uncertain) return hindiUncertain;
  if (input.orderQuestion) return hindiUnknownOrder;
  if (input.unresolved) return hindiAllergy;
  if (errorCode === "ALLERGEN_UNVERIFIED") return "एलर्जी की पूरी जानकारी उपलब्ध नहीं है। इसलिए इस ऑर्डर की पुष्टि नहीं की जा सकती।";
  if (errorCode === "ALLERGEN_BLOCKED" || errorCode === "DIET_BLOCKED") return "आपकी खाने से जुड़ी पाबंदियों के कारण यह पकवान नहीं जोड़ा जा सकता।";
  if (errorCode === "CART_EMPTY") return "आपकी टोकरी अभी खाली है। आप क्या लेना चाहेंगे?";
  if (errorCode === "CART_RESTAURANT_CONFLICT") return "आपकी टोकरी में दूसरे रेस्तराँ का खाना है। क्या आप उसे बदलना चाहेंगे?";
  if (errorCode && errorCode !== "DUPLICATE_SEARCH") return "यह अनुरोध पूरा नहीं हो सका। कृपया अपनी टोकरी और चुने हुए पकवान जाँच लें।";
  if (cart) {
    if (!cart.items.length) return "आपकी टोकरी अभी खाली है।";
    return "आपकी टोकरी में " + hindiItems(cart.items) + " हैं। कुल " + money(cart.total) + "।" +
      (cart.blocked_reasons.length || cart.warnings.length ? " कृपया टोकरी में दी गई चेतावनी पढ़ें।" : "");
  }
  if (menu) {
    const items = menu.dishes.filter(d => d.orderable).slice(0, 5);
    return items.length ? hindiName(menu.restaurant.name) + " में ये पकवान मिले हैं।\n" +
      items.map(d => hindiName(d.name) + " — " + money(d.price)).join("\n") : "अभी यहाँ से कोई पकवान नहीं मँगाया जा सकता।";
  }
  if (search) return hindiSearch(search);
  // Without evidence keep only brief, non-transactional Hindi conversation.
  if (/^(?:आप |तुम )?कैस[ेी] (?:हो|हैं|है)[!। ?]*$/.test(original)) return "मैं ठीक हूँ, शुक्रिया! आज आप क्या खाना चाहेंगे?";
  if (/^[\u0900-\u097f\s?,.!।…“”‘’—-]{2,300}$/u.test(draft) && /[अ-ह]/.test(draft) &&
      !/[०-९]|ऑर्डर|आर्डर|स्वीकार|पुष्टि|दर्ज|रद्द|तैयार|पहुँच|पहुंच|डिलीवर|भेज|बुक|सफल|भुगतान|वापस|टोकरी|कार्ट|एलर्जी|सुरक्षित|उपलब्ध|मिनट|रुप|कीमत|प्राइस|प्रेफर|बजेट|ऑप्शन|सजेस्ट|कन्फर्म|कंफर्म|प्लीज|प्लीज़|रेस्तरा|रेस्टोरेंट|जोड़|हटा|मिला|मिले|दिया गया/.test(draft) &&
      /[?？]$/.test(draft)) return draft;
  if (/(?:हिंदी|हिन्दी) में (?:बोल|जवाब|बात)|(?:speak|in) hindi|hindi (?:me|mein) /i.test(original)) return "ज़रूर, हम हिंदी में बात करेंगे। आप क्या खाना चाहेंगे?";
  if (/कौन हो|क्या कर सकत|कैसे मदद|क्या नाम|क्या काम/.test(original)) return "मैं जीनी हूँ। मैं खाना ढूँढ़ने, आपकी टोकरी बदलने और ऑर्डर की स्थिति बताने में मदद कर सकती हूँ।";
  if (/^(?:जीनी[, ]*)?(?:नमस्ते|नमस्कार|हैलो|हेलो|namaste|hello|hi)[ !।.,]*$/iu.test(original)) return "नमस्ते! आज आप क्या खाना चाहेंगे?";
  if (/^(?:धन्यवाद|शुक्रिया|thanks|thank you)[ !।.,]*$/i.test(original)) return "आपका स्वागत है!";
  return "आप क्या खाना चाहेंगे? चाहें तो अपना बजट या पसंद भी बता सकते हैं।";
}
