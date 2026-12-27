// Deterministic reading of the few user statements that affect safety, money or placing an order.
// The model never decides these on its own.
import { LABELLED_ALLERGENS, normalizeAllergens, normalizeDietRestrictions, type Diet } from "../domain/rules.ts";

// Closed, whole-message explicit confirmation vocabulary (no permissive filler bag-of-words).
// Standalone informal affirmatives ("ok", "okay", "sure", "yeah", "yep", "yup", "proceed",
// "confirmed", "acknowledge", "acknowledged", "absolutely", "definitely", "haan", "han", "haa")
// are accepted ONLY when they constitute the entire normalized message (or an explicitly listed
// unambiguous phrase below). Questions, info requests, modifications, and multi-statement inputs
// fail closed.
const EXPLICIT_CONFIRMATIONS = new Set([
  // Standalone explicit & informal affirmatives
  "yes",
  "yeah",
  "yep",
  "yup",
  "ok",
  "okay",
  "sure",
  "confirm",
  "confirmed",
  "proceed",
  "haan",
  "han",
  "haa",
  "absolutely",
  "definitely",
  "acknowledge",
  "acknowledged",
  // Polite / Hindi explicit affirmations
  "yes please",
  "yeah please",
  "yep please",
  "yup please",
  "ok please",
  "okay please",
  "sure please",
  "haan ji",
  "han ji",
  "haa ji",
  // Explicit action phrases
  "go ahead",
  "go ahead please",
  "place it",
  "place it please",
  "place order",
  "place order please",
  "place the order",
  "place the order please",
  "place my order",
  "place my order please",
  "order it",
  "order it please",
  "do it",
  "confirm it",
  "confirm order",
  "confirm the order",
  "confirm my order",
  "i confirm",
  "i confirm the order",
  "i acknowledge",
  "proceed please",
  "proceed with the order",
  // Affirmative interjection + explicit action phrase
  "yes go ahead",
  "yes go ahead please",
  "yes place it",
  "yes place it please",
  "yes place order",
  "yes place order please",
  "yes place the order",
  "yes place the order please",
  "yes place my order",
  "yes place my order please",
  "yes order it",
  "yes order it please",
  "yes do it",
  "yes confirm",
  "yes confirmed",
  "yes confirm it",
  "yes confirm the order",
  "yes confirm my order",
  "yes i confirm",
  "yes proceed",
  "yes acknowledge",
  "yes acknowledged",
  "yes i acknowledge",
  "yeah go ahead",
  "yeah place it",
  "yeah place the order",
  "yeah place my order",
  "ok go ahead",
  "ok go ahead please",
  "ok place it",
  "ok place order",
  "ok place the order",
  "ok place my order",
  "ok order it",
  "ok confirm",
  "ok proceed",
  "okay go ahead",
  "okay go ahead please",
  "okay place it",
  "okay place order",
  "okay place the order",
  "okay place my order",
  "okay order it",
  "okay confirm",
  "okay proceed",
  "sure go ahead",
  "sure place it",
  "sure place the order",
  "sure place my order",
]);

const LEADING_AFFIRMATIVES = new Set(["yes", "yeah", "yep", "yup", "ok", "okay", "sure", "haan", "han", "haa"]);
const MAX_CONFIRMATION_LENGTH = 64;

/**
 * True ONLY for an unmistakable, complete affirmative confirmation message.
 * Rejects questions (with or without '?'), information requests, modifications,
 * negatives, conditionals, multi-statement inputs, and unrecognized wording.
 */
export function isClearYes(text: string): boolean {
  if (typeof text !== "string") return false;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > MAX_CONFIRMATION_LENGTH) return false;
  // Fail closed on any question mark (ASCII or Unicode), newline, digit, currency, or multi-clause separator
  if (/[\r\n?？¿؟;:/\\()[\]{}₹$%—–0-9]/.test(trimmed)) return false;
  // Reject leading punctuation or ellipsis
  if (/^[^\p{L}]/u.test(trimmed) || /\.\./.test(trimmed)) return false;
  // Allow at most one ordinary terminal '.' or '!'
  const body = trimmed.replace(/[.!]$/, "");
  // Allow only letters separated by spaces or a single internal comma
  if (!/^[\p{L}]+(?:(?:,\s*|\s+)[\p{L}]+)*$/u.test(body)) return false;

  const commaParts = body.split(",");
  if (commaParts.length > 2) return false;
  if (commaParts.length === 2) {
    const left = commaParts[0].trim().toLowerCase().replace(/\s+/g, " ");
    const right = commaParts[1].trim().toLowerCase().replace(/\s+/g, " ");
    if (!LEADING_AFFIRMATIVES.has(left) || !right) return false;
    return EXPLICIT_CONFIRMATIONS.has(`${left} ${right}`);
  }

  const normalized = body.toLowerCase().replace(/\s+/g, " ");
  return EXPLICIT_CONFIRMATIONS.has(normalized);
}

/** A stated cap on the whole order: number = new cap, null = user removed it, undefined = nothing said. */
export function parseCap(text: string): number | null | undefined {
  const t = text.toLowerCase();
  if (/\b(no|ignore|remove|forget|drop)\b[^.,;]{0,15}\b(limit|budget|cap)\b/.test(t)) return null;
  const re = /(?:\b(?:under|below|within|less than|max(?:imum)?(?: of)?|at most|up ?to|(?:not|no) more than|budget(?: is| of)?)|<)\s*(?:₹|rs\.?|inr|rupees)?\s*(\d[\d,]*)(?![\d,])(\s*k\b)?(?!\s*(?:-\s*)?(?:min|hour|hr|km|kilomet|people|person|guest|%|item|dish|cal|kcal|star))(\s*(?:₹|rs\.?|inr|rupees|bucks)?\s*(?:each|per|a (?:dish|piece|plate|person|head)|apiece))?/g;
  let cap: number | undefined;
  for (const m of t.matchAll(re)) {
    if (m[3]) continue; // a per-dish price, not a cap on the order
    const n = Number(m[1].replaceAll(",", "")) * (m[2] ? 1000 : 1);
    if (n >= 20 && n <= 1_000_000) cap = n;
  }
  return cap;
}

/** A stated delivery-time limit in minutes: number = new limit, null = user removed it, undefined = nothing said. */
export function parseEta(text: string): number | null | undefined {
  const t = text.toLowerCase();
  if (/\bno (?:rush|hurry)\b|\btime (?:doesn't|does not|isn't|is not) (?:matter|an issue)\b|\bignore the time\b|\bany time is (?:fine|ok)/.test(t)) return null;
  const word: Record<string, number> = { "half an": 0.5, a: 1, an: 1, one: 1, two: 2 }, n = "(\\d{1,3}|half an|an?|one|two)", unit = "\\s*-?\\s*(min(?:ute)?s?|hours?|hrs?)\\b";
  const res = [new RegExp(`(?:\\b(?:in|within|under|below|less than|max(?:imum)?(?: of)?|at most|up ?to|(?:no|not) more than)|<)\\s*(?:the next\\s+)?(?:about\\s+)?${n}${unit}(?!\\s*ago)`, "g"), new RegExp(`\\b${n}${unit}\\s+(?:is|are|would be)\\s+(?:fine|ok|okay|good)\\b`, "g")];
  let eta: number | undefined;
  for (const re of res) for (const m of t.matchAll(re)) { const v = (word[m[1]] ?? Number(m[1])) * (m[2].startsWith("h") ? 60 : 1); if (v >= 5) eta = v; }
  return eta;
}

const NAMES = "tree[ -]?nuts?|peanuts?|groundnuts?|nuts?|dairy|milk|lactose|gluten|wheat|soya?|soybeans?|eggs?|shellfish|fish|sesame|mustard|cashews?|almonds?|walnuts?|pistachios?";
const SHELLFISH_ALIASES = "prawns?|shrimps?|crabs?|crustaceans?|seafood";
const ALLERGY_ONLY = `|${SHELLFISH_ALIASES}|cheese|paneer|mushrooms?|celery|lupin|coconut`;
const EXCLUSION_NAMES = `${NAMES}|${SHELLFISH_ALIASES}`;
const ALL_ALLERGY_NAMES = `${NAMES}${ALLERGY_ONLY}`;
const ALL_ALLERGY_EXACT = new RegExp(`^(?:${ALL_ALLERGY_NAMES})$`);
const COORD_SEP = "(?:\\s*,\\s*(?:(?:and|or)\\s+)?(?:(?:also|to)\\s+)?|\\s+(?:and|or)\\s+(?:(?:also|to)\\s+)?|\\s*&\\s*)";
const INFO_QUESTION_START = /^\s*(?:is\s+(?:this|it|that|the|there)\b|are\s+(?:these|they|those|there)\b|does\s+(?:this|it|that|the)\b|do\s+(?:they|you|these)\b|which\s+\w+\s+(?:contain|have|use)\b|what\s+\w+\s+(?:contain|have|use)\b|(?:can|could)\s+you\s+tell\s+me\s+(?:if|whether)\b)/;

const PRE_FILLER_WORDS = new Set([
  "i", "i'm", "im", "have", "got", "had", "suffer", "from", "with", "about", "a", "an", "the", "my",
  "our", "any", "all", "some", "several", "many", "multiple", "few", "certain", "another", "other", "more",
  "severe", "serious", "mild", "bad", "strong", "life", "threatening", "known", "major", "real",
  "food", "foods", "dietary", "product", "products", "item", "items", "also", "really", "very", "too",
  "wait", "actually", "sorry", "forgot", "mention", "that", "hey", "please", "hi", "hello", "yes", "yeah", "ok", "okay",
]);

const ITEM_EDGE_STRIP = /^(?:a|an|the|any|all|some|my|to|also|of|for|about|in|certain|very|really|extremely|quite|severe|serious|mild|bad|strong|major|known|real|life[- ]threatening|food|foods|dietary)\s+|\s+(?:food|foods|products?|items?|ingredients?|in\s+that\s+dish|in\s+this\s+dish|here|please|too|as\s+well|right\s+now|today)$/g;

// Strips leading framing verbs, articles, possessives and severity modifiers from a pre-trigger
// allergy noun phrase (e.g. "i have a severe peanut" -> "peanut", "i have a life-threatening peanut" -> "peanut").
const PRE_PREFIX_STRIP =
  /^(?:(?:i(?:'m|\s+am)?|my|our|we|still|also|wait|actually|sorry|forgot(?:\s+that)?|and|so|therefore|because|then|well|hey|hi|hello|yes|yeah|ok|okay|please)\s+|(?:have|got|had|has|suffer\s+from|suffered\s+from|with)\s+|(?:a|an|the|some|very|really|extremely|quite)\s+|(?:severe|serious|mild|bad|strong|major|known|real|life[- ]threatening)\s+)+/i;

// Coarse sentence/contrast splitter: preserves stable offsets within each segment and never
// discards residual instructions.
const SEGMENT_SPLIT = /[.!?\r\n]+|;|\bbut\b/g;

// Terminates the object list of a post-trigger allergy declaration (e.g. "allergic to <objects>")
// strictly before any connector, request, exclusion, negation, or new declaration so residual text
// remains unmasked and independently analyzed.
const ALLERGY_OBJECT_TERMINATOR = new RegExp(
  [
    // Explicit causal / request connectors (e.g. "so avoid peanuts", "can you leave out peanuts", "please no peanuts")
    "\\s+(?:(?:and|also)\\s+)?(?:so|therefore|because|please|can\\s+you|could\\s+you|would\\s+you|will\\s+you)\\b",
    // Conjunction introducing a new personal clause, shared-subject predicate, exclusion, order request, or repeated/negated allergy
    "\\s+(?:and|also)(?:\\s+also)?\\s+(?:i(?:'m|\\s+am|\\s+have(?!\\s+(?:is|are)\\b)|\\s+got|\\s+had|\\s+cannot|\\s+can't|\\s+don't|\\s+do\\s+not|\\s+follow|\\s+suffer|\\s+want|\\s+need|\\s+would|\\s+like|\\s+avoid|\\s+exclude|\\s+forgot)\\b|(?:have(?!\\s+(?:is|are)\\b)|got|had|am|suffer\\s+from|cannot|can't|follow)\\b|would\\s+like\\b|not\\s+(?:allergic|intolerant)\\b|(?:severely\\s+|seriously\\s+|mildly\\s+)?(?:allergic\\s+to|intolerant\\s+to)\\b|avoid\\b|exclude\\b|leave\\s+out\\b|without\\b|no\\b|do\\s+not\\b|don't\\b|nothing\\s+(?:containing|with)\\b|order\\b|get\\b|add\\b|give\\b|show\\b|find\\b)",
    // Unpunctuated personal / exclusion / ordering start directly after an allergen noun
    "(?<!\\b(?:can|could|may|might|shall|should|would|will|do|does|did|am|have))\\s+(?:i(?:'m|\\s+am|\\s+have(?!\\s+(?:is|are)\\b)|\\s+got|\\s+had|\\s+cannot|\\s+can't|\\s+don't|\\s+do\\s+not|\\s+follow|\\s+suffer|\\s+want|\\s+need|\\s+avoid|\\s+exclude|\\s+forgot)\\b|avoid\\b|exclude\\b|leave\\s+out\\b|without\\b|do\\s+not\\b|don't\\b|nothing\\s+(?:containing|with)\\b|no\\s+(?:any\\s+)?(?:" + EXCLUSION_NAMES + ")\\b|order\\b|get\\s+me\\b|want\\b|would\\s+like\\b)",
    // Comma introducing a separate clause, shared-subject predicate, exclusion, or negation
    ",\\s*(?:not\\b|no\\b|i\\b|i'm\\b|and\\s+i\\b|and\\s+i'm\\b|have(?!\\s+(?:is|are)\\b)\\b|am\\b|cannot\\b|can't\\b|suffer\\s+from\\b|without\\b|avoid\\b|exclude\\b|leave\\s+out\\b|please\\b|can\\s+you\\b|could\\s+you\\b|would\\s+you\\b|so\\b|therefore\\b|do\\s+not\\b|don't\\b)",
  ].join("|"),
  "i",
);

// Locates where an informational ingredient/diet question predicate ends so a trailing personal
// declaration or imperative exclusion (e.g. "Does this contain dairy please no peanuts",
// "Is this gluten free can you avoid dairy") is NEVER suppressed by the preceding question.
const QUESTION_PREDICATE_END = new RegExp(
  [
    "\\s+(?:(?:and|also)\\s+)?(?:please|can\\s+you|could\\s+you|would\\s+you|so|therefore)\\b",
    "\\s+(?:and|also)(?:\\s+also)?\\s+(?:no\\b|without\\b|avoid\\b|exclude\\b|leave\\s+out\\b|do\\s+not\\b|don't\\b|nothing\\s+(?:containing|with)\\b|i(?:'m|\\s+am|\\s+have|\\s+cannot|\\s+can't|\\s+don't|\\s+do\\s+not|\\s+follow)\\b)",
    "(?<!\\b(?:can|could|may|might|shall|should|would|will|do|does|did|am|have))\\s+(?:i(?:'m|\\s+am|\\s+have(?!\\s+(?:is|are)\\b)|\\s+got|\\s+had|\\s+cannot|\\s+can't|\\s+don't|\\s+do\\s+not|\\s+follow|\\s+suffer|\\s+avoid|\\s+exclude|\\s+forgot)\\b|avoid\\b|exclude\\b|leave\\s+out\\b|do\\s+not\\s+(?:eat|have|include|add|put|use)\\b|don't\\s+(?:eat|have|include|add|put|use)\\b)",
    ",\\s*(?:no\\b|without\\b|avoid\\b|exclude\\b|leave\\s+out\\b|please\\b|can\\s+you\\b|could\\s+you\\b|would\\s+you\\b|so\\b|i\\b|i'm\\b)",
  ].join("|"),
  "i",
);

// Grammatical ownership patterns for candidate-first restriction analysis.
// No qualifier dictionary or whitelist is used: any neutral qualifier (temporal, meal,
// location, emphasis, polite, etc.) between an explicit food exclusion and a subsequent
// positive allergy declaration is preserved by structural span separation rather than
// enumerating allowed qualifier phrases.

// Matches when a "no <allergen>" candidate is directly followed by an allergy/intolerance head
// (e.g. "I have no peanut allergy", "I have no peanut allergy today", "no lactose intolerance"),
// establishing grammatical ownership by a negated allergy rather than an explicit food exclusion.
const DIRECT_ALLERGY_HEAD = /^(?:\s+(?:food|foods|dietary|products?|items?))?[ -]+(?:allerg(?:y|ies)|intoleran\w+)\b/;

// Matches when "have/got/had no <allergen>" continues via "or/nor" into an allergy head
// (e.g. "I have no peanut or a dairy allergy", "I have no dairy or severe peanut allergy").
const POSSESSED_NEGATED_OR_ALLERGY = new RegExp(
  `^\\s+(?:or|nor)\\s+(?:an?\\s+|any\\s+|(?:severe|serious|mild|bad|strong|major|known|real|life[- ]threatening)\\s+)*(?:(?:${ALL_ALLERGY_NAMES}|[\\p{L}-]+)\\s+){0,2}(?:allerg(?:y|ies)|intoleran\\w+)\\b`,
  "u",
);

// Clause/conjunction boundary between a preceding independent restriction (explicit exclusion
// or completed allergy declaration) and a subsequent pre-trigger allergy noun phrase.
const INTER_RESTRICTION_SEP = /,\s*(?:(?:and|also)(?:\s+also)?\s+)?|\s+(?:and|also)(?:\s+also)?\s+/gi;

// Identifies the start of an allergy noun phrase (article, quantifier, severity modifier,
// generic allergy noun, or known allergen) when multiple separators appear in an inter-clause span
// (e.g. " today and tomorrow and a peanut" vs " in my lunch and a peanut and an egg").
const ALLERGY_NP_START = new RegExp(
  `^(?:(?:a|an|my|our|the|several|many|multiple|some|another|severe|serious|mild|bad|strong|major|known|real|life[- ]threatening|food|foods|dietary)\\b|(?:${ALL_ALLERGY_NAMES})\\b)`,
  "i",
);

// Strictly scoped local negation ownership for a pre-trigger allergy noun phrase.
// Split by grammatical structure:
// 1. Explicit possession denial ("I have no dairy and peanut allergies", "I have no food allergies")
//    scopes across coordinated lists governed by the possession verb.
// 2. Bare denial without a possession verb ("No peanut allergy", "Not a dairy allergy",
//    "No gluten or shellfish allergy") scopes ONLY over a single item or "or"-disjoined polarity,
//    never silently negating comma- or "and"-joined exclusion+allergy abbreviations ("No dairy and peanut allergy").
const POSSESSED_NEGATED_ALLERGY_NP = new RegExp(
  `^(?:(?:i|we|they|he|she)\\s+)?(?:have|got|had|has)\\s+(?:not|no|never(?:\\s+had)?)\\s+(?:an?\\s+|any\\s+)?(?:(?:severe|serious|mild|bad|strong|major|known|real|life[- ]threatening|food|foods|dietary|other|additional|more)\\s+)*(?:(?:${ALL_ALLERGY_NAMES})(?:${COORD_SEP}(?:an?\\s+|any\\s+|no\\s+|(?:severe|serious|mild|bad|strong|major|known|real|life[- ]threatening)\\s+)*(?:${ALL_ALLERGY_NAMES}))*)?(?:\\s+(?:food|foods|dietary|products?|items?))?$`,
  "i",
);

const BARE_NEGATED_ALLERGY_NP = new RegExp(
  `^(?:not|no|never(?:\\s+had)?)\\s+(?:an?\\s+|any\\s+)?(?:(?:severe|serious|mild|bad|strong|major|known|real|life[- ]threatening|food|foods|dietary|other|additional|more)\\s+)*(?:(?:${ALL_ALLERGY_NAMES})(?:\\s+or\\s+(?:an?\\s+|any\\s+|no\\s+|(?:severe|serious|mild|bad|strong|major|known|real|life[- ]threatening)\\s+)*(?:${ALL_ALLERGY_NAMES}))*)?(?:\\s+(?:food|foods|dietary|products?|items?))?$`,
  "i",
);

// Matches explicit possession denial of a single named unknown allergen ("I have no kiwi allergy").
const POSSESSED_NEGATED_SINGLE_NP =
  /^(?:(?:i|we|they|he|she)\s+)?(?:have|got|had|has)\s+(?:not|no|never(?:\s+had)?)\s+(?:an?\s+|any\s+)?[\p{L}-]+(?:\s+[\p{L}-]+)?$/u;

// Matches separators (",", "and", "&") inside a multi-item exclusion candidate when deciding
// item-level ownership before a trailing allergy/intolerance head.
const MULTI_EXCL_SPLIT_SEP = /(?:\s*,\s*(?:and\s+)?|\s+and\s+|\s*&\s*)(?:no\s+|any\s+)?/gi;

// Diet clause splitter using the same connector/declaration boundaries as allergen extraction.
const DIET_CLAUSE_SPLIT = new RegExp(
  [
    ",\\s*(?=(?:not\\b|no\\b|i\\b|i'm\\b|and\\s+i\\b|without\\b|avoid\\b|exclude\\b|please\\b|so\\b|only\\b|strictly\\b))",
    "\\s+(?:(?:and|also|so|therefore)\\s+)+(?=(?:i(?:'m|\\s+am|\\s+have(?!\\s+(?:is|are)\\b)|\\s+cannot|\\s+can't|\\s+don't|\\s+do\\s+not|\\s+follow|\\s+want|\\s+need)\\b|am\\s+(?:strictly\\s+|pure\\s+|a\\s+)?(?:veg|vegetarian|jain|eggetarian)\\b|follow\\s+|please\\b|only\\b|strictly\\b|pure\\b|no\\b|without\\b|avoid\\b|exclude\\b|my\\s+(?:friend|colleague|partner|wife|husband|brother|sister|mom|dad|guest|family)\\b|someone\\s+else\\b|one\\s+of\\s+us\\b))",
    "(?<!\\b(?:can|could|may|might|shall|should|would|will|do|does|did|am|have))\\s+(?=(?:i(?:'m|\\s+am|\\s+have(?!\\s+(?:is|are)\\b)|\\s+cannot|\\s+can't|\\s+don't|\\s+do\\s+not|\\s+follow|\\s+want|\\s+need)\\b|please\\s+(?:only|strictly|no|avoid|exclude)\\b))",
  ].join("|"),
  "gu",
);

type RestrictionCandidateKind =
  | "allergy_declaration"
  | "intolerance_declaration"
  | "explicit_exclusion"
  | "negated_allergy"
  | "ingredient_question"
  | "x_free";

interface RestrictionCandidate {
  start: number;
  end: number;
  kind: RestrictionCandidateKind;
  allergens: string[];
  unresolved: boolean;
}

function spansOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd;
}

function overlapsAny(start: number, end: number, spans: readonly RestrictionCandidate[]): boolean {
  for (const s of spans) {
    if (spansOverlap(start, end, s.start, s.end)) return true;
  }
  return false;
}

/**
 * Given the text strictly between a preceding independent restriction (explicit exclusion or
 * completed allergy declaration) and the current pre-trigger allergy keyword, locates the offset
 * where the current allergy noun phrase begins, skipping any arbitrary neutral qualifier without
 * relying on a qualifier whitelist.
 */
function findAllergyStartAfterPriorRestriction(between: string): number {
  const seps: { start: number; end: number }[] = [];
  INTER_RESTRICTION_SEP.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INTER_RESTRICTION_SEP.exec(between)) !== null) {
    seps.push({ start: m.index, end: m.index + m[0].length });
  }
  if (seps.length === 0) return 0;
  if (seps.length === 1 || seps[0].start === 0) return seps[0].end;
  for (let i = 0; i < seps.length; i++) {
    const nextStart = i + 1 < seps.length ? seps[i + 1].start : between.length;
    const headItem = between.slice(seps[i].end, nextStart).trim();
    if (!headItem) continue;
    if (ALLERGY_NP_START.test(headItem)) {
      return seps[i].end;
    }
  }
  return seps[seps.length - 1].end;
}

type ExclusionOwnershipResolution =
  | { action: "keep" }
  | { action: "drop" }
  | { action: "trim"; end: number; itemsRaw: string };

/**
 * Resolves grammatical ownership for an exclusion candidate at item/phrase granularity when an
 * allergy/intolerance head immediately follows it:
 * - Genuine possession denials ("I have no dairy and peanut allergies", "I don't have dairy allergies")
 *   and single/or-disjoined bare denials ("No peanut allergy", "No gluten or shellfish allergy")
 *   are owned by the negated allergy (`drop`).
 * - Unpossessed multi-item candidates joined by `,`, `and`, or `&` ("No dairy and peanut allergy",
 *   "No dairy, peanut allergy", "Please no dairy, peanut allergy", "No dairy and no peanut allergy",
 *   "Avoid dairy, peanut allergy") retain their leading exclusion items (`trim`) while leaving the
 *   final item attached to the allergy head for Phase 3 classification.
 */
function resolveExclusionOwnership(
  seg: string,
  exclStart: number,
  exclEnd: number,
  matchText: string,
  itemsRaw: string,
): ExclusionOwnershipResolution {
  const afterExcl = seg.slice(exclEnd);
  const startsWithNo = /^no\s+/.test(matchText);
  const startsWithDontHave = /^(?:don't|do\s+not)\s+have\s+/.test(matchText);
  const beforeExcl = seg.slice(Math.max(0, exclStart - 20), exclStart);
  const hasPossessionVerb = startsWithDontHave || (startsWithNo && /\b(?:have|got|had|has)\s+$/.test(beforeExcl));

  const directlyFollowedByAllergy = DIRECT_ALLERGY_HEAD.test(afterExcl);
  if (!directlyFollowedByAllergy) {
    if (hasPossessionVerb && POSSESSED_NEGATED_OR_ALLERGY.test(afterExcl)) {
      return { action: "drop" };
    }
    return { action: "keep" };
  }

  // Directly followed by allergy/allergies/intolerance:
  if (hasPossessionVerb) {
    return { action: "drop" };
  }

  // Check if the candidate contains multiple items separated by `,`, `and`, or `&`
  let lastSepStart = -1;
  MULTI_EXCL_SPLIT_SEP.lastIndex = 0;
  let sm: RegExpExecArray | null;
  while ((sm = MULTI_EXCL_SPLIT_SEP.exec(itemsRaw)) !== null) {
    lastSepStart = sm.index;
  }

  if (lastSepStart > 0) {
    const itemsOffsetInMatch = matchText.lastIndexOf(itemsRaw);
    const itemsStart = exclStart + Math.max(0, itemsOffsetInMatch);
    return {
      action: "trim",
      end: itemsStart + lastSepStart,
      itemsRaw: itemsRaw.slice(0, lastSepStart),
    };
  }

  // Single item or "or"-disjoined polarity ("No peanut allergy", "No gluten or shellfish allergy")
  if (startsWithNo) {
    return { action: "drop" };
  }

  return { action: "keep" };
}

function isLocalNegatedAllergyPrefix(rawPrefix: string): boolean {
  if (/\b(?:don't|do\s+not|doesn't|does\s+not|didn't|did\s+not)\s+have\b/.test(rawPrefix)) {
    return true;
  }
  return (
    POSSESSED_NEGATED_ALLERGY_NP.test(rawPrefix) ||
    BARE_NEGATED_ALLERGY_NP.test(rawPrefix) ||
    POSSESSED_NEGATED_SINGLE_NP.test(rawPrefix)
  );
}

function cleanAllergyListItem(raw: string): string {
  let s = raw.trim().replace(/^[-–—:,]+|[-–—:,]+$/g, "").trim();
  for (let i = 0; i < 4; i++) {
    const next = s.replace(ITEM_EDGE_STRIP, "").trim();
    if (next === s) break;
    s = next;
  }
  return s;
}

/**
 * Returns the bounded prefix of `rawTail` belonging strictly to the current post-trigger allergy
 * object list, without discarding or masking any following independent safety instruction.
 */
function boundAllergyObjectSpan(rawTail: string): { span: string; length: number } {
  const m = ALLERGY_OBJECT_TERMINATOR.exec(rawTail);
  if (!m) return { span: rawTail, length: rawTail.length };
  return { span: rawTail.slice(0, m.index), length: m.index };
}

function classifyAllergyItems(
  rawSpan: string,
  opts: { allowHyphenSplit?: boolean } = {},
): { recognized: string[]; hasUnknown: boolean } {
  const { span } = boundAllergyObjectSpan(rawSpan);
  const bounded = span.trim();

  const splitRe = opts.allowHyphenSplit
    ? /\s*,\s*(?:(?:and|or)\s+)?(?:(?:also|to)\s+)*|\s+(?:and|or)\s+(?:(?:also|to)\s+)*|\s*&\s*|\s+to\s+/g
    : /\s*,\s*(?:(?:and|or)\s+)?(?:(?:also|to)\s+)*|\s+(?:and|or)\s+(?:(?:also|to)\s+)*|\s*&\s*|\s+to\s+/g;

  const parts = bounded
    .split(splitRe)
    .map(cleanAllergyListItem)
    .filter(Boolean);

  const recognized: string[] = [];
  let hasUnknown = false;

  for (const part of parts) {
    if (ALL_ALLERGY_EXACT.test(part)) {
      recognized.push(part);
      continue;
    }
    // Handle hyphenated compound like "tree-nut" (already matched above) or "peanut-dairy"
    const subParts = part.split(/\s*-\s*/).map(cleanAllergyListItem).filter(Boolean);
    if (subParts.length > 1 && subParts.every((p) => ALL_ALLERGY_EXACT.test(p))) {
      recognized.push(...subParts);
      continue;
    }
    // Ignore pure filler-only tokens (e.g., empty residual after stripping)
    const words = part.split(/\s+/).filter(Boolean);
    if (words.length === 0) continue;
    if (words.every((w) => PRE_FILLER_WORDS.has(w))) {
      hasUnknown = true;
      continue;
    }
    hasUnknown = true;
  }

  return { recognized, hasUnknown };
}

function questionPredicateEnd(seg: string): number {
  if (!INFO_QUESTION_START.test(seg)) return 0;
  const m = QUESTION_PREDICATE_END.exec(seg);
  return m ? m.index : seg.length;
}

export interface RestrictionAnalysis {
  allergens: string[];
  unresolvedAllergy: boolean;
  clarification: { kind: "only_allergens"; allergens: string[] } | null;
  diets: Diet[];
}

/**
 * Unified, deterministic candidate-first restriction analysis.
 * Separates detection from suppression: every post-trigger allergy/intolerance declaration,
 * explicit food exclusion, pre-trigger allergy/intolerance declaration, genuine negation,
 * X-free mention, ingredient question, clarification, and dietary restriction is identified
 * on the unmasked segment with exact positional spans and resolved by grammatical ownership.
 */
export function analyzeRestrictions(text: string): RestrictionAnalysis {
  const normalized = text.toLowerCase().replaceAll("’", "'");
  const foundAllergens: string[] = [];
  let unresolvedAllergy = false;
  let clarification: { kind: "only_allergens"; allergens: string[] } | null = null;

  const segments = normalized
    .split(SEGMENT_SPLIT)
    .map((s) => s.trim())
    .filter(Boolean);

  const postTriggerHeadRe =
    /(?:(\b(?:not|no|never)\s+|n't\s+(?:have\s+(?:an?\s+|any\s+)?)?))?(?:(?:severely|seriously|mildly|very|extremely|highly|badly)\s+)?\b(?:allergic\s+to|allerg(?:y|ies)\s+to|allerg(?:y|ies)\s*(?::|are|is)|intolerant\s+to)\s+/g;
  const preTriggerWordRe = /[ -]+(?:allerg(?:y|ies)|intoleran\w+)\b/g;
  const freeRe = new RegExp(`\\b(${NAMES})[ -]free\\b`, "g");
  const exclRe = new RegExp(
    `\\b(?:no|without|avoid|exclude|leave\\s+out|nothing\\s+(?:containing|with)|can't\\s+(?:eat|have)|cannot\\s+(?:eat|have)|do\\s+not\\s+(?:eat|have|include|add|put|use)|don't\\s+(?:eat|have|include|add|put|use))\\s+(?:any\\s+)?((?:${EXCLUSION_NAMES})(?:${COORD_SEP}(?:no\\s+|any\\s+)?(?:${EXCLUSION_NAMES}))*)\\b`,
    "g",
  );
  const exclAllergenTokenRe = new RegExp(`\\b(?:${EXCLUSION_NAMES})\\b`, "g");
  const preClauseBoundaryRe =
    /(?:,\s*(?=(?:not\b|no\b|i\b|i'm\b|and\s+i\b|have\b|am\b|suffer\b|do\s+not\b|don't\b|without\b|avoid\b|exclude\b|leave\s+out\b|please\b|so\b))|\s+(?:so|therefore|because|please|can\s+you|could\s+you|would\s+you)\s+|\s+(?:and|also)\s+(?=(?:i\b|i'm\b|no\b|not\b|have\b|got\b|had\b|am\b|suffer\b|do\s+not\b|don't\b|doesn't\b|does\s+not\b|didn't\b|did\s+not\b))|(?<!\b(?:can|could|may|might|shall|should|would|will|do|does|did|am|have))\s+(?=(?:i(?:'m|\s+am|\s+have|\s+got|\s+had|\s+don't|\s+do\s+not|\s+suffer)\b)))/gi;
  const clarifyRe =
    /^(?:actually\s+|to\s+clarify\s*,?\s*)?(?:(?:my\s+only|the\s+only)\s+allerg(?:y|ies)(?:\s+i\s+have)?\s+(?:is|are)|(?:i(?:'m|\s+am)\s+)?(?:only|just)\s+allergic\s+to)\s+([^.;!?\r\n]+)$/;

  for (const seg of segments) {
    const qEnd = questionPredicateEnd(seg);

    // Phase 0: Complete, unambiguous clarification ("My only allergy is peanuts")
    const clarMatch = clarifyRe.exec(seg);
    if (clarMatch) {
      const { span, length } = boundAllergyObjectSpan(clarMatch[1]);
      // Only treat as a pure clarification if the entire clarification object has no trailing second instruction
      if (length === clarMatch[1].length) {
        const { recognized, hasUnknown } = classifyAllergyItems(span);
        const norm = normalizeAllergens(recognized);
        foundAllergens.push(...norm);
        if (hasUnknown) {
          unresolvedAllergy = true;
        } else if (norm.length > 0 && norm.every((a) => LABELLED_ALLERGENS.includes(a))) {
          clarification = { kind: "only_allergens", allergens: norm };
        }
        continue;
      }
    }

    // Phase 1: Detect post-trigger allergy/intolerance declarations & negations on unmasked text
    const postCandidates: RestrictionCandidate[] = [];
    postTriggerHeadRe.lastIndex = 0;
    let pm: RegExpExecArray | null;
    while ((pm = postTriggerHeadRe.exec(seg)) !== null) {
      const headStart = pm.index;
      const headEnd = headStart + pm[0].length;
      const negGroup = pm[1];
      const before = seg.slice(Math.max(0, headStart - 28), headStart);
      const isNegated =
        Boolean(negGroup) ||
        /\b(?:not|no|never|don't\s+have|do\s+not\s+have|doesn't\s+have|does\s+not\s+have)\s+(?:an?\s+|any\s+)?$/.test(before);
      const { span: objSpan, length: objLen } = boundAllergyObjectSpan(seg.slice(headEnd));
      const fullEnd = headEnd + objLen;

      if (isNegated) {
        postCandidates.push({
          start: headStart,
          end: fullEnd,
          kind: "negated_allergy",
          allergens: [],
          unresolved: false,
        });
      } else if (headStart < qEnd) {
        postCandidates.push({
          start: headStart,
          end: fullEnd,
          kind: "ingredient_question",
          allergens: [],
          unresolved: false,
        });
      } else {
        const { recognized, hasUnknown } = classifyAllergyItems(objSpan);
        postCandidates.push({
          start: headStart,
          end: fullEnd,
          kind: pm[0].includes("intoleran") ? "intolerance_declaration" : "allergy_declaration",
          allergens: recognized,
          unresolved: hasUnknown || recognized.length === 0,
        });
      }
      postTriggerHeadRe.lastIndex = fullEnd;
    }

    // Phase 2: Detect independent explicit food exclusions on unmasked text BEFORE pre-trigger
    // allergy resolution. Exclusions starting with "no" are excluded only when grammatically owned
    // by a negated allergy head (e.g. "I have no peanut allergy"), never by distant allergy keywords.
    const exclCandidates: RestrictionCandidate[] = [];
    exclRe.lastIndex = 0;
    let em: RegExpExecArray | null;
    while ((em = exclRe.exec(seg)) !== null) {
      const exclStart = em.index;
      const exclEnd = exclStart + em[0].length;
      if (exclStart < qEnd) continue;
      if (overlapsAny(exclStart, exclEnd, postCandidates)) continue;
      const prefix = seg.slice(Math.max(0, exclStart - 28), exclStart);
      // Guard negated exclusions ("not avoid dairy", "don't need to avoid dairy", "don't have to avoid milk")
      if (/(?:\b(?:not|never|no\s+longer)|n't)\s+(?:(?:need|have|want)\s+to\s+)?$/.test(prefix) && !/^no\s+/.test(em[0])) {
        continue;
      }
      const ownership = resolveExclusionOwnership(seg, exclStart, exclEnd, em[0], em[1]);
      if (ownership.action === "drop") {
        continue;
      }
      const effectiveEnd = ownership.action === "trim" ? ownership.end : exclEnd;
      const effectiveItemsRaw = ownership.action === "trim" ? ownership.itemsRaw : em[1];
      const matches = effectiveItemsRaw.match(exclAllergenTokenRe) ?? [];
      exclCandidates.push({
        start: exclStart,
        end: effectiveEnd,
        kind: "explicit_exclusion",
        allergens: matches,
        unresolved: false,
      });
    }

    // Phase 3: Detect pre-trigger allergy/intolerance declarations & genuinely local negations.
    // Grammatical span boundaries prevent a preceding explicit exclusion (plus any neutral qualifier)
    // from leaking into this allergy's noun phrase or negating it.
    const preCandidates: RestrictionCandidate[] = [];
    let lastPreEnd = 0;
    let lastPreWasNegated = false;
    preTriggerWordRe.lastIndex = 0;
    let wm: RegExpExecArray | null;
    while ((wm = preTriggerWordRe.exec(seg)) !== null) {
      const wordStart = wm.index;
      const wordEnd = wordStart + wm[0].length;
      if (overlapsAny(wordStart, wordEnd, postCandidates)) continue;
      // Skip if this occurrence is a post-trigger head ("allergy to ...", "allergy: ...")
      if (/^\s*(?:to\b|:|are\b|is\b)/.test(seg.slice(wordEnd))) continue;

      let lastPostEnd = 0;
      for (const p of postCandidates) {
        if (p.end <= wordStart && p.end > lastPostEnd) lastPostEnd = p.end;
      }
      const priorDeclEnd = Math.max(lastPreEnd, lastPostEnd);
      const hardFloor = Math.max(priorDeclEnd, wordStart >= qEnd ? qEnd : 0);
      const windowStart = Math.max(hardFloor, wordStart - 160);
      const rawWindow = seg.slice(windowStart, wordStart);

      // Advance past the last genuine independent clause boundary inside the window
      let localOffset = 0;
      preClauseBoundaryRe.lastIndex = 0;
      let bm: RegExpExecArray | null;
      while ((bm = preClauseBoundaryRe.exec(rawWindow)) !== null) {
        localOffset = bm.index + bm[0].length;
      }
      let localStart = windowStart + localOffset;

      // Check whether this continues a prior negated allergy via "or" ("I don't have a peanut allergy or a dairy allergy")
      const continuesNegatedOr =
        lastPreWasNegated && localStart === lastPreEnd && /^\s*or\b/i.test(seg.slice(lastPreEnd, wordStart));

      if (!continuesNegatedOr) {
        // Locate the rightmost independent explicit exclusion ending before this allergy keyword
        let priorExcl: RestrictionCandidate | null = null;
        for (const ex of exclCandidates) {
          if (ex.end <= wordStart && ex.start >= localStart) {
            priorExcl = ex;
          }
        }
        if (priorExcl) {
          const between = seg.slice(priorExcl.end, wordStart);
          const sepOffset = findAllergyStartAfterPriorRestriction(between);
          localStart = priorExcl.end + sepOffset;
        } else if (priorDeclEnd > 0 && localStart === priorDeclEnd) {
          // If a neutral qualifier followed a prior completed allergy declaration
          // (e.g. "I have no dairy allergy today and a peanut allergy"), advance past it.
          const between = seg.slice(priorDeclEnd, wordStart);
          const sepOffset = findAllergyStartAfterPriorRestriction(between);
          localStart = priorDeclEnd + sepOffset;
        }
      }

      const rawPrefix = seg.slice(localStart, wordStart).trim();

      if (continuesNegatedOr || isLocalNegatedAllergyPrefix(rawPrefix)) {
        preCandidates.push({
          start: localStart,
          end: wordEnd,
          kind: "negated_allergy",
          allergens: [],
          unresolved: false,
        });
        lastPreEnd = wordEnd;
        lastPreWasNegated = true;
        continue;
      }

      if (wordStart < qEnd) {
        preCandidates.push({
          start: localStart,
          end: wordEnd,
          kind: "ingredient_question",
          allergens: [],
          unresolved: false,
        });
        lastPreEnd = wordEnd;
        lastPreWasNegated = false;
        continue;
      }

      // Strip leading framing verbs, articles, possessives and severity modifiers cleanly
      const nounPhrase = rawPrefix.replace(PRE_PREFIX_STRIP, "").trim();
      const declKind: RestrictionCandidateKind = wm[0].includes("intoleran")
        ? "intolerance_declaration"
        : "allergy_declaration";

      if (!nounPhrase) {
        preCandidates.push({
          start: localStart,
          end: wordEnd,
          kind: declKind,
          allergens: [],
          unresolved: true,
        });
        lastPreEnd = wordEnd;
        lastPreWasNegated = false;
        continue;
      }

      // Generic/unspecified allergies (e.g. "several food", "several severe food", "another", "multiple food")
      const words = nounPhrase.split(/[\s,-]+/).filter(Boolean);
      if (words.length > 0 && words.every((w) => PRE_FILLER_WORDS.has(w))) {
        preCandidates.push({
          start: localStart,
          end: wordEnd,
          kind: declKind,
          allergens: [],
          unresolved: true,
        });
        lastPreEnd = wordEnd;
        lastPreWasNegated = false;
        continue;
      }

      const { recognized, hasUnknown } = classifyAllergyItems(nounPhrase, { allowHyphenSplit: true });
      preCandidates.push({
        start: localStart,
        end: wordEnd,
        kind: declKind,
        allergens: recognized,
        unresolved: hasUnknown || recognized.length === 0,
      });
      lastPreEnd = wordEnd;
      lastPreWasNegated = false;
    }

    // Phase 4: Detect "X-free" mentions outside question predicates and already-owned spans
    const ownedSpans: RestrictionCandidate[] = [...postCandidates, ...preCandidates];
    const freeCandidates: RestrictionCandidate[] = [];
    freeRe.lastIndex = 0;
    let fm: RegExpExecArray | null;
    while ((fm = freeRe.exec(seg)) !== null) {
      const idx = fm.index;
      const end = idx + fm[0].length;
      if (idx < qEnd) continue;
      if (overlapsAny(idx, end, ownedSpans)) continue;
      freeCandidates.push({
        start: idx,
        end,
        kind: "x_free",
        allergens: [fm[1]],
        unresolved: false,
      });
    }

    // Phase 4b: Safety-information accounting invariant — verify every explicit allergy/intolerance
    // keyword outside a question predicate is explicitly accounted for by a resolved candidate
    // (positive declaration, genuine denial, or ingredient question), preventing silent loss.
    preTriggerWordRe.lastIndex = 0;
    let am: RegExpExecArray | null;
    while ((am = preTriggerWordRe.exec(seg)) !== null) {
      const aStart = am.index;
      const aEnd = aStart + am[0].length;
      if (aStart < qEnd) continue;
      if (!overlapsAny(aStart, aEnd, ownedSpans)) {
        unresolvedAllergy = true;
      }
    }

    // Phase 5: Resolve & aggregate all applicable positive restriction candidates
    for (const c of postCandidates) {
      if (c.kind === "allergy_declaration" || c.kind === "intolerance_declaration") {
        foundAllergens.push(...c.allergens);
        if (c.unresolved) unresolvedAllergy = true;
      }
    }
    for (const c of preCandidates) {
      if (c.kind === "allergy_declaration" || c.kind === "intolerance_declaration") {
        foundAllergens.push(...c.allergens);
        if (c.unresolved) unresolvedAllergy = true;
      }
    }
    for (const c of exclCandidates) {
      if (overlapsAny(c.start, c.end, ownedSpans)) continue;
      foundAllergens.push(...c.allergens);
    }
    for (const c of freeCandidates) {
      foundAllergens.push(...c.allergens);
    }
  }

  const normalizedAllergens = normalizeAllergens(foundAllergens);
  // If any segment introduced an unresolved allergy or an untracked allergen, do not allow clarification in the same message
  if (unresolvedAllergy || normalizedAllergens.some((a) => !LABELLED_ALLERGENS.includes(a))) {
    clarification = null;
  } else if (clarification) {
    clarification = { kind: "only_allergens", allergens: normalizedAllergens };
  }

  return {
    allergens: normalizedAllergens,
    unresolvedAllergy,
    clarification,
    diets: parseDietRestrictionsFromSegments(segments),
  };
}

/**
 * Deterministically extracts explicitly declared allergen exclusions from a user message.
 * Preserves existing exported contract: returns sorted, deduplicated canonical allergens.
 */
export function parseAllergens(text: string): string[] {
  return analyzeRestrictions(text).allergens;
}

/**
 * True when the user declares an unspecified or unrecognized allergy
 * (e.g. "I have several food allergies", "I am allergic to kiwi and peanuts").
 * Recognizing another allergen in the same message never hides unresolved uncertainty.
 */
export function parseUncertainAllergy(text: string): boolean {
  return analyzeRestrictions(text).unresolvedAllergy;
}

function parseDietRestrictionsFromSegments(segments: string[]): Diet[] {
  const vegRe =
    /\b(?:(?:i(?:'m|\s+am)|^am)\s+(?:strictly\s+|pure\s+|a\s+)?(?:veg|vegetarian)|(?:only|strictly|pure)\s+(?:veg|vegetarian)(?:\s+(?:food|meal|meals|dinner|lunch|breakfast|dishes?|today))?|follow\s+(?:a\s+)?(?:veg|vegetarian)\s+diet|(?:want|need|get\s+me|order|looking\s+for|give\s+me)\s+(?:a\s+|an\s+|some\s+)?(?:strictly\s+|pure\s+|only\s+)?(?:veg|vegetarian)\s+(?:food|meal|dinner|lunch|breakfast|dishes?|options?)|(?:no|without|avoid|exclude)\s+(?:any\s+)?(?:non[- ]?veg(?:etarian)?|meat)(?:\s+food)?)\b/;
  const jainRe =
    /\b(?:(?:i(?:'m|\s+am)|^am)\s+(?:strictly\s+|pure\s+)?jain|(?:only|strictly|pure)\s+jain(?:\s+(?:food|meal|meals|dinner|lunch|breakfast|dishes?|today))?|follow\s+(?:a\s+)?jain\s+diet|(?:want|need|get\s+me|order|looking\s+for|give\s+me)\s+(?:a\s+|an\s+|some\s+)?(?:strictly\s+|only\s+)?jain\s+(?:food|meal|dinner|lunch|breakfast|dishes?|options?))\b/;
  const eggRe =
    /\b(?:(?:i(?:'m|\s+am)|^am)\s+(?:strictly\s+)?eggetarian|(?:only|strictly)\s+eggetarian|follow\s+(?:an?\s+)?eggetarian\s+diet)\b/;

  const found: Diet[] = [];
  for (const seg of segments) {
    for (const rawClause of seg.split(DIET_CLAUSE_SPLIT)) {
      const clause = rawClause.trim().replace(/^,+|,+$/g, "").trim();
      if (!clause) continue;
      // Clause-level false-positive guards (never suppress unrelated clauses in the same message)
      if (/\b(?:veg|vegetarian)\s+and\s+non[- ]?veg(?:etarian)?\b|\bnon[- ]?veg(?:etarian)?\s+and\s+(?:veg|vegetarian)\b/.test(clause)) continue;
      if (/\b(?:my\s+(?:friend|colleague|partner|wife|husband|brother|sister|mom|dad|guest|family)|someone\s+else|one\s+of\s+us)\s+(?:is|wants|eats|follows)\b/.test(clause)) continue;
      if (/^\s*(?:which|what|is\s+this|is\s+it|are\s+these|are\s+there|do\s+you\s+have)\b/.test(clause)) continue;

      if (vegRe.test(clause)) found.push("veg");
      if (jainRe.test(clause)) found.push("jain");
      if (eggRe.test(clause)) found.push("eggetarian");
    }
  }
  return normalizeDietRestrictions(found);
}

/**
 * Deterministically extracts explicit positive conversational dietary restrictions
 * ("veg", "jain", "eggetarian") scoped PER CLAUSE using the same semantic analysis
 * as allergen extraction.
 */
export function parseDietRestrictions(text: string): Diet[] {
  return analyzeRestrictions(text).diets;
}

/** True when the user wants to know which restaurants are open, so the answer must be restaurant names. */
export function asksOpenRestaurants(text: string): boolean {
  const t = text.toLowerCase().replaceAll("\u2019", "'"), place = "(?:restaurants?|places|eateries|outlets)", ask = "(?:which|what|list|show|name|tell|any|are|how many)";
  return new RegExp(`\\b${ask}\\b[^.?!]*\\b${place}\\b[^.?!]*\\bopen\\b|\\b${ask}\\b[^.?!]*\\bopen\\s+(?:\\w+\\s+)?(?:restaurants|places|eateries|outlets)\\b|\\b(?:what's|what is|who's|who is|what all is|which ones are|what else is)\\s+(?:still\\s+)?open\\b`).test(t);
}

/** Detects whether a user prompt explicitly asks for weather-aware or meal-time/daypart food suggestions. */
export function detectContextIntent(text: string): { needsWeather: boolean; needsDaypart: boolean } {
  const t = text.toLowerCase();
  const needsWeather = /\b(weather|rain|rainy|raining|monsoon|drizzle|storm|hot outside|it'?s hot|so hot|heat|humid|chilly|cold outside|cold weather|cool weather|warm for|refreshing because|comfort food for this weather)\b/i.test(t);
  const needsDaypart =
    needsWeather ||
    /\b(breakfast|brunch|morning meal|lunch|evening snacks?|tea[- ]?time|dinner|late[- ]?night|midnight snack|good for right now)\b/i.test(t);
  return { needsWeather, needsDaypart };
}
