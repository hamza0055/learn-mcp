// InventoryDashboard: shown with show_inventory_dashboard.
//   - KPI cards: stock value, SKUs, low / out, open orders and their value,
//     waiting for approval, overdue deliveries
//   - goods IN and OUT per day (paired bars, plain SVG)
//   - the most urgent items and the latest purchase orders; clicking one
//     asks the model to show it (the widget changes nothing itself)
//   - a 7 / 30 day switch calls the tool again through the host
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { useWidget } from "../shared/useWidget";
import { KpiCard, Panel, Segmented } from "../shared/ui";
import "../shared/stockroom.css";

type Data = {
  currency: string;
  days: number;
  kpis: { stock_value: string; skus: number; low_stock: number; out_of_stock: number; open_pos: number; open_po_value: string; awaiting_approval: number; overdue_deliveries: number; units_in: number; units_out: number };
  daily: { day: string; units_in: number; units_out: number }[];
  urgent: { sku: string; name: string; on_hand: number; reorder_point: number; on_order: number; status: "out" | "low" }[];
  recent_pos: { po_number: number; supplier: string; status: string; total: string; overdue: boolean }[];
};

function InOutChart({ daily }: { daily: Data["daily"] }) {
  const H = 120;
  const max = Math.max(1, ...daily.flatMap((d) => [d.units_in, d.units_out]));
  const slot = Math.max(14, Math.min(48, Math.floor(560 / Math.max(daily.length, 1))));
  const bar = Math.max(4, Math.floor((slot - 4) / 2));
  const width = slot * daily.length + 10;
  return (
    <div className="scroll">
      <svg width={width} height={H + 34} role="img" aria-label="Units in and out per day">
        {daily.map((d, i) => {
          const x = i * slot + 6;
          const hi = (d.units_in / max) * H;
          const ho = (d.units_out / max) * H;
          return (
            <g key={d.day}>
              <title>{`${d.day}: in ${d.units_in}, out ${d.units_out}`}</title>
              <rect x={x} y={H - hi + 4} width={bar} height={Math.max(hi, 1)} rx={2} fill="var(--success)" />
              <rect x={x + bar + 1} y={H - ho + 4} width={bar} height={Math.max(ho, 1)} rx={2} fill="var(--accent)" />
              {(daily.length <= 10 || i % Math.ceil(daily.length / 8) === 0) && (
                <text x={x} y={H + 20} fontSize="10" fill="currentColor" opacity={0.7}>{d.day.slice(5)}</text>
              )}
            </g>
          );
        })}
      </svg>
      <p className="sub"><span className="pill ok">in</span> <span className="pill approved">out</span></p>
    </div>
  );
}

function Dashboard() {
  const { app, isConnected, connectError, data, setData, error, setError, callTool } = useWidget<Data>("Stockroom InventoryDashboard");
  const [busy, setBusy] = useState(false);

  if (connectError) return <p className="error widget">Could not connect to the chat: {connectError.message}</p>;
  if (!isConnected || (!data && !error)) return <p className="muted widget">Loading the dashboard…</p>;
  if (!data) return <p className="error widget" role="alert">{error}</p>;
  const k = data.kpis;

  async function period(days: number) {
    setBusy(true);
    const r = await callTool("show_inventory_dashboard", { days });
    setBusy(false);
    if (!r.ok) return setError(r.message);
    setData(r.result.structuredContent as Data);
  }

  async function ask(text: string) {
    try {
      await app?.sendMessage({ role: "user", content: [{ type: "text", text }] });
    } catch {
      setError(`This chat app can't send a message from the widget. Ask: "${text}"`);
    }
  }

  return (
    <div className="widget">
      <h1>Stockroom overview</h1>
      <div className="row">
        <Segmented<string> label="Period" value={String(data.days)} disabled={busy} onChange={(v) => period(Number(v))}
          options={[{ value: "7", label: "7 days" }, { value: "30", label: "30 days" }]} />
      </div>
      <div className="kpis">
        <KpiCard label="Stock value" value={Number(k.stock_value)} format="rupees" periodLabel={`${k.skus} SKUs`} />
        <KpiCard label="Low stock" value={k.low_stock} format="count" periodLabel={`${k.out_of_stock} out of stock`} />
        <KpiCard label="Open purchase orders" value={k.open_pos} format="count" periodLabel={`worth Rs ${Number(k.open_po_value).toLocaleString("en")}`} />
        <KpiCard label="Waiting for approval" value={k.awaiting_approval} format="count" periodLabel={`${k.overdue_deliveries} overdue deliveries`} />
      </div>
      <div className="panels">
        <Panel title={`Goods in and out, last ${data.days} days`} subtitle={`In ${k.units_in} units · out ${k.units_out} units`} wide>
          <InOutChart daily={data.daily} />
        </Panel>
        <Panel title="Most urgent" subtitle="At or below the reorder point">
          {data.urgent.length === 0 ? <p className="ok">Nothing is low.</p> : (
            <table>
              <thead><tr><th>SKU</th><th className="num">On hand</th><th className="num">On order</th><th></th></tr></thead>
              <tbody>
                {data.urgent.map((u) => (
                  <tr key={u.sku} className={u.status === "out" ? "bad" : "warn"} title={u.name}>
                    <td>{u.sku}</td><td className="num">{u.on_hand} / {u.reorder_point}</td><td className="num">{u.on_order || "–"}</td><td><span className={`pill ${u.status}`}>{u.status}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {data.urgent.length > 0 && <div className="row"><button onClick={() => ask("Open the reorder form.")}>Reorder…</button></div>}
        </Panel>
        <Panel title="Latest purchase orders">
          {data.recent_pos.length === 0 ? <p className="muted">No purchase orders yet.</p> : (
            <table>
              <tbody>
                {data.recent_pos.map((p) => (
                  <tr key={p.po_number} className="clickable" tabIndex={0} onClick={() => ask(`Show purchase order ${p.po_number}.`)} onKeyDown={(e) => e.key === "Enter" && ask(`Show purchase order ${p.po_number}.`)}>
                    <td>{p.po_number}</td><td>{p.supplier}</td><td className="num">Rs {Number(p.total).toLocaleString("en")}</td>
                    <td><span className={`pill ${p.overdue ? "overdue" : p.status}`}>{p.overdue ? "overdue" : p.status.replace("_", " ")}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Dashboard />);
