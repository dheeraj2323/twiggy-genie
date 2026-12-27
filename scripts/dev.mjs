// Starts embedded PostgreSQL (unless DATABASE_URL is set), the API/MCP server and the web app. Ctrl+C stops only these.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { makePg } from "./pg.mjs";
if (!existsSync(".env")) { console.error("No .env found. Run: npm run setup"); process.exit(1); }
process.loadEnvFile(".env");
if (process.argv.includes("--eval")) { // fixed evening clock so every open restaurant is within its hours; all rules stay strict
  process.env.TEST_CLOCK_START = `${new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10)}T20:00:00+05:30`;
  process.env.RATE_LIMITS = "off"; process.env.HOURS_MODE = "strict";
}
const noWeb = process.argv.includes("--no-web"), own = !process.env.DATABASE_URL, pgPort = Number(process.env.PG_PORT || 5434), port = Number(process.env.PORT || 4001);
const free = (p) => new Promise((ok) => { const s = createServer().once("error", () => ok(false)).once("listening", () => s.close(() => ok(true))).listen(p, "127.0.0.1"); });
for (const p of [...(own ? [pgPort] : []), port, ...(noWeb ? [] : [3001])]) if (!(await free(p))) { console.error(`Port ${p} is already in use. Nothing was started.`); process.exit(1); }
let pg;
if (own) { pg = makePg({ dir: ".pgdata", port: pgPort, password: process.env.PG_PASSWORD }); await pg.start("twiggy_genie_claude"); console.log(`PostgreSQL ready on ${pgPort}`); }
const kids = [spawn(process.execPath, ["apps/server/src/main.ts"], { stdio: "inherit" })];
if (!noWeb) kids.push(spawn(process.execPath, ["node_modules/vite/bin/vite.js", "apps/web"], { stdio: "inherit" }));
let stopping = false;
async function stop(code = 0) {
  if (stopping) return; stopping = true;
  await Promise.all(kids.map((k) => new Promise((r) => { if (k.exitCode !== null) return r(); k.once("exit", r); k.kill("SIGTERM"); })));
  await pg?.stop(); process.exit(code);
}
for (const k of kids) k.once("exit", (c) => stop(c ?? 1));
process.on("SIGINT", () => stop()); process.on("SIGTERM", () => stop());
