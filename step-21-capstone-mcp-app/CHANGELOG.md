# Changelog: Stockroom Inventory

Newest first. Each entry says what changed for the people using the server, and any migration. See RELEASE.md for how a release ships.

## 0.21.1 (12 Dec 2026)

- **SKUs may contain "." and "/"** (for example `CBL-2.5MM`, `PIPE-1/2IN`). Found by the manual eval in claude.ai (E22): adding the product "CBL-2.5MM" was refused. The tool's check and the database's rule now match.
- **Roles say "manager" and "staff" everywhere.** `list_my_companies`, `list_company_members` and `invite_member` used Better Auth's words (admin, member), so in the eval (E24) Claude told a manager "you are admin, not manager". `invite_member` now takes `staff` or `manager`. (A rename of an input value: no client depends on it yet, so no transition period.)
- Migration: Neon `003_sku_allows_dot_and_slash.sql` (only widens the rule; applied on dev, staging, then production before the deploy).

## 0.21.0 (12 Dec 2026)

First release of **Stockroom Inventory**, a new product (built from the Step 20 sales server's foundations: sign-in, companies and roles, tenant context, confirmations, rate limits, observability, staging and production).

- **Stock:** `list_stock` (STOCK TABLE screen: search, low/out filter, on order, value), `get_product` (history), `record_stock_movement` (sold, damaged, returned, received, adjustment, count; never below zero).
- **Suppliers and products:** `list_suppliers`, `add_supplier`, `add_product` (managers).
- **Purchase orders:** `open_reorder_form` (REORDER FORM screen), `create_purchase_order`, `get_purchase_order` (PURCHASE ORDER CARD screen), `list_purchase_orders`, `approve_purchase_order` (managers), `receive_delivery`, `cancel_purchase_order` (asks the person to type the number). Orders above the company's approval threshold wait for a manager; a Workflow reminds, sends approved orders and waits for the delivery.
- **Overview:** `show_inventory_dashboard` (INVENTORY DASHBOARD screen: KPIs, goods in and out, urgent items, latest orders).
- **Resources and prompts:** `inventory://catalog`, `inventory://suppliers/{id}/terms`; prompts `weekly-stock-check`, `review-pending-approvals`.
- **Company:** `get_company_settings` / `update_company_settings` (currency, approval threshold), members, invitations, roles (manager = owner or admin, staff = member).
- Removed from the Step 20 server: sales, orders, policies and search, drafts, imports, reports, tasks, events, billing, KV.
- Migrations: Neon `001_inventory_schema.sql`, `002_connector_role_and_rls.sql` on the new project `stockroom-inventory` (branches production, staging, dev). D1 `0001` to `0003` on new sign-in databases.
