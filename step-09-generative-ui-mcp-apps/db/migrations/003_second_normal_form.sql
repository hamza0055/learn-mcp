-- 003: Second Normal Form (2NF)
--
-- RULE: be in 1NF, and every non-key column must depend on the WHOLE key,
-- not just part of it.
--
-- WHAT BREAKS IT in staging.sales_1nf: the key is (order_id, line_no), but
--   order_date, customer_name, customer_email and customer_city depend on
--   order_id ALONE. Every line of the same order repeats them (a "partial
--   dependency"). An order with 4 lines stores its date 4 times.
--
-- FIX: split into two tables.
--   staging.orders_2nf      : one row per order      (key: order_id)
--   staging.order_lines_2nf : one row per order line (key: order_id, line_no)

CREATE TABLE staging.orders_2nf (
  order_id       text NOT NULL PRIMARY KEY,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL
);

CREATE TABLE staging.order_lines_2nf (
  order_id     text          NOT NULL REFERENCES staging.orders_2nf (order_id),
  line_no      integer       NOT NULL,
  product_name text          NOT NULL,
  category     text          NOT NULL,
  unit_price   numeric(10,2) NOT NULL,
  quantity     integer       NOT NULL,
  PRIMARY KEY (order_id, line_no)
);

-- DISTINCT ON keeps one row per order (all lines of an order agree on these).
INSERT INTO staging.orders_2nf
SELECT DISTINCT ON (order_id) order_id, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf
ORDER BY order_id, line_no;

INSERT INTO staging.order_lines_2nf
SELECT order_id, line_no, product_name, category, unit_price, quantity
FROM staging.sales_1nf;
