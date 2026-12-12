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
import { invitePage } from "./pages";
import { chooseCompanyPage, consentPage, signInPage } from "./pages";
import { corsPreflight, isCorsPath, withCors } from "./cors";
import type { TenantCtx } from "./db";
import { READ_ONLY } from "./tool-results";
import { registerSalesTools } from "./sales";
import { embedderFor, registerPolicyTools } from "./policy-tools";
import { registerWidgets } from "./widgets";
import { registerSkills } from "./skills";
import { registerPlaybookTools } from "./skills/company-playbook";
import { userStateFor } from "./user-state";
import { limitWriteTools } from "./rate-limit";
import { registerDraftTools } from "./draft-tools";
import { handleDeadLetter, handleImportMessage, registerImportTools } from "./imports";
import { backgroundDeps } from "./background";
import { loadReports, registerReportTools, type ReportWorkflows } from "./sales-report";
import { registerDashboardTools } from "./dashboard";
import { registerTasks } from "./tasks";
import { registerEvents } from "./event-protocol";
import { companyEventsFor } from "./event-subscriptions";
import { handleEventMessage, RetryDelivery, sweepUnpublished, type DeliveryDeps } from "./event-delivery";
import type { EventQueue } from "./events";
import { dohResolver } from "./webhooks";
import { demoInbox, isDemoInboxPath } from "./demo-inbox";
import { createInsufficientScopeError } from "better-auth/oauth2";
import { scopeChallenge, SCOPE } from "./scopes";
import type { ConfirmDeps } from "./confirm";
// Step 20: billing.
import { billingConnectionString, billingDatabase } from "./tenant-router";
import { companyUsageFor } from "./usage-meter";
import { handleStripeEvent, loadPlan, recordCheckoutSession, stripeCustomerOf, type BillingDeps } from "./billing";
import { billingGate, listingModeOf, registerBillingTools, type CheckoutStarter } from "./billing-tools";
import { createCheckoutSession, priceIdFor, StripeSignatureError, verifyStripeSignature, type StripeDeps } from "./stripe";
import { lookupBillingCompany } from "./db";
import { PLANS, type PaidPlanId, type PlanState } from "./plans";
import { billingDonePage } from "./pages";

// The Durable Object class must be exported from the Worker's main module,
// so Cloudflare can find it (cloudflare.config.ts: durable_objects, class UserState).
export { UserState } from "./user-state";
// Step 13: the Workflow class, exported for the same reason
// (cloudflare.config.ts: workflows, class SalesReportWorkflow).
export { SalesReportWorkflow } from "./report-workflow";
// Step 15: one CompanyEvents object per company holds its webhook
// subscriptions (cloudflare.config.ts: durable_objects, class CompanyEvents).
export { CompanyEvents } from "./event-subscriptions";
// Step 20: one CompanyUsage object per company counts its monthly usage
// (cloudflare.config.ts: durable_objects, class CompanyUsage).
export { CompanyUsage } from "./usage-meter";

// ---------------------------------------------------------------------------
// The MCP server. createMcpHandler calls this factory once for EVERY request,
// so each request gets a fresh McpServer, built for ONE tenant context:
// the caller's company, user, role and tier, resolved once from the verified
// token by src/tenant.ts. Every tool receives that context; no tool takes a
// company or user id as input. Nothing is kept in memory between requests.
// ---------------------------------------------------------------------------
function createServer(ctx: TenantContext, data: TenantCtx, scopes: readonly string[]): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-20", version: "0.20.0" });

  // Step 11: this user's own Durable Object, named "org:<orgId>:user:<userId>"
  // from the verified context. Getting a stub is free: nothing runs until a
  // tool actually calls one of its methods.
  const state = userStateFor(env.USER_STATE, ctx);
  // Every tool registered below passes the guard first (src/rate-limit.ts):
  // its scope, the user's rate limit (writes 20 a minute, reads 120) and an
  // audit log line. Must come before any registerTool call.
  // Step 20: the billing gate is set a few lines below (it needs `confirm`);
  // the guard calls it through this holder on every tool call.
  const billingGuard: { gate?: (tool: string, args: Record<string, unknown>, reqCtx: unknown) => Promise<unknown | null> } = {};
  limitWriteTools(server, {
    ctx,
    scopes,
    billing: (tool, args, reqCtx) => (billingGuard.gate ? billingGuard.gate(tool, args, reqCtx) : Promise.reject(new Error("billing gate not set"))),
    checkWrite: () => state.checkWriteLimit(),
    checkRead: () => state.checkReadLimit(),
  });

  // Step 16: destructive tools ask a person to confirm (src/confirm.ts). The
  // approval is sealed with REQUEST_STATE_KEY (a Wrangler secret) and spent
  // once in this user's Durable Object.
  const confirm: ConfirmDeps = {
    key: env.REQUEST_STATE_KEY,
    spendNonce: (nonce, expiresAt) => state.spendNonce(nonce, expiresAt),
  };

  // Step 20: THE BILLING GATE. Every tool call passes it inside the guard
  // above: the company's plan, a cost question for big jobs, and the units
  // spent in the company's meter (a Durable Object named org:<orgId>).
  const listing = listingModeOf(env.LISTING_MODE);
  const meter = companyUsageFor(env.COMPANY_USAGE, ctx);
  const billingData = billingDatabase(env, ctx.orgId);
  const consume = async (cost: number) => {
    const first = await meter.consume(cost);
    if (first.status !== "needs_plan") return first;
    // The meter's copy of the plan is missing or older than a minute: read Neon.
    const again = await meter.consume(cost, await planFromNeon(billingData));
    if (again.status === "needs_plan") throw new Error("usage meter did not accept the plan");
    return again;
  };
  const startCheckout: CheckoutStarter = (plan) => startCheckoutFor(env, ctx, plan);
  billingGuard.gate = (tool, args, reqCtx) =>
    billingGate({ ctx, consume, confirm, listing, startCheckout }, tool, args, reqCtx as Parameters<typeof billingGate>[3]);

  registerBillingTools(server, {
    ctx,
    listing,
    startCheckout,
    usage: async () => {
      const peek = await consume(0);
      return { period: peek.period, used: peek.used, resetsAt: peek.resetsAt, plan: peek.plan };
    },
  });

  // Tool: whoami (read only). Shows the tenant context the server resolved.
  server.registerTool(
    "whoami",
    {
      title: "Who am I",
      description:
        "Show the signed-in user's id, the company (organization) this connection works in, their role there (admin or member) " +
        "and the company's plan tier (shared or dedicated database). Use this when the user asks who they are signed in as, " +
        "which company or role they have, or where their data is kept.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        userId: z.string(),
        orgId: z.string().describe("The company the user chose when they connected."),
        role: z.enum(["admin", "member"]).describe("The user's current role in that company, read on this request."),
        tier: z.enum(["shared", "dedicated"]).describe("shared: shared tables with row-level security. dedicated: the company's own database."),
      }),
      annotations: READ_ONLY,
    },
    async () => ({
      content: [
        {
          type: "text",
          text: `Signed in as user ${ctx.userId}, company ${ctx.orgId}, role ${ctx.role}, ${ctx.tier} tier (${ctx.tier === "dedicated" ? "own database" : "shared database"}).`,
        },
      ],
      structuredContent: { userId: ctx.userId, orgId: ctx.orgId, role: ctx.role, tier: ctx.tier },
    }),
  );

  // Company tools: companies, settings, members (src/company.ts).
  registerCompanyTools(server, ctx, {
    data,
    cache: env.CACHE,
    authDb: env.AUTH_DB,
    authAdapter: async () => (await createAuth(env).$context).adapter as unknown as AuthAdapter,
    baseUrl: env.BETTER_AUTH_URL,
    confirm,
  });

  // Sales and order tools. `data` came from the tenant router: they don't
  // know (or care) whether it is the shared database or the company's own.
  // Step 15: create_order writes its events to the outbox in its own
  // transaction and, after COMMIT, puts them on the events queue.
  const events = env.EVENTS as unknown as EventQueue;
  registerSalesTools(server, data, events);

  // Search by meaning (step 08): policies and products, same company rules.
  registerPolicyTools(server, ctx, data, embedderFor(env), confirm);

  // Widgets (step 09): the ui:// pages that list_orders, get_sales_summary
  // and open_order_form point at (src/widgets.ts). The same pages for every
  // company: they hold no data, only the tool results do.
  registerWidgets(server);

  // Skills over MCP (step 10): the shared monthly-sales-review skill plus a
  // company-playbook skill built for THIS company only (src/skills/), and
  // the playbook's two tools (read for everyone, change for admins).
  registerPlaybookTools(server, ctx, data);
  registerSkills(server, data);

  // Draft orders (step 11): built over several messages, kept in `state`.
  registerDraftTools(server, ctx, data, state, events, confirm);

  // Bulk imports (step 12): the tool puts batches on the order-imports queue
  // (the PRODUCER side); the queue() handler at the bottom of this file
  // consumes them. A write tool, so the rate limit above covers it too.
  registerImportTools(server, ctx, data, env.ORDER_IMPORTS);

  // Year-end sales reports (step 13): start_sales_report starts a run of the
  // SalesReportWorkflow (bound as env.SALES_REPORT, defined in this same
  // Worker), get_report_status checks it, approve_report sends the approval
  // event its last step waits for. The binding's instance handles have more
  // methods than the tools use; ReportWorkflows names just those.
  const workflows = env.SALES_REPORT as unknown as ReportWorkflows;
  registerReportTools(server, ctx, data, workflows);

  // MCP Tasks (step 14): the same Workflow, behind the standard Tasks
  // extension. generate_sales_report answers a Tasks-capable client with a
  // task handle; tasks/get, tasks/update and tasks/cancel follow it
  // (src/tasks.ts). The step 13 tools above stay as the fallback.
  registerTasks(server, ctx, data, workflows);

  // Step 19: the intent-driven dashboard. One read-only tool composes a
  // screen from approved panels; each panel is fed from the store that holds
  // it: Neon (sales, imports, reports) and this user's Durable Object (draft).
  registerDashboardTools(server, {
    ctx,
    data,
    readDraft: () => state.viewDraft(),
    loadReports: () => loadReports(ctx, data, workflows, null),
  });

  // EVENTS (step 15): the io.modelcontextprotocol/events extension (events/
  // list, poll, subscribe, unsubscribe) and the list_recent_events fallback
  // tool. Subscriptions live in this company's CompanyEvents object, named
  // from the verified company id (src/event-subscriptions.ts).
  registerEvents(server, ctx, data, {
    subscriptions: companyEventsFor(env.COMPANY_EVENTS, ctx.orgId),
    fetcher: (url, init) => fetch(url, init),
    resolve: dohResolver,
  });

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

  // -------------------------------------------------------------------------
  // Step 12: the QUEUE CONSUMER, in the same Worker that serves /mcp.
  // Cloudflare calls this with a batch of messages from ONE queue
  // (cloudflare.config.ts: queues.consumers): the order-imports queue, or its
  // dead-letter queue. Each message is handled on its own:
  //   handled (saved, failed rows recorded, refused, or not ours) -> ack()
  //   threw (database asleep or unreachable)                       -> retry()
  // A message retried max_retries times moves to the dead-letter queue.
  // -------------------------------------------------------------------------
  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    // Step 15: the events queue (and its dead-letter queue) has its own handler.
    if (batch.queue.includes("-events")) return eventQueue(batch, env);
    const deps = backgroundDeps(env);
    const deadLetters = batch.queue.endsWith("-dlq");
    for (const message of batch.messages) {
      const org = (message.body as { envelope?: { orgId?: string } })?.envelope?.orgId ?? "unknown";
      try {
        const result = deadLetters ? await handleDeadLetter(deps, message.body) : await handleImportMessage(deps, message.body);
        console.log(JSON.stringify({ org, event: deadLetters ? "import_dead_letter" : "import_batch", queue: batch.queue, attempts: message.attempts, ...result }));
        message.ack();
      } catch (error) {
        // Only the Postgres error CODE is logged, never row values.
        const code = typeof error === "object" && error && "code" in error ? String((error as { code: unknown }).code) : "unknown";
        console.error(JSON.stringify({ org, event: "import_batch_retry", queue: batch.queue, attempts: message.attempts, code }));
        // Wait a little longer after each failed attempt (10 s, 20 s, 40 s...),
        // giving a sleeping Neon database time to wake up.
        message.retry({ delaySeconds: Math.min(300, 10 * 2 ** (message.attempts - 1)) });
      }
    }
  },

  // -------------------------------------------------------------------------
  // Step 15: the CRON SWEEPER (cloudflare.config.ts: triggers.crons). Publishes
  // outbox events that never reached the queue. Runs as the service identity
  // "system:event-sweeper", with no user's rights: it only reads event ids
  // and hands them to the queue, which re-checks every subscriber.
  // -------------------------------------------------------------------------
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    const { results } = await env.AUTH_DB.prepare('SELECT "id" AS id FROM "organization"').all<{ id: string }>();
    await sweepUnpublished(eventDeps(env), results.map((r) => r.id));
  },
} satisfies ExportedHandler<Env>;

function eventDeps(env: Env): DeliveryDeps {
  const background = backgroundDeps(env);
  return {
    recheck: background.recheck,
    companyData: background.companyData,
    subscriptions: (orgId) => companyEventsFor(env.COMPANY_EVENTS, orgId),
    queue: env.EVENTS as unknown as EventQueue,
    fetcher: (url, init) => fetch(url, init),
    resolve: dohResolver,
  };
}

// The events queue consumer: one message = one fan-out or one delivery.
async function eventQueue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  const deps = eventDeps(env);
  const deadLetters = batch.queue.endsWith("-dlq");
  for (const message of batch.messages) {
    const org = (message.body as { envelope?: { orgId?: string } })?.envelope?.orgId ?? "unknown";
    if (deadLetters) {
      // Delivery failed every retry: recorded (no payload, no URL), then dropped.
      // The event itself is still in the outbox, so polling and
      // list_recent_events still show it.
      console.error(JSON.stringify({ org, event: "event_delivery_dead_letter", kind: (message.body as { kind?: string })?.kind ?? "unknown" }));
      message.ack();
      continue;
    }
    try {
      const result = await handleEventMessage(deps, message.body);
      console.log(JSON.stringify({ org, event: "event_message", attempts: message.attempts, ...result }));
      message.ack();
    } catch (error) {
      const reason = error instanceof RetryDelivery ? error.message : "error";
      console.error(JSON.stringify({ org, event: "event_message_retry", attempts: message.attempts, reason }));
      message.retry({ delaySeconds: Math.min(600, 15 * 2 ** (message.attempts - 1)) });
    }
  }
}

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

  // Step 20: Stripe's webhook (no user, verified by Stripe's signature) and
  // the plain pages Stripe Checkout returns to. They hold no company data.
  if (pathname === "/stripe/webhook") return stripeWebhook(request, env);
  if (request.method === "GET" && pathname === "/billing/done") return billingDonePage("done");
  if (request.method === "GET" && pathname === "/billing/cancelled") return billingDonePage("cancelled");

  // The MCP server, behind the guard.
  if (pathname === "/mcp") return protectedMcp(request, env);

  // Step 15: a demo webhook RECEIVER (stands in for a client's endpoint).
  if (isDemoInboxPath(pathname)) return demoInbox(request, env.CACHE, pathname);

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
/** The largest /mcp request body we read (the CSV import tool takes 100,000 characters). */
export const MAX_MCP_BODY_BYTES = 256 * 1024;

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
          // A skill:// URI with "." or ".." segments is refused here, because
          // the SDK parses it with new URL(), which quietly resolves
          // ".../monthly-sales-review/../company-playbook/SKILL.md" to another
          // skill. Found by the step 17 CI run (test/skills.test.ts).
          const uri = (message as { params?: { uri?: unknown } }).params?.uri;
          if (typeof uri === "string" && uri.startsWith("skill:") && /(^|\/)(\.|%2e){1,2}(\/|$)/i.test(uri.slice("skill:".length))) {
            const id = (message as { id?: unknown }).id ?? null;
            return Response.json({ jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid skill URI: it must not contain '.' or '..' segments." } });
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

// ---------------------------------------------------------------------------
// Step 20: Stripe.
// The two Stripe secrets are read from env HERE only (ARCHITECTURE.md R4).
// ---------------------------------------------------------------------------
/**
 * The plan, read from Neon. The Workers TEST runtime can't load the pg driver
 * (see test/orders.test.ts), so vitest.config.ts sets TEST_FIXED_PLAN and the
 * Worker tests get that plan instead. Only honoured together with the test
 * embedder, and neither is ever set by cloudflare.config.ts, so a deployed
 * Worker always reads Neon.
 */
async function planFromNeon(data: ReturnType<typeof billingDatabase>): Promise<PlanState> {
  const fixed = (env as unknown as { TEST_FIXED_PLAN?: string }).TEST_FIXED_PLAN;
  if (fixed && String(env.EMBEDDER) === "test" && (fixed === "free" || fixed === "pro" || fixed === "team")) {
    return { plan: fixed, status: "active", limit: PLANS[fixed].monthlyUnits, version: 0 };
  }
  return loadPlan(data);
}

function stripeDeps(env: Env): StripeDeps {
  return { secretKey: env.STRIPE_SECRET_KEY ?? "" };
}

/**
 * A Checkout page for the signed-in company. Only called for an owner or
 * admin (the tool and the gate check the role first). The session id is
 * stored against THIS company in Neon before the link is handed out.
 */
async function startCheckoutFor(env: Env, ctx: TenantContext, plan: PaidPlanId): Promise<{ url: string; sessionId: string }> {
  if (ctx.role !== "admin") throw new Error("only owners and admins can start a checkout");
  const stripe = stripeDeps(env);
  const data = billingDatabase(env, ctx.orgId);
  const lookupKey = PLANS[plan].lookupKey;
  if (!lookupKey) throw new Error("not a paid plan");
  const [priceId, customerId] = await Promise.all([priceIdFor(stripe, lookupKey), stripeCustomerOf(data)]);
  const day = new Date().toISOString().slice(0, 10);
  const session = await createCheckoutSession(stripe, {
    orgId: ctx.orgId,
    userId: ctx.userId,
    priceId,
    customerId,
    successUrl: `${env.BETTER_AUTH_URL}/billing/done`,
    cancelUrl: `${env.BETTER_AUTH_URL}/billing/cancelled`,
    // The same person asking again today for the same plan gets the same page.
    idempotencyKey: `checkout:${ctx.orgId}:${ctx.userId}:${plan}:${customerId ?? "new"}:${day}`,
  });
  await recordCheckoutSession(data, { sessionId: session.id, plan, userId: ctx.userId });
  return { url: session.url, sessionId: session.id };
}

function webhookDeps(env: Env): BillingDeps {
  return {
    billingData: (orgId) => billingDatabase(env, orgId),
    lookup: (kind, id) => lookupBillingCompany(billingConnectionString(env), kind, id),
    pushPlan: async (orgId, state) => {
      await companyUsageFor(env.COMPANY_USAGE, { orgId }).setPlan(state);
    },
  };
}

async function stripeWebhook(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
  // The RAW body: the signature covers these exact bytes.
  const raw = await request.text();
  if (raw.length > MAX_MCP_BODY_BYTES) return new Response("Too large", { status: 413 });
  let event: unknown;
  try {
    event = await verifyStripeSignature(raw, request.headers.get("stripe-signature"), env.STRIPE_WEBHOOK_SECRET ?? "");
  } catch (error) {
    const why = error instanceof StripeSignatureError ? error.message : "unreadable body";
    console.warn(JSON.stringify({ event: "stripe_webhook_rejected", why }));
    return Response.json({ error: "invalid signature" }, { status: 400 });
  }
  try {
    const result = await handleStripeEvent(webhookDeps(env), event);
    const e = event as { id?: string; type?: string };
    console.log(JSON.stringify({ org: "orgId" in result ? result.orgId : "unknown", event: "stripe_webhook", stripeEvent: e.id, type: e.type, outcome: result.outcome }));
    // 200 for everything we handled or chose to ignore, so Stripe stops sending it.
    return Response.json({ received: true, outcome: result.outcome });
  } catch (error) {
    // Database asleep or unreachable: 500, and Stripe retries later. The
    // event id was not recorded (the transaction rolled back), so the retry
    // is processed normally.
    const code = typeof error === "object" && error && "code" in error ? String((error as { code: unknown }).code) : "unknown";
    console.error(JSON.stringify({ event: "stripe_webhook_failed", code }));
    return Response.json({ error: "try again" }, { status: 500 });
  }
}
