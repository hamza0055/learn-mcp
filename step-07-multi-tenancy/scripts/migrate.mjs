// Applies the numbered SQL files in db/migrations/ in order, once each.
//
//   npm run migrate                  -> DATABASE_URL from .dev.vars (the dev branch's shared database)
//   npm run migrate:all              -> EVERY tenant database in db/tenant-databases.json
//                                       (shared + each dedicated company), one after another
//   $env:DATABASE_URL="..."; npm run migrate:all  -> the same, on another branch (e.g. step-07)
//
// It keeps a table, public.schema_migrations, in each database, listing the
// files that already ran there, so running it twice does nothing the second
// time, and a database that was behind catches up. Each file runs inside a
// transaction: if any statement fails, the whole file is rolled back.
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { setting, hostOf } from "./env.mjs";
import { TENANT_DATABASES, withDatabase } from "./tenant-databases.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const base = setting("DATABASE_URL");
const all = process.argv.includes("--all");
const targets = all ? TENANT_DATABASES.map((t) => ({ name: t.name, url: withDatabase(base, t.database) })) : [{ name: "this", url: base }];

for (const target of targets) await migrate(target.name, target.url);

async function migrate(name, url) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();

  try {
    console.log(`Migrating ${name} database: ${hostOf(url)}${new URL(url).pathname}`);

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
}
