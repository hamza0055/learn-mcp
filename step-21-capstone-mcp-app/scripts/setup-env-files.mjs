// One-time setup of the git-ignored env files for Step 21.
//
//   1. Neon console -> project stockroom-inventory -> branch production ->
//      Connect -> Copy snippet (role neondb_owner). Paste it, alone, into a new
//      file neon-owner.txt in this folder (git-ignored).
//   2. npm run setup:env
//
// All three branches (production, staging, dev) are copies of production, so
// they share the neondb_owner password; only the host differs. This script
// writes each stage's owner string, plus fresh local secrets in .dev.vars,
// then deletes neon-owner.txt. It prints hosts only, never a password.
import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { randomBytes } from "node:crypto";

// Branch endpoints of Neon project stockroom-inventory (hosts are not secret).
const HOSTS = {
  production: "ep-lively-grass-bidcwv4f-pooler.c-5.ap-southeast-1.aws.neon.tech",
  staging: "ep-round-sea-biw3drps-pooler.c-5.ap-southeast-1.aws.neon.tech",
  dev: "ep-orange-tooth-bipdhpce-pooler.c-5.ap-southeast-1.aws.neon.tech",
};

const src = new URL("../neon-owner.txt", import.meta.url);
if (!existsSync(src)) {
  console.error("neon-owner.txt not found. Paste the production owner connection string into it first.");
  process.exit(1);
}
const raw = readFileSync(src, "utf8").trim().replace(/^psql\s+/, "").replace(/^['"]|['"]$/g, "");
let owner;
try {
  owner = new URL(raw);
} catch {
  console.error("neon-owner.txt does not hold a postgresql:// connection string.");
  process.exit(1);
}
if (owner.username !== "neondb_owner" || !owner.password || owner.password.includes("*")) {
  console.error("The string must be for role neondb_owner and include the real password (use Copy snippet).");
  process.exit(1);
}
const stripped = owner.hostname.replace("-pooler.", ".");
if (stripped !== HOSTS.production.replace("-pooler.", ".")) {
  console.error(`That string is for ${owner.hostname}, not the production branch of stockroom-inventory.`);
  process.exit(1);
}

const urlFor = (host) => {
  const u = new URL(owner.href);
  u.hostname = host;
  u.pathname = "/neondb";
  u.searchParams.set("sslmode", "require");
  return u.href;
};
const secret = () => randomBytes(32).toString("base64");
const write = (file, lines) => {
  const path = new URL(`../${file}`, import.meta.url);
  if (existsSync(path)) {
    // Keep any lines we don't manage (for example CONNECTOR_DATABASE_URL).
    const keep = readFileSync(path, "utf8").split(/\r?\n/).filter((l) => l && !lines.some((n) => l.startsWith(n.split("=")[0] + "=")));
    lines = [...keep, ...lines];
  }
  writeFileSync(path, lines.join("\n") + "\n");
};

const dev = new URL("../.dev.vars", import.meta.url);
const devHasSecrets = existsSync(dev) && readFileSync(dev, "utf8").includes("BETTER_AUTH_SECRET=");
write(".dev.vars", [
  ...(devHasSecrets ? [] : [`BETTER_AUTH_SECRET=${secret()}`, "BETTER_AUTH_URL=http://localhost:8788", `REQUEST_STATE_KEY=${secret()}`]),
  `DATABASE_URL=${urlFor(HOSTS.dev)}`,
]);
write(".dev.vars.staging", [`DATABASE_URL=${urlFor(HOSTS.staging)}`]);
write(".dev.vars.production", [`DATABASE_URL=${urlFor(HOSTS.production)}`]);
unlinkSync(src);

console.log(`.dev.vars            -> ${HOSTS.dev}`);
console.log(`.dev.vars.staging    -> ${HOSTS.staging}`);
console.log(`.dev.vars.production -> ${HOSTS.production}`);
console.log("Deleted neon-owner.txt.");
