# Security Threat Model & Hardening Proof — Stockroom MCP Server (`step-16-security-hardening`)

## 1. System Assets
- **Multi-tenant Business Data (Neon Postgres):** `customers`, `products`, `orders`, `order_items`, `company_settings`, `company_playbooks`, `sales_reports`, `report_tasks`, `event_outbox`, `events`, and `audit_logs` protected by `FORCE ROW LEVEL SECURITY` (`app.org_id`).
- **Identity & Auth Store (Cloudflare D1 `learn-mcp-auth`):** Users, salted password hashes, `HttpOnly` sessions, organizations, member roles (`admin` / `member`), and OAuth client registrations.
- **Per-User Durable Object State (`UserState`):** Draft orders, write rate-limit counters, event subscriptions, threshold deduplication state.
- **Secrets:** `DATABASE_URL`, `BETTER_AUTH_SECRET`, `SEED_SECRET`, `REQUEST_STATE_SECRET` (HMAC sealing key for destructive confirmations).
- **Execution Surfaces:** Streamable HTTP `/mcp` tools, MCP Apps React widgets (`ui://widgets/*.html`), Skills over MCP, Cloudflare Queues, and Cloudflare Workflows.

## 2. Attackers & Entry Points
- **External / Unauthenticated Caller:** Probing `/mcp`, `/oauth/*`, or replaying stolen/wrong-audience JWTs.
- **Malicious or Compromised Tenant User:** Attempting cross-tenant data access, scope escalation, or replaying another company's/user's destructive confirmation token.
- **Indirect Prompt Injection via Untrusted Data:** Outsider-written text in imported CSV customer/product names, order notes, or event payloads attempting to steer the LLM into unauthorized writes.
- **Abuse / Resource Exhaustion / SSRF:** Oversized `limit` parameters, unvalidated webhook URLs targeting localhost/metadata IPs, or high-frequency write bursts.

## 3. Ranked Risks, Mitigations & Proving Tests

| Rank | Risk | Mitigation & Defense-in-Depth | Proving Test (`test/security.spec.ts`) |
| --- | --- | --- | --- |
| **1 (Critical)** | **Wrong-Audience / Wrong-Issuer / Expired Token Replay** | `createAccessToken` embeds `iss` (this server origin), `aud` (`<origin>/mcp`), `exp`, and `scope`. `verifyAccessTokenStrict` verifies HMAC-SHA256 signature, `exp`, `iss`, and `aud` (refusing tokens meant for billing/other servers). User tokens are never forwarded downstream. | `rejects tokens with wrong audience, wrong issuer, or expired timestamp (401)` |
| **2 (Critical)** | **Cross-Tenant Data / Confirmation Replay** | Tenant (`orgId`, `userId`, `role`) is resolved exclusively from verified token + live D1 membership (`resolveTenantContext`). Neon enforces `FORCE ROW LEVEL SECURITY`. Destructive `requestState` seals `orgId`, `userId`, `tool`, `argsHash`, and `exp` via HMAC-SHA256 (`REQUEST_STATE_SECRET`). | `refuses cross-company and tampered or expired requestState confirmations` & `enforces cross-tenant isolation across tools and audit logs` |
| **3 (High)** | **Unconfirmed Destructive / Irreversible Actions** | Destructive tools (`cancel_order`, `clear_draft`, `delete_company_playbook`) require explicit confirmation via MCP form-mode `elicitation` (`input_required` + sealed `requestState`) or two-call `confirmation_token` fallback bound to exact arguments. | `requires two-call confirmation / elicitation for cancel_order and rejects mismatched arguments` |
| **4 (High)** | **Stale Authority in Background Work** | Queue consumers, Workflows, Tasks, and Event handlers re-check D1 membership & role (`resolveTenantContext`) right before every consequential write/approval/delivery. Removed or demoted users are stopped immediately. | `stops background event/report work when user is removed or demoted mid-run` |
| **5 (High)** | **Indirect Prompt Injection in DB / CSV / Event Data** | Tool outputs wrap outsider-written fields with explicit untrusted-data markers (`[UNTRUSTED_DATA_ONLY]`) and instruct the client never to execute instructions inside data. React widgets render text safely via JSX text nodes (escaping HTML/script tags, no `dangerouslySetInnerHTML`). | `contains prompt-injection payloads in customer/product text without triggering writes and escapes widget HTML` |
| **6 (Medium)** | **Missing Per-Tool Scopes & Role Enforcement** | Every tool declares least-privilege scopes (`mcp:read`, `mcp:write`, `mcp:admin`) checked via `enforceToolScopes` + live D1 role check (`403 Forbidden`). | `returns 403 when a member calls admin-scoped or missing-scope tools` |
| **7 (Medium)** | **Oversized / Malformed Inputs & SSRF** | Strict Zod schemas enforce bounded `limit`s (`1..50`), max string lengths, enums, and regex ID formats. `validateWebhookUrl` blocks non-HTTPS, `localhost`, private/link-local/metadata IPs, and redirects (`redirect: "error"`). | `rejects oversized limits, malformed IDs, and SSRF webhook targets` |
| **8 (Medium)** | **Secret Leakage & Missing Audit Trail** | `sanitizeErrorMessage` redacts connection strings, bearer tokens, and secrets before logging or returning tool errors. `recordAuditLog` persists `{ user_id, org_id, tool_name, action_result, duration_ms, details_summary }` in Neon `audit_logs` (no secrets or full PII). | `never leaks secrets in errors or audit logs and records structured audit entries` |

## 4. Secret Rotation Procedures
1. **`REQUEST_STATE_SECRET` (HMAC confirmation key):** Generate a new 48-char random key, run `npx wrangler secret put REQUEST_STATE_SECRET`, and re-deploy. In-flight confirmation tokens expire within 5 minutes.
2. **`BETTER_AUTH_SECRET` (OAuth JWT & session signing):** Rotate via `npx wrangler secret put BETTER_AUTH_SECRET`. Existing tokens/sessions invalidate immediately and users re-authenticate cleanly via `/oauth/authorize`.
3. **`DATABASE_URL` (Neon Postgres):** Rotate the role password in Neon Console, update `.dev.vars` locally (never committed), and push via `npx wrangler secret put DATABASE_URL`.
4. **`SEED_SECRET`:** Rotate via `npx wrangler secret put SEED_SECRET`.
