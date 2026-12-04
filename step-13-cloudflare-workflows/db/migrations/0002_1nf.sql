-- Migration 0002: First Normal Form (1NF)
-- Rule: Each cell holds atomic (single) values. No repeating groups or compound values in a cell.
-- The compound row ORD-1003 ('Cloud Gateway V2, Heavy Duty Cables') is split into two atomic rows.

CREATE SCHEMA IF NOT EXISTS nf1;

CREATE TABLE IF NOT EXISTS nf1.sales_1nf (
    org_id TEXT NOT NULL,
    order_id TEXT NOT NULL,
    line_number INTEGER NOT NULL,
    order_date DATE NOT NULL,
    customer_id TEXT NOT NULL,
    customer_name TEXT NOT NULL,
    customer_email TEXT NOT NULL,
    customer_city TEXT NOT NULL,
    product_name TEXT NOT NULL,
    category_name TEXT NOT NULL,
    unit_price NUMERIC(10, 2) NOT NULL,
    quantity INTEGER NOT NULL,
    line_total NUMERIC(10, 2) NOT NULL,
    PRIMARY KEY (org_id, order_id, line_number)
);

-- Populate 1NF table by unpacking non-atomic rows into individual lines
INSERT INTO nf1.sales_1nf (
    org_id, order_id, line_number, order_date, customer_id, customer_name, customer_email, customer_city,
    product_name, category_name, unit_price, quantity, line_total
) VALUES
('org_acme', 'ORD-1001', 1, '2026-01-15', 'CUST-001', 'Alpha Corp', 'procurement@alphacorp.com', 'Karachi', 'Industrial Sensor A1', 'Hardware', 150.00, 10, 1500.00),
('org_acme', 'ORD-1001', 2, '2026-01-15', 'CUST-001', 'Alpha Corp', 'procurement@alphacorp.com', 'Karachi', 'Mounting Bracket Kit', 'Hardware', 25.00, 10, 250.00),
('org_acme', 'ORD-1002', 1, '2026-02-10', 'CUST-001', 'Alpha Corp', 'procurement@alphacorp.com', 'Lahore', 'Industrial Sensor A1', 'Hardware', 150.00, 5, 750.00),
-- Split ORD-1003 into two atomic 1NF items
('org_acme', 'ORD-1003', 1, '2026-03-05', 'CUST-002', 'Beta Systems', 'admin@betasystems.com', 'Islamabad', 'Cloud Gateway V2', 'Networking', 400.00, 1, 400.00),
('org_acme', 'ORD-1003', 2, '2026-03-05', 'CUST-002', 'Beta Systems', 'admin@betasystems.com', 'Islamabad', 'Heavy Duty Cables', 'Networking', 50.00, 1, 50.00),
('org_acme', 'ORD-1004', 1, '2026-03-20', 'CUST-003', 'Gamma Dynamics', 'info@gammadyn.com', 'Karachi', 'Industrial Sensor A1', 'Hardware', 150.00, 20, 3000.00),
('org_acme', 'ORD-1005', 1, '2026-04-12', 'CUST-002', 'Beta Systems', 'admin@betasystems.com', 'Islamabad', 'Thermal Camera Probe', 'Sensors', 320.00, 4, 1280.00),
('org_acme', 'ORD-1006', 1, '2026-05-18', 'CUST-004', 'Delta Logistics', 'orders@deltalogistics.com', 'Faisalabad', 'Telemetry Unit X', 'Networking', 280.00, 8, 2240.00),
('org_acme', 'ORD-1007', 1, '2026-06-25', 'CUST-003', 'Gamma Dynamics', 'info@gammadyn.com', 'Karachi', 'Cloud Gateway V2', 'Networking', 400.00, 6, 2400.00),
('org_acme', 'ORD-1008', 1, '2026-07-04', 'CUST-001', 'Alpha Corp', 'procurement@alphacorp.com', 'Karachi', 'Thermal Camera Probe', 'Sensors', 320.00, 3, 960.00),
('org_acme', 'ORD-1009', 1, '2026-08-19', 'CUST-005', 'Echo Ventures', 'buy@echoventures.com', 'Multan', 'Mounting Bracket Kit', 'Hardware', 25.00, 40, 1000.00),
('org_acme', 'ORD-1010', 1, '2026-09-14', 'CUST-004', 'Delta Logistics', 'orders@deltalogistics.com', 'Faisalabad', 'Industrial Sensor A1', 'Hardware', 150.00, 15, 2250.00);
