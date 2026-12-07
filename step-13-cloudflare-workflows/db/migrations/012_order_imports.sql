-- 012: background order imports (step 12)
--
-- bulk_import_orders takes a CSV, records ONE row in `imports`, splits the
-- CSV rows into batches of 50 and puts each batch on a Cloudflare Queue.
-- The Worker's queue consumer then saves the rows in the background.
--
--   imports      one row per import: who started it, how many rows, its state
--   import_rows  one row per CSV row that has been handled: done (with the
--                order it became) or failed (with a reason the user can fix)
--
-- IDEMPOTENT: a queue delivers each message AT LEAST once, so the same batch
-- can arrive twice. The primary key (org_id, import_id, row_no) means each
-- CSV row can be recorded only once, and the consumer saves a row's order and
-- its import_rows line in the SAME transaction. So a repeated batch finds its
-- rows already recorded and skips them: no second order is ever made.
--
-- get_import_status reads both tables: rows done, rows failed and why, and
-- whether every row has been handled yet.
--
-- Like every business table: org_id in the key, row-level security FORCED,
-- USING and WITH CHECK on the company set for the transaction, and the
-- connector may read and write rows but never DELETE or TRUNCATE them.

CREATE TABLE public.imports (
  org_id         text        NOT NULL CHECK (org_id <> ''),
  import_id      text        NOT NULL CHECK (import_id ~ '^imp_[a-z0-9]{8,40}$'),
  -- The user who started it (the token's "sub"). The consumer re-checks that
  -- this user is STILL an admin of the company before writing each batch.
  started_by     text        NOT NULL CHECK (started_by <> ''),
  total_rows     integer     NOT NULL CHECK (total_rows BETWEEN 1 AND 1000),
  total_batches  integer     NOT NULL CHECK (total_batches BETWEEN 1 AND 100),
  -- queued   -> batches are on the queue (or being worked on)
  -- finished -> every row is done or failed
  -- refused  -> stopped: the user lost the right to import (reason says why)
  -- failed   -> the batches could not be put on the queue at all
  status         text        NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'finished', 'refused', 'failed')),
  reason         text        CHECK (reason IS NULL OR length(reason) <= 300),
  created_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  PRIMARY KEY (org_id, import_id)
);

-- get_import_status lists a user's recent imports, newest first.
CREATE INDEX imports_by_user ON public.imports (org_id, started_by, created_at DESC);

CREATE TABLE public.import_rows (
  org_id     text    NOT NULL,
  import_id  text    NOT NULL,
  -- The line number in the CSV file (the header is line 1), so the user can
  -- find the row in their own spreadsheet.
  row_no     integer NOT NULL CHECK (row_no BETWEEN 2 AND 1001),
  status     text    NOT NULL CHECK (status IN ('done', 'failed')),
  -- done: the order this row became.  failed: why, in words the user can act on.
  order_id   text,
  reason     text    CHECK (reason IS NULL OR length(reason) <= 300),
  CHECK ((status = 'done' AND order_id IS NOT NULL) OR (status = 'failed' AND reason IS NOT NULL)),
  PRIMARY KEY (org_id, import_id, row_no),
  FOREIGN KEY (org_id, import_id) REFERENCES public.imports (org_id, import_id)
);

ALTER TABLE public.imports     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.imports     FORCE  ROW LEVEL SECURITY;
ALTER TABLE public.import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_rows FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON public.imports FOR ALL TO mcp_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

CREATE POLICY tenant_isolation ON public.import_rows FOR ALL TO mcp_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON public.imports     TO mcp_connector;
GRANT SELECT, INSERT, UPDATE ON public.import_rows TO mcp_connector;

REVOKE TRUNCATE ON public.imports, public.import_rows FROM CURRENT_USER;
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.imports
  FOR EACH STATEMENT EXECUTE FUNCTION public.refuse_truncate();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.import_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.refuse_truncate();
