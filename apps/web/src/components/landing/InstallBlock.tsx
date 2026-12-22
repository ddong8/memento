"use client";

import { useState } from "react";
import { logWebDiag } from "@/lib/diag-log";
import { useI18n } from "@/lib/i18n";
import { Icon } from "@/components/aurora/Icon";

const CMD_UNIX = "curl -fsSL https://mem.ihasy.com/install.sh | sh";
const CMD_WIN = "iwr https://mem.ihasy.com/install.ps1 -useb | iex";

export function InstallBlock() {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  return (
    <section
      id="install"
      style={{
        padding: "44px 24px 80px",
        maxWidth: 1160,
        margin: "0 auto",
      }}
    >
      <div
        style={{
          borderTop: "1px solid var(--aurora-border)",
          paddingTop: 44,
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "flex-end",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 16,
            marginBottom: 24,
          }}
        >
          <div style={{ maxWidth: 660 }}>
            <div
              style={{
                fontSize: 12,
                fontWeight: 600,
                letterSpacing: "0.08em",
                textTransform: "uppercase",
                color: "var(--aurora-accent)",
                marginBottom: 10,
              }}
            >
              {isEn ? "Self-Hosted & Headless CLI" : "无界面采集器 · 私有部署"}
            </div>
            <h2
              style={{
                margin: 0,
                fontSize: "clamp(22px, 2.8vw, 30px)",
                fontWeight: 700,
                color: "var(--aurora-fg1)",
                letterSpacing: "-0.028em",
                lineHeight: 1.18,
              }}
            >
              {t.landing.install_title}
            </h2>
            <p style={{ margin: "10px 0 0", fontSize: 14.5, color: "var(--aurora-fg3)", lineHeight: 1.58 }}>
              {t.landing.install_sub}
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2" style={{ gap: 16 }}>
          <CommandCard label={t.landing.install_macos} cmd={CMD_UNIX} />
          <CommandCard label={t.landing.install_windows} cmd={CMD_WIN} />
        </div>

        <p
          style={{
            marginTop: 16,
            marginBottom: 0,
            fontSize: 13,
            color: "var(--aurora-fg4)",
            maxWidth: 760,
            lineHeight: 1.62,
          }}
        >
          {t.landing.install_note}
        </p>
      </div>
    </section>
  );
}

function CommandCard({ label, cmd }: { label: string; cmd: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (err) {
      logWebDiag("landing.copy_install_cmd_failed", err);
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
          borderBottom: "1px solid rgba(255,255,255,0.08)",
          background: "#242426",
          fontSize: 12,
          fontWeight: 600,
          color: "rgba(245, 245, 247, 0.74)",
        }}
      >
        <span>{label}</span>
        <button
          type="button"
          onClick={onCopy}
          aria-label={t.landing.install_copy}
          style={{
            padding: "4px 10px",
            fontSize: 12,
            fontWeight: 500,
            borderRadius: 6,
            border: "1px solid rgba(255,255,255,0.14)",
            background: copied ? "rgba(52, 216, 96, 0.16)" : "rgba(255,255,255,0.06)",
            color: copied ? "#34D860" : "#F5F5F7",
            cursor: "pointer",
            fontFamily: "inherit",
            display: "inline-flex",
            alignItems: "center",
            gap: 5,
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
          background: "#1C1C1E",
          color: "#F5F5F7",
          padding: "16px 18px",
          fontFamily: "var(--font-mono)",
          fontSize: 13,
          lineHeight: 1.5,
          whiteSpace: "pre",
          overflowX: "auto",
        }}
      >
        {cmd}
      </pre>
    </div>
  );
}
