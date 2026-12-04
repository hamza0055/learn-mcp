// Copies the demo company's sample data (org_id = 'demo') into a real company,
// so a signed-in user of that company sees sales data in Claude and ChatGPT.
//
//   npm run seed -- <orgId>                  -> into the dev branch (.dev.vars)
//   DATABASE_URL=... npm run seed -- <orgId> -> into another branch (e.g. step-05)
//
// Get <orgId> from the whoami tool ("company ... ") while signed in.
// Safe to run twice: rows that already exist are skipped (ON CONFLICT DO NOTHING).
// All five tables are copied in ONE transaction: all or nothing.
import { readFileSync } from "node:fs";
import { Pool, neonConfig } from "@neondatabase/serverless";

const orgId = process.argv[2];
if (!orgId || orgId === "demo" || !/^[A-Za-z0-9_-]{8,64}$/.test(orgId)) {
  console.error("Usage: npm run seed -- <orgId>   (your company id from the whoami tool)");
  process.exit(1);
}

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

// Same columns in each table; parents before children so foreign keys hold.
const tables = {
  categories: "category_id, name",
  products: "product_id, name, category_id, price",
  customers: "customer_id, name, email, city",
  orders: "order_id, customer_id, order_date",
  order_items: "order_id, line_no, product_id, quantity, unit_price",
};

try {
  console.log(`Seeding company ${orgId} on ${new URL(url).host}`);
  await client.query("BEGIN");
  for (const [table, cols] of Object.entries(tables)) {
    // $1 is a parameter: the org id is sent separately from the SQL text.
    const res = await client.query(
      `INSERT INTO public.${table} (org_id, ${cols})
       SELECT $1, ${cols} FROM public.${table} WHERE org_id = 'demo'
       ON CONFLICT DO NOTHING`,
      [orgId],
    );
    console.log(`  ${table}: ${res.rowCount} row(s) copied`);
  }
  await client.query("COMMIT");
  console.log("Done.");
} catch (error) {
  await client.query("ROLLBACK");
  throw error;
} finally {
  client.release();
  await pool.end();
}
