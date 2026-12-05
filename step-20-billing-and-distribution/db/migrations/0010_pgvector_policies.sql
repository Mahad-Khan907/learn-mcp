-- Migration 0010: pgvector Extension, Policy Documents, Passages & Product Embeddings
-- All tables enforce composite (org_id, ...) keys and FORCE ROW LEVEL SECURITY.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS policy_documents (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  title TEXT NOT NULL,
  version INT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE IF NOT EXISTS policy_passages (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  line INT NOT NULL,
  content TEXT NOT NULL,
  embedding vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents(org_id, document_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_policy_passages_embedding_hnsw
  ON policy_passages USING hnsw (embedding vector_cosine_ops);

ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_policy ON policy_documents;
CREATE POLICY tenant_isolation_policy ON policy_documents
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_policy ON policy_passages;
CREATE POLICY tenant_isolation_policy ON policy_passages
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

REVOKE TRUNCATE ON TABLE policy_documents FROM PUBLIC;
REVOKE TRUNCATE ON TABLE policy_passages FROM PUBLIC;

-- Add product description & embedding column for semantic product search
ALTER TABLE products ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE products ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

-- Populate plain-English product descriptions for semantic search (under forced RLS per tenant)
SELECT set_config('app.tenant_id', 'org_acme', true);
UPDATE products SET description = 'Precision wireless temperature and humidity sensor for cold storage and vaccine refrigerators.'
WHERE org_id = 'org_acme' AND product_id = 'PROD-SENS-A1';
UPDATE products SET description = 'Enterprise dual-band industrial Wi-Fi router and telemetry gateway for warehouse networks.'
WHERE org_id = 'org_acme' AND product_id = 'PROD-NET-R2';
UPDATE products SET description = 'Heavy-duty insulated cold-chain shipping container for temperature-sensitive pharmaceuticals.'
WHERE org_id = 'org_acme' AND product_id = 'PROD-COLD-C3';
UPDATE products SET description = COALESCE(description, name || ' commercial supply item.')
WHERE org_id = 'org_acme' AND description IS NULL;

SELECT set_config('app.tenant_id', 'org_beta', true);
UPDATE products SET description = 'Medical-grade cryogenic cold storage monitor for ultra-low temperature vaccine freezers.'
WHERE org_id = 'org_beta' AND product_id LIKE '%COLD%' OR (org_id = 'org_beta' AND description IS NULL);

-- Grant connector role permissions on all newly created tables
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO mcp_connector;
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM mcp_connector;
