// Step 18: makes a NEW random BETTER_AUTH_SECRET and REQUEST_STATE_KEY for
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
import { setting } from "./env.mjs";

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
// Step 20: the two Stripe TEST secrets come from .dev.vars (you pasted the
// key there; npm run stripe:setup wrote the webhook secret), never from chat.
const values = { BETTER_AUTH_SECRET: secret(), REQUEST_STATE_KEY: secret() };
for (const name of ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"]) {
  const v = setting(name, { required: false });
  if (v) values[name] = v;
}
if (values.STRIPE_SECRET_KEY && !/^(sk|rk)_test_/.test(values.STRIPE_SECRET_KEY)) {
  console.error("STRIPE_SECRET_KEY in .dev.vars is not a test-mode key. Nothing was written.");
  process.exit(1);
}
writeFileSync(file, JSON.stringify(values, null, 2) + "\n", { mode: 0o600 });
console.log(`Wrote ${file} (${Object.keys(values).length} secrets: ${Object.keys(values).join(", ")}; values not shown).`);
