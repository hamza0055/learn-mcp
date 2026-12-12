// Year-end sales reports as a DURABLE JOB (step 13).
//
//   start_sales_report   (tool)   records a report row in Neon, starts a
//                                 Workflow instance with the same id, and
//                                 answers AT ONCE with that run id.
//   runSalesReport       (the Workflow's body, in src/report-workflow.ts)
//                                 reads the year's orders page by page, adds
//                                 them up, saves the report, then WAITS for an
//                                 admin's approval and publishes it.
//   get_report_status    (tool, read only) the current step, any error and,
//                                 once saved, a short summary of the report.
//   approve_report       (tool, admins only) sends the approval event the
//                                 waiting Workflow is listening for.
//
// Like baking a wedding cake in a bakery: the order is written in the book
// (the report row) and the customer gets a ticket number (the run id). Each
// stage (layers, icing, decoration) is ticked off in the book when done, so
// if the oven trips, the next baker starts at the first unticked stage, not
// from scratch. At the end the cake waits on the counter for the manager's
// OK before it goes out (step.waitForEvent).
//
// THE RULES OF A WORKFLOW (https://developers.cloudflare.com/workflows/build/rules-of-workflows/)
//  1. Only what a step RETURNS is saved. After a crash or redeploy the run
//     starts again from the top, but each finished step.do just hands back its
//     saved result without running again. So all real work (reading Neon,
//     writing Neon) lives INSIDE steps, and code between steps only decides
//     what to do next from saved results.
//  2. A step can run more than once (a retry after an error, or a crash after
//     the work but before the result was saved). So every step is IDEMPOTENT:
//     reads give the same rows for the same cursor, and every write is an
//     UPDATE of one row keyed by (company, run id) and guarded by the status
//     it expects, so a second run changes nothing.
//  3. Step names are fixed or built from saved values (page numbers), so a
//     replay finds the same names in the same order.
//  4. Step results are small: a page step returns totals for its orders, not
//     the orders themselves.
//
// STEP 14: the same run is also an MCP TASK (src/tasks.ts): the task id is
// the run id is the Workflow instance id. Two things are new here:
//   - a report can cover a PERIOD of 1 to 36 months (fromMonth + months), not
//     only one calendar year, and the first step counts its orders, so the
//     task can show real progress ("page 2 of 3")
//   - a report over 12 months first ASKS the user who started it to confirm
//     the size: the row goes to 'awaiting_confirmation' (the task's
//     input_required status), the Workflow waits for the answer
//     (step.waitForEvent), and tasks/update delivers it. While it waits, the
//     user's membership is checked again every hour, and once more when the
//     answer arrives: a user removed while it waited ends it as cancelled.
//
// TENANCY: the run's params carry the TENANT ENVELOPE (company, user, request
// id) built from the verified token. Every query runs through forTenant()
// for that company, so row-level security applies. AUTHORITY AT RUN TIME:
// the starter is re-checked when the run begins and again right before
// publishing, together with the approver, who must STILL be an admin.
import { span } from "./observability";
import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { WIDGET } from "./widget-uris";
import type { BackgroundDeps } from "./background";
import { forTenant, type TenantCtx } from "./db";
import { envelopeOf, type TenantContext, type TenantEnvelope } from "./tenant";
import { dbError, READ_ONLY, toolError, type ToolResult } from "./tool-results";

// ---------------------------------------------------------------------------
// Shapes and limits
// ---------------------------------------------------------------------------

/** The name of the event approve_report sends and the publish step waits for. */
export const APPROVAL_EVENT = "report-approval";
/** How long a saved report waits for approval before the run ends as expired. */
export const APPROVAL_TIMEOUT = "7 days";
/** Orders read per page step. */
export const PAGE_SIZE = 250;
/** At most this many pages (62,500 orders); a bigger year is reported as cut short. */
export const MAX_PAGES = 250;
/** Every step: up to 3 retries, 10 s, 20 s, 40 s apart, and at most 2 minutes per try. */
export const STEP_RETRIES = { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" }, timeout: "2 minutes" } as const;

/** Step 14: the event tasks/update sends when the user answers the size question. */
export const CONFIRM_EVENT = "report-size-confirmation";
/** A report longer than this many months asks the user to confirm first. */
export const MAX_MONTHS_WITHOUT_CONFIRMATION = 12;
/** The longest period one report may cover. */
export const MAX_MONTHS = 36;
/** The run waits for the answer in rounds of one hour, re-checking the user after each... */
export const CONFIRM_ROUND = "1 hour";
/** ...for at most 24 rounds (a day), then it ends as cancelled. */
export const CONFIRM_ROUNDS = 24;

export const RUN_ID = /^rep_[a-z0-9]{8,40}$/;

export const reportParamsShape = z.object({
  v: z.literal(1),
  envelope: z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string() }),
  runId: z.string().regex(RUN_ID),
  /** The year the period starts in. */
  year: z.number().int().min(2000).max(2100),
  // Step 14 (all optional, so a step-13 style run is still valid):
  /** The month the period starts in (1 = January). Default 1. */
  fromMonth: z.number().int().min(1).max(12).optional(),
  /** How many months the period covers. Default 12. */
  months: z.number().int().min(1).max(MAX_MONTHS).optional(),
  /** true when the user already confirmed a long report (the two-call fallback), so the run doesn't ask again. */
  confirmed: z.boolean().optional(),
});
export type ReportParams = z.infer<typeof reportParamsShape>;

/** The answer to the size question, sent by tasks/update (src/tasks.ts). */
export const confirmationShape = z.object({ userId: z.string().min(1), requestId: z.string(), confirmed: z.boolean() });
export type Confirmation = z.infer<typeof confirmationShape>;

/** The period of a run, with the defaults filled in. */
export function periodOf(p: { year: number; fromMonth?: number; months?: number }): { year: number; fromMonth: number; months: number } {
  return { year: p.year, fromMonth: p.fromMonth ?? 1, months: p.months ?? 12 };
}

/** "2025-07" for July 2025, plus `add` months. */
export function monthKey(year: number, month: number, add = 0): string {
  const index = year * 12 + (month - 1) + add;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
}

/** "2025-07 to 2026-12 (18 months)", or "2025" for a calendar year. */
export function periodLabel(p: { year: number; fromMonth?: number; months?: number }): string {
  const { year, fromMonth, months } = periodOf(p);
  if (fromMonth === 1 && months === 12) return String(year);
  return `${monthKey(year, fromMonth)} to ${monthKey(year, fromMonth, months - 1)} (${months} month${months === 1 ? "" : "s"})`;
}

export function needsConfirmation(p: ReportParams): boolean {
  return periodOf(p).months > MAX_MONTHS_WITHOUT_CONFIRMATION && !p.confirmed;
}

export const approvalShape = z.object({ approverId: z.string().min(1), requestId: z.string() });
export type Approval = z.infer<typeof approvalShape>;

/** Totals for ONE page of orders. Money is in paisa (whole numbers), so adding never rounds. */
export type PageTotals = {
  page: number;
  orders: number;
  revenue: number;
  byMonth: Record<string, { orders: number; revenue: number }>;
  byProduct: Record<string, { quantity: number; revenue: number }>;
  byCustomer: Record<string, { orders: number; revenue: number }>;
  /** The last order id on this page, or null when this was the last page. */
  nextCursor: string | null;
};

export type SalesReport = {
  year: number;
  /** Step 14: the period, e.g. "2025-07" to "2026-12". */
  from?: string;
  to?: string;
  orders: number;
  revenue: number; // rupees, 2 decimals
  average_order: number;
  months: { month: string; orders: number; revenue: number }[];
  top_products: { product: string; quantity: number; revenue: number }[];
  top_customers: { customer: string; orders: number; revenue: number }[];
  pages_read: number;
  cut_short: boolean;
};

/**
 * What runSalesReport needs from a Workflow's `step`. The real WorkflowStep
 * (src/report-workflow.ts) has these, and the tests pass a fake that saves
 * results by step name, so they can replay a run like Cloudflare does.
 */
export type ReportStep = {
  do<T>(name: string, config: typeof STEP_RETRIES, fn: () => Promise<T>): Promise<T>;
  sleep(name: string, duration: string): Promise<void>;
  waitForEvent(name: string, options: { type: string; timeout: string }): Promise<{ payload: unknown }>;
};

export type RunOutcome = { status: "published" | "refused" | "expired" | "cancelled"; reason?: string };

// ---------------------------------------------------------------------------
// The Workflow's body
// ---------------------------------------------------------------------------

/** Runs one report job. The Workflow class calls this with the real `step`. */
export async function runSalesReport(raw: unknown, step: ReportStep, deps: BackgroundDeps): Promise<RunOutcome> {
  // Checking the params is plain code outside any step: it gives the same
  // answer every time the run is replayed, so it is safe here.
  const p = reportParamsShape.parse(raw);
  let stage = "check the starter";
  try {
    // 1. Is the starter still a member? (They may have been removed since.)
    const start = await step.do(stage, STEP_RETRIES, () => checkStarter(deps, p));
    if (start.status !== "ok") return start;

    // 1b. Step 14: a report over 12 months asks the user to confirm its size
    //     first (the task's input_required status), then waits for the answer.
    if (needsConfirmation(p)) {
      stage = "ask to confirm the size";
      await step.do(stage, STEP_RETRIES, () => askToConfirm(deps, p));
      stage = "wait for confirmation";
      const answer = await waitForConfirmation(p, step, deps);
      if (answer.status !== "ok") return answer;
    }

    // 2. Read the year's orders, one page per step. Each step saves only its
    //    page's TOTALS and the cursor for the next page.
    const pages: PageTotals[] = [];
    let cursor: string | null = null;
    for (let page = 1; page <= MAX_PAGES; page++) {
      // step.sleep: a short pause between pages, gentle on Neon. A sleeping
      // run uses no CPU, and on replay a finished sleep is skipped.
      if (page > 1) await step.sleep(`pause before page ${page}`, "2 seconds");
      stage = `read orders page ${page}`;
      const after: string | null = cursor;
      const totals: PageTotals = await step.do(stage, STEP_RETRIES, () => readOrdersPage(deps, p, page, after));
      pages.push(totals);
      cursor = totals.nextCursor;
      if (!cursor) break;
    }

    // 3. Add the pages up. Pure arithmetic on saved results, but still a
    //    step, so its result is saved too and the run can show it as done.
    stage = "compute totals";
    const { fromMonth, months } = periodOf(p);
    const report = await step.do(stage, STEP_RETRIES, async () => computeTotals(p.year, pages, cursor !== null, fromMonth, months));

    // 4. Save the report, owned by the company, and mark it awaiting approval.
    stage = "save the report";
    await step.do(stage, STEP_RETRIES, () => saveReport(deps, p, report));

    // 5. WAIT for an admin's approval. The instance sleeps here (no CPU, no
    //    cost) until approve_report sends the event, or the timeout passes.
    stage = "wait for approval";
    let event: { payload: unknown };
    try {
      event = await step.waitForEvent(stage, { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
    } catch {
      const reason = `Nobody approved the report within ${APPROVAL_TIMEOUT}, so it was not published. Start a new report if it is still needed.`;
      await step.do("mark expired", STEP_RETRIES, () => endRun(deps, p, "expired", reason));
      return { status: "expired", reason };
    }

    // 6. Publish, after re-checking BOTH people in the database right now.
    stage = "publish";
    return await step.do(stage, STEP_RETRIES, () => publishReport(deps, p, event.payload));
  } catch (error) {
    // A step that failed every retry lands here. Record WHERE and a plain
    // reason in the report row, so get_report_status can tell the user what
    // happened and what to do, then fail the instance (the dashboard shows it).
    const reason = `The step "${stage}" kept failing after ${STEP_RETRIES.retries.limit + 1} tries (${plainCause(error)}). Nothing was published. Start a new report in a few minutes.`;
    await step.do("record the failure", STEP_RETRIES, () => endRun(deps, p, "failed", reason)).catch(() => {});
    throw error;
  }
}

/** A short, safe cause: a Postgres error CODE or the error's type, never row values or a stack trace. */
function plainCause(error: unknown): string {
  const code = typeof error === "object" && error && "code" in error ? String((error as { code: unknown }).code) : null;
  if (code) return `database error ${code}`;
  if (error instanceof Error && /timeout|timed out/i.test(error.message)) return "the database did not answer in time";
  return "the database could not be reached";
}

// ---------------------------------------------------------------------------
// The steps. Each one is safe to run twice (rule 2 at the top).
// ---------------------------------------------------------------------------

const REFUSED_STARTER = "Stopped: the user who started this report is no longer a member of the company, so it was not built.";
export const REFUSED_PLAN = "Stopped: the company's plan no longer includes sales reports (it was cancelled or downgraded), so it was not built.";

/**
 * Step 1. Read only, plus guarded UPDATEs: running it twice is harmless.
 * Step 14: it also COUNTS the period's orders (size_orders), for the
 * confirmation form and for progress ("page 2 of 3").
 */
export async function checkStarter(deps: BackgroundDeps, p: ReportParams): Promise<{ status: "ok"; orders?: number } | RunOutcome> {
  const company = await deps.companyData(p.envelope.orgId);
  const head = await readHead(company, p);
  // The run must belong to this company and to the user in the envelope.
  if (!head || head.started_by !== p.envelope.userId) return { status: "refused", reason: "No such report in this company." };
  if (head.status !== "running") return { status: "refused", reason: `The report is already ${head.status}.` };
  const who = await deps.recheck(p.envelope);
  if (!who) {
    await endRun(deps, p, "refused", REFUSED_STARTER);
    return { status: "refused", reason: REFUSED_STARTER };
  }
  // Step 20: the plan is checked at run time too.
  if (!(await deps.planAllows(p.envelope.orgId))) {
    await endRun(deps, p, "refused", REFUSED_PLAN);
    return { status: "refused", reason: REFUSED_PLAN };
  }
  const { year, fromMonth, months } = periodOf(p);
  const orgId = p.envelope.orgId;
  const counted = await forTenant(company, async (sql) => {
    const rows = await sql`
      SELECT count(*)::int AS n FROM orders o
      WHERE o.org_id = ${orgId}
        AND o.order_date >= make_date(${year}::int, ${fromMonth}::int, 1)
        AND o.order_date < (make_date(${year}::int, ${fromMonth}::int, 1) + make_interval(months => ${months}::int))::date`;
    const n = Number(rows[0]?.n ?? 0);
    await sql`UPDATE sales_reports SET size_orders = ${n}, current_step = 'counting orders', updated_at = now()
              WHERE org_id = ${orgId} AND run_id = ${p.runId} AND status = 'running'`;
    return n;
  });
  return { status: "ok" as const, orders: counted };
}

/** How many page steps a period of `orders` orders takes (at least 1). */
export function pagesFor(orders: number | null | undefined): number {
  return Math.max(1, Math.ceil((orders ?? 0) / PAGE_SIZE));
}

// ---------------------------------------------------------------------------
// Step 14: asking the user to confirm a long report
// ---------------------------------------------------------------------------

/**
 * Step 1b. Moves the row to 'awaiting_confirmation', which tasks/get shows as
 * the task's input_required status with the confirmation form. Guarded by
 * status, so running it twice changes nothing.
 */
export async function askToConfirm(deps: BackgroundDeps, p: ReportParams): Promise<{ asked: boolean }> {
  const company = await deps.companyData(p.envelope.orgId);
  const rows = await forTenant(company, (sql) => sql`
    UPDATE sales_reports SET status = 'awaiting_confirmation', current_step = 'waiting for you to confirm the report size', updated_at = now()
    WHERE org_id = ${p.envelope.orgId} AND run_id = ${p.runId} AND status = 'running'
    RETURNING run_id`);
  return { asked: rows.length === 1 };
}

const CANCELLED_REMOVED = "Cancelled: the user who started this report was removed from the company while it waited for their confirmation, so it was not built.";
const CANCELLED_DECLINED = "Cancelled: you chose not to build a report this large. Nothing was built. Ask for a shorter period (12 months or less) if you still need one.";
const CANCELLED_NO_ANSWER = "Cancelled: nobody confirmed the report size within a day, so it was not built. Start it again if it is still needed.";
const CANCELLED_WRONG_USER = "Cancelled: the confirmation did not come from the user who started this report.";

/**
 * Waits for the size answer in rounds of CONFIRM_ROUND. After each round with
 * no answer, one step re-checks the starter: removed -> cancelled at once,
 * even though nobody answered. Step names carry the round number, so a
 * replay finds them in the same order.
 */
async function waitForConfirmation(p: ReportParams, step: ReportStep, deps: BackgroundDeps): Promise<{ status: "ok" } | RunOutcome> {
  for (let round = 1; round <= CONFIRM_ROUNDS; round++) {
    let event: { payload: unknown };
    try {
      event = await step.waitForEvent(`wait for confirmation (round ${round})`, { type: CONFIRM_EVENT, timeout: CONFIRM_ROUND });
    } catch {
      const still = await step.do(`still waiting? (round ${round})`, STEP_RETRIES, () => checkStillWaiting(deps, p));
      if (still.status !== "ok") return still;
      continue;
    }
    return await step.do("check the confirmation", STEP_RETRIES, () => applyConfirmation(deps, p, event.payload));
  }
  await step.do("mark unconfirmed", STEP_RETRIES, () => endRun(deps, p, "cancelled", CANCELLED_NO_ANSWER));
  return { status: "cancelled", reason: CANCELLED_NO_ANSWER };
}

/** After a round with no answer: is the run still waiting, and is its starter still a member? */
export async function checkStillWaiting(deps: BackgroundDeps, p: ReportParams): Promise<{ status: "ok" } | RunOutcome> {
  const company = await deps.companyData(p.envelope.orgId);
  const head = await readHead(company, p);
  // Cancelled through tasks/cancel meanwhile (the Workflow is normally
  // terminated too; this covers a terminate that didn't get through).
  if (!head || head.status !== "awaiting_confirmation") return { status: "cancelled", reason: `The report is ${head?.status ?? "missing"}.` };
  if (!(await deps.recheck(p.envelope))) {
    await endRun(deps, p, "cancelled", CANCELLED_REMOVED);
    return { status: "cancelled", reason: CANCELLED_REMOVED };
  }
  return { status: "ok" };
}

/**
 * AUTHORITY AT RUN TIME, for the answer: it must come from the user who
 * started the run (tasks/update checks this too; the run checks again), and
 * that user must STILL be a member right now. Then: confirmed -> back to
 * 'running'; declined -> cancelled.
 */
export async function applyConfirmation(deps: BackgroundDeps, p: ReportParams, raw: unknown): Promise<{ status: "ok" } | RunOutcome> {
  const parsed = confirmationShape.safeParse(raw);
  const outcome = (reason: string) => endRun(deps, p, "cancelled", reason).then(() => ({ status: "cancelled" as const, reason }));
  if (!parsed.success || parsed.data.userId !== p.envelope.userId) return outcome(CANCELLED_WRONG_USER);
  if (!(await deps.recheck(p.envelope))) return outcome(CANCELLED_REMOVED);
  if (!parsed.data.confirmed) return outcome(CANCELLED_DECLINED);
  const company = await deps.companyData(p.envelope.orgId);
  const rows = await forTenant(company, (sql) => sql`
    UPDATE sales_reports SET status = 'running', current_step = 'confirmed, reading orders', updated_at = now()
    WHERE org_id = ${p.envelope.orgId} AND run_id = ${p.runId} AND status = 'awaiting_confirmation'
    RETURNING run_id`);
  if (rows.length === 1) return { status: "ok" };
  // Already moved on: a retried step (it is 'running' now) or cancelled meanwhile.
  const head = await readHead(company, p);
  return head?.status === "running" ? { status: "ok" } : { status: "cancelled", reason: `The report is ${head?.status ?? "missing"}.` };
}

/**
 * Step 2, once per page. KEYSET paging: "the next PAGE_SIZE orders after
 * order id X". The same cursor always gives the same orders, so a retried
 * page step adds up exactly the same orders. (An order added while the job
 * runs may or may not be counted; the report says when it was built.)
 */
export async function readOrdersPage(deps: BackgroundDeps, p: ReportParams, page: number, after: string | null): Promise<PageTotals> {
  const company = await deps.companyData(p.envelope.orgId);
  const orgId = p.envelope.orgId;
  const { year, fromMonth, months } = periodOf(p);
  const rows = await forTenant(company, async (sql) => {
    // Progress for get_report_status and tasks/get ("page 2 of 3", from the
    // count the first step saved). Guarded by status, so harmless if repeated.
    await sql`UPDATE sales_reports
              SET current_step = 'reading orders, page ' || ${page}::int || ' of ' || greatest(${page}::int, ceil(coalesce(size_orders, 0) / ${PAGE_SIZE}::numeric)::int),
                  pages_done = ${page - 1}, updated_at = now()
              WHERE org_id = ${orgId} AND run_id = ${p.runId} AND status = 'running'`;
    return sql`
      WITH page AS (
        SELECT o.order_id, o.order_date, o.customer_id FROM orders o
        WHERE o.org_id = ${orgId}
          AND o.order_date >= make_date(${year}::int, ${fromMonth}::int, 1)
          AND o.order_date < (make_date(${year}::int, ${fromMonth}::int, 1) + make_interval(months => ${months}::int))::date
          AND (${after}::text IS NULL OR o.order_id > ${after}::text)
        ORDER BY o.order_id
        LIMIT ${PAGE_SIZE}
      )
      SELECT pg.order_id, to_char(pg.order_date, 'YYYY-MM') AS month, c.name AS customer, p.name AS product,
             oi.quantity, round(oi.quantity * oi.unit_price * 100)::bigint AS paisa
      FROM page pg
      JOIN customers c   ON c.org_id = ${orgId} AND c.customer_id = pg.customer_id
      JOIN order_items oi ON oi.org_id = ${orgId} AND oi.order_id = pg.order_id
      JOIN products p    ON p.org_id = ${orgId} AND p.product_id = oi.product_id
      ORDER BY pg.order_id, oi.line_no`;
  });

  const totals: PageTotals = { page, orders: 0, revenue: 0, byMonth: {}, byProduct: {}, byCustomer: {}, nextCursor: null };
  const seen = new Set<string>();
  let last: string | null = null;
  for (const r of rows) {
    const orderId = String(r.order_id);
    const month = String(r.month);
    const customer = String(r.customer);
    const product = String(r.product);
    const paisa = Number(r.paisa);
    const firstLine = !seen.has(orderId);
    seen.add(orderId);
    last = orderId;
    totals.revenue += paisa;
    const m = (totals.byMonth[month] ??= { orders: 0, revenue: 0 });
    m.revenue += paisa;
    const c = (totals.byCustomer[customer] ??= { orders: 0, revenue: 0 });
    c.revenue += paisa;
    const pr = (totals.byProduct[product] ??= { quantity: 0, revenue: 0 });
    pr.quantity += Number(r.quantity);
    pr.revenue += paisa;
    if (firstLine) {
      totals.orders++;
      m.orders++;
      c.orders++;
    }
  }
  // A full page means there may be more orders after the last one.
  totals.nextCursor = seen.size === PAGE_SIZE ? last : null;
  return totals;
}

/** Step 3. Pure: the same pages always give the same report. */
export function computeTotals(year: number, pages: PageTotals[], cutShort: boolean, fromMonth = 1, monthCount = 12): SalesReport {
  const months = new Map<string, { orders: number; revenue: number }>();
  for (let m = 0; m < monthCount; m++) months.set(monthKey(year, fromMonth, m), { orders: 0, revenue: 0 });
  const products = new Map<string, { quantity: number; revenue: number }>();
  const customers = new Map<string, { orders: number; revenue: number }>();
  let orders = 0;
  let revenue = 0;
  for (const pg of pages) {
    orders += pg.orders;
    revenue += pg.revenue;
    for (const [k, v] of Object.entries(pg.byMonth)) {
      const t = months.get(k) ?? { orders: 0, revenue: 0 };
      months.set(k, { orders: t.orders + v.orders, revenue: t.revenue + v.revenue });
    }
    for (const [k, v] of Object.entries(pg.byProduct)) {
      const t = products.get(k) ?? { quantity: 0, revenue: 0 };
      products.set(k, { quantity: t.quantity + v.quantity, revenue: t.revenue + v.revenue });
    }
    for (const [k, v] of Object.entries(pg.byCustomer)) {
      const t = customers.get(k) ?? { orders: 0, revenue: 0 };
      customers.set(k, { orders: t.orders + v.orders, revenue: t.revenue + v.revenue });
    }
  }
  const rupees = (paisa: number) => Math.round(paisa) / 100;
  // Ties are broken by name, so the order never depends on how pages came in.
  const byRevenue = <T extends { revenue: number }>(a: [string, T], b: [string, T]) => b[1].revenue - a[1].revenue || a[0].localeCompare(b[0]);
  return {
    year,
    from: monthKey(year, fromMonth),
    to: monthKey(year, fromMonth, monthCount - 1),
    orders,
    revenue: rupees(revenue),
    average_order: orders ? rupees(revenue / orders) : 0,
    months: [...months].map(([month, v]) => ({ month, orders: v.orders, revenue: rupees(v.revenue) })),
    top_products: [...products].sort(byRevenue).slice(0, 10).map(([product, v]) => ({ product, quantity: v.quantity, revenue: rupees(v.revenue) })),
    top_customers: [...customers].sort(byRevenue).slice(0, 10).map(([customer, v]) => ({ customer, orders: v.orders, revenue: rupees(v.revenue) })),
    pages_read: pages.length,
    cut_short: cutShort,
  };
}

/**
 * Step 4. An UPDATE of this run's one row, only while it is 'running'.
 * Run twice, the second finds it already 'awaiting_approval' and changes
 * nothing, so there is never a second copy of the report.
 */
export async function saveReport(deps: BackgroundDeps, p: ReportParams, report: SalesReport): Promise<{ saved: boolean }> {
  const company = await deps.companyData(p.envelope.orgId);
  const rows = await forTenant(company, (sql) => sql`
    UPDATE sales_reports
    SET report = ${JSON.stringify(report)}::jsonb, status = 'awaiting_approval', pages_done = ${report.pages_read},
        current_step = 'waiting for an admin to approve', updated_at = now()
    WHERE org_id = ${p.envelope.orgId} AND run_id = ${p.runId} AND status = 'running'
    RETURNING run_id`);
  return { saved: rows.length === 1 };
}

const REFUSED_APPROVER_GONE = "Not published: the person who approved it is no longer a member of the company.";
const REFUSED_APPROVER_DEMOTED = "Not published: the person who approved it is no longer a company admin. An admin must approve it again in a new report.";
const REFUSED_STARTER_GONE = "Not published: the user who started this report is no longer a member of the company.";

/**
 * Step 6. AUTHORITY AT RUN TIME: the approval may have been given minutes or
 * days ago. Right before publishing, look both people up AGAIN:
 *   - the approver must still be an ADMIN of the run's company
 *   - the starter must still be a MEMBER of it
 * If either has lost the right, the run ends 'refused' with a reason, and
 * the report is NOT published. The UPDATE is guarded by status, so a
 * retried publish step changes nothing the second time.
 */
export async function publishReport(deps: BackgroundDeps, p: ReportParams, rawApproval: unknown): Promise<RunOutcome> {
  const parsed = approvalShape.safeParse(rawApproval);
  if (!parsed.success) {
    const reason = "Not published: the approval could not be read. An admin can start a new report.";
    await endRun(deps, p, "refused", reason);
    return { status: "refused", reason };
  }
  const approval = parsed.data;
  const approverEnvelope: TenantEnvelope = { orgId: p.envelope.orgId, userId: approval.approverId, requestId: approval.requestId };
  const approver = await deps.recheck(approverEnvelope);
  const starter = await deps.recheck(p.envelope);

  const planOk = await deps.planAllows(p.envelope.orgId);
  const refusal = !approver ? REFUSED_APPROVER_GONE : approver.role !== "admin" ? REFUSED_APPROVER_DEMOTED : !starter ? REFUSED_STARTER_GONE : !planOk ? REFUSED_PLAN : null;
  if (refusal || !approver) {
    const reason = refusal ?? REFUSED_APPROVER_GONE;
    await endRun(deps, p, "refused", reason);
    console.log(JSON.stringify({ org: p.envelope.orgId, requestId: p.envelope.requestId, event: "report_refused", runId: p.runId }));
    return { status: "refused", reason };
  }

  // Written AS THE APPROVER'S company, through the tenant router.
  const rows = await forTenant(deps.dataFor(approver), (sql) => sql`
    UPDATE sales_reports
    SET status = 'published', approved_by = ${approval.approverId}, current_step = 'published',
        reason = NULL, finished_at = now(), updated_at = now()
    WHERE org_id = ${p.envelope.orgId} AND run_id = ${p.runId} AND status = 'awaiting_approval'
    RETURNING run_id`);
  if (rows.length === 0) {
    // Already published by an earlier try of this same step, or stopped.
    const head = await readHead(deps.dataFor(approver), p);
    if (head?.status === "published") return { status: "published" };
    return { status: "refused", reason: `The report is ${head?.status ?? "missing"}, so it was not published.` };
  }
  console.log(JSON.stringify({ org: p.envelope.orgId, requestId: approval.requestId, event: "report_published", runId: p.runId }));
  return { status: "published" };
}

/**
 * Ends a run that has not finished yet. Bookkeeping only: no business data is
 * written. Returns a value (not nothing), because a step's result is saved
 * and a saved result must be a real value.
 */
export async function endRun(deps: BackgroundDeps, p: ReportParams, status: "refused" | "expired" | "failed" | "cancelled", reason: string): Promise<{ ended: string }> {
  const company = await deps.companyData(p.envelope.orgId);
  await forTenant(company, (sql) => sql`
    UPDATE sales_reports SET status = ${status}, reason = ${reason.slice(0, 400)}, current_step = ${status},
           finished_at = now(), updated_at = now()
    WHERE org_id = ${p.envelope.orgId} AND run_id = ${p.runId} AND status IN ('running', 'awaiting_confirmation', 'awaiting_approval')`);
  return { ended: status };
}

type Head = { started_by: string; status: string };

async function readHead(data: TenantCtx, p: ReportParams): Promise<Head | null> {
  const rows = await forTenant(data, (sql) => sql`
    SELECT started_by, status FROM sales_reports WHERE org_id = ${p.envelope.orgId} AND run_id = ${p.runId}`);
  return rows.length ? { started_by: String(rows[0].started_by), status: String(rows[0].status) } : null;
}

async function setStage(data: TenantCtx, p: ReportParams, text: string): Promise<void> {
  await forTenant(data, (sql) => sql`
    UPDATE sales_reports SET current_step = ${text}, updated_at = now()
    WHERE org_id = ${p.envelope.orgId} AND run_id = ${p.runId} AND status = 'running'`);
}

// ---------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------

/**
 * What the tools need from the Workflow binding (env.SALES_REPORT in the
 * Worker, a fake in tests). The instance id IS the run id.
 */
export type ReportWorkflows = {
  create(options: { id: string; params: ReportParams }): Promise<unknown>;
  get(id: string): Promise<{
    status(): Promise<{ status: string }>;
    sendEvent(event: { type: string; payload: Approval | Confirmation }): Promise<void>;
    /** Step 14: stops the run for good (tasks/cancel). */
    terminate(): Promise<void>;
  }>;
};

export const startReportInput = z.object({
  year: z
    .number()
    .int()
    .min(2000)
    .max(2100)
    .optional()
    .describe("The calendar year to report on, e.g. 2026. Leave out for the current year."),
});

/**
 * A new run id. Step 14: it is also a TASK id, which the Tasks spec treats
 * almost like a password (anyone holding it may ask about the task), so it
 * carries the full 128 random bits of a UUID. Every lookup is still filtered
 * by the caller's company, so a guessed id from another company finds nothing.
 */
function newRunId(): string {
  return `rep_${crypto.randomUUID().replaceAll("-", "")}`;
}

/** What a request may ask for: a period, plus whether the user already confirmed a long one. */
export type ReportRequest = { year: number; fromMonth?: number; months?: number; confirmed?: boolean };

export type Begun = { ok: true; runId: string; status: string; existing: boolean } | { ok: false; error: ToolResult };

/**
 * Records a run and starts its Workflow instance: the shared start of
 * start_sales_report (step 13) and generate_sales_report (step 14).
 * One run per period at a time per company: asking again for the same
 * period gets the run already going, instead of a duplicate.
 */
export async function beginReport(ctx: TenantContext, data: TenantCtx, workflows: ReportWorkflows, req: ReportRequest): Promise<Begun> {
  const { year, fromMonth, months } = periodOf(req);
  const runId = newRunId();
  try {
    const existing = await forTenant(data, (sql) => sql`
      SELECT run_id, status FROM sales_reports
      WHERE org_id = ${ctx.orgId} AND report_year = ${year} AND from_month = ${fromMonth} AND months = ${months}
        AND status IN ('running', 'awaiting_confirmation', 'awaiting_approval')
      ORDER BY created_at DESC LIMIT 1`);
    if (existing.length) return { ok: true, runId: String(existing[0].run_id), status: String(existing[0].status), existing: true };
    // 1. Record the run FIRST, so the Workflow (and the status tool, and
    //    tasks/get) can always find it.
    await forTenant(data, (sql) => sql`
      INSERT INTO sales_reports (org_id, run_id, started_by, report_year, from_month, months)
      VALUES (${ctx.orgId}, ${runId}, ${ctx.userId}, ${year}, ${fromMonth}, ${months})`);
  } catch (error) {
    return { ok: false, error: dbError("starting the sales report", error, ctx) };
  }

  // 2. Start the Workflow instance. Its params carry the tenant envelope,
  //    built from the verified context, never from tool input. A plain
  //    calendar year keeps step 13's params exactly.
  const params: ReportParams = { v: 1, envelope: envelopeOf(ctx), runId, year };
  if (fromMonth !== 1 || months !== 12) Object.assign(params, { fromMonth, months });
  if (req.confirmed) params.confirmed = true;
  try {
    await span("workflow.create", { workflow: "sales-report", org: ctx.orgId, runId }, () => workflows.create({ id: runId, params }));
  } catch {
    await forTenant(data, (sql) => sql`
      UPDATE sales_reports SET status = 'failed', reason = 'The report job could not be started.', current_step = 'failed', finished_at = now()
      WHERE org_id = ${ctx.orgId} AND run_id = ${runId}`).catch(() => {});
    console.error(JSON.stringify({ org: ctx.orgId, requestId: ctx.requestId, event: "report_start_failed", runId }));
    return { ok: false, error: toolError("The report job could not be started, so nothing is running. Try again in a minute.") };
  }
  console.log(JSON.stringify({ org: ctx.orgId, requestId: ctx.requestId, event: "report_started", runId, year, fromMonth, months }));
  return { ok: true, runId, status: "running", existing: false };
}

export async function startSalesReport(ctx: TenantContext, data: TenantCtx, workflows: ReportWorkflows, args: z.infer<typeof startReportInput>): Promise<ToolResult> {
  const year = args.year ?? new Date().getUTCFullYear();
  const begun = await beginReport(ctx, data, workflows, { year });
  if (!begun.ok) return begun.error;
  const runId = begun.runId;
  if (begun.existing) {
    return {
      content: [{ type: "text", text: `A ${year} sales report is already ${begun.status === "running" ? "being built" : "waiting for approval"}: run id ${runId}. Call get_report_status with run_id "${runId}". A new one was not started.` }],
      structuredContent: { run_id: runId, status: begun.status, year, already_running: true },
    };
  }
  const text =
    `Sales report for ${year} started, run id ${runId}. It is built in the background in a few steps (reading orders page by page, adding them up, saving the report) ` +
    `and usually takes under a minute, then it waits for a company admin to approve it before it is published. ` +
    `Call get_report_status with run_id "${runId}" to check on it. Do not start it again.`;
  return { content: [{ type: "text", text }], structuredContent: { run_id: runId, status: "running", year } };
}

export const reportStatusInput = z.object({
  run_id: z
    .string()
    .trim()
    .regex(RUN_ID, "A run id looks like rep_3f9a... (from start_sales_report).")
    .optional()
    .describe("The run id start_sales_report returned. Leave out to list your company's 5 most recent reports."),
});

export type StatusRow = {
  run_id: string;
  year: number;
  /** Step 14: the period, e.g. "2025-07 to 2026-12 (18 months)" or "2025". */
  period: string;
  status: string;
  current_step: string;
  reason: string | null;
  started_by: string;
  started_at: string;
  updated_at: string;
  finished_at: string | null;
  /** Step 14: real progress from the Workflow's steps, for the widget and tasks/get. */
  progress: { orders_in_period: number | null; pages_done: number; pages_total: number | null; percent: number };
  summary: ReturnType<typeof summarize> | null;
};

/** A SHORT version of the report for the model: never the raw orders or the saved step state. */
function summarize(r: SalesReport) {
  const best = [...r.months].sort((a, b) => b.revenue - a.revenue)[0];
  return {
    orders: r.orders,
    revenue: r.revenue,
    average_order: r.average_order,
    best_month: best && best.revenue > 0 ? best.month : null,
    months: r.months,
    top_products: r.top_products.slice(0, 5),
    top_customers: r.top_customers.slice(0, 5),
    cut_short: r.cut_short,
  };
}

const DONE = new Set(["awaiting_approval", "published"]);

/** 0 to 100, from the steps' own bookkeeping: counting 5, pages 10 to 90, saved 100. */
function percentOf(status: string, step: string, pagesDone: number, pagesTotal: number | null): number {
  if (DONE.has(status)) return 100;
  if (!pagesTotal || !step.startsWith("reading orders")) return status === "running" ? 5 : 0;
  return Math.min(90, 10 + Math.round((80 * pagesDone) / pagesTotal));
}

/**
 * The company's report rows (one, or the 5 newest), with the Workflow's own
 * status folded in. Shared by get_report_status and tasks/get.
 *
 * ONLY this company's reports: the WHERE says so, and row-level security
 * would hide other companies' rows even if it didn't. A guessed run id from
 * another company simply isn't found.
 */
export async function loadReports(ctx: TenantContext, data: TenantCtx, workflows: ReportWorkflows, runId: string | null): Promise<StatusRow[]> {
  const found = await forTenant(data, (sql) => sql`
    SELECT run_id, report_year, from_month, months, status, current_step, reason, report, started_by, size_orders, pages_done,
           to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS started_at,
           to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at,
           to_char(finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS finished_at
    FROM sales_reports
    WHERE org_id = ${ctx.orgId} AND (${runId}::text IS NULL OR run_id = ${runId})
    ORDER BY created_at DESC LIMIT 5`);
  const rows: StatusRow[] = found.map((r) => {
    const size = r.size_orders === null || r.size_orders === undefined ? null : Number(r.size_orders);
    const pagesTotal = size === null ? null : pagesFor(size);
    const status = String(r.status);
    return {
      run_id: String(r.run_id),
      year: Number(r.report_year),
      period: periodLabel({ year: Number(r.report_year), fromMonth: Number(r.from_month), months: Number(r.months) }),
      status,
      current_step: String(r.current_step),
      reason: r.reason ? String(r.reason) : null,
      started_by: String(r.started_by),
      started_at: String(r.started_at),
      updated_at: String(r.updated_at),
      finished_at: r.finished_at ? String(r.finished_at) : null,
      progress: { orders_in_period: size, pages_done: Number(r.pages_done ?? 0), pages_total: pagesTotal, percent: percentOf(status, String(r.current_step), Number(r.pages_done ?? 0), pagesTotal) },
      summary: r.report ? summarize(r.report as SalesReport) : null,
    };
  });
  // A run still marked running (or waiting for a confirmation) whose Workflow
  // instance has died (errored or terminated without reaching "record the
  // failure") is shown as failed.
  for (const r of rows) {
    if (r.status !== "running" && r.status !== "awaiting_confirmation") continue;
    try {
      const s = (await (await workflows.get(r.run_id)).status()).status;
      if (s === "errored" || s === "terminated") {
        r.status = "failed";
        r.reason ??= `The report job stopped while "${r.current_step}". Nothing was published. Start a new report.`;
      }
    } catch {
      // The engine is unreachable for a moment: show what the database says.
    }
  }
  return rows;
}

export async function getReportStatus(ctx: TenantContext, data: TenantCtx, workflows: ReportWorkflows, args: z.infer<typeof reportStatusInput>): Promise<ToolResult> {
  let rows: StatusRow[];
  try {
    rows = await loadReports(ctx, data, workflows, args.run_id ?? null);
  } catch (error) {
    return dbError("reading the report status", error, ctx);
  }

  if (args.run_id && rows.length === 0) {
    return toolError(`No report "${args.run_id}" was found in your company. Call get_report_status without a run_id to list your company's recent reports.`);
  }
  if (rows.length === 0) {
    return { content: [{ type: "text", text: "Your company has no sales reports yet. Use start_sales_report to build one." }], structuredContent: { reports: [] } };
  }

  const text = rows.map(describeReport).join("\n\n");
  return { content: [{ type: "text", text }], structuredContent: { reports: rows } };
}

export function describeReport(r: StatusRow): string {
  const head = `Report ${r.run_id} (${r.period})`;
  const totals = r.summary
    ? ` ${r.summary.orders} orders, revenue Rs ${r.summary.revenue.toLocaleString("en")}, average order Rs ${r.summary.average_order.toLocaleString("en")}` +
      (r.summary.best_month ? `, best month ${r.summary.best_month}` : "") +
      "." +
      // The text the model reads carries the same top 5 lists as structuredContent,
      // because some clients show the model only the text.
      (r.summary.top_products.length
        ? `\nTop products: ${r.summary.top_products.map((p) => `${p.product} (${p.quantity} units, Rs ${p.revenue.toLocaleString("en")})`).join("; ")}.`
        : "") +
      (r.summary.top_customers.length
        ? `\nTop customers: ${r.summary.top_customers.map((c) => `${c.customer} (${c.orders} orders, Rs ${c.revenue.toLocaleString("en")})`).join("; ")}.`
        : "")
    : "";
  switch (r.status) {
    case "running":
      return `${head}: still being built (${r.progress.percent}%), now ${r.current_step}. Check again in a few seconds.`;
    case "awaiting_confirmation":
      return `${head}: waiting for the user who started it to confirm the size (${r.progress.orders_in_period ?? "?"} orders) before it is built.`;
    case "awaiting_approval":
      return `${head}: built and saved, waiting for a company admin to approve it (approve_report).${totals}`;
    case "published":
      return `${head}: published.${totals}`;
    default:
      return `${head}: ${r.status}. ${r.reason ?? ""}${totals}`.trim();
  }
}

export const approveReportInput = z.object({
  run_id: z.string().trim().regex(RUN_ID, "A run id looks like rep_3f9a... (from start_sales_report or get_report_status).").describe("The report to approve."),
});

export async function approveReport(ctx: TenantContext, data: TenantCtx, workflows: ReportWorkflows, args: z.infer<typeof approveReportInput>): Promise<ToolResult> {
  // The role comes from THIS request's check of the database (step 4), not
  // from the token. The publish step checks it AGAIN before publishing.
  if (ctx.role !== "admin") {
    return toolError("403 Forbidden: only a company admin can approve a sales report. Nothing was approved. Ask an admin of your company to approve it.");
  }
  let status: string | null;
  try {
    const rows = await forTenant(data, (sql) => sql`
      SELECT status FROM sales_reports WHERE org_id = ${ctx.orgId} AND run_id = ${args.run_id}`);
    status = rows.length ? String(rows[0].status) : null;
  } catch (error) {
    return dbError("approving the report", error, ctx);
  }
  // Another company's run id is "not found", exactly like a made-up one.
  if (!status) return toolError(`No report "${args.run_id}" was found in your company. Nothing was approved.`);
  if (status === "running") return toolError(`Report ${args.run_id} is still being built. Wait until get_report_status says it is waiting for approval, then approve it.`);
  if (status === "published") return { content: [{ type: "text", text: `Report ${args.run_id} is already published. Nothing more to do.` }], structuredContent: { run_id: args.run_id, status } };
  if (status !== "awaiting_approval") return toolError(`Report ${args.run_id} is ${status}, so it can't be approved. Start a new report with start_sales_report.`);

  try {
    // The waiting Workflow wakes up with this event. The approver is the
    // VERIFIED caller, never a name the model passes in.
    await (await workflows.get(args.run_id)).sendEvent({ type: APPROVAL_EVENT, payload: { approverId: ctx.userId, requestId: ctx.requestId } });
  } catch {
    return toolError(`The approval for ${args.run_id} could not be delivered. Nothing was approved yet. Try again in a minute.`);
  }
  console.log(JSON.stringify({ org: ctx.orgId, requestId: ctx.requestId, event: "report_approved", runId: args.run_id }));
  return {
    content: [{ type: "text", text: `Approval sent for report ${args.run_id}. It publishes in a few seconds, after checking you are still an admin. Call get_report_status with run_id "${args.run_id}" to confirm.` }],
    structuredContent: { run_id: args.run_id, status: "approval_sent" },
  };
}

export function registerReportTools(server: McpServer, ctx: TenantContext, data: TenantCtx, workflows: ReportWorkflows): void {
  server.registerTool(
    "start_sales_report",
    {
      title: "Start a year-end sales report (older tool)",
      // Step 17 eval E20: for "build the year-end report for 2025" the model
      // picked this older tool over generate_sales_report (step 14), which
      // does the same and more. Kept for clients and scripts that still call
      // it, but its description now sends new requests to the newer tool.
      description:
        "OLDER tool, kept for compatibility: for any new sales report request, including a year-end report, use generate_sales_report instead. " +
        "Use this one only when the user explicitly asks for start_sales_report. " +
        "Starts the year-end sales report for one calendar year: totals by month, top products and top customers. It runs in the background " +
        "and answers at once with a run id; then call get_report_status with that run id until it says the report is waiting for approval. " +
        "A company admin then approves it (approve_report) before it is published. For a quick answer about sales, use get_sales_summary instead.",
      inputSchema: startReportInput,
      annotations: {
        readOnlyHint: false, // it records a report and starts a background job
        destructiveHint: false, // it never changes or deletes orders
        idempotentHint: true, // a second call for the same year returns the run already going
        openWorldHint: false, // only this server's own database and Workflow
      },
    },
    async (args) => startSalesReport(ctx, data, workflows, args),
  );

  // Step 14: shown with the TaskStatus widget, which also calls this tool
  // itself every few seconds to follow a report until it is built.
  registerAppTool(
    server,
    "get_report_status",
    {
      title: "Check a sales report",
      description:
        "Show how a sales report is going: its progress (percent and the step it is on), whether it waits for the user to confirm its size or for approval, " +
        "is published, or stopped and why, and once built, a short summary (orders, revenue, months, top 5 products and customers). Only your company's reports. " +
        "Leave run_id out to list the 5 most recent.",
      inputSchema: reportStatusInput,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGET.taskStatus } },
    },
    async (args) => getReportStatus(ctx, data, workflows, args),
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report",
      description:
        "Approve a year-end sales report that is waiting for approval, so it is published. Company admins only. " +
        "Use only when the user clearly asks to approve that report; check it first with get_report_status.",
      inputSchema: approveReportInput,
      annotations: {
        readOnlyHint: false, // it publishes the report
        destructiveHint: false, // publishing deletes nothing
        idempotentHint: true, // approving twice publishes once
        openWorldHint: false,
      },
    },
    async (args) => approveReport(ctx, data, workflows, args),
  );
}
