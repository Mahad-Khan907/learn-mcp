import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import worker, { createAccessToken } from "../src/index";

const TEST_SECRET = "learn-mcp-bootcamp-secret-key-32-chars-long!!";

function getLocalDatabaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  try {
    const devVarsPath = path.resolve(__dirname, "../.dev.vars");
    if (fs.existsSync(devVarsPath)) {
      const content = fs.readFileSync(devVarsPath, "utf-8");
      const match = content.match(/DATABASE_URL=["']?([^"'\r\n]+)["']?/);
      if (match) return match[1];
    }
  } catch {}
  return "postgresql://neondb_owner:placeholder@ep-placeholder.us-east-2.aws.neon.tech/neondb?sslmode=require";
}

const TEST_DATABASE_URL = getLocalDatabaseUrl();

// In-memory mock for D1 Database
function createMockD1Database() {
  const users = [
    { id: "usr_alice", name: "Alice Admin", email: "alice@acme.com" },
    { id: "usr_bob", name: "Bob Sales", email: "bob@acme.com" },
    { id: "usr_charlie", name: "Charlie Beta", email: "charlie@beta.com" },
  ];

  const orgs = [
    { id: "org_acme", name: "Acme Corporation", slug: "acme" },
    { id: "org_beta", name: "Beta Industries", slug: "beta" },
  ];

  const members = [
    { id: "mem_alice", organizationId: "org_acme", userId: "usr_alice", role: "admin" },
    { id: "mem_bob", organizationId: "org_acme", userId: "usr_bob", role: "member" },
    { id: "mem_charlie", organizationId: "org_beta", userId: "usr_charlie", role: "member" },
  ];

  return {
    prepare(query: string) {
      let boundParams: any[] = [];
      return {
        bind(...params: any[]) {
          boundParams = params;
          return this;
        },
        async first<T = unknown>(): Promise<T | null> {
          if (query.includes("FROM member m")) {
            const [userId, orgId] = boundParams;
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
          return null;
        },
        async all() {
          return { results: [] };
        },
        async run() {
          return { success: true };
        },
      };
    },
  } as unknown as D1Database;
}

describe("Step 06: Production Data Tools on Neon with Hyperdrive and RLS", { timeout: 30000 }, () => {
  const mockEnv: any = {
    DB: createMockD1Database(),
    BETTER_AUTH_SECRET: TEST_SECRET,
    DATABASE_URL: TEST_DATABASE_URL,
  };

  const mockCtx: any = {
    waitUntil: (_p: Promise<any>) => {},
    passThroughOnException: () => {},
  };

  let aliceToken: string;
  let charlieToken: string;

  beforeAll(async () => {
    aliceToken = await createAccessToken(
      {
        userId: "usr_alice",
        orgId: "org_acme",
        email: "alice@acme.com",
        name: "Alice Admin",
      },
      TEST_SECRET
    );

    charlieToken = await createAccessToken(
      {
        userId: "usr_charlie",
        orgId: "org_beta",
        email: "charlie@beta.com",
        name: "Charlie Beta",
      },
      TEST_SECRET
    );
  });

  it("responds to GET / with Step 06 service metadata", async () => {
    const res = await worker.fetch(new Request("http://localhost/"), mockEnv, mockCtx);
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.status).toBe("ok");
    expect(data.service).toBe("learn-mcp-step-06");
    expect(data.tools).toContain("list_orders");
    expect(data.tools).toContain("get_sales_summary");
    expect(data.tools).toContain("create_order");
    expect(data.tools).toContain("describe_schema");
  });

  it("responds to RFC 9470 OAuth discovery endpoint", async () => {
    const res = await worker.fetch(
      new Request("http://localhost/.well-known/oauth-protected-resource"),
      mockEnv,
      mockCtx
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.resource).toBe("http://localhost/mcp");
  });

  it("supports RFC 8414 metadata and RFC 7591 Dynamic Client Registration", async () => {
    const metaRes = await worker.fetch(
      new Request("http://localhost/.well-known/oauth-authorization-server"),
      mockEnv,
      mockCtx
    );
    expect(metaRes.status).toBe(200);
    const meta = (await metaRes.json()) as any;
    expect(meta.registration_endpoint).toBe("http://localhost/oauth/register");
    expect(meta.authorization_endpoint).toBe("http://localhost/oauth/authorize");
    expect(meta.token_endpoint).toBe("http://localhost/oauth/token");

    const regRes = await worker.fetch(
      new Request("http://localhost/oauth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "Claude",
          redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
          token_endpoint_auth_method: "none",
        }),
      }),
      mockEnv,
      mockCtx
    );
    expect(regRes.status).toBe(201);
    const reg = (await regRes.json()) as any;
    expect(reg.client_id).toMatch(/^client_/);
    expect(reg.redirect_uris).toEqual(["https://claude.ai/api/mcp/auth_callback"]);
    expect(reg.token_endpoint_auth_method).toBe("none");
  });

  it("returns 401 Unauthorized on /mcp without Bearer token", async () => {
    const res = await worker.fetch(new Request("http://localhost/mcp"), mockEnv, mockCtx);
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain("Bearer");
  });

  it("handles tools/list returning all 4 production tools", async () => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    });

    const res = await worker.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          Host: "localhost",
          Authorization: `Bearer ${aliceToken}`,
          "Content-Type": "application/json",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tools/list",
        },
        body,
      }),
      mockEnv,
      mockCtx
    );

    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    const tools = data.result?.tools || [];
    const toolNames = tools.map((t: any) => t.name);
    expect(toolNames).toContain("list_orders");
    expect(toolNames).toContain("get_sales_summary");
    expect(toolNames).toContain("create_order");
    expect(toolNames).toContain("describe_schema");
  });

  it("executes list_orders with pagination limit and returns cursor", async () => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "list_orders",
        arguments: { limit: 3 },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    });

    const res = await worker.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          Host: "localhost",
          Authorization: `Bearer ${aliceToken}`,
          "Content-Type": "application/json",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tools/call",
          "mcp-name": "list_orders",
        },
        body,
      }),
      mockEnv,
      mockCtx
    );

    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    const contentText = data.result?.content?.[0]?.text;
    expect(contentText).toBeDefined();
    const parsed = JSON.parse(contentText);
    expect(parsed.company).toBe("Acme Corporation");
    expect(parsed.pagination).toBeDefined();
    expect(parsed.pagination.limit).toBe(3);
    expect(Array.isArray(parsed.orders)).toBe(true);
  });

  it("executes get_sales_summary grouped by product", async () => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "get_sales_summary",
        arguments: { group_by: "by_product", limit: 5 },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    });

    const res = await worker.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          Host: "localhost",
          Authorization: `Bearer ${aliceToken}`,
          "Content-Type": "application/json",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tools/call",
          "mcp-name": "get_sales_summary",
        },
        body,
      }),
      mockEnv,
      mockCtx
    );

    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    const contentText = data.result?.content?.[0]?.text;
    expect(contentText).toBeDefined();
    const parsed = JSON.parse(contentText);
    expect(parsed.company).toBe("Acme Corporation");
    expect(parsed.breakdowns?.top_products).toBeDefined();
  });

  it("executes create_order with transactional insert and copy on purpose", async () => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "create_order",
        arguments: {
          customer_id: "CUST-001",
          items: [
            { product_id: "PROD-SENS-A1", quantity: 2 },
            { product_id: "PROD-BRKT-KT", quantity: 4 },
          ],
        },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    });

    const res = await worker.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          Host: "localhost",
          Authorization: `Bearer ${aliceToken}`,
          "Content-Type": "application/json",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tools/call",
          "mcp-name": "create_order",
        },
        body,
      }),
      mockEnv,
      mockCtx
    );

    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    const contentText = data.result?.content?.[0]?.text;
    expect(contentText).toBeDefined();
    const parsed = JSON.parse(contentText);
    expect(parsed.success).toBe(true);
    expect(parsed.order).toBeDefined();
    expect(parsed.order.customer.id).toBe("CUST-001");
    expect(parsed.order.items.length).toBe(2);
  });

  it("rejects create_order when customer does not exist with recoverable error", async () => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "create_order",
        arguments: {
          customer_id: "NON-EXISTENT-CUST",
          items: [{ product_id: "PROD-SENS-A1", quantity: 1 }],
        },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    });

    const res = await worker.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          Host: "localhost",
          Authorization: `Bearer ${aliceToken}`,
          "Content-Type": "application/json",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tools/call",
          "mcp-name": "create_order",
        },
        body,
      }),
      mockEnv,
      mockCtx
    );

    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.result?.isError).toBe(true);
    expect(data.result?.content?.[0]?.text).toContain("Customer \"NON-EXISTENT-CUST\" not found");
  });

  it("Data Matrix Test: enforces tenant isolation so Charlie (org_beta) cannot see Alice (org_acme) orders", async () => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "list_orders",
        arguments: { limit: 50 },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    });

    const res = await worker.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          Host: "localhost",
          Authorization: `Bearer ${charlieToken}`,
          "Content-Type": "application/json",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tools/call",
          "mcp-name": "list_orders",
        },
        body,
      }),
      mockEnv,
      mockCtx
    );

    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    const contentText = data.result?.content?.[0]?.text;
    expect(contentText).toBeDefined();
    const parsed = JSON.parse(contentText);
    expect(parsed.company).toBe("Beta Industries");
    // All orders returned must strictly belong to org_beta; no Acme customer or orders may appear
    for (const ord of parsed.orders) {
      expect(ord.customer_name).not.toBe("Alpha Corp");
      expect(ord.customer_email).not.toBe("purchasing@alphacorp.io");
    }
  });
});
