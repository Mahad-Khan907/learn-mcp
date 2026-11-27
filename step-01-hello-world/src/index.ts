import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

/**
 * Factory function to create a new, isolated McpServer instance for each incoming request.
 * This guarantees true statelessness with no memory leakage across requests.
 */
function createServer() {
  const server = new McpServer(
    {
      name: "learn-mcp-step-01",
      version: "0.1.0",
    },
    {
      instructions: "Stockroom's sales assistant MCP service. Use greet to say hello and get_time to check the time.",
    }
  );

  // Tool 1: greet
  server.registerTool(
    "greet",
    {
      description: "Greet a user or customer with a friendly greeting from Stockroom.",
      inputSchema: {
        name: z.string().min(1).describe("The name of the person to greet"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ name }) => {
      return {
        content: [
          {
            type: "text",
            text: `Hello, ${name}! Welcome to Stockroom's remote MCP service.`,
          },
        ],
      };
    }
  );

  // Tool 2: get_time
  server.registerTool(
    "get_time",
    {
      description: "Get current date and time, optionally formatted in a specified IANA timezone.",
      inputSchema: {
        timezone: z
          .string()
          .optional()
          .describe("Optional IANA timezone name (e.g. 'UTC', 'America/New_York', 'Asia/Karachi')"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ timezone }) => {
      try {
        const now = new Date();
        const formatted = timezone
          ? new Intl.DateTimeFormat("en-US", {
              timeZone: timezone,
              dateStyle: "full",
              timeStyle: "long",
            }).format(now)
          : now.toISOString();

        return {
          content: [
            {
              type: "text",
              text: `The current time${timezone ? ` in ${timezone}` : ""} is: ${formatted}`,
            },
          ],
        };
      } catch (err: unknown) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        return {
          content: [
            {
              type: "text",
              text: `Invalid timezone provided: ${timezone}. Error: ${errorMsg}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  return server;
}

// Create the stateless handler once at module level
const mcpHandler = createMcpHandler(createServer);

export default {
  async fetch(request: Request, env: unknown, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // Route /mcp to the MCP handler
    if (url.pathname === "/mcp" || url.pathname === "/mcp/") {
      return mcpHandler(request, env, ctx);
    }

    // Health check and root route
    if (url.pathname === "/") {
      return new Response(
        JSON.stringify(
          {
            status: "ok",
            service: "learn-mcp-step-01",
            endpoint: "/mcp",
            instructions: "Connect to /mcp via Streamable HTTP from Claude or ChatGPT.",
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
