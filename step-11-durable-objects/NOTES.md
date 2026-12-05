https://learn-mcp-step-11.mahadkhan.workers.dev/mcp

## Step 11: Per-User State with Durable Objects

- **Worker:** `learn-mcp-step-11`
- **Durable Object:** `UserState` (SQLite-backed DO migration `v1`, named via `tenantObjectName(ctx)` -> `org:<orgId>:user:<userId>`).
- **Draft Order Tools:** `add_to_draft`, `view_draft`, `clear_draft`, `submit_draft` (validates draft and persists to Neon Postgres via `create_order` under forced RLS, clearing draft only after successful commit).
- **Per-User Rate Limit:** Enforces max 20 write-tool calls per user per minute in `UserState`.
- **24-Hour Alarm Cleanup:** `UserState.alarm()` clears stale drafts untouched for 24 hours.
- **Auth:** Better Auth D1 schema (`learn-mcp-auth`) with Sign Up, Sign In, `HttpOnly` session caching, personal organization auto-provisioning, and RFC 7591 OAuth DCR.

