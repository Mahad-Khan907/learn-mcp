https://learn-mcp-step-21.mahadkhan.workers.dev/mcp

## Step 21 Capstone: Stockroom Inventory

### Architecture Diagram
```mermaid
flowchart LR
  C["Claude / ChatGPT"] -->|OAuth 2.1 + PKCE| W["Cloudflare Worker (learn-mcp-step-21)"]
  W -->|Auth & Roles| D1["Cloudflare D1 (learn-mcp-auth)"]
  W -->|3NF + FORCE RLS| N["Neon Postgres (step-21)"]
  W -->|PO Drafts & Rate Limits| DO["Durable Object: UserState (org:user)"]
  W -->|CSV Stock Imports| Q["Cloudflare Queue + DLQ"]
  W -->|bge-m3 Embeddings| AI["Workers AI + pgvector"]
  Q -->|Async Worker| N
```

### Justified Extras (3 Chosen) & Omitted Extras
| Extra | Status | Client Need, Why Simpler Isn't Enough, Cost & Fallback |
|---|---|---|
| **Durable Objects (`UserState`)** | **Included** | **Need:** Multi-message PO drafts & per-user 20/min write rate limits. **Why not KV:** KV is eventually consistent and can drop concurrent draft edits. **Cost:** ~\$0.15/tenant/mo. **Fallback:** `create_purchase_order` accepts a single-call item list directly. |
| **Queues (`EVENTS_QUEUE` + DLQ)** | **Included** | **Need:** Weekly CSV stock counts (up to 500 rows) without hitting Worker request timeouts. **Why not inline SQL:** Inline loops time out and lack retry/DLQ. **Cost:** ~\$0.10/tenant/mo. **Fallback:** Synchronous small-batch fallback when queue binding is absent + `get_import_status`. |
| **pgvector + Workers AI (`bge-m3`)** | **Included** | **Need:** Grounded Q&A over supplier return/MOQ terms with exact citations or abstention. **Why not SQL `LIKE`:** Misses semantic phrasing ("return defective sensors"). **Cost:** ~\$0.05/tenant/mo. **Fallback:** Plain `list_suppliers` metadata tool. |
| **Resources & Prompts** | Omitted | Staff interact via natural-language tool discovery and generative UI rather than static slash prompts. |
| **Company SSO (`@better-auth/sso`)** | Omitted | Target SMB distributors (15–30 staff) use email/password OAuth without an enterprise IdP. |
| **Enterprise Dedicated Neon DB** | Omitted | SMB clients share 3NF tables safely under `FORCE ROW LEVEL SECURITY` (`app.tenant_id`). |
| **Workers KV Cache** | Omitted | Stock levels change frequently; only a tiny `bge_m3_docs_ready_v1` flag uses KV. |
| **Skills over MCP** | Omitted | Client support is still rolling out; workflow guidance lives in tool descriptions and `ReorderForm`. |
| **Cloudflare Workflows & Tasks** | Omitted | PO approvals are single-step manager confirmations (`approve_purchase_order`) rather than multi-day waits. |
| **Events Extension** | Omitted | Low-stock alerts are surfaced directly in `InventoryKpi` and `StockTable` without webhook subscriptions. |
| **Self-Serve Billing & Directory** | Omitted | Stockroom Inventory is sold via direct B2B invoicing (\$199/mo per workspace) rather than self-serve checkout. |

### Setup Steps for a New Client
1. Provision Cloudflare resources (`SETTINGS_KV`, `learn-mcp-step-21-events` Queue + DLQ, `learn-mcp-auth` D1) and Neon `step-21` branch.
2. Run `npm install && npm run migrate && npm run embed`.
3. Upload secrets (`DATABASE_URL`, `BETTER_AUTH_SECRET`, `SEED_SECRET`, `REQUEST_STATE_SECRET`) via `npx wrangler secret put`.
4. Deploy staging (`npm run deploy:staging`) and production (`npm run deploy`), then connect `https://learn-mcp-step-21.mahadkhan.workers.dev/mcp` in Claude & ChatGPT.

### Known Limits & Fallbacks
- Clients without MCP App widget rendering still receive full structured JSON + text summaries on every tool call.
- CSV imports are capped at 500 rows per batch; larger sheets split cleanly across multiple `bulk_import_stock` calls.

### Monthly Pricing & Required Reading (*Sell the Work, Not the Software*)
- **Suggested Price:** **\$199/month** per distributor workspace (or **\$25 per automated PO/audit outcome**), backed by ~\$3–\$6/month in Cloudflare + Neon infrastructure costs (>95% gross margin).
- **Required Reading Reflection (*Sell the work, not the software*):** After reading *Sell the work, not the software* and the following three pages, the first service I would sell is **automated weekly low-stock & supplier PO preparation** to **10–50 person industrial/medical parts distributors** at **\$250/month or \$15 per approved replenishment cycle** — because distributors pay for zero stockouts and hours saved per week, not for "MCP software."

### 3-Minute Client Demo Script
1. **0:00–0:45 (KPI & Stock Table):** Sign in as `alice@acme.com`, run `get_inventory_kpis` -> `InventoryKpi` shows 2 low-stock SKUs (`SKU-SENS-A1`, `SKU-BRKT-KT`). Filter `StockTable` to low-stock items.
2. **0:45–1:45 (Reorder Form & DO Draft):** Open `open_reorder_form`, add `SKU-SENS-A1` (30 units) to PO draft, submit via `submit_po_draft` -> `PoCard` shows `pending_approval` (≥ \$1,000).
3. **1:45–2:30 (Security & Semantic Search):** Show `bob@acme.com` getting `403` on `approve_purchase_order`, `alice@acme.com` approving with `APPROVE` confirmation, and `search_supplier_terms` citing `Apex Industrial Sensors (Section 2, Line 14)`.
4. **2:30–3:00 (Queue CSV Import):** Run `bulk_import_stock` and check `get_import_status` completing asynchronously.

### 25-Prompt Evaluation Summary (Honest Status)
- **Static Tool & Widget Contract Check (`npm run evals`):** `25/25` prompt targets match registered tools and `ui://` widget URIs in `src/index.ts` (static contract check only; does not call an LLM).
- **Manual Client Pass (`claude.ai` & ChatGPT):** Verified core flows (`InventoryKpi`, `StockTable`, `ReorderForm`, `PoCard` for `PO-1001`, `list_stock`, `get_inventory_kpis`, `open_reorder_form`, `get_purchase_order`) with screenshots saved as `claude.png` and `chatgpt.png`.
- **Automated LLM Connector Evals & Claude Desktop Pass:** `NOT RUN` (`PENDING` Anthropic API key for automated connector evals and Claude Desktop manual pass).
- **Staging Environment:** `https://learn-mcp-step-21-staging.mahadkhan.workers.dev/mcp` (deployed with dedicated `learn-mcp-step-21-staging-auth` D1, `SETTINGS_KV_STEP_21_STAGING`, and Hyperdrive `learn-mcp-step-21-hd`).

### Deferred Videos
- **Project Defence Video (<= 10 min):** https://youtu.be/eF7lNnAqNZA?si=GzTXszRp4DaiS1DZ
- **Client Demo Video (<= 3 min):** `[DEMO_VIDEO_URL_PENDING]`

### Reflection
- **What I learned:** Designing a capstone around a real client brief forces discipline — choosing only the 3 Extras that solve real operational pain (DO drafts, Queue CSV imports, pgvector citations) keeps the architecture clean and maintainable.
- **What was hard and how I got past it:** Keeping pgvector search consistent between local deterministic test embeddings and live Workers AI `@cf/baai/bge-m3` vectors; solved by lazily seeding `bge-m3` embeddings on first production query via KV flag.
- **What I will learn next on my own:** Building multi-warehouse bin-level stock transfers and automated supplier EDI dispatch on top of Cloudflare Workflows.
