// SalesChart: shown with the result of get_sales_summary.
//   - a bar chart of revenue per month, product or customer (plain SVG, no
//     chart library, so the bundle stays small)
//   - the buttons re-group the same date range by calling get_sales_summary
//     back through the host
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { useWidget } from "../shared/useWidget";
import { BarChart, KpiCard, Segmented } from "../shared/ui";
import "../shared/stockroom.css";

type GroupBy = "month" | "product" | "customer";
type Group = { label: string; orders: number; units: number; revenue: string };
type Summary = {
  group_by: GroupBy;
  from_date: string | null;
  to_date: string | null;
  totals: { orders: number; units: number; revenue: string };
  groups: Group[];
};

function SalesChart() {
  const { isConnected, connectError, data, setData, error, setError, callTool } = useWidget<Summary>("Stockroom SalesChart");
  const [loading, setLoading] = useState(false);

  if (connectError) return <p className="error widget">Could not connect to the chat: {connectError.message}</p>;
  if (!isConnected || (!data && !error)) return <p className="muted widget">Loading sales…</p>;

  async function regroup(group_by: GroupBy) {
    if (!data || data.group_by === group_by) return;
    setLoading(true);
    const args: Record<string, unknown> = { group_by };
    if (data.from_date) args.from_date = data.from_date;
    if (data.to_date) args.to_date = data.to_date;
    const r = await callTool("get_sales_summary", args);
    setLoading(false);
    if (!r.ok) return setError(r.message);
    setError(null);
    setData(r.result.structuredContent as Summary);
  }

  const groups = data?.groups ?? [];
  const range = `${data?.from_date ?? "first order"} to ${data?.to_date ?? "last order"}`;

  // Step 19: the chart, the KPI cards and the buttons come from the shared
  // widget library (widgets/shared/ui.tsx), the same ones the dashboard uses.
  return (
    <div className="widget">
      <h1>Sales by {data?.group_by ?? "…"}</h1>
      <p className="sub">{range}</p>
      {data && (
        <div className="kpis">
          <KpiCard label="Revenue" value={Number(data.totals.revenue)} format="rupees" />
          <KpiCard label="Orders" value={data.totals.orders} format="count" />
          <KpiCard label="Units" value={data.totals.units} format="count" />
        </div>
      )}
      <Segmented
        label="Group by"
        options={(["month", "product", "customer"] as const).map((g) => ({ value: g, label: `By ${g}` }))}
        value={data?.group_by ?? "month"}
        onChange={regroup}
        disabled={loading}
      />
      {loading && <span className="muted">Loading…</span>}
      {error && <p className="error" role="alert">{error}</p>}
      <BarChart
        bars={groups.map((g) => ({ label: g.label, value: Number(g.revenue), note: `${g.orders} orders, ${g.units} units` }))}
        format="rupees"
        ariaLabel={`Revenue by ${data?.group_by}, ${range}`}
      />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
