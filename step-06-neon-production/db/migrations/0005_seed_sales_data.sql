-- Migration 0005: Seed Normalized 3NF Production Data
-- Populates 3NF tables for Acme Corporation (org_acme) and Beta Industries (org_beta)

-- 1. Categories
INSERT INTO categories (org_id, category_id, name, description) VALUES
('org_acme', 'CAT-HW', 'Hardware', 'Physical mounting kits, brackets, and structural equipment'),
('org_acme', 'CAT-NET', 'Networking', 'Routers, industrial telemetry gateways, and communication links'),
('org_acme', 'CAT-SENS', 'Sensors', 'High-precision thermal and environmental measurement units')
ON CONFLICT (org_id, category_id) DO NOTHING;

-- 2. Customers (Notice: Each customer has exactly one unambiguous address/city)
INSERT INTO customers (org_id, customer_id, name, email, city) VALUES
('org_acme', 'CUST-001', 'Alpha Corp', 'procurement@alphacorp.com', 'Karachi'),
('org_acme', 'CUST-002', 'Beta Systems', 'admin@betasystems.com', 'Islamabad'),
('org_acme', 'CUST-003', 'Gamma Dynamics', 'info@gammadyn.com', 'Karachi'),
('org_acme', 'CUST-004', 'Delta Logistics', 'orders@deltalogistics.com', 'Faisalabad'),
('org_acme', 'CUST-005', 'Echo Ventures', 'buy@echoventures.com', 'Multan')
ON CONFLICT (org_id, customer_id) DO NOTHING;

-- 3. Products
INSERT INTO products (org_id, product_id, category_id, name, description, catalog_price) VALUES
('org_acme', 'PROD-SENS-A1', 'CAT-HW', 'Industrial Sensor A1', 'Standard industrial vibration and temp sensor', 150.00),
('org_acme', 'PROD-BRKT-KT', 'CAT-HW', 'Mounting Bracket Kit', 'Stainless steel universal wall and pipe bracket kit', 25.00),
('org_acme', 'PROD-NET-GW2', 'CAT-NET', 'Cloud Gateway V2', 'Dual-SIM 5G edge telemetry hub', 400.00),
('org_acme', 'PROD-CBL-HD', 'CAT-NET', 'Heavy Duty Cables', 'Weatherproof shielded Ethernet assembly 20m', 50.00),
('org_acme', 'PROD-CAM-TH', 'CAT-SENS', 'Thermal Camera Probe', 'Infrared continuous monitoring optic sensor', 320.00),
('org_acme', 'PROD-NET-TLM', 'CAT-NET', 'Telemetry Unit X', 'Low-power satellite uplink node', 280.00)
ON CONFLICT (org_id, product_id) DO NOTHING;

-- 4. Orders
INSERT INTO orders (org_id, order_id, customer_id, order_date, status) VALUES
('org_acme', 'ORD-1001', 'CUST-001', '2026-01-15', 'completed'),
('org_acme', 'ORD-1002', 'CUST-001', '2026-02-10', 'completed'),
('org_acme', 'ORD-1003', 'CUST-002', '2026-03-05', 'completed'),
('org_acme', 'ORD-1004', 'CUST-003', '2026-03-20', 'completed'),
('org_acme', 'ORD-1005', 'CUST-002', '2026-04-12', 'completed'),
('org_acme', 'ORD-1006', 'CUST-004', '2026-05-18', 'completed'),
('org_acme', 'ORD-1007', 'CUST-003', '2026-06-25', 'completed'),
('org_acme', 'ORD-1008', 'CUST-001', '2026-07-04', 'completed'),
('org_acme', 'ORD-1009', 'CUST-005', '2026-08-19', 'completed'),
('org_acme', 'ORD-1010', 'CUST-004', '2026-09-14', 'completed')
ON CONFLICT (org_id, order_id) DO NOTHING;

-- 5. Order Items (Includes quantity & historical unit_price captured at checkout)
INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price) VALUES
('org_acme', 'ORD-1001', 1, 'PROD-SENS-A1', 10, 150.00),
('org_acme', 'ORD-1001', 2, 'PROD-BRKT-KT', 10, 25.00),
('org_acme', 'ORD-1002', 1, 'PROD-SENS-A1', 5, 150.00),
('org_acme', 'ORD-1003', 1, 'PROD-NET-GW2', 1, 400.00),
('org_acme', 'ORD-1003', 2, 'PROD-CBL-HD', 1, 50.00),
('org_acme', 'ORD-1004', 1, 'PROD-SENS-A1', 20, 150.00),
('org_acme', 'ORD-1005', 1, 'PROD-CAM-TH', 4, 320.00),
('org_acme', 'ORD-1006', 1, 'PROD-NET-TLM', 8, 280.00),
('org_acme', 'ORD-1007', 1, 'PROD-NET-GW2', 6, 400.00),
('org_acme', 'ORD-1008', 1, 'PROD-CAM-TH', 3, 320.00),
('org_acme', 'ORD-1009', 1, 'PROD-BRKT-KT', 40, 25.00),
('org_acme', 'ORD-1010', 1, 'PROD-SENS-A1', 15, 150.00)
ON CONFLICT (org_id, order_id, line_number) DO NOTHING;

-- Separate Tenant Data for Beta Industries (org_beta) to test cross-tenant isolation
INSERT INTO categories (org_id, category_id, name, description) VALUES
('org_beta', 'CAT-BETA-GEN', 'General Supplies', 'Beta standard inventory')
ON CONFLICT (org_id, category_id) DO NOTHING;

INSERT INTO customers (org_id, customer_id, name, email, city) VALUES
('org_beta', 'CUST-B01', 'Zeta Industrial', 'contact@zetaind.com', 'Rawalpindi')
ON CONFLICT (org_id, customer_id) DO NOTHING;

INSERT INTO products (org_id, product_id, category_id, name, catalog_price) VALUES
('org_beta', 'PROD-B01', 'CAT-BETA-GEN', 'Beta Fluid Meter', 89.00)
ON CONFLICT (org_id, product_id) DO NOTHING;

INSERT INTO orders (org_id, order_id, customer_id, order_date, status) VALUES
('org_beta', 'ORD-B01', 'CUST-B01', '2026-05-10', 'completed')
ON CONFLICT (org_id, order_id) DO NOTHING;

INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price) VALUES
('org_beta', 'ORD-B01', 1, 'PROD-B01', 2, 89.00)
ON CONFLICT (org_id, order_id, line_number) DO NOTHING;
