-- 015: business EVENTS through a transactional outbox (step 15)
--
-- Two events leave this server:
--   order.created            a new order was saved (create_order, submit_draft)
--   sales.threshold_reached  a month's sales crossed the company's threshold
--                            (company_settings.monthly_sales_threshold, migration 016)
--
-- THE OUTBOX PATTERN. An event is NOT sent from inside a tool. It is written
-- as a row of event_outbox in the SAME transaction as the change that caused
-- it (the order). So:
--   * the order commits      -> its event row commits with it (never lost)
--   * the order rolls back   -> its event row rolls back too (never sent)
-- After the commit, the Worker puts the event ids on a queue; the queue
-- consumer delivers them. If that send fails, the row is still here with
-- published_at NULL, and the cron sweeper publishes it later.
--
-- The same rows answer events/poll and list_recent_events (clients that
-- can't receive webhooks ask here), so every delivery mode reads ONE source.
--
-- Like every business table: org_id in the key, row-level security FORCED
-- with USING and WITH CHECK, and the connector may read, add and mark rows
-- published, but never DELETE or TRUNCATE them.

CREATE TABLE public.event_outbox (
  org_id        text        NOT NULL CHECK (org_id <> ''),
  -- Unique id of this event. Every delivery of it (poll, webhook, retry)
  -- carries the same id, so a client that sees it twice ignores the copy.
  event_id      text        NOT NULL CHECK (event_id ~ '^evt_[a-z0-9]{20,40}$'),
  -- Position in the company's stream of events; the poll cursor is built from
  -- it. Within one company, rows are written under the orders advisory lock
  -- (create_order and imports both take it), so they commit in seq order.
  seq           bigint      GENERATED ALWAYS AS IDENTITY,
  name          text        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  -- The small payload (ids and totals, no personal data beyond a customer
  -- name). Capped so nobody can turn the outbox into a document store.
  data          jsonb       NOT NULL CHECK (jsonb_typeof(data) = 'object' AND pg_column_size(data) <= 2048),
  occurred_at   timestamptz NOT NULL DEFAULT now(),
  -- The TENANT ENVELOPE of the request that caused it (AGENTS.md).
  triggered_by  text        NOT NULL CHECK (triggered_by <> ''),
  request_id    text        NOT NULL CHECK (request_id <> ''),
  -- NULL until the event is on the queue. The sweeper looks for old NULLs.
  published_at  timestamptz,
  PRIMARY KEY (org_id, event_id),
  UNIQUE (org_id, seq)
);

-- events/poll and list_recent_events read a company's events in order.
CREATE INDEX event_outbox_by_seq ON public.event_outbox (org_id, seq);
-- The sweeper finds events that never reached the queue.
CREATE INDEX event_outbox_unpublished ON public.event_outbox (org_id, seq) WHERE published_at IS NULL;

-- "Send the threshold event ONCE": one row per company, month and threshold.
-- The primary key makes a second notice for the same month impossible, even
-- if two orders cross the line at the same moment. If an admin RAISES the
-- threshold, the new amount can fire once more that month.
CREATE TABLE public.sales_threshold_notices (
  org_id     text          NOT NULL CHECK (org_id <> ''),
  month      date          NOT NULL CHECK (extract(day FROM month) = 1),
  threshold  numeric(12,2) NOT NULL CHECK (threshold >= 0),
  event_id   text          NOT NULL,
  sent_at    timestamptz   NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, month, threshold),
  FOREIGN KEY (org_id, event_id) REFERENCES public.event_outbox (org_id, event_id)
);

ALTER TABLE public.event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_outbox FORCE  ROW LEVEL SECURITY;
ALTER TABLE public.sales_threshold_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_threshold_notices FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON public.event_outbox FOR ALL TO mcp_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON public.sales_threshold_notices FOR ALL TO mcp_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- UPDATE only to set published_at; no DELETE: events are history.
GRANT SELECT, INSERT ON public.event_outbox TO mcp_connector;
GRANT UPDATE (published_at) ON public.event_outbox TO mcp_connector;
GRANT SELECT, INSERT ON public.sales_threshold_notices TO mcp_connector;

REVOKE TRUNCATE ON public.event_outbox FROM CURRENT_USER;
REVOKE TRUNCATE ON public.sales_threshold_notices FROM CURRENT_USER;
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.event_outbox
  FOR EACH STATEMENT EXECUTE FUNCTION public.refuse_truncate();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.sales_threshold_notices
  FOR EACH STATEMENT EXECUTE FUNCTION public.refuse_truncate();
