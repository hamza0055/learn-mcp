// PurchaseOrderCard: shown with create_purchase_order, get_purchase_order,
// approve_purchase_order and receive_delivery.
//   - one order: supplier, lines, total, a status timeline, reminders, the
//     expected date (red when overdue) and what happens next
//   - buttons for the next step, shown only when they apply:
//       Approve / Reject  (managers only; the server checks the role again)
//       Mark received     (when the order was sent)
//     Each click calls the matching tool through the host, and the card
//     redraws from the server's answer. Cancelling is NOT a button: it needs
//     a typed confirmation, so it is done in the chat.
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { rupees, useWidget } from "../shared/useWidget";
import "../shared/stockroom.css";

type Po = {
  po_number: number; status: string; supplier: string; supplier_email: string | null; lead_time_days: number; needs_approval: boolean;
  approval_threshold: string; currency: string; total: string;
  lines: { line_no: number; sku: string; name: string; unit: string; quantity: number; unit_cost: string; line_total: string }[];
  notes: string; created_at: string; decided_at: string | null; decision_note: string | null; sent_at: string | null;
  expected_by: string | null; received_at: string | null; reminders_sent: number; overdue: boolean;
};
type Data = { po: Po; viewer_role: "manager" | "staff"; tracking: string; message: string };

const STEPS = ["created", "pending_approval", "approved", "sent", "received"] as const;
const LABEL: Record<string, string> = { created: "Created", pending_approval: "Approval", approved: "Approved", sent: "Sent", received: "Received" };
const day = (iso: string | null) => (iso ? iso.slice(0, 10) : "");

function PoCard() {
  const { isConnected, connectError, data, setData, error, setError, callTool, tellModel } = useWidget<Data>("Stockroom PurchaseOrderCard");
  const [busy, setBusy] = useState(false);

  if (connectError) return <p className="error widget">Could not connect to the chat: {connectError.message}</p>;
  if (!isConnected || (!data && !error)) return <p className="muted widget">Loading the purchase order…</p>;
  if (!data) return <p className="error widget" role="alert">{error}</p>;
  const po = data.po;

  async function act(tool: "approve_purchase_order" | "receive_delivery", args: Record<string, unknown>, said: string) {
    setBusy(true);
    setError(null);
    const r = await callTool(tool, { po_number: po.po_number, ...args });
    setBusy(false);
    if (!r.ok) return setError(r.message);
    const next = r.result.structuredContent as Data;
    setData(next);
    await tellModel(`In the purchase order card the user ${said} purchase order ${po.po_number}; it is now ${next.po.status}. Do not repeat it.`);
  }

  const flow = po.needs_approval ? STEPS : STEPS.filter((s) => s !== "pending_approval");
  const reached = (s: string) => {
    const order = ["created", "pending_approval", "approved", "sent", "received"];
    if (s === "created") return true;
    return order.indexOf(po.status) >= order.indexOf(s) && order.includes(po.status);
  };
  const ended = ["rejected", "cancelled", "expired"].includes(po.status);

  return (
    <div className="widget">
      <h1>Purchase order {po.po_number} <span className={`pill ${po.overdue ? "overdue" : po.status}`}>{po.overdue ? "overdue" : po.status.replace("_", " ")}</span></h1>
      <p className="sub">To {po.supplier}{po.supplier_email ? ` (${po.supplier_email})` : ""} · created {day(po.created_at)} · total {rupees(po.total)}</p>
      {!ended && (
        <ol className="timeline" aria-label="Progress">
          {flow.map((s) => <li key={s} className={po.status === s ? "now" : reached(s) ? "done" : undefined}>{LABEL[s]}</li>)}
        </ol>
      )}
      <div className="scroll">
        <table>
          <thead><tr><th>SKU</th><th>Product</th><th className="num">Qty</th><th className="num">Unit cost</th><th className="num">Line total</th></tr></thead>
          <tbody>
            {po.lines.map((l) => (
              <tr key={l.line_no}><td>{l.sku}</td><td>{l.name}</td><td className="num">{l.quantity} {l.unit}</td><td className="num">{rupees(l.unit_cost)}</td><td className="num">{rupees(l.line_total)}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
      {po.notes && <p className="muted">Note: {po.notes}</p>}
      <p className="muted">
        {po.status === "pending_approval" && `Above the approval threshold (${rupees(po.approval_threshold)}): waiting for a manager.`}
        {po.status === "approved" && "Approved; the server is sending it to the supplier."}
        {po.status === "sent" && `Sent ${day(po.sent_at)}; expected by ${po.expected_by}.`}
        {po.status === "received" && `Received ${day(po.received_at)}; stock was updated.`}
        {ended && `${po.status[0].toUpperCase()}${po.status.slice(1)}${po.decision_note ? `: ${po.decision_note}` : "."}`}
        {po.reminders_sent > 0 && ` Reminders sent: ${po.reminders_sent}.`}
      </p>
      {po.overdue && <p className="error">The delivery is late. Call the supplier, or record it with Mark received when it comes.</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="row">
        {po.status === "pending_approval" && data.viewer_role === "manager" && (
          <>
            <button className="primary" disabled={busy} onClick={() => act("approve_purchase_order", { decision: "approve" }, "approved")}>Approve</button>
            <button disabled={busy} onClick={() => act("approve_purchase_order", { decision: "reject" }, "rejected")}>Reject</button>
          </>
        )}
        {po.status === "pending_approval" && data.viewer_role === "staff" && <span className="muted">A manager must approve this order.</span>}
        {(po.status === "sent" || po.status === "approved") && (
          <button className="primary" disabled={busy} onClick={() => act("receive_delivery", {}, "marked as received (in full)")}>Mark received (all lines)</button>
        )}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<PoCard />);
