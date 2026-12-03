import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@modelcontextprotocol/ext-apps";

interface SummaryPayload {
  company: string;
  tier?: string;
  executive_overview: {
    total_orders: number;
    total_customers: number;
    total_units_sold: number;
    gross_revenue: string;
  };
  breakdowns: {
    monthly_revenue?: Array<{ month: string; order_count: number; gross_revenue: string }>;
    top_products?: Array<{ product_id: string; product_name: string; total_units_sold: number; total_revenue: string }>;
    top_customers?: Array<{ customer_id: string; customer_name: string; total_orders: number; lifetime_spend: string }>;
  };
}

const app = new App({ name: "SalesChart", version: "1.0.0" }, {}, { autoResize: true });

function SalesChartWidget() {
  const [data, setData] = useState<SummaryPayload | null>(null);
  const [tab, setTab] = useState<"products" | "customers" | "monthly">("products");
  const [theme, setTheme] = useState<"light" | "dark">("light");

  useEffect(() => {
    app.ontoolresult = (result) => {
      try {
        const text = result.content?.find((c: { type: string }) => c.type === "text") as
          | { text?: string }
          | undefined;
        if (text?.text) {
          const parsed = JSON.parse(text.text) as SummaryPayload;
          setData(parsed);
          if (parsed.breakdowns?.top_products?.length) setTab("products");
          else if (parsed.breakdowns?.top_customers?.length) setTab("customers");
          else if (parsed.breakdowns?.monthly_revenue?.length) setTab("monthly");
        }
      } catch {
        // Ignore parse error
      }
    };

    app.onhostcontextchanged = (ctx) => {
      if (ctx?.theme === "dark" || ctx?.theme === "light") setTheme(ctx.theme);
    };

    app.connect().then(() => {
      const ctx = app.getHostContext();
      if (ctx?.theme === "dark" || ctx?.theme === "light") setTheme(ctx.theme);
    });
  }, []);

  const isDark = theme === "dark";
  const bg = isDark ? "#0f172a" : "#ffffff";
  const surface = isDark ? "#1e293b" : "#f8fafc";
  const border = isDark ? "#334155" : "#e2e8f0";
  const text = isDark ? "#f8fafc" : "#0f172a";
  const muted = isDark ? "#94a3b8" : "#64748b";

  if (!data) {
    return (
      <div style={{ padding: 16, fontFamily: "system-ui, sans-serif", color: muted }}>
        Loading sales analytics...
      </div>
    );
  }

  let bars: Array<{ label: string; value: number; sub: string }> = [];
  if (tab === "products" && data.breakdowns.top_products) {
    bars = data.breakdowns.top_products.map((p) => ({
      label: p.product_name,
      value: Number(p.total_revenue),
      sub: `${p.total_units_sold} units`,
    }));
  } else if (tab === "customers" && data.breakdowns.top_customers) {
    bars = data.breakdowns.top_customers.map((c) => ({
      label: c.customer_name,
      value: Number(c.lifetime_spend),
      sub: `${c.total_orders} orders`,
    }));
  } else if (tab === "monthly" && data.breakdowns.monthly_revenue) {
    bars = data.breakdowns.monthly_revenue.map((m) => ({
      label: m.month,
      value: Number(m.gross_revenue),
      sub: `${m.order_count} orders`,
    }));
  }

  const maxVal = Math.max(...bars.map((b) => b.value), 1);
  const ov = data.executive_overview;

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
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, flexWrap: "wrap", gap: 8 }}>
        <div>
          <div style={{ fontSize: 16, fontWeight: 700 }}>{data.company} — Sales Chart</div>
          <div style={{ fontSize: 12, color: muted }}>Executive performance overview</div>
        </div>
        <div style={{ display: "flex", gap: 6 }}>
          {(["products", "customers", "monthly"] as const).map((t) => (
            <button
              key={t}
              onClick={() => setTab(t)}
              style={{
                padding: "5px 10px",
                borderRadius: 8,
                border: `1px solid ${tab === t ? "#2563eb" : border}`,
                background: tab === t ? "#2563eb" : surface,
                color: tab === t ? "#ffffff" : text,
                fontSize: 12,
                fontWeight: 600,
                cursor: "pointer",
                textTransform: "capitalize",
              }}
            >
              {t}
            </button>
          ))}
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 8, marginBottom: 16 }}>
        <div style={{ background: surface, border: `1px solid ${border}`, borderRadius: 10, padding: 10 }}>
          <div style={{ fontSize: 11, color: muted }}>Gross Revenue</div>
          <div style={{ fontSize: 16, fontWeight: 700 }}>
            ${Number(ov?.gross_revenue || 0).toLocaleString("en-US", { minimumFractionDigits: 2 })}
          </div>
        </div>
        <div style={{ background: surface, border: `1px solid ${border}`, borderRadius: 10, padding: 10 }}>
          <div style={{ fontSize: 11, color: muted }}>Orders</div>
          <div style={{ fontSize: 16, fontWeight: 700 }}>{ov?.total_orders ?? 0}</div>
        </div>
        <div style={{ background: surface, border: `1px solid ${border}`, borderRadius: 10, padding: 10 }}>
          <div style={{ fontSize: 11, color: muted }}>Customers</div>
          <div style={{ fontSize: 16, fontWeight: 700 }}>{ov?.total_customers ?? 0}</div>
        </div>
        <div style={{ background: surface, border: `1px solid ${border}`, borderRadius: 10, padding: 10 }}>
          <div style={{ fontSize: 11, color: muted }}>Units Sold</div>
          <div style={{ fontSize: 16, fontWeight: 700 }}>{ov?.total_units_sold ?? 0}</div>
        </div>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {bars.map((b) => {
          const pct = Math.max(4, Math.round((b.value / maxVal) * 100));
          return (
            <div key={b.label}>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, marginBottom: 4 }}>
                <span style={{ fontWeight: 600 }}>
                  {b.label} <span style={{ color: muted, fontWeight: 400 }}>({b.sub})</span>
                </span>
                <span style={{ fontWeight: 700 }}>
                  ${b.value.toLocaleString("en-US", { minimumFractionDigits: 2 })}
                </span>
              </div>
              <div style={{ width: "100%", height: 10, background: surface, borderRadius: 999, overflow: "hidden" }}>
                <div
                  style={{
                    width: `${pct}%`,
                    height: "100%",
                    background: "linear-gradient(90deg, #2563eb, #3b82f6)",
                    borderRadius: 999,
                  }}
                />
              </div>
            </div>
          );
        })}
        {bars.length === 0 && (
          <div style={{ padding: 16, textAlign: "center", color: muted, fontSize: 13 }}>
            No breakdown data for this dimension.
          </div>
        )}
      </div>
    </div>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<SalesChartWidget />);
}
