import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { ROOT } from "./config.ts";

export type Db = pg.Pool | pg.PoolClient;
export const makePool = (connectionString: string) => {
  const pool = new pg.Pool({ connectionString, max: 10 });
  pool.on("error", (e) => console.error("Idle database connection error:", e.message));
  return pool;
};
export async function tx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("begin");
    const r = await fn(c);
    await c.query("commit");
    return r;
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally { c.release(); }
}
export async function migrate(pool: pg.Pool): Promise<string[]> {
  const dir = path.join(ROOT, "apps/server/migrations");
  return tx(pool, async (c) => {
    await c.query("select pg_advisory_xact_lock(748201)");
    await c.query("create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())");
    const done = new Set((await c.query("select name from schema_migrations")).rows.map((r) => r.name));
    const applied: string[] = [];
    for (const f of (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort()) {
      if (done.has(f)) continue;
      await c.query(await readFile(path.join(dir, f), "utf8"));
      await c.query("insert into schema_migrations(name) values ($1)", [f]);
      applied.push(f);
    }
    return applied;
  });
}
