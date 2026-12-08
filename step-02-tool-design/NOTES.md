https://learn-mcp-step-02.mahadkhan.workers.dev/mcp

# Step 02: Designing Good Tools - Notes

**Live MCP Server URL:**  
`https://learn-mcp-step-02.mahadkhan.workers.dev/mcp`

---

## 1. What Was Built
Refactored the demo MCP server into a complete, production-ready **Stockroom Customer Notes** toolset (`list_notes`, `get_note`, `create_note`, `delete_note`) deployed to Cloudflare Workers with durable shared state stored in **Cloudflare Workers KV**.

### The Notes Toolset
1. **`list_notes`**:
   - Lists stored note keys, titles, and creation timestamps with optional prefix filter and pagination limit (1-50, default 20).
   - Annotation: `readOnlyHint: true`.
   - Returns structured JSON array alongside human-readable text count.
2. **`get_note`**:
   - Retrieves full content and metadata of a note by exact `id`.
   - Annotation: `readOnlyHint: true`.
   - Recovers gracefully if note is not found: returns a descriptive error message guiding the model to call `list_notes` first.
3. **`create_note`**:
   - Persists a new note in Workers KV with title (max 100 chars), content (max 4000 chars), and optional tags.
   - Generates a unique timestamp-based ID (`note_<timestamp>_<random>`).
   - Stores metadata in KV for fast listing without reading entire bodies.
   - Annotation: `readOnlyHint: false`.
4. **`delete_note`**:
   - Permanently deletes a note by ID.
   - Annotation: `destructiveHint: true` (signals host to confirm before execution).
   - If already deleted/missing, returns a recoverable error message.

---

## 2. Why Workers KV Instead of Memory
Cloudflare Workers run in an ephemeral serverless runtime:
- Requests may hit completely different instances, isolates, or global data centers.
- In-memory variables are wiped on cold starts and cannot be shared across multiple instances answering concurrent customer requests.
- **Workers KV** provides a globally distributed, eventually consistent key-value store where any Worker copy across the globe can read and persist notes reliably.

---

## 3. Good vs. Bad Tool Design Comparison
A comparison between clean, granular tools and anti-pattern tools was documented in [`src/comparison.md`](src/comparison.md), alongside an anti-pattern demonstration in [`src/bad-tool.ts`](src/bad-tool.ts):
- **Granular Names (Pattern A):** Distinct tools for each operation prevent hallucinated action parameters.
- **Descriptions as Prompts:** Explicit descriptions teach the model when to pick each tool.
- **Tight Zod Schemas:** Strict string limits and types guard against bad inputs.
- **Host Annotations:** `readOnlyHint` and `destructiveHint` allow safe auto-execution and explicit delete confirmations.
- **Recoverable Errors:** Error messages instruct the model on what tool to call next rather than crashing with unhandled exceptions.

---

## 4. Local Testing & Verification
- **Typecheck:** `wrangler types && tsc` passed with 0 errors.
- **Vitest Suite:** `npm test` verified:
  - Root route `/` health check.
  - `tools/list` output with all 4 tools and proper annotations.
  - Full CRUD lifecycle (create, get, list, delete, and post-delete error recovery).

---

## 5. Deployment
Deployed to Cloudflare Workers as `learn-mcp-step-02` with KV namespace binding:
- **Binding Name:** `env.NOTES`
- **KV Namespace ID:** `fea96b7d89b045fa941e93ef09862500`
- **Compatibility Date:** `2026-11-27` (with native Node.js compatibility)

## Reflection
- **What I learned:** Why tool names, descriptions, and strict Zod 4 schemas act as the primary prompt for the model.
- **What was hard and how I got past it:** Avoiding ambiguous parameter shapes that caused the model to pass invalid IDs; solved by adding tight enums and descriptive error messages.
- **What I will learn next on my own:** How MCP resources and prompts complement tools.
