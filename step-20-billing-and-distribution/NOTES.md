https://learn-mcp-step-20.mahadkhan.workers.dev/mcp

## Step 20 Reflection
- **Billing & Tenant Authority:** Separating plan/subscription state in Neon (`FORCE ROW LEVEL SECURITY` + server-owned `stripe_checkout_sessions.session_id` lookup) from atomic monthly quota enforcement in the company-scoped `OrgBilling` Durable Object (`org:<orgId>`) prevents race conditions, cross-company webhook spoofing, and out-of-order Stripe event downgrades.
- **Directory & Commerce Policy:** Using `input_required` URL-mode elicitation + plain external links for `upgrade_plan` keeps payment flows outside chat and MCP App iframes, while `CHATGPT_LISTING_MODE` / `x-commerce-policy: chatgpt-listing` cleanly enforces limits without emitting checkout links.
- **Costly-Action Guardrails & Runtime Cancellation:** Multi-month `generate_sales_report` calls require HMAC-sealed `requestState` form confirmation before consuming report quota, and both the Events Queue consumer and `GenerateSalesReportWorkflow` re-check `company_subscriptions.status` at runtime so cancelled companies stop immediately.

## Milestone 4 Defence Video (Deferred)
- *Status:* Deferred until final video recording pass (`[VIDEO_URL_PENDING]`).
