// Cuisine photos are for restaurant cards. Dish photos must match the actual catalogue name.
const CUISINE_IMAGES: Record<string, string> = {
  biryani: "/images/biryani.jpg",
  south_indian: "/images/south_indian.jpg",
  north_indian: "/images/north_indian.jpg",
  chinese: "/images/chinese.jpg",
  street_food: "/images/street_food.jpg",
  seafood: "/images/seafood.jpg",
  healthy: "/images/healthy.jpg",
  desserts: "/images/desserts.jpg",
};

export function cuisineImage(cuisine: string): string {
  const key = cuisine.toLowerCase().replace(/\s+/g, "_");
  return CUISINE_IMAGES[key] ?? CUISINE_IMAGES.north_indian;
}

const DISH_PHOTOS = new Set([
  "aloo-paratha", "bhel-puri", "butter-chicken", "chettinad-chicken",
  "chicken-kathi-roll", "chilli-paneer", "chocolate-brownie", "chole-bhature",
  "crab-masala", "dabeli", "dal-makhani", "egg-biryani",
  "egg-fried-rice", "fish-fry", "fruit-custard", "grilled-chicken-bowl",
  "gulab-jamun", "hyderabadi-chicken-biryani", "idli-sambar", "jeera-rice",
  "kadai-paneer", "kung-pao-chicken", "lemon-rice", "masala-dosa",
  "medu-vada", "millet-khichdi", "mutton-biryani", "mysore-masala-dosa",
  "paneer-biryani", "paneer-butter-masala", "paneer-tikka-salad", "pani-puri",
  "pav-bhaji", "peanut-chikki", "prawn-curry", "quinoa-salad",
  "rasmalai", "rava-upma", "rogan-josh", "schezwan-fried-rice",
  "sprouts-chaat", "vada-pav", "veg-dum-biryani", "veg-hakka-noodles",
  "veg-manchurian", "veg-thali",
]);

// Only drop known portion/region suffixes. Do not guess a dish from cuisine or a substring.
export function dishImage(dishName: string, _cuisine?: string): string | null {
  const slug = dishName.trim().toLowerCase()
    .replace(/(?:\s*\((?:regular|large|special|combo|coastal)\))+$/, "")
    .replace(/\s+/g, "-");
  return DISH_PHOTOS.has(slug) ? "/images/dishes/" + slug + ".jpg" : null;
}

export function priceBandLabel(band?: number): string | null {
  if (!band || band < 1) return null;
  if (band === 1) return "₹ · Budget-friendly";
  if (band === 2) return "₹₹ · Moderate";
  return "₹₹₹ · Premium";
}
