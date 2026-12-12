// Loads a sample company's data (scripts/sample-data.mjs) into a real company,
// so a signed-in user of that company has products, suppliers and stock.
//
//   npm run seed -- <orgId> hardware                      -> the dev branch (.dev.vars)
//   $env:DATABASE_URL="..."; npm run seed -- <orgId> grocery  -> another branch (staging, main)
//
// Get <orgId> from the whoami tool while signed in. Runs as the OWNER role
// from this computer (the Worker never seeds). One transaction: all or
// nothing. A company that already has products is left alone.
import pg from "pg";
import { setting, hostOf } from "./env.mjs";
import { loadProfile, PROFILES } from "./sample-data.mjs";

const [orgId, profile = "hardware"] = process.argv.slice(2);
if (!orgId || !/^[A-Za-z0-9_-]{8,64}$/.test(orgId) || !PROFILES[profile]) {
  console.error(`Usage: npm run seed -- <orgId> <${Object.keys(PROFILES).join("|")}>   (orgId from the whoami tool)`);
  process.exit(1);
}

const url = setting("DATABASE_URL");
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  console.log(`Seeding company ${orgId} with the "${profile}" sample on ${hostOf(url)}`);
  await client.query("BEGIN");
  const result = await loadProfile(async (text, values) => (await client.query(text, values)).rows, orgId, profile);
  await client.query("COMMIT");
  console.log(result.skipped ? "This company already has products: nothing changed." : `Done: ${result.suppliers} suppliers, ${result.products} products with opening stock.`);
} catch (error) {
  await client.query("ROLLBACK");
  throw error;
} finally {
  await client.end();
}
