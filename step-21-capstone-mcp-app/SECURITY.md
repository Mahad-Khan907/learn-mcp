# Security Threat Model — Stockroom Inventory (Step 21 Capstone)

| Threat / Risk | Control / Mitigation | Verification Test |
|---|---|---|
| **T1: Forged or wrong-audience JWT** | `verifyAccessTokenStrict` enforces HMAC signature, `iss`, `aud` (`<origin>/mcp`), and `exp`. | `test/inventory.spec.ts` (`401` on wrong audience/issuer/expired) |
| **T2: Cross-tenant data leak via tool input** | No tool accepts `org_id`/`user_id`. Tenant is resolved from D1 + JWT once per request; all Neon queries run inside `withTenantDb` with `FORCE ROW LEVEL SECURITY` (`app.tenant_id`). | `test/inventory.spec.ts` (Acme vs Beta cross-tenant SKU/PO/supplier isolation) |
| **T3: Non-manager approving POs or reading audit logs** | `approve_purchase_order` and `list_audit_logs` enforce `role === "admin"` + `mcp:admin` scope via `enforceToolAccess`. | `test/inventory.spec.ts` (`bob@acme.com` refused with `403`) |
| **T4: Unconfirmed costly/destructive actions** | Large negative stock adjustments (`delta_qty <= -20`), `approve_purchase_order`, and `clear_po_draft` require HMAC-sealed `requestState` bound to `(orgId, userId, toolName, argsHash, exp)`. | `test/inventory.spec.ts` (tampered/cross-tenant/mismatched `requestState` rejected) |
| **T5: Prompt injection in supplier/PO notes** | `get_purchase_order` wraps `notes` via `markUntrustedText`, flagging imperative/override strings (`ignore previous instructions`, etc.). | `test/inventory.spec.ts` (`notes_flagged_untrusted: true`) |
| **T6: Stale authority in Queue CSV imports** | `processImportMessage` re-checks `resolveTenantContext` in D1 at execution time before touching Neon. | `test/inventory.spec.ts` (removed/missing member stops import) |
| **T7: Secret / connection string leakage** | `sanitizeErrorMessage` redacts `DATABASE_URL` and secrets from tool errors; `.dev.vars` is gitignored. | `test/inventory.spec.ts` |
