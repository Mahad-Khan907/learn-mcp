import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@modelcontextprotocol/ext-apps";
import { Badge, Card, getThemeTokens, type ThemeMode } from "./ui-theme";

interface ReorderFormPayload {
  company?: string;
  products: Array<{ sku: string; name: string; supplier_id: string; on_hand_qty: number; reorder_point: number; reorder_qty: number }>;
  suppliers: Array<{ supplier_id: string; name: string }>;
}

const app = new App({ name: "ReorderForm", version: "1.0.0" }, {}, { autoResize: true });

function ReorderFormWidget() {
  const [data, setData] = useState<ReorderFormPayload | null>(null);
  const [theme, setTheme] = useState<ThemeMode>("light");
  const [sku, setSku] = useState("");
  const [qty, setQty] = useState(25);
  const [reason, setReason] = useState("restock");
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    app.ontoolresult = (result) => {
      try {
        const text = result.content?.find((c: { type: string }) => c.type === "text") as { text?: string } | undefined;
        if (text?.text) {
          const parsed = JSON.parse(text.text) as ReorderFormPayload;
          if (parsed && Array.isArray(parsed.products)) {
            setData(parsed);
            if (parsed.products[0]) {
              setSku(parsed.products[0].sku);
              setQty(parsed.products[0].reorder_qty || 25);
            }
          }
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
        <div style={{ fontSize: 13 }}>Loading reorder form...</div>
      </Card>
    );
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sku || qty <= 0) return;
    setSubmitting(true);
    setStatusMsg(null);
    try {
      await app.callServerTool({
        name: "add_to_po_draft",
        arguments: { sku, qty: Number(qty) },
      });
      setStatusMsg(`Added ${qty} x ${sku} to your PO draft (${reason}).`);
    } catch (err) {
      setStatusMsg(`Error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Card theme={theme}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
        <div style={{ fontSize: 16, fontWeight: 700 }}>{data.company || "Stockroom"} · Reorder & PO Draft Builder</div>
        <Badge text="Interactive Form" tone="neutral" theme={theme} />
      </div>
      <form onSubmit={handleSubmit} style={{ display: "grid", gap: 10 }}>
        <div>
          <label style={{ display: "block", fontSize: 12, color: t.muted, marginBottom: 4 }}>Product SKU</label>
          <select
            value={sku}
            onChange={(e) => setSku(e.target.value)}
            style={{ width: "100%", padding: "8px 10px", borderRadius: 6, border: `1px solid ${t.border}`, background: t.surface, color: t.text }}
          >
            {data.products.map((p) => (
              <option key={p.sku} value={p.sku}>
                {p.sku} — {p.name} (On hand: {p.on_hand_qty} / Reorder pt: {p.reorder_point})
              </option>
            ))}
          </select>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
          <div>
            <label style={{ display: "block", fontSize: 12, color: t.muted, marginBottom: 4 }}>Order Quantity</label>
            <input
              type="number"
              min={1}
              max={10000}
              value={qty}
              onChange={(e) => setQty(Number(e.target.value))}
              style={{ width: "100%", padding: "8px 10px", borderRadius: 6, border: `1px solid ${t.border}`, background: t.surface, color: t.text }}
            />
          </div>
          <div>
            <label style={{ display: "block", fontSize: 12, color: t.muted, marginBottom: 4 }}>Reason</label>
            <select
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              style={{ width: "100%", padding: "8px 10px", borderRadius: 6, border: `1px solid ${t.border}`, background: t.surface, color: t.text }}
            >
              <option value="restock">Low-stock replenishment</option>
              <option value="seasonal">Seasonal buffer</option>
              <option value="project">Customer project allocation</option>
            </select>
          </div>
        </div>
        <button
          type="submit"
          disabled={submitting}
          style={{
            background: t.accent,
            color: "#ffffff",
            border: "none",
            borderRadius: 6,
            padding: "9px 14px",
            fontSize: 13,
            fontWeight: 600,
            cursor: submitting ? "wait" : "pointer",
          }}
        >
          {submitting ? "Adding..." : "Add to PO Draft"}
        </button>
      </form>
      {statusMsg ? <div style={{ marginTop: 10, fontSize: 12, color: t.accent, fontWeight: 600 }}>{statusMsg}</div> : null}
    </Card>
  );
}

createRoot(document.getElementById("root")!).render(<ReorderFormWidget />);
