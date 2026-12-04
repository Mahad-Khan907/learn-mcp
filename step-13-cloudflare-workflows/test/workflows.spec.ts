import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import worker, { createAccessToken, GenerateSalesReportWorkflow } from "../src/index";
import type { ReportApprovalPayload, SalesReportParams } from "../src/report-workflow";

function loadDevDatabaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const raw = fs.readFileSync(path.resolve(__dirname, "../.dev.vars"), "utf8");
  const match = raw.match(/^DATABASE_URL=["']?([^"'\r\n]+)["']?/m);
  if (!match) throw new Error("DATABASE_URL not found in .dev.vars");
  return match[1];
}

function createMutableD1(initialMembers: Array<{ userId: string; orgId: string; role: string; orgName: string; email: string }>) {
  const members = [...initialMembers];
  return {
    _members: members,
    prepare(sql: string) {
      let params: any[] = [];
      const stmt = {
        bind(...args: any[]) {
          params = args;
          return stmt;
        },
        async first<T = any>(): Promise<T | null> {
          if (sql.includes("FROM member WHERE userId = ? AND organizationId = ?")) {
            const [uid, oid] = params;
            const m = members.find((x) => x.userId === uid && x.orgId === oid);
            return (m ? { role: m.role } : null) as T | null;
          }
          if (sql.includes("FROM member m") && sql.includes("WHERE m.userId = ? AND m.organizationId = ?")) {
            const [uid, oid] = params;
            const m = members.find((x) => x.userId === uid && x.orgId === oid);
            if (!m) return null;
            return { role: m.role, orgName: m.orgName, userName: uid, email: m.email } as T;
          }
          return null;
        },
        async all<T = any>(): Promise<{ results: T[] }> {
          return { results: [] };
        },
        async run() {
          return { success: true };
        },
      };
      return stmt;
    },
  };
}

/**
 * In-memory Workflow runtime mock that supports:
 * - step.do(name, [opts,] fn)
 * - step.waitForEvent(name, opts) resolved/rejected via instance.sendEvent(...)
 */
function createMockWorkflowBinding(getEnv: () => any) {
  const instances = new Map<
    string,
    {
      id: string;
      params: SalesReportParams;
      status: "running" | "waiting" | "complete" | "errored";
      waiters: Array<{ type: string; resolve: (ev: { payload: ReportApprovalPayload }) => void }>;
      runPromise: Promise<unknown>;
    }
  >();

  return {
    _instances: instances,
    async create({ id, params }: { id: string; params: SalesReportParams }) {
      const state = {
        id,
        params,
        status: "running" as "running" | "waiting" | "complete" | "errored",
        waiters: [] as Array<{ type: string; resolve: (ev: { payload: ReportApprovalPayload }) => void }>,
        runPromise: Promise.resolve() as Promise<unknown>,
      };

      const step = {
        async do(_name: string, optsOrFn: any, maybeFn?: any) {
          const fn = typeof optsOrFn === "function" ? optsOrFn : maybeFn;
          return await fn();
        },
        async waitForEvent<T>(_name: string, opts: { type: string }) {
          state.status = "waiting";
          return new Promise<{ payload: T }>((resolve) => {
            state.waiters.push({ type: opts.type, resolve: resolve as any });
          });
        },
      };

      const wf = new (GenerateSalesReportWorkflow as unknown as new (ctx: any, env: any) => GenerateSalesReportWorkflow)(
        {},
        getEnv()
      );
      state.runPromise = wf
        .run({ instanceId: id, payload: params, timestamp: new Date() } as any, step as any)
        .then((res) => {
          state.status = "complete";
          return res;
        })
        .catch((err) => {
          state.status = "errored";
          throw err;
        });

      instances.set(id, state);
      return { id };
    },
    async get(id: string) {
      const inst = instances.get(id);
      if (!inst) throw new Error(`Workflow instance ${id} not found`);
      return {
        id,
        async status() {
          return { status: inst.status };
        },
        async sendEvent({ type, payload }: { type: string; payload: ReportApprovalPayload }) {
          const waiterIdx = inst.waiters.findIndex((w) => w.type === type);
          if (waiterIdx !== -1) {
            const [waiter] = inst.waiters.splice(waiterIdx, 1);
            inst.status = "running";
            waiter.resolve({ payload });
            await inst.runPromise;
          }
        },
      };
    },
  };
}

async function waitUntilWaiting(wfBinding: ReturnType<typeof createMockWorkflowBinding>, runId: string) {
  for (let i = 0; i < 40; i++) {
    const inst = wfBinding._instances.get(runId);
    if (inst && (inst.status === "waiting" || inst.status === "complete" || inst.status === "errored")) return;
    await new Promise((r) => setTimeout(r, 150));
  }
}

describe("Step 13: Cloudflare Workflows, Sales Reports, Tenant Isolation & Approval Authority", () => {
  const SECRET = "test-secret-key-32-chars-minimum!!";

  it("runs start_sales_report -> awaiting_approval -> approve_report -> published, plus cross-tenant & non-admin checks", async () => {
    const db = createMutableD1([
      { userId: "usr_alice", orgId: "org_acme", role: "admin", orgName: "Acme Corporation", email: "alice@acme.com" },
      { userId: "usr_bob", orgId: "org_acme", role: "member", orgName: "Acme Corporation", email: "bob@acme.com" },
      { userId: "usr_charlie", orgId: "org_beta", role: "admin", orgName: "Beta Industries", email: "charlie@beta.com" },
    ]);

    let envRef: any;
    const wfBinding = createMockWorkflowBinding(() => envRef);
    envRef = {
      DB: db as unknown as D1Database,
      SALES_REPORT_WORKFLOW: wfBinding as any,
      DATABASE_URL: loadDevDatabaseUrl(),
      BETTER_AUTH_SECRET: SECRET,
    };
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;

    const aliceToken = await createAccessToken(
      { userId: "usr_alice", orgId: "org_acme", email: "alice@acme.com", name: "Alice Admin" },
      SECRET
    );
    const bobToken = await createAccessToken(
      { userId: "usr_bob", orgId: "org_acme", email: "bob@acme.com", name: "Bob Sales" },
      SECRET
    );
    const charlieToken = await createAccessToken(
      { userId: "usr_charlie", orgId: "org_beta", email: "charlie@beta.com", name: "Charlie Beta" },
      SECRET
    );

    const callTool = async (token: string, name: string, args: Record<string, unknown>, id: number) => {
      const res = await worker.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            Host: "localhost",
            "Content-Type": "application/json",
            Accept: "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
        }),
        envRef,
        ctx
      );
      return (await res.json()) as any;
    };

    // 1. Start workflow
    const startJson = await callTool(aliceToken, "start_sales_report", { year: 2026 }, 1);
    const startData = JSON.parse(startJson.result.content[0].text);
    expect(startData.run_id).toMatch(/^rpt_/);

    await waitUntilWaiting(wfBinding, startData.run_id);

    // 2. Check status -> awaiting_approval with summary
    const waitJson = await callTool(aliceToken, "get_report_status", { run_id: startData.run_id }, 2);
    const waitData = JSON.parse(waitJson.result.content[0].text);
    expect(waitData.status).toBe("awaiting_approval");
    expect(waitData.summary.year).toBe(2026);
    expect(waitData.summary.total_orders).toBeGreaterThan(0);

    // 3. Cross-tenant isolation: Charlie (org_beta) cannot view or approve Acme's report
    const crossGet = await callTool(charlieToken, "get_report_status", { run_id: startData.run_id }, 3);
    expect(crossGet.result.isError).toBe(true);
    const crossApprove = await callTool(charlieToken, "approve_report", { run_id: startData.run_id, approved: true }, 4);
    expect(crossApprove.result.isError).toBe(true);

    // 4. Non-admin refusal: Bob (member) cannot approve
    const bobApprove = await callTool(bobToken, "approve_report", { run_id: startData.run_id, approved: true }, 5);
    expect(bobApprove.result.isError).toBe(true);
    expect(bobApprove.result.content[0].text).toContain("403 Forbidden");

    // 5. Alice (admin) approves -> published!
    const approveJson = await callTool(aliceToken, "approve_report", { run_id: startData.run_id, approved: true }, 6);
    expect(approveJson.result.isError).toBeFalsy();

    const pubJson = await callTool(aliceToken, "get_report_status", { run_id: startData.run_id }, 7);
    const pubData = JSON.parse(pubJson.result.content[0].text);
    expect(pubData.status).toBe("published");
    expect(pubData.approved_by).toBe("usr_alice");
  }, 60_000);

  it("refuses to publish when approver is demoted between approval and publish", async () => {
    const db = createMutableD1([
      { userId: "usr_alice", orgId: "org_acme", role: "admin", orgName: "Acme Corporation", email: "alice@acme.com" },
    ]);

    let envRef: any;
    const wfBinding = createMockWorkflowBinding(() => envRef);
    envRef = {
      DB: db as unknown as D1Database,
      SALES_REPORT_WORKFLOW: wfBinding as any,
      DATABASE_URL: loadDevDatabaseUrl(),
      BETTER_AUTH_SECRET: SECRET,
    };
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;

    const aliceToken = await createAccessToken(
      { userId: "usr_alice", orgId: "org_acme", email: "alice@acme.com", name: "Alice Admin" },
      SECRET
    );

    const startRes = await worker.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          Host: "localhost",
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${aliceToken}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "start_sales_report", arguments: { year: 2026 } } }),
      }),
      envRef,
      ctx
    );
    const startData = JSON.parse(((await startRes.json()) as any).result.content[0].text);
    await waitUntilWaiting(wfBinding, startData.run_id);

    // Demote Alice to 'member' in D1 right before the publish step verifies authority!
    db._members[0].role = "member";

    const inst = await wfBinding.get(startData.run_id);
    await inst.sendEvent({
      type: "report-approval",
      payload: { approverUserId: "usr_alice", approved: true },
    });

    const statusRes = await worker.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          Host: "localhost",
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${aliceToken}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_report_status", arguments: { run_id: startData.run_id } } }),
      }),
      envRef,
      ctx
    );
    const statusData = JSON.parse(((await statusRes.json()) as any).result.content[0].text);
    expect(statusData.status).toBe("refused");
    expect(statusData.refusal_reason).toContain("no longer an admin");
  }, 60_000);
});
