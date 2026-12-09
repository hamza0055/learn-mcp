-- 007: per-company settings
--
-- Each company keeps its own rules here instead of in per-company code
-- (book lesson 19.11): which currency it reports in, which month its
-- financial year starts, and the order value above which a sale counts as
-- "large". One row per company; a company with no row uses the defaults the
-- tool shows.
--
-- Like every business table: org_id in the key, row-level security FORCED,
-- USING and WITH CHECK on the company set for the transaction, and the
-- connector may read and write rows but never DELETE or TRUNCATE them.
-- The Worker caches a company's row in Workers KV under org:<orgId>:settings
-- (src/company.ts) and clears that entry when an admin updates it.

CREATE TABLE public.company_settings (
  org_id                  text          PRIMARY KEY CHECK (org_id <> ''),
  currency                text          NOT NULL DEFAULT 'PKR' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month smallint      NOT NULL DEFAULT 7 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold         numeric(12,2) NOT NULL DEFAULT 100000 CHECK (sales_threshold >= 0),
  updated_at              timestamptz   NOT NULL DEFAULT now(),
  updated_by              text          NOT NULL
);

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON public.company_settings FOR ALL TO mcp_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON public.company_settings TO mcp_connector;

REVOKE TRUNCATE ON public.company_settings FROM CURRENT_USER;
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.company_settings
  FOR EACH STATEMENT EXECUTE FUNCTION public.refuse_truncate();
