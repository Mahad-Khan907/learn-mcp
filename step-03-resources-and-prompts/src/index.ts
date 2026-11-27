import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";

export interface Env {
  NOTES: KVNamespace;
}

export interface Note {
  id: string;
  title: string;
  content: string;
  tags?: string[];
  createdAt: string;
  updatedAt: string;
}

// Request-scoped AsyncLocalStorage to pass Worker Env into tool/resource handlers statelessly
export const envStorage = new AsyncLocalStorage<Env>();

/**
 * Factory function creating a fresh, isolated McpServer per request.
 * Exposes:
 * 1. Tools: list_notes, get_note, create_note, delete_note
 * 2. Resources: note://{id} ResourceTemplate + resources/list + resources/read
 * 3. Prompts: summarize_notes
 */
function createServer() {
  const server = new McpServer(
    {
      name: "learn-mcp-step-03",
      version: "0.1.0",
    },
    {
      instructions:
        "Stockroom sales assistant with full support for Tools, Resources, and Prompts. Use resources to attach fixed note data (note://{id}), tools to query and manipulate notes, and the summarize_notes prompt to prepare structured summaries.",
    }
  );

  function getKV(): KVNamespace {
    const env = envStorage.getStore();
    if (!env || !env.NOTES) {
      throw new Error("KV namespace 'NOTES' binding is unavailable in current request context.");
    }
    return env.NOTES;
  }

  // =========================================================================
  // 1. PRIMITIVE: RESOURCES & RESOURCE TEMPLATES
  // =========================================================================

  // Resource Template for note://{id}
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        try {
          const kv = getKV();
          const listResult = await kv.list();
          return {
            resources: listResult.keys.map((k) => {
              const meta = (k.metadata ?? {}) as { title?: string; createdAt?: string };
              const title = meta.title || k.name;
              return {
                uri: `note://${k.name}`,
                name: `Note: ${title}`,
                description: `Customer note "${title}" created at ${meta.createdAt || "unknown"}`,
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
      name: "Customer Note",
      description: "Read a customer sales note as context via note://{id}",
      mimeType: "text/plain",
    },
    async (uri, { id }) => {
      try {
        const kv = getKV();
        const noteId = Array.isArray(id) ? id[0] : String(id);
        const raw = await kv.get(noteId);

        if (!raw) {
          return {
            contents: [
              {
                uri: uri.href,
                mimeType: "text/plain",
                text: `Note with ID "${noteId}" not found.`,
              },
            ],
          };
        }

        const note = JSON.parse(raw) as Note;
        const textContent = `Title: ${note.title}\nID: ${note.id}\nCreated: ${note.createdAt}\nTags: ${
          note.tags?.join(", ") || "none"
        }\n\nContent:\n${note.content}`;

        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "text/plain",
              text: textContent,
            },
          ],
        };
      } catch (err: unknown) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "text/plain",
              text: `Error reading resource: ${errorMsg}`,
            },
          ],
        };
      }
    }
  );

  // =========================================================================
  // 2. PRIMITIVE: PROMPTS
  // =========================================================================

  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize Sales Notes",
      description: "Generate a structured executive summary of Stockroom sales notes, optionally filtered by tag",
      argsSchema: {
        tag: z
          .string()
          .optional()
          .describe("Optional tag to filter notes (e.g. 'sales', 'urgent', 'karachi-foods')"),
      },
    },
    ({ tag }) => {
      const promptInstruction = tag
        ? `Please inspect all notes tagged with '${tag}' by calling list_notes with prefix or inspecting matching note://{id} resources. Provide an executive summary covering:\n1. Key client requirements\n2. Open questions or concerns\n3. Action items and next steps.`
        : `Please inspect recent customer notes by calling list_notes and reviewing note://{id} resources. Provide an executive summary covering:\n1. Recent customer interactions and account statuses\n2. High-priority or urgent follow-ups\n3. Recommended next actions for the sales team.`;

      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: promptInstruction,
            },
          },
        ],
      };
    }
  );

  // =========================================================================
  // 3. PRIMITIVE: TOOLS
  // =========================================================================

  // Tool 1: list_notes
  server.registerTool(
    "list_notes",
    {
      description:
        "List stored sales notes with their IDs, titles, tags, and timestamps. Use this to find note IDs before reading or attaching.",
      inputSchema: {
        prefix: z
          .string()
          .max(50)
          .optional()
          .describe("Optional key prefix to filter notes"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe("Maximum number of note keys to return (default: 20, max: 50)"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ prefix, limit = 20 }) => {
      try {
        const kv = getKV();
        const listResult = await kv.list({ prefix, limit });
        const summaries = listResult.keys.map((k) => ({
          id: k.name,
          metadata: k.metadata,
        }));

        const textSummary =
          summaries.length === 0
            ? "No notes found in the storage."
            : `Found ${summaries.length} note(s):\n` +
              summaries.map((s) => `- ID: "${s.id}"`).join("\n");

        return {
          content: [
            { type: "text", text: textSummary },
            { type: "text", text: JSON.stringify({ count: summaries.length, notes: summaries }, null, 2) },
          ],
        };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `Error retrieving notes list: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // Tool 2: get_note
  server.registerTool(
    "get_note",
    {
      description: "Fetch the complete content and details of a single note by its unique ID.",
      inputSchema: {
        id: z.string().min(1).max(100).describe("The unique ID of the note to retrieve"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      try {
        const kv = getKV();
        const raw = await kv.get(id);

        if (!raw) {
          return {
            content: [
              {
                type: "text",
                text: `Note with ID "${id}" was not found. Call list_notes to check available note IDs.`,
              },
            ],
            isError: true,
          };
        }

        const note = JSON.parse(raw) as Note;
        const textSummary = `Note "${note.title}" (ID: ${note.id})\nCreated: ${note.createdAt}\nTags: ${
          note.tags?.join(", ") || "none"
        }\n\n${note.content}`;

        return {
          content: [
            { type: "text", text: textSummary },
            { type: "text", text: JSON.stringify(note, null, 2) },
          ],
        };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `Failed to retrieve note "${id}": ${message}` }],
          isError: true,
        };
      }
    }
  );

  // Tool 3: create_note (with list-changed notification)
  server.registerTool(
    "create_note",
    {
      description:
        "Create and persist a new customer sales note in Stockroom's KV storage. Emits a resource list-changed notification to connected clients.",
      inputSchema: {
        title: z.string().min(1).max(100).describe("Title describing the note subject or customer name"),
        content: z.string().min(1).max(4000).describe("Full body of the note detailing customer meeting or request"),
        tags: z.array(z.string().min(1).max(30)).max(10).optional().describe("Optional categorization tags"),
      },
      annotations: { readOnlyHint: false },
    },
    async ({ title, content, tags }) => {
      try {
        const kv = getKV();
        const id = `note_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        const now = new Date().toISOString();

        const newNote: Note = {
          id,
          title: title.trim(),
          content: content.trim(),
          tags: tags ?? [],
          createdAt: now,
          updatedAt: now,
        };

        await kv.put(id, JSON.stringify(newNote), {
          metadata: { title: newNote.title, createdAt: newNote.createdAt },
        });

        // Notify clients that resource list has changed
        try {
          server.sendResourceListChanged();
        } catch {}

        const textSummary = `Successfully created note "${newNote.title}" with ID "${newNote.id}". Also available as resource note://${newNote.id}`;

        return {
          content: [
            { type: "text", text: textSummary },
            { type: "text", text: JSON.stringify(newNote, null, 2) },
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

  // Tool 4: delete_note (with list-changed notification)
  server.registerTool(
    "delete_note",
    {
      description:
        "Permanently delete a note from Stockroom storage by its ID. Emits a resource list-changed notification to connected clients.",
      inputSchema: {
        id: z.string().min(1).max(100).describe("The unique ID of the note to permanently delete"),
      },
      annotations: {
        destructiveHint: true,
        readOnlyHint: false,
      },
    },
    async ({ id }) => {
      try {
        const kv = getKV();
        const existing = await kv.get(id);

        if (!existing) {
          return {
            content: [
              {
                type: "text",
                text: `Note with ID "${id}" does not exist or has already been deleted.`,
              },
            ],
            isError: true,
          };
        }

        await kv.delete(id);

        // Notify clients that resource list has changed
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

  return server;
}

const mcpHandler = createMcpHandler(createServer);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/mcp" || url.pathname === "/mcp/") {
      return envStorage.run(env, () => mcpHandler(request, env, ctx));
    }

    if (url.pathname === "/") {
      return new Response(
        JSON.stringify(
          {
            status: "ok",
            service: "learn-mcp-step-03",
            endpoint: "/mcp",
            primitives: {
              tools: ["list_notes", "get_note", "create_note", "delete_note"],
              resources: ["note://{id}"],
              prompts: ["summarize_notes"],
            },
            storage: "Workers KV (bound as NOTES)",
          },
          null,
          2
        ),
        {
          headers: { "Content-Type": "application/json" },
        }
      );
    }

    return new Response("Not Found", { status: 404 });
  },
};

