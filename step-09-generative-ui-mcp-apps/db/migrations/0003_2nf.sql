-- Migration 0003: Second Normal Form (2NF)
-- Rule: Must be in 1NF, and no non-key attribute can depend on only PART of a composite key.
-- In 1NF (org_id, order_id, line_number), order_date and customer info depended solely on (org_id, order_id).
-- 2NF separates order-level data from order-item-level data.

CREATE SCHEMA IF NOT EXISTS nf2;

CREATE TABLE IF NOT EXISTS nf2.orders_2nf (
    org_id TEXT NOT NULL,
    order_id TEXT NOT NULL,
    order_date DATE NOT NULL,
    customer_id TEXT NOT NULL,
    customer_name TEXT NOT NULL,
    customer_email TEXT NOT NULL,
    customer_city TEXT NOT NULL,
    PRIMARY KEY (org_id, order_id)
);

CREATE TABLE IF NOT EXISTS nf2.order_items_2nf (
    org_id TEXT NOT NULL,
    order_id TEXT NOT NULL,
    line_number INTEGER NOT NULL,
    product_name TEXT NOT NULL,
    category_name TEXT NOT NULL,
    unit_price NUMERIC(10, 2) NOT NULL,
    quantity INTEGER NOT NULL,
    line_total NUMERIC(10, 2) NOT NULL,
    PRIMARY KEY (org_id, order_id, line_number),
    FOREIGN KEY (org_id, order_id) REFERENCES nf2.orders_2nf (org_id, order_id) ON DELETE CASCADE
);

-- Populate 2NF orders (distinct order-level headers)
INSERT INTO nf2.orders_2nf (org_id, order_id, order_date, customer_id, customer_name, customer_email, customer_city)
SELECT DISTINCT org_id, order_id, order_date, customer_id, customer_name, customer_email, customer_city
FROM nf1.sales_1nf;

-- Populate 2NF order items
INSERT INTO nf2.order_items_2nf (org_id, order_id, line_number, product_name, category_name, unit_price, quantity, line_total)
SELECT org_id, order_id, line_number, product_name, category_name, unit_price, quantity, line_total
FROM nf1.sales_1nf;
