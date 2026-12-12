// The DATA MATRIX (book lesson 19.12): act as ONE company against EVERY
// table and EVERY tool, and prove it sees and changes only its own rows.
//
// Two companies are created on the dev branch for each run:
//   A  "the other company": a full copy of the demo data plus secret rows
//   B  "us": a tiny company with one row in each table
// Then, acting as B:
//   1. through the real tools, as mcp_connector     (row-level security on)
//   2. through the real tools, as the OWNER role    (RLS bypassed: this tests
//      our own WHERE org_id = ... guards on their own, layer by layer)
//   3. raw SQL against every table, as mcp_connector (reads, writes, no company)
//   4. the catalog: RLS forced, policies have WITH CHECK, the connector has
//      no BYPASSRLS, no TRUNCATE, no SECURITY DEFINER function, no unsafe view
// Both companies are deleted again at the end.
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { TenantCtx } from "../../src/db";
import { answerBusinessQuestion, compareDesigns, describeSchema, QUESTION_NAMES, COMPARISON_NAMES, BUSINESS_TABLES } from "../../src/sales";
import { createOrder, getOrder, getSalesSummary, listOrders } from "../../src/orders";
import { dbError } from "../../src/tool-results";
import { setting } from "../../scripts/env.mjs";

const OWNER_URL = setting("DATABASE_URL");
const CONNECTOR_URL = setting("CONNECTOR_DATABASE_URL");

const run = randomBytes(4).toString("hex");
const A = `matrix_a_${run}`;
const B = `matrix_b_${run}`;
// Words that exist ONLY in company A. If any reaches B, it is a leak.
const A_SECRETS = ["Secret Customer A", "Secret Product A", "SO-9999"];

let owner: pg.Client;
let aNames: string[] = []; // every customer and product name in A (B has none of them)

async function asConnector<T>(tenant: string | null, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: CONNECTOR_URL });
  await c.connect();
  try {
    await c.query("BEGIN");
    if (tenant !== null) await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
    return await fn(c);
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    await c.end();
  }
}

const texts = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join("\n");

/** B must never see anything that only A has. */
function expectNoLeak(output: string) {
  for (const word of [...A_SECRETS, ...aNames]) expect(output, `leaked "${word}"`).not.toContain(word);
}

beforeAll(async () => {
  owner = new pg.Client({ connectionString: OWNER_URL });
  await owner.connect();
  const me = await owner.query("SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user");
  if (!me.rows[0].rolbypassrls) throw new Error("The owner role needs BYPASSRLS to set up the matrix companies.");

  await owner.query("BEGIN");
  // A: a copy of the demo company, renamed so its names are unique to A.
  await owner.query(`INSERT INTO categories (org_id, category_id, name) SELECT $1, category_id, name FROM categories WHERE org_id = 'demo'`, [A]);
  await owner.query(`INSERT INTO products (org_id, product_id, name, category_id, price) SELECT $1, product_id, name || ' (A)', category_id, price FROM products WHERE org_id = 'demo'`, [A]);
  await owner.query(`INSERT INTO customers (org_id, customer_id, name, email, city) SELECT $1, customer_id, name || ' (A)', email, city FROM customers WHERE org_id = 'demo'`, [A]);
  await owner.query(`INSERT INTO orders (org_id, order_id, customer_id, order_date) SELECT $1, order_id, customer_id, order_date FROM orders WHERE org_id = 'demo'`, [A]);
  await owner.query(`INSERT INTO order_items SELECT $1, order_id, line_no, product_id, quantity, unit_price FROM order_items WHERE org_id = 'demo'`, [A]);
  await owner.query(`INSERT INTO products VALUES ($1, 999, 'Secret Product A', 1, 1.00)`, [A]);
  await owner.query(`INSERT INTO customers VALUES ($1, 999, 'Secret Customer A', 'secret-a@example.com', 'Nowhere')`, [A]);
  await owner.query(`INSERT INTO orders VALUES ($1, 'SO-9999', 999, '2025-06-01')`, [A]);
  await owner.query(`INSERT INTO order_items VALUES ($1, 'SO-9999', 1, 999, 1, 1.00)`, [A]);
  // B: one row per table.
  await owner.query(`INSERT INTO categories VALUES ($1, 1, 'B Category')`, [B]);
  await owner.query(`INSERT INTO products VALUES ($1, 1, 'B Product', 1, 100.00)`, [B]);
  await owner.query(`INSERT INTO customers VALUES ($1, 1, 'B Customer', 'b@example.com', 'Lahore')`, [B]);
  await owner.query(`INSERT INTO orders VALUES ($1, 'SO-5001', 1, '2025-05-05')`, [B]);
  await owner.query(`INSERT INTO order_items VALUES ($1, 'SO-5001', 1, 1, 2, 100.00)`, [B]);
  await owner.query("COMMIT");

  const names = await owner.query(
    "SELECT name FROM customers WHERE org_id = $1 UNION SELECT name FROM products WHERE org_id = $1", [A]);
  aNames = names.rows.map((r) => r.name);
});

afterAll(async () => {
  if (!owner) return;
  for (const t of ["order_items", "orders", "customers", "products", "categories"]) {
    await owner.query(`DELETE FROM ${t} WHERE org_id = ANY($1)`, [[A, B]]);
  }
  await owner.end();
});

// ---------------------------------------------------------------------------
// 1 + 2: every tool, acting as company B, through both kinds of connection.
// ---------------------------------------------------------------------------
const modes: [string, () => TenantCtx][] = [
  ["as mcp_connector (row-level security on)", () => ({ orgId: B, connectionString: CONNECTOR_URL })],
  ["as the owner (RLS bypassed: our WHERE guards alone)", () => ({ orgId: B, connectionString: OWNER_URL })],
];

describe.each(modes)("every tool, acting as company B, %s", (_label, ctxOf) => {
  it("describe_schema counts only B's rows", async () => {
    const r = await describeSchema(ctxOf());
    expect(r.isError).toBeFalsy();
    const tables = (r.structuredContent as { tables: { table: string; rows_in_your_company: number }[] }).tables;
    for (const t of tables) expect(t.rows_in_your_company, t.table).toBe(1);
  });

  it.each(QUESTION_NAMES)("answer_business_question %s shows only B's data", async (question) => {
    const r = await answerBusinessQuestion(ctxOf(), { question, limit: 20 });
    expect(r.isError).toBeFalsy();
    expectNoLeak(texts(r) + JSON.stringify(r.structuredContent));
  });

  it("answer_business_question finds B's own rows (so a query that sees nothing fails too)", async () => {
    const r = await answerBusinessQuestion(ctxOf(), { question: "top_products", limit: 20 });
    expect(texts(r)).toContain("B Product");
  });

  it.each(COMPARISON_NAMES)("compare_designs %s: the normalized side is only B's", async (question) => {
    const r = await compareDesigns(ctxOf(), { question });
    expect(r.isError).toBeFalsy();
    // The "flat" side is the shared demo spreadsheet, the same for everyone.
    expectNoLeak(JSON.stringify((r.structuredContent as { normalized: unknown }).normalized));
  });

  it("list_orders pages through only B's orders", async () => {
    const r = await listOrders(ctxOf(), { limit: 25 });
    expect(r.isError).toBeFalsy();
    const { orders, next_cursor } = r.structuredContent as { orders: { order_id: string }[]; next_cursor: string | null };
    expect(orders.map((o) => o.order_id)).toEqual(["SO-5001"]);
    expect(next_cursor).toBeNull();
    expectNoLeak(texts(r));
  });

  it("list_orders filters can't reach A's rows", async () => {
    const r = await listOrders(ctxOf(), { customer: "Secret", product: "Secret", limit: 25 });
    expect((r.structuredContent as { orders: unknown[] }).orders).toEqual([]);
  });

  it("get_order: A's order and a missing order get the identical answer", async () => {
    const theirs = await getOrder(ctxOf(), { order_id: "SO-9999" });
    const missing = await getOrder(ctxOf(), { order_id: "SO-0000" });
    expect(theirs.isError).toBe(true);
    expect(texts(theirs).replace("SO-9999", "<id>")).toBe(texts(missing).replace("SO-0000", "<id>"));
    const mine = await getOrder(ctxOf(), { order_id: "SO-5001" });
    expect(texts(mine)).toContain("B Customer");
  });

  it.each(["month", "product", "customer"] as const)("get_sales_summary by %s totals only B's sales", async (group_by) => {
    const r = await getSalesSummary(ctxOf(), { group_by, limit: 24 });
    expect(r.isError).toBeFalsy();
    const totals = (r.structuredContent as { totals: { orders: number; revenue: string } }).totals;
    expect(totals.orders).toBe(1);
    expect(Number(totals.revenue)).toBe(200);
    expectNoLeak(texts(r));
  });

  it("create_order can't use A's customer or A's product", async () => {
    const c = await createOrder(ctxOf(), { customer: "Secret Customer A", items: [{ product: "B Product", quantity: 1 }] });
    expect(c.isError).toBe(true);
    expectNoLeak(texts(c).replace('"Secret Customer A"', ""));
    const p = await createOrder(ctxOf(), { customer: "B Customer", items: [{ product: "Secret Product A", quantity: 1 }] });
    expect(p.isError).toBe(true);
    expectNoLeak(texts(p).replaceAll("Secret Product A", ""));
  });
});

describe("create_order writes into the caller's company only, all or nothing", () => {
  const ctx = (): TenantCtx => ({ orgId: B, connectionString: CONNECTOR_URL });

  it("creates the order and its lines in B, copying today's price", async () => {
    const r = await createOrder(ctx(), { customer: "b@example.com", items: [{ product: "b product", quantity: 3 }], order_date: "2025-05-06" });
    expect(r.isError).toBeFalsy();
    const order = (r.structuredContent as { order: { order_id: string; total: string } }).order;
    expect(order.order_id).toBe("SO-5002");
    expect(order.total).toBe("300.00");
    const rows = await owner.query("SELECT org_id, unit_price FROM order_items WHERE order_id = $1 AND org_id = ANY($2)", [order.order_id, [A, B]]);
    expect(rows.rows).toEqual([{ org_id: B, unit_price: "100.00" }]);
  });

  it("a failing line saves nothing at all", async () => {
    const before = await owner.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [B]);
    const r = await createOrder(ctx(), { customer: "B Customer", items: [{ product: "B Product", quantity: 1 }, { product: "No Such Thing", quantity: 1 }] });
    expect(r.isError).toBe(true);
    expect(texts(r)).toContain("Nothing was saved");
    const after = await owner.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [B]);
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });
});

// ---------------------------------------------------------------------------
// 3: raw SQL against every table, as mcp_connector.
// ---------------------------------------------------------------------------
describe.each(BUSINESS_TABLES)("table %s, as mcp_connector", (table) => {
  it("with NO company set, sees nothing", async () => {
    const n = await asConnector(null, async (c) => (await c.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n);
    expect(n).toBe(0);
  });

  it("as B, sees none of A's rows even when asking for them by org_id", async () => {
    const n = await asConnector(B, async (c) => (await c.query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [A])).rows[0].n);
    expect(n).toBe(0);
  });

  it("as B, can't UPDATE or DELETE A's rows (0 rows touched)", async () => {
    const touched = await asConnector(B, async (c) => {
      const u = await c.query(`UPDATE ${table} SET org_id = org_id WHERE org_id = $1`, [A]);
      const d = await c.query(`DELETE FROM ${table} WHERE org_id = $1`, [A]);
      return (u.rowCount ?? 0) + (d.rowCount ?? 0);
    });
    expect(touched).toBe(0);
  });

  it("as B, can't move its own row into A (WITH CHECK)", async () => {
    await expect(
      asConnector(B, (c) => c.query(`UPDATE ${table} SET org_id = $1 WHERE org_id = $2`, [A, B])),
    ).rejects.toThrow(/row-level security/);
  });

  it("can't TRUNCATE", async () => {
    await expect(asConnector(B, (c) => c.query(`TRUNCATE ${table} CASCADE`))).rejects.toThrow(/permission denied|not allowed/);
  });
});

describe("as B, can't INSERT a row for A (WITH CHECK)", () => {
  const inserts: [string, string][] = [
    ["categories", "INSERT INTO categories VALUES ($1, 77, 'x')"],
    ["products", "INSERT INTO products VALUES ($1, 77, 'x', 1, 1)"],
    ["customers", "INSERT INTO customers VALUES ($1, 77, 'x', 'x@example.com', 'x')"],
    ["orders", "INSERT INTO orders VALUES ($1, 'SO-7777', 1, '2025-01-01')"],
    ["order_items", "INSERT INTO order_items VALUES ($1, 'SO-1001', 99, 1, 1, 1)"],
  ];
  it.each(inserts)("%s", async (_t, statement) => {
    await expect(asConnector(B, (c) => c.query(statement, [A]))).rejects.toThrow(/row-level security/);
  });
});

// ---------------------------------------------------------------------------
// 4: the catalog. The gaps from lesson 19.10.
// ---------------------------------------------------------------------------
describe("the database's own settings", () => {
  it("row-level security is ENABLED and FORCED on every business table", async () => {
    const r = await owner.query(
      "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname = ANY($1)",
      [BUSINESS_TABLES]);
    expect(r.rows).toHaveLength(BUSINESS_TABLES.length);
    for (const row of r.rows) expect(row, row.relname).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });
  });

  it("every policy that lets the connector write has a WITH CHECK on app.tenant_id", async () => {
    const r = await owner.query(
      "SELECT tablename, policyname, cmd, qual, with_check FROM pg_policies WHERE schemaname = 'public' AND tablename = ANY($1)",
      [BUSINESS_TABLES]);
    const tables = new Set(r.rows.map((p) => p.tablename));
    expect([...tables].sort()).toEqual([...BUSINESS_TABLES].sort());
    for (const p of r.rows) {
      if (p.cmd !== "SELECT" && p.cmd !== "DELETE") expect(p.with_check ?? "", `${p.tablename}.${p.policyname}`).toContain("app.tenant_id");
      if (p.cmd !== "INSERT") expect(p.qual ?? "", `${p.tablename}.${p.policyname}`).toContain("app.tenant_id");
    }
  });

  it("the connector is not a superuser, has no BYPASSRLS, and inherits neither", async () => {
    const r = await owner.query(`
      SELECT bool_or(r.rolsuper) AS super, bool_or(r.rolbypassrls) AS bypass, bool_or(r.rolcreaterole OR r.rolcreatedb) AS creates
      FROM pg_roles r WHERE pg_has_role('mcp_connector', r.oid, 'MEMBER')`);
    expect(r.rows[0]).toEqual({ super: false, bypass: false, creates: false });
  });

  it("the connector can't change the schema", async () => {
    const r = await owner.query(
      "SELECT has_schema_privilege('mcp_connector', 'public', 'CREATE') AS pub, has_schema_privilege('mcp_connector', 'staging', 'CREATE') AS stg, has_database_privilege('mcp_connector', current_database(), 'CREATE') AS db");
    expect(r.rows[0]).toEqual({ pub: false, stg: false, db: false });
    await expect(asConnector(B, (c) => c.query("CREATE TABLE public.sneaky (x int)"))).rejects.toThrow(/permission denied/);
    await expect(asConnector(B, (c) => c.query("ALTER TABLE orders DISABLE ROW LEVEL SECURITY"))).rejects.toThrow(/must be owner/);
  });

  it("neither role may TRUNCATE a business table", async () => {
    const r = await owner.query(
      "SELECT t, has_table_privilege('mcp_connector', 'public.' || t, 'TRUNCATE') AS connector, has_table_privilege(current_user, 'public.' || t, 'TRUNCATE') AS owner FROM unnest($1::text[]) t",
      [BUSINESS_TABLES]);
    // A superuser ignores privileges, so the owner half only means something
    // where the owner is not one: on Neon (neondb_owner). CI's throwaway
    // Postgres connects as the superuser "postgres", so there only the
    // connector is checked here; the TRUNCATE below is still refused.
    const ownerIsSuper = (await owner.query("SELECT rolsuper FROM pg_roles WHERE rolname = current_user")).rows[0].rolsuper === true;
    for (const row of r.rows) expect(row, row.t).toMatchObject(ownerIsSuper ? { connector: false } : { connector: false, owner: false });
    await owner.query("BEGIN");
    await expect(owner.query("TRUNCATE orders CASCADE")).rejects.toThrow(/permission denied|not allowed/);
    await owner.query("ROLLBACK");
  });

  // Step 20: the Stripe webhook arrives with no tenant, so it may run exactly
  // two narrow lookups (migration 017). Each takes one Stripe id, returns one
  // org_id as text, and pins its search_path. Anything else is still refused.
  it("the connector can run only the two billing lookups as SECURITY DEFINER, and they return one org_id", async () => {
    const r = await owner.query(`
      SELECT n.nspname || '.' || p.proname AS fn, pg_get_function_result(p.oid) AS returns,
             pg_get_function_identity_arguments(p.oid) AS args, p.proconfig AS config
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND has_schema_privilege('mcp_connector', n.oid, 'USAGE')
        AND has_function_privilege('mcp_connector', p.oid, 'EXECUTE')
      ORDER BY 1`);
    expect(r.rows.map((x) => x.fn)).toEqual(["public.billing_company_for_session", "public.billing_company_for_subscription"]);
    for (const row of r.rows) {
      expect(row.returns).toBe("text");
      expect(row.args.split(",").length).toBe(1);
      expect(String(row.config ?? "")).toMatch(/search_path=/);
    }
  });

  it("the connector can't read a view that isn't security_invoker, or any materialized view", async () => {
    const r = await owner.query(`
      SELECT n.nspname || '.' || c.relname AS rel, c.relkind
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('v', 'm') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND has_schema_privilege('mcp_connector', n.oid, 'USAGE')
        AND has_table_privilege('mcp_connector', c.oid, 'SELECT')
        AND (c.relkind = 'm' OR NOT coalesce(c.reloptions @> ARRAY['security_invoker=true'], false))`);
    expect(r.rows).toEqual([]);
  });
});

describe("rows stay out of logs and errors", () => {
  it("a database error logs only its code, never the row values Postgres put in it", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const err = Object.assign(new Error('duplicate key value violates unique constraint "customers_org_id_email_key"'), {
      code: "23505",
      detail: "Key (org_id, email)=(org_x, secret-person@example.com) already exists.",
    });
    const result = dbError("creating the order", err);
    const logged = spy.mock.calls.flat().join(" ");
    spy.mockRestore();
    expect(logged).toContain("23505");
    expect(logged + texts(result)).not.toMatch(/secret-person|org_x|customers_org_id/);
  });
});
