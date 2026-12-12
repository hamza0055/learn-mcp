// Step 20: the small part of Stripe's API this server uses, with plain
// fetch() (no SDK: one less dependency, and every byte sent is visible here).
//
//   verifyStripeSignature  checks a webhook really came from Stripe
//   createCheckoutSession  makes a Checkout page for one company and plan
//
// TEST MODE ONLY in this bootcamp: callStripe refuses any key that is not a
// test key (sk_test_ or rk_test_), so a live key can never charge anyone from
// this code, even if one is pasted by mistake.
//
// The secret key and the webhook secret come from Cloudflare secrets
// (STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET), read once in src/index.ts and
// passed in. Never logged, never returned to a tool or the model.

/** How old a signed webhook may be (Stripe's own default tolerance). */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

export class StripeSignatureError extends Error {}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

/** Constant-time compare, so the time taken doesn't leak how much matched. */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function hmacSha256Hex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload)));
}

/**
 * Verifies the Stripe-Signature header against the RAW body text, exactly as
 * Stripe sent it. (Parsing the JSON first and turning it back into a string
 * gives different bytes, so the signature would never match.) Returns the
 * parsed event only after the signature and its age check out.
 */
export async function verifyStripeSignature(rawBody: string, header: string | null, secret: string, now: number = Date.now()): Promise<unknown> {
  if (!secret || !secret.startsWith("whsec_")) throw new StripeSignatureError("webhook secret not configured");
  if (!header) throw new StripeSignatureError("missing Stripe-Signature header");
  const parts = header.split(",").map((p) => p.trim().split("="));
  const t = parts.find(([k]) => k === "t")?.[1];
  const signatures = parts.filter(([k]) => k === "v1").map(([, v]) => v ?? "");
  if (!t || !/^\d+$/.test(t) || signatures.length === 0) throw new StripeSignatureError("malformed Stripe-Signature header");
  if (Math.abs(now / 1000 - Number(t)) > SIGNATURE_TOLERANCE_SECONDS) throw new StripeSignatureError("signature too old");
  const expected = await hmacSha256Hex(secret, `${t}.${rawBody}`);
  if (!signatures.some((s) => safeEqual(s, expected))) throw new StripeSignatureError("signature does not match");
  return JSON.parse(rawBody);
}

/** Signs a body the way Stripe does: used by the tests to make real-looking webhooks. */
export async function signForTest(rawBody: string, secret: string, now: number = Date.now()): Promise<string> {
  const t = Math.floor(now / 1000);
  return `t=${t},v1=${await hmacSha256Hex(secret, `${t}.${rawBody}`)}`;
}

export type StripeFetch = (url: string, init: RequestInit) => Promise<Response>;

export type StripeDeps = {
  secretKey: string;
  fetcher?: StripeFetch;
};

export class StripeError extends Error {}

/** Form-encodes nested params the way Stripe expects: line_items[0][price]=... */
function encode(params: Record<string, unknown>, prefix = "", out = new URLSearchParams()): URLSearchParams {
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === "object") encode(v as Record<string, unknown>, key, out);
    else out.append(key, String(v));
  }
  return out;
}

async function callStripe(deps: StripeDeps, method: "GET" | "POST", path: string, params: Record<string, unknown> = {}, idempotencyKey?: string): Promise<Record<string, unknown>> {
  if (!/^(sk|rk)_test_/.test(deps.secretKey ?? "")) throw new StripeError("Stripe is not configured with a TEST-mode key, so nothing was sent.");
  const body = encode(params).toString();
  const url = `https://api.stripe.com/v1/${path}${method === "GET" && body ? `?${body}` : ""}`;
  const headers: Record<string, string> = { authorization: `Bearer ${deps.secretKey}`, "content-type": "application/x-www-form-urlencoded" };
  if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
  const res = await (deps.fetcher ?? fetch)(url, { method, headers, body: method === "POST" ? body : undefined });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    // Only Stripe's error TYPE goes in the message, never the key or the request.
    const type = (json.error as { type?: string } | undefined)?.type ?? `http_${res.status}`;
    throw new StripeError(`Stripe refused the request (${type}).`);
  }
  return json;
}

/** The Price id for a lookup key (made by scripts/stripe-setup.mjs). */
export async function priceIdFor(deps: StripeDeps, lookupKey: string): Promise<string> {
  const list = await callStripe(deps, "GET", "prices", { "lookup_keys[]": lookupKey, active: "true", limit: 1 });
  const id = ((list.data as { id?: string }[] | undefined) ?? [])[0]?.id;
  if (!id) throw new StripeError(`No active Stripe price with lookup key ${lookupKey}. Run npm run stripe:setup.`);
  return id;
}

export type CheckoutRequest = {
  orgId: string;
  userId: string;
  priceId: string;
  /** The Stripe customer of this company, if it has one already. */
  customerId?: string | null;
  successUrl: string;
  cancelUrl: string;
  /** One key per (company, plan, attempt), so a retried call doesn't make a second session. */
  idempotencyKey: string;
};

/**
 * Creates a subscription Checkout session. client_reference_id and metadata
 * name the company ONLY for people reading the Stripe dashboard: the webhook
 * never trusts them; it finds the company from checkout_sessions in Neon,
 * where the server stored this session's id for this company.
 */
export async function createCheckoutSession(deps: StripeDeps, req: CheckoutRequest): Promise<{ id: string; url: string; expiresAt: number }> {
  const session = await callStripe(
    deps,
    "POST",
    "checkout/sessions",
    {
      mode: "subscription",
      line_items: { 0: { price: req.priceId, quantity: 1 } },
      success_url: req.successUrl,
      cancel_url: req.cancelUrl,
      client_reference_id: req.orgId,
      metadata: { org_id: req.orgId, started_by: req.userId },
      subscription_data: { metadata: { org_id: req.orgId } },
      ...(req.customerId ? { customer: req.customerId } : {}),
    },
    req.idempotencyKey,
  );
  const id = String(session.id ?? "");
  const url = String(session.url ?? "");
  if (!id.startsWith("cs_") || !url.startsWith("https://")) throw new StripeError("Stripe returned no Checkout page.");
  return { id, url, expiresAt: Number(session.expires_at ?? 0) * 1000 };
}
