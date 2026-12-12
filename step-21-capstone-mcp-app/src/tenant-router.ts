// The TENANT ROUTER: the ONE place that turns a tenant context into a
// database connection.
//
// Stockroom Inventory keeps every company in shared tables with row-level
// security (the enterprise tier with a dedicated database was left out:
// NOTES.md says why). The tier is still read from D1 for every request, so
// adding a dedicated database later changes only this file: a company
// marked "dedicated" fails CLOSED here (an error, never a quiet fallback to
// the shared database).
import type { TenantCtx } from "./db";
import { envelopeOf, type TenantContext } from "./tenant";

export class TenantRoutingError extends Error {}

type HyperdriveLike = { connectionString: string };

function isHyperdrive(value: unknown): value is HyperdriveLike {
  return !!value && typeof value === "object" && typeof (value as HyperdriveLike).connectionString === "string";
}

/** The database connection for this company. */
export function databaseFor(env: Env, ctx: TenantContext): TenantCtx {
  if (ctx.tier !== "shared") throw new TenantRoutingError("Dedicated databases are not offered by Stockroom Inventory yet.");
  const binding: unknown = env.HYPERDRIVE;
  if (!isHyperdrive(binding)) throw new TenantRoutingError("The database binding HYPERDRIVE is not configured on this Worker.");
  return { orgId: ctx.orgId, connectionString: binding.connectionString, envelope: envelopeOf(ctx) };
}
