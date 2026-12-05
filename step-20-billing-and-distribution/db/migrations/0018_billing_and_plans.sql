-- Step 20: Plans, Company Subscriptions, Stripe Checkout Sessions & Idempotent Webhook Events

CREATE TABLE IF NOT EXISTS plans (
  plan_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  monthly_price_cents INTEGER NOT NULL DEFAULT 0,
  monthly_tool_limit INTEGER NOT NULL DEFAULT 50,
  monthly_report_limit INTEGER NOT NULL DEFAULT 2
);

INSERT INTO plans (plan_id, name, monthly_price_cents, monthly_tool_limit, monthly_report_limit)
VALUES
  ('free', 'Free Starter', 0, 50, 2),
  ('pro', 'Pro Growth', 2900, 1000, 30),
  ('team', 'Team Enterprise', 9900, 10000, 300)
ON CONFLICT (plan_id) DO UPDATE SET
  name = EXCLUDED.name,
  monthly_price_cents = EXCLUDED.monthly_price_cents,
  monthly_tool_limit = EXCLUDED.monthly_tool_limit,
  monthly_report_limit = EXCLUDED.monthly_report_limit;

GRANT SELECT ON plans TO mcp_connector;

CREATE TABLE IF NOT EXISTS company_subscriptions (
  org_id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL REFERENCES plans(plan_id),
  status TEXT NOT NULL DEFAULT 'active',
  last_event_created_at BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO company_subscriptions (org_id, plan_id, status, last_event_created_at)
VALUES
  ('org_acme', 'free', 'active', 0),
  ('org_beta', 'pro', 'active', 0)
ON CONFLICT (org_id) DO NOTHING;

ALTER TABLE company_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_subscriptions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_company_subscriptions ON company_subscriptions;
CREATE POLICY tenant_isolation_company_subscriptions ON company_subscriptions
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON company_subscriptions TO mcp_connector;

CREATE TABLE IF NOT EXISTS stripe_checkout_sessions (
  session_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  target_plan_id TEXT NOT NULL REFERENCES plans(plan_id),
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE stripe_checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE stripe_checkout_sessions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_stripe_checkout_sessions ON stripe_checkout_sessions;
CREATE POLICY tenant_isolation_stripe_checkout_sessions ON stripe_checkout_sessions
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON stripe_checkout_sessions TO mcp_connector;

CREATE TABLE IF NOT EXISTS stripe_webhook_events (
  event_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  event_created_at BIGINT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE stripe_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE stripe_webhook_events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_stripe_webhook_events ON stripe_webhook_events;
CREATE POLICY tenant_isolation_stripe_webhook_events ON stripe_webhook_events
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT ON stripe_webhook_events TO mcp_connector;
