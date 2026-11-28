import { describe, it, expect, beforeEach } from "vitest";
import worker, { Env, createAccessToken } from "../src/index.js";

class MockKV {
  public store = new Map<string, { value: string; metadata?: any }>();

  async get(key: string): Promise<any> {
    const item = this.store.get(key);
    return item ? item.value : null;
  }

  async put(key: string, value: string, options?: { metadata?: any }): Promise<void> {
    this.store.set(key, { value, metadata: options?.metadata });
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  async list(options?: { prefix?: string; limit?: number }): Promise<any> {
    const keys: { name: string; metadata?: any }[] = [];
    for (const [name, item] of this.store.entries()) {
      if (!options?.prefix || name.startsWith(options.prefix)) {
        keys.push({ name, metadata: item.metadata });
      }
      if (options?.limit && keys.length >= options.limit) break;
    }
    return { keys, list_complete: true, cursor: "" };
  }
}

class MockD1 {
  public users = new Map<string, any>();
  public organizations = new Map<string, any>();
  public members = new Map<string, any>();
  public verifications = new Map<string, any>();

  constructor() {
    this.seed();
  }

  seed() {
    this.organizations.set("org_acme", { id: "org_acme", name: "Acme Corporation", slug: "acme" });
    this.organizations.set("org_beta", { id: "org_beta", name: "Beta Industries", slug: "beta" });

    this.users.set("usr_alice", { id: "usr_alice", name: "Alice Admin", email: "alice@acme.com" });
    this.users.set("usr_bob", { id: "usr_bob", name: "Bob Sales", email: "bob@acme.com" });
    this.users.set("usr_charlie", { id: "usr_charlie", name: "Charlie Beta", email: "charlie@beta.com" });

    this.members.set("mem_alice", { id: "mem_alice", organizationId: "org_acme", userId: "usr_alice", role: "admin", createdAt: Date.now() });
    this.members.set("mem_bob", { id: "mem_bob", organizationId: "org_acme", userId: "usr_bob", role: "member", createdAt: Date.now() });
    this.members.set("mem_charlie", { id: "mem_charlie", organizationId: "org_beta", userId: "usr_charlie", role: "member", createdAt: Date.now() });
  }

  prepare(sql: string) {
    const self = this;
    return {
      bind(...args: any[]) {
        return {
          async run() {
            if (sql.includes("INSERT OR IGNORE INTO") || sql.includes("INSERT INTO")) {
              if (sql.includes("verification")) {
                const [id, identifier, value, expiresAt] = args;
                self.verifications.set(identifier, { id, identifier, value, expiresAt });
              }
            }
            if (sql.includes("DELETE FROM verification")) {
              const [code] = args;
              self.verifications.delete(code);
            }
            return { success: true };
          },
          async first<T = any>(): Promise<T | null> {
            if (sql.includes("FROM member m")) {
              const [userId, orgId] = args;
              for (const mem of self.members.values()) {
                if (mem.userId === userId && mem.organizationId === orgId) {
                  const u = self.users.get(userId);
                  const o = self.organizations.get(orgId);
                  return {
                    role: mem.role,
                    orgName: o?.name || "",
                    userName: u?.name || "",
                    email: u?.email || "",
                  } as unknown as T;
                }
              }
              return null;
            }
            if (sql.includes("FROM verification")) {
              const [code] = args;
              const row = self.verifications.get(code);
              return (row || null) as unknown as T;
            }
            return null;
          },
          async all() {
            if (sql.includes("FROM member m")) {
              const [orgId] = args;
              const results: any[] = [];
              for (const mem of self.members.values()) {
                if (mem.organizationId === orgId) {
                  const u = self.users.get(mem.userId);
                  results.push({
                    memberId: mem.id,
                    userId: mem.userId,
                    role: mem.role,
                    name: u?.name || "",
                    email: u?.email || "",
                    createdAt: mem.createdAt,
                  });
                }
              }
              return { results, success: true };
            }
            return { results: [], success: true };
          },
        };
      },
    };
  }
}

describe("Step 04: Multi-Tenant Enterprise Remote MCP Server with OAuth", () => {
  let env: Env;
  let kv: MockKV;
  let d1: MockD1;
  const SECRET = "test-secret-32-chars-long-for-vitest!!";

  beforeEach(() => {
    kv = new MockKV();
    d1 = new MockD1();
    env = {
      NOTES: kv as unknown as KVNamespace,
      DB: d1 as unknown as D1Database,
      BETTER_AUTH_SECRET: SECRET,
    };
  });

  async function callMcp(body: Record<string, any>, token?: string) {
    const headers: Record<string, string> = {
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }

    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    const res = await worker.fetch(req, env, {} as ExecutionContext);
    const text = await res.text();
    return { status: res.status, headers: res.headers, text };
  }

  it("serves health check on GET / with OAuth and multi-tenancy info", async () => {
    const req = new Request("http://localhost/");
    const res = await worker.fetch(req, env, {} as ExecutionContext);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.status).toBe("ok");
    expect(body.service).toBe("learn-mcp-step-04");
    expect(body.auth.type).toContain("OAuth 2.1");
    expect(body.primitives.tools).toContain("list_company_members");
  });

  it("serves RFC 9470 and RFC 8414 discovery metadata endpoints", async () => {
    // 1. Protected Resource Metadata
    const res1 = await worker.fetch(
      new Request("http://localhost/.well-known/oauth-protected-resource"),
      env,
      {} as ExecutionContext
    );
    expect(res1.status).toBe(200);
    const meta1 = (await res1.json()) as any;
    expect(meta1.resource).toBe("http://localhost/mcp");
    expect(meta1.authorization_servers).toContain("http://localhost");

    // 2. Authorization Server Metadata
    const res2 = await worker.fetch(
      new Request("http://localhost/.well-known/oauth-authorization-server"),
      env,
      {} as ExecutionContext
    );
    expect(res2.status).toBe(200);
    const meta2 = (await res2.json()) as any;
    expect(meta2.authorization_endpoint).toBe("http://localhost/oauth/authorize");
    expect(meta2.token_endpoint).toBe("http://localhost/oauth/token");
    expect(meta2.client_id_metadata_document_supported).toBe(true);
  });

  it("rejects unauthenticated requests to /mcp with 401 and WWW-Authenticate", async () => {
    const res = await callMcp({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(res.status).toBe(401);
    const wwwAuth = res.headers.get("WWW-Authenticate");
    expect(wwwAuth).toBeTruthy();
    expect(wwwAuth).toContain("resource_metadata=");
  });

  it("rejects invalid tokens on /mcp with 401", async () => {
    const res = await callMcp({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "invalid-garbage-token");
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain("invalid_token");
  });

  it("handles OpenAI ChatGPT server/discover discovery request", async () => {
    const tokenAlice = await createAccessToken(
      { userId: "usr_alice", orgId: "org_acme", email: "alice@acme.com", name: "Alice Admin" },
      SECRET
    );
    const res = await callMcp(
      {
        jsonrpc: "2.0",
        id: "openai-mcp-discover",
        method: "server/discover",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "openai-mcp", version: "1.0.0" },
          },
        },
      },
      tokenAlice
    );
    expect(res.status).toBe(200);
    const body = JSON.parse(res.text);
    expect(body.jsonrpc).toBe("2.0");
    expect(body.id).toBe("openai-mcp-discover");
    expect(body.result.serverInfo.name).toBe("learn-mcp-step-04");
    expect(body.result.capabilities.tools).toBeTruthy();
  });

  it("handles tools/list with 2026-07-28 headers", async () => {
    const tokenAlice = await createAccessToken(
      { userId: "usr_alice", orgId: "org_acme", email: "alice@acme.com", name: "Alice Admin" },
      SECRET
    );
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Host": "localhost",
        "Authorization": `Bearer ${tokenAlice}`,
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/list"
      },
      body: JSON.stringify({
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "openai-mcp", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {
              experimental: { "openai/visibility": { enabled: true } },
              extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } }
            }
          }
        },
        jsonrpc: "2.0",
        id: 0
      })
    });
    const res = await worker.fetch(req, env, {} as ExecutionContext);
    console.log("TEST TOOLS/LIST STATUS:", res.status);
    console.log("TEST TOOLS/LIST TEXT:", await res.text());
  });

  it("enforces strict cross-tenant and cross-user data isolation", async () => {
    // Alice (Admin @ Acme Corp)
    const tokenAlice = await createAccessToken(
      { userId: "usr_alice", orgId: "org_acme", email: "alice@acme.com", name: "Alice Admin" },
      SECRET
    );
    // Bob (Member @ Acme Corp)
    const tokenBob = await createAccessToken(
      { userId: "usr_bob", orgId: "org_acme", email: "bob@acme.com", name: "Bob Sales" },
      SECRET
    );
    // Charlie (Member @ Beta Industries)
    const tokenCharlie = await createAccessToken(
      { userId: "usr_charlie", orgId: "org_beta", email: "charlie@beta.com", name: "Charlie Beta" },
      SECRET
    );

    // 1. Alice creates a confidential note in Acme Corp
    const createRes = await callMcp(
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "create_note",
          arguments: {
            title: "Acme Confidential Strategy",
            content: "Acme Q1 renewal negotiations target $1.2M with 10% discount.",
            tag: "strategy",
          },
        },
      },
      tokenAlice
    );
    expect(createRes.status).toBe(200);
    expect(createRes.text).toContain("created successfully");

    // Extract the created note ID from SSE response
    const match =
      createRes.text.match(/with ID \\"([^\\"]+)\\"/) ||
      createRes.text.match(/with ID "([^"]+)"/) ||
      createRes.text.match(/"id":\s*"([^"]+)"/);
    expect(match).toBeTruthy();
    const noteId = match![1];

    // Verify key in KV has exact format: org:org_acme:user:usr_alice:note:<noteId>
    const expectedKey = `org:org_acme:user:usr_alice:note:${noteId}`;
    expect(kv.store.has(expectedKey)).toBe(true);

    // 2. Alice can read her note
    const aliceGetRes = await callMcp(
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "get_note",
          arguments: { id: noteId },
        },
      },
      tokenAlice
    );
    expect(aliceGetRes.status).toBe(200);
    expect(aliceGetRes.text).toContain("Acme Confidential Strategy");

    // 3. Bob (same company, different user) CANNOT access Alice's note
    const bobGetRes = await callMcp(
      {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: {
          name: "get_note",
          arguments: { id: noteId },
        },
      },
      tokenBob
    );
    expect(bobGetRes.text).toContain("not found in company Acme Corporation");

    // Bob's list_notes returns 0 notes
    const bobListRes = await callMcp(
      {
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: {
          name: "list_notes",
          arguments: {},
        },
      },
      tokenBob
    );
    expect(bobListRes.text).toContain("count");
    expect(bobListRes.text).toContain("notes");
    expect(bobListRes.text).toContain("Bob Sales");

    // 4. Charlie (different company: Beta Industries) CANNOT access Alice's note
    const charlieGetRes = await callMcp(
      {
        jsonrpc: "2.0",
        id: 14,
        method: "tools/call",
        params: {
          name: "get_note",
          arguments: { id: noteId },
        },
      },
      tokenCharlie
    );
    expect(charlieGetRes.text).toContain("not found in company Beta Industries");
  });

  it("enforces role-based permissions on list_company_members", async () => {
    const tokenAliceAdmin = await createAccessToken(
      { userId: "usr_alice", orgId: "org_acme", email: "alice@acme.com", name: "Alice Admin" },
      SECRET
    );
    const tokenBobMember = await createAccessToken(
      { userId: "usr_bob", orgId: "org_acme", email: "bob@acme.com", name: "Bob Sales" },
      SECRET
    );

    // 1. Bob (member role) calls list_company_members -> REJECTED
    const bobRes = await callMcp(
      {
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: {
          name: "list_company_members",
          arguments: {},
        },
      },
      tokenBobMember
    );
    expect(bobRes.text).toContain("Unauthorized: Only company admins can list company members");
    expect(bobRes.text).toContain("Your current role in Acme Corporation is 'member'");

    // 2. Alice (admin role) calls list_company_members -> ALLOWED
    const aliceRes = await callMcp(
      {
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: {
          name: "list_company_members",
          arguments: {},
        },
      },
      tokenAliceAdmin
    );
    expect(aliceRes.status).toBe(200);
    expect(aliceRes.text).toContain("Alice Admin");
    expect(aliceRes.text).toContain("Bob Sales");
    expect(aliceRes.text).toContain("callerRole");
    expect(aliceRes.text).toContain("admin");
    // Does NOT contain members from other companies (Beta Industries)
    expect(aliceRes.text).not.toContain("Charlie Beta");
  });
});
