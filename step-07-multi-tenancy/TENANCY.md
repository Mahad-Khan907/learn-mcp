# Multi-Tenancy Architecture & Decision Record (Step 07)

## 1. Isolation Model Comparison & Decision

We evaluated the three standard PostgreSQL / Neon multi-tenancy models for **Stockroom**:

| Dimension | Shared Schema + RLS (Pool) | Schema per Tenant (Bridge) | Database / Neon Project per Tenant (Silo) |
| :--- | :--- | :--- | :--- |
| **Isolation** | Logical isolation via `org_id` + PostgreSQL `FORCE ROW LEVEL SECURITY` (`USING` / `WITH CHECK`). | Namespace isolation via `search_path` and per-tenant schema grants. | Physical database isolation; separate connection pools & Hyperdrive configs. |
| **Cost** | Lowest: single Neon database & single Hyperdrive pool shared across tenants. | Medium: single database, but catalog bloat as schema count grows. | Highest: separate database/branch and Hyperdrive config per enterprise tenant. |
| **Migrations** | Single migration run updates all shared tenants atomically. | Must loop migrations across N schemas; drift risk increases with N. | Must run migrations across every tenant database (`npm run migrate`). |
| **Noisy Neighbours** | Shared CPU/IOPS; mitigated via per-tenant rate limits and KV settings. | Shared CPU/IOPS on the same Postgres instance. | Eliminated when placed on a dedicated Neon branch/project. |
| **Backups & Restore** | Point-in-time recovery restores all tenants together; per-tenant restore requires export. | Same instance PITR; single-schema dump/restore possible. | Clean per-tenant backup, restore, and offboarding (drop/delete DB). |
| **Compliance** | Strong logical guard; sufficient for SMB distributors. | Moderate; still shares Postgres instance and catalog. | Meets strict enterprise data residency & dedicated-DB contracts. |

### Decision
- **Default (`shared` tier):** **Shared Schema with Forced Row-Level Security (RLS)** on Neon Postgres via Cloudflare Hyperdrive (`HYPERDRIVE` / `DATABASE_URL`). Every business table includes `org_id` in its primary/foreign keys and enforces `org_id = NULLIF(current_setting('app.tenant_id', true), '')`.
- **Enterprise (`enterprise` tier):** **Dedicated Neon Database** routed through its own Hyperdrive binding (`HYPERDRIVE_ENTERPRISE` / `ENTERPRISE_DATABASE_URL`). Tools remain completely tier-agnostic because `forTenant(ctx, fn)` resolves the connection via the **Tenant Router**.

---

## 2. Tenant Context Inventory

Every place the server touches company data receives a verified `TenantContext` (`{ orgId, userId, role, tier, orgName, userName, email, dbBinding }`) resolved **once per request** from the HMAC-signed OAuth token + live D1 `member` table lookup:

| Surface | How Tenant Context Is Applied |
| :--- | :--- |
| **MCP Tools** (`list_orders`, `get_sales_summary`, `create_order`, `describe_schema`) | Receive `ctx` from `AsyncLocalStorage`; execute inside `forTenant(ctx, fn)` which sets `set_config('app.tenant_id', ctx.orgId, true)`. Zero tools accept `org_id` or `user_id` inputs. |
| **Company Tools** (`list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member`) | Enforce `ctx.role === "admin"` on mutations (`403`-style error for members). `list_my_companies` instructs users to reconnect to switch companies. |
| **Workers KV** (`SETTINGS_KV`) | All keys are built with `tenantKey(ctx, "settings")` -> `org:<orgId>:settings`. |
| **Durable Objects (Future Steps)** | Named via `tenantObjectName(ctx)` -> `org:<orgId>:user:<userId>` or `org:<orgId>`. |
| **Background Jobs / Queues / Workflows** | Carry `TenantEnvelope` (`{ orgId, userId, requestId }`) and re-verify membership/role before executing consequential actions. |
| **Logs & Errors** | Structured error messages never reveal whether an ID exists in another tenant. |

---

## 3. Invitation & Membership Limits

- **Live Membership Check:** On every `/mcp` request, `resolveTenantContext` queries D1 `member` for `(userId, orgId)`. If a user is removed via `remove_member` or demoted from `admin` to `member`, their existing token loses access on the very next call.
- **Invitation Acceptance:** Because this Worker sends no outbound email, invitations created by `invite_member` are accepted via `/oauth/accept-invite` only by a signed-in user whose verified email matches the invitation email.

---

## 4. Cross-Tenant Isolation Test Results (`test/tenancy/isolation.spec.ts`)

Verified by `npm test`:
- Shared-tier tenant (`org_acme`) and dedicated/enterprise-tier tenant (`org_beta`) cannot see each other's orders, customers, products, or settings.
- Queries omitting `WHERE org_id = ...` are still blocked by PostgreSQL `FORCE ROW LEVEL SECURITY`.
- Guessed customer IDs, product IDs, and KV keys from another tenant fail closed.
- Removed member tokens are rejected immediately on the next request (`403`).
- Demoted admins are refused when calling `update_company_settings`, `invite_member`, or `remove_member`.
- Cross-tenant company switching without membership is refused.
