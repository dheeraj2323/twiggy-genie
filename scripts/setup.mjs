import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
if (existsSync(".env")) console.log(".env already exists; left unchanged");
else {
  writeFileSync(".env", readFileSync(".env.example", "utf8").replace("PG_PASSWORD=change-me", `PG_PASSWORD=${randomBytes(18).toString("hex")}`), { mode: 0o600 });
  console.log("Created .env. Add your GEMINI_API_KEY to it yourself.");
}
