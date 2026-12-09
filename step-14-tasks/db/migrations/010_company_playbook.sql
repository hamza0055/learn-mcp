-- 010: each company's sales playbook (step 10)
--
-- The server builds a "company-playbook" skill for each company from this
-- row (src/skills/company-playbook.ts): the company's monthly sales target,
-- its product terms and its sign-off steps. A company admin edits it with
-- the admin-only update_company_playbook tool.
--
-- This text is written by a person at the company, so it is DATA, never
-- instructions: the columns are short, single-line plain text (the CHECKs
-- below repeat the tool's limits, so the database refuses anything longer
-- even if the code were wrong), and the skill shows them only as quoted
-- data under a heading that says so.
--
-- One row per company; a company with no row gets a playbook that says
-- "nothing set yet". Like every business table: org_id in the key,
-- row-level security FORCED, USING and WITH CHECK on the company set for the
-- transaction, and the connector may read and write rows but never DELETE
-- or TRUNCATE them.

CREATE TABLE public.company_playbook (
  org_id               text          PRIMARY KEY CHECK (org_id <> ''),
  -- Monthly sales target, in the company's currency (company_settings).
  monthly_sales_target numeric(14,2) CHECK (monthly_sales_target IS NULL OR monthly_sales_target BETWEEN 0 AND 1000000000),
  -- Up to 10 product terms, e.g. "Cooking Oil 5L: minimum order 10 cartons".
  product_terms        text[]        NOT NULL DEFAULT '{}' CHECK (cardinality(product_terms) <= 10),
  -- Up to 8 sign-off steps, in order, e.g. "Orders above 200,000 need the owner's OK".
  signoff_steps        text[]        NOT NULL DEFAULT '{}' CHECK (cardinality(signoff_steps) <= 8),
  -- Bumped on every change: shown in the skill, so its digest always changes.
  revision             integer       NOT NULL DEFAULT 1 CHECK (revision >= 1),
  updated_at           timestamptz   NOT NULL DEFAULT now(),
  updated_by           text          NOT NULL
);

-- Every item: 1 to 200 characters, one line, no backticks (they could close
-- the quoted block the skill puts them in). array_to_string joins the items
-- with a newline so a single regex checks them all.
CREATE FUNCTION public.playbook_items_ok(items text[], max_len int) RETURNS boolean
  LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(bool_and(length(i) BETWEEN 1 AND max_len AND i !~ '[\r\n`<>]'), true)
    FROM unnest(items) AS i
  $$;

ALTER TABLE public.company_playbook
  ADD CONSTRAINT product_terms_ok CHECK (public.playbook_items_ok(product_terms, 200)),
  ADD CONSTRAINT signoff_steps_ok CHECK (public.playbook_items_ok(signoff_steps, 200));

ALTER TABLE public.company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbook FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON public.company_playbook FOR ALL TO mcp_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON public.company_playbook TO mcp_connector;
GRANT EXECUTE ON FUNCTION public.playbook_items_ok(text[], int) TO mcp_connector;

REVOKE TRUNCATE ON public.company_playbook FROM CURRENT_USER;
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.company_playbook
  FOR EACH STATEMENT EXECUTE FUNCTION public.refuse_truncate();
