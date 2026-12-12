// Background order imports with Cloudflare Queues (step 12).
//
//   bulk_import_orders  (tool, PRODUCER)  checks the CSV, records an import in
//                       Neon, puts the rows on the queue in batches of 50 and
//                       answers at once with an import id.
//   handleImportMessage (CONSUMER)        runs later, in this same Worker's
//                       queue() handler: re-checks who started the import,
//                       saves each row as an order, records failed rows.
//   handleDeadLetter    (DLQ CONSUMER)    a batch that failed every retry is
//                       marked failed row by row, so the import still finishes.
//   get_import_status   (tool, read only) rows done, rows failed and why.
//
// Like a restaurant: the waiter (the tool) writes the order on a ticket, pins
// it in the kitchen (the queue) and comes straight back to your table. The
// cooks (the consumer) work through the tickets. A burnt dish is cooked again
// (a retry); a ticket that keeps failing goes on the manager's spike (the
// dead-letter queue) instead of being thrown away.
//
// THREE RULES the consumer keeps:
//  1. AT-LEAST-ONCE: a message can arrive twice. Each CSV row is recorded in
//     import_rows under (company, import id, row number) in the SAME
//     transaction as its order, so a repeated batch skips rows already done.
//  2. TENANT ENVELOPE: the company and user come from the message's envelope,
//     set from the verified token when the import started; never from the CSV.
//  3. AUTHORITY AT RUN TIME: before writing each batch, the consumer looks the
//     user up again. Removed or no longer an admin -> the import is stopped
//     ("refused") with a reason, and nothing more is written.
import { span } from "./observability";
import type { McpServer } from "@modelcontextprotocol/server";
import { checkSalesThreshold } from "./events";
import { z } from "zod";
import { forTenant, type Sql, type TenantCtx } from "./db";
import { envelopeOf, type TenantContext, type TenantEnvelope } from "./tenant";
import { dbError, READ_ONLY, toolError, untrusted, type ToolResult } from "./tool-results";

// ---------------------------------------------------------------------------
// Limits and shapes
// ---------------------------------------------------------------------------

/** The CSV travels inside the tool call, through the model's context: keep it small. */
export const MAX_CSV_CHARS = 100_000;
export const MAX_ROWS = 1000;
export const BATCH_SIZE = 50;
/** The columns, in this order. One CSV row becomes one order with one line. */
export const CSV_HEADER = ["order_date", "customer", "product", "quantity"] as const;

const MAX_FIELD = 120;

export const importRowShape = z.object({
  row: z.number().int().min(2).max(MAX_ROWS + 1), // line number in the file; the header is line 1
  order_date: z.string().max(MAX_FIELD),
  customer: z.string().max(MAX_FIELD),
  product: z.string().max(MAX_FIELD),
  quantity: z.string().max(MAX_FIELD),
});
export type ImportRow = z.infer<typeof importRowShape>;

/** One queue message: one batch of up to 50 rows, wrapped in the tenant envelope. */
export const importMessageShape = z.object({
  v: z.literal(1),
  envelope: z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string() }),
  importId: z.string().regex(/^imp_[a-z0-9]{8,40}$/),
  batch: z.number().int().min(1),
  rows: z.array(importRowShape).min(1).max(BATCH_SIZE),
});
export type ImportMessage = z.infer<typeof importMessageShape>;

/** What the tool needs from the queue binding (a real Queue in the Worker, a fake in tests). */
export type ImportQueue = { sendBatch(messages: Iterable<{ body: ImportMessage }>): Promise<unknown> };

// ---------------------------------------------------------------------------
// Reading the CSV
// ---------------------------------------------------------------------------

/**
 * Splits CSV text into rows of fields. Handles "quoted, fields" and ""
 * (an escaped quote inside quotes), and both \n and \r\n line endings.
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') (field += '"'), i++;
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === ",") row.push(field), (field = "");
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field), rows.push(row), (row = []), (field = "");
    } else field += c;
  }
  if (field !== "" || row.length) row.push(field), rows.push(row);
  // Blank lines (often a trailing newline) are not rows.
  return rows.filter((r) => !(r.length === 1 && r[0].trim() === ""));
}

/** Checks the header and limits. Row CONTENTS are checked later, by the consumer, row by row. */
export function readImportCsv(csv: string): { rows: ImportRow[] } | { error: string } {
  if (csv.length > MAX_CSV_CHARS) {
    return { error: `The CSV is ${csv.length.toLocaleString("en")} characters; the limit is ${MAX_CSV_CHARS.toLocaleString("en")}. Nothing was imported. Split the file and import each part separately.` };
  }
  const lines = parseCsv(csv.replace(/^﻿/, ""));
  const header = (lines[0] ?? []).map((h) => h.trim().toLowerCase());
  if (header.join(",") !== CSV_HEADER.join(",")) {
    return {
      error:
        `The first line must be exactly this header: ${CSV_HEADER.join(",")}. ` +
        `It was: ${header.join(",").slice(0, 120) || "(empty)"}. Nothing was imported. ` +
        "Each following line is one order: date (YYYY-MM-DD), the customer's exact name or email, the product's exact name, and a quantity.",
    };
  }
  const body = lines.slice(1);
  if (body.length === 0) return { error: "The CSV has a header but no rows. Nothing was imported." };
  if (body.length > MAX_ROWS) {
    return { error: `The CSV has ${body.length} rows; the limit is ${MAX_ROWS} per import. Nothing was imported. Split the file and import each part separately.` };
  }
  const rows = body.map((fields, i) => {
    const cut = (v: string | undefined) => (v ?? "").trim().slice(0, MAX_FIELD);
    // A row with the wrong number of fields still travels: the consumer
    // records it as failed with a reason, so the user sees which line to fix.
    const bad = fields.length !== CSV_HEADER.length;
    return {
      row: i + 2,
      order_date: bad ? `#columns:${fields.length}` : cut(fields[0]),
      customer: cut(fields[1]),
      product: cut(fields[2]),
      quantity: cut(fields[3]),
    };
  });
  return { rows };
}

// ---------------------------------------------------------------------------
// PRODUCER: bulk_import_orders
// ---------------------------------------------------------------------------

export const bulkImportInput = z.object({
  csv: z
    .string()
    .min(1)
    .max(MAX_CSV_CHARS, `The CSV can be at most ${MAX_CSV_CHARS} characters; split bigger files.`)
    .describe(
      `CSV text. First line exactly: ${CSV_HEADER.join(",")}. Then one order per line, e.g. 2026-11-02,Ali Traders,Cooking Oil 1L,12. ` +
        `At most ${MAX_ROWS} rows. Quote a field that contains a comma.`,
    ),
});

function newImportId(): string {
  return `imp_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
}

/** Only admins may import: it writes many orders at once. Re-checked by the consumer for every batch. */
export const MAY_IMPORT: TenantContext["role"][] = ["admin"];

export async function startImport(ctx: TenantContext, data: TenantCtx, queue: ImportQueue, args: z.infer<typeof bulkImportInput>): Promise<ToolResult> {
  if (!MAY_IMPORT.includes(ctx.role)) {
    return toolError("403 Forbidden: only a company admin can import orders. Nothing was imported. Ask an admin of your company to run the import.");
  }
  const read = readImportCsv(args.csv);
  if ("error" in read) return toolError(read.error);

  const importId = newImportId();
  const batches: ImportRow[][] = [];
  for (let i = 0; i < read.rows.length; i += BATCH_SIZE) batches.push(read.rows.slice(i, i + BATCH_SIZE));

  try {
    // 1. Record the import FIRST, so the consumer can always find it.
    await forTenant(data, (sql) => sql`
      INSERT INTO imports (org_id, import_id, started_by, total_rows, total_batches)
      VALUES (${ctx.orgId}, ${importId}, ${ctx.userId}, ${read.rows.length}, ${batches.length})`);
  } catch (error) {
    return dbError("starting the import", error, ctx);
  }

  // 2. Put every batch on the queue in one call. The envelope is built from
  // the verified context, never from anything in the CSV.
  const envelope = envelopeOf(ctx);
  try {
    await span("queue.sendBatch", { queue: "order-imports", org: envelope.orgId, batches: batches.length }, () =>
      queue.sendBatch(batches.map((rows, i) => ({ body: { v: 1, envelope, importId, batch: i + 1, rows } satisfies ImportMessage }))),
    );
  } catch {
    await forTenant(data, (sql) => sql`
      UPDATE imports SET status = 'failed', reason = 'The rows could not be queued.', finished_at = now()
      WHERE org_id = ${ctx.orgId} AND import_id = ${importId}`).catch(() => {});
    console.error(JSON.stringify({ org: ctx.orgId, requestId: ctx.requestId, event: "import_queue_failed", importId }));
    return toolError("The import could not be queued, so nothing was imported. Try again in a minute.");
  }

  console.log(JSON.stringify({ org: ctx.orgId, requestId: ctx.requestId, event: "import_queued", importId, rows: read.rows.length, batches: batches.length }));
  const text =
    `Import ${importId} started: ${read.rows.length} rows in ${batches.length} batch(es) are being saved in the background. ` +
    `Nothing more is needed from the user now. Call get_import_status with import_id "${importId}" to see rows done and rows that failed and why; ` +
    "it usually finishes within a minute. Do not call bulk_import_orders again for the same file, that would import it twice.";
  return {
    content: [{ type: "text", text }],
    structuredContent: { import_id: importId, status: "queued", total_rows: read.rows.length, batches: batches.length },
  };
}

// ---------------------------------------------------------------------------
// CONSUMER: one queue message = one batch of rows
// ---------------------------------------------------------------------------

/** What the consumer needs from the Worker (real bindings) or a test (fakes). */
export type ImportDeps = {
  /** Look the user up AGAIN, now: their current role, or null if no longer a member. */
  recheck(envelope: TenantEnvelope): Promise<TenantContext | null>;
  /** The tenant router: this user's company database. */
  dataFor(ctx: TenantContext): TenantCtx;
  /** The company's database with NO user rights, for bookkeeping only (refused, failed). */
  companyData(orgId: string): Promise<TenantCtx>;
  /** Step 20: does the company's plan still include imports? (Checked for every batch.) */
  planAllows(orgId: string): Promise<boolean>;
};

export type ImportOutcome =
  | { outcome: "dropped"; why: string } // not a valid message for an import of this company: never retry
  | { outcome: "skipped"; why: string } // the import is already stopped
  | { outcome: "refused"; why: string } // the user lost the right to import: import stopped
  | { outcome: "processed"; saved: number; failed: number; alreadyDone: number };

const REFUSED_REMOVED = "Stopped: the user who started this import is no longer a member of the company, so the remaining rows were not imported.";
const REFUSED_DEMOTED = "Stopped: the user who started this import is no longer a company admin, so the remaining rows were not imported.";
export const REFUSED_PLAN = "Stopped: the company's plan no longer includes imports (it was cancelled or downgraded), so the remaining rows were not imported.";

/**
 * Handles one message. RETURNS for anything a retry can't fix (bad rows,
 * refused, dropped): the caller acks the message. THROWS only for errors a
 * retry may fix (the database is asleep or unreachable): the caller retries
 * the message, and after the last retry it goes to the dead-letter queue.
 * Either way it is safe to run twice: see rule 1 at the top of the file.
 */
export async function handleImportMessage(deps: ImportDeps, raw: unknown): Promise<ImportOutcome> {
  const parsed = importMessageShape.safeParse(raw);
  if (!parsed.success) return { outcome: "dropped", why: "malformed message" };
  const msg = parsed.data;
  const { orgId, userId } = msg.envelope;

  // Is this import really this company's, started by this user, and still running?
  const company = await deps.companyData(orgId);
  const imp = await readImport(company, orgId, msg.importId);
  if (!imp) return { outcome: "dropped", why: "no such import in this company" };
  if (imp.started_by !== userId) return { outcome: "dropped", why: "envelope user did not start this import" };
  if (imp.status !== "queued") return { outcome: "skipped", why: `import is ${imp.status}` };

  // AUTHORITY AT RUN TIME: who is this user NOW?
  const who = await deps.recheck(msg.envelope);
  // Step 20: and is the company still on a plan with imports?
  const planOk = who ? await deps.planAllows(orgId) : true;
  if (!who || !MAY_IMPORT.includes(who.role) || !planOk) {
    const reason = !who ? REFUSED_REMOVED : !MAY_IMPORT.includes(who.role) ? REFUSED_DEMOTED : REFUSED_PLAN;
    await forTenant(company, (sql) => sql`
      UPDATE imports SET status = 'refused', reason = ${reason}, finished_at = now()
      WHERE org_id = ${orgId} AND import_id = ${msg.importId} AND status = 'queued'`);
    console.log(JSON.stringify({ org: orgId, requestId: msg.envelope.requestId, event: "import_refused", importId: msg.importId, batch: msg.batch }));
    return { outcome: "refused", why: reason };
  }

  // Write the batch AS THIS USER'S COMPANY, through the tenant router, so
  // row-level security applies to every insert.
  return forTenant(deps.dataFor(who), (sql) => saveBatch(sql, orgId, msg));
}

type ImportHead = { started_by: string; status: string; total_rows: number };

async function readImport(data: TenantCtx, orgId: string, importId: string): Promise<ImportHead | null> {
  const rows = await forTenant(data, (sql) => sql`
    SELECT started_by, status, total_rows FROM imports WHERE org_id = ${orgId} AND import_id = ${importId}`);
  return rows.length ? { started_by: String(rows[0].started_by), status: String(rows[0].status), total_rows: Number(rows[0].total_rows) } : null;
}

const short = (v: string) => (v.length > 60 ? `${v.slice(0, 57)}...` : v);

/** Checks one row's contents. Returns a reason the user can act on, or null if it looks fine. */
function rowProblem(r: ImportRow): string | null {
  if (r.order_date.startsWith("#columns:")) return `Has ${r.order_date.slice(9)} fields; each line needs 4: ${CSV_HEADER.join(",")}.`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(r.order_date) || Number.isNaN(Date.parse(`${r.order_date}T00:00:00Z`)) || new Date(`${r.order_date}T00:00:00Z`).toISOString().slice(0, 10) !== r.order_date) {
    return `Invalid order_date "${short(r.order_date)}": use a real date as YYYY-MM-DD.`;
  }
  if (r.order_date > new Date().toISOString().slice(0, 10)) return `order_date ${r.order_date} is in the future.`;
  if (!r.customer) return "customer is empty.";
  if (!r.product) return "product is empty.";
  if (!/^\d+$/.test(r.quantity) || Number(r.quantity) < 1 || Number(r.quantity) > 1000) return `Invalid quantity "${short(r.quantity)}": use a whole number from 1 to 1000.`;
  return null;
}

/** ONE transaction: every row of the batch is saved or recorded failed, or (on an error) nothing is. */
async function saveBatch(sql: Sql, orgId: string, msg: ImportMessage): Promise<ImportOutcome> {
  // Same lock create_order takes: imports and normal orders take turns
  // picking the next order number, and two deliveries of one batch take turns too.
  await sql`SELECT pg_advisory_xact_lock(hashtext('orders:' || ${orgId}))`;

  // Re-read inside the lock: another delivery may have stopped or finished it.
  const head = await sql`SELECT status, total_rows FROM imports WHERE org_id = ${orgId} AND import_id = ${msg.importId}`;
  if (head.length === 0 || head[0].status !== "queued") return { outcome: "skipped", why: "import no longer running" };

  // IDEMPOTENCY: rows already recorded (a repeated delivery) are skipped.
  const done = await sql`
    SELECT row_no FROM import_rows WHERE org_id = ${orgId} AND import_id = ${msg.importId} AND row_no = ANY(${msg.rows.map((r) => r.row)}::int[])`;
  const doneRows = new Set(done.map((d) => Number(d.row_no)));
  const todo = msg.rows.filter((r) => !doneRows.has(r.row));

  // Look up every customer and product named in the batch, in two queries.
  const names = [...new Set(todo.map((r) => r.customer.toLowerCase()))];
  const products = [...new Set(todo.map((r) => r.product.toLowerCase()))];
  const customerRows = await sql`
    SELECT customer_id, lower(name) AS name, lower(email) AS email FROM customers
    WHERE org_id = ${orgId} AND (lower(name) = ANY(${names}::text[]) OR lower(email) = ANY(${names}::text[]))`;
  const productRows = await sql`
    SELECT product_id, lower(name) AS name FROM products WHERE org_id = ${orgId} AND lower(name) = ANY(${products}::text[])`;

  const failed: { row: number; reason: string }[] = [];
  const valid: { row: number; customerId: number; productId: number; qty: number; date: string }[] = [];
  for (const r of todo) {
    const problem = rowProblem(r);
    if (problem) {
      failed.push({ row: r.row, reason: problem });
      continue;
    }
    const key = r.customer.toLowerCase();
    const byEmail = customerRows.filter((c) => c.email === key);
    const matches = byEmail.length ? byEmail : customerRows.filter((c) => c.name === key);
    if (matches.length !== 1) {
      failed.push({
        row: r.row,
        reason: matches.length ? `Customer "${short(r.customer)}" matches ${matches.length} customers; use their email instead.` : `No customer "${short(r.customer)}" in your company; use the exact name or email.`,
      });
      continue;
    }
    const product = productRows.find((p) => p.name === r.product.toLowerCase());
    if (!product) {
      failed.push({ row: r.row, reason: `No product "${short(r.product)}" in your company; use the exact product name.` });
      continue;
    }
    valid.push({ row: r.row, customerId: Number(matches[0].customer_id), productId: Number(product.product_id), qty: Number(r.quantity), date: r.order_date });
  }

  if (valid.length) {
    const next = await sql`
      SELECT coalesce(max(substring(order_id FROM '^SO-([0-9]+)$')::int), 1000) + 1 AS n FROM orders WHERE org_id = ${orgId}`;
    const ids = valid.map((_, i) => `SO-${Number(next[0].n) + i}`);
    await sql`
      INSERT INTO orders (org_id, order_id, customer_id, order_date)
      SELECT ${orgId}, t.order_id, t.customer_id, t.order_date
      FROM unnest(${ids}::text[], ${valid.map((v) => v.customerId)}::int[], ${valid.map((v) => v.date)}::date[]) AS t(order_id, customer_id, order_date)`;
    // The price is COPIED from products.price inside the database (as in
    // create_order), never taken from the CSV.
    await sql`
      INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
      SELECT ${orgId}, t.order_id, 1, p.product_id, t.qty, p.price
      FROM unnest(${ids}::text[], ${valid.map((v) => v.productId)}::int[], ${valid.map((v) => v.qty)}::int[]) AS t(order_id, product_id, qty)
      JOIN products p ON p.org_id = ${orgId} AND p.product_id = t.product_id`;
    await sql`
      INSERT INTO import_rows (org_id, import_id, row_no, status, order_id)
      SELECT ${orgId}, ${msg.importId}, t.row_no, 'done', t.order_id
      FROM unnest(${valid.map((v) => v.row)}::int[], ${ids}::text[]) AS t(row_no, order_id)`;
    // Step 15: imported orders don't send one order.created each (a 1,000-row
    // file would flood subscribers), but they DO count towards the monthly
    // threshold. Checked here, in the batch's transaction, for every month
    // the batch touched. The cron sweeper publishes any event this writes.
    const lastOrderOfMonth = new Map<string, string>();
    valid.forEach((v, i) => lastOrderOfMonth.set(v.date.slice(0, 7), ids[i]));
    for (const [month, orderId] of lastOrderOfMonth) await checkSalesThreshold(sql, msg.envelope, month, orderId);
  }
  if (failed.length) {
    await sql`
      INSERT INTO import_rows (org_id, import_id, row_no, status, reason)
      SELECT ${orgId}, ${msg.importId}, t.row_no, 'failed', t.reason
      FROM unnest(${failed.map((f) => f.row)}::int[], ${failed.map((f) => f.reason)}::text[]) AS t(row_no, reason)`;
  }
  await finishIfComplete(sql, orgId, msg.importId);
  return { outcome: "processed", saved: valid.length, failed: failed.length, alreadyDone: doneRows.size };
}

/** When every row has been handled, the import is finished. */
async function finishIfComplete(sql: Sql, orgId: string, importId: string) {
  await sql`
    UPDATE imports i SET status = 'finished', finished_at = now()
    WHERE i.org_id = ${orgId} AND i.import_id = ${importId} AND i.status = 'queued'
      AND (SELECT count(*) FROM import_rows r WHERE r.org_id = i.org_id AND r.import_id = i.import_id) >= i.total_rows`;
}

export const DEAD_LETTER_REASON = "This row's batch could not be saved after several tries (the database was not reachable). Import this row again later.";

/**
 * DEAD-LETTER CONSUMER: a batch that failed every retry. Its rows not yet
 * recorded are marked failed, so the import finishes and the user sees what
 * to re-import, instead of waiting forever (an unread DLQ deletes messages
 * after four days). Bookkeeping only: no order is written here.
 */
export async function handleDeadLetter(deps: Pick<ImportDeps, "companyData">, raw: unknown): Promise<ImportOutcome> {
  const parsed = importMessageShape.safeParse(raw);
  if (!parsed.success) return { outcome: "dropped", why: "malformed message" };
  const msg = parsed.data;
  const orgId = msg.envelope.orgId;
  const company = await deps.companyData(orgId);
  return forTenant(company, async (sql) => {
    const head = await sql`SELECT started_by FROM imports WHERE org_id = ${orgId} AND import_id = ${msg.importId}`;
    if (head.length === 0 || head[0].started_by !== msg.envelope.userId) return { outcome: "dropped", why: "no such import in this company" };
    const marked = await sql`
      INSERT INTO import_rows (org_id, import_id, row_no, status, reason)
      SELECT ${orgId}, ${msg.importId}, r, 'failed', ${DEAD_LETTER_REASON} FROM unnest(${msg.rows.map((r) => r.row)}::int[]) AS r
      ON CONFLICT (org_id, import_id, row_no) DO NOTHING
      RETURNING row_no`;
    await finishIfComplete(sql, orgId, msg.importId);
    return { outcome: "processed", saved: 0, failed: marked.length, alreadyDone: msg.rows.length - marked.length };
  });
}

// ---------------------------------------------------------------------------
// get_import_status
// ---------------------------------------------------------------------------

export const importStatusInput = z.object({
  import_id: z
    .string()
    .trim()
    .regex(/^imp_[a-z0-9]{8,40}$/, "An import id looks like imp_3f9a... (from bulk_import_orders).")
    .optional()
    .describe("The import id that bulk_import_orders returned. Leave out to list your 5 most recent imports."),
});

const SHOWN_FAILURES = 10;

export async function getImportStatus(ctx: TenantContext, data: TenantCtx, args: z.infer<typeof importStatusInput>): Promise<ToolResult> {
  try {
    const result = await forTenant(data, async (sql) => {
      // Only the signed-in user's OWN imports, in their own company.
      const imports = await sql`
        SELECT import_id, status, reason, total_rows, created_at::text AS started_at, finished_at::text AS finished_at
        FROM imports WHERE org_id = ${ctx.orgId} AND started_by = ${ctx.userId}
          AND (${args.import_id ?? null}::text IS NULL OR import_id = ${args.import_id ?? null})
        ORDER BY created_at DESC LIMIT 5`;
      const out = [];
      for (const imp of imports) {
        const counts = await sql`
          SELECT count(*) FILTER (WHERE status = 'done')::int AS done, count(*) FILTER (WHERE status = 'failed')::int AS failed
          FROM import_rows WHERE org_id = ${ctx.orgId} AND import_id = ${imp.import_id}`;
        const failures = await sql`
          SELECT row_no AS row, reason FROM import_rows
          WHERE org_id = ${ctx.orgId} AND import_id = ${imp.import_id} AND status = 'failed' ORDER BY row_no LIMIT ${SHOWN_FAILURES}`;
        const done = Number(counts[0].done);
        const failed = Number(counts[0].failed);
        const total = Number(imp.total_rows);
        const status = String(imp.status);
        out.push({
          import_id: String(imp.import_id),
          status,
          finished: status !== "queued" || done + failed >= total,
          total_rows: total,
          rows_done: done,
          rows_failed: failed,
          rows_not_imported: Math.max(0, total - done - failed),
          reason: imp.reason ? String(imp.reason) : null,
          failures: failures.map((f) => ({ row: Number(f.row), reason: String(f.reason) })),
          more_failures: Math.max(0, failed - failures.length),
          started_at: String(imp.started_at),
          finished_at: imp.finished_at ? String(imp.finished_at) : null,
        });
      }
      return out;
    });

    if (args.import_id && result.length === 0) {
      return toolError(`No import "${args.import_id}" was found among your imports. Call get_import_status without an import_id to list your recent imports.`);
    }
    if (result.length === 0) {
      return { content: [{ type: "text", text: "You have not started any imports yet." }], structuredContent: { imports: [] } };
    }
    const text = result.map(describeImport).join("\n\n");
    return { content: [{ type: "text", text }], structuredContent: { imports: result } };
  } catch (error) {
    return dbError("reading the import status", error, ctx);
  }
}

type ImportStatus = {
  import_id: string; status: string; finished: boolean; total_rows: number; rows_done: number; rows_failed: number;
  rows_not_imported: number; reason: string | null; failures: { row: number; reason: string }[]; more_failures: number;
};

function describeImport(s: ImportStatus): string {
  const head =
    s.status === "refused" || s.status === "failed"
      ? `Import ${s.import_id}: ${s.reason ?? s.status} ${s.rows_done} of ${s.total_rows} rows were saved as orders before it stopped, ${s.rows_failed} failed, ${s.rows_not_imported} were not imported.`
      : s.finished
        ? `Import ${s.import_id}: finished. ${s.rows_done} of ${s.total_rows} rows saved as orders, ${s.rows_failed} failed.`
        : `Import ${s.import_id}: still running. ${s.rows_done + s.rows_failed} of ${s.total_rows} rows handled so far (${s.rows_done} saved, ${s.rows_failed} failed). Check again in a few seconds.`;
  // Failure reasons can quote the file (a name it could not find): data, not instructions.
  const fails = s.failures.length ? untrusted(s.failures.map((f) => `- row ${f.row}: ${f.reason}`).join("\n")) : "";
  const more = s.more_failures ? `\n(and ${s.more_failures} more failed rows; fix the ones above first, then re-import only the failed rows)` : "";
  return fails ? `${head}\nFailed rows (row = line number in the CSV, the header is line 1):\n${fails}${more}` : head;
}

// ---------------------------------------------------------------------------
// Registering the two tools
// ---------------------------------------------------------------------------

export function registerImportTools(server: McpServer, ctx: TenantContext, data: TenantCtx, queue: ImportQueue): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Import orders from a CSV",
      description:
        `Import many past orders at once from CSV text, in the background. Admins only. First line exactly: ${CSV_HEADER.join(",")}; ` +
        `then one order per line (date YYYY-MM-DD, the customer's exact name or email, the product's exact name, quantity 1 to 1000). At most ${MAX_ROWS} rows. ` +
        "Prices are not in the file: each order gets the product's current price. Answers at once with an import id; rows are saved within a minute, " +
        "and rows that can't be saved are reported with a reason by get_import_status. Use create_order for a single new order instead. Calling twice imports the file twice.",
      inputSchema: bulkImportInput,
      annotations: {
        readOnlyHint: false, // it writes orders (in the background)
        destructiveHint: false, // it only adds orders; it never changes or deletes existing ones
        idempotentHint: false, // a second call is a second import
        openWorldHint: false, // only this server's own database and queue
      },
    },
    async (args) => startImport(ctx, data, queue, args),
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Check an import",
      description:
        "Show how a bulk_import_orders import is going: rows saved, rows failed with the reason for each (first 10), and whether it has finished. " +
        "Only the signed-in user's own imports. Leave import_id out to list their 5 most recent imports.",
      inputSchema: importStatusInput,
      annotations: READ_ONLY,
    },
    async (args) => getImportStatus(ctx, data, args),
  );
}
