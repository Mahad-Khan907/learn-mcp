import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";
import worker, { createAccessToken, UI_URIS } from "../src/index";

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

function createMockUserState() {
  return {
    idFromName(name: string) {
      return { toString: () => name } as unknown as DurableObjectId;
    },
    get() {
      return {
        async viewDraft() {
          return { customer_id: "CUST-001", items: [{ product_id: "PROD-SENS-A1", quantity: 2 }], updatedAt: Date.now() };
        },
      };
    },
  } as unknown as DurableObjectNamespace<any>;
}

describe("Step 19: Generative UI Composable Dashboard & Intent Mapping", () => {
  const dbUrl = loadDatabaseUrl();
  const origin = "https://learn-mcp-step-19.mahadkhan.workers.dev";
  const secret = "step-19-test-secret-32-chars-minimum!!";

  it("serves both new composable widget resources (KpiCard and SalesDashboard)", async () => {
    const env = { DATABASE_URL: dbUrl, DB: createMockD1(), BETTER_AUTH_SECRET: secret };
    const token = await createAccessToken(
      { userId: "usr_alice", orgId: "org_acme", email: "alice@acme.com", name: "Alice Admin", iss: origin, aud: `${origin}/mcp` },
      secret
    );

    for (const uri of [UI_URIS.kpiCard, UI_URIS.salesDashboard]) {
      const res = await worker.fetch(
        new Request(`${origin}/mcp`, {
          method: "POST",
          headers: {
            Host: "learn-mcp-step-19.mahadkhan.workers.dev",
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri } }),
        }),
        env as any,
        {} as ExecutionContext
      );
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain("<!DOCTYPE html>");
      expect(body).toContain("text/html;profile=mcp-app");
    }
  });

  it("executes get_sales_kpis and get_workspace_overview with strict tenant isolation", async () => {
    const env = {
      DATABASE_URL: dbUrl,
      DB: createMockD1(),
      BETTER_AUTH_SECRET: secret,
      USER_STATE: createMockUserState(),
    };
    const aliceToken = await createAccessToken(
      { userId: "usr_alice", orgId: "org_acme", email: "alice@acme.com", name: "Alice Admin", iss: origin, aud: `${origin}/mcp` },
      secret
    );
    const charlieToken = await createAccessToken(
      { userId: "usr_charlie", orgId: "org_beta", email: "charlie@beta.com", name: "Charlie Beta", iss: origin, aud: `${origin}/mcp` },
      secret
    );

    const kpiRes = await worker.fetch(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: {
          Host: "learn-mcp-step-19.mahadkhan.workers.dev",
          Authorization: `Bearer ${aliceToken}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_sales_kpis", arguments: {} } }),
      }),
      env as any,
      {} as ExecutionContext
    );
    const kpiText = await kpiRes.text();
    expect(kpiText).toContain("Acme Corporation");
    expect(kpiText).toContain("total_revenue");

    const overviewRes = await worker.fetch(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: {
          Host: "learn-mcp-step-19.mahadkhan.workers.dev",
          Authorization: `Bearer ${charlieToken}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_workspace_overview", arguments: { limit: 3 } } }),
      }),
      env as any,
      {} as ExecutionContext
    );
    const overviewText = await overviewRes.text();
    expect(overviewText).toContain("Beta Industries");
    expect(overviewText).not.toContain("Acme Corporation");
  });

  it("includes 20 Step 19 dashboard evaluation prompts", () => {
    const promptsPath = path.resolve(__dirname, "../evals/prompts-step19.json");
    const prompts = JSON.parse(fs.readFileSync(promptsPath, "utf8")) as Array<{ expected_tool: string }>;
    expect(prompts.length).toBe(20);
    expect(prompts.every((p) => Boolean(p.expected_tool))).toBe(true);
  });
});
