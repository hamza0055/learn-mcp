# Observability: where to look when something breaks (step 21)

Live servers: production https://learn-mcp-step-21.learn-mcp-step-16.workers.dev/mcp, staging https://learn-mcp-step-21-staging.learn-mcp-step-16.workers.dev/mcp

Three tools, three questions:

| Question | Look at | Where |
|---|---|---|
| **What happened** on one call? Who, which tool, what result? | **Logs** (Workers Logs) | Cloudflare dashboard → Workers & Pages → `learn-mcp-step-21` (or `learn-mcp-step-21-staging`) → **Observability** → **Events** (logs) |
| **Where did the time go** on one call? Neon, a queue, the Workflow? | **Traces** | same page → **Traces**, or open a log line and follow its trace |
| **Is it healthy overall?** Requests, errors, CPU time | **Metrics** | Workers & Pages → `learn-mcp-step-21` (or `learn-mcp-step-21-staging`) → **Metrics** |

Turned on in `cloudflare.config.ts` (`observability.logs` and `observability.traces`, both at sampling 1, every request, fine at this traffic).

## Logs: one structured line per tool call

Every tool call writes one JSON line (the guard in `src/rate-limit.ts`). Workers Logs turns each field into something you can filter and count:

```json
{"event":"audit_tool_call","org":"j7er...","user":"aB3x...","requestId":"9f1c...","tool":"create_purchase_order","kind":"write","result":"ok","ms":412}
```

| Field | Meaning |
|---|---|
| `event` | always `audit_tool_call` for tool calls |
| `org`, `user` | company and user ids from the verified token (ids only, never names or emails) |
| `requestId` | one id per request: the purchase-order Workflow carries it too, so you can follow one request into the background |
| `tool`, `kind` | which tool, and `read` or `write` |
| `result` | one word: `ok`, `error`, `exception`, `rate_limited`, `forbidden_scope`, `confirmation_asked`, `confirmation_refused`, `input_required` |
| `ms` | how long the tool took |
| `errorType` | only on `exception`: the error's code or class (`ECONNRESET`, `23505`, `TypeError`), **never its message**, which can contain SQL, an email or a connection string |

Never logged: tokens, secrets, tool arguments, tool results, customer names, emails. `test/security.test.ts` fails if a log line ever contains the caller's token, email, a customer name or a secret, or if a new field appears without being added to the test on purpose.

The purchase-order Workflow logs its own lines with the same `org` and `requestId`: `po_tracking_started`, `po_approval_reminder`, `po_sent_to_supplier`, `po_send_refused_authority_lost`, `po_expired`, `po_delivery_reminder`, `po_overdue_stop_reminding`, `po_flow_finished`. Tools also log `stock_movement_recorded`, `po_cancelled`, `member_removed`.

**Useful filters** (Observability → Events → add a filter, or the query builder):

- `event = audit_tool_call AND result = exception` → every crashed tool call, with `errorType`
- `event = audit_tool_call AND ms > 3000` → slow calls
- `requestId = <id>` → everything one request did, in the foreground and the background
- `org = <orgId>` → one company's activity, when that company reports a problem
- group by `tool`, count → which tools are used

## Traces: one tool call across services

Cloudflare traces every request and every call it makes (fetch, D1, Durable Objects, Workflows) automatically. Our own **custom spans** (`src/observability.ts`) name the parts Cloudflare can't see:

```
POST /mcp
 └ tool create_purchase_order            (tool, org, requestId)       src/rate-limit.ts
    ├ D1 / Durable Object calls  (sign-in, rate limit)         automatic
    ├ db.transaction            (org)                          src/db.ts
    │   └ db.connect                                           the wait for a Neon connection
    └ Workflow create / sendEvent (PO approval)                automatic
```

A failed span gets an `error.type` attribute (the type only).

**Reading one:** a slow `create_purchase_order` whose time is mostly inside `db.connect` means waiting for Neon (a sleeping branch, or Hyperdrive), not a slow query: look at how the Worker reaches Neon before touching SQL.

## When a client reports a problem

1. Ask for the time and what they asked. In **Events**, filter `event = audit_tool_call` around that time (and `org` if you know the company).
2. Find the call: its `tool`, `result` and `ms` say what happened. `exception` + `errorType` points at the kind of failure.
3. Copy its `requestId` and filter on it to see the background work it started (the purchase-order Workflow steps).
4. Open the trace from the log line to see where the time went.
5. Check **Metrics** for the same minutes: one bad call, or errors for everyone?
6. Write a test that reproduces it before fixing (see the tests in `test/`).

## Limits

Workers Logs keeps logs for a limited time on the free plan, and traces 7 days. Tracing is in open beta on Cloudflare: span names may change. Sampling is 1 now; lower `head_sampling_rate` when traffic grows.
