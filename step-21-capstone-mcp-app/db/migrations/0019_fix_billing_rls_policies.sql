-- Fix RLS policies for Step 20 billing tables to match withTenantDb's set_config('app.tenant_id', ...)

DROP POLICY IF EXISTS tenant_isolation_company_subscriptions ON company_subscriptions;
CREATE POLICY tenant_isolation_company_subscriptions ON company_subscriptions
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation_stripe_checkout_sessions ON stripe_checkout_sessions;
CREATE POLICY tenant_isolation_stripe_checkout_sessions ON stripe_checkout_sessions
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation_stripe_webhook_events ON stripe_webhook_events;
CREATE POLICY tenant_isolation_stripe_webhook_events ON stripe_webhook_events
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
