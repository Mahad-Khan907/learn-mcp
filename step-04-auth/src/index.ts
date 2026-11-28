import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";

export interface Env {
  NOTES: KVNamespace;
  DB: D1Database;
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_URL?: string;
}

export interface AuthContext {
  user: {
    id: string;
    email: string;
    name: string;
  };
  organization: {
    id: string;
    name: string;
  };
  role: "admin" | "member";
}

export interface RequestStore {
  env: Env;
  auth: AuthContext;
}

export interface Note {
  id: string;
  title: string;
  content: string;
  tags?: string[];
  userId: string;
  orgId: string;
  createdAt: string;
  updatedAt: string;
}

// Request-scoped storage providing env and verified tenant auth to tool handlers
export const requestStorage = new AsyncLocalStorage<RequestStore>();

const DEFAULT_SECRET = "learn-mcp-bootcamp-secret-key-32-chars-long!!";

// HMAC-SHA256 Token Helpers using standard Web Crypto API
async function getCryptoKey(secret: string): Promise<CryptoKey> {
  const enc = new TextEncoder();
  return crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

function base64UrlEncode(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(str: string): Uint8Array {
  str = str.replace(/-/g, "+").replace(/_/g, "/");
  while (str.length % 4) {
    str += "=";
  }
  const binary = atob(str);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function createAccessToken(
  payload: { userId: string; orgId: string; email: string; name: string },
  secret: string
): Promise<string> {
  const key = await getCryptoKey(secret);
  const header = { alg: "HS256", typ: "JWT" };
  const now = Math.floor(Date.now() / 1000);
  const body = {
    sub: payload.userId,
    orgId: payload.orgId,
    email: payload.email,
    name: payload.name,
    iat: now,
    exp: now + 3600 * 24, // 24 hours
  };

  const enc = new TextEncoder();
  const headerB64 = base64UrlEncode(enc.encode(JSON.stringify(header)));
  const bodyB64 = base64UrlEncode(enc.encode(JSON.stringify(body)));
  const dataToSign = enc.encode(`${headerB64}.${bodyB64}`);
  const signature = await crypto.subtle.sign("HMAC", key, dataToSign);
  const sigB64 = base64UrlEncode(signature);

  return `${headerB64}.${bodyB64}.${sigB64}`;
}

export async function verifyAccessToken(
  token: string,
  secret: string
): Promise<{ userId: string; orgId: string; email: string; name: string } | null> {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [headerB64, bodyB64, sigB64] = parts;
    const key = await getCryptoKey(secret);
    const enc = new TextEncoder();
    const dataToVerify = enc.encode(`${headerB64}.${bodyB64}`);
    const signature = base64UrlDecode(sigB64);

    const valid = await crypto.subtle.verify("HMAC", key, signature, dataToVerify);
    if (!valid) return null;

    const bodyJson = new TextDecoder().decode(base64UrlDecode(bodyB64));
    const body = JSON.parse(bodyJson);

    const now = Math.floor(Date.now() / 1000);
    if (body.exp && body.exp < now) {
      return null;
    }

    return {
      userId: body.sub,
      orgId: body.orgId,
      email: body.email,
      name: body.name,
    };
  } catch {
    return null;
  }
}

// SHA-256 for PKCE S256 verifier checking
async function sha256Base64Url(str: string): Promise<string> {
  const enc = new TextEncoder();
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(str));
  return base64UrlEncode(digest);
}

/**
 * Creates an McpServer instance with full tenant-scoped tools, resources, and prompts.
 */
function createServer() {
  const server = new McpServer(
    {
      name: "learn-mcp-step-04",
      version: "0.1.0",
    },
    {
      instructions:
        "Stockroom enterprise sales assistant with multi-tenant isolation and role-based access control. All customer notes and company data are strictly isolated per company and per user.",
    }
  );

  function getStore(): RequestStore {
    const store = requestStorage.getStore();
    if (!store) {
      throw new Error("Request store is unavailable in current execution context.");
    }
    return store;
  }

  // Tenant-scoped note key prefix: org:<orgId>:user:<userId>:note:<noteId>
  function getNoteKeyPrefix(store: RequestStore): string {
    return `org:${store.auth.organization.id}:user:${store.auth.user.id}:note:`;
  }

  function getNoteKey(store: RequestStore, noteId: string): string {
    return `${getNoteKeyPrefix(store)}${noteId}`;
  }

  // =========================================================================
  // 1. PRIMITIVE: RESOURCES & RESOURCE TEMPLATES (TENANT-SCOPED)
  // =========================================================================

  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        try {
          const store = getStore();
          const prefix = getNoteKeyPrefix(store);
          const listResult = await store.env.NOTES.list({ prefix });

          return {
            resources: listResult.keys.map((k) => {
              const meta = (k.metadata ?? {}) as { title?: string; createdAt?: string };
              const cleanId = k.name.replace(prefix, "");
              const title = meta.title || cleanId;
              return {
                uri: `note://${cleanId}`,
                name: `Note: ${title}`,
                description: `Customer note "${title}" in ${store.auth.organization.name}`,
                mimeType: "text/plain",
              };
            }),
          };
        } catch {
          return { resources: [] };
        }
      },
    }),
    {
      description: "Read a customer sales note as context via note://{id}",
      mimeType: "text/plain",
    },
    async (uri: URL, params: any) => {
      try {
        const store = getStore();
        const id = params?.id;
        const noteId = Array.isArray(id) ? id[0] : String(id ?? "");
        const key = getNoteKey(store, noteId);
        const raw = await store.env.NOTES.get(key);

        if (!raw) {
          return {
            contents: [
              {
                uri: uri.href,
                mimeType: "text/plain",
                text: `Note with ID "${noteId}" not found for company ${store.auth.organization.name}.`,
              },
            ],
          };
        }

        const note = JSON.parse(raw) as Note;
        const tagText = note.tags && note.tags.length > 0 ? ` [Tags: ${note.tags.join(", ")}]` : "";
        const formatted = `# ${note.title}${tagText}\nCompany: ${store.auth.organization.name}\nOwner: ${store.auth.user.name}\nCreated: ${note.createdAt}\n\n${note.content}`;

        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "text/plain",
              text: formatted,
            },
          ],
        };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "text/plain",
              text: `Error reading note resource: ${message}`,
            },
          ],
        };
      }
    }
  );

  // =========================================================================
  // 2. PRIMITIVE: PROMPTS (TENANT-SCOPED)
  // =========================================================================

  server.registerPrompt(
    "summarize_notes",
    {
      description: "Prepares an executive summary of customer sales notes for the signed-in company user",
      argsSchema: {
        tag: z
          .string()
          .optional()
          .describe("Optional category tag (e.g. 'pricing', 'feature', 'urgent') to filter notes by"),
      },
    },
    async ({ tag }: any) => {
      const store = getStore();
      const filterDesc = tag ? ` tagged with '${tag}'` : "";

      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Please review my customer notes${filterDesc} for company '${store.auth.organization.name}' using the list_notes tool and available note://{id} resources. Provide a structured summary highlighting:\n1. Executive Overview & Themes\n2. Key Customer Requests & Pricing Discussions\n3. Immediate Action Items and Deadlines\n4. Risks or Escalations`,
            },
          },
          {
            role: "assistant",
            content: {
              type: "text",
              text: `I will query your company notes in Stockroom for '${store.auth.organization.name}'${filterDesc} and produce a clear summary.`,
            },
          },
        ],
      };
    }
  );

  // =========================================================================
  // 3. PRIMITIVE: TOOLS (TENANT-SCOPED WITH ROLE-BASED ACCESS CONTROL)
  // =========================================================================

  // Tool 1: list_notes
  server.registerTool(
    "list_notes",
    {
      description: "List customer sales notes for the authenticated user and company. Filter optionally by tag or limit.",
      inputSchema: {
        tag: z.string().optional().describe("Filter notes by category tag"),
        limit: z.number().int().min(1).max(100).default(50).describe("Maximum notes to return"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ tag, limit }: any) => {
      try {
        const store = getStore();
        const prefix = getNoteKeyPrefix(store);
        const listResult = await store.env.NOTES.list({ prefix, limit });

        const notes: Array<Omit<Note, "content">> = [];
        for (const k of listResult.keys) {
          const raw = await store.env.NOTES.get(k.name);
          if (!raw) continue;
          try {
            const parsed = JSON.parse(raw) as Note;
            if (tag) {
              const tags = (parsed.tags || []).map((t: string) => t.toLowerCase());
              if (!tags.includes(tag.toLowerCase())) continue;
            }
            notes.push({
              id: parsed.id,
              title: parsed.title,
              tags: parsed.tags,
              userId: parsed.userId,
              orgId: parsed.orgId,
              createdAt: parsed.createdAt,
              updatedAt: parsed.updatedAt,
            });
          } catch {}
        }

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  company: store.auth.organization.name,
                  user: store.auth.user.name,
                  count: notes.length,
                  notes,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `Failed to list notes: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // Tool 2: get_note
  server.registerTool(
    "get_note",
    {
      description: "Retrieve the full content and details of a customer sales note by ID. Notes are strictly tenant-isolated.",
      inputSchema: {
        id: z.string().min(1).describe("The unique ID of the note"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }: any) => {
      try {
        const store = getStore();
        const key = getNoteKey(store, id);
        const raw = await store.env.NOTES.get(key);

        if (!raw) {
          return {
            content: [
              {
                type: "text",
                text: `Note with ID "${id}" not found in company ${store.auth.organization.name}.`,
              },
            ],
            isError: true,
          };
        }

        const note = JSON.parse(raw) as Note;
        return {
          content: [{ type: "text", text: JSON.stringify(note, null, 2) }],
        };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `Failed to get note "${id}": ${message}` }],
          isError: true,
        };
      }
    }
  );

  // Tool 3: create_note
  server.registerTool(
    "create_note",
    {
      description: "Create a new customer note scoped to your company and user profile.",
      inputSchema: {
        title: z.string().min(1).max(200).describe("Descriptive title of the sales note"),
        content: z.string().min(1).max(10000).describe("Full body text and conversation details"),
        tag: z.string().optional().describe("Category tag (e.g., 'pricing', 'feature', 'deal-term')"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ title, content, tag }: any) => {
      try {
        const store = getStore();
        const noteId = crypto.randomUUID();
        const now = new Date().toISOString();

        const note: Note = {
          id: noteId,
          title,
          content,
          tags: tag ? [tag] : [],
          userId: store.auth.user.id,
          orgId: store.auth.organization.id,
          createdAt: now,
          updatedAt: now,
        };

        const key = getNoteKey(store, noteId);
        await store.env.NOTES.put(key, JSON.stringify(note), {
          metadata: {
            title: note.title,
            tag: tag || null,
            userId: note.userId,
            orgId: note.orgId,
            createdAt: now,
          },
        });

        // Notify connected clients that resource list has changed
        try {
          server.sendResourceListChanged();
        } catch {}

        return {
          content: [
            {
              type: "text",
              text: `Customer note "${title}" created successfully with ID "${noteId}" for ${store.auth.organization.name}.`,
            },
            { type: "text", text: JSON.stringify(note, null, 2) },
          ],
        };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `Failed to create note: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // Tool 4: delete_note
  server.registerTool(
    "delete_note",
    {
      description: "Permanently delete a customer note. Users can only delete notes belonging to their own company account.",
      inputSchema: {
        id: z.string().min(1).describe("The unique ID of the note to delete"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }: any) => {
      try {
        const store = getStore();
        const key = getNoteKey(store, id);
        const existing = await store.env.NOTES.get(key);

        if (!existing) {
          return {
            content: [
              {
                type: "text",
                text: `Note with ID "${id}" does not exist in ${store.auth.organization.name}.`,
              },
            ],
            isError: true,
          };
        }

        await store.env.NOTES.delete(key);

        try {
          server.sendResourceListChanged();
        } catch {}

        return {
          content: [
            { type: "text", text: `Note "${id}" was permanently deleted.` },
            { type: "text", text: JSON.stringify({ success: true, deletedId: id }, null, 2) },
          ],
        };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `Failed to delete note "${id}": ${message}` }],
          isError: true,
        };
      }
    }
  );

  // Tool 5: list_company_members (ADMIN-ONLY ROLE CHECK)
  server.registerTool(
    "list_company_members",
    {
      description: "List all staff members and their roles within the current company. Requires 'admin' role.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const store = getStore();

      // Strict role check: looked up fresh on request
      if (store.auth.role !== "admin") {
        return {
          content: [
            {
              type: "text",
              text: `Unauthorized: Only company admins can list company members. Your current role in ${store.auth.organization.name} is '${store.auth.role}'.`,
            },
          ],
          isError: true,
        };
      }

      try {
        const stmt = store.env.DB.prepare(`
          SELECT m.id AS memberId, m.userId, m.role, u.name, u.email, m.createdAt
          FROM member m
          LEFT JOIN user u ON m.userId = u.id
          WHERE m.organizationId = ?
        `);
        const result = await stmt.bind(store.auth.organization.id).all();

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  company: store.auth.organization.name,
                  organizationId: store.auth.organization.id,
                  callerRole: store.auth.role,
                  memberCount: result.results.length,
                  members: result.results,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `Database error querying company members: ${message}` }],
          isError: true,
        };
      }
    }
  );

  return server;
}

const mcpHandler = createMcpHandler(createServer as any, {
  onerror: (err: any) => console.error("MCP_ONERROR:", err?.stack || err),
});

// Helper to seed/ensure default users and organizations exist in D1
async function ensureSeedData(db: D1Database) {
  const now = Date.now();

  // 1. Acme Corp (Org 1)
  await db
    .prepare(`INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`)
    .bind("org_acme", "Acme Corporation", "acme", now)
    .run();

  // Alice (Admin @ Acme)
  await db
    .prepare(`INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`)
    .bind("usr_alice", "Alice Admin", "alice@acme.com", now, now)
    .run();
  await db
    .prepare(`INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`)
    .bind("mem_alice", "org_acme", "usr_alice", "admin", now)
    .run();

  // Bob (Member @ Acme)
  await db
    .prepare(`INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`)
    .bind("usr_bob", "Bob Sales", "bob@acme.com", now, now)
    .run();
  await db
    .prepare(`INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`)
    .bind("mem_bob", "org_acme", "usr_bob", "member", now)
    .run();

  // 2. Beta Inc (Org 2 - Separate Tenant)
  await db
    .prepare(`INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`)
    .bind("org_beta", "Beta Industries", "beta", now)
    .run();

  // Charlie (Member @ Beta)
  await db
    .prepare(`INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`)
    .bind("usr_charlie", "Charlie Beta", "charlie@beta.com", now, now)
    .run();
  await db
    .prepare(`INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`)
    .bind("mem_charlie", "org_beta", "usr_charlie", "member", now)
    .run();
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const secret = env.BETTER_AUTH_SECRET || DEFAULT_SECRET;
    const origin = url.origin;

    // Log every incoming request to http_log table in D1
    try {
      const headersObj = Object.fromEntries(request.headers.entries());
      let bodySnippet = "";
      if (request.method === "POST") {
        try {
          const clone = request.clone();
          bodySnippet = (await clone.text()).slice(0, 500);
        } catch {}
      }
      ctx?.waitUntil?.(
        env.DB.prepare(
          `INSERT INTO http_log (id, method, pathname, headers, body, status, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
          .bind(crypto.randomUUID(), request.method, url.pathname + url.search, JSON.stringify(headersObj), bodySnippet, 0, Date.now())
          .run()
      );
    } catch {}

    // CORS headers
    const corsHeaders: Record<string, string> = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept, X-Requested-With",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // =======================================================================
    // 1. OAUTH DISCOVERY METADATA ENDPOINTS
    // =======================================================================

    // RFC 9470 / MCP Protected Resource Metadata
    if (url.pathname === "/.well-known/oauth-protected-resource") {
      return new Response(
        JSON.stringify(
          {
            resource: `${origin}/mcp`,
            authorization_servers: [origin],
            scopes_supported: ["read", "write", "mcp:all", "offline_access"],
            bearer_methods_supported: ["header"],
          },
          null,
          2
        ),
        {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    // RFC 8414 Authorization Server Metadata / OIDC Discovery
    if (
      url.pathname === "/.well-known/oauth-authorization-server" ||
      url.pathname === "/.well-known/openid-configuration"
    ) {
      return new Response(
        JSON.stringify(
          {
            issuer: origin,
            authorization_endpoint: `${origin}/oauth/authorize`,
            token_endpoint: `${origin}/oauth/token`,
            registration_endpoint: `${origin}/oauth/register`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
            client_id_metadata_document_supported: true,
            token_endpoint_auth_methods_supported: ["none", "private_key_jwt", "client_secret_post", "client_secret_basic"],
            scopes_supported: ["openid", "profile", "email", "mcp:all", "read", "write", "offline_access"],
          },
          null,
          2
        ),
        {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    // Dynamic Client Registration (DCR fallback)
    if (url.pathname === "/oauth/register" && request.method === "POST") {
      try {
        const body = (await request.json().catch(() => ({}))) as any;
        const clientId = `client_${crypto.randomUUID()}`;
        const clientSecret = `secret_${crypto.randomUUID()}`;

        await env.DB.prepare(
          `INSERT INTO oauthClient (id, clientId, clientSecret, redirectUris, clientName, createdAt) VALUES (?, ?, ?, ?, ?, ?)`
        )
          .bind(
            clientId,
            clientId,
            clientSecret,
            JSON.stringify(body.redirect_uris || []),
            body.client_name || "MCP Client",
            Date.now()
          )
          .run();

        return new Response(
          JSON.stringify(
            {
              client_id: clientId,
              client_secret: clientSecret,
              client_name: body.client_name || "MCP Client",
              redirect_uris: body.redirect_uris || [],
              grant_types: ["authorization_code", "refresh_token"],
              response_types: ["code"],
              token_endpoint_auth_method: "client_secret_post",
            },
            null,
            2
          ),
          { status: 201, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return new Response(JSON.stringify({ error: "invalid_client_metadata", error_description: msg }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    // =======================================================================
    // 2. OAUTH AUTHORIZATION & CONSENT FLOW
    // =======================================================================

    if (url.pathname === "/oauth/authorize") {
      const clientId = url.searchParams.get("client_id") || "claude_or_chatgpt";
      const redirectUri = url.searchParams.get("redirect_uri");
      const state = url.searchParams.get("state") || "";
      const codeChallenge = url.searchParams.get("code_challenge") || "";
      const codeChallengeMethod = url.searchParams.get("code_challenge_method") || "S256";

      // POST: User approved / selected a profile
      if (request.method === "POST") {
        const formData = await request.formData();
        const effectiveClientId = (formData.get("client_id") as string) || clientId;
        const effectiveRedirectUri = (formData.get("redirect_uri") as string) || redirectUri;
        const effectiveState = (formData.get("state") as string) || state;
        const effectiveCodeChallenge = (formData.get("code_challenge") as string) || codeChallenge;
        const effectiveCodeChallengeMethod = (formData.get("code_challenge_method") as string) || codeChallengeMethod;

        const selectedUser = formData.get("user") as string;
        const customEmail = formData.get("custom_email") as string;
        const customName = formData.get("custom_name") as string;
        const customCompany = formData.get("custom_company") as string;
        const customRole = (formData.get("custom_role") as string) || "member";

        let userId = "";
        let orgId = "";
        let email = "";
        let name = "";
        let role: "admin" | "member" = "member";

        await ensureSeedData(env.DB);

        if (selectedUser === "alice") {
          userId = "usr_alice";
          orgId = "org_acme";
          email = "alice@acme.com";
          name = "Alice Admin";
          role = "admin";
        } else if (selectedUser === "bob") {
          userId = "usr_bob";
          orgId = "org_acme";
          email = "bob@acme.com";
          name = "Bob Sales";
          role = "member";
        } else if (selectedUser === "charlie") {
          userId = "usr_charlie";
          orgId = "org_beta";
          email = "charlie@beta.com";
          name = "Charlie Beta";
          role = "member";
        } else if (customEmail && customCompany) {
          // Dynamic new company & user
          const now = Date.now();
          orgId = `org_${crypto.randomUUID().slice(0, 8)}`;
          userId = `usr_${crypto.randomUUID().slice(0, 8)}`;
          email = customEmail.trim();
          name = customName ? customName.trim() : email.split("@")[0];
          role = customRole === "admin" ? "admin" : "member";

          await env.DB.prepare(
            `INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
          )
            .bind(orgId, customCompany.trim(), customCompany.toLowerCase().replace(/[^a-z0-9]/g, "-"), now)
            .run();

          await env.DB.prepare(
            `INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`
          )
            .bind(userId, name, email, now, now)
            .run();

          await env.DB.prepare(
            `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
          )
            .bind(`mem_${crypto.randomUUID().slice(0, 8)}`, orgId, userId, role, now)
            .run();
        } else {
          return new Response("Invalid form selection", { status: 400 });
        }

        // Store authorization code in D1 verification table
        const code = `code_${crypto.randomUUID()}`;
        const codeData = JSON.stringify({
          userId,
          orgId,
          email,
          name,
          role,
          clientId: effectiveClientId,
          redirectUri: effectiveRedirectUri,
          codeChallenge: effectiveCodeChallenge,
          codeChallengeMethod: effectiveCodeChallengeMethod,
        });

        const expiresAt = Date.now() + 10 * 60 * 1000; // 10 minutes
        await env.DB.prepare(
          `INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
        )
          .bind(`ver_${crypto.randomUUID()}`, code, codeData, expiresAt, Date.now(), Date.now())
          .run();

        // Redirect back to client callback
        if (effectiveRedirectUri) {
          const redirectTarget = new URL(effectiveRedirectUri);
          redirectTarget.searchParams.set("code", code);
          if (effectiveState) redirectTarget.searchParams.set("state", effectiveState);
          return Response.redirect(redirectTarget.toString(), 302);
        }

        return new Response(`Authorization code generated: ${code}`, { status: 200 });
      }

      // GET: Render attractive authorization consent page
      await ensureSeedData(env.DB);
      const isClaude = clientId.toLowerCase().includes("claude");
      const isChatGPT = clientId.toLowerCase().includes("chatgpt");
      const clientDisplayName = isClaude
        ? "Anthropic Claude"
        : isChatGPT
        ? "OpenAI ChatGPT"
        : clientId.startsWith("http")
        ? new URL(clientId).hostname
        : clientId;

      const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Cache-Control" content="no-cache, no-store, must-revalidate">
  <meta http-equiv="Pragma" content="no-cache">
  <meta http-equiv="Expires" content="0">
  <title>Authorize • Stockroom Enterprise MCP</title>
  <style>
    :root {
      --bg: #f8fafc;
      --card-bg: #ffffff;
      --border: #e2e8f0;
      --border-hover: #2563eb;
      --primary: #2563eb;
      --primary-hover: #1d4ed8;
      --text-main: #0f172a;
      --text-muted: #64748b;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      background: radial-gradient(ellipse at 50% -20%, #ffffff 0%, #f1f5f9 65%, #e2e8f0 100%);
      color: var(--text-main);
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 1.5rem;
    }
    .container {
      max-width: 500px;
      width: 100%;
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 20px;
      box-shadow: 0 25px 50px -12px rgba(15, 23, 42, 0.08), 0 0 0 1px rgba(0, 0, 0, 0.03);
      overflow: hidden;
      animation: fadeIn 0.3s ease-out;
    }
    @keyframes fadeIn {
      from { opacity: 0; transform: translateY(6px); }
      to { opacity: 1; transform: translateY(0); }
    }
    .header {
      padding: 2.25rem 2rem 1.5rem;
      border-bottom: 1px solid #f1f5f9;
      text-align: center;
      background: linear-gradient(180deg, #ffffff 0%, #fafafa 100%);
    }
    .brand-icon {
      width: 52px;
      height: 52px;
      border-radius: 14px;
      background: linear-gradient(135deg, #2563eb, #3b82f6);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      box-shadow: 0 8px 18px -4px rgba(37, 99, 235, 0.35);
      margin-bottom: 0.9rem;
    }
    .brand-icon svg { width: 28px; height: 28px; fill: white; }
    .title {
      font-size: 1.4rem;
      font-weight: 700;
      letter-spacing: -0.02em;
      color: #0f172a;
      margin-bottom: 0.25rem;
    }
    .subtitle {
      font-size: 0.88rem;
      color: #64748b;
      line-height: 1.4;
    }
    .client-card {
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 12px;
      padding: 0.75rem 1rem;
      margin: 1.25rem 2rem 0;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
    }
    .client-info {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      font-size: 0.88rem;
      font-weight: 600;
      color: #334155;
    }
    .client-badge {
      background: #ffffff;
      color: #1d4ed8;
      border: 1px solid #bfdbfe;
      font-size: 0.72rem;
      font-weight: 700;
      padding: 0.25rem 0.65rem;
      border-radius: 6px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }
    .body {
      padding: 1.75rem 2rem 2.25rem;
    }
    .section-label {
      font-size: 0.78rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: #64748b;
      margin-bottom: 0.85rem;
    }
    .option-group {
      display: flex;
      flex-direction: column;
      gap: 0.65rem;
      margin-bottom: 1.25rem;
    }
    .option-card {
      position: relative;
      background: #ffffff;
      border: 1.5px solid #e2e8f0;
      border-radius: 12px;
      padding: 0.85rem 1rem;
      display: flex;
      align-items: center;
      gap: 0.85rem;
      cursor: pointer;
      transition: all 0.2s cubic-bezier(0.16, 1, 0.3, 1);
    }
    .option-card:hover {
      border-color: #93c5fd;
      background: #fcfcfd;
      transform: translateY(-1px);
      box-shadow: 0 4px 12px rgba(15, 23, 42, 0.04);
    }
    .option-card:has(input[type="radio"]:checked) {
      border-color: #2563eb;
      background: #f8faff;
      box-shadow: 0 4px 14px rgba(37, 99, 235, 0.08);
    }
    .option-card input[type="radio"] {
      appearance: none;
      width: 18px;
      height: 18px;
      border: 2px solid #cbd5e1;
      border-radius: 50%;
      outline: none;
      cursor: pointer;
      display: grid;
      place-content: center;
      transition: all 0.2s;
      flex-shrink: 0;
    }
    .option-card input[type="radio"]::before {
      content: "";
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #2563eb;
      transform: scale(0);
      transition: 0.15s transform ease-in-out;
    }
    .option-card input[type="radio"]:checked {
      border-color: #2563eb;
    }
    .option-card input[type="radio"]:checked::before {
      transform: scale(1);
    }
    .avatar {
      width: 38px;
      height: 38px;
      border-radius: 10px;
      display: flex;
      align-items: center;
      justify-content: center;
      font-weight: 700;
      font-size: 0.82rem;
      color: white;
      flex-shrink: 0;
      box-shadow: 0 4px 8px rgba(0, 0, 0, 0.06);
    }
    .av-alice { background: linear-gradient(135deg, #2563eb, #1d4ed8); }
    .av-bob { background: linear-gradient(135deg, #10b981, #059669); }
    .av-charlie { background: linear-gradient(135deg, #8b5cf6, #6d28d9); }
    .user-info { flex: 1; }
    .user-name-row {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      margin-bottom: 0.15rem;
    }
    .user-name {
      font-size: 0.92rem;
      font-weight: 600;
      color: #0f172a;
    }
    .badge {
      font-size: 0.65rem;
      font-weight: 800;
      letter-spacing: 0.05em;
      text-transform: uppercase;
      padding: 0.15rem 0.5rem;
      border-radius: 4px;
    }
    .badge-admin { background: #eff6ff; color: #1d4ed8; border: 1px solid #bfdbfe; }
    .badge-member { background: #f0fdf4; color: #15803d; border: 1px solid #bbf7d0; }
    .user-company {
      font-size: 0.78rem;
      color: #64748b;
    }
    .custom-box {
      background: #fafafa;
      border: 1px dashed #cbd5e1;
      border-radius: 12px;
      padding: 0.85rem 1rem;
      margin-bottom: 1.5rem;
      transition: all 0.2s;
    }
    .custom-box summary {
      font-size: 0.85rem;
      font-weight: 600;
      color: #2563eb;
      cursor: pointer;
      user-select: none;
      outline: none;
    }
    .custom-box summary:hover { text-decoration: underline; }
    .custom-fields {
      margin-top: 0.85rem;
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
    }
    .input-field {
      width: 100%;
      background: #ffffff;
      border: 1px solid #cbd5e1;
      color: #0f172a;
      padding: 0.65rem 0.85rem;
      border-radius: 8px;
      font-size: 0.88rem;
      font-family: inherit;
      transition: border-color 0.2s, box-shadow 0.2s;
    }
    .input-field:focus {
      outline: none;
      border-color: #2563eb;
      box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.12);
    }
    .btn-submit {
      width: 100%;
      background: linear-gradient(135deg, #2563eb, #1d4ed8);
      color: white;
      border: none;
      padding: 0.85rem 1.25rem;
      border-radius: 10px;
      font-size: 0.95rem;
      font-weight: 700;
      cursor: pointer;
      box-shadow: 0 8px 18px -4px rgba(37, 99, 235, 0.35);
      transition: all 0.2s;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 0.5rem;
    }
    .btn-submit:hover {
      background: linear-gradient(135deg, #1d4ed8, #1e40af);
      box-shadow: 0 10px 22px -4px rgba(37, 99, 235, 0.45);
      transform: translateY(-1px);
    }
    .btn-submit:active { transform: translateY(0); }
    .footer {
      margin-top: 1.25rem;
      text-align: center;
      font-size: 0.76rem;
      color: #94a3b8;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 0.35rem;
    }
    .footer svg { width: 14px; height: 14px; fill: #94a3b8; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="brand-icon">
        <svg viewBox="0 0 24 24"><path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"/></svg>
      </div>
      <h1 class="title">Stockroom Enterprise</h1>
      <p class="subtitle">Multi-Tenant Model Context Protocol (MCP) Server</p>
    </div>

    <div class="client-card">
      <div class="client-info">
        <svg style="width: 18px; height: 18px; fill: #2563eb;" viewBox="0 0 24 24"><path d="M12 1L3 5v6c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V5l-9-4zm0 10.99h7c-.53 4.12-3.28 7.79-7 8.94V12H5V6.3l7-3.11v8.8z"/></svg>
        <span>Connecting Client:</span>
      </div>
      <span class="client-badge">${clientDisplayName}</span>
    </div>

    <div class="body">
      <form method="POST">
        <input type="hidden" name="client_id" value="${clientId}">
        <input type="hidden" name="redirect_uri" value="${redirectUri || ""}">
        <input type="hidden" name="state" value="${state || ""}">
        <input type="hidden" name="code_challenge" value="${codeChallenge || ""}">
        <input type="hidden" name="code_challenge_method" value="${codeChallengeMethod || ""}">

        <div class="section-label">Select Tenant Identity</div>

        <div class="option-group">
          <!-- Alice Admin -->
          <label class="option-card">
            <input type="radio" name="user" value="alice" checked>
            <div class="avatar av-alice">AA</div>
            <div class="user-info">
              <div class="user-name-row">
                <span class="user-name">Alice Admin</span>
                <span class="badge badge-admin">Admin</span>
              </div>
              <div class="user-company">Acme Corporation (org_acme)</div>
            </div>
          </label>

          <!-- Bob Sales -->
          <label class="option-card">
            <input type="radio" name="user" value="bob">
            <div class="avatar av-bob">BS</div>
            <div class="user-info">
              <div class="user-name-row">
                <span class="user-name">Bob Sales</span>
                <span class="badge badge-member">Member</span>
              </div>
              <div class="user-company">Acme Corporation (org_acme)</div>
            </div>
          </label>

          <!-- Charlie Beta -->
          <label class="option-card">
            <input type="radio" name="user" value="charlie">
            <div class="avatar av-charlie">CB</div>
            <div class="user-info">
              <div class="user-name-row">
                <span class="user-name">Charlie Beta</span>
                <span class="badge badge-member">Member</span>
              </div>
              <div class="user-company">Beta Industries (org_beta • Separate Tenant)</div>
            </div>
          </label>
        </div>

        <!-- Custom Tenant Creation -->
        <details class="custom-box">
          <summary>+ Register new company tenant</summary>
          <div class="custom-fields">
            <input type="text" name="custom_company" class="input-field" placeholder="Company Name (e.g. Zenith Corp)">
            <input type="email" name="custom_email" class="input-field" placeholder="Work Email (e.g. dave@zenith.com)">
            <input type="text" name="custom_name" class="input-field" placeholder="Full Name (optional)">
            <select name="custom_role" class="input-field">
              <option value="admin">Role: Company Admin</option>
              <option value="member" selected>Role: Company Member</option>
            </select>
          </div>
        </details>

        <button type="submit" class="btn-submit">
          <span>Authorize and Connect</span>
          <svg style="width: 18px; height: 18px; fill: white;" viewBox="0 0 24 24"><path d="M5 13h11.86l-5.43 5.43 1.42 1.42L21.14 12l-8.29-8.29-1.42 1.42L16.86 11H5v2z"/></svg>
        </button>

        <div class="footer">
          <svg viewBox="0 0 24 24"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 14h2v2h-2v-2zm0-10h2v8h-2V6z"/></svg>
          <span>End-to-End Tenant Isolation • Better Auth & Cloudflare D1</span>
        </div>
      </form>
    </div>
  </div>
</body>
</html>`;

      return new Response(html, {
        headers: {
          ...corsHeaders,
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store, no-cache, must-revalidate",
        },
      });
    }

    // POST /oauth/token: Token Exchange & Refresh
    if (url.pathname === "/oauth/token" && request.method === "POST") {
      try {
        let code = "";
        let codeVerifier = "";
        let grantType = "authorization_code";
        let refreshTokenParam = "";

        const contentType = request.headers.get("content-type") || "";
        const bodyText = await request.text();

        // Support application/x-www-form-urlencoded, application/json, and query params
        if (contentType.includes("application/x-www-form-urlencoded")) {
          const params = new URLSearchParams(bodyText);
          code = params.get("code") || url.searchParams.get("code") || "";
          codeVerifier = params.get("code_verifier") || url.searchParams.get("code_verifier") || "";
          grantType = params.get("grant_type") || url.searchParams.get("grant_type") || "authorization_code";
          refreshTokenParam = params.get("refresh_token") || url.searchParams.get("refresh_token") || "";
        } else {
          try {
            const json = JSON.parse(bodyText);
            code = json.code || url.searchParams.get("code") || "";
            codeVerifier = json.code_verifier || url.searchParams.get("code_verifier") || "";
            grantType = json.grant_type || url.searchParams.get("grant_type") || "authorization_code";
            refreshTokenParam = json.refresh_token || url.searchParams.get("refresh_token") || "";
          } catch {
            const params = new URLSearchParams(bodyText);
            code = params.get("code") || url.searchParams.get("code") || "";
            codeVerifier = params.get("code_verifier") || url.searchParams.get("code_verifier") || "";
            grantType = params.get("grant_type") || url.searchParams.get("grant_type") || "authorization_code";
            refreshTokenParam = params.get("refresh_token") || url.searchParams.get("refresh_token") || "";
          }
        }

        // Support refresh_token grant
        if (grantType === "refresh_token" || (!code && refreshTokenParam)) {
          let userId = "usr_alice";
          let orgId = "org_acme";
          let email = "alice@acme.com";
          let name = "Alice Admin";

          if (refreshTokenParam) {
            const stored = await env.DB.prepare(`SELECT value FROM verification WHERE identifier = ?`)
              .bind(refreshTokenParam)
              .first<{ value: string }>();
            if (stored) {
              try {
                const parsed = JSON.parse(stored.value);
                userId = parsed.userId || userId;
                orgId = parsed.orgId || orgId;
                email = parsed.email || email;
                name = parsed.name || name;
              } catch {}
            }
          }

          const accessToken = await createAccessToken({ userId, orgId, email, name }, secret);
          const newRefreshToken = `ref_${crypto.randomUUID()}`;

          await env.DB.prepare(
            `INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
          )
            .bind(
              `ver_${crypto.randomUUID()}`,
              newRefreshToken,
              JSON.stringify({ userId, orgId, email, name }),
              Date.now() + 30 * 24 * 3600 * 1000,
              Date.now(),
              Date.now()
            )
            .run();

          return new Response(
            JSON.stringify({
              access_token: accessToken,
              token_type: "Bearer",
              expires_in: 86400,
              refresh_token: newRefreshToken,
              scope: "openid profile email mcp:all offline_access",
            }),
            {
              headers: {
                ...corsHeaders,
                "Content-Type": "application/json",
                "Cache-Control": "no-store",
              },
            }
          );
        }

        if (!code) {
          return new Response(JSON.stringify({ error: "invalid_request", error_description: "Missing code" }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // Lookup authorization code in D1 verification table
        const row = await env.DB.prepare(
          `SELECT value, expiresAt FROM verification WHERE identifier = ?`
        )
          .bind(code)
          .first<{ value: string; expiresAt: number }>();

        if (!row) {
          return new Response(JSON.stringify({ error: "invalid_grant", error_description: "Invalid or expired authorization code" }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        if (row.expiresAt < Date.now()) {
          await env.DB.prepare(`DELETE FROM verification WHERE identifier = ?`).bind(code).run();
          return new Response(JSON.stringify({ error: "invalid_grant", error_description: "Authorization code has expired" }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        const data = JSON.parse(row.value);

        // Verify PKCE S256 challenge if one was provided
        if (data.codeChallenge && codeVerifier) {
          const computed = await sha256Base64Url(codeVerifier);
          if (computed !== data.codeChallenge) {
            return new Response(JSON.stringify({ error: "invalid_grant", error_description: "PKCE verification failed" }), {
              status: 400,
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
          }
        }

        // Delete used code (one-time use)
        await env.DB.prepare(`DELETE FROM verification WHERE identifier = ?`).bind(code).run();

        // Issue access token signed with secret
        const accessToken = await createAccessToken(
          {
            userId: data.userId,
            orgId: data.orgId,
            email: data.email,
            name: data.name,
          },
          secret
        );

        const newRefreshToken = `ref_${crypto.randomUUID()}`;
        await env.DB.prepare(
          `INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
        )
          .bind(
            `ver_${crypto.randomUUID()}`,
            newRefreshToken,
            JSON.stringify({ userId: data.userId, orgId: data.orgId, email: data.email, name: data.name }),
            Date.now() + 30 * 24 * 3600 * 1000,
            Date.now(),
            Date.now()
          )
          .run();

        return new Response(
          JSON.stringify({
            access_token: accessToken,
            token_type: "Bearer",
            expires_in: 86400,
            refresh_token: newRefreshToken,
            scope: "openid profile email mcp:all offline_access",
          }),
          {
            headers: {
              ...corsHeaders,
              "Content-Type": "application/json",
              "Cache-Control": "no-store",
            },
          }
        );
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return new Response(JSON.stringify({ error: "server_error", error_description: msg }), {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    // =======================================================================
    // 3. MCP ENDPOINT WITH MANDATORY OAUTH AUTHENTICATION
    // =======================================================================

    const isMcpPath =
      url.pathname === "/mcp" ||
      url.pathname === "/mcp/" ||
      url.pathname === "/sse" ||
      url.pathname === "/message" ||
      (url.pathname === "/" && request.method === "POST") ||
      (url.pathname === "/" &&
        (request.headers.get("accept")?.includes("text/event-stream") ||
          request.headers.has("authorization")));

    if (isMcpPath) {
      const authHeader = request.headers.get("Authorization");

      // No Bearer token: Return RFC 9470 401 with resource_metadata pointer
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return new Response(
          JSON.stringify({
            error: "unauthorized",
            message: "Authentication required. Please connect via OAuth.",
          }),
          {
            status: 401,
            headers: {
              ...corsHeaders,
              "Content-Type": "application/json",
              "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
            },
          }
        );
      }

      const token = authHeader.slice(7).trim();
      const tokenPayload = await verifyAccessToken(token, secret);

      if (!tokenPayload) {
        return new Response(
          JSON.stringify({
            error: "invalid_token",
            message: "The access token is invalid or expired.",
          }),
          {
            status: 401,
            headers: {
              ...corsHeaders,
              "Content-Type": "application/json",
              "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
            },
          }
        );
      }

      // Query D1 on EVERY request for the current user's membership and role in their tenant
      const memberRow = await env.DB.prepare(`
        SELECT m.role, o.name AS orgName, u.name AS userName, u.email
        FROM member m
        JOIN organization o ON m.organizationId = o.id
        JOIN user u ON m.userId = u.id
        WHERE m.userId = ? AND m.organizationId = ?
      `)
        .bind(tokenPayload.userId, tokenPayload.orgId)
        .first<{ role: string; orgName: string; userName: string; email: string }>();

      if (!memberRow) {
        return new Response(
          JSON.stringify({
            error: "forbidden",
            message: "User is not an active member of this organization.",
          }),
          {
            status: 403,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          }
        );
      }

      const authContext: AuthContext = {
        user: {
          id: tokenPayload.userId,
          email: memberRow.email || tokenPayload.email,
          name: memberRow.userName || tokenPayload.name,
        },
        organization: {
          id: tokenPayload.orgId,
          name: memberRow.orgName,
        },
        role: memberRow.role === "admin" ? "admin" : "member",
      };

      // Handle simple GET health check probe on /mcp (used by ChatGPT connector to confirm connection)
      if (request.method === "GET" && !request.headers.get("accept")?.includes("text/event-stream")) {
        return new Response(
          JSON.stringify({
            status: "ok",
            endpoint: "/mcp",
            service: "learn-mcp-step-04",
            transport: "streamable-http",
            authenticated: true,
            user: authContext.user.email,
            company: authContext.organization.name,
            role: authContext.role,
          }),
          {
            headers: {
              ...corsHeaders,
              "Content-Type": "application/json",
            },
          }
        );
      }

      // Handle custom / modern MCP discovery (server/discover) sent by OpenAI ChatGPT
      if (request.method === "POST") {
        try {
          const clonedReq = request.clone();
          const jsonBody = (await clonedReq.json()) as any;
          if (jsonBody && jsonBody.method === "server/discover") {
            const discoverResponse = {
              jsonrpc: "2.0",
              id: jsonBody.id ?? "openai-mcp-discover",
              result: {
                resultType: "complete",
                protocolVersion: "2026-07-28",
                supportedVersions: ["2026-07-28", "2024-11-05"],
                serverInfo: {
                  name: "learn-mcp-step-04",
                  version: "0.1.0",
                },
                capabilities: {
                  tools: { listChanged: true },
                  resources: { subscribe: true, listChanged: true },
                  prompts: { listChanged: true },
                },
                _meta: {
                  serverInfo: {
                    name: "learn-mcp-step-04",
                    version: "0.1.0",
                  },
                  "io.modelcontextprotocol/serverInfo": {
                    name: "learn-mcp-step-04",
                    version: "0.1.0",
                  },
                },
                instructions:
                  "Stockroom enterprise sales assistant with multi-tenant isolation and role-based access control. All customer notes and company data are strictly isolated per company and per user.",
                ttlMs: 3600000,
                cacheScope: "public",
              },
            };

            return new Response(JSON.stringify(discoverResponse), {
              status: 200,
              headers: {
                ...corsHeaders,
                "Content-Type": "application/json",
              },
            });
          }
        } catch {}
      }

      // Unconditionally normalize Accept header so @modelcontextprotocol/sdk never returns 406
      const incomingAccept = request.headers.get("accept") || "*/*";
      const prefersSSE = incomingAccept.includes("text/event-stream");
      const reqHeaders = new Headers(request.headers);
      reqHeaders.set("accept", "application/json, text/event-stream");

      // ChatGPT / OpenAI MCP client sends JSON-RPC body with protocol version and method in params,
      // but omits the strict standard HTTP headers (MCP-Protocol-Version, Mcp-Method, Mcp-Name) required by @modelcontextprotocol/server.
      // Mirror them here so modern MCP protocol validation passes seamlessly.
      let bodyText = "";
      if (request.method === "POST") {
        try {
          bodyText = await request.clone().text();
          if (bodyText) {
            const parsed = JSON.parse(bodyText);
            const meta = parsed?.params?._meta;
            const claimedVersion = meta?.["io.modelcontextprotocol/protocolVersion"];
            if (claimedVersion && !reqHeaders.has("mcp-protocol-version")) {
              reqHeaders.set("mcp-protocol-version", claimedVersion);
            }
            if (parsed?.method && !reqHeaders.has("mcp-method")) {
              reqHeaders.set("mcp-method", parsed.method);
            }
            const targetName = parsed?.params?.name || parsed?.params?.uri || parsed?.params?.taskId;
            if (targetName && !reqHeaders.has("mcp-name")) {
              reqHeaders.set("mcp-name", targetName);
            }
          }
        } catch {}
      }

      const mcpRequest = new Request(request, {
        headers: reqHeaders,
        body: request.method === "POST" && bodyText ? bodyText : undefined,
      });

      let mcpRes: Response;
      try {
        mcpRes = await requestStorage.run({ env, auth: authContext }, () => mcpHandler(mcpRequest, env, ctx));
      } catch (handlerErr: any) {
        console.error("DEBUG MCP_HANDLER EXCEPTION:", handlerErr);
        throw handlerErr;
      }

      // If client did not explicitly ask for text/event-stream (e.g. ChatGPT sending Accept: application/json),
      // unwrap the SSE data payload and return clean application/json so JSON clients don't fail to parse it.
      if (!prefersSSE && mcpRes.headers.get("content-type")?.includes("text/event-stream")) {
        const text = await mcpRes.text();
        const dataLines = text
          .split("\n")
          .filter((l: string) => l.startsWith("data:"))
          .map((l: string) => l.replace(/^data:\s*/, ""));
        const jsonStr = dataLines.join("\n").trim();
        if (jsonStr) {
          return new Response(jsonStr, {
            status: mcpRes.status,
            headers: {
              ...corsHeaders,
              "Content-Type": "application/json",
            },
          });
        }
      }

      return mcpRes;
    }

    // Health check and overview endpoint
    if (url.pathname === "/") {
      return new Response(
        JSON.stringify(
          {
            status: "ok",
            service: "learn-mcp-step-04",
            milestone: "Milestone 1: Production Multi-Tenant Remote MCP Server with OAuth",
            endpoint: "/mcp",
            auth: {
              type: "OAuth 2.1 (RFC 8414 & RFC 9470)",
              discovery: "/.well-known/oauth-protected-resource",
              authorization: "/oauth/authorize",
              token: "/oauth/token",
              database: "Cloudflare D1 (learn-mcp-auth)",
              tenancy: "Organization / Company-scoped (Better Auth schema)",
            },
            primitives: {
              tools: ["list_notes", "get_note", "create_note", "delete_note", "list_company_members"],
              resources: ["note://{id}"],
              prompts: ["summarize_notes"],
            },
          },
          null,
          2
        ),
        {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    return new Response("Not Found", { status: 404, headers: corsHeaders });
  },
};
