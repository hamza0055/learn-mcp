// StockTable: shown with the result of list_stock.
//   - the rows come in the tool result (one page), low and out first
//   - the user can filter (all / low / out) and search; the widget calls
//     list_stock again through the host, so the server re-checks the company
//   - "Load more" fetches the next page; "Reorder low items" asks the model
//     to open the reorder form (the widget never orders by itself)
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { rupees, useWidget } from "../shared/useWidget";
import { Segmented } from "../shared/ui";
import "../shared/stockroom.css";

type Row = { sku: string; name: string; unit: string; on_hand: number; reorder_point: number; reorder_qty: number; unit_cost: string; stock_value: string; supplier: string | null; on_order: number; status: "out" | "low" | "ok" };
type Data = { rows: Row[]; total: number; next_offset: number | null; currency: string; filter: { search: string | null; status: string; supplier: string | null } };
type Status = "all" | "low" | "out";

function StockTable() {
  const { app, isConnected, connectError, data, setData, error, setError, callTool } = useWidget<Data>("Stockroom StockTable");
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState<string | null>(null);

  if (connectError) return <p className="error widget">Could not connect to the chat: {connectError.message}</p>;
  if (!isConnected || (!data && !error)) return <p className="muted widget">Loading stock…</p>;
  if (!data) return <p className="error widget" role="alert">{error}</p>;

  const status = (data.filter.status as Status) ?? "all";
  const term = search ?? data.filter.search ?? "";

  async function load(next: { status?: Status; search?: string; more?: boolean }) {
    if (!data) return;
    setBusy(true);
    setError(null);
    const args = {
      status: next.status ?? status,
      search: (next.search ?? term) || undefined,
      supplier: data.filter.supplier ?? undefined,
      offset: next.more ? data.next_offset ?? 0 : 0,
    };
    const r = await callTool("list_stock", args);
    setBusy(false);
    if (!r.ok) return setError(r.message);
    const page = r.result.structuredContent as Data;
    setData(next.more ? { ...page, rows: [...data.rows, ...page.rows] } : page);
  }

  async function askReorder() {
    try {
      await app?.sendMessage({ role: "user", content: [{ type: "text", text: "Open the reorder form for the low-stock items." }] });
    } catch {
      setError("This chat app can't send a message from the widget. Ask: \"open the reorder form\".");
    }
  }

  const lowCount = data.rows.filter((r) => r.status !== "ok").length;
  return (
    <div className="widget">
      <h1>Stock</h1>
      <p className="sub">{data.total} product(s){data.filter.supplier ? ` from suppliers matching "${data.filter.supplier}"` : ""}. Low and out-of-stock items first.</p>
      <div className="row">
        <Segmented<Status> label="Show" value={status} disabled={busy} onChange={(s) => load({ status: s })}
          options={[{ value: "all", label: "All" }, { value: "low", label: "Low" }, { value: "out", label: "Out" }]} />
        <input aria-label="Search by name or SKU" placeholder="Search name or SKU" value={term} maxLength={80}
          onChange={(e) => setSearch(e.target.value)} onKeyDown={(e) => e.key === "Enter" && load({})} />
        <button disabled={busy} onClick={() => load({})}>Search</button>
      </div>
      <div className="scroll">
        <table>
          <thead>
            <tr><th>SKU</th><th>Product</th><th className="num">On hand</th><th className="num">Reorder at</th><th className="num">On order</th><th className="num">Value</th><th>Supplier</th><th>Status</th></tr>
          </thead>
          <tbody>
            {data.rows.map((r) => (
              <tr key={r.sku} className={r.status === "out" ? "bad" : r.status === "low" ? "warn" : undefined}>
                <td>{r.sku}</td>
                <td>{r.name}</td>
                <td className="num">{r.on_hand} {r.unit}</td>
                <td className="num">{r.reorder_point}</td>
                <td className="num">{r.on_order || "–"}</td>
                <td className="num">{rupees(r.stock_value)}</td>
                <td>{r.supplier ?? "–"}</td>
                <td><span className={`pill ${r.status}`}>{r.status}</span></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {data.rows.length === 0 && <p className="muted">No products match.</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="row">
        {data.next_offset !== null && <button disabled={busy} onClick={() => load({ more: true })}>{busy ? "Loading…" : "Load more"}</button>}
        {lowCount > 0 && <button className="primary" onClick={askReorder}>Reorder low items</button>}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<StockTable />);
