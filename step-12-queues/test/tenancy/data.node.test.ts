// CROSS-TENANT DATA SUITE (book lesson 19.12), against REAL Postgres on the
// dev branch. Two companies:
//
//   SHOP  a shared-tier company: rows in the shared database (neondb), RLS
//   RETAIL a dedicated-tier company: rows in its OWN database
//          (stockroom_enterprise), reached through HYPERDRIVE_ENTERPRISE
//
// Every test acts as one company and tries to reach the other: guessed
// order ids, every data tool, a query with its WHERE removed, no company
// set at all, the settings cache keys, and a misrouted connection. Every
// attempt must fail. Each test also checks the company CAN see its own
// rows, so a query that sees nothing at all can't pass by accident.
//
// Runs in Node.js (vitest.matrix.config.ts) as part of `npm test`.
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant, type TenantCtx } from "../../src/db";
import { databaseFor, TenantRoutingError } from "../../src/tenant-router";
import { tenantKey, type TenantContext } from "../../src/tenant";
import { answerBusinessQuestion, describeSchema, QUESTION_NAMES } from "../../src/sales";
import { createOrder, getOrder, getSalesSummary, listOrders, openOrderForm } from "../../src/orders";
import { getCompanySettings, updateCompanySettings, type SettingsCache } from "../../src/company";
import { setting } from "../../scripts/env.mjs";

const run = randomBytes(4).toString("hex");
const SHOP = `tenancy_shop_${run}`;
const RETAIL = `tenancy_retail_${run}`;

const withDb = (url: string, db: string) => Object.assign(new URL(url), { pathname: `/${db}` }).href;
const OWNER_SHARED = setting("DATABASE_URL");
const OWNER_DEDICATED = withDb(OWNER_SHARED, "stockroom_enterprise");
const CONNECTOR_SHARED = setting("CONNECTOR_DATABASE_URL");
const CONNECTOR_DEDICATED = withDb(CONNECTOR_SHARED, "stockroom_enterprise");

// A fake Worker env with just the two Hyperdrive bindings the router reads.
const env = {
  HYPERDRIVE: { connectionString: CONNECTOR_SHARED },
  HYPERDRIVE_ENTERPRISE: { connectionString: CONNECTOR_DEDICATED },
} as unknown as Env;

const tenant = (orgId: string, role: "admin" | "member" = "admin"): TenantContext =>
  orgId === RETAIL
    ? { orgId, userId: `u_${orgId}`, role, tier: "dedicated", dbBinding: "HYPERDRIVE_ENTERPRISE", requestId: "test" }
    : { orgId, userId: `u_${orgId}`, role, tier: "shared", dbBinding: null, requestId: "test" };
const data = (orgId: string): TenantCtx => databaseFor(env, tenant(orgId));

// Words that exist only in one company. Seeing them anywhere else is a leak.
const SECRET = {
  [SHOP]: ["Shop Secret Customer", "Shop Secret Product", "SO-7101"],
  [RETAIL]: ["Retail Secret Customer", "Retail Secret Product", "SO-8201"],
};
const other = (org: string) => (org === SHOP ? RETAIL : SHOP);
const text = (r: { content: { text: string }[]; structuredContent?: unknown }) => r.content.map((c) => c.text).join("\n") + JSON.stringify(r.structuredContent ?? {});
const expectNoLeak = (org: string, output: string) => {
  for (const word of SECRET[other(org)]) expect(output, `${org} saw "${word}"`).not.toContain(word);
};

async function seed(ownerUrl: string, org: string, prefix: "Shop" | "Retail", orderId: string) {
  const c = new pg.Client({ connectionString: ownerUrl });
  await c.connect();
  try {
    await c.query("BEGIN");
    await c.query("INSERT INTO categories VALUES ($1, 1, $2)", [org, `${prefix} Category`]);
    await c.query("INSERT INTO products VALUES ($1, 1, $2, 1, 500.00)", [org, `${prefix} Secret Product`]);
    await c.query("INSERT INTO customers VALUES ($1, 1, $2, $3, 'Lahore')", [org, `${prefix} Secret Customer`, `${prefix.toLowerCase()}@example.com`]);
    await c.query("INSERT INTO orders VALUES ($1, $2, 1, '2025-08-01')", [org, orderId]);
    await c.query("INSERT INTO order_items VALUES ($1, $2, 1, 1, 3, 500.00)", [org, orderId]);
    await c.query("COMMIT");
  } finally {
    await c.end();
  }
}

async function cleanup(ownerUrl: string) {
  const c = new pg.Client({ connectionString: ownerUrl });
  await c.connect();
  try {
    for (const t of ["order_items", "orders", "customers", "products", "categories", "company_settings"]) {
      await c.query(`DELETE FROM ${t} WHERE org_id = ANY($1)`, [[SHOP, RETAIL]]);
    }
  } finally {
    await c.end();
  }
}

/** Raw SQL as mcp_connector, with a company set (or none), always rolled back. */
async function rawAs<T = Record<string, unknown>>(url: string, org: string | null, sql: string, params: unknown[] = []): Promise<T[]> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query("BEGIN");
    if (org !== null) await c.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
    return (await c.query(sql, params)).rows as T[];
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    await c.end();
  }
}

beforeAll(async () => {
  await seed(OWNER_SHARED, SHOP, "Shop", "SO-7101"); // shared tier -> shared database
  await seed(OWNER_DEDICATED, RETAIL, "Retail", "SO-8201"); // dedicated tier -> its own database
});

afterAll(async () => {
  await cleanup(OWNER_SHARED);
  await cleanup(OWNER_DEDICATED);
});

describe("the tenant router", () => {
  it("sends the shared company to the shared database and the dedicated one to its own", () => {
    expect(data(SHOP).connectionString).toBe(CONNECTOR_SHARED);
    expect(data(RETAIL).connectionString).toBe(CONNECTOR_DEDICATED);
  });

  it("fails closed: a dedicated company whose binding is missing gets an error, never the shared database", () => {
    const lost = { ...tenant(RETAIL), dbBinding: "HYPERDRIVE_NOT_CONFIGURED" };
    expect(() => databaseFor(env, lost)).toThrow(TenantRoutingError);
    const noBinding = { ...tenant(RETAIL), dbBinding: null };
    expect(() => databaseFor(env, noBinding)).toThrow(TenantRoutingError);
    const sneaky = { ...tenant(RETAIL), dbBinding: "BETTER_AUTH_SECRET" };
    expect(() => databaseFor(env, sneaky)).toThrow(TenantRoutingError);
  });

  it("the dedicated company's rows really live only in its own database", async () => {
    const inShared = await rawAs(OWNER_SHARED, null, "SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [RETAIL]);
    const inOwn = await rawAs(OWNER_DEDICATED, null, "SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [RETAIL]);
    expect(inShared[0]).toEqual({ n: 0 });
    expect(inOwn[0]).toEqual({ n: 1 });
  });
});

describe.each([SHOP, RETAIL])("acting as %s, through every data tool", (org) => {
  it("guessing the other company's order id finds nothing", async () => {
    const theirs = org === SHOP ? "SO-8201" : "SO-7101";
    const r = await getOrder(data(org), { order_id: theirs });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/was found in your company|not found/i);
    // The reply may repeat the id the caller typed, but nothing about the order.
    for (const word of SECRET[other(org)].slice(0, 2)) expect(text(r)).not.toContain(word);
  });

  it("its own order id works (so the test above can fail)", async () => {
    const mine = org === SHOP ? "SO-7101" : "SO-8201";
    const r = await getOrder(data(org), { order_id: mine });
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain(mine);
  });

  it("list_orders, get_sales_summary and describe_schema show only its own rows", async () => {
    const list = await listOrders(data(org), { limit: 25 });
    expect(text(list)).toContain(org === SHOP ? "SO-7101" : "SO-8201");
    expectNoLeak(org, text(list));
    for (const group_by of ["month", "product", "customer"] as const) {
      expectNoLeak(org, text(await getSalesSummary(data(org), { group_by, limit: 24 })));
    }
    const schema = await describeSchema(data(org));
    const tables = (schema.structuredContent as { tables: { table: string; rows_in_your_company: number }[] }).tables;
    for (const t of tables) expect(t.rows_in_your_company, t.table).toBe(1);
  });

  it("open_order_form (step 09) lists only its own customers and products, and won't pre-fill the other company's", async () => {
    const mine = org === SHOP ? "Shop" : "Retail";
    const theirs = org === SHOP ? "Retail" : "Shop";
    const form = await openOrderForm(data(org), {
      customer: `${theirs} Secret Customer`,
      items: [{ product: `${theirs} Secret Product`, quantity: 1 }, { product: `${mine} Secret Product`, quantity: 2 }],
    });
    expect(text(form)).toContain(`${mine} Secret Customer`);
    expectNoLeak(org, text(form));
    const prefill = (form.structuredContent as { prefill: { customer: string | null; items: { product: string }[] } }).prefill;
    expect(prefill.customer).toBeNull();
    expect(prefill.items).toEqual([{ product: `${mine} Secret Product`, quantity: 2 }]);
  });

  it.each(QUESTION_NAMES)("answer_business_question %s shows only its own data", async (question) => {
    expectNoLeak(org, text(await answerBusinessQuestion(data(org), { question, limit: 20 })));
  });

  it("create_order can't use the other company's customer or product", async () => {
    const theirs = org === SHOP ? "Retail" : "Shop";
    const r = await createOrder(data(org), {
      customer: `${theirs} Secret Customer`,
      items: [{ product: `${theirs} Secret Product`, quantity: 1 }],
      order_date: "2025-08-02",
    });
    expect(r.isError).toBe(true);
    // The customer check fails first; its reply lists only OUR customers.
    expect(text(r)).toContain(org === SHOP ? "Shop Secret Customer" : "Retail Secret Customer");
    expect(text(r)).not.toContain(`${theirs} Secret Product`);
    expect(text(r)).not.toContain(org === SHOP ? "SO-8201" : "SO-7101");
  });
});

describe("raw SQL as mcp_connector: the database itself refuses", () => {
  it("a query with its WHERE clause removed still returns only the company's own rows (RLS)", async () => {
    // The planted bug: "SELECT * FROM orders" with NO org filter.
    const rows = await rawAs<{ org_id: string }>(CONNECTOR_SHARED, SHOP, "SELECT org_id, order_id FROM orders");
    expect(rows.length).toBeGreaterThan(0);
    expect(new Set(rows.map((r) => r.org_id))).toEqual(new Set([SHOP]));
  });

  it("asking the shared database for the dedicated company's order by id finds nothing", async () => {
    const rows = await rawAs(CONNECTOR_SHARED, SHOP, "SELECT * FROM orders WHERE order_id = 'SO-8201'");
    expect(rows).toEqual([]);
  });

  it("a misrouted call (shared company pointed at the dedicated database) sees nothing there", async () => {
    // Even if the router had a bug, RLS inside the dedicated database still
    // keys on the company: SHOP has no rows there, so it sees none of RETAIL's.
    const rows = await rawAs(CONNECTOR_DEDICATED, SHOP, "SELECT * FROM orders");
    expect(rows).toEqual([]);
  });

  it("with no company set, both databases show nothing at all", async () => {
    expect(await rawAs(CONNECTOR_SHARED, null, "SELECT * FROM orders")).toEqual([]);
    expect(await rawAs(CONNECTOR_DEDICATED, null, "SELECT * FROM orders")).toEqual([]);
  });

  it("writing a row INTO the other company is refused (WITH CHECK)", async () => {
    await expect(rawAs(CONNECTOR_SHARED, SHOP, "INSERT INTO categories VALUES ($1, 77, 'Planted')", [RETAIL])).rejects.toThrow(/row-level security/);
    await expect(rawAs(CONNECTOR_SHARED, SHOP, "INSERT INTO company_settings (org_id, updated_by) VALUES ($1, 'x')", [RETAIL])).rejects.toThrow(/row-level security/);
  });

  it("a company can't read another company's settings row", async () => {
    await rawAs(OWNER_SHARED, null, "SELECT 1"); // warm-up
    const owner = new pg.Client({ connectionString: OWNER_SHARED });
    await owner.connect();
    try {
      await owner.query("INSERT INTO company_settings (org_id, currency, updated_by) VALUES ($1, 'AED', 'seed') ON CONFLICT (org_id) DO NOTHING", [`${RETAIL}_decoy`]);
      const seen = await rawAs(CONNECTOR_SHARED, SHOP, "SELECT * FROM company_settings");
      expect(seen.every((r) => (r as { org_id: string }).org_id === SHOP)).toBe(true);
    } finally {
      await owner.query("DELETE FROM company_settings WHERE org_id = $1", [`${RETAIL}_decoy`]);
      await owner.end();
    }
  });
});

describe("company settings and the KV cache", () => {
  // An in-memory stand-in for Workers KV that records every key it is asked for.
  const store = new Map<string, string>();
  const keysUsed: string[] = [];
  const cache: SettingsCache = {
    async get(k) { keysUsed.push(k); return store.get(k) ?? null; },
    async put(k, v) { keysUsed.push(k); store.set(k, v); },
    async delete(k) { keysUsed.push(k); store.delete(k); },
  };
  const deps = (org: string) => ({ data: data(org), cache });

  it("an admin's change is saved for their company only, and the other company keeps its own", async () => {
    const saved = await updateCompanySettings(deps(SHOP), tenant(SHOP), { currency: "USD", sales_threshold: 5000 });
    expect(saved.isError).toBeFalsy();
    const shop = await getCompanySettings(deps(SHOP), tenant(SHOP));
    const retail = await getCompanySettings(deps(RETAIL), tenant(RETAIL));
    expect(shop.structuredContent).toMatchObject({ currency: "USD", sales_threshold: 5000 });
    expect(retail.structuredContent).toMatchObject({ currency: "PKR" }); // the default, not SHOP's
  });

  it("every cache key starts with the company, so the two never share an entry", () => {
    expect(keysUsed.length).toBeGreaterThan(0);
    for (const k of keysUsed) expect(k).toMatch(new RegExp(`^org:(${SHOP}|${RETAIL}):settings$`));
    expect(store.has(tenantKey({ orgId: SHOP }, "settings"))).toBe(true);
    expect(store.has(tenantKey({ orgId: RETAIL }, "settings"))).toBe(true);
  });

  it("a poisoned cache entry under the OTHER company's key is never read", async () => {
    store.set(tenantKey({ orgId: RETAIL }, "settings"), JSON.stringify({ currency: "EUR", fiscal_year_start_month: 1, sales_threshold: 1 }));
    const shop = await getCompanySettings(deps(SHOP), tenant(SHOP));
    expect(shop.structuredContent).toMatchObject({ currency: "USD" });
  });

  it("a member can't change settings (403), and nothing is written", async () => {
    const r = await updateCompanySettings(deps(SHOP), tenant(SHOP, "member"), { currency: "GBP" });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("403 Forbidden");
    const after = await forTenant(data(SHOP), (sql) => sql`SELECT currency FROM company_settings WHERE org_id = ${SHOP}`);
    expect(after[0].currency).toBe("USD");
  });
});

// Step 11: submit_draft saves the draft's id with the order (migration 011),
// so a retried submit never makes a second order, and a draft id is only
// ever matched inside the caller's own company.
describe("submitting a draft is idempotent, per company", () => {
  it.each([SHOP, RETAIL])("%s: the same draft submitted twice (even at once) makes ONE order", async (org) => {
    const prefix = org === SHOP ? "Shop" : "Retail";
    const draftId = `draft-${run}-${org}`;
    const args = { customer: `${prefix} Secret Customer`, items: [{ product: `${prefix} Secret Product`, quantity: 2 }] };
    const [first, second] = await Promise.all([createOrder(data(org), args, { draftId }), createOrder(data(org), args, { draftId })]);
    const third = await createOrder(data(org), args, { draftId }); // a retry later
    const ids = [first, second, third].map((r) => (r.structuredContent as { order: { order_id: string } }).order.order_id);
    expect(new Set(ids).size).toBe(1);
    expect([first, second, third].filter((r) => (r.structuredContent as { order: { already_submitted: boolean } }).order.already_submitted)).toHaveLength(2);
    expect(text(third)).toContain("no second order was made");
    const rows = await forTenant(data(org), (sql) => sql`SELECT count(*)::int AS n FROM orders WHERE org_id = ${org} AND source_draft_id = ${draftId}`);
    expect(rows[0].n).toBe(1);
  });

  it("the other company using the SAME draft id gets its own order, never ours", async () => {
    const draftId = `draft-${run}-shared-id`;
    const shop = await createOrder(data(SHOP), { customer: "Shop Secret Customer", items: [{ product: "Shop Secret Product", quantity: 1 }] }, { draftId });
    const retail = await createOrder(data(RETAIL), { customer: "Retail Secret Customer", items: [{ product: "Retail Secret Product", quantity: 1 }] }, { draftId });
    expect((retail.structuredContent as { order: { already_submitted: boolean } }).order.already_submitted).toBe(false);
    expectNoLeak(RETAIL, text(retail));
    expectNoLeak(SHOP, text(shop));
  });
});
