// Step 19: the intent-driven dashboard (src/dashboard.ts) against REAL
// Postgres on the dev branch, with two companies: SHOP (shared tables with
// row-level security) and RETAIL (its own dedicated database).
//
// What this file proves:
//   - the server turns "last quarter" etc. into the same dates every time,
//     with the right comparison period
//   - only the five approved panel types (and their enums) are accepted
//   - KPI numbers come from the database and match the seeded orders
//   - the forecast is marked as forecast and never mixed with actuals
//   - TENANT ISOLATION: every panel of one company's dashboard holds only
//     that company's rows; a company with no sales gets zeros, not someone
//     else's numbers
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { buildDashboard, dashboardInput, describeDashboard, linearForecast, resolvePeriod, type DashboardDeps, type Panel } from "../../src/dashboard";
import { EXPECTED_REVENUE, ORDERS_IN_YEAR, OWNER_DEDICATED, OWNER_SHARED, RETAIL, SHOP, cleanup, data, run, seed, tenant } from "./report-engine";

const EMPTY = `dash_empty_${run}`;
const TODAY = "2026-12-11";

const depsFor = (orgId: string, extra: Partial<DashboardDeps> = {}): DashboardDeps => ({
  ctx: tenant(orgId),
  data: data(orgId),
  readDraft: async () => null,
  loadReports: async () => [],
  today: TODAY,
  ...extra,
});
const build = (orgId: string, raw: unknown, extra: Partial<DashboardDeps> = {}) => buildDashboard(depsFor(orgId, extra), dashboardInput.parse(raw));
const YEAR_2025 = { preset: "custom", from_date: "2025-01-01", to_date: "2025-12-31" };
const kpi = (p: Panel) => (p.widget === "kpi" ? Object.fromEntries(p.cards.map((c) => [c.metric, c])) : {});

describe("periods (no database)", () => {
  it("resolves presets from today's date, with the period before for comparisons", () => {
    expect(resolvePeriod({ preset: "last_quarter" }, TODAY)).toMatchObject({ from: "2026-07-01", to: "2026-09-30", label: "Q3 2026", previous: { from: "2026-04-01", to: "2026-06-30" } });
    expect(resolvePeriod({ preset: "this_quarter" }, TODAY)).toMatchObject({ from: "2026-10-01", to: "2026-12-31", previous: { from: "2026-07-01" } });
    expect(resolvePeriod({ preset: "last_month" }, TODAY)).toMatchObject({ from: "2026-11-01", to: "2026-11-30", label: "Nov 2026", previous: { from: "2026-10-01", to: "2026-10-31" } });
    expect(resolvePeriod({ preset: "last_month" }, "2026-01-15")).toMatchObject({ from: "2025-12-01", to: "2025-12-31" });
    expect(resolvePeriod({ preset: "last_quarter" }, "2026-02-01")).toMatchObject({ from: "2025-10-01", to: "2025-12-31", previous: { from: "2025-07-01" } });
    expect(resolvePeriod({ preset: "last_year" }, TODAY)).toMatchObject({ from: "2025-01-01", to: "2025-12-31", previous: { from: "2024-01-01" } });
    expect(resolvePeriod({ preset: "all_time" }, TODAY)).toMatchObject({ from: null, to: null, previous: null });
    expect(resolvePeriod({ preset: "custom", from_date: "2026-03-01", to_date: "2026-03-31" }, TODAY).previous).toMatchObject({ from: "2026-01-29", to: "2026-02-28" });
  });

  it("forecasts with a straight line and never below zero", () => {
    const up = [1, 2, 3, 4].map((v, i) => ({ month: `2026-0${i + 1}`, value: v * 100 }));
    expect(linearForecast(up, "2026-04", 2)).toEqual([{ month: "2026-05", value: 500 }, { month: "2026-06", value: 600 }]);
    const down = [300, 200, 100].map((v, i) => ({ month: `2026-0${i + 1}`, value: v }));
    expect(linearForecast(down, "2026-03", 3).map((f) => f.value)).toEqual([0, 0, 0]);
    expect(linearForecast(up.slice(0, 1), "2026-01", 3)).toEqual([]); // one month is not a trend
    // A month with no sales counts as zero, and the forecast starts after endMonth.
    expect(linearForecast([{ month: "2026-01", value: 300 }], "2026-03", 1)).toEqual([{ month: "2026-04", value: 0 }]);
  });
});

describe("only approved parts can be composed", () => {
  it("refuses unknown widgets, unknown tables, HTML and oversized layouts", () => {
    expect(dashboardInput.safeParse({ panels: [{ widget: "html", html: "<script>alert(1)</script>" }] }).success).toBe(false);
    expect(dashboardInput.safeParse({ panels: [{ widget: "table", data: "users" }] }).success).toBe(false);
    expect(dashboardInput.safeParse({ panels: [{ widget: "chart", group_by: "org_id" }] }).success).toBe(false);
    expect(dashboardInput.safeParse({ panels: Array(7).fill({ widget: "draft" }) }).success).toBe(false);
    expect(dashboardInput.safeParse({ panels: [] }).success).toBe(false);
    expect(dashboardInput.safeParse({ period: { preset: "custom" }, panels: [{ widget: "draft" }] }).success).toBe(false);
    // No field anywhere takes a company or user.
    expect(JSON.stringify(z.toJSONSchema(dashboardInput, { io: "input" }))).not.toMatch(/"(org_?id|company(_id)?|tenant(_id)?|user(_id)?)"\s*:/i);
  });
});

describe("dashboard data, per company", () => {
  beforeAll(async () => {
    await cleanup(OWNER_SHARED);
    await cleanup(OWNER_DEDICATED);
    await seed(OWNER_SHARED, SHOP, "Shop");
    await seed(OWNER_DEDICATED, RETAIL, "Retail");
  });
  afterAll(async () => {
    await cleanup(OWNER_SHARED);
    await cleanup(OWNER_DEDICATED);
  });

  it("KPI cards match the seeded orders, with the year before for comparison", async () => {
    const d = await build(SHOP, { period: YEAR_2025, panels: [{ widget: "kpi", metrics: ["revenue", "orders", "units", "average_order", "active_customers"] }] });
    const k = kpi(d.panels[0]);
    expect(k.revenue.value).toBeCloseTo(EXPECTED_REVENUE, 2);
    expect(k.orders.value).toBe(ORDERS_IN_YEAR);
    expect(k.active_customers.value).toBe(2);
    expect(k.average_order.value).toBeCloseTo(Math.round((EXPECTED_REVENUE / ORDERS_IN_YEAR) * 100) / 100, 2);
    // 2024 holds only SO-1999: 99 x Rs 100.
    expect(k.revenue.previous).toBe(9900);
    expect(k.orders.previous).toBe(1);
    expect(describeDashboard(d)).toContain(`Orders ${ORDERS_IN_YEAR}`);
  });

  it("charts and tables hold only the caller's company (shared and dedicated)", async () => {
    const layout = {
      period: YEAR_2025,
      panels: [
        { widget: "chart", group_by: "product" },
        { widget: "chart", group_by: "customer" },
        { widget: "table", data: "top_customers" },
        { widget: "table", data: "recent_orders", limit: 3 },
        { widget: "table", data: "slow_movers" },
      ],
    };
    for (const [org, mine, other] of [
      [SHOP, "Shop", "Retail"],
      [RETAIL, "Retail", "Shop"],
    ]) {
      const d = await build(org, layout);
      const text = JSON.stringify(d.panels);
      expect(text).toContain(mine);
      expect(text).not.toContain(other);
      const products = d.panels[0].widget === "chart" ? d.panels[0].bars.map((b) => b.label).sort() : [];
      expect(products).toEqual([`${mine} Oil`, `${mine} Rice`]);
    }
  });

  it("a company with no sales sees zeros and empty lists, never another company's data", async () => {
    const d = await build(EMPTY, { period: { preset: "all_time" }, panels: [{ widget: "kpi" }, { widget: "chart", group_by: "month" }, { widget: "table", data: "top_products" }] });
    const k = kpi(d.panels[0]);
    expect(k.revenue.value).toBe(0);
    expect(k.orders.value).toBe(0);
    expect(d.panels[1].widget === "chart" && d.panels[1].bars).toEqual([]);
    expect(d.panels[2].widget === "table" && d.panels[2].rows).toEqual([]);
  });

  it("a forecast is added after the period and marked as forecast", async () => {
    const d = await build(SHOP, { period: YEAR_2025, panels: [{ widget: "chart", group_by: "month", forecast_months: 3, limit: 24 }] });
    const chart = d.panels[0];
    if (chart.widget !== "chart") throw new Error("expected a chart");
    const actual = chart.bars.filter((b) => !b.projected);
    const projected = chart.bars.filter((b) => b.projected);
    expect(actual.every((b) => b.label.startsWith("2025-"))).toBe(true);
    expect(projected.map((b) => b.label)).toEqual(["2026-01", "2026-02", "2026-03"]);
    expect(chart.forecast).toMatchObject({ months_used: 6 });
    expect(describeDashboard(d)).toMatch(/ESTIMATE/);
  });

  it("draft and report panels come from the caller's own stores", async () => {
    const d = await build(SHOP, { panels: [{ widget: "draft" }, { widget: "report" }, { widget: "table", data: "recent_reports" }] }, {
      readDraft: async () => ({ draftId: "d1", customer: "Shop Traders", items: [{ product: "Shop Rice", quantity: 4 }], createdAt: "2026-12-11T10:00:00Z", updatedAt: "2026-12-11T10:00:00Z" }),
      loadReports: async () => [{ run_id: "rep_abcdefgh", period: "2025", status: "published", started_at: "2026-12-01T10:00:00Z", summary: { revenue: 123 } }],
    });
    expect(d.panels[0]).toMatchObject({ widget: "draft", draft: { customer: "Shop Traders", items: [{ product: "Shop Rice", quantity: 4 }] } });
    expect(d.panels[1]).toMatchObject({ widget: "report", report: { run_id: "rep_abcdefgh" } });
    expect(d.panels[2]).toMatchObject({ widget: "table", data: "recent_reports", rows: [{ run_id: "rep_abcdefgh", revenue: 123 }] });
  });
});
