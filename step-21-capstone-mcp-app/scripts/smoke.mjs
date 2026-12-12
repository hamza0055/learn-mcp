// Step 21: a quick smoke check of a DEPLOYED server, after every deploy
// (CI runs it after production; run it by hand after a rollback too):
//
//   node scripts/smoke.mjs https://learn-mcp-step-21.<subdomain>.workers.dev
//
// A fresh throwaway user signs up (its own empty company), then: the token
// works, the tools and the four screens are there, and a database tool
// answers (through Hyperdrive to Neon). Exit code 1 on any failure.
// Writes nothing to any real company. Nothing secret is printed.
import { connect } from "./mcp-session.mjs";

const BASE = process.argv.find((a) => a.startsWith("http"));
if (!BASE) {
  console.error("Usage: node scripts/smoke.mjs <server url>");
  process.exit(1);
}
const failures = [];
const check = (ok, what) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) failures.push(what);
};

const started = Date.now();
const s = await connect(BASE, { name: "Smoke Check" });
const me = (await s.callTool("whoami")).structuredContent;
check(Boolean(me?.orgId) && me.role === "manager", `sign-up and token work (role ${me?.role}, ${me?.stage} server)`);

const tools = await s.listTools();
check(tools.length === 21, `21 tools listed (got ${tools.length})`);
const screens = new Set(tools.map((t) => t._meta?.ui?.resourceUri).filter(Boolean));
check(screens.size === 4, `4 screens linked from tools (got ${screens.size})`);

const resources = (await s.listResources()).resources ?? [];
check(resources.filter((r) => r.uri.startsWith("ui://")).length === 4, "4 widget pages in resources/list");

const stock = await s.callTool("list_stock", {});
check(!stock.isError && stock.structuredContent?.total === 0, "list_stock reaches Neon (a new company has 0 products)");
const dash = await s.callTool("show_inventory_dashboard", { days: 7 });
check(!dash.isError && dash.structuredContent?.daily?.length === 7, "the dashboard answers with 7 days");

console.log(`\n${failures.length ? "SMOKE FAILED" : "Smoke check passed"} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
process.exit(failures.length ? 1 : 0);
