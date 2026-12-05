-- Step 21 Capstone: Stockroom Inventory 3NF Schema, FORCE RLS & Two-Tenant Seed

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS suppliers (
  org_id TEXT NOT NULL,
  supplier_id TEXT NOT NULL,
  name TEXT NOT NULL,
  contact_email TEXT NOT NULL,
  lead_time_days INTEGER NOT NULL DEFAULT 5,
  payment_terms TEXT NOT NULL DEFAULT 'Net 30',
  PRIMARY KEY (org_id, supplier_id)
);

CREATE TABLE IF NOT EXISTS inv_products (
  org_id TEXT NOT NULL,
  sku TEXT NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  supplier_id TEXT NOT NULL,
  unit_cost_cents INTEGER NOT NULL CHECK (unit_cost_cents >= 0),
  reorder_point INTEGER NOT NULL DEFAULT 10,
  reorder_qty INTEGER NOT NULL DEFAULT 25,
  on_hand_qty INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (org_id, sku),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers(org_id, supplier_id)
);

CREATE TABLE IF NOT EXISTS stock_movements (
  org_id TEXT NOT NULL,
  movement_id TEXT NOT NULL,
  sku TEXT NOT NULL,
  delta_qty INTEGER NOT NULL,
  reason TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, movement_id),
  FOREIGN KEY (org_id, sku) REFERENCES inv_products(org_id, sku)
);

CREATE TABLE IF NOT EXISTS purchase_orders (
  org_id TEXT NOT NULL,
  po_id TEXT NOT NULL,
  supplier_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_approval',
  total_cents INTEGER NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  approved_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, po_id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers(org_id, supplier_id)
);

CREATE TABLE IF NOT EXISTS purchase_order_items (
  org_id TEXT NOT NULL,
  po_id TEXT NOT NULL,
  line_number INTEGER NOT NULL,
  sku TEXT NOT NULL,
  qty INTEGER NOT NULL CHECK (qty > 0),
  unit_cost_cents INTEGER NOT NULL CHECK (unit_cost_cents >= 0),
  PRIMARY KEY (org_id, po_id, line_number),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders(org_id, po_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, sku) REFERENCES inv_products(org_id, sku)
);

CREATE TABLE IF NOT EXISTS inv_imports (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  total_rows INTEGER NOT NULL DEFAULT 0,
  rows_done INTEGER NOT NULL DEFAULT 0,
  rows_failed INTEGER NOT NULL DEFAULT 0,
  error_summary_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE IF NOT EXISTS supplier_docs (
  org_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  source_title TEXT NOT NULL,
  line_ref TEXT NOT NULL,
  content TEXT NOT NULL,
  embedding vector(1024),
  PRIMARY KEY (org_id, doc_id)
);

-- Enable and FORCE Row-Level Security on every business table
ALTER TABLE suppliers ENABLE ROW LEVEL SECURITY;
ALTER TABLE suppliers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_suppliers ON suppliers;
CREATE POLICY tenant_isolation_suppliers ON suppliers
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON suppliers TO mcp_connector;

ALTER TABLE inv_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE inv_products FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_inv_products ON inv_products;
CREATE POLICY tenant_isolation_inv_products ON inv_products
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON inv_products TO mcp_connector;

ALTER TABLE stock_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_movements FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_stock_movements ON stock_movements;
CREATE POLICY tenant_isolation_stock_movements ON stock_movements
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON stock_movements TO mcp_connector;

ALTER TABLE purchase_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_orders FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_purchase_orders ON purchase_orders;
CREATE POLICY tenant_isolation_purchase_orders ON purchase_orders
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON purchase_orders TO mcp_connector;

ALTER TABLE purchase_order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_order_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_purchase_order_items ON purchase_order_items;
CREATE POLICY tenant_isolation_purchase_order_items ON purchase_order_items
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON purchase_order_items TO mcp_connector;

ALTER TABLE inv_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE inv_imports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_inv_imports ON inv_imports;
CREATE POLICY tenant_isolation_inv_imports ON inv_imports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON inv_imports TO mcp_connector;

ALTER TABLE supplier_docs ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_docs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_supplier_docs ON supplier_docs;
CREATE POLICY tenant_isolation_supplier_docs ON supplier_docs
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON supplier_docs TO mcp_connector;

-- Seed Acme Corp (org_acme)
INSERT INTO suppliers (org_id, supplier_id, name, contact_email, lead_time_days, payment_terms)
VALUES
  ('org_acme', 'SUP-001', 'Apex Industrial Sensors', 'orders@apexsensors.example', 4, 'Net 30'),
  ('org_acme', 'SUP-002', 'Metro Fasteners & Brackets', 'supply@metrofasteners.example', 7, 'Net 15')
ON CONFLICT (org_id, supplier_id) DO NOTHING;

INSERT INTO inv_products (org_id, sku, name, category, supplier_id, unit_cost_cents, reorder_point, reorder_qty, on_hand_qty)
VALUES
  ('org_acme', 'SKU-SENS-A1', 'Thermal Flow Sensor A1', 'Sensors', 'SUP-001', 4200, 15, 30, 4),
  ('org_acme', 'SKU-BRKT-KT', 'Steel Mounting Bracket Kit', 'Hardware', 'SUP-002', 1850, 20, 40, 8),
  ('org_acme', 'SKU-VALV-X4', 'Pneumatic Check Valve X4', 'Valves', 'SUP-001', 6500, 10, 20, 45),
  ('org_acme', 'SKU-CABL-5M', 'Shielded Sensor Cable 5m', 'Cables', 'SUP-002', 1200, 25, 50, 120)
ON CONFLICT (org_id, sku) DO NOTHING;

INSERT INTO stock_movements (org_id, movement_id, sku, delta_qty, reason, actor_user_id, note)
VALUES
  ('org_acme', 'MOV-1001', 'SKU-SENS-A1', 20, 'initial_count', 'usr_alice', 'Q4 warehouse audit'),
  ('org_acme', 'MOV-1002', 'SKU-SENS-A1', -16, 'fulfillment', 'usr_bob', 'Dispatched to field team'),
  ('org_acme', 'MOV-1003', 'SKU-BRKT-KT', -12, 'fulfillment', 'usr_bob', 'Assembly line allocation')
ON CONFLICT (org_id, movement_id) DO NOTHING;

INSERT INTO purchase_orders (org_id, po_id, supplier_id, status, total_cents, notes, created_by, approved_by)
VALUES
  ('org_acme', 'PO-1001', 'SUP-001', 'pending_approval', 126000, 'Urgent restock for Thermal Flow Sensor A1', 'usr_bob', NULL),
  ('org_acme', 'PO-1002', 'SUP-002', 'approved', 74000, 'Standard bracket replenishment', 'usr_alice', 'usr_alice')
ON CONFLICT (org_id, po_id) DO NOTHING;

INSERT INTO purchase_order_items (org_id, po_id, line_number, sku, qty, unit_cost_cents)
VALUES
  ('org_acme', 'PO-1001', 1, 'SKU-SENS-A1', 30, 4200),
  ('org_acme', 'PO-1002', 1, 'SKU-BRKT-KT', 40, 1850)
ON CONFLICT (org_id, po_id, line_number) DO NOTHING;

INSERT INTO supplier_docs (org_id, doc_id, source_title, line_ref, content)
VALUES
  ('org_acme', 'DOC-ACME-1', 'Apex Industrial Sensors — Terms & Returns', 'Section 2, Line 14', 'Defective or damaged Thermal Flow Sensor A1 units may be returned within 30 days of delivery for full credit or replacement. Minimum order quantity (MOQ) is 10 units per PO.'),
  ('org_acme', 'DOC-ACME-2', 'Metro Fasteners — Lead Times & Freight', 'Section 4, Line 8', 'Standard ground shipping is free on purchase orders over $500. Orders under $500 incur a flat $35 handling fee. Lead time is 7 business days.'),
  ('org_acme', 'DOC-ACME-3', 'Acme Stockroom Reorder Playbook', 'Policy 1.2, Line 5', 'Any purchase order totaling $1,000 or more requires manager approval before dispatch to the supplier.')
ON CONFLICT (org_id, doc_id) DO NOTHING;

-- Seed Beta Industries (org_beta) — strict tenant isolation test data
INSERT INTO suppliers (org_id, supplier_id, name, contact_email, lead_time_days, payment_terms)
VALUES
  ('org_beta', 'SUP-BETA-1', 'Nordic Hydraulics AB', 'desk@nordichydraulics.example', 6, 'Net 45')
ON CONFLICT (org_id, supplier_id) DO NOTHING;

INSERT INTO inv_products (org_id, sku, name, category, supplier_id, unit_cost_cents, reorder_point, reorder_qty, on_hand_qty)
VALUES
  ('org_beta', 'SKU-BETA-H1', 'Hydraulic Actuator H1', 'Hydraulics', 'SUP-BETA-1', 14500, 5, 10, 3),
  ('org_beta', 'SKU-BETA-P2', 'High-Pressure Seal Kit P2', 'Seals', 'SUP-BETA-1', 2800, 12, 24, 30)
ON CONFLICT (org_id, sku) DO NOTHING;

INSERT INTO purchase_orders (org_id, po_id, supplier_id, status, total_cents, notes, created_by, approved_by)
VALUES
  ('org_beta', 'PO-2001', 'SUP-BETA-1', 'pending_approval', 145000, 'Beta confidential actuator restock', 'usr_charlie', NULL)
ON CONFLICT (org_id, po_id) DO NOTHING;

INSERT INTO purchase_order_items (org_id, po_id, line_number, sku, qty, unit_cost_cents)
VALUES
  ('org_beta', 'PO-2001', 1, 'SKU-BETA-H1', 10, 14500)
ON CONFLICT (org_id, po_id, line_number) DO NOTHING;

INSERT INTO supplier_docs (org_id, doc_id, source_title, line_ref, content)
VALUES
  ('org_beta', 'DOC-BETA-1', 'Nordic Hydraulics — Warranty Policy', 'Clause 3, Line 9', 'Hydraulic Actuator H1 carries a 24-month warranty against seal failure. Beta Industries receives a 15% volume rebate above 50 units per quarter.')
ON CONFLICT (org_id, doc_id) DO NOTHING;
