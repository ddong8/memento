"use client";

import { useState } from "react";
import { logWebDiag } from "@/lib/diag-log";
import { useI18n } from "@/lib/i18n";
import { Icon } from "@/components/aurora/Icon";

const CLAUDE_MD_TEMPLATE = `# Project memory

This project has historical context in Memento. Before doing
substantive work, load it via these MCP tools:

1. memory_context("<project name>") — pulls the project shell:
   recent conversations, memory/plan/identity files, related entities.
2. memory_recall(category="memory", project="<project name>", days=180)
   — long-lived memory files specifically.
3. memory_recall(category="plan", project="<project name>", days=90)
   — prior plans / TODO state.
4. memory_graph("<project name>") — entities + relations + observations.
5. memory_open(doc_id) on any interesting hit to read the full text,
   or memory_conversation(doc_id) for full message history.
6. memory_archive_chat(...) — archive a key Claude Desktop, ChatGPT,
   or Gemini conversation back into your shared Memento memory.

For ad-hoc lookups across all tools use memory_search(q) with optional
tool_filter and days.`;

export function BootstrapBlock() {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  return (
    <section
      id="bootstrap"
      style={{
        padding: "88px 24px 44px",
        maxWidth: 1160,
        margin: "0 auto",
      }}
    >
      <div style={{ maxWidth: 680, marginBottom: 36 }}>
        <div
          style={{
            fontSize: 12,
            fontWeight: 600,
            letterSpacing: "0.08em",
            textTransform: "uppercase",
            color: "var(--aurora-accent)",
            marginBottom: 12,
          }}
        >
          {isEn ? "For Engineering Workflows" : "进阶接入 · 项目交接"}
        </div>
        <h2
          style={{
            margin: 0,
            fontSize: "clamp(24px, 3.2vw, 36px)",
            fontWeight: 700,
            color: "var(--aurora-fg1)",
            letterSpacing: "-0.03em",
            lineHeight: 1.16,
          }}
        >
          {t.landing.bootstrap_title}
        </h2>
        <p
          style={{
            margin: "12px 0 0",
            fontSize: 15,
            color: "var(--aurora-fg3)",
            lineHeight: 1.6,
          }}
        >
          {t.landing.bootstrap_subtitle}
        </p>
      </div>

      <div
        className="grid grid-cols-1 lg:grid-cols-12"
        style={{
          gap: 32,
          borderTop: "1px solid var(--aurora-border)",
          paddingTop: 32,
        }}
      >
        {/* Recommended live MCP path — 7 cols */}
        <div className="lg:col-span-7" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <h3
              style={{
                margin: 0,
                fontSize: 17,
                fontWeight: 600,
                color: "var(--aurora-fg1)",
                letterSpacing: "-0.02em",
              }}
            >
              {t.landing.bootstrap_path_live_title}
            </h3>
          </div>
          <p style={{ margin: 0, fontSize: 14, color: "var(--aurora-fg3)", lineHeight: 1.6 }}>
            {t.landing.bootstrap_path_live_subtitle}
          </p>
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              gap: "6px 10px",
              padding: "9px 12px",
              borderRadius: 10,
              background: "var(--aurora-surface-mute)",
              border: "1px solid var(--aurora-border)",
              fontSize: 12.5,
              color: "var(--aurora-fg2)",
            }}
          >
            <span
              style={{
                padding: "2px 8px",
                borderRadius: 999,
                background: "var(--aurora-accent-soft)",
                color: "var(--aurora-accent)",
                fontWeight: 600,
                fontSize: 11.5,
                whiteSpace: "nowrap",
              }}
            >
              OAuth 2.1 Remote MCP
            </span>
            <code
              style={{
                fontFamily: "var(--font-mono)",
                fontSize: 12,
                color: "var(--aurora-fg1)",
                wordBreak: "break-all",
              }}
            >
              https://mem.ihasy.com/mcp
            </code>
          </div>
          <ol
            style={{
              margin: "2px 0 6px",
              paddingLeft: 18,
              fontSize: 13.5,
              color: "var(--aurora-fg2)",
              lineHeight: 1.7,
            }}
          >
            <li style={{ marginBottom: 4 }}>{t.landing.bootstrap_path_live_b1}</li>
            <li style={{ marginBottom: 4 }}>{t.landing.bootstrap_path_live_b2}</li>
            <li>{t.landing.bootstrap_path_live_b3}</li>
          </ol>
          <CopyBox label="CLAUDE.md / AGENTS.md" body={CLAUDE_MD_TEMPLATE} />
        </div>

        {/* Offline context dump path — 5 cols */}
        <div
          className="lg:col-span-5 lg:border-l lg:pl-8"
          style={{
            borderColor: "var(--aurora-border)",
            display: "flex",
            flexDirection: "column",
            gap: 14,
          }}
        >
          <h3
            style={{
              margin: 0,
              fontSize: 17,
              fontWeight: 600,
              color: "var(--aurora-fg1)",
              letterSpacing: "-0.02em",
            }}
          >
            {t.landing.bootstrap_path_dump_title}
          </h3>
          <p style={{ margin: 0, fontSize: 14, color: "var(--aurora-fg3)", lineHeight: 1.6 }}>
            {t.landing.bootstrap_path_dump_subtitle}
          </p>
          <ol
            style={{
              margin: "2px 0 6px",
              paddingLeft: 18,
              fontSize: 13.5,
              color: "var(--aurora-fg2)",
              lineHeight: 1.7,
            }}
          >
            <li style={{ marginBottom: 4 }}>{t.landing.bootstrap_path_dump_b1}</li>
            <li style={{ marginBottom: 4 }}>{t.landing.bootstrap_path_dump_b2}</li>
            <li>{t.landing.bootstrap_path_dump_b3}</li>
          </ol>
          <div
            style={{
              marginTop: "auto",
              padding: "14px 16px",
              borderRadius: 12,
              background: "var(--aurora-surface-mute)",
              border: "1px solid var(--aurora-border)",
            }}
          >
            <p style={{ fontSize: 13, color: "var(--aurora-fg3)", margin: 0, lineHeight: 1.65 }}>
              {t.landing.bootstrap_path_dump_tip}
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}

function CopyBox({ label, body }: { label: string; body: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(body);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (err) {
      logWebDiag("landing.copy_bootstrap_failed", err);
    }
  };
  return (
    <div
      style={{
        borderRadius: 12,
        border: "1px solid var(--aurora-border)",
        overflow: "hidden",
        background: "#1C1C1E",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "9px 14px",
          fontSize: 12,
          fontWeight: 600,
          color: "rgba(245, 245, 247, 0.74)",
          background: "#242426",
          borderBottom: "1px solid rgba(255,255,255,0.08)",
          fontFamily: "var(--font-mono)",
        }}
      >
        <span>{label}</span>
        <button
          type="button"
          onClick={onCopy}
          style={{
            padding: "4px 10px",
            fontSize: 12,
            fontWeight: 500,
            borderRadius: 6,
            border: "1px solid rgba(255,255,255,0.14)",
            background: copied ? "rgba(52, 216, 96, 0.16)" : "rgba(255,255,255,0.06)",
            color: copied ? "#34D860" : "#F5F5F7",
            cursor: "pointer",
            display: "inline-flex",
            alignItems: "center",
            gap: 5,
            fontFamily: "var(--font-sans)",
            transition: "background-color 150ms ease, color 150ms ease",
          }}
        >
          <Icon name={copied ? "check" : "copy"} size={12} />
          {copied ? t.landing.install_copied : t.landing.install_copy}
        </button>
      </div>
      <pre
        style={{
          margin: 0,
          padding: 16,
          background: "#1C1C1E",
          color: "#F5F5F7",
          fontFamily: "var(--font-mono)",
          fontSize: 12,
          lineHeight: 1.62,
          whiteSpace: "pre-wrap",
          maxHeight: 220,
          overflow: "auto",
        }}
      >
        {body}
      </pre>
    </div>
  );
}
