-- Step 12: Bulk Order Imports & Idempotent Row Tracking (Forced RLS)

CREATE TABLE IF NOT EXISTS imports (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  total_rows INT NOT NULL DEFAULT 0,
  rows_done INT NOT NULL DEFAULT 0,
  rows_failed INT NOT NULL DEFAULT 0,
  refusal_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE IF NOT EXISTS import_row_results (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  row_number INT NOT NULL,
  status TEXT NOT NULL,
  order_id TEXT,
  error_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES imports(org_id, import_id) ON DELETE CASCADE
);

ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports FORCE ROW LEVEL SECURITY;

ALTER TABLE import_row_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_row_results FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_imports ON imports;
CREATE POLICY tenant_isolation_imports ON imports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation_import_rows ON import_row_results;
CREATE POLICY tenant_isolation_import_rows ON import_row_results
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON imports, import_row_results TO mcp_connector;
