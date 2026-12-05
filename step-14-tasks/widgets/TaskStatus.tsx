import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@modelcontextprotocol/ext-apps";

interface ReportSummary {
  year: number;
  months?: number;
  total_orders: number;
  gross_revenue: string;
  by_month?: Array<{ month: string; order_count: number; revenue: string }>;
  by_product?: Array<{ product_id: string; product_name: string; revenue: string }>;
  by_customer?: Array<{ customer_id: string; customer_name: string; revenue: string }>;
}

interface TaskStatusPayload {
  run_id?: string;
  taskId?: string;
  company?: string;
  year?: number;
  months?: number;
  status?: string;
  current_step?: string;
  progress?: number;
  statusMessage?: string;
  refusal_reason?: string;
  error_message?: string;
  summary?: ReportSummary;
}

const app = new App({ name: "TaskStatus", version: "1.0.0" }, {}, { autoResize: true });

const STATUS_BADGE: Record<string, { bg: string; color: string; label: string }> = {
  running: { bg: "#dbeafe", color: "#1d4ed8", label: "Working" },
  working: { bg: "#dbeafe", color: "#1d4ed8", label: "Working" },
  input_required: { bg: "#fef3c7", color: "#b45309", label: "Input Required" },
  awaiting_approval: { bg: "#fef3c7", color: "#b45309", label: "Awaiting Approval" },
  published: { bg: "#dcfce7", color: "#15803d", label: "Completed / Published" },
  completed: { bg: "#dcfce7", color: "#15803d", label: "Completed" },
  cancelled: { bg: "#f1f5f9", color: "#475569", label: "Cancelled" },
  refused: { bg: "#fee2e2", color: "#b91c1c", label: "Refused" },
  failed: { bg: "#fee2e2", color: "#b91c1c", label: "Failed" },
};

function TaskStatusWidget() {
  const [data, setData] = useState<TaskStatusPayload | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    app.ontoolresult = (result) => {
      try {
        const text = result.content?.find((c: { type: string }) => c.type === "text") as { text?: string } | undefined;
        if (text?.text) {
          const parsed = JSON.parse(text.text) as TaskStatusPayload;
          if (parsed && (parsed.run_id || parsed.taskId)) {
            setData(parsed);
            setError(null);
          }
        }
      } catch {}
    };
    app.connect().catch(() => {});
  }, []);

  const id = data?.run_id || data?.taskId || "";
  const statusKey = data?.status || "running";
  const badge = STATUS_BADGE[statusKey] || STATUS_BADGE.running;
  const pct = typeof data?.progress === "number" ? data.progress : statusKey === "published" ? 100 : 15;

  async function refreshStatus() {
    if (!id) return;
    setBusy(true);
    setError(null);
    try {
      const res = await app.callServerTool({ name: "get_report_status", arguments: { run_id: id } });
      const text = res.content?.find((c: { type: string }) => c.type === "text") as { text?: string } | undefined;
      if (text?.text) setData(JSON.parse(text.text) as TaskStatusPayload);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function approveNow() {
    if (!id) return;
    setBusy(true);
    setError(null);
    try {
      await app.callServerTool({ name: "approve_report", arguments: { run_id: id, approved: true } });
      await new Promise((r) => setTimeout(r, 1200));
      await refreshStatus();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  if (!data) {
    return (
      <div style={{ padding: 16, fontFamily: "system-ui, sans-serif", color: "#475569", fontSize: 13 }}>
        Waiting for sales report task status...
      </div>
    );
  }

  return (
    <div style={{ padding: 16, fontFamily: "system-ui, sans-serif", background: "#ffffff", color: "#0f172a", border: "1px solid #e2e8f0", borderRadius: 12 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, marginBottom: 12 }}>
        <div>
          <div style={{ fontSize: 15, fontWeight: 700 }}>{data.company || "Stockroom"} — Sales Report Task</div>
          <div style={{ fontSize: 12, color: "#64748b", marginTop: 2 }}>
            ID: <code>{id}</code> · Step: <strong>{data.current_step || statusKey}</strong>
          </div>
        </div>
        <span style={{ padding: "4px 10px", borderRadius: 999, fontSize: 12, fontWeight: 600, background: badge.bg, color: badge.color }}>
          {badge.label}
        </span>
      </div>

      <div style={{ background: "#f1f5f9", borderRadius: 999, height: 8, overflow: "hidden", marginBottom: 10 }}>
        <div style={{ width: `${Math.min(100, Math.max(0, pct))}%`, height: "100%", background: "#2563eb", transition: "width 0.3s ease" }} />
      </div>
      <div style={{ fontSize: 12.5, color: "#475569", marginBottom: 12 }}>
        {data.statusMessage || data.refusal_reason || data.error_message || `Progress: ${pct}%`}
      </div>

      {error && (
        <div style={{ background: "#fef2f2", color: "#b91c1c", padding: 8, borderRadius: 8, fontSize: 12, marginBottom: 10 }}>
          {error}
        </div>
      )}

      <div style={{ display: "flex", gap: 8, marginBottom: data.summary ? 14 : 0 }}>
        <button
          onClick={refreshStatus}
          disabled={busy}
          style={{ padding: "7px 12px", borderRadius: 8, border: "1px solid #cbd5e1", background: "#ffffff", fontSize: 12.5, fontWeight: 600, cursor: "pointer" }}
        >
          {busy ? "Refreshing..." : "Refresh Status"}
        </button>
        {statusKey === "awaiting_approval" && (
          <button
            onClick={approveNow}
            disabled={busy}
            style={{ padding: "7px 12px", borderRadius: 8, border: "none", background: "#2563eb", color: "#ffffff", fontSize: 12.5, fontWeight: 600, cursor: "pointer" }}
          >
            Approve &amp; Publish
          </button>
        )}
      </div>

      {data.summary && (
        <div style={{ borderTop: "1px solid #e2e8f0", paddingTop: 12 }}>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginBottom: 10 }}>
            <div style={{ background: "#f8fafc", padding: 10, borderRadius: 8, border: "1px solid #e2e8f0" }}>
              <div style={{ fontSize: 11, color: "#64748b", textTransform: "uppercase" }}>Total Orders</div>
              <div style={{ fontSize: 18, fontWeight: 700 }}>{data.summary.total_orders}</div>
            </div>
            <div style={{ background: "#f8fafc", padding: 10, borderRadius: 8, border: "1px solid #e2e8f0" }}>
              <div style={{ fontSize: 11, color: "#64748b", textTransform: "uppercase" }}>Gross Revenue</div>
              <div style={{ fontSize: 18, fontWeight: 700 }}>${data.summary.gross_revenue}</div>
            </div>
          </div>
          {data.summary.by_product && data.summary.by_product.length > 0 && (
            <div style={{ fontSize: 12, color: "#334155" }}>
              <strong>Top Products:</strong>{" "}
              {data.summary.by_product.slice(0, 3).map((p) => `${p.product_name} ($${p.revenue})`).join(" · ")}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<TaskStatusWidget />);
}
