// Applies the numbered SQL files in db/migrations/ in order, once each.
//
//   npm run migrate                 -> uses DATABASE_URL from .dev.vars (the dev branch)
//   DATABASE_URL=... npm run migrate -> uses that database instead (e.g. the step-05 branch)
//
// It keeps a table, public.schema_migrations, listing the files that already
// ran, so running it twice does nothing the second time. Each file runs inside
// a transaction: if any statement fails, the whole file is rolled back and
// nothing from it is saved.
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { setting, hostOf } from "./env.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const url = setting("DATABASE_URL");
const client = new pg.Client({ connectionString: url });
await client.connect();

try {
  console.log(`Migrating ${hostOf(url)}`);

  await client.query(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      name       text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
  const done = new Set((await client.query("SELECT name FROM public.schema_migrations")).rows.map((r) => r.name));

  const dir = join(root, "db", "migrations");
  const files = readdirSync(dir).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort();
  let applied = 0;
  for (const file of files) {
    if (done.has(file)) continue;
    const sql = readFileSync(join(dir, file), "utf8");
    process.stdout.write(`  applying ${file} ... `);
    await client.query("BEGIN");
    try {
      await client.query(sql);
      await client.query("INSERT INTO public.schema_migrations (name) VALUES ($1)", [file]);
      await client.query("COMMIT");
      console.log("done");
      applied++;
    } catch (error) {
      await client.query("ROLLBACK");
      console.log("FAILED (rolled back)");
      throw error;
    }
  }
  console.log(applied ? `${applied} migration(s) applied.` : "Nothing to apply: already up to date.");
} finally {
  await client.end();
}
