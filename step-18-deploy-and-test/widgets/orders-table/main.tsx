// OrdersTable: shown with the result of list_orders.
//   - the page of orders the model asked for (from ontoolresult)
//   - "Load more": calls list_orders again with next_cursor (same filters)
//   - click an order: calls get_order and shows its lines underneath
// Every value is rendered as TEXT by React (never as HTML), so a customer
// named "<img onerror=...>" is shown as those characters, not run.
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { rupees, useWidget } from "../shared/useWidget";
import "../shared/stockroom.css";

type Order = { order_id: string; order_date: string; customer: string; city: string; lines: number; units: number; total: string };
type Filters = { from_date?: string; to_date?: string; customer?: string; product?: string; limit?: number };
type OrdersPage = { orders: Order[]; next_cursor: string | null; filters?: Filters };
type Line = { line_no: number; product: string; quantity: number; unit_price: string; line_total: string };
type OrderDetail = { order_id: string; order_date: string; customer: string; city: string; total: string; lines: Line[] };

function OrdersTable() {
  const { isConnected, connectError, data, setData, error, setError, callTool } = useWidget<OrdersPage>("Stockroom OrdersTable");
  const [loading, setLoading] = useState(false);
  const [detail, setDetail] = useState<OrderDetail | null>(null);

  if (connectError) return <p className="error widget">Could not connect to the chat: {connectError.message}</p>;
  if (!isConnected || (!data && !error)) return <p className="muted widget">Loading orders…</p>;

  async function loadMore() {
    if (!data?.next_cursor) return;
    setLoading(true);
    const r = await callTool("list_orders", { ...(data.filters ?? {}), cursor: data.next_cursor });
    setLoading(false);
    if (!r.ok) return setError(r.message);
    const next = r.result.structuredContent as OrdersPage;
    setData({ orders: [...data.orders, ...next.orders], next_cursor: next.next_cursor, filters: data.filters });
  }

  async function openOrder(orderId: string) {
    if (detail?.order_id === orderId) return setDetail(null); // click again to close
    const r = await callTool("get_order", { order_id: orderId });
    if (!r.ok) return setError(r.message);
    setDetail((r.result.structuredContent as { order: OrderDetail }).order);
  }

  const orders = data?.orders ?? [];
  return (
    <div className="widget">
      <h1>Orders</h1>
      <p className="sub">{describe(data?.filters)} · newest first · click an order to see its lines</p>
      {error && <p className="error" role="alert">{error}</p>}
      {orders.length === 0 ? (
        <p className="muted">No orders match these filters.</p>
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Order</th><th>Date</th><th>Customer</th><th>City</th>
                <th className="num">Lines</th><th className="num">Units</th><th className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {orders.map((o) => (
                <tr key={o.order_id} className="clickable" tabIndex={0} onClick={() => openOrder(o.order_id)} onKeyDown={(e) => e.key === "Enter" && openOrder(o.order_id)}>
                  <td>{o.order_id}</td><td>{o.order_date}</td><td>{o.customer}</td><td>{o.city}</td>
                  <td className="num">{o.lines}</td><td className="num">{o.units}</td><td className="num">{rupees(o.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="row">
        <span className="muted">{orders.length} order(s) shown</span>
        {data?.next_cursor && (
          <button onClick={loadMore} disabled={loading}>{loading ? "Loading…" : "Load more"}</button>
        )}
      </div>
      {detail && (
        <section aria-label={`Order ${detail.order_id}`}>
          <h1>{detail.order_id} · {detail.customer} ({detail.city}) · {rupees(detail.total)}</h1>
          <div className="scroll">
            <table>
              <thead><tr><th>#</th><th>Product</th><th className="num">Qty</th><th className="num">Price</th><th className="num">Line total</th></tr></thead>
              <tbody>
                {detail.lines.map((l) => (
                  <tr key={l.line_no}><td>{l.line_no}</td><td>{l.product}</td><td className="num">{l.quantity}</td><td className="num">{rupees(l.unit_price)}</td><td className="num">{rupees(l.line_total)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}

function describe(f: Filters | undefined): string {
  const parts: string[] = [];
  if (f?.from_date || f?.to_date) parts.push(`${f.from_date ?? "start"} to ${f.to_date ?? "today"}`);
  if (f?.customer) parts.push(`customer contains "${f.customer}"`);
  if (f?.product) parts.push(`product contains "${f.product}"`);
  return parts.length ? parts.join(", ") : "All orders";
}

createRoot(document.getElementById("root")!).render(<OrdersTable />);
