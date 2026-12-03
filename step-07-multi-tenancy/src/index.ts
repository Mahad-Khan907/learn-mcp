import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { handleOAuthRoutes } from "./auth";
import {
  resolveTenantContext,
  tenantKey,
  withTenantDb,
  type TenantContext,
  type TenantEnv,
  type TokenClaims,
} from "./tenant";

export interface Env extends TenantEnv {
  DB: D1Database;
  SETTINGS_KV?: KVNamespace;
  DATABASE_URL: string;
  ENTERPRISE_DATABASE_URL?: string;
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_URL?: string;
  HYPERDRIVE?: {
    connectionString: string;
  };
  HYPERDRIVE_ENTERPRISE?: {
    connectionString: string;
  };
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
  return crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

function base64UrlEncode(data: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < data.byteLength; i++) {
    binary += String.fromCharCode(data[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(str: string): Uint8Array {
  let padded = str.replace(/-/g, "+").replace(/_/g, "/");
  while (padded.length % 4) {
    padded += "=";
  }
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function createAccessToken(
  payload: TokenClaims & { exp?: number },
  secret: string
): Promise<string> {
  const header = { alg: "HS256", typ: "JWT" };
  const exp = payload.exp || Math.floor(Date.now() / 1000) + 86400; // 24 hours
  const fullPayload = { ...payload, exp };

  const enc = new TextEncoder();
  const headerB64 = base64UrlEncode(enc.encode(JSON.stringify(header)));
  const payloadB64 = base64UrlEncode(enc.encode(JSON.stringify(fullPayload)));
  const dataToSign = `${headerB64}.${payloadB64}`;

  const key = await getCryptoKey(secret);
  const signature = await crypto.subtle.sign("HMAC", key, enc.encode(dataToSign));
  const sigB64 = base64UrlEncode(new Uint8Array(signature));

  return `${dataToSign}.${sigB64}`;
}

export async function verifyAccessToken(
  token: string,
  secret: string
): Promise<TokenClaims | null> {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;

    const [headerB64, payloadB64, sigB64] = parts;
    const dataToVerify = `${headerB64}.${payloadB64}`;

    const key = await getCryptoKey(secret);
    const enc = new TextEncoder();
    const sigBytes = base64UrlDecode(sigB64);

    const isValid = await crypto.subtle.verify("HMAC", key, sigBytes, enc.encode(dataToVerify));
    if (!isValid) return null;

    const payloadJson = new TextDecoder().decode(base64UrlDecode(payloadB64));
    const payload = JSON.parse(payloadJson) as TokenClaims & { exp?: number };

    if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }

    if (!payload.userId || !payload.orgId) return null;

    return {
      userId: payload.userId,
      orgId: payload.orgId,
      email: payload.email || "",
      name: payload.name || "",
    };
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

function createSalesServer(): McpServer {
  const server = new McpServer({
    name: "Stockroom Multi-Tenant Sales Server (Step 07)",
    version: "1.0.0",
  });

  // =========================================================================
  // TOOL 1: list_orders (PAGINATED & FILTERED LIST WITH CURSOR)
  // =========================================================================
  server.registerTool(
    "list_orders",
    {
      description:
        "List sales orders for the authenticated organization with cursor-based pagination and optional filters (date range, customer, product).",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(10)
          .describe("Maximum number of orders to return per page (1-50, default 10)"),
        cursor: z
          .string()
          .optional()
          .describe("Opaque pagination cursor returned from a previous list_orders call"),
        from_date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Must be YYYY-MM-DD")
          .optional()
          .describe("Filter orders on or after this date (YYYY-MM-DD)"),
        to_date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Must be YYYY-MM-DD")
          .optional()
          .describe("Filter orders on or before this date (YYYY-MM-DD)"),
        customer_id: z.string().optional().describe("Filter by exact customer ID (e.g. 'CUST-001')"),
        product_id: z.string().optional().describe("Filter orders containing a specific product ID"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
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
              SELECT
                o.order_id,
                o.order_date::TEXT AS order_date,
                o.status,
                c.customer_id,
                c.name AS customer_name,
                c.email AS customer_email,
                c.city AS customer_city,
                COUNT(oi.line_number)::INT AS item_count,
                COALESCE(SUM(oi.line_total), 0)::NUMERIC(10,2) AS total_amount
              FROM orders o
              JOIN customers c ON o.customer_id = c.customer_id AND o.org_id = c.org_id
              JOIN order_items oi ON o.order_id = oi.order_id AND o.org_id = oi.org_id
              WHERE o.org_id = ${orgId}
                AND oi.product_id = ${product_id}
                AND (${from_date ?? null}::DATE IS NULL OR o.order_date >= ${from_date ?? null}::DATE)
                AND (${to_date ?? null}::DATE IS NULL OR o.order_date <= ${to_date ?? null}::DATE)
                AND (${customer_id ?? null}::TEXT IS NULL OR o.customer_id = ${customer_id ?? null})
                AND (${cursorDate}::DATE IS NULL OR (o.order_date, o.order_id) < (${cursorDate}::DATE, ${cursorId}))
              GROUP BY o.order_id, o.order_date, o.status, c.customer_id, c.name, c.email, c.city
              ORDER BY o.order_date DESC, o.order_id DESC
              LIMIT ${fetchLimit};
            `) as unknown[];
          } else {
            rows = (await sql`
              SELECT
                o.order_id,
                o.order_date::TEXT AS order_date,
                o.status,
                c.customer_id,
                c.name AS customer_name,
                c.email AS customer_email,
                c.city AS customer_city,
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
              ORDER BY o.order_date DESC, o.order_id DESC
              LIMIT ${fetchLimit};
            `) as unknown[];
          }

          const hasMore = rows.length > limit;
          const returnedOrders = hasMore ? rows.slice(0, limit) : rows;
          let nextCursor: string | null = null;
          if (hasMore && returnedOrders.length > 0) {
            const last = returnedOrders[returnedOrders.length - 1];
            nextCursor = `${last.order_date}:${last.order_id}`;
          }

          const payload = {
            company: store.tenant.orgName,
            tier: store.tenant.tier,
            pagination: {
              limit,
              returned: returnedOrders.length,
              has_more: hasMore,
              next_cursor: nextCursor,
            },
            orders: returnedOrders,
          };

          return {
            content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
            structuredContent: payload,
          };
        });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Failed to list orders: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // =========================================================================
  // TOOL 2: get_sales_summary (EXECUTIVE AGGREGATIONS)
  // =========================================================================
  server.registerTool(
    "get_sales_summary",
    {
      description:
        "Retrieve high-level sales totals and revenue summaries grouped by month, product, or customer for the authenticated company.",
      inputSchema: z.object({
        group_by: z
          .enum(["by_month", "by_product", "by_customer", "all"])
          .default("all")
          .describe("Grouping dimension: 'by_month', 'by_product', 'by_customer', or 'all'"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(10)
          .describe("Maximum grouped rows to return"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ group_by, limit }) => {
      try {
        const store = getStore();
        const orgId = store.tenant.orgId;

        return await forTenant(async (sql) => {
          const summaryData: Record<string, unknown> = {};

          if (group_by === "all" || group_by === "by_month") {
            summaryData.monthly_revenue = await sql`
              SELECT
                TO_CHAR(DATE_TRUNC('month', o.order_date), 'YYYY-MM') AS month,
                COUNT(DISTINCT o.order_id)::INT AS order_count,
                COALESCE(SUM(oi.line_total), 0)::NUMERIC(10,2) AS gross_revenue
              FROM orders o
              JOIN order_items oi ON o.order_id = oi.order_id AND o.org_id = oi.org_id
              WHERE o.org_id = ${orgId}
              GROUP BY DATE_TRUNC('month', o.order_date)
              ORDER BY month DESC
              LIMIT ${limit};
            `;
          }

          if (group_by === "all" || group_by === "by_product") {
            summaryData.top_products = await sql`
              SELECT
                p.product_id,
                p.name AS product_name,
                c.name AS category_name,
                SUM(oi.quantity)::INT AS total_units_sold,
                SUM(oi.line_total)::NUMERIC(10,2) AS total_revenue
              FROM products p
              JOIN categories c ON p.category_id = c.category_id AND p.org_id = c.org_id
              JOIN order_items oi ON p.product_id = oi.product_id AND p.org_id = oi.org_id
              WHERE p.org_id = ${orgId}
              GROUP BY p.product_id, p.name, c.name
              ORDER BY total_revenue DESC
              LIMIT ${limit};
            `;
          }

          if (group_by === "all" || group_by === "by_customer") {
            summaryData.top_customers = await sql`
              SELECT
                c.customer_id,
                c.name AS customer_name,
                c.city,
                COUNT(DISTINCT o.order_id)::INT AS total_orders,
                SUM(oi.line_total)::NUMERIC(10,2) AS lifetime_spend
              FROM customers c
              JOIN orders o ON c.customer_id = o.customer_id AND c.org_id = o.org_id
              JOIN order_items oi ON o.order_id = oi.order_id AND o.org_id = oi.org_id
              WHERE c.org_id = ${orgId}
              GROUP BY c.customer_id, c.name, c.city
              ORDER BY lifetime_spend DESC
              LIMIT ${limit};
            `;
          }

          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const overallTotals = (await sql`
            SELECT
              COUNT(DISTINCT o.order_id)::INT AS total_orders,
              COUNT(DISTINCT o.customer_id)::INT AS total_customers,
              COALESCE(SUM(oi.quantity), 0)::INT AS total_units_sold,
              COALESCE(SUM(oi.line_total), 0)::NUMERIC(10,2) AS gross_revenue
            FROM orders o
            JOIN order_items oi ON o.order_id = oi.order_id AND o.org_id = oi.org_id
            WHERE o.org_id = ${orgId};
          `) as any[];

          const payload = {
            company: store.tenant.orgName,
            tier: store.tenant.tier,
            executive_overview: overallTotals[0] || {},
            breakdowns: summaryData,
          };

          return {
            content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
            structuredContent: payload,
          };
        });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Failed to retrieve sales summary: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // =========================================================================
  // TOOL 3: create_order (TRANSACTIONAL WRITE WITH VALIDATION & RLS)
  // =========================================================================
  server.registerTool(
    "create_order",
    {
      description:
        "Create and record a new sales order with line items for the authenticated company. Validates customer and products, snapshots catalog price into unit_price, and enforces RLS.",
      inputSchema: z.object({
        customer_id: z.string().min(1).describe("Customer ID (e.g. 'CUST-001')"),
        order_date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Must be YYYY-MM-DD")
          .optional()
          .describe("ISO order date (YYYY-MM-DD). Defaults to today."),
        items: z
          .array(
            z.object({
              product_id: z.string().min(1).describe("Product ID from inventory catalog"),
              quantity: z.number().int().min(1).max(1000).describe("Quantity to purchase"),
            })
          )
          .min(1)
          .max(50)
          .describe("Array of line items to order"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customer_id, order_date, items }) => {
      try {
        const store = getStore();
        const orgId = store.tenant.orgId;
        const targetDate = order_date || new Date().toISOString().slice(0, 10);

        return await forTenant(async (sql) => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const customerCheck = (await sql`
            SELECT customer_id, name, email, city
            FROM customers
            WHERE org_id = ${orgId} AND customer_id = ${customer_id};
          `) as any[];

          if (customerCheck.length === 0) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Validation failed: Customer "${customer_id}" not found. Verify the customer ID and try again.`,
                },
              ],
              isError: true,
            };
          }

          const customer = customerCheck[0];
          const productIds = items.map((i) => i.product_id);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const products = (await sql`
            SELECT product_id, name, catalog_price
            FROM products
            WHERE org_id = ${orgId} AND product_id = ANY(${productIds});
          `) as any[];

          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const productMap = new Map<string, any>(products.map((p) => [p.product_id, p]));
          for (const item of items) {
            if (!productMap.has(item.product_id)) {
              return {
                content: [
                  {
                    type: "text" as const,
                    text: `Validation failed: Product "${item.product_id}" not found in your inventory catalog.`,
                  },
                ],
                isError: true,
              };
            }
          }

          const orderSuffix = Math.floor(1000 + Math.random() * 9000);
          const orderId = `ORD-${Date.now().toString().slice(-4)}-${orderSuffix}`;

          await sql`
            INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
            VALUES (${orgId}, ${orderId}, ${customer_id}, ${targetDate}::DATE, 'completed');
          `;

          let lineNumber = 1;
          let calculatedTotal = 0;
          const insertedItems: Array<Record<string, unknown>> = [];

          for (const item of items) {
            const prod = productMap.get(item.product_id)!;
            const unitPrice = parseFloat(prod.catalog_price);
            const lineTotal = unitPrice * item.quantity;
            calculatedTotal += lineTotal;

            await sql`
              INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
              VALUES (${orgId}, ${orderId}, ${lineNumber}, ${item.product_id}, ${item.quantity}, ${unitPrice});
            `;

            insertedItems.push({
              line_number: lineNumber,
              product_id: item.product_id,
              product_name: prod.name,
              quantity: item.quantity,
              unit_price: unitPrice.toFixed(2),
              line_total: lineTotal.toFixed(2),
            });

            lineNumber++;
          }

          const payload = {
            success: true,
            message: `Order ${orderId} created for customer ${customer.name}.`,
            order: {
              order_id: orderId,
              org_id: orgId,
              order_date: targetDate,
              status: "completed",
              customer,
              items: insertedItems,
              order_total: calculatedTotal.toFixed(2),
            },
          };

          return {
            content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
            structuredContent: payload,
          };
        });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Order creation failed: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // =========================================================================
  // TOOL 4: describe_schema
  // =========================================================================
  server.registerTool(
    "describe_schema",
    {
      description:
        "Inspect the multi-tenant 3NF PostgreSQL database schema, RLS policies, and active tenant tier.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const store = getStore();
        return await forTenant(async (sql) => {
          const rlsStatus = await sql`
            SELECT tablename, rowsecurity
            FROM pg_tables
            WHERE schemaname = 'public'
              AND tablename IN ('customers', 'categories', 'products', 'orders', 'order_items', 'company_settings')
            ORDER BY tablename;
          `;

          const payload = {
            company: store.tenant.orgName,
            tier: store.tenant.tier,
            role: store.tenant.role,
            rls_enabled_tables: rlsStatus,
            note: "All queries execute inside forTenant() with set_config('app.tenant_id', orgId, true).",
          };

          return {
            content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
            structuredContent: payload,
          };
        });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Failed to inspect schema: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // =========================================================================
  // TOOL 5: list_my_companies
  // =========================================================================
  server.registerTool(
    "list_my_companies",
    {
      description:
        "List all companies (tenants) the signed-in user belongs to. A token is bound to one company for its lifetime; to work in another company, reconnect and select it at sign-in.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const store = getStore();
        const rows = await store.env.DB.prepare(
          `SELECT o.id as org_id, o.name, o.slug, m.role
           FROM member m
           JOIN organization o ON m.organizationId = o.id
           WHERE m.userId = ?
           ORDER BY o.name ASC`
        )
          .bind(store.tenant.userId)
          .all<{ org_id: string; name: string; slug: string; role: string }>();

        const companies = (rows.results || []).map((c) => ({
          ...c,
          active_in_this_connection: c.org_id === store.tenant.orgId,
        }));

        const payload = {
          current_user: store.tenant.email,
          active_company: {
            org_id: store.tenant.orgId,
            name: store.tenant.orgName,
            role: store.tenant.role,
            tier: store.tenant.tier,
          },
          companies,
          how_to_switch:
            "Tokens are scoped to a single company. To work in another company, disconnect and reconnect this MCP connector and pick the desired company on the authorization screen.",
        };

        return {
          content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
          structuredContent: payload,
        };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Failed to list companies: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // =========================================================================
  // TOOL 6: get_company_settings (KV-CACHED + NEON RLS)
  // =========================================================================
  server.registerTool(
    "get_company_settings",
    {
      description:
        "Retrieve per-company settings (currency, fiscal year start month, sales threshold) for the authenticated company, cached under a tenant-scoped KV key.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const store = getStore();
        const kvKey = tenantKey(store.tenant, "settings");

        if (store.env.SETTINGS_KV) {
          const cached = await store.env.SETTINGS_KV.get(kvKey, "json");
          if (cached && typeof cached === "object") {
            const payload = {
              company: store.tenant.orgName,
              source: "kv_cache",
              kv_key: kvKey,
              settings: cached,
            };
            return {
              content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
              structuredContent: payload,
            };
          }
        }

        return await forTenant(async (sql) => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const rows = (await sql`
            SELECT currency, fiscal_year_start, sales_threshold::TEXT AS sales_threshold, updated_at
            FROM company_settings
            WHERE org_id = ${store.tenant.orgId};
          `) as any[];

          const settings = rows[0] || {
            currency: "USD",
            fiscal_year_start: 1,
            sales_threshold: "10000.00",
          };

          if (store.env.SETTINGS_KV) {
            await store.env.SETTINGS_KV.put(kvKey, JSON.stringify(settings), { expirationTtl: 300 });
          }

          const payload = {
            company: store.tenant.orgName,
            source: "neon_db",
            kv_key: kvKey,
            settings,
          };

          return {
            content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
            structuredContent: payload,
          };
        });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Failed to fetch company settings: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // =========================================================================
  // TOOL 7: update_company_settings (ADMIN ONLY)
  // =========================================================================
  server.registerTool(
    "update_company_settings",
    {
      description:
        "Update per-company settings (currency, fiscal year start month, sales threshold). Admin only; clears the tenant KV cache on update.",
      inputSchema: z.object({
        currency: z
          .string()
          .length(3)
          .regex(/^[A-Z]{3}$/, "Must be a 3-letter uppercase ISO currency code (e.g. USD, EUR)")
          .optional()
          .describe("3-letter ISO currency code (e.g. 'USD', 'EUR')"),
        fiscal_year_start: z
          .number()
          .int()
          .min(1)
          .max(12)
          .optional()
          .describe("Fiscal year starting month (1-12)"),
        sales_threshold: z
          .number()
          .min(0)
          .max(10000000)
          .optional()
          .describe("Monthly sales alert threshold in company currency"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ currency, fiscal_year_start, sales_threshold }) => {
      try {
        const store = getStore();
        if (store.tenant.role !== "admin") {
          return {
            content: [
              {
                type: "text" as const,
                text: "403 Forbidden: Only company admins can update company settings.",
              },
            ],
            isError: true,
          };
        }

        return await forTenant(async (sql) => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const existingRows = (await sql`
            SELECT currency, fiscal_year_start, sales_threshold::NUMERIC AS sales_threshold
            FROM company_settings
            WHERE org_id = ${store.tenant.orgId};
          `) as any[];

          const current = existingRows[0] || {
            currency: "USD",
            fiscal_year_start: 1,
            sales_threshold: 10000,
          };

          const nextCurrency = currency ?? current.currency;
          const nextFiscal = fiscal_year_start ?? current.fiscal_year_start;
          const nextThreshold = sales_threshold ?? Number(current.sales_threshold);

          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const updated = (await sql`
            INSERT INTO company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_at)
            VALUES (${store.tenant.orgId}, ${nextCurrency}, ${nextFiscal}, ${nextThreshold}, NOW())
            ON CONFLICT (org_id) DO UPDATE SET
              currency = EXCLUDED.currency,
              fiscal_year_start = EXCLUDED.fiscal_year_start,
              sales_threshold = EXCLUDED.sales_threshold,
              updated_at = NOW()
            RETURNING currency, fiscal_year_start, sales_threshold::TEXT AS sales_threshold, updated_at;
          `) as any[];

          const kvKey = tenantKey(store.tenant, "settings");
          if (store.env.SETTINGS_KV) {
            await store.env.SETTINGS_KV.delete(kvKey);
          }

          const payload = {
            success: true,
            company: store.tenant.orgName,
            kv_cache_cleared: kvKey,
            settings: updated[0],
          };

          return {
            content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
            structuredContent: payload,
          };
        });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Failed to update settings: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // =========================================================================
  // TOOL 8: invite_member (ADMIN ONLY)
  // =========================================================================
  server.registerTool(
    "invite_member",
    {
      description:
        "Create an organization invitation for a teammate by email. Admin only. Because no outbound email is sent, share the returned invite ID/link so they can accept on /oauth/accept-invite.",
      inputSchema: z.object({
        email: z.string().email().describe("Email address of the person to invite"),
        role: z.enum(["admin", "member"]).default("member").describe("Role to assign upon acceptance"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email, role }) => {
      try {
        const store = getStore();
        if (store.tenant.role !== "admin") {
          return {
            content: [
              {
                type: "text" as const,
                text: "403 Forbidden: Only company admins can invite new members.",
              },
            ],
            isError: true,
          };
        }

        const inviteId = `inv_${crypto.randomUUID().slice(0, 12)}`;
        const now = Date.now();
        const expiresAt = now + 7 * 24 * 60 * 60 * 1000;

        await store.env.DB.prepare(
          `INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId)
           VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`
        )
          .bind(inviteId, store.tenant.orgId, email.trim().toLowerCase(), role, expiresAt, now, store.tenant.userId)
          .run();

        const payload = {
          success: true,
          invitation_id: inviteId,
          organization: store.tenant.orgName,
          email: email.trim().toLowerCase(),
          role,
          status: "pending",
          accept_path: `/oauth/accept-invite?id=${inviteId}`,
        };

        return {
          content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
          structuredContent: payload,
        };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Failed to create invitation: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // =========================================================================
  // TOOL 9: remove_member (ADMIN ONLY)
  // =========================================================================
  server.registerTool(
    "remove_member",
    {
      description:
        "Remove a member from the authenticated company by email. Admin only. Removed members lose access on their very next MCP call.",
      inputSchema: z.object({
        email: z.string().email().describe("Email address of the member to remove"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ email }) => {
      try {
        const store = getStore();
        if (store.tenant.role !== "admin") {
          return {
            content: [
              {
                type: "text" as const,
                text: "403 Forbidden: Only company admins can remove members.",
              },
            ],
            isError: true,
          };
        }

        const targetEmail = email.trim().toLowerCase();
        if (targetEmail === store.tenant.email.toLowerCase()) {
          return {
            content: [
              {
                type: "text" as const,
                text: "Validation failed: You cannot remove yourself from the organization.",
              },
            ],
            isError: true,
          };
        }

        const targetUser = await store.env.DB.prepare(
          `SELECT u.id as userId, m.id as memberId
           FROM user u
           JOIN member m ON m.userId = u.id
           WHERE LOWER(u.email) = ? AND m.organizationId = ?`
        )
          .bind(targetEmail, store.tenant.orgId)
          .first<{ userId: string; memberId: string }>();

        if (!targetUser) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Member "${targetEmail}" not found in ${store.tenant.orgName}.`,
              },
            ],
            isError: true,
          };
        }

        await store.env.DB.prepare(`DELETE FROM member WHERE id = ? AND organizationId = ?`)
          .bind(targetUser.memberId, store.tenant.orgId)
          .run();

        const payload = {
          success: true,
          removed_email: targetEmail,
          organization: store.tenant.orgName,
          message: "Member removed. Any active tokens for this company will be rejected on their next request.",
        };

        return {
          content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
          structuredContent: payload,
        };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Failed to remove member: ${message}` }],
          isError: true,
        };
      }
    }
  );

  return server;
}

const server = createSalesServer();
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

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const authRes = await handleOAuthRoutes(request, env.DB, secret, origin, corsHeaders, {
      stepLabel: "Step 07 · Multi-Tenancy & Neon RLS",
      footerText: "Stockroom Enterprise · Step 07 OAuth 2.1 + PKCE",
    });
    if (authRes) return authRes;

    // Invitation Acceptance Endpoint (verified email must match invite)
    if (url.pathname === "/oauth/accept-invite" && request.method === "POST") {
      try {
        const body = (await request.json()) as { invite_id?: string; email?: string };
        const inviteId = body.invite_id || "";
        const callerEmail = (body.email || "").trim().toLowerCase();

        const invite = await env.DB.prepare(
          `SELECT id, organizationId, email, role, status, expiresAt FROM invitation WHERE id = ?`
        )
          .bind(inviteId)
          .first<{
            id: string;
            organizationId: string;
            email: string;
            role: string;
            status: string;
            expiresAt: number;
          }>();

        if (!invite || invite.status !== "pending" || invite.expiresAt < Date.now()) {
          return new Response(JSON.stringify({ error: "Invitation not found or expired" }), {
            status: 404,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        if (invite.email.toLowerCase() !== callerEmail) {
          return new Response(JSON.stringify({ error: "Email does not match invitation" }), {
            status: 403,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        const userRow = await env.DB.prepare(`SELECT id FROM user WHERE LOWER(email) = ?`)
          .bind(callerEmail)
          .first<{ id: string }>();

        const userId = userRow?.id || `usr_${crypto.randomUUID().slice(0, 8)}`;
        const now = Date.now();
        if (!userRow) {
          await env.DB.prepare(
            `INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`
          )
            .bind(userId, callerEmail.split("@")[0], callerEmail, now, now)
            .run();
        }

        await env.DB.prepare(
          `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
        )
          .bind(`mem_${crypto.randomUUID().slice(0, 8)}`, invite.organizationId, userId, invite.role || "member", now)
          .run();

        await env.DB.prepare(`UPDATE invitation SET status = 'accepted' WHERE id = ?`).bind(inviteId).run();

        return new Response(
          JSON.stringify({ success: true, organizationId: invite.organizationId, role: invite.role }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return new Response(JSON.stringify({ error: msg }), {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    // =======================================================================
    // 3. MCP ENDPOINT WITH LIVE PER-REQUEST TENANT RESOLUTION
    // =======================================================================
    const isMcpPath =
      url.pathname === "/mcp" ||
      url.pathname === "/mcp/" ||
      url.pathname === "/sse" ||
      url.pathname === "/message";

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

      // Live membership & role check on every request (closes removal/demotion gap)
      const tenant = await resolveTenantContext(env, claims);
      if (!tenant) {
        return new Response(
          JSON.stringify({
            error: "forbidden",
            error_description: "User is no longer a member of this organization.",
          }),
          {
            status: 403,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          }
        );
      }

      return requestStorage.run({ env, tenant }, async () => {
        const response = await mcpHandler(request, env, ctx);
        const newHeaders = new Headers(response.headers);
        Object.entries(corsHeaders).forEach(([k, v]) => newHeaders.set(k, v));
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: newHeaders,
        });
      });
    }

    // =======================================================================
    // 4. ROOT METADATA ENDPOINT
    // =======================================================================
    if (url.pathname === "/") {
      return new Response(
        JSON.stringify(
          {
            status: "ok",
            service: "learn-mcp-step-07",
            description: "Multi-Tenant MCP Server & Databases (Shared RLS + Enterprise Tier)",
            endpoint: "/mcp",
            tenancy: "Per-request TenantContext + Tenant Router + Tenant-Scoped KV",
            tools: [
              "list_orders",
              "get_sales_summary",
              "create_order",
              "describe_schema",
              "list_my_companies",
              "get_company_settings",
              "update_company_settings",
              "invite_member",
              "remove_member",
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
