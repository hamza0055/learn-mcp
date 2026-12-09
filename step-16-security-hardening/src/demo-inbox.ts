// Step 15: a DEMO webhook receiver, so webhook delivery can be seen working
// live without a client that supports Events (Claude doesn't yet, and
// ChatGPT's webhooks need a business workspace).
//
//   POST /demo-inbox/<inbox id>   what a subscriber's endpoint does: answers
//                                 the verification challenge, and keeps each
//                                 event it receives for one hour (de-duplicated
//                                 by eventId, as every receiver must)
//   GET  /demo-inbox/<inbox id>   shows what arrived, with the signature
//                                 headers, so scripts/smoke.mjs can check them
//
// It is a stand-in for a CLIENT's endpoint, not part of the MCP server: it
// stores nothing in Neon, knows no company, and checks no signature (the
// smoke script verifies the signatures itself, with the secret only it knows).
// The inbox id is 32 random hex characters, so nobody can guess another
// inbox; entries expire after an hour; bodies over 8 KB are refused.
import { tenantKey } from "./tenant";

const INBOX = /^\/demo-inbox\/([a-f0-9]{32})$/;
const TTL_SECONDS = 3600;

type Entry = { eventId: string; body: string; headers: Record<string, string>; receivedAt: string; copies: number };

export function isDemoInboxPath(pathname: string): boolean {
  return INBOX.test(pathname);
}

export async function demoInbox(request: Request, kv: KVNamespace, pathname: string): Promise<Response> {
  const inbox = INBOX.exec(pathname)![1];
  // Keyed like everything else in KV: a "company" part first (here the demo).
  const key = tenantKey({ orgId: "demo-inbox" }, inbox);
  const entries = JSON.parse((await kv.get(key)) ?? "[]") as Entry[];

  if (request.method === "GET") return Response.json({ events: entries }, { headers: { "cache-control": "no-store" } });
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });

  const body = await request.text();
  if (body.length > 8192) return new Response("Too large", { status: 413 });
  let parsed: { type?: string; challenge?: string; eventId?: string };
  try {
    parsed = JSON.parse(body);
  } catch {
    return new Response("Bad JSON", { status: 400 });
  }
  // 1. The verification handshake: echo the challenge.
  if (parsed.type === "verification" && typeof parsed.challenge === "string") return Response.json({ challenge: parsed.challenge });
  // 2. An event: keep it once per eventId (a second copy only counts up).
  if (typeof parsed.eventId !== "string") return new Response("Not an event", { status: 400 });
  const same = entries.find((e) => e.eventId === parsed.eventId);
  if (same) same.copies++;
  else {
    const headers: Record<string, string> = {};
    for (const h of ["webhook-id", "webhook-timestamp", "webhook-signature", "x-mcp-subscription-id"]) headers[h] = request.headers.get(h) ?? "";
    entries.push({ eventId: parsed.eventId, body, headers, receivedAt: new Date().toISOString(), copies: 1 });
  }
  await kv.put(key, JSON.stringify(entries.slice(-20)), { expirationTtl: TTL_SECONDS });
  return new Response(null, { status: 204 });
}
