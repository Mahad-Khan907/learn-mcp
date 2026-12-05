import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@modelcontextprotocol/ext-apps";

interface CustomerOption {
  customer_id: string;
  name: string;
  city?: string;
}

interface ProductOption {
  product_id: string;
  name: string;
  catalog_price: string;
}

interface OrderFormInitPayload {
  company: string;
  customers: CustomerOption[];
  products: ProductOption[];
}

const app = new App({ name: "OrderForm", version: "1.0.0" }, {}, { autoResize: true });

function OrderFormWidget() {
  const [initData, setInitData] = useState<OrderFormInitPayload | null>(null);
  const [customerId, setCustomerId] = useState("");
  const [productId, setProductId] = useState("");
  const [quantity, setQuantity] = useState(1);
  const [submitting, setSubmitting] = useState(false);
  const [createdOrder, setCreatedOrder] = useState<{ order_id: string; order_total: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [theme, setTheme] = useState<"light" | "dark">("light");

  useEffect(() => {
    app.ontoolresult = (result) => {
      try {
        const text = result.content?.find((c: { type: string }) => c.type === "text") as
          | { text?: string }
          | undefined;
        if (text?.text) {
          const parsed = JSON.parse(text.text) as OrderFormInitPayload;
          setInitData(parsed);
          if (parsed.customers?.[0]) setCustomerId(parsed.customers[0].customer_id);
          if (parsed.products?.[0]) setProductId(parsed.products[0].product_id);
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : "Failed to load form options");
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

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!customerId || !productId || quantity < 1 || submitting) return;
    setSubmitting(true);
    setError(null);
    setCreatedOrder(null);

    try {
      const res = await app.callServerTool({
        name: "create_order",
        arguments: {
          customer_id: customerId,
          items: [{ product_id: productId, quantity: Number(quantity) }],
        },
      });
      const text = res.content?.find((c: { type: string }) => c.type === "text") as
        | { text?: string }
        | undefined;
      if (res.isError) {
        setError(text?.text || "Order creation failed");
      } else if (text?.text) {
        const parsed = JSON.parse(text.text) as { order?: { order_id: string; order_total: string } };
        if (parsed.order) {
          setCreatedOrder(parsed.order);
          app.updateModelContext({
            content: [
              {
                type: "text",
                text: `User created order ${parsed.order.order_id} totaling $${parsed.order.order_total} via the OrderForm widget.`,
              },
            ],
          });
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to submit order");
    } finally {
      setSubmitting(false);
    }
  }

  const isDark = theme === "dark";
  const bg = isDark ? "#0f172a" : "#ffffff";
  const surface = isDark ? "#1e293b" : "#f8fafc";
  const border = isDark ? "#334155" : "#e2e8f0";
  const text = isDark ? "#f8fafc" : "#0f172a";
  const muted = isDark ? "#94a3b8" : "#64748b";

  if (!initData) {
    return (
      <div style={{ padding: 16, fontFamily: "system-ui, sans-serif", color: muted }}>
        Loading order entry form...
      </div>
    );
  }

  const selectedProd = initData.products.find((p) => p.product_id === productId);
  const estimatedTotal = selectedProd ? Number(selectedProd.catalog_price) * quantity : 0;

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
      <div style={{ fontSize: 16, fontWeight: 700, marginBottom: 4 }}>{initData.company} — Create Order</div>
      <div style={{ fontSize: 12, color: muted, marginBottom: 14 }}>
        Select a customer and product from your company catalog
      </div>

      <form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div>
          <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>Customer</label>
          <select
            value={customerId}
            onChange={(e) => setCustomerId(e.target.value)}
            style={{ width: "100%", padding: 8, borderRadius: 8, border: `1px solid ${border}`, background: surface, color: text, fontSize: 13 }}
          >
            {initData.customers.map((c) => (
              <option key={c.customer_id} value={c.customer_id}>
                {c.name} ({c.customer_id})
              </option>
            ))}
          </select>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: 10 }}>
          <div>
            <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>Product</label>
            <select
              value={productId}
              onChange={(e) => setProductId(e.target.value)}
              style={{ width: "100%", padding: 8, borderRadius: 8, border: `1px solid ${border}`, background: surface, color: text, fontSize: 13 }}
            >
              {initData.products.map((p) => (
                <option key={p.product_id} value={p.product_id}>
                  {p.name} — ${Number(p.catalog_price).toFixed(2)}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>Quantity</label>
            <input
              type="number"
              min={1}
              max={1000}
              value={quantity}
              onChange={(e) => setQuantity(Math.max(1, Number(e.target.value) || 1))}
              style={{ width: "100%", padding: 8, borderRadius: 8, border: `1px solid ${border}`, background: surface, color: text, fontSize: 13 }}
            />
          </div>
        </div>

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", paddingTop: 4 }}>
          <div style={{ fontSize: 13 }}>
            Estimated Total: <strong>${estimatedTotal.toFixed(2)}</strong>
          </div>
          <button
            type="submit"
            disabled={submitting}
            style={{
              padding: "8px 16px",
              borderRadius: 8,
              border: "none",
              background: "#2563eb",
              color: "#ffffff",
              fontSize: 13,
              fontWeight: 600,
              cursor: submitting ? "wait" : "pointer",
            }}
          >
            {submitting ? "Submitting..." : "Place Order"}
          </button>
        </div>
      </form>

      {error && (
        <div style={{ marginTop: 12, padding: 10, borderRadius: 8, background: "#fef2f2", color: "#b91c1c", fontSize: 13 }}>
          {error}
        </div>
      )}

      {createdOrder && (
        <div style={{ marginTop: 12, padding: 10, borderRadius: 8, background: isDark ? "#064e3b" : "#dcfce7", color: isDark ? "#6ee7b7" : "#166534", fontSize: 13 }}>
          Order <strong>{createdOrder.order_id}</strong> created! Total: <strong>${createdOrder.order_total}</strong>
        </div>
      )}
    </div>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<OrderFormWidget />);
}
