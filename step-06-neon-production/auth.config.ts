// Used ONLY by the Better Auth CLI to generate the D1 schema:
//   npx auth generate --config auth.config.ts --output migrations/0001_better_auth.sql
// The real Worker builds its auth with createAuth(env) in src/auth.ts.
import { betterAuth } from "better-auth";
import { DatabaseSync } from "node:sqlite";
import { buildAuthOptions } from "./src/auth";

export const auth = betterAuth(
  buildAuthOptions({
    // An empty in-memory SQLite database (same SQL dialect as D1), so the CLI
    // writes the full CREATE TABLE schema.
    database: new DatabaseSync(":memory:"),
    baseURL: "http://localhost:8788",
    secret: "cli-only-placeholder-secret-not-used-at-runtime",
  }).options,
);
