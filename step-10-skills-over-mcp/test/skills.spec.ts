import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import worker, { createAccessToken } from "../src/index";
import { companyPlaybookUri, SHARED_REVIEW_URI } from "../src/skills";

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

describe("Step 10: Skills over MCP & Per-Company Playbooks", { timeout: 30000 }, () => {
  const mockEnv = {
    DB: createMockD1(),
    BETTER_AUTH_SECRET: TEST_SECRET,
    DATABASE_URL: TEST_DATABASE_URL,
    USE_TEST_EMBEDDER: "true",
  };
  const mockCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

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

  it("lists shared monthly-sales-review and tenant-specific company-playbook via skills/list", async () => {
    const acmeRes = await callMcp(mockEnv, mockCtx, aliceToken, "skills/list");
    expect(acmeRes.status).toBe(200);
    const acmeJson = (await acmeRes.json()) as {
      result: { cacheScope?: string; skills: Array<{ uri: string; frontmatter?: { name: string } }> };
    };
    expect(acmeJson.result.cacheScope).toBe("private");
    const acmeUris = acmeJson.result.skills.map((s) => s.uri);
    expect(acmeUris).toContain(SHARED_REVIEW_URI);
    expect(acmeUris).toContain(companyPlaybookUri("org_acme"));
    expect(acmeUris).not.toContain(companyPlaybookUri("org_beta"));

    const betaRes = await callMcp(mockEnv, mockCtx, charlieToken, "skills/list");
    expect(betaRes.status).toBe(200);
    const betaJson = (await betaRes.json()) as {
      result: { skills: Array<{ uri: string; name: string }> };
    };
    const betaUris = betaJson.result.skills.map((s) => s.uri);
    expect(betaUris).toContain(SHARED_REVIEW_URI);
    expect(betaUris).toContain(companyPlaybookUri("org_beta"));
    expect(betaUris).not.toContain(companyPlaybookUri("org_acme"));
  });

  it("blocks cross-tenant access to another company's playbook via skills/get and resources/read", async () => {
    // Alice can read Acme's playbook
    const ownRead = await callMcp(mockEnv, mockCtx, aliceToken, "resources/read", {
      uri: companyPlaybookUri("org_acme"),
    });
    expect(ownRead.status).toBe(200);
    const ownJson = (await ownRead.json()) as { result: { contents: Array<{ text: string }> } };
    expect(ownJson.result.contents[0].text).toContain("Quoted Company Data");
    expect(ownJson.result.contents[0].text).toContain("Acme Corporation");

    // Alice tries to read Beta's playbook via skills/get -> must fail / return error
    const crossGet = await callMcp(mockEnv, mockCtx, aliceToken, "skills/get", {
      uri: companyPlaybookUri("org_beta"),
    });
    const crossGetJson = (await crossGet.json()) as { error?: unknown; result?: unknown };
    expect(crossGetJson.error || !crossGetJson.result).toBeTruthy();

    // Alice tries to read Beta's playbook via resources/read -> must fail / return error
    const crossRead = await callMcp(mockEnv, mockCtx, aliceToken, "resources/read", {
      uri: companyPlaybookUri("org_beta"),
    });
    const crossReadJson = (await crossRead.json()) as { error?: unknown; result?: { contents?: unknown[] } };
    expect(crossReadJson.error || !crossReadJson.result?.contents?.length).toBeTruthy();
  });

  it("refuses non-admin update_company_playbook and updates skill digest when admin updates playbook", async () => {
    // Member (Bob) cannot update playbook
    const memberRes = await callMcp(mockEnv, mockCtx, bobToken, "tools/call", {
      name: "update_company_playbook",
      arguments: { sales_target: "$999,999 hacked" },
    });
    const memberJson = (await memberRes.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(memberJson.result.isError).toBe(true);
    expect(memberJson.result.content[0].text).toContain("403 Forbidden");

    // Capture initial digest
    const beforeGet = await callMcp(mockEnv, mockCtx, aliceToken, "skills/get", {
      uri: companyPlaybookUri("org_acme"),
    });
    const beforeJson = (await beforeGet.json()) as {
      result: { cacheScope?: string; skill: { resources: Array<{ digest: string }> } };
    };
    expect(beforeJson.result.cacheScope).toBe("private");
    const beforeDigest = beforeJson.result.skill.resources[0]?.digest;

    // Admin (Alice) updates Acme playbook
    const newTarget = `$60,000 monthly gross revenue (updated ${Date.now()})`;
    const adminRes = await callMcp(mockEnv, mockCtx, aliceToken, "tools/call", {
      name: "update_company_playbook",
      arguments: { sales_target: newTarget },
    });
    const adminJson = (await adminRes.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(adminJson.result.isError).not.toBe(true);

    // Digest must change so clients re-approve
    const afterGet = await callMcp(mockEnv, mockCtx, aliceToken, "skills/get", {
      uri: companyPlaybookUri("org_acme"),
    });
    const afterJson = (await afterGet.json()) as {
      result: { skill: { resources: Array<{ digest: string }> } };
    };
    const afterDigest = afterJson.result.skill.resources[0]?.digest;
    expect(afterDigest).toBeTruthy();
    expect(afterDigest).not.toBe(beforeDigest);
  });

  it("exposes skills via standard resources/list, list_skills, and get_skill tools with cross-tenant isolation", async () => {
    const resList = await callMcp(mockEnv, mockCtx, aliceToken, "resources/list");
    expect(resList.status).toBe(200);
    const resListJson = (await resList.json()) as { result: { resources: Array<{ uri: string }> } };
    const uris = resListJson.result.resources.map((r) => r.uri);
    expect(uris).toContain(SHARED_REVIEW_URI);
    expect(uris).toContain(companyPlaybookUri("org_acme"));
    expect(uris).not.toContain(companyPlaybookUri("org_beta"));

    const listTool = await callMcp(mockEnv, mockCtx, aliceToken, "tools/call", {
      name: "list_skills",
      arguments: {},
    });
    expect(listTool.status).toBe(200);
    const listJson = (await listTool.json()) as { result: { content: Array<{ text: string }> } };
    const parsedList = JSON.parse(listJson.result.content[0].text);
    expect(parsedList.cacheScope).toBe("private");
    expect(parsedList.skills.map((s: { name: string }) => s.name)).toEqual(["monthly-sales-review", "company-playbook"]);

    const getOwn = await callMcp(mockEnv, mockCtx, aliceToken, "tools/call", {
      name: "get_skill",
      arguments: { name_or_uri: "company-playbook" },
    });
    expect(getOwn.status).toBe(200);
    const ownJson = (await getOwn.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(ownJson.result.isError).not.toBe(true);
    expect(ownJson.result.content[0].text).toContain("Acme Corporation");

    const getOther = await callMcp(mockEnv, mockCtx, aliceToken, "tools/call", {
      name: "get_skill",
      arguments: { name_or_uri: companyPlaybookUri("org_beta") },
    });
    const otherJson = (await getOther.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(otherJson.result.isError).toBe(true);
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
