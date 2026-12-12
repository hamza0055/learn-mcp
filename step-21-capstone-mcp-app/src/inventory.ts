// INVENTORY: products, stock on hand, stock movements, suppliers and the
// company's settings. The data functions here take a TenantCtx (from the
// tenant router) and run every query inside forTenant(), so row-level
// security limits them to the caller's company. They never take a company
// id as input. The Node.js tests (test/tenancy/) call the same functions
// against the dev branch, so what is tested is exactly what the tools run.
//
// Stock on hand is never stored: it is the sum of the company's movements
// (the stock_levels view). A change to stock is a NEW movement row, written
// in a transaction that first locks the product row (SELECT ... FOR UPDATE),
// so two clerks recording at the same moment are applied one after the
// other and stock can never be driven below zero.
import { z } from "zod";
import { forTenant, type Row, type Sql, type TenantCtx } from "./db";
import { FixableInputError } from "./tool-results";

// ---------------------------------------------------------------------------
// Shared input shapes (also used by the tools' Zod schemas)
// ---------------------------------------------------------------------------
export const skuSchema = z
  .string()
  .trim()
  .toUpperCase()
  // Same rule as the database's CHECK (migration 003): letters, digits, "-", "." and "/".
  .regex(/^[A-Z0-9][A-Z0-9./-]{1,39}$/, "A SKU is 2 to 40 letters, digits, dashes, dots or slashes, like PNT-WHT-4L or CBL-2.5MM.")
  .describe("The product's SKU code, e.g. PNT-WHT-4L. Use list_stock to find it.");

export const MOVEMENT_REASONS = ["received", "sold", "returned", "damaged", "adjustment", "count"] as const;
export type MovementReason = (typeof MOVEMENT_REASONS)[number];

export type StockStatus = "out" | "low" | "ok";

/** Turn user text into a safe "contains" pattern for ILIKE (% and _ are wildcards there). */
export function contains(text: string | undefined | null): string | null {
  if (!text) return null;
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

const money = (v: unknown) => Number(v ?? 0).toFixed(2);

function statusOf(onHand: number, reorderPoint: number): StockStatus {
  if (onHand <= 0) return "out";
  return onHand <= reorderPoint ? "low" : "ok";
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
export type CompanySettings = { currency: string; approval_threshold: number };
export const DEFAULT_SETTINGS: CompanySettings = { currency: "PKR", approval_threshold: 50000 };

export async function readSettings(sql: Sql): Promise<CompanySettings> {
  const rows = await sql`SELECT currency, approval_threshold FROM company_settings`;
  return rows[0] ? { currency: String(rows[0].currency), approval_threshold: Number(rows[0].approval_threshold) } : { ...DEFAULT_SETTINGS };
}

export async function getSettings(data: TenantCtx): Promise<CompanySettings> {
  return forTenant(data, readSettings);
}

export async function updateSettings(data: TenantCtx, userId: string, changes: Partial<CompanySettings>): Promise<CompanySettings> {
  return forTenant(data, async (sql) => {
    const next = { ...(await readSettings(sql)), ...changes };
    await sql`
      INSERT INTO company_settings (org_id, currency, approval_threshold, updated_by, updated_at)
      VALUES (${data.orgId}, ${next.currency}, ${next.approval_threshold}, ${userId}, now())
      ON CONFLICT (org_id) DO UPDATE SET currency = EXCLUDED.currency, approval_threshold = EXCLUDED.approval_threshold,
        updated_by = EXCLUDED.updated_by, updated_at = now()`;
    return next;
  });
}

// ---------------------------------------------------------------------------
// Stock list (the STOCK TABLE widget)
// ---------------------------------------------------------------------------
export type StockRow = {
  sku: string;
  name: string;
  unit: string;
  on_hand: number;
  reorder_point: number;
  reorder_qty: number;
  unit_cost: string;
  stock_value: string;
  supplier: string | null;
  on_order: number;
  status: StockStatus;
};

export type StockFilter = {
  search?: string;
  status?: "all" | "low" | "out";
  supplier?: string;
  limit?: number;
  offset?: number;
};

export async function listStock(data: TenantCtx, f: StockFilter): Promise<{ rows: StockRow[]; total: number; next_offset: number | null; currency: string }> {
  const limit = Math.min(Math.max(f.limit ?? 25, 1), 50);
  const offset = Math.max(f.offset ?? 0, 0);
  const search = contains(f.search);
  const supplier = contains(f.supplier);
  const status = f.status ?? "all";
  return forTenant(data, async (sql) => {
    const settings = await readSettings(sql);
    // One query: products + derived stock + quantity already on open orders.
    const rows = await sql`
      WITH s AS (
        SELECT p.sku, p.name, p.unit, l.on_hand, p.reorder_point, p.reorder_qty, p.unit_cost, sup.name AS supplier,
               COALESCE((SELECT SUM(li.quantity) FROM purchase_order_lines li JOIN purchase_orders po ON po.org_id = li.org_id AND po.id = li.po_id
                         WHERE li.product_id = p.id AND po.status IN ('pending_approval', 'approved', 'sent')), 0)::int AS on_order
        FROM products p
        JOIN stock_levels l ON l.org_id = p.org_id AND l.product_id = p.id
        LEFT JOIN suppliers sup ON sup.org_id = p.org_id AND sup.id = p.preferred_supplier_id
        WHERE p.active
          AND (${search}::text IS NULL OR p.name ILIKE ${search} OR p.sku ILIKE ${search})
          AND (${supplier}::text IS NULL OR sup.name ILIKE ${supplier})
      )
      SELECT *, count(*) OVER () AS total FROM s
      WHERE ${status} = 'all' OR (${status} = 'out' AND on_hand <= 0) OR (${status} = 'low' AND on_hand <= reorder_point)
      ORDER BY (on_hand <= reorder_point) DESC, sku
      LIMIT ${limit} OFFSET ${offset}`;
    const total = rows.length ? Number(rows[0].total) : 0;
    return {
      rows: rows.map(toStockRow),
      total,
      next_offset: offset + rows.length < total ? offset + rows.length : null,
      currency: settings.currency,
    };
  });
}

function toStockRow(r: Row): StockRow {
  const onHand = Number(r.on_hand);
  const point = Number(r.reorder_point);
  return {
    sku: String(r.sku),
    name: String(r.name),
    unit: String(r.unit),
    on_hand: onHand,
    reorder_point: point,
    reorder_qty: Number(r.reorder_qty),
    unit_cost: money(r.unit_cost),
    stock_value: money(Math.max(onHand, 0) * Number(r.unit_cost)),
    supplier: r.supplier === null || r.supplier === undefined ? null : String(r.supplier),
    on_order: Number(r.on_order ?? 0),
    status: statusOf(onHand, point),
  };
}

// ---------------------------------------------------------------------------
// One product, with its recent movements
// ---------------------------------------------------------------------------
export type Movement = { at: string; quantity: number; reason: string; note: string; po_number: number | null };

export async function getProduct(data: TenantCtx, sku: string): Promise<{ product: StockRow; movements: Movement[] }> {
  return forTenant(data, async (sql) => {
    const rows = await sql`
      SELECT p.id, p.sku, p.name, p.unit, l.on_hand, p.reorder_point, p.reorder_qty, p.unit_cost, sup.name AS supplier,
             COALESCE((SELECT SUM(li.quantity) FROM purchase_order_lines li JOIN purchase_orders po ON po.org_id = li.org_id AND po.id = li.po_id
                       WHERE li.product_id = p.id AND po.status IN ('pending_approval', 'approved', 'sent')), 0)::int AS on_order
      FROM products p
      JOIN stock_levels l ON l.org_id = p.org_id AND l.product_id = p.id
      LEFT JOIN suppliers sup ON sup.org_id = p.org_id AND sup.id = p.preferred_supplier_id
      WHERE p.sku = ${sku}`;
    // Another company's SKU looks exactly like a SKU that doesn't exist.
    if (!rows[0]) throw new FixableInputError(`No product with SKU ${sku} in your company. Use list_stock to see the SKUs.`);
    const moves = await sql`
      SELECT m.created_at, m.quantity, m.reason, m.note, po.po_number
      FROM stock_movements m LEFT JOIN purchase_orders po ON po.org_id = m.org_id AND po.id = m.po_id
      WHERE m.product_id = ${rows[0].id}
      ORDER BY m.created_at DESC, m.id DESC LIMIT 10`;
    return {
      product: toStockRow(rows[0]),
      movements: moves.map((m) => ({
        at: new Date(String(m.created_at)).toISOString(),
        quantity: Number(m.quantity),
        reason: String(m.reason),
        note: String(m.note ?? ""),
        po_number: m.po_number === null ? null : Number(m.po_number),
      })),
    };
  });
}

// ---------------------------------------------------------------------------
// Recording a stock movement (sold, damaged, a count ...)
// ---------------------------------------------------------------------------
export type MovementInput = { sku: string; quantity: number; reason: MovementReason; note?: string };

export async function recordMovement(
  data: TenantCtx,
  userId: string,
  input: MovementInput,
): Promise<{ sku: string; name: string; change: number; on_hand_before: number; on_hand: number; reason: MovementReason; status: StockStatus }> {
  return forTenant(data, async (sql) => {
    // FOR UPDATE: a second movement for the same product waits here until
    // this transaction commits, so the "before" figure below is always true.
    const product = await sql`SELECT id, name, reorder_point FROM products WHERE sku = ${input.sku} AND active FOR UPDATE`;
    if (!product[0]) throw new FixableInputError(`No product with SKU ${input.sku} in your company. Use list_stock to see the SKUs.`);
    const id = product[0].id;
    const before = Number((await sql`SELECT on_hand FROM stock_levels WHERE product_id = ${id}`)[0]?.on_hand ?? 0);

    // The sign comes from the reason, so "sold 5" can't add stock by mistake.
    let change: number;
    if (input.reason === "count") {
      // A stock count gives the TRUE total; the movement is the difference.
      if (input.quantity < 0) throw new FixableInputError("A count is the number of items on the shelf, so it can't be negative.");
      change = input.quantity - before;
      if (change === 0) {
        return { sku: input.sku, name: String(product[0].name), change: 0, on_hand_before: before, on_hand: before, reason: input.reason, status: statusOf(before, Number(product[0].reorder_point)) };
      }
    } else {
      const size = Math.abs(input.quantity);
      if (size === 0) throw new FixableInputError("The quantity must not be zero.");
      if (input.reason === "received" || input.reason === "returned") change = size;
      else if (input.reason === "sold" || input.reason === "damaged") change = -size;
      else change = input.quantity; // adjustment: the sign the user gave
      if (change === 0) throw new FixableInputError("The quantity must not be zero.");
    }
    const after = before + change;
    if (after < 0) {
      throw new FixableInputError(`Only ${before} ${input.sku} in stock, so ${Math.abs(change)} can't go out. Nothing was recorded. Check the quantity, or record a count first.`);
    }
    await sql`
      INSERT INTO stock_movements (org_id, product_id, quantity, reason, note, created_by)
      VALUES (${data.orgId}, ${id}, ${change}, ${input.reason}, ${input.note ?? ""}, ${userId})`;
    return { sku: input.sku, name: String(product[0].name), change, on_hand_before: before, on_hand: after, reason: input.reason, status: statusOf(after, Number(product[0].reorder_point)) };
  });
}

// ---------------------------------------------------------------------------
// Suppliers
// ---------------------------------------------------------------------------
export type SupplierRow = { id: number; name: string; email: string | null; phone: string | null; lead_time_days: number; products: number; terms: string };

export async function listSuppliers(data: TenantCtx, search?: string): Promise<SupplierRow[]> {
  const pattern = contains(search);
  return forTenant(data, async (sql) => {
    const rows = await sql`
      SELECT s.id, s.name, s.email, s.phone, s.lead_time_days, s.terms,
             (SELECT count(*) FROM products p WHERE p.preferred_supplier_id = s.id AND p.active)::int AS products
      FROM suppliers s
      WHERE ${pattern}::text IS NULL OR s.name ILIKE ${pattern}
      ORDER BY s.name LIMIT 50`;
    return rows.map((r) => ({
      id: Number(r.id),
      name: String(r.name),
      email: r.email === null ? null : String(r.email),
      phone: r.phone === null ? null : String(r.phone),
      lead_time_days: Number(r.lead_time_days),
      products: Number(r.products),
      terms: String(r.terms ?? ""),
    }));
  });
}

/** One supplier by its exact name (case-insensitive), inside an open transaction. */
export async function findSupplier(sql: Sql, name: string): Promise<Row> {
  const rows = await sql`SELECT id, name, lead_time_days, terms FROM suppliers WHERE lower(name) = lower(${name.trim()})`;
  if (!rows[0]) throw new FixableInputError(`No supplier called "${name}" in your company. Use list_suppliers to see their names.`);
  return rows[0];
}

export async function addSupplier(
  data: TenantCtx,
  input: { name: string; email?: string; phone?: string; lead_time_days: number; terms?: string },
): Promise<SupplierRow> {
  return forTenant(data, async (sql) => {
    const clash = await sql`SELECT 1 FROM suppliers WHERE lower(name) = lower(${input.name})`;
    if (clash[0]) throw new FixableInputError(`A supplier called "${input.name}" already exists.`);
    const rows = await sql`
      INSERT INTO suppliers (org_id, name, email, phone, lead_time_days, terms)
      VALUES (${data.orgId}, ${input.name}, ${input.email ?? null}, ${input.phone ?? null}, ${input.lead_time_days}, ${input.terms ?? ""})
      RETURNING id`;
    return { id: Number(rows[0].id), name: input.name, email: input.email ?? null, phone: input.phone ?? null, lead_time_days: input.lead_time_days, products: 0, terms: input.terms ?? "" };
  });
}

export async function addProduct(
  data: TenantCtx,
  userId: string,
  input: { sku: string; name: string; unit: string; unit_cost: number; reorder_point: number; reorder_qty: number; supplier?: string; opening_stock: number },
): Promise<StockRow> {
  return forTenant(data, async (sql) => {
    const clash = await sql`SELECT 1 FROM products WHERE sku = ${input.sku}`;
    if (clash[0]) throw new FixableInputError(`SKU ${input.sku} is already used in your company.`);
    const supplierId = input.supplier ? (await findSupplier(sql, input.supplier)).id : null;
    const rows = await sql`
      INSERT INTO products (org_id, sku, name, unit, unit_cost, reorder_point, reorder_qty, preferred_supplier_id)
      VALUES (${data.orgId}, ${input.sku}, ${input.name}, ${input.unit}, ${input.unit_cost}, ${input.reorder_point}, ${input.reorder_qty}, ${supplierId})
      RETURNING id`;
    if (input.opening_stock > 0) {
      await sql`INSERT INTO stock_movements (org_id, product_id, quantity, reason, note, created_by)
                VALUES (${data.orgId}, ${rows[0].id}, ${input.opening_stock}, 'opening', 'Opening stock', ${userId})`;
    }
    return toStockRow({
      sku: input.sku,
      name: input.name,
      unit: input.unit,
      on_hand: input.opening_stock,
      reorder_point: input.reorder_point,
      reorder_qty: input.reorder_qty,
      unit_cost: input.unit_cost,
      supplier: input.supplier ?? null,
      on_order: 0,
    });
  });
}

// ---------------------------------------------------------------------------
// Reorder suggestions (the REORDER FORM widget)
// ---------------------------------------------------------------------------
export type ReorderLine = { sku: string; name: string; unit: string; on_hand: number; reorder_point: number; on_order: number; suggested_qty: number; unit_cost: string };
export type ReorderGroup = { supplier: string; lead_time_days: number; lines: ReorderLine[] };

/**
 * Products at or below their reorder point, minus what is already on an
 * open order, grouped by their preferred supplier. Suggested quantity: the
 * product's reorder_qty, plus whatever brings it back up to the reorder point.
 */
export async function reorderSuggestions(data: TenantCtx): Promise<{ groups: ReorderGroup[]; suppliers: { name: string; lead_time_days: number }[]; products: { sku: string; name: string; unit_cost: string; supplier: string | null }[]; settings: CompanySettings }> {
  return forTenant(data, async (sql) => {
    const settings = await readSettings(sql);
    const rows = await sql`
      SELECT p.sku, p.name, p.unit, l.on_hand, p.reorder_point, p.reorder_qty, p.unit_cost, sup.name AS supplier, sup.lead_time_days,
             COALESCE((SELECT SUM(li.quantity) FROM purchase_order_lines li JOIN purchase_orders po ON po.org_id = li.org_id AND po.id = li.po_id
                       WHERE li.product_id = p.id AND po.status IN ('pending_approval', 'approved', 'sent')), 0)::int AS on_order
      FROM products p
      JOIN stock_levels l ON l.org_id = p.org_id AND l.product_id = p.id
      LEFT JOIN suppliers sup ON sup.org_id = p.org_id AND sup.id = p.preferred_supplier_id
      WHERE p.active AND l.on_hand <= p.reorder_point
      ORDER BY sup.name NULLS LAST, p.sku`;
    const groups = new Map<string, ReorderGroup>();
    for (const r of rows) {
      const onHand = Number(r.on_hand);
      const onOrder = Number(r.on_order);
      // Already covered by an open order: no suggestion.
      if (onHand + onOrder > Number(r.reorder_point)) continue;
      const name = r.supplier === null ? "(no preferred supplier)" : String(r.supplier);
      const g = groups.get(name) ?? { supplier: name, lead_time_days: Number(r.lead_time_days ?? 0), lines: [] };
      g.lines.push({
        sku: String(r.sku),
        name: String(r.name),
        unit: String(r.unit),
        on_hand: onHand,
        reorder_point: Number(r.reorder_point),
        on_order: onOrder,
        suggested_qty: Number(r.reorder_qty) + Math.max(0, Number(r.reorder_point) - onHand - onOrder),
        unit_cost: money(r.unit_cost),
      });
      groups.set(name, g);
    }
    const suppliers = await sql`SELECT name, lead_time_days FROM suppliers ORDER BY name`;
    const products = await sql`
      SELECT p.sku, p.name, p.unit_cost, s.name AS supplier FROM products p
      LEFT JOIN suppliers s ON s.org_id = p.org_id AND s.id = p.preferred_supplier_id
      WHERE p.active ORDER BY p.sku LIMIT 200`;
    return {
      groups: [...groups.values()],
      suppliers: suppliers.map((s) => ({ name: String(s.name), lead_time_days: Number(s.lead_time_days) })),
      products: products.map((p) => ({ sku: String(p.sku), name: String(p.name), unit_cost: money(p.unit_cost), supplier: p.supplier === null ? null : String(p.supplier) })),
      settings,
    };
  });
}
