import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { neon } from "@neondatabase/serverless";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { createAccessToken, verifyAccessToken, handleOAuthRoutes } from "./auth";

export { createAccessToken, verifyAccessToken };

export interface Env {
  DB: D1Database;             // D1 used strictly for Better Auth & sign-in state
  DATABASE_URL: string;       // Neon serverless Postgres connection string (Wrangler secret)
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_URL?: string;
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

// Request-scoped storage providing env and verified tenant auth to tool handlers
export const requestStorage = new AsyncLocalStorage<RequestStore>();

const DEFAULT_SECRET = "learn-mcp-bootcamp-secret-key-32-chars-long!!";

/**
 * Creates an McpServer instance with Relational Database tools backed by Neon Postgres.
 * Exposes 3 read-only tools:
 * 1. describe_schema: Explore 3NF schema tables, columns, primary and foreign keys
 * 2. answer_business_question: Fixed, parameterized business queries scoped to the tenant
 * 3. compare_designs: Compares answers between flat spreadsheet staging vs 3NF normalized tables
 */
function createServer() {
  const server = new McpServer(
    {
      name: "learn-mcp-step-05",
      version: "0.1.0",
    },
    {
      instructions:
        "Stockroom sales intelligence assistant backed by a 3NF normalized Neon Postgres relational database. All sales analytics and queries are strictly isolated to your authenticated company.",
    }
  );

  function getStore(): RequestStore {
    const store = requestStorage.getStore();
    if (!store) {
      throw new Error("Request store is unavailable in current execution context.");
    }
    return store;
  }

  function getDb() {
    const store = getStore();
    if (!store.env.DATABASE_URL) {
      throw new Error("Neon DATABASE_URL secret is not configured on this Worker.");
    }
    return neon(store.env.DATABASE_URL);
  }

  // =========================================================================
  // TOOL 1: describe_schema (READ-ONLY SCHEMA INTROSPECTION)
  // =========================================================================
  server.registerTool(
    "describe_schema",
    {
      description:
        "Inspect the relational database architecture: lists all tables, columns, data types, primary keys, and foreign keys. Explains the 3NF normalized design.",
      inputSchema: {
        schema_name: z
          .enum(["public", "staging", "all"])
          .default("public")
          .describe("Select 'public' for 3NF normalized tables, 'staging' for raw flat spreadsheet, or 'all'"),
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
        const sql = getDb();

        const tablesInfo = await sql`
          SELECT 
            table_schema,
            table_name,
            column_name,
            data_type,
            is_nullable
          FROM information_schema.columns
          WHERE table_schema IN ('public', 'staging')
          ORDER BY table_schema, table_name, ordinal_position;
        `;

        const normalizedTables = [
          {
            name: "customers",
            description: "Stores unique customer records (1 row per client). Eliminates city and contact update anomalies.",
            primaryKey: ["org_id", "customer_id"],
            foreignKeys: [],
            columns: ["org_id (TEXT)", "customer_id (TEXT)", "name (TEXT)", "email (TEXT)", "city (TEXT)", "created_at (TIMESTAMP)"],
          },
          {
            name: "categories",
            description: "Product category catalog (Hardware, Networking, Sensors).",
            primaryKey: ["org_id", "category_id"],
            foreignKeys: [],
            columns: ["org_id (TEXT)", "category_id (TEXT)", "name (TEXT)", "description (TEXT)"],
          },
          {
            name: "products",
            description: "Product catalog with current catalog prices.",
            primaryKey: ["org_id", "product_id"],
            foreignKeys: ["(org_id, category_id) -> categories(org_id, category_id)"],
            columns: ["org_id (TEXT)", "product_id (TEXT)", "category_id (TEXT)", "name (TEXT)", "description (TEXT)", "catalog_price (NUMERIC)"],
          },
          {
            name: "orders",
            description: "Header for each placed order transaction.",
            primaryKey: ["org_id", "order_id"],
            foreignKeys: ["(org_id, customer_id) -> customers(org_id, customer_id)"],
            columns: ["org_id (TEXT)", "order_id (TEXT)", "customer_id (TEXT)", "order_date (DATE)", "status (TEXT)"],
          },
          {
            name: "order_items",
            description: "Individual line items on an order. Storing unit_price here is a deliberate 'copy on purpose' to preserve historical price at sale.",
            primaryKey: ["org_id", "order_id", "line_number"],
            foreignKeys: [
              "(org_id, order_id) -> orders(org_id, order_id)",
              "(org_id, product_id) -> products(org_id, product_id)",
            ],
            columns: ["org_id (TEXT)", "order_id (TEXT)", "line_number (INT)", "product_id (TEXT)", "quantity (INT)", "unit_price (NUMERIC)", "line_total (GENERATED)"],
          },
        ];

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  company: store.auth.organization.name,
                  target_schema: schema_name,
                  overview: "Relational database in Third Normal Form (3NF) on Neon Postgres. Multi-tenant isolation is enforced on every table via composite keys starting with org_id.",
                  tables: normalizedTables,
                  live_database_columns_count: tablesInfo.length,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Failed to describe schema: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // =========================================================================
  // TOOL 2: answer_business_question (FIXED, SAFE PARAMETERIZED SQL QUERIES)
  // =========================================================================
  const BusinessQuestionsEnum = z.enum([
    "monthly_revenue",
    "top_products",
    "best_customers",
    "revenue_by_category",
    "average_order_value",
    "repeat_customers",
    "orders_by_city",
    "recent_orders",
    "inventory_catalog",
    "sales_summary",
  ]);

  server.registerTool(
    "answer_business_question",
    {
      description:
        "Execute one of 10 pre-defined, parameterized business intelligence questions against the 3NF sales database. Queries are strictly scoped to your authenticated company.",
      inputSchema: {
        question: BusinessQuestionsEnum.describe("The business intelligence question to answer"),
        limit: z.number().int().min(1).max(50).default(10).describe("Maximum rows to return"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, limit }: any) => {
      try {
        const store = getStore();
        const sql = getDb();
        const orgId = store.auth.organization.id;

        let queryResult: any[] = [];
        let queryDescription = "";

        switch (question) {
          case "monthly_revenue":
            queryDescription = "Total sales revenue and order volume broken down by month.";
            queryResult = await sql`
              SELECT 
                TO_CHAR(o.order_date, 'YYYY-MM') AS month,
                COUNT(DISTINCT o.order_id) AS total_orders,
                COALESCE(SUM(oi.line_total), 0)::NUMERIC(10,2) AS total_revenue
              FROM orders o
              JOIN order_items oi ON o.org_id = oi.org_id AND o.order_id = oi.order_id
              WHERE o.org_id = ${orgId}
              GROUP BY TO_CHAR(o.order_date, 'YYYY-MM')
              ORDER BY month DESC
              LIMIT ${limit};
            `;
            break;

          case "top_products":
            queryDescription = "Top products ranked by units sold and cumulative sales revenue.";
            queryResult = await sql`
              SELECT 
                p.product_id,
                p.name AS product_name,
                c.name AS category,
                SUM(oi.quantity) AS total_units_sold,
                SUM(oi.line_total)::NUMERIC(10,2) AS total_revenue
              FROM order_items oi
              JOIN products p ON oi.org_id = p.org_id AND oi.product_id = p.product_id
              JOIN categories c ON p.org_id = c.org_id AND p.category_id = c.category_id
              WHERE oi.org_id = ${orgId}
              GROUP BY p.product_id, p.name, c.name
              ORDER BY total_revenue DESC
              LIMIT ${limit};
            `;
            break;

          case "best_customers":
            queryDescription = "Top enterprise customers ranked by total spend.";
            queryResult = await sql`
              SELECT 
                c.customer_id,
                c.name AS customer_name,
                c.city,
                COUNT(DISTINCT o.order_id) AS orders_count,
                COALESCE(SUM(oi.line_total), 0)::NUMERIC(10,2) AS total_spent
              FROM customers c
              JOIN orders o ON c.org_id = o.org_id AND c.customer_id = o.customer_id
              JOIN order_items oi ON o.org_id = oi.org_id AND o.order_id = oi.order_id
              WHERE c.org_id = ${orgId}
              GROUP BY c.customer_id, c.name, c.city
              ORDER BY total_spent DESC
              LIMIT ${limit};
            `;
            break;

          case "revenue_by_category":
            queryDescription = "Sales distribution and revenue share across product categories.";
            queryResult = await sql`
              SELECT 
                cat.name AS category_name,
                COUNT(DISTINCT oi.order_id) AS orders_count,
                SUM(oi.quantity) AS total_items_sold,
                SUM(oi.line_total)::NUMERIC(10,2) AS category_revenue
              FROM categories cat
              JOIN products p ON cat.org_id = p.org_id AND cat.category_id = p.category_id
              JOIN order_items oi ON p.org_id = oi.org_id AND p.product_id = oi.product_id
              WHERE cat.org_id = ${orgId}
              GROUP BY cat.name
              ORDER BY category_revenue DESC
              LIMIT ${limit};
            `;
            break;

          case "average_order_value":
            queryDescription = "Average transaction value (AOV) across completed company orders.";
            queryResult = await sql`
              WITH order_totals AS (
                SELECT 
                  o.order_id,
                  SUM(oi.line_total) AS order_total
                FROM orders o
                JOIN order_items oi ON o.org_id = oi.org_id AND o.order_id = oi.order_id
                WHERE o.org_id = ${orgId}
                GROUP BY o.order_id
              )
              SELECT 
                COUNT(*)::INT AS total_completed_orders,
                ROUND(AVG(order_total), 2) AS average_order_value,
                ROUND(MIN(order_total), 2) AS min_order_value,
                ROUND(MAX(order_total), 2) AS max_order_value
              FROM order_totals;
            `;
            break;

          case "repeat_customers":
            queryDescription = "Clients with more than one placed order.";
            queryResult = await sql`
              SELECT 
                c.customer_id,
                c.name AS customer_name,
                c.email,
                COUNT(o.order_id) AS order_count,
                SUM(oi.line_total)::NUMERIC(10,2) AS lifetime_value
              FROM customers c
              JOIN orders o ON c.org_id = o.org_id AND c.customer_id = o.customer_id
              JOIN order_items oi ON o.org_id = oi.org_id AND o.order_id = oi.order_id
              WHERE c.org_id = ${orgId}
              GROUP BY c.customer_id, c.name, c.email
              HAVING COUNT(o.order_id) > 1
              ORDER BY order_count DESC, lifetime_value DESC
              LIMIT ${limit};
            `;
            break;

          case "orders_by_city":
            queryDescription = "Regional sales breakdown and revenue contribution per city.";
            queryResult = await sql`
              SELECT 
                c.city,
                COUNT(DISTINCT c.customer_id) AS customer_count,
                COUNT(DISTINCT o.order_id) AS order_count,
                SUM(oi.line_total)::NUMERIC(10,2) AS city_revenue
              FROM customers c
              JOIN orders o ON c.org_id = o.org_id AND c.customer_id = o.customer_id
              JOIN order_items oi ON o.org_id = oi.org_id AND o.order_id = oi.order_id
              WHERE c.org_id = ${orgId}
              GROUP BY c.city
              ORDER BY city_revenue DESC
              LIMIT ${limit};
            `;
            break;

          case "recent_orders":
            queryDescription = "Most recent sales orders with customer and amount details.";
            queryResult = await sql`
              SELECT 
                o.order_id,
                o.order_date,
                c.name AS customer_name,
                c.city,
                COUNT(oi.line_number) AS item_count,
                SUM(oi.line_total)::NUMERIC(10,2) AS order_total
              FROM orders o
              JOIN customers c ON o.org_id = c.org_id AND o.customer_id = c.customer_id
              JOIN order_items oi ON o.org_id = oi.org_id AND o.order_id = oi.order_id
              WHERE o.org_id = ${orgId}
              GROUP BY o.order_id, o.order_date, c.name, c.city
              ORDER BY o.order_date DESC
              LIMIT ${limit};
            `;
            break;

          case "inventory_catalog":
            queryDescription = "Full inventory price book and product categories.";
            queryResult = await sql`
              SELECT 
                p.product_id,
                p.name AS product_name,
                c.name AS category_name,
                p.catalog_price,
                p.description
              FROM products p
              JOIN categories c ON p.org_id = c.org_id AND p.category_id = c.category_id
              WHERE p.org_id = ${orgId}
              ORDER BY c.name, p.name
              LIMIT ${limit};
            `;
            break;

          case "sales_summary":
          default:
            queryDescription = "Executive sales overview (Gross revenue, total customers, units sold).";
            queryResult = await sql`
              SELECT 
                COUNT(DISTINCT o.order_id)::INT AS total_orders,
                COUNT(DISTINCT o.customer_id)::INT AS unique_buyers,
                COALESCE(SUM(oi.quantity), 0)::INT AS total_units_sold,
                COALESCE(SUM(oi.line_total), 0)::NUMERIC(10,2) AS gross_revenue
              FROM orders o
              JOIN order_items oi ON o.org_id = oi.org_id AND o.order_id = oi.order_id
              WHERE o.org_id = ${orgId};
            `;
            break;
        }

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  company: store.auth.organization.name,
                  question,
                  description: queryDescription,
                  count: queryResult.length,
                  results: queryResult,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Error running business question "${question}": ${message}` }],
          isError: true,
        };
      }
    }
  );

  // =========================================================================
  // TOOL 3: compare_designs (HIGHLIGHTS SPREADSHEET ANOMALIES VS 3NF)
  // =========================================================================
  server.registerTool(
    "compare_designs",
    {
      description:
        "Compares queries run on the flat unnormalized staging spreadsheet against the 3NF relational tables, highlighting update, insert, and delete anomalies.",
      inputSchema: {
        comparison_case: z
          .enum(["customer_city_anomaly", "multi_product_cells", "total_revenue_drift"])
          .default("customer_city_anomaly")
          .describe("The design anomaly case to evaluate"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ comparison_case }: any) => {
      try {
        const store = getStore();
        const sql = getDb();
        const orgId = store.auth.organization.id;

        if (comparison_case === "customer_city_anomaly") {
          // Flat table stores customer city on every order row. In staging, Alpha Corp has two conflicting cities!
          const flatRows = await sql`
            SELECT DISTINCT customer_id, customer_name, customer_city
            FROM staging.flat_sales
            WHERE org_id = ${orgId} AND customer_id = 'CUST-001';
          `;

          const normalizedRows = await sql`
            SELECT customer_id, name AS customer_name, city
            FROM customers
            WHERE org_id = ${orgId} AND customer_id = 'CUST-001';
          `;

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    anomaly: "Update Anomaly (3NF Violation in Flat Design)",
                    explanation:
                      "In a flat spreadsheet, customer address is repeated on every order. When Alpha Corp moved from Karachi to Lahore, older rows kept 'Karachi' while new rows had 'Lahore', causing the customer to have 2 conflicting locations simultaneously! In 3NF, the customer table stores the city once.",
                    flat_spreadsheet_result: flatRows,
                    normalized_3nf_result: normalizedRows,
                    conclusion:
                      "3NF guarantees that each customer has exactly 1 single source of truth for their location.",
                  },
                  null,
                  2
                ),
              },
            ],
          };
        } else if (comparison_case === "multi_product_cells") {
          const flatUnpacked = await sql`
            SELECT order_id, product_name, quantity, line_total
            FROM staging.flat_sales
            WHERE org_id = ${orgId} AND order_id = 'ORD-1003';
          `;

          const normalizedItems = await sql`
            SELECT oi.order_id, oi.line_number, p.name AS product_name, oi.quantity, oi.unit_price, oi.line_total
            FROM order_items oi
            JOIN products p ON oi.org_id = p.org_id AND oi.product_id = p.product_id
            WHERE oi.org_id = ${orgId} AND oi.order_id = 'ORD-1003';
          `;

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    anomaly: "First Normal Form (1NF) Violation in Flat Design",
                    explanation:
                      "Order ORD-1003 in flat staging combined multiple products in a single cell ('Cloud Gateway V2, Heavy Duty Cables'). SQL cannot easily group, sum, or calculate inventory per product when cells contain compound values. In 1NF/3NF, each order item is a distinct, atomic row.",
                    flat_staging_raw: flatUnpacked,
                    normalized_atomic_items: normalizedItems,
                    conclusion:
                      "Atomic rows allow accurate inventory tracking and proper price decomposition.",
                  },
                  null,
                  2
                ),
              },
            ],
          };
        } else {
          // total_revenue_drift
          const flatSum = await sql`
            SELECT 
              COUNT(*)::INT AS row_count,
              SUM(line_total)::NUMERIC(10,2) AS total_revenue
            FROM staging.flat_sales
            WHERE org_id = ${orgId};
          `;

          const normalizedSum = await sql`
            SELECT 
              COUNT(DISTINCT o.order_id)::INT AS order_count,
              COUNT(*)::INT AS item_count,
              SUM(oi.line_total)::NUMERIC(10,2) AS total_revenue
            FROM orders o
            JOIN order_items oi ON o.org_id = oi.org_id AND o.order_id = oi.order_id
            WHERE o.org_id = ${orgId};
          `;

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    comparison: "Total Revenue and Aggregation Consistency",
                    flat_spreadsheet: flatSum[0],
                    normalized_3nf: normalizedSum[0],
                    conclusion:
                      "While gross totals match after data cleaning, 3NF ensures that data integrity constraints (FOREIGN KEY, NOT NULL, CHECK) prevent orphaned records and corrupt totals.",
                  },
                  null,
                  2
                ),
              },
            ],
          };
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Error comparing designs: ${message}` }],
          isError: true,
        };
      }
    }
  );

  return server;
}

const mcpHandler = createMcpHandler(createServer as any);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const secret = env.BETTER_AUTH_SECRET || DEFAULT_SECRET;
    const origin = url.origin;

    const corsHeaders: Record<string, string> = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
      "Access-Control-Expose-Headers": "mcp-session-id",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    const authRes = await handleOAuthRoutes(request, env.DB, secret, origin, corsHeaders, {
      stepLabel: "Step 05 · Neon Relational Databases",
      footerText: "Stockroom Enterprise · Step 05 OAuth 2.1 + PKCE",
    });
    if (authRes) return authRes;

    // =======================================================================
    // 3. MCP ENDPOINT WITH OAUTH AUTHENTICATION
    // =======================================================================

    const isMcpPath =
      url.pathname === "/mcp" ||
      url.pathname === "/mcp/" ||
      url.pathname === "/sse" ||
      url.pathname === "/message" ||
      (url.pathname === "/" && request.method === "POST");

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
            service: "learn-mcp-step-05",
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

      // ChatGPT / OpenAI MCP client sends JSON-RPC body with protocol version and method in params,
      // but omits the strict standard HTTP headers (MCP-Protocol-Version, Mcp-Method, Mcp-Name) required by @modelcontextprotocol/server.
      // Mirror them here so modern MCP protocol validation passes seamlessly.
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
            service: "learn-mcp-step-05",
            description: "Relational Databases and Normal Forms with Neon Postgres",
            endpoint: "/mcp",
            database: "Neon Postgres (3NF Normalized Sales Schema)",
            auth: "Better Auth + Cloudflare D1",
            tools: ["describe_schema", "answer_business_question", "compare_designs"],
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
