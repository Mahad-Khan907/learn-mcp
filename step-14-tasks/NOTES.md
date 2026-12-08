https://learn-mcp-step-14.mahadkhan.workers.dev/mcp

## Step 14: Long-Running Work with MCP Tasks

- **Worker:** `learn-mcp-step-14`
- **MCP Tasks Extension (`io.modelcontextprotocol/tasks`):**
  - `generate_sales_report` starts `GenerateSalesReportWorkflow` (`generate-sales-report-step-14`) and returns a `taskId` handle immediately.
  - `tasks/get` maps Workflow step progress (`5%` -> `25%` -> `55%` -> `80%` -> `100%`) and status (`working`, `input_required`, `completed`, `failed`, `cancelled`), returning identical not-found errors for foreign/missing tasks.
  - `tasks/cancel` terminates the underlying Workflow instance and marks the task `cancelled`.
  - `tasks/update` handles elicitation confirmation for reports spanning `>12` months (`input_required`), re-checking live D1 membership so removed users are cancelled rather than continuing.
- **Fallback Tools (for clients without Tasks support yet per the MCP client matrix):** `start_sales_report`, `get_report_status`, and `approve_report` remain available, all wired with the `TaskStatus` widget (`ui://widgets/task-status.html`).
- **Neon Database (`learn-mcp-db-2`, `step-14` branch):** Applied all migrations `0001` through `0015_report_tasks.sql` (`FORCE ROW LEVEL SECURITY` + `mcp_connector` grants) and seeded `org_acme` / `org_beta` data and embeddings.

## Reflection
- **What I learned:** Wrapping long-running Workflows behind the MCP Tasks protocol (tasks/get, tasks/cancel, tasks/update) with a plain-tool fallback.
- **What was hard and how I got past it:** Supporting clients that do not yet implement MCP Tasks natively; solved by keeping start_sales_report and get_report_status alongside Task support.
- **What I will learn next on my own:** Emitting transactional business events via an outbox table.
