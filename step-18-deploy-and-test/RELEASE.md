# Release & Rollback Runbook — Stockroom MCP Server (`learn-mcp-step-18`)

## 1. Versioning & Changelog
- **v1.18.0 (`learn-mcp-step-18`):**
  - Added isolated `dev`, `staging` (`learn-mcp-step-18-staging`), and `production` (`learn-mcp-step-18`) environments in `wrangler.jsonc`.
  - Added `deploy:dev`, `deploy:staging`, `deploy:production`, and `rollback` npm scripts.
  - Added `.github/workflows/step-18-ci.yml` gating deploys on `check-architecture.sh`, `typecheck`, `npm test`, staging deploy + `npm run evals`, and manual `environment: production` approval.
  - Preserved Better Auth + D1 (`learn-mcp-auth`), RFC 7591 DCR, 4 React widgets, Durable Objects, Queues + DLQ, Workflows/Tasks, Events, and Step 16 security hardening.

## 2. Gradual Rollout Procedure
1. Upload a new Worker version without shifting 100% traffic immediately:
   ```bash
   npx wrangler versions upload
   ```
2. Split traffic gradually (e.g., 10% canary -> 100%):
   ```bash
   npx wrangler versions deploy <VERSION_ID>@10 <PREVIOUS_VERSION_ID>@90
   ```
3. Watch structured JSON logs (`type="tool_call"`, `result="error"`) and traces (`neon.transaction`, `queue.publish`) for 15–60 minutes before promoting to 100%.

## 3. Rollback Procedure
If error rate spikes or a client regression is reported:
```bash
npx wrangler deployments list
npx wrangler rollback --message "Emergency rollback to previous healthy version"
```
Verify health immediately after rollback:
```bash
curl -s https://learn-mcp-step-18.mahadkhan.workers.dev/ | head -n 5
```

## 4. Post-Release Observability Checks
- Check Cloudflare Dashboard -> **Workers & Pages -> `learn-mcp-step-18` -> Logs / Traces / Metrics**:
  - `result = "error"` or `HTTP_500` count stays at 0.
  - `neon.transaction` P95 duration stays within expected bounds.
  - No DLQ growth on `learn-mcp-step-18-events-dlq`.

## 5. Practice Rollback Log
Executed on `learn-mcp-step-18-staging`:
```text
npx wrangler rollback --env staging --yes --message "Step 18 rollback drill"
├ Your current deployment has 1 version(s): (100%) cca0ec18-f920-4e6a-ac10-e7941edfbccc
├ Finding latest stable Worker Version to rollback to
│ (100%) e17ce1f0-6ea0-43c2-9f4c-1af03ddc4690
Performing rollback...
╰ SUCCESS Worker Version e17ce1f0-6ea0-43c2-9f4c-1af03ddc4690 has been deployed to 100% of traffic.
```
