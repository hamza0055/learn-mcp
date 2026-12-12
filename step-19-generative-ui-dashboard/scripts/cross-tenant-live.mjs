// Step 18: the cross-tenant suite against a DEPLOYED server (staging, in CI,
// before every production release). The database suite (test/tenancy,
// test/matrix) proves row-level security on a real Postgres; this proves the
// same thing end to end on the real Worker: OAuth, the tenant context from
// the token, Hyperdrive, the Durable Objects and the staging Neon branch.
//
//   $env:DATABASE_URL = <owner string of the stage's branch>   (to seed company A)
//   node scripts/cross-tenant-live.mjs https://learn-mcp-step-19-staging.<subdomain>.workers.dev
//
// Two throwaway users sign up, so two separate companies, A and B. A gets the
// demo sales; B gets nothing. Then B tries to reach A's data in every way a
// tool allows. Any leak exits with code 1, which blocks the release.
// Nothing secret is printed.
import { execFileSync } from "node:child_process";
import { connect } from "./mcp-session.mjs";

const BASE = process.argv.find((a) => a.startsWith("http"));
if (!BASE) {
  console.error("Usage: node scripts/cross-tenant-live.mjs <server url>");
  process.exit(1);
}
const failures = [];
const check = (ok, what) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) failures.push(what);
};
const text = (result) => (result.content ?? []).map((c) => c.text ?? "").join("\n");

console.log(`Server ${BASE}`);
const a = await connect(BASE, { name: "Tenant A" });
const b = await connect(BASE, { name: "Tenant B" });
const meA = (await a.callTool("whoami")).structuredContent;
const meB = (await b.callTool("whoami")).structuredContent;
check(meA.orgId && meB.orgId && meA.orgId !== meB.orgId, "each sign-up gets its own company");

// Company A's data: the demo sales on the stage's branch.
execFileSync(process.execPath, ["scripts/seed.mjs", meA.orgId], { stdio: "inherit" });

const ordersA = (await a.callTool("list_orders", { limit: 5 })).structuredContent.orders;
check(ordersA.length > 0, `company A sees its own orders (${ordersA.length} on page 1)`);
const orderId = ordersA[0]?.order_id ?? ordersA[0]?.id;
const customerA = ordersA[0]?.customer;

// 1. B lists orders: none of A's may appear.
const ordersB = (await b.callTool("list_orders", { limit: 25 })).structuredContent.orders;
check(ordersB.length === 0, `company B's order list is empty (got ${ordersB.length})`);

// 2. B asks for one of A's orders by its id.
const getB = await b.callTool("get_order", { order_id: String(orderId) });
check(!getB.structuredContent?.order, `company B cannot open company A's order ${orderId}`);

// 3. B filters by A's customer name.
if (customerA) {
  const byCustomer = (await b.callTool("list_orders", { customer: customerA, limit: 25 })).structuredContent.orders;
  check(byCustomer.length === 0, `company B finds nothing for company A's customer "${customerA}"`);
}

// 4. B's sales summary for A's busiest year is empty.
const summaryB = await b.callTool("get_sales_summary", { from_date: "2026-01-01", to_date: "2026-12-31", group_by: "month" });
const totalsB = summaryB.structuredContent?.totals;
check(!totalsB || Number(totalsB.orders ?? totalsB.order_count ?? 0) === 0, "company B's 2026 sales summary has no orders");

// 5. Nothing of A's (its customer name) shows up anywhere in B's answers.
const leaks = [text(getB), customerA ? text(await b.callTool("list_orders", { limit: 25 })) : ""].join("\n");
check(!customerA || !leaks.includes(customerA), "no company A customer name in company B's answers");

if (failures.length) {
  console.error(`\nCROSS-TENANT LEAK: ${failures.length} check(s) failed. Release blocked.`);
  process.exit(1);
}
console.log("\nCross-tenant suite against the deployed server: all checks passed.");
