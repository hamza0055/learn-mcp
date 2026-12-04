import "./zod-init"; // must stay the first import (see the file)
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createAuth, mcpResource } from "./auth";
import { IDENTITY_KEY, identityFrom, resolveIdentity, type Identity } from "./identity";
import { consentPage, signInPage } from "./pages";
import { corsPreflight, isCorsPath, withCors } from "./cors";
import { tenantCtx } from "./db";
import { registerSalesTools } from "./sales";

// Annotations for read-only tools. readOnlyHint tells the host the tool
// changes nothing, so it may run it without asking. openWorldHint: false says
// it only touches this server's own data, not the web or outside services.
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

// ---------------------------------------------------------------------------
// Errors. A tool never throws: it returns isError: true with a message that
// says what went wrong AND what the model should do next, so the model can
// recover on its own instead of hitting a dead end.
// ---------------------------------------------------------------------------
function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

// ---------------------------------------------------------------------------
// The MCP server. createMcpHandler calls this factory once for EVERY request,
// so each request gets a fresh McpServer, built for the signed-in caller (`me`).
// Nothing is kept in memory between requests: sign-in data lives in D1
// (env.AUTH_DB) and business data in Neon Postgres.
// ---------------------------------------------------------------------------
function createServer(me: Identity): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-06", version: "0.6.0" });

  // Tool: whoami (read only). Shows who the server thinks is calling.
  // Handy for checking sign-in; the values come from the verified token and
  // the membership table, never from the model.
  server.registerTool(
    "whoami",
    {
      title: "Who am I",
      description:
        "Show the signed-in user's id, their company (organization) id and their role in that company (admin or member). " +
        "Use this when the user asks who they are signed in as, or which company or role they have.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        userId: z.string(),
        orgId: z.string().describe("The company (organization) the user chose when they connected."),
        role: z.enum(["admin", "member"]).describe("The user's current role in that company."),
      }),
      annotations: READ_ONLY,
    },
    async () => ({
      content: [{ type: "text", text: `Signed in as user ${me.userId}, company ${me.orgId}, role ${me.role}.` }],
      structuredContent: { ...me },
    }),
  );


  // Tool: list_company_members (read only, ADMINS ONLY)
  // Shows a role check at work. The role comes from the member table on
  // this very request (see src/identity.ts), so a demoted admin loses
  // access on their next call.
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in the signed-in user's company with their role (admin or member). " +
        "Only company admins may use this; for members it returns a 403 Forbidden error.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(
          z.object({
            name: z.string(),
            email: z.string(),
            role: z.string().describe("admin or member"),
            joinedAt: z.string().describe("When they joined the company, ISO date-time."),
          }),
        ),
      }),
      annotations: READ_ONLY,
    },
    async () => {
      if (me.role !== "admin") {
        return toolError(
          "403 Forbidden: only company admins can list company members, and you are a member. " +
            "Ask an admin of your company if you need this list.",
        );
      }
      let rows: { name: string; email: string; role: string; createdAt: string | number }[];
      try {
        // Only rows for the caller's OWN company (me.orgId from the token).
        const result = await env.AUTH_DB.prepare(
          'SELECT u."name", u."email", m."role", m."createdAt" FROM "member" m JOIN "user" u ON u."id" = m."userId" ' +
            'WHERE m."organizationId" = ? ORDER BY m."createdAt"',
        )
          .bind(me.orgId)
          .all<{ name: string; email: string; role: string; createdAt: string | number }>();
        rows = result.results;
      } catch (error) {
        console.error("listing company members failed:", error);
        return toolError("The member list could not be read right now. Nothing was changed. Try again in a few seconds.");
      }
      const members = rows.map((r) => ({
        name: r.name,
        email: r.email,
        role: r.role.includes("admin") || r.role.includes("owner") ? "admin" : "member",
        joinedAt: new Date(r.createdAt).toISOString(),
      }));
      const lines = members.map((m) => `- ${m.name} <${m.email}> | ${m.role}`);
      return {
        content: [{ type: "text", text: `${members.length} member(s) in your company:\n${lines.join("\n")}` }],
        structuredContent: { members },
      };
    },
  );

  // The sales and order tools. They reach Neon through Hyperdrive, always
  // as the caller's company (see forTenant in src/db.ts).
  registerSalesTools(server, tenantCtx(env, me.orgId));

  return server;
}

// The handler is created ONCE, when the Worker starts. It holds no data
// about any request; it only knows how to call the factory.
//
// The factory receives the request's authInfo, which our /mcp guard (below)
// fills in ONLY after the token is verified. No identity -> no server.
const handler = createMcpHandler(
  ({ authInfo }) => {
    const me = identityFrom(authInfo?.extra);
    if (!me) throw new Error("MCP request reached the server without a verified identity.");
    return createServer(me);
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
// ---------------------------------------------------------------------------
async function protectedMcp(request: Request, env: Env): Promise<Response> {
  const auth = createAuth(env);
  const guarded = requireMcpAuth(
    auth,
    async (req, claims) => {
      const me = await resolveIdentity(env.AUTH_DB, claims);
      if (!me) {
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
      const token = req.headers.get("authorization")?.replace(/^(Bearer|DPoP)\s+/i, "") ?? "";
      return handler.fetch(req, {
        authInfo: {
          token,
          clientId: String(claims.azp ?? claims.client_id ?? ""),
          scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
          expiresAt: claims.exp,
          resource: new URL(mcpResource(env.BETTER_AUTH_URL)),
          extra: { [IDENTITY_KEY]: me },
        },
      });
    },
    { resource: mcpResource(env.BETTER_AUTH_URL), issuer: `${env.BETTER_AUTH_URL}/api/auth` },
  );
  return guarded(request);
}
