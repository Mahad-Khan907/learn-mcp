import { describe, it, expect } from "vitest";
import worker, { createAccessToken } from "../src/index";
import { DRAFT_TTL_MS, RATE_LIMIT_MAX_WRITES, UserState } from "../src/user-state";
import { tenantObjectName } from "../src/tenant";

/**
 * In-memory DurableObjectState mock that serializes storage operations via a promise mutex,
 * matching Cloudflare Durable Objects' single-threaded / input-gate concurrency semantics.
 */
function createMockDurableObjectState() {
  const store = new Map<string, unknown>();
  let alarmAt: number | null = null;
  let mutex = Promise.resolve();

  const withLock = <T>(fn: () => T | Promise<T>): Promise<T> => {
    const next = mutex.then(fn, fn);
    mutex = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  };

  return {
    _store: store,
    getAlarmAt: () => alarmAt,
    storage: {
      get: <T = unknown>(key: string) => withLock(() => store.get(key) as T | undefined),
      put: (key: string, val: unknown) =>
        withLock(() => {
          store.set(key, structuredClone(val));
        }),
      delete: (key: string) =>
        withLock(() => {
          return store.delete(key);
        }),
      setAlarm: (ts: number) =>
        withLock(() => {
          alarmAt = ts;
        }),
      deleteAlarm: () =>
        withLock(() => {
          alarmAt = null;
        }),
    },
  };
}

/**
 * Creates a UserState instance backed by mock DurableObjectState.
 * Note: cloudflare:workers is mocked by vitest or resolved via a lightweight shim if needed.
 */
function createMockUserStateNamespace() {
  const instances = new Map<string, UserState>();
  const states = new Map<string, ReturnType<typeof createMockDurableObjectState>>();

  return {
    _instances: instances,
    _states: states,
    idFromName(name: string) {
      return { toString: () => name, name } as unknown as DurableObjectId;
    },
    get(id: DurableObjectId) {
      const name = String(id);
      if (!instances.has(name)) {
        const state = createMockDurableObjectState();
        states.set(name, state);
        // Instantiate UserState with mock ctx & env
        const instance = new (UserState as unknown as new (ctx: any, env: any) => UserState)(state, {});
        instances.set(name, instance);
      }
      return instances.get(name)!;
    },
  };
}

function createMockD1() {
  return {
    prepare(sql: string) {
      let params: any[] = [];
      const stmt = {
        bind(...args: any[]) {
          params = args;
          return stmt;
        },
        async first<T = any>(): Promise<T | null> {
          if (sql.includes("FROM member m") && sql.includes("WHERE m.userId = ? AND m.organizationId = ?")) {
            const [uid, oid] = params;
            return {
              role: "admin",
              orgName: oid === "org_beta" ? "Beta Industries" : "Acme Corporation",
              userName: uid,
              email: `${uid}@example.com`,
            } as T;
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
  } as unknown as D1Database;
}

describe("Step 11: UserState Durable Object, Draft Orders, Rate Limits & 24h Alarm", () => {
  const SECRET = "test-secret-key-32-chars-minimum!!";

  it("isolates UserState DO instances by org:<orgId>:user:<userId> even for identical userId across companies", async () => {
    const doNs = createMockUserStateNamespace();
    const env = {
      DB: createMockD1(),
      USER_STATE: doNs as unknown as DurableObjectNamespace<UserState>,
      DATABASE_URL: "postgresql://unused-in-do-test",
      BETTER_AUTH_SECRET: SECRET,
    } as any;
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;

    const acmeToken = await createAccessToken(
      { userId: "usr_shared", orgId: "org_acme", email: "shared@acme.com", name: "Shared User" },
      SECRET
    );
    const betaToken = await createAccessToken(
      { userId: "usr_shared", orgId: "org_beta", email: "shared@beta.com", name: "Shared User" },
      SECRET
    );

    expect(tenantObjectName({ orgId: "org_acme", userId: "usr_shared" })).toBe("org:org_acme:user:usr_shared");
    expect(tenantObjectName({ orgId: "org_beta", userId: "usr_shared" })).toBe("org:org_beta:user:usr_shared");

    // User in org_acme adds to their draft
    const addAcme = await worker.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          Host: "localhost",
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${acmeToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "add_to_draft", arguments: { customer_id: "cust_01", product_id: "prod_01", quantity: 3 } },
        }),
      }),
      env,
      ctx
    );
    expect(addAcme.status).toBe(200);
    const acmeJson: any = await addAcme.json();
    const acmeData = JSON.parse(acmeJson.result.content[0].text);
    expect(acmeData.object_name).toBe("org:org_acme:user:usr_shared");
    expect(acmeData.draft.items).toEqual([{ product_id: "prod_01", quantity: 3 }]);

    // Same userId in org_beta views their draft -> must be empty!
    const viewBeta = await worker.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          Host: "localhost",
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${betaToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "view_draft", arguments: {} },
        }),
      }),
      env,
      ctx
    );
    expect(viewBeta.status).toBe(200);
    const betaJson: any = await viewBeta.json();
    const betaData = JSON.parse(betaJson.result.content[0].text);
    expect(betaData.object_name).toBe("org:org_beta:user:usr_shared");
    expect(betaData.draft).toBeNull();
  });

  it("enforces exact per-user rate limit (20 writes/min) under 25 truly simultaneous calls", async () => {
    const doNs = createMockUserStateNamespace();
    const env = {
      DB: createMockD1(),
      USER_STATE: doNs as unknown as DurableObjectNamespace<UserState>,
      DATABASE_URL: "postgresql://unused-in-do-test",
      BETTER_AUTH_SECRET: SECRET,
    } as any;
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;

    const token = await createAccessToken(
      { userId: "usr_burst", orgId: "org_acme", email: "burst@acme.com", name: "Burst User" },
      SECRET
    );

    const calls = Array.from({ length: 25 }, (_, i) =>
      worker
        .fetch(
          new Request("http://localhost/mcp", {
            method: "POST",
            headers: {
              Host: "localhost",
              "Content-Type": "application/json",
              Accept: "application/json",
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: i + 1,
              method: "tools/call",
              params: { name: "add_to_draft", arguments: { product_id: "prod_01", quantity: 1 } },
            }),
          }),
          env,
          ctx
        )
        .then((r) => r.json() as Promise<any>)
    );

    const results = await Promise.all(calls);
    const succeeded = results.filter((r) => !r.result?.isError);
    const rateLimited = results.filter(
      (r) => r.result?.isError && String(r.result?.content?.[0]?.text || "").includes("Rate limit exceeded")
    );

    expect(succeeded.length).toBe(RATE_LIMIT_MAX_WRITES);
    expect(rateLimited.length).toBe(25 - RATE_LIMIT_MAX_WRITES);
  });

  it("schedules a 24-hour alarm on draft updates and clears stale drafts in alarm()", async () => {
    const doNs = createMockUserStateNamespace();
    const stub = doNs.get(doNs.idFromName("org:org_acme:user:usr_alarm"));
    const state = doNs._states.get("org:org_acme:user:usr_alarm")!;

    const oldTs = Date.now() - DRAFT_TTL_MS - 1000;
    await stub.addToDraft({ customer_id: "cust_01", product_id: "prod_01", quantity: 2, now: oldTs });

    expect(state.getAlarmAt()).toBe(oldTs + DRAFT_TTL_MS);
    expect(await stub.viewDraft()).not.toBeNull();

    // Trigger alarm after 24h elapsed -> draft must be deleted
    await stub.alarm();
    expect(await stub.viewDraft()).toBeNull();
  });
});
