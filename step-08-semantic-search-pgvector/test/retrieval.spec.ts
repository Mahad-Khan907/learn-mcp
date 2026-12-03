import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import worker, { createAccessToken } from "../src/index";
import { embed, EXPECTED_DIMENSIONS } from "../src/embeddings";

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

function createMockD1() {
  const users = [
    { id: "usr_alice", name: "Alice Admin", email: "alice@acme.com" },
    { id: "usr_bob", name: "Bob Sales", email: "bob@acme.com" },
    { id: "usr_charlie", name: "Charlie Beta", email: "charlie@beta.com" },
  ];
  const orgs = [
    { id: "org_acme", name: "Acme Corporation", slug: "acme", metadata: JSON.stringify({ tier: "shared" }) },
    { id: "org_beta", name: "Beta Industries", slug: "beta", metadata: JSON.stringify({ tier: "enterprise" }) },
  ];
  const members = [
    { id: "mem_alice", organizationId: "org_acme", userId: "usr_alice", role: "admin" },
    { id: "mem_bob", organizationId: "org_acme", userId: "usr_bob", role: "member" },
    { id: "mem_charlie", organizationId: "org_beta", userId: "usr_charlie", role: "admin" },
  ];

  return {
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
            return { role: m.role, orgName: o?.name || "", userName: u?.name || "", email: u?.email || "" } as unknown as T;
          }
          if (query.includes("SELECT metadata FROM organization")) {
            const [orgId] = boundParams as [string];
            const o = orgs.find((row) => row.id === orgId);
            return (o ? { metadata: o.metadata } : null) as unknown as T;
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

async function callMcp(
  mockEnv: Record<string, unknown>,
  mockCtx: ExecutionContext,
  token: string,
  method: string,
  params: Record<string, unknown> = {}
) {
  return worker.fetch(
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
}

describe("Step 08: Semantic Search with pgvector & Citations", { timeout: 30000 }, () => {
  const mockEnv = {
    DB: createMockD1(),
    BETTER_AUTH_SECRET: TEST_SECRET,
    DATABASE_URL: TEST_DATABASE_URL,
    USE_TEST_EMBEDDER: "true",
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

  it("produces 1024-dim vectors and fails loudly on invalid AI dimensions", async () => {
    const vec = await embed("Can I give a 15% discount?", { USE_TEST_EMBEDDER: "true" });
    expect(vec.length).toBe(EXPECTED_DIMENSIONS);

    const badAi = {
      async run() {
        return { data: [[0.1, 0.2, 0.3]] };
      },
    } as unknown as Ai;

    await expect(embed("hello", { AI: badAi })).rejects.toThrow(/invalid dimensions/i);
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
        body: JSON.stringify({ client_name: "ChatGPT", redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"] }),
      }),
      mockEnv as never,
      mockCtx
    );
    expect(regRes.status).toBe(201);
  });

  it("cites company-specific policy rules and isolates Acme (15%) from Beta (5%)", async () => {
    const acmeRes = await callMcp(mockEnv, mockCtx, aliceToken, "tools/call", {
      name: "search_sales_policy",
      arguments: { query: "Can I give a 15% discount to a new customer?" },
    });
    expect(acmeRes.status).toBe(200);
    const acmeJson = (await acmeRes.json()) as { result: { content: Array<{ text: string }> } };
    const acmeParsed = JSON.parse(acmeJson.result.content[0].text);
    expect(acmeParsed.abstained).toBe(false);
    expect(acmeParsed.passages[0].document_id).toBe("discount-policy.md");
    expect(acmeParsed.passages.some((p: { content: string }) => p.content.includes("15%"))).toBe(true);

    const betaRes = await callMcp(mockEnv, mockCtx, charlieToken, "tools/call", {
      name: "search_sales_policy",
      arguments: { query: "What is the maximum discount for a new customer?" },
    });
    expect(betaRes.status).toBe(200);
    const betaJson = (await betaRes.json()) as { result: { content: Array<{ text: string }> } };
    const betaParsed = JSON.parse(betaJson.result.content[0].text);
    expect(betaParsed.abstained).toBe(false);
    expect(betaParsed.passages[0].document_id).toBe("discount-policy.md");
    expect(betaParsed.passages.some((p: { content: string }) => p.content.includes("5%"))).toBe(true);
    expect(betaParsed.passages.some((p: { content: string }) => p.content.includes("15%"))).toBe(false);
  });

  it("abstains when asked an off-topic question not covered by policies", async () => {
    const res = await callMcp(mockEnv, mockCtx, aliceToken, "tools/call", {
      name: "search_sales_policy",
      arguments: { query: "Who won the World Cup soccer final in 2022?" },
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { result: { content: Array<{ text: string }> } };
    const parsed = JSON.parse(json.result.content[0].text);
    expect(parsed.abstained).toBe(true);
    expect(parsed.passages).toEqual([]);
  });

  it("finds products by semantic meaning using find_products", async () => {
    const res = await callMcp(mockEnv, mockCtx, aliceToken, "tools/call", {
      name: "find_products",
      arguments: { query: "something for keeping vaccines cold in storage", limit: 3 },
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { result: { content: Array<{ text: string }> } };
    const parsed = JSON.parse(json.result.content[0].text);
    expect(parsed.products.length).toBeGreaterThan(0);
  });

  it("enforces admin-only add_policy_document and allows admin updates", async () => {
    const memberRes = await callMcp(mockEnv, mockCtx, bobToken, "tools/call", {
      name: "add_policy_document",
      arguments: {
        document_id: "shipping-policy.md",
        title: "Shipping Policy",
        content: "Rule 1: Orders ship within 24 hours.",
      },
    });
    const memberJson = (await memberRes.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(memberJson.result.isError).toBe(true);
    expect(memberJson.result.content[0].text).toContain("403 Forbidden");

    const adminRes = await callMcp(mockEnv, mockCtx, aliceToken, "tools/call", {
      name: "add_policy_document",
      arguments: {
        document_id: "shipping-policy.md",
        title: "Shipping Policy",
        content: "Rule 1: Standard orders ship within 24 business hours.\nRule 2: Cold-chain shipments require overnight courier.",
      },
    });
    const adminJson = (await adminRes.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(adminJson.result.isError).not.toBe(true);
    const parsed = JSON.parse(adminJson.result.content[0].text);
    expect(parsed.passages_indexed).toBe(2);
  });
});
