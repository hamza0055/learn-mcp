// Step 17: connect to a RUNNING server the way Claude does and call it over
// MCP. Shared by the eval script (scripts/evals.mjs) and the tools snapshot.
//
//   const s = await connect("https://learn-mcp-step-21.<subdomain>.workers.dev");
//   const tools = await s.listTools();
//   const result = await s.callTool("whoami");
//
// connect() signs up a NEW throwaway user through the full OAuth flow
// (register client -> authorize -> sign up -> consent -> token), so every
// run gets its own empty company. Nothing secret is needed or printed.
import { createHash, randomUUID } from "node:crypto";

const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const b64url = (buf) => buf.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

function signedQuery(url) {
  const names = new Set(url.searchParams.getAll("ba_param"));
  const out = new URLSearchParams();
  for (const [k, v] of url.searchParams) if (k === "sig" || k === "ba_param" || names.has(k)) out.append(k, v);
  return out.toString();
}

export async function connect(base, { name = "Eval", scope = "openid profile email offline_access stockroom:read stockroom:write stockroom:admin" } = {}) {
  async function call(path, init = {}) {
    const res = await fetch(`${base}${path}`, { redirect: "manual", ...init });
    if (res.status >= 400) throw new Error(`${path} -> ${res.status} ${(await res.text()).slice(0, 200)}`);
    return res;
  }
  const reg = await (await call("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Stockroom evals", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
  })).json();
  const verifier = randomUUID() + randomUUID();
  const authorize = new URLSearchParams({
    response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, scope, state: "evals",
    code_challenge: b64url(createHash("sha256").update(verifier).digest()), code_challenge_method: "S256", resource: `${base}/mcp`,
  });
  const authRes = await call(`/api/auth/oauth2/authorize?${authorize}`);
  const signInUrl = new URL(authRes.status === 302 ? authRes.headers.get("location") : (await authRes.json()).url, base);
  const email = `eval-${randomUUID().slice(0, 8)}@example.com`;
  const signUp = await call("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", origin: base },
    body: JSON.stringify({ name, email, password: `pw-${randomUUID()}`, oauth_query: signedQuery(signInUrl) }),
  });
  const cookie = signUp.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const consentUrl = new URL((await signUp.json()).url, base);
  const consent = await (await call("/api/auth/oauth2/consent", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", cookie, origin: base },
    body: JSON.stringify({ accept: true, oauth_query: signedQuery(consentUrl) }),
  })).json();
  const code = new URL(consent.url).searchParams.get("code");
  const token = await (await call("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: reg.client_id, code_verifier: verifier, resource: `${base}/mcp` }),
  })).json();

  let id = 0;
  async function rpc(method, params = {}) {
    const res = await call("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token.access_token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    const body = await res.text();
    const json = body.startsWith("{") ? body : body.split("\n").find((l) => l.startsWith("data: ")).slice(6);
    const msg = JSON.parse(json);
    if (msg.error) throw new Error(`${method}: ${msg.error.message}`);
    return msg.result;
  }

  return {
    email,
    /** The bearer token: handed to the Claude API's MCP connector. Never printed. */
    accessToken: token.access_token,
    async listTools() {
      const tools = [];
      let cursor;
      do {
        const page = await rpc("tools/list", cursor ? { cursor } : {});
        tools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor);
      return tools;
    },
    callTool: (name, args = {}) => rpc("tools/call", { name, arguments: args }),
    listResources: () => rpc("resources/list", {}),
  };
}
