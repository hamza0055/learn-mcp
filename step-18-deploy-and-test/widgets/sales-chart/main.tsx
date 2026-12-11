// SalesChart: shown with the result of get_sales_summary.
//   - a bar chart of revenue per month, product or customer (plain SVG, no
//     chart library, so the bundle stays small)
//   - the buttons re-group the same date range by calling get_sales_summary
//     back through the host
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { rupees, useWidget } from "../shared/useWidget";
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

const BAR = 26; // px per bar row
const LABEL_W = 150;
const CHART_W = 560;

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
  const max = Math.max(1, ...groups.map((g) => Number(g.revenue)));
  const barArea = CHART_W - LABEL_W - 90;
  const height = groups.length * BAR + 8;
  const range = `${data?.from_date ?? "first order"} to ${data?.to_date ?? "last order"}`;

  return (
    <div className="widget">
      <h1>Sales by {data?.group_by ?? "…"}</h1>
      <p className="sub">
        {range} · {data ? `${data.totals.orders} orders, ${data.totals.units} units, ${rupees(data.totals.revenue)}` : ""}
      </p>
      <div className="row" role="group" aria-label="Group by">
        {(["month", "product", "customer"] as const).map((g) => (
          <button key={g} className={data?.group_by === g ? "active" : ""} aria-pressed={data?.group_by === g} disabled={loading} onClick={() => regroup(g)}>
            By {g}
          </button>
        ))}
        {loading && <span className="muted">Loading…</span>}
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {groups.length === 0 ? (
        <p className="muted">No sales in this range.</p>
      ) : (
        <div className="scroll">
          <svg width={CHART_W} height={height} role="img" aria-label={`Revenue by ${data?.group_by}, ${range}`}>
            {groups.map((g, i) => {
              const w = Math.max(2, (Number(g.revenue) / max) * barArea);
              const y = i * BAR + 4;
              return (
                <g key={g.label}>
                  <title>{`${g.label}: ${rupees(g.revenue)}, ${g.orders} orders, ${g.units} units`}</title>
                  <text x={LABEL_W - 8} y={y + 15} textAnchor="end" fill="currentColor" fontSize="12">{shorten(g.label)}</text>
                  <rect x={LABEL_W} y={y + 3} width={w} height={BAR - 8} rx={3} fill="var(--accent)" />
                  <text x={LABEL_W + w + 6} y={y + 15} fill="currentColor" fontSize="12" opacity={0.8}>{rupees(g.revenue)}</text>
                </g>
              );
            })}
          </svg>
        </div>
      )}
    </div>
  );
}

function shorten(s: string): string {
  return s.length > 22 ? `${s.slice(0, 21)}…` : s;
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
