# Cross-Client Manual Test Plan — Stockroom MCP Server (`learn-mcp-step-18`)

**Production Endpoint:** `https://learn-mcp-step-18.mahadkhan.workers.dev/mcp`  
**Staging Endpoint:** `https://learn-mcp-step-18-staging.mahadkhan.workers.dev/mcp`

## 1. OAuth 2.1 + PKCE & Multi-Tenant Sign-In
| Check | claude.ai | Claude Desktop | ChatGPT (Custom MCP) |
| --- | --- | --- | --- |
| Dynamic Client Registration (`POST /oauth/register`) | [ ] | [ ] | [ ] |
| First-time sign-in (`alice@acme.com`) & Consent screen | [ ] | [ ] | [ ] |
| Cached `HttpOnly` session skips login on reconnect | [ ] | [ ] | [ ] |
| Switch account / Sign out -> `charlie@beta.com` (`org_beta`) | [ ] | [ ] | [ ] |

## 2. Interactive Widgets (`@modelcontextprotocol/ext-apps`)
| Widget URI | Trigger Tool | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- |
| `ui://widgets/orders-table.html` | `list_orders` | [ ] | [ ] | [ ] |
| `ui://widgets/sales-chart.html` | `get_sales_summary` | [ ] | [ ] | [ ] |
| `ui://widgets/order-form.html` | `open_order_form` | [ ] | [ ] | [ ] |
| `ui://widgets/task-status.html` | `generate_sales_report` / `get_report_status` | [ ] | [ ] | [ ] |

## 3. Core Tools, Workflows, Queues, Events & Security
| Capability | Expected Behavior | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- |
| `find_products` (`PROD-SENS-A1`) | Semantic pgvector search returns matching sensor | [ ] | [ ] | [ ] |
| `search_sales_policy` | Returns policy passages with citations or abstains | [ ] | [ ] | [ ] |
| `create_order` (`CUST-001`, `PROD-SENS-A1`) | Creates order in Neon + emits `order.created` event | [ ] | [ ] | [ ] |
| `add_to_draft` / `view_draft` / `submit_draft` | Persists draft in `UserState` DO and commits cleanly | [ ] | [ ] | [ ] |
| `bulk_import_orders` / `get_import_status` | Queues CSV import and reports row counts/errors | [ ] | [ ] | [ ] |
| `start_sales_report` / `get_report_status` / `approve_report` | Runs Workflow and requires admin approval | [ ] | [ ] | [ ] |
| `list_recent_events` / `subscribe_to_events` | Lists `order.created` and rejects SSRF webhook URLs | [ ] | [ ] | [ ] |
| `cancel_order` | Returns `input_required` elicitation + sealed `requestState` two-call confirmation | [ ] | [ ] | [ ] |
| `list_audit_logs` | Admin-only structured audit trail (no secrets/PII) | [ ] | [ ] | [ ] |
| Cross-tenant isolation (`charlie@beta.com`) | Beta never sees Acme orders, playbooks, events, or audit logs | [ ] | [ ] | [ ] |
