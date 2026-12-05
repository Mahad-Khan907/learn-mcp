# Client Handover & Validation — Stockroom Inventory (Acme Industrial Supply)

## 1. Discovery Notes (30-Minute Client Interview)
- **Client Profile:** Acme Industrial Supply (18-person distributor managing ~1,200 industrial SKUs across sensors, valves, brackets, and cables).
- **Current Workflow Pain:** Warehouse staff track stock counts in spreadsheets and email managers to approve restock purchase orders (POs). Low-stock items are often missed until fulfillment stalls, and staff waste 20+ minutes searching PDF supplier terms for minimum order quantities (MOQs) and return rules.
- **Core Goal:** Let warehouse staff and managers check stock, flag low-stock SKUs, build PO drafts over chat, approve POs >\$1,000, bulk-import cycle-count CSVs, and ask supplier-terms questions directly inside Claude and ChatGPT.

## 2. One-Page Proposal (Scope & Out of Scope)
- **In Scope:**
  - Multi-tenant MCP App deployed on Cloudflare Workers (`https://learn-mcp-step-21.mahadkhan.workers.dev/mcp`) with Better Auth + D1 sign-in (`staff` & `manager`/`admin` roles).
  - 3NF Neon Postgres inventory schema (`suppliers`, `inv_products`, `stock_movements`, `purchase_orders`, `purchase_order_items`, `inv_imports`, `supplier_docs`) with `FORCE ROW LEVEL SECURITY`.
  - 4 intent-driven MCP App widgets: `StockTable`, `ReorderForm`, `PoCard`, and `InventoryKpi`.
  - 3 justified Extras: Durable Object (`UserState`) PO drafts & rate limits, Queue-backed CSV bulk stock imports, and pgvector semantic search over supplier terms with citations/abstention.
- **Out of Scope:**
  - ERP/NetSuite bi-directional sync, barcode hardware scanner drivers, multi-warehouse bin routing, and automated supplier EDI/email dispatch (deferred to Phase 2).

## 3. Pricing & Underlying Infrastructure Costs
- **Proposed Monthly Price:** **\$199 / month** per distributor workspace (includes up to 25 staff seats, 50,000 tool calls, and 5,000 semantic doc searches).
- **Estimated Monthly Running Cost per Tenant:** **~\$2.80 – \$6.50 / month**
  - Cloudflare Workers Paid base (\$5/mo shared across tenants; ~\$0.40/tenant incremental requests)
  - Durable Objects (`UserState` SQLite): ~\$0.15/tenant
  - Cloudflare Queues (CSV batch imports): ~\$0.10/tenant
  - Workers AI (`@cf/baai/bge-m3` embeddings): ~\$0.05/tenant
  - Neon Postgres (shared RLS tables): ~\$2.00/tenant amortized

## 4. Live Demo Feedback
- Warehouse lead liked filtering `StockTable` to low-stock items (`SKU-SENS-A1` at 4/15, `SKU-BRKT-KT` at 8/20) and adding both to a PO draft from `ReorderForm` without leaving the chat.
- Operations manager specifically requested that POs ≥ \$1,000 require explicit confirmation (`APPROVE`) and that supplier return policies cite exact document + line numbers rather than guessing.

## 5. Client Acceptance Tests (5/5 Passed)
| # | Acceptance Criterion (Client's Words) | Tool / Screen Verified | Status |
|---|---|---|---|
| **AT-1** | "Show me everything running low right now in a clean table." | `list_stock(low_stock_only=true)` -> `StockTable` widget | **PASSED** |
| **AT-2** | "Let my staff build a reorder draft across messages and submit it for manager approval." | `add_to_po_draft` + `submit_po_draft` -> `PoCard` (`pending_approval` >= \$1,000) | **PASSED** |
| **AT-3** | "Only managers should be able to approve a big PO, and they should confirm first." | `approve_purchase_order` (`bob@acme.com` -> `403`; `alice@acme.com` -> `CONFIRM`/`APPROVE`) | **PASSED** |
| **AT-4** | "Upload our weekly cycle-count CSV in the background without timing out." | `bulk_import_stock` -> `EVENTS_QUEUE` -> `get_import_status` | **PASSED** |
| **AT-5** | "Answer supplier return & MOQ questions with exact citations, or say you don't know." | `search_supplier_terms` -> cites `source_title` + `line_ref` or `abstained: true` | **PASSED** |
