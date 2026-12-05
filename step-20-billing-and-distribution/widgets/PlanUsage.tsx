import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@modelcontextprotocol/ext-apps";
import { Badge, Card, MetricTile, getThemeTokens, type ThemeMode } from "./ui-theme";

interface PlanUsagePayload {
  company: string;
  plan: {
    plan_id: string;
    name: string;
    monthly_price_cents: number;
    monthly_tool_limit: number;
    monthly_report_limit: number;
    status: string;
  };
  usage: {
    month: string;
    toolCalls: number;
    reportRuns: number;
  };
  upgrade_url: string | null;
  commerce_policy_mode?: boolean;
}

const app = new App({ name: "PlanUsage", version: "1.0.0" }, {}, { autoResize: true });

function PlanUsageWidget() {
  const [data, setData] = useState<PlanUsagePayload | null>(null);
  const [theme, setTheme] = useState<ThemeMode>("light");

  useEffect(() => {
    app.ontoolresult = (result) => {
      try {
        const text = result.content?.find((c: { type: string }) => c.type === "text") as { text?: string } | undefined;
        if (text?.text) {
          const parsed = JSON.parse(text.text) as PlanUsagePayload;
          if (parsed && parsed.plan && parsed.usage) setData(parsed);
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
        <div style={{ fontSize: 13 }}>Loading plan and usage...</div>
      </Card>
    );
  }

  const t = getThemeTokens(theme);
  const toolPct = Math.min(100, (data.usage.toolCalls / Math.max(1, data.plan.monthly_tool_limit)) * 100);
  const reportPct = Math.min(100, (data.usage.reportRuns / Math.max(1, data.plan.monthly_report_limit)) * 100);

  return (
    <Card theme={theme}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
        <div>
          <div style={{ fontSize: 16, fontWeight: 700 }}>{data.company} · Plan & Usage</div>
          <div style={{ fontSize: 12, color: t.muted }}>
            Billing Period: {data.usage.month} · ${(data.plan.monthly_price_cents / 100).toFixed(0)}/mo
          </div>
        </div>
        <Badge
          text={`${data.plan.name} (${data.plan.status})`}
          tone={data.plan.status === "active" ? "success" : "warn"}
          theme={theme}
        />
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 10, marginBottom: 12 }}>
        <MetricTile
          label="Monthly Tool Calls"
          value={`${data.usage.toolCalls} / ${data.plan.monthly_tool_limit}`}
          subtext={`${toolPct.toFixed(0)}% used`}
          theme={theme}
        />
        <MetricTile
          label="Monthly Reports"
          value={`${data.usage.reportRuns} / ${data.plan.monthly_report_limit}`}
          subtext={`${reportPct.toFixed(0)}% used`}
          theme={theme}
        />
      </div>

      {data.upgrade_url ? (
        <div
          style={{
            background: t.surface,
            border: `1px solid ${t.border}`,
            borderRadius: 10,
            padding: 12,
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <span style={{ fontSize: 12, color: t.muted }}>Need higher monthly limits? Upgrade securely outside chat.</span>
          <a
            href={data.upgrade_url}
            target="_blank"
            rel="noopener noreferrer"
            style={{
              background: t.accent,
              color: "#ffffff",
              padding: "6px 12px",
              borderRadius: 6,
              fontSize: 12,
              fontWeight: 600,
              textDecoration: "none",
            }}
          >
            Upgrade Plan
          </a>
        </div>
      ) : null}
    </Card>
  );
}

createRoot(document.getElementById("root")!).render(<PlanUsageWidget />);
