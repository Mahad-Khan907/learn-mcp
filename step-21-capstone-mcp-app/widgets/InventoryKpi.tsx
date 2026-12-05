import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@modelcontextprotocol/ext-apps";
import { Badge, Card, MetricTile, getThemeTokens, type ThemeMode } from "./ui-theme";

interface InventoryKpiPayload {
  company: string;
  kpis: {
    total_skus: number;
    low_stock_count: number;
    inventory_value_dollars: string;
    pending_po_count: number;
  };
  low_stock_skus?: Array<{ sku: string; name: string; on_hand_qty: number; reorder_point: number }>;
  recent_imports?: Array<{ import_id: string; status: string; rows_done: number; rows_failed: number }>;
}

const app = new App({ name: "InventoryKpi", version: "1.0.0" }, {}, { autoResize: true });

function InventoryKpiWidget() {
  const [data, setData] = useState<InventoryKpiPayload | null>(null);
  const [theme, setTheme] = useState<ThemeMode>("light");

  useEffect(() => {
    app.ontoolresult = (result) => {
      try {
        const text = result.content?.find((c: { type: string }) => c.type === "text") as { text?: string } | undefined;
        if (text?.text) {
          const parsed = JSON.parse(text.text) as InventoryKpiPayload;
          if (parsed && parsed.kpis) setData(parsed);
        }
      } catch {}
    };
    app.onhostcontextchanged = (ctx) => {
      if (ctx.theme === "dark" || ctx.theme === "light") setTheme(ctx.theme);
    };
    app.connect().catch(() => {});
  }, []);

  if (!data) {
    return (
      <Card theme={theme}>
        <div style={{ fontSize: 13 }}>Loading inventory KPIs...</div>
      </Card>
    );
  }

  const t = getThemeTokens(theme);
  return (
    <Card theme={theme}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
        <div>
          <div style={{ fontSize: 16, fontWeight: 700 }}>{data.company} · Stockroom KPI Dashboard</div>
          <div style={{ fontSize: 12, color: t.muted }}>Live Neon Inventory + Queue Imports</div>
        </div>
        <Badge
          text={data.kpis.low_stock_count > 0 ? `${data.kpis.low_stock_count} Low Stock` : "All Stocked"}
          tone={data.kpis.low_stock_count > 0 ? "warn" : "success"}
          theme={theme}
        />
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 10, marginBottom: 12 }}>
        <MetricTile label="Total SKUs" value={String(data.kpis.total_skus)} theme={theme} />
        <MetricTile label="Inventory Value" value={`$${data.kpis.inventory_value_dollars}`} theme={theme} />
        <MetricTile label="Low-Stock Alerts" value={String(data.kpis.low_stock_count)} theme={theme} />
        <MetricTile label="Pending POs" value={String(data.kpis.pending_po_count)} theme={theme} />
      </div>
      {data.low_stock_skus && data.low_stock_skus.length > 0 ? (
        <div style={{ background: t.surface, border: `1px solid ${t.border}`, borderRadius: 8, padding: 10 }}>
          <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>Needs Reorder</div>
          {data.low_stock_skus.map((s) => (
            <div key={s.sku} style={{ display: "flex", justifyContent: "space-between", fontSize: 12, padding: "2px 0" }}>
              <span>{s.sku} — {s.name}</span>
              <span style={{ color: t.muted }}>{s.on_hand_qty} / {s.reorder_point}</span>
            </div>
          ))}
        </div>
      ) : null}
    </Card>
  );
}

createRoot(document.getElementById("root")!).render(<InventoryKpiWidget />);
