// The TENANT ROUTER: the ONE place that turns a tenant context into a
// database connection.
//
//   shared tier     -> env.HYPERDRIVE (shared Neon tables, row-level security)
//   dedicated tier  -> env[<db_binding>], e.g. env.HYPERDRIVE_ENTERPRISE,
//                      a Hyperdrive config pointing at that company's OWN
//                      Neon database (same migrations, RLS still on)
//
// Like a post office sorter: every letter (query) gets the same envelope
// (forTenant), and only the sorter decides which van (database) it goes in.
// Tools never see the van; they just call forTenant(databaseFor(env, ctx), ...).
//
// It FAILS CLOSED: if a dedicated company's binding is missing, the call
// errors instead of quietly falling back to the shared database (which would
// put the retailer's data where its contract says it must not be).
import type { TenantCtx } from "./db";
import { envelopeOf, type TenantContext } from "./tenant";

export class TenantRoutingError extends Error {}

type HyperdriveLike = { connectionString: string };

function isHyperdrive(value: unknown): value is HyperdriveLike {
  return !!value && typeof value === "object" && typeof (value as HyperdriveLike).connectionString === "string";
}

/** Which binding name serves this company (exported for tests and logs). */
export function bindingFor(ctx: Pick<TenantContext, "tier" | "dbBinding">): string {
  if (ctx.tier === "shared") return "HYPERDRIVE";
  if (!ctx.dbBinding || !/^HYPERDRIVE_[A-Z0-9_]+$/.test(ctx.dbBinding)) {
    throw new TenantRoutingError("This company is on the dedicated tier but has no valid database binding.");
  }
  return ctx.dbBinding;
}

/** The database connection for this company. */
export function databaseFor(env: Env, ctx: TenantContext): TenantCtx {
  const name = bindingFor(ctx);
  const binding = (env as unknown as Record<string, unknown>)[name];
  if (!isHyperdrive(binding)) {
    throw new TenantRoutingError(`The database binding ${name} is not configured on this Worker.`);
  }
  return { orgId: ctx.orgId, connectionString: binding.connectionString, envelope: envelopeOf(ctx) };
}

/**
 * Step 20: where BILLING records live. Billing is Stockroom's own record about
 * a customer, kept in the SHARED database for every company (also dedicated
 * ones), so the Stripe webhook, which has no user, looks in one place.
 */
export function billingDatabase(env: Env, orgId: string): TenantCtx {
  const binding = (env as unknown as Record<string, unknown>).HYPERDRIVE;
  if (!isHyperdrive(binding)) throw new TenantRoutingError("The database binding HYPERDRIVE is not configured on this Worker.");
  return { orgId, connectionString: binding.connectionString };
}

/** The shared database's connection string, for the webhook's one narrow lookup (src/db.ts). */
export function billingConnectionString(env: Env): string {
  return billingDatabase(env, "lookup").connectionString;
}
