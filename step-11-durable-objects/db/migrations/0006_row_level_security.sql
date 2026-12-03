-- Migration 0006: Row-Level Security (RLS) on Business Tables
-- Enforces multi-tenant isolation at the database layer (Book Lessons 19.8, 19.9, 19.10)

-- 1. Enable and FORCE RLS on all 3NF tables
ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers FORCE ROW LEVEL SECURITY;

ALTER TABLE categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories FORCE ROW LEVEL SECURITY;

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;

ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;

ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE ROW LEVEL SECURITY;

-- 2. Drop existing tenant policies if already present
DROP POLICY IF EXISTS tenant_isolation_customers ON customers;
DROP POLICY IF EXISTS tenant_isolation_categories ON categories;
DROP POLICY IF EXISTS tenant_isolation_products ON products;
DROP POLICY IF EXISTS tenant_isolation_orders ON orders;
DROP POLICY IF EXISTS tenant_isolation_order_items ON order_items;

-- 3. Create Tenant Isolation Policies (Fails closed when app.tenant_id is missing or unset)
CREATE POLICY tenant_isolation_customers ON customers
  AS RESTRICTIVE
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

CREATE POLICY tenant_isolation_categories ON categories
  AS RESTRICTIVE
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

CREATE POLICY tenant_isolation_products ON products
  AS RESTRICTIVE
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

CREATE POLICY tenant_isolation_orders ON orders
  AS RESTRICTIVE
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

CREATE POLICY tenant_isolation_order_items ON order_items
  AS RESTRICTIVE
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- 4. Close TRUNCATE vulnerability (Lesson 19.10: RLS does not protect against TRUNCATE)
REVOKE TRUNCATE ON TABLE customers FROM PUBLIC;
REVOKE TRUNCATE ON TABLE categories FROM PUBLIC;
REVOKE TRUNCATE ON TABLE products FROM PUBLIC;
REVOKE TRUNCATE ON TABLE orders FROM PUBLIC;
REVOKE TRUNCATE ON TABLE order_items FROM PUBLIC;
