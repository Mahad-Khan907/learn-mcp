import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import worker, { createAccessToken, GenerateSalesReportWorkflow } from "../src/index";
import { updateTaskInputForTenant, type SalesReportParams } from "../src/report-workflow";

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

function createMockWorkflowBinding(getEnv: () => any) {
  const instances = new Map<
    string,
    {
      id: string;
      params: SalesReportParams;
      status: "running" | "waiting" | "complete" | "errored" | "terminated";
      terminated: boolean;
      waiters: Array<{ type: string; resolve: (ev: { payload: any }) => void }>;
      runPromise: Promise<unknown>;
    }
  >();

  return {
    _instances: instances,
    async create({ id, params }: { id: string; params: SalesReportParams }) {
      const state = {
        id,
        params,
        status: "running" as "running" | "waiting" | "complete" | "errored" | "terminated",
        terminated: false,
        waiters: [] as Array<{ type: string; resolve: (ev: { payload: any }) => void }>,
        runPromise: Promise.resolve() as Promise<unknown>,
      };

      const step = {
        async do(_name: string, optsOrFn: any, maybeFn?: any) {
          if (state.terminated) throw new Error("Workflow terminated");
          const fn = typeof optsOrFn === "function" ? optsOrFn : maybeFn;
          return await fn();
        },
        async waitForEvent<T>(_name: string, opts: { type: string }) {
          if (state.terminated) throw new Error("Workflow terminated");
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
          if (!state.terminated) state.status = "complete";
          return res;
        })
        .catch(() => {
          if (!state.terminated) state.status = "errored";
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
        async terminate() {
          inst.terminated = true;
          inst.status = "terminated";
          inst.waiters = [];
        },
        async sendEvent({ type, payload }: { type: string; payload: any }) {
          const idx = inst.waiters.findIndex((w) => w.type === type);
          if (idx !== -1) {
            const [waiter] = inst.waiters.splice(idx, 1);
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

describe("Step 14: MCP Tasks Extension, Elicitation (input_required), Cancellation & Tenant Isolation", () => {
  const SECRET = "test-secret-key-32-chars-minimum!!";

  it("supports generate_sales_report, tasks/get, cross-tenant identical not-found, and tasks/cancel termination", async () => {
    const db = createMutableD1([
      { userId: "usr_alice", orgId: "org_acme", role: "admin", orgName: "Acme Corporation", email: "alice@acme.com" },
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
    const charlieToken = await createAccessToken(
      { userId: "usr_charlie", orgId: "org_beta", email: "charlie@beta.com", name: "Charlie Beta" },
      SECRET
    );

    const callRpc = async (token: string, method: string, params: Record<string, unknown>, id: number) => {
      const res = await worker.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            Host: "localhost",
            "Content-Type": "application/json",
            Accept: "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        }),
        envRef,
        ctx
      );
      return (await res.json()) as any;
    };

    // 1. Start task via generate_sales_report
    const startRes = await callRpc(aliceToken, "tools/call", { name: "generate_sales_report", arguments: { year: 2026, months: 12 } }, 1);
    const startData = JSON.parse(startRes.result.content[0].text);
    const taskId = startData.taskId;
    expect(taskId).toMatch(/^rpt_/);

    await waitUntilWaiting(wfBinding, taskId);

    // 2. tasks/get returns working + progress + result summary
    const getRes = await callRpc(aliceToken, "tasks/get", { taskId }, 2);
    expect(getRes.result.task.taskId).toBe(taskId);
    expect(getRes.result.task.progress).toBe(80);
    expect(getRes.result.task.result.total_orders).toBeGreaterThan(0);

    // 3. Cross-tenant tasks/get & tasks/cancel return identical not-found error format as missing taskId
    const missingGet = await callRpc(charlieToken, "tasks/get", { taskId: "rpt_does_not_exist" }, 3);
    const foreignGet = await callRpc(charlieToken, "tasks/get", { taskId }, 4);
    expect(foreignGet.error.code).toBe(missingGet.error.code);
    expect(missingGet.error.message).toBe('Task "rpt_does_not_exist" not found.');
    expect(foreignGet.error.message).toBe(`Task "${taskId}" not found.`);

    const missingCancel = await callRpc(charlieToken, "tasks/cancel", { taskId: "rpt_does_not_exist" }, 5);
    const foreignCancel = await callRpc(charlieToken, "tasks/cancel", { taskId }, 6);
    expect(foreignCancel.error.code).toBe(missingCancel.error.code);
    expect(missingCancel.error.message).toBe('Task "rpt_does_not_exist" not found.');
    expect(foreignCancel.error.message).toBe(`Task "${taskId}" not found.`);

    // 4. Owner cancels task -> terminates Workflow instance & marks cancelled
    const cancelRes = await callRpc(aliceToken, "tasks/cancel", { taskId }, 7);
    expect(cancelRes.result.task.status).toBe("cancelled");
    expect(wfBinding._instances.get(taskId)!.terminated).toBe(true);

    const afterCancelGet = await callRpc(aliceToken, "tasks/get", { taskId }, 8);
    expect(afterCancelGet.result.task.status).toBe("cancelled");
  }, 60_000);

  it("moves >12 month report to input_required and cancels if user is removed before tasks/update", async () => {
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

    const callRpc = async (method: string, params: Record<string, unknown>, id: number) => {
      const res = await worker.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            Host: "localhost",
            "Content-Type": "application/json",
            Accept: "application/json",
            Authorization: `Bearer ${aliceToken}`,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        }),
        envRef,
        ctx
      );
      return (await res.json()) as any;
    };

    // Start 18-month report -> pauses in input_required
    const startRes = await callRpc("tools/call", { name: "generate_sales_report", arguments: { year: 2026, months: 18 } }, 1);
    const taskId = JSON.parse(startRes.result.content[0].text).taskId;

    await waitUntilWaiting(wfBinding, taskId);

    const inputReqRes = await callRpc("tasks/get", { taskId }, 2);
    expect(inputReqRes.result.task.status).toBe("input_required");
    expect(inputReqRes.result.task.elicitation).toBeTruthy();

    // Remove Alice from org_acme while task waits in input_required -> /mcp returns 403 AND updateTaskInputForTenant cancels
    db._members.splice(0, 1);
    const updRes = await callRpc("tasks/update", { taskId, input: { confirm: true } }, 3);
    expect(updRes.error).toBe("forbidden");

    const cancelDirect = await updateTaskInputForTenant(
      envRef,
      { orgId: "org_acme", userId: "usr_alice", role: "admin", tier: "shared", orgName: "Acme Corporation", userName: "Alice", email: "alice@acme.com", dbBinding: "DATABASE_URL" },
      taskId,
      { confirm: true }
    );
    expect(cancelDirect.ok).toBe(true);
    if (cancelDirect.ok) expect(cancelDirect.status).toBe("cancelled");
  }, 60_000);
});
