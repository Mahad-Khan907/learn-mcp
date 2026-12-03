import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import worker, { createAccessToken } from "../../src/index";
import {
  createTenantEnvelope,
  tenantKey,
  tenantObjectName,
  withTenantDb,
  type TenantContext,
} from "../../src/tenant";

const TEST_SECRET = "learn-mcp-bootcamp-secret-key-32-chars-long!!";

function getLocalDatabaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  try {
    const devVarsPath = path.resolve(__dirname, "../../.dev.vars");
    if (fs.existsSync(devVarsPath)) {
      const content = fs.readFileSync(devVarsPath, "utf-8");
      const match = content.match(/DATABASE_URL=["']?([^"'\r\n]+)["']?/);
      if (match) return match[1];
    }
  } catch {}
  return "postgresql://neondb_owner:placeholder@ep-placeholder.us-east-2.aws.neon.tech/neondb?sslmode=require";
}

const TEST_DATABASE_URL = getLocalDatabaseUrl();

function createMockKV(): KVNamespace {
  const store = new Map<string, string>();
  return {
    async get(key: string, type?: string) {
      const val = store.get(key) ?? null;
      if (val && type === "json") return JSON.parse(val);
      return val;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list() {
      return { keys: Array.from(store.keys()).map((name) => ({ name })), list_complete: true, cacheStatus: null };
    },
    async getWithMetadata() {
      return { value: null, metadata: null, cacheStatus: null };
    },
  } as unknown as KVNamespace;
}

function createMutableMockD1() {
  const users = [
    { id: "usr_alice", name: "Alice Admin", email: "alice@acme.com" },
    { id: "usr_bob", name: "Bob Sales", email: "bob@acme.com" },
    { id: "usr_charlie", name: "Charlie Beta", email: "charlie@beta.com" },
  ];

  const orgs = [
    { id: "org_acme", name: "Acme Corporation", slug: "acme", metadata: JSON.stringify({ tier: "shared" }) },
    { id: "org_beta", name: "Beta Industries", slug: "beta", metadata: JSON.stringify({ tier: "enterprise" }) },
  ];

  let members = [
    { id: "mem_alice", organizationId: "org_acme", userId: "usr_alice", role: "admin" },
    { id: "mem_bob", organizationId: "org_acme", userId: "usr_bob", role: "member" },
    { id: "mem_charlie", organizationId: "org_beta", userId: "usr_charlie", role: "admin" },
  ];

  const invitations: Array<Record<string, unknown>> = [];

  const db = {
    // Expose mutators for negative membership/demotion tests
    setRole(userId: string, orgId: string, role: string) {
      const m = members.find((r) => r.userId === userId && r.organizationId === orgId);
      if (m) m.role = role;
    },
    restoreDefaultMembers() {
      members = [
        { id: "mem_alice", organizationId: "org_acme", userId: "usr_alice", role: "admin" },
        { id: "mem_bob", organizationId: "org_acme", userId: "usr_bob", role: "member" },
        { id: "mem_charlie", organizationId: "org_beta", userId: "usr_charlie", role: "admin" },
      ];
    },
    prepare(query: string) {
      let boundParams: unknown[] = [];
      return {
        bind(...params: unknown[]) {
          boundParams = params;
          return this;
        },
        async first<T = unknown>(): Promise<T | null> {
          if (query.includes("FROM member m") && query.includes("JOIN organization o")) {
            const [userId, orgId] = boundParams as [string, string];
            const m = members.find((row) => row.userId === userId && row.organizationId === orgId);
            if (!m) return null;
            const u = users.find((row) => row.id === userId);
            const o = orgs.find((row) => row.id === orgId);
            return {
              role: m.role,
              orgName: o?.name || "",
              userName: u?.name || "",
              email: u?.email || "",
            } as unknown as T;
          }
          if (query.includes("SELECT metadata FROM organization")) {
            const [orgId] = boundParams as [string];
            const o = orgs.find((row) => row.id === orgId);
            return (o ? { metadata: o.metadata } : null) as unknown as T;
          }
          if (query.includes("FROM user u") && query.includes("JOIN member m")) {
            const [email, orgId] = boundParams as [string, string];
            const u = users.find((row) => row.email.toLowerCase() === email.toLowerCase());
            if (!u) return null;
            const m = members.find((row) => row.userId === u.id && row.organizationId === orgId);
            if (!m) return null;
            return { userId: u.id, memberId: m.id } as unknown as T;
          }
          return null;
        },
        async all() {
          if (query.includes("FROM member m") && query.includes("WHERE m.userId = ?")) {
            const [userId] = boundParams as [string];
            const results = members
              .filter((m) => m.userId === userId)
              .map((m) => {
                const o = orgs.find((org) => org.id === m.organizationId);
                return { org_id: m.organizationId, name: o?.name || "", slug: o?.slug || "", role: m.role };
              });
            return { results };
          }
          return { results: [] };
        },
        async run() {
          if (query.startsWith("INSERT INTO invitation")) {
            const [id, organizationId, email, role, status, expiresAt, createdAt, inviterId] = boundParams;
            invitations.push({ id, organizationId, email, role, status, expiresAt, createdAt, inviterId });
          } else if (query.startsWith("DELETE FROM member")) {
            const [memberId, orgId] = boundParams as [string, string];
            members = members.filter((m) => !(m.id === memberId && m.organizationId === orgId));
          }
          return { success: true };
        },
      };
    },
  };

  return db;
}

async function callMcp(
  mockEnv: Record<string, unknown>,
  mockCtx: ExecutionContext,
  token: string,
  method: string,
  params: Record<string, unknown> = {}
) {
  const res = await worker.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": method,
        ...(method === "tools/call" && params.name ? { "mcp-name": String(params.name) } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
    mockEnv as never,
    mockCtx
  );
  return res;
}

describe("Step 07: Multi-Tenancy Helpers & Cross-Tenant Isolation", { timeout: 30000 }, () => {
  const mockDb = createMutableMockD1();
  const mockKv = createMockKV();
  const mockEnv = {
    DB: mockDb as unknown as D1Database,
    SETTINGS_KV: mockKv,
    BETTER_AUTH_SECRET: TEST_SECRET,
    DATABASE_URL: TEST_DATABASE_URL,
  };
  const mockCtx = {
    waitUntil: () => {},
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;

  let aliceToken: string;
  let bobToken: string;
  let charlieToken: string;

  beforeAll(async () => {
    aliceToken = await createAccessToken(
      { userId: "usr_alice", orgId: "org_acme", email: "alice@acme.com", name: "Alice Admin" },
      TEST_SECRET
    );
    bobToken = await createAccessToken(
      { userId: "usr_bob", orgId: "org_acme", email: "bob@acme.com", name: "Bob Sales" },
      TEST_SECRET
    );
    charlieToken = await createAccessToken(
      { userId: "usr_charlie", orgId: "org_beta", email: "charlie@beta.com", name: "Charlie Beta" },
      TEST_SECRET
    );
  });

  it("generates tenant-scoped KV keys, DO names, and TenantEnvelopes", () => {
    const ctx: TenantContext = {
      orgId: "org_acme",
      userId: "usr_alice",
      role: "admin",
      tier: "shared",
      orgName: "Acme Corporation",
      userName: "Alice Admin",
      email: "alice@acme.com",
      dbBinding: "DATABASE_URL",
    };

    expect(tenantKey(ctx, "settings")).toBe("org:org_acme:settings");
    expect(tenantKey(ctx, "cache", "summary")).toBe("org:org_acme:cache:summary");
    expect(tenantObjectName(ctx)).toBe("org:org_acme:user:usr_alice");
    expect(tenantObjectName(ctx, "org")).toBe("org:org_acme");

    const envl = createTenantEnvelope(ctx, "req-123");
    expect(envl).toEqual({ orgId: "org_acme", userId: "usr_alice", requestId: "req-123" });
  });

  it("supports RFC 8414 metadata & RFC 7591 Dynamic Client Registration", async () => {
    const metaRes = await worker.fetch(
      new Request("http://localhost/.well-known/oauth-authorization-server"),
      mockEnv as never,
      mockCtx
    );
    expect(metaRes.status).toBe(200);
    const meta = (await metaRes.json()) as Record<string, unknown>;
    expect(meta.registration_endpoint).toBe("http://localhost/oauth/register");

    const regRes = await worker.fetch(
      new Request("http://localhost/oauth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }),
      }),
      mockEnv as never,
      mockCtx
    );
    expect(regRes.status).toBe(201);
    const reg = (await regRes.json()) as Record<string, unknown>;
    expect(String(reg.client_id)).toMatch(/^client_/);
  });

  it("exposes all 9 tools and ensures NO tool accepts org_id or user_id as input", async () => {
    const res = await callMcp(mockEnv, mockCtx, aliceToken, "tools/list");
    expect(res.status).toBe(200);
    const data = (await res.json()) as { result: { tools: Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }> } };
    const names = data.result.tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "list_orders",
        "get_sales_summary",
        "create_order",
        "describe_schema",
        "list_my_companies",
        "get_company_settings",
        "update_company_settings",
        "invite_member",
        "remove_member",
      ])
    );

    for (const tool of data.result.tools) {
      const props = Object.keys(tool.inputSchema?.properties || {});
      expect(props).not.toContain("org_id");
      expect(props).not.toContain("user_id");
    }
  });

  it("isolates shared-tier (org_acme) and enterprise-tier (org_beta) orders & rejects guessed IDs", async () => {
    // Charlie (org_beta) lists orders — must see 0 Acme orders
    const listRes = await callMcp(mockEnv, mockCtx, charlieToken, "tools/call", {
      name: "list_orders",
      arguments: { limit: 20 },
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { result: { content: Array<{ text: string }> } };
    const parsedList = JSON.parse(listJson.result.content[0].text);
    expect(parsedList.tier).toBe("enterprise");
    expect(parsedList.orders.some((o: { customer_id: string }) => o.customer_id === "CUST-001")).toBe(false);

    // Charlie tries to create an order using Alice's customer ID 'CUST-001'
    const badOrderRes = await callMcp(mockEnv, mockCtx, charlieToken, "tools/call", {
      name: "create_order",
      arguments: { customer_id: "CUST-001", items: [{ product_id: "PROD-SENS-A1", quantity: 1 }] },
    });
    const badOrderJson = (await badOrderRes.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(badOrderJson.result.isError).toBe(true);
    expect(badOrderJson.result.content[0].text).toContain("not found");
  });

  it("blocks queries omitting WHERE org_id via PostgreSQL FORCE RLS", async () => {
    const betaCtx: TenantContext = {
      orgId: "org_beta",
      userId: "usr_charlie",
      role: "admin",
      tier: "enterprise",
      orgName: "Beta Industries",
      userName: "Charlie Beta",
      email: "charlie@beta.com",
      dbBinding: "ENTERPRISE_DATABASE_URL",
    };

    const rows = (await withTenantDb(mockEnv as never, betaCtx, async (sql) => {
      // Deliberate bug: query with NO WHERE org_id clause
      return (await sql`SELECT org_id, order_id FROM orders;`) as Array<{ org_id: string }>;
    })) as Array<{ org_id: string }>;

    expect(rows.every((r) => r.org_id === "org_beta")).toBe(true);
    expect(rows.some((r) => r.org_id === "org_acme")).toBe(false);
  });

  it("isolates per-company KV settings and enforces admin-only updates", async () => {
    // Member (Bob) cannot update settings
    const bobUpdate = await callMcp(mockEnv, mockCtx, bobToken, "tools/call", {
      name: "update_company_settings",
      arguments: { currency: "GBP" },
    });
    const bobJson = (await bobUpdate.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(bobJson.result.isError).toBe(true);
    expect(bobJson.result.content[0].text).toContain("403 Forbidden");

    // Admin (Alice) updates Acme settings -> clears KV cache
    const aliceUpdate = await callMcp(mockEnv, mockCtx, aliceToken, "tools/call", {
      name: "update_company_settings",
      arguments: { currency: "USD", fiscal_year_start: 1, sales_threshold: 18000 },
    });
    const aliceJson = (await aliceUpdate.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(aliceJson.result.isError).not.toBe(true);

    // Charlie (org_beta) gets EUR settings, unaffected by Acme
    const charlieSettings = await callMcp(mockEnv, mockCtx, charlieToken, "tools/call", {
      name: "get_company_settings",
      arguments: {},
    });
    const charlieJson = (await charlieSettings.json()) as { result: { content: Array<{ text: string }> } };
    const charlieParsed = JSON.parse(charlieJson.result.content[0].text);
    expect(charlieParsed.kv_key).toBe("org:org_beta:settings");
    expect(charlieParsed.settings.currency).toBe("EUR");
  });

  it("rejects demoted admins and removed members immediately on the next call, and blocks switching to unjoined orgs", async () => {
    // 1. Demote Alice temporarily -> calling admin tool must fail
    mockDb.setRole("usr_alice", "org_acme", "member");
    const demotedRes = await callMcp(mockEnv, mockCtx, aliceToken, "tools/call", {
      name: "invite_member",
      arguments: { email: "new@acme.com", role: "member" },
    });
    const demotedJson = (await demotedRes.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(demotedJson.result.isError).toBe(true);
    expect(demotedJson.result.content[0].text).toContain("403 Forbidden");

    // Restore Alice as admin, then remove Bob via remove_member tool
    mockDb.restoreDefaultMembers();
    const removeRes = await callMcp(mockEnv, mockCtx, aliceToken, "tools/call", {
      name: "remove_member",
      arguments: { email: "bob@acme.com" },
    });
    const removeJson = (await removeRes.json()) as { result: { isError?: boolean } };
    expect(removeJson.result.isError).not.toBe(true);

    // Bob's existing valid token must be rejected with 403 on his very next call
    const bobNextCall = await callMcp(mockEnv, mockCtx, bobToken, "tools/list");
    expect(bobNextCall.status).toBe(403);

    // Token claiming org_beta for Alice (who is NOT a member of org_beta) must be rejected with 403
    const crossOrgToken = await createAccessToken(
      { userId: "usr_alice", orgId: "org_beta", email: "alice@acme.com", name: "Alice Admin" },
      TEST_SECRET
    );
    const crossOrgCall = await callMcp(mockEnv, mockCtx, crossOrgToken, "tools/list");
    expect(crossOrgCall.status).toBe(403);

    mockDb.restoreDefaultMembers();
  });
});
