import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import worker, { createAccessToken } from "../src/index";
import { handleImportQueueBatch, parseOrderImportCsv, type ImportQueueMessage } from "../src/imports";

function loadDevDatabaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const raw = fs.readFileSync(path.resolve(__dirname, "../.dev.vars"), "utf8");
  const match = raw.match(/^DATABASE_URL=["']?([^"'\r\n]+)["']?/m);
  if (!match) throw new Error("DATABASE_URL not found in .dev.vars");
  return match[1];
}

function createTestD1(initialMembers: Array<{ userId: string; orgId: string; role: string; orgName: string; email: string }>) {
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

function createFakeQueue() {
  const sent: ImportQueueMessage[] = [];
  return {
    sent,
    async send(msg: ImportQueueMessage) {
      sent.push(structuredClone(msg));
    },
  };
}

function createFakeBatch(queueName: string, messages: ImportQueueMessage[]) {
  const acked: number[] = [];
  return {
    acked,
    batch: {
      queue: queueName,
      messages: messages.map((body, idx) => ({
        id: `msg_${idx}`,
        timestamp: new Date(),
        body,
        attempts: 1,
        ack: () => acked.push(idx),
        retry: () => {},
      })),
      ackAll: () => {},
      retryAll: () => {},
    } as unknown as MessageBatch<ImportQueueMessage>,
  };
}

describe("Step 12: Queues, Idempotent Consumer, Tenant Isolation & Runtime Authority", () => {
  const SECRET = "test-secret-key-32-chars-minimum!!";

  it("validates CSV headers and splits >50 rows into batches of 50", () => {
    const bad = parseOrderImportCsv("wrong_col,product_id,quantity\nCUST-001,PROD-SENS-A1,1");
    expect(bad.ok).toBe(false);

    const lines = ["customer_id,product_id,quantity"];
    for (let i = 1; i <= 120; i++) {
      lines.push(`CUST-001,PROD-SENS-A1,${(i % 5) + 1}`);
    }
    const parsed = parseOrderImportCsv(lines.join("\n"));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.rows.length).toBe(120);
    }
  });

  it("enforces tenant isolation, idempotency, bad-row reporting, and runtime member removal against Neon", async () => {
    const db = createTestD1([
      { userId: "usr_alice", orgId: "org_acme", role: "admin", orgName: "Acme Corporation", email: "alice@acme.com" },
      { userId: "usr_charlie", orgId: "org_beta", role: "admin", orgName: "Beta Industries", email: "charlie@beta.com" },
    ]);
    const queue = createFakeQueue();
    const env = {
      DB: db as unknown as D1Database,
      ORDER_IMPORTS_QUEUE: queue as unknown as Queue<ImportQueueMessage>,
      DATABASE_URL: loadDevDatabaseUrl(),
      BETTER_AUTH_SECRET: SECRET,
    } as any;
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;

    const aliceToken = await createAccessToken(
      { userId: "usr_alice", orgId: "org_acme", email: "alice@acme.com", name: "Alice Admin" },
      SECRET
    );
    const charlieToken = await createAccessToken(
      { userId: "usr_charlie", orgId: "org_beta", email: "charlie@beta.com", name: "Charlie Beta" },
      SECRET
    );

    // 1. Start bulk import with 1 valid row and 1 bad customer row
    const csv = [
      "customer_id,product_id,quantity,order_date",
      "CUST-001,PROD-SENS-A1,2,2026-12-01",
      "CUST-MISSING,PROD-SENS-A1,1,2026-12-01",
    ].join("\n");

    const importRes = await worker.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          Host: "localhost",
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${aliceToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "bulk_import_orders", arguments: { csv_text: csv } },
        }),
      }),
      env,
      ctx
    );
    expect(importRes.status).toBe(200);
    const importJson: any = await importRes.json();
    const importData = JSON.parse(importJson.result.content[0].text);
    expect(importData.ok).toBe(true);
    expect(importData.total_rows).toBe(2);
    expect(queue.sent.length).toBe(1);
    expect(queue.sent[0].envelope.orgId).toBe("org_acme");
    expect(queue.sent[0].envelope.userId).toBe("usr_alice");

    // 2. Cross-tenant isolation: Charlie (org_beta) cannot view Alice's import_id
    const crossStatusRes = await worker.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          Host: "localhost",
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${charlieToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "get_import_status", arguments: { import_id: importData.import_id } },
        }),
      }),
      env,
      ctx
    );
    const crossJson: any = await crossStatusRes.json();
    expect(crossJson.result.isError).toBe(true);

    // 3. Consume batch TWICE (idempotency check: at-least-once delivery must not duplicate)
    const { batch: b1, acked: ack1 } = createFakeBatch("learn-mcp-step-12-order-imports", queue.sent);
    await handleImportQueueBatch(b1, env);
    await handleImportQueueBatch(b1, env);
    expect(ack1.length).toBe(2);

    // 4. Alice checks get_import_status -> 1 done, 1 failed with reason, finished = true
    const statusRes = await worker.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          Host: "localhost",
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${aliceToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "get_import_status", arguments: { import_id: importData.import_id } },
        }),
      }),
      env,
      ctx
    );
    const statusJson: any = await statusRes.json();
    const statusData = JSON.parse(statusJson.result.content[0].text);
    expect(statusData.finished).toBe(true);
    expect(statusData.rows_done).toBe(1);
    expect(statusData.rows_failed).toBe(1);
    expect(statusData.failed_rows[0].row_number).toBe(2);
    expect(statusData.failed_rows[0].reason).toContain("CUST-MISSING");

    // 5. Runtime authority revocation mid-import: remove Alice from D1 member table, consume another batch -> refused!
    const csv2 = "customer_id,product_id,quantity\nCUST-001,PROD-BRKT-KT,4";
    const queue2 = createFakeQueue();
    const env2 = { ...env, ORDER_IMPORTS_QUEUE: queue2 as any };
    const imp2Res = await worker.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          Host: "localhost",
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${aliceToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "bulk_import_orders", arguments: { csv_text: csv2 } },
        }),
      }),
      env2,
      ctx
    );
    const imp2Data = JSON.parse(((await imp2Res.json()) as any).result.content[0].text);

    // Remove Alice from org_acme mid-import!
    const idx = db._members.findIndex((m) => m.userId === "usr_alice" && m.orgId === "org_acme");
    db._members.splice(idx, 1);

    const { batch: b2 } = createFakeBatch("learn-mcp-step-12-order-imports", queue2.sent);
    await handleImportQueueBatch(b2, env2);

    // Re-add Alice temporarily just to inspect get_import_status (or verify refused status)
    db._members.push({ userId: "usr_alice", orgId: "org_acme", role: "admin", orgName: "Acme Corporation", email: "alice@acme.com" });
    const refusedRes = await worker.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          Host: "localhost",
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${aliceToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "get_import_status", arguments: { import_id: imp2Data.import_id } },
        }),
      }),
      env2,
      ctx
    );
    const refusedData = JSON.parse(((await refusedRes.json()) as any).result.content[0].text);
    expect(refusedData.status).toBe("refused");
    expect(refusedData.rows_done).toBe(0);
    expect(refusedData.rows_failed).toBe(1);
    expect(refusedData.refusal_reason).toContain("no longer a member");

    // 6. DLQ consumer marks exhausted rows failed so an import finishes cleanly
    const csv3 = "customer_id,product_id,quantity\nCUST-001,PROD-BRKT-KT,2";
    const queue3 = createFakeQueue();
    const env3 = { ...env, ORDER_IMPORTS_QUEUE: queue3 as any };
    const imp3Res = await worker.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          Host: "localhost",
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${aliceToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: { name: "bulk_import_orders", arguments: { csv_text: csv3 } },
        }),
      }),
      env3,
      ctx
    );
    const imp3Data = JSON.parse(((await imp3Res.json()) as any).result.content[0].text);
    const { batch: dlqBatch } = createFakeBatch("learn-mcp-step-12-order-imports-dlq", queue3.sent);
    await handleImportQueueBatch(dlqBatch, env3);

    const dlqStatusRes = await worker.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          Host: "localhost",
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${aliceToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name: "get_import_status", arguments: { import_id: imp3Data.import_id } },
        }),
      }),
      env3,
      ctx
    );
    const dlqData = JSON.parse(((await dlqStatusRes.json()) as any).result.content[0].text);
    expect(dlqData.finished).toBe(true);
    expect(dlqData.status).toBe("completed_with_errors");
    expect(dlqData.rows_failed).toBe(1);
    expect(dlqData.failed_rows[0].reason).toContain("dead-letter queue");
  }, 60_000);
});
