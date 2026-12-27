// Local optimized editorial Indian food photography mapped by cuisine and dish keywords.
// Served from static assets in apps/web/public/images/ (640x360, 16:9, offline-safe, zero CLS).
// Every image remains explicitly labelled "Illustrative" in the UI so it never implies an exact restaurant kitchen photo.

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

export function dishImage(dishName: string, cuisine?: string): string {
  const lower = dishName.toLowerCase();
  let key = cuisine?.toLowerCase().replace(/\s+/g, "_") ?? "north_indian";
  if (/biryani|pulao/.test(lower)) key = "biryani";
  else if (/dosa|idli|vada|upma|sambar|lemon rice/.test(lower)) key = "south_indian";
  else if (/noodle|fried rice|manchurian|kung pao|chilli|schezwan/.test(lower)) key = "chinese";
  else if (/pav|dabeli|puri|samosa|chaat/.test(lower)) key = "street_food";
  else if (/fish|prawn|coastal|seafood/.test(lower)) key = "seafood";
  else if (/salad|quinoa|millet|sprouts|bowl|khichdi/.test(lower)) key = "healthy";
  else if (/gulab|rasmalai|custard|chikki|kheer|halwa/.test(lower)) key = "desserts";
  else if (/paneer|dal|rogan|butter chicken|chole|jeera rice/.test(lower)) key = "north_indian";

  return CUISINE_IMAGES[key] ?? CUISINE_IMAGES.north_indian;
}

export function priceBandLabel(band?: number): string | null {
  if (!band || band < 1) return null;
  if (band === 1) return "₹ · Budget-friendly";
  if (band === 2) return "₹₹ · Moderate";
  return "₹₹₹ · Premium";
}
