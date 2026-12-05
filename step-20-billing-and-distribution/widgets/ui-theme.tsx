import React from "react";

export type ThemeMode = "light" | "dark";

export function getThemeTokens(theme: ThemeMode) {
  const isDark = theme === "dark";
  return {
    bg: isDark ? "#0f172a" : "#ffffff",
    surface: isDark ? "#1e293b" : "#f8fafc",
    border: isDark ? "#334155" : "#e2e8f0",
    text: isDark ? "#f8fafc" : "#0f172a",
    muted: isDark ? "#94a3b8" : "#64748b",
    accent: "#2563eb",
    successBg: isDark ? "#064e3b" : "#ecfdf5",
    successText: isDark ? "#6ee7b7" : "#047857",
    warnBg: isDark ? "#78350f" : "#fffbeb",
    warnText: isDark ? "#fcd34d" : "#b45309",
  };
}

export function Card({
  children,
  theme,
}: {
  children: React.ReactNode;
  theme: ThemeMode;
}) {
  const t = getThemeTokens(theme);
  return (
    <div
      style={{
        fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
        background: t.bg,
        color: t.text,
        border: `1px solid ${t.border}`,
        borderRadius: 12,
        padding: 16,
      }}
    >
      {children}
    </div>
  );
}

export function MetricTile({
  label,
  value,
  subtext,
  theme,
}: {
  label: string;
  value: string;
  subtext?: string;
  theme: ThemeMode;
}) {
  const t = getThemeTokens(theme);
  return (
    <div
      style={{
        background: t.surface,
        border: `1px solid ${t.border}`,
        borderRadius: 10,
        padding: 12,
      }}
    >
      <div style={{ fontSize: 12, color: t.muted, marginBottom: 4 }}>{label}</div>
      <div style={{ fontSize: 20, fontWeight: 700 }}>{value}</div>
      {subtext ? <div style={{ fontSize: 11, color: t.muted, marginTop: 4 }}>{subtext}</div> : null}
    </div>
  );
}

export function Badge({
  text,
  tone = "neutral",
  theme,
}: {
  text: string;
  tone?: "neutral" | "success" | "warn";
  theme: ThemeMode;
}) {
  const t = getThemeTokens(theme);
  const bg = tone === "success" ? t.successBg : tone === "warn" ? t.warnBg : t.surface;
  const color = tone === "success" ? t.successText : tone === "warn" ? t.warnText : t.muted;
  return (
    <span
      style={{
        display: "inline-block",
        padding: "2px 8px",
        borderRadius: 999,
        fontSize: 11,
        fontWeight: 600,
        background: bg,
        color,
      }}
    >
      {text}
    </span>
  );
}
