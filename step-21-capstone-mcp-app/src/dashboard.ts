// The KPI DASHBOARD's numbers: one read-only snapshot of the company's
// stockroom, computed in Neon under row-level security (one transaction).
//
//   stock value, SKUs, low and out-of-stock counts       (products + stock_levels)
//   open purchase orders, their value, waiting approval  (purchase_orders)
//   overdue deliveries                                   (sent, expected_by passed)
//   goods in and out over the last N days, by day        (stock_movements)
//   the most urgent items and the latest orders
import { forTenant, type TenantCtx } from "./db";
import { readSettings } from "./inventory";

export type Dashboard = {
  currency: string;
  days: number;
  kpis: {
    stock_value: string;
    skus: number;
    low_stock: number;
    out_of_stock: number;
    open_pos: number;
    open_po_value: string;
    awaiting_approval: number;
    overdue_deliveries: number;
    units_in: number;
    units_out: number;
  };
  daily: { day: string; units_in: number; units_out: number }[];
  urgent: { sku: string; name: string; on_hand: number; reorder_point: number; on_order: number; status: "out" | "low" }[];
  recent_pos: { po_number: number; supplier: string; status: string; total: string; overdue: boolean }[];
};

const money = (v: unknown) => Number(v ?? 0).toFixed(2);

export async function inventoryDashboard(data: TenantCtx, days: number): Promise<Dashboard> {
  const d = Math.min(Math.max(Math.trunc(days), 1), 90);
  return forTenant(data, async (sql) => {
    const settings = await readSettings(sql);
    const stock = (await sql`
      SELECT COALESCE(SUM(GREATEST(l.on_hand, 0) * p.unit_cost), 0) AS value, count(*)::int AS skus,
             count(*) FILTER (WHERE l.on_hand <= p.reorder_point AND l.on_hand > 0)::int AS low,
             count(*) FILTER (WHERE l.on_hand <= 0)::int AS out
      FROM products p JOIN stock_levels l ON l.org_id = p.org_id AND l.product_id = p.id WHERE p.active`)[0];
    const pos = (await sql`
      SELECT count(*) FILTER (WHERE status IN ('pending_approval', 'approved', 'sent'))::int AS open,
             count(*) FILTER (WHERE status = 'pending_approval')::int AS waiting,
             count(*) FILTER (WHERE status = 'sent' AND expected_by < current_date)::int AS overdue,
             COALESCE((SELECT SUM(li.quantity * li.unit_cost) FROM purchase_order_lines li JOIN purchase_orders o ON o.org_id = li.org_id AND o.id = li.po_id
                       WHERE o.status IN ('pending_approval', 'approved', 'sent')), 0) AS open_value
      FROM purchase_orders`)[0];
    const daily = await sql`
      SELECT to_char(g.day, 'YYYY-MM-DD') AS day,
             COALESCE(SUM(m.quantity) FILTER (WHERE m.quantity > 0 AND m.reason <> 'opening'), 0)::int AS units_in,
             COALESCE(-SUM(m.quantity) FILTER (WHERE m.quantity < 0), 0)::int AS units_out
      FROM generate_series(current_date - ${d - 1}::int, current_date, interval '1 day') AS g(day)
      LEFT JOIN stock_movements m ON m.created_at >= g.day AND m.created_at < g.day + interval '1 day'
      GROUP BY g.day ORDER BY g.day`;
    const urgent = await sql`
      SELECT p.sku, p.name, l.on_hand, p.reorder_point,
             COALESCE((SELECT SUM(li.quantity) FROM purchase_order_lines li JOIN purchase_orders po ON po.org_id = li.org_id AND po.id = li.po_id
                       WHERE li.product_id = p.id AND po.status IN ('pending_approval', 'approved', 'sent')), 0)::int AS on_order
      FROM products p JOIN stock_levels l ON l.org_id = p.org_id AND l.product_id = p.id
      WHERE p.active AND l.on_hand <= p.reorder_point
      ORDER BY (l.on_hand::numeric / GREATEST(p.reorder_point, 1)), p.sku LIMIT 8`;
    const recent = await sql`
      SELECT po.po_number, s.name AS supplier, po.status, (po.status = 'sent' AND po.expected_by < current_date) AS overdue,
             COALESCE(SUM(li.quantity * li.unit_cost), 0) AS total
      FROM purchase_orders po JOIN suppliers s ON s.org_id = po.org_id AND s.id = po.supplier_id
      LEFT JOIN purchase_order_lines li ON li.org_id = po.org_id AND li.po_id = po.id
      GROUP BY po.id, s.name ORDER BY po.po_number DESC LIMIT 6`;
    const dailyRows = daily.map((r) => ({ day: String(r.day), units_in: Number(r.units_in), units_out: Number(r.units_out) }));
    return {
      currency: settings.currency,
      days: d,
      kpis: {
        stock_value: money(stock.value),
        skus: Number(stock.skus),
        low_stock: Number(stock.low),
        out_of_stock: Number(stock.out),
        open_pos: Number(pos.open),
        open_po_value: money(pos.open_value),
        awaiting_approval: Number(pos.waiting),
        overdue_deliveries: Number(pos.overdue),
        units_in: dailyRows.reduce((s, r) => s + r.units_in, 0),
        units_out: dailyRows.reduce((s, r) => s + r.units_out, 0),
      },
      daily: dailyRows,
      urgent: urgent.map((r) => ({
        sku: String(r.sku),
        name: String(r.name),
        on_hand: Number(r.on_hand),
        reorder_point: Number(r.reorder_point),
        on_order: Number(r.on_order),
        status: Number(r.on_hand) <= 0 ? ("out" as const) : ("low" as const),
      })),
      recent_pos: recent.map((r) => ({ po_number: Number(r.po_number), supplier: String(r.supplier), status: String(r.status), total: money(r.total), overdue: Boolean(r.overdue) })),
    };
  });
}
