import "./zod-init"; // must stay the first import (see the file)
import { env, tracing } from "cloudflare:workers";
import { setTracer } from "./observability";
// Step 17: hand Cloudflare's tracer to src/observability.ts once, so span()
// can add custom spans (it can't import "cloudflare:workers" itself, because
// the Node.js tests load the same modules).
setTracer(tracing);
import { createMcpHandler } from "agents/mcp/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createAuth, mcpResource } from "./auth";
import { resolveTenant, tenantFrom, toRole, TENANT_KEY, type TenantContext } from "./tenant";
import { databaseFor, TenantRoutingError } from "./tenant-router";
import { registerCompanyTools, type AuthAdapter } from "./company";
import { chooseCompanyPage, consentPage, invitePage, signInPage } from "./pages";
import { corsPreflight, isCorsPath, withCors } from "./cors";
import type { TenantCtx } from "./db";
import { READ_ONLY } from "./tool-results";
import { registerWidgets } from "./widgets";
import { userStateFor } from "./user-state";
import { limitWriteTools } from "./rate-limit";
import { registerInventoryTools, type PoWorkflows } from "./tools";
import { registerPrompts, registerResources } from "./resources";
import { createInsufficientScopeError } from "better-auth/oauth2";
import { scopeChallenge, SCOPE } from "./scopes";
import type { ConfirmDeps } from "./confirm";

// The Durable Object and Workflow classes must be exported from the Worker's
// main module, so Cloudflare can find them (cloudflare.config.ts: exports).
export { UserState } from "./user-state";
export { PurchaseOrderWorkflow } from "./po-workflow";

// ---------------------------------------------------------------------------
// The MCP server. createMcpHandler calls this factory once for EVERY request,
// so each request gets a fresh McpServer, built for ONE tenant context:
// the caller's company, user, role and tier, resolved once from the verified
// token by src/tenant.ts. Every tool receives that context; no tool takes a
// company or user id as input. Nothing is kept in memory between requests.
// ---------------------------------------------------------------------------
function createServer(ctx: TenantContext, data: TenantCtx, scopes: readonly string[]): McpServer {
  const server = new McpServer({ name: "stockroom-inventory", version: "0.21.1" });

  // This user's own Durable Object, named "org:<orgId>:user:<userId>" from
  // the verified context. Getting a stub is free: nothing runs until a tool
  // actually calls one of its methods.
  const state = userStateFor(env.USER_STATE, ctx);
  // Every tool registered below passes the guard first (src/rate-limit.ts):
  // its scope, the user's rate limit (writes 20 a minute, reads 120) and an
  // audit log line. Must come before any registerTool call.
  limitWriteTools(server, {
    ctx,
    scopes,
    checkWrite: () => state.checkWriteLimit(),
    checkRead: () => state.checkReadLimit(),
  });

  // Destructive tools ask a person to confirm (src/confirm.ts). The approval
  // is sealed with REQUEST_STATE_KEY (a secret) and spent once in this
  // user's Durable Object.
  const confirm: ConfirmDeps = {
    key: env.REQUEST_STATE_KEY,
    spendNonce: (nonce, expiresAt) => state.spendNonce(nonce, expiresAt),
  };

  // Tool: whoami (read only). Shows the tenant context the server resolved.
  server.registerTool(
    "whoami",
    {
      title: "Who am I",
      description:
        "Show the signed-in user's id, the company this connection works in, their role there (manager or staff) and which server stage answers (staging or production). " +
        "Use this when the user asks who they are signed in as, or which company or role they have.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        userId: z.string(),
        orgId: z.string().describe("The company the user chose when they connected."),
        role: z.enum(["manager", "staff"]).describe("Read from the membership table on THIS request. Managers are the company's owners and admins."),
        stage: z.string(),
      }),
      annotations: READ_ONLY,
    },
    async () => {
      const role = ctx.role === "admin" ? "manager" : "staff";
      return {
        content: [{ type: "text", text: `Signed in as user ${ctx.userId}, company ${ctx.orgId}, role ${role} (${env.STAGE} server).` }],
        structuredContent: { userId: ctx.userId, orgId: ctx.orgId, role, stage: String(env.STAGE) },
      };
    },
  );

  // Company tools: companies, settings, members (src/company.ts).
  registerCompanyTools(server, ctx, {
    data,
    authDb: env.AUTH_DB,
    authAdapter: async () => (await createAuth(env).$context).adapter as unknown as AuthAdapter,
    baseUrl: env.BETTER_AUTH_URL,
    confirm,
  });

  // Inventory and purchasing (src/tools.ts). `data` came from the tenant
  // router; the PO_APPROVAL Workflow follows each purchase order. The
  // binding's instance handles have more methods than the tools use;
  // PoWorkflows names just those.
  registerInventoryTools(server, { ctx, data, workflows: env.PO_APPROVAL as unknown as PoWorkflows, confirm });

  // Screens (MCP Apps): the ui:// pages the tools point at.
  registerWidgets(server);

  // Reference data and starting points (extra 3, src/resources.ts).
  registerResources(server, data);
  registerPrompts(server);

  return server;
}

const DATA_KEY = "tenantDatabase";

// The handler is created ONCE, when the Worker starts. It holds no data
// about any request; it only knows how to call the factory.
//
// The factory receives the request's authInfo, which our /mcp guard (below)
// fills in ONLY after the token is verified. No identity -> no server.
const handler = createMcpHandler(
  ({ authInfo }) => {
    const ctx = tenantFrom(authInfo?.extra);
    const data = authInfo?.extra?.[DATA_KEY] as TenantCtx | undefined;
    if (!ctx || !data || data.orgId !== ctx.orgId) throw new Error("MCP request reached the server without a verified tenant context.");
    return createServer(ctx, data, authInfo?.scopes ?? []);
  },
  { route: "/mcp" },
);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);

    // Web apps such as claude.ai and chatgpt.com call some of these addresses
    // straight from the browser, so they need CORS headers (see cors.ts).
    if (isCorsPath(pathname)) {
      if (request.method === "OPTIONS") return corsPreflight(request);
      return withCors(await route(request, env, pathname));
    }
    return route(request, env, pathname);
  },

} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env, pathname: string): Promise<Response> {
  // Sign-in server (Better Auth): its API under /api/auth, plus the
  // discovery documents clients read first:
  //   /.well-known/oauth-protected-resource[/mcp]   -> "who protects /mcp?"
  //   /.well-known/oauth-authorization-server[...]  -> "where do I sign in?"
  //   /.well-known/openid-configuration[...]        -> same, OpenID flavour
  if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
    // Our issuer is <base>/api/auth, so the spec's address for its metadata
    // is /.well-known/oauth-authorization-server/api/auth. Some clients only
    // try the bare /.well-known/oauth-authorization-server, so we answer
    // that too with the same document.
    if (pathname === "/.well-known/oauth-authorization-server" || pathname === "/.well-known/openid-configuration") {
      const url = new URL(request.url);
      url.pathname = `${pathname}/api/auth`;
      request = new Request(url, request);
    }
    return createAuth(env).handler(request);
  }

  // The two pages a person sees while connecting (see src/pages.ts).
  if (request.method === "GET" && pathname === "/sign-in") return signInPage();
  if (request.method === "GET" && pathname === "/consent") return consentPage();
  // Choosing the company for this connection (people in two or more), and
  // accepting an invitation to a company.
  if (request.method === "GET" && pathname === "/choose-company") return chooseCompanyPage();
  if (request.method === "GET" && pathname === "/choose-company/options") return companyOptions(request, env);
  if (request.method === "GET" && pathname === "/invite") return invitePage();

  // The MCP server, behind the guard.
  if (pathname === "/mcp") return protectedMcp(request, env);

  return new Response("Not Found", { status: 404 });
}

// ---------------------------------------------------------------------------
// The guard on /mcp.
// requireMcpAuth (from Better Auth) checks the "Authorization: Bearer <token>"
// header: signature (against our JWKS), issuer, audience (must be OUR /mcp)
// and expiry. With no token or a bad one it answers 401 with a
// WWW-Authenticate header that points at
// /.well-known/oauth-protected-resource/mcp, which is how Claude and ChatGPT
// discover where to sign in. Only a valid token reaches our callback.
//
// Step 16 adds, at the same door:
//   - a size limit on the request body (oversized input never reaches a tool);
//   - SCOPES: every token needs stockroom:read, and each tools/call needs the
//     scopes of its tool (src/scopes.ts). A token without them gets 403 with
//     an `insufficient_scope` challenge naming what to ask for (step-up).
//   - NO TOKEN PASSTHROUGH: the raw token stops here. The MCP server and its
//     tools get only the verified claims, so no code can forward the user's
//     token to another service; outbound calls use the server's own keys.
// ---------------------------------------------------------------------------
/** The largest /mcp request body we read (the biggest real call, a 50-line purchase order, is about 5 KB). */
export const MAX_MCP_BODY_BYTES = 64 * 1024;

async function protectedMcp(request: Request, env: Env): Promise<Response> {
  if (request.method === "POST") {
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (declared > MAX_MCP_BODY_BYTES) {
      return Response.json(
        { jsonrpc: "2.0", id: null, error: { code: -32600, message: `Request too large: at most ${MAX_MCP_BODY_BYTES} bytes.` } },
        { status: 413 },
      );
    }
  }
  const auth = createAuth(env);
  const guarded = requireMcpAuth(
    auth,
    async (req, claims) => {
      // Per-tool scopes. Read the JSON-RPC body from a copy (the MCP handler
      // reads the original). A body that is not JSON is left to the handler,
      // which answers with a parse error.
      const scopes = typeof claims.scope === "string" ? claims.scope.split(" ") : [];
      if (req.method === "POST") {
        const text = await req.clone().text();
        if (text.length > MAX_MCP_BODY_BYTES) {
          return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: `Request too large: at most ${MAX_MCP_BODY_BYTES} bytes.` } }, { status: 413 });
        }
        let message: unknown;
        try {
          message = JSON.parse(text);
        } catch {
          message = undefined;
        }
        if (message && typeof message === "object" && !Array.isArray(message)) {
          // A resource URI with "." or ".." segments is refused here: the SDK
          // parses it with new URL(), which quietly resolves ".." to another
          // address (found in the step 17 CI run on skill:// URIs).
          const uri = (message as { params?: { uri?: unknown } }).params?.uri;
          if (typeof uri === "string" && /(^|\/)(\.|%2e){1,2}(\/|$)/i.test(uri.replace(/^[a-z-]+:\/\//i, ""))) {
            const id = (message as { id?: unknown }).id ?? null;
            return Response.json({ jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid resource URI: it must not contain '.' or '..' segments." } });
          }
          const challenge = await scopeChallenge(message as Parameters<typeof scopeChallenge>[0], {
            token: "verified",
            clientId: String(claims.azp ?? ""),
            scopes,
          });
          // Better Auth turns this error into the 403 + WWW-Authenticate
          // insufficient_scope response, naming the scopes to ask for.
          if (challenge) throw createInsufficientScopeError([...challenge.scopes], "This action needs more permission than this connection was given.");
        }
      }

      // THE TENANT CONTEXT, resolved once for this request.
      const ctx = await resolveTenant(env.AUTH_DB, claims);
      if (!ctx) {
        // Valid token, but the company claim is missing or the user is no
        // longer a member of that company (removed after connecting).
        return Response.json(
          {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32001, message: "Forbidden: you are not a member of this company any more. Reconnect to choose a company you belong to." },
          },
          { status: 403 },
        );
      }
      // THE TENANT ROUTER picks this company's database, once.
      let data: TenantCtx;
      try {
        data = databaseFor(env, ctx);
      } catch (error) {
        if (!(error instanceof TenantRoutingError)) throw error;
        console.error(JSON.stringify({ org: ctx.orgId, requestId: ctx.requestId, event: "tenant_routing_failed" }));
        return Response.json(
          { jsonrpc: "2.0", id: null, error: { code: -32002, message: "Your company's database is not reachable right now. Nothing was changed. Contact Stockroom support." } },
          { status: 503 },
        );
      }
      return handler.fetch(req, {
        authInfo: {
          // NOT the user's token: it stops at this door (no passthrough).
          token: "[not forwarded]",
          clientId: String(claims.azp ?? claims.client_id ?? ""),
          scopes,
          expiresAt: claims.exp,
          resource: new URL(mcpResource(env.BETTER_AUTH_URL)),
          extra: { [TENANT_KEY]: ctx, [DATA_KEY]: data },
        },
      });
    },
    {
      // The token's audience must be THIS server's /mcp, and its issuer our
      // own sign-in server. Signature and expiry are always checked.
      resource: mcpResource(env.BETTER_AUTH_URL),
      issuer: `${env.BETTER_AUTH_URL}/api/auth`,
      // Every token needs read; a 401 tells clients to ask for all three.
      requiredScopes: [SCOPE.read],
      challengeScopes: [SCOPE.read, SCOPE.write, SCOPE.admin],
    },
  );
  return guarded(request);
}

// The companies of the person signed in on THIS browser (session cookie), for
// the company picker: name, their role there and the number of people, so two
// companies with the same name can be told apart. Only their own companies.
async function companyOptions(request: Request, env: Env): Promise<Response> {
  const session = await createAuth(env).api.getSession({ headers: request.headers });
  if (!session) return Response.json({ error: "Not signed in." }, { status: 401 });
  const { results } = await env.AUTH_DB.prepare(
    'SELECT o."id" AS id, o."name" AS name, m."role" AS role, ' +
      '(SELECT count(*) FROM "member" x WHERE x."organizationId" = o."id") AS members ' +
      'FROM "member" m JOIN "organization" o ON o."id" = m."organizationId" WHERE m."userId" = ? ORDER BY o."name", m."createdAt"',
  )
    .bind(session.user.id)
    .all<{ id: string; name: string; role: string; members: number }>();
  return Response.json(
    results.map((r) => ({ id: r.id, name: r.name, role: toRole(r.role), members: r.members })),
    { headers: { "cache-control": "no-store" } },
  );
}
