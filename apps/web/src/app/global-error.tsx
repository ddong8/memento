"use client";

import { useEffect } from "react";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("[GlobalError]", error);
  }, [error]);

  const isEn =
    typeof document !== "undefined" && (document.documentElement?.lang || "").toLowerCase().startsWith("en");

  return (
    <html lang={isEn ? "en" : "zh"}>
      <body
        style={{
          margin: 0,
          minHeight: "100dvh",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "24px",
          fontFamily:
            '-apple-system, BlinkMacSystemFont, "Segoe UI Variable Text", "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif',
          backgroundColor: "var(--aurora-bg, #F7F9FC)",
          color: "var(--aurora-fg1, #18122A)",
        }}
      >
        <div
          role="alert"
          style={{
            width: "100%",
            maxWidth: 440,
            borderRadius: 16,
            border: "1px solid var(--aurora-border-strong, rgba(24, 18, 42, 0.14))",
            backgroundColor: "var(--aurora-surface-solid, #FFFFFF)",
            padding: 24,
            boxShadow: "0 6px 24px rgba(0, 0, 0, 0.06)",
          }}
        >
          <h1 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>
            {isEn ? "Application encountered an error" : "应用遇到意外错误"}
          </h1>
          <p style={{ margin: "10px 0 0", fontSize: 14, lineHeight: 1.6, color: "var(--aurora-fg3, #5E5873)" }}>
            {isEn
              ? "A critical rendering error occurred. Try recovering or reloading the app."
              : "界面渲染时遇到严重异常，你可以尝试恢复当前视图或重新加载应用。"}
          </p>
          {error?.message && (
            <pre
              style={{
                marginTop: 14,
                padding: 10,
                borderRadius: 10,
                backgroundColor: "var(--aurora-chip, rgba(24, 18, 42, 0.05))",
                fontSize: 11.5,
                lineHeight: 1.5,
                overflow: "auto",
                maxHeight: 120,
                whiteSpace: "pre-wrap",
                wordBreak: "break-all",
              }}
            >
              {error.message}
            </pre>
          )}
          <div style={{ marginTop: 18, display: "flex", gap: 10, flexWrap: "wrap" }}>
            <button
              type="button"
              onClick={() => reset()}
              style={{
                border: 0,
                borderRadius: 10,
                backgroundColor: "var(--aurora-accent, #7C3AED)",
                color: "#FFFFFF",
                padding: "9px 16px",
                fontSize: 13.5,
                fontWeight: 500,
                cursor: "pointer",
              }}
            >
              {isEn ? "Retry" : "重试"}
            </button>
            <button
              type="button"
              onClick={() => {
                if (typeof window !== "undefined") {
                  window.location.assign(new URL("/ask", window.location.origin).toString());
                }
              }}
              style={{
                border: "1px solid var(--aurora-border-strong, rgba(24, 18, 42, 0.14))",
                borderRadius: 10,
                backgroundColor: "var(--aurora-chip, rgba(24, 18, 42, 0.05))",
                color: "var(--aurora-fg1, #18122A)",
                padding: "9px 16px",
                fontSize: 13.5,
                fontWeight: 500,
                cursor: "pointer",
              }}
            >
              {isEn ? "Reload Home" : "返回首页"}
            </button>
          </div>
        </div>
      </body>
    </html>
  );
}
