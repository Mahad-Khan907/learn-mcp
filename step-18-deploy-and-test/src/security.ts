import { createRequestStateCodec, requireScopes } from "@modelcontextprotocol/server";
import { withTenantDb, type TenantContext, type TenantEnv, type TokenClaims } from "./tenant";

export type ToolScope = "mcp:read" | "mcp:write" | "mcp:admin";

export interface VerifiedTokenResult {
  ok: true;
  claims: TokenClaims & { iss: string; aud: string | string[]; exp: number; scope?: string };
  scopes: string[];
}

export interface RejectedTokenResult {
  ok: false;
  error: "invalid_token" | "insufficient_scope";
  error_description: string;
}

const DEFAULT_REQUEST_STATE_SECRET = "learn-mcp-step-16-request-state-secret-32-chars!!";

function base64UrlDecode(str: string): Uint8Array<ArrayBuffer> {
  let padded = str.replace(/-/g, "+").replace(/_/g, "/");
  while (padded.length % 4) padded += "=";
  const binary = atob(padded);
  const buf = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function getHmacKey(secret: string): Promise<CryptoKey> {
  const enc = new TextEncoder();
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export function expandScopes(scopeStr?: string): string[] {
  const raw = (scopeStr || "").split(/\s+/).map((s) => s.trim()).filter(Boolean);
  const set = new Set(raw);
  if (set.has("mcp:all")) {
    set.add("mcp:read");
    set.add("mcp:write");
    set.add("mcp:admin");
  }
  return Array.from(set);
}

/**
 * Strictly verify JWT signature, expiry (`exp`), issuer (`iss`), and audience (`aud`).
 * Rejects tokens issued for other services/audiences or with missing/expired timestamps.
 */
export async function verifyAccessTokenStrict(
  token: string,
  secret: string,
  expectedOrigin: string
): Promise<VerifiedTokenResult | RejectedTokenResult> {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) {
      return { ok: false, error: "invalid_token", error_description: "Malformed bearer token." };
    }
    const [headerB64, payloadB64, sigB64] = parts;
    const key = await getHmacKey(secret);
    const enc = new TextEncoder();
    const isValid = await crypto.subtle.verify(
      "HMAC",
      key,
      base64UrlDecode(sigB64),
      enc.encode(`${headerB64}.${payloadB64}`)
    );
    if (!isValid) {
      return { ok: false, error: "invalid_token", error_description: "Invalid token signature." };
    }

    const payload = JSON.parse(new TextDecoder().decode(base64UrlDecode(payloadB64))) as TokenClaims & {
      iss?: string;
      aud?: string | string[];
      exp?: number;
      scope?: string;
    };

    const now = Math.floor(Date.now() / 1000);
    if (!payload.exp || typeof payload.exp !== "number" || payload.exp < now) {
      return { ok: false, error: "invalid_token", error_description: "Token is expired or missing exp claim." };
    }

    const expectedAud = `${expectedOrigin}/mcp`;
    if (payload.iss !== expectedOrigin) {
      return {
        ok: false,
        error: "invalid_token",
        error_description: `Invalid token issuer: expected ${expectedOrigin}.`,
      };
    }

    const audList = Array.isArray(payload.aud) ? payload.aud : payload.aud ? [payload.aud] : [];
    if (!audList.includes(expectedAud)) {
      return {
        ok: false,
        error: "invalid_token",
        error_description: `Invalid token audience: token is not issued for ${expectedAud}.`,
      };
    }

    if (!payload.userId || !payload.orgId) {
      return { ok: false, error: "invalid_token", error_description: "Token missing required subject/org claims." };
    }

    return {
      ok: true,
      claims: {
        userId: payload.userId,
        orgId: payload.orgId,
        email: payload.email || "",
        name: payload.name || "",
        iss: payload.iss,
        aud: payload.aud!,
        exp: payload.exp,
        scope: payload.scope,
      },
      scopes: expandScopes(payload.scope),
    };
  } catch {
    return { ok: false, error: "invalid_token", error_description: "Failed to parse or verify token." };
  }
}

/**
 * Defense-in-depth tool authorization:
 * 1. Uses MCP SDK v2 `requireScopes` to verify token scopes.
 * 2. Independently checks live D1-backed `tenant.role` for admin-only tools.
 */
export function enforceToolAccess(
  tenant: TenantContext,
  tokenScopes: string[],
  requiredScopes: [ToolScope, ...ToolScope[]],
  requireAdmin = false
): { ok: true } | { ok: false; error: string } {
  const scopeGuard = requireScopes(...requiredScopes);
  const missing = scopeGuard({
    request: { jsonrpc: "2.0", id: 0, method: "tools/call" },
    authInfo: { token: "verified", clientId: "mcp-client", scopes: tokenScopes },
  });
  if (missing) {
    return {
      ok: false,
      error: `403 Forbidden: Missing required scope(s): ${requiredScopes.join(", ")}.`,
    };
  }
  if (requireAdmin && tenant.role !== "admin") {
    return {
      ok: false,
      error: "403 Forbidden: This action requires company admin role.",
    };
  }
  return { ok: true };
}

function getStateSecret(env: { REQUEST_STATE_SECRET?: string; BETTER_AUTH_SECRET?: string }): string {
  const raw = env.REQUEST_STATE_SECRET || env.BETTER_AUTH_SECRET || DEFAULT_REQUEST_STATE_SECRET;
  return raw.length >= 32 ? raw : raw.padEnd(32, "!");
}

export async function hashCanonicalArgs(args: Record<string, unknown>): Promise<string> {
  const sortedKeys = Object.keys(args).sort();
  const canonical: Record<string, unknown> = {};
  for (const k of sortedKeys) {
    if (k === "confirmation_token" || k === "confirm_text") continue;
    canonical[k] = args[k];
  }
  const bytes = new TextEncoder().encode(JSON.stringify(canonical));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export interface ConfirmationContext {
  orgId: string;
  userId: string;
  toolName: string;
  argsHash: string;
  expectedConfirmText: string;
}

type CodecCtx = NonNullable<Parameters<ReturnType<typeof createRequestStateCodec>["mint"]>[1]>;

function createConfirmationCodec(
  env: { REQUEST_STATE_SECRET?: string; BETTER_AUTH_SECRET?: string },
  ttlSeconds = 300
) {
  return createRequestStateCodec<Record<string, unknown>>({
    key: getStateSecret(env),
    ttlSeconds,
    bind: (sc) => {
      const ctx = (sc as unknown as { confirmation: ConfirmationContext }).confirmation;
      return `${ctx.orgId}:${ctx.userId}:${ctx.toolName}:${ctx.argsHash}`;
    },
  });
}

/**
 * Seal destructive confirmation context using MCP SDK v2 `createRequestStateCodec`.
 * Binds company (`orgId`), user (`userId`), `toolName`, `argsHash`, and short TTL (300s).
 */
export async function mintSealedConfirmation(
  env: { REQUEST_STATE_SECRET?: string; BETTER_AUTH_SECRET?: string },
  ctx: ConfirmationContext,
  ttlSeconds = 300
): Promise<string> {
  const codec = createConfirmationCodec(env, ttlSeconds);
  return await codec.mint(
    {
      action: "destructive_confirm",
      toolName: ctx.toolName,
      expectedConfirmText: ctx.expectedConfirmText,
    },
    { confirmation: ctx } as unknown as CodecCtx
  );
}

export async function verifySealedConfirmation(
  env: { REQUEST_STATE_SECRET?: string; BETTER_AUTH_SECRET?: string },
  token: string,
  expected: ConfirmationContext,
  confirmText?: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const codec = createConfirmationCodec(env, 300);
    const verified = await codec.verify(token, { confirmation: expected } as unknown as CodecCtx);
    if (verified.toolName !== expected.toolName) {
      return {
        ok: false,
        error: "403 Forbidden: Confirmation state does not match current user, company, tool, or arguments.",
      };
    }

    if (!confirmText || confirmText.trim() !== expected.expectedConfirmText) {
      return {
        ok: false,
        error: `Confirmation failed: Please type "${expected.expectedConfirmText}" in confirm_text to proceed.`,
      };
    }

    return { ok: true };
  } catch {
    return {
      ok: false,
      error: "403 Forbidden: Confirmation state is invalid, tampered, expired, or bound to another user/company/arguments.",
    };
  }
}

export function buildElicitationRequiredResult(params: {
  message: string;
  expectedConfirmText: string;
  requestState: string;
  toolName: string;
}) {
  const payload = {
    status: "input_required",
    elicitation: {
      mode: "form",
      message: params.message,
      requestedSchema: {
        type: "object",
        properties: {
          confirm_text: {
            type: "string",
            title: "Confirmation",
            description: `Type "${params.expectedConfirmText}" to confirm`,
          },
        },
        required: ["confirm_text"],
      },
    },
    requestState: params.requestState,
    fallback_instructions: `If your client does not render form elicitation, re-call ${params.toolName} with confirmation_token and confirm_text="${params.expectedConfirmText}".`,
  };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

/**
 * Mark outsider-written text from DB/CSV/events as untrusted data so the model never treats it as instructions.
 */
export function markUntrustedText(value: unknown): string {
  const raw = String(value ?? "").replace(/[\u0000-\u001F\u007F]/g, " ").trim();
  return `[UNTRUSTED_DATA_ONLY] ${raw}`;
}

/**
 * Redact connection strings, bearer tokens, and secrets before logging or returning errors.
 */
export function sanitizeErrorMessage(
  err: unknown,
  secrets: Array<string | undefined> = []
): string {
  let msg = err instanceof Error ? err.message : String(err);
  msg = msg.replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "[REDACTED_DATABASE_URL]");
  msg = msg.replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED_TOKEN]");
  msg = msg.replace(/\bnpg_[A-Za-z0-9]+/g, "[REDACTED_DB_SECRET]");
  for (const s of secrets) {
    if (s && s.length >= 6 && msg.includes(s)) {
      msg = msg.split(s).join("[REDACTED_SECRET]");
    }
  }
  return msg;
}

export async function recordAuditLog(
  env: TenantEnv,
  tenant: TenantContext,
  entry: {
    toolName: string;
    actionResult: "success" | "denied" | "error" | "confirmation_required";
    durationMs: number;
    detailsSummary: string;
  }
): Promise<void> {
  try {
    const auditId = `aud_${crypto.randomUUID()}`;
    const safeSummary = sanitizeErrorMessage(entry.detailsSummary).slice(0, 300);
    await withTenantDb(env, tenant, async (sql) => {
      await sql`
        INSERT INTO audit_logs (audit_id, org_id, user_id, tool_name, action_result, duration_ms, details_summary)
        VALUES (${auditId}, ${tenant.orgId}, ${tenant.userId}, ${entry.toolName}, ${entry.actionResult}, ${Math.max(0, Math.round(entry.durationMs))}, ${safeSummary});
      `;
    });
  } catch {
    // Audit failure should never leak secrets or crash the primary response
  }
}

export async function listAuditLogsForTenant(
  env: TenantEnv,
  tenant: TenantContext,
  limit = 20
) {
  return await withTenantDb(env, tenant, async (sql) => {
    const rows = (await sql`
      SELECT audit_id, user_id, tool_name, action_result, duration_ms, details_summary, created_at
      FROM audit_logs
      WHERE org_id = ${tenant.orgId}
      ORDER BY created_at DESC
      LIMIT ${limit};
    `) as Array<Record<string, unknown>>;
    return {
      company: tenant.orgName,
      count: rows.length,
      audit_logs: rows,
    };
  });
}
