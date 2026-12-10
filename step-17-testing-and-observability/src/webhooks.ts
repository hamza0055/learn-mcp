// Step 15: WEBHOOK delivery, the safe way.
//
// A webhook means OUR server sends an HTTP POST to an address a client gave
// us. That is dangerous if done naively: an attacker could subscribe with
// http://169.254.169.254/ or http://localhost:8080/admin and make our server
// call something inside a network it should never reach (SSRF, server-side
// request forgery). So we do NOT rely on the platform to block that; every
// URL is checked by us, at subscribe time AND again before every delivery
// (DNS can change in between):
//
//   * https only, port 443, no user:password@ in the URL
//   * the host is not a local name (localhost, *.local, *.internal, ...)
//   * the host is not, and does not resolve to, a private, loopback,
//     link-local, multicast or other special-purpose IP address
//   * redirects are NEVER followed (a public URL could redirect inward)
//
// Each POST is signed the Standard Webhooks way (what the Events extension
// uses), so the receiver can prove it came from us and was not changed:
//   webhook-signature: v1,<base64 HMAC-SHA256(secret, id.timestamp.body)>
//
// Remaining risk (written down in NOTES.md): Workers' fetch() resolves the
// name again itself, so a DNS answer that changes in the milliseconds
// between our check and the connection (DNS rebinding) is not fully ruled
// out. The spec's full defence is to connect to the checked IP, which
// fetch() can't do.

export type Resolver = (host: string) => Promise<string[]>;

export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

const LOCAL_NAMES = [/^localhost$/i, /\.localhost$/i, /\.local$/i, /\.internal$/i, /\.home\.arpa$/i, /\.lan$/i, /\.corp$/i];

/** Checks a callback URL. `resolve` looks up the host's IP addresses (DNS over HTTPS in the Worker, a fake in tests). */
export async function checkCallbackUrl(raw: string, resolve: Resolver): Promise<UrlCheck> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "not a valid URL" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "the callback URL must use https" };
  if (url.username || url.password) return { ok: false, reason: "the callback URL must not contain a user name or password" };
  if (url.port && url.port !== "443") return { ok: false, reason: "the callback URL must use the standard https port (443)" };
  if (raw.length > 2048) return { ok: false, reason: "the callback URL is too long" };

  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (isIpLiteral(host)) {
    return isPublicIp(host) ? { ok: true, url } : { ok: false, reason: "the callback host is a private or special-purpose address" };
  }
  if (!host.includes(".") || LOCAL_NAMES.some((re) => re.test(host))) return { ok: false, reason: "the callback host is a local name" };

  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    return { ok: false, reason: "the callback host could not be looked up" };
  }
  if (addresses.length === 0) return { ok: false, reason: "the callback host has no address" };
  // EVERY address must be public: one private answer is enough to refuse.
  if (!addresses.every(isPublicIp)) return { ok: false, reason: "the callback host resolves to a private or special-purpose address" };
  return { ok: true, url };
}

/** DNS over HTTPS (Cloudflare's public resolver): the host's A and AAAA records. */
export const dohResolver: Resolver = async (host) => {
  const ask = async (type: "A" | "AAAA") => {
    const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) throw new Error(`DNS lookup failed: ${res.status}`);
    const body = (await res.json()) as { Answer?: { type: number; data: string }[] };
    // type 1 = A, 28 = AAAA (CNAME answers, type 5, are followed by the resolver itself).
    return (body.Answer ?? []).filter((a) => a.type === (type === "A" ? 1 : 28)).map((a) => a.data);
  };
  const [v4, v6] = await Promise.all([ask("A"), ask("AAAA")]);
  return [...v4, ...v6];
};

// ---------------------------------------------------------------------------
// IP address checks (IANA special-purpose registries, the common ranges)
// ---------------------------------------------------------------------------

function isIpLiteral(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");
}

function v4ToNumber(ip: string): number | null {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return null;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

const V4_BLOCKED: [string, number][] = [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local (cloud metadata lives here)
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, and 255.255.255.255 broadcast
];

function isPublicV4(ip: string): boolean {
  const n = v4ToNumber(ip);
  if (n === null) return false;
  return !V4_BLOCKED.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return ((n & mask) >>> 0) === ((v4ToNumber(base)! & mask) >>> 0);
  });
}

/** Expands an IPv6 address to 8 groups of numbers (null if it isn't one). */
function v6Groups(ip: string): number[] | null {
  let text = ip.toLowerCase().split("%")[0];
  // An IPv4 tail (::ffff:1.2.3.4) becomes two groups.
  const v4 = /(\d{1,3}(\.\d{1,3}){3})$/.exec(text);
  if (v4) {
    const n = v4ToNumber(v4[1]);
    if (n === null) return null;
    text = text.slice(0, -v4[1].length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...tail].map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return groups.some(Number.isNaN) ? null : groups;
}

function isPublicV6(ip: string): boolean {
  const g = v6Groups(ip);
  if (!g) return false;
  if (g.every((x) => x === 0)) return false; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return false; // ::1 loopback
  // IPv4-mapped (::ffff:a.b.c.d) and NAT64 (64:ff9b::/96): judge the IPv4 inside.
  const embedded = () => `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return isPublicV4(embedded());
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return isPublicV4(embedded());
  if ((g[0] & 0xfe00) === 0xfc00) return false; // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
  if ((g[0] & 0xff00) === 0xff00) return false; // ff00::/8 multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false; // documentation
  if (g[0] === 0x0100 && g.slice(1, 4).every((x) => x === 0)) return false; // 100::/64 discard
  return (g[0] & 0xe000) === 0x2000; // only global unicast (2000::/3) is public
}

export function isPublicIp(ip: string): boolean {
  return ip.includes(":") ? isPublicV6(ip) : isPublicV4(ip);
}

// ---------------------------------------------------------------------------
// Secrets and signatures (Standard Webhooks)
// ---------------------------------------------------------------------------

/** The client's secret must be "whsec_" + base64 of 24 to 64 random bytes. Returns the key bytes, or null. */
export function secretBytes(secret: unknown): Uint8Array | null {
  if (typeof secret !== "string" || !/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret)) return null;
  try {
    const bytes = Uint8Array.from(atob(secret.slice(6)), (c) => c.charCodeAt(0));
    return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
  } catch {
    return null;
  }
}

/** "v1," + base64(HMAC-SHA256(key, `${id}.${timestamp}.${body}`)), over the EXACT body bytes we send. */
export async function signWebhook(secret: string, webhookId: string, timestamp: number, body: string): Promise<string> {
  const keyBytes = secretBytes(secret);
  if (!keyBytes) throw new Error("invalid webhook secret");
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${webhookId}.${timestamp}.${body}`));
  return `v1,${btoa(String.fromCharCode(...new Uint8Array(mac)))}`;
}

/** A receiver's check (used by the tests and by scripts/smoke.mjs's receiver). Constant time compare. */
export async function verifyWebhook(secret: string, headers: Headers, body: string, now = Date.now()): Promise<boolean> {
  const id = headers.get("webhook-id") ?? "";
  const ts = Number(headers.get("webhook-timestamp"));
  if (!id || !Number.isFinite(ts) || Math.abs(now / 1000 - ts) > 300) return false;
  const expected = await signWebhook(secret, id, ts, body);
  const given = (headers.get("webhook-signature") ?? "").split(" ");
  return given.some((sig) => sig.length === expected.length && timingSafeEqual(sig, expected));
}

function timingSafeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export type SendResult =
  | { ok: true; status: number; responseText: string }
  | { ok: false; retry: boolean; reason: "connection_refused" | "timeout" | "tls_error" | "http_4xx" | "http_5xx" | "redirect" | "too_large" | "gone" };

/** POSTs one signed JSON body. Never follows a redirect; gives up after 5 seconds. */
export async function postSigned(
  fetcher: Fetcher,
  opts: { url: string; secret: string; webhookId: string; subscriptionId: string; body: string; now?: number },
): Promise<SendResult> {
  if (opts.body.length > 256 * 1024) return { ok: false, retry: false, reason: "too_large" };
  const timestamp = Math.floor((opts.now ?? Date.now()) / 1000); // fresh for every attempt
  let res: Response;
  try {
    res = await fetcher(opts.url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
      headers: {
        "content-type": "application/json",
        "webhook-id": opts.webhookId,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": await signWebhook(opts.secret, opts.webhookId, timestamp, opts.body),
        "x-mcp-subscription-id": opts.subscriptionId,
      },
      body: opts.body,
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    return { ok: false, retry: true, reason: name === "TimeoutError" || name === "AbortError" ? "timeout" : "connection_refused" };
  }
  if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status, responseText: (await res.text()).slice(0, 4096) };
  if (res.status >= 300 && res.status < 400) return { ok: false, retry: false, reason: "redirect" };
  if (res.status === 410) return { ok: false, retry: false, reason: "gone" };
  if (res.status === 413) return { ok: false, retry: false, reason: "too_large" };
  return { ok: false, retry: true, reason: res.status >= 500 || res.status === 429 || res.status === 425 ? "http_5xx" : "http_4xx" };
}

/**
 * The VERIFICATION HANDSHAKE, before a new callback URL gets any event: we
 * POST a random challenge and the endpoint must echo it. This proves the
 * address belongs to someone who holds the secret and WANTS our events, so
 * nobody can point us at a third party's server to flood it.
 */
export async function verifyEndpoint(fetcher: Fetcher, url: string, secret: string, subscriptionId: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const challenge = crypto.randomUUID().replaceAll("-", "");
  const sent = await postSigned(fetcher, {
    url,
    secret,
    webhookId: `msg_verification_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`,
    subscriptionId,
    body: JSON.stringify({ type: "verification", challenge }),
  });
  if (!sent.ok) return { ok: false, reason: sent.reason };
  try {
    const echoed = (JSON.parse(sent.responseText) as { challenge?: unknown }).challenge;
    if (typeof echoed === "string" && echoed.length === challenge.length && timingSafeEqual(echoed, challenge)) return { ok: true };
  } catch {
    // not JSON: falls through to challenge_failed
  }
  return { ok: false, reason: "challenge_failed" };
}
