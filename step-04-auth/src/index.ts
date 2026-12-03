import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { createAccessToken, verifyAccessToken, handleOAuthRoutes } from "./auth";

export { createAccessToken, verifyAccessToken };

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
              type: "text" as const,
              text: `Please review my customer notes${filterDesc} for company '${store.auth.organization.name}' using the list_notes tool and available note://{id} resources. Provide a structured summary highlighting:\n1. Executive Overview & Themes\n2. Key Customer Requests & Pricing Discussions\n3. Immediate Action Items and Deadlines\n4. Risks or Escalations`,
            },
          },
          {
            role: "assistant",
            content: {
              type: "text" as const,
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
              type: "text" as const,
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
          content: [{ type: "text" as const, text: `Failed to list notes: ${message}` }],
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
                type: "text" as const,
                text: `Note with ID "${id}" not found in company ${store.auth.organization.name}.`,
              },
            ],
            isError: true,
          };
        }

        const note = JSON.parse(raw) as Note;
        return {
          content: [{ type: "text" as const, text: JSON.stringify(note, null, 2) }],
        };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Failed to get note "${id}": ${message}` }],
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
              type: "text" as const,
              text: `Customer note "${title}" created successfully with ID "${noteId}" for ${store.auth.organization.name}.`,
            },
            { type: "text" as const, text: JSON.stringify(note, null, 2) },
          ],
        };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Failed to create note: ${message}` }],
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
                type: "text" as const,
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
            { type: "text" as const, text: `Note "${id}" was permanently deleted.` },
            { type: "text" as const, text: JSON.stringify({ success: true, deletedId: id }, null, 2) },
          ],
        };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Failed to delete note "${id}": ${message}` }],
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
              type: "text" as const,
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
              type: "text" as const,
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
          content: [{ type: "text" as const, text: `Database error querying company members: ${message}` }],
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

    const authRes = await handleOAuthRoutes(request, env.DB, secret, origin, corsHeaders, {
      stepLabel: "Step 04 · Better Auth & D1 Multi-Tenancy",
      footerText: "Stockroom Enterprise · Step 04 OAuth 2.1 + PKCE",
    });
    if (authRes) return authRes;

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
