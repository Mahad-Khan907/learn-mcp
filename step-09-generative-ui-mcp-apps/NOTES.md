https://learn-mcp-step-09.mahadkhan.workers.dev/mcp

# Step 09 Notes: Generative UI with MCP Apps

## Live Endpoints
- **MCP URL:** `https://learn-mcp-step-09.mahadkhan.workers.dev/mcp`
- **OAuth Discovery:** `https://learn-mcp-step-09.mahadkhan.workers.dev/.well-known/oauth-authorization-server`
- **Dynamic Client Registration:** `https://learn-mcp-step-09.mahadkhan.workers.dev/oauth/register`

---

## MCP Apps Architecture & Widgets

1. **Single-File React Widget Bundling (`scripts/build-widgets.ts`)**:
   - Uses `esbuild` to bundle each React widget (`widgets/OrdersTable.tsx`, `widgets/SalesChart.tsx`, `widgets/OrderForm.tsx`) together with `@modelcontextprotocol/ext-apps` and `react-dom/client` into self-contained HTML strings in `src/widgets/generated.ts`.
   - Eliminates external CDN fetches so widgets render inside strict iframe CSP sandboxes in both Claude and ChatGPT.
2. **UI Resources (`ui://`) & `_meta.ui` Metadata**:
   - `ui://widgets/orders-table.html` (`mimeType: "text/html;profile=mcp-app"`, `_meta.ui: { prefersBorder: false, csp: { connectDomains: [], resourceDomains: [] } }`)
   - `ui://widgets/sales-chart.html`
   - `ui://widgets/order-form.html`
3. **Tool-to-UI Linkage & Two-Way Host Bridge**:
   - `list_orders` -> `ui://widgets/orders-table.html` (supports in-widget search, cursor pagination via `app.callServerTool({ name: "list_orders", ... })`, and opening the order form via `app.sendMessage(...)`).
   - `get_sales_summary` -> `ui://widgets/sales-chart.html` (KPI cards + interactive `products`, `customers`, `monthly` breakdown tabs + light/dark host theming via `app.onhostcontextchanged`).
   - `open_order_form` -> `ui://widgets/order-form.html` (loads tenant-scoped customers & products under `forTenant` RLS and submits new orders via `app.callServerTool({ name: "create_order", ... })`, updating model context with `app.updateModelContext(...)`).
4. **Verification (`test/widgets.spec.ts`)**:
   - `npm run typecheck`: passed.
   - `npm test`: `4/4` tests passed (resource registration/MIME/CSP, tool `_meta.ui.resourceUri` linkage, tenant-scoped `open_order_form` data, RFC 7591 DCR).

---

## Reflection
- **What I learned:** How MCP Apps separates tool data from `ui://` HTML resources using `text/html;profile=mcp-app` and how `App` (`ontoolresult`, `callServerTool`, `sendMessage`, `updateModelContext`, `getHostContext`) keeps widgets portable across Claude and ChatGPT.
- **What was hard and how I got past it:** Bundling React + `@modelcontextprotocol/ext-apps` for Cloudflare Workers without `node:fs` at runtime; solved it with an `esbuild` build script (`npm run build:widgets`) that emits self-contained HTML constants into `src/widgets/generated.ts`.
- **What I will learn next on my own:** How to expose reusable operational Skills over MCP in Step 10.

