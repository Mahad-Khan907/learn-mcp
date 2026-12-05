-- Migration 0008: Multi-Tenancy Routing & Per-Company Settings
-- Adds tenants routing table and RLS-protected company_settings table.

CREATE TABLE IF NOT EXISTS tenants (
  org_id TEXT PRIMARY KEY,
  tier TEXT NOT NULL CHECK (tier IN ('shared', 'enterprise')) DEFAULT 'shared',
  db_binding TEXT NOT NULL DEFAULT 'DATABASE_URL',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS company_settings (
  org_id TEXT PRIMARY KEY,
  currency TEXT NOT NULL DEFAULT 'USD',
  fiscal_year_start INT NOT NULL CHECK (fiscal_year_start BETWEEN 1 AND 12) DEFAULT 1,
  sales_threshold NUMERIC(12, 2) NOT NULL DEFAULT 10000.00,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_policy ON company_settings;
CREATE POLICY tenant_isolation_policy ON company_settings
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

REVOKE TRUNCATE ON TABLE tenants FROM PUBLIC;
REVOKE TRUNCATE ON TABLE company_settings FROM PUBLIC;

-- Seed default tenant routing tiers
INSERT INTO tenants (org_id, tier, db_binding)
VALUES
  ('org_acme', 'shared', 'DATABASE_URL'),
  ('org_beta', 'enterprise', 'ENTERPRISE_DATABASE_URL')
ON CONFLICT (org_id) DO NOTHING;

-- Seed default settings per tenant (must set app.tenant_id per insert under forced RLS)
SELECT set_config('app.tenant_id', 'org_acme', true);
INSERT INTO company_settings (org_id, currency, fiscal_year_start, sales_threshold)
VALUES ('org_acme', 'USD', 1, 15000.00)
ON CONFLICT (org_id) DO NOTHING;

SELECT set_config('app.tenant_id', 'org_beta', true);
INSERT INTO company_settings (org_id, currency, fiscal_year_start, sales_threshold)
VALUES ('org_beta', 'EUR', 4, 25000.00)
ON CONFLICT (org_id) DO NOTHING;
