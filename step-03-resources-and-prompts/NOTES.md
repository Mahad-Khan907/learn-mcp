https://learn-mcp-step-03.mahadkhan.workers.dev/mcp

# Step 03 Notes: Resources and Prompts — The Other Two MCP Primitives

## Live Remote MCP Server
- **Live Endpoint URL:** `https://learn-mcp-step-03.mahadkhan.workers.dev/mcp`
- **Health Check URL:** `https://learn-mcp-step-03.mahadkhan.workers.dev/`
- **Worker Name:** `learn-mcp-step-03`
- **Cloudflare KV Namespace Binding:** `NOTES` (ID: `fea96b7d89b045fa941e93ef09862500`)

---

## 1. The Three MCP Primitives & Control Model

Model Context Protocol (MCP) organizes capabilities into three distinct primitives, each serving a different purpose and controlled by a different actor:

| Primitive | What It Is | Who Controls It | Primary Use Case |
| :--- | :--- | :--- | :--- |
| **Tools** | Executable functions that perform actions or query dynamic state. | **The AI Model** decides when and how to call tools based on descriptions and parameter schemas. | Taking actions (write/update/delete) or calculating dynamic answers. |
| **Resources** | Static or reference data identified by a URI (e.g., `note://{id}`, `ui://...`, `skill://...`). | **The Host Application or User** explicitly attaches resources into the conversation context. | Grounding knowledge, documents, user notes, UI templates, or skills. |
| **Prompts** | Pre-defined message templates with typed arguments. | **The User** selects a prompt (often via a slash command or prompt picker) to start a structured workflow. | Reusable workflows and standardized queries (e.g., weekly summaries). |

---

## 2. Server Implementation Overview

### A. Resources & Resource Templates
- **Template:** `note://{id}`
- **List Provider (`resources/list`):** Queries Workers KV and lists all available customer notes with human-readable titles, timestamps, and URIs.
- **Read Provider (`resources/read`):** Fetches the specific note content from Workers KV by ID, returning it as `text/plain` content directly attached to the LLM conversation.
- **List-Changed Notification:** When notes are created or deleted, the server triggers `sendResourceListChanged()` over SSE streams to keep connected clients in sync.

### B. Prompts
- **Prompt Name:** `summarize_notes`
- **Arguments:**
  - `tag` (optional string): Filter notes by category (e.g., `feature`, `pricing`, `urgent`, `general`).
- **Prompt Structure:** Formats user and assistant guidance instructing the model to review the notes resources or call `list_notes` to prepare an executive summary with key themes and follow-up items.

### C. Tools (Retained for Full CRUD)
- `list_notes`: Filter notes by tag or limit results.
- `get_note`: Fetch specific note details.
- `create_note`: Add a new note with title, content, and tags into KV.
- `delete_note`: Remove a note from KV.

---

## 3. Why MCP Prompts are Rarely Used Today (and How Skills Over MCP Supersede Them)

Although MCP Prompts remain part of the official specification, modern agentic applications have largely shifted towards **Skills served over MCP** (covered in Step 10):

1. **User Control vs Agent Autonomy:**
   - **MCP Prompts:** Require the human user to explicitly know about the prompt and manually trigger it from a UI menu.
   - **Skills:** Can be discovered and invoked autonomously by the agent whenever appropriate, or loaded dynamically as needed.
2. **Client Support Fragmentation:**
   - MCP Prompts have inconsistent UI support across clients: Claude Desktop supports slash commands for local servers, while web clients and custom MCP connectors in ChatGPT have limited or zero support for remote prompt selection menus.
3. **Execution Context:**
   - MCP Prompts merely prepopulate the chat input box with text.
   - Skills over MCP (served as `skill://` resources) provide structured procedural instructions, tool guidance, and task-specific workflows that persist throughout multi-step reasoning.

---

## 4. Feature Categorization Matrix

| Feature | Primitive | Rationale | Potential Alternative |
| :--- | :--- | :--- | :--- |
| `note://{id}` | **Resource** | Notes represent static reference data that users or host apps want to deliberately pin or attach into context. | Tool (`get_note`) is also provided so the model can pull notes autonomously if not attached. |
| `summarize_notes` | **Prompt** | Standardized, repeatable prompt template for sales reps and managers to request a consistent summary. | Could be converted into a Skill (`skill://sales-summary`) in Step 10 for autonomous execution. |
| `create_note` | **Tool** | State-modifying action with side effects (writing to Cloudflare KV). | Must remain a Tool; resources are strictly read-only. |
| `delete_note` | **Tool** | Destructive action with side effects (deleting from Cloudflare KV). | Must remain a Tool. |
| `list_notes` | **Tool** | Dynamic filtering with parameters (`tag`, `limit`). | Complements the static listing in `resources/list`. |

---

## 5. Verification & Testing Instructions

### Local Unit Tests
```bash
npm run typecheck
npm test
```
All 4 test suites pass, verifying health endpoints, resource listing/reading, prompt listing/getting, and tool execution.

### Testing in Claude (claude.ai / Claude Desktop)
1. In Claude settings under **Connectors / MCP Servers**, add the remote endpoint:
   - **Name:** Stockroom Step 03
   - **URL:** `https://learn-mcp-step-03.mahadkhan.workers.dev/mcp`
2. Test Prompt 1 (Create note & test resource):
   > "Create a customer note titled 'Quarterly Review' with content 'Client requested a 15% volume discount for Q1 renewal' and tag 'pricing'."
3. Test Prompt 2 (Prompt workflow):
   > "Please summarize my customer notes tagged 'pricing'."

### Testing in ChatGPT
1. In ChatGPT settings / Custom Actions / Developer Connectors, add:
   - **URL:** `https://learn-mcp-step-03.mahadkhan.workers.dev/mcp`
2. Test Prompt:
   > "Check available customer notes using Stockroom Step 03 and give me a summary of any pending items."

### Testing with MCP Inspector
If a web client does not render the resources or prompts picker:
```bash
npx @modelcontextprotocol/inspector https://learn-mcp-step-03.mahadkhan.workers.dev/mcp
```
Open `http://localhost:5173` in your browser:
- Switch to the **Resources** tab: Click **List Resources** and observe `note://{id}` templates.
- Switch to the **Prompts** tab: Click **List Prompts**, select `summarize_notes`, and test with `tag: "pricing"`.
- Switch to the **Tools** tab: Test `create_note`, `list_notes`, and `delete_note`.

## Reflection
- **What I learned:** How MCP resources expose read-only reference context and prompts provide reusable user entry points.
- **What was hard and how I got past it:** Distinguishing when data belongs in a browsable resource vs a parameterized tool call; solved by keeping static docs as resources and queries as tools.
- **What I will learn next on my own:** Adding multi-tenant authentication with Better Auth and Cloudflare D1.
