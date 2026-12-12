// What BACKGROUND work needs from the Worker: the queue consumer (step 12)
// and the sales-report Workflow (step 13).
//
// Background work has no request and no token. All it has is the tenant
// envelope it was started with (company, user, request id). So instead of a
// ready-made tenant context, it gets three functions:
//
//   recheck      -> look the user up AGAIN in D1, right now: their current
//                   role, or null if they are no longer a member
//   dataFor      -> the tenant router: that user's company database
//   companyData  -> the company's database with NO user rights, only for
//                   bookkeeping (marking a job refused, failed or expired)
//
// Tests pass fakes with the same shape, so the same code runs in both.
import { companyTier, recheckEnvelope, type TenantContext, type TenantEnvelope } from "./tenant";
import { databaseFor } from "./tenant-router";
import type { TenantCtx } from "./db";

export type BackgroundDeps = {
  recheck(envelope: TenantEnvelope): Promise<TenantContext | null>;
  dataFor(ctx: TenantContext): TenantCtx;
  companyData(orgId: string): Promise<TenantCtx>;
};

export function backgroundDeps(env: Env): BackgroundDeps {
  return {
    recheck: (envelope) => recheckEnvelope(env.AUTH_DB, envelope),
    dataFor: (ctx) => databaseFor(env, ctx),
    companyData: async (orgId) => {
      const { tier, dbBinding } = await companyTier(env.AUTH_DB, orgId);
      // A stand-in context with NO user: only the tier matters to the router here.
      return databaseFor(env, { orgId, userId: "system:background-bookkeeping", role: "member", tier, dbBinding, requestId: "background" });
    },
  };
}
