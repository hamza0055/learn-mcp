// The TENANT MODULE: who is calling, for which company, with which rights.
//
// It runs ONCE at the start of every /mcp request, after the access token
// has been verified, and its result (the TenantContext) is handed to every
// tool. Think of it as the receptionist at a shared office building: she
// checks your badge once at the door, writes "Ali, company A, admin, floor 3"
// on a visitor slip, and every office you visit reads that slip. No office
// asks you which company you are from, because you could lie.
//
//   userId    -> the token's "sub" claim (signed by our auth server)
//   orgId     -> our company claim, chosen by the person when they connected
//   role      -> NOT from the token: read from D1's member table on THIS
//                request, so a removed member or a demoted admin loses access
//                on their very next call, even with an old token
//   tier      -> shared or dedicated, from D1's tenant table
//   dbBinding -> for dedicated companies, which Hyperdrive binding reaches
//                their own database (only the tenant router reads it)
//   requestId -> a fresh id for this request, for logs and background work
//
// No tool, resource or prompt ever takes a company or user id as input.
import { ORG_CLAIM } from "./auth";

export type Role = "admin" | "member";
export type Tier = "shared" | "dedicated";

export type TenantContext = {
  orgId: string;
  userId: string;
  role: Role;
  tier: Tier;
  /** Only for dedicated companies: the Hyperdrive binding name. */
  dbBinding: string | null;
  requestId: string;
};

/** Better Auth's built-in "owner" role counts as admin; anything else is a member. */
export function toRole(dbRole: string): Role {
  const roles = dbRole.split(",").map((r) => r.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

/**
 * Reads the company's membership row and tier for this user, right now.
 * Returns null if the user is not (or no longer) a member of that company.
 * Shared by resolveTenant (every request) and recheckEnvelope (background work).
 */
async function lookUp(db: D1Database, userId: string, orgId: string) {
  // Prepared statement with ? placeholders: the ids are never pasted into
  // the SQL text, so they cannot change the query.
  return db
    .prepare(
      'SELECT m."role" AS role, t."tier" AS tier, t."db_binding" AS dbBinding ' +
        'FROM "member" m LEFT JOIN "tenant" t ON t."org_id" = m."organizationId" ' +
        'WHERE m."userId" = ? AND m."organizationId" = ? LIMIT 1',
    )
    .bind(userId, orgId)
    .first<{ role: string; tier: string | null; dbBinding: string | null }>();
}

/**
 * Turns VERIFIED token claims into the tenant context, or null when the
 * token names no company or the user is no longer a member of it.
 */
export async function resolveTenant(db: D1Database, claims: Record<string, unknown>): Promise<TenantContext | null> {
  const userId = claims.sub;
  const orgId = claims[ORG_CLAIM];
  if (typeof userId !== "string" || !userId || typeof orgId !== "string" || !orgId) return null;

  const row = await lookUp(db, userId, orgId);
  if (!row) return null;

  const tier: Tier = row.tier === "dedicated" ? "dedicated" : "shared";
  return {
    orgId,
    userId,
    role: toRole(row.role),
    tier,
    dbBinding: tier === "dedicated" ? row.dbBinding : null,
    requestId: crypto.randomUUID(),
  };
}

// ---------------------------------------------------------------------------
// Carrying the context through the MCP SDK.
// The /mcp guard puts the context into authInfo.extra; the server factory
// reads it back out. tenantFrom() re-checks the shape, so a half-filled
// object can never reach a tool.
// ---------------------------------------------------------------------------
export const TENANT_KEY = "tenant";

export function tenantFrom(extra: Record<string, unknown> | undefined): TenantContext | undefined {
  const v = extra?.[TENANT_KEY];
  if (!v || typeof v !== "object") return undefined;
  const t = v as Partial<TenantContext>;
  if (typeof t.orgId !== "string" || !t.orgId || typeof t.userId !== "string" || !t.userId) return undefined;
  if (t.role !== "admin" && t.role !== "member") return undefined;
  if (t.tier !== "shared" && t.tier !== "dedicated") return undefined;
  if (typeof t.requestId !== "string") return undefined;
  return { orgId: t.orgId, userId: t.userId, role: t.role, tier: t.tier, dbBinding: t.dbBinding ?? null, requestId: t.requestId };
}

// ---------------------------------------------------------------------------
// Tenant-scoped NAMES. Everything the server stores or sends is named with
// the company first, so two companies can never share an entry.
// Each part is URL-encoded, so a part containing ":" can't fake a deeper key
// (e.g. a note id "x:org:B" stays one part).
// ---------------------------------------------------------------------------

/** A Workers KV key for this company: tenantKey(ctx, "settings") -> "org:<orgId>:settings". */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (!ctx.orgId) throw new Error("tenantKey needs a company id.");
  if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company.");
  return ["org", ctx.orgId, ...parts].map(encodeURIComponent).join(":");
}

/**
 * A Durable Object name (step 11): one object per company and user,
 * "org:<orgId>:user:<userId>". Pass { companyWide: true } for state the
 * whole company shares, "org:<orgId>".
 */
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">, opts: { companyWide?: boolean } = {}): string {
  if (!ctx.orgId || !ctx.userId) throw new Error("tenantObjectName needs a company and a user.");
  const parts = opts.companyWide ? ["org", ctx.orgId] : ["org", ctx.orgId, "user", ctx.userId];
  return parts.map(encodeURIComponent).join(":");
}

/**
 * The TENANT ENVELOPE: who started a piece of background work (a queue
 * message, a Workflow run, a task, an event). It travels WITH the work, and
 * the handler re-checks it before touching any data (see recheckEnvelope).
 */
export type TenantEnvelope = {
  orgId: string;
  userId: string;
  requestId: string;
};

export function envelopeOf(ctx: TenantContext): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}

/**
 * Background work runs later, maybe hours later. The user may have been
 * removed or demoted since. So before each consequential action, look the
 * user up AGAIN: returns a fresh context, or null with nothing done.
 */
export async function recheckEnvelope(db: D1Database, envelope: TenantEnvelope): Promise<TenantContext | null> {
  if (!envelope?.orgId || !envelope?.userId) return null;
  const row = await lookUp(db, envelope.userId, envelope.orgId);
  if (!row) return null;
  const tier: Tier = row.tier === "dedicated" ? "dedicated" : "shared";
  return {
    orgId: envelope.orgId,
    userId: envelope.userId,
    role: toRole(row.role),
    tier,
    dbBinding: tier === "dedicated" ? row.dbBinding : null,
    requestId: envelope.requestId,
  };
}

/**
 * Step 12: where a company's data lives (its tier), WITHOUT any user's
 * rights. The queue consumer uses it only for bookkeeping that must happen
 * even when the user who started an import is gone: marking the import
 * refused, or marking dead-lettered rows failed. Never for business writes;
 * those always go through recheckEnvelope first.
 */
export async function companyTier(db: D1Database, orgId: string): Promise<Pick<TenantContext, "tier" | "dbBinding">> {
  const row = await db.prepare('SELECT "tier" AS tier, "db_binding" AS dbBinding FROM "tenant" WHERE "org_id" = ? LIMIT 1').bind(orgId).first<{ tier: string; dbBinding: string | null }>();
  const tier: Tier = row?.tier === "dedicated" ? "dedicated" : "shared";
  return { tier, dbBinding: tier === "dedicated" ? (row?.dbBinding ?? null) : null };
}

/** A log line that always starts with the company and request (never row values). */
export function logEvent(ctx: Pick<TenantContext, "orgId" | "requestId">, event: string, fields: Record<string, string | number | boolean> = {}) {
  console.log(JSON.stringify({ org: ctx.orgId, requestId: ctx.requestId, event, ...fields }));
}
