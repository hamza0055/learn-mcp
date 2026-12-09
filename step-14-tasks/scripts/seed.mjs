// Copies the demo company's sample data (org_id = 'demo') into a real company,
// so a signed-in user of that company sees sales data in Claude and ChatGPT.
//
//   npm run seed -- <orgId>                  -> into the dev branch (.dev.vars)
//   DATABASE_URL=... npm run seed -- <orgId> -> into another branch (e.g. step-05)
//   npm run seed -- <orgId> --tenant-db enterprise
//                                            -> into a dedicated company's own database
//                                               (a name from db/tenant-databases.json)
//
// Get <orgId> from the whoami tool ("company ... ") while signed in.
// Safe to run twice: rows that already exist are skipped (ON CONFLICT DO NOTHING).
// All five tables are copied in ONE transaction: all or nothing.
import pg from "pg";
import { setting, hostOf } from "./env.mjs";
import { TENANT_DATABASES, withDatabase } from "./tenant-databases.mjs";
const orgId = process.argv[2];
if (!orgId || orgId === "demo" || !/^[A-Za-z0-9_-]{8,64}$/.test(orgId)) {
  console.error("Usage: npm run seed -- <orgId>   (your company id from the whoami tool)");
  process.exit(1);
}

const tenantDbName = process.argv.includes("--tenant-db") ? process.argv[process.argv.indexOf("--tenant-db") + 1] : "shared";
const tenantDb = TENANT_DATABASES.find((t) => t.name === tenantDbName);
if (!tenantDb) {
  console.error(`Unknown tenant database "${tenantDbName}". Known: ${TENANT_DATABASES.map((t) => t.name).join(", ")}`);
  process.exit(1);
}
const url = withDatabase(setting("DATABASE_URL"), tenantDb.database);
const client = new pg.Client({ connectionString: url });
await client.connect();


// Same columns in each table; parents before children so foreign keys hold.
const tables = {
  categories: "category_id, name",
  products: "product_id, name, category_id, price, description, sku",
  customers: "customer_id, name, email, city",
  orders: "order_id, customer_id, order_date",
  order_items: "order_id, line_no, product_id, quantity, unit_price",
};

try {
  console.log(`Seeding company ${orgId} on ${hostOf(url)}${new URL(url).pathname}`);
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
  await client.end();
}
