// Order tools: page through orders, read one order, totals, and create an order.
//
//   list_orders        read only, filters + cursor pagination
//   get_order          read only, one order with its lines
//   get_sales_summary  read only, totals by month, product or customer
//   create_order       WRITES: one order and its lines, in one transaction
//
// Every query runs inside forTenant() (src/db.ts): row-level security limits
// it to the caller's company, and the org_id filters are a second guard.
// No tool takes a company id; it always comes from the verified token.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, type Row, type Sql, type TenantCtx } from "./db";
import { asTable, dbError, FixableInputError, READ_ONLY, untrusted, type ToolResult } from "./tool-results";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { WIDGET } from "./widget-uris";
import { publishEvents, recordOrderCreated, type EventQueue } from "./events";

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Dates look like 2025-03-31 (YYYY-MM-DD).")
  .refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)), "That is not a real calendar date.");

/** Turn user text into a safe "contains" pattern for ILIKE (% and _ are wildcards there). */
function contains(text: string | undefined): string | null {
  if (!text) return null;
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

// A cursor is an opaque bookmark: the date and id of the last order on the
// previous page, base64url-encoded. "Keyset" paging (WHERE (date, id) < last)
// stays fast and never skips or repeats an order, unlike OFFSET.
const cursorShape = z.object({ d: isoDate, id: z.string().min(1).max(40) });
type Cursor = z.infer<typeof cursorShape>;

function encodeCursor(c: Cursor): string {
  return btoa(JSON.stringify(c)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeCursor(text: string): Cursor {
  try {
    const json = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
    return cursorShape.parse(JSON.parse(json));
  } catch {
    throw new FixableInputError(
      "That cursor is not valid. Use the exact next_cursor value from the previous list_orders result, or leave cursor out to start from the newest orders.",
    );
  }
}

// ---------------------------------------------------------------------------
// list_orders
// ---------------------------------------------------------------------------

export const listOrdersInput = z
  .object({
    from_date: isoDate.optional().describe("Only orders on or after this date (YYYY-MM-DD)."),
    to_date: isoDate.optional().describe("Only orders on or before this date (YYYY-MM-DD)."),
    customer: z.string().trim().min(1).max(100).optional().describe("Only orders from customers whose name contains this text."),
    product: z.string().trim().min(1).max(100).optional().describe("Only orders that include a product whose name contains this text."),
    limit: z.number().int().min(1, "limit must be at least 1.").max(25, "limit can be at most 25.").default(10).describe("Orders per page, 1 to 25. Defaults to 10."),
    cursor: z.string().max(200).optional().describe("next_cursor from the previous page. Leave out for the first page."),
  })
  .refine((a) => !a.from_date || !a.to_date || a.from_date <= a.to_date, { message: "from_date must be on or before to_date." });
export type ListOrdersArgs = z.infer<typeof listOrdersInput>;

export async function listOrders(ctx: TenantCtx, args: ListOrdersArgs): Promise<ToolResult> {
  try {
    const after = args.cursor ? decodeCursor(args.cursor) : null;
    const rows = await forTenant(
      ctx,
      (sql) => sql`
        SELECT o.order_id, o.order_date::text AS order_date, cu.name AS customer, cu.city,
               count(i.line_no)::int AS lines, coalesce(sum(i.quantity), 0)::int AS units,
               coalesce(sum(i.quantity * i.unit_price), 0)::text AS total
        FROM orders o
        JOIN customers cu        ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
        LEFT JOIN order_items i  ON i.org_id = o.org_id AND i.order_id = o.order_id
        WHERE o.org_id = ${ctx.orgId}
          AND (${args.from_date ?? null}::date IS NULL OR o.order_date >= ${args.from_date ?? null}::date)
          AND (${args.to_date ?? null}::date   IS NULL OR o.order_date <= ${args.to_date ?? null}::date)
          AND (${contains(args.customer)}::text IS NULL OR cu.name ILIKE ${contains(args.customer)})
          AND (${contains(args.product)}::text IS NULL OR EXISTS (
                SELECT 1 FROM order_items i2
                JOIN products p ON p.org_id = i2.org_id AND p.product_id = i2.product_id
                WHERE i2.org_id = o.org_id AND i2.order_id = o.order_id AND p.name ILIKE ${contains(args.product)}))
          AND (${after?.d ?? null}::date IS NULL OR (o.order_date, o.order_id) < (${after?.d ?? null}::date, ${after?.id ?? null}::text))
        GROUP BY o.order_id, o.order_date, cu.name, cu.city
        ORDER BY o.order_date DESC, o.order_id DESC
        LIMIT ${args.limit + 1}`, // one extra row tells us whether another page exists
    );
    const page = rows.slice(0, args.limit);
    const last = page.at(-1);
    const next_cursor = rows.length > args.limit && last ? encodeCursor({ d: String(last.order_date), id: String(last.order_id) }) : null;
    const text =
      page.length === 0
        ? "No orders match these filters."
        : `${page.length} order(s), newest first (amounts in Rs):\n${asTable(page)}\n` +
          (next_cursor ? `More orders exist: call list_orders again with cursor "${next_cursor}" and the same filters.` : "This is the last page.");
    // filters: the widget's "Load more" button asks for the next page with
    // the SAME filters (a cursor only makes sense with them).
    const filters = { from_date: args.from_date, to_date: args.to_date, customer: args.customer, product: args.product, limit: args.limit };
    return { content: [{ type: "text", text }], structuredContent: { orders: page, next_cursor, filters } };
  } catch (error) {
    return dbError("listing orders", error);
  }
}

// ---------------------------------------------------------------------------
// get_order
// ---------------------------------------------------------------------------

export const getOrderInput = z.object({
  order_id: z.string().trim().min(1).max(40).describe("The order id, like SO-1001 (from list_orders)."),
});

export async function getOrder(ctx: TenantCtx, args: z.infer<typeof getOrderInput>): Promise<ToolResult> {
  try {
    const found = await forTenant(ctx, async (sql) => {
      const head = await sql`
        SELECT o.order_id, o.order_date::text AS order_date, cu.name AS customer, cu.city
        FROM orders o JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
        WHERE o.org_id = ${ctx.orgId} AND o.order_id = ${args.order_id}`;
      if (head.length === 0) return null;
      const lines = await sql`
        SELECT i.line_no, p.name AS product, i.quantity, i.unit_price::text AS unit_price,
               (i.quantity * i.unit_price)::text AS line_total
        FROM order_items i JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
        WHERE i.org_id = ${ctx.orgId} AND i.order_id = ${args.order_id}
        ORDER BY i.line_no`;
      const h = head[0];
      return { order_id: String(h.order_id), order_date: String(h.order_date), customer: String(h.customer), city: String(h.city), lines };
    });
    // The SAME answer whether the order does not exist or belongs to another
    // company: the caller must not learn that someone else has SO-1234.
    if (!found) return notFound("order", args.order_id);
    const total = found.lines.reduce((s, l) => s + Number(l.line_total), 0).toFixed(2);
    const text = `Order ${found.order_id} on ${found.order_date}, total Rs ${total}:\n${untrusted(`Customer: ${found.customer} (${found.city})`)}\n${asTable(found.lines)}`;
    return { content: [{ type: "text", text }], structuredContent: { order: { ...found, total } } };
  } catch (error) {
    return dbError("reading the order", error);
  }
}

/** One wording for every "not found", so missing and someone else's look identical. */
export function notFound(what: string, id: string): ToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: `No ${what} "${id}" was found in your company. Check the id with list_orders and try again.` }],
  };
}

// ---------------------------------------------------------------------------
// get_sales_summary
// ---------------------------------------------------------------------------

export const salesSummaryInput = z
  .object({
    group_by: z.enum(["month", "product", "customer"], { error: "group_by must be month, product or customer." }).describe("How to group the totals."),
    from_date: isoDate.optional().describe("Only sales on or after this date (YYYY-MM-DD)."),
    to_date: isoDate.optional().describe("Only sales on or before this date (YYYY-MM-DD)."),
    limit: z.number().int().min(1).max(24, "limit can be at most 24.").default(12).describe("How many groups to return (largest revenue first; months come in date order). Defaults to 12."),
  })
  .refine((a) => !a.from_date || !a.to_date || a.from_date <= a.to_date, { message: "from_date must be on or before to_date." });
export type SalesSummaryArgs = z.infer<typeof salesSummaryInput>;

export async function getSalesSummary(ctx: TenantCtx, args: SalesSummaryArgs): Promise<ToolResult> {
  try {
    const from = args.from_date ?? null;
    const to = args.to_date ?? null;
    const { groups, totals } = await forTenant(ctx, async (sql) => {
      // One query: the group label depends on group_by. Months are listed in
      // date order (like answer_business_question's monthly_revenue), the
      // others biggest first.
      const groups = await sql`
        SELECT CASE ${args.group_by}::text
                 WHEN 'month'    THEN to_char(o.order_date, 'YYYY-MM')
                 WHEN 'product'  THEN p.name
                 ELSE cu.name END AS label,
               count(DISTINCT o.order_id)::int AS orders,
               sum(i.quantity)::int AS units,
               sum(i.quantity * i.unit_price)::text AS revenue
        FROM orders o
        JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
        JOIN products p    ON p.org_id = i.org_id AND p.product_id = i.product_id
        JOIN customers cu  ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
        WHERE o.org_id = ${ctx.orgId}
          AND (${from}::date IS NULL OR o.order_date >= ${from}::date)
          AND (${to}::date   IS NULL OR o.order_date <= ${to}::date)
        GROUP BY 1
        ORDER BY CASE WHEN ${args.group_by}::text = 'month' THEN min(to_char(o.order_date, 'YYYY-MM')) END,
                 sum(i.quantity * i.unit_price) DESC
        LIMIT ${args.group_by === "month" ? 1000 : args.limit}`;
      const totals = await sql`
        SELECT count(DISTINCT o.order_id)::int AS orders,
               coalesce(sum(i.quantity), 0)::int AS units,
               coalesce(sum(i.quantity * i.unit_price), 0)::text AS revenue
        FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
        WHERE o.org_id = ${ctx.orgId}
          AND (${from}::date IS NULL OR o.order_date >= ${from}::date)
          AND (${to}::date   IS NULL OR o.order_date <= ${to}::date)`;
      return { groups, totals: totals[0] };
    });
    // Months: keep the LAST n months of the range; others are already top n.
    const shown: Row[] = args.group_by === "month" ? groups.slice(-args.limit) : groups;
    const range = `${from ?? "the first order"} to ${to ?? "the last order"}`;
    const text =
      `Sales by ${args.group_by}, ${range} (amounts in Rs). ` +
      `Total: ${totals.orders} orders, ${totals.units} units, Rs ${totals.revenue}.\n${asTable(shown)}` +
      (shown.length < groups.length ? `\n(Showing ${shown.length} of ${groups.length} groups.)` : "");
    return { content: [{ type: "text", text }], structuredContent: { group_by: args.group_by, from_date: from, to_date: to, totals, groups: shown } };
  } catch (error) {
    return dbError("summarizing sales", error);
  }
}

// ---------------------------------------------------------------------------
// create_order
// ---------------------------------------------------------------------------

export const createOrderInput = z.object({
  customer: z.string().trim().min(1).max(120).describe("The customer's exact name or email, as list_orders or answer_business_question shows it."),
  items: z
    .array(
      z.object({
        product: z.string().trim().min(1).max(120).describe("The product's exact name."),
        quantity: z.number().int().min(1, "quantity must be at least 1.").max(1000, "quantity can be at most 1000.").describe("Units, 1 to 1000."),
      }),
    )
    .min(1, "An order needs at least one item.")
    .max(20, "An order can have at most 20 items.")
    .refine((items) => new Set(items.map((i) => i.product.toLowerCase())).size === items.length, {
      message: "Each product may appear only once; add its quantities together instead.",
    })
    .describe("The products and quantities. The price is NOT an input: today's product price is copied in."),
  order_date: isoDate
    .optional()
    .refine((d) => !d || d <= new Date().toISOString().slice(0, 10), "order_date can't be in the future.")
    .describe("The order date (YYYY-MM-DD). Defaults to today."),
});
export type CreateOrderArgs = z.infer<typeof createOrderInput>;

/**
 * Step 11: `fromDraft` is set only by submit_draft. The draft's id is saved
 * with the order (orders.source_draft_id, migration 011), so if the same
 * draft is submitted again (a retry after a network error), the order that
 * already exists is returned and NO second order is made.
 */
export async function createOrder(ctx: TenantCtx, args: CreateOrderArgs, fromDraft?: { draftId: string }, events?: EventQueue): Promise<ToolResult> {
  const orderDate = args.order_date ?? new Date().toISOString().slice(0, 10);
  // Step 15: ids of the events this order causes, written in the SAME
  // transaction as the order (the outbox), published only after COMMIT.
  let eventIds: string[] = [];
  try {
    // Everything below is ONE transaction: the order and all its lines are
    // saved together, or (on any error) none of them are.
    const order = await forTenant(ctx, async (sql) => {
      if (fromDraft) {
        // Same lock as below, taken first, so two submits of one draft take
        // turns and the second one sees the first one's order.
        await sql`SELECT pg_advisory_xact_lock(hashtext('orders:' || ${ctx.orgId}))`;
        const done = await sql`SELECT order_id FROM orders WHERE org_id = ${ctx.orgId} AND source_draft_id = ${fromDraft.draftId}`;
        if (done.length === 1) return { ...(await readOrder(sql, ctx.orgId, String(done[0].order_id))), already_submitted: true };
      }

      const customers = await sql`
        SELECT customer_id, name FROM customers
        WHERE org_id = ${ctx.orgId} AND (lower(name) = lower(${args.customer}) OR lower(email) = lower(${args.customer}))`;
      if (customers.length !== 1) {
        const names = await sql`SELECT name FROM customers WHERE org_id = ${ctx.orgId} ORDER BY name LIMIT 30`;
        throw new FixableInputError(
          `No customer named "${args.customer}" was found in your company. Nothing was saved. ` +
            `Use one of these exact names: ${names.map((n) => n.name).join(", ") || "(your company has no customers yet)"}.`,
        );
      }
      const customer = customers[0];

      const wanted = args.items.map((i) => i.product.toLowerCase());
      const products = await sql`
        SELECT product_id, name, price::text AS price FROM products
        WHERE org_id = ${ctx.orgId} AND lower(name) = ANY(${wanted})`;
      const byName = new Map(products.map((p) => [String(p.name).toLowerCase(), p]));
      const missing = args.items.filter((i) => !byName.has(i.product.toLowerCase())).map((i) => i.product);
      if (missing.length) {
        const names = await sql`SELECT name FROM products WHERE org_id = ${ctx.orgId} ORDER BY name LIMIT 50`;
        throw new FixableInputError(
          `These products were not found in your company: ${missing.join(", ")}. Nothing was saved. ` +
            `Use the exact names: ${names.map((n) => n.name).join(", ")}.`,
        );
      }

      // Next order number for this company. The advisory lock makes two
      // create_order calls for the same company take turns here, so they
      // can't both pick the same number. It is released at COMMIT.
      await sql`SELECT pg_advisory_xact_lock(hashtext('orders:' || ${ctx.orgId}))`;
      const next = await sql`
        SELECT coalesce(max(substring(order_id FROM '^SO-([0-9]+)$')::int), 1000) + 1 AS n
        FROM orders WHERE org_id = ${ctx.orgId}`;
      const orderId = `SO-${next[0].n}`;

      await sql`
        INSERT INTO orders (org_id, order_id, customer_id, order_date, source_draft_id)
        VALUES (${ctx.orgId}, ${orderId}, ${customer.customer_id}, ${orderDate}::date, ${fromDraft?.draftId ?? null})`;

      // unit_price is COPIED from products.price inside the database, never
      // taken from the model: the order keeps the price of the day it was
      // made, even after the product's price changes (the step 5 design).
      const lines = args.items.map((item, n) => ({ line: n + 1, id: Number(byName.get(item.product.toLowerCase())!.product_id), qty: item.quantity }));
      const saved = await sql`
        INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
        SELECT ${ctx.orgId}, ${orderId}, t.line_no, p.product_id, t.qty, p.price
        FROM unnest(${lines.map((l) => l.line)}::int[], ${lines.map((l) => l.id)}::int[], ${lines.map((l) => l.qty)}::int[])
             AS t(line_no, product_id, qty)
        JOIN products p ON p.org_id = ${ctx.orgId} AND p.product_id = t.product_id
        RETURNING line_no, quantity, unit_price::text AS unit_price, (quantity * unit_price)::text AS line_total, product_id`;
      if (saved.length !== lines.length) throw new Error("not every order line was saved");

      const items = saved
        .sort((a, b) => Number(a.line_no) - Number(b.line_no))
        .map((s) => ({
          line_no: Number(s.line_no),
          product: String(products.find((p) => Number(p.product_id) === Number(s.product_id))?.name),
          quantity: Number(s.quantity),
          unit_price: String(s.unit_price),
          line_total: String(s.line_total),
        }));
      const total = items.reduce((sum, i) => sum + Number(i.line_total), 0).toFixed(2);
      // Step 15: order.created (and, if this order crossed the month's
      // threshold, sales.threshold_reached) into the outbox, in THIS
      // transaction: if anything above or below fails, the events vanish
      // with the order and are never sent.
      if (ctx.envelope) {
        eventIds = await recordOrderCreated(sql, ctx.envelope, { order_id: orderId, order_date: orderDate, customer: String(customer.name), total, item_count: items.length });
      }
      return { order_id: orderId, order_date: orderDate, customer: String(customer.name), items, total, already_submitted: false };
    });
    // COMMITTED. Now (and only now) the events go to the queue. A slow or
    // broken subscriber can't slow this down: delivery happens in the queue
    // consumer. If the queue is down, the cron sweeper publishes them later.
    if (ctx.envelope) await publishEvents(events, ctx.envelope, eventIds);
    const text =
      (order.already_submitted
        ? `This draft was already submitted as order ${order.order_id}; no second order was made. ${order.order_date}, ${order.customer}, total Rs ${order.total}:\n`
        : `Created order ${order.order_id} on ${order.order_date} for ${order.customer}, total Rs ${order.total}:\n`) + asTable(order.items);
    return { content: [{ type: "text", text }], structuredContent: { order } };
  } catch (error) {
    return dbError("creating the order", error);
  }
}

// ---------------------------------------------------------------------------
// readOrder (step 11): an order already saved, in createOrder's shape
// ---------------------------------------------------------------------------

async function readOrder(sql: Sql, orgId: string, orderId: string) {
  const head = await sql`
    SELECT o.order_date::text AS order_date, cu.name AS customer
    FROM orders o JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
    WHERE o.org_id = ${orgId} AND o.order_id = ${orderId}`;
  const lines = await sql`
    SELECT i.line_no, p.name AS product, i.quantity, i.unit_price::text AS unit_price, (i.quantity * i.unit_price)::text AS line_total
    FROM order_items i JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
    WHERE i.org_id = ${orgId} AND i.order_id = ${orderId} ORDER BY i.line_no`;
  const items = lines.map((l) => ({
    line_no: Number(l.line_no),
    product: String(l.product),
    quantity: Number(l.quantity),
    unit_price: String(l.unit_price),
    line_total: String(l.line_total),
  }));
  const total = items.reduce((sum, i) => sum + Number(i.line_total), 0).toFixed(2);
  return { order_id: orderId, order_date: String(head[0].order_date), customer: String(head[0].customer), items, total };
}

// ---------------------------------------------------------------------------
// open_order_form (step 09): the data the OrderForm widget needs
// ---------------------------------------------------------------------------

export const openOrderFormInput = z.object({
  customer: z.string().trim().min(1).max(120).optional().describe("Pre-fill this customer, if the user named one."),
  items: z
    .array(z.object({ product: z.string().trim().min(1).max(120), quantity: z.number().int().min(1).max(1000) }))
    .max(20)
    .optional()
    .describe("Pre-fill these products and quantities, if the user named any."),
});

export async function openOrderForm(ctx: TenantCtx, args: z.infer<typeof openOrderFormInput>): Promise<ToolResult> {
  try {
    const { customers, products } = await forTenant(ctx, async (sql) => ({
      customers: await sql`SELECT name, city FROM customers WHERE org_id = ${ctx.orgId} ORDER BY name LIMIT 200`,
      products: await sql`SELECT name, price::text AS price FROM products WHERE org_id = ${ctx.orgId} ORDER BY name LIMIT 200`,
    }));
    // Pre-fill only names that really exist in THIS company, written the
    // way the database writes them; anything else is left for the user.
    const findName = (list: Row[], name?: string) => (name ? list.find((r) => String(r.name).toLowerCase() === name.toLowerCase())?.name : undefined);
    const prefill = {
      customer: (findName(customers, args.customer) as string | undefined) ?? null,
      items: (args.items ?? [])
        .map((i) => ({ product: findName(products, i.product) as string | undefined, quantity: i.quantity }))
        .filter((i): i is { product: string; quantity: number } => !!i.product),
    };
    const text =
      `Opened the order form with ${customers.length} customers and ${products.length} products` +
      (prefill.customer ? `, pre-filled for ${prefill.customer}` : "") +
      ". Nothing is saved until the user presses Create order in the form. " +
      "If this chat app cannot show the form, ask the user for the customer, products and quantities and call create_order.";
    return { content: [{ type: "text", text }], structuredContent: { customers, products, prefill } };
  } catch (error) {
    return dbError("opening the order form", error);
  }
}

// ---------------------------------------------------------------------------
// Registration
//
// Step 09: three tools now point at a widget (registerAppTool +
// _meta.ui.resourceUri). The descriptions say WHICH screen each tool shows,
// because the model picks the screen by picking the tool (book lesson 17.2).
// ---------------------------------------------------------------------------

const orderSummary = z.object({
  order_id: z.string(),
  order_date: z.string(),
  customer: z.string(),
  city: z.string(),
  lines: z.number().int(),
  units: z.number().int(),
  total: z.string().describe("Rupees, as a decimal string."),
});

export function registerOrderTools(server: McpServer, ctx: TenantCtx, events?: EventQueue) {
  registerAppTool(
    server,
    "list_orders",
    {
      title: "List orders (table)",
      description:
        "Show the signed-in user's company orders as an interactive ORDERS TABLE, newest first, one page at a time: order id, date, customer, city, lines, units and total. " +
        "Use this when the user wants to SEE, browse, find or check individual orders (\"show me last month's orders\", \"orders from Hamid Kiryana\", \"orders with cooking oil\"). " +
        "Filter by date range, customer name or product name ('contains' matches). The user can click an order to see its lines and press Load more for the next page. " +
        "Show ONE page and let the user press Load more in the table; only call again with next_cursor (and the SAME filters) when the user asks for more or the table can't be shown. " +
        "For totals, trends or comparisons use get_sales_summary (chart) instead; to enter a new order use open_order_form.",
      inputSchema: listOrdersInput,
      outputSchema: z.object({
        orders: z.array(orderSummary),
        next_cursor: z.string().nullable(),
        filters: z.object({
          from_date: z.string().optional(),
          to_date: z.string().optional(),
          customer: z.string().optional(),
          product: z.string().optional(),
          limit: z.number().int().optional(),
        }),
      }),
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGET.ordersTable } },
    },
    async (args) => listOrders(ctx, args),
  );

  server.registerTool(
    "get_order",
    {
      title: "Get one order",
      description: "Show one order of the signed-in user's company with its lines (product, quantity, price paid, line total). Use an order id from list_orders.",
      inputSchema: getOrderInput,
      annotations: READ_ONLY,
    },
    async (args) => getOrder(ctx, args),
  );

  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Sales summary (chart)",
      description:
        "Show the signed-in user's company sales as a SALES CHART (bar chart) with totals: orders, units and revenue in Rs, grouped by month, product or customer, " +
        "optionally for a date range, plus the grand total for that range. " +
        "Use this for totals, trends, rankings and comparisons (\"sales by month in 2025\", \"which products sold most in March\", \"chart revenue by customer\", \"how are sales trending\"). " +
        "The user can switch the chart between month, product and customer. To list individual orders use list_orders (table) instead. " +
        "The totals are computed by the database: quote them as given and never add, average or convert them yourself. " +
        "For a screen that combines KPIs, charts and tables (a review, a forecast, a comparison) use show_sales_dashboard; for a full month-end review, the monthly-sales-review skill (if loaded) says which calls to make.",
      inputSchema: salesSummaryInput,
      outputSchema: z.object({
        group_by: z.string(),
        from_date: z.string().nullable(),
        to_date: z.string().nullable(),
        totals: z.record(z.string(), z.unknown()),
        groups: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGET.salesChart } },
    },
    async (args) => getSalesSummary(ctx, args),
  );

  registerAppTool(
    server,
    "open_order_form",
    {
      title: "New order form",
      description:
        "Open an ORDER FORM where the user picks a customer, products and quantities from their company's lists and presses Create order themselves. " +
        "Use this when the user wants to place, enter, add or start a new order (\"I want to place an order\", \"new order for Hamid Kiryana\", \"enter an order for 10 cooking oil\"). " +
        "Pass any customer, products and quantities the user already named, to pre-fill the form. This tool saves nothing; the order is created only when the user presses the button. " +
        "Prefer this over calling create_order directly when the user has not given every detail.",
      inputSchema: openOrderFormInput,
      outputSchema: z.object({
        customers: z.array(z.object({ name: z.string(), city: z.string() })),
        products: z.array(z.object({ name: z.string(), price: z.string() })),
        prefill: z.object({ customer: z.string().nullable(), items: z.array(z.object({ product: z.string(), quantity: z.number().int() })) }),
      }),
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGET.orderForm } },
    },
    async (args) => openOrderForm(ctx, args),
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Create a new sales order for the signed-in user's company: one customer and 1 to 20 products with quantities. " +
        "Prices are not an input; each line gets the product's current price. The order and its lines are saved together or not at all. " +
        "Confirm the customer, products and quantities with the user before calling. Each call creates a NEW order, so do not retry a call that succeeded. " +
        "The order form (open_order_form) calls this tool itself when the user presses Create order.",
      inputSchema: createOrderInput,
      annotations: {
        readOnlyHint: false, // it writes
        destructiveHint: false, // it only adds; it never changes or deletes existing data
        idempotentHint: false, // calling twice creates two orders
        openWorldHint: false, // only this server's own database
      },
    },
    async (args) => createOrder(ctx, args, undefined, events),
  );
}
