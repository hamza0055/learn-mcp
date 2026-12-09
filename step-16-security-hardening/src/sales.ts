// The sales tools: read-only questions about the signed-in user's company.
//
// Rules every query here follows:
//  * The model never sends SQL. It picks a NAMED question from an enum, and
//    we run the fixed query written below for that name.
//  * Every query on the business tables filters on org_id = the caller's
//    company (ctx.orgId, from the verified token). No tool takes a company id.
//  * Values go in with ${...} inside the sql`...` tag, so they are sent as
//    parameters, never pasted into the SQL text.
//  * staging.flat_sales is the demo spreadsheet (the "before" picture). It has
//    no company column: it is the same sample for everyone and holds no
//    customer's real data. compare_designs reads it only to show its problems.
//  * Every query runs inside forTenant() (src/db.ts), so Postgres row-level
//    security also limits it to the caller's company. The org_id filters
//    below stay as a second, independent guard.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, type Row, type Sql, type TenantCtx } from "./db";
import { asTable, dbError, READ_ONLY, type ToolResult } from "./tool-results";
import { registerOrderTools } from "./orders";
import type { EventQueue } from "./events";

export const BUSINESS_TABLES = ["categories", "products", "customers", "orders", "order_items"];

// ---------------------------------------------------------------------------
// The ten named business questions. Each is ONE fixed query.
// ---------------------------------------------------------------------------
const QUESTIONS = {
  monthly_revenue: "Revenue and number of orders for each month",
  top_products: "Products that brought in the most revenue",
  top_customers: "Customers who spent the most",
  revenue_by_category: "Revenue for each product category",
  revenue_by_city: "Revenue from customers in each city",
  average_order_value: "Average, smallest and largest order value, and the number of orders",
  slow_movers: "Products that sold the fewest units",
  inactive_customers: "Customers with no order in the last 90 days of data",
  price_changes: "Products sold at more than one price, with the prices",
  sales_by_weekday: "Revenue and orders for each day of the week",
} as const;
export type Question = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [Question, ...Question[]];

export async function runQuestion(sql: Sql, org: string, question: Question, limit: number): Promise<Row[]> {
  switch (question) {
    case "monthly_revenue":
      return sql`
        SELECT to_char(o.order_date, 'YYYY-MM') AS month,
               count(DISTINCT o.order_id) AS orders,
               sum(i.quantity * i.unit_price) AS revenue
        FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
        WHERE o.org_id = ${org}
        GROUP BY 1 ORDER BY 1`;
    case "top_products":
      return sql`
        SELECT p.name AS product, c.name AS category,
               sum(i.quantity) AS units, sum(i.quantity * i.unit_price) AS revenue
        FROM order_items i
        JOIN products p   ON p.org_id = i.org_id AND p.product_id = i.product_id
        JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
        WHERE i.org_id = ${org}
        GROUP BY p.name, c.name ORDER BY revenue DESC LIMIT ${limit}`;
    case "top_customers":
      return sql`
        SELECT cu.name AS customer, cu.city,
               count(DISTINCT o.order_id) AS orders, sum(i.quantity * i.unit_price) AS spent
        FROM customers cu
        JOIN orders o      ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
        JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
        WHERE cu.org_id = ${org}
        GROUP BY cu.name, cu.city ORDER BY spent DESC LIMIT ${limit}`;
    case "revenue_by_category":
      return sql`
        SELECT c.name AS category, sum(i.quantity) AS units, sum(i.quantity * i.unit_price) AS revenue
        FROM order_items i
        JOIN products p   ON p.org_id = i.org_id AND p.product_id = i.product_id
        JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
        WHERE i.org_id = ${org}
        GROUP BY c.name ORDER BY revenue DESC`;
    case "revenue_by_city":
      return sql`
        SELECT cu.city, count(DISTINCT cu.customer_id) AS customers, sum(i.quantity * i.unit_price) AS revenue
        FROM customers cu
        JOIN orders o      ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
        JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
        WHERE cu.org_id = ${org}
        GROUP BY cu.city ORDER BY revenue DESC`;
    case "average_order_value":
      return sql`
        SELECT count(*) AS orders, round(avg(total), 2) AS average_order,
               min(total) AS smallest_order, max(total) AS largest_order
        FROM (
          SELECT o.order_id, sum(i.quantity * i.unit_price) AS total
          FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
          WHERE o.org_id = ${org}
          GROUP BY o.order_id
        ) t`;
    case "slow_movers":
      return sql`
        SELECT p.name AS product, coalesce(sum(i.quantity), 0) AS units, p.price AS current_price
        FROM products p
        LEFT JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
        WHERE p.org_id = ${org}
        GROUP BY p.name, p.price ORDER BY units ASC, p.name LIMIT ${limit}`;
    case "inactive_customers":
      // "Last 90 days of data": measured back from the company's newest order,
      // so the answer does not change just because time passes.
      return sql`
        SELECT cu.name AS customer, cu.city, max(o.order_date)::text AS last_order
        FROM customers cu
        LEFT JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
        WHERE cu.org_id = ${org}
        GROUP BY cu.name, cu.city
        HAVING max(o.order_date) IS NULL
            OR max(o.order_date) < (SELECT max(order_date) FROM orders WHERE org_id = ${org}) - 90
        ORDER BY last_order NULLS FIRST`;
    case "price_changes":
      return sql`
        SELECT p.name AS product, p.price AS current_price,
               array_to_string(array_agg(DISTINCT i.unit_price ORDER BY i.unit_price), ', ') AS sold_at_prices
        FROM products p
        JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
        WHERE p.org_id = ${org}
        GROUP BY p.name, p.price
        HAVING count(DISTINCT i.unit_price) > 1
        ORDER BY p.name`;
    case "sales_by_weekday":
      return sql`
        SELECT to_char(o.order_date, 'Day') AS weekday,
               count(DISTINCT o.order_id) AS orders, sum(i.quantity * i.unit_price) AS revenue
        FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
        WHERE o.org_id = ${org}
        GROUP BY extract(isodow FROM o.order_date), 1
        ORDER BY extract(isodow FROM o.order_date)`;
  }
}

// ---------------------------------------------------------------------------
// compare_designs: the same question, asked of the flat spreadsheet and of
// the normalized tables.
// ---------------------------------------------------------------------------
const COMPARISONS = {
  customer_cities: "How many cities each customer has (should be one)",
  customer_count: "How many customers there are",
  product_prices: "How many prices each product shows",
  total_revenue: "Total revenue, and which rows can't be added up",
} as const;
export type Comparison = keyof typeof COMPARISONS;
export const COMPARISON_NAMES = Object.keys(COMPARISONS) as [Comparison, ...Comparison[]];

export async function runComparison(sql: Sql, org: string, question: Comparison) {
  switch (question) {
    case "customer_cities": {
      const flat = await sql`
        SELECT customer_name AS customer, count(DISTINCT customer_city) AS cities,
               string_agg(DISTINCT customer_city, ', ') AS city_values
        FROM staging.flat_sales GROUP BY customer_name ORDER BY cities DESC, customer`;
      const normalized = await sql`
        SELECT name AS customer, 1 AS cities, city AS city_values
        FROM customers WHERE org_id = ${org} ORDER BY name`;
      const conflicts = flat.filter((r) => Number(r.cities) > 1);
      return {
        flat,
        normalized,
        anomalies: conflicts.map(
          (r) => `${r.customer} has ${r.cities} cities in the spreadsheet (${r.city_values}): an update anomaly, because the city is copied onto every order line and only some copies were changed.`,
        ),
        summary:
          `Spreadsheet: ${conflicts.length} customer(s) with more than one city. ` +
          `Normalized: every customer has exactly one city, stored once in customers.city.`,
      };
    }
    case "customer_count": {
      const flat = await sql`
        SELECT count(DISTINCT customer_name) AS by_name, count(DISTINCT customer_email) AS by_email,
               count(DISTINCT customer_name || '|' || customer_email || '|' || customer_city) AS distinct_versions
        FROM staging.flat_sales`;
      const normalized = await sql`SELECT count(*) AS customers FROM customers WHERE org_id = ${org}`;
      const versions = Number(flat[0].distinct_versions);
      const byName = Number(flat[0].by_name);
      return {
        flat,
        normalized,
        anomalies:
          versions > byName
            ? [`The spreadsheet holds ${versions} different versions of ${byName} customers, because their details are repeated and disagree.`]
            : [],
        summary: `Spreadsheet: ${byName} customer names but ${versions} versions of their details. Normalized: ${normalized[0].customers} customers, one row each.`,
      };
    }
    case "product_prices": {
      const flat = await sql`
        SELECT product_name AS product, count(DISTINCT unit_price) AS prices,
               string_agg(DISTINCT unit_price, ' / ') AS price_values
        FROM staging.flat_sales GROUP BY product_name ORDER BY prices DESC, product`;
      const normalized = await sql`
        SELECT p.name AS product, p.price AS current_price,
               array_to_string(array_agg(DISTINCT i.unit_price ORDER BY i.unit_price), ', ') AS sold_at
        FROM products p JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
        WHERE p.org_id = ${org} GROUP BY p.name, p.price ORDER BY p.name`;
      const lists = flat.filter((r) => String(r.product).includes(","));
      const multi = flat.filter((r) => Number(r.prices) > 1);
      return {
        flat,
        normalized,
        anomalies: [
          ...lists.map((r) => `"${r.product}" is several products in ONE cell (breaks 1NF), so its price "${r.price_values}" is a list, not a number.`),
          ...multi.map((r) => `${r.product} shows ${r.prices} prices (${r.price_values}) and the spreadsheet can't say which is today's price.`),
        ],
        summary:
          "Spreadsheet: prices are copied onto every line, so a price change leaves old and new values mixed, and list cells hide products. " +
          "Normalized: products.price holds today's price once, and order_items.unit_price keeps the price of each sale on purpose.",
      };
    }
    case "total_revenue": {
      const flat = await sql`
        SELECT
          sum(CASE WHEN unit_price ~ '^[0-9.]+$' AND quantity ~ '^[0-9]+$'
                   THEN unit_price::numeric * quantity::integer END) AS revenue_from_readable_rows,
          count(*) FILTER (WHERE NOT (unit_price ~ '^[0-9.]+$' AND quantity ~ '^[0-9]+$')) AS unreadable_rows
        FROM staging.flat_sales`;
      const normalized = await sql`
        SELECT sum(quantity * unit_price) AS revenue FROM order_items WHERE org_id = ${org}`;
      const missing = Number(normalized[0].revenue) - Number(flat[0].revenue_from_readable_rows);
      return {
        flat,
        normalized,
        anomalies:
          Number(flat[0].unreadable_rows) > 0
            ? [`${flat[0].unreadable_rows} spreadsheet rows hold lists like "165.00, 1850.00", so a plain SUM can't read them. Rs ${missing.toFixed(2)} of revenue is missing from the spreadsheet total.`]
            : [],
        summary: `Spreadsheet total (readable rows only): Rs ${flat[0].revenue_from_readable_rows}. Normalized total: Rs ${normalized[0].revenue}.`,
      };
    }
  }
}

// ---------------------------------------------------------------------------
// The tool bodies. Each one is a plain function of (who is calling, input),
// so the data matrix test (test/matrix) can call it directly as any company.
// Every one reaches the database ONLY through forTenant().
// ---------------------------------------------------------------------------

type SchemaTable = {
  table: string;
  rows_in_your_company: number;
  columns: { name: string; type: string; nullable: boolean }[];
  keys: string[];
};

export async function describeSchema(ctx: TenantCtx): Promise<ToolResult> {
  try {
    const tables = await forTenant(ctx, async (sql) => {
      const columns = await sql`
        SELECT table_name, column_name, data_type, is_nullable = 'YES' AS nullable
        FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = ANY(${BUSINESS_TABLES})
        ORDER BY table_name, ordinal_position`;
      const keys = await sql`
        SELECT rel.relname AS table_name, pg_get_constraintdef(con.oid) AS definition
        FROM pg_constraint con
        JOIN pg_class rel ON rel.oid = con.conrelid
        JOIN pg_namespace ns ON ns.oid = rel.relnamespace
        WHERE ns.nspname = 'public' AND rel.relname = ANY(${BUSINESS_TABLES})
          AND con.contype IN ('p', 'f', 'u', 'c') -- primary, foreign, unique, check
        ORDER BY rel.relname, con.contype DESC, definition`;
      // Row-level security already limits these counts to the caller's
      // company; the WHERE is a second, independent guard.
      const counts = await sql`
        SELECT 'categories' AS t, count(*) AS n FROM categories WHERE org_id = ${ctx.orgId}
        UNION ALL SELECT 'products', count(*) FROM products WHERE org_id = ${ctx.orgId}
        UNION ALL SELECT 'customers', count(*) FROM customers WHERE org_id = ${ctx.orgId}
        UNION ALL SELECT 'orders', count(*) FROM orders WHERE org_id = ${ctx.orgId}
        UNION ALL SELECT 'order_items', count(*) FROM order_items WHERE org_id = ${ctx.orgId}`;
      return BUSINESS_TABLES.map(
        (t): SchemaTable => ({
          table: t,
          rows_in_your_company: Number(counts.find((c) => c.t === t)?.n ?? 0),
          columns: columns
            .filter((c) => c.table_name === t)
            .map((c) => ({ name: String(c.column_name), type: String(c.data_type), nullable: Boolean(c.nullable) })),
          keys: keys.filter((k) => k.table_name === t).map((k) => String(k.definition)),
        }),
      );
    });
    const text = tables
      .map(
        (t) =>
          `${t.table} (${t.rows_in_your_company} rows in your company)\n` +
          `  columns: ${t.columns.map((c) => `${c.name} ${c.type}${c.nullable ? "" : " not null"}`).join(", ")}\n` +
          t.keys.map((k) => `  ${k}`).join("\n"),
      )
      .join("\n\n");
    return { content: [{ type: "text", text }], structuredContent: { tables } };
  } catch (error) {
    return dbError("reading the schema", error);
  }
}

export async function answerBusinessQuestion(ctx: TenantCtx, args: { question: Question; limit: number }): Promise<ToolResult> {
  try {
    const rows = await forTenant(ctx, (sql) => runQuestion(sql, ctx.orgId, args.question, args.limit));
    const meaning = QUESTIONS[args.question];
    return {
      content: [{ type: "text", text: `${meaning} (amounts in Rs):\n${asTable(rows)}` }],
      structuredContent: { question: args.question, meaning, rows },
    };
  } catch (error) {
    return dbError(`answering ${args.question}`, error);
  }
}

export async function compareDesigns(ctx: TenantCtx, args: { question: Comparison }): Promise<ToolResult> {
  try {
    const result = await forTenant(ctx, (sql) => runComparison(sql, ctx.orgId, args.question));
    const text = [
      result.summary,
      result.anomalies.length ? `Anomalies:\n- ${result.anomalies.join("\n- ")}` : "No anomalies found for this question.",
      `Spreadsheet (staging.flat_sales):\n${asTable(result.flat.slice(0, 20))}`,
      `Normalized (your company):\n${asTable(result.normalized.slice(0, 20))}`,
    ].join("\n\n");
    return { content: [{ type: "text", text }], structuredContent: { question: args.question, ...result } };
  } catch (error) {
    return dbError(`comparing ${args.question}`, error);
  }
}

// ---------------------------------------------------------------------------
// Registration: names, descriptions and schemas (written for the model).
// ---------------------------------------------------------------------------
export function registerSalesTools(server: McpServer, ctx: TenantCtx, events?: EventQueue) {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe the sales database: its tables (customers, categories, products, orders, order_items), their columns, " +
        "primary keys and foreign keys, and how many rows the signed-in user's company has in each. " +
        "Use this when the user asks how the data is organized, what a table holds, or how tables are linked, or before explaining the design.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            table: z.string(),
            rows_in_your_company: z.number().int(),
            columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
            keys: z.array(z.string()).describe("Primary key, foreign key, unique and check constraints, as Postgres prints them."),
          }),
        ),
      }),
      annotations: READ_ONLY,
    },
    async () => describeSchema(ctx),
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a business question",
      description:
        "Answer one of ten fixed business questions about the signed-in user's company sales: " +
        Object.entries(QUESTIONS).map(([k, v]) => `${k} (${v})`).join("; ") +
        ". Use this for questions about revenue, products, customers, cities or prices. " +
        "For totals over a date range use get_sales_summary; for individual orders use list_orders. " +
        "Pick the closest question; if none fits, say which questions are available instead of guessing. Amounts are in Pakistani rupees (Rs).",
      inputSchema: z.object({
        question: z
          .enum(QUESTION_NAMES, { error: `question must be one of: ${QUESTION_NAMES.join(", ")}.` })
          .describe("Which named question to answer."),
        limit: z
          .number()
          .int()
          .min(1, "limit must be at least 1.")
          .max(20, "limit can be at most 20.")
          .default(5)
          .describe("How many rows to return for top_products, top_customers and slow_movers. Defaults to 5; ignored by the others."),
      }),
      outputSchema: z.object({
        question: z.string(),
        meaning: z.string(),
        rows: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: READ_ONLY,
    },
    async (args) => answerBusinessQuestion(ctx, args),
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the spreadsheet with the normalized design",
      description:
        "Ask one question of BOTH the old flat spreadsheet (staging.flat_sales, the demo sample) and the normalized tables " +
        "of the signed-in user's company, and report the differences and the anomalies the spreadsheet causes. Questions: " +
        Object.entries(COMPARISONS).map(([k, v]) => `${k} (${v})`).join("; ") +
        ". Use this when the user asks why the spreadsheet was a problem, why a customer had two cities, or what normalization fixed.",
      inputSchema: z.object({
        question: z
          .enum(COMPARISON_NAMES, { error: `question must be one of: ${COMPARISON_NAMES.join(", ")}.` })
          .describe("Which comparison to run."),
      }),
      outputSchema: z.object({
        question: z.string(),
        summary: z.string(),
        anomalies: z.array(z.string()),
        flat: z.array(z.record(z.string(), z.unknown())),
        normalized: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: READ_ONLY,
    },
    async (args) => compareDesigns(ctx, args),
  );

  // list_orders, get_order, get_sales_summary, create_order
  // (step 15: create_order publishes its events to `events`, the queue)
  registerOrderTools(server, ctx, events);
}
