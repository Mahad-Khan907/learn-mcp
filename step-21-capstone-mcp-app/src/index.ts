import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { handleOAuthRoutes, invokeMcpWithCompat, isMcpRequestPath } from "./auth";
import { embed, toPgVector, type EmbedEnv } from "./embeddings";
import {
  getImportStatusForUser,
  handleImportQueueBatch,
  startBulkStockImport,
  type InvImportQueueMessage,
  type QueueEnv,
} from "./imports";
import { createTraceId, logToolCall } from "./observability";
import {
  buildElicitationRequiredResult,
  enforceToolAccess,
  hashCanonicalArgs,
  listAuditLogsForTenant,
  markUntrustedText,
  mintSealedConfirmation,
  recordAuditLog,
  sanitizeErrorMessage,
  verifyAccessTokenStrict,
  verifySealedConfirmation,
} from "./security";
import {
  resolveTenantContext,
  tenantObjectName,
  withTenantDb,
  type TenantContext,
  type TenantEnv,
} from "./tenant";
import { UserState } from "./user-state";
import {
  INVENTORY_KPI_HTML,
  PO_CARD_HTML,
  REORDER_FORM_HTML,
  STOCK_TABLE_HTML,
} from "./widgets/generated";

export { UserState };

export const RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";

export const UI_URIS = {
  stockTable: "ui://widgets/stock-table.html",
  reorderForm: "ui://widgets/reorder-form.html",
  poCard: "ui://widgets/po-card.html",
  inventoryKpi: "ui://widgets/inventory-kpi.html",
} as const;

export interface Env extends TenantEnv, EmbedEnv, QueueEnv {
  DB: D1Database;
  SETTINGS_KV?: KVNamespace;
  USER_STATE?: DurableObjectNamespace<UserState>;
  BETTER_AUTH_SECRET?: string;
  SEED_SECRET?: string;
  REQUEST_STATE_SECRET?: string;
  HYPERDRIVE?: { connectionString: string };
  HYPERDRIVE_ENTERPRISE?: { connectionString: string };
}

export interface RequestStore {
  env: Env;
  tenant: TenantContext;
  scopes: string[];
}

const DEFAULT_SECRET = "dev-only-secret-change-in-production";
const requestStorage = new AsyncLocalStorage<RequestStore>();

function getStore(): RequestStore {
  const store = requestStorage.getStore();
  if (!store) throw new Error("Request context is missing");
  return store;
}

function getUserStateStub(env: Env, tenant: TenantContext) {
  if (!env.USER_STATE) throw new Error("USER_STATE Durable Object binding is not configured");
  return env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName(tenant, "user")));
}

async function enforceWriteRateLimit(store: RequestStore) {
  if (!store.env.USER_STATE) return null;
  const stub = getUserStateStub(store.env, store.tenant);
  const res = await stub.checkAndRecordWriteRateLimit(20, 60_000);
  if (!res.allowed) {
    return {
      content: [
        {
          type: "text" as const,
          text: `Rate limit exceeded (20 write calls/min per user). Try again in ${res.resetInSeconds}s.`,
        },
      ],
      isError: true,
    };
  }
  return null;
}

const DEFAULT_UI_META = {
  ui: {
    csp: { connectDomains: [] as string[], resourceDomains: [] as string[] },
    prefersBorder: true,
  },
};

export function createInventoryServer() {
  const server = new McpServer(
    { name: "Stockroom Inventory", version: "1.0.0" },
    { capabilities: { tools: {}, resources: {} } }
  );

  // =========================================================================
  // UI RESOURCES (4 Composable MCP App Widgets)
  // =========================================================================
  server.registerResource(
    "Stock Table",
    UI_URIS.stockTable,
    {
      description: "Interactive inventory stock table with SKU, supplier, on-hand quantity, reorder point, and low-stock filter.",
      mimeType: RESOURCE_MIME_TYPE,
      _meta: DEFAULT_UI_META,
    },
    async () => ({
      contents: [{ uri: UI_URIS.stockTable, mimeType: RESOURCE_MIME_TYPE, text: STOCK_TABLE_HTML, _meta: DEFAULT_UI_META }],
    })
  );

  server.registerResource(
    "Reorder Form",
    UI_URIS.reorderForm,
    {
      description: "Interactive reorder form to add low-stock SKUs into the caller's Purchase Order draft.",
      mimeType: RESOURCE_MIME_TYPE,
      _meta: DEFAULT_UI_META,
    },
    async () => ({
      contents: [{ uri: UI_URIS.reorderForm, mimeType: RESOURCE_MIME_TYPE, text: REORDER_FORM_HTML, _meta: DEFAULT_UI_META }],
    })
  );

  server.registerResource(
    "Purchase Order Card",
    UI_URIS.poCard,
    {
      description: "Purchase Order detail & draft card showing supplier, approval status, line items, and totals.",
      mimeType: RESOURCE_MIME_TYPE,
      _meta: DEFAULT_UI_META,
    },
    async () => ({
      contents: [{ uri: UI_URIS.poCard, mimeType: RESOURCE_MIME_TYPE, text: PO_CARD_HTML, _meta: DEFAULT_UI_META }],
    })
  );

  server.registerResource(
    "Inventory KPI Dashboard",
    UI_URIS.inventoryKpi,
    {
      description: "Executive Stockroom Inventory KPI dashboard showing total SKUs, inventory value, low-stock alerts, and pending POs.",
      mimeType: RESOURCE_MIME_TYPE,
      _meta: DEFAULT_UI_META,
    },
    async () => ({
      contents: [{ uri: UI_URIS.inventoryKpi, mimeType: RESOURCE_MIME_TYPE, text: INVENTORY_KPI_HTML, _meta: DEFAULT_UI_META }],
    })
  );

  // =========================================================================
  // CORE INVENTORY & PURCHASING TOOLS
  // =========================================================================
  server.registerTool(
    "list_stock",
    {
      description:
        "List inventory products and current stock levels for the signed-in company. Supports filtering by category or low_stock_only (on_hand_qty <= reorder_point) and renders the StockTable widget.",
      inputSchema: z.object({
        category: z.string().max(64).optional().describe("Optional product category filter (e.g. Sensors, Hardware)"),
        low_stock_only: z.boolean().default(false).describe("When true, return only SKUs at or below reorder_point"),
        limit: z.number().int().min(1).max(50).default(20).describe("Maximum SKUs to return (1-50)"),
        offset: z.number().int().min(0).default(0).describe("Pagination offset"),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: UI_URIS.stockTable } },
    },
    async ({ category, low_stock_only, limit, offset }) => {
      try {
        const store = getStore();
        const access = enforceToolAccess(store.tenant, store.scopes, ["mcp:read"]);
        if (!access.ok) return { content: [{ type: "text" as const, text: access.error }], isError: true };

        return await withTenantDb(store.env, store.tenant, async (sql) => {
          const rows = (await sql`
            SELECT p.sku, p.name, p.category, p.supplier_id, s.name AS supplier_name,
                   p.unit_cost_cents, p.reorder_point, p.reorder_qty, p.on_hand_qty,
                   (p.on_hand_qty <= p.reorder_point) AS low_stock
            FROM inv_products p
            JOIN suppliers s ON s.org_id = p.org_id AND s.supplier_id = p.supplier_id
            WHERE p.org_id = ${store.tenant.orgId}
              AND (${category ?? null}::TEXT IS NULL OR LOWER(p.category) = LOWER(${category ?? ""}))
              AND (${low_stock_only}::BOOLEAN = FALSE OR p.on_hand_qty <= p.reorder_point)
            ORDER BY (p.on_hand_qty <= p.reorder_point) DESC, p.sku ASC
            LIMIT ${limit} OFFSET ${offset};
          `) as Array<Record<string, unknown>>;

          const payload = {
            company: store.tenant.orgName,
            low_stock_only,
            count: rows.length,
            items: rows,
          };
          return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
        });
      } catch (err: unknown) {
        const store = getStore();
        return {
          content: [{ type: "text" as const, text: `Failed to list stock: ${sanitizeErrorMessage(err, [store.env.DATABASE_URL])}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "get_inventory_kpis",
    {
      description:
        "Show the company's Stockroom KPI dashboard: total SKUs, total inventory value, low-stock alerts, pending POs, and recent stock imports. Renders the InventoryKpi widget.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: UI_URIS.inventoryKpi } },
    },
    async () => {
      try {
        const store = getStore();
        const access = enforceToolAccess(store.tenant, store.scopes, ["mcp:read"]);
        if (!access.ok) return { content: [{ type: "text" as const, text: access.error }], isError: true };
        const orgId = store.tenant.orgId;

        return await withTenantDb(store.env, store.tenant, async (sql) => {
          const stats = (await sql`
            SELECT COUNT(*)::INT AS total_skus,
                   COUNT(*) FILTER (WHERE on_hand_qty <= reorder_point)::INT AS low_stock_count,
                   COALESCE(SUM(on_hand_qty * unit_cost_cents), 0)::BIGINT AS value_cents
            FROM inv_products
            WHERE org_id = ${orgId};
          `) as Array<{ total_skus: number; low_stock_count: number; value_cents: string | number }>;

          const poStats = (await sql`
            SELECT COUNT(*)::INT AS pending_po_count
            FROM purchase_orders
            WHERE org_id = ${orgId} AND status = 'pending_approval';
          `) as Array<{ pending_po_count: number }>;

          const lowRows = (await sql`
            SELECT sku, name, on_hand_qty, reorder_point
            FROM inv_products
            WHERE org_id = ${orgId} AND on_hand_qty <= reorder_point
            ORDER BY on_hand_qty ASC
            LIMIT 5;
          `) as Array<Record<string, unknown>>;

          const importRows = (await sql`
            SELECT import_id, status, rows_done, rows_failed
            FROM inv_imports
            WHERE org_id = ${orgId}
            ORDER BY created_at DESC
            LIMIT 5;
          `) as Array<Record<string, unknown>>;

          const payload = {
            company: store.tenant.orgName,
            kpis: {
              total_skus: Number(stats[0]?.total_skus ?? 0),
              low_stock_count: Number(stats[0]?.low_stock_count ?? 0),
              inventory_value_dollars: (Number(stats[0]?.value_cents ?? 0) / 100).toFixed(2),
              pending_po_count: Number(poStats[0]?.pending_po_count ?? 0),
            },
            low_stock_skus: lowRows,
            recent_imports: importRows,
          };
          return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
        });
      } catch (err: unknown) {
        const store = getStore();
        return {
          content: [{ type: "text" as const, text: `Failed to load KPIs: ${sanitizeErrorMessage(err, [store.env.DATABASE_URL])}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "list_suppliers",
    {
      description: "List approved suppliers for the signed-in company with lead times and payment terms.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const store = getStore();
        const access = enforceToolAccess(store.tenant, store.scopes, ["mcp:read"]);
        if (!access.ok) return { content: [{ type: "text" as const, text: access.error }], isError: true };

        return await withTenantDb(store.env, store.tenant, async (sql) => {
          const rows = (await sql`
            SELECT supplier_id, name, contact_email, lead_time_days, payment_terms
            FROM suppliers
            WHERE org_id = ${store.tenant.orgId}
            ORDER BY supplier_id ASC;
          `) as Array<Record<string, unknown>>;
          const payload = { company: store.tenant.orgName, suppliers: rows };
          return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
        });
      } catch (err: unknown) {
        const store = getStore();
        return {
          content: [{ type: "text" as const, text: `Failed to list suppliers: ${sanitizeErrorMessage(err, [store.env.DATABASE_URL])}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "open_reorder_form",
    {
      description:
        "Open the interactive ReorderForm widget pre-loaded with the company's SKUs (prioritizing low-stock items) and suppliers so staff can build a PO draft.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: UI_URIS.reorderForm } },
    },
    async () => {
      try {
        const store = getStore();
        const access = enforceToolAccess(store.tenant, store.scopes, ["mcp:read"]);
        if (!access.ok) return { content: [{ type: "text" as const, text: access.error }], isError: true };

        return await withTenantDb(store.env, store.tenant, async (sql) => {
          const products = (await sql`
            SELECT sku, name, supplier_id, on_hand_qty, reorder_point, reorder_qty
            FROM inv_products
            WHERE org_id = ${store.tenant.orgId}
            ORDER BY (on_hand_qty <= reorder_point) DESC, sku ASC
            LIMIT 25;
          `) as Array<Record<string, unknown>>;
          const suppliers = (await sql`
            SELECT supplier_id, name
            FROM suppliers
            WHERE org_id = ${store.tenant.orgId}
            ORDER BY supplier_id ASC;
          `) as Array<Record<string, unknown>>;
          const payload = { company: store.tenant.orgName, products, suppliers };
          return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
        });
      } catch (err: unknown) {
        const store = getStore();
        return {
          content: [{ type: "text" as const, text: `Failed to open reorder form: ${sanitizeErrorMessage(err, [store.env.DATABASE_URL])}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "adjust_stock",
    {
      description:
        "Record a stock movement (receipt, fulfillment, or cycle-count adjustment) for a SKU. Large negative write-offs (delta_qty <= -20) require confirmation (sealed requestState + confirm_text=\"CONFIRM\").",
      inputSchema: z.object({
        sku: z.string().min(1).max(64).describe("Product SKU (e.g. SKU-SENS-A1)"),
        delta_qty: z.number().int().min(-5000).max(5000).refine((v) => v !== 0, "delta_qty cannot be 0"),
        reason: z.enum(["receipt", "fulfillment", "cycle_count", "write_off"]).default("cycle_count"),
        note: z.string().max(240).default("").describe("Optional movement note"),
        confirmation_token: z.string().max(1024).optional().describe("Sealed requestState token for large write-offs"),
        confirm_text: z.string().max(40).optional().describe('Type "CONFIRM" to authorize delta_qty <= -20'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ sku, delta_qty, reason, note, confirmation_token, confirm_text }) => {
      const started = Date.now();
      try {
        const store = getStore();
        const access = enforceToolAccess(store.tenant, store.scopes, ["mcp:write"]);
        if (!access.ok) return { content: [{ type: "text" as const, text: access.error }], isError: true };
        const limitErr = await enforceWriteRateLimit(store);
        if (limitErr) return limitErr;

        if (delta_qty <= -20) {
          const argsHash = await hashCanonicalArgs({ sku, delta_qty, reason });
          const confirmCtx = {
            orgId: store.tenant.orgId,
            userId: store.tenant.userId,
            toolName: "adjust_stock",
            argsHash,
            expectedConfirmText: "CONFIRM",
          };
          if (!confirmation_token) {
            const requestState = await mintSealedConfirmation(store.env, confirmCtx, 300);
            return buildElicitationRequiredResult({
              message: `Adjusting ${sku} by ${delta_qty} (${reason}) is a large stock reduction. Type "CONFIRM" to proceed.`,
              expectedConfirmText: "CONFIRM",
              requestState,
              toolName: "adjust_stock",
            });
          }
          const verified = await verifySealedConfirmation(store.env, confirmation_token, confirmCtx, confirm_text);
          if (!verified.ok) return { content: [{ type: "text" as const, text: verified.error }], isError: true };
        }

        const outcome = await withTenantDb(store.env, store.tenant, async (sql) => {
          const existing = (await sql`
            SELECT sku, name, on_hand_qty, reorder_point
            FROM inv_products
            WHERE org_id = ${store.tenant.orgId} AND sku = ${sku}
            LIMIT 1;
          `) as Array<{ sku: string; name: string; on_hand_qty: number; reorder_point: number }>;
          if (existing.length === 0) {
            return { error: `404: SKU "${sku}" not found in ${store.tenant.orgName}.` };
          }
          const nextQty = existing[0].on_hand_qty + delta_qty;
          if (nextQty < 0) {
            return { error: `Insufficient stock for ${sku}: on hand is ${existing[0].on_hand_qty}, cannot apply delta ${delta_qty}.` };
          }
          await sql`
            UPDATE inv_products SET on_hand_qty = ${nextQty}
            WHERE org_id = ${store.tenant.orgId} AND sku = ${sku};
          `;
          const movId = `MOV-${crypto.randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`;
          await sql`
            INSERT INTO stock_movements (org_id, movement_id, sku, delta_qty, reason, actor_user_id, note)
            VALUES (${store.tenant.orgId}, ${movId}, ${sku}, ${delta_qty}, ${reason}, ${store.tenant.userId}, ${note});
          `;
          return {
            movement_id: movId,
            sku,
            name: existing[0].name,
            previous_qty: existing[0].on_hand_qty,
            delta_qty,
            on_hand_qty: nextQty,
            low_stock: nextQty <= existing[0].reorder_point,
          };
        });

        if ("error" in outcome) {
          return { content: [{ type: "text" as const, text: String(outcome.error) }], isError: true };
        }
        await recordAuditLog(store.env, store.tenant, {
          toolName: "adjust_stock",
          actionResult: "success",
          durationMs: Date.now() - started,
          detailsSummary: `${sku} delta ${delta_qty} (${reason})`,
        });
        return { content: [{ type: "text" as const, text: JSON.stringify(outcome, null, 2) }], structuredContent: outcome };
      } catch (err: unknown) {
        const store = getStore();
        return {
          content: [{ type: "text" as const, text: `Failed to adjust stock: ${sanitizeErrorMessage(err, [store.env.DATABASE_URL])}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "get_purchase_order",
    {
      description:
        "Fetch a purchase order by po_id with supplier details and line items for the signed-in company. Renders the PoCard widget and marks supplier/PO notes as untrusted text.",
      inputSchema: z.object({
        po_id: z.string().min(1).max(64).describe("Purchase order ID (e.g. PO-1001)"),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: UI_URIS.poCard } },
    },
    async ({ po_id }) => {
      try {
        const store = getStore();
        const access = enforceToolAccess(store.tenant, store.scopes, ["mcp:read"]);
        if (!access.ok) return { content: [{ type: "text" as const, text: access.error }], isError: true };

        return await withTenantDb(store.env, store.tenant, async (sql) => {
          const poRows = (await sql`
            SELECT po.po_id, po.supplier_id, s.name AS supplier_name, po.status, po.total_cents, po.notes, po.created_by, po.approved_by
            FROM purchase_orders po
            JOIN suppliers s ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
            WHERE po.org_id = ${store.tenant.orgId} AND po.po_id = ${po_id}
            LIMIT 1;
          `) as Array<{
            po_id: string;
            supplier_id: string;
            supplier_name: string;
            status: string;
            total_cents: number;
            notes: string;
            created_by: string;
            approved_by: string | null;
          }>;
          if (poRows.length === 0) {
            return {
              content: [{ type: "text" as const, text: `404: Purchase order "${po_id}" not found in ${store.tenant.orgName}.` }],
              isError: true,
            };
          }
          const items = (await sql`
            SELECT i.line_number, i.sku, p.name, i.qty, i.unit_cost_cents
            FROM purchase_order_items i
            JOIN inv_products p ON p.org_id = i.org_id AND p.sku = i.sku
            WHERE i.org_id = ${store.tenant.orgId} AND i.po_id = ${po_id}
            ORDER BY i.line_number ASC;
          `) as Array<Record<string, unknown>>;

          const po = poRows[0];
          const safeNotes = markUntrustedText(po.notes || "");
          const payload = {
            company: store.tenant.orgName,
            purchase_order: { ...po, notes: safeNotes, items },
          };
          return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
        });
      } catch (err: unknown) {
        const store = getStore();
        return {
          content: [{ type: "text" as const, text: `Failed to fetch PO: ${sanitizeErrorMessage(err, [store.env.DATABASE_URL])}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "create_purchase_order",
    {
      description:
        "Create a new purchase order for a supplier with one or more SKUs. POs >= $1,000 enter pending_approval for a manager; smaller POs are auto-approved. Renders the PoCard widget.",
      inputSchema: z.object({
        supplier_id: z.string().min(1).max(64).describe("Supplier ID (e.g. SUP-001)"),
        items: z
          .array(
            z.object({
              sku: z.string().min(1).max(64),
              qty: z.number().int().min(1).max(10000),
            })
          )
          .min(1)
          .max(25),
        notes: z.string().max(300).default("").describe("Optional PO notes"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: UI_URIS.poCard } },
    },
    async ({ supplier_id, items, notes }) => {
      const started = Date.now();
      try {
        const store = getStore();
        const access = enforceToolAccess(store.tenant, store.scopes, ["mcp:write"]);
        if (!access.ok) return { content: [{ type: "text" as const, text: access.error }], isError: true };
        const limitErr = await enforceWriteRateLimit(store);
        if (limitErr) return limitErr;

        const outcome = await withTenantDb(store.env, store.tenant, async (sql) => {
          const supRows = (await sql`
            SELECT supplier_id, name FROM suppliers WHERE org_id = ${store.tenant.orgId} AND supplier_id = ${supplier_id} LIMIT 1;
          `) as Array<{ supplier_id: string; name: string }>;
          if (supRows.length === 0) {
            return { error: `404: Supplier "${supplier_id}" not found in ${store.tenant.orgName}.` };
          }

          let totalCents = 0;
          const resolvedItems: Array<{ sku: string; name: string; qty: number; unit_cost_cents: number }> = [];
          for (const item of items) {
            const pRows = (await sql`
              SELECT sku, name, unit_cost_cents FROM inv_products WHERE org_id = ${store.tenant.orgId} AND sku = ${item.sku} LIMIT 1;
            `) as Array<{ sku: string; name: string; unit_cost_cents: number }>;
            if (pRows.length === 0) {
              return { error: `404: SKU "${item.sku}" not found in ${store.tenant.orgName}.` };
            }
            totalCents += pRows[0].unit_cost_cents * item.qty;
            resolvedItems.push({ sku: item.sku, name: pRows[0].name, qty: item.qty, unit_cost_cents: pRows[0].unit_cost_cents });
          }

          const poId = `PO-${crypto.randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()}`;
          const status = totalCents >= 100_000 ? "pending_approval" : "approved";
          const approvedBy = status === "approved" ? store.tenant.userId : null;

          await sql`
            INSERT INTO purchase_orders (org_id, po_id, supplier_id, status, total_cents, notes, created_by, approved_by)
            VALUES (${store.tenant.orgId}, ${poId}, ${supplier_id}, ${status}, ${totalCents}, ${notes}, ${store.tenant.userId}, ${approvedBy});
          `;
          for (let i = 0; i < resolvedItems.length; i++) {
            const line = resolvedItems[i];
            await sql`
              INSERT INTO purchase_order_items (org_id, po_id, line_number, sku, qty, unit_cost_cents)
              VALUES (${store.tenant.orgId}, ${poId}, ${i + 1}, ${line.sku}, ${line.qty}, ${line.unit_cost_cents});
            `;
          }

          return {
            company: store.tenant.orgName,
            purchase_order: {
              po_id: poId,
              supplier_id,
              supplier_name: supRows[0].name,
              status,
              total_cents: totalCents,
              items: resolvedItems,
            },
          };
        });

        if ("error" in outcome) {
          return { content: [{ type: "text" as const, text: String(outcome.error) }], isError: true };
        }
        await recordAuditLog(store.env, store.tenant, {
          toolName: "create_purchase_order",
          actionResult: "success",
          durationMs: Date.now() - started,
          detailsSummary: `created ${outcome.purchase_order.po_id} (${outcome.purchase_order.status})`,
        });
        return { content: [{ type: "text" as const, text: JSON.stringify(outcome, null, 2) }], structuredContent: outcome };
      } catch (err: unknown) {
        const store = getStore();
        return {
          content: [{ type: "text" as const, text: `Failed to create PO: ${sanitizeErrorMessage(err, [store.env.DATABASE_URL])}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "approve_purchase_order",
    {
      description:
        "Manager/Admin-only tool: approve a pending purchase order. Requires sealed confirmation (requestState + confirm_text=\"APPROVE\"). Renders PoCard.",
      inputSchema: z.object({
        po_id: z.string().min(1).max(64).describe("Purchase order ID to approve"),
        confirmation_token: z.string().max(1024).optional().describe("Sealed requestState token"),
        confirm_text: z.string().max(40).optional().describe('Type "APPROVE" to confirm'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: UI_URIS.poCard } },
    },
    async ({ po_id, confirmation_token, confirm_text }) => {
      const started = Date.now();
      try {
        const store = getStore();
        const access = enforceToolAccess(store.tenant, store.scopes, ["mcp:admin"], true);
        if (!access.ok) {
          await recordAuditLog(store.env, store.tenant, {
            toolName: "approve_purchase_order",
            actionResult: "denied",
            durationMs: Date.now() - started,
            detailsSummary: `non-admin attempted approve_purchase_order ${po_id}`,
          });
          return { content: [{ type: "text" as const, text: access.error }], isError: true };
        }

        const argsHash = await hashCanonicalArgs({ po_id });
        const confirmCtx = {
          orgId: store.tenant.orgId,
          userId: store.tenant.userId,
          toolName: "approve_purchase_order",
          argsHash,
          expectedConfirmText: "APPROVE",
        };
        if (!confirmation_token) {
          const requestState = await mintSealedConfirmation(store.env, confirmCtx, 300);
          return buildElicitationRequiredResult({
            message: `Confirm approval of Purchase Order ${po_id}. Type "APPROVE" to authorize spend.`,
            expectedConfirmText: "APPROVE",
            requestState,
            toolName: "approve_purchase_order",
          });
        }
        const verified = await verifySealedConfirmation(store.env, confirmation_token, confirmCtx, confirm_text);
        if (!verified.ok) return { content: [{ type: "text" as const, text: verified.error }], isError: true };

        const outcome = await withTenantDb(store.env, store.tenant, async (sql) => {
          const rows = (await sql`
            UPDATE purchase_orders
            SET status = 'approved', approved_by = ${store.tenant.userId}, updated_at = NOW()
            WHERE org_id = ${store.tenant.orgId} AND po_id = ${po_id}
            RETURNING po_id, supplier_id, status, total_cents;
          `) as Array<Record<string, unknown>>;
          if (rows.length === 0) return { error: `404: Purchase order "${po_id}" not found.` };
          const items = (await sql`
            SELECT sku, qty, unit_cost_cents FROM purchase_order_items
            WHERE org_id = ${store.tenant.orgId} AND po_id = ${po_id} ORDER BY line_number ASC;
          `) as Array<Record<string, unknown>>;
          return { company: store.tenant.orgName, purchase_order: { ...rows[0], items } };
        });

        if ("error" in outcome) return { content: [{ type: "text" as const, text: String(outcome.error) }], isError: true };
        await recordAuditLog(store.env, store.tenant, {
          toolName: "approve_purchase_order",
          actionResult: "success",
          durationMs: Date.now() - started,
          detailsSummary: `approved ${po_id}`,
        });
        return { content: [{ type: "text" as const, text: JSON.stringify(outcome, null, 2) }], structuredContent: outcome };
      } catch (err: unknown) {
        const store = getStore();
        return {
          content: [{ type: "text" as const, text: `Failed to approve PO: ${sanitizeErrorMessage(err, [store.env.DATABASE_URL])}` }],
          isError: true,
        };
      }
    }
  );

  // =========================================================================
  // EXTRA 1: DURABLE OBJECT PO DRAFTS (UserState: org:<orgId>:user:<userId>)
  // =========================================================================
  server.registerTool(
    "add_to_po_draft",
    {
      description: "Add a SKU and quantity to your per-user Purchase Order draft in UserState Durable Object.",
      inputSchema: z.object({
        sku: z.string().min(1).max(64).describe("Product SKU"),
        qty: z.number().int().min(1).max(10000).describe("Quantity to order"),
        supplier_id: z.string().max(64).optional().describe("Optional preferred supplier ID"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: UI_URIS.poCard } },
    },
    async ({ sku, qty, supplier_id }) => {
      try {
        const store = getStore();
        const access = enforceToolAccess(store.tenant, store.scopes, ["mcp:write"]);
        if (!access.ok) return { content: [{ type: "text" as const, text: access.error }], isError: true };
        const limitErr = await enforceWriteRateLimit(store);
        if (limitErr) return limitErr;

        const product = await withTenantDb(store.env, store.tenant, async (sql) => {
          const rows = (await sql`
            SELECT sku, supplier_id FROM inv_products WHERE org_id = ${store.tenant.orgId} AND sku = ${sku} LIMIT 1;
          `) as Array<{ sku: string; supplier_id: string }>;
          return rows[0] ?? null;
        });
        if (!product) {
          return { content: [{ type: "text" as const, text: `404: SKU "${sku}" not found in ${store.tenant.orgName}.` }], isError: true };
        }

        const draft = await getUserStateStub(store.env, store.tenant).addToPoDraft(sku, qty, supplier_id || product.supplier_id);
        const payload = { company: store.tenant.orgName, draft: { supplier_id: draft.supplierId, items: draft.items } };
        return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
      } catch (err: unknown) {
        const store = getStore();
        return {
          content: [{ type: "text" as const, text: `Failed to update PO draft: ${sanitizeErrorMessage(err, [store.env.DATABASE_URL])}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "view_po_draft",
    {
      description: "View your current Purchase Order draft stored in UserState Durable Object.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: UI_URIS.poCard } },
    },
    async () => {
      const store = getStore();
      const draft = await getUserStateStub(store.env, store.tenant).viewPoDraft();
      const payload = { company: store.tenant.orgName, draft: { supplier_id: draft.supplierId, items: draft.items } };
      return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
    }
  );

  server.registerTool(
    "submit_po_draft",
    {
      description:
        "Submit your UserState Durable Object PO draft into Neon as a real purchase_order, then clear the draft. Renders PoCard.",
      inputSchema: z.object({
        notes: z.string().max(300).default("").describe("Optional PO notes"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: UI_URIS.poCard } },
    },
    async ({ notes }) => {
      const started = Date.now();
      try {
        const store = getStore();
        const access = enforceToolAccess(store.tenant, store.scopes, ["mcp:write"]);
        if (!access.ok) return { content: [{ type: "text" as const, text: access.error }], isError: true };
        const limitErr = await enforceWriteRateLimit(store);
        if (limitErr) return limitErr;

        const stub = getUserStateStub(store.env, store.tenant);
        const draft = await stub.viewPoDraft();
        if (draft.items.length === 0) {
          return { content: [{ type: "text" as const, text: "Your PO draft is empty. Add items with add_to_po_draft first." }], isError: true };
        }

        const outcome = await withTenantDb(store.env, store.tenant, async (sql) => {
          let totalCents = 0;
          let resolvedSupplierId = draft.supplierId || "";
          const resolvedItems: Array<{ sku: string; name: string; qty: number; unit_cost_cents: number }> = [];
          for (const item of draft.items) {
            const pRows = (await sql`
              SELECT sku, name, supplier_id, unit_cost_cents FROM inv_products
              WHERE org_id = ${store.tenant.orgId} AND sku = ${item.sku} LIMIT 1;
            `) as Array<{ sku: string; name: string; supplier_id: string; unit_cost_cents: number }>;
            if (pRows.length === 0) return { error: `404: SKU "${item.sku}" not found.` };
            if (!resolvedSupplierId) resolvedSupplierId = pRows[0].supplier_id;
            totalCents += pRows[0].unit_cost_cents * item.qty;
            resolvedItems.push({ sku: item.sku, name: pRows[0].name, qty: item.qty, unit_cost_cents: pRows[0].unit_cost_cents });
          }

          const poId = `PO-${crypto.randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()}`;
          const status = totalCents >= 100_000 ? "pending_approval" : "approved";
          const approvedBy = status === "approved" ? store.tenant.userId : null;
          await sql`
            INSERT INTO purchase_orders (org_id, po_id, supplier_id, status, total_cents, notes, created_by, approved_by)
            VALUES (${store.tenant.orgId}, ${poId}, ${resolvedSupplierId}, ${status}, ${totalCents}, ${notes}, ${store.tenant.userId}, ${approvedBy});
          `;
          for (let i = 0; i < resolvedItems.length; i++) {
            const line = resolvedItems[i];
            await sql`
              INSERT INTO purchase_order_items (org_id, po_id, line_number, sku, qty, unit_cost_cents)
              VALUES (${store.tenant.orgId}, ${poId}, ${i + 1}, ${line.sku}, ${line.qty}, ${line.unit_cost_cents});
            `;
          }
          return {
            company: store.tenant.orgName,
            purchase_order: { po_id: poId, supplier_id: resolvedSupplierId, status, total_cents: totalCents, items: resolvedItems },
          };
        });

        if ("error" in outcome) return { content: [{ type: "text" as const, text: String(outcome.error) }], isError: true };
        await stub.clearPoDraft();
        await recordAuditLog(store.env, store.tenant, {
          toolName: "submit_po_draft",
          actionResult: "success",
          durationMs: Date.now() - started,
          detailsSummary: `submitted draft as ${outcome.purchase_order.po_id}`,
        });
        return { content: [{ type: "text" as const, text: JSON.stringify(outcome, null, 2) }], structuredContent: outcome };
      } catch (err: unknown) {
        const store = getStore();
        return {
          content: [{ type: "text" as const, text: `Failed to submit PO draft: ${sanitizeErrorMessage(err, [store.env.DATABASE_URL])}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "clear_po_draft",
    {
      description: 'Clear your per-user Purchase Order draft. Requires confirmation (requestState + confirm_text="CLEAR").',
      inputSchema: z.object({
        confirmation_token: z.string().max(1024).optional(),
        confirm_text: z.string().max(40).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ confirmation_token, confirm_text }) => {
      const store = getStore();
      const access = enforceToolAccess(store.tenant, store.scopes, ["mcp:write"]);
      if (!access.ok) return { content: [{ type: "text" as const, text: access.error }], isError: true };
      const argsHash = await hashCanonicalArgs({});
      const confirmCtx = {
        orgId: store.tenant.orgId,
        userId: store.tenant.userId,
        toolName: "clear_po_draft",
        argsHash,
        expectedConfirmText: "CLEAR",
      };
      if (!confirmation_token) {
        const requestState = await mintSealedConfirmation(store.env, confirmCtx, 300);
        return buildElicitationRequiredResult({
          message: 'Clear your PO draft? Type "CLEAR" to confirm.',
          expectedConfirmText: "CLEAR",
          requestState,
          toolName: "clear_po_draft",
        });
      }
      const verified = await verifySealedConfirmation(store.env, confirmation_token, confirmCtx, confirm_text);
      if (!verified.ok) return { content: [{ type: "text" as const, text: verified.error }], isError: true };
      await getUserStateStub(store.env, store.tenant).clearPoDraft();
      return { content: [{ type: "text" as const, text: "PO draft cleared." }], structuredContent: { cleared: true } };
    }
  );

  // =========================================================================
  // EXTRA 2: QUEUE CSV BULK STOCK IMPORTS (EVENTS_QUEUE + DLQ)
  // =========================================================================
  server.registerTool(
    "bulk_import_stock",
    {
      description:
        "Queue an asynchronous CSV stock count or supplier price-list import (columns: sku,delta_qty,reason[,unit_cost_cents]). Returns import_id immediately.",
      inputSchema: z.object({
        csv: z.string().min(3).max(50_000).describe("CSV rows: sku,delta_qty,reason[,unit_cost_cents]"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ csv }) => {
      try {
        const store = getStore();
        const access = enforceToolAccess(store.tenant, store.scopes, ["mcp:write"]);
        if (!access.ok) return { content: [{ type: "text" as const, text: access.error }], isError: true };
        const limitErr = await enforceWriteRateLimit(store);
        if (limitErr) return limitErr;

        const res = await startBulkStockImport(store.env, store.tenant, csv);
        return { content: [{ type: "text" as const, text: JSON.stringify(res, null, 2) }], structuredContent: res };
      } catch (err: unknown) {
        const store = getStore();
        return {
          content: [{ type: "text" as const, text: `Bulk import failed: ${sanitizeErrorMessage(err, [store.env.DATABASE_URL])}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "get_import_status",
    {
      description: "Check the status of a bulk stock import (rows_done, rows_failed, error_summary_json).",
      inputSchema: z.object({
        import_id: z.string().min(1).max(64).describe("Import ID returned by bulk_import_stock"),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ import_id }) => {
      try {
        const store = getStore();
        const status = await getImportStatusForUser(store.env, store.tenant, import_id);
        if (!status) {
          return { content: [{ type: "text" as const, text: `404: Import "${import_id}" not found.` }], isError: true };
        }
        return { content: [{ type: "text" as const, text: JSON.stringify(status, null, 2) }], structuredContent: status };
      } catch (err: unknown) {
        const store = getStore();
        return {
          content: [{ type: "text" as const, text: `Failed to check import: ${sanitizeErrorMessage(err, [store.env.DATABASE_URL])}` }],
          isError: true,
        };
      }
    }
  );

  // =========================================================================
  // EXTRA 3: PGVECTOR SEMANTIC SEARCH (Cites source & line or abstains)
  // =========================================================================
  server.registerTool(
    "search_supplier_terms",
    {
      description:
        "Semantic search (pgvector + Workers AI bge-m3) over the signed-in company's supplier terms, return policies, and reorder rules. Always cites source_title and line_ref, or abstains if similarity is below threshold.",
      inputSchema: z.object({
        query: z.string().min(2).max(400).describe("Natural-language question about supplier terms, returns, lead times, or reorder rules"),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ query }) => {
      try {
        const store = getStore();
        const access = enforceToolAccess(store.tenant, store.scopes, ["mcp:read"]);
        if (!access.ok) return { content: [{ type: "text" as const, text: access.error }], isError: true };

        // Ensure supplier_docs embeddings match active embedder (bge-m3 in prod, deterministic in test)
        if (store.env.AI && store.env.USE_TEST_EMBEDDER !== "true" && store.env.SETTINGS_KV) {
          const kvKey = `org:${store.tenant.orgId}:bge_m3_docs_ready_v1`;
          const ready = await store.env.SETTINGS_KV.get(kvKey);
          if (!ready) {
            await withTenantDb(store.env, store.tenant, async (sql) => {
              const docs = (await sql`
                SELECT doc_id, source_title, content FROM supplier_docs WHERE org_id = ${store.tenant.orgId};
              `) as Array<{ doc_id: string; source_title: string; content: string }>;
              for (const d of docs) {
                const v = await embed(`${d.source_title} ${d.content}`, store.env);
                await sql`
                  UPDATE supplier_docs SET embedding = ${toPgVector(v)}::vector
                  WHERE org_id = ${store.tenant.orgId} AND doc_id = ${d.doc_id};
                `;
              }
            });
            await store.env.SETTINGS_KV.put(kvKey, "1");
          }
        }

        const queryVec = await embed(query, store.env);
        const pgVec = toPgVector(queryVec);
        const SIMILARITY_THRESHOLD = 0.42;

        return await withTenantDb(store.env, store.tenant, async (sql) => {
          const matches = (await sql`
            SELECT doc_id, source_title, line_ref, content,
                   (1 - (embedding <=> ${pgVec}::vector))::FLOAT AS similarity
            FROM supplier_docs
            WHERE org_id = ${store.tenant.orgId} AND embedding IS NOT NULL
            ORDER BY embedding <=> ${pgVec}::vector ASC
            LIMIT 3;
          `) as Array<{ doc_id: string; source_title: string; line_ref: string; content: string; similarity: number }>;

          const best = matches[0];
          if (!best || best.similarity < SIMILARITY_THRESHOLD) {
            const abstainPayload = {
              company: store.tenant.orgName,
              abstained: true,
              reason: "No supplier document matched with sufficient confidence.",
              top_similarity: best ? Number(best.similarity.toFixed(3)) : 0,
              citations: [],
            };
            return {
              content: [{ type: "text" as const, text: JSON.stringify(abstainPayload, null, 2) }],
              structuredContent: abstainPayload,
            };
          }

          const passing = matches.filter((m) => m.similarity >= SIMILARITY_THRESHOLD);
          const payload = {
            company: store.tenant.orgName,
            abstained: false,
            citations: passing.map((m) => ({
              doc_id: m.doc_id,
              source_title: m.source_title,
              line_ref: m.line_ref,
              similarity: Number(m.similarity.toFixed(3)),
              excerpt: m.content,
            })),
          };
          return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
        });
      } catch (err: unknown) {
        const store = getStore();
        return {
          content: [{ type: "text" as const, text: `Semantic search failed: ${sanitizeErrorMessage(err, [store.env.DATABASE_URL])}` }],
          isError: true,
        };
      }
    }
  );

  // =========================================================================
  // ADMIN AUDIT LOGS
  // =========================================================================
  server.registerTool(
    "list_audit_logs",
    {
      description: "Admin-only tool: inspect recent structured security audit log entries for the signed-in company.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(50).default(20),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ limit }) => {
      try {
        const store = getStore();
        const access = enforceToolAccess(store.tenant, store.scopes, ["mcp:admin"], true);
        if (!access.ok) return { content: [{ type: "text" as const, text: access.error }], isError: true };
        const payload = await listAuditLogsForTenant(store.env, store.tenant, limit);
        return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
      } catch (err: unknown) {
        const store = getStore();
        return {
          content: [{ type: "text" as const, text: `Failed to list audit logs: ${sanitizeErrorMessage(err, [store.env.DATABASE_URL])}` }],
          isError: true,
        };
      }
    }
  );

  return server;
}

const server = createInventoryServer();
const mcpHandler = createMcpHandler(() => server);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;
    const secret = env.BETTER_AUTH_SECRET || DEFAULT_SECRET;

    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers":
        "Content-Type, Authorization, Accept, X-Requested-With, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
    };

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });

    const authRes = await handleOAuthRoutes(request, env.DB, secret, origin, corsHeaders, {
      stepLabel: "Step 21 · Stockroom Inventory Capstone",
      footerText: "Stockroom Inventory · OAuth 2.1 + PKCE",
    });
    if (authRes) return authRes;

    if (isMcpRequestPath(request, url)) {
      const authHeader = request.headers.get("Authorization");
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return new Response(JSON.stringify({ error: "unauthorized", error_description: "Bearer token required" }), {
          status: 401,
          headers: {
            ...corsHeaders,
            "Content-Type": "application/json",
            "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
          },
        });
      }

      const token = authHeader.slice(7).trim();
      const tokenCheck = await verifyAccessTokenStrict(token, secret, origin);
      if (!tokenCheck.ok) {
        return new Response(
          JSON.stringify({ error: tokenCheck.error, error_description: tokenCheck.error_description }),
          {
            status: 401,
            headers: {
              ...corsHeaders,
              "Content-Type": "application/json",
              "WWW-Authenticate": `Bearer error="${tokenCheck.error}", resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
            },
          }
        );
      }

      const tenant = await resolveTenantContext(env, tokenCheck.claims);
      if (!tenant) {
        return new Response(JSON.stringify({ error: "forbidden", error_description: "User is no longer a member of this organization." }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      let calledToolName: string | undefined;
      if (request.method === "POST") {
        try {
          const cloned = request.clone();
          const body = (await cloned.json()) as { method?: string; params?: Record<string, unknown> };
          if (body.method === "tools/call" && typeof body.params?.name === "string") {
            calledToolName = body.params.name;
          }
        } catch {}
      }

      const traceId = createTraceId();
      const startedAt = Date.now();
      const response = await requestStorage.run({ env, tenant, scopes: tokenCheck.scopes }, () =>
        invokeMcpWithCompat(request, env, ctx, corsHeaders, mcpHandler, {
          service: "learn-mcp-step-21",
          user: tenant.email,
          company: tenant.orgName,
          role: tenant.role,
        })
      );

      if (calledToolName) {
        logToolCall({
          traceId,
          tool: calledToolName,
          orgId: tenant.orgId,
          userId: tenant.userId,
          durationMs: Date.now() - startedAt,
          result: response.status >= 400 ? "error" : "ok",
          errorType: response.status >= 400 ? `HTTP_${response.status}` : undefined,
        });
      }
      return response;
    }

    if (url.pathname === "/") {
      return new Response(
        JSON.stringify(
          {
            status: "ok",
            service: "learn-mcp-step-21",
            description: "Stockroom Inventory Capstone: Multi-tenant Inventory & Purchasing MCP App (DO drafts, Queue CSV imports, pgvector supplier terms)",
            endpoint: "/mcp",
            queues: ["learn-mcp-step-21-events", "learn-mcp-step-21-events-dlq"],
            durable_objects: ["UserState (org:<orgId>:user:<userId>)"],
            ui_resources: Object.values(UI_URIS),
            tools: [
              "list_stock",
              "get_inventory_kpis",
              "list_suppliers",
              "open_reorder_form",
              "adjust_stock",
              "get_purchase_order",
              "create_purchase_order",
              "approve_purchase_order",
              "add_to_po_draft",
              "view_po_draft",
              "submit_po_draft",
              "clear_po_draft",
              "bulk_import_stock",
              "get_import_status",
              "search_supplier_terms",
              "list_audit_logs",
            ],
          },
          null,
          2
        ),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    return new Response("Not Found", { status: 404, headers: corsHeaders });
  },

  async queue(batch: MessageBatch<InvImportQueueMessage>, env: Env): Promise<void> {
    await handleImportQueueBatch(batch, env);
  },
};
