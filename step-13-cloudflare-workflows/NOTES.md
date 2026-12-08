https://learn-mcp-step-13.mahadkhan.workers.dev/mcp

## Step 13: Durable Jobs with Cloudflare Workflows

- **Worker:** `learn-mcp-step-13`
- **Workflow:** `GenerateSalesReportWorkflow` (bound as `SALES_REPORT_WORKFLOW`, workflow name `generate-sales-report`).
- **Ordered Idempotent Steps:**
  1. `read-orders-in-pages`: deterministic paged read of a year's orders via `withTenantDb`.
  2. `compute-sales-totals`: pure computation of monthly, product, and customer totals.
  3. `save-pending-report`: idempotent upsert keyed by `(org_id, run_id)` into Neon `reports` table (`FORCE ROW LEVEL SECURITY`).
  4. `await-manager-approval`: `step.waitForEvent("report-approval", { timeout: "48 hours" })` (zero CPU while paused).
  5. `verify-authority-and-publish`: re-checks D1 `member` table right before publishing so demoted admins or removed starters cannot publish (`status = 'refused'`).
- **Tools:** `start_sales_report`, `get_report_status`, `approve_report`.
- **Neon Migration:** `0014_sales_reports.sql` (`reports` table with `FORCE ROW LEVEL SECURITY` and `mcp_connector` grants).

## Reflection
- **What I learned:** How Cloudflare Workflows persist step progress, retries, and approval waits across minutes or hours.
- **What was hard and how I got past it:** Passing only a minimal TenantEnvelope into workflows and re-verifying admin rights before publishing; solved by re-checking D1 before the final write.
- **What I will learn next on my own:** Exposing Workflows through the standard MCP Tasks extension.
