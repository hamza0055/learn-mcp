// TaskStatus (step 14): shown with generate_sales_report and get_report_status.
//   - while the report is built: a progress bar from the Workflow's REAL
//     steps (counting orders, page 2 of 3, ...), never a fake timer
//   - when it waits for the user to confirm a big report, or for an admin's
//     approval: says so
//   - when it is built: the totals, a bar per month and the top products and
//     customers
// It follows the run by calling get_report_status back through the host
// every few seconds (the host signs the call in as the user, so the server
// checks the company as usual). That works in every client, with or without
// MCP Tasks support.
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { rupees, useWidget } from "../shared/useWidget";
import "../shared/stockroom.css";

type Summary = {
  orders: number;
  revenue: number;
  average_order: number;
  best_month: string | null;
  months: { month: string; orders: number; revenue: number }[];
  top_products: { product: string; quantity: number; revenue: number }[];
  top_customers: { customer: string; orders: number; revenue: number }[];
  cut_short: boolean;
};
type Report = {
  run_id: string;
  period: string;
  status: string;
  current_step: string;
  reason: string | null;
  progress: { orders_in_period: number | null; pages_done: number; pages_total: number | null; percent: number };
  summary: Summary | null;
};
type Data = { reports?: Report[]; needs_confirmation?: boolean; period?: string; orders_in_period?: number };

const STILL_GOING = new Set(["running", "awaiting_confirmation"]);
const POLL_MS = 3000;
/** Stop polling after about 5 minutes; the user can press Refresh. */
const MAX_POLLS = 100;

function TaskStatus() {
  const { isConnected, connectError, data, setData, error, setError, callTool } = useWidget<Data>("Stockroom TaskStatus");
  const [polls, setPolls] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const report = data?.reports?.[0];

  async function refresh() {
    if (!report) return;
    const r = await callTool("get_report_status", { run_id: report.run_id });
    if (!r.ok) return setError(r.message);
    setError(null);
    setData(r.result.structuredContent as Data);
    setPolls((n) => n + 1);
  }

  // Keep asking while the run is still going.
  useEffect(() => {
    if (!report || !STILL_GOING.has(report.status) || polls >= MAX_POLLS) return;
    timer.current = setTimeout(refresh, POLL_MS);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [report?.run_id, report?.status, report?.current_step, polls]);

  if (connectError) return <p className="error widget">Could not connect to the chat: {connectError.message}</p>;
  if (!isConnected || (!data && !error)) return <p className="muted widget">Loading the report…</p>;
  if (data?.needs_confirmation) {
    return (
      <div className="widget">
        <h1>Sales report: {data.period}</h1>
        <p>This report is larger than usual ({(data.orders_in_period ?? 0).toLocaleString("en")} orders). Nothing has started: answer the question in the chat to build it.</p>
      </div>
    );
  }
  if (!report) return <p className="error widget">{error ?? "No report to show."}</p>;

  const s = report.summary;
  return (
    <div className="widget">
      <h1>Sales report: {report.period}</h1>
      <p className="sub">
        Run {report.run_id} · {label(report)}
      </p>
      {!s && <Progress report={report} />}
      {report.status === "awaiting_confirmation" && <p>Waiting for you to confirm the size in the chat before it is built.</p>}
      {report.reason && !STILL_GOING.has(report.status) && <p className={s ? "muted" : "error"}>{report.reason}</p>}
      {STILL_GOING.has(report.status) && polls >= MAX_POLLS && (
        <div className="row">
          <span className="muted">Still going. </span>
          <button onClick={() => setPolls(0)}>Keep watching</button>
        </div>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      {s && <Finished s={s} />}
    </div>
  );
}

function label(r: Report): string {
  switch (r.status) {
    case "running":
      return `building, ${r.progress.percent}%`;
    case "awaiting_confirmation":
      return "waiting for your confirmation";
    case "awaiting_approval":
      return "built, waiting for an admin to approve it";
    case "published":
      return "built and published";
    default:
      return r.status;
  }
}

function Progress({ report }: { report: Report }) {
  const p = report.progress;
  return (
    <div>
      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={p.percent}
        aria-label="Report progress"
        style={{ height: 10, borderRadius: 5, background: "var(--bg-soft)", border: "1px solid var(--line)", overflow: "hidden", margin: "8px 0" }}
      >
        <div style={{ width: `${p.percent}%`, height: "100%", background: "var(--accent)", transition: "width 0.4s" }} />
      </div>
      <p className="muted">
        {report.current_step}
        {p.orders_in_period !== null ? ` · ${p.orders_in_period.toLocaleString("en")} orders in the period` : ""}
      </p>
    </div>
  );
}

const BAR = 22;
const LABEL_W = 70;
const CHART_W = 520;

function Finished({ s }: { s: Summary }) {
  const max = Math.max(1, ...s.months.map((m) => m.revenue));
  const area = CHART_W - LABEL_W - 90;
  return (
    <div>
      <p>
        <strong>{s.orders.toLocaleString("en")}</strong> orders · <strong>{rupees(s.revenue)}</strong> revenue · average order {rupees(s.average_order)}
        {s.best_month ? ` · best month ${s.best_month}` : ""}
      </p>
      {s.cut_short && <p className="error">The period has more orders than one report reads, so it was cut short.</p>}
      <div className="scroll">
        <svg width={CHART_W} height={s.months.length * BAR + 6} role="img" aria-label="Revenue by month">
          {s.months.map((m, i) => {
            const w = Math.max(2, (m.revenue / max) * area);
            const y = i * BAR + 3;
            return (
              <g key={m.month}>
                <title>{`${m.month}: ${rupees(m.revenue)}, ${m.orders} orders`}</title>
                <text x={LABEL_W - 8} y={y + 14} textAnchor="end" fill="currentColor" fontSize="12">{m.month}</text>
                <rect x={LABEL_W} y={y + 3} width={w} height={BAR - 8} rx={3} fill="var(--accent)" />
                <text x={LABEL_W + w + 6} y={y + 14} fill="currentColor" fontSize="12" opacity={0.8}>{rupees(m.revenue)}</text>
              </g>
            );
          })}
        </svg>
      </div>
      <div className="row" style={{ alignItems: "flex-start", gap: 24 }}>
        <Top title="Top products" rows={s.top_products.map((p) => [p.product, `${p.quantity} units`, rupees(p.revenue)])} />
        <Top title="Top customers" rows={s.top_customers.map((c) => [c.customer, `${c.orders} orders`, rupees(c.revenue)])} />
      </div>
    </div>
  );
}

function Top({ title, rows }: { title: string; rows: string[][] }) {
  return (
    <table style={{ width: "auto" }}>
      <thead>
        <tr>
          <th>{title}</th>
          <th />
          <th className="num">Revenue</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r[0]}>
            <td>{r[0]}</td>
            <td className="muted">{r[1]}</td>
            <td className="num">{r[2]}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

createRoot(document.getElementById("root")!).render(<TaskStatus />);
