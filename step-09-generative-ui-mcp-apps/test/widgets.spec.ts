import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import worker, { createAccessToken, RESOURCE_MIME_TYPE, UI_URIS } from "../src/index";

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
    { id: "usr_charlie", name: "Charlie Beta", email: "charlie@beta.com" },
  ];
  const orgs = [
    { id: "org_acme", name: "Acme Corporation", slug: "acme", metadata: JSON.stringify({ tier: "shared" }) },
    { id: "org_beta", name: "Beta Industries", slug: "beta", metadata: JSON.stringify({ tier: "enterprise" }) },
  ];
  const members = [
    { id: "mem_alice", organizationId: "org_acme", userId: "usr_alice", role: "admin" },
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
        ...(method === "resources/read" && params.uri ? { "mcp-name": String(params.uri) } : {}),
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

describe("Step 09: Generative UI MCP Apps (Widgets & ui:// Resources)", { timeout: 30000 }, () => {
  const mockEnv = {
    DB: createMockD1(),
    BETTER_AUTH_SECRET: TEST_SECRET,
    DATABASE_URL: TEST_DATABASE_URL,
    USE_TEST_EMBEDDER: "true",
  };
  const mockCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

  let aliceToken: string;
  let charlieToken: string;

  beforeAll(async () => {
    aliceToken = await createAccessToken(
      { userId: "usr_alice", orgId: "org_acme", email: "alice@acme.com", name: "Alice Admin" },
      TEST_SECRET
    );
    charlieToken = await createAccessToken(
      { userId: "usr_charlie", orgId: "org_beta", email: "charlie@beta.com", name: "Charlie Beta" },
      TEST_SECRET
    );
  });

  it("registers all 3 ui:// widget resources with MCP Apps MIME type and CSP metadata", async () => {
    const listRes = await callMcp(mockEnv, mockCtx, aliceToken, "resources/list");
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      result: { resources: Array<{ uri: string; mimeType: string }> };
    };
    const uris = listJson.result.resources.map((r) => r.uri);
    expect(uris).toContain(UI_URIS.ordersTable);
    expect(uris).toContain(UI_URIS.salesChart);
    expect(uris).toContain(UI_URIS.orderForm);

    for (const r of listJson.result.resources) {
      expect(r.mimeType).toBe(RESOURCE_MIME_TYPE);
    }

    const readRes = await callMcp(mockEnv, mockCtx, aliceToken, "resources/read", {
      uri: UI_URIS.ordersTable,
    });
    expect(readRes.status).toBe(200);
    const readJson = (await readRes.json()) as {
      result: { contents: Array<{ mimeType: string; text: string }> };
    };
    expect(readJson.result.contents[0].mimeType).toBe(RESOURCE_MIME_TYPE);
    expect(readJson.result.contents[0].text).toContain('<div id="root"></div>');
    expect(readJson.result.contents[0].text).toContain('<script type="module">');
  });

  it("links list_orders, get_sales_summary, and open_order_form tools to their ui:// resources", async () => {
    const res = await callMcp(mockEnv, mockCtx, aliceToken, "tools/list");
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      result: { tools: Array<{ name: string; _meta?: { ui?: { resourceUri?: string } } }> };
    };
    const byName = new Map(json.result.tools.map((t) => [t.name, t]));
    expect(byName.get("list_orders")?._meta?.ui?.resourceUri).toBe(UI_URIS.ordersTable);
    expect(byName.get("get_sales_summary")?._meta?.ui?.resourceUri).toBe(UI_URIS.salesChart);
    expect(byName.get("open_order_form")?._meta?.ui?.resourceUri).toBe(UI_URIS.orderForm);
  });

  it("returns tenant-scoped data for open_order_form and list_orders", async () => {
    const acmeForm = await callMcp(mockEnv, mockCtx, aliceToken, "tools/call", {
      name: "open_order_form",
      arguments: {},
    });
    expect(acmeForm.status).toBe(200);
    const acmeJson = (await acmeForm.json()) as { result: { content: Array<{ text: string }> } };
    const acmeParsed = JSON.parse(acmeJson.result.content[0].text);
    expect(acmeParsed.company).toBe("Acme Corporation");
    expect(acmeParsed.customers.length).toBeGreaterThan(0);
    expect(acmeParsed.products.length).toBeGreaterThan(0);

    const betaForm = await callMcp(mockEnv, mockCtx, charlieToken, "tools/call", {
      name: "open_order_form",
      arguments: {},
    });
    expect(betaForm.status).toBe(200);
    const betaJson = (await betaForm.json()) as { result: { content: Array<{ text: string }> } };
    const betaParsed = JSON.parse(betaJson.result.content[0].text);
    expect(betaParsed.company).toBe("Beta Industries");
    expect(betaParsed.products.some((p: { product_id: string }) => p.product_id === "PROD-SENS-A1")).toBe(false);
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
  });
});
