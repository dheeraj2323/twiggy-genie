import { inject } from "vitest";
import { ManualClock } from "../src/clock.ts";
import { readConfig, type Config } from "../src/config.ts";
import { makePool } from "../src/db.ts";
import { AppError } from "../src/errors.ts";
import { createServices } from "../src/services.ts";
import type { NewProfile } from "../src/domain/auth.ts";
export const DINNER = "2026-12-22T20:00:00+05:30"; // every open restaurant is within hours
export function setup(over: Partial<Config> = {}) {
  const pool = makePool(inject("dbUrl")), clock = new ManualClock(DINNER);
  const s = createServices(pool, clock, { ...readConfig({}), RATE_LIMITS: "off", ...over });
  const user = async (p: Partial<NewProfile> = {}) => s.auth.authenticate(await s.auth.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", ...p }));
  const dish = async (where: string, params: unknown[] = []) => {
    const r = (await pool.query(`select d.id, d.price, d.name, d.restaurant_id from dishes d join restaurants r on r.id=d.restaurant_id where ${where} order by d.id limit 1`, params)).rows[0];
    if (!r) throw new Error(`no fixture dish for ${where}`);
    return r as { id: string; price: number; name: string; restaurant_id: string };
  };
  return { pool, clock, s, user, dish };
}
export async function codeOf(p: Promise<unknown>): Promise<string> {
  try { await p; return "OK"; } catch (e) { if (e instanceof AppError) return e.code; throw e; }
}
