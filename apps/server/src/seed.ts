import { readFile } from "node:fs/promises";
import path from "node:path";
import type pg from "pg";
import { ROOT } from "./config.ts";
import { tx } from "./db.ts";

const DATA = path.join(ROOT, "data/twiggy_genie_v1");
/** Loads the dataset (read-only) into the catalogue. Safe to run repeatedly. */
export async function seed(pool: pg.Pool) {
  const restaurants = JSON.parse(await readFile(path.join(DATA, "restaurants.json"), "utf8"));
  const dishes = JSON.parse(await readFile(path.join(DATA, "dishes.json"), "utf8"));
  if (restaurants.length !== 120 || dishes.length !== 3000)
    throw new Error(`Unexpected dataset size: ${restaurants.length} restaurants, ${dishes.length} dishes`);
  await tx(pool, async (c) => {
    await c.query(`insert into restaurants
      select id,name,city,cuisine,description,lat,lng,rating,open_hours,is_open,price_band from json_populate_recordset(null::restaurants,$1::json)
      on conflict (id) do update set name=excluded.name, city=excluded.city, cuisine=excluded.cuisine, description=excluded.description,
        lat=excluded.lat, lng=excluded.lng, rating=excluded.rating, open_hours=excluded.open_hours, is_open=excluded.is_open, price_band=excluded.price_band`, [JSON.stringify(restaurants)]);
    await c.query(`insert into dishes(id,restaurant_id,name,veg_type,jain_friendly,spice_level,allergens,price,prep_minutes,rating)
      select id,restaurant_id,name,veg_type,jain_friendly,spice_level,allergens,price,prep_minutes,rating from json_populate_recordset(null::dishes,$1::json)
      on conflict (id) do update set restaurant_id=excluded.restaurant_id, name=excluded.name, veg_type=excluded.veg_type, jain_friendly=excluded.jain_friendly,
        spice_level=excluded.spice_level, allergens=excluded.allergens, price=excluded.price, prep_minutes=excluded.prep_minutes, rating=excluded.rating`, [JSON.stringify(dishes)]);
  });
  return { restaurants: restaurants.length, dishes: dishes.length };
}
