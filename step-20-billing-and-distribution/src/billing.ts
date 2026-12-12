// Step 20: BILLING RECORDS in Neon, and the Stripe webhook's logic.
//
// The plan of a company changes in ONE way only: a signature-verified Stripe
// event, handled here. Not a tool, not the model, not a widget: the upgrade
// tool only creates a Checkout page; Stripe tells us when it was paid.
//
// The webhook's rules (book lesson 17.9, and the step's attack tests):
//
//   1. FIND THE COMPANY FROM OUR OWN RECORD. A Checkout session id was stored
//      against the company that asked for it (recordCheckoutSession). The
//      webhook looks the company up from that id (or, later, from the
//      subscription id stored with the plan), through one narrow function
//      that returns only the company id. Stripe metadata is never trusted:
//      anyone with our test key could create a session whose metadata names
//      another company.
//   2. SET THE TENANT, then change the plan, inside forTenant(): row-level
//      security applies to the webhook's writes like to any tool's.
//   3. ONCE PER EVENT. The event id goes into stripe_events in the SAME
//      transaction as the change. A second delivery finds it there and does
//      nothing (two deliveries at once: the second waits on the first's
//      primary key, then does nothing).
//   4. NEVER BACKWARDS. company_plans.plan_event_at holds the time of the
//      event applied last; an OLDER event that arrives later is recorded and
//      ignored, so a late "checkout completed" can't undo a newer cancellation.
import { forTenant, type BillingLookup, type Sql, type TenantCtx } from "./db";
import { effectivePlan, limitFor, PAID_PLANS, PLANS, type PaidPlanId, type PlanId, type PlanState } from "./plans";

export type BillingDeps = {
  /** The shared database, as this company (src/tenant-router.ts billingDatabase). */
  billingData: (orgId: string) => TenantCtx;
  /** The webhook's one narrow lookup with no company set (src/db.ts). */
  lookup: (kind: BillingLookup, id: string) => Promise<string | null>;
  /** Pushes the new plan to the company's usage meter (Durable Object). Optional in tests. */
  pushPlan?: (orgId: string, state: PlanState) => Promise<void>;
};

type PlanRow = { plan: string; status: string; usage_limit_override: number | null; version: number | null; stripe_customer_id: string | null };

async function readPlanRow(sql: Sql, orgId: string): Promise<PlanRow | null> {
  const rows = await sql`
    SELECT plan, status, usage_limit_override, stripe_customer_id,
           (extract(epoch FROM plan_event_at) * 1000)::float8 AS version
    FROM company_plans WHERE org_id = ${orgId}`;
  if (!rows.length) return null;
  const r = rows[0];
  return {
    plan: String(r.plan),
    status: String(r.status),
    usage_limit_override: r.usage_limit_override === null ? null : Number(r.usage_limit_override),
    version: r.version === null ? null : Number(r.version),
    stripe_customer_id: r.stripe_customer_id === null ? null : String(r.stripe_customer_id),
  };
}

function stateOf(row: PlanRow | null): PlanState {
  const plan = effectivePlan(row);
  const status = row && (row.status === "past_due" || row.status === "canceled") ? row.status : "active";
  return { plan, status, limit: limitFor(plan, row?.usage_limit_override ?? null), version: row?.version ?? 0 };
}

/** The company's plan, from Neon (no row yet = free). */
export async function loadPlan(data: TenantCtx): Promise<PlanState> {
  return forTenant(data, async (sql) => stateOf(await readPlanRow(sql, data.orgId)));
}

/** The company's Stripe customer id, if it has paid before (so Checkout reuses it). */
export async function stripeCustomerOf(data: TenantCtx): Promise<string | null> {
  return forTenant(data, async (sql) => (await readPlanRow(sql, data.orgId))?.stripe_customer_id ?? null);
}

/** Does the company's plan still allow background jobs (imports, reports)? Checked at run time. */
export async function planAllowsBackground(data: TenantCtx): Promise<boolean> {
  return PLANS[(await loadPlan(data)).plan].backgroundJobs;
}

/**
 * Stores a Checkout session the SERVER just created, against the company of
 * the signed-in owner or admin who asked. The only link the webhook trusts.
 */
export async function recordCheckoutSession(data: TenantCtx, s: { sessionId: string; plan: PaidPlanId; userId: string }): Promise<void> {
  await forTenant(data, (sql) => sql`
    INSERT INTO checkout_sessions (session_id, org_id, plan, created_by)
    VALUES (${s.sessionId}, ${data.orgId}, ${s.plan}, ${s.userId})
    ON CONFLICT (session_id) DO NOTHING`);
}

// ---------------------------------------------------------------------------
// The webhook
// ---------------------------------------------------------------------------

export type StripeEvent = { id: string; type: string; created: number; data: { object: Record<string, unknown> } };

export type WebhookOutcome =
  | { outcome: "applied"; orgId: string; plan: PlanId; status: string }
  | { outcome: "duplicate"; orgId: string }
  | { outcome: "ignored_older"; orgId: string }
  | { outcome: "unknown_company"; why: string }
  | { outcome: "ignored_type"; type: string }
  | { outcome: "malformed" };

/** The event shape we accept. Anything else is acknowledged and ignored. */
export function asStripeEvent(raw: unknown): StripeEvent | null {
  const e = raw as Partial<StripeEvent> | null;
  if (!e || typeof e.id !== "string" || !e.id.startsWith("evt_") || typeof e.type !== "string") return null;
  if (typeof e.created !== "number" || !e.data || typeof e.data.object !== "object" || !e.data.object) return null;
  return e as StripeEvent;
}

const str = (v: unknown) => (typeof v === "string" ? v : null);

/** Stripe subscription status -> ours. */
function statusFrom(stripeStatus: string | null): "active" | "past_due" | "canceled" {
  if (stripeStatus === "active" || stripeStatus === "trialing") return "active";
  if (stripeStatus === "past_due" || stripeStatus === "unpaid" || stripeStatus === "incomplete") return "past_due";
  return "canceled";
}

/** The plan a subscription is for, from its price's lookup key. */
function planFromSubscription(sub: Record<string, unknown>): PaidPlanId | null {
  const items = (sub.items as { data?: { price?: { lookup_key?: unknown } }[] } | undefined)?.data ?? [];
  const key = str(items[0]?.price?.lookup_key);
  return (PAID_PLANS as readonly PaidPlanId[]).find((p) => PLANS[p].lookupKey === key) ?? null;
}

export const HANDLED_TYPES = new Set([
  "checkout.session.completed",
  "checkout.session.expired",
  "customer.subscription.updated",
  "customer.subscription.deleted",
]);

export async function handleStripeEvent(deps: BillingDeps, raw: unknown): Promise<WebhookOutcome> {
  const event = asStripeEvent(raw);
  if (!event) return { outcome: "malformed" };
  if (!HANDLED_TYPES.has(event.type)) return { outcome: "ignored_type", type: event.type };
  const obj = event.data.object;

  // 1. Which company? From OUR record of the id, never from metadata.
  const isCheckout = event.type.startsWith("checkout.session.");
  const id = str(obj.id);
  if (!id || !(isCheckout ? id.startsWith("cs_") : id.startsWith("sub_"))) return { outcome: "malformed" };
  const orgId = await deps.lookup(isCheckout ? "checkout_session" : "subscription", id);
  if (!orgId) return { outcome: "unknown_company", why: isCheckout ? "no Checkout session with this id was created by this server" : "no company has this subscription" };

  // 2. As that company, in one transaction.
  const data = deps.billingData(orgId);
  const eventAt = event.created * 1000;
  const result = await forTenant(data, async (sql): Promise<WebhookOutcome> => {
    // 3. Once per event: the insert and the change commit together.
    const fresh = await sql`
      INSERT INTO stripe_events (event_id, org_id, type, outcome) VALUES (${event.id}, ${orgId}, ${event.type}, 'pending')
      ON CONFLICT (event_id) DO NOTHING RETURNING event_id`;
    if (fresh.length === 0) return { outcome: "duplicate", orgId };

    const current = await readPlanRow(sql, orgId);
    const record = (outcome: string) => sql`UPDATE stripe_events SET outcome = ${outcome} WHERE event_id = ${event.id}`;

    if (event.type === "checkout.session.expired") {
      await sql`UPDATE checkout_sessions SET status = 'expired' WHERE session_id = ${id} AND status = 'open'`;
      await record("session_expired");
      return { outcome: "ignored_type", type: event.type };
    }

    // 4. Never backwards.
    if (current?.version != null && eventAt < current.version) {
      await record("ignored_older");
      return { outcome: "ignored_older", orgId };
    }

    let plan: PlanId;
    let status: "active" | "past_due" | "canceled";
    let subscription: string | null = null;
    let customer: string | null = str(obj.customer);
    if (isCheckout) {
      const rows = await sql`SELECT plan FROM checkout_sessions WHERE session_id = ${id}`;
      plan = String(rows[0]?.plan) as PaidPlanId; // the plan WE stored for this session
      status = "active";
      subscription = str(obj.subscription);
      await sql`UPDATE checkout_sessions SET status = 'completed', completed_at = now() WHERE session_id = ${id}`;
    } else {
      subscription = id;
      status = event.type === "customer.subscription.deleted" ? "canceled" : statusFrom(str(obj.status));
      plan = status === "canceled" ? "free" : (planFromSubscription(obj) ?? effectivePlan(current));
    }

    await sql`
      INSERT INTO company_plans (org_id, plan, status, stripe_customer_id, stripe_subscription_id, plan_event_at, updated_at)
      VALUES (${orgId}, ${plan}, ${status}, ${customer}, ${subscription}, to_timestamp(${event.created}), now())
      ON CONFLICT (org_id) DO UPDATE SET
        plan = EXCLUDED.plan, status = EXCLUDED.status,
        stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, company_plans.stripe_customer_id),
        stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, company_plans.stripe_subscription_id),
        plan_event_at = EXCLUDED.plan_event_at, updated_at = now()`;
    await record("applied");
    return { outcome: "applied", orgId, plan, status };
  });

  // After COMMIT: tell the company's usage meter, so the next call sees it.
  // Also on a duplicate (an earlier push may have failed and Stripe retried).
  if (deps.pushPlan && (result.outcome === "applied" || result.outcome === "duplicate")) {
    await deps.pushPlan(orgId, await loadPlan(data));
  }
  return result;
}
