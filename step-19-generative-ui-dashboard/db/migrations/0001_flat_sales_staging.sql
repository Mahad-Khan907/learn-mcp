-- Migration 0001: Flat Sales Staging Table (Unnormalized spreadsheet format)
-- Demonstrates 1NF, 2NF, and 3NF violations and data anomalies

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.flat_sales (
    row_id SERIAL PRIMARY KEY,
    org_id TEXT NOT NULL,
    order_id TEXT NOT NULL,
    order_date DATE NOT NULL,
    customer_id TEXT NOT NULL,
    customer_name TEXT NOT NULL,
    customer_email TEXT NOT NULL,
    customer_city TEXT NOT NULL,
    product_name TEXT NOT NULL,        -- Violates 1NF in rows where multiple products are packed in one cell
    category_name TEXT NOT NULL,
    unit_price NUMERIC(10, 2) NOT NULL,
    quantity INTEGER NOT NULL,
    line_total NUMERIC(10, 2) NOT NULL
);

-- Seed realistic flat spreadsheet data with 1NF, 2NF, and 3NF anomalies
INSERT INTO staging.flat_sales (
    org_id, order_id, order_date, customer_id, customer_name, customer_email, customer_city,
    product_name, category_name, unit_price, quantity, line_total
) VALUES
-- Normal-looking rows with repetitive customer & category data (violating 3NF: city depends on customer_id, not order)
('org_acme', 'ORD-1001', '2026-01-15', 'CUST-001', 'Alpha Corp', 'procurement@alphacorp.com', 'Karachi', 'Industrial Sensor A1', 'Hardware', 150.00, 10, 1500.00),
('org_acme', 'ORD-1001', '2026-01-15', 'CUST-001', 'Alpha Corp', 'procurement@alphacorp.com', 'Karachi', 'Mounting Bracket Kit', 'Hardware', 25.00, 10, 250.00),

-- Update anomaly example: Same customer 'Alpha Corp' recorded with a conflicting city in a later order!
('org_acme', 'ORD-1002', '2026-02-10', 'CUST-001', 'Alpha Corp', 'procurement@alphacorp.com', 'Lahore', 'Industrial Sensor A1', 'Hardware', 150.00, 5, 750.00),

-- 1NF Violation: Repeating / comma-separated items packed into a single product_name cell
('org_acme', 'ORD-1003', '2026-03-05', 'CUST-002', 'Beta Systems', 'admin@betasystems.com', 'Islamabad', 'Cloud Gateway V2, Heavy Duty Cables', 'Networking', 450.00, 1, 450.00),

-- More sales data across the year for revenue and top customer analytics
('org_acme', 'ORD-1004', '2026-03-20', 'CUST-003', 'Gamma Dynamics', 'info@gammadyn.com', 'Karachi', 'Industrial Sensor A1', 'Hardware', 150.00, 20, 3000.00),
('org_acme', 'ORD-1005', '2026-04-12', 'CUST-002', 'Beta Systems', 'admin@betasystems.com', 'Islamabad', 'Thermal Camera Probe', 'Sensors', 320.00, 4, 1280.00),
('org_acme', 'ORD-1006', '2026-05-18', 'CUST-004', 'Delta Logistics', 'orders@deltalogistics.com', 'Faisalabad', 'Telemetry Unit X', 'Networking', 280.00, 8, 2240.00),
('org_acme', 'ORD-1007', '2026-06-25', 'CUST-003', 'Gamma Dynamics', 'info@gammadyn.com', 'Karachi', 'Cloud Gateway V2', 'Networking', 400.00, 6, 2400.00),
('org_acme', 'ORD-1008', '2026-07-04', 'CUST-001', 'Alpha Corp', 'procurement@alphacorp.com', 'Karachi', 'Thermal Camera Probe', 'Sensors', 320.00, 3, 960.00),
('org_acme', 'ORD-1009', '2026-08-19', 'CUST-005', 'Echo Ventures', 'buy@echoventures.com', 'Multan', 'Mounting Bracket Kit', 'Hardware', 25.00, 40, 1000.00),
('org_acme', 'ORD-1010', '2026-09-14', 'CUST-004', 'Delta Logistics', 'orders@deltalogistics.com', 'Faisalabad', 'Industrial Sensor A1', 'Hardware', 150.00, 15, 2250.00);
