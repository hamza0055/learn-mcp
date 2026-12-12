// OrderForm: shown with the result of open_order_form.
//   - the company's customers and products come in the tool result
//   - the model may pre-fill a customer and items from what the user said
//   - the user checks the form and presses "Create order": THAT click is the
//     confirmation. The widget then calls create_order back through the host.
//     The server re-checks the company and copies today's prices itself; the
//     prices shown here are only an estimate.
//   - the new order number is shown, and the model is told about it.
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { rupees, useWidget } from "../shared/useWidget";
import { Field } from "../shared/ui";
import "../shared/stockroom.css";

type Customer = { name: string; city: string };
type Product = { name: string; price: string };
type FormData = {
  customers: Customer[];
  products: Product[];
  prefill: { customer: string | null; items: { product: string; quantity: number }[] };
};
type Item = { product: string; quantity: number };
type Created = { order_id: string; order_date: string; customer: string; total: string; items: { product: string; quantity: number; line_total: string }[] };

function OrderForm() {
  const { isConnected, connectError, data, error, setError, callTool, tellModel } = useWidget<FormData>("Stockroom OrderForm");
  const [customer, setCustomer] = useState("");
  const [items, setItems] = useState<Item[]>([{ product: "", quantity: 1 }]);
  const [saving, setSaving] = useState(false);
  const [created, setCreated] = useState<Created | null>(null);

  // When the tool result arrives, copy the model's pre-fill into the form.
  useEffect(() => {
    if (!data) return;
    setCustomer(data.prefill.customer ?? "");
    setItems(data.prefill.items.length ? data.prefill.items : [{ product: "", quantity: 1 }]);
  }, [data]);

  if (connectError) return <p className="error widget">Could not connect to the chat: {connectError.message}</p>;
  if (!isConnected || (!data && !error)) return <p className="muted widget">Loading the order form…</p>;
  if (!data) return <p className="error widget" role="alert">{error}</p>;

  const price = new Map(data.products.map((p) => [p.name, Number(p.price)]));
  const filled = items.filter((i) => i.product);
  const estimate = filled.reduce((sum, i) => sum + (price.get(i.product) ?? 0) * i.quantity, 0);
  const duplicate = new Set(filled.map((i) => i.product)).size !== filled.length;
  const canSave = !!customer && filled.length > 0 && !duplicate && filled.every((i) => i.quantity >= 1 && i.quantity <= 1000) && !saving;

  function update(n: number, change: Partial<Item>) {
    setItems(items.map((it, i) => (i === n ? { ...it, ...change } : it)));
  }

  async function save() {
    setSaving(true);
    setError(null);
    const r = await callTool("create_order", { customer, items: filled });
    setSaving(false);
    if (!r.ok) return setError(r.message); // nothing was saved; the user can fix and retry
    const order = (r.result.structuredContent as { order: Created }).order;
    setCreated(order);
    await tellModel(`The user created order ${order.order_id} for ${order.customer} in the order form, total Rs ${order.total}. Do not create it again.`);
  }

  if (created) {
    return (
      <div className="widget">
        <h1>Order {created.order_id} created</h1>
        <p className="ok" role="status">{created.customer} · {created.order_date} · {rupees(created.total)}</p>
        <table>
          <thead><tr><th>Product</th><th className="num">Qty</th><th className="num">Line total</th></tr></thead>
          <tbody>
            {created.items.map((i) => (
              <tr key={i.product}><td>{i.product}</td><td className="num">{i.quantity}</td><td className="num">{rupees(i.line_total)}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <div className="widget">
      <h1>New order</h1>
      <p className="sub">Check the details, then press Create order. Prices are today's; the server sets the final price.</p>
      <Field label="Customer" htmlFor="customer">
        <select id="customer" value={customer} onChange={(e) => setCustomer(e.target.value)}>
          <option value="">Choose a customer…</option>
          {data.customers.map((c) => (
            <option key={c.name} value={c.name}>{c.name} ({c.city})</option>
          ))}
        </select>
      </Field>
      {items.map((it, n) => (
        <div className="row" key={n}>
          <select aria-label={`Product ${n + 1}`} value={it.product} onChange={(e) => update(n, { product: e.target.value })}>
            <option value="">Choose a product…</option>
            {data.products.map((p) => (
              <option key={p.name} value={p.name}>{p.name} ({rupees(p.price)})</option>
            ))}
          </select>
          <input aria-label={`Quantity ${n + 1}`} type="number" min={1} max={1000} value={it.quantity} style={{ width: 80 }}
            onChange={(e) => update(n, { quantity: Math.trunc(Number(e.target.value)) })} />
          {items.length > 1 && <button aria-label={`Remove item ${n + 1}`} onClick={() => setItems(items.filter((_, i) => i !== n))}>Remove</button>}
        </div>
      ))}
      <div className="row">
        {items.length < 20 && <button onClick={() => setItems([...items, { product: "", quantity: 1 }])}>Add item</button>}
        <span className="muted">Estimated total: {rupees(estimate)}</span>
      </div>
      {duplicate && <p className="error">Each product may appear only once; add the quantities together.</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="row">
        <button className="primary" disabled={!canSave} onClick={save}>{saving ? "Creating…" : "Create order"}</button>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<OrderForm />);
