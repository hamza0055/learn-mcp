// Shared by the report tests (step 13: reports.node.test.ts, step 14:
// tasks.node.test.ts): two test companies with seeded orders on the dev
// branch, a fake membership table, and a FAKE Workflow engine.
//
// The fake engine does what Cloudflare's does, on purpose and on cue:
//   - saves each step's result by name, and on a REPLAY hands the saved
//     result back without running the step again
//   - retries a failing step up to its limit
//   - waits in waitForEvent until the test delivers the event, or times out
//     (approval: one wait; step 14's size confirmation: one wait per round)
//   - terminate() stops the run: no further step runs (step 14, tasks/cancel)
import { randomBytes } from "node:crypto";
import pg from "pg";
import { expect } from "vitest";
import { forTenant, type TenantCtx } from "../../src/db";
import { databaseFor } from "../../src/tenant-router";
import type { Role, TenantContext, TenantEnvelope } from "../../src/tenant";
import type { BackgroundDeps } from "../../src/background";
import {
  APPROVAL_EVENT,
  CONFIRM_EVENT,
  PAGE_SIZE,
  getReportStatus,
  runSalesReport,
  startSalesReport,
  type ReportParams,
  type ReportStep,
  type ReportWorkflows,
  type RunOutcome,
} from "../../src/sales-report";
import { setting } from "../../scripts/env.mjs";

export const run = randomBytes(4).toString("hex");
export const SHOP = `reports_shop_${run}`;
export const RETAIL = `reports_retail_${run}`;
export const YEAR = 2025;
/** More orders than one page, so the job reads two pages. */
export const ORDERS_IN_YEAR = PAGE_SIZE + 10;

export const withDb = (url: string, db: string) => Object.assign(new URL(url), { pathname: `/${db}` }).href;
export const OWNER_SHARED = setting("DATABASE_URL");
export const OWNER_DEDICATED = withDb(OWNER_SHARED, "stockroom_enterprise");
export const CONNECTOR_SHARED = setting("CONNECTOR_DATABASE_URL");
export const env = {
  HYPERDRIVE: { connectionString: CONNECTOR_SHARED },
  HYPERDRIVE_ENTERPRISE: { connectionString: withDb(CONNECTOR_SHARED, "stockroom_enterprise") },
} as unknown as Env;

export const tierOf = (orgId: string) =>
  orgId === RETAIL ? ({ tier: "dedicated", dbBinding: "HYPERDRIVE_ENTERPRISE" } as const) : ({ tier: "shared", dbBinding: null } as const);
export const tenant = (orgId: string, userId = `admin_${orgId}`, role: Role = "admin"): TenantContext => ({ orgId, userId, role, ...tierOf(orgId), requestId: `req-${run}` });
export const data = (orgId: string): TenantCtx => databaseFor(env, tenant(orgId));

// A fake membership table (D1 in the Worker). Tests change it mid-run.
export const members = new Map<string, Role>();
export const memberKey = (orgId: string, userId: string) => `${orgId}|${userId}`;
export const join = (ctx: TenantContext) => members.set(memberKey(ctx.orgId, ctx.userId), ctx.role);
export const deps: BackgroundDeps = {
  recheck: async (e: TenantEnvelope) => {
    const role = members.get(memberKey(e.orgId, e.userId));
    return role ? tenant(e.orgId, e.userId, role) : null;
  },
  dataFor: (ctx) => databaseFor(env, ctx),
  companyData: async (orgId) => data(orgId),
  planAllows: async () => true, // step 20: plan checks have their own tests (billing.node.test.ts)
};

// ---------------------------------------------------------------------------
// The fake engine
// ---------------------------------------------------------------------------

export class Crash extends Error {}
/** Thrown inside a run after terminate(): the engine stopped it for good. */
export class Terminated extends Error {}

type Deferred<T> = { promise: Promise<T>; resolve(v: T): void; reject(e: Error): void };
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  promise.catch(() => {}); // a wait nobody reached must not count as an unhandled rejection
  return { promise, resolve, reject };
}

export type FakeRun = {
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
  // Step 14: the size confirmation, waited for in rounds.
  /** Resolves each time the run starts a confirmation round (the round's number). */
  reachedConfirm(): Promise<number>;
  /** The answer tasks/update sent (sendEvent puts it here). */
  pendingConfirmation?: unknown;
  /** Deliver the pending answer to the round now waiting. */
  answer(): void;
  /** Let the round now waiting time out with no answer. */
  roundTimesOut(): void;
  /** terminate() was called (tasks/cancel). */
  terminated: boolean;
  done: Promise<RunOutcome | Error>;
  status: "running" | "complete" | "errored" | "terminated";
};

export function fakeStepFor(r: FakeRun, onWait: () => void, event: Promise<{ payload: unknown }>, confirm: { round: Deferred<{ payload: unknown }> | null; reached: Deferred<number>[] }): ReportStep {
  let crashed = false;
  let rounds = 0;
  return {
    async do(name, config, fn) {
      if (r.terminated) throw new Terminated(name);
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
      if (r.terminated) throw new Terminated(name);
      if (crashed) throw new Crash(name);
      r.log.push(name);
    },
    async waitForEvent(name, options) {
      if (r.terminated) throw new Terminated(name);
      r.log.push(name);
      if (options.type === CONFIRM_EVENT) {
        rounds++;
        confirm.round = deferred();
        (confirm.reached.shift() ?? deferred<number>()).resolve(rounds);
        return confirm.round.promise;
      }
      onWait();
      return event;
    },
  };
}

/** Starts (or, given `saved`, REPLAYS) a run on the fake engine. */
export function startRun(params: ReportParams, opts: { saved?: Map<string, unknown>; failures?: Record<string, number>; crashAt?: string } = {}): FakeRun {
  let reached!: () => void;
  let release!: (v: { payload: unknown }) => void;
  let expire!: (e: Error) => void;
  const event = new Promise<{ payload: unknown }>((res, rej) => ((release = res), (expire = rej)));
  event.catch(() => {});
  const confirm: { round: Deferred<{ payload: unknown }> | null; reached: Deferred<number>[] } = { round: null, reached: [] };
  const r = {
    params,
    saved: opts.saved ?? new Map(),
    ran: {},
    log: [],
    failures: { ...(opts.failures ?? {}) },
    crashAt: opts.crashAt,
    reachedWait: new Promise<void>((res) => (reached = res)),
    terminated: false,
    status: "running",
  } as unknown as FakeRun;
  r.deliver = () => release({ payload: r.pendingEvent });
  r.timeOut = () => expire(new Error("waitForEvent timed out"));
  r.reachedConfirm = () => {
    const d = deferred<number>();
    confirm.reached.push(d);
    return d.promise;
  };
  r.answer = () => confirm.round?.resolve({ payload: r.pendingConfirmation });
  r.roundTimesOut = () => confirm.round?.reject(new Error("waitForEvent timed out"));
  r.done = runSalesReport(params, fakeStepFor(r, reached, event, confirm), deps).then(
    (out) => ((r.status = "complete"), out),
    (err: Error) => ((r.status = r.terminated ? "terminated" : "errored"), err),
  );
  // terminate() also wakes a run that is waiting, so it ends now.
  Object.defineProperty(r, "kill", {
    value: () => {
      r.terminated = true;
      r.status = "terminated";
      expire(new Terminated("terminated while waiting"));
      confirm.round?.reject(new Terminated("terminated while waiting"));
    },
  });
  return r;
}

/** The fake Workflow binding the tools use. */
export function fakeWorkflows(opts: { failures?: Record<string, number>; failCreate?: boolean } = {}) {
  const runs = new Map<string, FakeRun>();
  const terminated: string[] = [];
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
          expect([APPROVAL_EVENT, CONFIRM_EVENT]).toContain(e.type);
          if (e.type === CONFIRM_EVENT) r.pendingConfirmation = e.payload;
          else r.pendingEvent = e.payload;
        },
        terminate: async () => {
          terminated.push(id);
          (r as unknown as { kill(): void }).kill();
        },
      };
    },
  };
  return { workflows, runs, terminated };
}

export type Status = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export async function status(ctx: TenantContext, workflows: ReportWorkflows, runId?: string) {
  const r = await getReportStatus(ctx, data(ctx.orgId), workflows, runId ? { run_id: runId } : {});
  return { r, s: (r.structuredContent as { reports?: Status[] })?.reports?.[0] as Status };
}

export async function start(ctx: TenantContext, engine: ReturnType<typeof fakeWorkflows>, year = YEAR) {
  const r = await startSalesReport(ctx, data(ctx.orgId), engine.workflows, { year });
  expect(r.isError, r.content[0].text).toBeFalsy();
  const runId = (r.structuredContent as { run_id: string }).run_id;
  return { runId, fake: engine.runs.get(runId)!, result: r };
}

export async function rowOf(orgId: string, runId: string) {
  const rows = await forTenant(data(orgId), (sql) => sql`SELECT * FROM sales_reports WHERE org_id = ${orgId} AND run_id = ${runId}`);
  return rows[0] as Status | undefined;
}

// ---------------------------------------------------------------------------
// Test data: ORDERS_IN_YEAR orders in 2025 (two products, two customers) and
// one order in 2024 that the 2025 report must NOT count.
// ---------------------------------------------------------------------------

export async function seed(ownerUrl: string, org: string, prefix: string) {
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

export async function cleanup(ownerUrl: string) {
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

export const OIL_ORDERS = Math.floor(ORDERS_IN_YEAR / 5);
export const EXPECTED_REVENUE = ORDERS_IN_YEAR * 200 + OIL_ORDERS * 250.5;
