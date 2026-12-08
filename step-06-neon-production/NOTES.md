https://learn-mcp-step-06.mahadkhan.workers.dev/mcp

# Step 06 Notes: Production Data Tools on Neon with Hyperdrive, Writes and Row-Level Security

## Defence Video
- URL: <PENDING_DEFENCE_VIDEO_URL>

---

## Architecture & Production Data Overview

In this step, we hardened our relational sales architecture on **Neon PostgreSQL** for production-grade, multi-tenant usage behind **Cloudflare Workers**. 

Key enhancements include:
1. **Cloudflare Hyperdrive Connection Pooling**: Handles high-frequency, stateless Worker calls by maintaining warm connection pools to Neon, eliminating PostgreSQL TCP and SSL connection handshakes.
2. **Neon Production Database Branching**: Isolated `step-06` branch (`ep-orange-rain-be7msqlu-pooler`) decoupled from earlier steps to ensure non-destructive upgrades and zero regression on graded steps.
3. **Row-Level Security (RLS)**: Enforced directly inside PostgreSQL so the database engine guarantees tenant isolation even if an application query omits an `org_id` filter.
4. **Context-Budgeted Tools**:
   - `list_orders`: Cursor-based pagination (`limit`, `cursor`, filters for `from_date`, `to_date`, `customer_id`, `product_id`).
   - `get_sales_summary`: Executive aggregations grouped by month, product, or customer, designed for tight LLM context windows.
   - `create_order`: Validated, multi-statement atomic transaction creating an order header and order items with copy-on-purpose unit pricing.
   - `describe_schema`: Table and column inspection tool for client models.

---

## Hyperdrive Connection Pooling & Cache Invalidation

### Why Connection Pooling Matters for Edge Workers
Workers are ephemeral, stateless execution environments. When thousands of user prompts trigger tool calls simultaneously:
- Opening a direct PostgreSQL TCP/TLS handshake on every request exhausts database connection limits (`max_connections`) and adds 100-300ms latency per request.
- Hyperdrive sits between Cloudflare's global edge network and Neon, maintaining pooled, authenticated TCP sockets to PostgreSQL. Workers acquire existing connections in milliseconds.

### Disabling Query Caching for Multi-Tenant Safety (Book Lesson 19.9)
Hyperdrive supports response caching for read queries. However, for tenant-scoped systems using session settings (`set_config('app.tenant_id', ...)`):
- Standard query caches match on raw SQL text (`SELECT * FROM orders WHERE ...`).
- If Query Caching were enabled, a query run by Tenant A could be returned from cache to Tenant B if the query text is identical.
- **Rule**: Hyperdrive query caching must remain disabled for pooled multi-tenant connections relying on session-level RLS.

---

## Row-Level Security (RLS) Implementation

### 1. Enabling and Forcing RLS
PostgreSQL by default bypasses RLS for table owners. To prevent any connector role or migration owner from accidentally bypassing policies, we applied:
```sql
ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers FORCE ROW LEVEL SECURITY;

ALTER TABLE categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories FORCE ROW LEVEL SECURITY;

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;

ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;

ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE ROW LEVEL SECURITY;
```

### 2. Policies with `USING` and `WITH CHECK`
Each table enforces:
```sql
CREATE POLICY tenant_isolation_policy ON customers
  FOR ALL
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
```
- **`USING`**: Restricts which rows can be selected, updated, or deleted. If `app.tenant_id` does not match `org_id`, the row is completely invisible.
- **`WITH CHECK`**: Prevents `INSERT` or `UPDATE` statements from creating rows with a different `org_id`.
- **Fail-Closed**: Passing `true` as the second argument to `current_setting('app.tenant_id', true)` returns `NULL` instead of erroring if the setting is unset, causing the comparison to evaluate to `NULL` (false), hiding all rows.

### 3. The `forTenant` Helper (Book Lesson 19.9)
Every tool call executes inside `forTenant`:
```ts
export async function forTenant<T>(fn: (sql: any) => Promise<T>): Promise<T> {
  const store = getStore();
  const sql = getDb();
  const orgId = store.auth.organization.id;

  // Set the tenant parameter for this session (scoped to transaction)
  await sql`SELECT set_config('app.tenant_id', ${orgId}, true)`;
  return await fn(sql);
}
```

---

## Closing Gaps Outside RLS (Book Lesson 19.10)

| Gap | Threat | Mitigation Implemented |
|---|---|---|
| **1. Composite Keys** | Foreign key referencing wrong tenant | Every foreign key includes `(org_id, ...)` |
| **2. Error Leaks** | "ID exists for other customer" reveals tenant data | Identical recoverable "not found" error messages |
| **3. Privilege Escalation** | `SECURITY DEFINER` functions running as superuser | No `SECURITY DEFINER` routines exposed |
| **4. View Leaks** | Views executing under owner privileges | All views defined with `security_invoker = true` |
| **5. TRUNCATE Bypass** | `TRUNCATE` ignores RLS policies | `REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM PUBLIC` |
| **6. Caching Overlaps** | Cache returns Tenant A rows to Tenant B | Query caching disabled on Hyperdrive pooler |
| **7. Log Leaks** | Database logs contain customer rows | PII and raw query rows excluded from logging |

---

## Production Tools Summary

1. **`list_orders`**:
   - Accepts `limit` (1-50, default 10), `cursor` (`order_date:order_id`), `from_date`, `to_date`, `customer_id`, `product_id`.
   - Fetches `limit + 1` to reliably set `has_more` and `next_cursor` without running an expensive `COUNT(*)` scan.
2. **`get_sales_summary`**:
   - Executive aggregations grouped by `by_month`, `by_product`, `by_customer`, or `all`.
   - High data density formatted into minimal JSON tokens.
3. **`create_order`**:
   - Validates customer existence and catalog products in `org_id`.
   - Snapshots `products.catalog_price` into `order_items.unit_price` (copy on purpose).
   - Generates sequential line numbers and writes header and lines atomically.
4. **`describe_schema`**:
   - Lists 3NF tables, primary keys, and relationships.

---

## Data Matrix Test Verification

Vitest test suite (`test/index.spec.ts`) passed 9 out of 9 tests with exit code 0:
- Service metadata & RFC 9470 OAuth discovery verification.
- 401 Unauthorized enforcement on unauthenticated requests.
- Tool listing (`list_orders`, `get_sales_summary`, `create_order`, `describe_schema`).
- Cursor pagination on `list_orders` (fetching page 1 with cursor, then fetching page 2).
- Sales summary calculation grouped by product.
- Atomic order creation with unit price snapshotting.
- Identical recoverable validation error when customer does not exist.
- Cross-tenant isolation verification (Tenant `org_beta` sees 0 orders belonging to Tenant `org_acme`).

## Reflection
- **What I learned:** Why FORCE ROW LEVEL SECURITY with a NOBYPASSRLS role guarantees tenant isolation even if a query omits a WHERE clause.
- **What was hard and how I got past it:** Keeping tenant context scoped strictly to a single transaction using set_config(..., true); solved via one shared withTenantDb helper.
- **What I will learn next on my own:** Routing between shared RLS tables and dedicated enterprise databases.
