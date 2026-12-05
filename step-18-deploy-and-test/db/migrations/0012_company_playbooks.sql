-- Migration 0012: Per-Company Playbook Settings for Skills over MCP
-- Enforces FORCE ROW LEVEL SECURITY and grants access to mcp_connector.

CREATE TABLE IF NOT EXISTS company_playbooks (
  org_id TEXT PRIMARY KEY,
  sales_target TEXT NOT NULL,
  product_terms TEXT NOT NULL,
  signoff_steps TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbooks FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_policy ON company_playbooks;
CREATE POLICY tenant_isolation_policy ON company_playbooks
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

REVOKE TRUNCATE ON TABLE company_playbooks FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE company_playbooks TO mcp_connector;

SELECT set_config('app.tenant_id', 'org_acme', true);
INSERT INTO company_playbooks (org_id, sales_target, product_terms, signoff_steps)
VALUES (
  'org_acme',
  '$50,000 monthly gross revenue across industrial sensors and cold-chain kits.',
  'Net 30 standard, up to 15% new-customer welcome discount.',
  'Sales Manager sign-off required for discounts above 10%.'
)
ON CONFLICT (org_id) DO NOTHING;

SELECT set_config('app.tenant_id', 'org_beta', true);
INSERT INTO company_playbooks (org_id, sales_target, product_terms, signoff_steps)
VALUES (
  'org_beta',
  'EUR 80,000 quarterly revenue in regulated cryogenic monitors.',
  'Net 15 for new accounts, strict 5% cap on initial-order discounts.',
  'Enterprise Director and Regulatory Compliance dual sign-off required.'
)
ON CONFLICT (org_id) DO NOTHING;
