import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@modelcontextprotocol/ext-apps";
import { Badge, Card, MetricTile, getThemeTokens, type ThemeMode } from "./ui-theme";

interface WorkspaceOverviewPayload {
  company: string;
  currency: string;
  kpis: {
    total_revenue: string;
    order_count: number;
    monthly_revenue: string;
  };
  pending_imports: Array<{
    import_id: string;
    status: string;
    rows_total: number;
    rows_done: number;
    rows_failed: number;
  }>;
  draft_order: {
    customer_id?: string;
    items: Array<{ product_id: string; quantity: number }>;
  } | null;
  recent_reports: Array<{
    run_id: string;
    year: number;
    status: string;
    progress: number;
  }>;
}

const app = new App({ name: "SalesDashboard", version: "1.0.0" }, {}, { autoResize: true });

function SalesDashboardWidget() {
  const [data, setData] = useState<WorkspaceOverviewPayload | null>(null);
  const [theme, setTheme] = useState<ThemeMode>("light");

  useEffect(() => {
    app.ontoolresult = (result) => {
      try {
        const text = result.content?.find((c: { type: string }) => c.type === "text") as { text?: string } | undefined;
        if (text?.text) {
          const parsed = JSON.parse(text.text) as WorkspaceOverviewPayload;
          if (parsed && parsed.company && parsed.kpis) setData(parsed);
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
        <div style={{ fontSize: 13 }}>Loading workspace overview...</div>
      </Card>
    );
  }

  const t = getThemeTokens(theme);

  return (
    <Card theme={theme}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
        <div style={{ fontSize: 16, fontWeight: 700 }}>{data.company} · Operations Overview</div>
        <Badge text="Live Multi-Source" tone="success" theme={theme} />
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 10, marginBottom: 14 }}>
        <MetricTile label="Total Revenue" value={`${data.currency} ${data.kpis.total_revenue}`} theme={theme} />
        <MetricTile label="Completed Orders" value={String(data.kpis.order_count)} theme={theme} />
        <MetricTile
          label="My Draft Items (DO)"
          value={data.draft_order ? String(data.draft_order.items.length) : "0"}
          subtext={data.draft_order?.customer_id ? `Customer: ${data.draft_order.customer_id}` : "No active draft"}
          theme={theme}
        />
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 12 }}>
        <div style={{ background: t.surface, border: `1px solid ${t.border}`, borderRadius: 10, padding: 12 }}>
          <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>Recent Bulk Imports (Queue)</div>
          {data.pending_imports.length === 0 ? (
            <div style={{ fontSize: 12, color: t.muted }}>No recent imports.</div>
          ) : (
            data.pending_imports.map((imp) => (
              <div key={imp.import_id} style={{ display: "flex", justifyContent: "space-between", fontSize: 12, padding: "4px 0" }}>
                <span>{imp.import_id}</span>
                <Badge text={`${imp.status} (${imp.rows_done}/${imp.rows_total})`} theme={theme} />
              </div>
            ))
          )}
        </div>

        <div style={{ background: t.surface, border: `1px solid ${t.border}`, borderRadius: 10, padding: 12 }}>
          <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>Sales Reports (Workflow)</div>
          {data.recent_reports.length === 0 ? (
            <div style={{ fontSize: 12, color: t.muted }}>No report runs yet.</div>
          ) : (
            data.recent_reports.map((rpt) => (
              <div key={rpt.run_id} style={{ display: "flex", justifyContent: "space-between", fontSize: 12, padding: "4px 0" }}>
                <span>{rpt.run_id} ({rpt.year})</span>
                <Badge text={`${rpt.status} ${rpt.progress}%`} theme={theme} />
              </div>
            ))
          )}
        </div>
      </div>
    </Card>
  );
}

createRoot(document.getElementById("root")!).render(<SalesDashboardWidget />);
