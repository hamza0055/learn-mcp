// Step 20: the PLANS, and what each tool call costs. Pure data and small
// functions, no I/O, so the Worker, the Durable Object and the Node.js tests
// all import the same numbers.
//
// WHAT WE CHARGE FOR (book lesson 17.9). The value is on the server: the
// company's sales data, the reports and imports it runs. The model and the
// chat are the customer's own subscription, so we don't charge for them.
// What costs US money per call: a Worker request, a Hyperdrive/Neon query,
// and for the heavy tools, many queries (a year-long report reads up to 250
// pages; an import writes thousands of rows; a search calls Workers AI).
// So usage is counted in UNITS: 1 for an ordinary call, more for heavy ones.
//
// THE NUMBERS (see BILLING.md for the cost sums). Paid Cloudflare + Neon cost
// for an ordinary call is a tiny fraction of a cent; a report is ~100x that.
// The limits keep the worst-case monthly cost of a company under ~20% of its
// price, so a plan never loses money even if it uses every unit.

export const PLAN_IDS = ["free", "pro", "team"] as const;
export type PlanId = (typeof PLAN_IDS)[number];

export type PlanInfo = {
  id: PlanId;
  name: string;
  /** Price in US dollars a month (0 = free). Shown only where the listing allows it. */
  priceUsd: number;
  /** Usage units a company may spend each calendar month (UTC). */
  monthlyUnits: number;
  /** Background work that costs the most: bulk imports and the report workflow. */
  backgroundJobs: boolean;
  /** Stripe Price lookup key (scripts/stripe-setup.mjs creates the prices). */
  lookupKey: string | null;
};

export const PLANS: Record<PlanId, PlanInfo> = {
  free: { id: "free", name: "Free", priceUsd: 0, monthlyUnits: 300, backgroundJobs: false, lookupKey: null },
  pro: { id: "pro", name: "Pro", priceUsd: 29, monthlyUnits: 10_000, backgroundJobs: true, lookupKey: "stockroom_pro_monthly" },
  team: { id: "team", name: "Team", priceUsd: 99, monthlyUnits: 50_000, backgroundJobs: true, lookupKey: "stockroom_team_monthly" },
};

export const PAID_PLANS = ["pro", "team"] as const;
export type PaidPlanId = (typeof PAID_PLANS)[number];

/** Units per call. Anything not listed costs 1. */
export const TOOL_COST: Record<string, number> = {
  show_sales_dashboard: 5, // up to 6 panels, each its own queries
  search_sales_policy: 3, // Workers AI embedding + vector search
  find_products: 3,
  answer_business_question: 3,
  add_policy_document: 20, // embeds every passage
  bulk_import_orders: 50, // a queue job writing many rows
  start_sales_report: 500, // a Workflow reading up to 250 pages
  generate_sales_report: 500,
};

/**
 * Tools that are FREE and never blocked, so a company that reached its limit
 * can still see why and fix it: who am I, my plan, and the upgrade itself.
 */
export const UNMETERED = new Set(["whoami", "get_my_plan", "upgrade_plan"]);

/** Background tools that need a plan with backgroundJobs. */
export const BACKGROUND_TOOLS = new Set(["bulk_import_orders", "start_sales_report", "generate_sales_report"]);

/** A call that uses at least this share of the monthly limit asks the user first (form elicitation). */
export const CONFIRM_SHARE = 0.05;

export function costOf(tool: string): number {
  if (UNMETERED.has(tool)) return 0;
  return TOOL_COST[tool] ?? 1;
}

/** The plan a company is really on: canceled or unknown -> free. */
export function effectivePlan(row: { plan?: string | null; status?: string | null } | null | undefined): PlanId {
  if (!row || row.status === "canceled") return "free";
  return (PLAN_IDS as readonly string[]).includes(row.plan ?? "") ? (row.plan as PlanId) : "free";
}

/** The monthly unit limit: the plan's, unless the owner set an override (demo or reviewer account). */
export function limitFor(plan: PlanId, override: number | null | undefined): number {
  return typeof override === "number" && override >= 0 ? override : PLANS[plan].monthlyUnits;
}

/** "2026-12": the calendar month (UTC) that usage is counted in. */
export function periodOf(now: number): string {
  return new Date(now).toISOString().slice(0, 7);
}

/** When the current period ends (the first moment of next month, UTC), as an ISO string. */
export function resetsAt(now: number): string {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString();
}

/** What the server knows about a company's plan, as passed around in the Worker. */
export type PlanState = {
  plan: PlanId;
  status: "active" | "past_due" | "canceled";
  limit: number;
  /** Stripe's event.created (ms) of the last change, or 0 if none: newer versions win. */
  version: number;
};
