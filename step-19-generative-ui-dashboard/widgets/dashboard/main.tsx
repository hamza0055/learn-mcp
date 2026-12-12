// Dashboard (step 19): shown with the result of show_sales_dashboard.
//
// The MODEL chose the layout (which panels, in which order) from the user's
// question; this page only draws each panel with the matching component of
// the widget library (widgets/shared/ui.tsx). An unknown panel type is
// skipped, never guessed at: the server's schema allows only five types.
//
// The period buttons re-run the SAME layout for another period by calling
// show_sales_dashboard back through the host (signed in as the user, so the
// server re-checks the company), then tell the model what changed: the model
// can't see this screen, so without that message "why did it drop?" would be
// answered about the old period (book lesson 20.8).
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { useWidget } from "../shared/useWidget";
import { BarChart, DataTable, KpiCard, Panel, ReportView, Segmented, formatValue, type Column, type ReportSummary, type TableRow } from "../shared/ui";
import "../shared/stockroom.css";

type Range = { from: string | null; to: string | null; label: string };
type Card = { metric: string; label: string; format: "rupees" | "count"; value: number; previous: number | null };
type PanelData =
  | { widget: "kpi"; title: string; cards: Card[] }
  | { widget: "chart"; title: string; group_by: string; measure: string; format: "rupees" | "count"; bars: { label: string; value: number; projected: boolean }[]; forecast: { method: string; months_used: number } | null }
  | { widget: "table"; title: string; data: string; columns: Column[]; rows: TableRow[] }
  | { widget: "report"; title: string; report: { run_id: string; period: string; status: string; summary: ReportSummary | null } | null }
  | { widget: "draft"; title: string; draft: { customer: string | null; items: { product: string; quantity: number }[]; updatedAt: string } | null };
type Dashboard = {
  title: string;
  period: Range & { previous: Range | null };
  layout: { period: { preset: string }; panels: unknown[] };
  panels: PanelData[];
};

const PRESETS = [
  { value: "this_month", label: "This month" },
  { value: "last_month", label: "Last month" },
  { value: "this_quarter", label: "This quarter" },
  { value: "last_quarter", label: "Last quarter" },
  { value: "this_year", label: "This year" },
  { value: "all_time", label: "All time" },
] as const;

function DashboardPage() {
  const { isConnected, connectError, data, setData, error, setError, callTool, tellModel } = useWidget<Dashboard>("Stockroom Dashboard");
  const [loading, setLoading] = useState(false);

  if (connectError) return <p className="error widget">Could not connect to the chat: {connectError.message}</p>;
  if (!isConnected || (!data && !error)) return <p className="muted widget">Building your dashboard…</p>;
  if (!data) return <p className="error widget">{error}</p>;

  async function changePeriod(preset: string) {
    if (!data || data.layout.period.preset === preset) return;
    setLoading(true);
    const r = await callTool("show_sales_dashboard", { period: { preset }, panels: data.layout.panels });
    setLoading(false);
    if (!r.ok) return setError(r.message);
    setError(null);
    const next = r.result.structuredContent as Dashboard;
    setData(next);
    // Tell the model, so its next answer is about what the user now sees.
    const kpi = next.panels.find((p) => p.widget === "kpi") as Extract<PanelData, { widget: "kpi" }> | undefined;
    const numbers = kpi ? ` Now showing: ${kpi.cards.map((c) => `${c.label} ${formatValue(c.value, c.format)}`).join(", ")}.` : "";
    await tellModel(`The user switched the sales dashboard to ${next.period.label} (${next.period.from ?? "first order"} to ${next.period.to ?? "last order"}).${numbers} Answer follow-up questions about this period.`);
  }

  const preset = data.layout.period.preset;
  return (
    <div className="widget">
      <h1>{data.title}</h1>
      <p className="sub">
        {data.period.from ? `${data.period.from} to ${data.period.to}` : "All orders"}
        {data.period.previous ? ` · compared with ${data.period.previous.label}` : ""}
      </p>
      <Segmented label="Period" options={[...PRESETS]} value={(PRESETS.some((p) => p.value === preset) ? preset : "") as (typeof PRESETS)[number]["value"]} onChange={changePeriod} disabled={loading} />
      {loading && <p className="muted">Loading…</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="panels">
        {data.panels.map((p, i) => (
          <PanelView key={`${p.widget}-${i}`} p={p} />
        ))}
      </div>
    </div>
  );
}

function PanelView({ p }: { p: PanelData }) {
  switch (p.widget) {
    case "kpi":
      return (
        <Panel title={p.title} wide>
          <div className="kpis">
            {p.cards.map((c) => (
              <KpiCard key={c.metric} label={c.label} value={c.value} format={c.format} previous={c.previous} previousLabel="before" />
            ))}
          </div>
        </Panel>
      );
    case "chart":
      return (
        <Panel title={p.title} subtitle={p.forecast ? `Hatched bars are a forecast (${p.forecast.method}, ${p.forecast.months_used} months), not actual sales.` : undefined} wide>
          <BarChart bars={p.bars} format={p.format} ariaLabel={p.title} labelWidth={p.group_by === "month" || p.group_by === "weekday" ? 80 : 150} />
        </Panel>
      );
    case "table":
      return (
        // A table with more than 3 columns gets the full width: in claude.ai a
        // 4-column table in a half-width panel hid its Revenue column.
        <Panel title={p.title} wide={p.columns.length > 3}>
          <DataTable columns={p.columns} rows={p.rows} empty="Nothing here for this period." />
        </Panel>
      );
    case "report":
      return (
        <Panel title={p.title} wide>
          {!p.report ? (
            <p className="muted">No sales report yet. Ask in the chat to generate one.</p>
          ) : p.report.summary ? (
            <ReportView s={p.report.summary} />
          ) : (
            <p className="muted">Report {p.report.run_id} is {p.report.status.replaceAll("_", " ")}.</p>
          )}
        </Panel>
      );
    case "draft":
      return (
        <Panel title={p.title} subtitle={p.draft ? `Customer: ${p.draft.customer ?? "not set yet"} · last changed ${p.draft.updatedAt.slice(0, 16).replace("T", " ")}` : undefined}>
          {p.draft && p.draft.items.length ? (
            <DataTable columns={[{ key: "product", label: "Product" }, { key: "quantity", label: "Qty", format: "count" }]} rows={p.draft.items} />
          ) : (
            <p className="muted">Your draft order is empty.</p>
          )}
        </Panel>
      );
    default:
      return null; // not one of the approved panel types: draw nothing
  }
}

createRoot(document.getElementById("root")!).render(<DashboardPage />);
