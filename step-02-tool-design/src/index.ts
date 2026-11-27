import { McpServer } from "@modelcontextprotocol/server";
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

// Request-scoped AsyncLocalStorage to pass Worker Env into tool handlers cleanly and statelessly
export const envStorage = new AsyncLocalStorage<Env>();

/**
 * Factory function creating a fresh, isolated McpServer per request.
 * Every request gets a newly registered set of tools.
 */
function createServer() {
  const server = new McpServer(
    {
      name: "learn-mcp-step-02",
      version: "0.1.0",
    },
    {
      instructions:
        "Stockroom customer sales notes assistant. Use list_notes to see available notes, get_note to read details, create_note to add new customer conversation notes, and delete_note to remove outdated notes.",
    }
  );

  // Helper to retrieve the current request's KV namespace
  function getKV(): KVNamespace {
    const env = envStorage.getStore();
    if (!env || !env.NOTES) {
      throw new Error("KV namespace 'NOTES' binding is unavailable in current request context.");
    }
    return env.NOTES;
  }

  // 1. Tool: list_notes (read-only, paginated/bounded)
  server.registerTool(
    "list_notes",
    {
      description:
        "List stored sales notes with their IDs, titles, tags, and timestamps. Use this first before get_note to find the right note ID.",
      inputSchema: {
        prefix: z
          .string()
          .max(50)
          .optional()
          .describe("Optional key prefix to filter notes (e.g. 'client_' or 'call_')"),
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
            {
              type: "text",
              text: textSummary,
            },
            {
              type: "text",
              text: JSON.stringify({ count: summaries.length, notes: summaries }, null, 2),
            },
          ],
        };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [
            {
              type: "text",
              text: `Error retrieving notes list: ${message}. Please check your query parameters and try again.`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // 2. Tool: get_note (read-only, granular lookup by exact ID)
  server.registerTool(
    "get_note",
    {
      description:
        "Fetch the complete content and details of a single note by its unique ID. If you don't know the ID, call list_notes first.",
      inputSchema: {
        id: z
          .string()
          .min(1)
          .max(100)
          .describe("The unique ID of the note to retrieve (e.g. 'note_123')"),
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
                text: `Note with ID "${id}" was not found in Stockroom notes. Call list_notes to check available note IDs.`,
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
            {
              type: "text",
              text: textSummary,
            },
            {
              type: "text",
              text: JSON.stringify(note, null, 2),
            },
          ],
        };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [
            {
              type: "text",
              text: `Failed to retrieve note "${id}": ${message}. Verify the ID format and try list_notes.`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // 3. Tool: create_note (write, validated title and content)
  server.registerTool(
    "create_note",
    {
      description:
        "Create and persist a new customer sales note in Stockroom's KV storage. Generates a unique note ID and returns the created note.",
      inputSchema: {
        title: z
          .string()
          .min(1, "Title cannot be empty")
          .max(100, "Title cannot exceed 100 characters")
          .describe("Concise title describing the note subject or customer name"),
        content: z
          .string()
          .min(1, "Content cannot be empty")
          .max(4000, "Content cannot exceed 4000 characters")
          .describe("Full body of the note detailing the customer call, meeting, or requirement"),
        tags: z
          .array(z.string().min(1).max(30))
          .max(10)
          .optional()
          .describe("Optional categorization tags (e.g. ['sales', 'follow-up', 'karachi-foods'])"),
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

        // Store note in KV with metadata for quick listing
        await kv.put(id, JSON.stringify(newNote), {
          metadata: { title: newNote.title, createdAt: newNote.createdAt },
        });

        const textSummary = `Successfully created note "${newNote.title}" with ID "${newNote.id}".`;

        return {
          content: [
            {
              type: "text",
              text: textSummary,
            },
            {
              type: "text",
              text: JSON.stringify(newNote, null, 2),
            },
          ],
        };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [
            {
              type: "text",
              text: `Failed to create note: ${message}. Please check input values and try again.`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  // 4. Tool: delete_note (destructive, annotated for host confirmation)
  server.registerTool(
    "delete_note",
    {
      description:
        "Permanently delete a note from Stockroom storage by its ID. This action is irreversible.",
      inputSchema: {
        id: z
          .string()
          .min(1)
          .max(100)
          .describe("The unique ID of the note to permanently delete (e.g. 'note_123')"),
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
                text: `Note with ID "${id}" does not exist or has already been deleted. Call list_notes to check remaining notes.`,
              },
            ],
            isError: true,
          };
        }

        await kv.delete(id);
        const textSummary = `Note "${id}" was permanently deleted.`;

        return {
          content: [
            {
              type: "text",
              text: textSummary,
            },
            {
              type: "text",
              text: JSON.stringify({ success: true, deletedId: id }, null, 2),
            },
          ],
        };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [
            {
              type: "text",
              text: `Failed to delete note "${id}": ${message}.`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  return server;
}

// Module-level stateless handler creation
const mcpHandler = createMcpHandler(createServer);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // Route /mcp to the MCP handler within the request-scoped AsyncLocalStorage
    if (url.pathname === "/mcp" || url.pathname === "/mcp/") {
      return envStorage.run(env, () => mcpHandler(request, env, ctx));
    }

    // Health check and root route
    if (url.pathname === "/") {
      return new Response(
        JSON.stringify(
          {
            status: "ok",
            service: "learn-mcp-step-02",
            endpoint: "/mcp",
            tools: ["list_notes", "get_note", "create_note", "delete_note"],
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
