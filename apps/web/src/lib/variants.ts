// Pure helper for grouping menu dishes that share a base name across catalog variants
// (e.g. "Veg Dum Biryani", "Veg Dum Biryani (Regular)", "Veg Dum Biryani (Large)", "Veg Dum Biryani (Special)").
// Always preserves each variant's exact dish_id, name, price, and metadata without fabricating anything.
import type { Dish } from "../api.ts";

export interface DishVariantOption {
  dish: Dish;
  label: string;
}

export interface DishGroup {
  key: string;
  baseName: string;
  variants: DishVariantOption[];
}

export function parseDishVariant(name: string): { baseName: string; variant: string | null } {
  const m = /^(.+?)\s*\(([^)]+)\)\s*$/.exec(name.trim());
  if (!m) return { baseName: name.trim(), variant: null };
  return { baseName: m[1].trim(), variant: m[2].trim() };
}

export function groupDishVariants(dishes: Dish[]): DishGroup[] {
  const map = new Map<string, { baseName: string; items: { dish: Dish; variant: string | null }[] }>();

  for (const dish of dishes) {
    const { baseName, variant } = parseDishVariant(dish.name);
    const key = baseName.toLowerCase();
    const existing = map.get(key);
    if (existing) existing.items.push({ dish, variant });
    else map.set(key, { baseName, items: [{ dish, variant }] });
  }

  const groups: DishGroup[] = [];
  for (const [key, { baseName, items }] of map) {
    // Disambiguate identical variant labels on the same menu (e.g. two "Rava Upma" entries at different prices/spice)
    const labelCounts = new Map<string, number>();
    for (const item of items) {
      const baseLabel = item.variant ?? "Standard";
      labelCounts.set(baseLabel, (labelCounts.get(baseLabel) ?? 0) + 1);
    }

    const seen = new Map<string, number>();
    const variants: DishVariantOption[] = items.map((item) => {
      const baseLabel = item.variant ?? "Standard";
      const total = labelCounts.get(baseLabel) ?? 1;
      const idx = (seen.get(baseLabel) ?? 0) + 1;
      seen.set(baseLabel, idx);
      const label = total > 1 ? `${baseLabel} #${idx}` : baseLabel;
      return { dish: item.dish, label };
    });

    // Sort variants: orderable first, then Standard/Regular before larger/special variants, then price asc
    const orderRank = (lbl: string) => {
      const l = lbl.toLowerCase();
      if (l.startsWith("standard")) return 0;
      if (l.startsWith("regular")) return 1;
      if (l.startsWith("large")) return 2;
      if (l.startsWith("special")) return 3;
      if (l.startsWith("combo")) return 4;
      return 5;
    };
    variants.sort(
      (a, b) =>
        Number(b.dish.orderable !== false) - Number(a.dish.orderable !== false) ||
        orderRank(a.label) - orderRank(b.label) ||
        a.dish.price - b.dish.price,
    );

    groups.push({ key, baseName, variants });
  }

  return groups;
}
