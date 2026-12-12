// Step 20: BILLING ATTACK TESTS against real Postgres on the dev branch
// (row-level security and the narrow webhook lookup live in Postgres, so
// only Postgres can prove them).
//
//   - a webhook for a Checkout session recorded against company A can't
//     change company B's plan, even when its metadata names B
//   - a Checkout session this server never created changes nothing
//   - the same event delivered twice (also twice AT ONCE) changes the plan once
//   - an older event arriving after a newer one doesn't undo it
//   - a cancellation while an import or report is queued stops the work at
//     its next run-time check
//   - one company can't read another's billing rows
//
// The Stripe events are built here in Stripe's shape; their signatures are
// tested in test/billing.test.ts (the handler below only ever sees events
// that already passed that check).
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant, lookupBillingCompany, type TenantCtx } from "../../src/db";
import { handleStripeEvent, loadPlan, planAllowsBackground, recordCheckoutSession, type BillingDeps } from "../../src/billing";
import { handleImportMessage, REFUSED_PLAN as IMPORT_REFUSED_PLAN, startImport, type ImportDeps, type ImportMessage } from "../../src/imports";
import { checkStarter, REFUSED_PLAN as REPORT_REFUSED_PLAN, type ReportParams } from "../../src/sales-report";
import type { PlanState } from "../../src/plans";
import type { Role, TenantContext, TenantEnvelope } from "../../src/tenant";
import { setting } from "../../scripts/env.mjs";

const run = randomBytes(4).toString("hex");
const A = `billing_a_${run}`;
const B = `billing_b_${run}`;
const OWNER = setting("DATABASE_URL");
const CONNECTOR = setting("CONNECTOR_DATABASE_URL");

const billingData = (orgId: string): TenantCtx => ({ orgId, connectionString: CONNECTOR });
const pushed: { orgId: string; state: PlanState }[] = [];
const deps: BillingDeps = {
  billingData,
  lookup: (kind, id) => lookupBillingCompany(CONNECTOR, kind, id),
  pushPlan: async (orgId, state) => void pushed.push({ orgId, state }),
};

const tenant = (orgId: string, userId = `admin_${orgId}`, role: Role = "admin"): TenantContext => ({ orgId, userId, role, tier: "shared", dbBinding: null, requestId: `req-${run}` });

let n = 0;
const id = (prefix: string) => `${prefix}${run}_${++n}`;
const T0 = 1_800_000_000; // a Stripe `created` time (seconds)

function checkoutCompleted(sessionId: string, created: number, metadataOrg: string) {
  return {
    id: id("evt_test_"),
    type: "checkout.session.completed",
    created,
    data: {
      object: {
        id: sessionId,
        mode: "subscription",
        payment_status: "paid",
        customer: id("cus_test_"),
        subscription: id("sub_test_"),
        // What an attacker controls: Stripe metadata. The handler must ignore it.
        client_reference_id: metadataOrg,
        metadata: { org_id: metadataOrg },
      },
    },
  };
}

function subscriptionDeleted(subscriptionId: string, created: number) {
  return { id: id("evt_test_"), type: "customer.subscription.deleted", created, data: { object: { id: subscriptionId, status: "canceled" } } };
}

async function subscriptionOf(orgId: string): Promise<string> {
  const rows = await forTenant(billingData(orgId), (sql) => sql`SELECT stripe_subscription_id FROM company_plans WHERE org_id = ${orgId}`);
  return String(rows[0].stripe_subscription_id);
}

async function eventsOf(orgId: string): Promise<number> {
  const rows = await forTenant(billingData(orgId), (sql) => sql`SELECT count(*)::int AS n FROM stripe_events WHERE org_id = ${orgId}`);
  return Number(rows[0].n);
}

/** A fresh company A on Pro, through a real checkout session record + webhook. */
async function upgrade(orgId: string, created = T0) {
  const sessionId = id("cs_test_");
  await recordCheckoutSession(billingData(orgId), { sessionId, plan: "pro", userId: `admin_${orgId}` });
  const event = checkoutCompleted(sessionId, created, orgId);
  return { sessionId, event, result: await handleStripeEvent(deps, event) };
}

async function owner(fn: (c: pg.Client) => Promise<void>) {
  const c = new pg.Client({ connectionString: OWNER });
  await c.connect();
  try {
    await fn(c);
  } finally {
    await c.end();
  }
}

const ORGS = () => [A, B, `${A}_dup`, `${A}_race`, `${A}_late`, `${A}_imp`, `${A}_rep`];

beforeAll(async () => {
  // The import test needs a product and a customer to import against.
  await owner(async (c) => {
    const org = `${A}_imp`;
    await c.query("INSERT INTO categories VALUES ($1, 1, 'Bill Category')", [org]);
    await c.query("INSERT INTO products VALUES ($1, 1, 'Bill Product', 1, 100.00)", [org]);
    await c.query("INSERT INTO customers VALUES ($1, 1, 'Bill Customer', 'bill@example.com', 'Lahore')", [org]);
  });
});
afterAll(async () => {
  await owner(async (c) => {
    for (const t of ["stripe_events", "checkout_sessions", "company_plans", "sales_reports", "import_rows", "imports", "order_items", "orders", "customers", "products", "categories"]) {
      await c.query(`DELETE FROM ${t} WHERE org_id = ANY($1)`, [ORGS()]);
    }
  });
});

describe("which company a webhook may change", () => {
  it("a session recorded against A upgrades A, never B, even when its metadata names B", async () => {
    const sessionId = id("cs_test_");
    await recordCheckoutSession(billingData(A), { sessionId, plan: "pro", userId: `admin_${A}` });
    const r = await handleStripeEvent(deps, checkoutCompleted(sessionId, T0, B));
    expect(r).toMatchObject({ outcome: "applied", orgId: A, plan: "pro" });
    expect((await loadPlan(billingData(A))).plan).toBe("pro");
    expect((await loadPlan(billingData(B))).plan).toBe("free");
    expect(pushed.at(-1)).toMatchObject({ orgId: A, state: { plan: "pro" } });
  });

  it("a Checkout session this server never created (made with our key, metadata naming B) changes nothing", async () => {
    const r = await handleStripeEvent(deps, checkoutCompleted(id("cs_test_forged_"), T0, B));
    expect(r.outcome).toBe("unknown_company");
    expect((await loadPlan(billingData(B))).plan).toBe("free");
    expect(await eventsOf(B)).toBe(0);
  });

  it("company B can't see A's checkout sessions or plan (row-level security)", async () => {
    const sessions = await forTenant(billingData(B), (sql) => sql`SELECT session_id FROM checkout_sessions WHERE org_id = ${A}`);
    const plans = await forTenant(billingData(B), (sql) => sql`SELECT plan FROM company_plans WHERE org_id = ${A}`);
    expect(sessions).toHaveLength(0);
    expect(plans).toHaveLength(0);
    // And B can't write a session into A's name.
    await expect(forTenant(billingData(B), (sql) => sql`INSERT INTO checkout_sessions (session_id, org_id, plan, created_by) VALUES (${id("cs_test_")}, ${A}, 'team', 'x')`)).rejects.toThrow();
  });
});

describe("repeated and late events", () => {
  it("the same event delivered twice changes the plan once", async () => {
    const org = `${A}_dup`;
    const { event, result } = await upgrade(org);
    expect(result.outcome).toBe("applied");
    const before = await loadPlan(billingData(org));
    expect(await handleStripeEvent(deps, event)).toMatchObject({ outcome: "duplicate", orgId: org });
    expect(await loadPlan(billingData(org))).toEqual(before);
    expect(await eventsOf(org)).toBe(1);
  });

  it("the same event twice AT ONCE: exactly one is applied", async () => {
    const org = `${A}_race`;
    const sessionId = id("cs_test_");
    await recordCheckoutSession(billingData(org), { sessionId, plan: "team", userId: `admin_${org}` });
    const event = checkoutCompleted(sessionId, T0, org);
    const results = await Promise.all([handleStripeEvent(deps, event), handleStripeEvent(deps, event)]);
    expect(results.map((r) => r.outcome).sort()).toEqual(["applied", "duplicate"]);
    expect(await eventsOf(org)).toBe(1);
    expect((await loadPlan(billingData(org))).plan).toBe("team");
  });

  it("an older event arriving after a newer one doesn't undo it", async () => {
    const org = `${A}_late`;
    await upgrade(org, T0);
    // The customer cancels (newer, T0 + 200)...
    const cancel = await handleStripeEvent(deps, subscriptionDeleted(await subscriptionOf(org), T0 + 200));
    expect(cancel).toMatchObject({ outcome: "applied", plan: "free", status: "canceled" });
    // ...then an older "checkout completed" for another session arrives late (T0 + 100).
    const lateSession = id("cs_test_");
    await recordCheckoutSession(billingData(org), { sessionId: lateSession, plan: "pro", userId: `admin_${org}` });
    expect(await handleStripeEvent(deps, checkoutCompleted(lateSession, T0 + 100, org))).toMatchObject({ outcome: "ignored_older" });
    expect(await loadPlan(billingData(org))).toMatchObject({ plan: "free", status: "canceled" });
  });
});

describe("a cancellation stops queued work at its next run-time check", () => {
  const planDeps = { planAllows: (orgId: string) => planAllowsBackground(billingData(orgId)) };

  it("an import queued on Pro, then the subscription is cancelled: the next batch is refused, no rows saved", async () => {
    const org = `${A}_imp`;
    await upgrade(org);
    const admin = tenant(org);
    const sent: ImportMessage[] = [];
    const queue = { sendBatch: async (msgs: Iterable<{ body: ImportMessage }>) => void sent.push(...[...msgs].map((m) => m.body)) };
    const csv = ["order_date,customer,product,quantity", "2026-11-01,Bill Customer,Bill Product,2", "2026-11-02,Bill Customer,Bill Product,3"].join("\n");
    const started = await startImport(admin, billingData(org), queue, { csv });
    expect(started.isError, started.content[0].text).toBeFalsy();

    // Cancelled while the batch waits in the queue.
    await handleStripeEvent(deps, subscriptionDeleted(await subscriptionOf(org), T0 + 500));

    const importDeps: ImportDeps = {
      recheck: async (e: TenantEnvelope) => (e.orgId === org ? tenant(org, e.userId) : null),
      dataFor: () => billingData(org),
      companyData: async () => billingData(org),
      ...planDeps,
    };
    expect(await handleImportMessage(importDeps, sent[0])).toEqual({ outcome: "refused", why: IMPORT_REFUSED_PLAN });
    const orders = await forTenant(billingData(org), (sql) => sql`SELECT count(*)::int AS n FROM orders WHERE org_id = ${org}`);
    expect(Number(orders[0].n)).toBe(0);
  });

  it("a report started on Pro, then cancelled: its first step refuses to build it", async () => {
    const org = `${A}_rep`;
    await upgrade(org);
    const admin = tenant(org);
    const runId = `rep_${randomBytes(8).toString("hex")}`;
    await forTenant(billingData(org), (sql) => sql`INSERT INTO sales_reports (org_id, run_id, started_by, report_year) VALUES (${org}, ${runId}, ${admin.userId}, 2025)`);
    await handleStripeEvent(deps, subscriptionDeleted(await subscriptionOf(org), T0 + 500));

    const params: ReportParams = { v: 1, envelope: { orgId: org, userId: admin.userId, requestId: admin.requestId }, runId, year: 2025 };
    const reportDeps = {
      recheck: async () => admin,
      dataFor: () => billingData(org),
      companyData: async () => billingData(org),
      ...planDeps,
    };
    expect(await checkStarter(reportDeps, params)).toEqual({ status: "refused", reason: REPORT_REFUSED_PLAN });
    const rows = await forTenant(billingData(org), (sql) => sql`SELECT status, reason FROM sales_reports WHERE org_id = ${org} AND run_id = ${runId}`);
    expect(rows[0]).toMatchObject({ status: "refused", reason: REPORT_REFUSED_PLAN });
  });
});
