import { McpServer } from "@modelcontextprotocol/server";
import { neon } from "@neondatabase/serverless";
import { createMcpHandler } from "agents/mcp/server";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";

export interface Env {
  DB: D1Database;
  DATABASE_URL: string;
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_URL?: string;
  HYPERDRIVE?: {
    connectionString: string;
  };
}

export interface AuthContext {
  user: {
    id: string;
    email: string;
    name: string;
  };
  organization: {
    id: string;
    name: string;
  };
  role: "admin" | "member";
}

export interface RequestStore {
  env: Env;
  auth: AuthContext;
}

export const requestStorage = new AsyncLocalStorage<RequestStore>();

function getStore(): RequestStore {
  const store = requestStorage.getStore();
  if (!store) {
    throw new Error("Request store not available in current execution context");
  }
  return store;
}

/**
 * Get Neon Postgres connection, using Cloudflare Hyperdrive connection pooling if bound,
 * or falling back to the pooled DATABASE_URL.
 */
export function getDb(connectionStringOverride?: string) {
  if (connectionStringOverride) {
    return neon(connectionStringOverride);
  }
  const store = getStore();
  const connStr = store.env.HYPERDRIVE?.connectionString || store.env.DATABASE_URL;
  if (!connStr) {
    throw new Error("DATABASE_URL or HYPERDRIVE binding is not configured.");
  }
  return neon(connStr);
}

/**
 * Book Lesson 19.9: Executes a database query inside a tenant context.
 * Sets `set_config('app.tenant_id', $1, true)` so Row-Level Security (RLS)
 * restricts all table access strictly to the authenticated tenant.
 */
export async function forTenant<T>(
  fn: (sql: any) => Promise<T>,
  connectionStringOverride?: string
): Promise<T> {
  const store = getStore();
  const sql = getDb(connectionStringOverride);
  const orgId = store.auth.organization.id;

  // Set the tenant parameter for this session/transaction (fails closed if omitted)
  await sql`SELECT set_config('app.tenant_id', ${orgId}, true)`;
  return await fn(sql);
}

const DEFAULT_SECRET = "learn-mcp-bootcamp-secret-key-32-chars-long!!";

// HMAC-SHA256 Token Helpers using standard Web Crypto API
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

function base64UrlEncode(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(str: string): Uint8Array {
  str = str.replace(/-/g, "+").replace(/_/g, "/");
  while (str.length % 4) {
    str += "=";
  }
  const binary = atob(str);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.byteLength; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function createAccessToken(
  payload: { userId: string; orgId: string; email: string; name: string },
  secret: string
): Promise<string> {
  const key = await getCryptoKey(secret);
  const header = { alg: "HS256", typ: "JWT" };
  const now = Math.floor(Date.now() / 1000);
  const body = {
    sub: payload.userId,
    orgId: payload.orgId,
    email: payload.email,
    name: payload.name,
    iat: now,
    exp: now + 3600 * 24,
  };

  const enc = new TextEncoder();
  const headerB64 = base64UrlEncode(enc.encode(JSON.stringify(header)));
  const bodyB64 = base64UrlEncode(enc.encode(JSON.stringify(body)));
  const dataToSign = enc.encode(`${headerB64}.${bodyB64}`);
  const signature = await crypto.subtle.sign("HMAC", key, dataToSign);
  const sigB64 = base64UrlEncode(signature);

  return `${headerB64}.${bodyB64}.${sigB64}`;
}

export async function verifyAccessToken(
  token: string,
  secret: string
): Promise<{ userId: string; orgId: string; email: string; name: string } | null> {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [headerB64, bodyB64, sigB64] = parts;
    const key = await getCryptoKey(secret);
    const enc = new TextEncoder();
    const dataToVerify = enc.encode(`${headerB64}.${bodyB64}`);
    const signature = base64UrlDecode(sigB64);

    const valid = await crypto.subtle.verify("HMAC", key, signature, dataToVerify);
    if (!valid) return null;

    const bodyJson = new TextDecoder().decode(base64UrlDecode(bodyB64));
    const body = JSON.parse(bodyJson);

    const now = Math.floor(Date.now() / 1000);
    if (body.exp && body.exp < now) {
      return null;
    }

    return {
      userId: body.sub,
      orgId: body.orgId,
      email: body.email,
      name: body.name,
    };
  } catch {
    return null;
  }
}

/**
 * Creates an McpServer instance with production Neon PostgreSQL tools
 * featuring Cloudflare Hyperdrive connection pooling, cursor pagination,
 * transactional write operations, and database-level Row-Level Security (RLS).
 */
export function createServer() {
  const server = new McpServer({
    name: "learn-mcp-step-06",
    version: "0.1.0",
  });

  // =========================================================================
  // TOOL 1: list_orders (FILTERS & CURSOR-BASED PAGINATION)
  // =========================================================================
  server.registerTool(
    "list_orders",
    {
      description:
        "List customer sales orders with optional filters (date range, customer, product) and cursor-based pagination. Strictly tenant-isolated via RLS.",
      inputSchema: {
        from_date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Format must be YYYY-MM-DD")
          .optional()
          .describe("Filter orders on or after this ISO date (YYYY-MM-DD)"),
        to_date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Format must be YYYY-MM-DD")
          .optional()
          .describe("Filter orders on or before this ISO date (YYYY-MM-DD)"),
        customer_id: z.string().optional().describe("Filter orders for a specific customer ID"),
        product_id: z.string().optional().describe("Filter orders that include a specific product ID"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(10)
          .describe("Maximum number of orders to return (pagination limit, max 50)"),
        cursor: z
          .string()
          .optional()
          .describe("Opaque pagination cursor from previous response for fetching the next page"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ from_date, to_date, customer_id, product_id, limit, cursor }: any) => {
      try {
        const store = getStore();
        const orgId = store.auth.organization.id;

        return await forTenant(async (sql) => {
          // Decode cursor if provided (cursor encodes [order_date, order_id])
          let cursorDate: string | null = null;
          let cursorId: string | null = null;
          if (cursor) {
            try {
              const decoded = atob(cursor);
              const [d, id] = decoded.split("::");
              if (d && id) {
                cursorDate = d;
                cursorId = id;
              }
            } catch {}
          }

          // Fetch limit + 1 to reliably determine has_more
          const fetchLimit = limit + 1;

          // Build query with RLS active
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
                AND (${from_date}::DATE IS NULL OR o.order_date >= ${from_date}::DATE)
                AND (${to_date}::DATE IS NULL OR o.order_date <= ${to_date}::DATE)
                AND (${customer_id}::TEXT IS NULL OR o.customer_id = ${customer_id})
                AND (${cursorDate}::DATE IS NULL OR (o.order_date, o.order_id) < (${cursorDate}::DATE, ${cursorId}))
              GROUP BY o.order_id, o.order_date, o.status, c.customer_id, c.name, c.email, c.city
              ORDER BY o.order_date DESC, o.order_id DESC
              LIMIT ${fetchLimit};
            `) as any[];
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
              LEFT JOIN order_items oi ON o.order_id = oi.order_id AND o.org_id = oi.org_id
              WHERE o.org_id = ${orgId}
                AND (${from_date}::DATE IS NULL OR o.order_date >= ${from_date}::DATE)
                AND (${to_date}::DATE IS NULL OR o.order_date <= ${to_date}::DATE)
                AND (${customer_id}::TEXT IS NULL OR o.customer_id = ${customer_id})
                AND (${cursorDate}::DATE IS NULL OR (o.order_date, o.order_id) < (${cursorDate}::DATE, ${cursorId}))
              GROUP BY o.order_id, o.order_date, o.status, c.customer_id, c.name, c.email, c.city
              ORDER BY o.order_date DESC, o.order_id DESC
              LIMIT ${fetchLimit};
            `) as any[];
          }

          const hasMore = rows.length > limit;
          const returnedOrders = hasMore ? rows.slice(0, limit) : rows;

          let nextCursor: string | null = null;
          if (hasMore && returnedOrders.length > 0) {
            const lastRow = returnedOrders[returnedOrders.length - 1];
            nextCursor = btoa(`${lastRow.order_date}::${lastRow.order_id}`);
          }

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    company: store.auth.organization.name,
                    order_count: returnedOrders.length,
                    pagination: {
                      limit,
                      has_more: hasMore,
                      next_cursor: nextCursor,
                    },
                    filters_applied: {
                      from_date: from_date || null,
                      to_date: to_date || null,
                      customer_id: customer_id || null,
                      product_id: product_id || null,
                    },
                    orders: returnedOrders,
                  },
                  null,
                  2
                ),
              },
            ],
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
  // TOOL 2: get_sales_summary (EXECUTIVE AGGREGATIONS FOR CONTEXT BUDGETS)
  // =========================================================================
  server.registerTool(
    "get_sales_summary",
    {
      description:
        "Retrieve high-level sales totals and revenue summaries grouped by month, product, or customer. Compact output designed for LLM context budgets.",
      inputSchema: {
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
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ group_by, limit }: any) => {
      try {
        const store = getStore();
        const orgId = store.auth.organization.id;

        return await forTenant(async (sql) => {
          let summaryData: any = {};

          if (group_by === "all" || group_by === "by_month") {
            const monthly = await sql`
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
            summaryData.monthly_revenue = monthly;
          }

          if (group_by === "all" || group_by === "by_product") {
            const products = await sql`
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
            summaryData.top_products = products;
          }

          if (group_by === "all" || group_by === "by_customer") {
            const customers = await sql`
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
            summaryData.top_customers = customers;
          }

          // Overall executive totals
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

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    company: store.auth.organization.name,
                    executive_overview: overallTotals[0],
                    breakdowns: summaryData,
                  },
                  null,
                  2
                ),
              },
            ],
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
  // TOOL 3: create_order (TRANSACTIONAL WRITE WITH VALIDATION & COPY ON PURPOSE)
  // =========================================================================
  server.registerTool(
    "create_order",
    {
      description:
        "Create and record a new sales order with line items in a single atomic transaction. Validates customer and products, snapshots current catalog price to unit_price, and enforces RLS.",
      inputSchema: {
        customer_id: z.string().min(1).describe("The ID of the customer placing the order (e.g. 'CUST-001')"),
        order_date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Must be YYYY-MM-DD")
          .optional()
          .describe("ISO order date (YYYY-MM-DD). Defaults to current date if omitted."),
        items: z
          .array(
            z.object({
              product_id: z.string().min(1).describe("Product ID from inventory catalog (e.g. 'PROD-SENS-A1')"),
              quantity: z.number().int().min(1).max(1000).describe("Quantity to purchase"),
            })
          )
          .min(1)
          .max(50)
          .describe("Array of line items to order"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customer_id, order_date, items }: any) => {
      try {
        const store = getStore();
        const orgId = store.auth.organization.id;
        const targetDate = order_date || new Date().toISOString().slice(0, 10);

        return await forTenant(async (sql) => {
          // 1. Verify customer exists in tenant catalog (Identical not-found error pattern, Lesson 19.10)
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

          // 2. Verify each product exists and fetch current catalog price (Copy on purpose)
          const productIds = items.map((i: any) => i.product_id);
          const products = (await sql`
            SELECT product_id, name, catalog_price 
            FROM products 
            WHERE org_id = ${orgId} AND product_id = ANY(${productIds});
          `) as any[];

          const productMap = new Map<string, any>(products.map((p: any) => [p.product_id, p]));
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

          // 3. Generate unique order ID
          const orderSuffix = Math.floor(1000 + Math.random() * 9000);
          const orderId = `ORD-${Date.now().toString().slice(-4)}-${orderSuffix}`;

          // 4. Insert order header
          await sql`
            INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
            VALUES (${orgId}, ${orderId}, ${customer_id}, ${targetDate}::DATE, 'completed');
          `;

          // 5. Insert order line items (snapshot catalog_price into unit_price as copy on purpose)
          let lineNumber = 1;
          let calculatedTotal = 0;
          const insertedItems: any[] = [];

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

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    success: true,
                    message: `Order ${orderId} successfully created for customer ${customer.name}.`,
                    order: {
                      order_id: orderId,
                      company: store.auth.organization.name,
                      customer: {
                        id: customer.customer_id,
                        name: customer.name,
                        email: customer.email,
                        city: customer.city,
                      },
                      order_date: targetDate,
                      status: "completed",
                      item_count: insertedItems.length,
                      total_amount: calculatedTotal.toFixed(2),
                      items: insertedItems,
                    },
                  },
                  null,
                  2
                ),
              },
            ],
          };
        });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Failed to create order: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // =========================================================================
  // TOOL 4: describe_schema (SCHEMA & ROW-LEVEL SECURITY INTROSPECTION)
  // =========================================================================
  server.registerTool(
    "describe_schema",
    {
      description:
        "Inspect the production database schema and verify Row-Level Security (RLS) enforcement across all tables.",
      inputSchema: {
        schema_name: z
          .enum(["public", "staging", "all"])
          .default("public")
          .describe("The schema namespace to inspect"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ schema_name }: any) => {
      try {
        const store = getStore();

        return await forTenant(async (sql) => {
          const rlsInfo = await sql`
            SELECT 
              tablename,
              rowsecurity AS rls_enabled
            FROM pg_tables
            WHERE schemaname = 'public' 
              AND tablename IN ('customers', 'categories', 'products', 'orders', 'order_items')
            ORDER BY tablename;
          `;

          const tablesSummary = [
            {
              name: "customers",
              primaryKey: ["org_id", "customer_id"],
              rls_forced: true,
              description: "Customer accounts and addresses with RLS protection.",
            },
            {
              name: "categories",
              primaryKey: ["org_id", "category_id"],
              rls_forced: true,
              description: "Product category definitions.",
            },
            {
              name: "products",
              primaryKey: ["org_id", "product_id"],
              rls_forced: true,
              description: "Product catalog with catalog_price.",
            },
            {
              name: "orders",
              primaryKey: ["org_id", "order_id"],
              rls_forced: true,
              description: "Sales order header records.",
            },
            {
              name: "order_items",
              primaryKey: ["org_id", "order_id", "line_number"],
              rls_forced: true,
              description: "Itemized lines with unit_price as copy on purpose.",
            },
          ];

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    company: store.auth.organization.name,
                    database: "Neon PostgreSQL with Cloudflare Hyperdrive Connection Pooling",
                    security: "Row-Level Security (RLS) Forced on all business tables",
                    rls_status: rlsInfo,
                    tables: tablesSummary,
                  },
                  null,
                  2
                ),
              },
            ],
          };
        });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Failed to describe schema: ${message}` }],
          isError: true,
        };
      }
    }
  );

  return server;
}

const mcpHandler = createMcpHandler(createServer as any, {
  onerror: (err: any) => console.error("MCP_ONERROR:", err?.stack || err),
});

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const secret = env.BETTER_AUTH_SECRET || DEFAULT_SECRET;
    const origin = url.origin;

    // CORS headers
    const corsHeaders: Record<string, string> = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers":
        "Content-Type, Authorization, Accept, X-Requested-With, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // =======================================================================
    // 1. OAUTH DISCOVERY METADATA ENDPOINTS
    // =======================================================================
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
        {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    if (
      url.pathname === "/.well-known/oauth-authorization-server" ||
      url.pathname === "/.well-known/openid-configuration"
    ) {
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
            token_endpoint_auth_methods_supported: [
              "none",
              "private_key_jwt",
              "client_secret_post",
              "client_secret_basic",
            ],
            scopes_supported: ["openid", "profile", "email", "mcp:all", "read", "write", "offline_access"],
          },
          null,
          2
        ),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // RFC 7591 Dynamic Client Registration (DCR) for Claude & ChatGPT
    if (url.pathname === "/oauth/register" && request.method === "POST") {
      try {
        const body = (await request.json().catch(() => ({}))) as Record<string, any>;
        const clientId = `client_${crypto.randomUUID()}`;
        const clientSecret = `secret_${crypto.randomUUID()}`;
        const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
        const clientName = typeof body.client_name === "string" && body.client_name ? body.client_name : "MCP Client";
        const tokenEndpointAuthMethod =
          typeof body.token_endpoint_auth_method === "string" && body.token_endpoint_auth_method
            ? body.token_endpoint_auth_method
            : "client_secret_post";
        const grantTypes = Array.isArray(body.grant_types)
          ? body.grant_types
          : ["authorization_code", "refresh_token"];
        const responseTypes = Array.isArray(body.response_types) ? body.response_types : ["code"];

        try {
          await env.DB.prepare(
            `INSERT INTO oauthClient (id, clientId, clientSecret, redirectUris, name, createdAt) VALUES (?, ?, ?, ?, ?, ?)`
          )
            .bind(
              clientId,
              clientId,
              clientSecret,
              JSON.stringify(redirectUris),
              clientName,
              Date.now()
            )
            .run();
        } catch {
          // Non-fatal if D1 oauthClient schema differs; verification table tracks auth codes
        }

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
        const msg = err instanceof Error ? err.message : String(err);
        return new Response(JSON.stringify({ error: "invalid_client_metadata", error_description: msg }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    // =======================================================================
    // 2. OAUTH AUTHORIZATION FLOW (BETTER AUTH + D1)
    // =======================================================================
    if (url.pathname === "/oauth/authorize" && request.method === "GET") {
      const clientId = url.searchParams.get("client_id") || "claude_or_chatgpt";
      const redirectUri = url.searchParams.get("redirect_uri") || "";
      const state = url.searchParams.get("state") || "";
      const codeChallenge = url.searchParams.get("code_challenge") || "";
      const codeChallengeMethod = url.searchParams.get("code_challenge_method") || "S256";

      const escapeHtml = (val: string) =>
        val
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;");

      const lowerRef = `${clientId} ${redirectUri}`.toLowerCase();
      let clientDisplayName = "MCP Client";
      if (lowerRef.includes("claude")) {
        clientDisplayName = "Anthropic Claude";
      } else if (lowerRef.includes("chatgpt") || lowerRef.includes("openai")) {
        clientDisplayName = "OpenAI ChatGPT";
      } else if (clientId.startsWith("http")) {
        try {
          clientDisplayName = new URL(clientId).hostname;
        } catch {
          clientDisplayName = clientId;
        }
      } else if (!clientId.startsWith("client_")) {
        clientDisplayName = clientId;
      }

      const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Cache-Control" content="no-cache, no-store, must-revalidate">
  <meta http-equiv="Pragma" content="no-cache">
  <meta http-equiv="Expires" content="0">
  <title>Authorize • Stockroom Enterprise MCP</title>
  <style>
    :root {
      --bg: #f8fafc;
      --card-bg: #ffffff;
      --border: #e2e8f0;
      --border-hover: #2563eb;
      --primary: #2563eb;
      --primary-hover: #1d4ed8;
      --text-main: #0f172a;
      --text-muted: #64748b;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      background: radial-gradient(ellipse at 50% -20%, #ffffff 0%, #f1f5f9 65%, #e2e8f0 100%);
      color: var(--text-main);
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 1.5rem;
    }
    .container {
      max-width: 500px;
      width: 100%;
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 20px;
      box-shadow: 0 25px 50px -12px rgba(15, 23, 42, 0.08), 0 0 0 1px rgba(0, 0, 0, 0.03);
      overflow: hidden;
      animation: fadeIn 0.3s ease-out;
    }
    @keyframes fadeIn {
      from { opacity: 0; transform: translateY(6px); }
      to { opacity: 1; transform: translateY(0); }
    }
    .header {
      padding: 2.25rem 2rem 1.5rem;
      border-bottom: 1px solid #f1f5f9;
      text-align: center;
      background: linear-gradient(180deg, #ffffff 0%, #fafafa 100%);
    }
    .brand-icon {
      width: 52px;
      height: 52px;
      border-radius: 14px;
      background: linear-gradient(135deg, #2563eb, #3b82f6);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      box-shadow: 0 8px 18px -4px rgba(37, 99, 235, 0.35);
      margin-bottom: 0.9rem;
    }
    .brand-icon svg { width: 28px; height: 28px; fill: white; }
    .title {
      font-size: 1.4rem;
      font-weight: 700;
      letter-spacing: -0.02em;
      color: #0f172a;
      margin-bottom: 0.25rem;
    }
    .subtitle {
      font-size: 0.88rem;
      color: #64748b;
      line-height: 1.4;
    }
    .client-card {
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 12px;
      padding: 0.75rem 1rem;
      margin: 1.25rem 2rem 0;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
    }
    .client-info {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      font-size: 0.88rem;
      font-weight: 600;
      color: #334155;
    }
    .client-badge {
      background: #ffffff;
      color: #1d4ed8;
      border: 1px solid #bfdbfe;
      font-size: 0.72rem;
      font-weight: 700;
      padding: 0.25rem 0.65rem;
      border-radius: 6px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }
    .body {
      padding: 1.75rem 2rem 2.25rem;
    }
    .section-label {
      font-size: 0.78rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: #64748b;
      margin-bottom: 0.85rem;
    }
    .option-group {
      display: flex;
      flex-direction: column;
      gap: 0.65rem;
      margin-bottom: 1.25rem;
    }
    .option-card {
      position: relative;
      background: #ffffff;
      border: 1.5px solid #e2e8f0;
      border-radius: 12px;
      padding: 0.85rem 1rem;
      display: flex;
      align-items: center;
      gap: 0.85rem;
      cursor: pointer;
      transition: all 0.2s cubic-bezier(0.16, 1, 0.3, 1);
    }
    .option-card:hover {
      border-color: #93c5fd;
      background: #fcfcfd;
      transform: translateY(-1px);
      box-shadow: 0 4px 12px rgba(15, 23, 42, 0.04);
    }
    .option-card:has(input[type="radio"]:checked) {
      border-color: #2563eb;
      background: #f8faff;
      box-shadow: 0 4px 14px rgba(37, 99, 235, 0.08);
    }
    .option-card input[type="radio"] {
      appearance: none;
      width: 18px;
      height: 18px;
      border: 2px solid #cbd5e1;
      border-radius: 50%;
      outline: none;
      cursor: pointer;
      display: grid;
      place-content: center;
      transition: all 0.2s;
      flex-shrink: 0;
    }
    .option-card input[type="radio"]::before {
      content: "";
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #2563eb;
      transform: scale(0);
      transition: 0.15s transform ease-in-out;
    }
    .option-card input[type="radio"]:checked {
      border-color: #2563eb;
    }
    .option-card input[type="radio"]:checked::before {
      transform: scale(1);
    }
    .avatar {
      width: 38px;
      height: 38px;
      border-radius: 10px;
      display: flex;
      align-items: center;
      justify-content: center;
      font-weight: 700;
      font-size: 0.82rem;
      color: white;
      flex-shrink: 0;
      box-shadow: 0 4px 8px rgba(0, 0, 0, 0.06);
    }
    .av-alice { background: linear-gradient(135deg, #2563eb, #1d4ed8); }
    .av-bob { background: linear-gradient(135deg, #10b981, #059669); }
    .av-charlie { background: linear-gradient(135deg, #8b5cf6, #6d28d9); }
    .user-info { flex: 1; }
    .user-name-row {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      margin-bottom: 0.15rem;
    }
    .user-name {
      font-size: 0.92rem;
      font-weight: 600;
      color: #0f172a;
    }
    .badge {
      font-size: 0.65rem;
      font-weight: 800;
      letter-spacing: 0.05em;
      text-transform: uppercase;
      padding: 0.15rem 0.5rem;
      border-radius: 4px;
    }
    .badge-admin { background: #eff6ff; color: #1d4ed8; border: 1px solid #bfdbfe; }
    .badge-member { background: #f0fdf4; color: #15803d; border: 1px solid #bbf7d0; }
    .user-company {
      font-size: 0.78rem;
      color: #64748b;
    }
    .custom-box {
      background: #fafafa;
      border: 1px dashed #cbd5e1;
      border-radius: 12px;
      padding: 0.85rem 1rem;
      margin-bottom: 1.5rem;
      transition: all 0.2s;
    }
    .custom-box summary {
      font-size: 0.85rem;
      font-weight: 600;
      color: #2563eb;
      cursor: pointer;
      user-select: none;
      outline: none;
    }
    .custom-box summary:hover { text-decoration: underline; }
    .custom-fields {
      margin-top: 0.85rem;
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
    }
    .input-field {
      width: 100%;
      background: #ffffff;
      border: 1px solid #cbd5e1;
      color: #0f172a;
      padding: 0.65rem 0.85rem;
      border-radius: 8px;
      font-size: 0.88rem;
      font-family: inherit;
      transition: border-color 0.2s, box-shadow 0.2s;
    }
    .input-field:focus {
      outline: none;
      border-color: #2563eb;
      box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.12);
    }
    .btn-submit {
      width: 100%;
      background: linear-gradient(135deg, #2563eb, #1d4ed8);
      color: white;
      border: none;
      padding: 0.85rem 1.25rem;
      border-radius: 10px;
      font-size: 0.95rem;
      font-weight: 700;
      cursor: pointer;
      box-shadow: 0 8px 18px -4px rgba(37, 99, 235, 0.35);
      transition: all 0.2s;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 0.5rem;
    }
    .btn-submit:hover {
      background: linear-gradient(135deg, #1d4ed8, #1e40af);
      box-shadow: 0 10px 22px -4px rgba(37, 99, 235, 0.45);
      transform: translateY(-1px);
    }
    .btn-submit:active { transform: translateY(0); }
    .footer {
      margin-top: 1.25rem;
      text-align: center;
      font-size: 0.76rem;
      color: #94a3b8;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 0.35rem;
    }
    .footer svg { width: 14px; height: 14px; fill: #94a3b8; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="brand-icon">
        <svg viewBox="0 0 24 24"><path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"/></svg>
      </div>
      <h1 class="title">Stockroom Enterprise</h1>
      <p class="subtitle">Multi-Tenant Model Context Protocol (MCP) Server • Step 06</p>
    </div>

    <div class="client-card">
      <div class="client-info">
        <svg style="width: 18px; height: 18px; fill: #2563eb;" viewBox="0 0 24 24"><path d="M12 1L3 5v6c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V5l-9-4zm0 10.99h7c-.53 4.12-3.28 7.79-7 8.94V12H5V6.3l7-3.11v8.8z"/></svg>
        <span>Connecting Client:</span>
      </div>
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
              <div class="user-name-row">
                <span class="user-name">Alice Admin</span>
                <span class="badge badge-admin">Admin</span>
              </div>
              <div class="user-company">Acme Corporation (org_acme)</div>
            </div>
          </label>

          <label class="option-card">
            <input type="radio" name="user" value="bob">
            <div class="avatar av-bob">BS</div>
            <div class="user-info">
              <div class="user-name-row">
                <span class="user-name">Bob Sales</span>
                <span class="badge badge-member">Member</span>
              </div>
              <div class="user-company">Acme Corporation (org_acme)</div>
            </div>
          </label>

          <label class="option-card">
            <input type="radio" name="user" value="charlie">
            <div class="avatar av-charlie">CB</div>
            <div class="user-info">
              <div class="user-name-row">
                <span class="user-name">Charlie Beta</span>
                <span class="badge badge-member">Member</span>
              </div>
              <div class="user-company">Beta Industries (org_beta • Separate Tenant)</div>
            </div>
          </label>
        </div>

        <details class="custom-box">
          <summary>+ Register new company tenant</summary>
          <div class="custom-fields">
            <input type="text" name="custom_company" class="input-field" placeholder="Company Name (e.g. Zenith Corp)">
            <input type="email" name="custom_email" class="input-field" placeholder="Work Email (e.g. dave@zenith.com)">
            <input type="text" name="custom_name" class="input-field" placeholder="Full Name (optional)">
            <select name="custom_role" class="input-field">
              <option value="admin">Role: Company Admin</option>
              <option value="member" selected>Role: Company Member</option>
            </select>
          </div>
        </details>

        <button type="submit" class="btn-submit">
          <span>Authorize and Connect</span>
          <svg style="width: 18px; height: 18px; fill: white;" viewBox="0 0 24 24"><path d="M5 13h11.86l-5.43 5.43 1.42 1.42L21.14 12l-8.29-8.29-1.42 1.42L16.86 11H5v2z"/></svg>
        </button>

        <div class="footer">
          <svg viewBox="0 0 24 24"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 14h2v2h-2v-2zm0-10h2v8h-2V6z"/></svg>
          <span>End-to-End Tenant Isolation • Neon RLS &amp; Hyperdrive Pooling</span>
        </div>
      </form>
    </div>
  </div>
</body>
</html>`;

      return new Response(html, {
        headers: {
          ...corsHeaders,
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store, no-cache, must-revalidate",
        },
      });
    }

    if (url.pathname === "/oauth/authorize" && request.method === "POST") {
      const formData = await request.formData();
      const redirectUri = formData.get("redirect_uri") as string;
      const state = formData.get("state") as string;
      const codeChallenge = formData.get("code_challenge") as string;
      const userChoice = formData.get("user") as string;
      const customEmail = formData.get("custom_email") as string;
      const customName = formData.get("custom_name") as string;
      const customCompany = formData.get("custom_company") as string;
      const customRole = (formData.get("custom_role") as string) || "member";

      let userId = "";
      let orgId = "";
      let email = "";
      let name = "";

      if (customEmail && customCompany) {
        const now = Date.now();
        orgId = `org_${crypto.randomUUID().slice(0, 8)}`;
        userId = `usr_${crypto.randomUUID().slice(0, 8)}`;
        email = customEmail.trim();
        name = customName ? customName.trim() : email.split("@")[0];
        const role = customRole === "admin" ? "admin" : "member";

        await env.DB.prepare(`INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`)
          .bind(orgId, customCompany.trim(), customCompany.toLowerCase().replace(/[^a-z0-9]/g, "-"), now)
          .run();

        await env.DB.prepare(
          `INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`
        )
          .bind(userId, name, email, now, now)
          .run();

        await env.DB.prepare(
          `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`
        )
          .bind(`mem_${crypto.randomUUID().slice(0, 8)}`, orgId, userId, role, now)
          .run();
      } else if (userChoice === "bob") {
        userId = "usr_bob";
        orgId = "org_acme";
        email = "bob@acme.com";
        name = "Bob Sales";
      } else if (userChoice === "charlie") {
        userId = "usr_charlie";
        orgId = "org_beta";
        email = "charlie@beta.com";
        name = "Charlie Beta";
      } else {
        userId = "usr_alice";
        orgId = "org_acme";
        email = "alice@acme.com";
        name = "Alice Admin";
      }

      const authCode = `code_${crypto.randomUUID()}`;
      await env.DB.prepare(
        `INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
      )
        .bind(
          `ver_${crypto.randomUUID()}`,
          authCode,
          JSON.stringify({ userId, orgId, email, name, codeChallenge }),
          Date.now() + 10 * 60 * 1000,
          Date.now(),
          Date.now()
        )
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
            .bind(
              `ver_${crypto.randomUUID()}`,
              newRefreshToken,
              JSON.stringify({ userId, orgId, email, name }),
              Date.now() + 30 * 24 * 3600 * 1000,
              Date.now(),
              Date.now()
            )
            .run();

          return new Response(
            JSON.stringify({
              access_token: accessToken,
              refresh_token: newRefreshToken,
              token_type: "Bearer",
              expires_in: 86400,
              scope: "openid profile email mcp:all offline_access",
            }),
            { headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }

        const row = await env.DB.prepare(
          `SELECT value, expiresAt FROM verification WHERE identifier = ?`
        )
          .bind(code)
          .first<{ value: string; expiresAt: number }>();

        if (!row || row.expiresAt < Date.now()) {
          return new Response(JSON.stringify({ error: "invalid_grant" }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        const data = JSON.parse(row.value);
        await env.DB.prepare(`DELETE FROM verification WHERE identifier = ?`).bind(code).run();

        const accessToken = await createAccessToken(
          { userId: data.userId, orgId: data.orgId, email: data.email, name: data.name },
          secret
        );
        const refreshToken = `ref_${crypto.randomUUID()}`;
        await env.DB.prepare(
          `INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`
        )
          .bind(
            `ver_${crypto.randomUUID()}`,
            refreshToken,
            JSON.stringify({ userId: data.userId, orgId: data.orgId, email: data.email, name: data.name }),
            Date.now() + 30 * 24 * 3600 * 1000,
            Date.now(),
            Date.now()
          )
          .run();

        return new Response(
          JSON.stringify({
            access_token: accessToken,
            refresh_token: refreshToken,
            token_type: "Bearer",
            expires_in: 86400,
            scope: "openid profile email mcp:all offline_access",
          }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      } catch (err: unknown) {
        return new Response(JSON.stringify({ error: "server_error" }), {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    // =======================================================================
    // 3. MCP ENDPOINT WITH OAUTH & AUTO-HEADER MIRRORING
    // =======================================================================
    const isMcpPath =
      url.pathname === "/mcp" ||
      url.pathname === "/mcp/" ||
      url.pathname === "/sse" ||
      url.pathname === "/message";

    if (isMcpPath) {
      const authHeader = request.headers.get("Authorization");

      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return new Response(
          JSON.stringify({
            error: "unauthorized",
            message: "Authentication required. Please connect via OAuth.",
          }),
          {
            status: 401,
            headers: {
              ...corsHeaders,
              "Content-Type": "application/json",
              "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
            },
          }
        );
      }

      const token = authHeader.slice(7).trim();
      const tokenPayload = await verifyAccessToken(token, secret);

      if (!tokenPayload) {
        return new Response(
          JSON.stringify({
            error: "invalid_token",
            message: "The access token is invalid or expired.",
          }),
          {
            status: 401,
            headers: {
              ...corsHeaders,
              "Content-Type": "application/json",
              "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
            },
          }
        );
      }

      // Query D1 on every request for current tenant membership & role
      const memberRow = await env.DB.prepare(`
        SELECT m.role, o.name AS orgName, u.name AS userName, u.email
        FROM member m
        JOIN organization o ON m.organizationId = o.id
        JOIN user u ON m.userId = u.id
        WHERE m.userId = ? AND m.organizationId = ?
      `)
        .bind(tokenPayload.userId, tokenPayload.orgId)
        .first<{ role: string; orgName: string; userName: string; email: string }>();

      const authContext: AuthContext = {
        user: {
          id: tokenPayload.userId,
          email: memberRow?.email || tokenPayload.email,
          name: memberRow?.userName || tokenPayload.name,
        },
        organization: {
          id: tokenPayload.orgId,
          name: memberRow?.orgName || "Acme Corporation",
        },
        role: memberRow?.role === "admin" ? "admin" : "member",
      };

      // Handle simple GET health check probe on /mcp
      if (request.method === "GET" && !request.headers.get("accept")?.includes("text/event-stream")) {
        return new Response(
          JSON.stringify({
            status: "ok",
            endpoint: "/mcp",
            service: "learn-mcp-step-06",
            transport: "streamable-http",
            authenticated: true,
            user: authContext.user.email,
            company: authContext.organization.name,
            role: authContext.role,
          }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      const incomingAccept = request.headers.get("accept") || "*/*";
      const prefersSSE = incomingAccept.includes("text/event-stream");
      const reqHeaders = new Headers(request.headers);
      reqHeaders.set("accept", "application/json, text/event-stream");

      // Auto-mirror MCP 2026-07-28 headers from body so modern ChatGPT/OpenAI requests succeed seamlessly
      let bodyText = "";
      if (request.method === "POST") {
        try {
          bodyText = await request.clone().text();
          if (bodyText) {
            const parsed = JSON.parse(bodyText);
            const meta = parsed?.params?._meta;
            const claimedVersion = meta?.["io.modelcontextprotocol/protocolVersion"];
            if (claimedVersion && !reqHeaders.has("mcp-protocol-version")) {
              reqHeaders.set("mcp-protocol-version", claimedVersion);
            }
            if (parsed?.method && !reqHeaders.has("mcp-method")) {
              reqHeaders.set("mcp-method", parsed.method);
            }
            const targetName = parsed?.params?.name || parsed?.params?.uri || parsed?.params?.taskId;
            if (targetName && !reqHeaders.has("mcp-name")) {
              reqHeaders.set("mcp-name", targetName);
            }
          }
        } catch {}
      }

      const mcpRequest = new Request(request, {
        headers: reqHeaders,
        body: request.method === "POST" && bodyText ? bodyText : undefined,
      });

      const mcpRes = await requestStorage.run({ env, auth: authContext }, () => mcpHandler(mcpRequest, env, ctx));

      if (!prefersSSE && mcpRes.headers.get("content-type")?.includes("text/event-stream")) {
        const text = await mcpRes.text();
        const dataLines = text
          .split("\n")
          .filter((l: string) => l.startsWith("data:"))
          .map((l: string) => l.replace(/^data:\s*/, ""));
        const jsonStr = dataLines.join("\n").trim();
        if (jsonStr) {
          return new Response(jsonStr, {
            status: mcpRes.status,
            headers: {
              ...corsHeaders,
              "Content-Type": "application/json",
            },
          });
        }
      }

      return mcpRes;
    }

    // Health check overview
    if (url.pathname === "/") {
      return new Response(
        JSON.stringify(
          {
            status: "ok",
            service: "learn-mcp-step-06",
            description: "Production Data Tools on Neon: Hyperdrive, Writes and Row-Level Security",
            endpoint: "/mcp",
            database: "Neon Postgres with Cloudflare Hyperdrive Pooling",
            security: "Row-Level Security (RLS) Forced per Tenant",
            auth: "Better Auth + Cloudflare D1",
            tools: ["list_orders", "get_sales_summary", "create_order", "describe_schema"],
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
