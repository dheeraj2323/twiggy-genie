// Embedded PostgreSQL helper: a real PostgreSQL server from npm, no Docker needed.
import EmbeddedPostgres from "embedded-postgres";
import { existsSync } from "node:fs";
import path from "node:path";

export function makePg({ dir, port, password, quiet = true }) {
  const databaseDir = path.resolve(dir);
  const logs = [];
  const keep = (m) => { logs.push(String(m)); if (logs.length > 50) logs.shift(); if (!quiet) console.log(String(m).trimEnd()); };
  const pg = new EmbeddedPostgres({
    databaseDir, port, user: "twiggy", password, persistent: true,
    authMethod: "scram-sha-256", autoRehydrateSymlinks: true,
    initdbFlags: ["--encoding=UTF8", "--locale=C"],
    postgresFlags: ["-c", "listen_addresses=127.0.0.1"],
    onLog: keep, onError: keep,
  });
  return {
    async start(database) {
      try {
        if (!existsSync(path.join(databaseDir, "PG_VERSION"))) await pg.initialise();
        await pg.start();
        const c = pg.getPgClient("postgres", "127.0.0.1");
        await c.connect();
        const { rowCount } = await c.query("select 1 from pg_database where datname=$1", [database]);
        await c.end();
        if (!rowCount) await pg.createDatabase(database);
      } catch (e) {
        throw new Error(`Embedded PostgreSQL failed to start: ${e?.message ?? e}\n${logs.join("")}`);
      }
    },
    stop: () => pg.stop(),
  };
}
