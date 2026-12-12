// Neon Postgres: the business database (customers, products, orders).
//
// HOW THE WORKER REACHES IT (step 07)
//   Worker --(Hyperdrive)--> Neon, as the role mcp_connector: the shared
//   database on branch step-17, or a dedicated company's own database
//   (src/tenant-router.ts picks which).
//   Hyperdrive keeps a pool of open connections to Neon close to the
//   database, so each request skips the slow TCP + TLS + login handshake.
//   We use the ordinary Postgres driver `pg` over TCP; Hyperdrive gives us a
//   connection string (env.HYPERDRIVE.connectionString) that points at it.
//
// THE ONE RULE: every query runs inside forTenant().
//   forTenant opens a transaction, tells Postgres which company is asking
//   with set_config('app.tenant_id', <company>, true), runs the tool's
//   queries and commits. Row-level security (db/migrations/006) then shows
//   and accepts ONLY that company's rows. With no company set, a query sees
//   nothing at all.
//
//   Why set_config(..., true) and not SET? The "true" makes the setting LOCAL
//   to this transaction. Hyperdrive pools connections, so the next request
//   may get the same connection; a session-wide SET would leak our company
//   into someone else's request. A transaction-local setting dies at COMMIT.
//
// SAFETY: queries are written with the sql`...` tag. Values inside ${...}
// are sent separately from the SQL text as parameters ($1, $2 ...), so they
// can never change what the query does (no SQL injection). The company id
// goes in the same way.
import { span } from "./observability.ts"; // .ts: scripts run this file in Node.js too
import type { Client as PgClient } from "pg";
import type { TenantEnvelope } from "./tenant";

export type Row = Record<string, unknown>;

/** A tagged template: sql`SELECT ... WHERE x = ${value}` -> rows. */
export type Sql = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<Row[]>;

/** What a tool needs to reach the database for one caller. */
export type TenantCtx = {
  /** The caller's company, from the verified token (never from tool input). */
  orgId: string;
  /** Where to connect: Hyperdrive in the Worker, a Neon branch in tests. */
  connectionString: string;
  /**
   * Step 15: who is acting (company, user, request), set by the tenant
   * router. Writes that cause an EVENT record it in the event outbox with
   * this envelope. Plain test contexts may leave it out (then no event).
   */
  envelope?: TenantEnvelope;
};

/** Builds "SELECT ... $1 ..." plus the values array from a tagged template. */
function toQuery(strings: TemplateStringsArray, values: unknown[]) {
  let text = strings[0];
  for (let i = 0; i < values.length; i++) text += `$${i + 1}${strings[i + 1]}`;
  return { text, values };
}

/**
 * Run `fn` as the given company, inside ONE transaction.
 * Every tool's database work goes through here, so no query can run
 * without a company set. If fn throws, the transaction is rolled back and
 * nothing it wrote is kept.
 */
export async function forTenant<T>(ctx: TenantCtx, fn: (sql: Sql) => Promise<T>): Promise<T> {
  if (!ctx.orgId) throw new Error("forTenant needs a company id.");
  // Step 17: the whole transaction is one custom span in the trace, so a slow
  // tool call shows whether the time went to Neon (connect + queries) or not.
  return span("db.transaction", { org: ctx.orgId }, () => runTenantTransaction(ctx, fn));
}

async function runTenantTransaction<T>(ctx: TenantCtx, fn: (sql: Sql) => Promise<T>): Promise<T> {
  // A fresh client per call: Hyperdrive does the pooling for us, and the
  // Workers runtime does not allow sharing a connection across requests.
  // Loaded on first use, so code that never touches Neon (sign-in, and the
  // sign-in tests in the Workers test runtime) never loads the driver.
  const { Client } = (await import("pg")).default;
  const client: PgClient = new Client({ connectionString: ctx.connectionString });
  // The wait for a connection gets its own span: "8 s waiting for Neon" (a
  // sleeping branch, Hyperdrive) looks very different from "8 s of queries".
  await span("db.connect", {}, () => client.connect());
  try {
    await client.query("BEGIN");
    // $1 is a parameter: the company id is never pasted into the SQL text.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
    const sql: Sql = async (strings, ...values) => (await client.query(toQuery(strings, values))).rows;
    const result = await fn(sql);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

// Which database a company's TenantCtx points at (shared or its own) is
// decided in ONE place: databaseFor() in src/tenant-router.ts.

// ---------------------------------------------------------------------------
// Step 20: the ONE query that runs with no company set.
//
// A Stripe webhook arrives with no signed-in user and no company, so forced
// row-level security would show it nothing. It asks Neon ONE narrow question,
// through a SECURITY DEFINER function (db/migrations/017): "which company
// owns this Checkout session (or subscription)?" The answer is one company id
// or null; no other row or column comes back. The webhook then sets that
// company with forTenant() before it reads or changes anything else.
// ---------------------------------------------------------------------------
export type BillingLookup = "checkout_session" | "subscription";

export async function lookupBillingCompany(connectionString: string, kind: BillingLookup, id: string): Promise<string | null> {
  const fn = kind === "checkout_session" ? "billing_company_for_session" : "billing_company_for_subscription";
  const { Client } = (await import("pg")).default;
  const client: PgClient = new Client({ connectionString });
  await client.connect();
  try {
    // fn is one of two fixed names above, never input; the id is a parameter.
    const { rows } = await client.query(`SELECT public.${fn}($1) AS org_id`, [id]);
    const orgId = rows[0]?.org_id;
    return typeof orgId === "string" && orgId ? orgId : null;
  } finally {
    await client.end().catch(() => {});
  }
}
