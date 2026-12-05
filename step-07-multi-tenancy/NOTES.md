https://learn-mcp-step-07.mahadkhan.workers.dev/mcp

# Step 07 Notes: Multi-Tenant MCP Servers and Databases

## Live Endpoint
- **MCP URL:** `https://learn-mcp-step-07.mahadkhan.workers.dev/mcp`
- **OAuth Discovery:** `https://learn-mcp-step-07.mahadkhan.workers.dev/.well-known/oauth-authorization-server`
- **Dynamic Client Registration:** `https://learn-mcp-step-07.mahadkhan.workers.dev/oauth/register`

---

## Architecture & Multi-Tenancy Summary

1. **Per-Request Live Tenant Resolution (`src/tenant.ts`)**:
   - Extracts verified `userId` and `orgId` from the HMAC-signed OAuth token.
   - Queries Cloudflare D1 `member` table on **every** `/mcp` request (`resolveTenantContext`), so removed members or demoted admins lose access on their very next call.
   - Zero tools accept `org_id` or `user_id` as input.
2. **Tenant Router & Least-Privilege Transactions (`withTenantDb`)**:
   - Shared-tier tenants (`org_acme`) route to the shared Neon database (`HYPERDRIVE` / `DATABASE_URL`).
   - Enterprise-tier tenants (`org_beta`) route to the dedicated database (`HYPERDRIVE_ENTERPRISE` / `ENTERPRISE_DATABASE_URL`, with shared fallback in dev).
   - Every query runs inside a real PostgreSQL transaction (`BEGIN` ... `COMMIT`/`ROLLBACK`) with `SET LOCAL ROLE mcp_connector` (`NOBYPASSRLS`) and `SELECT set_config('app.tenant_id', orgId, true)`, guaranteeing PostgreSQL `FORCE ROW LEVEL SECURITY` cannot be bypassed even if a `WHERE` clause is omitted.
3. **Tenant-Scoped Helpers & Per-Company Settings**:
   - `tenantKey(ctx, "settings")` -> `org:<orgId>:settings` in Workers KV (`SETTINGS_KV`).
   - `tenantObjectName(ctx)` -> `org:<orgId>:user:<userId>` for Durable Objects.
   - `TenantEnvelope` -> `{ orgId, userId, requestId }` for Queues, Workflows, Tasks, and Events.
4. **Company & Membership Tools**:
   - `list_my_companies`, `get_company_settings`, `update_company_settings` (admin only), `invite_member` (admin only), `remove_member` (admin only).
5. **Decision Record & Cross-Tenant Proof**:
   - Full comparison and test results documented in `TENANCY.md` and verified in `test/tenancy/isolation.spec.ts` (7/7 passing).

---

## Reflection
- **What I learned:** How to combine live D1 membership checks, a tier-based tenant router, tenant-scoped KV keys, and a `NOBYPASSRLS` PostgreSQL role inside real transactions so multi-tenant isolation holds across every layer.
- **What was hard and how I got past it:** Discovering that `neondb_owner` in Neon has `BYPASSRLS` enabled (which silently skipped `FORCE ROW LEVEL SECURITY` during our cross-tenant test) and that `@neondatabase/serverless` HTTP queries run in separate requests; I solved both by creating the `mcp_connector` (`NOBYPASSRLS`) role and running `SET LOCAL ROLE` + `set_config` inside a `Pool` transaction.
- **What I will learn next on my own:** How to wire pgvector semantic search under the same `withTenantDb` RLS boundary in Step 08.

