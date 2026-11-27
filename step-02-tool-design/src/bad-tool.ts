import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * ANTI-PATTERN EXAMPLE: Badly Designed Tool
 *
 * Flaws illustrated:
 * 1. Vague name ("manageNote"): Does not clarify whether it lists, fetches, creates, updates, or deletes.
 * 2. Missing/Empty description: The model has zero guidance on when to invoke this tool.
 * 3. Loose schema ("payload: z.any()"): No schema constraints, no required fields, no length limits.
 * 4. Missing annotations: The host does not know if this action is safe, read-only, or destructive.
 * 5. Opaque error handling: Throws raw errors rather than returning structured, actionable feedback.
 */
export function registerBadTool(server: McpServer) {
  // Bad tool: vague name, no description, loose any-schema, no annotations
  server.registerTool(
    "manageNote",
    {
      description: "", // Missing description
      inputSchema: {
        payload: z.any(), // Loose schema: model has to guess properties
      },
    },
    async ({ payload }) => {
      if (!payload) {
        throw new Error("fail"); // Opaque error
      }
      return {
        content: [{ type: "text", text: "done" }],
      };
    }
  );
}
