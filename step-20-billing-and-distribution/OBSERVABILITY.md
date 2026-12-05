# Observability Guide — Stockroom MCP Server (`learn-mcp-step-17`)

## 1. Enabled Telemetry (`wrangler.jsonc`)
- **Workers Logs (`observability.logs.enabled: true`):** Captures all structured JSON `console.log` entries (`head_sampling_rate: 1`) for every request, Queue batch, and Workflow run.
- **Workers Traces (`observability.traces.enabled: true`):** Captures distributed traces (`head_sampling_rate: 1`) across Worker invocations, Durable Objects (`UserState`), Queues (`learn-mcp-step-17-events`), and Workflows (`generate-sales-report-step-17`).

## 2. Structured Log & Span Formats (`src/observability.ts`)
- **Tool Call Log (`type: "tool_call"`):**
  ```json
  {
    "type": "tool_call",
    "timestamp": "2026-12-05T09:00:00.000Z",
    "traceId": "...",
    "tool": "list_orders",
    "orgId": "org_acme",
    "userId": "usr_alice",
    "durationMs": 42,
    "result": "ok"
  }
  ```
- **Custom Span (`type: "span"`):**
  Emitted around:
  - `neon.transaction` (in `src/tenant.ts` `withTenantDb`)
  - `queue.publish` (in `src/events.ts` `dispatchOutboxEventsToQueue`)
  - `workflow.start` (in `src/report-workflow.ts` `startSalesReportWorkflow`)
- **Privacy & Secret Hygiene:** Logs never include bearer tokens, `DATABASE_URL`, `BETTER_AUTH_SECRET`, `REQUEST_STATE_SECRET`, or full customer PII.

## 3. Where to Look When Something Breaks
1. **Live Tail (CLI):**
   ```bash
   cd step-17-testing-and-observability
   npx wrangler tail learn-mcp-step-17 --format json
   ```
2. **Cloudflare Dashboard -> Workers & Pages -> `learn-mcp-step-17`:**
   - **Logs:** Filter by `type = "tool_call"` and `result = "error"` or `result = "denied"` to diagnose failures or 403 refusals for a specific `orgId`.
   - **Traces:** Filter by `traceId` or inspect `neon.transaction` / `queue.publish` / `workflow.start` spans to spot slow Neon cold starts vs Queue/Workflow delays.
   - **Metrics & Analytics:** Monitor request volume, 4xx/5xx error rate, and P95 CPU/wall time.
3. **Database Audit Trail:** Admin users can call `list_audit_logs` over MCP to inspect persisted `audit_logs` scoped to their `orgId`.
