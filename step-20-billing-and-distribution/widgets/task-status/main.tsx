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
import { useWidget } from "../shared/useWidget";
import { ReportView, type ReportSummary } from "../shared/ui";
import "../shared/stockroom.css";

type Summary = ReportSummary;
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

// Step 19: the finished report is the library's ReportView (widgets/shared/ui.tsx).
function Finished({ s }: { s: Summary }) {
  return <ReportView s={s} />;
}

createRoot(document.getElementById("root")!).render(<TaskStatus />);
