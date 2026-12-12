// What BACKGROUND work (the purchase-order Workflow) needs from the Worker.
//
// A Workflow run has no request and no token, only the tenant envelope it
// was started with (company, user, request id). So instead of a tenant
// context it gets three functions:
//
//   recheck      -> look the user up AGAIN in D1, right now: their current
//                   role, or null if they are no longer a member
//   dataFor      -> the tenant router: that user's company database
//   companyData  -> the company's database with NO user rights, only for
//                   bookkeeping (reminders, expiry)
//
// Tests pass fakes with the same shape, so the same code runs in both.
import { companyTier, recheckEnvelope } from "./tenant";
import { databaseFor } from "./tenant-router";
import type { FlowDeps } from "./po-flow";

export function backgroundDeps(env: Env): FlowDeps {
  return {
    recheck: (envelope) => recheckEnvelope(env.AUTH_DB, envelope),
    dataFor: (ctx) => databaseFor(env, ctx),
    companyData: async (orgId) => {
      const { tier, dbBinding } = await companyTier(env.AUTH_DB, orgId);
      // A stand-in context with NO user: only the tier matters to the router here.
      return databaseFor(env, { orgId, userId: "system:po-workflow", role: "member", tier, dbBinding, requestId: "background" });
    },
  };
}
