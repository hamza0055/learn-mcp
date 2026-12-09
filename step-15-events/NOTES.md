# Step 15 notes: Events

**Live MCP server:** https://learn-mcp-step-15.learn-mcp-step-11.workers.dev/mcp

> Like steps 11 to 14, this step runs on my **second free Cloudflare account** (`account_id` is pinned in `wrangler.jsonc`; its workers.dev subdomain is `learn-mcp-step-11`, which is why that name is in the URL), and on the Neon project **`learn-mcp-2`**: branch `step-15` (live, made from `step-14`) and `step-15-dev` (tests), with the new migrations 015 and 016 run on both tenant databases of each.

## What I built

Until step 14 the model only learned something when it **asked**. Step 15 lets the server **say** that something happened, with the MCP Events extension (`io.modelcontextprotocol/events`). Two events:

| Event | When | Payload (small, ids and totals only) |
| --- | --- | --- |
| `order.created` | a new order is saved (create_order, the order form, submit_draft) | `order_id`, `order_date`, `customer_name`, `total`, `currency`, `item_count` |
| `sales.threshold_reached` | a calendar month's sales reach the company's `monthly_sales_threshold` (once per month and threshold) | `month`, `total`, `threshold`, `currency`, `order_id` |

No email, phone, address or payment notes ever go in an event. A client that wants more calls a tool (`get_order`), which checks the caller's rights again. Every event has a unique `eventId` (`evt_` + 32 hex), and every copy of it carries the same id.

### How the Events extension works (prompt 2)

The extension (spec 2026-07-28, SEP-3415, Beta) gives a client three ways to receive events:

| Mode | Method | How it works | Here |
| --- | --- | --- | --- |
| **Poll** | `events/poll` | The client asks "anything after my cursor?" every `nextPollMs` (30 s). The cursor is its place in the stream. `cursor: null` means "start from now". | Yes |
| **Push** | `events/stream` | The client keeps one request open; the server sends `notifications/events/event` down it, with heartbeats. | No (answers `-32026 Unsupported`, see *Push* below) |
| **Webhook** | `events/subscribe` / `events/unsubscribe` | The client gives an https URL and a secret (`whsec_…`); the server POSTs each event there, signed (Standard Webhooks HMAC-SHA256). The subscription lasts until `refreshBefore` (max 24 h here); the client refreshes by subscribing again. | Yes |

`events/list` describes each event: name, title, description, the delivery modes, a JSON Schema for the subscription arguments (`order.created` takes an optional `min_total` filter) and one for the payload. `server/discover` declares the extension under `capabilities.extensions["io.modelcontextprotocol/events"]` (and also the older top-level `events: {}` key that ChatGPT's docs show).

### The flow (prompt 4): transactional outbox, then a queue

```
create_order ──(ONE Postgres transaction)──> orders + order_items + event_outbox row(s)
     │                                         (order.created, and sales.threshold_reached
     │                                          if this order crossed the month's threshold)
     └─ after COMMIT: send {publish, envelope, eventIds} to the events queue
                                   │
             queue consumer "publish": read the events from the company's outbox,
             ask the company's CompanyEvents Durable Object who subscribed,
             apply each subscriber's filter, send ONE "deliver" message per
             (event, subscriber), mark the events published
                                   │
             queue consumer "deliver": re-check the subscriber is still a member,
             skip it if already delivered, re-check the URL, sign, POST.
             2xx -> recorded as delivered; failure -> queue retries (15 s, 30 s,
             60 s, 120 s), then the dead-letter queue

cron every 10 min ("system:event-sweeper"): publishes outbox rows still unpublished after 1 minute
events/poll and list_recent_events: read the same outbox rows directly
```

Why each piece:

- **Outbox in the same transaction** (migration 015, `event_outbox`): if the order rolls back (an unknown product), its event rolls back too and is never sent. If the order commits, its event is committed with it and can't be lost.
- **Queue after the commit**: `create_order` never waits for a subscriber. A slow or broken webhook only slows its own delivery message.
- **Sweeper**: if the queue send fails right after the commit, the order is still saved (the user sees success) and the row stays `published_at IS NULL`; the cron publishes it. Imported orders (step 12) also use this path: an import doesn't send one `order.created` per row (a 1,000-row file would flood subscribers), but its orders count towards the monthly threshold.
- **Threshold once**: `sales_threshold_notices` has the key `(org_id, month, threshold)`, read and written under the same advisory lock `create_order` takes, so two orders crossing at the same moment still send one alert. Raising the threshold lets the new amount fire once more that month. `monthly_sales_threshold` is a new setting (migration 016, default 500,000, 0 = off) that admins change with `update_company_settings`; the old `sales_threshold` still means "one large order".

### Where subscriptions live, and the trade-off (prompt 4)

I chose **one Durable Object per company** (`CompanyEvents`, named `org:<orgId>:events` from the verified company id), not the per-user `UserState` from step 11.

| | Per user (`UserState`) | Per company (`CompanyEvents`, chosen) |
| --- | --- | --- |
| Simple | Yes, each user's own list | Yes, one list per company |
| Company-wide event (the threshold) | Must find every subscribed user's object: needs a second index kept in step | One call returns every subscriber |
| What it holds | One person's subscriptions | Every member's, so each subscription records its owner and delivery re-checks that owner |

What it stores: subscriptions (id derived from owner + URL + event + arguments, so subscribing twice is one subscription), verified callback URLs, and which (subscription, event) pairs were delivered (kept 3 days, a daily alarm prunes). The "last threshold sent" is **not** in a Durable Object: it is the `sales_threshold_notices` row in Neon, because it must commit in the same transaction as the order that crossed the line.

### Webhook safety (prompt 4)

I check every callback URL myself (`src/webhooks.ts`), at subscribe time **and** before every delivery, instead of trusting the platform:

- https only, port 443, no `user:password@`
- not a local name (`localhost`, `*.local`, `*.internal`, …)
- not, and not resolving to (DNS over HTTPS, A and AAAA), a private, loopback, link-local (169.254.x, cloud metadata), CGNAT, multicast, documentation or other special-purpose address, including IPv4-mapped IPv6
- redirects are never followed (`redirect: "manual"`), 5 s timeout
- a new URL must pass the **verification handshake** (echo a random challenge) before it gets any event, so nobody can point us at someone else's server
- a removed member's subscriptions are deleted at the next delivery

Remaining risk: `fetch()` resolves the name again itself, so DNS rebinding in the milliseconds between our check and the connection is not fully ruled out (the spec's full defence, connecting to the checked IP, isn't possible with Workers `fetch`).

The Worker uses the `global_fetch_strictly_public` flag so webhooks always go out over the public internet, like to any outside address (without it, a POST to a host on Cloudflare, like my demo receiver, was refused).

### Push: planned, not offered yet

Push needs one long-lived request per subscriber, with heartbeats every 30 s. A stateless Worker request is the wrong place to hold that; the right home would be a Durable Object holding the stream (with hibernation), fed by the same queue. No client I can test uses push (ChatGPT is webhook-only, Claude has no Events), so the server answers `events/stream` with `-32026 Unsupported` and `events/list` advertises only `["poll", "webhook"]`. Adding push later doesn't change the outbox or the events.

### Events, tasks and widgets (prompt 5)

Each event carries ids the model can act on, and `list_recent_events` adds a `next_step` line for each:

- `order.created` -> `get_order` for the lines, or `list_orders` (the **orders table widget**, step 9).
- `sales.threshold_reached` -> `get_sales_summary` (the **sales chart widget**), or a one-month **report task**: `generate_sales_report` with `year`, `from_month`, `months: 1` (step 14's Task on the step 13 Workflow).

Example flow (works today in Claude through the fallback):

1. An order pushes December over the company's monthly threshold. The outbox gets `order.created` and `sales.threshold_reached` in the order's transaction.
2. A manager asks Claude "anything new in my store?". Claude calls `list_recent_events`, sees `sales.threshold_reached: 2026-12 sales PKR … reached the threshold …` with its next step.
3. Claude offers the chart (`get_sales_summary`, month view) or starts the December report task (`generate_sales_report`, `from_month 12`, `months 1`), which runs in the background and needs an admin's approval to publish.

With a webhook client (ChatGPT in a business workspace), step 2 happens without asking: ChatGPT receives the event and follows the user's standing instructions for it.

### What is new in the code

| File | What |
| --- | --- |
| `db/migrations/015_event_outbox.sql` | `event_outbox` (seq for cursors, envelope columns, published_at) and `sales_threshold_notices`, RLS forced, connector may not DELETE |
| `db/migrations/016_monthly_sales_threshold.sql` | `company_settings.monthly_sales_threshold` |
| `src/events.ts` | the two events (Zod payload + argument schemas, descriptions, next steps), writing them in the caller's transaction, cursors, publishing after commit |
| `src/event-protocol.ts` | `events/list`, `events/poll`, `events/subscribe`, `events/unsubscribe`, `events/stream` (Unsupported) and the `list_recent_events` tool |
| `src/event-delivery.ts` | the queue consumer (publish -> fan out, deliver -> webhook) and the cron sweeper |
| `src/subscription-book.ts`, `src/event-subscriptions.ts` | subscription logic (pure, tested in Node) and the `CompanyEvents` Durable Object |
| `src/webhooks.ts` | URL checks, Standard Webhooks signing and verifying, the challenge |
| `src/demo-inbox.ts` | a demo webhook **receiver** at `/demo-inbox/<random id>`, standing in for a client's endpoint, so webhook delivery can be shown live |
| `src/orders.ts`, `src/imports.ts`, `src/company.ts` | create_order writes events; imports check the threshold; the new setting |
| `wrangler.jsonc` | `COMPANY_EVENTS` Durable Object (migration tag v2), `EVENTS` queue + DLQ consumers, cron `*/10 * * * *`, `global_fetch_strictly_public` |

## Tenant isolation

- **Every event carries the tenant envelope.** Each outbox row has `org_id`, `triggered_by` (user) and `request_id`; every queue message has `{orgId, userId, requestId}`; the delivered event's `_meta["stockroom/company"]` is the subscriber's own company.
- **Reads are company-scoped twice**: `WHERE org_id = <company from the token>` plus forced row-level security on `event_outbox`. A poll cursor is only a position number, so another company's cursor just means "after position N in *my* events".
- **Subscriptions** live in the company's own `CompanyEvents` object, named from the verified company id, never from input. No method or tool takes a company or user id.
- **Delivery re-checks** the subscriber's membership in D1 right before each POST (authority at run time); a removed member's subscriptions are deleted and nothing is sent.
- **A forged message** naming company A's event id under company B fans out nothing (B's outbox doesn't have it).

Tests that prove it (`test/tenancy/events.node.test.ts`, real Postgres): SHOP's order reaches only SHOP's subscriber, never RETAIL's; the forged publish message delivers nothing; RETAIL's poll from position 0 and from SHOP's cursor, and its `list_recent_events`, contain none of SHOP's events; a removed subscriber gets nothing and loses their subscriptions. `test/events.test.ts` checks that company A's `CompanyEvents` object doesn't contain company B's subscriptions.

## Client support (from the client matrix, December 2026)

From https://modelcontextprotocol.io/extensions/client-matrix and OpenAI's MCP Events page:

| Client | Events support |
| --- | --- |
| claude.ai, Claude Desktop, Claude Code | **None yet** (claude.ai declared only `io.modelcontextprotocol/ui` in step 14's logs) |
| ChatGPT | **Webhook only**, in Work chats (business workspaces) and dots; no poll, no push |
| Others (for interest) | OpenCode, Docker Agent: push; fast-agent: poll + push; Hermes Agent, OpenClaw, Eve: webhook |

So in Claude, and in my personal ChatGPT, the events are reached through the **`list_recent_events` fallback tool**, and the extension itself (poll and webhook) is proven by the tests and the live smoke script.

## Testing

### Automated (`npm test`)

`npm test` on 9 December 2026: **69 Worker tests** (11 files, Workers runtime) and **216 database tests** (8 files, real Postgres on `step-15-dev`) pass. One full run had 3 failures in `reports.node.test.ts`, all `ENOTFOUND` (my internet's DNS dropped for a moment); that file re-run alone: 15 of 15 pass.

New in this step:

- `test/tenancy/events.node.test.ts` (16 tests, real Postgres on `step-15-dev`): outbox written in the order's transaction with the envelope and a small payload; a rolled-back order writes and queues nothing; queue down after commit -> order saved, sweeper publishes later; threshold fires once per month, and once even when two orders cross at the same moment; tenant isolation (webhook, forged message, poll, list tool, removed member); **duplicate delivery ignored** (the same queue message twice is skipped; a copy that reaches the receiver has the same eventId and is processed once); a failing endpoint is retried then delivered once; server-side filters; URL checks (http, private, metadata, IPv6, local names, ports, private DNS answers); subscribe errors (unknown event, bad arguments, weak secret, failed challenge); subscribing twice = one subscription.
- `test/events.test.ts` (3 tests, in the Workers runtime): `server/discover` declares Events; `events/list` describes both events with schemas; unknown event `-32023`; push `-32026`; `list_recent_events` is read-only; `CompanyEvents` objects are separate per company.

### Live (`node scripts/smoke.mjs <url> --seed --events`), 9 December 2026

On the deployed Worker, as a new throwaway company:

- `server/discover`: events extension declared; `events/list`: `order.created [poll,webhook]`, `sales.threshold_reached [poll,webhook]`
- `events/poll` with `cursor: null` -> start from now; set `monthly_sales_threshold` to 1; `create_order` -> `events/poll` returned exactly one `order.created` (SO-1297) and one `sales.threshold_reached` (2026-12); polling again with the new cursor returned nothing (nothing twice)
- `list_recent_events` showed both, with next steps
- `events/stream` -> `-32026 Unsupported`; subscribing `https://169.254.169.254/…` -> refused (private address)
- **Webhook, live**: subscribed `/demo-inbox/<random>` (passed the challenge), created SO-1298, and about 17 s later the receiver had the `order.created` event (one copy), with a **valid signature** checked by the script with its own secret; then `events/unsubscribe`

### In Claude (claude.ai web), 9 December 2026

Connector "Stockroom step 15", new account (store6@…), company "store 6's company" (`sslTOeQ1…`), seeded with the demo sales and the standard policies on branch `step-15`. Claude has no Events support, so it used the fallback tool.

1. "Set my company's monthly sales threshold to 1 rupee, then create an order for Hamid Kiryana: 2 units of Cooking Oil 1L." -> Claude called `update_company_settings` (`monthly_sales_threshold` 500,000 -> 1) and `create_order` -> **SO-1296**, Rs 1,380 (`claude-threshold-order.png`).
2. "What's new in my store? Show me the recent events and what I should do next." -> Claude called `list_recent_events` and listed both events from that order: **order.created** (SO-1296, Hamid Kiryana, Rs 1,380) and **sales.threshold_reached** (December, Rs 1,380 passed the 1 PKR threshold, once a month), then suggested the next steps from the events: a sales summary chart or a December report task, checking SO-1296, and putting the threshold back to a real figure (`claude.png`).

In Neon both events are in the outbox with the same envelope, written at 12:04:15 UTC and published by the queue 9 seconds later.

### In ChatGPT, 9 December 2026

Custom MCP server "Stockroom step 15" in ChatGPT Plugins, a second new account (store7@…), its own company "store 7's company" (`HgF8TtH9…`), seeded the same way. This is a personal ChatGPT account, not a business workspace, so ChatGPT's webhook Events support (Work chats only) doesn't apply; it used the fallback tool like Claude.

1. "Set my company's monthly sales threshold to 1000 rupees, then create an order for Lahore Traders: 3 units of Cooking Oil 1L." -> ChatGPT first showed Lahore Traders' recent orders in the **orders table widget** (`chatgpt-orders-table.png`), then changed the threshold (500,000 -> 1,000) and created **SO-1296**, Rs 2,070 (`chatgpt-threshold-order.png`).
2. "What's new in my store? Show me the recent events and what I should do next." -> ChatGPT found **2 new events** from that order (order.created and the December threshold, Rs 2,070 against Rs 1,000), opened the **sales chart widget** for December on its own, and listed next steps, offering a December report (`chatgpt.png`, `chatgpt-next-steps.png`).

**Tenant isolation, seen live:** both companies have an order called SO-1296 and both crossed December's threshold, but each AI app only saw its own company's events: Claude's store 6 saw Rs 1,380, ChatGPT's store 7 saw Rs 2,070. In Neon the four rows carry their own `org_id`, and each pair was published by the queue within 10 seconds.

## How to trigger each event and confirm it arrived

| Event | Trigger | Confirm |
| --- | --- | --- |
| `order.created` | Ask the AI to create an order (or `create_order`, the order form, `submit_draft`) | Ask "anything new?" (`list_recent_events`), or `events/poll` from the cursor you had, or the demo webhook receiver (`--events` in the smoke script) |
| `sales.threshold_reached` | As an admin, lower `monthly_sales_threshold` below this month's sales (`update_company_settings`), then create one order this month | Same; it appears once for the month, and not again for the next order |

## Resources for this step

| Resource | Name / id |
| --- | --- |
| Worker | `learn-mcp-step-15` (account 2) |
| D1 (sign-in) | `learn-mcp-step-15-auth` `a0343986-326c-4492-bc46-c4ef924847ab` |
| KV (cache, demo inbox) | `b91de0d9378d460fb3e3628d7127e02f` |
| Queues | `learn-mcp-step-15-order-imports` (+ `-dlq`), `learn-mcp-step-15-events` (+ `-dlq`) |
| Workflow | `learn-mcp-step-15-sales-report` (binding `SALES_REPORT`) |
| Durable Objects | `UserState` (v1), `CompanyEvents` (v2) |
| Cron | `*/10 * * * *` (outbox sweeper) |
| Hyperdrive | `learn-mcp-step-15` `af19e073…`, `learn-mcp-step-15-enterprise` `f97b2758…` (caching off) |
| Neon | project `learn-mcp-2`: branches `step-15` (live) and `step-15-dev` (tests) |
| Secret | its own `BETTER_AUTH_SECRET` |

Cloudflare account 2 now has **10 of 10** free Hyperdrive configs (steps 11 to 15, two each), so step 16 needs a decision first.

## Project defence (milestone)

(to do: video link)

## Practice questions

(to do)

## Reflection

(to do: three lines in my own words)
