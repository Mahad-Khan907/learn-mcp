import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@modelcontextprotocol/ext-apps";

interface OrderRow {
  order_id: string;
  order_date: string;
  status: string;
  customer_id: string;
  customer_name: string;
  customer_city?: string;
  item_count: number;
  total_amount: string;
}

interface OrdersPayload {
  company: string;
  tier?: string;
  pagination: {
    limit: number;
    returned: number;
    has_more: boolean;
    next_cursor: string | null;
  };
  orders: OrderRow[];
}

const app = new App({ name: "OrdersTable", version: "1.0.0" }, {}, { autoResize: true });

function OrdersTableWidget() {
  const [data, setData] = useState<OrdersPayload | null>(null);
  const [search, setSearch] = useState("");
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [theme, setTheme] = useState<"light" | "dark">("light");

  useEffect(() => {
    app.ontoolresult = (result) => {
      try {
        const text = result.content?.find((c: { type: string }) => c.type === "text") as
          | { text?: string }
          | undefined;
        if (text?.text) {
          const parsed = JSON.parse(text.text) as OrdersPayload;
          if (parsed && Array.isArray(parsed.orders)) {
            setData(parsed);
            setError(null);
          }
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : "Failed to parse orders");
      }
    };

    app.onhostcontextchanged = (ctx) => {
      if (ctx?.theme === "dark" || ctx?.theme === "light") {
        setTheme(ctx.theme);
      }
    };

    app.connect().then(() => {
      const ctx = app.getHostContext();
      if (ctx?.theme === "dark" || ctx?.theme === "light") {
        setTheme(ctx.theme);
      }
    });
  }, []);

  async function handleNextPage() {
    if (!data?.pagination.next_cursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await app.callServerTool({
        name: "list_orders",
        arguments: {
          limit: data.pagination.limit || 10,
          cursor: data.pagination.next_cursor,
        },
      });
      const text = res.content?.find((c: { type: string }) => c.type === "text") as
        | { text?: string }
        | undefined;
      if (text?.text) {
        const next = JSON.parse(text.text) as OrdersPayload;
        setData({
          ...next,
          orders: [...data.orders, ...next.orders],
        });
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load next page");
    } finally {
      setLoadingMore(false);
    }
  }

  function handleOpenForm() {
    app.sendMessage({
      role: "user",
      content: [{ type: "text", text: "Open the order entry form so I can create a new order." }],
    });
  }

  const isDark = theme === "dark";
  const bg = isDark ? "#0f172a" : "#ffffff";
  const surface = isDark ? "#1e293b" : "#f8fafc";
  const border = isDark ? "#334155" : "#e2e8f0";
  const text = isDark ? "#f8fafc" : "#0f172a";
  const muted = isDark ? "#94a3b8" : "#64748b";

  if (!data) {
    return (
      <div style={{ padding: 16, fontFamily: "system-ui, sans-serif", color: muted }}>
        {error ? `Error: ${error}` : "Loading orders..."}
      </div>
    );
  }

  const filtered = data.orders.filter((o) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      o.order_id.toLowerCase().includes(q) ||
      o.customer_name.toLowerCase().includes(q) ||
      (o.customer_city || "").toLowerCase().includes(q)
    );
  });

  return (
    <div
      style={{
        fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
        background: bg,
        color: text,
        border: `1px solid ${border}`,
        borderRadius: 12,
        padding: 16,
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginBottom: 12, flexWrap: "wrap" }}>
        <div>
          <div style={{ fontSize: 16, fontWeight: 700 }}>{data.company} — Orders</div>
          <div style={{ fontSize: 12, color: muted }}>
            Showing {filtered.length} of {data.orders.length} loaded orders
            {data.tier ? ` • ${data.tier} tier` : ""}
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter by order or customer..."
            style={{
              padding: "6px 10px",
              borderRadius: 8,
              border: `1px solid ${border}`,
              background: surface,
              color: text,
              fontSize: 13,
            }}
          />
          <button
            onClick={handleOpenForm}
            style={{
              padding: "6px 12px",
              borderRadius: 8,
              border: "none",
              background: "#2563eb",
              color: "#ffffff",
              fontSize: 13,
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            + New Order
          </button>
        </div>
      </div>

      {error && (
        <div style={{ color: "#dc2626", fontSize: 13, marginBottom: 8 }}>{error}</div>
      )}

      <div style={{ overflowX: "auto" }}>
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
          <thead>
            <tr style={{ borderBottom: `1px solid ${border}`, color: muted, textAlign: "left" }}>
              <th style={{ padding: "8px 6px" }}>Order ID</th>
              <th style={{ padding: "8px 6px" }}>Date</th>
              <th style={{ padding: "8px 6px" }}>Customer</th>
              <th style={{ padding: "8px 6px" }}>Items</th>
              <th style={{ padding: "8px 6px" }}>Status</th>
              <th style={{ padding: "8px 6px", textAlign: "right" }}>Total</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((o) => (
              <tr key={o.order_id} style={{ borderBottom: `1px solid ${border}` }}>
                <td style={{ padding: "8px 6px", fontWeight: 600 }}>{o.order_id}</td>
                <td style={{ padding: "8px 6px", color: muted }}>{o.order_date}</td>
                <td style={{ padding: "8px 6px" }}>
                  <div>{o.customer_name}</div>
                  {o.customer_city && (
                    <div style={{ fontSize: 11, color: muted }}>{o.customer_city}</div>
                  )}
                </td>
                <td style={{ padding: "8px 6px" }}>{o.item_count}</td>
                <td style={{ padding: "8px 6px" }}>
                  <span
                    style={{
                      display: "inline-block",
                      padding: "2px 8px",
                      borderRadius: 999,
                      fontSize: 11,
                      fontWeight: 600,
                      background: isDark ? "#064e3b" : "#dcfce7",
                      color: isDark ? "#6ee7b7" : "#166534",
                    }}
                  >
                    {o.status}
                  </span>
                </td>
                <td style={{ padding: "8px 6px", textAlign: "right", fontWeight: 600 }}>
                  ${Number(o.total_amount).toLocaleString("en-US", { minimumFractionDigits: 2 })}
                </td>
              </tr>
            ))}
            {filtered.length === 0 && (
              <tr>
                <td colSpan={6} style={{ padding: 16, textAlign: "center", color: muted }}>
                  No matching orders found.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {data.pagination.has_more && (
        <div style={{ marginTop: 12, textAlign: "center" }}>
          <button
            onClick={handleNextPage}
            disabled={loadingMore}
            style={{
              padding: "7px 14px",
              borderRadius: 8,
              border: `1px solid ${border}`,
              background: surface,
              color: text,
              fontSize: 13,
              fontWeight: 600,
              cursor: loadingMore ? "wait" : "pointer",
            }}
          >
            {loadingMore ? "Loading..." : "Load Next Page"}
          </button>
        </div>
      )}
    </div>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<OrdersTableWidget />);
}
