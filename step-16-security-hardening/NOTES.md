https://learn-mcp-step-16.mahadkhan.workers.dev/mcp

## Step 16 · Security Hardening for MCP Servers

### What Was Built
- **Threat Model & Proof Matrix ([SECURITY.md](./SECURITY.md)):** Ranked assets, attackers, entry points, 8 security risks with mitigations, secret rotation procedures, and proving tests.
- **Strict Token Verification (`src/security.ts`, `src/auth.ts`):** `createAccessToken` embeds `iss` (this Worker origin), `aud` (`<origin>/mcp`), `scope`, and `exp`. `verifyAccessTokenStrict` rejects tokens with wrong audience, wrong issuer, or expired timestamps with `401 Unauthorized`.
- **Per-Tool Scopes & Role Guards:** `enforceToolAccess` combines MCP SDK v2 `requireScopes` with live D1-backed `tenant.role` checks (`403 Forbidden`).
- **Destructive Action Confirmations:** `cancel_order` and `clear_draft` return `input_required` form-mode elicitation plus a two-call `confirmation_token` fallback sealed via MCP SDK v2 `createRequestStateCodec` (`REQUEST_STATE_SECRET`), bound to `orgId`, `userId`, `toolName`, canonical `argsHash`, and 300s TTL.
- **Untrusted Data, Secret Hygiene & Audit Logs:** Database/CSV/event text is marked `[UNTRUSTED_DATA_ONLY]` in tool responses, React widgets render text safely via JSX text nodes without `dangerouslySetInnerHTML`, `sanitizeErrorMessage` redacts connection strings and tokens, and `recordAuditLog` persists structured audit entries to `audit_logs` under `FORCE ROW LEVEL SECURITY` (`0017_security_audit_logs.sql`).

### Reflection
- Learned how `createRequestStateCodec` binds confirmation state to user, company, tool, and canonical arguments so stateless servers cannot be replayed across tenants.
- Faced local `UND_ERR_CONNECT_TIMEOUT` to Neon `us-east-2` during migration/testing; separated deterministic unit/mock security proofs from Neon-backed integration checks and verified edge deployment.
- Next I will explore Step 17 testing, evals, and observability in the Workers runtime.

