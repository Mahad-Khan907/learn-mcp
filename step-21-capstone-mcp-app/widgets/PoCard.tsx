import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@modelcontextprotocol/ext-apps";
import { Badge, Card, getThemeTokens, type ThemeMode } from "./ui-theme";

interface PoLineItem {
  sku: string;
  name?: string;
  qty: number;
  unit_cost_cents?: number;
}

interface PoCardPayload {
  company?: string;
  purchase_order?: {
    po_id: string;
    supplier_id: string;
    supplier_name?: string;
    status: string;
    total_cents: number;
    notes?: string;
    items: PoLineItem[];
  };
  draft?: {
    supplier_id?: string;
    notes?: string;
    items: PoLineItem[];
  };
}

const app = new App({ name: "PoCard", version: "1.0.0" }, {}, { autoResize: true });

function PoCardWidget() {
  const [data, setData] = useState<PoCardPayload | null>(null);
  const [theme, setTheme] = useState<ThemeMode>("light");

  useEffect(() => {
    app.ontoolresult = (result) => {
      try {
        const text = result.content?.find((c: { type: string }) => c.type === "text") as { text?: string } | undefined;
        if (text?.text) {
          const parsed = JSON.parse(text.text) as PoCardPayload;
          if (parsed && (parsed.purchase_order || parsed.draft)) setData(parsed);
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
        <div style={{ fontSize: 13 }}>Loading purchase order...</div>
      </Card>
    );
  }

  const po = data.purchase_order;
  const draft = data.draft;
  const title = po ? `Purchase Order ${po.po_id}` : "Purchase Order Draft";
  const status = po ? po.status : "draft";
  const items = po ? po.items : draft?.items || [];

  return (
    <Card theme={theme}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
        <div>
          <div style={{ fontSize: 16, fontWeight: 700 }}>{title}</div>
          <div style={{ fontSize: 12, color: t.muted }}>
            Supplier: {po?.supplier_name || po?.supplier_id || draft?.supplier_id || "Auto-assigned"}
          </div>
        </div>
        <Badge
          text={status}
          tone={status === "approved" || status === "received" ? "success" : status === "cancelled" ? "neutral" : "warn"}
          theme={theme}
        />
      </div>
      <div style={{ borderTop: `1px solid ${t.border}`, paddingTop: 8 }}>
        {items.length === 0 ? (
          <div style={{ fontSize: 12, color: t.muted }}>No items in this purchase order yet.</div>
        ) : (
          items.map((line, i) => (
            <div key={`${line.sku}-${i}`} style={{ display: "flex", justifyContent: "space-between", fontSize: 12, padding: "4px 0" }}>
              <span>
                <strong>{line.sku}</strong> {line.name ? `— ${line.name}` : ""}
              </span>
              <span>
                {line.qty} units {line.unit_cost_cents ? `@ $${(line.unit_cost_cents / 100).toFixed(2)}` : ""}
              </span>
            </div>
          ))
        )}
      </div>
      {po ? (
        <div style={{ borderTop: `1px solid ${t.border}`, marginTop: 8, paddingTop: 8, display: "flex", justifyContent: "space-between", fontWeight: 700, fontSize: 13 }}>
          <span>Total</span>
          <span>${(po.total_cents / 100).toFixed(2)}</span>
        </div>
      ) : null}
    </Card>
  );
}

createRoot(document.getElementById("root")!).render(<PoCardWidget />);
