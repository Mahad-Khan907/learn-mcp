import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@modelcontextprotocol/ext-apps";
import { Badge, Card, MetricTile, getThemeTokens, type ThemeMode } from "./ui-theme";

interface KpisPayload {
  company: string;
  currency: string;
  period_label: string;
  total_revenue: string;
  order_count: number;
  average_order_value: string;
  monthly_revenue: string;
  sales_threshold: string;
  threshold_progress_pct: number;
  top_product?: { product_id: string; name: string; revenue: string } | null;
  top_customer?: { customer_id: string; name: string; revenue: string } | null;
}

const app = new App({ name: "KpiCard", version: "1.0.0" }, {}, { autoResize: true });

function KpiCardWidget() {
  const [data, setData] = useState<KpisPayload | null>(null);
  const [theme, setTheme] = useState<ThemeMode>("light");

  useEffect(() => {
    app.ontoolresult = (result) => {
      try {
        const text = result.content?.find((c: { type: string }) => c.type === "text") as { text?: string } | undefined;
        if (text?.text) {
          const parsed = JSON.parse(text.text) as KpisPayload;
          if (parsed && parsed.company) setData(parsed);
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
        <div style={{ fontSize: 13 }}>Loading sales KPIs...</div>
      </Card>
    );
  }

  const t = getThemeTokens(theme);
  const pct = Math.min(100, Math.max(0, Number(data.threshold_progress_pct || 0)));

  return (
    <Card theme={theme}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
        <div>
          <div style={{ fontSize: 16, fontWeight: 700 }}>{data.company} · Sales KPIs</div>
          <div style={{ fontSize: 12, color: t.muted }}>{data.period_label}</div>
        </div>
        <Badge
          text={pct >= 100 ? "Threshold Reached" : `${pct.toFixed(0)}% of Target`}
          tone={pct >= 100 ? "success" : "warn"}
          theme={theme}
        />
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 10, marginBottom: 12 }}>
        <MetricTile label="Total Revenue" value={`${data.currency} ${data.total_revenue}`} theme={theme} />
        <MetricTile label="Orders" value={String(data.order_count)} theme={theme} />
        <MetricTile label="Avg Order Value" value={`${data.currency} ${data.average_order_value}`} theme={theme} />
      </div>

      <div style={{ marginBottom: 12 }}>
        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, marginBottom: 4 }}>
          <span>Monthly Revenue vs Threshold</span>
          <span>
            {data.currency} {data.monthly_revenue} / {data.currency} {data.sales_threshold}
          </span>
        </div>
        <div style={{ height: 8, background: t.surface, borderRadius: 999, overflow: "hidden", border: `1px solid ${t.border}` }}>
          <div style={{ width: `${pct}%`, height: "100%", background: t.accent }} />
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 10 }}>
        <MetricTile
          label="Top Product"
          value={data.top_product ? data.top_product.name : "N/A"}
          subtext={data.top_product ? `${data.currency} ${data.top_product.revenue}` : undefined}
          theme={theme}
        />
        <MetricTile
          label="Top Customer"
          value={data.top_customer ? data.top_customer.name : "N/A"}
          subtext={data.top_customer ? `${data.currency} ${data.top_customer.revenue}` : undefined}
          theme={theme}
        />
      </div>
    </Card>
  );
}

createRoot(document.getElementById("root")!).render(<KpiCardWidget />);
