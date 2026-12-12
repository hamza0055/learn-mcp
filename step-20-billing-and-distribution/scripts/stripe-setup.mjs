// Step 20: sets up Stripe TEST MODE for Stockroom, once (running it again
// changes nothing that is already there):
//
//   1. a product per paid plan, with a monthly price that has a LOOKUP KEY
//      (stockroom_pro_monthly, stockroom_team_monthly). The Worker finds the
//      price by that key, so no price id is copied into the config.
//   2. a webhook endpoint at https://<worker>/stripe/webhook for the four
//      events the server handles. Stripe shows its signing secret ONCE, when
//      it is created: this script writes it into .dev.vars as
//      STRIPE_WEBHOOK_SECRET (git-ignored) and never prints it.
//
//   npm run stripe:setup -- https://learn-mcp-step-20.learn-mcp-step-16.workers.dev
//
// It reads STRIPE_SECRET_KEY from .dev.vars (you paste your sk_test_ key
// there yourself) and refuses anything that is not a test key.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { setting } from "./env.mjs";

const PLANS = [
  { lookupKey: "stockroom_pro_monthly", name: "Stockroom Pro", cents: 2900, description: "10,000 usage units a month, bulk imports and sales reports." },
  { lookupKey: "stockroom_team_monthly", name: "Stockroom Team", cents: 9900, description: "50,000 usage units a month, bulk imports and sales reports." },
];
const EVENTS = ["checkout.session.completed", "checkout.session.expired", "customer.subscription.updated", "customer.subscription.deleted"];

const key = setting("STRIPE_SECRET_KEY");
if (!/^(sk|rk)_test_/.test(key)) {
  console.error("STRIPE_SECRET_KEY in .dev.vars is not a TEST-mode key (sk_test_...). Nothing was done.");
  process.exit(1);
}
const base = process.argv.find((a) => a.startsWith("https://"));
if (!base) {
  console.error("Usage: npm run stripe:setup -- https://<your worker>.workers.dev");
  process.exit(1);
}

function encode(params, prefix = "", out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    const name = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) v.forEach((x, i) => (typeof x === "object" ? encode(x, `${name}[${i}]`, out) : out.append(`${name}[${i}]`, String(x))));
    else if (typeof v === "object") encode(v, name, out);
    else out.append(name, String(v));
  }
  return out;
}

async function stripe(method, path, params = {}) {
  const body = encode(params).toString();
  const res = await fetch(`https://api.stripe.com/v1/${path}${method === "GET" && body ? `?${body}` : ""}`, {
    method,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/x-www-form-urlencoded" },
    body: method === "POST" ? body : undefined,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`Stripe ${method} ${path}: ${json.error?.type ?? res.status} ${json.error?.message ?? ""}`);
  return json;
}

// 1. Products and prices.
for (const plan of PLANS) {
  const found = await stripe("GET", "prices", { lookup_keys: [plan.lookupKey], active: "true", limit: 1 });
  if (found.data.length) {
    console.log(`price ${plan.lookupKey}: already there (${found.data[0].id})`);
    continue;
  }
  const product = await stripe("POST", "products", { name: plan.name, description: plan.description, metadata: { app: "stockroom" } });
  const price = await stripe("POST", "prices", { product: product.id, currency: "usd", unit_amount: plan.cents, recurring: { interval: "month" }, lookup_key: plan.lookupKey });
  console.log(`price ${plan.lookupKey}: created ${price.id} ($${plan.cents / 100}/month)`);
}

// 2. The webhook endpoint.
const url = `${base.replace(/\/+$/, "")}/stripe/webhook`;
const endpoints = await stripe("GET", "webhook_endpoints", { limit: 100 });
const existing = endpoints.data.find((e) => e.url === url);
if (existing) {
  console.log(`webhook ${url}: already there (${existing.id}). Its secret is shown only at creation; if .dev.vars lacks it, delete the endpoint in the Stripe dashboard and run this again.`);
} else {
  const created = await stripe("POST", "webhook_endpoints", { url, enabled_events: EVENTS, description: "Stockroom (bootcamp step 20)" });
  const file = new URL("../.dev.vars", import.meta.url);
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const line = `STRIPE_WEBHOOK_SECRET=${created.secret}`;
  const next = /^STRIPE_WEBHOOK_SECRET=.*$/m.test(text) ? text.replace(/^STRIPE_WEBHOOK_SECRET=.*$/m, line) : `${text.replace(/\s*$/, "\n")}${line}\n`;
  writeFileSync(file, next);
  console.log(`webhook ${url}: created ${created.id}; its signing secret was written to .dev.vars as STRIPE_WEBHOOK_SECRET (not shown).`);
}
