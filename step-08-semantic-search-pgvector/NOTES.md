https://learn-mcp-step-08.mahadkhan.workers.dev/mcp

# Step 08 Notes: Search by Meaning with pgvector — Answers That Cite or Abstain

## Defence Video
- URL: <PENDING_DEFENCE_VIDEO_URL>

---

## Live Endpoints
- **MCP URL:** `https://learn-mcp-step-08.mahadkhan.workers.dev/mcp`
- **OAuth Discovery:** `https://learn-mcp-step-08.mahadkhan.workers.dev/.well-known/oauth-authorization-server`
- **Dynamic Client Registration:** `https://learn-mcp-step-08.mahadkhan.workers.dev/oauth/register`

---

## Architecture & pgvector Retrieval

1. **Same Neon Database & Forced RLS (`db/migrations/0010_pgvector_policies.sql`)**:
   - Enabled `vector` extension (`pgvector`) inside the `step-08` Neon branch.
   - Added `policy_documents` and `policy_passages` (`org_id`, `document_id`, `line`, `content`, `embedding vector(1024)`), plus `products.description` and `products.description_embedding vector(1024)`.
   - All tables enforce `FORCE ROW LEVEL SECURITY` with `USING` and `WITH CHECK` policies under the `mcp_connector` (`NOBYPASSRLS`) role inside `withTenantDb` transactions.
2. **Embeddings (`src/embeddings.ts`)**:
   - Production uses Cloudflare Workers AI (`@cf/baai/bge-m3`, 1,024 dimensions) via `env.AI` and fails loudly if any vector does not have exactly 1,024 numbers.
   - Unit tests and CI use a deterministic 1,024-dim test embedder (`USE_TEST_EMBEDDER="true"`) so CI needs no network or Cloudflare login.
3. **Citations, Threshold & Abstention**:
   - `search_sales_policy` returns top 3 passages with `document_id`, `line`, and cosine similarity (`1 - (embedding <=> $vec)`).
   - Chosen similarity thresholds: `0.52` for live `@cf/baai/bge-m3` (`0.35` for deterministic test embedder). Below threshold, the tool returns `abstained: true`, `passages: []`, and instructs the model to state that company policies do not cover the question.
   - `find_products` performs hybrid semantic + exact SKU/name search on `products`.
   - `add_policy_document` (admin-only) splits documents into one passage per line/rule, embeds them, and replaces the document atomically.

---

## Retrieval Evaluation (`evals/retrieval.json`)

- **Found in top 3:** `10/10` (5 Acme + 5 Beta policy questions)
- **Correct abstentions:** `2/2` (2 off-topic questions)
- **Unit & Isolation Tests (`test/retrieval.spec.ts`):** `6/6` passing

---

## HNSW Index & Cost Notes

- Added `idx_policy_passages_embedding_hnsw` (`USING hnsw (embedding vector_cosine_ops)`).
- At small scale (~14 passages), PostgreSQL's planner uses a sequential scan; HNSW becomes faster once tables grow beyond several thousand passages.
- Storage per 1,000 passages (1,024 float4 dimensions): ~4 MB raw vector data + ~2–4 MB HNSW index overhead. Workers AI `@cf/baai/bge-m3` fits comfortably inside Cloudflare's daily free Neuron allowance for this workload.

---

## Reflection
- **What I learned:** How to store 1,024-dimensional `bge-m3` embeddings directly inside Neon Postgres with `pgvector` under forced row-level security, cite exact document lines, abstain below a similarity threshold, and gate quality with a fixed retrieval eval set.
- **What was hard and how I got past it:** Discovering that `AS RESTRICTIVE` policies from `0006` without a permissive policy caused `mcp_connector` to see 0 product rows; adding `0011_permissive_rls_policies.sql` fixed RLS for `mcp_connector` while keeping `app.tenant_id` fail-closed.
- **What I will learn next on my own:** How to build interactive React MCP Apps widgets (`ui://` resources) on top of these tools in Step 09.

