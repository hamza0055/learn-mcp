// Step 13: the year-end sales report Workflow, against REAL Postgres on the
// dev branch (row-level security lives in Postgres, so only Postgres can
// prove it).
//
// The Workflow ENGINE is faked: a small stand-in for Cloudflare's `step`
// that does what the engine does, on purpose and on cue:
//   - saves each step's result by name, and on a REPLAY hands the saved
//     result back without running the step again
//   - retries a failing step up to its limit
//   - waits in waitForEvent until the test delivers the approval, or times out
// So the tests can crash a run halfway and resume it, make a step fail and be
// retried, and demote the approver between approval and publish.
//
// Two companies, as in the other tenancy tests: SHOP (shared tier) and
// RETAIL (dedicated tier, its own database).
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant, type TenantCtx } from "../../src/db";
import { databaseFor } from "../../src/tenant-router";
import type { Role, TenantContext, TenantEnvelope } from "../../src/tenant";
import type { BackgroundDeps } from "../../src/background";
import {
  APPROVAL_EVENT,
  PAGE_SIZE,
  approveReport,
  computeTotals,
  getReportStatus,
  publishReport,
  runSalesReport,
  saveReport,
  startSalesReport,
  type PageTotals,
  type ReportParams,
  type ReportStep,
  type ReportWorkflows,
  type RunOutcome,
} from "../../src/sales-report";
import { setting } from "../../scripts/env.mjs";

const run = randomBytes(4).toString("hex");
const SHOP = `reports_shop_${run}`;
const RETAIL = `reports_retail_${run}`;
const YEAR = 2025;
/** More orders than one page, so the job reads two pages. */
const ORDERS_IN_YEAR = PAGE_SIZE + 10;

const withDb = (url: string, db: string) => Object.assign(new URL(url), { pathname: `/${db}` }).href;
const OWNER_SHARED = setting("DATABASE_URL");
const OWNER_DEDICATED = withDb(OWNER_SHARED, "stockroom_enterprise");
const CONNECTOR_SHARED = setting("CONNECTOR_DATABASE_URL");
const env = {
  HYPERDRIVE: { connectionString: CONNECTOR_SHARED },
  HYPERDRIVE_ENTERPRISE: { connectionString: withDb(CONNECTOR_SHARED, "stockroom_enterprise") },
} as unknown as Env;

const tierOf = (orgId: string) =>
  orgId === RETAIL ? ({ tier: "dedicated", dbBinding: "HYPERDRIVE_ENTERPRISE" } as const) : ({ tier: "shared", dbBinding: null } as const);
const tenant = (orgId: string, userId = `admin_${orgId}`, role: Role = "admin"): TenantContext => ({ orgId, userId, role, ...tierOf(orgId), requestId: `req-${run}` });
const data = (orgId: string): TenantCtx => databaseFor(env, tenant(orgId));

// A fake membership table (D1 in the Worker). Tests change it mid-run.
const members = new Map<string, Role>();
const memberKey = (orgId: string, userId: string) => `${orgId}|${userId}`;
const join = (ctx: TenantContext) => members.set(memberKey(ctx.orgId, ctx.userId), ctx.role);
const deps: BackgroundDeps = {
  recheck: async (e: TenantEnvelope) => {
    const role = members.get(memberKey(e.orgId, e.userId));
    return role ? tenant(e.orgId, e.userId, role) : null;
  },
  dataFor: (ctx) => databaseFor(env, ctx),
  companyData: async (orgId) => data(orgId),
};

// ---------------------------------------------------------------------------
// The fake engine
// ---------------------------------------------------------------------------

class Crash extends Error {}

type FakeRun = {
  params: ReportParams;
  /** Saved step results, by step name (what the real engine keeps for a run). */
  saved: Map<string, unknown>;
  /** How many times each step's code actually RAN. */
  ran: Record<string, number>;
  /** Step names in the order they finished, sleeps and waits included. */
  log: string[];
  /** Make a step throw this many times before it works. */
  failures: Record<string, number>;
  /** From this step on, everything throws Crash: the Worker "died". */
  crashAt?: string;
  reachedWait: Promise<void>;
  /** The approval event the run is waiting for (sendEvent puts it here). */
  pendingEvent?: unknown;
  /** Deliver the pending event (or time out) to the waiting run. */
  deliver(): void;
  timeOut(): void;
  done: Promise<RunOutcome | Error>;
  status: "running" | "complete" | "errored";
};

function fakeStepFor(r: FakeRun, onWait: () => void, event: Promise<{ payload: unknown }>): ReportStep {
  let crashed = false;
  return {
    async do(name, config, fn) {
      if (crashed || name === r.crashAt) {
        crashed = true;
        throw new Crash(name);
      }
      if (r.saved.has(name)) return r.saved.get(name) as never; // REPLAY: no second run
      for (let attempt = 0; ; attempt++) {
        r.ran[name] = (r.ran[name] ?? 0) + 1;
        try {
          if ((r.failures[name] ?? 0) > 0) {
            r.failures[name]--;
            throw Object.assign(new Error("terminating connection"), { code: "57P01" });
          }
          const result = await fn();
          r.saved.set(name, result);
          r.log.push(name);
          return result;
        } catch (error) {
          if (attempt >= config.retries.limit) throw error;
        }
      }
    },
    async sleep(name) {
      if (crashed) throw new Crash(name);
      r.log.push(name);
    },
    async waitForEvent(name) {
      r.log.push(name);
      onWait();
      return event;
    },
  };
}

/** Starts (or, given `saved`, REPLAYS) a run on the fake engine. */
function startRun(params: ReportParams, opts: { saved?: Map<string, unknown>; failures?: Record<string, number>; crashAt?: string } = {}): FakeRun {
  let reached!: () => void;
  let release!: (v: { payload: unknown }) => void;
  let expire!: (e: Error) => void;
  const event = new Promise<{ payload: unknown }>((res, rej) => ((release = res), (expire = rej)));
  const r = {
    params,
    saved: opts.saved ?? new Map(),
    ran: {},
    log: [],
    failures: { ...(opts.failures ?? {}) },
    crashAt: opts.crashAt,
    reachedWait: new Promise<void>((res) => (reached = res)),
    status: "running",
  } as unknown as FakeRun;
  r.deliver = () => release({ payload: r.pendingEvent });
  r.timeOut = () => expire(new Error("waitForEvent timed out"));
  r.done = runSalesReport(params, fakeStepFor(r, reached, event), deps).then(
    (out) => ((r.status = "complete"), out),
    (err: Error) => ((r.status = "errored"), err),
  );
  return r;
}

/** The fake Workflow binding the tools use. */
function fakeWorkflows(opts: { failures?: Record<string, number>; failCreate?: boolean } = {}) {
  const runs = new Map<string, FakeRun>();
  const workflows: ReportWorkflows = {
    async create({ id, params }) {
      if (opts.failCreate) throw new Error("workflows unavailable");
      runs.set(id, startRun(params, { failures: opts.failures }));
    },
    async get(id) {
      const r = runs.get(id);
      if (!r) throw new Error("instance not found");
      return {
        status: async () => ({ status: r.status }),
        // Stored, not delivered: the test decides WHEN the run gets it, so it
        // can change someone's role in between.
        sendEvent: async (e) => {
          expect(e.type).toBe(APPROVAL_EVENT);
          r.pendingEvent = e.payload;
        },
      };
    },
  };
  return { workflows, runs };
}

type Status = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function status(ctx: TenantContext, workflows: ReportWorkflows, runId?: string) {
  const r = await getReportStatus(ctx, data(ctx.orgId), workflows, runId ? { run_id: runId } : {});
  return { r, s: (r.structuredContent as { reports?: Status[] })?.reports?.[0] as Status };
}

async function start(ctx: TenantContext, engine: ReturnType<typeof fakeWorkflows>, year = YEAR) {
  const r = await startSalesReport(ctx, data(ctx.orgId), engine.workflows, { year });
  expect(r.isError, r.content[0].text).toBeFalsy();
  const runId = (r.structuredContent as { run_id: string }).run_id;
  return { runId, fake: engine.runs.get(runId)!, result: r };
}

async function rowOf(orgId: string, runId: string) {
  const rows = await forTenant(data(orgId), (sql) => sql`SELECT * FROM sales_reports WHERE org_id = ${orgId} AND run_id = ${runId}`);
  return rows[0] as Status | undefined;
}

// ---------------------------------------------------------------------------
// Test data: ORDERS_IN_YEAR orders in 2025 (two products, two customers) and
// one order in 2024 that the 2025 report must NOT count.
// ---------------------------------------------------------------------------

async function seed(ownerUrl: string, org: string, prefix: string) {
  const c = new pg.Client({ connectionString: ownerUrl });
  await c.connect();
  try {
    await c.query("BEGIN");
    await c.query("INSERT INTO categories VALUES ($1, 1, $2)", [org, `${prefix} Category`]);
    await c.query("INSERT INTO products VALUES ($1, 1, $2, 1, 100.00), ($1, 2, $3, 1, 250.50)", [org, `${prefix} Rice`, `${prefix} Oil`]);
    await c.query("INSERT INTO customers VALUES ($1, 1, $2, $3, 'Karachi'), ($1, 2, $4, $5, 'Lahore')", [
      org, `${prefix} Traders`, `${prefix.toLowerCase()}t@example.com`, `${prefix} Store`, `${prefix.toLowerCase()}s@example.com`,
    ]);
    // Order n: customer 1 if n is odd, else 2; date spread over the year; one
    // line of Rice x2, and every 5th order also Oil x1.
    await c.query(
      `INSERT INTO orders (org_id, order_id, customer_id, order_date)
       SELECT $1, 'SO-' || (2000 + n), CASE WHEN n % 2 = 1 THEN 1 ELSE 2 END, make_date(2025, 1, 1) + (n % 365)
       FROM generate_series(1, $2::int) AS n`,
      [org, ORDERS_IN_YEAR],
    );
    await c.query(
      `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       SELECT $1, 'SO-' || (2000 + n), 1, 1, 2, 100.00 FROM generate_series(1, $2::int) AS n`,
      [org, ORDERS_IN_YEAR],
    );
    await c.query(
      `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       SELECT $1, 'SO-' || (2000 + n), 2, 2, 1, 250.50 FROM generate_series(5, $2::int, 5) AS n`,
      [org, ORDERS_IN_YEAR],
    );
    await c.query("INSERT INTO orders VALUES ($1, 'SO-1999', 1, '2024-12-31')", [org]);
    await c.query("INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 'SO-1999', 1, 1, 99, 100.00)", [org]);
    await c.query("COMMIT");
  } finally {
    await c.end();
  }
}

async function cleanup(ownerUrl: string) {
  const c = new pg.Client({ connectionString: ownerUrl });
  await c.connect();
  try {
    for (const t of ["sales_reports", "order_items", "orders", "customers", "products", "categories"]) {
      await c.query(`DELETE FROM ${t} WHERE org_id = ANY($1)`, [[SHOP, RETAIL]]);
    }
  } finally {
    await c.end();
  }
}

const OIL_ORDERS = Math.floor(ORDERS_IN_YEAR / 5);
const EXPECTED_REVENUE = ORDERS_IN_YEAR * 200 + OIL_ORDERS * 250.5;

beforeAll(async () => {
  await seed(OWNER_SHARED, SHOP, "Shop");
  await seed(OWNER_DEDICATED, RETAIL, "Retail");
});
afterAll(async () => {
  await cleanup(OWNER_SHARED);
  await cleanup(OWNER_DEDICATED);
});

// ---------------------------------------------------------------------------

describe("computeTotals (pure)", () => {
  const page = (n: number, extra: Partial<PageTotals>): PageTotals => ({ page: n, orders: 0, revenue: 0, byMonth: {}, byProduct: {}, byCustomer: {}, nextCursor: null, ...extra });

  it("adds pages up, fills all 12 months and gives the same answer whatever the page order", () => {
    const a = page(1, { orders: 2, revenue: 30000, byMonth: { "2025-01": { orders: 2, revenue: 30000 } }, byProduct: { Rice: { quantity: 3, revenue: 30000 } }, byCustomer: { Ali: { orders: 2, revenue: 30000 } } });
    const b = page(2, { orders: 1, revenue: 5050, byMonth: { "2025-03": { orders: 1, revenue: 5050 } }, byProduct: { Oil: { quantity: 1, revenue: 5050 } }, byCustomer: { Ali: { orders: 1, revenue: 5050 } } });
    const r = computeTotals(2025, [a, b], false);
    expect(r).toMatchObject({ orders: 3, revenue: 350.5, average_order: 116.83, pages_read: 2, cut_short: false });
    expect(r.months).toHaveLength(12);
    expect(r.months[2]).toEqual({ month: "2025-03", orders: 1, revenue: 50.5 });
    expect(r.top_customers).toEqual([{ customer: "Ali", orders: 3, revenue: 350.5 }]);
    expect(computeTotals(2025, [b, a], false)).toEqual({ ...r, pages_read: 2 });
  });
});

describe.each([SHOP, RETAIL])("%s: a report from start to publish", (org) => {
  const admin = tenant(org);
  const member = tenant(org, `member_${org}`, "member");

  beforeAll(() => {
    join(admin);
    join(member);
  });

  it("starts at once with a run id, carries the tenant envelope, reads 2 pages, waits for approval, then publishes", async () => {
    const engine = fakeWorkflows();
    const { runId, fake, result } = await start(member, engine); // any member may START a report
    expect(runId).toMatch(/^rep_/);
    expect(result.content[0].text).toContain("get_report_status");
    // The params carry the envelope from the VERIFIED context, never tool input.
    expect(fake.params).toEqual({ v: 1, envelope: { orgId: org, userId: member.userId, requestId: member.requestId }, runId, year: YEAR });

    await fake.reachedWait;
    expect(fake.log).toEqual([
      "check the starter",
      "read orders page 1",
      "pause before page 2",
      "read orders page 2",
      "compute totals",
      "save the report",
      "wait for approval",
    ]);
    const { s, r } = await status(member, engine.workflows, runId);
    expect(s).toMatchObject({ status: "awaiting_approval", year: YEAR, current_step: "waiting for an admin to approve" });
    // Only 2025's orders: the 2024 order (99 x Rice) is not counted.
    expect(s.summary).toMatchObject({ orders: ORDERS_IN_YEAR, revenue: EXPECTED_REVENUE });
    expect(s.summary.top_products[0]).toMatchObject({ product: `${org === SHOP ? "Shop" : "Retail"} Rice`, quantity: ORDERS_IN_YEAR * 2 });
    expect(s.summary.months).toHaveLength(12);
    expect(r.content[0].text).toContain("waiting for a company admin");

    // A member can't approve: refused before any event is sent.
    const refused = await approveReport(member, data(org), engine.workflows, { run_id: runId });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("403 Forbidden");
    expect(fake.pendingEvent).toBeUndefined();

    const ok = await approveReport(admin, data(org), engine.workflows, { run_id: runId });
    expect(ok.isError, ok.content[0].text).toBeFalsy();
    expect(fake.pendingEvent).toEqual({ approverId: admin.userId, requestId: admin.requestId });
    fake.deliver();
    expect(await fake.done).toEqual({ status: "published" });

    const row = await rowOf(org, runId);
    expect(row).toMatchObject({ status: "published", approved_by: admin.userId, started_by: member.userId });
    expect((await status(admin, engine.workflows, runId)).s.status).toBe("published");
  });

  it("a second start for the same year returns the run already going (no duplicate job)", async () => {
    const engine = fakeWorkflows();
    const first = await start(admin, engine, 2024);
    await first.fake.reachedWait;
    const again = await startSalesReport(admin, data(org), engine.workflows, { year: 2024 });
    expect(again.structuredContent).toMatchObject({ run_id: first.runId, already_running: true });
    expect(engine.runs.size).toBe(1);
    first.fake.timeOut();
    expect(await first.fake.done).toMatchObject({ status: "expired" });
    expect((await rowOf(org, first.runId))?.status).toBe("expired");
  });
});

describe("tenant isolation: a run belongs to one company", () => {
  const shopAdmin = tenant(SHOP);
  const retailAdmin = tenant(RETAIL);

  it("another company can't see or approve the run, even with its exact run id", async () => {
    join(shopAdmin);
    join(retailAdmin);
    const engine = fakeWorkflows();
    const { runId, fake } = await start(shopAdmin, engine, 2023);
    await fake.reachedWait;

    // RETAIL (dedicated) and a THIRD shared company both get "not found".
    const third = tenant(`reports_third_${run}`);
    for (const other of [retailAdmin, third]) {
      const seen = await getReportStatus(other, data(other.orgId), engine.workflows, { run_id: runId });
      expect(seen.isError).toBe(true);
      expect(seen.content[0].text).toContain("No report");
      const approved = await approveReport(other, data(other.orgId), engine.workflows, { run_id: runId });
      expect(approved.isError).toBe(true);
      expect(approved.content[0].text).toContain("No report");
    }
    expect(fake.pendingEvent).toBeUndefined();

    // Row-level security, not only the WHERE: the connector, set to the
    // third company, sees NO sales_reports row at all, even without a filter.
    const rows = await forTenant(data(third.orgId), (sql) => sql`SELECT count(*)::int AS n FROM sales_reports`);
    expect(rows[0].n).toBe(0);
    // And can't write one for SHOP while set to itself.
    await expect(
      forTenant(data(third.orgId), (sql) => sql`INSERT INTO sales_reports (org_id, run_id, started_by, report_year) VALUES (${SHOP}, 'rep_forged0001', 'x', 2025)`),
    ).rejects.toThrow();
    fake.timeOut();
    await fake.done;
  });

  it("a forged envelope (a user who did not start the run) is refused before any data is read", async () => {
    const engine = fakeWorkflows();
    const { runId, fake } = await start(shopAdmin, engine, 2022);
    await fake.reachedWait;
    const forged = startRun({ ...fake.params, envelope: { ...fake.params.envelope, userId: "someone_else" } });
    expect(await forged.done).toMatchObject({ status: "refused", reason: "No such report in this company." });
    expect(forged.ran["read orders page 1"]).toBeUndefined();
    fake.timeOut();
    await fake.done;
    expect((await rowOf(SHOP, runId))?.status).toBe("expired");
  });
});

describe("authority at run time", () => {
  const org = SHOP;

  it("the approver is DEMOTED between approval and publish -> refused, not published", async () => {
    const approver = tenant(org, `approver_${run}`);
    join(approver);
    const engine = fakeWorkflows();
    const { runId, fake } = await start(tenant(org), engine, 2021);
    await fake.reachedWait;

    const ok = await approveReport(approver, data(org), engine.workflows, { run_id: runId });
    expect(ok.isError).toBeFalsy(); // an admin when they approved...
    members.set(memberKey(org, approver.userId), "member"); // ...demoted before the publish step runs
    fake.deliver();

    expect(await fake.done).toMatchObject({ status: "refused", reason: expect.stringContaining("no longer a company admin") });
    const row = await rowOf(org, runId);
    expect(row).toMatchObject({ status: "refused", approved_by: null });
    expect(row?.reason).toContain("no longer a company admin");
    const { r } = await status(tenant(org), engine.workflows, runId);
    expect(r.content[0].text).toContain("refused");
  });

  it("the approver is REMOVED, or the starter is removed -> refused", async () => {
    const engine = fakeWorkflows();
    const starter = tenant(org, `starter_${run}`, "member");
    const approver = tenant(org, `approver2_${run}`);
    join(starter);
    join(approver);

    const a = await start(tenant(org), engine, 2020);
    await a.fake.reachedWait;
    await approveReport(approver, data(org), engine.workflows, { run_id: a.runId });
    members.delete(memberKey(org, approver.userId));
    a.fake.deliver();
    expect(await a.fake.done).toMatchObject({ status: "refused", reason: expect.stringContaining("approved it is no longer a member") });

    join(approver);
    const b = await start(starter, engine, 2019);
    await b.fake.reachedWait;
    await approveReport(approver, data(org), engine.workflows, { run_id: b.runId });
    members.delete(memberKey(org, starter.userId));
    b.fake.deliver();
    expect(await b.fake.done).toMatchObject({ status: "refused", reason: expect.stringContaining("started this report is no longer a member") });
    expect((await rowOf(org, b.runId))?.status).toBe("refused");
  });

  it("a starter removed BEFORE the run begins -> refused at the first step, no orders read", async () => {
    const engine = fakeWorkflows();
    const gone = tenant(org, `gone_${run}`, "member");
    join(gone);
    const params = await (async () => {
      const { fake } = await start(gone, engine, 2018);
      await fake.reachedWait;
      fake.timeOut();
      await fake.done;
      return fake.params;
    })();
    // A fresh run for a new row, started by `gone`, who then leaves at once.
    const runId = `rep_${randomBytes(8).toString("hex")}`;
    await forTenant(data(org), (sql) => sql`INSERT INTO sales_reports (org_id, run_id, started_by, report_year) VALUES (${org}, ${runId}, ${gone.userId}, 2017)`);
    members.delete(memberKey(org, gone.userId));
    const r = startRun({ ...params, runId, year: 2017 });
    expect(await r.done).toMatchObject({ status: "refused" });
    expect(r.ran["read orders page 1"]).toBeUndefined();
    expect((await rowOf(org, runId))?.reason).toContain("no longer a member");
  });
});

describe("durability: retries, crashes and idempotent steps", () => {
  const org = RETAIL;
  const admin = tenant(org);

  beforeAll(() => join(admin));

  it("a step that fails twice is RETRIED and the run still finishes", async () => {
    const engine = fakeWorkflows({ failures: { "read orders page 1": 2 } });
    const { runId, fake } = await start(admin, engine, 2016);
    await fake.reachedWait;
    expect(fake.ran["read orders page 1"]).toBe(3); // 2 failures + the try that worked
    expect((await rowOf(org, runId))?.status).toBe("awaiting_approval");
    fake.timeOut();
    await fake.done;
  });

  it("a step that keeps failing ends the run as failed, with the step and what to do next", async () => {
    const engine = fakeWorkflows({ failures: { "save the report": 99 } });
    const { runId, fake } = await start(admin, engine, 2015);
    const out = await fake.done;
    expect(out).toBeInstanceOf(Error);
    expect(fake.status).toBe("errored");
    expect(fake.ran["save the report"]).toBe(4); // 1 try + 3 retries
    const { s, r } = await status(admin, engine.workflows, runId);
    expect(s.status).toBe("failed");
    expect(s.reason).toContain('"save the report" kept failing after 4 tries');
    expect(s.reason).toContain("Start a new report");
    expect(r.content[0].text).not.toContain("terminating connection"); // no raw error text
  });

  it("a CRASH halfway: the replay reuses saved steps and does not read the orders again", async () => {
    const engine = fakeWorkflows();
    const { runId, fake } = await start(admin, engine, 2025);
    await fake.reachedWait;
    fake.timeOut();
    await fake.done; // (this run expired; reuse its params for a fresh row below)

    const runId2 = `rep_${randomBytes(8).toString("hex")}`;
    await forTenant(data(org), (sql) => sql`INSERT INTO sales_reports (org_id, run_id, started_by, report_year) VALUES (${org}, ${runId2}, ${admin.userId}, ${YEAR})`);
    const params = { ...fake.params, runId: runId2 };

    // First attempt: the Worker dies at "save the report".
    const first = startRun(params, { crashAt: "save the report" });
    expect(await first.done).toBeInstanceOf(Crash);
    expect((await rowOf(org, runId2))?.status).toBe("running"); // nothing saved yet
    expect(first.saved.has("read orders page 2")).toBe(true);

    // The REPLAY, with the saved results: the finished steps don't run again.
    const replay = startRun(params, { saved: first.saved });
    await replay.reachedWait;
    expect(replay.ran["check the starter"]).toBeUndefined();
    expect(replay.ran["read orders page 1"]).toBeUndefined();
    expect(replay.ran["read orders page 2"]).toBeUndefined();
    expect(replay.ran["save the report"]).toBe(1);
    const row = await rowOf(org, runId2);
    expect(row).toMatchObject({ status: "awaiting_approval" });
    expect(row?.report.orders).toBe(ORDERS_IN_YEAR);
    replay.timeOut();
    await replay.done;
    expect(runId).not.toBe(runId2);
  });

  it("save and publish are IDEMPOTENT: running either twice changes nothing the second time", async () => {
    const engine = fakeWorkflows();
    const { runId, fake } = await start(admin, engine, 2014);
    await fake.reachedWait;
    const report = fake.saved.get("compute totals") as Parameters<typeof saveReport>[2];
    expect(await saveReport(deps, fake.params, report)).toEqual({ saved: false }); // already saved once
    const count = await forTenant(data(org), (sql) => sql`SELECT count(*)::int AS n FROM sales_reports WHERE org_id = ${org} AND run_id = ${runId}`);
    expect(count[0].n).toBe(1);

    const approval = { approverId: admin.userId, requestId: "r1" };
    expect(await publishReport(deps, fake.params, approval)).toEqual({ status: "published" });
    const before = await rowOf(org, runId);
    expect(await publishReport(deps, fake.params, approval)).toEqual({ status: "published" }); // a retried publish step
    expect((await rowOf(org, runId))?.finished_at).toEqual(before?.finished_at);
    fake.pendingEvent = approval;
    fake.deliver();
    expect(await fake.done).toEqual({ status: "published" });
  });

  it("if the Workflow can't be started, the run is recorded as failed and the tool says so", async () => {
    const engine = fakeWorkflows({ failCreate: true });
    const r = await startSalesReport(admin, data(org), engine.workflows, { year: 2013 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("could not be started");
    const rows = await forTenant(data(org), (sql) => sql`SELECT status FROM sales_reports WHERE org_id = ${org} AND report_year = 2013`);
    expect(rows.map((x) => x.status)).toEqual(["failed"]);
  });
});
