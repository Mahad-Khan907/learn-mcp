import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@modelcontextprotocol/ext-apps";
import { Badge, Card, getThemeTokens, type ThemeMode } from "./ui-theme";

interface StockItem {
  sku: string;
  name: string;
  category: string;
  supplier_id: string;
  supplier_name?: string;
  unit_cost_cents: number;
  on_hand_qty: number;
  reorder_point: number;
  reorder_qty: number;
  low_stock?: boolean;
}

interface StockTablePayload {
  company?: string;
  items: StockItem[];
  total?: number;
  low_stock_only?: boolean;
}

const app = new App({ name: "StockTable", version: "1.0.0" }, {}, { autoResize: true });

function StockTableWidget() {
  const [data, setData] = useState<StockTablePayload | null>(null);
  const [theme, setTheme] = useState<ThemeMode>("light");
  const [filterLow, setFilterLow] = useState(false);

  useEffect(() => {
    app.ontoolresult = (result) => {
      try {
        const text = result.content?.find((c: { type: string }) => c.type === "text") as { text?: string } | undefined;
        if (text?.text) {
          const parsed = JSON.parse(text.text) as StockTablePayload;
          if (parsed && Array.isArray(parsed.items)) setData(parsed);
        }
      } catch {}
    };
    app.onhostcontextchanged = (ctx) => {
      if (ctx.theme === "dark" || ctx.theme === "light") setTheme(ctx.theme);
    };
    app.connect().catch(() => {});
  }, []);

  const t = getThemeTokens(theme);
  if (!data) {
    return (
      <Card theme={theme}>
        <div style={{ fontSize: 13 }}>Loading stock levels...</div>
      </Card>
    );
  }

  const rows = filterLow ? data.items.filter((i) => i.on_hand_qty <= i.reorder_point) : data.items;

  return (
    <Card theme={theme}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
        <div>
          <div style={{ fontSize: 16, fontWeight: 700 }}>{data.company || "Stockroom"} · Inventory Stock Levels</div>
          <div style={{ fontSize: 12, color: t.muted }}>{rows.length} SKU(s) shown</div>
        </div>
        <button
          onClick={() => setFilterLow((v) => !v)}
          style={{
            background: filterLow ? t.accent : t.surface,
            color: filterLow ? "#ffffff" : t.text,
            border: `1px solid ${t.border}`,
            borderRadius: 6,
            padding: "5px 10px",
            fontSize: 12,
            fontWeight: 600,
            cursor: "pointer",
          }}
        >
          {filterLow ? "Showing Low Stock" : "Filter Low Stock"}
        </button>
      </div>
      <div style={{ overflowX: "auto" }}>
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
          <thead>
            <tr style={{ borderBottom: `1px solid ${t.border}`, color: t.muted, textAlign: "left" }}>
              <th style={{ padding: "6px 8px" }}>SKU</th>
              <th style={{ padding: "6px 8px" }}>Product</th>
              <th style={{ padding: "6px 8px" }}>Supplier</th>
              <th style={{ padding: "6px 8px", textAlign: "right" }}>On Hand</th>
              <th style={{ padding: "6px 8px", textAlign: "right" }}>Reorder Pt</th>
              <th style={{ padding: "6px 8px", textAlign: "right" }}>Unit Cost</th>
              <th style={{ padding: "6px 8px" }}>Status</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((item) => {
              const isLow = item.on_hand_qty <= item.reorder_point;
              return (
                <tr key={item.sku} style={{ borderBottom: `1px solid ${t.border}` }}>
                  <td style={{ padding: "7px 8px", fontFamily: "monospace", fontWeight: 600 }}>{item.sku}</td>
                  <td style={{ padding: "7px 8px" }}>{item.name}</td>
                  <td style={{ padding: "7px 8px", color: t.muted }}>{item.supplier_name || item.supplier_id}</td>
                  <td style={{ padding: "7px 8px", textAlign: "right", fontWeight: 600 }}>{item.on_hand_qty}</td>
                  <td style={{ padding: "7px 8px", textAlign: "right", color: t.muted }}>{item.reorder_point}</td>
                  <td style={{ padding: "7px 8px", textAlign: "right" }}>${(item.unit_cost_cents / 100).toFixed(2)}</td>
                  <td style={{ padding: "7px 8px" }}>
                    <Badge text={isLow ? "Low Stock" : "Healthy"} tone={isLow ? "warn" : "success"} theme={theme} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

createRoot(document.getElementById("root")!).render(<StockTableWidget />);
