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
//   $env:DATABASE_URL="<owner string of the stage's branch>"; npm run connector-role -- --hyperdrive --stage staging|production
//       The production branch. For EVERY tenant database in
//       db/tenant-databases.json it creates (or, if it exists, updates with
//       the new password) a Hyperdrive config, as mcp_connector, with query
//       caching OFF, and prints only the ids (put them in cloudflare.config.ts).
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
  // Step 18: one Hyperdrive config per tenant database PER STAGE.
  //   --stage production (default): learn-mcp-step-19, learn-mcp-step-19-enterprise
  //   --stage staging:              learn-mcp-step-19-staging, learn-mcp-step-19-staging-enterprise
  // DATABASE_URL must be that stage's branch (.dev.vars.production / .dev.vars.staging).
  const stage = args.includes("--stage") ? args[args.indexOf("--stage") + 1] : "production";
  if (!["staging", "production"].includes(stage)) throw new Error("--stage must be staging or production");
  const nameFor = (t) => (stage === "staging" ? t.hyperdrive.replace("learn-mcp-step-19", "learn-mcp-step-19-staging") : t.hyperdrive);
  // Run the Cloudflare CLI (cf) directly with node (no shell). The request
  // body that holds the password goes in as one argument and is never
  // printed; any output is scrubbed of it before it is shown.
  const cfJs = fileURLToPath(new URL("../node_modules/cf/bin/cf", import.meta.url));
  const cf = (argv) => {
    const r = spawnSync(process.execPath, [cfJs, ...argv], { encoding: "utf8" });
    return { ok: r.status === 0, out: `${r.stdout}\n${r.stderr}`.replaceAll(password, "****") };
  };
  const listed = cf(["hyperdrive", "list"]).out;
  const json = listed.slice(listed.indexOf("["));
  const existingConfigs = JSON.parse(json.slice(0, json.lastIndexOf("]") + 1));
  for (const t of TENANT_DATABASES) {
    const name = nameFor(t);
    const body = JSON.stringify({
      name,
      origin: {
        host: connectorUrl.hostname,
        port: Number(connectorUrl.port || 5432),
        database: t.database,
        scheme: "postgresql",
        user: "mcp_connector",
        password,
      },
      // Query caching OFF: a cache keyed on the SQL text can't see which
      // company is asking, so it could hand one company another's rows.
      caching: { disabled: true },
    });
    const existing = existingConfigs.find((c) => c.name === name)?.id;
    const result = existing ? cf(["hyperdrive", "replace", existing, "--body", body]) : cf(["hyperdrive", "create", "--body", body]);
    const id = existing ?? result.out.match(/"id":\s*"([0-9a-f]{32})"/)?.[1];
    if (!result.ok || !id) {
      console.error(result.out);
      process.exit(1);
    }
    console.log(`${existing ? "Updated" : "Created"} Hyperdrive "${name}" -> database ${t.database} (caching off). Binding ${t.binding}, id: ${id}`);
  }
}
