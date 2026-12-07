-- 004: Third Normal Form (3NF), owned by a company
--
-- RULE: be in 2NF, and no non-key column may depend on ANOTHER non-key column
-- (no "transitive dependency"). Every fact depends on the key, the whole key,
-- and nothing but the key.
--
-- WHAT BREAKS IT in the 2NF tables:
--   * staging.orders_2nf: customer_email and customer_city depend on
--     customer_name, not on order_id. Hamid Kiryana's city is stored once per
--     order, which is how he ended up with two cities.
--   * staging.order_lines_2nf: category depends on product_name, not on the
--     line. And the category name is repeated on every product.
--
-- FIX: give customers, categories and products their own tables, and let
-- orders and lines point at them with foreign keys.
--
-- COMPANIES (TENANTS): every row belongs to one company, its org_id (the
-- company id from step 4's sign-in). The company is part of EVERY primary key
-- and EVERY foreign key (book lesson 19.7), for example orders has the key
-- (org_id, order_id) and points at customers through (org_id, customer_id).
-- So an order can only point at a customer of the SAME company: the database
-- itself refuses a row that points across companies.
--
-- The sample data is loaded into a demo company, org_id = 'demo'.
-- scripts/seed.mjs copies it into a real company.

CREATE TABLE public.categories (
  org_id      text    NOT NULL,
  category_id integer NOT NULL,
  name        text    NOT NULL CHECK (length(trim(name)) > 0),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)                       -- no duplicate category names in one company
);

CREATE TABLE public.products (
  org_id      text          NOT NULL,
  product_id  integer       NOT NULL,
  name        text          NOT NULL CHECK (length(trim(name)) > 0),
  category_id integer       NOT NULL,
  price       numeric(10,2) NOT NULL CHECK (price >= 0),  -- today's list price, in rupees
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES public.categories (org_id, category_id)
);

CREATE TABLE public.customers (
  org_id      text    NOT NULL,
  customer_id integer NOT NULL,
  name        text    NOT NULL CHECK (length(trim(name)) > 0),
  email       text    NOT NULL CHECK (email LIKE '%_@_%'),
  city        text    NOT NULL,
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)                      -- one customer per email in a company
);

CREATE TABLE public.orders (
  org_id      text    NOT NULL,
  order_id    text    NOT NULL,                -- e.g. SO-1001, from the spreadsheet
  customer_id integer NOT NULL,
  order_date  date    NOT NULL,
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES public.customers (org_id, customer_id)
);

CREATE TABLE public.order_items (
  org_id     text          NOT NULL,
  order_id   text          NOT NULL,
  line_no    integer       NOT NULL CHECK (line_no > 0),
  product_id integer       NOT NULL,
  quantity   integer       NOT NULL CHECK (quantity > 0),
  -- A COPY of the price at the moment of sale, kept on purpose. products.price
  -- is today's price and will change (Cooking Oil went from 640 to 690 in
  -- March). An old invoice must keep the price the customer actually paid, so
  -- this is a fact about the SALE, not about the product: 3NF is not broken.
  unit_price numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id)   REFERENCES public.orders (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, product_id)
);

-- Indexes for the joins and filters the tools use (a primary key already has one).
CREATE INDEX orders_by_customer   ON public.orders (org_id, customer_id);
CREATE INDEX orders_by_date       ON public.orders (org_id, order_date);
CREATE INDEX order_items_by_product ON public.order_items (org_id, product_id);

-- ---------------------------------------------------------------------------
-- Move the data into the demo company.
-- ---------------------------------------------------------------------------

INSERT INTO public.categories (org_id, category_id, name)
SELECT 'demo', row_number() OVER (ORDER BY category), category
FROM (SELECT DISTINCT category FROM staging.order_lines_2nf) AS c;

-- Today's price = the price on the product's most recent sale.
INSERT INTO public.products (org_id, product_id, name, category_id, price)
SELECT 'demo', row_number() OVER (ORDER BY p.product_name), p.product_name, c.category_id, p.unit_price
FROM (
  SELECT DISTINCT ON (l.product_name) l.product_name, l.category, l.unit_price
  FROM staging.order_lines_2nf AS l
  JOIN staging.orders_2nf AS o USING (order_id)
  ORDER BY l.product_name, o.order_date DESC, l.order_id DESC
) AS p
JOIN public.categories AS c ON c.org_id = 'demo' AND c.name = p.category;

-- One row per customer (by email). Where the spreadsheet disagrees, the most
-- recent order wins: Hamid Kiryana moved, so his city is now Bahawalpur.
INSERT INTO public.customers (org_id, customer_id, name, email, city)
SELECT 'demo', row_number() OVER (ORDER BY customer_name), customer_name, customer_email, customer_city
FROM (
  SELECT DISTINCT ON (customer_email) customer_name, customer_email, customer_city
  FROM staging.orders_2nf
  ORDER BY customer_email, order_date DESC
) AS latest;

INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
SELECT 'demo', o.order_id, c.customer_id, o.order_date
FROM staging.orders_2nf AS o
JOIN public.customers AS c ON c.org_id = 'demo' AND c.email = o.customer_email;

INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
SELECT 'demo', l.order_id, l.line_no, p.product_id, l.quantity, l.unit_price
FROM staging.order_lines_2nf AS l
JOIN public.products AS p ON p.org_id = 'demo' AND p.name = l.product_name;
