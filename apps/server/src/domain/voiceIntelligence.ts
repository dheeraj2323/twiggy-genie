// Confidence-aware voice transcript validation and real PostgreSQL catalogue food entity validation.
// Grounded strictly in the seeded 120-restaurant, 3,000-dish India AI Open dataset.
// Never silently replaces an uncertain dish or restaurant with an unrelated item,
// and never allows spoken "yes" or uncertain transcripts to bypass checkout confirmation.
import type pg from "pg";
import { isClearYes } from "../agent/understand.ts";
import { getProfile } from "./auth.ts";
import type { LanguageAnalysis } from "./voiceLanguage.ts";

export type VoiceValidationReason =
  | "EMPTY_TRANSCRIPT"
  | "LOW_CONFIDENCE"
  | "UNRELIABLE_LANGUAGE"
  | "INCOMPLETE_UTTERANCE"
  | "AMBIGUOUS_QUANTITY"
  | "AMBIGUOUS_RESTAURANT"
  | "AMBIGUOUS_DISH"
  | "CHECKOUT_CONFIRMATION_REQUIRED";

export interface MatchedDishCandidate {
  id: string;
  name: string;
  restaurant_name: string;
}

export interface MatchedRestaurantCandidate {
  id: string;
  name: string;
}

export interface VoiceValidationResult {
  status: "ready" | "clarify";
  reasons: VoiceValidationReason[];
  clarification_prompt: string | null;
  matched_dishes: MatchedDishCandidate[];
  matched_restaurants: MatchedRestaurantCandidate[];
  ambiguous_quantity: boolean;
  incomplete_utterance: boolean;
  requires_explicit_confirmation: boolean;
  /** Explicit clearance for this transcript only, when a preview was present during capture. */
  preview_non_confirmation?: true;
  /** A transcript candidate only. Placement still requires a matching, current chat preview. */
  spoken_yes_candidate?: true;
}

export interface CatalogueSnapshot {
  restaurants: { id: string; name: string }[];
  dishes: { id: string; name: string; restaurant_name: string }[];
}

const TRAILING_INCOMPLETE = /\b(from|at|with|without|under|below|around|for|and|or|to|of|in|get me|add|want|need|show me|find)$/i;
const SINGLE_FILLER = /^(uh+|um+|hmm+|ah+|er+|ok|okay|please|order|add|get|show|find|from)$/i;

// A near match to one word in the menu is weak evidence in conversation
// ("nice" vs "rice", "fries" vs "fried"). Only use it to interrupt a
// specific item request. Exact matches are still available for every query.
function requestsSpecificDish(query: string): boolean {
  if (/\b(?:add|buy|remove|replace|swap|order|bring|give me|get me|i want|i need|i would like|can i get)\s+(?!something\b|anything\b|to\b)/.test(query)) {
    return true;
  }
  // Also protect short bare dish names, including a quantity and no verb.
  return query.split(" ").length <= 3 &&
    !/\b(hi|hello|hey|genie|show|find|suggest|recommend|what|where|when|how|check|track|cancel|order|help|thanks|thank)\b/.test(query);
}

const STOP_WORDS = new Set([
  "i", "want", "need", "order", "get", "me", "show", "find", "please", "from", "at", "in",
  "under", "below", "within", "max", "budget", "rupees", "rs", "inr", "min", "mins", "minutes",
  "spicy", "mild", "medium", "less", "more", "oil", "masala", "no", "without", "with", "and",
  "or", "the", "a", "an", "some", "veg", "vegetarian", "nonveg", "non", "jain", "egg", "eggetarian",
  "open", "now", "restaurants", "restaurant", "menu", "cart", "yes", "confirm", "place", "cancel",
  "track", "status", "food", "dish", "dishes", "dinner", "lunch", "breakfast", "snack", "something",
  "any", "anything", "else", "another", "add", "to", "my", "for", "of", "near", "around", "light",
  "healthy", "fast", "quick", "cheap", "best", "top", "rated", "chahiye", "mujhe", "beku", "nanage",
  "kaavali", "kavali", "naaku", "ek", "do", "teen", "ondu", "eradu", "okati", "rendu", "one", "two",
  "three", "four", "five", "bengaluru", "bangalore", "chennai", "delhi", "hyderabad", "mumbai", "pune",
  "regular", "large", "special", "combo", "peanuts", "peanut", "dairy", "gluten", "nuts", "soy", "shellfish",
  "hey", "genie", "jenny", "suggest", "recommend", "available", "right", "nearby", "place", "places",
  "good", "nice", "high", "protein", "desserts", "dessert", "south", "north", "indian", "chinese", "seafood",
  "street", "biryanis", "options", "could", "would", "like", "tell", "give", "help", "what", "which",
  "where", "that", "this", "there", "here", "are", "is", "can", "you", "have", "meal", "meals",
]);

function norm(s: string): string {
  return s
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function baseRestaurantName(name: string): string {
  return norm(name.replace(/\s+\d+$/, ""));
}

// Compare against the catalogue only. Never rewrite what goes to chat.
function dishToken(word: string, known: Set<string>): string {
  if (known.has(word)) return word;
  if (word.endsWith("ies")) return word.slice(0, -3) + "y";
  if (word.endsWith("s") && known.has(word.slice(0, -1))) return word.slice(0, -1);
  return word;
}

// Two edits on a six-letter word can change the item entirely (burger/butter).
function maxDishEdits(word: string): number {
  return word.length >= 7 ? 2 : 1;
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  const curr = new Array<number>(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
  }
  return prev[b.length];
}

export async function loadUserCityCatalogue(pool: pg.Pool, userId: string): Promise<CatalogueSnapshot> {
  let u: { city: string; diet: string; allergens: string[] };
  try {
    u = await getProfile(pool, userId);
  } catch {
    return { restaurants: [], dishes: [] };
  }

  const restRes = await pool.query<{ id: string; name: string }>(
    "select id, name from restaurants where city = $1 order by id",
    [u.city],
  );

  // Respect user's hard diet & allergen restrictions when proposing catalogue clarification candidates
  const allowedVeg =
    u.diet === "jain" || u.diet === "veg"
      ? ["veg"]
      : u.diet === "eggetarian"
        ? ["veg", "egg"]
        : ["veg", "egg", "nonveg"];

  const dishRes = await pool.query<{ id: string; name: string; restaurant_name: string }>(
    `select d.id, d.name, r.name as restaurant_name
     from dishes d
     join restaurants r on r.id = d.restaurant_id
     where r.city = $1
       and d.veg_type = any($2::text[])
       and ($3::boolean = false or d.jain_friendly = true)
       and not (coalesce(d.allergens, '{}'::text[]) && $4::text[])
     order by d.id`,
    [u.city, allowedVeg, u.diet === "jain", u.allergens ?? []],
  );

  return {
    restaurants: restRes.rows,
    dishes: dishRes.rows,
  };
}

// A hands-free approval is deliberately narrower than the approved text grammar.
export function isSpokenCheckoutYes(text: string): boolean {
  return /^yes\b/i.test(text.trim()) && isClearYes(text);
}

export function validateVoiceUtterance(input: {
  transcript: string;
  englishText: string | null;
  language: LanguageAnalysis;
  expectingConfirmation: boolean;
  providerAffirmative?: boolean;
  providerNegative?: boolean;
  catalogue: CatalogueSnapshot;
}): VoiceValidationResult {
  const original = input.transcript.trim();
  const analysisText = (input.englishText?.trim() || original).trim();
  const reasons: VoiceValidationReason[] = [];
  const prompts: string[] = [];

  if (!original) {
    return {
      status: "clarify",
      reasons: ["EMPTY_TRANSCRIPT"],
      clarification_prompt: "I didn't catch any speech. Please try speaking again.",
      matched_dishes: [],
      matched_restaurants: [],
      ambiguous_quantity: false,
      incomplete_utterance: true,
      requires_explicit_confirmation: input.expectingConfirmation,
    };
  }

  // 1. Check the exact original that chat would receive using the same approval
  // grammar as checkout. Translation and provider hints can only add a hold.
  const holdApproval = input.expectingConfirmation && (
    !input.language.reliable || input.providerAffirmative === true || isClearYes(original) || isClearYes(analysisText)
  );
  if (holdApproval) {
    reasons.push("CHECKOUT_CONFIRMATION_REQUIRED");
    prompts.push("Order confirmation requires your explicit approval — please review your transcript or tap Confirm on the order preview.");
  }

  // 2. Language & provider confidence checks
  if (!input.language.reliable) {
    if (input.language.detected_language === "unknown") {
      reasons.push("UNRELIABLE_LANGUAGE");
      prompts.push("I couldn't reliably identify the language. Please repeat your request clearly.");
    } else {
      reasons.push("LOW_CONFIDENCE");
      prompts.push("I'm not fully sure I heard that correctly. Please review or repeat your request.");
    }
  }

  // 3. Ignore provider punctuation when detecting a clipped sentence.
  const phrase = analysisText.replace(/[.!?…]+$/u, "").trim();
  const wordCount = phrase.split(/\s+/).filter(Boolean).length;
  const incomplete =
    !holdApproval &&
    ((wordCount <= 1 && SINGLE_FILLER.test(phrase)) ||
      (wordCount <= 4 && TRAILING_INCOMPLETE.test(phrase)));
  if (incomplete) {
    reasons.push("INCOMPLETE_UTTERANCE");
    prompts.push("It sounds like your request got cut off. Could you say the full dish or restaurant name?");
  }

  // 4. Do NOT hold utterances for quantity clarification before submission.
  // Restaurant recommendations ("suggest me some restaurants...") and ordering requests without
  // explicit quantities should auto-submit so the Genie agent handles missing quantities conversationally.
  const ambiguousQuantity = false;

  // 5. Real PostgreSQL catalogue restaurant validation
  const normQuery = norm(analysisText);
  const matchedRestaurants: MatchedRestaurantCandidate[] = [];
  let ambiguousRestaurant = false;

  if (input.catalogue.restaurants.length > 0 && normQuery) {
    // Check exact full restaurant name match first (e.g. "Dosa House 41")
    const exactRests = input.catalogue.restaurants.filter((r) => normQuery.includes(norm(r.name)));
    if (exactRests.length > 0) {
      matchedRestaurants.push(...exactRests.slice(0, 4));
    } else {
      // Check base restaurant brand match without numeric suffix (e.g. "Dosa House" or "Spice Kitchen")
      const byBase = new Map<string, MatchedRestaurantCandidate[]>();
      for (const r of input.catalogue.restaurants) {
        const base = baseRestaurantName(r.name);
        if (base.length < 4) continue;
        if (normQuery.includes(base)) {
          byBase.set(base, [...(byBase.get(base) ?? []), r]);
        }
      }
      for (const candidates of byBase.values()) {
        if (candidates.length > 1) {
          ambiguousRestaurant = true;
          matchedRestaurants.push(...candidates.slice(0, 4));
        } else if (candidates.length === 1) {
          matchedRestaurants.push(candidates[0]);
        }
      }
    }
  }

  if (ambiguousRestaurant) {
    reasons.push("AMBIGUOUS_RESTAURANT");
    const names = matchedRestaurants.slice(0, 3).map((r) => r.name).join(", ");
    prompts.push(`Multiple restaurants match that name (${names}). Which branch did you mean?`);
  }

  // 6. Real PostgreSQL catalogue dish validation (detect close ASR misrecognitions without silently substituting)
  const matchedDishes: MatchedDishCandidate[] = [];
  let ambiguousDish = false;

  if (input.catalogue.dishes.length > 0 && normQuery) {
    // Deduplicate dishes by normalized base dish name for clean candidate listing
    const uniqueBaseDishes = new Map<string, MatchedDishCandidate>();
    for (const d of input.catalogue.dishes) {
      const base = norm(d.name);
      if (base && !uniqueBaseDishes.has(base)) {
        uniqueBaseDishes.set(base, d);
      }
    }

    // Exact base dish matches in utterance
    const exactDishMatches: MatchedDishCandidate[] = [];
    for (const [base, d] of uniqueBaseDishes) {
      if (base.length >= 4 && normQuery.includes(base)) {
        exactDishMatches.push(d);
      }
    }

    if (exactDishMatches.length > 0) {
      matchedDishes.push(...exactDishMatches.slice(0, 4));
    } else {
      // Check content words for close phonetic/spelling ASR misrecognitions (edit distance 1-2)
      const contentTokens = normQuery
        .split(" ")
        .filter((t) => t.length >= 4 && !STOP_WORDS.has(t) && !/^\d+$/.test(t));

      // Exclude tokens that already matched a restaurant name
      const restWords = new Set(matchedRestaurants.flatMap((r) => norm(r.name).split(" ")));
      const allDishWords = new Set<string>();
      for (const base of uniqueBaseDishes.keys()) {
        for (const word of base.split(" ")) allDishWords.add(word);
      }
      const foodTokens = contentTokens.filter((t) => !restWords.has(t))
        .map((t) => dishToken(t, allDishWords))
        .filter((t) => t.length >= 4);

      if (foodTokens.length > 0) {
        // First see if any food token is an exact word in a real dish (e.g. "biryani", "dosa", "paneer")
        const exactTokenDishes: MatchedDishCandidate[] = [];
        for (const [base, d] of uniqueBaseDishes) {
          const words = base.split(" ");
          if (foodTokens.some((ft) => words.includes(ft))) {
            exactTokenDishes.push(d);
          }
        }

        if (!requestsSpecificDish(normQuery)) {
          matchedDishes.push(...exactTokenDishes.slice(0, 4));
        } else if (exactTokenDishes.length > 0) {
          // Verify whether another food token looks like a garbled typo of a catalogue word
          const nearTypos: string[] = [];
          for (const ft of foodTokens) {
            if (allDishWords.has(ft)) continue;
            for (const dw of allDishWords) {
              if (dw.length < 4) continue;
              const maxDist = maxDishEdits(ft);
              if (Math.abs(ft.length - dw.length) <= maxDist && levenshtein(ft, dw) <= maxDist) {
                nearTypos.push(dw);
                break;
              }
            }
          }
          if (nearTypos.length > 0) {
            ambiguousDish = true;
            matchedDishes.push(...exactTokenDishes.slice(0, 3));
          } else {
            matchedDishes.push(...exactTokenDishes.slice(0, 4));
          }
        } else {
          // Zero exact dish word matches — look for near ASR misrecognitions against real catalogue dishes
          const fuzzyCandidates: { dish: MatchedDishCandidate; dist: number }[] = [];
          for (const [base, d] of uniqueBaseDishes) {
            const words = base.split(" ").filter((w) => w.length >= 4);
            let best = 99;
            for (const ft of foodTokens) {
              const maxDist = maxDishEdits(ft);
              for (const w of words) {
                if (Math.abs(ft.length - w.length) <= maxDist) {
                  const dist = levenshtein(ft, w);
                  if (dist > 0 && dist <= maxDist && dist < best) best = dist;
                }
              }
            }
            if (best <= 2) fuzzyCandidates.push({ dish: d, dist: best });
          }

          if (fuzzyCandidates.length > 0) {
            fuzzyCandidates.sort((a, b) => a.dist - b.dist);
            ambiguousDish = true;
            matchedDishes.push(...fuzzyCandidates.slice(0, 3).map((x) => x.dish));
          }
        }
      }
    }
  }

  if (ambiguousDish) {
    reasons.push("AMBIGUOUS_DISH");
    const names = matchedDishes.slice(0, 3).map((d) => d.name).join(", ");
    prompts.push(`Did you mean ${names}? Please clarify the dish before I search or add it.`);
  }

  const spokenYes = holdApproval && reasons.length === 1 &&
    input.language.reliable && input.language.provider_confidence >= 0.9 &&
    !input.providerNegative && isSpokenCheckoutYes(original) && isClearYes(analysisText);
  return {
    status: reasons.length > 0 ? "clarify" : "ready",
    reasons,
    clarification_prompt: prompts.length > 0 ? prompts[0] : null,
    matched_dishes: matchedDishes,
    matched_restaurants: matchedRestaurants,
    ambiguous_quantity: ambiguousQuantity,
    incomplete_utterance: incomplete,
    requires_explicit_confirmation: holdApproval,
    ...(spokenYes ? { spoken_yes_candidate: true as const } : {}),
    ...(input.expectingConfirmation && reasons.length === 0 ? { preview_non_confirmation: true as const } : {}),
  };
}
