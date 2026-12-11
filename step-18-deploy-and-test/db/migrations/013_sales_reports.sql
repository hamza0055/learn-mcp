-- 013: year-end sales reports built by a Cloudflare Workflow (step 13)
--
-- start_sales_report records ONE row here, then starts a Workflow instance
-- whose id is the same run_id. The Workflow's steps fill the row in:
--
--   running            -> the Workflow is reading orders and adding them up
--   awaiting_approval  -> the report is saved; the last step waits for an
--                         admin's approval (step.waitForEvent)
--   published          -> approved, and the approver was still an admin
--   refused            -> stopped: the starter or the approver lost the right
--   expired            -> nobody approved it in time
--   failed             -> a step kept failing after its retries
--
-- current_step is what get_report_status shows while it runs ("reading
-- orders, page 2"). The Workflow engine knows whether an instance is running,
-- but not in words a user understands, so the steps write it here.
--
-- IDEMPOTENT: Workflow steps can run twice (a retry after a crash). Every
-- write here is an UPDATE of this one row, keyed by (org_id, run_id) and
-- guarded by the status it expects, so running a step again changes nothing.
--
-- Like every business table: org_id in the key, row-level security FORCED,
-- USING and WITH CHECK on the company set for the transaction, and the
-- connector may read and write rows but never DELETE or TRUNCATE them.

CREATE TABLE public.sales_reports (
  org_id        text        NOT NULL CHECK (org_id <> ''),
  -- Also the Workflow instance id. Random, but NOT the security: every read
  -- is filtered by the caller's company (and row-level security) anyway.
  run_id        text        NOT NULL CHECK (run_id ~ '^rep_[a-z0-9]{8,40}$'),
  -- The user who started it (the token's "sub"). Re-checked before publishing.
  started_by    text        NOT NULL CHECK (started_by <> ''),
  report_year   integer     NOT NULL CHECK (report_year BETWEEN 2000 AND 2100),
  status        text        NOT NULL DEFAULT 'running'
                CHECK (status IN ('running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  current_step  text        NOT NULL DEFAULT 'starting' CHECK (length(current_step) <= 120),
  reason        text        CHECK (reason IS NULL OR length(reason) <= 400),
  -- The finished report (totals by month, product and customer). Small: the
  -- top lists are cut to 10 entries, the months to 12.
  report        jsonb,
  approved_by   text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  PRIMARY KEY (org_id, run_id),
  CHECK (status NOT IN ('awaiting_approval', 'published') OR report IS NOT NULL),
  CHECK (status <> 'published' OR approved_by IS NOT NULL)
);

-- get_report_status lists a company's recent reports, newest first.
CREATE INDEX sales_reports_recent ON public.sales_reports (org_id, created_at DESC);

ALTER TABLE public.sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_reports FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON public.sales_reports FOR ALL TO mcp_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON public.sales_reports TO mcp_connector;

REVOKE TRUNCATE ON public.sales_reports FROM CURRENT_USER;
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.sales_reports
  FOR EACH STATEMENT EXECUTE FUNCTION public.refuse_truncate();
