import { baseName, clearlyRefuses, closureProblems, collectFacts, dishProblems, exclusionProblems, openButUnsuitable, QUALIFIED, reasonProblems, saysNothingSuits, type Facts } from "./claims.ts";
import { checkOrderClaims, evidenceFromToolCalls, formatSingleOrderReply, type CheckOrderClaimsOptions, type LegacyOrderToolCall, type OrderTurnEvidence } from "./orderEvidence.ts";
// Checks a drafted reply against what tools actually returned, before the user sees it.
export const CUISINES = ["North Indian", "South Indian", "Chinese", "Street Food", "Seafood", "Biryani", "Healthy", "Desserts"];
export interface Vocabulary { restaurants: string[]; foodWords: Set<string>; dishBases: string[] }
export interface Evidence { restaurants: Set<string>; dishes: Set<string>; openCuisines: Set<string> | null; notFound: string | null; similar: string[]; facts: Facts }

const norm = (w: string) => { const x = w.toLowerCase().replace(/['’]s$/, "").replace(/[^a-z0-9]/g, ""); return x.length > 3 && x.endsWith("s") ? x.slice(0, -1) : x; };
export const vocabulary = (restaurants: string[], dishNames: string[]): Vocabulary => ({ restaurants, foodWords: foodWords(dishNames), dishBases: [...new Set(dishNames.map((n) => n.replace(/ \(.*/, "")))].sort((a, b) => b.length - a.length) });
const CUISINE_WORDS = new Set("north south indian chinese street food seafood healthy dessert".split(" "));
export const foodWords = (dishNames: string[]) => new Set([...dishNames, ...CUISINES].flatMap((n) => n.split(/[\s()]+/)).map(norm).filter(Boolean));
// Capitalised words that are ordinary English, place names or labels, not part of a restaurant name.
const PLAIN = new Set(("i you your we our it this that there here the a an and or of to in on at for from with by is are was would could can shall should do does did have has let if since as so but while what which how when who why yes no not hi hello hey sorry unfortunately great good thanks thank please sure okay ok also both other another alternatively otherwise try choose pick add added adding ordered order orders id total price note reply app twiggy genie india indian ist rupee non veg nonveg vegetarian eggetarian jain egg level option options alternative available delivery eta minute both each all any only just currently right now today tonight would love want like looking city centre center " +
  "placed confirmed accepted preparing delivered cancelled canceled out status tracking tracked estimated remaining simulated cart subtotal summary preview history timeline " +
  "bengaluru mumbai delhi hyderabad chennai pune monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december").split(" ").map(norm));
export const NEGATED = /\b(no|not|none|nothing|never|isn't|aren't|doesn't|don't|didn't|couldn't|can't|cannot|won't|unable|unavailable|without|unfortunately|closed|excluded|blocked|ruled out|filtered out|left out|unsuitable)\b/i;
export const clauses = (t: string) => t.replace(/[*_`]/g, "").replace(/’/g, "'").split(/[.!?;\n]+|\s+-\s+|,?\s+\b(?:but|however|though|instead)\b,?|,\s+(?=(?:would|how about|maybe|can|shall|so)\b)/i).map((c) => c.trim()).filter(Boolean);
const phrases = (t: string) => [...t.matchAll(/\b\p{Lu}[\p{L}'’]*(?:[ ]+\p{Lu}[\p{L}'’]*)+(?:[ ]+\d+)?/gu)].map((m) => m[0]);
const removeAll = (t: string, names: Iterable<string>) => { for (const n of [...names].sort((a, b) => b.length - a.length)) t = t.replaceAll(n, "·"); return t; };

/** `turn` holds this turn's results; explanations are judged by them when there are any searches among them. */
export function collectEvidence(results: unknown[], turn: unknown[] = results): Evidence {
  const e: Evidence = { restaurants: new Set(), dishes: new Set(), openCuisines: null, notFound: null, similar: [], facts: collectFacts(results) };
  const now = collectFacts(turn).searches; if (now.length) e.facts.searches = now;
  const menus = collectFacts(turn).menus; if (menus.length) e.facts.menus = menus;
  const walk = (v: any) => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || typeof v !== "object") return;
    if (typeof v.name === "string") { if (v.restaurant_id) e.restaurants.add(v.name); if (v.dish_id) e.dishes.add(v.name); }
    Object.values(v).forEach(walk);
  };
  for (const r of results as any[]) {
    walk(r);
    if (Array.isArray(r?.open_now_cuisines)) { e.openCuisines = new Set(r.open_now_cuisines); e.notFound = r.restaurant_name_not_found ?? null; e.similar = (r.similar_restaurants ?? []).map((x: any) => x.name); }
  }
  return e;
}

const A = "gluten|dairy|lactose|milk|soy|peanut|tree[ -]?nut|nut|egg|shellfish|fish|allergen";
/** Safety claims that labels alone cannot support. "No gluten listed" is fine; "gluten-free" is not. */
export function dietaryClaims(text: string): string[] {
  const out: string[] = [];
  for (const c of clauses(text)) {
    if (/\b(?:you (?:asked|said|mentioned|wanted|requested)|your request|can(?:'t|not) (?:confirm|guarantee|promise)|not (?:guaranteed|confirmed|verified))\b/i.test(c)) continue;
    for (const re of [new RegExp(`\\b(?:${A})s?[- ]free\\b`, "i"), new RegExp(`\\b(?:contains? no|does(?:n't| not) (?:contain|have|include)(?: any)?|do(?:n't| not) contain(?: any)?|free (?:of|from)|made without)\\s+(?:any\\s+)?(?:${A})s?\\b(?!\\s+(?:is |are )?(?:listed|label))`, "i"), new RegExp(`\\bno (?:${A})s?\\s*(?=[),]|and\\b|or\\b|$)(?![^)]*\\b(?:listed|label))`, "i"), /\b(?:completely |totally |perfectly |100% )?safe (?:for|to eat|with your|choice|option)\b|\ballergy[- ]safe\b|\bguaranteed\b/i]) {
      const m = re.exec(c); if (m) out.push(m[0].trim());
    }
  }
  return [...new Set(out)];
}

export interface OpenList { city: string; open_restaurants: { name: string; cuisine: string; open_hours: string }[] }
/** A question about open restaurants must be answered with names from the tool's list, not with cuisines. */
export function checkOpenList(text: string, list: OpenList | null): string[] {
  if (!list) return ["the user asked which restaurants are open; call search_restaurants with list_open true and answer from open_restaurants"];
  const all = list.open_restaurants, missing = all.filter((r) => !text.includes(r.name)), named = all.length - missing.length, out: string[] = [];
  const counts = [...text.matchAll(/\b(\d+)\s+(?:other\s+|open\s+)*(?:restaurants?|places?)\b/gi)].map((m) => Number(m[1])), right = counts.some((n) => n === all.length || n === all.length - 1);
  if (missing.length > 1 && (named < Math.min(5, all.length) || !right)) out.push(`name the open restaurants themselves, not cuisines: only ${named} of ${all.length} in open_restaurants were named. List them all`);
  if (counts.length && !right) out.push(`${all.length} restaurants are open, not ${counts[0]}`);
  if (!text.toLowerCase().includes(list.city.toLowerCase())) out.push(`say that the list is for ${list.city}`);
  return out;
}
export const openListText = (l: OpenList) => l.open_restaurants.length ? `${l.open_restaurants.length} restaurants are open now in ${l.city}:\n${l.open_restaurants.map((r) => `• ${r.name} (${r.cuisine}), open ${r.open_hours}`).join("\n")}` : `No restaurants are open right now in ${l.city}.`;

/** Returns the problems with a draft; empty means it can be shown. */
export function checkReply(text: string, ev: Evidence, vocab: Vocabulary, ctx: { userText: string; hasPreview: boolean; openList?: OpenList | null; cart?: string[] | null; cartRestaurant?: string | null; cartTotal?: number | null; maxTotal?: number | null }): string[] {
  const problems: string[] = [], seen = [...ev.restaurants, ...ev.dishes];
  const user = ctx.userText.toLowerCase();
  const all = clauses(text), plain = all.map((c) => {
    c = removeAll(c, seen); for (const b of vocab.dishBases) c = c.replace(new RegExp(`\\b${b}s?\\b`, "g"), "·"); // variants are checked separately, below
    // The user's own wording may be repeated only to say it was not found or to ask about it.
    for (const p of phrases(c)) if (user.includes(p.toLowerCase()) && (NEGATED.test(c) || /\b(?:called|named|mean|meant|find|looking for)\b/i.test(c))) c = c.replaceAll(p, "·");
    return c;
  });
  for (const [i, c] of plain.entries()) {
    for (const r of vocab.restaurants) if (c.toLowerCase().includes(r.toLowerCase())) problems.push(`"${r}" was not returned by any tool in this conversation`);
    for (const p of phrases(c)) {
      const w = p.split(/\s+/).map(norm);
      while (w.length && PLAIN.has(w[0])) w.shift(); // sentence openers such as "Try"
      if (w.length < 2 && !/\d/.test(p)) { if (!w.length || vocab.foodWords.has(w[0]) || p.split(/\s+/).length < 2) continue; }
      if (w.every((x) => vocab.foodWords.has(x) || PLAIN.has(x))) {
        // Food words joined into a dish that does not exist, such as "Paneer Masala Biryani".
        if (w.filter((x) => vocab.foodWords.has(x) && !CUISINE_WORDS.has(x)).length > 1 && !user.includes(p.toLowerCase())) problems.push(`"${p}" is not a dish from any tool result`);
        continue;
      }
      if (seen.some((s) => s.toLowerCase().startsWith(w.join(" ")))) continue;
      if (!vocab.restaurants.includes(p)) problems.push(`"${p}" is not a restaurant or dish from any tool result`);
    }
    // Offering a cuisine that is not verified as open now for this user.
    if (!NEGATED.test(c)) for (const k of CUISINES) {
      const re = k === "Healthy" ? /\bhealthy (?:bowls?|food|options?|restaurants?|places?)\b/i : new RegExp(`\\b${k.replace(/s$/, "")}s?\\b`, "i");
      if (!re.test(c) || ev.openCuisines?.has(k) || ctx.openList?.open_restaurants.some((r) => r.cuisine === k)) continue;
      if (ev.facts.cuisinesOpen?.has(k) && new RegExp(`\\b${k} (?:restaurants?|places?) (?:\\w+ )?(?:is|are)\\b.*\\bopen\\b`, "i").test(c)) continue; // true, and not an offer
      // "Chinese food is open, but every matching dish was excluded": allowed only when the search shows exactly that.
      if (/\bopen\b/i.test(c) && !/\b(?:try|how about|would you|recommend|suggest|offer)\b/i.test(c) && [all[i], all[i + 1] ?? ""].some(saysNothingSuits) && openButUnsuitable(k, ev.facts)) continue;
      if (user.includes(k.toLowerCase().replace(/s$/, "")) && !/\b(?:try|have|offer|options?|available|open)\b/i.test(c)) continue;
      if ([...ev.dishes].some((d) => d.toLowerCase().includes(k.toLowerCase()) && c.toLowerCase().includes(d.toLowerCase()))) continue;
      problems.push(ev.openCuisines ? `${k} is not available now in this city for this user` : `${k} was suggested without checking what is open; ask the question without naming cuisines, or search first`);
    }
    else if (!QUALIFIED.test(c)) for (const k of ev.openCuisines ?? []) if (new RegExp(`\\b(?:no|any)\\s+(?:open\\s+)?${k}\\s+(?:restaurants?|food|options?|places?)\\b`, "i").test(c)) problems.push(`the reply says ${k} is unavailable, but it is open now`);
  }
  problems.push(...reasonProblems(all, ev.facts, vocab.dishBases), ...exclusionProblems(all, ev.facts, CUISINES), ...closureProblems(all, ev.facts, CUISINES, vocab.restaurants), ...dishProblems(all, ev.facts, vocab.dishBases, ctx.userText, NEGATED, ctx.cart ?? null, { cartRestaurant: ctx.cartRestaurant, cartTotal: ctx.cartTotal, maxTotal: ctx.maxTotal }));
  if (!ctx.hasPreview && !ev.notFound && ctx.openList === undefined && ev.facts.searches.length) {
    if (ev.facts.searches.every((s) => s.found === 0) && ev.facts.searches.some((s) => s.excluded.ALLERGEN_BLOCKED || s.excluded.DIET_BLOCKED || Object.values(s.byAllergen).some((n) => n > 0)) && !clearlyRefuses(text))
      problems.push("explicitly state that the requested food cannot be ordered or is unavailable due to the dietary/allergen restriction, rather than only mentioning the allergen");
    if (ev.facts.searches.every((s) => s.found > 0) && ev.dishes.size > 0) {
      const lower = text.toLowerCase(), hasDish = [...ev.dishes].some((d) => lower.includes(baseName(d).toLowerCase())), hasRest = [...ev.restaurants].some((r) => text.includes(r));
      const newCuisine = CUISINES.some((k) => !user.includes(k.toLowerCase().replace(/s$/, "")) && (k === "Healthy" ? /\bhealthy (?:bowls?|food|options?|restaurants?|places?)\b/i : new RegExp(`\\b${k.replace(/s$/, "")}s?\\b`, "i")).test(text));
      if (!hasDish && !hasRest && (newCuisine || /\b(?:prefer|mood|kind of|type of|cuisine|style|feel like|want to eat|like to eat)\b/i.test(text)))
        problems.push("the search already returned matching dishes; recommend concrete dishes from the tool results (or add and preview the best match) instead of asking a vague question about cuisines");
    }
  }
  if (ctx.hasPreview && clauses(text).some((c) => /\b(?:nothing|no (?:dish\w*|option\w*|restaurant\w*|result\w*|match\w*|exact)|(?:couldn't|could not|didn't|did not) find)\b/i.test(c) && /\b(?:match\w*|within|under|minute\w*|meets?|fits?)\b/i.test(c)))
    problems.push("the reply says nothing matches, but the item in the summary meets every stated limit");
  if (ctx.openList !== undefined) problems.push(...checkOpenList(text, ctx.openList)); // undefined: the user did not ask
  for (const d of dietaryClaims(text)) problems.push(`"${d}" claims more than the data supports; say that the allergen is not listed in the available data`);
  return [...new Set(problems)];
}

export type OrderToolCall = LegacyOrderToolCall;

/**
 * Verifies order-lifecycle, confirmation, identity, ETA, cancellation, and refund claims
 * against authoritative turn-scoped backend evidence.
 */
export function orderProblems(
  text: string,
  evidenceOrTools: OrderTurnEvidence | OrderToolCall[],
  opts: CheckOrderClaimsOptions & { hasPreview?: boolean; preview?: any } = {},
): string[] {
  const evidence = Array.isArray(evidenceOrTools)
    ? evidenceFromToolCalls(evidenceOrTools, { hasPreview: opts.hasPreview, preview: opts.preview })
    : evidenceOrTools;
  return checkOrderClaims(text, evidence, opts);
}

/** Deterministic grounded fallback for order tracking/cancellation when LLM drafts fail grounding checks. */
export function orderFallbackReply(order: any, action: "track" | "cancel"): string {
  return formatSingleOrderReply(order, action);
}

/** Used when the model cannot produce a grounded reply. Built only from tool results. */
export function fallbackReply(last: any, ev: Evidence, hasPreview: boolean): string {
  if (hasPreview) return "Here is an option that meets the limits you gave me.";
  if (ev.notFound) return `I couldn't find a restaurant called "${ev.notFound}".${ev.similar.length ? ` Did you mean ${ev.similar.slice(0, 3).join(" or ")}? I won't add anything until you confirm.` : " Which restaurant did you mean?"}`;
  const list: any[] = last?.restaurants?.length ? last.restaurants : last?.verified_alternatives ?? [];
  if (!last) return "Could you tell me a little more about what you'd like, such as a dish, how spicy, or a budget?";
  if (!list.length) return "I couldn't find anything available right now that meets those limits. Would you like to change one of them?";
  const lines = list.slice(0, 3).map((r) => `• ${r.dishes[0].name} from ${r.name}: ₹${r.dishes[0].price}, about ${r.dishes[0].eta_minutes} minutes`).join("\n");
  return `${last.restaurants?.length ? "Here is what I found:" : `I couldn't find a match for that. ${last.no_match_reason ?? ""} These are available now and meet your other limits:`}\n${lines}\nWould you like one of these?`;
}
