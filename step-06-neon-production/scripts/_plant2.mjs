// PLANTED BUG 2 (for the data matrix exercise, dev branch only).
//
//   node scripts/_plant2.mjs plant     replace the orders policy with per-command
//                                      policies whose INSERT has no real WITH CHECK
//   npm run test:matrix                the matrix must now FAIL
//   node scripts/_plant2.mjs restore   put the correct policy back
//
// Uses DATABASE_URL from .dev.vars (the dev branch). Never run it on step-06.
import pg from "pg";
import { setting, hostOf } from "./env.mjs";

const url = setting("DATABASE_URL");
const c = new pg.Client({ connectionString: url });
await c.connect();
const t = "orders";
const cond = "org_id = current_setting('app.tenant_id', true)";
try {
  if (process.argv[2] === "plant") {
    await c.query(`DROP POLICY tenant_isolation ON ${t}`);
    await c.query(`CREATE POLICY tenant_read ON ${t} FOR SELECT TO mcp_connector USING (${cond})`);
    // The bug: INSERT is allowed with no company check at all.
    await c.query(`CREATE POLICY tenant_insert ON ${t} FOR INSERT TO mcp_connector WITH CHECK (true)`);
    await c.query(`CREATE POLICY tenant_update ON ${t} FOR UPDATE TO mcp_connector USING (${cond}) WITH CHECK (${cond})`);
    await c.query(`CREATE POLICY tenant_delete ON ${t} FOR DELETE TO mcp_connector USING (${cond})`);
  } else if (process.argv[2] === "restore") {
    for (const p of ["tenant_read", "tenant_insert", "tenant_update", "tenant_delete", "tenant_isolation"]) await c.query(`DROP POLICY IF EXISTS ${p} ON ${t}`);
    await c.query(`CREATE POLICY tenant_isolation ON ${t} FOR ALL TO mcp_connector USING (${cond}) WITH CHECK (${cond})`);
  } else {
    throw new Error("Usage: node scripts/_plant2.mjs plant|restore");
  }
  const rows = (await c.query("SELECT policyname, cmd, with_check FROM pg_policies WHERE tablename = $1", [t])).rows;
  console.log(`Policies on ${t} at ${hostOf(url)}:`, rows);
} finally {
  await c.end();
}
