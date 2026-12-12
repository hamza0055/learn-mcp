-- 002: the Worker's least-privilege role, and row-level security on every table.
--
-- TWO ROLES, TWO JOBS
--   owner (neondb_owner): owns the tables, runs migrations and the seed.
--     Only used from your own machine, never by the Worker.
--   mcp_connector: the ONLY role the Worker (through Hyperdrive) logs in as.
--     It reads and writes ROWS of the business tables, nothing more: no
--     CREATE, ALTER, DROP or TRUNCATE, and NO BYPASSRLS, so row-level
--     security always applies to it. Created WITHOUT a password;
--     scripts/connector-role.mjs gives it a random one per branch.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'mcp_connector') THEN
    CREATE ROLE mcp_connector NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END
$$;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO mcp_connector;

-- Rows only. stock_movements is a LEDGER: the connector may add a movement
-- but never change or delete one (a mistake is corrected with a new
-- 'adjustment' movement, so the history stays true).
GRANT SELECT, INSERT, UPDATE ON public.suppliers, public.products, public.purchase_orders, public.company_settings TO mcp_connector;
GRANT SELECT, INSERT, DELETE ON public.purchase_order_lines TO mcp_connector;
GRANT SELECT, INSERT ON public.stock_movements TO mcp_connector;
GRANT SELECT ON public.stock_levels TO mcp_connector;

-- A SECURITY DEFINER function runs with its owner's rights and could step
-- around row-level security, so new functions are not callable by default.
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- ROW-LEVEL SECURITY. A row is visible, and may be written, only when its
-- org_id equals the company set for THIS transaction by forTenant()
-- (src/db.ts): set_config('app.tenant_id', <company>, true). With no company
-- set, current_setting(..., true) is NULL or '', which matches NO row, so a
-- query that forgot the company sees nothing instead of everything.
-- FORCE makes the rules apply to the table owner as well.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['suppliers', 'products', 'purchase_orders', 'purchase_order_lines', 'stock_movements', 'company_settings'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I FOR ALL TO mcp_connector '
      'USING (org_id = current_setting(''app.tenant_id'', true)) '
      'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
    -- TRUNCATE ignores row-level security: nobody gets it.
    EXECUTE format('REVOKE TRUNCATE ON public.%I FROM PUBLIC, mcp_connector', t);
  END LOOP;
END
$$;
