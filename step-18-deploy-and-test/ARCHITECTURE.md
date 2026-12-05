# Architecture Boundaries — Stockroom MCP Server (`step-17-testing-and-observability`)

These boundaries are enforced in CI by `scripts/check-architecture.sh`.
**Governance rule:** Never modify a rule in `ARCHITECTURE.md` and the code it governs in the same commit.

## Boundary Rules

1. **ARCH-01 — Single Database Driver & Tenant Transaction Boundary (`src/tenant.ts` only):**
   - Only `src/tenant.ts` may import `@neondatabase/serverless` or call `set_config('app.org_id', ...)`.
   - Tools (`src/index.ts`), skills (`src/skills.ts`), events (`src/events.ts`), imports (`src/imports.ts`), workflows (`src/report-workflow.ts`), security (`src/security.ts`), and widgets (`widgets/*.tsx`) must **never** import `@neondatabase/serverless` directly; all business queries go through `withTenantDb` / `forTenant`.

2. **ARCH-02 — Tenant-Scoped Keys & Durable Object Names (`src/tenant.ts` helpers only):**
   - KV keys and Durable Object names (`idFromName`) must use `tenantKey(...)` and `tenantObjectName(...)` from `src/tenant.ts`.
   - No module outside `src/tenant.ts` may construct raw `org:...` DO names manually inside `idFromName(...)`.

3. **ARCH-03 — No Tenant or User IDs in Tool Input Schemas:**
   - Tool `inputSchema` definitions in `src/index.ts` and `src/skills.ts` must **never** accept `orgId`, `org_id`, `userId`, or `user_id` as caller arguments.
   - Tenant identity (`orgId`, `userId`, `role`) is resolved exclusively from the verified JWT + live D1 membership (`resolveTenantContext`).

4. **ARCH-04 — Widgets Never Access Secrets or Database Drivers:**
   - Files under `widgets/` are browser-sandboxed React MCP Apps and must never import `@neondatabase/serverless` or reference `DATABASE_URL`, `BETTER_AUTH_SECRET`, `REQUEST_STATE_SECRET`, or `dangerouslySetInnerHTML`.
