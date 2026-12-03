import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { embed, toPgVector, type EmbedEnv } from "./embeddings";
import { companyPlaybookUri, createTenantSkillsExtension, listTenantSkills, readTenantSkill } from "./skills";
import {
  resolveTenantContext,
  tenantKey,
  withTenantDb,
  type TenantContext,
  type TenantEnv,
  type TokenClaims,
} from "./tenant";
import { ORDERS_TABLE_HTML, SALES_CHART_HTML, ORDER_FORM_HTML } from "./widgets/generated";

export const RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";

export const UI_URIS = {
  ordersTable: "ui://widgets/orders-table.html",
  salesChart: "ui://widgets/sales-chart.html",
  orderForm: "ui://widgets/order-form.html",
} as const;

export interface Env extends TenantEnv, EmbedEnv {
  DB: D1Database;
  SETTINGS_KV?: KVNamespace;
  AI?: Ai;
  USE_TEST_EMBEDDER?: string;
  DATABASE_URL: string;
  ENTERPRISE_DATABASE_URL?: string;
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_URL?: string;
  HYPERDRIVE?: { connectionString: string };
  HYPERDRIVE_ENTERPRISE?: { connectionString: string };
}

export interface RequestStore {
  env: Env;
  tenant: TenantContext;
}

export const requestStorage = new AsyncLocalStorage<RequestStore>();

function getStore(): RequestStore {
  const store = requestStorage.getStore();
  if (!store) {
    throw new Error("Request store not available in current execution context");
  }
  return store;
}

export async function forTenant<T>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fn: (sql: any) => Promise<T>,
  connectionStringOverride?: string
): Promise<T> {
  const store = getStore();
  return withTenantDb(store.env, store.tenant, fn, connectionStringOverride);
}

const DEFAULT_SECRET = "learn-mcp-bootcamp-secret-key-32-chars-long!!";

async function getCryptoKey(secret: string): Promise<CryptoKey> {
  const enc = new TextEncoder();
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

function base64UrlEncode(data: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < data.byteLength; i++) binary += String.fromCharCode(data[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(str: string): Uint8Array<ArrayBuffer> {
  let padded = str.replace(/-/g, "+").replace(/_/g, "/");
  while (padded.length % 4) padded += "=";
  const binary = atob(padded);
  const buf = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export async function createAccessToken(payload: TokenClaims & { exp?: number }, secret: string): Promise<string> {
  const header = { alg: "HS256", typ: "JWT" };
  const exp = payload.exp || Math.floor(Date.now() / 1000) + 86400;
  const fullPayload = { ...payload, exp };
  const enc = new TextEncoder();
  const dataToSign = `${base64UrlEncode(enc.encode(JSON.stringify(header)))}.${base64UrlEncode(enc.encode(JSON.stringify(fullPayload)))}`;
  const key = await getCryptoKey(secret);
  const signature = await crypto.subtle.sign("HMAC", key, enc.encode(dataToSign));
  return `${dataToSign}.${base64UrlEncode(new Uint8Array(signature))}`;
}

export async function verifyAccessToken(token: string, secret: string): Promise<TokenClaims | null> {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [headerB64, payloadB64, sigB64] = parts;
    const key = await getCryptoKey(secret);
    const enc = new TextEncoder();
    const isValid = await crypto.subtle.verify("HMAC", key, base64UrlDecode(sigB64), enc.encode(`${headerB64}.${payloadB64}`));
    if (!isValid) return null;
    const payload = JSON.parse(new TextDecoder().decode(base64UrlDecode(payloadB64))) as TokenClaims & { exp?: number };
    if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) return null;
    if (!payload.userId || !payload.orgId) return null;
    return { userId: payload.userId, orgId: payload.orgId, email: payload.email || "", name: payload.name || "" };
  } catch {
    return null;
  }
}

function escapeHtml(val: string): string {
  return val
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getSimilarityThreshold(env: EmbedEnv): number {
  return env.USE_TEST_EMBEDDER === "true" || !env.AI ? 0.35 : 0.52;
}

const DEFAULT_UI_META = {
  ui: {
    prefersBorder: false,
    csp: {
      connectDomains: [] as string[],
      resourceDomains: [] as string[],
    },
  },
};

function createSalesAppServer(): McpServer {
  const server = new McpServer({
    name: "Stockroom Skills over MCP Server (Step 10)",
    version: "1.0.0",
  });

  // Attach Skills over MCP extension (io.modelcontextprotocol/skills)
  const skillsExt = createTenantSkillsExtension(() => getStore());
  skillsExt.attach(server);

  // =========================================================================
  // UI RESOURCES (ui://widgets/*.html)
  // =========================================================================
  server.registerResource(
    "Orders Table",
    UI_URIS.ordersTable,
    {
      description: "Interactive React orders table with search, status pills, and cursor pagination.",
      mimeType: RESOURCE_MIME_TYPE,
      _meta: DEFAULT_UI_META,
    },
    async () => ({
      contents: [
        { uri: UI_URIS.ordersTable, mimeType: RESOURCE_MIME_TYPE, text: ORDERS_TABLE_HTML, _meta: DEFAULT_UI_META },
      ],
    })
  );

  server.registerResource(
    "Sales Chart",
    UI_URIS.salesChart,
    {
      description: "Interactive React sales analytics chart with KPI cards and product/customer/monthly tabs.",
      mimeType: RESOURCE_MIME_TYPE,
      _meta: DEFAULT_UI_META,
    },
    async () => ({
      contents: [
        { uri: UI_URIS.salesChart, mimeType: RESOURCE_MIME_TYPE, text: SALES_CHART_HTML, _meta: DEFAULT_UI_META },
      ],
    })
  );

  server.registerResource(
    "Order Form",
    UI_URIS.orderForm,
    {
      description: "Interactive React order-entry form that submits orders via create_order.",
      mimeType: RESOURCE_MIME_TYPE,
      _meta: DEFAULT_UI_META,
    },
    async () => ({
      contents: [
        { uri: UI_URIS.orderForm, mimeType: RESOURCE_MIME_TYPE, text: ORDER_FORM_HTML, _meta: DEFAULT_UI_META },
      ],
    })
  );

  // =========================================================================
  // SKILLS TOOLS (list_skills, get_skill — standard MCP fallback for Claude/ChatGPT)
  // =========================================================================
  server.registerTool(
    "list_skills",
    {
      description:
        "List the skills available for the authenticated company (the shared monthly-sales-review playbook and the caller's per-company company-playbook). Use get_skill to load a skill's instructions.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const store = getStore();
        const skills = await listTenantSkills(store.env, store.tenant);
        const payload = {
          company: store.tenant.orgName,
          cacheScope: "private",
          skills: skills.map((s) => ({
            uri: s.uri,
            name: s.frontmatter.name,
            description: s.frontmatter.description,
            digest: Array.isArray(s.resources) ? s.resources[0]?.digest : undefined,
          })),
        };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
          structuredContent: payload,
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `Failed to list skills: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "get_skill",
    {
      description:
        "Load a skill's full markdown playbook by name ('monthly-sales-review' or 'company-playbook') or skill:// URI for the authenticated company. Cross-tenant URIs are refused.",
      inputSchema: z.object({
        name_or_uri: z
          .string()
          .min(1)
          .max(200)
          .describe("Skill name ('monthly-sales-review' or 'company-playbook') or skill:// URI"),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ name_or_uri }) => {
      try {
        const store = getStore();
        const skill = await readTenantSkill(store.env, store.tenant, name_or_uri);
        if (!skill) {
          return {
            content: [
              {
                type: "text" as const,
                text: `404/403: Skill "${name_or_uri}" was not found or is not accessible for ${store.tenant.orgName}.`,
              },
            ],
            isError: true,
          };
        }
        const payload = {
          company: store.tenant.orgName,
          cacheScope: "private",
          ...skill,
        };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
          structuredContent: payload,
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `Failed to load skill: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        };
      }
    }
  );

  // =========================================================================
  // TOOL 1: update_company_playbook (ADMIN ONLY)
  // =========================================================================
  server.registerTool(
    "update_company_playbook",
    {
      description:
        "Update the authenticated company's playbook data (sales target, product terms, sign-off steps) stored in Neon under forced RLS. Admin only. Updating changes the company-playbook skill digest so clients re-approve it.",
      inputSchema: z.object({
        sales_target: z.string().min(3).max(300).optional().describe("Company revenue/sales target (max 300 chars)"),
        product_terms: z.string().min(3).max(300).optional().describe("Product discount/payment terms (max 300 chars)"),
        signoff_steps: z.string().min(3).max(300).optional().describe("Required sign-off/approval steps (max 300 chars)"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ sales_target, product_terms, signoff_steps }) => {
      try {
        const store = getStore();
        if (store.tenant.role !== "admin") {
          return {
            content: [{ type: "text" as const, text: "403 Forbidden: Only company admins can update the company playbook." }],
            isError: true,
          };
        }

        if (!sales_target && !product_terms && !signoff_steps) {
          return {
            content: [{ type: "text" as const, text: "Validation failed: Provide at least one field (sales_target, product_terms, or signoff_steps)." }],
            isError: true,
          };
        }

        return await forTenant(async (sql) => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const existingRows = (await sql`
            SELECT sales_target, product_terms, signoff_steps
            FROM company_playbooks
            WHERE org_id = ${store.tenant.orgId};
          `) as any[];

          const cur = existingRows[0] || {
            sales_target: "Standard monthly revenue target.",
            product_terms: "Standard Net 30 terms.",
            signoff_steps: "Manager approval for non-standard discounts.",
          };

          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const updated = (await sql`
            INSERT INTO company_playbooks (org_id, sales_target, product_terms, signoff_steps, updated_at)
            VALUES (
              ${store.tenant.orgId},
              ${sales_target ?? cur.sales_target},
              ${product_terms ?? cur.product_terms},
              ${signoff_steps ?? cur.signoff_steps},
              NOW()
            )
            ON CONFLICT (org_id) DO UPDATE SET
              sales_target = EXCLUDED.sales_target,
              product_terms = EXCLUDED.product_terms,
              signoff_steps = EXCLUDED.signoff_steps,
              updated_at = NOW()
            RETURNING sales_target, product_terms, signoff_steps, updated_at::TEXT AS updated_at;
          `) as any[];

          const payload = {
            success: true,
            company: store.tenant.orgName,
            skill_uri: companyPlaybookUri(store.tenant.orgId),
            playbook: updated[0],
          };
          return {
            content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
            structuredContent: payload,
          };
        });
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `Failed to update playbook: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        };
      }
    }
  );

  // =========================================================================
  // WIDGET-LINKED TOOLS: list_orders, get_sales_summary, open_order_form
  // =========================================================================
  server.registerTool(
    "list_orders",
    {
      description:
        "Show an interactive Orders Table widget of sales orders for the authenticated company (max 50 rows/page, currency USD/EUR).",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(50).default(10).describe("Maximum orders per page (1-50)"),
        cursor: z.string().optional().describe("Opaque pagination cursor"),
        from_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Start date (YYYY-MM-DD)"),
        to_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("End date (YYYY-MM-DD)"),
        customer_id: z.string().optional().describe("Filter by customer ID"),
        product_id: z.string().optional().describe("Filter by product ID"),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: UI_URIS.ordersTable } },
    },
    async ({ limit, cursor, from_date, to_date, customer_id, product_id }) => {
      try {
        const store = getStore();
        const orgId = store.tenant.orgId;
        return await forTenant(async (sql) => {
          let cursorDate: string | null = null;
          let cursorId: string | null = null;
          if (cursor) {
            const parts = cursor.split(":");
            if (parts.length === 2) {
              cursorDate = parts[0];
              cursorId = parts[1];
            }
          }
          const fetchLimit = limit + 1;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          let rows: any[] = [];
          if (product_id) {
            rows = (await sql`
              SELECT o.order_id, o.order_date::TEXT AS order_date, o.status, c.customer_id,
                c.name AS customer_name, c.email AS customer_email, c.city AS customer_city,
                COUNT(oi.line_number)::INT AS item_count,
                COALESCE(SUM(oi.line_total), 0)::NUMERIC(10,2) AS total_amount
              FROM orders o
              JOIN customers c ON o.customer_id = c.customer_id AND o.org_id = c.org_id
              JOIN order_items oi ON o.order_id = oi.order_id AND o.org_id = oi.org_id
              WHERE o.org_id = ${orgId} AND oi.product_id = ${product_id}
                AND (${from_date ?? null}::DATE IS NULL OR o.order_date >= ${from_date ?? null}::DATE)
                AND (${to_date ?? null}::DATE IS NULL OR o.order_date <= ${to_date ?? null}::DATE)
                AND (${customer_id ?? null}::TEXT IS NULL OR o.customer_id = ${customer_id ?? null})
                AND (${cursorDate}::DATE IS NULL OR (o.order_date, o.order_id) < (${cursorDate}::DATE, ${cursorId}))
              GROUP BY o.order_id, o.order_date, o.status, c.customer_id, c.name, c.email, c.city
              ORDER BY o.order_date DESC, o.order_id DESC LIMIT ${fetchLimit};
            `) as unknown[];
          } else {
            rows = (await sql`
              SELECT o.order_id, o.order_date::TEXT AS order_date, o.status, c.customer_id,
                c.name AS customer_name, c.email AS customer_email, c.city AS customer_city,
                COUNT(oi.line_number)::INT AS item_count,
                COALESCE(SUM(oi.line_total), 0)::NUMERIC(10,2) AS total_amount
              FROM orders o
              JOIN customers c ON o.customer_id = c.customer_id AND o.org_id = c.org_id
              JOIN order_items oi ON o.order_id = oi.order_id AND o.org_id = oi.org_id
              WHERE o.org_id = ${orgId}
                AND (${from_date ?? null}::DATE IS NULL OR o.order_date >= ${from_date ?? null}::DATE)
                AND (${to_date ?? null}::DATE IS NULL OR o.order_date <= ${to_date ?? null}::DATE)
                AND (${customer_id ?? null}::TEXT IS NULL OR o.customer_id = ${customer_id ?? null})
                AND (${cursorDate}::DATE IS NULL OR (o.order_date, o.order_id) < (${cursorDate}::DATE, ${cursorId}))
              GROUP BY o.order_id, o.order_date, o.status, c.customer_id, c.name, c.email, c.city
              ORDER BY o.order_date DESC, o.order_id DESC LIMIT ${fetchLimit};
            `) as unknown[];
          }

          const hasMore = rows.length > limit;
          const returnedOrders = hasMore ? rows.slice(0, limit) : rows;
          const last = returnedOrders[returnedOrders.length - 1];
          const nextCursor = hasMore && last ? `${last.order_date}:${last.order_id}` : null;

          const payload = {
            company: store.tenant.orgName,
            tier: store.tenant.tier,
            pagination: { limit, returned: returnedOrders.length, has_more: hasMore, next_cursor: nextCursor },
            orders: returnedOrders,
          };
          return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
        });
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `Failed to list orders: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "get_sales_summary",
    {
      description: "Show an interactive Sales Chart widget with revenue KPIs and breakdowns (max 50 rows per dimension).",
      inputSchema: z.object({
        group_by: z.enum(["by_month", "by_product", "by_customer", "all"]).default("all"),
        limit: z.number().int().min(1).max(50).default(10),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: UI_URIS.salesChart } },
    },
    async ({ group_by, limit }) => {
      try {
        const store = getStore();
        const orgId = store.tenant.orgId;
        return await forTenant(async (sql) => {
          const summaryData: Record<string, unknown> = {};
          if (group_by === "all" || group_by === "by_month") {
            summaryData.monthly_revenue = await sql`
              SELECT TO_CHAR(DATE_TRUNC('month', o.order_date), 'YYYY-MM') AS month,
                COUNT(DISTINCT o.order_id)::INT AS order_count,
                COALESCE(SUM(oi.line_total), 0)::NUMERIC(10,2) AS gross_revenue
              FROM orders o JOIN order_items oi ON o.order_id = oi.order_id AND o.org_id = oi.org_id
              WHERE o.org_id = ${orgId} GROUP BY DATE_TRUNC('month', o.order_date) ORDER BY month DESC LIMIT ${limit};
            `;
          }
          if (group_by === "all" || group_by === "by_product") {
            summaryData.top_products = await sql`
              SELECT p.product_id, p.name AS product_name, c.name AS category_name,
                SUM(oi.quantity)::INT AS total_units_sold, SUM(oi.line_total)::NUMERIC(10,2) AS total_revenue
              FROM products p
              JOIN categories c ON p.category_id = c.category_id AND p.org_id = c.org_id
              JOIN order_items oi ON p.product_id = oi.product_id AND p.org_id = oi.org_id
              WHERE p.org_id = ${orgId} GROUP BY p.product_id, p.name, c.name ORDER BY total_revenue DESC LIMIT ${limit};
            `;
          }
          if (group_by === "all" || group_by === "by_customer") {
            summaryData.top_customers = await sql`
              SELECT c.customer_id, c.name AS customer_name, c.city,
                COUNT(DISTINCT o.order_id)::INT AS total_orders, SUM(oi.line_total)::NUMERIC(10,2) AS lifetime_spend
              FROM customers c
              JOIN orders o ON c.customer_id = o.customer_id AND c.org_id = o.org_id
              JOIN order_items oi ON o.order_id = oi.order_id AND o.org_id = oi.org_id
              WHERE c.org_id = ${orgId} GROUP BY c.customer_id, c.name, c.city ORDER BY lifetime_spend DESC LIMIT ${limit};
            `;
          }
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const overallTotals = (await sql`
            SELECT COUNT(DISTINCT o.order_id)::INT AS total_orders,
              COUNT(DISTINCT o.customer_id)::INT AS total_customers,
              COALESCE(SUM(oi.quantity), 0)::INT AS total_units_sold,
              COALESCE(SUM(oi.line_total), 0)::NUMERIC(10,2) AS gross_revenue
            FROM orders o JOIN order_items oi ON o.order_id = oi.order_id AND o.org_id = oi.org_id
            WHERE o.org_id = ${orgId};
          `) as any[];

          const payload = {
            company: store.tenant.orgName,
            tier: store.tenant.tier,
            executive_overview: overallTotals[0] || {},
            breakdowns: summaryData,
          };
          return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
        });
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `Failed to retrieve sales summary: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "open_order_form",
    {
      description: "Open an interactive Order Entry Form widget pre-populated with the company's customers and products.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: UI_URIS.orderForm } },
    },
    async () => {
      const store = getStore();
      return await forTenant(async (sql) => {
        const customers = await sql`SELECT customer_id, name, city FROM customers WHERE org_id = ${store.tenant.orgId} ORDER BY name ASC;`;
        const products = await sql`SELECT product_id, name, catalog_price::TEXT AS catalog_price FROM products WHERE org_id = ${store.tenant.orgId} ORDER BY name ASC;`;
        const payload = { company: store.tenant.orgName, customers, products };
        return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
      });
    }
  );

  server.registerTool(
    "create_order",
    {
      description: "Create and record a new sales order (1-50 line items, quantity 1-1000 each) for the authenticated company.",
      inputSchema: z.object({
        customer_id: z.string().min(1),
        order_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        items: z.array(z.object({ product_id: z.string().min(1), quantity: z.number().int().min(1).max(1000) })).min(1).max(50),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer_id, order_date, items }) => {
      try {
        const store = getStore();
        const orgId = store.tenant.orgId;
        const targetDate = order_date || new Date().toISOString().slice(0, 10);
        return await forTenant(async (sql) => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const customerCheck = (await sql`SELECT customer_id, name, email, city FROM customers WHERE org_id = ${orgId} AND customer_id = ${customer_id};`) as any[];
          if (customerCheck.length === 0) {
            return { content: [{ type: "text" as const, text: `Validation failed: Customer "${customer_id}" not found.` }], isError: true };
          }
          const customer = customerCheck[0];
          const productIds = items.map((i) => i.product_id);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const products = (await sql`SELECT product_id, name, catalog_price FROM products WHERE org_id = ${orgId} AND product_id = ANY(${productIds});`) as any[];
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const productMap = new Map<string, any>(products.map((p) => [p.product_id, p]));
          for (const item of items) {
            if (!productMap.has(item.product_id)) {
              return { content: [{ type: "text" as const, text: `Validation failed: Product "${item.product_id}" not found.` }], isError: true };
            }
          }
          const orderId = `ORD-${Date.now().toString().slice(-4)}-${Math.floor(1000 + Math.random() * 9000)}`;
          await sql`INSERT INTO orders (org_id, order_id, customer_id, order_date, status) VALUES (${orgId}, ${orderId}, ${customer_id}, ${targetDate}::DATE, 'completed');`;
          let lineNumber = 1;
          let calculatedTotal = 0;
          const insertedItems: Array<Record<string, unknown>> = [];
          for (const item of items) {
            const prod = productMap.get(item.product_id)!;
            const unitPrice = parseFloat(prod.catalog_price);
            const lineTotal = unitPrice * item.quantity;
            calculatedTotal += lineTotal;
            await sql`INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price) VALUES (${orgId}, ${orderId}, ${lineNumber}, ${item.product_id}, ${item.quantity}, ${unitPrice});`;
            insertedItems.push({ line_number: lineNumber, product_id: item.product_id, product_name: prod.name, quantity: item.quantity, unit_price: unitPrice.toFixed(2), line_total: lineTotal.toFixed(2) });
            lineNumber++;
          }
          const payload = { success: true, order: { order_id: orderId, org_id: orgId, order_date: targetDate, status: "completed", customer, items: insertedItems, order_total: calculatedTotal.toFixed(2) } };
          return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
        });
      } catch (err: unknown) {
        return { content: [{ type: "text" as const, text: `Order creation failed: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "search_sales_policy",
    {
      description: "Search company sales policies by meaning using pgvector. Cite document_id and line, or abstain if not covered.",
      inputSchema: z.object({ query: z.string().min(2).max(500) }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ query }) => {
      const store = getStore();
      const queryVec = toPgVector(await embed(query, store.env));
      const threshold = getSimilarityThreshold(store.env);
      return await forTenant(async (sql) => {
        const rows = (await sql`
          SELECT document_id, line, content, ROUND((1 - (embedding <=> ${queryVec}::vector))::NUMERIC, 4)::FLOAT AS similarity
          FROM policy_passages ORDER BY embedding <=> ${queryVec}::vector ASC LIMIT 3;
        `) as Array<{ document_id: string; line: number; content: string; similarity: number }>;
        const topSim = rows[0]?.similarity ?? 0;
        if (rows.length === 0 || topSim < threshold) {
          const payload = { company: store.tenant.orgName, abstained: true, threshold, top_similarity: topSim, passages: [] };
          return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
        }
        const payload = { company: store.tenant.orgName, abstained: false, threshold, passages: rows };
        return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
      });
    }
  );

  server.registerTool(
    "find_products",
    {
      description: "Find products by meaning or exact SKU.",
      inputSchema: z.object({ query: z.string().min(2).max(500), limit: z.number().int().min(1).max(10).default(5) }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ query, limit }) => {
      const store = getStore();
      const queryVec = toPgVector(await embed(query, store.env));
      const likePattern = `%${query.trim()}%`;
      return await forTenant(async (sql) => {
        const rows = (await sql`
          SELECT product_id, name, description, catalog_price::TEXT AS catalog_price,
            CASE WHEN product_id ILIKE ${likePattern} OR name ILIKE ${likePattern} THEN 1.0
                 WHEN description_embedding IS NOT NULL THEN ROUND((1 - (description_embedding <=> ${queryVec}::vector))::NUMERIC, 4)::FLOAT
                 ELSE 0.0 END AS score
          FROM products WHERE org_id = ${store.tenant.orgId}
            AND (description_embedding IS NOT NULL OR product_id ILIKE ${likePattern} OR name ILIKE ${likePattern})
          ORDER BY score DESC LIMIT ${limit};
        `) as Array<Record<string, unknown>>;
        const payload = { company: store.tenant.orgName, query, products: rows };
        return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
      });
    }
  );

  server.registerTool(
    "list_my_companies",
    {
      description: "List all companies the signed-in user belongs to.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const store = getStore();
      const rows = await store.env.DB.prepare(
        `SELECT o.id as org_id, o.name, o.slug, m.role FROM member m JOIN organization o ON m.organizationId = o.id WHERE m.userId = ? ORDER BY o.name ASC`
      )
        .bind(store.tenant.userId)
        .all<{ org_id: string; name: string; slug: string; role: string }>();
      const payload = {
        current_user: store.tenant.email,
        active_company: { org_id: store.tenant.orgId, name: store.tenant.orgName, role: store.tenant.role, tier: store.tenant.tier },
        companies: (rows.results || []).map((c) => ({ ...c, active_in_this_connection: c.org_id === store.tenant.orgId })),
      };
      return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
    }
  );

  server.registerTool(
    "get_company_settings",
    {
      description: "Retrieve per-company settings.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const store = getStore();
      const kvKey = tenantKey(store.tenant, "settings");
      if (store.env.SETTINGS_KV) {
        const cached = await store.env.SETTINGS_KV.get(kvKey, "json");
        if (cached && typeof cached === "object") {
          const payload = { company: store.tenant.orgName, source: "kv_cache", kv_key: kvKey, settings: cached };
          return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
        }
      }
      return await forTenant(async (sql) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const rows = (await sql`SELECT currency, fiscal_year_start, sales_threshold::TEXT AS sales_threshold FROM company_settings WHERE org_id = ${store.tenant.orgId};`) as any[];
        const settings = rows[0] || { currency: "USD", fiscal_year_start: 1, sales_threshold: "10000.00" };
        if (store.env.SETTINGS_KV) await store.env.SETTINGS_KV.put(kvKey, JSON.stringify(settings), { expirationTtl: 300 });
        const payload = { company: store.tenant.orgName, source: "neon_db", kv_key: kvKey, settings };
        return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
      });
    }
  );

  return server;
}

const server = createSalesAppServer();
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

    if (url.pathname === "/.well-known/oauth-protected-resource") {
      return new Response(
        JSON.stringify(
          {
            resource: `${origin}/mcp`,
            authorization_servers: [origin],
            scopes_supported: ["openid", "profile", "email", "mcp:all", "offline_access"],
            bearer_methods_supported: ["header"],
          },
          null,
          2
        ),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    if (url.pathname === "/.well-known/oauth-authorization-server" || url.pathname === "/.well-known/openid-configuration") {
      return new Response(
        JSON.stringify(
          {
            issuer: origin,
            authorization_endpoint: `${origin}/oauth/authorize`,
            token_endpoint: `${origin}/oauth/token`,
            registration_endpoint: `${origin}/oauth/register`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
            client_id_metadata_document_supported: true,
            token_endpoint_auth_methods_supported: ["none", "private_key_jwt", "client_secret_post", "client_secret_basic"],
            scopes_supported: ["openid", "profile", "email", "mcp:all", "read", "write", "offline_access"],
          },
          null,
          2
        ),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    if (url.pathname === "/oauth/register" && request.method === "POST") {
      try {
        const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
        const clientId = `client_${crypto.randomUUID()}`;
        const clientSecret = `secret_${crypto.randomUUID()}`;
        const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
        const clientName = typeof body.client_name === "string" && body.client_name ? body.client_name : "MCP Client";
        const tokenEndpointAuthMethod =
          typeof body.token_endpoint_auth_method === "string" && body.token_endpoint_auth_method
            ? body.token_endpoint_auth_method
            : "client_secret_post";
        const grantTypes = Array.isArray(body.grant_types) ? body.grant_types : ["authorization_code", "refresh_token"];
        const responseTypes = Array.isArray(body.response_types) ? body.response_types : ["code"];

        try {
          await env.DB.prepare(
            `INSERT INTO oauthClient (id, clientId, clientSecret, redirectUris, name, createdAt) VALUES (?, ?, ?, ?, ?, ?)`
          )
            .bind(clientId, clientId, clientSecret, JSON.stringify(redirectUris), clientName, Date.now())
            .run();
        } catch {}

        const responsePayload: Record<string, unknown> = {
          client_id: clientId,
          client_id_issued_at: Math.floor(Date.now() / 1000),
          client_name: clientName,
          redirect_uris: redirectUris,
          grant_types: grantTypes,
          response_types: responseTypes,
          token_endpoint_auth_method: tokenEndpointAuthMethod,
        };
        if (tokenEndpointAuthMethod !== "none") {
          responsePayload.client_secret = clientSecret;
          responsePayload.client_secret_expires_at = 0;
        }
        return new Response(JSON.stringify(responsePayload, null, 2), {
          status: 201,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      } catch (err: unknown) {
        return new Response(
          JSON.stringify({ error: "invalid_client_metadata", error_description: err instanceof Error ? err.message : String(err) }),
          { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
    }

    if (url.pathname === "/oauth/authorize" && request.method === "GET") {
      const clientId = url.searchParams.get("client_id") || "claude_or_chatgpt";
      const redirectUri = url.searchParams.get("redirect_uri") || "";
      const state = url.searchParams.get("state") || "";
      const codeChallenge = url.searchParams.get("code_challenge") || "";
      const codeChallengeMethod = url.searchParams.get("code_challenge_method") || "S256";
      const lowerRef = `${clientId} ${redirectUri}`.toLowerCase();
      let clientDisplayName = "MCP Client";
      if (lowerRef.includes("claude")) clientDisplayName = "Anthropic Claude";
      else if (lowerRef.includes("chatgpt") || lowerRef.includes("openai")) clientDisplayName = "OpenAI ChatGPT";
      else if (!clientId.startsWith("client_")) clientDisplayName = clientId;

      const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Authorize • Stockroom Enterprise MCP</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: radial-gradient(ellipse at 50% -20%, #ffffff 0%, #f1f5f9 65%, #e2e8f0 100%); color: #0f172a; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 1.5rem; }
    .container { max-width: 500px; width: 100%; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 20px; box-shadow: 0 25px 50px -12px rgba(15, 23, 42, 0.08); overflow: hidden; }
    .header { padding: 2.25rem 2rem 1.5rem; border-bottom: 1px solid #f1f5f9; text-align: center; }
    .brand-icon { width: 52px; height: 52px; border-radius: 14px; background: linear-gradient(135deg, #2563eb, #3b82f6); display: inline-flex; align-items: center; justify-content: center; margin-bottom: 0.9rem; }
    .brand-icon svg { width: 28px; height: 28px; fill: white; }
    .title { font-size: 1.4rem; font-weight: 700; color: #0f172a; margin-bottom: 0.25rem; }
    .subtitle { font-size: 0.88rem; color: #64748b; }
    .client-card { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 0.75rem 1rem; margin: 1.25rem 2rem 0; display: flex; align-items: center; justify-content: space-between; }
    .client-badge { background: #ffffff; color: #1d4ed8; border: 1px solid #bfdbfe; font-size: 0.72rem; font-weight: 700; padding: 0.25rem 0.65rem; border-radius: 6px; text-transform: uppercase; }
    .body { padding: 1.75rem 2rem 2.25rem; }
    .section-label { font-size: 0.78rem; font-weight: 700; text-transform: uppercase; color: #64748b; margin-bottom: 0.85rem; }
    .option-group { display: flex; flex-direction: column; gap: 0.65rem; margin-bottom: 1.25rem; }
    .option-card { background: #ffffff; border: 1.5px solid #e2e8f0; border-radius: 12px; padding: 0.85rem 1rem; display: flex; align-items: center; gap: 0.85rem; cursor: pointer; }
    .option-card:has(input[type="radio"]:checked) { border-color: #2563eb; background: #f8faff; }
    .avatar { width: 38px; height: 38px; border-radius: 10px; display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: 0.82rem; color: white; flex-shrink: 0; }
    .av-alice { background: linear-gradient(135deg, #2563eb, #1d4ed8); }
    .av-bob { background: linear-gradient(135deg, #10b981, #059669); }
    .av-charlie { background: linear-gradient(135deg, #8b5cf6, #6d28d9); }
    .user-info { flex: 1; }
    .user-name-row { display: flex; align-items: center; gap: 0.5rem; margin-bottom: 0.15rem; }
    .user-name { font-size: 0.92rem; font-weight: 600; color: #0f172a; }
    .badge { font-size: 0.65rem; font-weight: 800; text-transform: uppercase; padding: 0.15rem 0.5rem; border-radius: 4px; }
    .badge-admin { background: #eff6ff; color: #1d4ed8; border: 1px solid #bfdbfe; }
    .badge-member { background: #f0fdf4; color: #15803d; border: 1px solid #bbf7d0; }
    .badge-tier { background: #f5f3ff; color: #6d28d9; border: 1px solid #ddd6fe; }
    .user-company { font-size: 0.78rem; color: #64748b; }
    .btn-submit { width: 100%; background: linear-gradient(135deg, #2563eb, #1d4ed8); color: white; border: none; padding: 0.85rem 1.25rem; border-radius: 10px; font-size: 0.95rem; font-weight: 700; cursor: pointer; }
    .footer { margin-top: 1.25rem; text-align: center; font-size: 0.76rem; color: #94a3b8; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="brand-icon"><svg viewBox="0 0 24 24"><path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"/></svg></div>
      <h1 class="title">Stockroom Enterprise</h1>
      <p class="subtitle">Skills over MCP &amp; Generative UI • Step 10</p>
    </div>
    <div class="client-card">
      <span style="font-size:0.88rem;font-weight:600;color:#334155;">Connecting Client:</span>
      <span class="client-badge">${escapeHtml(clientDisplayName)}</span>
    </div>
    <div class="body">
      <form method="POST">
        <input type="hidden" name="client_id" value="${escapeHtml(clientId)}">
        <input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}">
        <input type="hidden" name="state" value="${escapeHtml(state)}">
        <input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}">
        <input type="hidden" name="code_challenge_method" value="${escapeHtml(codeChallengeMethod)}">
        <div class="section-label">Select Tenant Identity</div>
        <div class="option-group">
          <label class="option-card">
            <input type="radio" name="user" value="alice" checked>
            <div class="avatar av-alice">AA</div>
            <div class="user-info">
              <div class="user-name-row"><span class="user-name">Alice Admin</span><span class="badge badge-admin">Admin</span></div>
              <div class="user-company">Acme Corporation (org_acme • Shared RLS)</div>
            </div>
          </label>
          <label class="option-card">
            <input type="radio" name="user" value="bob">
            <div class="avatar av-bob">BS</div>
            <div class="user-info">
              <div class="user-name-row"><span class="user-name">Bob Sales</span><span class="badge badge-member">Member</span></div>
              <div class="user-company">Acme Corporation (org_acme • Shared RLS)</div>
            </div>
          </label>
          <label class="option-card">
            <input type="radio" name="user" value="charlie">
            <div class="avatar av-charlie">CB</div>
            <div class="user-info">
              <div class="user-name-row"><span class="user-name">Charlie Beta</span><span class="badge badge-tier">Enterprise</span></div>
              <div class="user-company">Beta Industries (org_beta • Dedicated Tier)</div>
            </div>
          </label>
        </div>
        <button type="submit" class="btn-submit">Authorize and Connect</button>
        <div class="footer">End-to-End Tenant Isolation • Skills over MCP &amp; Neon RLS</div>
      </form>
    </div>
  </div>
</body>
</html>`;
      return new Response(html, { headers: { ...corsHeaders, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
    }

    if (url.pathname === "/oauth/authorize" && request.method === "POST") {
      const formData = await request.formData();
      const redirectUri = formData.get("redirect_uri") as string;
      const state = formData.get("state") as string;
      const codeChallenge = formData.get("code_challenge") as string;
      const userChoice = formData.get("user") as string;

      let userId = "usr_alice";
      let orgId = "org_acme";
      let email = "alice@acme.com";
      let name = "Alice Admin";
      if (userChoice === "bob") {
        userId = "usr_bob";
        orgId = "org_acme";
        email = "bob@acme.com";
        name = "Bob Sales";
      } else if (userChoice === "charlie") {
        userId = "usr_charlie";
        orgId = "org_beta";
        email = "charlie@beta.com";
        name = "Charlie Beta";
      }

      const authCode = `code_${crypto.randomUUID()}`;
      await env.DB.prepare(
        `INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
      )
        .bind(`ver_${crypto.randomUUID()}`, authCode, JSON.stringify({ userId, orgId, email, name, codeChallenge }), Date.now() + 600000, Date.now(), Date.now())
        .run();

      if (redirectUri) {
        const target = new URL(redirectUri);
        target.searchParams.set("code", authCode);
        if (state) target.searchParams.set("state", state);
        return Response.redirect(target.toString(), 302);
      }
      return new Response(`Authorization code generated: ${authCode}`, { status: 200 });
    }

    if (url.pathname === "/oauth/token" && request.method === "POST") {
      try {
        let code = "";
        let grantType = "authorization_code";
        let refreshTokenParam = "";
        const contentType = request.headers.get("content-type") || "";
        const bodyText = await request.text();

        if (contentType.includes("application/x-www-form-urlencoded")) {
          const params = new URLSearchParams(bodyText);
          code = params.get("code") || url.searchParams.get("code") || "";
          grantType = params.get("grant_type") || url.searchParams.get("grant_type") || "authorization_code";
          refreshTokenParam = params.get("refresh_token") || url.searchParams.get("refresh_token") || "";
        } else {
          try {
            const json = JSON.parse(bodyText);
            code = json.code || url.searchParams.get("code") || "";
            grantType = json.grant_type || url.searchParams.get("grant_type") || "authorization_code";
            refreshTokenParam = json.refresh_token || url.searchParams.get("refresh_token") || "";
          } catch {
            const params = new URLSearchParams(bodyText);
            code = params.get("code") || url.searchParams.get("code") || "";
            grantType = params.get("grant_type") || url.searchParams.get("grant_type") || "authorization_code";
            refreshTokenParam = params.get("refresh_token") || url.searchParams.get("refresh_token") || "";
          }
        }

        if (grantType === "refresh_token" || (!code && refreshTokenParam)) {
          let userId = "usr_alice";
          let orgId = "org_acme";
          let email = "alice@acme.com";
          let name = "Alice Admin";
          if (refreshTokenParam) {
            const stored = await env.DB.prepare(`SELECT value FROM verification WHERE identifier = ?`)
              .bind(refreshTokenParam)
              .first<{ value: string }>();
            if (stored) {
              try {
                const parsed = JSON.parse(stored.value);
                userId = parsed.userId || userId;
                orgId = parsed.orgId || orgId;
                email = parsed.email || email;
                name = parsed.name || name;
              } catch {}
            }
          }
          const accessToken = await createAccessToken({ userId, orgId, email, name }, secret);
          const newRefreshToken = `ref_${crypto.randomUUID()}`;
          await env.DB.prepare(
            `INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
          )
            .bind(`ver_${crypto.randomUUID()}`, newRefreshToken, JSON.stringify({ userId, orgId, email, name }), Date.now() + 30 * 86400000, Date.now(), Date.now())
            .run();

          return new Response(
            JSON.stringify({ access_token: accessToken, refresh_token: newRefreshToken, token_type: "Bearer", expires_in: 86400, scope: "openid profile email mcp:all offline_access" }),
            { headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }

        const row = await env.DB.prepare(`SELECT value, expiresAt FROM verification WHERE identifier = ?`)
          .bind(code)
          .first<{ value: string; expiresAt: number }>();

        if (!row || row.expiresAt < Date.now()) {
          return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }

        const data = JSON.parse(row.value);
        await env.DB.prepare(`DELETE FROM verification WHERE identifier = ?`).bind(code).run();
        const accessToken = await createAccessToken({ userId: data.userId, orgId: data.orgId, email: data.email, name: data.name }, secret);
        const refreshToken = `ref_${crypto.randomUUID()}`;
        await env.DB.prepare(
          `INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
        )
          .bind(`ver_${crypto.randomUUID()}`, refreshToken, JSON.stringify({ userId: data.userId, orgId: data.orgId, email: data.email, name: data.name }), Date.now() + 30 * 86400000, Date.now(), Date.now())
          .run();

        return new Response(
          JSON.stringify({ access_token: accessToken, refresh_token: refreshToken, token_type: "Bearer", expires_in: 86400, scope: "openid profile email mcp:all offline_access" }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      } catch {
        return new Response(JSON.stringify({ error: "server_error" }), { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
    }

    const isMcpPath =
      url.pathname === "/mcp" || url.pathname === "/mcp/" || url.pathname === "/sse" || url.pathname === "/message";

    if (isMcpPath) {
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
      const claims = await verifyAccessToken(token, secret);
      if (!claims) {
        return new Response(JSON.stringify({ error: "invalid_token", error_description: "Invalid or expired token" }), {
          status: 401,
          headers: {
            ...corsHeaders,
            "Content-Type": "application/json",
            "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
          },
        });
      }

      const tenant = await resolveTenantContext(env, claims);
      if (!tenant) {
        return new Response(JSON.stringify({ error: "forbidden", error_description: "User is no longer a member of this organization." }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      return requestStorage.run({ env, tenant }, async () => {
        const response = await mcpHandler(request, env, ctx);
        const newHeaders = new Headers(response.headers);
        Object.entries(corsHeaders).forEach(([k, v]) => newHeaders.set(k, v));
        return new Response(response.body, { status: response.status, statusText: response.statusText, headers: newHeaders });
      });
    }

    if (url.pathname === "/") {
      return new Response(
        JSON.stringify(
          {
            status: "ok",
            service: "learn-mcp-step-10",
            description: "Skills over MCP (monthly-sales-review + per-company company-playbook)",
            endpoint: "/mcp",
            extensions: ["io.modelcontextprotocol/skills", "io.modelcontextprotocol/apps"],
            tools: [
              "list_skills",
              "get_skill",
              "update_company_playbook",
              "list_orders",
              "get_sales_summary",
              "open_order_form",
              "create_order",
              "search_sales_policy",
              "find_products",
              "list_my_companies",
              "get_company_settings",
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
};
