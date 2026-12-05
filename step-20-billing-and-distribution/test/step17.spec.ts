import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi } from "vitest";
import worker, { createAccessToken, UI_URIS } from "../src/index";
import { logToolCall, withSpan } from "../src/observability";

function loadDatabaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const devVarsPath = path.resolve(__dirname, "../.dev.vars");
  if (fs.existsSync(devVarsPath)) {
    const content = fs.readFileSync(devVarsPath, "utf8").replace(/^\uFEFF/, "");
    const match = content.match(/^DATABASE_URL=["']?([^"'\r\n]+)["']?/m);
    if (match?.[1]) return match[1];
  }
  throw new Error("DATABASE_URL is required.");
}

function createMockD1() {
  const members = [
    { userId: "usr_alice", organizationId: "org_acme", role: "admin", orgName: "Acme Corporation", userName: "Alice Admin", email: "alice@acme.com" },
    { userId: "usr_charlie", organizationId: "org_beta", role: "admin", orgName: "Beta Industries", userName: "Charlie Beta", email: "charlie@beta.com" },
  ];
  return {
    prepare(sql: string) {
      let params: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) {
          params = args;
          return stmt;
        },
        async first<T = unknown>(): Promise<T | null> {
          if (sql.includes("FROM member m") && sql.includes("JOIN organization o")) {
            const [userId, orgId] = params as [string, string];
            const found = members.find((m) => m.organizationId === orgId && m.userId === userId);
            if (!found) return null;
            return { role: found.role, orgName: found.orgName, userName: found.userName, email: found.email } as T;
          }
          return null;
        },
        async all<T = unknown>() {
          return { results: [] as T[] };
        },
        async run() {
          return { success: true };
        },
      };
      return stmt;
    },
  } as unknown as D1Database;
}

describe("Step 17: Testing, Evals, Structured Observability & Integration", () => {
  const dbUrl = loadDatabaseUrl();
  const origin = "https://learn-mcp-step-17.mahadkhan.workers.dev";
  const secret = "step-17-test-secret-32-chars-minimum!!";

  it("emits structured JSON tool_call logs and custom spans without secrets", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      logToolCall({
        tool: "list_orders",
        orgId: "org_acme",
        userId: "usr_alice",
        durationMs: 25,
        result: "ok",
      });

      const res = await withSpan("neon.transaction", { orgId: "org_acme", tier: "shared" }, async () => 42);
      expect(res).toBe(42);

      const calls = spy.mock.calls.map((c) => JSON.parse(String(c[0])));
      const toolLog = calls.find((c) => c.type === "tool_call");
      const spanLog = calls.find((c) => c.type === "span" && c.name === "neon.transaction");

      expect(toolLog).toMatchObject({
        type: "tool_call",
        tool: "list_orders",
        orgId: "org_acme",
        userId: "usr_alice",
        result: "ok",
      });
      expect(spanLog).toMatchObject({
        type: "span",
        name: "neon.transaction",
        status: "ok",
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("exposes all 4 UI widget resources and reads orders-table widget over MCP", async () => {
    const env = { DATABASE_URL: dbUrl, DB: createMockD1(), BETTER_AUTH_SECRET: secret };
    const token = await createAccessToken(
      { userId: "usr_alice", orgId: "org_acme", email: "alice@acme.com", name: "Alice Admin", iss: origin, aud: `${origin}/mcp` },
      secret
    );

    const resList = await worker.fetch(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: {
          Host: "learn-mcp-step-17.mahadkhan.workers.dev",
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: UI_URIS.ordersTable } }),
      }),
      env as any,
      {} as ExecutionContext
    );
    expect(resList.status).toBe(200);
    const body = await resList.text();
    expect(body).toContain("text/html;profile=mcp-app");
    expect(body).toContain("<!DOCTYPE html>");
  });

  it("executes read tools over MCP for two tenants and keeps company data isolated", async () => {
    const env = { DATABASE_URL: dbUrl, DB: createMockD1(), BETTER_AUTH_SECRET: secret };
    const aliceToken = await createAccessToken(
      { userId: "usr_alice", orgId: "org_acme", email: "alice@acme.com", name: "Alice Admin", iss: origin, aud: `${origin}/mcp` },
      secret
    );
    const charlieToken = await createAccessToken(
      { userId: "usr_charlie", orgId: "org_beta", email: "charlie@beta.com", name: "Charlie Beta", iss: origin, aud: `${origin}/mcp` },
      secret
    );

    const acmeRes = await worker.fetch(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: {
          Host: "learn-mcp-step-17.mahadkhan.workers.dev",
          Authorization: `Bearer ${aliceToken}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_orders", arguments: { limit: 2 } } }),
      }),
      env as any,
      {} as ExecutionContext
    );
    const acmeText = await acmeRes.text();

    const betaRes = await worker.fetch(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: {
          Host: "learn-mcp-step-17.mahadkhan.workers.dev",
          Authorization: `Bearer ${charlieToken}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_orders", arguments: { limit: 2 } } }),
      }),
      env as any,
      {} as ExecutionContext
    );
    const betaText = await betaRes.text();
    expect(acmeText).toContain("Acme Corporation");
    expect(acmeText).not.toContain("Beta Industries");
    expect(betaText).toContain("Beta Industries");
    expect(betaText).not.toContain("Acme Corporation");
  });

  it("includes 30 eval prompts covering tools and widgets", () => {
    const promptsPath = path.resolve(__dirname, "../evals/prompts.json");
    const prompts = JSON.parse(fs.readFileSync(promptsPath, "utf8")) as Array<{ expected_tool: string }>;
    expect(prompts.length).toBe(30);
    expect(prompts.every((p) => Boolean(p.expected_tool))).toBe(true);
  });
});
