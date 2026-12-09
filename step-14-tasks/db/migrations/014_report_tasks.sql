-- 014: sales reports as MCP TASKS (step 14)
--
-- Step 13's report row becomes the state behind an MCP task: the task id IS
-- the run id, which IS the Workflow instance id. tasks/get reads this row
-- (and the instance's status), so any copy of the Worker can answer for any
-- task: nothing about a task is kept in memory.
--
-- New in this step:
--   from_month, months  a report can cover any run of 1 to 36 months, starting
--                       in month from_month of report_year (step 13: always
--                       the 12 months of one calendar year, which stays the
--                       default)
--   size_orders         how many orders the period holds, counted by the first
--                       step. The confirmation form states it, and progress
--                       ("page 2 of 3") is worked out from it.
--   pages_done          how many pages of orders are added up so far (progress)
--   awaiting_confirmation  a report over 12 months waits here for the user who
--                       started it to confirm the size (the task's
--                       input_required status, answered with tasks/update)
--   cancelled           stopped by tasks/cancel, by the user declining the
--                       size, or because that user was removed while it waited
--
-- Like every step-13 write, each change is an UPDATE of one row keyed by
-- (org_id, run_id) and guarded by the status it expects (idempotent).

ALTER TABLE public.sales_reports
  ADD COLUMN from_month  integer NOT NULL DEFAULT 1  CHECK (from_month BETWEEN 1 AND 12),
  ADD COLUMN months      integer NOT NULL DEFAULT 12 CHECK (months BETWEEN 1 AND 36),
  ADD COLUMN size_orders integer CHECK (size_orders IS NULL OR size_orders >= 0),
  ADD COLUMN pages_done  integer NOT NULL DEFAULT 0  CHECK (pages_done >= 0);

-- The status list grows by two. A CHECK constraint can't be edited, so the
-- old one (named by Postgres when 013 created the table) is replaced.
ALTER TABLE public.sales_reports DROP CONSTRAINT sales_reports_status_check;
ALTER TABLE public.sales_reports ADD CONSTRAINT sales_reports_status_check
  CHECK (status IN ('running', 'awaiting_confirmation', 'awaiting_approval', 'published', 'refused', 'expired', 'failed', 'cancelled'));

-- generate_sales_report looks for a report of the SAME period still going.
CREATE INDEX sales_reports_period ON public.sales_reports (org_id, report_year, from_month, months);
