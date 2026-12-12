// Step 19: the Stockroom widget LIBRARY. Small, composable React components
// that every widget page uses, so a KPI card or a chart looks the same in the
// dashboard, the sales chart and the report.
//
//   Panel      the frame every block sits in (title, subtitle, body)
//   KpiCard    one number, with the change against the previous period
//   DataTable  rows and columns (optionally clickable rows)
//   BarChart   horizontal bars; "projected" bars are drawn hatched (forecast)
//   ReportView a finished sales report (totals, months, top lists)
//   Field      a labelled form control (the order form)
//
// Consistent props: every component gets plain data (numbers, strings) and a
// `format` ("rupees" or "count") instead of pre-formatted text, so the server
// never sends HTML and the look is decided here in one place.
//
// SAFETY (book lesson 20.7): every value from the database is rendered by
// React as TEXT. There is no dangerouslySetInnerHTML anywhere in widgets/, so
// a product called "<img onerror=...>" is shown as those characters.
//
// THEME: the colours and fonts are the HOST's CSS variables (stockroom.css),
// so the same component matches Claude or ChatGPT, light or dark.
import type { ReactNode } from "react";
import { rupees } from "./useWidget";

export type Format = "rupees" | "count";

export function formatValue(value: number | string | null | undefined, format: Format = "count"): string {
  if (value === null || value === undefined || value === "") return "–";
  if (format === "rupees") return rupees(value);
  const n = Number(value);
  return Number.isFinite(n) ? n.toLocaleString("en") : String(value);
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------
export function Panel({ title, subtitle, children, wide }: { title: string; subtitle?: string; children: ReactNode; wide?: boolean }) {
  return (
    <section className={`panel${wide ? " wide" : ""}`} aria-label={title}>
      <h2>{title}</h2>
      {subtitle && <p className="sub">{subtitle}</p>}
      {children}
    </section>
  );
}

// ---------------------------------------------------------------------------
// KpiCard
// ---------------------------------------------------------------------------
export type KpiProps = {
  label: string;
  value: number | null;
  format: Format;
  /** The same number for the period before, to show the change. */
  previous?: number | null;
  periodLabel?: string;
  previousLabel?: string;
};

export function KpiCard({ label, value, format, previous, periodLabel, previousLabel }: KpiProps) {
  const hasPrev = previous !== undefined && previous !== null && value !== null;
  const diff = hasPrev ? value - previous : 0;
  const pct = hasPrev && previous !== 0 ? Math.round((diff / Math.abs(previous)) * 1000) / 10 : null;
  const trend = !hasPrev || diff === 0 ? "flat" : diff > 0 ? "up" : "down";
  return (
    <div className="kpi" role="group" aria-label={label}>
      <div className="kpi-label">{label}</div>
      <div className="kpi-value">{formatValue(value, format)}</div>
      {periodLabel && <div className="sub">{periodLabel}</div>}
      {hasPrev && (
        <div className={`kpi-delta ${trend}`}>
          {trend === "up" ? "▲" : trend === "down" ? "▼" : "■"} {pct === null ? "" : `${pct > 0 ? "+" : ""}${pct}% `}
          <span className="muted">vs {formatValue(previous, format)}{previousLabel ? ` (${previousLabel})` : ""}</span>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// DataTable
// ---------------------------------------------------------------------------
export type Column = { key: string; label: string; format?: Format | "text"; numeric?: boolean };
export type TableRow = Record<string, string | number | boolean | null>;

export function DataTable({
  columns,
  rows,
  empty = "Nothing to show.",
  onRowClick,
  rowKey,
}: {
  columns: Column[];
  rows: TableRow[];
  empty?: string;
  onRowClick?: (row: TableRow) => void;
  rowKey?: (row: TableRow, index: number) => string;
}) {
  if (rows.length === 0) return <p className="muted">{empty}</p>;
  const cell = (row: TableRow, c: Column) => {
    const v = row[c.key];
    if (c.format === "rupees" || c.format === "count") return formatValue(v as number | string | null, c.format);
    return v === null || v === undefined ? "–" : String(v);
  };
  const isNum = (c: Column) => c.numeric ?? (c.format === "rupees" || c.format === "count");
  return (
    <div className="scroll">
      <table>
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key} className={isNum(c) ? "num" : undefined}>{c.label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr
              key={rowKey ? rowKey(row, i) : i}
              className={onRowClick ? "clickable" : undefined}
              tabIndex={onRowClick ? 0 : undefined}
              onClick={onRowClick ? () => onRowClick(row) : undefined}
              onKeyDown={onRowClick ? (e) => e.key === "Enter" && onRowClick(row) : undefined}
            >
              {columns.map((c) => (
                <td key={c.key} className={isNum(c) ? "num" : undefined}>{cell(row, c)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------------------
// BarChart (plain SVG, no chart library, so the bundle stays small)
// ---------------------------------------------------------------------------
export type Bar = { label: string; value: number; projected?: boolean; note?: string };

export function BarChart({ bars, format, ariaLabel, labelWidth = 150, width = 560 }: { bars: Bar[]; format: Format; ariaLabel: string; labelWidth?: number; width?: number }) {
  if (bars.length === 0) return <p className="muted">No data for this period.</p>;
  const BAR = 26;
  const max = Math.max(1, ...bars.map((b) => b.value));
  // Room on the right for the value and "(forecast)" (found in the claude.ai test: it was cut off).
  const area = width - labelWidth - 170;
  const short = (s: string) => (s.length > 22 ? `${s.slice(0, 21)}…` : s);
  return (
    <div className="scroll">
      <svg width={width} height={bars.length * BAR + 8} role="img" aria-label={ariaLabel}>
        <defs>
          <pattern id="projected" patternUnits="userSpaceOnUse" width="6" height="6" patternTransform="rotate(45)">
            <rect width="6" height="6" fill="var(--bg-soft)" />
            <line x1="0" y1="0" x2="0" y2="6" stroke="var(--accent)" strokeWidth="3" />
          </pattern>
        </defs>
        {bars.map((b, i) => {
          const w = Math.max(2, (b.value / max) * area);
          const y = i * BAR + 4;
          const text = `${formatValue(b.value, format)}${b.projected ? " (forecast)" : ""}`;
          return (
            <g key={`${b.label}-${i}`}>
              <title>{`${b.label}: ${text}${b.note ? `, ${b.note}` : ""}`}</title>
              <text x={labelWidth - 8} y={y + 15} textAnchor="end" fill="currentColor" fontSize="12">{short(b.label)}</text>
              <rect x={labelWidth} y={y + 3} width={w} height={BAR - 8} rx={3} fill={b.projected ? "url(#projected)" : "var(--accent)"} stroke={b.projected ? "var(--accent)" : "none"} strokeDasharray={b.projected ? "3 2" : undefined} />
              <text x={labelWidth + w + 6} y={y + 15} fill="currentColor" fontSize="12" opacity={0.8}>{text}</text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

// ---------------------------------------------------------------------------
// ReportView: a finished sales report (step 13's Workflow output)
// ---------------------------------------------------------------------------
export type ReportSummary = {
  orders: number;
  revenue: number;
  average_order: number;
  best_month: string | null;
  months: { month: string; orders: number; revenue: number }[];
  top_products: { product: string; quantity: number; revenue: number }[];
  top_customers: { customer: string; orders: number; revenue: number }[];
  cut_short: boolean;
};

export function ReportView({ s }: { s: ReportSummary }) {
  return (
    <div>
      <div className="kpis">
        <KpiCard label="Orders" value={s.orders} format="count" />
        <KpiCard label="Revenue" value={s.revenue} format="rupees" />
        <KpiCard label="Average order" value={s.average_order} format="rupees" />
      </div>
      {s.best_month && <p className="muted">Best month: {s.best_month}</p>}
      {s.cut_short && <p className="error">The period has more orders than one report reads, so it was cut short.</p>}
      <BarChart bars={s.months.map((m) => ({ label: m.month, value: m.revenue, note: `${m.orders} orders` }))} format="rupees" ariaLabel="Revenue by month" labelWidth={70} width={520} />
      <div className="grid">
        <DataTable
          columns={[{ key: "product", label: "Top products" }, { key: "quantity", label: "Units", format: "count" }, { key: "revenue", label: "Revenue", format: "rupees" }]}
          rows={s.top_products}
        />
        <DataTable
          columns={[{ key: "customer", label: "Top customers" }, { key: "orders", label: "Orders", format: "count" }, { key: "revenue", label: "Revenue", format: "rupees" }]}
          rows={s.top_customers}
        />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Field: a labelled form control
// ---------------------------------------------------------------------------
export function Field({ label, htmlFor, children }: { label: string; htmlFor?: string; children: ReactNode }) {
  return (
    <div className="row field">
      <label htmlFor={htmlFor}>{label}</label>
      {children}
    </div>
  );
}

/** Segmented buttons (group by, period). */
export function Segmented<T extends string>({ options, value, onChange, disabled, label }: { options: { value: T; label: string }[]; value: T; onChange: (v: T) => void; disabled?: boolean; label: string }) {
  return (
    <div className="row" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} className={value === o.value ? "active" : ""} aria-pressed={value === o.value} disabled={disabled} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}
