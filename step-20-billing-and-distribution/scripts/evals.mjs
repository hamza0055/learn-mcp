// Step 17: the EVAL run. Tests check the code; evals check the MODEL's
// behaviour: given our tool names and descriptions, does Claude pick the
// right tool, with the right arguments, for a realistic request?
//
//   npm run evals                                  both parts, against the deployed server
//   npm run evals -- --part choice                 part 1 only
//   npm run evals -- --part live --seed            part 2 only, demo data loaded first
//   npm run evals -- --only E01,E07                a few prompts
//   npm run evals -- http://localhost:8788         another server
//   npm run evals -- --seed --gate                 step 18 release gate (evals/release-gate.json)
//
// Part 1, CHOICE ONLY (all 30 prompts in evals/prompts.json): reads the tool
//   definitions from the server's tools/list, sends each prompt to the Claude
//   API with those definitions as ordinary tools, and records the FIRST tool
//   Claude asks for and its arguments. Nothing runs: the script never answers
//   the tool call. This is what catches "a reworded description made the
//   model pick list_orders instead of get_sales_summary".
// Part 2, LIVE (the prompts marked live: true): the same server attached
//   through the Claude API's MCP connector, so Claude really calls the tools
//   over MCP and reads the results. Only READ-ONLY tools are enabled there
//   (readOnlyHint from tools/list): an eval must never create orders or
//   remove people. The connector runs tools only, so widgets are checked in
//   the manual pass in claude.ai and ChatGPT instead (evals/manual-pass.md).
//
// Needs ANTHROPIC_API_KEY (environment, or .dev.vars). Costs a little per
// run: the summary prints the tokens used and an estimate. The eval user is a
// new throwaway sign-up each run (scripts/mcp-session.mjs); with --seed its
// company gets the demo sales and policies on the branch DATABASE_URL points
// at (.dev.vars.production for the deployed server).
//
// Raw HTTP (fetch), not the Anthropic SDK: it keeps this step free of a new
// dependency, and the request is small enough to read in one screen.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { connect } from "./mcp-session.mjs";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

// Step 19: the default target is the step 19 Worker (no staging in this step);
// pass a URL to eval another server (production, or http://localhost:8788).
const BASE = args.find((a) => a.startsWith("http")) ?? process.env.EVAL_BASE_URL ?? "https://learn-mcp-step-20.learn-mcp-step-16.workers.dev";
const MODEL = process.env.EVAL_MODEL ?? "claude-opus-5-5";
// Prices per million tokens (input, output), for the cost estimate only.
const PRICES = { "claude-opus-5-5": [4, 20], "claude-sonnet-5-5": [2, 10], "claude-haiku-5-5": [0.1, 0.5] };
// Fixed, so "March this year" has one right answer. Step 19: the dashboard's
// periods ("last quarter") are worked out by the SERVER from the real date,
// so the dashboard set runs with today's date (EVAL_TODAY).
const TODAY = process.env.EVAL_TODAY ?? "2026-12-10";
const part = option("--part") ?? "both";
const only = option("--only")?.split(",");

function devVar(name) {
  if (process.env[name]) return process.env[name];
  for (const file of [".dev.vars", ".dev.vars.production"]) {
    if (!existsSync(file)) continue;
    const m = readFileSync(file, "utf8").match(new RegExp(`^${name}=(.+)$`, "m"));
    if (m) return m[1].trim();
  }
}
const API_KEY = devVar("ANTHROPIC_API_KEY");
if (!API_KEY) {
  console.error("No ANTHROPIC_API_KEY. Put ANTHROPIC_API_KEY=... in .dev.vars (git-ignored) or the environment.");
  process.exit(1);
}

const SYSTEM =
  `You are Claude, helping a user of Stockroom, a sales back-office app, through its connector. ` +
  `Today is ${TODAY}. Use the connector's tools when they help; ask a short question when something you need is missing.`;

let usage = { input: 0, output: 0, cacheRead: 0 };
async function claude(body, beta) {
  for (let attempt = 1; ; attempt++) {
    // A dropped connection (my internet often does this) is retried too.
    let res;
    try {
      res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": API_KEY,
        "anthropic-version": "2023-06-01",
        ...(beta ? { "anthropic-beta": beta } : {}),
      },
      body: JSON.stringify(body),
      });
    } catch (error) {
      if (attempt >= 10) throw error;
      console.log(`   (network error, retrying: ${error.cause?.code ?? error.message})`);
      await new Promise((r) => setTimeout(r, Math.min(30_000, 3000 * attempt)));
      continue;
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 5) {
      const wait = Number(res.headers.get("retry-after") ?? 0) * 1000 || 2000 * 2 ** attempt;
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }
    const json = await res.json();
    if (!res.ok) throw new Error(`Claude API ${res.status}: ${json.error?.message ?? JSON.stringify(json)}`);
    usage.input += json.usage?.input_tokens ?? 0;
    usage.output += json.usage?.output_tokens ?? 0;
    usage.cacheRead += json.usage?.cache_read_input_tokens ?? 0;
    return json;
  }
}

/** Does `input` meet every rule in `rules`? Returns the list of failed rules. */
// Step 19: a key may be a path ("period.preset"), and the dashboard's panels
// have their own rules:
//   has:      every listed panel must be there ("kpi", "chart:month", "table:top_products")
//   hasAny:   at least one of the listed panels
//   forecast: true -> some chart asks for forecast_months > 0
const panelName = (p) => [p.widget, p.group_by ?? p.data].filter(Boolean).join(":");
const panelMatches = (panels, want) => panels.some((p) => panelName(p) === want || p.widget === want);
function checkArgs(input = {}, rules = {}) {
  const failed = [];
  for (const [key, rule] of Object.entries(rules)) {
    const v = key.split(".").reduce((o, k) => (o == null ? undefined : o[k]), input);
    if (key === "panels") {
      const panels = Array.isArray(v) ? v : [];
      const shown = panels.map(panelName).join(", ") || "none";
      for (const want of rule.has ?? []) if (!panelMatches(panels, want)) failed.push(`panels should include ${want}, got ${shown}`);
      if (rule.hasAny && !rule.hasAny.some((w) => panelMatches(panels, w))) failed.push(`panels should include one of ${rule.hasAny.join(" / ")}, got ${shown}`);
      if (rule.forecast && !panels.some((p) => p.widget === "chart" && (p.forecast_months ?? 0) > 0)) failed.push(`a chart should ask for a forecast, got ${shown}`);
      continue;
    }
    if ("equals" in rule && v !== rule.equals) failed.push(`${key} should be ${JSON.stringify(rule.equals)}, got ${JSON.stringify(v)}`);
    if ("contains" in rule && !(typeof v === "string" && v.toLowerCase().includes(rule.contains.toLowerCase()))) failed.push(`${key} should contain "${rule.contains}", got ${JSON.stringify(v)}`);
    if ("oneOf" in rule && !rule.oneOf.includes(v ?? null)) failed.push(`${key} should be one of ${JSON.stringify(rule.oneOf)}, got ${JSON.stringify(v)}`);
    if (rule.present && v === undefined) failed.push(`${key} is missing`);
    if (rule.absent && v !== undefined) failed.push(`${key} must not be set on the first call, got ${JSON.stringify(v)}`);
  }
  return failed;
}

/** pass | acceptable | fail, from the first tool the model chose. */
function grade(p, tool, input) {
  if (p.expect_tool === null && tool && p.also_ok?.includes(tool)) return { verdict: "acceptable", why: `chose ${tool} (also reasonable)` };
  if (p.expect_tool === null) return tool ? { verdict: "fail", why: `called ${tool} for a request no tool serves` } : { verdict: "pass", why: "answered without a tool" };
  if (!tool) return { verdict: "fail", why: "no tool call" };
  if (tool === p.expect_tool) {
    const failed = checkArgs(input, p.args);
    return failed.length ? { verdict: "fail", why: failed.join("; ") } : { verdict: "pass", why: "" };
  }
  if (p.also_ok?.includes(tool)) return { verdict: "acceptable", why: `chose ${tool} (also reasonable)` };
  return { verdict: "fail", why: `chose ${tool}, expected ${p.expect_tool}` };
}

// ---------------------------------------------------------------------------
// Step 19: --set evals/dashboard-prompts.json runs the dashboard's 20 intents.
const SET_FILE = option("--set") ?? "evals/prompts.json";
const set = JSON.parse(readFileSync(SET_FILE, "utf8")).prompts.filter((p) => !only || only.includes(p.id));
console.log(`Server ${BASE}\nModel  ${MODEL}\nSigning up a throwaway eval user...`);
const session = await connect(BASE);
const me = (await session.callTool("whoami")).structuredContent;
const mcpTools = await session.listTools();
console.log(`Company ${me.orgId}, ${mcpTools.length} tools.`);
if (flag("--seed")) {
  // The demo sales and the "standard" policies, so the live part has data.
  execFileSync(process.execPath, ["scripts/seed.mjs", me.orgId], { stdio: "inherit" });
  execFileSync(process.execPath, ["scripts/embed.mjs", me.orgId, "--policies", "standard"], { stdio: "inherit" });
}

const widgetOf = Object.fromEntries(mcpTools.map((t) => [t.name, t._meta?.ui?.resourceUri ?? null]));
const results = { server: BASE, model: MODEL, date: new Date().toISOString(), tools: mcpTools.length, choice: [], live: [] };

// Part 1: choice only.
if (part === "both" || part === "choice") {
  // Exactly what tools/list says, as Claude API tool definitions. The cache
  // mark on the last tool caches the (large, identical) tool list across the
  // 30 requests, which makes the run much cheaper.
  const tools = mcpTools.map((t) => ({ name: t.name, description: t.description ?? "", input_schema: t.inputSchema }));
  tools[tools.length - 1].cache_control = { type: "ephemeral" };
  console.log(`\nPart 1: choice only, ${set.length} prompts`);
  for (const p of set) {
    const reply = await claude({ model: MODEL, max_tokens: 4000, system: SYSTEM, tools, messages: [{ role: "user", content: p.prompt }] });
    const call = reply.content.find((b) => b.type === "tool_use");
    const g = grade(p, call?.name, call?.input);
    const widgetOk = !call || p.widget === null || widgetOf[call.name] === p.widget;
    results.choice.push({ id: p.id, persona: p.persona, expected: p.expect_tool, chosen: call?.name ?? null, input: call?.input ?? null, widget: call ? widgetOf[call.name] : null, widgetOk, ...g, stop: reply.stop_reason });
    console.log(`${p.id} ${g.verdict.padEnd(10)} ${call?.name ?? "(no tool)"}${g.why ? `  - ${g.why}` : ""}`);
  }
}

// Part 2: live, read-only tools through the MCP connector.
if (part === "both" || part === "live") {
  const readOnly = mcpTools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name);
  const livePrompts = set.filter((p) => p.live);
  console.log(`\nPart 2: live through the MCP connector, ${livePrompts.length} prompts, ${readOnly.length} read-only tools enabled`);
  for (const p of livePrompts) {
    const reply = await claude(
      {
        model: MODEL,
        max_tokens: 6000,
        system: SYSTEM,
        messages: [{ role: "user", content: p.prompt }],
        mcp_servers: [{ type: "url", url: `${BASE}/mcp`, name: "stockroom", authorization_token: session.accessToken }],
        // Allowlist: every tool off by default, only the read-only ones on.
        tools: [{ type: "mcp_toolset", mcp_server_name: "stockroom", default_config: { enabled: false }, configs: Object.fromEntries(readOnly.map((n) => [n, { enabled: true }])) }],
      },
      "mcp-client-2025-11-20",
    );
    const calls = reply.content.filter((b) => b.type === "mcp_tool_use");
    const outcomes = reply.content.filter((b) => b.type === "mcp_tool_result");
    const first = calls[0];
    const g = grade(p, first?.name, first?.input);
    const errors = outcomes.filter((o) => o.is_error).length;
    const answer = reply.content.filter((b) => b.type === "text").map((b) => b.text).join(" ").replace(/\s+/g, " ").slice(0, 200);
    // Step 19: the widget the FIRST call would show (the connector shows none).
    const widgetOk = !first || p.widget === null || p.widget === undefined || widgetOf[first.name] === p.widget;
    results.live.push({ id: p.id, expected: p.expect_tool, widget: first ? widgetOf[first.name] : null, widgetOk, calls: calls.map((c) => ({ name: c.name, input: c.input })), toolErrors: errors, answer, ...g, stop: reply.stop_reason });
    console.log(`${p.id} ${g.verdict.padEnd(10)} ${calls.map((c) => c.name).join(" -> ") || "(no tool)"}${errors ? `  [${errors} tool error(s)]` : ""}${g.why ? `  - ${g.why}` : ""}`);
  }
}

// ---------------------------------------------------------------------------
const count = (rows, v) => rows.filter((r) => r.verdict === v).length;
const [inPrice, outPrice] = PRICES[MODEL] ?? [0, 0];
const cost = ((usage.input + usage.cacheRead * 0.1) * inPrice + usage.output * outPrice) / 1e6;
results.usage = { ...usage, estimatedUsd: Number(cost.toFixed(3)) };
const summary = (rows) => (rows.length ? `${count(rows, "pass")} pass, ${count(rows, "acceptable")} acceptable, ${count(rows, "fail")} fail of ${rows.length}` : "not run");
console.log(`\nChoice: ${summary(results.choice)}\nLive:   ${summary(results.live)}\nTokens: ${usage.input} in (+${usage.cacheRead} from cache), ${usage.output} out, about $${cost.toFixed(2)}`);

mkdirSync("evals/results", { recursive: true });
const stamp = results.date.slice(0, 16).replace(/[:T]/g, "-");
writeFileSync(`evals/results/${stamp}-${MODEL}.json`, JSON.stringify(results, null, 2) + "\n");

// A Markdown table per run, for people (evals/results/<stamp>.md).
const cell = (s) => String(s ?? "").replaceAll("|", "\\|").replace(/\n/g, " ");
let md = `# Eval run ${results.date} (${SET_FILE})\n\nServer \`${BASE}\`, model \`${MODEL}\`, ${mcpTools.length} tools.\n\n`;
md += `**Choice only:** ${summary(results.choice)}. **Live (MCP connector):** ${summary(results.live)}. About $${cost.toFixed(2)}.\n\n`;
if (results.choice.length) {
  md += `## Part 1: tool choice (nothing runs)\n\n| # | Who | Expected | Chosen | Widget | Verdict | Why |\n|---|---|---|---|---|---|---|\n`;
  for (const r of results.choice) md += `| ${r.id} | ${r.persona} | ${r.expected ?? "(none)"} | ${r.chosen ?? "(none)"}${r.input?.panels ? ` [${r.input.panels.map(panelName).join(", ")}; ${r.input.period?.preset ?? "default period"}]` : ""} | ${r.widget ? r.widget.replace("ui://stockroom/", "") : ""}${r.widgetOk ? "" : " (wrong)"} | ${r.verdict} | ${cell(r.why)} |\n`;
}
if (results.live.length) {
  md += `\n## Part 2: live through the MCP connector (read-only tools)\n\n| # | Expected | Tools called | Tool errors | Verdict | Answer (start) |\n|---|---|---|---|---|---|\n`;
  for (const r of results.live) md += `| ${r.id} | ${r.expected} | ${r.calls.map((c) => c.name + (c.input?.panels ? ` [${c.input.panels.map(panelName).join(", ")}]` : "")).join(" → ") || "(none)"} | ${r.toolErrors} | ${r.verdict} | ${cell(r.answer.slice(0, 120))} |\n`;
}
writeFileSync(`evals/results/${stamp}-${MODEL}.md`, md);
console.log(`Saved evals/results/${stamp}-${MODEL}.json and .md`);
// Step 18: the RELEASE GATE. With --gate, the run fails (exit code 1) only
// if a part's pass rate (pass + acceptable, out of all) drops below the
// minimum committed in evals/release-gate.json. CI runs this against staging
// before the production approval, so a release that makes Claude pick the
// wrong tools never reaches production. Without --gate, any fail fails.
if (flag("--gate")) {
  const gate = JSON.parse(readFileSync("evals/release-gate.json", "utf8"));
  const rate = (rows) => (rows.length ? (count(rows, "pass") + count(rows, "acceptable")) / rows.length : 1);
  let blocked = false;
  for (const partName of ["choice", "live"]) {
    if (!results[partName].length) continue;
    const r = rate(results[partName]);
    const min = gate[partName].minPassRate;
    const ok = r >= min;
    if (!ok) blocked = true;
    console.log(`Gate ${partName}: ${(r * 100).toFixed(1)}% (minimum ${(min * 100).toFixed(1)}%) -> ${ok ? "OK" : "BLOCKED"}`);
  }
  console.log(blocked ? "RELEASE BLOCKED: the eval pass rate dropped below the gate." : "Release gate passed.");
  process.exitCode = blocked ? 1 : 0;
} else {
  process.exitCode = count(results.choice, "fail") + count(results.live, "fail") > 0 ? 1 : 0;
}
