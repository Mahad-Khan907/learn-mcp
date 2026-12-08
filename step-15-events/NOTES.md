https://learn-mcp-step-15.mahadkhan.workers.dev/mcp

## Step 15 · MCP Events & Transactional Outbox

### Architecture & Implemented Flow
- **Business Events:**
  1. `order.created`: `{ event_id, order_id, order_total, customer_name, order_date }` (minimal summary payload, no full customer PII).
  2. `sales.threshold_reached`: `{ month, total, threshold, suggested_action: "generate_sales_report" }` (triggered when monthly revenue crosses `company_settings.sales_threshold`, deduplicated once per month via `UserState` Durable Object).
- **Transactional Outbox (`0016_events_outbox.sql`):**
  - Inside `persistOrderForTenant` (`create_order` & `submit_draft`), `event_outbox` rows are inserted in the same `forTenant` database transaction as the order and `order_items`.
  - After transaction commit, the Worker publishes `EventQueueMessage` payloads (carrying Step 7's `TenantEnvelope` + `BusinessEvent`) to Cloudflare Queue `learn-mcp-step-15-events` (with DLQ `learn-mcp-step-15-events-dlq`).
  - Both `event_outbox` and `events` enforce `ENABLE` + `FORCE ROW LEVEL SECURITY` scoped by `app.org_id` for `mcp_connector`.
- **Queue Consumer & Deduplication:**
  - `handleEventsQueueBatch` re-verifies tenant membership in D1, checks `UserState.recordEventDeliveryIfNew(event_id)` and `ON CONFLICT (org_id, event_id) DO NOTHING` on `events`, persists the event, and delivers to any registered HTTPS webhook subscriptions with `redirect: "error"`.
- **SSRF Protection (`validateWebhookUrl`):**
  - Enforces `https:` only and rejects `localhost`, `.localhost`, `.local`, `.internal`, IPv4 loopback/private/link-local/metadata (`127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`), IPv6 loopback/ULA/link-local, and numeric IP encodings.

### Durable Object Subscriptions Trade-off (`UserState` vs Per-Company DO)
- **Chosen in Step 15:** Subscriptions and threshold deduplication state live in the existing per-user `UserState` Durable Object (`org:<orgId>:user:<userId>`), which keeps per-user subscriptions, rate-limits, and threshold flags co-located with zero extra DO class migrations.
- **Trade-off vs Per-Company DO:** A per-company DO (`org:<orgId>`) would allow company-wide shared webhook subscriptions and global company threshold coordination without scanning per-user DOs, whereas `UserState` scopes subscriptions and threshold alerts per user-org pair. For multi-admin shared alert routing in larger teams, migrating org-wide subscriptions to a dedicated `OrgEvents` DO would be the natural next step.

### Client Support Matrix (MCP Events Extension)
- **Claude / ChatGPT:** Client support for `io.modelcontextprotocol/events` (`events/subscribe`, `events/unsubscribe`, `events/poll`, `events/list`) varies by client release. When a client does not automatically invoke `events/*` JSON-RPC methods, use the `list_recent_events` and `subscribe_to_events` fallback MCP tools, then trigger `generate_sales_report` when `sales.threshold_reached` is observed.

### Milestone Defence Video
- <PENDING_DEFENCE_VIDEO_URL>

## Reflection
- **What I learned:** Using a transactional event_outbox table inside the same Neon transaction as order creation so events are never lost or orphaned.
- **What was hard and how I got past it:** Preventing duplicate event deliveries and SSRF on user-supplied webhook URLs; solved with UserState DO deduplication and validateWebhookUrl.
- **What I will learn next on my own:** Hardening the entire server against token, scope, confirmation, and injection attacks.
