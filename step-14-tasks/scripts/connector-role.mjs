// Gives the mcp_connector role (created by migration 005) a fresh random
// password on ONE Neon branch, so the Worker can log in as it.
// On Neon a role belongs to the whole branch, so the same login reaches
// EVERY tenant database on it (the shared one and each dedicated one).
//
//   npm run connector-role -- --dev-vars
//       DATABASE_URL in .dev.vars (the dev branch). Writes the connector's
//       connection string into .dev.vars as CONNECTOR_DATABASE_URL, which
//       `wrangler dev` and the tests use instead of Hyperdrive.
//
//   $env:DATABASE_URL="<step-14 owner string>"; npm run connector-role -- --hyperdrive
//       The production branch. For EVERY tenant database in
//       db/tenant-databases.json it creates (or, if it exists, updates with
//       the new password) a Hyperdrive config, as mcp_connector, with query
//       caching OFF, and prints only the ids (put them in wrangler.jsonc).
//       All configs are updated in one run, because a new password would
//       otherwise break the ones left behind.
//
// The password is never printed and never written into git.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { setting, hostOf } from "./env.mjs";
import { TENANT_DATABASES } from "./tenant-databases.mjs";

const args = process.argv.slice(2);
const toDevVars = args.includes("--dev-vars");
const toHyperdrive = args.includes("--hyperdrive");
if (!toDevVars && !toHyperdrive) {
  console.error("Usage: npm run connector-role -- --dev-vars   |   npm run connector-role -- --hyperdrive");
  process.exit(1);
}

const ownerUrl = new URL(setting("DATABASE_URL"));
// Hex only: no quote can appear, so it is safe inside the SQL string below.
const password = randomBytes(24).toString("hex");

const client = new pg.Client({ connectionString: ownerUrl.href });
await client.connect();
try {
  const role = await client.query("SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'mcp_connector'");
  if (role.rowCount === 0) throw new Error("Role mcp_connector does not exist on this branch. Run npm run migrate first.");
  if (role.rows[0].rolbypassrls || role.rows[0].rolsuper) throw new Error("mcp_connector must not have BYPASSRLS or SUPERUSER.");
  // ALTER ROLE can't take $1 parameters, hence the hex-only password.
  await client.query(`ALTER ROLE mcp_connector WITH LOGIN PASSWORD '${password}' CONNECTION LIMIT 20`);
  console.log(`mcp_connector can now log in on ${hostOf(ownerUrl.href)}`);
} finally {
  await client.end();
}

// The connector's own address. Hyperdrive pools connections itself, so it
// should reach Neon DIRECTLY, not through Neon's own pooler ("-pooler" host).
const connectorUrl = new URL(ownerUrl.href);
connectorUrl.username = "mcp_connector";
connectorUrl.password = password;
connectorUrl.hostname = connectorUrl.hostname.replace("-pooler.", ".");
connectorUrl.searchParams.delete("channel_binding");
connectorUrl.searchParams.set("sslmode", "verify-full"); // TLS, and check the server's certificate

if (toDevVars) {
  const path = new URL("../.dev.vars", import.meta.url);
  const lines = existsSync(path) ? readFileSync(path, "utf8").split(/\r?\n/).filter((l) => l && !l.startsWith("CONNECTOR_DATABASE_URL=")) : [];
  lines.push(`CONNECTOR_DATABASE_URL=${connectorUrl.href}`);
  writeFileSync(path, lines.join("\n") + "\n");
  console.log("Saved CONNECTOR_DATABASE_URL in .dev.vars.");
}

if (toHyperdrive) {
  // Run Wrangler directly with node (no shell), so the password is passed
  // as a plain argument and never shows up in a printed command.
  const wranglerJs = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
  const wrangler = (argv) => {
    const r = spawnSync(process.execPath, [wranglerJs, ...argv], { encoding: "utf8" });
    return { ok: r.status === 0, out: `${r.stdout}\n${r.stderr}`.replaceAll(password, "****") };
  };
  const list = wrangler(["hyperdrive", "list"]).out;
  for (const t of TENANT_DATABASES) {
    const origin = [
      "--origin-host", connectorUrl.hostname,
      "--origin-port", connectorUrl.port || "5432",
      "--database", t.database,
      "--origin-user", "mcp_connector",
      "--origin-password", password,
      "--caching-disabled",
    ];
    const existing = list.split(/\r?\n/).find((l) => l.includes(` ${t.hyperdrive} `))?.match(/\b([0-9a-f]{32})\b/)?.[1];
    const result = existing ? wrangler(["hyperdrive", "update", existing, ...origin]) : wrangler(["hyperdrive", "create", t.hyperdrive, ...origin]);
    const id = existing ?? result.out.match(/"id":\s*"([0-9a-f]{32})"/)?.[1] ?? result.out.match(/\b([0-9a-f]{32})\b/)?.[1];
    if (!result.ok || !id) {
      console.error(result.out);
      process.exit(1);
    }
    console.log(`${existing ? "Updated" : "Created"} Hyperdrive "${t.hyperdrive}" -> database ${t.database} (caching off). Binding ${t.binding}, id: ${id}`);
  }
}
