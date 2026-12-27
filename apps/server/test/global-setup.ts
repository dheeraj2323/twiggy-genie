// Real PostgreSQL on a throwaway directory and port, never the development database.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestProject } from "vitest/node";
// @ts-ignore plain JS helper
import { makePg } from "../../../scripts/pg.mjs";
import { makePool, migrate } from "../src/db.ts";
import { seed } from "../src/seed.ts";
declare module "vitest" { interface ProvidedContext { dbUrl: string } }
export default async function (project: TestProject) {
  const dir = mkdtempSync(path.join(tmpdir(), "twiggy-test-")), port = Number(process.env.TEST_PG_PORT ?? 5436);
  const pg = makePg({ dir: path.join(dir, "data"), port, password: "test-only" });
  await pg.start("twiggy_test");
  const url = `postgres://twiggy:test-only@127.0.0.1:${port}/twiggy_test`, pool = makePool(url);
  await migrate(pool); await seed(pool); await pool.end();
  project.provide("dbUrl", url);
  return async () => { await pg.stop(); rmSync(dir, { recursive: true, force: true }); };
}
