// PURCHASING: purchase orders (POs) to suppliers.
//
// The life of a PO (src/po-flow.ts drives the waiting parts):
//
//   create_purchase_order
//      total <= company's approval_threshold  -> approved   (no manager needed)
//      total  > approval_threshold            -> pending_approval
//   approve_purchase_order (manager)          -> approved  | rejected
//   the Workflow sends it to the supplier     -> sent      (expected_by = today + lead time)
//   receive_delivery                          -> received  (stock goes up, in the same transaction)
//   cancel_purchase_order (with confirmation) -> cancelled
//   nobody decides after 3 reminders          -> expired
//
// Neon is the source of truth for the status. The Workflow only WAITS and
// re-checks; every status change is a guarded UPDATE ... WHERE status = <the
// status we expect>, so a late or repeated event can never move an order
// backwards (approve after cancel, receive twice, ...).
import { forTenant, type Row, type Sql, type TenantCtx } from "./db";
import { findSupplier, readSettings, type CompanySettings } from "./inventory";
import { FixableInputError } from "./tool-results";

export const PO_STATUSES = ["pending_approval", "approved", "sent", "received", "rejected", "cancelled", "expired"] as const;
export type PoStatus = (typeof PO_STATUSES)[number];
export const OPEN_STATUSES: PoStatus[] = ["pending_approval", "approved", "sent"];

export type PoLine = { line_no: number; sku: string; name: string; unit: string; quantity: number; unit_cost: string; line_total: string };

export type PurchaseOrder = {
  po_number: number;
  status: PoStatus;
  supplier: string;
  supplier_email: string | null;
  lead_time_days: number;
  needs_approval: boolean;
  approval_threshold: string;
  currency: string;
  total: string;
  lines: PoLine[];
  notes: string;
  created_at: string;
  created_by: string;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string | null;
  sent_at: string | null;
  expected_by: string | null;
  received_at: string | null;
  reminders_sent: number;
  overdue: boolean;
};

const money = (v: unknown) => Number(v ?? 0).toFixed(2);
const iso = (v: unknown) => (v === null || v === undefined ? null : new Date(String(v)).toISOString());

/** The whole order, as one company sees it (inside an open transaction). */
export async function loadPo(sql: Sql, poNumber: number, settings?: CompanySettings): Promise<PurchaseOrder & { id: string; workflow_id: string | null }> {
  const s = settings ?? (await readSettings(sql));
  const head = await sql`
    SELECT po.*, sup.name AS supplier, sup.email AS supplier_email, sup.lead_time_days,
           (po.status = 'sent' AND po.expected_by < current_date) AS overdue
    FROM purchase_orders po JOIN suppliers sup ON sup.org_id = po.org_id AND sup.id = po.supplier_id
    WHERE po.po_number = ${poNumber}`;
  // Another company's PO number looks exactly like one that doesn't exist.
  if (!head[0]) throw new FixableInputError(`No purchase order ${poNumber} in your company. Use list_purchase_orders to see the numbers.`);
  return toPo(head[0], await linesOf(sql, head[0].id), s);
}

async function linesOf(sql: Sql, poId: unknown): Promise<Row[]> {
  return sql`
    SELECT li.line_no, p.sku, p.name, p.unit, li.quantity, li.unit_cost
    FROM purchase_order_lines li JOIN products p ON p.org_id = li.org_id AND p.id = li.product_id
    WHERE li.po_id = ${poId} ORDER BY li.line_no`;
}

function toPo(h: Row, lines: Row[], s: CompanySettings): PurchaseOrder & { id: string; workflow_id: string | null } {
  const poLines: PoLine[] = lines.map((l) => ({
    line_no: Number(l.line_no),
    sku: String(l.sku),
    name: String(l.name),
    unit: String(l.unit),
    quantity: Number(l.quantity),
    unit_cost: money(l.unit_cost),
    line_total: money(Number(l.quantity) * Number(l.unit_cost)),
  }));
  return {
    id: String(h.id),
    workflow_id: h.workflow_id === null ? null : String(h.workflow_id),
    po_number: Number(h.po_number),
    status: String(h.status) as PoStatus,
    supplier: String(h.supplier),
    supplier_email: h.supplier_email === null ? null : String(h.supplier_email),
    lead_time_days: Number(h.lead_time_days),
    needs_approval: Boolean(h.needs_approval),
    approval_threshold: money(s.approval_threshold),
    currency: s.currency,
    total: money(poLines.reduce((sum, l) => sum + Number(l.line_total), 0)),
    lines: poLines,
    notes: String(h.notes ?? ""),
    created_at: iso(h.created_at)!,
    created_by: String(h.created_by),
    decided_by: h.decided_by === null ? null : String(h.decided_by),
    decided_at: iso(h.decided_at),
    decision_note: h.decision_note === null ? null : String(h.decision_note),
    sent_at: iso(h.sent_at),
    expected_by: h.expected_by === null ? null : String(iso(h.expected_by)).slice(0, 10),
    received_at: iso(h.received_at),
    reminders_sent: Number(h.reminders_sent ?? 0),
    overdue: Boolean(h.overdue),
  };
}

/** Public shape (no internal ids). */
export function publicPo(po: PurchaseOrder & { id?: string; workflow_id?: string | null }): PurchaseOrder {
  const { id: _id, workflow_id: _w, ...rest } = po;
  return rest;
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------
export type NewPo = { supplier: string; lines: { sku: string; quantity: number }[]; notes?: string };

export async function createPo(data: TenantCtx, userId: string, input: NewPo): Promise<PurchaseOrder & { id: string; workflow_id: string | null }> {
  if (input.lines.length === 0) throw new FixableInputError("A purchase order needs at least one line.");
  const skus = input.lines.map((l) => l.sku);
  if (new Set(skus).size !== skus.length) throw new FixableInputError("Each SKU may appear only once on an order; add the quantities together.");
  return forTenant(data, async (sql) => {
    const settings = await readSettings(sql);
    const supplier = await findSupplier(sql, input.supplier);
    const products = await sql`SELECT id, sku, unit_cost FROM products WHERE active AND sku = ANY(${skus}::text[])`;
    const bySku = new Map(products.map((p) => [String(p.sku), p]));
    const missing = skus.filter((s) => !bySku.has(s));
    if (missing.length) throw new FixableInputError(`Unknown SKU(s) in your company: ${missing.join(", ")}. Use list_stock to see the SKUs.`);
    const total = input.lines.reduce((sum, l) => sum + l.quantity * Number(bySku.get(l.sku)!.unit_cost), 0);
    const needsApproval = total > settings.approval_threshold;

    // The next PO number for THIS company. The advisory lock (released at
    // COMMIT) makes two orders created at the same moment take turns, so
    // they never get the same number.
    await sql`SELECT pg_advisory_xact_lock(hashtext(${`po:${data.orgId}`}))`;
    const next = Number((await sql`SELECT COALESCE(MAX(po_number), 1000) + 1 AS n FROM purchase_orders`)[0].n);
    const head = await sql`
      INSERT INTO purchase_orders (org_id, po_number, supplier_id, status, needs_approval, notes, created_by)
      VALUES (${data.orgId}, ${next}, ${supplier.id}, ${needsApproval ? "pending_approval" : "approved"}, ${needsApproval}, ${input.notes ?? ""}, ${userId})
      RETURNING id`;
    let n = 1;
    for (const line of input.lines) {
      const p = bySku.get(line.sku)!;
      await sql`
        INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost)
        VALUES (${data.orgId}, ${head[0].id}, ${n++}, ${p.id}, ${line.quantity}, ${p.unit_cost})`;
    }
    return loadPo(sql, next, settings);
  });
}

/** Remember which Workflow run follows this order. */
export async function setWorkflowId(data: TenantCtx, poNumber: number, workflowId: string): Promise<void> {
  await forTenant(data, (sql) => sql`UPDATE purchase_orders SET workflow_id = ${workflowId} WHERE po_number = ${poNumber}`);
}

export async function getPo(data: TenantCtx, poNumber: number) {
  return forTenant(data, (sql) => loadPo(sql, poNumber));
}

export type PoSummary = { po_number: number; status: PoStatus; supplier: string; total: string; lines: number; created_at: string; expected_by: string | null; overdue: boolean };

export async function listPos(data: TenantCtx, status: PoStatus | "open" | "all", limit: number): Promise<PoSummary[]> {
  const statuses: string[] = status === "all" ? [...PO_STATUSES] : status === "open" ? OPEN_STATUSES : [status];
  return forTenant(data, async (sql) => {
    const rows = await sql`
      SELECT po.po_number, po.status, sup.name AS supplier, po.created_at, po.expected_by,
             (po.status = 'sent' AND po.expected_by < current_date) AS overdue,
             COALESCE(SUM(li.quantity * li.unit_cost), 0) AS total, count(li.*)::int AS lines
      FROM purchase_orders po
      JOIN suppliers sup ON sup.org_id = po.org_id AND sup.id = po.supplier_id
      LEFT JOIN purchase_order_lines li ON li.org_id = po.org_id AND li.po_id = po.id
      WHERE po.status = ANY(${statuses}::text[])
      GROUP BY po.id, sup.name
      ORDER BY po.po_number DESC LIMIT ${Math.min(Math.max(limit, 1), 50)}`;
    return rows.map((r) => ({
      po_number: Number(r.po_number),
      status: String(r.status) as PoStatus,
      supplier: String(r.supplier),
      total: money(r.total),
      lines: Number(r.lines),
      created_at: iso(r.created_at)!,
      expected_by: r.expected_by === null ? null : String(iso(r.expected_by)).slice(0, 10),
      overdue: Boolean(r.overdue),
    }));
  });
}

// ---------------------------------------------------------------------------
// Status changes. Each one is a guarded UPDATE: it only happens from the
// status we expect, and says clearly why not otherwise.
// ---------------------------------------------------------------------------
function cannot(po: PurchaseOrder, action: string): never {
  throw new FixableInputError(`Purchase order ${po.po_number} is ${po.status.replace("_", " ")}, so it can't be ${action}.`);
}

/** A manager's decision. The CALLER checks the role first (the tool, on this request). */
export async function decidePo(data: TenantCtx, userId: string, poNumber: number, decision: "approve" | "reject", note?: string) {
  return forTenant(data, async (sql) => {
    const po = await loadPo(sql, poNumber);
    if (po.status !== "pending_approval") cannot(po, decision === "approve" ? "approved" : "rejected");
    const next: PoStatus = decision === "approve" ? "approved" : "rejected";
    const done = await sql`
      UPDATE purchase_orders SET status = ${next}, decided_by = ${userId}, decided_at = now(), decision_note = ${note ?? null}
      WHERE po_number = ${poNumber} AND status = 'pending_approval' RETURNING id`;
    if (!done[0]) cannot(po, "decided");
    return loadPo(sql, poNumber);
  });
}

/**
 * Goods arrived: one 'received' stock movement per line and the status
 * 'received', in ONE transaction (both or neither). `quantities` may give a
 * different received quantity per SKU (short delivery); missing SKUs get the
 * ordered quantity. Approved (not yet marked sent) is accepted too: the
 * supplier may deliver before the Workflow records the sending.
 */
export async function receivePo(data: TenantCtx, userId: string, poNumber: number, quantities?: { sku: string; quantity: number }[]) {
  return forTenant(data, async (sql) => {
    const po = await loadPo(sql, poNumber);
    if (po.status !== "sent" && po.status !== "approved") cannot(po, "received");
    const given = new Map((quantities ?? []).map((q) => [q.sku, q.quantity]));
    const unknown = [...given.keys()].filter((sku) => !po.lines.some((l) => l.sku === sku));
    if (unknown.length) throw new FixableInputError(`SKU(s) not on purchase order ${poNumber}: ${unknown.join(", ")}.`);
    const done = await sql`
      UPDATE purchase_orders SET status = 'received', received_at = now(), received_by = ${userId}
      WHERE po_number = ${poNumber} AND status IN ('sent', 'approved') RETURNING id`;
    if (!done[0]) cannot(po, "received");
    const received: { sku: string; quantity: number }[] = [];
    for (const line of po.lines) {
      const qty = given.get(line.sku) ?? line.quantity;
      if (qty <= 0) continue;
      await sql`
        INSERT INTO stock_movements (org_id, product_id, quantity, reason, note, po_id, created_by)
        SELECT ${data.orgId}, id, ${qty}, 'received', ${`PO ${poNumber}`}, ${done[0].id}, ${userId} FROM products WHERE sku = ${line.sku}`;
      received.push({ sku: line.sku, quantity: qty });
    }
    return { po: await loadPo(sql, poNumber), received };
  });
}

export async function cancelPo(data: TenantCtx, userId: string, poNumber: number) {
  return forTenant(data, async (sql) => {
    const po = await loadPo(sql, poNumber);
    if (!OPEN_STATUSES.includes(po.status)) cannot(po, "cancelled");
    const done = await sql`
      UPDATE purchase_orders SET status = 'cancelled', decided_by = COALESCE(decided_by, ${userId}), decided_at = COALESCE(decided_at, now()),
             decision_note = COALESCE(decision_note, 'Cancelled')
      WHERE po_number = ${poNumber} AND status IN ('pending_approval', 'approved', 'sent') RETURNING id`;
    if (!done[0]) cannot(po, "cancelled");
    return loadPo(sql, poNumber);
  });
}

/** Used by the cancel tool BEFORE asking for confirmation: does it exist, may it be cancelled? */
export async function checkCancellable(data: TenantCtx, poNumber: number) {
  const po = await getPo(data, poNumber);
  if (!OPEN_STATUSES.includes(po.status)) cannot(po, "cancelled");
  return po;
}
