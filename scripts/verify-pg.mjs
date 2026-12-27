// Proves startup, persistence and restart behaviour on a throwaway data directory.
import { makePg } from "./pg.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
const dir = path.join(mkdtempSync(path.join(tmpdir(), "twiggy-pg-")), "data");
const port = Number(process.env.VERIFY_PG_PORT ?? 5434), password = "verify-only";
const q = async (sql) => { const c = new pg.Client({ host: "127.0.0.1", port, user: "twiggy", password, database: "verify" }); await c.connect(); try { return (await c.query(sql)).rows; } finally { await c.end(); } };
try {
  for (let i = 1; i <= 3; i++) {
    const s = makePg({ dir, port, password }); await s.start("verify");
    if (i === 1) { console.log((await q("select version()"))[0].version); await q("create table t(n int)"); }
    await q(`insert into t values (${i})`);
    const n = (await q("select count(*)::int n from t"))[0].n;
    if (n !== i) throw new Error(`expected ${i} rows, got ${n}`);
    console.log(`start ${i}: ${n} row(s) present`);
    await s.stop();
  }
  console.log("OK: startup, persistence and restart verified");
} finally { rmSync(path.dirname(dir), { recursive: true, force: true }); }
