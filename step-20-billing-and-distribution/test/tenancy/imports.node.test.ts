// Step 12: bulk imports through a queue, against REAL Postgres on the dev
// branch (row-level security lives in Postgres, so only Postgres can prove it).
//
// The queue itself is faked: bulk_import_orders sends into an array, and the
// test plays the queue by handing those messages to the consumer, which lets
// it deliver a message TWICE (at-least-once), remove or demote the user
// between batches, forge an envelope, and dead-letter a batch.
//
// Two companies, as in data.node.test.ts: SHOP (shared tier) and RETAIL
// (dedicated tier, its own database).
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant, type TenantCtx } from "../../src/db";
import { databaseFor } from "../../src/tenant-router";
import type { Role, TenantContext, TenantEnvelope } from "../../src/tenant";
import {
  BATCH_SIZE,
  DEAD_LETTER_REASON,
  getImportStatus,
  handleDeadLetter,
  handleImportMessage,
  parseCsv,
  readImportCsv,
  startImport,
  type ImportDeps,
  type ImportMessage,
} from "../../src/imports";
import { setting } from "../../scripts/env.mjs";

const run = randomBytes(4).toString("hex");
const SHOP = `imports_shop_${run}`;
const RETAIL = `imports_retail_${run}`;

const withDb = (url: string, db: string) => Object.assign(new URL(url), { pathname: `/${db}` }).href;
const OWNER_SHARED = setting("DATABASE_URL");
const OWNER_DEDICATED = withDb(OWNER_SHARED, "stockroom_enterprise");
const CONNECTOR_SHARED = setting("CONNECTOR_DATABASE_URL");
const env = {
  HYPERDRIVE: { connectionString: CONNECTOR_SHARED },
  HYPERDRIVE_ENTERPRISE: { connectionString: withDb(CONNECTOR_SHARED, "stockroom_enterprise") },
} as unknown as Env;

const tierOf = (orgId: string) =>
  orgId === RETAIL ? ({ tier: "dedicated", dbBinding: "HYPERDRIVE_ENTERPRISE" } as const) : ({ tier: "shared", dbBinding: null } as const);
const tenant = (orgId: string, userId = `admin_${orgId}`, role: Role = "admin"): TenantContext => ({ orgId, userId, role, ...tierOf(orgId), requestId: `req-${run}` });
const data = (orgId: string): TenantCtx => databaseFor(env, tenant(orgId));

// A fake membership table (D1 in the Worker). Tests change it mid-import.
const members = new Map<string, Role>();
const memberKey = (orgId: string, userId: string) => `${orgId}|${userId}`;
const deps: ImportDeps = {
  recheck: async (e: TenantEnvelope) => {
    const role = members.get(memberKey(e.orgId, e.userId));
    return role ? tenant(e.orgId, e.userId, role) : null;
  },
  dataFor: (ctx) => databaseFor(env, ctx),
  companyData: async (orgId) => data(orgId),
  planAllows: async () => true, // step 20: plan checks have their own tests (billing.node.test.ts)
};

/** A fake queue: remembers what was sent. */
function fakeQueue() {
  const sent: ImportMessage[] = [];
  return { sent, sendBatch: async (msgs: Iterable<{ body: ImportMessage }>) => void sent.push(...[...msgs].map((m) => m.body)) };
}

/** Starts an import as `ctx` and returns its id and the queued messages. */
async function start(ctx: TenantContext, csv: string) {
  const queue = fakeQueue();
  const r = await startImport(ctx, data(ctx.orgId), queue, { csv });
  expect(r.isError, r.content[0].text).toBeFalsy();
  return { importId: (r.structuredContent as { import_id: string }).import_id, messages: queue.sent };
}

const csvOf = (prefix: string, n: number, bad: Record<number, string> = {}) =>
  ["order_date,customer,product,quantity", ...Array.from({ length: n }, (_, i) => bad[i + 2] ?? `2026-11-0${(i % 9) + 1},${prefix} Customer,${prefix} Product,${(i % 5) + 1}`)].join("\n");

const status = async (ctx: TenantContext, importId: string) => {
  const r = await getImportStatus(ctx, data(ctx.orgId), { import_id: importId });
  return { r, s: (r.structuredContent as { imports?: Record<string, unknown>[] })?.imports?.[0] as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
};

async function orderCount(orgId: string): Promise<number> {
  const rows = await forTenant(data(orgId), (sql) => sql`SELECT count(*)::int AS n FROM orders WHERE org_id = ${orgId}`);
  return Number(rows[0].n);
}

async function seed(ownerUrl: string, org: string, prefix: string) {
  const c = new pg.Client({ connectionString: ownerUrl });
  await c.connect();
  try {
    await c.query("BEGIN");
    await c.query("INSERT INTO categories VALUES ($1, 1, $2)", [org, `${prefix} Category`]);
    await c.query("INSERT INTO products VALUES ($1, 1, $2, 1, 250.00)", [org, `${prefix} Product`]);
    await c.query("INSERT INTO customers VALUES ($1, 1, $2, $3, 'Karachi')", [org, `${prefix} Customer`, `${prefix.toLowerCase()}@example.com`]);
    await c.query("COMMIT");
  } finally {
    await c.end();
  }
}

async function cleanup(ownerUrl: string) {
  const c = new pg.Client({ connectionString: ownerUrl });
  await c.connect();
  try {
    for (const t of ["import_rows", "imports", "order_items", "orders", "customers", "products", "categories"]) {
      await c.query(`DELETE FROM ${t} WHERE org_id = ANY($1)`, [[SHOP, RETAIL]]);
    }
  } finally {
    await c.end();
  }
}

beforeAll(async () => {
  await seed(OWNER_SHARED, SHOP, "Shop");
  await seed(OWNER_DEDICATED, RETAIL, "Retail");
});
afterAll(async () => {
  await cleanup(OWNER_SHARED);
  await cleanup(OWNER_DEDICATED);
});

describe("reading the CSV (before anything is queued)", () => {
  it("parses quoted fields, escaped quotes and CRLF line endings", () => {
    expect(parseCsv('a,"b, c","say ""hi"""\r\n1,2,3\r\n')).toEqual([["a", "b, c", 'say "hi"'], ["1", "2", "3"]]);
  });

  it("refuses a wrong header, an empty file and too many rows, with a fix in the message", () => {
    expect(readImportCsv("date,customer,product,qty\n2026-01-01,a,b,1")).toMatchObject({ error: expect.stringContaining("order_date,customer,product,quantity") });
    // A company column is NOT accepted: the company always comes from the token.
    expect(readImportCsv("order_date,customer,product,quantity,company\n2026-01-01,a,b,1,other")).toHaveProperty("error");
    expect(readImportCsv("order_date,customer,product,quantity\n")).toMatchObject({ error: expect.stringContaining("no rows") });
    expect(readImportCsv(csvOf("X", 1001))).toMatchObject({ error: expect.stringContaining("limit is 1000") });
  });

  it("numbers rows by their line in the file (the header is line 1)", () => {
    const r = readImportCsv(csvOf("X", 3));
    expect("rows" in r && r.rows.map((x) => x.row)).toEqual([2, 3, 4]);
  });
});

describe.each([SHOP, RETAIL])("%s: an import from start to finish", (org) => {
  const prefix = org === SHOP ? "Shop" : "Retail";
  const admin = tenant(org);

  beforeAll(() => {
    members.set(memberKey(org, admin.userId), "admin");
  });

  it("a member (not an admin) can't start an import, and nothing is recorded", async () => {
    const r = await startImport(tenant(org, "member_x", "member"), data(org), fakeQueue(), { csv: csvOf(prefix, 2) });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("403 Forbidden");
  });

  it("saves good rows, records bad rows with a reason, and finishes", async () => {
    const before = await orderCount(org);
    const { importId, messages } = await start(
      admin,
      csvOf(prefix, 6, {
        3: `2026-02-30,${prefix} Customer,${prefix} Product,1`, // not a real date
        5: `2026-11-01,${prefix} Customer,No Such Product,2`, // unknown product
        6: `2026-11-01,${prefix} Customer,${prefix} Product,zero`, // bad quantity
      }),
    );
    expect(messages).toHaveLength(1);
    // Every message carries the tenant envelope, built from the verified context.
    expect(messages[0].envelope).toEqual({ orgId: org, userId: admin.userId, requestId: admin.requestId });

    const { s: queued } = await status(admin, importId);
    expect(queued).toMatchObject({ status: "queued", finished: false, rows_done: 0 });

    await handleImportMessage(deps, messages[0]);
    const { s, r } = await status(admin, importId);
    expect(s).toMatchObject({ status: "finished", finished: true, total_rows: 6, rows_done: 3, rows_failed: 3 });
    expect(s.failures.map((f: { row: number }) => f.row)).toEqual([3, 5, 6]);
    expect(r.content[0].text).toContain("row 3: Invalid order_date");
    expect(r.content[0].text).toContain('No product "No Such Product"');
    expect(await orderCount(org)).toBe(before + 3);
  });

  it("AT-LEAST-ONCE: the same batch delivered twice (even at the same moment) never makes a duplicate", async () => {
    const before = await orderCount(org);
    const { importId, messages } = await start(admin, csvOf(prefix, BATCH_SIZE + 10)); // 2 batches
    expect(messages).toHaveLength(2);
    await Promise.all([handleImportMessage(deps, messages[0]), handleImportMessage(deps, messages[0])]);
    expect(await orderCount(org)).toBe(before + BATCH_SIZE);
    await handleImportMessage(deps, messages[0]); // a retry, later
    expect(await orderCount(org)).toBe(before + BATCH_SIZE);
    await handleImportMessage(deps, messages[1]);
    await handleImportMessage(deps, messages[1]); // a repeat after it finished
    expect(await orderCount(org)).toBe(before + BATCH_SIZE + 10);
    expect((await status(admin, importId)).s).toMatchObject({ status: "finished", rows_done: BATCH_SIZE + 10, rows_failed: 0 });
  });

  it("AUTHORITY AT RUN TIME: a user removed mid-import -> the remaining batches are refused, not written", async () => {
    const leaver = tenant(org, `leaver_${org}`);
    members.set(memberKey(org, leaver.userId), "admin");
    const before = await orderCount(org);
    const { importId, messages } = await start(leaver, csvOf(prefix, BATCH_SIZE * 2 + 5)); // 3 batches
    await handleImportMessage(deps, messages[0]); // while still a member
    members.delete(memberKey(org, leaver.userId)); // removed from the company
    expect(await handleImportMessage(deps, messages[1])).toMatchObject({ outcome: "refused" });
    expect(await handleImportMessage(deps, messages[2])).toMatchObject({ outcome: "skipped" });
    expect(await orderCount(org)).toBe(before + BATCH_SIZE);
    const { s, r } = await status(leaver, importId);
    expect(s).toMatchObject({ status: "refused", finished: true, rows_done: BATCH_SIZE, rows_not_imported: BATCH_SIZE + 5 });
    expect(r.content[0].text).toContain("no longer a member");
  });

  it("AUTHORITY AT RUN TIME: an admin demoted to member mid-import -> refused", async () => {
    const demoted = tenant(org, `demoted_${org}`);
    members.set(memberKey(org, demoted.userId), "admin");
    const before = await orderCount(org);
    const { importId, messages } = await start(demoted, csvOf(prefix, 3));
    members.set(memberKey(org, demoted.userId), "member");
    expect(await handleImportMessage(deps, messages[0])).toMatchObject({ outcome: "refused" });
    expect(await orderCount(org)).toBe(before);
    expect((await status(demoted, importId)).s.reason).toContain("no longer a company admin");
  });

  it("DEAD-LETTER: a batch that ran out of retries is marked failed, so the import still finishes", async () => {
    const { importId, messages } = await start(admin, csvOf(prefix, BATCH_SIZE + 2));
    await handleImportMessage(deps, messages[1]); // batch 2 worked
    await handleDeadLetter(deps, messages[0]); // batch 1 never did
    await handleDeadLetter(deps, messages[0]); // and the DLQ may deliver twice too
    const { s } = await status(admin, importId);
    expect(s).toMatchObject({ status: "finished", rows_done: 2, rows_failed: BATCH_SIZE });
    expect(s.failures[0].reason).toBe(DEAD_LETTER_REASON);
    expect(s.more_failures).toBe(BATCH_SIZE - 10);
  });
});

describe("tenant isolation for imports", () => {
  const shopAdmin = tenant(SHOP);
  const retailAdmin = tenant(RETAIL);

  it("a message whose envelope names ANOTHER company can't write into the import's company", async () => {
    members.set(memberKey(SHOP, shopAdmin.userId), "admin");
    members.set(memberKey(RETAIL, retailAdmin.userId), "admin");
    const shopBefore = await orderCount(SHOP);
    const retailBefore = await orderCount(RETAIL);
    const { messages } = await start(shopAdmin, csvOf("Shop", 2));
    // Forged: SHOP's import id, but RETAIL's envelope. RETAIL can't see SHOP's import.
    const forged = { ...messages[0], envelope: { ...retailAdmin, requestId: "x" } };
    expect(await handleImportMessage(deps, forged)).toMatchObject({ outcome: "dropped" });
    expect(await handleDeadLetter(deps, forged)).toMatchObject({ outcome: "dropped" });
    expect(await orderCount(SHOP)).toBe(shopBefore);
    expect(await orderCount(RETAIL)).toBe(retailBefore);
  });

  it("a message whose envelope names another user of the same company is dropped", async () => {
    const { messages } = await start(shopAdmin, csvOf("Shop", 2));
    const other = { ...messages[0], envelope: { ...messages[0].envelope, userId: "someone_else" } };
    members.set(memberKey(SHOP, "someone_else"), "admin");
    expect(await handleImportMessage(deps, other)).toMatchObject({ outcome: "dropped" });
  });

  it("a CSV naming the other company's customer and product fails those rows; nothing crosses over", async () => {
    const retailBefore = await orderCount(RETAIL);
    const { importId, messages } = await start(shopAdmin, csvOf("Retail", 2)); // RETAIL's names, imported by SHOP
    await handleImportMessage(deps, messages[0]);
    const { s } = await status(shopAdmin, importId);
    expect(s).toMatchObject({ rows_done: 0, rows_failed: 2 });
    expect(await orderCount(RETAIL)).toBe(retailBefore);
  });

  it("get_import_status shows only your own imports: not the other company's, not a colleague's", async () => {
    const { importId } = await start(shopAdmin, csvOf("Shop", 1));
    const fromRetail = await getImportStatus(retailAdmin, data(RETAIL), { import_id: importId });
    expect(fromRetail.isError).toBe(true);
    const colleague = await getImportStatus(tenant(SHOP, "colleague"), data(SHOP), { import_id: importId });
    expect(colleague.isError).toBe(true);
    const list = await getImportStatus(retailAdmin, data(RETAIL), {});
    expect(JSON.stringify(list.structuredContent)).not.toContain(importId);
  });
});
