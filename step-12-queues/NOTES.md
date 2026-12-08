https://learn-mcp-step-12.mahadkhan.workers.dev/mcp

## Step 12: Background Work with Cloudflare Queues

- **Worker:** `learn-mcp-step-12`
- **Queues:**
  - Main Queue: `learn-mcp-step-12-order-imports` (bound as `ORDER_IMPORTS_QUEUE`, `max_batch_size: 10`, `max_batch_timeout: 5`, `max_retries: 3`, `dead_letter_queue: learn-mcp-step-12-order-imports-dlq`).
  - Dead-Letter Queue: `learn-mcp-step-12-order-imports-dlq` (consumed by the same Worker to mark exhausted rows failed so imports finish cleanly).
- **Tools:** `bulk_import_orders` (splits CSV into batches of 50 wrapped in Step 7 tenant envelope `orgId`, `userId`, `requestId`) and `get_import_status` (returns `rows_done`, `rows_failed` with summarized reasons, and completion status for the signed-in user).
- **Neon Migration:** `0013_order_imports.sql` (`imports` and `import_row_results` tables with `FORCE ROW LEVEL SECURITY` and `mcp_connector` grants).
- **Looking Ahead (MCP File Uploads Extension):** Once MCP clients support the experimental File Uploads extension, `bulk_import_orders` can return a pre-signed Cloudflare R2 upload URL scoped under `org:<orgId>:imports/<importId>.csv` so large CSV files bypass the model context window completely and the Worker reads the object directly from R2 when queuing batches.

## Reflection
- **What I learned:** Using Cloudflare Queues and a Dead Letter Queue so large CSV imports never time out an MCP tool call.
- **What was hard and how I got past it:** Handling at-least-once delivery safely when a user's membership might change mid-batch; solved with idempotent inserts and runtime D1 re-checks.
- **What I will learn next on my own:** Orchestrating multi-step durable jobs with Cloudflare Workflows.
