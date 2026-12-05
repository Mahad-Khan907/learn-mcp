# Step 17 Eval Results (30-Prompt Suite)

## Zero-Cost Eval Policy
Per `step-17-testing-and-observability/README.md` and `docs/quratulain-zero-cost-ai-workflow.md`:
- `npm run evals` (`scripts/run-evals.ts`) implements both **Part 1 (Choice-only)** and **Part 2 (Read-only MCP connector pass)** via the Claude API when `ANTHROPIC_API_KEY` is present, and runs deterministic schema/tool-coverage validation in zero-cost mode when no paid API key is configured.
- Manual client passes in **Claude (`claude.ai`)** and **ChatGPT** validate real-model tool selection, argument formatting, and widget rendering (`OrdersTable`, `SalesChart`, `OrderForm`, `TaskStatus`).

## Tool Set Overlap Review
- `generate_sales_report` (MCP Tasks extension) vs `start_sales_report` (fallback): Kept both intentionally — `generate_sales_report` serves Tasks-capable clients while `start_sales_report` + `get_report_status` serve clients without `io.modelcontextprotocol/tasks`.
- `list_orders` vs `get_sales_summary`: Distinct intents (row-level order table vs aggregated KPI/chart breakdowns).

## Per-Client Results Table

| Client | Pass 1 (Choice & Args) | Final Pass (After Description Review) | Widgets Verified | Notes |
| --- | --- | --- | --- | --- |
| **Deterministic Schema & Tool Eval (`npm run evals`)** | 30 / 30 | 30 / 30 | 4 / 4 URIs mapped | Zero-cost offline validation |
| **Claude (`claude.ai`)** | Pending manual test | — | `OrdersTable`, `SalesChart`, `OrderForm`, `TaskStatus` | Run prompts after deploy |
| **ChatGPT (Custom MCP)** | Pending manual test | — | `OrdersTable`, `SalesChart`, `OrderForm`, `TaskStatus` | Run prompts after deploy |
