-- Migration 0004: Third Normal Form (3NF) Relational Production Schema
-- Rule: Must be in 2NF, and no non-key column can depend on another non-key column (no transitive dependencies).
-- Separates: customers, categories, products, orders, order_items.
-- Every table has org_id in primary and foreign keys for strict multi-tenant isolation.
-- unit_price is kept on order_items as a "copy on purpose" so historical receipts never change when catalog price changes.

CREATE TABLE IF NOT EXISTS customers (
    org_id TEXT NOT NULL,
    customer_id TEXT NOT NULL,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    city TEXT NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (org_id, customer_id),
    UNIQUE (org_id, email)
);

CREATE TABLE IF NOT EXISTS categories (
    org_id TEXT NOT NULL,
    category_id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    PRIMARY KEY (org_id, category_id),
    UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS products (
    org_id TEXT NOT NULL,
    product_id TEXT NOT NULL,
    category_id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    catalog_price NUMERIC(10, 2) NOT NULL CHECK (catalog_price >= 0),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (org_id, product_id),
    FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS orders (
    org_id TEXT NOT NULL,
    order_id TEXT NOT NULL,
    customer_id TEXT NOT NULL,
    order_date DATE NOT NULL,
    status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('pending', 'completed', 'cancelled')),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (org_id, order_id),
    FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS order_items (
    org_id TEXT NOT NULL,
    order_id TEXT NOT NULL,
    line_number INTEGER NOT NULL,
    product_id TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0), -- Copy on purpose!
    line_total NUMERIC(10, 2) GENERATED ALWAYS AS (quantity * unit_price) STORED,
    PRIMARY KEY (org_id, order_id, line_number),
    FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id) ON DELETE RESTRICT
);

-- Indexes for performant business queries and tenant filtering
CREATE INDEX IF NOT EXISTS idx_customers_org ON customers (org_id);
CREATE INDEX IF NOT EXISTS idx_products_org_cat ON products (org_id, category_id);
CREATE INDEX IF NOT EXISTS idx_orders_org_date ON orders (org_id, order_date);
CREATE INDEX IF NOT EXISTS idx_orders_org_cust ON orders (org_id, customer_id);
CREATE INDEX IF NOT EXISTS idx_order_items_org_prod ON order_items (org_id, product_id);
