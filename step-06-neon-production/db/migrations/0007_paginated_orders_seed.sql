-- Migration 0007: Additional orders seed for pagination testing (list_orders with cursor & filters)
SET app.tenant_id = 'org_acme';

INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
VALUES
  ('org_acme', 'ORD-2001', 'CUST-001', '2026-08-01', 'completed'),
  ('org_acme', 'ORD-2002', 'CUST-002', '2026-08-05', 'completed'),
  ('org_acme', 'ORD-2003', 'CUST-003', '2026-08-12', 'completed'),
  ('org_acme', 'ORD-2004', 'CUST-001', '2026-08-18', 'completed'),
  ('org_acme', 'ORD-2005', 'CUST-002', '2026-08-25', 'completed'),
  ('org_acme', 'ORD-2006', 'CUST-003', '2026-09-02', 'completed'),
  ('org_acme', 'ORD-2007', 'CUST-001', '2026-09-10', 'completed'),
  ('org_acme', 'ORD-2008', 'CUST-002', '2026-09-15', 'completed')
ON CONFLICT (org_id, order_id) DO NOTHING;

INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
VALUES
  ('org_acme', 'ORD-2001', 1, 'PROD-SENS-A1', 4, 150.00),
  ('org_acme', 'ORD-2001', 2, 'PROD-NET-GW2', 1, 400.00),
  ('org_acme', 'ORD-2002', 1, 'PROD-CAM-TH', 2, 320.00),
  ('org_acme', 'ORD-2003', 1, 'PROD-NET-TLM', 3, 280.00),
  ('org_acme', 'ORD-2004', 1, 'PROD-BRKT-KT', 10, 25.00),
  ('org_acme', 'ORD-2005', 1, 'PROD-SENS-A1', 5, 150.00),
  ('org_acme', 'ORD-2006', 1, 'PROD-NET-GW2', 2, 400.00),
  ('org_acme', 'ORD-2007', 1, 'PROD-CAM-TH', 3, 320.00),
  ('org_acme', 'ORD-2008', 1, 'PROD-NET-TLM', 4, 280.00)
ON CONFLICT (org_id, order_id, line_number) DO NOTHING;
