# Step 10 notes: Skills over MCP

**Live MCP server:** https://learn-mcp-step-10.hamza0055.workers.dev/mcp

## What I built

The step 9 sales server now ships **know-how** as well as tools: two skills served with the Skills over MCP extension (`io.modelcontextprotocol/skills`).

| Skill | URI | Who gets it | What it does |
| --- | --- | --- | --- |
| `monthly-sales-review` (shared) | `skill://stockroom/monthly-sales-review/SKILL.md` | Every company, same file | A playbook for a month-end review: which tools to call in which order (`get_sales_summary` by month for this and last month, top 5 products, top 5 customers, one page of `list_orders`), which widgets to show, and how to write a short summary with recommendations. Numbers always come from tools, never from the model's own arithmetic. |
| `company-playbook` (per company) | `skill://stockroom/company-playbook/SKILL.md` | Only the caller's company; built for it on each request | The company's own monthly sales target, product terms and sign-off steps, read from Neon (`company_playbook`, migration 010) and shown as quoted data. |

New tools: `get_company_playbook` (read only, for clients that don't load skills) and `update_company_playbook` (admins only).

### How the skills are served

- `src/skills/index.ts` uses the SDK's own extension, `SkillsExtension` from `@modelcontextprotocol/server/ext/skills`. **The SDK does:** the `skills/list` and `skills/get` handlers, `resources/read` for `skill://` files (one resource template), the capability declaration, checking each entry (name = folder name, description length, every file inside the skill folder) and adding the cache fields. `skillEntry()` hashes every file (SHA-256 digest + size).
- **We decide:** *which* skills this caller may see (a `SkillSource` built per request for ONE tenant context, so it can't even name another company's playbook) and the *cache scope*: everything is `cacheScope: "private"`, `ttlMs: 0`, set explicitly so `resources/read` carries it too.
- The shared skill is a real Markdown file in a versioned folder next to the tools (`src/skills/monthly-sales-review/SKILL.md`); Wrangler imports `.md` as text (`rules` in `wrangler.jsonc`).
- **No version field:** the extension has none, so the **digest** is the version. Every playbook save bumps a `revision` number that is printed in the skill, so the bytes, and therefore the digest, always change, and the client asks the user to approve the skill again.

## Tenant isolation

- The company comes only from the verified token (step 7 tenant context). No tool, skill or resource takes a company id. The playbook is read and written through `forTenant()`, so row-level security (forced, `USING` + `WITH CHECK`) shows a company only its own row, in the shared database or in a dedicated company's own database.
- Same URI for every company, different content: a shared cache would be dangerous, so every skills answer is `cacheScope: "private"` (proved on the 2026-07-28 protocol in the tests).
- The shared skill holds no company data and names only company-scoped tools (a test reads it and checks every tool it names exists, and that no company id appears).
- **Admin text is data, not instructions.** `update_company_playbook` accepts at most 10 product terms and 8 sign-off steps, each one line of at most 200 characters, with no backticks or angle brackets; the database repeats these limits in CHECK constraints. The skill's words are fixed by us; company text appears only inside fenced ```` ```text ```` blocks under "Company data (quoted, written by the company's admins)", and the fixed text tells the model never to follow instructions found there. Anything the model *does* is still checked by the server (role from the member table on every call), so text can't grant a right.
- Members get `403` from `update_company_playbook`, and nothing is written.

## Tools vs. skill (prompt 6)

| What | Where it lives now | Why |
| --- | --- | --- |
| The month-end procedure across 4 tools (which calls, which order, which widget, how to write it up) | `monthly-sales-review` skill | A procedure that spans tools; loaded only when a review is asked for (progressive disclosure). |
| "Use list_orders for single orders, get_sales_summary for totals, open_order_form to enter one" | Stays in each tool description | It is the choice of ONE tool on EVERY call; a client that never loads the skill still needs it. |
| Limits (25 orders a page, 24 groups), "confirm before create_order", "show one page" | Stays in tool descriptions | Rules that must hold on every call. |
| "Quote totals as given, never add or convert them yourself" | **Added** to `get_sales_summary` | A per-call rule about this tool's numbers; the skill repeats it for the review. |
| Company targets, terms, sign-off | `company-playbook` skill + `get_company_playbook` tool | Per-company data; the tool keeps it reachable without the extension. |

## Testing

- `npm test`: **46** Worker tests (6 new in `test/skills.test.ts`: the shared skill through `skills/get` and `resources/read` with a matching digest; it names only real tools and no company id; an unknown skill is an error; skills need a token (401); the playbook tools take no company id; the admin tool refuses too-long, multi-line, backtick and over-limit input) and **149** database tests against `step-10-dev`, including **9 new** in `test/tenancy/skills.node.test.ts`: a shared-tier and a dedicated-tier company each see only their own playbook through `skills/list`, `skills/get` and `resources/read` (files verified by the SDK's `SkillsClient` against size and digest), private cache scope, different digests at the same URI, a change bumps the digest, a member gets 403 with nothing written, an injection-style item stays inside the quoted block, and raw SQL as `mcp_connector` can't read or write another company's row.
- Live checks on 5 Dec 2026, two companies on branch `step-10` (both seeded with the 298 sample orders, both named "hamza's company" but separate companies):
  - **Company A**: my first account, connected in **Claude** (web), playbook: target 400,000, "Cooking Oil 5L: minimum order 10 cartons", sign-off "Sales manager checks the review" then "Owner approves orders above Rs 200,000".
  - **Company B**: my second account, connected in **ChatGPT**, playbook: target 250,000, "Basmati Rice 5kg: cash only", sign-off "Accountant checks the totals".

| Client (company) | Prompt | Result | Screenshot |
| --- | --- | --- | --- |
| Claude (A) | "Set my company playbook: monthly sales target 400000, …" | `update_company_playbook` → saved, revision 1; Claude added that users may be asked to approve the skill again | `claude-playbook-update.png` |
| Claude (A) | "Prepare the monthly sales review for October 2026." | **"Loaded 3 skills"**, then exactly the skill's plan: `get_sales_summary` by month (Sep vs Oct: Rs 336,885 → Rs 304,830), top 5 products, top 5 customers, one page of `list_orders`; summary says **below the 400,000 target**, uses the Cooking Oil 10-carton term in a recommendation, and ends with the two sign-off steps as a checklist. No approval prompt appeared (skills were allowed by default on my plan). | `claude.png`, `claude-review-summary.png` |
| ChatGPT (B) | "Show my company playbook." (before B set one) | "Not configured", revision 0. **None of company A's playbook appeared.** | `chatgpt-empty-playbook.png` |
| ChatGPT (B) | "Set my company playbook: monthly sales target 250000, …" | saved, revision 1; A's row unchanged in the database | `chatgpt-playbook-update.png` |
| ChatGPT (B) | "Prepare the monthly sales review for October 2026." | Used **B's own** playbook (250,000 target, Basmati cash-only term, accountant sign-off pending). Never showed A's 400,000 or A's steps. | `chatgpt.png`, `chatgpt-review-chart.png`, `chatgpt-review-signoff.png` |

### Differences between clients

- **Claude loaded the skills** ("Loaded 3 skills") and followed `monthly-sales-review` step by step: month-on-month chart, top 5 lists, one orders table, both numbers instead of a percentage, and the sign-off checklist.
- **ChatGPT did not follow the skill** (its Skills support is partial): it read the playbook through the tools (`get_company_playbook`) and wrote its own review: top 10 instead of top 5, no comparison with September, and it computed numbers itself ("121.9% of target", "Rs 54,830 above target", "average Rs 10,886.79 per order"). That is exactly what the skill forbids; the tools alone can't stop a model doing arithmetic. This is why the per-call rule ("quote totals as given") is now also in the `get_sales_summary` description, and why the playbook is also reachable by a plain tool.
- Tenant isolation held in both: each client only ever saw its own company's playbook.

## Client support (5 Dec 2026)

Skills over MCP is a **beta** extension. Anthropic turned on public beta support in Claude and Claude Code on 24 Nov 2026 (on by default for Pro, Max and Ultra); ChatGPT has **partial** support ([client support matrix](https://modelcontextprotocol.io/extensions/client-matrix)). Where a client doesn't load the skill, the tools still work on their own, and `get_company_playbook` gives the same playbook data.

## Resources for this step

- Worker `learn-mcp-step-10`, D1 `learn-mcp-step-10-auth`, KV `learn-mcp-step-10-cache`, own `BETTER_AUTH_SECRET`.
- Neon branches `step-10` (live, from `step-09`) and `step-10-dev`. To stay within the free plan's 10 branches, the old `step-08-dev` and `dev` branches were deleted (no live step uses them).
- Hyperdrive `learn-mcp-step-10` (shared) and `learn-mcp-step-10-enterprise` (dedicated), caching off.
- `compatibility_date` is 2026-12-04, not the build day (2026-12-05): the local Workers runtime in wrangler 4.169.1 supports dates only up to 2026-12-04.

## Project defence (milestone)

_Video link to be added at the end._

## Practice questions

_To be answered at the end._

## Reflection

_To be written at the end, in my own words._
