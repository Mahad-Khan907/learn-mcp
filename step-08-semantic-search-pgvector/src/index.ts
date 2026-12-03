import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { embed, toPgVector, type EmbedEnv } from "./embeddings";
import { SEED_POLICIES } from "../db/embed";
import {
  resolveTenantContext,
  tenantKey,
  withTenantDb,
  type TenantContext,
  type TenantEnv,
  type TokenClaims,
} from "./tenant";

export interface Env extends TenantEnv, EmbedEnv {
  DB: D1Database;
  SETTINGS_KV?: KVNamespace;
  AI?: Ai;
  USE_TEST_EMBEDDER?: string;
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
  const exp = payload.exp || Math.floor(Date.now() / 1000) + 86400;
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

function getSimilarityThreshold(env: EmbedEnv): number {
  return env.USE_TEST_EMBEDDER === "true" || !env.AI ? 0.35 : 0.52;
}

function createSalesServer(): McpServer {
  const server = new McpServer({
    name: "Stockroom Semantic Search & Sales Server (Step 08)",
    version: "1.0.0",
  });

  // =========================================================================
  // TOOL 1: search_sales_policy (PGVECTOR SEMANTIC SEARCH THAT CITES OR ABSTAINS)
  // =========================================================================
  server.registerTool(
    "search_sales_policy",
    {
      description:
        "Search the authenticated company's sales policies (discounts, returns, credit terms) by meaning using pgvector. Always cite the returned document_id and line number in your answer. If abstained is true, tell the user the company policies do not cover that question.",
      inputSchema: z.object({
        query: z
          .string()
          .min(2)
          .max(500)
          .describe("Natural-language policy question (e.g. 'Can I give a 15% discount to a new customer?')"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query }) => {
      try {
        const store = getStore();
        const queryVec = toPgVector(await embed(query, store.env));
        const threshold = getSimilarityThreshold(store.env);

        return await forTenant(async (sql) => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const rows = (await sql`
            SELECT
              document_id,
              line,
              content,
              ROUND((1 - (embedding <=> ${queryVec}::vector))::NUMERIC, 4)::FLOAT AS similarity
            FROM policy_passages
            ORDER BY embedding <=> ${queryVec}::vector ASC
            LIMIT 3;
          `) as Array<{ document_id: string; line: number; content: string; similarity: number }>;

          const topSimilarity = rows[0]?.similarity ?? 0;
          if (rows.length === 0 || topSimilarity < threshold) {
            const payload = {
              company: store.tenant.orgName,
              abstained: true,
              threshold,
              top_similarity: topSimilarity,
              passages: [],
              message:
                "No policy passage met the similarity threshold. Tell the user clearly that the company's policies do not cover this question.",
            };
            return {
              content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
              structuredContent: payload,
            };
          }

          const payload = {
            company: store.tenant.orgName,
            abstained: false,
            threshold,
            citation_instruction: "Cite document_id and line for every rule used in your answer.",
            passages: rows,
          };

          return {
            content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
            structuredContent: payload,
          };
        });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Policy search failed: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // =========================================================================
  // TOOL 2: find_products (SEMANTIC + KEYWORD HYBRID PRODUCT SEARCH)
  // =========================================================================
  server.registerTool(
    "find_products",
    {
      description:
        "Find products in the authenticated company's catalog by meaning (e.g. 'something for keeping vaccines cold') or exact product code/SKU. Cite product_id and name in your answer.",
      inputSchema: z.object({
        query: z.string().min(2).max(500).describe("Natural-language product description or SKU"),
        limit: z.number().int().min(1).max(10).default(5).describe("Maximum products to return (1-10)"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query, limit }) => {
      try {
        const store = getStore();
        const queryVec = toPgVector(await embed(query, store.env));
        const likePattern = `%${query.trim()}%`;

        return await forTenant(async (sql) => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const rows = (await sql`
            SELECT
              product_id,
              name,
              description,
              catalog_price::TEXT AS catalog_price,
              CASE
                WHEN product_id ILIKE ${likePattern} OR name ILIKE ${likePattern} THEN 1.0
                WHEN description_embedding IS NOT NULL THEN ROUND((1 - (description_embedding <=> ${queryVec}::vector))::NUMERIC, 4)::FLOAT
                ELSE 0.0
              END AS score
            FROM products
            WHERE org_id = ${store.tenant.orgId}
              AND (description_embedding IS NOT NULL OR product_id ILIKE ${likePattern} OR name ILIKE ${likePattern})
            ORDER BY score DESC
            LIMIT ${limit};
          `) as Array<Record<string, unknown>>;

          const payload = {
            company: store.tenant.orgName,
            query,
            products: rows,
          };

          return {
            content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
            structuredContent: payload,
          };
        });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Product search failed: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // =========================================================================
  // TOOL 3: add_policy_document (ADMIN ONLY — SPLIT, EMBED & REPLACE)
  // =========================================================================
  server.registerTool(
    "add_policy_document",
    {
      description:
        "Add or replace a company policy document. Splits the document into one passage per line/rule, embeds each with bge-m3, and replaces the previous version atomically. Admin only.",
      inputSchema: z.object({
        document_id: z
          .string()
          .min(2)
          .max(100)
          .regex(/^[a-zA-Z0-9._-]+$/, "Use alphanumeric, '.', '_', or '-' characters")
          .describe("Document identifier (e.g. 'shipping-policy.md')"),
        title: z.string().min(2).max(200).describe("Human-readable document title"),
        content: z
          .string()
          .min(5)
          .max(10000)
          .describe("Policy text with one rule per line (max 10,000 characters, max 50 lines)"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ document_id, title, content }) => {
      try {
        const store = getStore();
        if (store.tenant.role !== "admin") {
          return {
            content: [
              {
                type: "text" as const,
                text: "403 Forbidden: Only company admins can add or update policy documents.",
              },
            ],
            isError: true,
          };
        }

        const lines = content
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);

        if (lines.length === 0) {
          return {
            content: [{ type: "text" as const, text: "Validation failed: Document contains no non-empty lines." }],
            isError: true,
          };
        }

        if (lines.length > 50) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Validation failed: Document has ${lines.length} lines; maximum allowed is 50 passages per document.`,
              },
            ],
            isError: true,
          };
        }

        const embeddedLines: Array<{ line: number; text: string; vector: string }> = [];
        for (let i = 0; i < lines.length; i++) {
          const vec = await embed(lines[i], store.env);
          embeddedLines.push({ line: i + 1, text: lines[i], vector: toPgVector(vec) });
        }

        return await forTenant(async (sql) => {
          await sql`
            INSERT INTO policy_documents (org_id, document_id, title, version, updated_at)
            VALUES (${store.tenant.orgId}, ${document_id}, ${title}, 1, NOW())
            ON CONFLICT (org_id, document_id) DO UPDATE SET
              title = EXCLUDED.title,
              version = policy_documents.version + 1,
              updated_at = NOW();
          `;

          await sql`
            DELETE FROM policy_passages
            WHERE org_id = ${store.tenant.orgId} AND document_id = ${document_id};
          `;

          for (const item of embeddedLines) {
            await sql`
              INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
              VALUES (${store.tenant.orgId}, ${document_id}, ${item.line}, ${item.text}, ${item.vector}::vector);
            `;
          }

          const payload = {
            success: true,
            company: store.tenant.orgName,
            document_id,
            title,
            passages_indexed: embeddedLines.length,
          };

          return {
            content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
            structuredContent: payload,
          };
        });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text" as const, text: `Failed to add policy document: ${message}` }],
          isError: true,
        };
      }
    }
  );

  // =========================================================================
  // TOOL 4: list_orders
  // =========================================================================
  server.registerTool(
    "list_orders",
    {
      description:
        "List sales orders for the authenticated organization with cursor-based pagination and optional filters.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(50).default(10).describe("Maximum orders per page (1-50)"),
        cursor: z.string().optional().describe("Opaque pagination cursor"),
        from_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Start date (YYYY-MM-DD)"),
        to_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("End date (YYYY-MM-DD)"),
        customer_id: z.string().optional().describe("Filter by customer ID"),
        product_id: z.string().optional().describe("Filter by product ID"),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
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
              ORDER BY o.order_date DESC, o.order_id DESC
              LIMIT ${fetchLimit};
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

  // =========================================================================
  // TOOL 5: get_sales_summary
  // =========================================================================
  server.registerTool(
    "get_sales_summary",
    {
      description: "Retrieve sales totals grouped by month, product, or customer for the authenticated company.",
      inputSchema: z.object({
        group_by: z.enum(["by_month", "by_product", "by_customer", "all"]).default("all"),
        limit: z.number().int().min(1).max(50).default(10),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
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

  // =========================================================================
  // TOOL 6: create_order
  // =========================================================================
  server.registerTool(
    "create_order",
    {
      description: "Create and record a new sales order with line items for the authenticated company.",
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
          const customerCheck = (await sql`
            SELECT customer_id, name, email, city FROM customers WHERE org_id = ${orgId} AND customer_id = ${customer_id};
          `) as any[];
          if (customerCheck.length === 0) {
            return {
              content: [{ type: "text" as const, text: `Validation failed: Customer "${customer_id}" not found.` }],
              isError: true,
            };
          }
          const customer = customerCheck[0];
          const productIds = items.map((i) => i.product_id);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const products = (await sql`
            SELECT product_id, name, catalog_price FROM products WHERE org_id = ${orgId} AND product_id = ANY(${productIds});
          `) as any[];
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const productMap = new Map<string, any>(products.map((p) => [p.product_id, p]));
          for (const item of items) {
            if (!productMap.has(item.product_id)) {
              return {
                content: [{ type: "text" as const, text: `Validation failed: Product "${item.product_id}" not found.` }],
                isError: true,
              };
            }
          }

          const orderId = `ORD-${Date.now().toString().slice(-4)}-${Math.floor(1000 + Math.random() * 9000)}`;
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
            order: { order_id: orderId, org_id: orgId, order_date: targetDate, status: "completed", customer, items: insertedItems, order_total: calculatedTotal.toFixed(2) },
          };
          return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
        });
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `Order creation failed: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        };
      }
    }
  );

  // =========================================================================
  // TOOL 7: describe_schema
  // =========================================================================
  server.registerTool(
    "describe_schema",
    {
      description: "Inspect the multi-tenant 3NF + pgvector database schema and RLS status.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const store = getStore();
        return await forTenant(async (sql) => {
          const rlsStatus = await sql`
            SELECT tablename, rowsecurity FROM pg_tables
            WHERE schemaname = 'public'
              AND tablename IN ('customers', 'categories', 'products', 'orders', 'order_items', 'company_settings', 'policy_documents', 'policy_passages')
            ORDER BY tablename;
          `;
          const payload = { company: store.tenant.orgName, tier: store.tenant.tier, role: store.tenant.role, rls_enabled_tables: rlsStatus };
          return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
        });
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `Failed to inspect schema: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        };
      }
    }
  );

  // =========================================================================
  // TOOL 8: list_my_companies
  // =========================================================================
  server.registerTool(
    "list_my_companies",
    {
      description: "List all companies the signed-in user belongs to.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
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
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `Failed to list companies: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        };
      }
    }
  );

  // =========================================================================
  // TOOL 9: get_company_settings
  // =========================================================================
  server.registerTool(
    "get_company_settings",
    {
      description: "Retrieve per-company settings cached under a tenant-scoped KV key.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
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
          if (store.env.SETTINGS_KV) {
            await store.env.SETTINGS_KV.put(kvKey, JSON.stringify(settings), { expirationTtl: 300 });
          }
          const payload = { company: store.tenant.orgName, source: "neon_db", kv_key: kvKey, settings };
          return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
        });
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `Failed to fetch company settings: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        };
      }
    }
  );

  // =========================================================================
  // TOOL 10: update_company_settings (ADMIN ONLY)
  // =========================================================================
  server.registerTool(
    "update_company_settings",
    {
      description: "Update per-company settings (admin only; clears KV cache).",
      inputSchema: z.object({
        currency: z.string().length(3).regex(/^[A-Z]{3}$/).optional(),
        fiscal_year_start: z.number().int().min(1).max(12).optional(),
        sales_threshold: z.number().min(0).max(10000000).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ currency, fiscal_year_start, sales_threshold }) => {
      try {
        const store = getStore();
        if (store.tenant.role !== "admin") {
          return { content: [{ type: "text" as const, text: "403 Forbidden: Only company admins can update settings." }], isError: true };
        }
        return await forTenant(async (sql) => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const existingRows = (await sql`SELECT currency, fiscal_year_start, sales_threshold::NUMERIC AS sales_threshold FROM company_settings WHERE org_id = ${store.tenant.orgId};`) as any[];
          const cur = existingRows[0] || { currency: "USD", fiscal_year_start: 1, sales_threshold: 10000 };
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const updated = (await sql`
            INSERT INTO company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_at)
            VALUES (${store.tenant.orgId}, ${currency ?? cur.currency}, ${fiscal_year_start ?? cur.fiscal_year_start}, ${sales_threshold ?? Number(cur.sales_threshold)}, NOW())
            ON CONFLICT (org_id) DO UPDATE SET currency = EXCLUDED.currency, fiscal_year_start = EXCLUDED.fiscal_year_start, sales_threshold = EXCLUDED.sales_threshold, updated_at = NOW()
            RETURNING currency, fiscal_year_start, sales_threshold::TEXT AS sales_threshold;
          `) as any[];
          const kvKey = tenantKey(store.tenant, "settings");
          if (store.env.SETTINGS_KV) await store.env.SETTINGS_KV.delete(kvKey);
          const payload = { success: true, kv_cache_cleared: kvKey, settings: updated[0] };
          return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
        });
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `Failed to update settings: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        };
      }
    }
  );

  // =========================================================================
  // TOOL 11: invite_member & TOOL 12: remove_member (ADMIN ONLY)
  // =========================================================================
  server.registerTool(
    "invite_member",
    {
      description: "Create an organization invitation for a teammate by email (admin only).",
      inputSchema: z.object({ email: z.string().email(), role: z.enum(["admin", "member"]).default("member") }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ email, role }) => {
      const store = getStore();
      if (store.tenant.role !== "admin") {
        return { content: [{ type: "text" as const, text: "403 Forbidden: Only company admins can invite members." }], isError: true };
      }
      const inviteId = `inv_${crypto.randomUUID().slice(0, 12)}`;
      const now = Date.now();
      await store.env.DB.prepare(
        `INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`
      )
        .bind(inviteId, store.tenant.orgId, email.trim().toLowerCase(), role, now + 7 * 86400000, now, store.tenant.userId)
        .run();
      const payload = { success: true, invitation_id: inviteId, email: email.trim().toLowerCase(), role };
      return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
    }
  );

  server.registerTool(
    "remove_member",
    {
      description: "Remove a member from the authenticated company by email (admin only).",
      inputSchema: z.object({ email: z.string().email() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ email }) => {
      const store = getStore();
      if (store.tenant.role !== "admin") {
        return { content: [{ type: "text" as const, text: "403 Forbidden: Only company admins can remove members." }], isError: true };
      }
      const targetEmail = email.trim().toLowerCase();
      const target = await store.env.DB.prepare(
        `SELECT m.id as memberId FROM user u JOIN member m ON m.userId = u.id WHERE LOWER(u.email) = ? AND m.organizationId = ?`
      )
        .bind(targetEmail, store.tenant.orgId)
        .first<{ memberId: string }>();
      if (!target) {
        return { content: [{ type: "text" as const, text: `Member "${targetEmail}" not found.` }], isError: true };
      }
      await store.env.DB.prepare(`DELETE FROM member WHERE id = ? AND organizationId = ?`)
        .bind(target.memberId, store.tenant.orgId)
        .run();
      const payload = { success: true, removed_email: targetEmail };
      return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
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

    // =======================================================================
    // 1. OAUTH DISCOVERY METADATA & RFC 7591 DYNAMIC CLIENT REGISTRATION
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
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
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
        } catch {
          // Non-fatal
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
        return new Response(
          JSON.stringify({ error: "invalid_client_metadata", error_description: err instanceof Error ? err.message : String(err) }),
          { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
    }

    // =======================================================================
    // 2. OAUTH AUTHORIZATION FLOW (WHITE ENTERPRISE UI)
    // =======================================================================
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
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      background: radial-gradient(ellipse at 50% -20%, #ffffff 0%, #f1f5f9 65%, #e2e8f0 100%);
      color: #0f172a; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 1.5rem;
    }
    .container {
      max-width: 500px; width: 100%; background: #ffffff; border: 1px solid #e2e8f0;
      border-radius: 20px; box-shadow: 0 25px 50px -12px rgba(15, 23, 42, 0.08); overflow: hidden;
    }
    .header { padding: 2.25rem 2rem 1.5rem; border-bottom: 1px solid #f1f5f9; text-align: center; }
    .brand-icon {
      width: 52px; height: 52px; border-radius: 14px; background: linear-gradient(135deg, #2563eb, #3b82f6);
      display: inline-flex; align-items: center; justify-content: center; margin-bottom: 0.9rem;
    }
    .brand-icon svg { width: 28px; height: 28px; fill: white; }
    .title { font-size: 1.4rem; font-weight: 700; color: #0f172a; margin-bottom: 0.25rem; }
    .subtitle { font-size: 0.88rem; color: #64748b; }
    .client-card {
      background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px;
      padding: 0.75rem 1rem; margin: 1.25rem 2rem 0; display: flex; align-items: center; justify-content: space-between;
    }
    .client-badge {
      background: #ffffff; color: #1d4ed8; border: 1px solid #bfdbfe; font-size: 0.72rem;
      font-weight: 700; padding: 0.25rem 0.65rem; border-radius: 6px; text-transform: uppercase;
    }
    .body { padding: 1.75rem 2rem 2.25rem; }
    .section-label { font-size: 0.78rem; font-weight: 700; text-transform: uppercase; color: #64748b; margin-bottom: 0.85rem; }
    .option-group { display: flex; flex-direction: column; gap: 0.65rem; margin-bottom: 1.25rem; }
    .option-card {
      background: #ffffff; border: 1.5px solid #e2e8f0; border-radius: 12px;
      padding: 0.85rem 1rem; display: flex; align-items: center; gap: 0.85rem; cursor: pointer;
    }
    .option-card:has(input[type="radio"]:checked) { border-color: #2563eb; background: #f8faff; }
    .avatar {
      width: 38px; height: 38px; border-radius: 10px; display: flex; align-items: center; justify-content: center;
      font-weight: 700; font-size: 0.82rem; color: white; flex-shrink: 0;
    }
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
    .custom-box { background: #fafafa; border: 1px dashed #cbd5e1; border-radius: 12px; padding: 0.85rem 1rem; margin-bottom: 1.5rem; }
    .custom-box summary { font-size: 0.85rem; font-weight: 600; color: #2563eb; cursor: pointer; }
    .custom-fields { margin-top: 0.85rem; display: flex; flex-direction: column; gap: 0.5rem; }
    .input-field { width: 100%; background: #ffffff; border: 1px solid #cbd5e1; color: #0f172a; padding: 0.65rem 0.85rem; border-radius: 8px; font-size: 0.88rem; }
    .btn-submit {
      width: 100%; background: linear-gradient(135deg, #2563eb, #1d4ed8); color: white; border: none;
      padding: 0.85rem 1.25rem; border-radius: 10px; font-size: 0.95rem; font-weight: 700; cursor: pointer;
    }
    .footer { margin-top: 1.25rem; text-align: center; font-size: 0.76rem; color: #94a3b8; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="brand-icon"><svg viewBox="0 0 24 24"><path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"/></svg></div>
      <h1 class="title">Stockroom Enterprise</h1>
      <p class="subtitle">Semantic Search (pgvector) &amp; Multi-Tenant MCP • Step 08</p>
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
              <div class="user-company">Acme Corporation (org_acme • 15% New-Customer Discount)</div>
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
              <div class="user-company">Beta Industries (org_beta • 5% Max New-Customer Discount)</div>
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
        <button type="submit" class="btn-submit">Authorize and Connect</button>
        <div class="footer">End-to-End Tenant Isolation • pgvector &amp; Workers AI bge-m3</div>
      </form>
    </div>
  </div>
</body>
</html>`;

      return new Response(html, {
        headers: { ...corsHeaders, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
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

      let userId = "usr_alice";
      let orgId = "org_acme";
      let email = "alice@acme.com";
      let name = "Alice Admin";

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
        await env.DB.prepare(`INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`)
          .bind(userId, name, email, now, now)
          .run();
        await env.DB.prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`)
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

        const accessToken = await createAccessToken(
          { userId: data.userId, orgId: data.orgId, email: data.email, name: data.name },
          secret
        );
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

    // Secret-authenticated endpoint to seed real @cf/baai/bge-m3 embeddings using Worker AI binding
    if (url.pathname === "/admin/seed-ai-embeddings" && request.method === "POST") {
      const provided = request.headers.get("x-admin-secret") || "";
      if (provided !== secret) {
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
      try {
        let embeddedPassages = 0;
        let embeddedProducts = 0;
        for (const doc of SEED_POLICIES) {
          const dummyCtx: TenantContext = {
            orgId: doc.org_id,
            userId: "usr_alice",
            role: "admin",
            tier: doc.org_id === "org_beta" ? "enterprise" : "shared",
            orgName: doc.org_id,
            userName: "Seeder",
            email: "seeder@stockroom.local",
            dbBinding: "DATABASE_URL",
          };
          await withTenantDb(env, dummyCtx, async (sql) => {
            await sql`
              INSERT INTO policy_documents (org_id, document_id, title, version, updated_at)
              VALUES (${doc.org_id}, ${doc.document_id}, ${doc.title}, 1, NOW())
              ON CONFLICT (org_id, document_id) DO UPDATE SET title = EXCLUDED.title, updated_at = NOW();
            `;
            await sql`DELETE FROM policy_passages WHERE org_id = ${doc.org_id} AND document_id = ${doc.document_id};`;
            for (let i = 0; i < doc.lines.length; i++) {
              const vec = toPgVector(await embed(doc.lines[i], env));
              await sql`
                INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
                VALUES (${doc.org_id}, ${doc.document_id}, ${i + 1}, ${doc.lines[i]}, ${vec}::vector);
              `;
              embeddedPassages++;
            }
          });
        }
        for (const orgId of ["org_acme", "org_beta"]) {
          const dummyCtx: TenantContext = {
            orgId,
            userId: "usr_alice",
            role: "admin",
            tier: orgId === "org_beta" ? "enterprise" : "shared",
            orgName: orgId,
            userName: "Seeder",
            email: "seeder@stockroom.local",
            dbBinding: "DATABASE_URL",
          };
          await withTenantDb(env, dummyCtx, async (sql) => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const prods = (await sql`SELECT product_id, name, COALESCE(description, name) AS desc_text FROM products WHERE org_id = ${orgId};`) as any[];
            for (const p of prods) {
              const vec = toPgVector(await embed(`${p.name}: ${p.desc_text}`, env));
              await sql`UPDATE products SET description_embedding = ${vec}::vector WHERE org_id = ${orgId} AND product_id = ${p.product_id};`;
              embeddedProducts++;
            }
          });
        }
        return new Response(
          JSON.stringify({ success: true, model: env.AI ? "@cf/baai/bge-m3" : "test-embedder", embeddedPassages, embeddedProducts }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      } catch (err: unknown) {
        return new Response(
          JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
          { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
    }

    // =======================================================================
    // 3. MCP ENDPOINT
    // =======================================================================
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
        return new Response(
          JSON.stringify({ error: "forbidden", error_description: "User is no longer a member of this organization." }),
          { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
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
            service: "learn-mcp-step-08",
            description: "Search by Meaning with pgvector: Answers That Cite or Abstain",
            endpoint: "/mcp",
            embeddings: "@cf/baai/bge-m3 (1024 dimensions) + pgvector HNSW + Forced RLS",
            tools: [
              "search_sales_policy",
              "find_products",
              "add_policy_document",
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
