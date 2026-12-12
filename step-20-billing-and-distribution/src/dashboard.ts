// Step 19: the INTENT-DRIVEN SALES DASHBOARD (generative UI, "approved parts").
//
// The user asks in plain language ("how did we do last quarter?"). The model
// picks the screen by calling show_sales_dashboard with a LAYOUT: a list of
// panels, each one of FIVE approved widget types from the widget library
// (widgets/shared/ui.tsx):
//
//   kpi     KPI cards: revenue, orders, units, average order, active customers,
//           each with the change against the previous period
//   chart   a bar chart grouped by month, product, customer, category, city or
//           weekday; by month it can add a FORECAST (hatched bars)
//   table   one of seven fixed tables (recent orders, top products, ...)
//   report  the latest year-end/period sales report (the step 13 Workflow)
//   draft   the user's draft order (their step 11 Durable Object)
//
// SAFETY: what the model may compose is closed. The input is a Zod
// discriminated union of those five types with enums for every data source,
// so an unknown widget, an unknown table or raw HTML is refused before any
// code runs (book lesson 20.10, "approved parts"). The model never sends SQL,
// HTML or a company id: every number below comes from a fixed query run
// inside forTenant() for the signed-in company (row-level security too), the
// draft from the user's own Durable Object (named from the verified token),
// and the report from the company's own sales_reports rows.
//
// WHERE EACH PANEL'S DATA COMES FROM (book lesson 20.15: feed each widget
// from the store that holds that piece, never a second copy):
//   kpi, chart, table (orders/products/customers)  Neon, the business tables
//   table recent_imports                           Neon `imports` rows, written by the Queue consumer (step 12)
//   table recent_reports, report                   Neon `sales_reports`, written by the Workflow (step 13)
//   draft                                          the UserState Durable Object (step 11)
import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { forTenant, type Row, type Sql, type TenantCtx } from "./db";
import { dbError, READ_ONLY, toolError, untrusted, type ToolResult } from "./tool-results";
import { WIDGET } from "./widget-uris";
import type { TenantContext } from "./tenant";
import type { Draft } from "./user-state";

// ---------------------------------------------------------------------------
// Periods. The model names a period ("last_quarter"); the SERVER turns it into
// dates, so "last quarter" means the same thing in Claude and ChatGPT, and the
// comparison period is always the one just before it.
// ---------------------------------------------------------------------------
export const PERIODS = [
  "this_month",
  "last_month",
  "this_quarter",
  "last_quarter",
  "this_year",
  "last_year",
  "last_30_days",
  "last_90_days",
  "last_12_months",
  "all_time",
  "custom",
] as const;
export type PeriodPreset = (typeof PERIODS)[number];

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-07-01.");

export const periodInput = z
  .object({
    preset: z.enum(PERIODS).describe("The period the user means. Quarters are calendar quarters (Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec). Use custom with from_date and to_date for anything else (for example one named month)."),
    from_date: isoDate.optional().describe("Only with preset custom: the first day (YYYY-MM-DD)."),
    to_date: isoDate.optional().describe("Only with preset custom: the last day (YYYY-MM-DD)."),
  })
  .refine((p) => p.preset !== "custom" || (p.from_date && p.to_date), { message: "preset custom needs from_date and to_date." })
  .refine((p) => !p.from_date || !p.to_date || p.from_date <= p.to_date, { message: "from_date must be on or before to_date." });
export type PeriodArgs = z.infer<typeof periodInput>;

export type Range = { from: string | null; to: string | null; label: string };
export type ResolvedPeriod = Range & { previous: Range | null };

const day = (d: Date) => d.toISOString().slice(0, 10);
const utc = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d));
const addDays = (iso: string, n: number) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return day(d);
};
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Calendar month m (0-11, may be out of range) of year y, as a Range. */
function monthRange(y: number, m: number): Range {
  const first = utc(y, m, 1);
  const last = utc(y, m + 1, 0);
  return { from: day(first), to: day(last), label: `${MONTHS[first.getUTCMonth()]} ${first.getUTCFullYear()}` };
}
function quarterRange(y: number, q: number): Range {
  // q may be -1 or 4: normalise through the month arithmetic of Date.
  const first = utc(y, q * 3, 1);
  const last = utc(y, q * 3 + 3, 0);
  return { from: day(first), to: day(last), label: `Q${Math.floor(first.getUTCMonth() / 3) + 1} ${first.getUTCFullYear()}` };
}
const yearRange = (y: number): Range => ({ from: `${y}-01-01`, to: `${y}-12-31`, label: String(y) });

/** Turns a preset into dates, plus the period just before it for comparisons. `today` is YYYY-MM-DD (UTC). */
export function resolvePeriod(p: PeriodArgs, today: string): ResolvedPeriod {
  const t = new Date(`${today}T00:00:00Z`);
  const y = t.getUTCFullYear();
  const m = t.getUTCMonth();
  const q = Math.floor(m / 3);
  const rolling = (days: number, label: string): ResolvedPeriod => {
    const from = addDays(today, -(days - 1));
    return { from, to: today, label, previous: { from: addDays(from, -days), to: addDays(from, -1), label: `the ${days} days before` } };
  };
  switch (p.preset) {
    case "this_month":
      return { ...monthRange(y, m), previous: monthRange(y, m - 1) };
    case "last_month":
      return { ...monthRange(y, m - 1), previous: monthRange(y, m - 2) };
    case "this_quarter":
      return { ...quarterRange(y, q), previous: quarterRange(y, q - 1) };
    case "last_quarter":
      return { ...quarterRange(y, q - 1), previous: quarterRange(y, q - 2) };
    case "this_year":
      return { ...yearRange(y), previous: yearRange(y - 1) };
    case "last_year":
      return { ...yearRange(y - 1), previous: yearRange(y - 2) };
    case "last_30_days":
      return rolling(30, "last 30 days");
    case "last_90_days":
      return rolling(90, "last 90 days");
    case "last_12_months": {
      const r = monthRange(y, m - 11);
      return { from: r.from, to: monthRange(y, m).to, label: "last 12 months", previous: { from: monthRange(y, m - 23).from, to: monthRange(y, m - 12).to, label: "the 12 months before" } };
    }
    case "all_time":
      return { from: null, to: null, label: "all time", previous: null };
    case "custom": {
      const from = p.from_date!;
      const to = p.to_date!;
      const len = daysBetween(from, to) + 1;
      return { from, to, label: `${from} to ${to}`, previous: { from: addDays(from, -len), to: addDays(from, -1), label: `the ${len} days before` } };
    }
  }
}

// ---------------------------------------------------------------------------
// The approved panel types (the ONLY things the model can put on the screen).
// ---------------------------------------------------------------------------
export const KPI_METRICS = ["revenue", "orders", "units", "average_order", "active_customers"] as const;
export const CHART_GROUPS = ["month", "product", "customer", "category", "city", "weekday"] as const;
export const MEASURES = ["revenue", "orders", "units"] as const;
export const TABLES = ["recent_orders", "top_products", "top_customers", "slow_movers", "inactive_customers", "recent_imports", "recent_reports"] as const;

const kpiPanel = z.object({
  widget: z.literal("kpi"),
  metrics: z
    .array(z.enum(KPI_METRICS))
    .min(1)
    .max(5)
    .default(["revenue", "orders", "average_order"])
    .describe("Which KPI cards to show. Each card also shows the change against the previous period."),
});
const chartPanel = z.object({
  widget: z.literal("chart"),
  group_by: z.enum(CHART_GROUPS).describe("month for trends over time; product/customer/category/city for rankings; weekday for patterns in the week."),
  measure: z.enum(MEASURES).default("revenue").describe("What the bars measure."),
  limit: z.number().int().min(1).max(24).default(10).describe("How many bars (largest first; months in date order, the last ones kept)."),
  forecast_months: z
    .number()
    .int()
    .min(0)
    .max(6)
    .default(0)
    .describe("Only with group_by month: add this many FORECAST months after the period (a straight-line trend of up to 6 complete months). Use for 'forecast', 'projection', 'what next'."),
});
const tablePanel = z.object({
  widget: z.literal("table"),
  data: z
    .enum(TABLES)
    .describe(
      "recent_orders: newest orders in the period. top_products / top_customers: biggest by revenue in the period. slow_movers: products with the fewest units in the period. " +
        "inactive_customers: no order in the last 90 days of data. recent_imports: the user's own bulk imports (step 12 queue). recent_reports: the company's sales report runs (step 13 workflow).",
    ),
  limit: z.number().int().min(1).max(20).default(5).describe("Rows to show."),
});
const reportPanel = z.object({ widget: z.literal("report") });
const draftPanel = z.object({ widget: z.literal("draft") });

export const panelInput = z.discriminatedUnion("widget", [kpiPanel, chartPanel, tablePanel, reportPanel, draftPanel]);
export type PanelArgs = z.infer<typeof panelInput>;

export const dashboardInput = z.object({
  title: z.string().trim().min(1).max(80).optional().describe("A short heading for the screen, in the user's words (plain text)."),
  period: periodInput.default({ preset: "this_month" }).describe("The period every panel uses. Default this month."),
  panels: z
    .array(panelInput)
    .min(1, "Give at least one panel.")
    .max(6, "A dashboard has at most 6 panels; keep the screen focused on the question.")
    .describe("The panels to show, top to bottom: the layout of the screen. Pick only what answers the question."),
});
export type DashboardArgs = z.infer<typeof dashboardInput>;

// ---------------------------------------------------------------------------
// The data behind each panel.
// ---------------------------------------------------------------------------
export type Panel =
  | { widget: "kpi"; title: string; cards: { metric: string; label: string; format: "rupees" | "count"; value: number; previous: number | null }[] }
  | {
      widget: "chart";
      title: string;
      group_by: string;
      measure: string;
      format: "rupees" | "count";
      bars: { label: string; value: number; projected: boolean }[];
      forecast: { method: string; months_used: number } | null;
    }
  | { widget: "table"; title: string; data: string; columns: { key: string; label: string; format?: "rupees" | "count" | "text" }[]; rows: Row[] }
  | { widget: "report"; title: string; report: unknown | null }
  | { widget: "draft"; title: string; draft: { customer: string | null; items: { product: string; quantity: number }[]; updatedAt: string } | null };

export type StatusLike = { run_id: string; period: string; status: string; summary: unknown | null; started_at: string };

export type DashboardDeps = {
  ctx: TenantContext;
  data: TenantCtx;
  /** The signed-in user's draft (their own Durable Object). */
  readDraft: () => Promise<Draft | null>;
  /** The company's recent report runs (step 13), newest first. */
  loadReports: () => Promise<StatusLike[]>;
  /** YYYY-MM-DD, UTC. Tests pass a fixed day. */
  today?: string;
};

const LABELS: Record<string, string> = {
  revenue: "Revenue",
  orders: "Orders",
  units: "Units sold",
  average_order: "Average order",
  active_customers: "Active customers",
};
const fmtOf = (metric: string): "rupees" | "count" => (metric === "revenue" || metric === "average_order" ? "rupees" : "count");

async function kpiTotals(sql: Sql, org: string, r: Range) {
  const rows = await sql`
    SELECT count(DISTINCT o.order_id)::int AS orders,
           coalesce(sum(i.quantity), 0)::int AS units,
           coalesce(sum(i.quantity * i.unit_price), 0)::text AS revenue,
           count(DISTINCT o.customer_id)::int AS active_customers
    FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
    WHERE o.org_id = ${org}
      AND (${r.from}::date IS NULL OR o.order_date >= ${r.from}::date)
      AND (${r.to}::date   IS NULL OR o.order_date <= ${r.to}::date)`;
  const t = rows[0];
  const revenue = Number(t.revenue);
  const orders = Number(t.orders);
  return {
    revenue,
    orders,
    units: Number(t.units),
    active_customers: Number(t.active_customers),
    // Rounded to whole paisa by the server, so the model never divides.
    average_order: orders ? Math.round((revenue / orders) * 100) / 100 : 0,
  } as Record<string, number>;
}

async function groupedTotals(sql: Sql, org: string, r: Range, groupBy: string) {
  return sql`
    SELECT CASE ${groupBy}::text
             WHEN 'month'    THEN to_char(o.order_date, 'YYYY-MM')
             WHEN 'product'  THEN p.name
             WHEN 'customer' THEN cu.name
             WHEN 'category' THEN c.name
             WHEN 'city'     THEN cu.city
             ELSE to_char(o.order_date, 'ID Day') END AS label,
           count(DISTINCT o.order_id)::int AS orders,
           sum(i.quantity)::int AS units,
           sum(i.quantity * i.unit_price)::text AS revenue
    FROM orders o
    JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
    JOIN products p    ON p.org_id = i.org_id AND p.product_id = i.product_id
    JOIN categories c  ON c.org_id = p.org_id AND c.category_id = p.category_id
    JOIN customers cu  ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
    WHERE o.org_id = ${org}
      AND (${r.from}::date IS NULL OR o.order_date >= ${r.from}::date)
      AND (${r.to}::date   IS NULL OR o.order_date <= ${r.to}::date)
    GROUP BY 1`;
}

/** Monthly totals of the whole company history (small: one row per month). */
async function monthlySeries(sql: Sql, org: string) {
  return sql`
    SELECT to_char(o.order_date, 'YYYY-MM') AS month,
           count(DISTINCT o.order_id)::int AS orders,
           sum(i.quantity)::int AS units,
           sum(i.quantity * i.unit_price)::text AS revenue
    FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
    WHERE o.org_id = ${org}
    GROUP BY 1 ORDER BY 1`;
}

const nextMonth = (ym: string, n = 1) => {
  const [y, m] = ym.split("-").map(Number);
  const d = utc(y, m - 1 + n, 1);
  return d.toISOString().slice(0, 7);
};

/**
 * A straight-line forecast: least squares through up to 6 complete months
 * ending at `endMonth`, projected `n` months ahead, never below zero. Simple
 * on purpose: the point is that the SERVER computes it the same way every
 * time, and the screen marks it as a forecast.
 */
export function linearForecast(history: { month: string; value: number }[], endMonth: string, n: number): { month: string; value: number }[] {
  // Every month from the first sale to endMonth; a month with no sales is 0.
  const known = new Map(history.filter((h) => h.month <= endMonth).map((h) => [h.month, h.value]));
  if (known.size === 0) return [];
  const all: { month: string; value: number }[] = [];
  for (let m = [...known.keys()].sort()[0]; m <= endMonth; m = nextMonth(m)) all.push({ month: m, value: known.get(m) ?? 0 });
  const pts = all.slice(-6);
  if (pts.length < 2 || n === 0) return [];
  const xs = pts.map((_, i) => i);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = pts.reduce((a, p) => a + p.value, 0) / pts.length;
  const sxx = xs.reduce((a, x) => a + (x - mx) ** 2, 0);
  const sxy = xs.reduce((a, x, i) => a + (x - mx) * (pts[i].value - my), 0);
  const slope = sxx ? sxy / sxx : 0;
  const last = endMonth;
  return Array.from({ length: n }, (_, k) => ({
    month: nextMonth(last, k + 1),
    value: Math.max(0, Math.round(my + slope * (pts.length - 1 + k + 1 - mx))),
  }));
}

async function tableRows(sql: Sql, deps: DashboardDeps, r: Range, data: (typeof TABLES)[number], limit: number): Promise<Row[]> {
  const org = deps.data.orgId;
  switch (data) {
    case "recent_orders":
      return sql`
        SELECT o.order_id, o.order_date::text AS order_date, cu.name AS customer,
               sum(i.quantity * i.unit_price)::text AS total
        FROM orders o
        JOIN customers cu  ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
        JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
        WHERE o.org_id = ${org}
          AND (${r.from}::date IS NULL OR o.order_date >= ${r.from}::date)
          AND (${r.to}::date   IS NULL OR o.order_date <= ${r.to}::date)
        GROUP BY o.order_id, o.order_date, cu.name
        ORDER BY o.order_date DESC, o.order_id DESC LIMIT ${limit}`;
    case "top_products":
      return sql`
        SELECT p.name AS product, sum(i.quantity)::int AS units, sum(i.quantity * i.unit_price)::text AS revenue
        FROM orders o
        JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
        JOIN products p    ON p.org_id = i.org_id AND p.product_id = i.product_id
        WHERE o.org_id = ${org}
          AND (${r.from}::date IS NULL OR o.order_date >= ${r.from}::date)
          AND (${r.to}::date   IS NULL OR o.order_date <= ${r.to}::date)
        GROUP BY p.name ORDER BY sum(i.quantity * i.unit_price) DESC LIMIT ${limit}`;
    case "top_customers":
      return sql`
        SELECT cu.name AS customer, cu.city, count(DISTINCT o.order_id)::int AS orders, sum(i.quantity * i.unit_price)::text AS revenue
        FROM orders o
        JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
        JOIN customers cu  ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
        WHERE o.org_id = ${org}
          AND (${r.from}::date IS NULL OR o.order_date >= ${r.from}::date)
          AND (${r.to}::date   IS NULL OR o.order_date <= ${r.to}::date)
        GROUP BY cu.name, cu.city ORDER BY sum(i.quantity * i.unit_price) DESC LIMIT ${limit}`;
    case "slow_movers":
      return sql`
        SELECT p.name AS product, coalesce(sum(s.quantity), 0)::int AS units, p.price::text AS price
        FROM products p
        LEFT JOIN (
          SELECT i.product_id, i.quantity FROM order_items i
          JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
          WHERE i.org_id = ${org}
            AND (${r.from}::date IS NULL OR o.order_date >= ${r.from}::date)
            AND (${r.to}::date   IS NULL OR o.order_date <= ${r.to}::date)
        ) s ON s.product_id = p.product_id
        WHERE p.org_id = ${org}
        GROUP BY p.name, p.price ORDER BY units ASC, p.name LIMIT ${limit}`;
    case "inactive_customers":
      return sql`
        SELECT cu.name AS customer, cu.city, max(o.order_date)::text AS last_order
        FROM customers cu
        LEFT JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
        WHERE cu.org_id = ${org}
        GROUP BY cu.name, cu.city
        HAVING max(o.order_date) IS NULL
            OR max(o.order_date) < (SELECT max(order_date) FROM orders WHERE org_id = ${org}) - 90
        ORDER BY last_order NULLS FIRST LIMIT ${limit}`;
    case "recent_imports":
      // Only the signed-in user's OWN imports (like get_import_status).
      return sql`
        SELECT im.import_id, im.status, im.total_rows,
               (SELECT count(*) FROM import_rows r WHERE r.org_id = im.org_id AND r.import_id = im.import_id AND r.status = 'done')::int AS rows_done,
               (SELECT count(*) FROM import_rows r WHERE r.org_id = im.org_id AND r.import_id = im.import_id AND r.status = 'failed')::int AS rows_failed,
               to_char(im.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS started_at
        FROM imports im
        WHERE im.org_id = ${org} AND im.started_by = ${deps.ctx.userId}
        ORDER BY im.created_at DESC LIMIT ${limit}`;
    case "recent_reports":
      return []; // filled from deps.loadReports() (it also checks the Workflow engine)
  }
}

const TABLE_SHAPES: Record<(typeof TABLES)[number], { title: string; columns: { key: string; label: string; format?: "rupees" | "count" | "text" }[] }> = {
  recent_orders: { title: "Recent orders", columns: [{ key: "order_id", label: "Order" }, { key: "order_date", label: "Date" }, { key: "customer", label: "Customer" }, { key: "total", label: "Total", format: "rupees" }] },
  top_products: { title: "Top products", columns: [{ key: "product", label: "Product" }, { key: "units", label: "Units", format: "count" }, { key: "revenue", label: "Revenue", format: "rupees" }] },
  top_customers: { title: "Top customers", columns: [{ key: "customer", label: "Customer" }, { key: "city", label: "City" }, { key: "orders", label: "Orders", format: "count" }, { key: "revenue", label: "Revenue", format: "rupees" }] },
  slow_movers: { title: "Slow movers", columns: [{ key: "product", label: "Product" }, { key: "units", label: "Units", format: "count" }, { key: "price", label: "Price", format: "rupees" }] },
  inactive_customers: { title: "Inactive customers (90 days)", columns: [{ key: "customer", label: "Customer" }, { key: "city", label: "City" }, { key: "last_order", label: "Last order" }] },
  recent_imports: { title: "Your recent imports", columns: [{ key: "import_id", label: "Import" }, { key: "status", label: "Status" }, { key: "total_rows", label: "Rows", format: "count" }, { key: "rows_done", label: "Done", format: "count" }, { key: "rows_failed", label: "Failed", format: "count" }, { key: "started_at", label: "Started (UTC)" }] },
  recent_reports: { title: "Sales reports", columns: [{ key: "run_id", label: "Run" }, { key: "period", label: "Period" }, { key: "status", label: "Status" }, { key: "revenue", label: "Revenue", format: "rupees" }, { key: "started_at", label: "Started" }] },
};

/** Builds every panel for the signed-in company. Exported for the tests. */
export async function buildDashboard(deps: DashboardDeps, args: DashboardArgs): Promise<{ title: string; period: ResolvedPeriod; panels: Panel[] }> {
  const today = deps.today ?? new Date().toISOString().slice(0, 10);
  const period = resolvePeriod(args.period, today);
  const org = deps.data.orgId;
  const thisMonth = today.slice(0, 7);

  // All Neon panels in ONE transaction (one round trip set, one tenant).
  const fromDb = await forTenant(deps.data, async (sql) => {
    const out: (Panel | null)[] = [];
    let series: Row[] | null = null;
    for (const p of args.panels) {
      if (p.widget === "kpi") {
        const now = await kpiTotals(sql, org, period);
        const before = period.previous ? await kpiTotals(sql, org, period.previous) : null;
        out.push({
          widget: "kpi",
          title: `Key numbers, ${period.label}`,
          cards: p.metrics.map((m) => ({ metric: m, label: LABELS[m], format: fmtOf(m), value: now[m], previous: before ? before[m] : null })),
        });
      } else if (p.widget === "chart") {
        const rows = await groupedTotals(sql, org, period, p.group_by);
        const val = (r: Row) => Number(r[p.measure]);
        let bars: { label: string; value: number; projected: boolean }[];
        let forecast: { method: string; months_used: number } | null = null;
        if (p.group_by === "month") {
          bars = rows
            .map((r) => ({ label: String(r.label), value: val(r), projected: false }))
            .sort((a, b) => a.label.localeCompare(b.label))
            .slice(-p.limit);
          if (p.forecast_months > 0) {
            series ??= await monthlySeries(sql, org);
            // Only COMPLETE months feed the trend (the current month is still filling up).
            const end = [period.to ? period.to.slice(0, 7) : thisMonth, nextMonth(thisMonth, -1)].sort()[0];
            const history = series.map((r) => ({ month: String(r.month), value: Number(r[p.measure]) })).filter((h) => h.month <= end);
            const projected = linearForecast(history, end, p.forecast_months);
            bars = [...bars.filter((b) => b.label <= end), ...projected.map((f) => ({ label: f.month, value: f.value, projected: true }))];
            forecast = projected.length ? { method: "straight-line trend (least squares)", months_used: Math.min(6, history.length) } : null;
          }
        } else if (p.group_by === "weekday") {
          bars = rows.sort((a, b) => String(a.label).localeCompare(String(b.label))).map((r) => ({ label: String(r.label).slice(2).trim(), value: val(r), projected: false }));
        } else {
          bars = rows
            .map((r) => ({ label: String(r.label), value: val(r), projected: false }))
            .sort((a, b) => b.value - a.value)
            .slice(0, p.limit);
        }
        out.push({
          widget: "chart",
          title: `${LABELS[p.measure]} by ${p.group_by}, ${period.label}${forecast ? `, with ${p.forecast_months}-month forecast` : ""}`,
          group_by: p.group_by,
          measure: p.measure,
          format: fmtOf(p.measure),
          bars,
          forecast,
        });
      } else if (p.widget === "table" && p.data !== "recent_reports") {
        const shape = TABLE_SHAPES[p.data];
        const rows = await tableRows(sql, deps, period, p.data, p.limit);
        const timeless = p.data === "inactive_customers" || p.data === "recent_imports";
        out.push({ widget: "table", title: timeless ? shape.title : `${shape.title}, ${period.label}`, data: p.data, columns: shape.columns, rows });
      } else {
        out.push(null); // filled below, outside the transaction
      }
    }
    return out;
  });

  // The panels that come from the Durable Object and the Workflow's records.
  let reports: StatusLike[] | null = null;
  const panels: Panel[] = [];
  for (const [n, p] of args.panels.entries()) {
    const done = fromDb[n];
    if (done) {
      panels.push(done);
    } else if (p.widget === "draft") {
      const d = await deps.readDraft();
      panels.push({ widget: "draft", title: "Your draft order", draft: d ? { customer: d.customer, items: d.items, updatedAt: d.updatedAt } : null });
    } else if (p.widget === "report") {
      reports ??= await deps.loadReports();
      const finished = reports.find((r) => r.summary) ?? reports[0] ?? null;
      panels.push({ widget: "report", title: finished ? `Sales report ${finished.period} (${finished.status})` : "Sales report", report: finished });
    } else if (p.widget === "table") {
      reports ??= await deps.loadReports();
      const rows = reports.slice(0, p.limit).map((r) => ({
        run_id: r.run_id,
        period: r.period,
        status: r.status,
        revenue: r.summary && typeof r.summary === "object" && "revenue" in r.summary ? Number((r.summary as { revenue: number }).revenue) : null,
        started_at: r.started_at.slice(0, 10),
      }));
      panels.push({ widget: "table", title: TABLE_SHAPES.recent_reports.title, data: "recent_reports", columns: TABLE_SHAPES.recent_reports.columns, rows });
    }
  }
  return { title: args.title ?? `Sales dashboard, ${period.label}`, period, panels };
}

// ---------------------------------------------------------------------------
// The text twin of the screen. Clients without MCP Apps (and the model) get
// every number in words. Names from the records go inside the <data> markers.
// ---------------------------------------------------------------------------
const rs = (v: unknown) => `Rs ${Number(v).toLocaleString("en", { maximumFractionDigits: 2 })}`;

export function describeDashboard(d: { title: string; period: ResolvedPeriod; panels: Panel[] }): string {
  const range = d.period.from ? `${d.period.from} to ${d.period.to}` : "all orders";
  const lines: string[] = [`${d.title} (${d.period.label}: ${range}${d.period.previous ? `; compared with ${d.period.previous.label}: ${d.period.previous.from} to ${d.period.previous.to}` : ""}).`];
  const names: string[] = [];
  for (const p of d.panels) {
    if (p.widget === "kpi") {
      lines.push(
        `KPIs: ` +
          p.cards
            .map((c) => `${c.label} ${c.format === "rupees" ? rs(c.value) : c.value}` + (c.previous === null ? "" : ` (before: ${c.format === "rupees" ? rs(c.previous) : c.previous})`))
            .join("; ") +
          ".",
      );
    } else if (p.widget === "chart") {
      const bars = p.bars.map((b) => `${b.label}${b.projected ? " [forecast]" : ""}: ${p.format === "rupees" ? rs(b.value) : b.value}`).join("; ");
      if (p.group_by === "month" || p.group_by === "weekday") lines.push(`Chart, ${p.title}: ${bars || "no data"}.`);
      else {
        lines.push(`Chart, ${p.title}: see the list in the data block.`);
        names.push(`${p.title}: ${bars || "no data"}`);
      }
      if (p.forecast) lines.push(`The forecast bars are an ESTIMATE (${p.forecast.method} over ${p.forecast.months_used} complete months), not actual sales; say so when you mention them.`);
    } else if (p.widget === "table") {
      names.push(`${p.title}: ${p.rows.length ? p.rows.map((r) => p.columns.map((c) => `${c.label} ${c.format === "rupees" && r[c.key] !== null ? rs(r[c.key]) : String(r[c.key] ?? "-")}`).join(", ")).join(" | ") : "no rows"}`);
    } else if (p.widget === "draft") {
      if (!p.draft) lines.push("Draft order: empty.");
      else names.push(`Draft order: customer ${p.draft.customer ?? "(not set)"}; ${p.draft.items.map((i) => `${i.quantity} x ${i.product}`).join(", ") || "no items"}`);
    } else if (p.widget === "report") {
      const r = p.report as StatusLike | null;
      lines.push(r ? `Report ${r.run_id} (${r.period}): ${r.status}.` : "No sales report has been run yet (start one with generate_sales_report).");
    }
  }
  lines.push("The numbers were computed by the database for the signed-in company: quote them as given, never add or average them yourself.");
  // Found in the ChatGPT test: the model drew its own charts and tables of the
  // same numbers under the widget. The user already sees the screen.
  lines.push("The user already sees this dashboard as a widget: do not draw your own chart or table of these numbers; answer in a few sentences.");
  if (names.length) lines.push(untrusted(names.join("\n")));
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Registration. The description is the menu the model chooses from.
// ---------------------------------------------------------------------------
export function registerDashboardTools(server: McpServer, deps: DashboardDeps): void {
  registerAppTool(
    server,
    "show_sales_dashboard",
    {
      title: "Sales dashboard (composed)",
      description:
        "Build a SALES DASHBOARD screen for the signed-in user's company from approved panels, chosen to answer the user's question. Use this for open, manager-style questions " +
        "(\"how did we do last quarter?\", \"show me last quarter's sales forecast\", \"compare this month with last month\", \"what needs my attention?\", " +
        "\"my pending imports and my draft order\"). Pick a period, then 1 to 6 panels, most important first:\n" +
        "- kpi: KPI cards (revenue, orders, units, average_order, active_customers) with the change against the previous period. Use for 'how did we do', 'compare'.\n" +
        "- chart: bars by month (trend; add forecast_months for a forecast), product, customer, category, city or weekday (rankings and patterns).\n" +
        "- table: recent_orders, top_products, top_customers, slow_movers, inactive_customers, recent_imports (the user's own bulk imports), recent_reports (report runs).\n" +
        "- report: the latest finished sales report from the report workflow.\n" +
        "- draft: the user's unsubmitted draft order.\n" +
        "Typical layouts: quarter review = kpi + chart(month) + table(top_products); forecast = kpi + chart(month, forecast_months 3); 'who to call' = table(inactive_customers) + table(top_customers). " +
        "For ONE simple view use the single tools instead: list_orders (browse/click orders), get_sales_summary (one chart), open_order_form (enter an order: a fixed form), generate_sales_report (build a new report). " +
        "This tool only reads data. The user can change the period in the dashboard; it then tells you the new period. " +
        // Found in the ChatGPT test: after the widget, the model redrew every card, chart and table itself.
        "The dashboard IS the answer's picture: afterwards reply in 2 to 4 sentences of insight; do not redraw its cards, charts or tables, and do not compute new totals or differences from its numbers.",
      inputSchema: dashboardInput,
      outputSchema: z.object({
        title: z.string(),
        period: z.object({ from: z.string().nullable(), to: z.string().nullable(), label: z.string(), previous: z.object({ from: z.string().nullable(), to: z.string().nullable(), label: z.string() }).nullable() }),
        layout: z.object({ period: z.record(z.string(), z.unknown()), panels: z.array(z.record(z.string(), z.unknown())) }).describe("The request that built this screen, so the widget can re-run it for another period."),
        panels: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGET.dashboard } },
    },
    async (args) => showDashboard(deps, args),
  );
}

export async function showDashboard(deps: DashboardDeps, args: DashboardArgs): Promise<ToolResult> {
  try {
    const d = await buildDashboard(deps, args);
    return {
      content: [{ type: "text", text: describeDashboard(d) }],
      structuredContent: { title: d.title, period: d.period, layout: { period: args.period, panels: args.panels }, panels: d.panels },
    };
  } catch (error) {
    if (error instanceof RangeError) return toolError(`That period could not be worked out (${error.message}). Use a preset or real dates.`);
    return dbError("building the sales dashboard", error, deps.ctx);
  }
}
