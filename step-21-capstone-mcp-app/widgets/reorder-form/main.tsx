// ReorderForm: shown with the result of open_reorder_form.
//   - low-stock products come grouped by preferred supplier, with a
//     suggested quantity; the user edits quantities, removes lines or adds
//     another product of that supplier
//   - pressing "Create order" for ONE supplier is the user's decision: the
//     widget then calls create_purchase_order through the host. The server
//     re-checks the company, sets the prices itself and decides whether a
//     manager must approve (the estimate here is only a guide)
//   - each created order number is shown, and the model is told about it
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { rupees, useWidget } from "../shared/useWidget";
import "../shared/stockroom.css";

type Line = { sku: string; name: string; unit: string; on_hand: number; reorder_point: number; on_order: number; suggested_qty: number; unit_cost: string };
type Group = { supplier: string; lead_time_days: number; lines: Line[] };
type Data = {
  groups: Group[];
  suppliers: { name: string; lead_time_days: number }[];
  products: { sku: string; name: string; unit_cost: string; supplier: string | null }[];
  settings: { currency: string; approval_threshold: number };
};
type Draft = { sku: string; name: string; qty: number; unit_cost: number };
type Created = { po_number: number; status: string; total: string };

function ReorderForm() {
  const { isConnected, connectError, data, callTool, tellModel } = useWidget<Data>("Stockroom ReorderForm");
  const [drafts, setDrafts] = useState<Record<string, Draft[]>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [created, setCreated] = useState<Record<string, Created>>({});

  useEffect(() => {
    if (!data) return;
    const next: Record<string, Draft[]> = {};
    for (const g of data.groups) next[g.supplier] = g.lines.map((l) => ({ sku: l.sku, name: l.name, qty: l.suggested_qty, unit_cost: Number(l.unit_cost) }));
    setDrafts(next);
  }, [data]);

  if (connectError) return <p className="error widget">Could not connect to the chat: {connectError.message}</p>;
  if (!isConnected || !data) return <p className="muted widget">Loading the reorder form…</p>;
  if (data.groups.length === 0) return <div className="widget"><h1>Reorder</h1><p className="ok">Nothing needs reordering: every product is above its reorder point or already on an open order.</p></div>;

  const update = (supplier: string, sku: string, change: Partial<Draft> | null) =>
    setDrafts({ ...drafts, [supplier]: (drafts[supplier] ?? []).flatMap((d) => (d.sku !== sku ? [d] : change === null ? [] : [{ ...d, ...change }])) });

  async function create(supplier: string) {
    const lines = (drafts[supplier] ?? []).filter((d) => d.qty > 0).map((d) => ({ sku: d.sku, quantity: d.qty }));
    if (lines.length === 0) return;
    setBusy(supplier);
    setErrors({ ...errors, [supplier]: "" });
    const r = await callTool("create_purchase_order", { supplier, lines, notes: "Created from the reorder form" });
    setBusy(null);
    if (!r.ok) return setErrors({ ...errors, [supplier]: r.message });
    const po = (r.result.structuredContent as { po: Created }).po;
    setCreated({ ...created, [supplier]: po });
    await tellModel(`From the reorder form the user created purchase order ${po.po_number} to ${supplier}, total ${po.total}, status ${po.status}. Do not create it again.`);
  }

  return (
    <div className="widget">
      <h1>Reorder</h1>
      <p className="sub">Suggested from each product's reorder rule. Orders above {rupees(data.settings.approval_threshold)} need a manager's approval. Prices are an estimate; the server sets them.</p>
      {data.groups.map((g) => {
        const lines = drafts[g.supplier] ?? [];
        const total = lines.reduce((s, d) => s + d.qty * d.unit_cost, 0);
        const done = created[g.supplier];
        const extra = data.products.filter((p) => p.supplier === g.supplier && !lines.some((d) => d.sku === p.sku));
        const unsupplied = g.supplier.startsWith("(");
        return (
          <section className="supplier" key={g.supplier} aria-label={g.supplier}>
            <h2>{g.supplier}</h2>
            {!unsupplied && <p className="sub">Usually delivers in {g.lead_time_days} day(s).</p>}
            {done ? (
              <p className="ok" role="status">Purchase order {done.po_number} created ({rupees(done.total)}), {done.status === "pending_approval" ? "waiting for a manager's approval" : "approved and being sent"}.</p>
            ) : (
              <>
                <div className="scroll">
                  <table>
                    <thead><tr><th>SKU</th><th>Product</th><th className="num">On hand / reorder at</th><th className="num">Order qty</th><th className="num">Est. cost</th><th></th></tr></thead>
                    <tbody>
                      {lines.map((d) => {
                        const l = g.lines.find((x) => x.sku === d.sku);
                        return (
                          <tr key={d.sku}>
                            <td>{d.sku}</td>
                            <td>{d.name}</td>
                            <td className="num">{l ? `${l.on_hand} / ${l.reorder_point}` : "–"}</td>
                            <td className="num">
                              <input aria-label={`Quantity of ${d.sku}`} type="number" min={0} max={100000} value={d.qty} style={{ width: 80 }}
                                onChange={(e) => update(g.supplier, d.sku, { qty: Math.max(0, Math.trunc(Number(e.target.value))) })} />
                            </td>
                            <td className="num">{rupees(d.qty * d.unit_cost)}</td>
                            <td><button aria-label={`Remove ${d.sku}`} onClick={() => update(g.supplier, d.sku, null)}>Remove</button></td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <div className="row">
                  {extra.length > 0 && (
                    <select aria-label={`Add a product from ${g.supplier}`} value="" onChange={(e) => {
                      const p = extra.find((x) => x.sku === e.target.value);
                      if (p) setDrafts({ ...drafts, [g.supplier]: [...lines, { sku: p.sku, name: p.name, qty: 1, unit_cost: Number(p.unit_cost) }] });
                    }}>
                      <option value="">Add a product…</option>
                      {extra.map((p) => <option key={p.sku} value={p.sku}>{p.sku} {p.name}</option>)}
                    </select>
                  )}
                  <span className="muted">Estimated total: {rupees(total)}{total > data.settings.approval_threshold ? " (needs approval)" : ""}</span>
                </div>
                {errors[g.supplier] && <p className="error" role="alert">{errors[g.supplier]}</p>}
                {unsupplied ? (
                  <p className="muted">These products have no preferred supplier. Ask in the chat to order them from a named supplier.</p>
                ) : (
                  <div className="row">
                    <button className="primary" disabled={busy !== null || lines.every((d) => d.qty <= 0)} onClick={() => create(g.supplier)}>
                      {busy === g.supplier ? "Creating…" : `Create order to ${g.supplier}`}
                    </button>
                  </div>
                )}
              </>
            )}
          </section>
        );
      })}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<ReorderForm />);
