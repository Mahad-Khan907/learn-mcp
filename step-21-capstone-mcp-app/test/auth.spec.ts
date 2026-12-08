import { describe, it, expect } from "vitest";
import worker from "../src/index";

function createAuthMockD1() {
  const users: Record<string, any> = {};
  const accounts: Record<string, any> = {};
  const organizations: Record<string, any> = {};
  const members: Record<string, any> = {};
  const sessions: Record<string, any> = {};
  const oauthClients: Record<string, any> = {};
  const verifications: Record<string, any> = {};

  return {
    _state: { users, accounts, organizations, members, sessions, oauthClients, verifications },
    prepare(sql: string) {
      let params: any[] = [];
      const stmt = {
        bind(...args: any[]) {
          params = args;
          return stmt;
        },
        async first<T = any>(): Promise<T | null> {
          if (sql.toLowerCase().includes("from user where lower(email)")) {
            const email = String(params[0] || "").toLowerCase();
            return (Object.values(users).find((u) => u.email.toLowerCase() === email) as T) || null;
          }
          if (sql.includes("FROM account WHERE userId = ? AND providerId = 'credential'")) {
            const uid = params[0];
            return (
              (Object.values(accounts).find((a) => a.userId === uid && a.providerId === "credential") as T) ||
              null
            );
          }
          if (sql.includes("FROM session s") && sql.includes("JOIN user u")) {
            const token = params[0];
            const s = Object.values(sessions).find((sess) => sess.token === token);
            if (!s) return null;
            const u = users[s.userId];
            if (!u) return null;
            return {
              sessionId: s.id,
              userId: u.id,
              expiresAt: s.expiresAt,
              activeOrganizationId: s.activeOrganizationId,
              email: u.email,
              name: u.name,
            } as T;
          }
          if (sql.includes("FROM user WHERE id = ?")) {
            return (users[params[0]] as T) || null;
          }
          if (sql.includes("FROM member WHERE userId = ? AND organizationId = ?")) {
            const [uid, oid] = params;
            const m = Object.values(members).find((mem) => mem.userId === uid && mem.organizationId === oid);
            return (m ? { organizationId: m.organizationId, role: m.role } : null) as T | null;
          }
          if (sql.includes("FROM member WHERE userId = ?")) {
            const uid = params[0];
            const m = Object.values(members).find((mem) => mem.userId === uid);
            return (m ? { organizationId: m.organizationId, role: m.role } : null) as T | null;
          }
          if (sql.includes("FROM member m") && sql.includes("WHERE m.userId = ? AND m.organizationId = ?")) {
            const [uid, oid] = params;
            const m = Object.values(members).find((mem) => mem.userId === uid && mem.organizationId === oid);
            if (!m) return null;
            const o = organizations[oid];
            const u = users[uid];
            if (!o) return null;
            return {
              id: o.id,
              name: o.name,
              orgId: o.id,
              orgName: o.name,
              slug: o.slug,
              role: m.role,
              userName: u?.name,
              email: u?.email,
            } as T;
          }
          if (sql.includes("FROM verification WHERE identifier = ?")) {
            return (verifications[params[0]] as T) || null;
          }
          if (sql.includes("FROM oauthClient WHERE clientId = ?")) {
            return (oauthClients[params[0]] as T) || null;
          }
          return null;
        },
        async all<T = any>(): Promise<{ results: T[] }> {
          if (sql.includes("FROM member m") && sql.includes("WHERE m.userId = ?")) {
            const uid = params[0];
            const rows = Object.values(members)
              .filter((m) => m.userId === uid)
              .map((m) => {
                const o = organizations[m.organizationId];
                return { orgId: o?.id, orgName: o?.name, id: o?.id, name: o?.name, slug: o?.slug, role: m.role };
              })
              .filter((r) => Boolean(r.orgId));
            return { results: rows as T[] };
          }
          return { results: [] };
        },
        async run() {
          if (sql.includes("INSERT OR IGNORE INTO organization") || sql.includes("INSERT INTO organization")) {
            const [id, name, slug, createdAt] = params;
            if (!organizations[id]) {
              organizations[id] = { id, name, slug, createdAt };
            }
          } else if (sql.includes("INSERT OR IGNORE INTO user")) {
            const [id, name, email, emailVerified, , createdAt, updatedAt] = params;
            if (!users[id]) {
              users[id] = { id, name, email, emailVerified, createdAt, updatedAt };
            }
          } else if (sql.includes("INSERT INTO user")) {
            const [id, name, email, createdAt, updatedAt] = params;
            if (!users[id]) {
              users[id] = { id, name, email, emailVerified: 1, createdAt, updatedAt };
            }
          } else if (sql.includes("INSERT OR IGNORE INTO member") || sql.includes("INSERT INTO member")) {
            if (sql.includes("'admin'")) {
              const [id, organizationId, userId, createdAt] = params;
              if (!members[id]) members[id] = { id, organizationId, userId, role: "admin", createdAt };
            } else {
              const [id, organizationId, userId, role, createdAt] = params;
              if (!members[id]) members[id] = { id, organizationId, userId, role, createdAt };
            }
          } else if (sql.includes("INSERT OR IGNORE INTO account")) {
            const [id, accountId, providerId, userId, password, createdAt, updatedAt] = params;
            if (!accounts[id]) {
              accounts[id] = { id, accountId, providerId, userId, password, createdAt, updatedAt };
            }
          } else if (sql.includes("INSERT INTO account")) {
            const [id, accountId, userId, password, createdAt, updatedAt] = params;
            if (!accounts[id]) {
              accounts[id] = { id, accountId, providerId: "credential", userId, password, createdAt, updatedAt };
            }
          } else if (sql.includes("INSERT INTO session")) {
            const [id, expiresAt, token, createdAt, updatedAt, ipAddress, userAgent, userId, activeOrganizationId] =
              params;
            sessions[id] = {
              id,
              expiresAt,
              token,
              createdAt,
              updatedAt,
              ipAddress,
              userAgent,
              userId,
              activeOrganizationId,
            };
          } else if (sql.includes("DELETE FROM session WHERE token = ?")) {
            for (const [id, s] of Object.entries(sessions)) {
              if (s.token === params[0]) delete sessions[id];
            }
          } else if (sql.includes("INSERT OR REPLACE INTO verification") || sql.includes("INSERT INTO verification")) {
            const [id, identifier, value, expiresAt, createdAt, updatedAt] = params;
            verifications[identifier] = { id, identifier, value, expiresAt, createdAt, updatedAt };
          } else if (sql.includes("DELETE FROM verification WHERE identifier = ?")) {
            delete verifications[params[0]];
          } else if (sql.includes("INSERT INTO oauthClient")) {
            const [id, clientId, clientSecret, name, redirectUris, grantTypes, responseTypes, scopes, isPublic, disabled, createdAt, updatedAt] =
              params;
            oauthClients[clientId] = {
              id,
              clientId,
              clientSecret,
              name,
              redirectUris,
              grantTypes,
              responseTypes,
              scopes,
              public: isPublic,
              disabled,
              createdAt,
              updatedAt,
            };
          }
          return { success: true };
        },
      };
      return stmt;
    },
  };
}

function createEnv(db: any) {
  const kv = new Map<string, { value: string; metadata?: any }>();
  return {
    DB: db,
    BETTER_AUTH_SECRET: "test-secret-key-32-chars-minimum!!",
    NOTES: {
      async list({ prefix }: { prefix: string }) {
        return {
          keys: [...kv.entries()]
            .filter(([k]) => k.startsWith(prefix))
            .map(([name, entry]) => ({ name, metadata: entry.metadata })),
        };
      },
      async get(key: string) {
        return kv.get(key)?.value ?? null;
      },
      async put(key: string, value: string, opts?: { metadata?: any }) {
        kv.set(key, { value, metadata: opts?.metadata });
      },
      async delete(key: string) {
        kv.delete(key);
      },
    },
  } as any;
}

async function sha256B64Url(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

describe("D1-backed Sign Up, Sign In, Session Caching & OAuth Flow", () => {
  it("supports full Sign Up -> personal org -> cached session -> OAuth Authorize -> Token -> Sign Out", async () => {
    const db = createAuthMockD1();
    const env = createEnv(db);
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;

    const verifier = "test_pkce_verifier_1234567890_abcdefghijklmno";
    const challenge = await sha256B64Url(verifier);
    const authParams = new URLSearchParams({
      client_id: "claude-desktop",
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      response_type: "code",
      scope: "read write mcp:all",
      state: "xyz123",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });

    // 1. Unauthenticated GET /oauth/authorize -> Sign In / Create Account screen
    const unauthRes = await worker.fetch(
      new Request(`https://example.workers.dev/oauth/authorize?${authParams}`),
      env,
      ctx
    );
    expect(unauthRes.status).toBe(200);
    const unauthHtml = await unauthRes.text();
    expect(unauthHtml).toContain("Sign In");
    expect(unauthHtml).toContain("Create Account");
    expect(unauthHtml).not.toContain("Demo Accounts");

    // 2. POST /oauth/signup -> creates user, personal organization, member, account, session + cookie
    const signupBody = new URLSearchParams(authParams);
    signupBody.set("name", "Dana Founder");
    signupBody.set("company_name", "Dana Robotics");
    signupBody.set("email", "dana@danarobotics.com");
    signupBody.set("password", "StrongPass!2026");

    const signupRes = await worker.fetch(
      new Request("https://example.workers.dev/oauth/signup", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: signupBody.toString(),
      }),
      env,
      ctx
    );
    expect(signupRes.status).toBe(302);
    const setCookie = signupRes.headers.get("Set-Cookie") || "";
    expect(setCookie).toContain("stockroom_session=");
    const sessionCookie = setCookie.split(";")[0];

    // Verify D1 rows created
    expect(Object.values(db._state.users).some((u) => u.email === "dana@danarobotics.com")).toBe(true);
    expect(Object.values(db._state.organizations).some((o) => o.name === "Dana Robotics")).toBe(true);
    expect(Object.values(db._state.accounts).some((a) => a.providerId === "credential")).toBe(true);
    expect(Object.keys(db._state.sessions).length).toBe(1);

    // 3. Cached session GET /oauth/authorize -> Authorize / Consent screen (skips Sign In)
    const consentRes = await worker.fetch(
      new Request(`https://example.workers.dev/oauth/authorize?${authParams}`, {
        headers: { Cookie: sessionCookie },
      }),
      env,
      ctx
    );
    expect(consentRes.status).toBe(200);
    const consentHtml = await consentRes.text();
    expect(consentHtml).toContain("Dana Founder");
    expect(consentHtml).toContain("Dana Robotics");
    expect(consentHtml).toContain("Switch account / Sign out");
    expect(consentHtml).toContain("Authorize");

    // 4. POST /oauth/authorize (action=authorize) -> 302 with code
    const authzBody = new URLSearchParams(authParams);
    authzBody.set("action", "authorize");
    const authzRes = await worker.fetch(
      new Request("https://example.workers.dev/oauth/authorize", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: sessionCookie,
        },
        body: authzBody.toString(),
      }),
      env,
      ctx
    );
    expect(authzRes.status).toBe(302);
    const redirectLocation = new URL(authzRes.headers.get("Location")!);
    const code = redirectLocation.searchParams.get("code")!;
    expect(code).toBeTruthy();

    // 5. POST /oauth/token -> exchange code with PKCE verifier
    const tokenBody = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      client_id: "claude-desktop",
      code_verifier: verifier,
    });
    const tokenRes = await worker.fetch(
      new Request("https://example.workers.dev/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: tokenBody.toString(),
      }),
      env,
      ctx
    );
    expect(tokenRes.status).toBe(200);
    const tokenJson: any = await tokenRes.json();
    expect(tokenJson.access_token).toBeTruthy();
    expect(tokenJson.token_type).toBe("Bearer");

    // Verify Bearer token works on /mcp
    const mcpRes = await worker.fetch(
      new Request("https://example.workers.dev/mcp", {
        method: "POST",
        headers: {
          Host: "example.workers.dev",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${tokenJson.access_token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
      env,
      ctx
    );
    if (mcpRes.status !== 200) {
      throw new Error(`MCP status ${mcpRes.status}: ${await mcpRes.text()}`);
    }
    expect(mcpRes.status).toBe(200);

    // 6. Sign Out clears session and redirects back to Sign In
    const logoutRes = await worker.fetch(
      new Request(`https://example.workers.dev/oauth/logout?${authParams}`, {
        headers: { Cookie: sessionCookie },
      }),
      env,
      ctx
    );
    expect(logoutRes.status).toBe(302);
    expect(logoutRes.headers.get("Set-Cookie")).toContain("Max-Age=0");
    expect(Object.keys(db._state.sessions).length).toBe(0);

    // 7. Invalid password on POST /oauth/signin returns 401
    const badSignin = new URLSearchParams(authParams);
    badSignin.set("email", "dana@danarobotics.com");
    badSignin.set("password", "WrongPassword");
    const badRes = await worker.fetch(
      new Request("https://example.workers.dev/oauth/signin", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: badSignin.toString(),
      }),
      env,
      ctx
    );
    expect(badRes.status).toBe(401);

    // 8. Valid password on POST /oauth/signin sets new session cookie
    const goodSignin = new URLSearchParams(authParams);
    goodSignin.set("email", "dana@danarobotics.com");
    goodSignin.set("password", "StrongPass!2026");
    const goodRes = await worker.fetch(
      new Request("https://example.workers.dev/oauth/signin", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: goodSignin.toString(),
      }),
      env,
      ctx
    );
    expect(goodRes.status).toBe(302);
    expect(goodRes.headers.get("Set-Cookie")).toContain("stockroom_session=");
  });
});
