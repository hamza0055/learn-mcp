-- How big is the flat table?
SELECT count(*) AS order_lines, count(DISTINCT order_id) AS orders, count(DISTINCT customer_name) AS customers, count(DISTINCT product_name) AS product_cells FROM staging.flat_sales;
-- ;
-- UPDATE ANOMALY (already in the data): one customer, two cities
SELECT customer_name, customer_city, count(*) AS rows, min(order_date)::text AS first_order, max(order_date)::text AS last_order
FROM staging.flat_sales WHERE customer_name = 'Hamid Kiryana' GROUP BY 1, 2 ORDER BY first_order;
-- ;
-- UPDATE ANOMALY (live demo): change Karachi Foods' email on ONE row only, then count its emails (rolled back after)
BEGIN;
UPDATE staging.flat_sales SET customer_email = 'orders@karachifoods.example.com'
WHERE (order_id, line_no) = (SELECT order_id, line_no FROM staging.flat_sales WHERE customer_name = 'Karachi Foods' AND line_no = 1 ORDER BY order_date DESC LIMIT 1);
SELECT customer_email, count(*) AS rows FROM staging.flat_sales WHERE customer_name = 'Karachi Foods' GROUP BY 1;
-- ;
ROLLBACK;
-- ;
-- UPDATE ANOMALY (prices): the same product shows two prices
SELECT product_name, unit_price, count(*) AS rows FROM staging.flat_sales WHERE product_name = 'Cooking Oil 1L' GROUP BY 1, 2;
-- ;
-- INSERT ANOMALY: try to add a new product (Honey 500g) that nobody has ordered yet
INSERT INTO staging.flat_sales (product_name, category, unit_price) VALUES ('Honey 500g', 'Essentials', '950.00');
-- ;
-- DELETE ANOMALY (live demo): Quetta Cash & Carry's orders are deleted (say, a cleanup of cancelled orders). Before: what do we know about this customer?
SELECT customer_name, customer_email, customer_city, count(*) AS rows FROM staging.flat_sales WHERE customer_name = 'Quetta Cash & Carry' GROUP BY 1, 2, 3;
-- ;
-- DELETE ANOMALY (live demo): after deleting their orders, the customer's email and city are gone too (rolled back after)
BEGIN;
DELETE FROM staging.flat_sales WHERE customer_name = 'Quetta Cash & Carry';
SELECT count(*) AS rows_left_about_quetta FROM staging.flat_sales WHERE customer_name = 'Quetta Cash & Carry';
-- ;
ROLLBACK;
-- ;
-- 1NF problem: rows with several products in one cell
SELECT order_id, product_name, unit_price, quantity FROM staging.flat_sales WHERE product_name LIKE '%,%';
