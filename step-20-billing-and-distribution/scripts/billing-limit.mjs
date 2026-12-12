// Step 20: sets (or clears) a company's monthly usage limit OVERRIDE, for a
// demo or a directory reviewer's test account, as the database OWNER:
//
//   npm run billing:limit -- <orgId> 12      -> this company may use 12 units a month
//   npm run billing:limit -- <orgId> clear   -> back to its plan's limit
//
// The Worker's usage meter re-reads the plan from Neon at least once a
// minute, so the new limit counts within a minute. It never changes the
// PLAN itself: only Stripe's webhook does that.
//
// Uses DATABASE_URL from .dev.vars, or pass the production owner string:
//   $env:DATABASE_URL = (Get-Content .dev.vars.production | Select-String '^DATABASE_URL=').Line.Substring(13)
import pg from "pg";
import { setting, hostOf } from "./env.mjs";

const [orgId, value] = process.argv.slice(2);
if (!orgId || !value || (value !== "clear" && !/^\d+$/.test(value))) {
  console.error("Usage: npm run billing:limit -- <orgId> <units|clear>");
  process.exit(1);
}
const url = setting("DATABASE_URL");
const limit = value === "clear" ? null : Number(value);
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query(
    `INSERT INTO company_plans (org_id, usage_limit_override) VALUES ($1, $2)
     ON CONFLICT (org_id) DO UPDATE SET usage_limit_override = EXCLUDED.usage_limit_override, updated_at = now()`,
    [orgId, limit],
  );
  console.log(`${hostOf(url)}: company ${orgId} limit override = ${limit ?? "none (plan limit)"}`);
} finally {
  await client.end();
}
