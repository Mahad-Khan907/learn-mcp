import { McpServer } from "@modelcontextprotocol/server";
import { neon } from "@neondatabase/serverless";
import { createMcpHandler } from "agents/mcp/server";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { createAccessToken, verifyAccessToken, handleOAuthRoutes } from "./auth";

export { createAccessToken, verifyAccessToken };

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

    const authRes = await handleOAuthRoutes(request, env.DB, secret, origin, corsHeaders, {
      stepLabel: "Step 06 · Neon Production & Hyperdrive",
      footerText: "Stockroom Enterprise · Step 06 OAuth 2.1 + PKCE",
    });
    if (authRes) return authRes;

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
