// Test helpers: sign a user in the way Claude does (the full OAuth flow,
// against our own Worker) and call MCP methods with the token we get back.
import { exports } from "cloudflare:workers";
import { expect } from "vitest";

const BASE = "http://localhost";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

// A direct call inside the test runtime has no network hop, so we set the
// Host header ourselves; the MCP handler rejects requests without it.
function sendRaw(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("host", "localhost");
  return exports.default.fetch(`${BASE}${path}`, { ...init, headers, redirect: "manual" });
}

// The signed part of a page URL, rebuilt the same way src/pages.ts does.
function signedQuery(url: URL): string {
  const names = new Set(url.searchParams.getAll("ba_param"));
  const out = new URLSearchParams();
  for (const [k, v] of url.searchParams) if (k === "sig" || k === "ba_param" || names.has(k)) out.append(k, v);
  return out.toString();
}

const rand = () => Math.floor(Math.random() * 250) + 1;

async function sha256url(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(digest))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export type Connection = { token: string; idToken: string; refreshToken: string; userId: string; orgId: string; email: string };

/**
 * Create a new user and connect them like an MCP client would:
 * register client (DCR) -> authorize -> sign up -> consent -> token.
 */
export async function connectNewUser(name: string): Promise<Connection> {
  // Each test user "comes from" their own IP address, so the sign-up rate
  // limit (5 per minute per IP, see src/auth.ts) doesn't trip in the tests.
  const ip = `10.${rand()}.${rand()}.${rand()}`;
  const send = (path: string, init: RequestInit = {}) =>
    sendRaw(path, { ...init, headers: { ...Object.fromEntries(new Headers(init.headers)), "cf-connecting-ip": ip } });
  const email = `${name.toLowerCase().replace(/\W+/g, "")}-${crypto.randomUUID().slice(0, 8)}@example.com`;

  const reg = await send("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Test client", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
  });
  expect(reg.status).toBe(201);
  const { client_id } = await reg.json<{ client_id: string }>();

  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const authorize = new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: REDIRECT,
    scope: "openid profile email offline_access",
    state: "test",
    code_challenge: await sha256url(verifier),
    code_challenge_method: "S256",
    resource: `${BASE}/mcp`,
  });
  const toSignIn = await send(`/api/auth/oauth2/authorize?${authorize}`);
  expect(toSignIn.status).toBe(302);
  const signInUrl = new URL(toSignIn.headers.get("location")!, BASE);

  const signUp = await send("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", origin: BASE },
    body: JSON.stringify({ name, email, password: "password123", oauth_query: signedQuery(signInUrl) }),
  });
  expect(signUp.status).toBe(200);
  const cookie = signUp.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const consentUrl = new URL((await signUp.json<{ url: string }>()).url, BASE);
  expect(consentUrl.pathname).toBe("/consent");

  const consent = await send("/api/auth/oauth2/consent", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", cookie, origin: BASE },
    body: JSON.stringify({ accept: true, oauth_query: signedQuery(consentUrl) }),
  });
  expect(consent.status).toBe(200);
  const code = new URL((await consent.json<{ url: string }>()).url).searchParams.get("code")!;

  const tokenRes = await send("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      client_id,
      code_verifier: verifier,
      resource: `${BASE}/mcp`,
    }),
  });
  expect(tokenRes.status).toBe(200);
  const { access_token, id_token, refresh_token } = await tokenRes.json<{ access_token: string; id_token: string; refresh_token: string }>();
  const claims = JSON.parse(atob(access_token.split(".")[1].replaceAll("-", "+").replaceAll("_", "/")));
  return { token: access_token, idToken: id_token, refreshToken: refresh_token, userId: claims.sub, orgId: claims["https://learn-mcp.dev/org_id"], email };
}

/** POST one JSON-RPC message to /mcp, optionally with a bearer token. */
export function postMcp(body: unknown, token?: string): Promise<Response> {
  return sendRaw("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

/**
 * Send any MCP request and return the whole JSON-RPC reply.
 * `any` because every method has a different reply shape.
 */
export async function rpc(token: string, id: number, method: string, params: Record<string, unknown>): Promise<any> {
  const response = await postMcp({ jsonrpc: "2.0", id, method, params }, token);
  expect(response.status).toBe(200);
  // The reply may come back as plain JSON or as a Server-Sent Event
  // ("data: {...}"), so read the JSON out of either shape.
  const body = await response.text();
  const json = body.startsWith("{")
    ? body
    : body
        .split("\n")
        .find((line) => line.startsWith("data: "))!
        .slice("data: ".length);
  const message = JSON.parse(json);
  expect(message.id).toBe(id);
  return message;
}

export type ToolResult = {
  isError?: boolean;
  content: { type: string; text: string }[];
  // `any` because each tool has its own structuredContent shape.
  structuredContent?: any;
};

export async function callTool(token: string, id: number, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  return (await rpc(token, id, "tools/call", { name, arguments: args })).result as ToolResult;
}

/** Pull the "note_xxxxxxxxxxxx" id out of create_note's reply text. */
export function idFrom(result: ToolResult): string {
  const match = result.content[0].text.match(/note_[a-f0-9]{12}/);
  expect(match).not.toBeNull();
  return match![0];
}
