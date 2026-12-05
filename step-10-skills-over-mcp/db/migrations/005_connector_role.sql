-- 005: a least-privilege role for the Worker
--
-- TWO ROLES, TWO JOBS
--   owner role (neondb_owner): owns the tables and runs migrations. Only used
--     from your own machine (npm run migrate / seed), never by the Worker.
--   mcp_connector: the ONLY role the Worker (through Hyperdrive) logs in as.
--     It can read and write business ROWS, but it cannot change the schema
--     (no CREATE, ALTER or DROP), cannot TRUNCATE, cannot create roles or
--     databases, and has NO BYPASSRLS, so row-level security (006) always
--     applies to it.
--
-- Like a shop: the owner has the keys to the building and can move walls;
-- the cashier can ring up sales, but only at their own till.
--
-- The role is created WITHOUT a password and cannot log in yet.
-- scripts/connector-role.mjs gives it a random password on each branch, so
-- no password is ever written into this file or into git.

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'mcp_connector') THEN
    -- These "no"s are Postgres's defaults; we spell them out so a reader
    -- sees them. The data matrix test checks them on every run.
    CREATE ROLE mcp_connector NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END
$$;

-- Nobody but the owner may create objects in the public schema.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- Use the schema, and read/write rows of the five business tables. Nothing
-- else: no TRUNCATE, no REFERENCES, no TRIGGER, and no access to
-- public.schema_migrations.
GRANT USAGE ON SCHEMA public TO mcp_connector;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.categories, public.products, public.customers, public.orders, public.order_items
  TO mcp_connector;

-- compare_designs reads the demo spreadsheet. It has no company column and
-- holds the same sample for everyone, so read-only access is enough.
GRANT USAGE ON SCHEMA staging TO mcp_connector;
GRANT SELECT ON staging.flat_sales TO mcp_connector;

-- New functions in public are NOT callable by everyone by default (Postgres
-- normally grants EXECUTE to PUBLIC). A SECURITY DEFINER function runs with
-- its owner's rights, so it could step around row-level security; the
-- connector must never be able to call one by accident.
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- TRUNCATE empties a whole table and row-level security does NOT apply to
-- it. The connector never had it; take it away from the owner too, and add
-- a trigger that refuses TRUNCATE for everyone (DELETE still works, and
-- DELETE does obey row-level security).
REVOKE TRUNCATE
  ON public.categories, public.products, public.customers, public.orders, public.order_items
  FROM CURRENT_USER;

CREATE FUNCTION public.refuse_truncate() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
  RAISE EXCEPTION 'TRUNCATE is not allowed on %; delete rows with DELETE instead', TG_TABLE_NAME;
END
$$;
REVOKE EXECUTE ON FUNCTION public.refuse_truncate() FROM PUBLIC;

CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.categories  FOR EACH STATEMENT EXECUTE FUNCTION public.refuse_truncate();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.products    FOR EACH STATEMENT EXECUTE FUNCTION public.refuse_truncate();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.customers   FOR EACH STATEMENT EXECUTE FUNCTION public.refuse_truncate();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.orders      FOR EACH STATEMENT EXECUTE FUNCTION public.refuse_truncate();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.order_items FOR EACH STATEMENT EXECUTE FUNCTION public.refuse_truncate();
