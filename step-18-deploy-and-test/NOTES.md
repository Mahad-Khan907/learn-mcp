https://learn-mcp-step-18.pp7149862.workers.dev/mcp

## Step 18 · Production Deploy & Cross-Client Testing

### Environments & CI/CD
- **Production:** `https://learn-mcp-step-18.pp7149862.workers.dev/mcp` (`learn-mcp-step-18`, KV `60153d889c424ab7aaec48eb270e4751`, Queues `learn-mcp-step-18-events` + `-dlq`, Workflow `generate-sales-report-step-18`).
- **Staging:** `https://learn-mcp-step-18-staging.pp7149862.workers.dev/mcp` (`learn-mcp-step-18-staging`, KV `afc3477ae92e45d584e1941c5e221bee`, Queues `learn-mcp-step-18-staging-events` + `-dlq`, Workflow `generate-sales-report-step-18-staging`).
- **Dev:** `learn-mcp-step-18-dev` (`npm run deploy:dev`).
- **CI/CD ([.github/workflows/step-18-ci.yml](../.github/workflows/step-18-ci.yml)):** Runs `check-architecture.sh`, `typecheck`, and `npm test` on every push/PR; deploys `staging` and runs `npm run evals` on `main`; gates `production` behind manual approval (`environment: production`).
- **Cross-Client Test Plan & Release Runbook:** [TEST_PLAN.md](./TEST_PLAN.md) and [RELEASE.md](./RELEASE.md) (includes practiced `wrangler rollback` output on `learn-mcp-step-18-staging` -> `cca0ec18-f920-4e6a-ac10-e7941edfbccc`).

### Milestone Defence Video
- <PENDING_DEFENCE_VIDEO_URL>

### Reflection
- Learned how isolating staging and production Workers, KV namespaces, Queues, and secrets prevents release mistakes from reaching paying clients.
- Practiced a real `wrangler rollback` on staging and saw that rollbacks restore Worker code immediately without touching stateful D1/DO/KV data.
- Next I will build Step 19's intent-driven generative UI sales dashboard.
