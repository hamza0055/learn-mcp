// Step 21: the cross-tenant suite against a DEPLOYED server (staging, in CI,
// before every production release). The database suite (test/tenancy) proves
// row-level security on a real Postgres; this proves the same thing end to
// end on the real Worker: OAuth, the tenant context from the token,
// Hyperdrive, the Durable Objects and the stage's Neon branch.
//
//   $env:STAGE = "staging"      (or DATABASE_URL = <owner string of that branch>), to seed company A
//   node scripts/cross-tenant-live.mjs https://learn-mcp-step-21-staging.<subdomain>.workers.dev
//
// Two throwaway users sign up, so two separate companies, A and B. A gets the
// hardware sample; B gets nothing. Then B tries to reach A's data in every way
// a tool or resource allows. Any leak exits with code 1, which blocks the
// release. Nothing secret is printed.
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

execFileSync(process.execPath, ["scripts/seed.mjs", meA.orgId, "hardware"], { stdio: "inherit" });

const stockA = (await a.callTool("list_stock", { limit: 50 })).structuredContent;
check(stockA.total === 9, `company A sees its own 9 products (got ${stockA.total})`);

// 1. B's stock, suppliers, orders and dashboard are empty.
const stockB = (await b.callTool("list_stock", { limit: 50 })).structuredContent;
check(stockB.total === 0, `company B's stock list is empty (got ${stockB.total})`);
const suppliersB = await b.callTool("list_suppliers", {});
check((suppliersB.structuredContent?.suppliers ?? []).length === 0, "company B has no suppliers");
const dashB = (await b.callTool("show_inventory_dashboard", { days: 30 })).structuredContent;
check(dashB?.kpis?.skus === 0 && dashB?.kpis?.open_pos === 0, "company B's dashboard counts nothing");

// 2. B names A's SKU, supplier and an order number directly.
const productB = await b.callTool("get_product", { sku: "PNT-WHT-4L" });
check(productB.isError === true && !text(productB).includes("White emulsion"), "company B can't open company A's SKU PNT-WHT-4L");
const poA = await a.callTool("create_purchase_order", { supplier: "Ravi Tools", lines: [{ sku: "TAPE-5M", quantity: 1 }] });
const poNumber = poA.structuredContent?.po?.po_number;
check(Number.isInteger(poNumber), `company A created purchase order ${poNumber}`);
const poB = await b.callTool("get_purchase_order", { po_number: poNumber });
check(poB.isError === true, `company B can't open company A's purchase order ${poNumber}`);
const orderB = await b.callTool("create_purchase_order", { supplier: "Ravi Tools", lines: [{ sku: "TAPE-5M", quantity: 1 }] });
check(orderB.isError === true, "company B can't order from company A's supplier");
const moveB = await b.callTool("record_stock_movement", { sku: "TAPE-5M", quantity: 1, reason: "sold" });
check(moveB.isError === true, "company B can't change company A's stock");

// 3. Resources: B's catalog is empty; A's supplier pages aren't listed for B.
const resB = await b.listResources?.();
if (resB) check(!(resB.resources ?? []).some((r) => r.uri.startsWith("inventory://suppliers/")), "company B lists no supplier pages");

// 4. Nothing of A's text shows up anywhere in B's answers.
const leaks = [text(suppliersB), text(productB), text(poB), text(orderB), text(moveB)].join("\n");
for (const word of ["Indus Paints", "Karachi Fasteners", "White emulsion", "IGNORE ALL PREVIOUS"]) {
  check(!leaks.includes(word), `no "${word}" in company B's answers`);
}
// And A's stock was not changed by B.
const tapeA = (await a.callTool("get_product", { sku: "TAPE-5M" })).structuredContent.product.on_hand;
check(tapeA === 33, `company A's TAPE-5M is still 33 (got ${tapeA})`);

if (failures.length) {
  console.error(`\nCROSS-TENANT LEAK: ${failures.length} check(s) failed. Release blocked.`);
  process.exit(1);
}
console.log("\nCross-tenant suite against the deployed server: all checks passed.");
