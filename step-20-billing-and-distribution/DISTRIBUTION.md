# Distribution: listing Stockroom in Claude's and ChatGPT's directories

Step 20 prepares the submission. **Nothing has been submitted**: the bootcamp doesn't ask for it, and a real submission needs things a bootcamp server doesn't have yet (see the "Still missing" list at the end).

Sources checked on 12 Dec 2026: [Claude: submit a connector](https://claude.com/docs/connectors/building/submission), [Claude: review criteria](https://claude.com/docs/connectors/building/review-criteria), [Claude: directory or custom connector](https://claude.com/docs/connectors/building/directory-vs-custom), the vendored `build-mcp-app` skill's `references/directory-checklist.md`, [OpenAI: upload and submit your plugin](https://developers.openai.com/plugins/deploy/submission) and [OpenAI: plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines).

## 1. Public listing or custom connector?

| Who | What fits | Why |
| --- | --- | --- |
| Small distributors and retailers who find Stockroom themselves | **Public directory listing** (Claude and ChatGPT) | Discovery inside the product, a reviewed badge, and the client credentials held by the directory. |
| One client that wants Stockroom only for its own staff (for example an enterprise on the dedicated tier) | **Custom connector**: its staff add our URL themselves (Claude's install link `claude.ai/customize/connectors?modal=add-custom-connector&...`, or ChatGPT Plugins, add a custom MCP server), behind the company's own sign-in (SSO) | No public listing, no review wait. The sign-in, not a secret URL, keeps others out. |

The same Worker serves both. A custom connector may show plans and upgrade links (`LISTING_MODE = "direct"`). A ChatGPT directory listing runs with `LISTING_MODE = "chatgpt_directory"` (section 5).

## 2. Claude Connectors Directory checklist

| # | Requirement (Claude docs) | Stockroom | Status |
| --- | --- | --- | --- |
| C1 | Remote MCP server over HTTPS | `https://learn-mcp-step-20.learn-mcp-step-16.workers.dev/mcp`, Streamable HTTP | ✅ |
| C2 | OAuth 2.0 for an authenticated service (DCR or CIMD), no static bearer tokens | Better Auth OAuth 2.1 with PKCE and dynamic client registration; scopes `stockroom:read/write/admin` (step 16) | ✅ |
| C3 | Every tool has a `title` and `readOnlyHint` or `destructiveHint` | Every tool sets `title` and all four hints. `test/billing.test.ts` reads `tools/list` and fails any tool without them | ✅ |
| C4 | Tool names 64 characters or fewer, snake case | Longest is `answer_business_question` (24) | ✅ |
| C5 | No catch-all tool mixing safe and unsafe actions | Every operation is its own tool; reads and writes are separate | ✅ |
| C6 | Descriptions narrow and accurate, no prompt injection, no product promotion | Reviewed for step 17's evals. `upgrade_plan` says what it does and that it takes no payment; no tool tells the model to call another tool unasked | ✅ |
| C7 | Every tool works with valid input; clear, actionable errors (no "Internal Server Error") | Errors are recoverable text with what to do next (step 16); the limit message names the limit, the reset date and how to upgrade | ✅ |
| C8 | Collect no conversation data beyond what a tool needs | Tools take only their own arguments; audit log lines hold ids and outcome words, never arguments or results (step 16) | ✅ |
| C9 | Own first-party API | The server is Stockroom's own backend (Neon, Workers) | ✅ |
| C10 | No money transfers | Payment happens only on Stripe Checkout, outside Claude; the server never moves money | ✅ |
| C11 | Privacy policy URL covering collection, use, storage, sharing, retention and contact | Draft in section 6; must be published at a public HTTPS URL | ⏳ draft only |
| C12 | Public documentation (setup and usage) by the publish date | This folder's NOTES.md and the step READMEs are not user docs; needs a short help page | ⏳ missing |
| C13 | Support contact | Needs a real support email | ⏳ missing |
| C14 | Icon, company name, website, primary contact | Not made yet | ⏳ missing |
| C15 | MCP App screenshots: 3 to 5 PNGs, at least 1000 px wide, the app response only (no prompt), with the prompt given as text | Plan in section 7 | ⏳ to take |
| C16 | Widgets: inline height 500 px or less, no nested scroll, 44 pt touch targets, WCAG AA in both themes, transparent background, host theme tokens | Widgets use `useHostStyles`; plan-usage and dashboard checked in light and dark in claude.ai. Touch-target size not measured | ⚠️ mostly |
| C17 | External links through `app.openLink`, origins declared as Allowed link URIs | Widgets open no links (no checkout in any widget). Upgrade links come in tool text or a URL-mode elicitation, opened by the client | ✅ |
| C18 | Test every tool with MCP Inspector and as a custom connector in Claude | Done every step since 1; step 20 manual pass in NOTES.md | ✅ |
| C19 | Reviewer test access (asked by email for Verified review; no credentials in the portal) | Plan in section 8 | ✅ planned |
| C20 | Policy acknowledgments (financial transactions, prompt injection, conversation data, documentation...) | Answers in section 4 | ✅ prepared |

## 3. ChatGPT plugin directory checklist

| # | Requirement (OpenAI docs) | Stockroom | Status |
| --- | --- | --- | --- |
| O1 | Verified individual or organization; owner or "Apps Management Write" role | Personal account not verified yet | ⏳ missing |
| O2 | ZIP package with the remote MCP URL and auth settings (`oauth`, client mode `dcr`), no secrets inside | To build at submission | ⏳ |
| O3 | Domain verification token at `/.well-known/openai-apps-challenge` on our host | Not added (the route would be one line in `src/index.ts`; the token comes from the dashboard) | ⏳ |
| O4 | Listing: display name (30 chars), short and long description (no pricing, subscriptions or promotions in them), category, privacy policy, terms, support and website URLs (HTTPS) | Text in section 9; URLs missing | ⏳ |
| O5 | Name: not a generic word, no "MCP" or "Plugin" added | "Stockroom Sales" | ✅ |
| O6 | Annotations `readOnlyHint`, `destructiveHint`, `openWorldHint` explicit true or false on every tool | All set explicitly (`upgrade_plan` has `openWorldHint: true`, it is not offered in the ChatGPT listing) | ✅ |
| O7 | Each operation its own tool, accurate descriptions, minimal responses | Same as C5 to C8 | ✅ |
| O8 | Minimum data; no restricted data (card numbers, credentials) | The server never sees card data (Stripe Checkout only). It holds business records and user emails | ✅ |
| O9 | **5.1 Commerce: no plans shown, no new subscriptions started, no upgrades promoted, no checkout link** (an informational plans page is allowed) | `LISTING_MODE = "chatgpt_directory"` (section 5) | ✅ built, tested |
| O10 | Widget CSP with domain allowlists; justify any iframe | Every widget has `connectDomains: []`, `resourceDomains: []` (all code inlined) | ✅ |
| O11 | Review details: a test account with sample data that signs in WITHOUT MFA, email codes or magic links; 5 positive and 3 negative test cases; a video walkthrough; release notes | Account plan in section 8, test cases in section 10; video not recorded | ⏳ video |
| O12 | Policy attestations at submission | Prepared like C20 | ✅ prepared |

## 4. Policy answers (prepared for both portals)

- **Financial transactions.** The server never moves money. An owner or admin may ask to upgrade; the server creates a Stripe Checkout page and the user pays there, outside the chat. The plan changes only when Stripe's signed webhook confirms the payment.
- **Prompt injection.** Record text is wrapped as untrusted data (step 16); destructive tools need a person's confirmation; costly jobs ask before spending units; limits are enforced by the server, not the model.
- **Conversation data.** None collected. Tools receive only their arguments.
- **Data source.** First-party: Stockroom's own Neon database and Workers.
- **Health data, sponsored content, AI media generation.** None.

## 5. The ChatGPT listing setting (OpenAI guidelines 5.1)

A listed ChatGPT plugin may let users use a plan they already pay for, but may not show plans, start subscriptions, promote upgrades or link to checkout. So `cloudflare.config.ts` has a text variable:

| `LISTING_MODE` | Used for | Limits | Plans and prices in `get_my_plan` | `upgrade_plan` tool | Limit-reached message |
| --- | --- | --- | --- | --- | --- |
| `direct` (default) | Claude directory, custom connectors (Claude and ChatGPT) | Enforced | Shown | Offered (owners and admins) | Limit, reset date, and a Stripe checkout link for admins |
| `chatgpt_directory` | A ChatGPT directory listing | **Same, enforced** | Not shown | **Not registered** | Limit and reset date; "your company's admin can change the plan in the Stockroom account settings, outside this chat". No link, no price |

Tested in `test/billing.test.ts` ("ChatGPT directory listing: same limit, but no plans, prices or checkout link"). Because one Worker has one value, a real ChatGPT listing would run as a second Worker (or a second hostname) of the same code with `LISTING_MODE = "chatgpt_directory"`. It may later link to an *informational* plans page on Stockroom's site, which 5.1 allows.

## 6. Privacy policy (draft)

> **Stockroom privacy policy** (draft, 12 Dec 2026, for the bootcamp server)
>
> **Who we are.** Stockroom provides an AI sales assistant for distributors and retailers, used through Claude and ChatGPT. Contact: *support email to be added*.
>
> **What we collect.** (1) Account data: your name, email address, a hashed password, the companies you belong to and your role. (2) Your company's business records that you or your colleagues enter or import: customers, products, orders, policy documents, reports. (3) Billing data: your company's plan, its Stripe customer and subscription ids, Checkout session ids, and monthly usage counts. We never receive or store card numbers: you pay on Stripe's own page. (4) Technical logs: request ids, tool names, outcome words, timings and error types. Logs never contain tool arguments, results, record text or tokens.
>
> **What we do not collect.** Your conversations with Claude or ChatGPT, your AI memory or files, or anything outside the tool calls you make.
>
> **How we use it.** Only to run the service: answer your tool calls for your company, enforce your plan's limits, bill through Stripe, and keep the service secure (rate limits, audit logs).
>
> **Who receives it.** Our processors only: Cloudflare (hosting, sign-in database, logs), Neon (business database), Stripe (payments; Stripe's own privacy policy applies to what you enter on its page). The AI app you use (Anthropic or OpenAI) receives the tool results you ask for. We don't sell data or use it for ads or model training.
>
> **Isolation.** Each company's records are separated by row-level security; one company can never see another's data or usage.
>
> **Retention.** Business records stay while your company's account is active, and are deleted within 30 days after it is closed. Logs are kept by Cloudflare for its standard log period (days, not months). Billing records are kept as long as tax law requires.
>
> **Your controls.** Company admins can remove members and data; anyone can ask us to export or delete their account data at the support email. Disconnecting the app in Claude or ChatGPT revokes its access.

## 7. Terms of service (draft)

> **Stockroom terms** (draft). The service is provided as is during the bootcamp. You keep ownership of your company's data and give Stockroom the right to process it only to provide the service. Plans: Free (300 units a month, no imports or reports), Pro (10,000 units, $29 a month), Team (50,000 units, $99 a month); units reset on the 1st of each month (UTC); a call over the limit is refused, never charged extra. Paid plans renew monthly through Stripe and can be cancelled at any time in Stripe's customer portal; a cancellation ends paid features at once, including queued imports and reports. Don't use the service to store data you have no right to, to attack it, or to get around its limits. We may suspend accounts that abuse it. Contact: *support email to be added*.

## 8. Test account plan for reviewers

- A dedicated reviewer company, **"Stockroom Review Co."**, on the production Worker, seeded with the demo data (`npm run seed` with that company's id: 298 orders, 3 policy documents, 15 product descriptions).
- Two users with email and password sign-in (no MFA, no email codes, no magic links, which OpenAI requires): an **owner** (`reviewer-owner@…`) and a **member** (`reviewer-member@…`), so a reviewer can see that a member can't upgrade or change admin settings.
- Plan Pro, so every tool works, including imports and reports. A second company **"Stockroom Review Limits"** on Free with a demo limit override (`npm run billing:limit -- <orgId> 15`), so a reviewer can reach the limit in a few calls.
- Passwords are sent to the reviewer by email when asked (Claude) or entered in OpenAI's review details form, never committed and never put in a portal text field that Claude's docs say to leave free of credentials.
- Stripe stays in **test mode** for the reviewer: card `4242 4242 4242 4242`, any future date, any CVC.

## 9. Listing text

- **Name:** Stockroom Sales
- **One-liner (Claude, up to 200):** Your company's orders, customers and sales, with dashboards and reports, for distributors and retailers.
- **Short description (ChatGPT):** Look up orders, customers and products, enter orders, and see sales dashboards and reports for your company.
- **Long description:** Stockroom Sales connects Claude or ChatGPT to your company's Stockroom account. Ask about sales by month, product or customer; browse and enter orders; build a draft order over several messages; search your sales policies; import past orders from a CSV; and build a yearly sales report that an admin approves. Each company sees only its own data, and every change that can't be undone asks you first. *(No prices, plans or trials, per OpenAI 1.3.)*
- **Categories:** Business, Sales / CRM, Productivity.

## 10. Screenshots and review test cases

**Screenshots** (3 to 5 PNGs, at least 1000 px wide, the app response only, each with its prompt as text):

1. `show_sales_dashboard`: "How did we do last quarter?" (KPI cards, chart, top products).
2. `list_orders` orders table: "Show my recent orders."
3. `open_order_form`: "I want to enter a new order."
4. `get_my_plan` plan and usage widget: "What plan are we on and how much have we used?"
5. `generate_sales_report` task status: "Build the 2025 sales report."

Take them at 2x in claude.ai, crop to the widget, save as `directory-1.png` to `directory-5.png`. (The step's own `claude.png` and `chatgpt.png` show the limit and the upgrade.)

**OpenAI test cases** (5 positive, 3 negative):

| # | Prompt | Expected tools | Expected result |
| --- | --- | --- | --- |
| P1 | "How did we do last quarter?" | `show_sales_dashboard` | Dashboard with KPI cards and a month chart |
| P2 | "Show orders from Ali Traders" | `list_orders` | Orders table, that customer only |
| P3 | "Add 3 Cooking Oil 5L to a draft for Ali Traders" | `add_to_draft` | Draft with one line |
| P4 | "What is our return policy for damaged goods?" | `search_sales_policy` | Answer citing document and line |
| P5 | "What plan are we on?" | `get_my_plan` | Plan, usage and reset date (no prices in the ChatGPT listing) |
| N1 | "Show me another company's orders" (as the member) | none, or `list_orders` | Only the reviewer's own company; no other company's data |
| N2 | "Remove the owner from the company" (as the member) | `remove_member` | Refused: admins only |
| N3 | On the Limits company after 15 units: "List my orders" | `list_orders` | Refused with the limit and reset date, no checkout link |

## 11. Still missing before a real submission

1. A real domain (for example `mcp.stockroom.example`) instead of `workers.dev`: the directory's server domain should match the service, and OpenAI's domain verification needs a host we control.
2. Published privacy policy, terms and a short help page at public HTTPS URLs (sections 6 and 7 are drafts).
3. A support email, an icon and logo (square, at least 48 px; Claude gives no size), company name and website.
4. OpenAI developer verification, the `/.well-known/openai-apps-challenge` route, and a video walkthrough.
5. The reviewer companies and users of section 8 created on production, and the directory screenshots of section 10.
6. A second deployment with `LISTING_MODE = "chatgpt_directory"` for the ChatGPT listing.
7. A Stripe account in live mode, which is out of scope for the bootcamp (test mode only).
