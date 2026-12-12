-- 002: First Normal Form (1NF)
--
-- RULE: every cell holds ONE value (no lists), every column holds one kind of
-- value, and each row can be told apart by a key.
--
-- WHAT BREAKS IT in staging.flat_sales:
--   * product_name, category, unit_price and quantity on orders SO-0901,
--     SO-0902 and SO-0903 hold comma-separated LISTS, e.g.
--     product_name = 'Sugar 1kg, Black Tea 950g', quantity = '10, 2'.
--   * unit_price and quantity are text, so '12' and 'twelve' would both fit.
--
-- FIX: split each list into one row per product (the n-th product goes with
-- the n-th category, price and quantity), number the lines again, and store
-- numbers as numbers.

CREATE TABLE staging.sales_1nf (
  order_id       text          NOT NULL,
  line_no        integer       NOT NULL,
  order_date     date          NOT NULL,
  customer_name  text          NOT NULL,
  customer_email text          NOT NULL,
  customer_city  text          NOT NULL,
  product_name   text          NOT NULL,
  category       text          NOT NULL,
  unit_price     numeric(10,2) NOT NULL,
  quantity       integer       NOT NULL,
  PRIMARY KEY (order_id, line_no)
);

INSERT INTO staging.sales_1nf
SELECT
  f.order_id,
  -- Lines inside a split cell become lines 1, 2, 3 ... of that order.
  row_number() OVER (PARTITION BY f.order_id ORDER BY f.line_no, parts.n) AS line_no,
  f.order_date, f.customer_name, f.customer_email, f.customer_city,
  trim(parts.product_name),
  trim(parts.category),
  trim(parts.unit_price)::numeric(10,2),
  trim(parts.quantity)::integer
FROM staging.flat_sales AS f
-- unnest(...) WITH ORDINALITY turns the four lists into rows, keeping their
-- positions together: n = 1 is the first product with the first price, etc.
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_name, ','),
  string_to_array(f.category, ','),
  string_to_array(f.unit_price, ','),
  string_to_array(f.quantity, ',')
) WITH ORDINALITY AS parts(product_name, category, unit_price, quantity, n);
