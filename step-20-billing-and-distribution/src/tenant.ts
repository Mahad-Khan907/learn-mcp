import { Pool } from "@neondatabase/serverless";
import { withSpan } from "./observability";

export type TenantTier = "shared" | "enterprise";

export interface TenantContext {
  orgId: string;
  userId: string;
  role: "admin" | "member";
  tier: TenantTier;
  orgName: string;
  userName: string;
  email: string;
  dbBinding: string;
}

export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export interface TokenClaims {
  userId: string;
  orgId: string;
  email: string;
  name: string;
}

export interface TenantEnv {
  DB: D1Database;
  SETTINGS_KV?: KVNamespace;
  HYPERDRIVE?: { connectionString: string };
  HYPERDRIVE_ENTERPRISE?: { connectionString: string };
  DATABASE_URL?: string;
  ENTERPRISE_DATABASE_URL?: string;
}

/**
 * Build a tenant-scoped KV key so two companies can never share an entry.
 */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  const sanitizedParts = parts.map((p) => p.trim()).filter(Boolean);
  return ["org", ctx.orgId, ...sanitizedParts].join(":");
}

/**
 * Build a tenant-scoped Durable Object name from verified context.
 */
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  scope: "user" | "org" = "user"
): string {
  if (scope === "org") {
    return `org:${ctx.orgId}`;
  }
  return `org:${ctx.orgId}:user:${ctx.userId}`;
}

/**
 * Create a TenantEnvelope for background jobs, queues, workflows, tasks, and events.
 */
export function createTenantEnvelope(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  requestId: string = crypto.randomUUID()
): TenantEnvelope {
  return {
    orgId: ctx.orgId,
    userId: ctx.userId,
    requestId,
  };
}

/**
 * Resolve and verify the live TenantContext from D1 membership on every request.
 * Ensures removed members or demoted admins lose access on their very next call.
 */
export async function resolveTenantContext(
  env: TenantEnv,
  claims: TokenClaims
): Promise<TenantContext | null> {
  const membership = await env.DB.prepare(
    `SELECT m.role, o.name as orgName, u.name as userName, u.email as email
     FROM member m
     JOIN organization o ON m.organizationId = o.id
     JOIN user u ON m.userId = u.id
     WHERE m.userId = ? AND m.organizationId = ?`
  )
    .bind(claims.userId, claims.orgId)
    .first<{ role: string; orgName: string; userName: string; email: string }>();

  if (!membership) {
    return null;
  }

  const normalizedRole: "admin" | "member" =
    membership.role === "admin" || membership.role === "owner" ? "admin" : "member";

  // Determine isolation tier: org_beta defaults to enterprise, others default to shared
  let tier: TenantTier = claims.orgId === "org_beta" ? "enterprise" : "shared";
  let dbBinding = tier === "enterprise" ? "ENTERPRISE_DATABASE_URL" : "DATABASE_URL";

  // Optional dynamic lookup in D1 organization metadata if present
  try {
    const orgRow = await env.DB.prepare(`SELECT metadata FROM organization WHERE id = ?`)
      .bind(claims.orgId)
      .first<{ metadata: string | null }>();
    if (orgRow?.metadata) {
      const meta = JSON.parse(orgRow.metadata);
      if (meta.tier === "enterprise" || meta.tier === "shared") {
        tier = meta.tier;
        dbBinding = meta.dbBinding || (tier === "enterprise" ? "ENTERPRISE_DATABASE_URL" : "DATABASE_URL");
      }
    }
  } catch {
    // Non-fatal if metadata column or JSON is absent
  }

  return {
    orgId: claims.orgId,
    userId: claims.userId,
    role: normalizedRole,
    tier,
    orgName: membership.orgName,
    userName: membership.userName,
    email: membership.email,
    dbBinding,
  };
}

/**
 * Tenant Router: selects the right Neon connection string based on tenant tier.
 * Shared-tier tenants use HYPERDRIVE / DATABASE_URL.
 * Enterprise-tier tenants use HYPERDRIVE_ENTERPRISE / ENTERPRISE_DATABASE_URL (falling back to shared in dev).
 */
export function getTenantConnectionString(
  env: TenantEnv,
  ctx: TenantContext,
  connectionStringOverride?: string
): string {
  if (connectionStringOverride) {
    return connectionStringOverride;
  }

  if (ctx.tier === "enterprise") {
    const entConn = env.HYPERDRIVE_ENTERPRISE?.connectionString || env.ENTERPRISE_DATABASE_URL;
    if (entConn) {
      return entConn;
    }
  }

  const sharedConn = env.HYPERDRIVE?.connectionString || env.DATABASE_URL;
  if (!sharedConn) {
    throw new Error("Database connection is not configured (DATABASE_URL or HYPERDRIVE missing).");
  }
  return sharedConn;
}

/**
 * Execute queries within an isolated tenant transaction.
 * 1. Opens a real PostgreSQL transaction (BEGIN ... COMMIT/ROLLBACK)
 * 2. Drops privileges to `mcp_connector` (NOBYPASSRLS) via SET LOCAL ROLE
 * 3. Sets `set_config('app.tenant_id', orgId, true)` for this transaction only
 * so PostgreSQL FORCE ROW LEVEL SECURITY strictly isolates every query.
 */
export async function withTenantDb<T>(
  env: TenantEnv,
  ctx: TenantContext,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fn: (sql: any) => Promise<T>,
  connectionStringOverride?: string
): Promise<T> {
  const connStr = getTenantConnectionString(env, ctx, connectionStringOverride);
  const pool = new Pool({ connectionString: connStr });
  const client = await pool.connect();

  const sql = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    let text = "";
    for (let i = 0; i < strings.length; i++) {
      text += strings[i];
      if (i < values.length) {
        text += `$${i + 1}`;
      }
    }
    const res = await client.query(text, values);
    return res.rows;
  };

  return await withSpan("neon.transaction", { orgId: ctx.orgId, tier: ctx.tier }, async () => {
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE mcp_connector");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
      const result = await fn(sql);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Ignore rollback errors if connection already closed
      }
      throw err;
    } finally {
      client.release();
      await pool.end();
    }
  });
}

/**
 * Narrow unauthenticated lookup for Stripe webhook handling:
 * Resolves ONLY { orgId, targetPlanId } from our stored `stripe_checkout_sessions` row,
 * never trusting client/Stripe metadata, before switching into `withTenantDb`.
 */
export async function resolveCheckoutSessionOrg(
  env: TenantEnv,
  sessionId: string
): Promise<{ orgId: string; targetPlanId: string } | null> {
  const connStr = env.HYPERDRIVE?.connectionString || env.DATABASE_URL;
  if (!connStr) return null;
  const pool = new Pool({ connectionString: connStr });
  const client = await pool.connect();
  try {
    const res = await client.query(
      `SELECT org_id, target_plan_id FROM stripe_checkout_sessions WHERE session_id = $1 LIMIT 1`,
      [sessionId]
    );
    if (!res.rows || res.rows.length === 0) return null;
    const row = res.rows[0] as { org_id: string; target_plan_id: string };
    return { orgId: row.org_id, targetPlanId: row.target_plan_id };
  } finally {
    client.release();
    await pool.end();
  }
}
