import type { CSSProperties } from "react";
import { fmt } from "@/lib/i18n";
import type { Translations } from "@/lib/i18n/zh-CN";

export type QuotaToolKey = "antigravity" | "claude_code" | "codex" | "workbuddy";

export const DEFAULT_QUOTA_TOOLS_ORDER: QuotaToolKey[] = [
  "antigravity",
  "claude_code",
  "codex",
  "workbuddy",
];

/** One of the quota groups the daemon reads from Google's agy CLI (details.quota_groups). */
export interface AgyQuotaGroupData {
  name: string;
  buckets: Array<{ label: string; remaining_percent: number; reset_time?: string }>;
}

export function normalizeToolKey(tool?: string | null): QuotaToolKey | null {
  if (!tool) return null;
  const t = tool.toLowerCase().trim();
  if (t === "antigravity" || t === "agy" || t === "ai") return "antigravity";
  if (t === "claude" || t === "claude_code" || t === "claudecode") return "claude_code";
  if (t === "codex" || t === "openai" || t === "openai_codex") return "codex";
  if (t === "workbuddy" || t === "codebuddy") return "workbuddy";
  return null;
}

export function resolveQuotaToolsOrder(
  activeTool?: string | null,
  recentTools?: (string | null | undefined)[],
): QuotaToolKey[] {
  const normalizedActive = normalizeToolKey(activeTool);
  const result: QuotaToolKey[] = [];

  if (normalizedActive) {
    result.push(normalizedActive);
  }

  if (recentTools && Array.isArray(recentTools)) {
    for (const r of recentTools) {
      const norm = normalizeToolKey(r);
      if (norm && !result.includes(norm)) {
        result.push(norm);
      }
    }
  }

  for (const def of DEFAULT_QUOTA_TOOLS_ORDER) {
    if (!result.includes(def)) {
      result.push(def);
    }
  }

  return result;
}

export function formatRelativeReset(isoStr: string | null | undefined, qt: Translations["quota"]): string {
  if (!isoStr) return "";
  const d = new Date(isoStr);
  const diffMs = d.getTime() - Date.now();
  if (Number.isNaN(diffMs)) return "";
  if (diffMs <= 0) return qt.resetSoon;
  const mins = Math.floor(diffMs / 60000);
  if (mins < 60) return fmt(qt.resetMins, { m: mins });
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return fmt(qt.resetHoursMins, { h: hours, m: remMins });
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return fmt(qt.resetDaysHours, { d: days, h: remHours });
}

export function getQuotaColor(percent?: number | null): { text: string; fill: string } {
  if (percent == null) {
    return {
      text: "var(--aurora-fg2)",
      fill: "#64748B",
    };
  }
  if (percent <= 15) {
    return {
      text: "var(--aurora-danger, #B83232)",
      fill: "#B83232",
    };
  }
  if (percent <= 35) {
    return {
      text: "var(--aurora-warn, #9A5B13)",
      fill: "#9A5B13",
    };
  }
  return {
    text: "var(--aurora-accent, #2B4C7E)",
    fill: "var(--aurora-accent, #2B4C7E)",
  };
}

export function getQuotaCardStyle(isCurrentActive: boolean): CSSProperties {
  return {
    padding: "14px 16px",
    borderRadius: 14,
    border: isCurrentActive ? "1.5px solid var(--aurora-accent)" : "1px solid var(--aurora-border)",
    background: "var(--aurora-surface-solid)",
    boxShadow: isCurrentActive
      ? "0 0 0 1px color-mix(in srgb, var(--aurora-accent) 22%, transparent), 0 4px 16px -2px color-mix(in srgb, var(--aurora-accent) 16%, transparent)"
      : undefined,
    display: "flex",
    flexDirection: "column",
    gap: 12,
    transition: "border-color 0.2s ease, box-shadow 0.2s ease",
  };
}
