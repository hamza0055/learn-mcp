// A smoke test of the RUNNING Worker, the way Claude uses it: sign up a new
// user through the full OAuth flow, then call the order tools over /mcp.
//
//   npm run dev                       (in one terminal: wrangler dev on :8788)
//   node scripts/smoke.mjs            (in another; default http://localhost:8788)
//   node scripts/smoke.mjs --seed     also copies the demo sales into the new
//                                     user's company on the dev branch first
//   node scripts/smoke.mjs --seed --embed standard
//                                     step 08: also loads the "standard" policies
//                                     (bge-m3) and checks search by meaning
//   (for the deployed Worker, pass its URL and set $env:DATABASE_URL to the
//    production branch's owner string, so seed/embed write where it reads)
//
// It needs no secrets; the user it creates is a throwaway test user.
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";

const BASE = process.argv.find((a) => a.startsWith("http")) ?? "http://localhost:8788";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const b64url = (buf) => buf.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

function signedQuery(url) {
  const names = new Set(url.searchParams.getAll("ba_param"));
  const out = new URLSearchParams();
  for (const [k, v] of url.searchParams) if (k === "sig" || k === "ba_param" || names.has(k)) out.append(k, v);
  return out.toString();
}

async function call(path, init = {}) {
  const res = await fetch(`${BASE}${path}`, { redirect: "manual", ...init });
  if (res.status >= 400) throw new Error(`${path} -> ${res.status} ${await res.text()}`);
  return res;
}

// 1. Sign up and connect, like an MCP client.
const reg = await (await call("/api/auth/oauth2/register", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ client_name: "Smoke test", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
})).json();
const verifier = randomUUID() + randomUUID();
const authorize = new URLSearchParams({
  response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, scope: "openid profile email offline_access stockroom:read stockroom:write stockroom:admin",
  state: "smoke", code_challenge: b64url(createHash("sha256").update(verifier).digest()), code_challenge_method: "S256", resource: `${BASE}/mcp`,
});
const authRes = await call(`/api/auth/oauth2/authorize?${authorize}`);
// Browsers get a 302; Node's fetch looks like a CORS request, so we get JSON {url}.
const signInUrl = new URL(authRes.status === 302 ? authRes.headers.get("location") : (await authRes.json()).url, BASE);
const email = `smoke-${randomUUID().slice(0, 8)}@example.com`;
const signUp = await call("/api/auth/sign-up/email", {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json", origin: BASE },
  body: JSON.stringify({ name: "Smoke", email, password: `pw-${randomUUID()}`, oauth_query: signedQuery(signInUrl) }),
});
const cookie = signUp.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
const consentUrl = new URL((await signUp.json()).url, BASE);
const consent = await (await call("/api/auth/oauth2/consent", {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json", cookie, origin: BASE },
  body: JSON.stringify({ accept: true, oauth_query: signedQuery(consentUrl) }),
})).json();
const code = new URL(consent.url).searchParams.get("code");
const token = await (await call("/api/auth/oauth2/token", {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: reg.client_id, code_verifier: verifier, resource: `${BASE}/mcp` }),
})).json();

// 2. Call tools over /mcp.
let id = 0;
async function tool(name, args = {}) {
  const res = await call("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token.access_token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await res.text();
  const json = body.startsWith("{") ? body : body.split("\n").find((l) => l.startsWith("data: ")).slice(6);
  return JSON.parse(json).result;
}

const me = (await tool("whoami")).structuredContent;
console.log(`Signed up ${email}, company ${me.orgId}`);
if (process.argv.includes("--seed")) execFileSync(process.execPath, ["scripts/seed.mjs", me.orgId], { stdio: "inherit" });
const policySet = process.argv.includes("--embed") ? process.argv[process.argv.indexOf("--embed") + 1] : undefined;
if (policySet) execFileSync(process.execPath, ["scripts/embed.mjs", me.orgId, "--policies", policySet], { stdio: "inherit" });

const show = (label, r) => console.log(`\n--- ${label}${r.isError ? " (error)" : ""}\n${r.content[0].text.split("\n").slice(0, 8).join("\n")}`);
const page1 = await tool("list_orders", { limit: 3 });
show("list_orders, page 1", page1);
if (page1.structuredContent?.next_cursor) show("list_orders, page 2", await tool("list_orders", { limit: 3, cursor: page1.structuredContent.next_cursor }));
show("get_sales_summary by month, 2026 Q1", await tool("get_sales_summary", { group_by: "month", from_date: "2026-01-01", to_date: "2026-03-31" }));
show("create_order", await tool("create_order", { customer: "Hamid Kiryana", items: [{ product: "Cooking Oil 1L", quantity: 2 }] }));

if (policySet) {
  show("search_sales_policy (answered, cited)", await tool("search_sales_policy", { question: "Can I give 15% off to a shop ordering for the first time?" }));
  show("search_sales_policy (must abstain)", await tool("search_sales_policy", { question: "What time does the warehouse open on Sundays?" }));
  show("find_products by meaning", await tool("find_products", { query: "something for keeping vaccines cold" }));
  show("find_products by code", await tool("find_products", { query: "price of SR-HALD-200" }));
}

// Step 11: a draft order over several calls, submitted (twice: the second
// finds nothing left to submit), then the write-tool rate limit.
if (process.argv.includes("--draft")) {
  show("add_to_draft (1)", await tool("add_to_draft", { items: [{ product: "Cooking Oil 1L", quantity: 2 }] }));
  show("add_to_draft (2, customer)", await tool("add_to_draft", { customer: "Hamid Kiryana", items: [{ product: "Cooking Oil 1L", quantity: 1 }] }));
  show("view_draft", await tool("view_draft"));
  show("submit_draft", await tool("submit_draft"));
  show("view_draft after submit", await tool("view_draft"));
  let refused;
  for (let i = 1; i <= 25 && !refused; i++) {
    const r = await tool("add_to_draft", { items: [{ product: "Sugar 1kg", quantity: 1 }] });
    if (r.isError) refused = { i, r };
  }
  if (refused) show(`write call ${refused.i} this minute`, refused.r);
  else console.log("\n--- rate limit was NOT reached in 25 calls");
  await tool("clear_draft").catch(() => {});
}

// Step 12: a bulk import through the queue. Sends samples/orders-import-sample.csv
// (12 rows, 5 of them wrong on purpose), then checks get_import_status every
// 3 seconds until the queue consumer has handled every row.
if (process.argv.includes("--import")) {
  const { readFileSync } = await import("node:fs");
  const csv = readFileSync(new URL("../samples/orders-import-sample.csv", import.meta.url), "utf8");
  const started = await tool("bulk_import_orders", { csv });
  show("bulk_import_orders", started);
  const importId = started.structuredContent?.import_id;
  for (let i = 0; importId && i < 40; i++) {
    const s = await tool("get_import_status", { import_id: importId });
    if (s.structuredContent?.imports?.[0]?.finished || i === 39) {
      show(`get_import_status after ~${i * 3} s`, s);
      console.log(s.content[0].text.split("\n").slice(8).join("\n"));
      break;
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
}

// Step 13: a year-end sales report through the Workflow. Starts it, checks
// get_report_status every 3 seconds until it waits for approval, approves it
// (the smoke user is the admin of its own new company), then checks until it
// is published.
//   node scripts/smoke.mjs <url> --seed --report 2026
if (process.argv.includes("--report")) {
  const year = Number(process.argv[process.argv.indexOf("--report") + 1]) || new Date().getUTCFullYear();
  const started = await tool("start_sales_report", { year });
  show("start_sales_report", started);
  const runId = started.structuredContent?.run_id;
  const waitFor = async (want) => {
    for (let i = 0; runId && i < 60; i++) {
      const s = await tool("get_report_status", { run_id: runId });
      const status = s.structuredContent?.reports?.[0]?.status;
      if (status === want || ["refused", "expired", "failed"].includes(status) || i === 59) return show(`get_report_status after ~${i * 3} s`, s), status;
      await new Promise((r) => setTimeout(r, 3000));
    }
  };
  if ((await waitFor("awaiting_approval")) === "awaiting_approval") {
    show("approve_report", await tool("approve_report", { run_id: runId }));
    await waitFor("published");
  }
}

// Step 14: the same report as an MCP TASK, spoken the way a Tasks client
// speaks (protocol 2026-07-28, the Tasks capability in every request's _meta):
//   --task             a 12-month report: task handle at once, tasks/get until done
//   --task long        an 18-month report: it asks (input_required), we answer
//                      yes with tasks/update, then tasks/get until done
//   --task cancel      an 18-month report, cancelled with tasks/cancel while it asks
//   node scripts/smoke.mjs <url> --seed --task long
if (process.argv.includes("--task")) {
  const mode = process.argv[process.argv.indexOf("--task") + 1];
  const TASKS = "io.modelcontextprotocol/tasks";
  const modern = async (method, params, name) => {
    const _meta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "smoke", version: "1" },
      "io.modelcontextprotocol/clientCapabilities": { extensions: { [TASKS]: {} } },
    };
    const res = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token.access_token}`,
        "mcp-protocol-version": "2026-07-28", "mcp-method": method, ...(name ? { "mcp-name": name } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params: { ...params, _meta } }),
    });
    const body = await res.text();
    const json = body.startsWith("{") ? body : body.split("\n").find((l) => l.startsWith("data: ")).slice(6);
    return JSON.parse(json);
  };
  const brief = (t) => JSON.stringify({ ...t, result: t.result ? "(report)" : undefined, inputRequests: t.inputRequests ? Object.keys(t.inputRequests) : undefined, _meta: undefined });
  const discover = await modern("server/discover", {});
  console.log(`\n--- server/discover: tasks extension ${discover.result?.capabilities?.extensions?.[TASKS] ? "declared" : "MISSING"}`);
  const long = mode === "long" || mode === "cancel";
  const args = long ? { year: 2025, from_month: 7, months: 18 } : { year: new Date().getUTCFullYear() };
  const created = (await modern("tools/call", { name: "generate_sales_report", arguments: args }, "generate_sales_report")).result;
  console.log(`\n--- generate_sales_report -> ${brief(created)}`);
  const taskId = created?.taskId;
  for (let i = 0; taskId && i < 60; i++) {
    const t = (await modern("tasks/get", { taskId }, taskId)).result;
    console.log(`tasks/get after ~${i * 3} s: ${t.status}${t.statusMessage ? ` (${t.statusMessage})` : ""}`);
    if (t.status === "input_required") {
      const form = Object.values(t.inputRequests)[0];
      console.log(`  form: ${form.params.message}`);
      if (mode === "cancel") {
        console.log(`--- tasks/cancel -> ${JSON.stringify((await modern("tasks/cancel", { taskId }, taskId)).result)}`);
      } else {
        const key = Object.keys(t.inputRequests)[0];
        const r = await modern("tasks/update", { taskId, inputResponses: { [key]: { action: "accept", content: { confirm: true } } } }, taskId);
        console.log(`--- tasks/update (yes) -> ${JSON.stringify(r.result ?? r.error)}`);
      }
    }
    if (["completed", "failed", "cancelled"].includes(t.status)) {
      if (t.result) console.log(t.result.content[0].text.split("\n").slice(0, 4).join("\n"));
      break;
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
}

// Step 15: EVENTS. Polls the Events extension, makes both events happen and
// checks they arrived, by poll and through the list_recent_events fallback.
//   node scripts/smoke.mjs <url> --seed --events
// (sets this throwaway company's monthly threshold to 1, so its first order
// this month crosses it)
if (process.argv.includes("--events")) {
  const EVENTS = "io.modelcontextprotocol/events";
  const modern = async (method, params, name) => {
    const _meta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "smoke", version: "1" },
      "io.modelcontextprotocol/clientCapabilities": { extensions: { [EVENTS]: {} } },
    };
    const res = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token.access_token}`,
        "mcp-protocol-version": "2026-07-28", "mcp-method": method, ...(name ? { "mcp-name": name } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params: { ...params, _meta } }),
    });
    const body = await res.text();
    const json = body.startsWith("{") ? body : body.split("\n").find((l) => l.startsWith("data: ")).slice(6);
    return JSON.parse(json);
  };
  const discover = await modern("server/discover", {});
  console.log(`\n--- server/discover: events extension ${discover.result?.capabilities?.extensions?.[EVENTS] ? "declared" : "MISSING"}`);
  const list = await modern("events/list", {});
  console.log(`--- events/list: ${list.result.events.map((e) => `${e.name} [${e.delivery}]`).join(", ")}`);
  const start = {};
  for (const name of ["order.created", "sales.threshold_reached"]) {
    start[name] = (await modern("events/poll", { name, arguments: {}, cursor: null }, name)).result.cursor;
  }
  console.log(`--- events/poll with cursor null (start from now): ${JSON.stringify(start)}`);
  show("update_company_settings monthly_sales_threshold 1", await tool("update_company_settings", { monthly_sales_threshold: 1 }));
  show("create_order (both events happen)", await tool("create_order", { customer: "Hamid Kiryana", items: [{ product: "Cooking Oil 1L", quantity: 1 }] }));
  for (const name of ["order.created", "sales.threshold_reached"]) {
    const r = (await modern("events/poll", { name, arguments: {}, cursor: start[name] }, name)).result;
    console.log(`--- events/poll ${name}: ${r.events.length} event(s) ${JSON.stringify(r.events.map((e) => ({ eventId: e.eventId, data: e.data })))} cursor ${r.cursor}`);
    const again = (await modern("events/poll", { name, arguments: {}, cursor: r.cursor }, name)).result;
    console.log(`    poll again with the new cursor: ${again.events.length} event(s) (nothing twice)`);
  }
  show("list_recent_events (the fallback tool)", await tool("list_recent_events", {}));
  const push = await modern("events/stream", { name: "order.created", arguments: {}, cursor: null }, "order.created");
  console.log(`\n--- events/stream (push): ${JSON.stringify(push.error)}`);
  const secret = `whsec_${randomBytes(32).toString("base64")}`;
  const bad = await modern("events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "webhook", url: "https://169.254.169.254/latest", secret }, cursor: null }, "order.created");
  console.log(`--- events/subscribe to a cloud-metadata address: ${JSON.stringify(bad.error)}`);

  // WEBHOOK, live: subscribe the demo receiver (/demo-inbox/<random id> on
  // this same Worker, standing in for a client's endpoint), make an order,
  // then read what the receiver got and check the signature with OUR secret.
  const inbox = `${BASE}/demo-inbox/${randomBytes(16).toString("hex")}`;
  const sub = await modern("events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "webhook", url: inbox, secret }, cursor: null, ttlMs: 3600000 }, "order.created");
  console.log(`
--- events/subscribe (webhook to ${inbox.replace(BASE, "")}): ${JSON.stringify(sub.result ?? sub.error)}`);
  if (sub.result) {
    show("create_order (sent to the webhook through the queue)", await tool("create_order", { customer: "Lahore Traders", items: [{ product: "Cooking Oil 1L", quantity: 3 }] }));
    let got = [];
    for (let i = 0; i < 20 && got.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      got = (await (await fetch(inbox)).json()).events;
    }
    for (const e of got) {
      const h = e.headers;
      const key = Buffer.from(secret.slice(6), "base64");
      const expected = `v1,${createHmac("sha256", key).update(`${h["webhook-id"]}.${h["webhook-timestamp"]}.${e.body}`).digest("base64")}`;
      console.log(`--- webhook received ${e.receivedAt}: ${e.body}`);
      console.log(`    signature ${h["webhook-signature"] === expected ? "VALID" : "INVALID"}, subscription ${h["x-mcp-subscription-id"]}, copies ${e.copies}`);
    }
    if (got.length === 0) console.log("--- webhook: nothing arrived within 60 s");
    const un = await modern("events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url: inbox } }, "order.created");
    console.log(`--- events/unsubscribe: ${JSON.stringify(un.result ?? un.error)}`);
  }
}
