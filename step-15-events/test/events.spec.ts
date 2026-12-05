import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import worker, { createAccessToken } from "../src/index";
import {
  handleEventsQueueBatch,
  listRecentEventsForTenant,
  validateWebhookUrl,
  type BusinessEvent,
  type EventQueueMessage,
  type EventsEnv,
} from "../src/events";
import type { TenantContext } from "../src/tenant";

function loadDatabaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const devVarsPath = path.resolve(__dirname, "../.dev.vars");
  if (fs.existsSync(devVarsPath)) {
    const content = fs.readFileSync(devVarsPath, "utf8");
    const match = content.match(/^DATABASE_URL=["']?([^"'\r\n]+)["']?/m);
    if (match?.[1]) return match[1];
  }
  throw new Error("DATABASE_URL is required for Step 15 integration tests.");
}

function createMockUserStateNamespace() {
  const instances = new Map<
    string,
    {
      thresholds: Map<string, { month: string; total: number; threshold: number; eventId: string; sentAt: string }>;
      deliveredIds: Set<string>;
      subscriptions: Map<string, { id: string; eventTypes: string[]; webhookUrl?: string; createdAt: number }>;
    }
  >();

  function getOrCreate(name: string) {
    let state = instances.get(name);
    if (!state) {
      state = {
        thresholds: new Map(),
        deliveredIds: new Set(),
        subscriptions: new Map(),
      };
      instances.set(name, state);
    }
    return state;
  }

  return {
    idFromName(name: string) {
      return { toString: () => name } as unknown as DurableObjectId;
    },
    get(id: DurableObjectId) {
      const name = id.toString();
      const state = getOrCreate(name);
      return {
        async checkRateLimit() {
          return { allowed: true, remaining: 19, limit: 20, retryAfterSeconds: 0 };
        },
        async hasThresholdBeenSent(month: string) {
          return state.thresholds.has(month);
        },
        async markThresholdSent(record: { month: string; total: number; threshold: number; eventId: string; sentAt: string }) {
          state.thresholds.set(record.month, record);
          return { ok: true, record };
        },
        async recordEventDeliveryIfNew(eventId: string) {
          if (state.deliveredIds.has(eventId)) return false;
          state.deliveredIds.add(eventId);
          return true;
        },
        async subscribeEvents(input: { orgId: string; userId: string; eventTypes: string[]; deliveryMode: string; webhookUrl?: string }) {
          const id = `sub_test_${state.subscriptions.size + 1}`;
          const sub = {
            id,
            eventTypes: input.eventTypes,
            webhookUrl: input.webhookUrl,
            createdAt: Date.now(),
          };
          state.subscriptions.set(id, sub);
          return sub;
        },
        async unsubscribeEvents(subscriptionId?: string) {
          if (subscriptionId) {
            const existed = state.subscriptions.delete(subscriptionId);
            return existed ? 1 : 0;
          }
          const count = state.subscriptions.size;
          state.subscriptions.clear();
          return count;
        },
        async getEventSubscriptions() {
          return Array.from(state.subscriptions.values());
        },
      };
    },
  } as unknown as DurableObjectNamespace<any>;
}

function createMockD1ForTenants() {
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

describe("Step 15: MCP Events, Transactional Outbox, SSRF & Deduplication", () => {
  const dbUrl = loadDatabaseUrl();
  const secret = "step-15-test-secret-key-32-chars-minimum!";
  const acmeTenant: TenantContext = {
    userId: "usr_alice",
    orgId: "org_acme",
    orgName: "Acme Corporation",
    role: "admin",
    tier: "shared",
    dbBinding: "DATABASE_URL",
    email: "alice@acme.com",
    userName: "Alice Admin",
  };
  const betaTenant: TenantContext = {
    userId: "usr_charlie",
    orgId: "org_beta",
    orgName: "Beta Industries",
    role: "admin",
    tier: "shared",
    dbBinding: "DATABASE_URL",
    email: "charlie@beta.com",
    userName: "Charlie Beta",
  };

  let createdEventIds: string[] = [];

  beforeAll(() => {
    createdEventIds = [];
  });

  afterAll(async () => {
    if (createdEventIds.length > 0) {
      const { neon } = await import("@neondatabase/serverless");
      const sql = neon(dbUrl);
      await sql`DELETE FROM events WHERE event_id = ANY(${createdEventIds});`;
      await sql`DELETE FROM event_outbox WHERE event_id = ANY(${createdEventIds});`;
    }
  });

  it("rejects non-HTTPS, localhost, and private/metadata IP webhook URLs (SSRF protection)", () => {
    const blocked = [
      "http://example.com/webhook",
      "https://localhost/webhook",
      "https://localhost:8787/webhook",
      "https://127.0.0.1/webhook",
      "https://169.254.169.254/latest/meta-data/",
      "https://10.0.0.5/internal",
      "https://192.168.1.10/hook",
      "https://172.16.0.1/hook",
      "https://[::1]/hook",
    ];
    for (const url of blocked) {
      const res = validateWebhookUrl(url);
      expect(res.ok, `Expected ${url} to be rejected`).toBe(false);
    }

    const valid = validateWebhookUrl("https://hooks.example.com/mcp/events");
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.url).toBe("https://hooks.example.com/mcp/events");
    }
  });

  it("creates order -> outbox -> queue consumer -> listRecentEventsForTenant & enforces cross-tenant isolation", async () => {
    const queuedMessages: EventQueueMessage[] = [];
    const userState = createMockUserStateNamespace();
    const d1 = createMockD1ForTenants();

    const env: EventsEnv & { DB: D1Database; BETTER_AUTH_SECRET: string } = {
      DATABASE_URL: dbUrl,
      DB: d1,
      BETTER_AUTH_SECRET: secret,
      USER_STATE: userState,
      EVENTS_QUEUE: {
        async send(msg: EventQueueMessage) {
          queuedMessages.push(msg);
        },
        async sendBatch(msgs: Array<{ body: EventQueueMessage }>) {
          for (const m of msgs) queuedMessages.push(m.body);
        },
      } as unknown as Queue<EventQueueMessage>,
    };

    const aliceToken = await createAccessToken(
      { userId: acmeTenant.userId, orgId: acmeTenant.orgId, email: acmeTenant.email, name: acmeTenant.userName },
      secret
    );
    const charlieToken = await createAccessToken(
      { userId: betaTenant.userId, orgId: betaTenant.orgId, email: betaTenant.email, name: betaTenant.userName },
      secret
    );

    const createReq = new Request("https://learn-mcp-step-15.pp7149862.workers.dev/mcp", {
      method: "POST",
      headers: {
        Host: "learn-mcp-step-15.pp7149862.workers.dev",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${aliceToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "create_order",
          arguments: {
            customer_id: "CUST-001",
            order_date: "2026-12-05",
            items: [{ product_id: "PROD-SENS-A1", quantity: 1 }],
          },
        },
      }),
    });

    const createRes = await worker.fetch(createReq, env as any, {} as ExecutionContext);
    const createText = await createRes.text();
    expect(createRes.status, createText).toBe(200);
    expect(createText).toContain("order.created");
    expect(queuedMessages.length).toBeGreaterThanOrEqual(1);

    const orderEventMsg = queuedMessages.find((m) => m.event.event_type === "order.created")!;
    expect(orderEventMsg).toBeDefined();
    expect(orderEventMsg.envelope.orgId).toBe("org_acme");
    for (const m of queuedMessages) {
      createdEventIds.push(m.event.event_id);
    }

    // Run Queue consumer
    const acked: string[] = [];
    const batch = {
      queue: "learn-mcp-step-15-events",
      messages: queuedMessages.map((body, idx) => ({
        id: `msg-${idx}`,
        timestamp: new Date(),
        body,
        attempts: 1,
        ack() {
          acked.push(body.event.event_id);
        },
        retry() {},
      })),
    } as unknown as MessageBatch<EventQueueMessage>;

    await handleEventsQueueBatch(batch, env);
    expect(acked).toContain(orderEventMsg.event.event_id);

    // Acme can read the event via listRecentEventsForTenant and events/poll
    const acmeEvents = await listRecentEventsForTenant(env, acmeTenant, 20, "order.created");
    expect(acmeEvents.events.some((e) => e.event_id === orderEventMsg.event.event_id)).toBe(true);

    const pollRes = await worker.fetch(
      new Request("https://learn-mcp-step-15.pp7149862.workers.dev/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${aliceToken}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "events/poll", params: { limit: 10 } }),
      }),
      env as any,
      {} as ExecutionContext
    );
    expect(pollRes.status).toBe(200);
    const pollJson = (await pollRes.json()) as { result: { events: BusinessEvent[] } };
    expect(pollJson.result.events.some((e) => e.event_id === orderEventMsg.event.event_id)).toBe(true);

    // Beta MUST NOT see Acme's event
    const betaEvents = await listRecentEventsForTenant(env, betaTenant, 50);
    expect(betaEvents.events.some((e) => e.event_id === orderEventMsg.event.event_id)).toBe(false);

    const betaPollRes = await worker.fetch(
      new Request("https://learn-mcp-step-15.pp7149862.workers.dev/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${charlieToken}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "events/poll", params: { limit: 20 } }),
      }),
      env as any,
      {} as ExecutionContext
    );
    const betaPollJson = (await betaPollRes.json()) as { result: { events: BusinessEvent[] } };
    expect(betaPollJson.result.events.some((e) => e.event_id === orderEventMsg.event.event_id)).toBe(false);
  });

  it("deduplicates duplicate event_id deliveries in Queue consumer", async () => {
    const userState = createMockUserStateNamespace();
    const d1 = createMockD1ForTenants();
    const env: EventsEnv & { DB: D1Database } = {
      DATABASE_URL: dbUrl,
      DB: d1,
      USER_STATE: userState,
    };

    const dupEventId = `evt_dup_${crypto.randomUUID()}`;
    createdEventIds.push(dupEventId);

    const msg: EventQueueMessage = {
      envelope: {
        orgId: acmeTenant.orgId,
        userId: acmeTenant.userId,
        requestId: dupEventId,
      },
      event: {
        event_id: dupEventId,
        event_type: "order.created",
        org_id: acmeTenant.orgId,
        user_id: acmeTenant.userId,
        created_at: new Date().toISOString(),
        data: {
          order_id: "ORD-DEDUP-1",
          order_total: "100.00",
          customer_name: "Acme Test",
          order_date: "2026-12-05",
        },
      },
    };

    const makeBatch = () =>
      ({
        queue: "learn-mcp-step-15-events",
        messages: [
          {
            id: "dup-1",
            timestamp: new Date(),
            body: msg,
            attempts: 1,
            ack() {},
            retry() {},
          },
        ],
      }) as unknown as MessageBatch<EventQueueMessage>;

    await handleEventsQueueBatch(makeBatch(), env);
    await handleEventsQueueBatch(makeBatch(), env);

    const { neon } = await import("@neondatabase/serverless");
    const sql = neon(dbUrl);
    const rows = (await sql`SELECT event_id FROM events WHERE org_id = ${acmeTenant.orgId} AND event_id = ${dupEventId};`) as Array<{
      event_id: string;
    }>;
    expect(rows.length).toBe(1);
  });

  it("fires sales.threshold_reached only once per month per UserState DO", async () => {
    const userState = createMockUserStateNamespace();
    const id = (userState as any).idFromName("org:org_acme:user:usr_alice");
    const stub = (userState as any).get(id);

    expect(await stub.hasThresholdBeenSent("2026-12")).toBe(false);
    await stub.markThresholdSent({
      month: "2026-12",
      total: "12500.00",
      threshold: "10000.00",
      eventId: "evt_thr_1",
      sentAt: Date.now(),
    });
    expect(await stub.hasThresholdBeenSent("2026-12")).toBe(true);
    expect(await stub.hasThresholdBeenSent("2027-01")).toBe(false);
  });
});
