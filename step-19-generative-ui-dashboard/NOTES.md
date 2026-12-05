https://learn-mcp-step-19.mahadkhan.workers.dev/mcp

## Step 19 · Generative UI: An Intent-Driven Sales Dashboard

### Composable Widget Library & Intent Mapping
- **Widgets (`widgets/` -> `ui://widgets/*.html`):**
  1. `KpiCard` (`ui://widgets/kpi-card.html`, tool: `get_sales_kpis`): Headline revenue, order count, average order value, monthly threshold progress bar, top product & customer.
  2. `SalesDashboard` (`ui://widgets/sales-dashboard.html`, tool: `get_workspace_overview`): Multi-source view combining Neon KPIs, Queue `order_imports`, `UserState` DO active draft order, and Workflow `reports`.
  3. `SalesChart` (`ui://widgets/sales-chart.html`, tool: `get_sales_summary`): Monthly trend, top products, and top customers.
  4. `OrdersTable` (`ui://widgets/orders-table.html`, tool: `list_orders`): Searchable, paginated order table.
  5. `OrderForm` (`ui://widgets/order-form.html`, tool: `open_order_form`): Interactive order creation form.
  6. `TaskStatus` (`ui://widgets/task-status.html`, tools: `generate_sales_report` / `get_report_status` / `approve_report`): Async Workflow progress & approval status.
- **Skill Integration:** Updated `monthly-sales-review` in `src/skills.ts` to guide models across `get_sales_kpis`, `get_sales_summary`, `list_orders`, and `get_workspace_overview`.

### 20-Prompt Evaluation (`npm run evals`)
- [evals/prompts-step19.json](./evals/prompts-step19.json) contains 20 realistic manager/staff intents mapped to tools and widgets.
- Zero-cost offline mode (`npm run evals`) verified `20/20` tool and widget URI contracts cleanly (no paid Anthropic API key required).

### Retrospective: Where Generative UI Helps vs Where a Fixed UI Is Better
- **Where Generative UI Helps:** Ad-hoc executive questions ("how are we doing this month?", "show pending imports and my draft order", "which customers drove Q3?") without forcing users to learn menus or switch tabs.
- **Where a Fixed UI Is Better:** High-frequency repetitive data entry, strict multi-step form validation, and bulk CSV operations where predictable layout and keyboard navigation outperform dynamic screen selection.

### Reflection
- Learned how a library of small, well-described composable React widgets lets the model assemble the right interface from plain-language intent while keeping every query strictly tenant-scoped on the server.
- Separating `get_sales_kpis` (`KpiCard`) from `get_workspace_overview` (`SalesDashboard`) and `get_sales_summary` (`SalesChart`) eliminated tool overlap so the model picks the right widget cleanly.
- Next I will build Step 20 to add Stripe billing plans, usage limits, and directory readiness.
