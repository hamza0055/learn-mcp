-- 006: row-level security on every business table
--
-- Row-level security (RLS) is a filter that Postgres itself adds to EVERY
-- query on a table. Our rule: a row is visible, and may be written, only
-- when its org_id equals the company set for this transaction:
--
--   current_setting('app.tenant_id', true)
--
-- The Worker sets that with set_config('app.tenant_id', <company>, true)
-- inside forTenant() (src/db.ts). The "true" in current_setting means
-- "missing is OK": with no company set it returns NULL (or '' on a pooled
-- connection that had one before), which matches NO row. So a query that
-- forgot to set the company sees nothing, instead of everything.
--
--   ENABLE  turns RLS on for the table.
--   FORCE   makes it apply to the table's OWNER too (normally owners skip it).
--   USING       which existing rows a query can see, update or delete.
--   WITH CHECK  which rows an INSERT or UPDATE may write. Without it, a
--               connector could write a row INTO another company.
--
-- Roles with BYPASSRLS (Neon's owner role) are not affected, which is why
-- the Worker never uses the owner role.

-- An empty company id must never be a real company: '' is what an unset
-- app.tenant_id looks like on a reused connection.
ALTER TABLE public.categories  ADD CONSTRAINT categories_org_not_empty  CHECK (org_id <> '');
ALTER TABLE public.products    ADD CONSTRAINT products_org_not_empty    CHECK (org_id <> '');
ALTER TABLE public.customers   ADD CONSTRAINT customers_org_not_empty   CHECK (org_id <> '');
ALTER TABLE public.orders      ADD CONSTRAINT orders_org_not_empty      CHECK (org_id <> '');
ALTER TABLE public.order_items ADD CONSTRAINT order_items_org_not_empty CHECK (org_id <> '');

ALTER TABLE public.categories  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.categories  FORCE  ROW LEVEL SECURITY;
ALTER TABLE public.products    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products    FORCE  ROW LEVEL SECURITY;
ALTER TABLE public.customers   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customers   FORCE  ROW LEVEL SECURITY;
ALTER TABLE public.orders      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders      FORCE  ROW LEVEL SECURITY;
ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_items FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON public.categories FOR ALL TO mcp_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON public.products FOR ALL TO mcp_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON public.customers FOR ALL TO mcp_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON public.orders FOR ALL TO mcp_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON public.order_items FOR ALL TO mcp_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
