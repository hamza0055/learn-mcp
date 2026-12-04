// Run SQL against the dev branch (DATABASE_URL in .dev.vars) and print the
// results as tables. Used to explore the data and show anomalies:
//   node scripts/sql.mjs path/to/file.sql
// Statements are separated by a line that contains only "-- ;".
// Each statement's result is printed with its leading comment as a title.
import { readFileSync } from "node:fs";
import { Pool, neonConfig } from "@neondatabase/serverless";

neonConfig.webSocketConstructor = WebSocket;
const url =
  process.env.DATABASE_URL ??
  readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
    .split(/\r?\n/)
    .find((l) => l.startsWith("DATABASE_URL="))
    ?.slice("DATABASE_URL=".length)
    .trim();
const pool = new Pool({ connectionString: url });
const client = await pool.connect();
try {
  const parts = readFileSync(process.argv[2], "utf8").split(/^-- ;\s*$/m).map((s) => s.trim()).filter(Boolean);
  for (const part of parts) {
    const title = part.split("\n").filter((l) => l.startsWith("--")).map((l) => l.slice(2).trim()).join(" ");
    try {
      const res = await client.query(part);
      const results = Array.isArray(res) ? res : [res];
      const last = results[results.length - 1];
      if (title) console.log(`\n== ${title}`);
      if (last.rows?.length) console.table(last.rows);
      else console.log(`(${last.command} ${last.rowCount ?? ""})`);
    } catch (error) {
      console.log(`\n== ${title}\nERROR: ${error.message}`);
      await client.query("ROLLBACK").catch(() => {});
    }
  }
} finally {
  client.release();
  await pool.end();
}
