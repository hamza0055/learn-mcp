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
export async function connectNewUser(name: string, opts: { scope?: string } = {}): Promise<Connection> {
  // Each test user "comes from" their own IP address, so the sign-up rate
  // limit (5 per minute per IP, see src/auth.ts) doesn't trip in the tests.
  const ip = `10.${rand()}.${rand()}.${rand()}`;
  const send = (path: string, init: RequestInit = {}) =>
    sendRaw(path, { ...init, headers: { ...Object.fromEntries(new Headers(init.headers)), "cf-connecting-ip": ip } });
  const email = `${name.toLowerCase().replace(/\W+/g, "").slice(0, 20)}-${crypto.randomUUID().slice(0, 8)}@example.com`;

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
    scope: opts.scope ?? "openid profile email offline_access stockroom:read stockroom:write stockroom:admin",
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

/** POST one JSON-RPC message to /mcp, optionally with a bearer token (and, step 14, extra headers). */
export function postMcp(body: unknown, token?: string, extraHeaders: Record<string, string> = {}): Promise<Response> {
  return sendRaw("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...extraHeaders,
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

/**
 * Step 16: a destructive tool through the two-call fallback. The first call
 * changes nothing and returns a confirmation_token; the second sends it back
 * with what "the user typed".
 */
export async function callConfirmed(token: string, id: number, name: string, args: Record<string, unknown>, typed: string): Promise<ToolResult> {
  const first = await callTool(token, id, name, args);
  expect(first.structuredContent?.confirmation_required, `${name} should ask for a confirmation first`).toBe(true);
  return callTool(token, id + 1000, name, { ...args, confirmation_token: first.structuredContent.confirmation_token, confirm_text: typed });
}

// ---------------------------------------------------------------------------
// Step 07: people in more than one company.
// ---------------------------------------------------------------------------
function sender() {
  const ip = `10.${rand()}.${rand()}.${rand()}`;
  return (path: string, init: RequestInit = {}) =>
    sendRaw(path, { ...init, headers: { ...Object.fromEntries(new Headers(init.headers)), "cf-connecting-ip": ip } });
}

const cookieOf = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

/** Sign in on the server's own pages (no app waiting), e.g. to accept an invitation. Returns the session cookie. */
export async function browserSignIn(email: string): Promise<string> {
  const send = sender();
  const res = await send("/api/auth/sign-in/email", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", origin: BASE },
    body: JSON.stringify({ email, password: "password123" }),
  });
  expect(res.status).toBe(200);
  return cookieOf(res);
}

/** POST to a Better Auth endpoint with a browser session cookie. */
export function authPost(path: string, cookie: string, body: unknown): Promise<Response> {
  return sendRaw(`/api/auth${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", cookie, origin: BASE },
    body: JSON.stringify(body),
  });
}

export type ConnectResult = Connection & { pages: string[] };

/**
 * Connect an EXISTING user like Claude does. If the user is in two or more
 * companies, the flow stops at /choose-company: we pick `pick` there (or try
 * to), exactly as the page's script does, then continue. `pages` lists every
 * page the person was sent to, so a test can check there is no loop.
 */
export async function connectExistingUser(email: string, pick?: string): Promise<ConnectResult> {
  const send = sender();
  const reg = await send("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Test client", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
  });
  const { client_id } = await reg.json<{ client_id: string }>();
  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const authorize = new URLSearchParams({
    response_type: "code", client_id, redirect_uri: REDIRECT, scope: "openid profile email offline_access stockroom:read stockroom:write stockroom:admin", state: "test",
    code_challenge: await sha256url(verifier), code_challenge_method: "S256", resource: `${BASE}/mcp`,
  });
  const toSignIn = await send(`/api/auth/oauth2/authorize?${authorize}`);
  const signInUrl = new URL(toSignIn.headers.get("location")!, BASE);

  const signIn = await send("/api/auth/sign-in/email", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", origin: BASE },
    body: JSON.stringify({ email, password: "password123", oauth_query: signedQuery(signInUrl) }),
  });
  expect(signIn.status).toBe(200);
  const cookie = cookieOf(signIn);
  let next = new URL((await signIn.json<{ url: string }>()).url, BASE);
  const pages = [next.pathname];

  // At most a few hops: a loop would keep sending us back to /choose-company.
  for (let hop = 0; next.pathname === "/choose-company" && hop < 3; hop++) {
    if (pick) await authPost("/organization/set-active", cookie, { organizationId: pick });
    const cont = await authPost("/oauth2/continue", cookie, { postLogin: true, oauth_query: signedQuery(next) });
    expect(cont.status).toBe(200);
    next = new URL((await cont.json<{ url: string }>()).url, BASE);
    pages.push(next.pathname);
  }

  let codeUrl = next;
  if (next.pathname === "/consent") {
    const consent = await authPost("/oauth2/consent", cookie, { accept: true, oauth_query: signedQuery(next) });
    expect(consent.status).toBe(200);
    codeUrl = new URL((await consent.json<{ url: string }>()).url);
  }
  const code = codeUrl.searchParams.get("code")!;
  expect(code, `no code; pages: ${pages.join(" -> ")}`).toBeTruthy();
  const tokenRes = await send("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id, code_verifier: verifier, resource: `${BASE}/mcp` }),
  });
  expect(tokenRes.status).toBe(200);
  const { access_token, id_token, refresh_token } = await tokenRes.json<{ access_token: string; id_token: string; refresh_token: string }>();
  const claims = JSON.parse(atob(access_token.split(".")[1].replaceAll("-", "+").replaceAll("_", "/")));
  return { token: access_token, idToken: id_token, refreshToken: refresh_token, userId: claims.sub, orgId: claims["https://learn-mcp.dev/org_id"], email, pages };
}

/**
 * The browser is still signed in as `signedInEmail` (from an earlier
 * connection). A new app connects; on the consent page the person presses
 * "Use a different account": sign out, then sign up a NEW account on the
 * sign-in page with the same signed query. Returns the new connection.
 */
export async function switchAccountOnConsent(signedInEmail: string, newName: string): Promise<Connection & { firstPage: string }> {
  const send = sender();
  const oldCookie = await browserSignIn(signedInEmail);
  const reg = await send("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "ChatGPT", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
  });
  const { client_id } = await reg.json<{ client_id: string }>();
  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const authorize = new URLSearchParams({
    response_type: "code", client_id, redirect_uri: REDIRECT, scope: "openid profile email offline_access stockroom:read stockroom:write stockroom:admin", state: "test",
    code_challenge: await sha256url(verifier), code_challenge_method: "S256", resource: `${BASE}/mcp`,
  });
  // Already signed in: straight to the consent page, no sign-in page.
  const first = await send(`/api/auth/oauth2/authorize?${authorize}`, { headers: { cookie: oldCookie } });
  const consentUrl = new URL(first.headers.get("location")!, BASE);

  // "Use a different account": sign out, then the sign-in page with the same query.
  expect((await authPost("/sign-out", oldCookie, {})).status).toBe(200);
  const email = `${newName.toLowerCase().replace(/\W+/g, "")}-${crypto.randomUUID().slice(0, 8)}@example.com`;
  const signUp = await send("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", origin: BASE },
    body: JSON.stringify({ name: newName, email, password: "password123", oauth_query: signedQuery(consentUrl) }),
  });
  expect(signUp.status).toBe(200);
  const cookie = cookieOf(signUp);
  const next = new URL((await signUp.json<{ url: string }>()).url, BASE);
  expect(next.pathname).toBe("/consent");
  const consent = await authPost("/oauth2/consent", cookie, { accept: true, oauth_query: signedQuery(next) });
  const code = new URL((await consent.json<{ url: string }>()).url).searchParams.get("code")!;
  const tokenRes = await send("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id, code_verifier: verifier, resource: `${BASE}/mcp` }),
  });
  expect(tokenRes.status).toBe(200);
  const { access_token, id_token, refresh_token } = await tokenRes.json<{ access_token: string; id_token: string; refresh_token: string }>();
  const claims = JSON.parse(atob(access_token.split(".")[1].replaceAll("-", "+").replaceAll("_", "/")));
  return { token: access_token, idToken: id_token, refreshToken: refresh_token, userId: claims.sub, orgId: claims["https://learn-mcp.dev/org_id"], email, firstPage: consentUrl.pathname };
}
