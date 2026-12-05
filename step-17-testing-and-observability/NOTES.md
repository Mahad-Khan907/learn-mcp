https://learn-mcp-step-17.pp7149862.workers.dev/mcp

## Step 17 · Testing, Evals, Structured Observability & Architecture Boundaries

### What Was Built
- **Structured Observability (`src/observability.ts`, `wrangler.jsonc`, `OBSERVABILITY.md`):**
  - Enabled Workers Logs & Traces (`observability.logs.enabled: true`, `observability.traces.enabled: true`, `head_sampling_rate: 1`).
  - Every `tools/call` emits a structured JSON `tool_call` log (`traceId`, `tool`, `orgId`, `userId`, `durationMs`, `result`, `errorType`) with zero secrets or PII.
  - Custom spans (`withSpan`) wrap `neon.transaction` (`src/tenant.ts`) and `queue.publish` (`src/events.ts`).
- **Evals (`evals/prompts.json`, `evals/RESULTS.md`, `scripts/run-evals.ts`):**
  - Created 30 realistic prompts from a sales manager and staff with expected tools, arguments, and widget URIs.
  - Implemented `npm run evals` in two parts (choice-only + read-only MCP connector pass). Because no paid `ANTHROPIC_API_KEY` is configured (following `docs/quratulain-zero-cost-ai-workflow.md`), `npm run evals` runs zero-cost deterministic tool/widget contract verification while manual passes in Claude and ChatGPT validate live model selection and widget rendering.
- **Architecture Boundaries (`ARCHITECTURE.md`, `scripts/check-architecture.sh`) & CI (`.github/workflows/step-17-ci.yml`):**
  - Enforces `ARCH-01`..`ARCH-04` (only `src/tenant.ts` imports `@neondatabase/serverless` or calls `set_config`; `idFromName` uses `tenantObjectName`; no `orgId`/`userId` in tool schemas; no secrets/unsafe HTML in `widgets/`).
  - Deliberate `ARCH-01` violation test output (before reverting):
    ```text
    FAIL [ARCH-01]: Direct @neondatabase/serverless import outside src/tenant.ts -> /mnt/c/Users/Mahad Khan/Desktop/mcp-app/learn-mcp/step-17-testing-and-observability/src/index.ts:2:import { Pool } from "@neondatabase/serverless"; // deliberate ARCH-01 violation test
    Architecture check FAILED.
    ```

### Reflection
- Learned how combining unit tests, MCP integration tests, 30-prompt evals, and static architecture boundary checks prevents both runtime regressions and silent tool-selection drift.
- Caught a subtle `ARCH-02` violation where `idFromName(objectName)` used an intermediate variable instead of inline `tenantObjectName(...)`, and fixed it so the boundary check stays strict and readable.
- Next I will move to Step 18 to run full cross-client production verification in Claude and ChatGPT.
