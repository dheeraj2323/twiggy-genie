// Checks three kinds of statement against tool results: why something was excluded, what is closed, and exact dish variants and prices.
export interface DishFact { id: string; name: string; price: number; restaurant?: string; orderable: boolean }
/** `found`: restaurants with a suitable match. `selling`: open restaurants with any match, suitable or not. */
export interface SearchFact { subject: string; cuisine: string; restaurant: string; found: number; selling: number; avoid: string[]; byAllergen: Record<string, number>; excluded: Record<string, number>; reason?: string }
export interface CartItemFact { name: string; restaurant?: string; totals: Set<number> }
export interface Facts { dishes: DishFact[]; totals: Set<number>; cartItems: CartItemFact[]; restaurantOpen: Map<string, boolean>; cuisinesOpen: Set<string> | null; searches: SearchFact[]; menus: SearchFact[]; openByCuisine: Map<string, number> | null }

const VARIANT = "(?:Regular|Large|Combo|Special|Coastal|Small|Medium|Mini|Half|Full|Family|Jumbo|Single|Double)(?: (?:Pack|Portion|Plate|Size))?";
const RESTAURANT = "[A-Z][a-z]+ [A-Z][a-z]+ \\d+", tidy = (s: string) => s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());
const wordsOf = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map((w) => (w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w));
const within = (needle: string, hay: string) => { const h = wordsOf(hay), n = wordsOf(needle); return n.length > 0 && n.every((w) => h.includes(w)); };
export const baseName = (n: string) => n.replace(/ \(.*/, "");

/** An open restaurant's menu shows why its own dishes were blocked, just as a search does. */
function menuFact(r: any): SearchFact {
  const byAllergen: Record<string, number> = {}, excluded: Record<string, number> = {};
  for (const d of r.dishes) { for (const code of new Set<string>((d.blocked_reasons ?? []).map((b: any) => b.code))) excluded[code] = (excluded[code] ?? 0) + 1; for (const a of d.allergens ?? []) if (d.blocked_reasons?.some((b: any) => b.code === "ALLERGEN_BLOCKED" && b.message === `${d.name} contains ${a.replaceAll("_", " ")}`)) byAllergen[a] = (byAllergen[a] ?? 0) + 1; }
  return { subject: "", cuisine: "", restaurant: r.restaurant.name, found: r.dishes.some((d: any) => d.orderable) ? 1 : 0, selling: r.dishes.length ? 1 : 0, avoid: Object.keys(byAllergen), byAllergen, excluded };
}

/** Reads dishes, prices, opening status and exclusion counts out of tool results. */
export function collectFacts(results: unknown[]): Facts {
  const f: Facts = { dishes: [], totals: new Set(), cartItems: [], restaurantOpen: new Map(), cuisinesOpen: null, searches: [], menus: [], openByCuisine: null };
  const dish = (d: any, restaurant?: string) => f.dishes.push({ id: d.dish_id, name: d.name, price: d.price ?? d.unit_price, restaurant, orderable: d.orderable !== false });
  for (const r of results as any[]) {
    if (!r || typeof r !== "object") continue;
    for (const x of [...(r.restaurants ?? []), ...(r.verified_alternatives ?? [])]) { f.restaurantOpen.set(x.name, true); for (const d of x.dishes ?? []) dish(d, x.name); }
    for (const x of r.open_restaurants ?? []) f.restaurantOpen.set(x.name, true);
    if (r.asked_restaurant) f.restaurantOpen.set(r.asked_restaurant.name, r.asked_restaurant.open_now);
    if (r.restaurant && Array.isArray(r.dishes)) { f.restaurantOpen.set(r.restaurant.name, r.restaurant.accepting_orders); for (const d of r.dishes) dish(d, r.restaurant.name); if (r.restaurant.accepting_orders) f.menus.push(menuFact(r)); }
    if (Array.isArray(r.items)) {
      f.cartItems = r.restaurant ? r.items.map((d: any) => {
        dish(d, r.restaurant.name);
        const t = new Set<number>();
        if (typeof d.line_total === "number") { f.totals.add(d.line_total); t.add(d.line_total); }
        if (typeof r.total === "number") t.add(r.total);
        return { name: d.name, restaurant: r.restaurant.name, totals: t };
      }) : [];
    }
    if (typeof r.total === "number") f.totals.add(r.total);
    if (Array.isArray(r.cuisines_with_open_restaurants)) f.cuisinesOpen = new Set(r.cuisines_with_open_restaurants);
    if (r.open_restaurants && !r.open_restaurants_cuisine) { f.openByCuisine = new Map(); for (const x of r.open_restaurants) f.openByCuisine.set(x.cuisine, (f.openByCuisine.get(x.cuisine) ?? 0) + 1); }
    if (r.searched_for) f.searches.push({ subject: r.searched_for.dish ?? r.searched_for.query ?? "", cuisine: r.searched_for.cuisine ?? "", restaurant: r.searched_for.restaurant ?? "", found: r.total_restaurants ?? 0, selling: r.open_restaurants_matched ?? 0, avoid: r.limits_applied?.avoid_allergens ?? [], byAllergen: r.excluded_by_allergen ?? {}, excluded: r.excluded_matches ?? {}, reason: r.no_match_reason });
  }
  return f;
}

// ---- Why something was excluded ----
const ALLERGEN_NOUN = "(?:soya?|eggs?|dairy|milk|lactose|gluten|wheat|peanuts?|tree nuts?|nuts?|shellfish|fish|allergens?)";
const ALLERGEN_LISTED = new RegExp(`\\bno (?:${ALLERGEN_NOUN}(?:\\s*(?:,|or|and)\\s*${ALLERGEN_NOUN})*) (?:is|are) listed\\b`, "i");
const ALLERGEN_WORDS: [RegExp, string[]][] = [[/\bsoya?\b/i, ["soy"]], [/\beggs?\b/i, ["egg"]], [/\b(?:dairy|milk|lactose)\b/i, ["dairy"]], [/\b(?:gluten|wheat)\b/i, ["gluten"]], [/\bpeanuts?\b/i, ["peanut"]], [/\btree nuts?\b/i, ["tree_nut"]], [/(?<!tree )\bnuts?\b/i, ["tree_nut", "peanut"]], [/\bshellfish\b/i, ["shellfish"]]];
const REFUSED = /\b(?:no|not|none|nothing|cannot|\w+n't|unable|unavailable|unfortunately|excluded|blocked|ruled out|filtered out|left out|removed|unsuitable)\b/i;
const REASON = /\b(?:because|due to|owing to|since|given|by your|of your|for your|with your|fits?|match(?:es)?|suits?|meets?|contain(?:s|ing)?)\b/i;
const ALL = /\b(?:all|every|each)\b/i;
/** The searches a claim is about: a claim is never judged by an unrelated search in the same turn. */
function searchesAbout(c: string, before: string | undefined, f: Facts): SearchFact[] {
  const named = [...f.menus, ...f.searches].filter((s) => s.restaurant && (c.includes(s.restaurant) || before?.includes(s.restaurant)));
  const bySubject = f.searches.filter((s) => s.subject && within(s.subject, c)), byCuisine = f.searches.filter((s) => s.cuisine && !s.subject && within(s.cuisine, c)), specific = f.searches.filter((s) => s.subject || s.cuisine || s.restaurant);
  return [named, bySubject, byCuisine, specific, f.searches].find((x) => x.length) ?? [];
}
export function reasonProblems(clauses: string[], f: Facts, dishBases: string[]): string[] {
  const out: string[] = [];
  for (const [i, c] of clauses.entries()) {
    if (/\blisted in the (?:available )?data\b/i.test(c) || ALLERGEN_LISTED.test(c) || /\b(?:nothing|none|no \w+|not|\w+n't)\b.{0,25}\b(?:excluded|blocked|ruled out)\b|\bnot (?:because|due)\b/i.test(c)) continue;
    let rest = c; for (const b of dishBases) rest = rest.replace(new RegExp(`\\b${b}s?\\b`, "gi"), "·"); // "egg" in "egg fried rice" is not a reason
    const named = ALLERGEN_WORDS.filter(([re]) => re.test(rest)), generic = /\b(?:allerg\w+|dietary|diet|profile)\b/i.test(rest);
    const claims = (REFUSED.test(c) && REASON.test(rest) && (named.length > 0 || generic)) || (named.length > 0 && /\bcontains?\b/i.test(rest) && /\b(?:your|you(?:'re| are)|allerg\w+|profile)\b/i.test(rest));
    if (!claims) continue;
    const about = searchesAbout(c, clauses[i - 1], f);
    if (!about.length) { out.push("the reply explains an exclusion that no search showed"); continue; }
    const truth = about.map((s) => s.reason).filter(Boolean).at(-1);
    const why = truth ? ` What the search showed: ${truth}` : "";
    for (const [re, keys] of named) if (!about.some((s) => keys.some((k) => (s.byAllergen[k] ?? 0) > 0))) out.push(`no matching dish was excluded for ${re.exec(rest)![0].toLowerCase()}, so do not give that as the reason.${why}`);
    if (!named.length && !about.some((s) => Object.values(s.byAllergen).some((n) => n > 0) || (!/allerg/i.test(rest) && s.excluded.DIET_BLOCKED))) out.push(`no matching dish was excluded for the user's allergens or diet, so do not give that as the reason.${why}`);
    if (named.length && ALL.test(c) && about.every((s) => ["OVER_MAX_PRICE", "SPICE_MISMATCH", "TOO_SLOW", "DISH_UNAVAILABLE"].some((k) => s.excluded[k]))) out.push(`not every matching dish was excluded for an allergen.${why}`);
  }
  return out;
}

// ---- "Open, but nothing suitable" ----
const LEFT_OUT = "excluded|blocked|ruled out|filtered out|left out|unsuitable|not suitable|(?:does|do|is|are)(?:n't| not) (?:\\w+ )?(?:fit|suit|match|meet|suitable)\\w*|(?:can't|cannot|can not) be (?:ordered|offered|added|served)";
const EVERY = "\\b(?:all|every|each|everything)\\b(?!\\s+(?:other|others|else)\\b)";
/** "Every matching dish was excluded", "all of its dishes contain soy", "none of them fit your diet". */
export function saysNothingSuits(c: string): boolean {
  if (/\bnot (?:all|every|each|everything)\b/i.test(c)) return false;
  return new RegExp(`${EVERY}.*\\b(?:${LEFT_OUT}|contain\\w*)\\b`, "i").test(c) || /\b(?:none|no|nothing|n't any|not any)\b.*\b(?:fits?|suits?|match(?:es)?|meets?|suitable)\b/i.test(c);
}
/** True only if a search for this cuisine found open restaurants selling it and not one suitable dish. */
export function openButUnsuitable(k: string, f: Facts): boolean {
  const about = f.searches.filter((s) => within(k, s.cuisine) || within(k, s.subject));
  return !!f.cuisinesOpen?.has(k) && about.length > 0 && about.every((s) => s.found === 0) && about.some((s) => s.selling > 0);
}
const COUNT: Record<string, number> = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 }, NUM = `(?<![₹\\d.,])\\b(\\d+|${Object.keys(COUNT).join("|")})`, num = (s: string) => COUNT[s.toLowerCase()] ?? Number(s);
/** Checks "everything was excluded" and any number given for open restaurants or excluded dishes. */
export function exclusionProblems(clauses: string[], f: Facts, cuisines: string[]): string[] {
  const out: string[] = [];
  for (const [i, c] of clauses.entries()) {
    const about = searchesAbout(c, clauses[i - 1], f), plain = c.replace(new RegExp(RESTAURANT, "g"), "·");
    const blamed = ALLERGEN_WORDS.flatMap(([re, keys]) => (re.test(c) ? keys : [])), all = !/\bnot (?:all|every|each|everything)\b/i.test(c) && (new RegExp(`${EVERY}.*\\b(?:${LEFT_OUT})\\b`, "i").test(c) || (new RegExp(`${EVERY}.*\\bcontain`, "i").test(c) && about.some((s) => blamed.some((a) => s.avoid.includes(a)))));
    if (all && about.length && about.every((s) => s.found > 0)) out.push("not every matching dish was excluded: the search returned some that suit this user");
    if (all && about.length && about.every((s) => s.found === 0 && s.selling === 0)) out.push(`no matching dish was excluded, because no open restaurant sells one.${about.at(-1)!.reason ? ` What the search showed: ${about.at(-1)!.reason}` : ""}`);
    for (const k of cuisines) {
      const m = new RegExp(`${NUM}\\s+(?:other\\s+|open\\s+)*${k}\\s+(?:restaurants?|places?)\\b`, "i").exec(plain); if (!m || !/\bopen\b/i.test(c)) continue;
      const s = f.searches.filter((x) => within(k, x.cuisine) && !x.subject).at(-1), real = f.openByCuisine ? f.openByCuisine.get(k) ?? 0 : s?.selling, n = num(m[1]);
      if (real === undefined) out.push(`the reply says how many ${k} restaurants are open without checking`); else if (n > real || (n < real && s?.found === 0)) out.push(`${real} ${k} restaurants are open, not ${n}`);
    }
    const d = new RegExp(`${NUM}\\s+(?:(?!₹)[\\w-]+\\s+){0,4}contains?\\b`, "i").exec(plain);
    if (d && blamed.length && about.length && about.some((s) => blamed.some((a) => s.avoid.includes(a))) && !about.some((s) => blamed.some((a) => s.byAllergen[a] === num(d[1])))) out.push(`the search did not count ${d[1]} matching dishes with that allergen`);
  }
  return out;
}

// ---- What is closed ----
const NOUN = "(?:\\s+(?:restaurants?|places?|cuisine|food|options?|outlets?|kitchens?|dishes))?", GAP = "(?:(?!not\\b)\\w+\\s+){0,3}";
/** Words that turn "no Chinese restaurants open" into the true "none open that fit your diet". */
export const QUALIFIED = /\b(?:fit\w*|match\w*|suit\w*|meets?|meeting|allerg\w*|diet\w*|profile|without|under|below|within|minutes?)\b/i;
export function saysClosed(clause: string, name: string): boolean {
  const n = name.replace(/s$/, "s?"), has = (re: string) => new RegExp(re, "i").test(clause);
  if (has(`\\b${n}${NOUN}\\s+(?:is|are|was|were)(?:n't|\\s+not)\\s+${GAP}open\\b`) || has(`\\b${n}${NOUN}\\s+(?:is|are|has|have|appears?|seems?)\\s+${GAP}(?:closed|shut)\\b`)) return true;
  return !QUALIFIED.test(clause) && /\b(?:no|not|none|\w+n't|cannot)\b/i.test(clause) && has(`\\b(?:no|any)\\s+(?:open\\s+${n}${NOUN}|(?:\\w+\\s+)?${n}${NOUN}\\s+(?:that\\s+|which\\s+)?(?:(?:is|are)\\s+)?${GAP}open)\\b`);
}
export function closureProblems(clauses: string[], f: Facts, cuisines: string[], restaurants: string[]): string[] {
  const out: string[] = [], reason = f.searches.map((s) => s.reason).filter(Boolean).at(-1);
  for (const c of clauses) {
    for (const k of cuisines) if (saysClosed(c, k) && (!f.cuisinesOpen || f.cuisinesOpen.has(k))) out.push(f.cuisinesOpen ? `${k} restaurants are open now, so do not say they are closed. ${reason ? `What the search showed: ${reason}` : "Say that none of their dishes suit this user."}` : `the reply says ${k} is closed without checking`);
    for (const r of restaurants) {
      if (!c.includes(r)) continue; const open = f.restaurantOpen.get(r);
      if (saysClosed(c, r) && open !== false) out.push(open ? `${r} is open now, so do not say it is closed` : `the reply says ${r} is closed without checking`);
      if (open === false && new RegExp(`\\b${r}\\s+is\\s+${GAP}open\\b`, "i").test(c)) out.push(`${r} is closed right now`);
    }
  }
  return out;
}

// ---- Exact dish names, variants and prices ----
export interface Mention { base: string; name: string; specific: boolean; restaurants: string[]; price?: number; index: number }
export function dishMentions(clause: string, bases: string[]): Mention[] {
  const out: Mention[] = [], ordered = [...bases].sort((a, b) => b.length - a.length);
  const re = new RegExp(`(?:\\b(${VARIANT})\\s+)?\\b(${ordered.join("|")})(s)?\\b((?:\\s*\\(${VARIANT}\\))*)(?:\\s+(Regular|Large|Combo|Special|Coastal|Small|Medium|Mini)\\b)?`, "gi");
  for (const m of clause.matchAll(re)) {
    const base = ordered.find((b) => b.toLowerCase() === m[2].toLowerCase())!, inBrackets = [...(m[4] ?? "").matchAll(/\(([^)]*)\)/g)].map((x) => tidy(x[1])), sizes = [...inBrackets, ...[m[1], m[5]].filter(Boolean).map((x) => tidy(x!))];
    let tail = clause.slice(m.index + m[0].length), price: number | undefined, restaurants: string[] = [];
    for (let i = 0; i < 2; i++) {
      const p = /^\s*(?:[(:,–-]\s*|(?:for|at|is|costs?|priced at)\s+)?\(?\s*(?:₹|Rs\.?\s?)\s?(\d[\d,]*)[^)\w]*\)?/i.exec(tail), r = new RegExp(`^,?\\s*(?:from|at)\\s+(${RESTAURANT}(?:(?:,\\s*(?:or |and )?|\\s+or\\s+|\\s+and\\s+)${RESTAURANT})*)`).exec(tail);
      if (p && price === undefined) { price = Number(p[1].replaceAll(",", "")); tail = tail.slice(p[0].length); } else if (r) { restaurants = r[1].match(new RegExp(RESTAURANT, "g"))!; tail = tail.slice(r[0].length); }
    }
    const before = new RegExp(`(${RESTAURANT})(?:'s|,?\\s*\\(?(?:(?:which|that|who|where they|they|it)\\s+)?(?:(?:also|currently|only|even)\\s+)*(?:has|have|offers?|serves?|sells?|does|do)(?:\\s+[\\w-]+){0,3}?(?:\\s+(?:such as|like|including))?|,?\\s*\\(?(?:such as|like|with|e\\.g\\.,?))\\s+(?:the |their |a |an )?$`).exec(clause.slice(0, m.index)); // "Dragon Express 9 (such as Jeera Rice ..."
    if (!restaurants.length && before) restaurants = [before[1]];
    out.push({ base, name: [base, ...sizes.map((s) => `(${s})`)].join(" "), specific: m[2] === base || sizes.length > 0 || price !== undefined || restaurants.length > 0, restaurants, price, index: m.index });
  }
  return out;
}
/** True only if the reply explicitly states unavailability, exclusion or refusal, not merely that a dish contains an allergen. */
export function clearlyRefuses(text: string): boolean {
  const N = "(?:not|never|\\w+n't|cannot)", EXCL = /\b(?:excluded|blocked|ruled out|filtered out|left out|removed|unavailable|off[- ]limits|out of stock|unsafe|prohibited|forbidden)\b/i;
  const parts = (text.replace(/[*_`]/g, "").replace(/’/g, "'").match(/[^.!?\n;]+[.!?\n;]?/g) ?? []).flatMap((s) => {
    const p = s.split(/,\s*|\s+(?:but|however|so)\s+/i); return s.endsWith("?") ? p.slice(0, -1) : p;
  });
  return parts.some((c) => {
    if (/\b(?:if|might|may|could be|would be|whether)\b|\byou (?:can't|cannot|can not|don't|do not)\b|\b(?:problems?|issues?|worr\w+|concerns?|trouble)\b/i.test(c) || ALLERGEN_LISTED.test(c) || /\blisted in the (?:available )?data\b/i.test(c)) return false;
    if (/\b(?:doesn't|does not|don't|didn't|not|n't) mean\b|\bnot true\b|\b(?:nothing|never) (?:says?|said|means?)\b|\b(?:doesn't|does not|don't|do not|never|won't|will not) (?:prevents?|stops?|keeps?|rules?)\b|\buntil you (?:say|confirm|reply|agree)\b/i.test(c)) return false;
    if (/(?<!\bno )\b(?:some|a few|certain|several|other|many)\s+(?:\w+\s+){0,2}(?:dish(?:es)?|items?|options?|meals?|foods?|things?)\b.*\b(?:not|\w+n't|cannot)\b/i.test(c)) return false;
    if (saysNothingSuits(c)) return true;
    if (EXCL.test(c)) return !new RegExp(`\\b(?:${N}|no longer|nothing|none)\\b(?:\\s+\\w+){0,6}\\s+${EXCL.source}`, "i").test(c) && !/\b(?:some|a few|certain|several|other)\b/i.test(c);
    return [
      new RegExp(`\\b${N}\\s+(?:\\w+\\s+){0,2}(?:available|open|suitable|safe|possible|an option|allowed|on the menu|on offer|served|sold|orderable|permitted)\\b`, "i"),
      /\b(?:can't|cannot|can not|couldn't|could not|won't|will not|unable to|not able to|didn't|did not|don't|do not|doesn't|does not)\s+(?:\w+\s+){0,2}(?:offer|order|add|serve|sell|recommend|include|suggest|find|see|show|get|place|exist|fit|match|meet|suit|have)\b/i,
      /\b(?:can't|cannot|can not|couldn't|could not|won't|will not|must not|mustn't|should not|shouldn't|unable to)\s+(?:\w+\s+)?be\s+(?:\w+\s+)?(?:ordered|added|offered|served|sold|bought|included|recommended|suggested)\b/i,
      /\b(?:prevents?|stops?|keeps?)\s+(?:me|us|it|this|that|you)\s+from\s+(?:being\s+)?(?:order|add|offer|serv)(?:ing|ed)\b|\brules?\s+(?:it|this|that|them)\s+out\b/i,
      new RegExp(`\\b(?:no|none|nothing)\\b(?!\\s+${ALLERGEN_NOUN}\\s+(?:is|are|was|were|in|listed|found)\\b)[^,]{0,70}\\b(?:available|open|found|match\\w*|fits?|meets?|called|named|restaurants?|dish(?:es)?|options?)\\b`, "i"),
    ].some((re) => re.test(c));
  });
}

export function dishProblems(clauses: string[], f: Facts, bases: string[], userText: string, negated: RegExp, cart: string[] | null, budget?: { cartRestaurant?: string | null; cartTotal?: number | null; maxTotal?: number | null }): string[] {
  const out: string[] = [], mentioned: string[] = [];
  const BACKREF = /\b(?:from|at) (?:one of |any of )?(?:them|these|those|either|both|there|here)\b|\b(?:as well|too|there)\b|\b(?:they|it|either|both) (?:also )?(?:have|has|offer|offers|serve|serves|sell|sells)\b/i;
  const ADDITIVE = /\b(?:add|include)\b.*\b(?:as well|too|also|along with|on top|anything else|something else|anything more|something more|another|extra|more|to (?:your |the )?(?:order|cart))\b|\b(?:also|even) (?:add|include)\b/i;
  const activeRest = budget?.cartRestaurant ?? f.cartItems[0]?.restaurant ?? null;
  for (const c of clauses) {
    const restHere = c.match(new RegExp(RESTAURANT, "g")) ?? [];
    for (const r of restHere) if (!mentioned.includes(r)) mentioned.push(r);
    const found = dishMentions(c, bases);
    const verb = /\b(?:added|adding|picked|chosen|selected)\b/i.exec(c), first = verb && found.find((m) => m.index > verb.index && m.specific);
    if (cart?.length && first && !cart.includes(first.name)) out.push(`the cart holds ${cart.join(", ")}, not ${first.name}`);
    const isAdditive = ADDITIVE.test(c) && !/\b(?:instead|swap|switch|replace|alternative)\b/i.test(c);
    const wantsMore = /\b(?:another|more|extra|second)\b/i.test(c);
    for (const m of found) {
      if (!m.specific || (within(m.base, userText) && negated.test(c)) || /\byou (?:asked|said|mentioned|wanted|requested)\b/i.test(c)) continue;
      const same = f.dishes.filter((d) => d.name === m.name);
      if (!same.length) { const real = [...new Set(f.dishes.filter((d) => baseName(d.name) === m.base && d.orderable).map((d) => d.name))]; out.push(`no tool returned a dish called "${m.name}".${real.length ? ` Exact names returned: ${real.join(", ")}` : ""}`); continue; }
      if (same.every((d) => !d.orderable)) { out.push(`${m.name} cannot be ordered by this user`); continue; }
      const bad = m.restaurants.filter((r) => !same.some((d) => d.restaurant === r && d.orderable)); for (const r of bad) { const real = [...new Set(f.dishes.filter((d) => d.restaurant === r && baseName(d.name) === m.base && d.orderable).map((d) => d.name))]; out.push(`no tool returned "${m.name}" at ${r}.${real.length ? ` It has: ${real.join(", ")}` : ""}`); }
      if (!m.restaurants.length && mentioned.length && BACKREF.test(c) && !mentioned.some((r) => same.some((d) => d.restaurant === r && d.orderable))) {
        const real = [...new Set(f.dishes.filter((d) => mentioned.includes(d.restaurant!) && baseName(d.name) === m.base && d.orderable).map((d) => d.name))];
        out.push(`no tool returned "${m.name}" at ${mentioned.join(" or ")}.${real.length ? ` Available exact names there: ${real.join(", ")}` : ""}`);
      }
      const scope = m.restaurants.length ? m.restaurants : mentioned.length && BACKREF.test(c) ? mentioned : [];
      const priced = same.filter((d) => !scope.length || scope.includes(d.restaurant!));
      const inCartTotal = m.price !== undefined && (!cart || cart.includes(m.name)) && f.cartItems.some((ci) => ci.name === m.name && (!scope.length || (ci.restaurant && scope.includes(ci.restaurant))) && ci.totals.has(m.price!));
      if (!bad.length && m.price !== undefined && !priced.some((d) => d.price === m.price) && !inCartTotal) out.push(`${m.name} costs ₹${[...new Set(priced.map((d) => d.price))].join(" or ₹")}, not ₹${m.price}`);
      if (isAdditive && (!cart?.includes(m.name) || wantsMore)) {
        if (activeRest) {
          for (const r of m.restaurants) if (r !== activeRest) out.push(`cannot add ${m.name} from ${r} to a cart from ${activeRest} (a cart can only hold items from one restaurant); offer it as an alternative instead`);
          if (!m.restaurants.length && !same.some((d) => d.restaurant === activeRest && d.orderable)) out.push(`cannot add ${m.name} to a cart from ${activeRest} because ${activeRest} does not sell it (a cart can only hold items from one restaurant); offer it as an alternative instead`);
        }
        if (budget?.maxTotal && budget.cartTotal != null && priced.length) {
          const cheapest = Math.min(...priced.filter((d) => d.orderable).map((d) => d.price));
          if (Number.isFinite(cheapest) && budget.cartTotal + cheapest > budget.maxTotal)
            out.push(`adding ${m.name} (₹${cheapest}) to the cart (₹${budget.cartTotal}) would total ₹${budget.cartTotal + cheapest}, over the ₹${budget.maxTotal} limit (only ₹${Math.max(0, budget.maxTotal - budget.cartTotal)} remaining); offer it as an alternative instead, or suggest nothing extra`);
        }
      }
    }
    if (isAdditive && activeRest) {
      for (const r of restHere) if (r !== activeRest && !found.some((m) => m.restaurants.includes(r))) out.push(`cannot add items from ${r} to a cart from ${activeRest} (a cart can only hold items from one restaurant); offer ${r} as an alternative instead`);
    }
  }
  return out;
}

/** Compares the summary with the stored catalogue by dish ID before the user sees it. */
export function summaryProblems(preview: { restaurant: { restaurant_id: string }; total: number; items: { dish_id: string; name: string; quantity: number; unit_price: number; line_total: number }[] }, catalogue: { id: string; name: string; price: number; restaurant_id: string }[], shown: DishFact[]): string[] {
  const out: string[] = [];
  for (const i of preview.items) {
    const d = catalogue.find((x) => x.id === i.dish_id), seen = shown.filter((x) => x.id === i.dish_id);
    if (!d || d.name !== i.name || d.price !== i.unit_price || d.restaurant_id !== preview.restaurant.restaurant_id || i.line_total !== i.unit_price * i.quantity) out.push(`${i.name} no longer matches the menu`);
    else if (seen.length && !seen.some((x) => x.name === d.name && x.price === d.price)) out.push(`${i.name} has changed since it was suggested`);
  }
  if (preview.total !== preview.items.reduce((s, i) => s + i.line_total, 0)) out.push("the total does not add up");
  return out;
}
