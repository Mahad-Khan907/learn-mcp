# Step 00: Readiness Check - Notes

## Tool Versions

| Tool | Version | Status |
| :--- | :--- | :--- |
| **Node.js** | `v24.18.0` | Passed (>= 24 required) |
| **npm** | `11.16.0` | Passed |
| **Git** | `2.52.0.windows.1` | Passed |
| **Wrangler** | `4.168.0` | Passed |

---

## The Seven Checks

| Check | Passed? | What I read |
| :--- | :--- | :--- |
| **1. Git and GitHub** | Passed | Verified repository clone from fork (`Mahad-Khan907/learn-mcp`), configured `upstream` remote (`panaversity/learn-mcp`), inspected diffs, and understood the tag/release and human-in-the-loop commit rules. |
| **2. The terminal** | Passed | Executed environment inspection commands in PowerShell, verified Node/npm/git/wrangler version outputs, and tested environment variable persistence scoping. |
| **3. Reading TypeScript** | Passed | Analyzed Zod schemas, async/await patterns, and return types for tool handlers; reviewed book chapters 13 & 14. |
| **4. HTTP, JSON and APIs** | Passed | Reviewed HTTP status codes, JSON payload formatting, streamable HTTP transport for MCP, and Bearer token headers in book chapter 14.7. |
| **5. SQL basics** | Passed | Reviewed relational queries, JOINs, foreign keys, and aggregation in book chapter 19. |
| **6. Keeping secrets safe** | Passed | Confirmed `.dev.vars` is ignored in `.gitignore`, secrets belong in `wrangler secret put` in production, and never commit API keys or connection strings. |
| **7. Working with Claude in a Claude project** | Passed | Reviewed project instructions, tool permission reviews, human-in-the-loop constraints (never commit/push automatically), and MCP development skills (`build-mcp-server`, `build-mcp-app`, `build-mcpb`). |

