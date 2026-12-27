// Deterministic natural-language requirement extractor.
// Separates hard safety/limit constraints from soft preferences without LLM involvement.
import type { Diet, Profile, SearchParams } from "../api.ts";

export type SpicePreference = "mild" | "medium" | "spicy";
export type MealType = "light" | "breakfast" | "lunch" | "dinner" | "snack" | "dessert";

export interface HardConstraints {
  /** Strictest applicable diet (never looser than profile.diet). */
  diet: Diet;
  /** Combined profile + explicitly stated allergens (normalized). */
  allergens: string[];
  /** Profile-level allergens that cannot be silently relaxed in search UI. */
  profileAllergens: string[];
  /** Explicit maximum price/budget cap stated by the user (INR). */
  maxBudget: number | null;
  /** Explicit maximum delivery ETA stated by the user (minutes). */
  maxEta: number | null;
  /** Delivery city from user profile. */
  city: string;
  /** Restaurants must be open and accepting orders. */
  mustBeOpen: true;
  /** Dishes must be available and orderable. */
  dishAvailable: true;
  /** Explicit restaurant name requested by the user, if any. */
  restaurantName: string | null;
}

export interface SoftPreferences {
  requestedDish: string | null;
  cuisine: string | null;
  spicePreference: SpicePreference | null;
  /** Preparation/style notes not tracked in catalog (e.g. "Less masala", "Less oil"). */
  preparationPreferences: string[];
  /** Soft budget target (profile usual budget when no hard cap is set). */
  budgetPreference: number | null;
  /** User-stated diet preference if it doesn't tighten profile (e.g. "Non-vegetarian"). */
  preferredDiet: Diet | null;
  mealType: MealType | null;
  quantity: number | null;
}

export interface ExtractedRequirements {
  rawText: string;
  hard: HardConstraints;
  soft: SoftPreferences;
}

export const LABELLED_ALLERGENS = ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"] as const;

export const ALLERGEN_LABELS: Record<string, string> = {
  dairy: "Dairy",
  gluten: "Gluten",
  soy: "Soy",
  peanut: "Peanut",
  tree_nut: "Tree nuts",
  egg: "Egg",
  shellfish: "Shellfish",
  fish: "Fish",
  sesame: "Sesame",
  mustard: "Mustard",
  mushroom: "Mushroom",
};

export const CUISINE_LIST = [
  "North Indian",
  "South Indian",
  "Chinese",
  "Street Food",
  "Seafood",
  "Biryani",
  "Healthy",
  "Desserts",
] as const;

const DIET_STRICTNESS: Record<Diet, number> = { nonveg: 0, eggetarian: 1, veg: 2, jain: 3 };

const ALLERGEN_ALIASES: Record<string, string[]> = {
  peanuts: ["peanut"],
  groundnut: ["peanut"],
  groundnuts: ["peanut"],
  nut: ["peanut", "tree_nut"],
  nuts: ["peanut", "tree_nut"],
  tree_nuts: ["tree_nut"],
  treenut: ["tree_nut"],
  treenuts: ["tree_nut"],
  cashew: ["tree_nut"],
  cashews: ["tree_nut"],
  almond: ["tree_nut"],
  almonds: ["tree_nut"],
  walnut: ["tree_nut"],
  walnuts: ["tree_nut"],
  pistachio: ["tree_nut"],
  pistachios: ["tree_nut"],
  milk: ["dairy"],
  lactose: ["dairy"],
  cheese: ["dairy"],
  paneer: ["dairy"],
  wheat: ["gluten"],
  eggs: ["egg"],
  soya: ["soy"],
  soybean: ["soy"],
  soybeans: ["soy"],
  prawn: ["shellfish"],
  prawns: ["shellfish"],
  shrimp: ["shellfish"],
  shrimps: ["shellfish"],
  crab: ["shellfish"],
  crabs: ["shellfish"],
  crustacean: ["shellfish"],
  crustaceans: ["shellfish"],
  seafood: ["shellfish", "fish"],
};

export function normalizeAllergens(list: string[]): string[] {
  const out = new Set<string>();
  for (const raw of list) {
    let k = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (!k || k === "none") continue;
    if (!ALLERGEN_ALIASES[k] && !(LABELLED_ALLERGENS as readonly string[]).includes(k) && k.endsWith("s")) {
      const one = k.slice(0, -1);
      if (ALLERGEN_ALIASES[one] || (LABELLED_ALLERGENS as readonly string[]).includes(one)) k = one;
    }
    for (const a of ALLERGEN_ALIASES[k] ?? [k]) out.add(a);
  }
  return [...out].sort();
}

export function formatAllergen(key: string): string {
  return ALLERGEN_LABELS[key] ?? key.replaceAll("_", " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export function parseBudgetCap(text: string): number | null {
  const t = text.toLowerCase();
  if (/\b(no|ignore|remove|forget|drop)\b[^.,;]{0,15}\b(limit|budget|cap)\b/.test(t)) return null;
  const re =
    /(?:\b(?:under|below|within|less than|max(?:imum)?(?: of)?|at most|up ?to|(?:not|no) more than|budget(?: is| of)?)|<)\s*(?:₹|rs\.?|inr|rupees)?\s*(\d[\d,]*)(?![\d,])(\s*k\b)?(?!\s*(?:-\s*)?(?:min|hour|hr|km|kilomet|people|person|guest|%|item|dish|cal|kcal|star))(\s*(?:₹|rs\.?|inr|rupees|bucks)?\s*(?:each|per|a (?:dish|piece|plate|person|head)|apiece))?/g;
  let cap: number | null = null;
  for (const m of t.matchAll(re)) {
    if (m[3]) continue;
    const n = Number(m[1].replaceAll(",", "")) * (m[2] ? 1000 : 1);
    if (n >= 20 && n <= 1_000_000) cap = n;
  }
  return cap;
}

export function parseEtaCap(text: string): number | null {
  const t = text.toLowerCase();
  if (/\bno (?:rush|hurry)\b|\btime (?:doesn't|does not|isn't|is not) (?:matter|an issue)\b|\bignore the time\b|\bany time is (?:fine|ok)/.test(t)) {
    return null;
  }
  const word: Record<string, number> = { "half an": 0.5, a: 1, an: 1, one: 1, two: 2 };
  const n = "(\\d{1,3}|half an|an?|one|two)";
  const unit = "\\s*-?\\s*(min(?:ute)?s?|hours?|hrs?)\\b";
  const res = [
    new RegExp(`(?:\\b(?:in|within|under|below|less than|max(?:imum)?(?: of)?|at most|up ?to|(?:no|not) more than)|<)\\s*(?:the next\\s+)?(?:about\\s+)?${n}${unit}(?!\\s*ago)`, "g"),
    new RegExp(`\\b${n}${unit}\\s+(?:is|are|would be)\\s+(?:fine|ok|okay|good)\\b`, "g"),
  ];
  let eta: number | null = null;
  for (const re of res) {
    for (const m of t.matchAll(re)) {
      const v = (word[m[1]] ?? Number(m[1])) * (m[2].startsWith("h") ? 60 : 1);
      if (v >= 5) eta = v;
    }
  }
  return eta;
}

const ALLERGEN_NAMES =
  "tree[ -]?nuts?|peanuts?|groundnuts?|nuts?|dairy|milk|lactose|gluten|wheat|soya?|soybeans?|eggs?|shellfish|fish|sesame|mustard|cashews?|almonds?|walnuts?|pistachios?";
const ALLERGY_ONLY =
  "|prawns?|shrimps?|crabs?|seafood|cheese|paneer|crustaceans?|mushrooms?|celery|lupin|coconut";

export function parseStatedAllergens(text: string): string[] {
  const t = text.toLowerCase().replaceAll("’", "'");
  const found: string[] = [];
  const all = (s: string, names: string) => found.push(...(s.match(new RegExp(`\\b(?:${names})\\b`, "g")) ?? []));
  for (const m of t.matchAll(/(\bnot\s+|n't\s+)?\b(?:allergic to|allergy to|allergies to|allergies?:|intolerant to)\s+([^.;!?]*?)(?=\bbut\b|\bso\b|[.;!?]|$)/g)) {
    if (!m[1]) all(m[2], ALLERGEN_NAMES + ALLERGY_ONLY);
  }
  for (const m of t.matchAll(new RegExp(`\\b(${ALLERGEN_NAMES}${ALLERGY_ONLY})[ -](?:allergy|allergies|intoleran\\w+)\\b`, "g"))) {
    found.push(m[1]);
  }
  for (const m of t.matchAll(new RegExp(`\\b(${ALLERGEN_NAMES})[ -]free\\b`, "g"))) {
    found.push(m[1]);
  }
  for (const m of t.matchAll(
    new RegExp(`\\b(?:no|without|avoid|can't (?:eat|have)|cannot (?:eat|have))\\s+(?:any\\s+)?((?:${ALLERGEN_NAMES})(?:\\s*(?:,|and|or|&)\\s*(?:no\\s+)?(?:${ALLERGEN_NAMES}))*)\\b`, "g"),
  )) {
    all(m[1], ALLERGEN_NAMES);
  }
  return normalizeAllergens(found);
}

const KNOWN_DISH_PHRASES = [
  "hyderabadi chicken biryani",
  "chicken biryani",
  "mutton biryani",
  "paneer biryani",
  "veg dum biryani",
  "egg biryani",
  "mysore masala dosa",
  "masala dosa",
  "plain dosa",
  "rava upma",
  "idli sambar",
  "medu vada",
  "lemon rice",
  "jeera rice",
  "paneer butter masala",
  "kadai paneer",
  "dal makhani",
  "butter chicken",
  "rogan josh",
  "chole bhature",
  "egg fried rice",
  "schezwan fried rice",
  "fried rice",
  "veg hakka noodles",
  "hakka noodles",
  "kung pao chicken",
  "veg manchurian",
  "chilli paneer",
  "prawn curry",
  "fish fry",
  "fish curry",
  "veg thali",
  "pav bhaji",
  "vada pav",
  "dabeli",
  "pani puri",
  "samosa chaat",
  "sprouts chaat",
  "quinoa salad",
  "millet khichdi",
  "grilled chicken bowl",
  "fruit custard",
  "gulab jamun",
  "rasmalai",
  "peanut chikki",
  "biryani",
  "dosa",
  "idli",
  "paneer",
  "noodles",
  "salad",
  "khichdi",
  "curry",
  "chaat",
].sort((a, b) => b.length - a.length);

const PREPARATION_PATTERNS: [RegExp, string][] = [
  [/\b(?:less|low|light|minimal|little)\s+masala\b/i, "Less masala"],
  [/\b(?:no|without)\s+masala\b/i, "No masala"],
  [/\b(?:extra|more|heavy)\s+masala\b/i, "Extra masala"],
  [/\b(?:less|low|light|minimal)\s+oil(?:y)?\b|\boil[- ]free\b|\bnot oily\b|\bnon[- ]greasy\b/i, "Less oil"],
  [/\b(?:less|low)\s+salt\b|\blow[- ]sodium\b/i, "Low sodium"],
  [/\b(?:less|low)\s+sugar\b|\bsugar[- ]free\b|\bno sugar\b/i, "Less sugar"],
  [/\b(?:no|without)\s+onion(?:s)?(?:\s+(?:or|and)\s+(?:no\s+)?garlic)?\b/i, "No onion/garlic"],
  [/\b(?:no|without)\s+garlic\b/i, "No garlic"],
  [/\bextra\s+crispy\b|\bcrispy\b/i, "Crispy"],
  [/\bsteamed\b/i, "Steamed"],
  [/\bgrilled\b/i, "Grilled"],
  [/\broasted\b/i, "Roasted"],
  [/\bhigh[- ]protein\b/i, "High protein"],
  [/\blow[- ]carb\b/i, "Low carb"],
  [/\bhome[- ]?style\b/i, "Home-style"],
];

const CUISINE_PATTERNS: [RegExp, string][] = [
  [/\bnorth indian\b/i, "North Indian"],
  [/\bsouth indian\b/i, "South Indian"],
  [/\bchinese\b/i, "Chinese"],
  [/\bstreet food\b/i, "Street Food"],
  [/\bseafood\b/i, "Seafood"],
  [/\bbiryani\b/i, "Biryani"],
  [/\bhealthy\b/i, "Healthy"],
  [/\bdesserts?\b|\bsweets?\b/i, "Desserts"],
];

const titleCase = (s: string) => s.replace(/\b\w/g, (c) => c.toUpperCase());

function parseQuantity(text: string): number | null {
  const t = text.toLowerCase();
  const numWord: Record<string, number> = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, dozen: 12 };
  const forPeople = /\bfor\s+(two|three|four|five|six|\d{1,2})\b/i.exec(t);
  if (forPeople) {
    const v = numWord[forPeople[1]] ?? Number(forPeople[1]);
    if (v >= 2 && v <= 50) return v;
  }
  const qtyDish = /\b(\d{1,2}|two|three|four|five|six|ten|dozen)\s+(?:plates?|portions?|bowls?|orders?|boxes?|pcs?|pieces?|paneer|chicken|mutton|egg|veg|masala|idli|dosa|biryani)/i.exec(t);
  if (qtyDish) {
    const v = numWord[qtyDish[1]] ?? Number(qtyDish[1]);
    if (v >= 2 && v <= 50) return v;
  }
  return null;
}

function parseSpice(text: string, searchArgs?: Record<string, unknown>): SpicePreference | null {
  const t = text.toLowerCase();
  if (/\b(?:not spicy|no spice|non[- ]spicy|less spicy|mild(?:ly)?(?: spiced)?|bland|gentle)\b/.test(t)) return "mild";
  if (/\b(?:medium[- ]spic\w*|moderate(?:ly)? spic\w*)\b/.test(t)) return "medium";
  if (/\b(?:extra spicy|very spicy|spicy|fiery|hot and spicy|hot)\b/.test(t) && !/\bnot hot\b/.test(t)) return "spicy";
  if (typeof searchArgs?.min_spice === "number" && searchArgs.min_spice >= 4) return "spicy";
  if (typeof searchArgs?.max_spice === "number" && searchArgs.max_spice <= 1) return "mild";
  if (/\blight\b/.test(t)) return "mild";
  return null;
}

function parseDietIntent(text: string, searchArgs?: Record<string, unknown>): { stricter: Diet | null; stated: Diet | null } {
  const t = text.toLowerCase();
  let stated: Diet | null = null;
  if (/\bjain\b/.test(t)) stated = "jain";
  else if (/\b(?:non[- ]?veg(?:etarian)?|chicken|mutton|fish|prawn|shrimp|meat)\b/.test(t)) stated = "nonveg";
  else if (/\beggetarian\b/.test(t)) stated = "eggetarian";
  else if (/\b(?:veg(?:etarian)?|pure veg|meatless)\b/.test(t)) stated = "veg";

  const argDiet = typeof searchArgs?.diet === "string" && searchArgs.diet in DIET_STRICTNESS ? (searchArgs.diet as Diet) : null;
  const stricter = argDiet && (!stated || DIET_STRICTNESS[argDiet] > DIET_STRICTNESS[stated]) ? argDiet : stated;
  return { stricter, stated };
}

function parseMealType(text: string): MealType | null {
  const t = text.toLowerCase();
  if (/\bdesserts?\b|\bsweets?\b/.test(t)) return "dessert";
  if (/\blight\b/.test(t)) return "light";
  if (/\bbreakfast\b/.test(t)) return "breakfast";
  if (/\blunch\b/.test(t)) return "lunch";
  if (/\bdinner\b/.test(t)) return "dinner";
  if (/\bsnacks?\b/.test(t)) return "snack";
  return null;
}

function parseRestaurantName(text: string, searchArgs?: Record<string, unknown>, searchedRestaurant?: string | null): string | null {
  if (searchedRestaurant) return searchedRestaurant;
  const fromMatch = /\b(?:from|at)\s+([A-Z][a-z]+(?: [A-Z][a-z]+)+\s+\d+)\b/.exec(text);
  if (fromMatch) return fromMatch[1];
  const bareMatch = /\b([A-Z][a-z]+ [A-Z][a-z]+ \d+)\b/.exec(text);
  if (bareMatch) return bareMatch[1];
  if (typeof searchArgs?.query === "string" && /^[A-Z][a-z]+ [A-Z][a-z]+ \d+$/.test(searchArgs.query.trim())) {
    return searchArgs.query.trim();
  }
  return null;
}

function parseDishName(text: string, searchArgs?: Record<string, unknown>): string | null {
  if (typeof searchArgs?.dish === "string" && searchArgs.dish.trim()) {
    return titleCase(searchArgs.dish.trim());
  }
  const lower = text.toLowerCase();
  for (const phrase of KNOWN_DISH_PHRASES) {
    if (new RegExp(`\\b${phrase.replace(/\s+/g, "\\s+")}s?\\b`, "i").test(lower)) {
      return titleCase(phrase);
    }
  }
  return null;
}

function parseCuisine(text: string, searchArgs?: Record<string, unknown>, hasNamedRestaurant = false): string | null {
  if (typeof searchArgs?.cuisine === "string" && searchArgs.cuisine.trim() && !hasNamedRestaurant) {
    return searchArgs.cuisine.trim();
  }
  for (const [re, name] of CUISINE_PATTERNS) {
    if (re.test(text)) return name;
  }
  return null;
}

export function extractRequirements(
  text: string,
  profile: Profile,
  context?: {
    searchArgs?: Record<string, unknown>;
    searchedRestaurant?: string | null;
    limitsApplied?: { max_price: number | null; max_eta_minutes: number | null; avoid_allergens: string[] };
  },
): ExtractedRequirements {
  const args = context?.searchArgs;
  const profileAllergens = normalizeAllergens(profile.allergens);
  const statedAllergens = parseStatedAllergens(text);
  const limitAllergens = normalizeAllergens(context?.limitsApplied?.avoid_allergens ?? []);
  const allergens = normalizeAllergens([...profileAllergens, ...statedAllergens, ...limitAllergens]);

  const { stricter, stated } = parseDietIntent(text, args);
  // Hard diet is ALWAYS at least as strict as profile.diet; never silently loosened.
  const hardDiet: Diet =
    stricter && DIET_STRICTNESS[stricter] > DIET_STRICTNESS[profile.diet] ? stricter : profile.diet;
  const preferredDiet: Diet | null = stated && DIET_STRICTNESS[stated] <= DIET_STRICTNESS[hardDiet] ? stated : null;

  const textCap = parseBudgetCap(text);
  const argCap = typeof args?.max_price === "number" ? args.max_price : null;
  const appliedCap = context?.limitsApplied?.max_price ?? null;
  const capCandidates = [textCap, argCap, appliedCap].filter((x): x is number => typeof x === "number" && x > 0);
  const maxBudget = capCandidates.length ? Math.min(...capCandidates) : null;

  const textEta = parseEtaCap(text);
  const argEta = typeof args?.max_eta_minutes === "number" ? args.max_eta_minutes : null;
  const appliedEta = context?.limitsApplied?.max_eta_minutes ?? null;
  const etaCandidates = [textEta, argEta, appliedEta].filter((x): x is number => typeof x === "number" && x > 0);
  const maxEta = etaCandidates.length ? Math.min(...etaCandidates) : null;

  const restaurantName = parseRestaurantName(text, args, context?.searchedRestaurant);
  const requestedDish = parseDishName(text, args);
  const cuisine = parseCuisine(text, args, Boolean(restaurantName));
  const spicePreference = parseSpice(text, args);
  const mealType = parseMealType(text);
  const quantity = parseQuantity(text);

  const preparationPreferences: string[] = [];
  for (const [re, label] of PREPARATION_PATTERNS) {
    if (re.test(text) && !preparationPreferences.includes(label)) preparationPreferences.push(label);
  }

  return {
    rawText: text,
    hard: {
      diet: hardDiet,
      allergens,
      profileAllergens,
      maxBudget,
      maxEta,
      city: profile.city,
      mustBeOpen: true,
      dishAvailable: true,
      restaurantName,
    },
    soft: {
      requestedDish,
      cuisine,
      spicePreference,
      preparationPreferences,
      budgetPreference: maxBudget ?? profile.budget ?? null,
      preferredDiet,
      mealType,
      quantity,
    },
  };
}

/** Converts edited requirements into real backend GET /api/restaurants query parameters. */
export function requirementsToSearchParams(req: ExtractedRequirements, profile: Profile): SearchParams {
  const params: SearchParams = { limit: 12 };
  if (req.hard.restaurantName) params.query = req.hard.restaurantName;
  else if (req.soft.cuisine) params.cuisine = req.soft.cuisine;
  if (req.soft.requestedDish) params.dish = req.soft.requestedDish;
  // Pass diet if stricter than profile
  if (DIET_STRICTNESS[req.hard.diet] > DIET_STRICTNESS[profile.diet]) params.diet = req.hard.diet;
  if (req.hard.maxBudget !== null) params.max_price = req.hard.maxBudget;
  if (req.hard.maxEta !== null) params.max_eta_minutes = req.hard.maxEta;
  if (req.soft.spicePreference === "spicy") params.min_spice = 4;
  else if (req.soft.spicePreference === "mild") params.max_spice = 1;
  else if (req.soft.spicePreference === "medium") {
    params.min_spice = 2;
    params.max_spice = 3;
  }
  const extraAllergens = req.hard.allergens.filter((a) => !profile.allergens.includes(a));
  if (extraAllergens.length) params.avoid_allergens = extraAllergens;
  return params;
}
