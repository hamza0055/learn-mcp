# Step 05 notes: relational databases and normal forms with Neon

**Live MCP URL:** https://learn-mcp-step-05.hamza0055.workers.dev/mcp

## What this step adds

- **Neon Postgres** is now the business database. **D1** keeps only sign-in data, in this step's own database `learn-mcp-step-05-auth`. (I first shared step 04's D1, but its signing key is encrypted with step 04's secret, so this Worker crashed when issuing tokens. Lesson: each step gets its own auth database and secret.)
- The KV notes tools, the `note://` resource, the `summarize_notes` prompt and the `NOTES` binding are gone. `whoami` and `list_company_members` stay.
- Driver: `@neondatabase/serverless` over HTTP (`src/db.ts`). Every query uses the `sql\`...\`` tag, so values travel as parameters, never as SQL text.
- Migrations: numbered files in `db/migrations/`, applied in order by `npm run migrate` (`scripts/migrate.mjs`). It records each file in `public.schema_migrations` and runs each file in a transaction.
- Neon branches: `step-05` (the live Worker's database) and `dev` (made from `step-05`, for experiments; `.dev.vars` points at it). Both have auto-delete turned off.

## The flat spreadsheet (`001_flat_sales.sql`)

`staging.flat_sales` is a year of sales (Dec 2025 to Nov 2026) the way a small business keeps it in Excel: 709 order lines, 298 orders, 12 shops, 14 products. Every line repeats the customer's name, email and city and the product's name, category and price.

Anomalies, shown with the queries in `db/demos/anomalies.sql` (run them with `node scripts/sql.mjs db/demos/anomalies.sql`; the demo changes are rolled back):

| Anomaly | What the query showed |
| --- | --- |
| **Update** | Hamid Kiryana has two cities: Multan on 24 rows (Dec to Jun) and Bahawalpur on 29 rows (Jul to Nov). Changing Karachi Foods' email on one row left it with two emails (1 new, 50 old). Cooking Oil 1L shows two prices, 640 and 690 |
| **Insert** | A new product, Honey 500g, can't be added until someone orders it: `null value in column "order_id" ... violates not-null constraint` |
| **Delete** | Deleting Quetta Cash & Carry's orders also deleted the only record of its email and city (72 rows, then 0) |

## Normalizing, one form at a time

### 1NF: one value per cell (`002_first_normal_form.sql`)

- **Rule:** every cell holds a single value, each column holds one kind of value, and a key tells the rows apart.
- **What broke it:** orders SO-0901, SO-0902 and SO-0903 keep lists in `product_name`, `category`, `unit_price` and `quantity` (for example `'Sugar 1kg, Black Tea 950g'` and `'10, 2'`). `unit_price` and `quantity` were text.
- **Fix:** `staging.sales_1nf` splits each list into one row per product (`unnest(...) WITH ORDINALITY` keeps the n-th product with the n-th price and quantity), numbers the lines again, and stores prices as `numeric` and quantities as `integer`. 709 rows became 713.

### 2NF: depend on the whole key (`003_second_normal_form.sql`)

- **Rule:** be in 1NF, and every non-key column depends on the whole key, not part of it.
- **What broke it:** the key of `sales_1nf` is `(order_id, line_no)`, but `order_date`, `customer_name`, `customer_email` and `customer_city` depend on `order_id` alone, so every line of an order repeats them.
- **Fix:** `staging.orders_2nf` (one row per order, key `order_id`) and `staging.order_lines_2nf` (one row per line, key `(order_id, line_no)`, with a foreign key to the order).

### 3NF: nothing but the key (`004_third_normal_form.sql`)

- **Rule:** be in 2NF, and no non-key column depends on another non-key column.
- **What broke it:** in `orders_2nf`, `customer_email` and `customer_city` depend on the customer, not on the order. In `order_lines_2nf`, `category` depends on the product, and category names repeat on every product.
- **Fix:** `customers`, `categories` and `products` get their own tables, and `orders` and `order_items` point at them with foreign keys. Where the spreadsheet disagreed, the most recent order won: Hamid Kiryana's city is now Bahawalpur, stored once.

### Why `order_items.unit_price` is a copy on purpose

`products.price` is today's price, and it changes: Cooking Oil 1L went from 640 to 690 in March. An old order must keep the price the customer actually paid, so `order_items.unit_price` records the price **at the moment of sale**. It is a fact about the sale, not a copy of the product's current price, so it does not break 3NF. After normalizing, Cooking Oil's product row says 690, and its order lines still say 640 or 690. Total revenue is the same before and after normalizing: Rs 4,083,420.

## Companies in every key (book lesson 19.7)

Every row has an `org_id`: the company from step 04's sign-in. The company is part of every primary key and every foreign key:

- `orders` has the key `(org_id, order_id)` and points at `customers (org_id, customer_id)`.
- `order_items` points at `orders (org_id, order_id)` and `products (org_id, product_id)`.

So a row can only point at a row of the **same** company. Tested: inserting an order for `other-company` that points at customer 1 (which exists only for `demo`) fails with `violates foreign key constraint "orders_org_id_customer_id_fkey"`.

Constraints: `NOT NULL` on every column, `CHECK` (non-empty names, email contains `@`, `price >= 0`, `quantity > 0`, `line_no > 0`), and `UNIQUE (org_id, name)` for categories and products and `UNIQUE (org_id, email)` for customers.

The sample data lives in a demo company, `org_id = 'demo'`. `npm run seed -- <orgId>` (`scripts/seed.mjs`) copies it into a real company in one transaction, and is safe to run twice.

## ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers  ||--o{ orders : "places"
    orders     ||--|{ order_items : "has lines"
    products   ||--o{ order_items : "is sold on"

    categories {
        text org_id PK
        int category_id PK
        text name "UNIQUE per org"
    }
    products {
        text org_id PK, FK
        int product_id PK
        text name "UNIQUE per org"
        int category_id FK
        numeric price "today's price, >= 0"
    }
    customers {
        text org_id PK
        int customer_id PK
        text name
        text email "UNIQUE per org"
        text city
    }
    orders {
        text org_id PK, FK
        text order_id PK
        int customer_id FK
        date order_date
    }
    order_items {
        text org_id PK, FK
        text order_id PK, FK
        int line_no PK
        int product_id FK
        int quantity "> 0"
        numeric unit_price "price at sale"
    }
```

Every foreign key includes `org_id`, so each arrow only connects rows of the same company.

## The three tools (`src/sales.ts`)

All three are read-only (`readOnlyHint: true`), filter every business query on the caller's `org_id` from the verified token, and never accept SQL from the model.

| Tool | What it does |
| --- | --- |
| `describe_schema` | Lists the five tables, their columns, primary, foreign, unique and check keys (read from Postgres's own catalog), and how many rows the caller's company has in each |
| `answer_business_question` | One of ten named questions, each a fixed parameterized query: `monthly_revenue`, `top_products`, `top_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `slow_movers`, `inactive_customers`, `price_changes`, `sales_by_weekday` |
| `compare_designs` | Asks one of four questions (`customer_cities`, `customer_count`, `product_prices`, `total_revenue`) of the flat spreadsheet and of the company's normalized tables, and lists the anomalies. For example, the spreadsheet's SUM misses Rs 21,460 because 3 rows hold lists |

`staging.flat_sales` is the demo spreadsheet. It has no company column and holds no customer's real data, so `compare_designs` reads it for everyone as the "before" picture.

## Running it

```text
npm install
cp .dev.vars.example .dev.vars        # then fill in DATABASE_URL (dev branch) and a random BETTER_AUTH_SECRET
npm run migrate                       # applies db/migrations/ to the dev branch
npm run seed -- <orgId>               # copies the demo data into your company (orgId from the whoami tool)
npm test                              # 8 tests: sign-in, tokens, roles, admin tool, rate limit
npm run dev                           # local Worker
```

For the live database, set `$env:DATABASE_URL` to the `step-05` branch's string in PowerShell, then run `npm run migrate` and `npm run seed -- <orgId>`. The live Worker reads it from the `DATABASE_URL` Wrangler secret.

## Testing in Claude and ChatGPT

All four migrations ran cleanly on the fresh `step-05` branch (it was made empty from `production`), and the seed copied 12 customers, 14 products, 298 orders and 713 order lines into my company.

| Prompt | Claude | ChatGPT |
| --- | --- | --- |
| Explain how my sales database is organized | `describe_schema`: five tables, composite keys with `org_id`, foreign keys, why `unit_price` is on the line (`claude-schema.png`) | Same tables and record counts, 1,044 rows in all (`chatgpt-schema.png`) |
| What was my revenue each month? | `monthly_revenue`: Rs 4,083,420 from 298 orders, with a chart (`claude-monthly-revenue.png`) | |
| Which 5 products bring in the most money? | `top_products`: Basmati Rice first with Rs 1,188,250 (`claude.png`) | Same five products and amounts, with a chart (`chatgpt.png`) |
| Who are my top 3 customers, and which city? | `top_customers`: Karachi Foods, Lahore Traders, City Mart (`claude-top-customers.png`) | |
| Why did the old spreadsheet give Hamid Kiryana two cities? | `compare_designs`: an update anomaly, fixed by storing the city once in `customers` (`claude-two-cities.png`) | |

Before seeding, the new account's company got "no data" from every business question, even though the demo company and my step 04 company already had sales: one company never sees another's rows.
