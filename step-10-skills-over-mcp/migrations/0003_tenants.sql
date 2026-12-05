-- 0003: the tenant directory (which tier each company is on).
--
-- One row per company that is NOT on the default shared tier. A company with
-- no row here is "shared": shared Neon tables with row-level security.
-- A "dedicated" company names the Hyperdrive binding (in wrangler.jsonc) that
-- reaches its own Neon database, for example HYPERDRIVE_ENTERPRISE.
--
-- Only the tenant router (src/tenant-router.ts) reads db_binding; tools never
-- know which tier they run on. Rows are added by an operator with
-- `npx wrangler d1 execute`, never by a tool.
create table "tenant" (
  "org_id"     text not null primary key references "organization" ("id") on delete cascade,
  "tier"       text not null check ("tier" in ('shared', 'dedicated')),
  "db_binding" text check ("db_binding" is null or "db_binding" like 'HYPERDRIVE_%'),
  "createdAt"  date not null default (datetime('now')),
  -- A dedicated company must say which database it uses; a shared one must not.
  check (("tier" = 'dedicated') = ("db_binding" is not null))
);
