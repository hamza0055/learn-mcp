# Step 09 notes: generative UI with MCP Apps

**Live MCP server:** https://learn-mcp-step-09.hamza0055.workers.dev/mcp

## What I built

The step 8 sales server now shows **screens** inside the chat. Three tools point at a React widget; the model picks the screen by picking the tool.

| Tool | Widget (`ui://`) | What the user sees and can do |
| --- | --- | --- |
| `list_orders` | `ui://stockroom/orders-table.html` | An **orders table** (newest first). Click an order to see its lines (the widget calls `get_order`). **Load more** fetches the next page (calls `list_orders` again with `next_cursor` and the same filters). |
| `get_sales_summary` | `ui://stockroom/sales-chart.html` | A **sales bar chart** with totals. Buttons switch between by month / product / customer (the widget calls `get_sales_summary` again). |
| `open_order_form` (new, read only) | `ui://stockroom/order-form.html` | An **order form** with the company's customers and products, pre-filled with what the user said. Pressing **Create order** calls `create_order` from inside the widget, then shows the new order number and tells the model (`updateModelContext`) so it doesn't create it again. |

Only the standard MCP Apps API (`@modelcontextprotocol/ext-apps` 2.0.4) is used: `registerAppTool`, `registerAppResource`, and in the page `useApp`, `useHostStyles`, `callServerTool`, `updateModelContext`. Nothing Claude-only or ChatGPT-only (no `window.openai`).

### How a tool gets a screen

1. **The resource**: `src/widgets.ts` registers three `ui://` resources with the MCP Apps mime type `text/html;profile=mcp-app`. Each one serves a single, self-contained HTML page.
2. **The pointer**: `src/orders.ts` registers the tools with `_meta.ui.resourceUri` (`registerAppTool` also writes the older `ui/resourceUri` key).
3. **The host** (Claude or ChatGPT) reads the resource, shows it in a sandboxed iframe, and passes the tool's result to the page (`ontoolresult`).
4. The tool result itself stays normal **text + structuredContent**, so a client that shows no screens still gets a useful answer (book lesson 20.9).

### The widget build

- `widgets/<name>/index.html` + `main.tsx` (React 19), shared code in `widgets/shared/` (`useWidget.ts`: connect, theme, call a tool, tell the model; `stockroom.css`).
- `npm run build:widgets` (`scripts/build-widgets.mjs`) runs Vite with `vite-plugin-singlefile` once per widget, so React, ext-apps and the CSS are **inlined** into one file: `widgets/dist/<name>.html` (git-ignored, rebuilt every time). The iframe's Content-Security-Policy blocks scripts from other sites, so a page that loaded React from a CDN would stay blank.
- Wrangler imports the built `.html` files as text (`rules` in `wrangler.jsonc`). `dev`, `test`, `typecheck` and `deploy` all build the widgets first.
- Size: about 450 KB per page (about 130 KB gzipped), mostly React and the ext-apps library (which includes zod). It is sent once per conversation, not with every result. Tool results stay small: at most 25 orders per page, 24 chart groups, 200 customers/products in the form.

### Theming and accessibility

- Colours and fonts come from the host's CSS variables (`--color-text-primary`, `--font-sans` …) through `useHostStyles`, with fallbacks, so the widgets follow Claude's or ChatGPT's light/dark theme.
- Buttons and rows work with the keyboard (Enter on a row opens it), the chart has an `aria-label` and a tooltip per bar, errors use `role="alert"`.
- `autoResize` makes the iframe as tall as the content.

## Tenant isolation

- The widget pages hold **no data**. The same three pages are served to every company; data only arrives in tool results.
- Every call a widget makes (`callServerTool`) goes **through the host to our `/mcp` with the user's own token**, so the server resolves the company from the token and re-checks membership and role exactly like a call from the model. No tool takes a company or user id (a test checks the three widget tools' inputs).
- `open_order_form` lists only the signed-in company's customers and products, and only pre-fills names that exist **in that company**. A new test in `test/tenancy/data.node.test.ts` tries to pre-fill the other company's customer and product: they are dropped, and none of the other company's words appear.
- The order form's prices are only an estimate: `create_order` still copies the price inside the database (step 6 design).
- Untrusted text (customer and product names) is rendered by React as **text**, never with `innerHTML`, so a name like `<img onerror=…>` shows as characters and does not run.
- The resource declares an empty CSP list (`connectDomains: []`, `resourceDomains: []`): the page may not call any outside site.

## Letting the model choose

The descriptions name the screen in capitals (ORDERS TABLE, SALES CHART, ORDER FORM) and give example requests for each, and each one points to the others for the other kinds of request. Prompts to try:

| Prompt | Expected tool → widget |
| --- | --- |
| "Show me last month's orders" / "Orders from Hamid Kiryana" | `list_orders` → orders table |
| "Chart our sales by month for 2025" / "Which products sold most?" | `get_sales_summary` → sales chart |
| "I want to place a new order for Hamid Kiryana" | `open_order_form` → order form |

## Testing

- `npm test`: **40** Worker tests (4 new in `test/widgets.test.ts`: the three `ui://` resources with the right mime type; each page self-contained with no outside script or stylesheet and an empty CSP; the three tools point at their widget and take no company id; reading a widget without signing in gets 401) and **140** database tests against the `step-09-dev` branch (cross-company suite incl. the new order-form test).
- Live checks on 5 Dec 2026 (my own company, 298 sample orders on branch `step-09`):

| Client | Prompt | Result | Screenshot |
| --- | --- | --- | --- |
| Claude (web) | "Show me the orders from March 2025" | `list_orders` → table renders, empty state "No orders match these filters" (my sample data runs Nov 2025 to Nov 2026) | `claude-empty-state.png` |
| Claude (web) | "Show me the orders from March 2026" | `list_orders` → orders table, 25 rows + Load more | `claude.png` |
| Claude (web) | "Chart our sales by month" | `get_sales_summary` → bar chart, 13 months, total Rs 4,083,420 | `claude-chart.png` |
| Claude (web) | "I want to place a new order for Hamid Kiryana" | `open_order_form` → form pre-filled with the customer; I picked Sugar 1kg × 2 and pressed Create order → the widget called `create_order` → **SO-1296**, Rs 330 | `claude-order-form.png` |
| ChatGPT | "Show me the orders from March 2026" | `list_orders` → orders table renders | `chatgpt.png` |
| ChatGPT | "I want to place a new order for Hamid Kiryana" | `open_order_form` → Banaspati Ghee 1kg × 2 → Create order → **SO-1297**, Rs 1,220 | `chatgpt-order-form.png` |

## Differences between clients

- **Paging.** ChatGPT fetched the next page itself (it called `list_orders` twice), so its last table showed only the 1 remaining March order. Claude showed one page and left the rest to the Load more button. Fix: the `list_orders` description now says to show one page and let the user press Load more, and to use `next_cursor` only when the user asks for more or the table can't be shown (redeployed).
- **Telling the model.** After Create order, ChatGPT shows the widget's `updateModelContext` text as a "Context" chip on the next message; Claude adds it silently. Both then know the order exists.
- **Theme and frame.** Both clients render the widgets inline with their own card around them; colours and fonts follow each host through the host CSS variables.
- **Model's reply.** In both clients the model's text after the form says "no order has been created yet": it was written when the form opened, before I pressed the button. The widget itself shows the real result (SO-1296 / SO-1297).
- Not tested: Claude Desktop (same widgets; Desktop caches UI resources, so after a widget change it needs a full quit and restart).

## Resources for this step

- Worker `learn-mcp-step-09`, D1 `learn-mcp-step-09-auth`, KV `learn-mcp-step-09-cache`, own `BETTER_AUTH_SECRET`.
- Neon branches `step-09` (live, from `step-08`) and `step-09-dev`. To stay within the free plan's 10 branches, the old `step-06-dev` and `step-07-dev` branches were deleted (the live step 6 and 7 servers use `step-06` and `step-07`, which are untouched).
- Hyperdrive `learn-mcp-step-09` (shared) and `learn-mcp-step-09-enterprise` (dedicated), caching off.
- `compatibility_date` is 2026-12-04, not the day I built it (2026-12-05): the local Workers runtime in wrangler 4.169.1 only supports dates up to 2026-12-04, and the tests failed with the newer date.

## Practice questions

_To be answered at the end._

## Reflection

_To be written at the end, in my own words._
