"use client";

import { useState } from "react";
import styles from "./Landing.module.css";
import { useI18n } from "@/lib/i18n";
import { BrandMark } from "@/components/aurora/BrandMark";
import { SUPPORTED_TOOLS } from "./tools-data";

export { SUPPORTED_TOOLS };

export function ToolMatrix() {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const [expanded, setExpanded] = useState(false);
  const flagship = SUPPORTED_TOOLS.slice(0, 4);
  const ecosystem = SUPPORTED_TOOLS.slice(4);

  return (
    <section
      id="tools"
      style={{
        padding: "clamp(60px, 7.5vw, 88px) 20px",
        maxWidth: 1160,
        margin: "0 auto",
      }}
    >
      <div style={{ maxWidth: 660, marginBottom: 32 }}>
        <h2
          style={{
            margin: 0,
            fontSize: "clamp(26px, 3.6vw, 38px)",
            fontWeight: 700,
            color: "var(--aurora-fg1)",
            letterSpacing: "-0.035em",
            lineHeight: 1.15,
          }}
        >
          {t.landing.tools_title}
        </h2>
        <p style={{ margin: "10px 0 0", fontSize: 15.5, color: "var(--aurora-fg3)", lineHeight: 1.55 }}>
          {t.landing.tools_sub}
        </p>
      </div>

      {/* Tier 1: 4 Deeply Integrated Flagship Agents */}
      <div
        className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4"
        style={{ gap: 14, marginBottom: 14 }}
      >
        {flagship.map((tool) => (
          <div
            key={tool.id}
            style={{
              padding: "20px 20px 22px",
              borderRadius: 16,
              background: "var(--aurora-surface-solid)",
              border: "1px solid var(--aurora-border-strong)",
              display: "flex",
              flexDirection: "column",
              gap: 12,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
              <div
                style={{
                  width: 38,
                  height: 38,
                  borderRadius: 10,
                  background: "var(--aurora-surface-mute)",
                  border: "1px solid var(--aurora-border)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                }}
              >
                <BrandMark id={tool.id} size={22} colored />
              </div>
              <span style={{ fontSize: 12, color: "var(--aurora-fg4)", fontFamily: "var(--font-mono)" }}>
                {tool.format.split(" / ")[0]}
              </span>
            </div>
            <div>
              <div style={{ fontSize: 16, fontWeight: 600, color: "var(--aurora-fg1)", letterSpacing: "-0.02em" }}>
                {tool.name}
              </div>
              <p style={{ margin: "6px 0 0", fontSize: 13.5, color: "var(--aurora-fg3)", lineHeight: 1.55 }}>
                {isEn ? tool.enContent : tool.zhContent}
              </p>
            </div>
          </div>
        ))}
      </div>

      {/* Tier 2: 10 ACP & Ecosystem Tools in a Clean Hairline Wall */}
      <div
        id="tool-ecosystem"
        className={`grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 ${styles.ecosystem}`}
        data-expanded={expanded}
        style={{
          borderRadius: 16,
          overflow: "hidden",
          border: "1px solid var(--aurora-border)",
          background: "var(--aurora-surface-solid)",
        }}
      >
        {ecosystem.map((tool) => (
          <div
            key={tool.id}
            className="hover:bg-[var(--aurora-surface-mute)] transition-colors duration-150"
            style={{
              padding: "16px 16px 18px",
              borderRight: "1px solid var(--aurora-border)",
              borderBottom: "1px solid var(--aurora-border)",
              display: "flex",
              flexDirection: "column",
              gap: 8,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
              <div
                style={{
                  width: 28,
                  height: 28,
                  borderRadius: 7,
                  background: "var(--aurora-surface-mute)",
                  border: "1px solid var(--aurora-border)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                }}
              >
                <BrandMark id={tool.id} size={16} colored />
              </div>
              <span style={{ fontSize: 14.5, fontWeight: 600, color: "var(--aurora-fg1)", letterSpacing: "-0.015em" }}>
                {tool.name}
              </span>
            </div>
            <p style={{ margin: 0, fontSize: 13, color: "var(--aurora-fg3)", lineHeight: 1.5 }}>
              {isEn ? tool.enContent : tool.zhContent}
            </p>
          </div>
        ))}
      </div>
      <button className={styles.more} type="button" aria-expanded={expanded}
        aria-controls="tool-ecosystem" onClick={() => setExpanded(!expanded)}>
        {expanded
          ? (isEn ? "Show fewer tools" : "收起工具列表")
          : (isEn ? `Show all ${SUPPORTED_TOOLS.length} tools` : `查看全部 ${SUPPORTED_TOOLS.length} 个工具`)}
      </button>
    </section>
  );
}
