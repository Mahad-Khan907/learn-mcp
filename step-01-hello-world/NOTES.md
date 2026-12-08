https://learn-mcp-step-01.mahadkhan.workers.dev/mcp

# Step 01: Hello World - Notes

**Live MCP Server URL:**  
`https://learn-mcp-step-01.mahadkhan.workers.dev/mcp`

---

## 1. What was built
A minimal remote Model Context Protocol (MCP) server built with TypeScript, deployed to Cloudflare Workers, and speaking the Streamable HTTP transport at `/mcp`.

- **Stateless Handler:** Served via Cloudflare's `createMcpHandler` from `agents/mcp/server` with MCP SDK v2 (`@modelcontextprotocol/server`).
- **Request Isolation:** Every incoming request invokes the factory function `createServer()` to create a fresh `McpServer` instance. No state, session IDs, or request-specific parameters are stored in module scope.

### Implemented Tools
1. **`greet`**:
   - Requires a `name` string (`z.string().min(1)`).
   - Marked with `readOnlyHint: true`.
   - Returns: `"Hello, {name}! Welcome to Stockroom's remote MCP service."`
2. **`get_time`**:
   - Takes an optional IANA `timezone` string (`z.string().optional()`).
   - Marked with `readOnlyHint: true`.
   - Returns current date and time formatted in the requested timezone or ISO UTC format. Includes graceful error handling for invalid timezones.

---

## 2. Local Testing and Verification

### Typecheck & Vitest Tests
```bash
cd step-01-hello-world
npm run typecheck
npm test
```
The test suite validates:
- GET `/` health check returns service status (`status: ok`).
- 20 concurrent `tools/call` requests to `greet` with distinct names execute without cross-talk or state leakage.
- `get_time` with and without timezone parameters.

All 3 test suites and TypeScript checks pass cleanly.

---

## 3. How to Deploy
```bash
cd step-01-hello-world
npx wrangler deploy
```
Deployed to Cloudflare Workers as `learn-mcp-step-01`.

---

## 4. Connecting from Clients

### A. Claude.ai & Claude Desktop
1. Open **Settings** → **Connectors** (or **Integrations**).
2. Click **Add custom connector**.
3. Name: `Stockroom Sales Assistant`
4. Transport: `HTTP`
5. Server URL: `https://learn-mcp-step-01.mahadkhan.workers.dev/mcp`
6. Test Prompt:
   > "Please use the Stockroom sales assistant tools to greet Mahad and check the current time in UTC."

### B. ChatGPT (Custom MCP Server)
1. Open **Settings** → **Connected accounts** or **Custom MCP servers**.
2. Add a new server:
   - Server URL: `https://learn-mcp-step-01.mahadkhan.workers.dev/mcp`
3. Test Prompt in chat:
   > "Use @Stockroom greet tool to greet Mahad."

## Reflection
- **What I learned:** How Cloudflare Workers host a stateless Streamable HTTP MCP endpoint at /mcp using createMcpHandler.
- **What was hard and how I got past it:** Getting the exact MCP Inspector and OAuth-less headers working cleanly on first deploy; solved by verifying CORS and Streamable HTTP headers.
- **What I will learn next on my own:** How to design Zod-validated tools with clear annotations and recoverable errors.
