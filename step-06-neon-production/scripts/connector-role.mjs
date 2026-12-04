// Gives the mcp_connector role (created by migration 005) a fresh random
// password on ONE Neon branch, so the Worker can log in as it.
//
//   npm run connector-role -- --dev-vars
//       DATABASE_URL in .dev.vars (the dev branch). Writes the connector's
//       connection string into .dev.vars as CONNECTOR_DATABASE_URL, which
//       `wrangler dev` and the tests use instead of Hyperdrive.
//
//   $env:DATABASE_URL="<step-06 owner string>"; npm run connector-role -- --hyperdrive learn-mcp-step-06
//       The production branch. Creates the Hyperdrive config in Cloudflare,
//       pointing at that branch as mcp_connector, with query caching OFF,
//       and prints only its id (put it in wrangler.jsonc).
//
// The password is never printed and never written into git.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { setting, hostOf } from "./env.mjs";

const args = process.argv.slice(2);
const toDevVars = args.includes("--dev-vars");
const hyperdriveName = args.includes("--hyperdrive") ? args[args.indexOf("--hyperdrive") + 1] : undefined;
if (!toDevVars && !hyperdriveName) {
  console.error("Usage: npm run connector-role -- --dev-vars   |   npm run connector-role -- --hyperdrive <name>");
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

if (hyperdriveName) {
  // Run Wrangler directly with node (no shell), so the password is passed
  // as a plain argument and never shows up in a printed command.
  const wrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
  const result = spawnSync(
    process.execPath,
    [
      wrangler, "hyperdrive", "create", hyperdriveName,
      "--origin-host", connectorUrl.hostname,
      "--origin-port", connectorUrl.port || "5432",
      "--database", connectorUrl.pathname.slice(1),
      "--origin-user", "mcp_connector",
      "--origin-password", password,
      "--caching-disabled",
    ],
    { encoding: "utf8" },
  );
  const out = `${result.stdout}\n${result.stderr}`.replaceAll(password, "****");
  const id = out.match(/"id":\s*"([0-9a-f]{32})"/)?.[1] ?? out.match(/\b([0-9a-f]{32})\b/)?.[1];
  if (result.status !== 0 || !id) {
    console.error(out);
    process.exit(1);
  }
  console.log(`Hyperdrive config "${hyperdriveName}" created (caching off). Its id: ${id}`);
}
