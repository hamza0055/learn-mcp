// Steps 18 and 21: makes a NEW random BETTER_AUTH_SECRET and REQUEST_STATE_KEY for
// ONE deployed Worker (staging or production) and writes them to a
// git-ignored file, .secrets.<stage>.json, for its first deploy:
//
//   node scripts/new-secrets.mjs staging
//   npx cf deploy --mode staging --secrets-file .secrets.staging.json
//
// Each Worker gets its OWN values, so a token or a sealed confirmation from
// staging is worthless on production. The values are never printed; delete
// the file after the deploy (the secrets then live only at Cloudflare).
// To change one later: npx cf workers secrets update <NAME> --worker <worker name>
// (run it yourself and paste the value at its hidden prompt).
import { writeFileSync, existsSync } from "node:fs";
import { randomBytes } from "node:crypto";

const stage = process.argv[2];
if (!["staging", "production"].includes(stage)) {
  console.error("Usage: node scripts/new-secrets.mjs staging|production");
  process.exit(1);
}
const file = `.secrets.${stage}.json`;
if (existsSync(file)) {
  console.error(`${file} already exists; delete it first if you really want new secrets (every signed-in user is signed out).`);
  process.exit(1);
}
const secret = () => randomBytes(32).toString("base64");
const values = { BETTER_AUTH_SECRET: secret(), REQUEST_STATE_KEY: secret() };
writeFileSync(file, JSON.stringify(values, null, 2) + "\n", { mode: 0o600 });
console.log(`Wrote ${file} (${Object.keys(values).length} secrets: ${Object.keys(values).join(", ")}; values not shown).`);
