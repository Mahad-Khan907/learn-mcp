# Distribution, Directory Checklists & Commerce Policy — Step 20

**Production MCP Endpoint:** `https://learn-mcp-step-20.mahadkhan.workers.dev/mcp`  
**OAuth Protected Resource Metadata:** `https://learn-mcp-step-20.mahadkhan.workers.dev/.well-known/oauth-protected-resource`  
**OAuth Authorization Server Metadata:** `https://learn-mcp-step-20.mahadkhan.workers.dev/.well-known/oauth-authorization-server`  
**Dynamic Client Registration (RFC 7591):** `POST https://learn-mcp-step-20.mahadkhan.workers.dev/oauth/register`  
**Stripe Webhook Endpoint:** `POST https://learn-mcp-step-20.mahadkhan.workers.dev/stripe/webhook`

---

## 1. Claude Connectors Directory Checklist

- [x] **Streamable HTTP MCP endpoint** served at `/mcp` over HTTPS with CORS headers (`Access-Control-Allow-Origin: *`, `mcp-session-id`, `MCP-Protocol-Version`).
- [x] **OAuth 2.1 + PKCE (`S256`)** with `.well-known/oauth-protected-resource`, `.well-known/oauth-authorization-server`, and RFC 7591 Dynamic Client Registration (`/oauth/register`).
- [x] **Better Auth + Cloudflare D1 (`learn-mcp-auth`)** session persistence (`HttpOnly` cookie) with Sign Up, Sign In, Switch Account, and Demo Tenant presets.
- [x] **Every tool carries accurate MCP `annotations`**:
  - `readOnlyHint: true` on read tools (`get_my_plan`, `list_orders`, `get_sales_summary`, `get_sales_kpis`, `get_workspace_overview`, `find_products`, `search_sales_policy`, `list_my_companies`, `get_company_settings`, `list_audit_logs`, `list_recent_events`, `view_draft`, `list_skills`, `get_skill`, `get_report_status`, `get_import_status`).
  - `destructiveHint: true` on destructive tools (`cancel_order`, `clear_draft`).
  - `openWorldHint: true` on external-interaction tools (`upgrade_plan`, `subscribe_to_events`).
- [x] **MCP Apps UI Resources** (`text/html;profile=mcp-app`) registered with strict CSP `_meta.ui.csp` (`connectDomains: []`, `resourceDomains: []`) and `prefersBorder: true`:
  - `ui://widgets/plan-usage.html` (`PlanUsage`)
  - `ui://widgets/sales-dashboard.html` (`SalesDashboard`)
  - `ui://widgets/kpi-card.html` (`KpiCard`)
  - `ui://widgets/orders-table.html` (`OrdersTable`)
  - `ui://widgets/sales-chart.html` (`SalesChart`)
  - `ui://widgets/order-form.html` (`OrderForm`)
  - `ui://widgets/task-status.html` (`TaskStatus`)
- [x] **Costly-action & external-payment confirmations**:
  - `generate_sales_report` (`months >= 6`) uses form-mode confirmation (`requestState` HMAC-sealed token + `confirm_text: "CONFIRM"`).
  - `upgrade_plan` uses `input_required` URL-mode elicitation + plain external link fallback (no checkout form rendered inside chat or MCP App iframes).
- [x] **Screenshots & verification**: `chatgpt.png` and `claude.png` captured from live sessions before submission.

---

## 2. ChatGPT Apps / Plugin Directory Checklist

- [x] **Remote MCP Connector**: HTTPS `/mcp` endpoint verified with ChatGPT Apps SDK / MCP client.
- [x] **Commerce-Policy Mode (`CHATGPT_LISTING_MODE`)**:
  - Enabled automatically when `CHATGPT_LISTING_MODE=true` or when request headers indicate ChatGPT commerce-restricted mode (`x-commerce-policy: chatgpt-listing`).
  - **Behavior**: Enforces monthly `tool_calls` and `report_runs` limits via `OrgBilling` Durable Object (`org:<orgId>`) and returns clear quota status, **without** returning external checkout URLs or upgrade links in tool text, structured content, or the `PlanUsage` widget. `upgrade_plan` returns a clean policy notice directing the workspace admin to their external account portal.
- [x] **Tenant & Role Isolation**:
  - Company membership, role (`admin` / `member`), and scopes (`mcp:read`, `mcp:write`, `mcp:admin`) re-checked on every request in D1.
  - All Neon queries execute inside `withTenantDb` under `FORCE ROW LEVEL SECURITY` as `mcp_connector`.
- [x] **Reviewer Test Accounts**: Provided in Section 4 below; test-mode checkout simulator (`/checkout/test`) allows end-to-end verification without live credit cards.

---

## 3. Privacy Policy & Terms of Service (Draft)

### Privacy Policy Summary
1. **Data Collected**:
   - Account identity (name, email, hashed password / OAuth subject) stored in Cloudflare D1 (`learn-mcp-auth`).
   - Company operational records (customers, products, orders, order items, reports, imports, audit logs, billing plan state) stored in Neon Postgres partitioned by `org_id` with `FORCE ROW LEVEL SECURITY`.
   - Ephemeral per-user draft orders and monthly usage counters stored in Cloudflare Durable Objects (`UserState` and `OrgBilling`).
2. **Data Isolation & Security**:
   - No cross-tenant reads or writes are permitted; every query sets `app.current_org_id` inside a transaction and runs as non-owner `mcp_connector`.
   - Audit logs and structured JSON logs never record secrets, API keys, OAuth tokens, or customer PII.
   - Stripe webhooks are verified with HMAC-SHA256 (`Stripe-Signature`) and resolved strictly via server-stored `stripe_checkout_sessions.session_id`.
3. **Retention & Deletion**:
   - Users and workspace admins may request account or company data export/deletion at `support@mahadkhan.dev` (or via workspace admin tools). Cancelled subscriptions immediately halt queued event delivery and background report workflows.

### Terms of Service Summary
1. **Plans & Limits**:
   - `free`: \$0/mo — 100 tool calls/month, 2 report runs/month.
   - `pro`: \$29/mo — 5,000 tool calls/month, 50 report runs/month.
   - `team`: \$99/mo — 25,000 tool calls/month, 250 report runs/month.
2. **Acceptable Use & Billing Authority**:
   - Only workspace `admin` users may initiate plan upgrades (`upgrade_plan`).
   - Automated or concurrent calls are metered atomically per company (`OrgBilling` Durable Object `org:<orgId>`).
   - Paid subscriptions remain active until cancelled; webhook events with older timestamps never overwrite newer subscription state.

---

## 4. Reviewer Test Account Plan

| Account | Email | Password | Company (`org_id`) | Role | Initial Plan | Purpose |
|---|---|---|---|---|---|---|
| **Alice Admin** | `alice@acme.com` | `demo-admin-pass` *(or OAuth demo button)* | Acme Corp (`org_acme`) | `admin` | `free` | Admin checkout upgrade (`upgrade_plan`), costly report confirmation (`generate_sales_report`), audit logs (`list_audit_logs`) |
| **Bob Sales** | `bob@acme.com` | `demo-sales-pass` *(or OAuth demo button)* | Acme Corp (`org_acme`) | `member` | `free` | Verify non-admin refusal (`403`) on `upgrade_plan` and `list_audit_logs`, while sharing Acme's `OrgBilling` quota |
| **Charlie Beta** | `charlie@beta.com` | `demo-beta-pass` *(or OAuth demo button)* | Beta Supplies (`org_beta`) | `admin` | `pro` | Verify multi-tenant isolation (`org_beta` sees only Beta data and `pro` limits, isolated from `org_acme`) |

- **Self-Serve Sign Up**: Reviewers may also click **Create Account** on `/oauth/authorize` to provision a fresh user + personal company (`free` plan, `admin` role) persisted in Cloudflare D1 and Neon Postgres.
- **Test-Mode Checkout**: When `STRIPE_SECRET_KEY` is not configured, `upgrade_plan` opens `/checkout/test?session_id=...`, which dispatches an HMAC-SHA256 signed `checkout.session.completed` webhook to `POST /stripe/webhook` for full end-to-end verification without real card charges.
