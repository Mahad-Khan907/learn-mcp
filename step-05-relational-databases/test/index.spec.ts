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

describe("Step 05: Relational Databases and Normal Forms with Neon MCP Server", () => {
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
  });

  it("responds to GET / with service metadata", async () => {
    const res = await worker.fetch(new Request("http://localhost/"), mockEnv, mockCtx);
    if (res.status !== 200) {
      console.log("TEST 400 ERROR BODY:", await res.text());
    }
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.status).toBe("ok");
    expect(data.service).toBe("learn-mcp-step-05");
    expect(data.tools).toContain("describe_schema");
    expect(data.tools).toContain("answer_business_question");
    expect(data.tools).toContain("compare_designs");
  });

  it("responds to RFC 9470 OAuth discovery endpoint", async () => {
    const res = await worker.fetch(
      new Request("http://localhost/.well-known/oauth-protected-resource"),
      mockEnv,
      mockCtx
    );
    if (res.status !== 200) {
      console.log("TEST 400 ERROR BODY:", await res.text());
    }
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.resource).toBe("http://localhost/mcp");
  });

  it("returns 401 Unauthorized on /mcp without Bearer token", async () => {
    const res = await worker.fetch(new Request("http://localhost/mcp"), mockEnv, mockCtx);
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain("Bearer");
  });

  it("handles tools/list with all 3 read-only sales tools", async () => {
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

    if (res.status !== 200) {
      console.log("TEST 400 ERROR BODY:", await res.text());
    }
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    const tools = data.result?.tools || [];
    const toolNames = tools.map((t: any) => t.name);
    expect(toolNames).toContain("describe_schema");
    expect(toolNames).toContain("answer_business_question");
    expect(toolNames).toContain("compare_designs");

    // All tools must declare readOnlyHint: true
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint).toBe(true);
    }
  });

  it("executes describe_schema tool against Neon Postgres", async () => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "describe_schema",
        arguments: {},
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
          "mcp-name": "describe_schema",
        },
        body,
      }),
      mockEnv,
      mockCtx
    );

    if (res.status !== 200) {
      console.log("TEST 400 ERROR BODY:", await res.text());
    }
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    const contentText = data.result?.content?.[0]?.text;
    console.log("DESCRIBE_SCHEMA RESULT:", contentText);
    expect(contentText).toBeDefined();
    const parsed = JSON.parse(contentText);
    expect(parsed.overview).toContain("Third Normal Form (3NF)");
    expect(Array.isArray(parsed.tables)).toBe(true);
    const tableNames = parsed.tables.map((t: any) => t.name);
    expect(tableNames).toContain("customers");
    expect(tableNames).toContain("orders");
    expect(tableNames).toContain("order_items");
  });

  it("executes answer_business_question tool for top_products", async () => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "answer_business_question",
        arguments: { question: "top_products", limit: 5 },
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
          "mcp-name": "answer_business_question",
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
    expect(parsed.question).toBe("top_products");
    expect(Array.isArray(parsed.results)).toBe(true);
    expect(parsed.results.length).toBeGreaterThan(0);
  });

  it("executes compare_designs tool demonstrating flat anomalies vs 3NF", async () => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "compare_designs",
        arguments: { comparison_case: "customer_city_anomaly" },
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
          "mcp-name": "compare_designs",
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
    expect(parsed.anomaly).toContain("Update Anomaly");
    expect(Array.isArray(parsed.flat_spreadsheet_result)).toBe(true);
    expect(Array.isArray(parsed.normalized_3nf_result)).toBe(true);
    expect(parsed.conclusion).toBeDefined();
  });
});
