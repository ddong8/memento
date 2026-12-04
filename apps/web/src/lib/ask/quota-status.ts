import type { AgentQuotasResponse } from "@/lib/api-client";
import type { ModelQuota } from "@/lib/ask/model-limits";
import type { ExecutionMode } from "@/lib/ask/turns";

export type QuotaDeviceBadgeKind = "offline" | "stale" | "fallback" | "live" | "unknown";

export interface QuotaDeviceBadge {
  kind: QuotaDeviceBadgeKind;
  label: string;
  detail?: string;
}

export interface ModeQuotaSummary {
  label: string;
  percent?: number;
  isPro?: boolean;
  offline?: boolean;
  stale?: boolean;
  unavailable?: boolean;
}

export function isQuotaOffline(data: AgentQuotasResponse | null | undefined): boolean {
  return data?.device_online === false;
}

export function isQuotaStale(data: AgentQuotasResponse | null | undefined): boolean {
  return Boolean(data?.stale || data?.device_online === false);
}

export function quotaDeviceBadge(data: AgentQuotasResponse | null | undefined): QuotaDeviceBadge {
  if (!data) return { kind: "unknown", label: "加载中" };
  if (data.device_online === false) {
    return {
      kind: "offline",
      label: "设备离线",
      detail: data.stale_reason || "设备当前已离线，显示离线前最后一次上报的缓存额度",
    };
  }
  if (data.is_fallback) {
    return {
      kind: "fallback",
      label: "未收到上报",
      detail: data.stale_reason || "未接收到设备实时额度上报，请确认本地服务运行并刷新",
    };
  }
  if (data.stale) {
    return {
      kind: "stale",
      label: "数据过期",
      detail: data.stale_reason || "额度数据超过 15 分钟未更新，建议点击刷新重新探测",
    };
  }
  return { kind: "live", label: "Live 探测" };
}

/**
 * Truthful one-line summary for an agent chip (AskConfigSummaryBar / mode selector).
 * Never pretends an offline device or unavailable tool is "可用" / "PRO" / "PLUS".
 */
export function summarizeModeQuota(
  quotasData: AgentQuotasResponse | null | undefined,
  mode: ExecutionMode,
  activeMode: ExecutionMode,
  currentModelQuota?: ModelQuota,
): ModeQuotaSummary | null {
  if (!["antigravity", "claude", "codex", "workbuddy"].includes(mode)) return null;
  if (!quotasData) return null;

  if (quotasData.device_online === false) {
    return { label: "离线", offline: true, stale: true };
  }
  if (quotasData.is_fallback) {
    return { label: "未上报", unavailable: true, stale: true };
  }

  const stale = Boolean(quotasData.stale);

  if (mode === "antigravity") {
    const agy = quotasData.tools?.antigravity;
    if (!agy || !agy.available) return { label: "未启动", unavailable: true, stale };
    if (mode === activeMode && currentModelQuota?.perModel && currentModelQuota.percent != null) {
      return { label: `${Math.round(currentModelQuota.percent)}%`, percent: currentModelQuota.percent, isPro: true, stale };
    }
    return {
      label: agy.remaining_percent != null ? `${Math.round(agy.remaining_percent)}%` : "可用",
      percent: agy.remaining_percent != null ? agy.remaining_percent : undefined,
      isPro: true,
      stale,
    };
  }
  if (mode === "claude") {
    const c = quotasData.tools?.claude_code;
    if (!c || !c.available) return { label: "未检测", unavailable: true, stale };
    if (mode === activeMode && currentModelQuota?.perModel && currentModelQuota.percent != null) {
      return { label: `${Math.round(currentModelQuota.percent)}%`, percent: currentModelQuota.percent, isPro: true, stale };
    }
    return {
      label: c.remaining_percent != null ? `${Math.round(c.remaining_percent)}%` : (c.tier || "PRO"),
      percent: c.remaining_percent != null ? c.remaining_percent : undefined,
      isPro: (c.tier || "PRO").toUpperCase().includes("PRO"),
      stale,
    };
  }
  if (mode === "codex") {
    const cx = quotasData.tools?.codex;
    if (!cx || !cx.available) return { label: "未配置", unavailable: true, stale };
    if (mode === activeMode && currentModelQuota?.perModel && currentModelQuota.percent != null) {
      return { label: `${Math.round(currentModelQuota.percent)}%`, percent: currentModelQuota.percent, isPro: true, stale };
    }
    return {
      label: cx.remaining_percent != null
        ? `${Math.round(cx.remaining_percent)}%`
        : (cx.tier || (cx.plan_name ? cx.plan_name.replace("ChatGPT ", "") : "PLUS")),
      percent: cx.remaining_percent != null ? cx.remaining_percent : undefined,
      isPro: (cx.tier || "PRO").toUpperCase().includes("PRO") || (cx.tier || "").toUpperCase().includes("PLUS"),
      stale,
    };
  }
  if (mode === "workbuddy") {
    const wb = quotasData.tools?.workbuddy;
    if (!wb || !wb.available) return { label: "未运行", unavailable: true, stale };
    return {
      label: wb.tier || "CN",
      percent: wb.remaining_percent != null ? wb.remaining_percent : undefined,
      isPro: true,
      stale,
    };
  }
  return null;
}
