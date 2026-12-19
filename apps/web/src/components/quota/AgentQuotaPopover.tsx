"use client";

import { useEffect, useRef, useState, useTransition, useMemo } from "react";
import { api, type AgentQuotasResponse } from "@/lib/api-client";
import { Glass } from "@/components/aurora/primitives";
import { Icon } from "@/components/aurora/Icon";
import { BrandMark } from "@/components/aurora/BrandMark";
import { showInAppToast } from "@/lib/native-notify";
import { modelQuotaOf } from "@/lib/ask/model-limits";
import { QUOTAS_CACHE_KEY, getLocalCachedQuotas } from "@/lib/ask/cache";
import { isConcreteDevice } from "@/lib/ask/devices";
import { isQuotaOffline, quotaDeviceBadge } from "@/lib/ask/quota-status";
import { subscribeDeviceWakeups } from "@/lib/ask/device-polling";
import { onLiveEvent } from "@/lib/live-events";
import { fmt, useI18n } from "@/lib/i18n";
import type { Translations } from "@/lib/i18n/zh-CN";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

export type QuotaToolKey = "antigravity" | "claude_code" | "codex" | "workbuddy";

export const DEFAULT_QUOTA_TOOLS_ORDER: QuotaToolKey[] = [
  "antigravity",
  "claude_code",
  "codex",
  "workbuddy",
];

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
  recentTools?: (string | null | undefined)[]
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

export interface AgentQuotaPopoverProps {
  deviceId?: string;
  isOpen: boolean;
  onClose: () => void;
  initialData?: AgentQuotasResponse | null;
  onDataChange?: (data: AgentQuotasResponse) => void;
  activeTool?: string;
  recentTools?: string[];
  /** Model the open conversation runs on: Antigravity's bar shows that model's own quota. */
  activeModelId?: string;
}

/** One of the quota groups the daemon reads from Google's agy CLI (details.quota_groups). */
interface AgyQuotaGroup {
  name: string;
  buckets: Array<{ label: string; remaining_percent: number; reset_time?: string }>;
}

function formatRelativeReset(isoStr: string | null | undefined, qt: Translations["quota"]): string {
  if (!isoStr) return "";
  try {
    const d = new Date(isoStr);
    const diffMs = d.getTime() - Date.now();
    if (diffMs <= 0) return qt.resetSoon;
    const mins = Math.floor(diffMs / 60000);
    if (mins < 60) return fmt(qt.resetMins, { m: mins });
    const hours = Math.floor(mins / 60);
    const remMins = mins % 60;
    if (hours < 24) return fmt(qt.resetHoursMins, { h: hours, m: remMins });
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return fmt(qt.resetDaysHours, { d: days, h: remHours });
  } catch {
    return "";
  }
}

function getQuotaColor(percent?: number | null): { text: string; gradient: string } {
  if (percent == null) {
    return {
      text: "var(--aurora-fg2)",
      gradient: "#64748B",
    };
  }
  if (percent <= 15) {
    return {
      text: "var(--aurora-danger, #DC2626)",
      gradient: "#DC2626",
    };
  }
  if (percent <= 35) {
    return {
      text: "var(--aurora-warn, #D97706)",
      gradient: "#D97706",
    };
  }
  return {
    text: "var(--aurora-accent, #7C3AED)",
    gradient: "var(--aurora-accent, #7C3AED)",
  };
}

export function AgentQuotaPopover({
  deviceId,
  isOpen,
  onClose,
  initialData,
  onDataChange,
  activeTool,
  recentTools,
  activeModelId,
}: AgentQuotaPopoverProps) {
  const { t, locale } = useI18n();
  const qt = t.quota;
  const [data, setData] = useState<AgentQuotasResponse | null>(() => initialData || getLocalCachedQuotas(deviceId));
  const [settledKey, setSettledKey] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [expandedMap, setExpandedMap] = useState<Record<QuotaToolKey, boolean>>({
    antigravity: true,
    claude_code: true,
    codex: false,
    workbuddy: false,
  });
  const [, startTransition] = useTransition();
  const onDataChangeRef = useRef(onDataChange);
  useEffect(() => {
    onDataChangeRef.current = onDataChange;
  }, [onDataChange]);

  const normalizedActive = normalizeToolKey(activeTool);
  const toolsOrder = useMemo(
    () => resolveQuotaToolsOrder(activeTool, recentTools),
    [activeTool, recentTools]
  );

  // Auto-expand current active tool when popover opens or active tool changes
  const expandKey = isOpen && normalizedActive ? normalizedActive : "";
  const [prevExpandKey, setPrevExpandKey] = useState(expandKey);
  if (expandKey !== prevExpandKey) {
    setPrevExpandKey(expandKey);
    if (isOpen && normalizedActive) {
      setExpandedMap((prev) => (prev[normalizedActive] ? prev : { ...prev, [normalizedActive]: true }));
    }
  }

  // Sync initialData if provided from parent, or reset to the selected device's own cache on device switch
  const [prevDataSource, setPrevDataSource] = useState<{
    initialData: AgentQuotasResponse | null | undefined;
    deviceId: string | undefined;
  }>({ initialData, deviceId });
  if (prevDataSource.initialData !== initialData || prevDataSource.deviceId !== deviceId) {
    setPrevDataSource({ initialData, deviceId });
    setData(initialData || getLocalCachedQuotas(deviceId));
  }

  // Support closing dialog via ESC key
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose]);

  const allExpanded = Object.values(expandedMap).every(Boolean);
  const toggleAll = () => {
    const next = !allExpanded;
    setExpandedMap({
      antigravity: next,
      claude_code: next,
      codex: next,
      workbuddy: next,
    });
  };

  const openFetchKey = isOpen ? (deviceId ?? "") : "";
  const loading = isOpen && !data && settledKey !== openFetchKey;

  const loadQuotas = async (forceRefresh = false) => {
    try {
      if (forceRefresh) {
        setRefreshing(true);
        showInAppToast(qt.toastProbingTitle, qt.toastProbingBody);
      }

      const res = forceRefresh
        ? await api.refreshAgentQuotas(deviceId)
        : await api.getAgentQuotas(deviceId, { skipCache: true });

      startTransition(() => {
        setData(res);
        onDataChangeRef.current?.(res);
        try {
          const key = isConcreteDevice(deviceId) ? `${QUOTAS_CACHE_KEY}_${deviceId}` : QUOTAS_CACHE_KEY;
          localStorage.setItem(key, JSON.stringify(res));
        } catch (err) { logWebDiagIfUnexpected("AgentQuotaPopover:loadQuotas", err); }
      });
      if (forceRefresh) {
        if (res.device_online === false) {
          showInAppToast(qt.toastOfflineTitle, qt.toastOfflineBody);
        } else if (res.refreshed === false) {
          showInAppToast(qt.toastTimeoutTitle, qt.toastTimeoutBody);
        } else {
          showInAppToast(qt.toastReadyTitle, qt.toastReadyBody);
        }
      }
    } catch (e) {
      console.error("Failed to load agent quotas:", e);
    } finally {
      setSettledKey(openFetchKey);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    let alive = true;
    const fetchLatest = () => {
      api
        .getAgentQuotas(deviceId, { skipCache: true })
        .then((res) => {
          if (!alive) return;
          startTransition(() => {
            setData(res);
            onDataChangeRef.current?.(res);
            try {
              const key = isConcreteDevice(deviceId) ? `${QUOTAS_CACHE_KEY}_${deviceId}` : QUOTAS_CACHE_KEY;
              localStorage.setItem(key, JSON.stringify(res));
            } catch (err) { logWebDiagIfUnexpected("AgentQuotaPopover:fetchLatest", err); }
          });
        })
        .catch((e) => {
          console.error("Failed to load agent quotas:", e);
        })
        .finally(() => {
          if (alive) setSettledKey(openFetchKey);
        });
    };
    fetchLatest();
    const offDevice = subscribeDeviceWakeups(fetchLatest);
    const offQuotas = onLiveEvent("device_quotas", fetchLatest);
    return () => {
      alive = false;
      offDevice();
      offQuotas();
    };
  }, [isOpen, deviceId, openFetchKey]);

  if (!isOpen) return null;

  const tools = data?.tools || {};
  const deviceOffline = isQuotaOffline(data);
  const deviceBadge = quotaDeviceBadge(data);
  const isStaleLive = Boolean(data?.stale && !deviceOffline && !data?.is_fallback);
  const agy = tools.antigravity;
  const agyModelQuota = normalizeToolKey(activeTool) === "antigravity" ? modelQuotaOf(data, "antigravity", activeModelId || "") : undefined;
  const claude = tools.claude_code;
  const codex = tools.codex;
  const workbuddy = tools.workbuddy;

  const getCardStyle = (toolKey: QuotaToolKey) => {
    const isCurrentActive = toolKey === normalizedActive;
    return {
      padding: "14px 16px",
      borderRadius: 14,
      border: isCurrentActive
        ? "1.5px solid var(--aurora-accent)"
        : "1px solid var(--aurora-border)",
      background: "var(--aurora-surface-solid)",
      boxShadow: isCurrentActive
        ? "0 0 0 1px color-mix(in srgb, var(--aurora-accent) 22%, transparent), 0 4px 16px -2px color-mix(in srgb, var(--aurora-accent) 16%, transparent)"
        : undefined,
      display: "flex",
      flexDirection: "column" as const,
      gap: 12,
      transition: "border-color 0.2s ease, box-shadow 0.2s ease",
    };
  };

  const renderActiveBadge = (toolKey: QuotaToolKey) => {
    if (toolKey !== normalizedActive) return null;
    return (
      <span
        className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
        style={{
          background: "var(--aurora-accent-soft)",
          color: "var(--aurora-accent)",
          border: "1px solid var(--aurora-accent-border)",
        }}
      >
        <span className="w-1.5 h-1.5 rounded-full bg-[var(--aurora-accent)] animate-pulse shrink-0" />
        {qt.activeInChat}
      </span>
    );
  };

  const renderAntigravityCard = () => (
    <div key="antigravity" style={getCardStyle("antigravity")}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: 1, overflow: "hidden" }}>
          <div
            style={{
              width: 30,
              height: 30,
              borderRadius: 8,
              background: "rgba(59, 130, 246, 0.12)",
              color: "#3B82F6",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontWeight: 700,
              fontSize: 14,
              flexShrink: 0,
            }}
          >
            A
          </div>
          <div style={{ minWidth: 0, flex: 1, overflow: "hidden" }}>
            <div style={{ fontSize: 14, fontWeight: 600, color: "var(--aurora-fg1)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              Google Antigravity
            </div>
            <div style={{ fontSize: 11.5, color: "var(--aurora-fg3)", marginTop: 1, display: "flex", alignItems: "center", gap: 4, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{agy?.account_email || agy?.account_name || (agy?.available ? qt.localServiceLinked : qt.localServiceMissing)}</span>
              {agy?.probe_source && (
                <span style={{ fontSize: 10, color: "var(--aurora-fg4)", flexShrink: 0 }}>· {agy.probe_source}</span>
              )}
            </div>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          {renderActiveBadge("antigravity")}
          {agy?.available ? (
            deviceOffline ? (
              <span className="quota-badge-amber px-2.5 py-0.5 rounded-full text-[11px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0">
                <span className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0" />
                <span>{agy?.plan_name || "Google AI Pro"}</span>
                <span className="text-[10px] font-normal opacity-80 hidden sm:inline">{qt.offlineCache}</span>
              </span>
            ) : (
              <span className="quota-badge-blue px-2.5 py-0.5 rounded-full text-[11px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0">
                <span className={`w-1.5 h-1.5 rounded-full ${isStaleLive ? "bg-amber-500" : "bg-emerald-500"} shrink-0`} />
                <span>{agy?.plan_name || "Google AI Pro"}</span>
                <span className="text-[10px] font-normal opacity-75 hidden sm:inline">{isStaleLive ? qt.cached : qt.online}</span>
              </span>
            )
          ) : (
            <span className="quota-badge-neutral px-2.5 py-0.5 rounded-full text-[11px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 text-red-500">
              <span className="w-1.5 h-1.5 rounded-full bg-red-400 shrink-0" />
              {qt.notStarted}
            </span>
          )}
        </div>
      </div>

      {/* Error or Offline Alert */}
      {!agy?.available && (
        <div
          style={{
            fontSize: 12,
            color: "#EF4444",
            background: "rgba(239, 68, 68, 0.08)",
            padding: "8px 12px",
            borderRadius: 8,
            border: "1px solid rgba(239, 68, 68, 0.2)",
          }}
        >
          {agy?.error || qt.agyFallbackError}
        </div>
      )}

      {/* Quota Progress Bar */}
      {agy?.available && (agyModelQuota?.perModel ? agyModelQuota.percent : agy?.remaining_percent) != null && (() => {
        // The open conversation's model when it has its own figure; else the default model's (the tool's figure).
        const own = agyModelQuota?.perModel ? agyModelQuota : undefined;
        const pct = (own ? own.percent : agy.remaining_percent) as number;
        const resetTime = own ? own.resetTime : agy.reset_time;
        const quotaColor = getQuotaColor(pct);
        const primaryModel = agy?.models?.find((m) => m.model_id && m.model_id === agy.default_model) || agy?.models?.find((m) => m.remaining_percent === agy.remaining_percent) || agy?.models?.[0];
        return (
          <div>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 12, marginBottom: 6 }}>
              <span style={{ color: "var(--aurora-fg3)" }}>
                {own
                  ? fmt(qt.currentModelQuota, { label: own.label })
                  : fmt(qt.defaultModelQuota, { label: primaryModel?.label || "Antigravity" })}
              </span>
              <span style={{ fontWeight: 600, color: quotaColor.text }}>
                {fmt(qt.remainingSuffix, { pct: Math.round(pct) })}
              </span>
            </div>
            <div
              style={{
                height: 7,
                borderRadius: 999,
                background: "var(--aurora-chip)",
                border: "1px solid var(--aurora-border)",
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  height: "100%",
                  width: `${Math.min(100, Math.max(0, pct))}%`,
                  borderRadius: 999,
                  background: quotaColor.gradient,
                  transition: "width 0.4s ease",
                }}
              />
            </div>
            {resetTime && (
              <div style={{ fontSize: 11, color: "var(--aurora-fg4)", marginTop: 5, textAlign: "right" }}>
                {formatRelativeReset(resetTime, qt)}
              </div>
            )}
          </div>
        );
      })()}

      {/* Quota groups (Google's agy CLI): each group's weekly and 5-hour limits, the models in it share them */}
      {agy?.available && Array.isArray(agy?.details?.quota_groups) && agy.details.quota_groups.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {(agy.details.quota_groups as AgyQuotaGroup[]).map((group) => (
            <div
              key={group.name}
              style={{
                padding: "10px 12px",
                borderRadius: 10,
                background: "var(--aurora-chip)",
                border: "1px solid var(--aurora-border)",
              }}
            >
              <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--aurora-fg2)", marginBottom: 6 }}>{group.name}</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {group.buckets.map((bucket) => {
                  const used = Math.max(0, Math.min(100, Math.round(100 - bucket.remaining_percent)));
                  return (
                    <div key={bucket.label} style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0 }}>
                      <span style={{ fontSize: 11, color: "var(--aurora-fg3)" }}>{bucket.label}</span>
                      <div style={{ display: "flex", alignItems: "baseline", gap: 6 }}>
                        <span style={{ fontSize: 13, fontWeight: 700, color: used > 85 ? "#EF4444" : "var(--aurora-fg1)" }}>{fmt(qt.usedPercent, { used })}</span>
                        <span style={{ fontSize: 11, color: "var(--aurora-fg3)" }}>{fmt(qt.leftPercent, { left: 100 - used })}</span>
                      </div>
                      {bucket.reset_time && (
                        <span style={{ fontSize: 10.5, color: "var(--aurora-fg3)", marginTop: 2 }}>{formatRelativeReset(bucket.reset_time, qt)}</span>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Antigravity Credits details (the app reports them; Google's CLI doesn't) */}
      {agy?.available && agy?.details && [agy.details.available_prompt_credits, agy.details.monthly_prompt_credits, agy.details.available_flow_credits, agy.details.monthly_flow_credits].some((v) => v != null) && (
        <div
          className="grid grid-cols-1 sm:grid-cols-2 gap-2"
          style={{
            padding: "8px 10px",
            borderRadius: 8,
            background: "var(--aurora-chip)",
            border: "1px solid var(--aurora-border)",
          }}
        >
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <span style={{ fontSize: 11, color: "var(--aurora-fg3)" }}>Prompt Credits</span>
            <span style={{ fontSize: 12, fontWeight: 600, color: "var(--aurora-fg1)" }}>
              {agy.details.available_prompt_credits ?? "-"} / {agy.details.monthly_prompt_credits ?? "-"}
            </span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <span style={{ fontSize: 11, color: "var(--aurora-fg3)" }}>Flow Credits</span>
            <span style={{ fontSize: 12, fontWeight: 600, color: "var(--aurora-fg1)" }}>
              {agy.details.available_flow_credits ?? "-"} / {agy.details.monthly_flow_credits ?? "-"}
            </span>
          </div>
        </div>
      )}

      {/* Models Details Accordion */}
      {agy?.available && agy?.models && agy.models.length > 0 && (
        <div>
          <button
            type="button"
            onClick={() => setExpandedMap((prev) => ({ ...prev, antigravity: !prev.antigravity }))}
            style={{
              background: "transparent",
              border: "none",
              padding: 0,
              cursor: "pointer",
              fontSize: 11.5,
              color: "var(--aurora-accent)",
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
            }}
          >
            <span>{expandedMap.antigravity ? qt.collapseAllModels : fmt(qt.viewAllModels, { count: agy.models.length })}</span>
            <Icon name={expandedMap.antigravity ? "chevron_up" : "chevron_down"} size={12} />
          </button>

          {expandedMap.antigravity && (
            <div
              style={{
                marginTop: 8,
                display: "flex",
                flexDirection: "column",
                gap: 6,
                padding: "8px 10px",
                borderRadius: 8,
                background: "var(--aurora-chip)",
                border: "1px solid var(--aurora-border)",
                maxHeight: "180px",
                overflowY: "auto",
              }}
            >
              {agy.models.map((m, idx) => {
                const current = Boolean(agyModelQuota?.perModel && m.model_id && m.model_id === agyModelQuota.modelId);
                return (
                  <div
                    key={idx}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      fontSize: 11.5,
                      padding: "3px 0",
                    }}
                  >
                    <span style={{ color: current ? "var(--aurora-accent)" : "var(--aurora-fg1)", fontWeight: current ? 700 : 500, textOverflow: "ellipsis", overflow: "hidden", whiteSpace: "nowrap", maxWidth: "260px" }}>
                      {m.label}{current ? qt.currentChatTag : ""}
                    </span>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      {m.remaining_percent != null ? (
                        <span className="quota-badge-blue px-2 py-0.5 rounded text-[11px] font-semibold">
                          {m.status_text || `${m.remaining_percent}%`}
                        </span>
                      ) : (
                        <span className="quota-badge-neutral px-2 py-0.5 rounded text-[10.5px] font-medium">
                          {m.status_text || qt.unlimited}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );

  const renderClaudeCodeCard = () => (
    <div key="claude_code" style={getCardStyle("claude_code")}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: 1, overflow: "hidden" }}>
          <div
            style={{
              width: 30,
              height: 30,
              borderRadius: 8,
              background: "rgba(217, 119, 6, 0.12)",
              color: "#D97706",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontWeight: 700,
              fontSize: 14,
              flexShrink: 0,
            }}
          >
            C
          </div>
          <div style={{ minWidth: 0, flex: 1, overflow: "hidden" }}>
            <div style={{ fontSize: 14, fontWeight: 600, color: "var(--aurora-fg1)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              Claude Code
            </div>
            <div style={{ fontSize: 11.5, color: "var(--aurora-fg3)", marginTop: 1, display: "flex", alignItems: "center", gap: 4, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{claude?.account_email || claude?.account_name || (claude?.available ? qt.claudeAuthorized : qt.localCredsMissing)}</span>
              {claude?.probe_source && (
                <span style={{ fontSize: 10, color: "var(--aurora-fg4)", flexShrink: 0 }}>· {claude.probe_source}</span>
              )}
            </div>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          {renderActiveBadge("claude_code")}
          {claude?.available ? (
            deviceOffline ? (
              <span className="quota-badge-amber px-2.5 py-0.5 rounded-full text-[11px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0">
                <span className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0" />
                <span>{claude?.plan_name || "Claude Pro"}</span>
                <span className="text-[10px] font-normal opacity-80 hidden sm:inline">{qt.offlineCache}</span>
              </span>
            ) : (
              <span className="quota-badge-amber px-2.5 py-0.5 rounded-full text-[11px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0">
                <span className={`w-1.5 h-1.5 rounded-full ${isStaleLive ? "bg-amber-500" : "bg-emerald-500"} shrink-0`} />
                <span>{claude?.plan_name || "Claude Pro"}</span>
                <span className="text-[10px] font-normal opacity-75 hidden sm:inline">{isStaleLive ? qt.cached : qt.authorized}</span>
              </span>
            )
          ) : (
            <span className="quota-badge-neutral px-2.5 py-0.5 rounded-full text-[11px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 text-red-500">
              <span className="w-1.5 h-1.5 rounded-full bg-red-400 shrink-0" />
              {qt.notDetected}
            </span>
          )}
        </div>
      </div>

      {/* Error or Offline Alert */}
      {!claude?.available && (
        <div
          style={{
            fontSize: 12,
            color: "#EF4444",
            background: "rgba(239, 68, 68, 0.08)",
            padding: "8px 12px",
            borderRadius: 8,
            border: "1px solid rgba(239, 68, 68, 0.2)",
          }}
        >
          {claude?.error || qt.claudeFallbackError}
        </div>
      )}

      {/* Claude Code Sliding Window & Progress */}
      {claude?.available && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {claude.remaining_percent != null ? (() => {
            const quotaColor = getQuotaColor(claude.remaining_percent);
            const sevenDay = claude.details?.seven_day_utilization;
            const fiveHour = claude.details?.five_hour_utilization;
            const isCritical = claude.details?.severity === "critical" || (sevenDay != null && sevenDay >= 95);

            return (
              <>
                {/* Critical badge */}
                {isCritical && (
                  <div
                    style={{
                      fontSize: 11.5,
                      color: "#EF4444",
                      background: "rgba(239, 68, 68, 0.12)",
                      border: "1px solid rgba(239, 68, 68, 0.3)",
                      padding: "6px 10px",
                      borderRadius: 6,
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      fontWeight: 500,
                    }}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                      <circle cx="12" cy="12" r="10" />
                      <line x1="12" y1="8" x2="12" y2="12" />
                      <line x1="12" y1="16" x2="12.01" y2="16" />
                    </svg>
                    <span>{fmt(qt.claudeCritical, { fiveHour: fiveHour ?? 0, sevenDay: sevenDay ?? 0 })}</span>
                  </div>
                )}

                {/* Dual Sliding Windows */}
                <div
                  className="grid grid-cols-1 sm:grid-cols-2 gap-2"
                  style={{
                    padding: "10px 12px",
                    borderRadius: 10,
                    background: "var(--aurora-chip)",
                    border: "1px solid var(--aurora-border)",
                  }}
                >
                  <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                    <span style={{ fontSize: 11, color: "var(--aurora-fg3)" }}>{qt.sevenDayWindow}</span>
                    <div style={{ display: "flex", alignItems: "baseline", gap: 6 }}>
                      <span style={{ fontSize: 13, fontWeight: 700, color: sevenDay != null && sevenDay > 85 ? "#EF4444" : "var(--aurora-fg1)" }}>
                        {sevenDay != null ? fmt(qt.usedPercent, { used: sevenDay }) : "-"}
                      </span>
                      {sevenDay != null && (
                        <span style={{ fontSize: 11, color: "var(--aurora-fg3)" }}>
                          {fmt(qt.leftPercent, { left: Math.max(0, 100 - sevenDay) })}
                        </span>
                      )}
                    </div>
                    {claude.details?.seven_day_resets_at && (
                      <span style={{ fontSize: 10.5, color: "var(--aurora-fg3)", marginTop: 2 }}>
                        {formatRelativeReset(claude.details.seven_day_resets_at, qt)}
                      </span>
                    )}
                  </div>

                  <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                    <span style={{ fontSize: 11, color: "var(--aurora-fg3)" }}>{qt.fiveHourWindow}</span>
                    <div style={{ display: "flex", alignItems: "baseline", gap: 6 }}>
                      <span style={{ fontSize: 13, fontWeight: 700, color: fiveHour != null && fiveHour > 85 ? "#EF4444" : "var(--aurora-fg1)" }}>
                        {fiveHour != null ? fmt(qt.usedPercent, { used: fiveHour }) : "-"}
                      </span>
                      {fiveHour != null && (
                        <span style={{ fontSize: 11, color: "var(--aurora-fg3)" }}>
                          {fmt(qt.leftPercent, { left: Math.max(0, 100 - fiveHour) })}
                        </span>
                      )}
                    </div>
                    {claude.details?.five_hour_resets_at && (
                      <span style={{ fontSize: 10.5, color: "var(--aurora-fg3)", marginTop: 2 }}>
                        {formatRelativeReset(claude.details.five_hour_resets_at, qt)}
                      </span>
                    )}
                  </div>
                </div>

                {/* Remaining bar */}
                <div>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 12, marginBottom: 6 }}>
                    <span style={{ color: "var(--aurora-fg3)" }}>{qt.bottleneckQuota}</span>
                    <span style={{ fontWeight: 600, color: quotaColor.text }}>
                      {fmt(qt.remainingSuffix, { pct: claude.remaining_percent })}
                    </span>
                  </div>
                  <div
                    style={{
                      height: 7,
                      borderRadius: 999,
                      background: "var(--aurora-chip)",
                      border: "1px solid var(--aurora-border)",
                      overflow: "hidden",
                    }}
                  >
                    <div
                      style={{
                        height: "100%",
                        width: `${Math.min(100, Math.max(0, claude.remaining_percent))}%`,
                        borderRadius: 999,
                        background: quotaColor.gradient,
                        transition: "width 0.4s ease",
                      }}
                    />
                  </div>
                </div>
              </>
            );
          })() : (
            <div
              style={{
                padding: "10px 12px",
                borderRadius: 8,
                background: "var(--aurora-chip)",
                border: "1px solid var(--aurora-border)",
                display: "flex",
                flexDirection: "column",
                gap: 4,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 12 }}>
                <span style={{ color: "var(--aurora-fg3)" }}>{qt.rateLimitMode}</span>
                <span style={{ fontWeight: 600, color: "#D97706" }}>
                  {claude.quota_type === "token_payg" ? qt.paygMode : qt.slidingWindowMode}
                </span>
              </div>
              <div style={{ fontSize: 11.5, color: "var(--aurora-fg2)", lineHeight: 1.5 }}>
                {claude.quota_desc || qt.claudeQuotaDefaultDesc}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Models Details Accordion */}
      {claude?.available && claude?.models && claude.models.length > 0 && (
        <div>
          <button
            type="button"
            onClick={() => setExpandedMap((prev) => ({ ...prev, claude_code: !prev.claude_code }))}
            style={{
              background: "transparent",
              border: "none",
              padding: 0,
              cursor: "pointer",
              fontSize: 11.5,
              color: "var(--aurora-accent)",
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
            }}
          >
            <span>
              {expandedMap.claude_code
                ? qt.collapseModels
                : fmt(qt.viewClaudeModels, {
                    count: claude.models.length,
                    mode: claude.quota_type === "token_payg" ? qt.paygShort : qt.sharedSubShort,
                  })}
            </span>
            <Icon name={expandedMap.claude_code ? "chevron_up" : "chevron_down"} size={12} />
          </button>

          {expandedMap.claude_code && (
            <div
              style={{
                marginTop: 8,
                display: "flex",
                flexDirection: "column",
                gap: 6,
                padding: "8px 10px",
                borderRadius: 8,
                background: "var(--aurora-chip)",
                border: "1px solid var(--aurora-border)",
                maxHeight: "180px",
                overflowY: "auto",
              }}
            >
              <div style={{ fontSize: 10.5, color: "var(--aurora-fg3)", paddingBottom: 4, borderBottom: "1px dashed var(--aurora-border)" }}>
                {claude.quota_type === "token_payg"
                  ? (claude.details?.custom_gateway ? fmt(qt.claudeGatewayBilling, { gateway: String(claude.details.custom_gateway) }) : qt.claudeApiBilling)
                  : qt.claudeSharedBilling}
              </div>
              {claude.models.map((m, idx) => {
                return (
                  <div
                    key={idx}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      fontSize: 11.5,
                      padding: "3px 0",
                    }}
                  >
                    <span style={{ color: "var(--aurora-fg1)", fontWeight: 500 }}>{m.label}</span>
                    <span className="quota-badge-amber px-2 py-0.5 rounded text-[11px] font-semibold">
                      {m.status_text || (m.remaining_percent != null ? `${m.remaining_percent}%` : qt.available)}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );

  const renderCodexCard = () => (
    <div key="codex" style={getCardStyle("codex")}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: 1, overflow: "hidden" }}>
          <div
            style={{
              width: 30,
              height: 30,
              borderRadius: 8,
              background: "rgba(16, 185, 129, 0.12)",
              color: "#10B981",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontWeight: 700,
              fontSize: 14,
              flexShrink: 0,
            }}
          >
            O
          </div>
          <div style={{ minWidth: 0, flex: 1, overflow: "hidden" }}>
            <div style={{ fontSize: 14, fontWeight: 600, color: "var(--aurora-fg1)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              OpenAI Codex
            </div>
            <div style={{ fontSize: 11.5, color: "var(--aurora-fg3)", marginTop: 1, display: "flex", alignItems: "center", gap: 4, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{codex?.account_email ? `${codex.account_name ? codex.account_name + " · " : ""}${codex.account_email}` : (codex?.available ? qt.codexAgent : qt.localCredsMissing)}</span>
              {codex?.probe_source && (
                <span style={{ fontSize: 10, color: "var(--aurora-fg4)", flexShrink: 0 }}>· {codex.probe_source}</span>
              )}
            </div>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          {renderActiveBadge("codex")}
          {codex?.available ? (
            deviceOffline ? (
              <span className="quota-badge-amber px-2.5 py-0.5 rounded-full text-[11px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0">
                <span className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0" />
                <span>{codex?.plan_name || "ChatGPT Plus"}</span>
                <span className="text-[10px] font-normal opacity-80 hidden sm:inline">{qt.offlineCache}</span>
              </span>
            ) : (
              <span className="quota-badge-emerald px-2.5 py-0.5 rounded-full text-[11px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0">
                <span className={`w-1.5 h-1.5 rounded-full ${isStaleLive ? "bg-amber-500" : "bg-emerald-500"} shrink-0`} />
                <span>{codex?.plan_name || "ChatGPT Plus"}</span>
                <span className="text-[10px] font-normal opacity-75 hidden sm:inline">{isStaleLive ? qt.cached : qt.authorized}</span>
              </span>
            )
          ) : (
            <span className="quota-badge-neutral px-2.5 py-0.5 rounded-full text-[11px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 text-red-500">
              <span className="w-1.5 h-1.5 rounded-full bg-red-400 shrink-0" />
              {qt.notConfigured}
            </span>
          )}
        </div>
      </div>

      {/* Error or Offline Alert */}
      {!codex?.available && (
        <div
          style={{
            fontSize: 12,
            color: "#EF4444",
            background: "rgba(239, 68, 68, 0.08)",
            padding: "8px 12px",
            borderRadius: 8,
            border: "1px solid rgba(239, 68, 68, 0.2)",
          }}
        >
          {codex?.error || qt.codexFallbackError}
        </div>
      )}

      {/* Codex Free or Pro Rate Details */}
      {codex?.available && (
        <div
          style={{
            padding: "10px 12px",
            borderRadius: 8,
            background: "var(--aurora-chip)",
            border: "1px solid var(--aurora-border)",
            display: "flex",
            flexDirection: "column",
            gap: 6,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 12 }}>
            <span style={{ color: "var(--aurora-fg3)" }}>{qt.quotaMechanism}</span>
            <span className="quota-badge-emerald px-2 py-0.5 rounded text-[11px] font-semibold whitespace-nowrap shrink-0">
              {codex.quota_type === "token_payg"
                ? qt.codexPayg
                : (codex.tier === "FREE" ? qt.codexFreeQueue : qt.codexPlusWindow)}
            </span>
          </div>
          <div style={{ fontSize: 11.5, color: "var(--aurora-fg2)", lineHeight: 1.5 }}>
            {codex.quota_desc || qt.codexDefaultDesc}
          </div>
        </div>
      )}

      {/* Models Details Accordion */}
      {codex?.available && codex?.models && codex.models.length > 0 && (
        <div>
          <button
            type="button"
            onClick={() => setExpandedMap((prev) => ({ ...prev, codex: !prev.codex }))}
            style={{
              background: "transparent",
              border: "none",
              padding: 0,
              cursor: "pointer",
              fontSize: 11.5,
              color: "var(--aurora-accent)",
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
            }}
          >
            <span>{expandedMap.codex ? qt.collapseModels : fmt(qt.viewAvailableModels, { count: codex.models.length })}</span>
            <Icon name={expandedMap.codex ? "chevron_up" : "chevron_down"} size={12} />
          </button>

          {expandedMap.codex && (
            <div
              style={{
                marginTop: 8,
                display: "flex",
                flexDirection: "column",
                gap: 6,
                padding: "8px 10px",
                borderRadius: 8,
                background: "var(--aurora-chip)",
                border: "1px solid var(--aurora-border)",
                maxHeight: "180px",
                overflowY: "auto",
              }}
            >
              {codex.models.map((m, idx) => (
                <div
                  key={idx}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    fontSize: 11.5,
                    padding: "3px 0",
                  }}
                >
                  <span style={{ color: "var(--aurora-fg1)", fontWeight: 500 }}>{m.label}</span>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <span className="quota-badge-emerald px-2 py-0.5 rounded text-[11px] font-semibold">
                      {m.status_text || qt.plusProtected}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );

  const renderWorkbuddyCard = () => (
    <div key="workbuddy" style={getCardStyle("workbuddy")}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: 1, overflow: "hidden" }}>
          <div
            style={{
              width: 30,
              height: 30,
              borderRadius: 8,
              background: "rgba(14, 199, 168, 0.12)",
              color: "#0EC7A8",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <BrandMark id="workbuddy" size={18} colored />
          </div>
          <div style={{ minWidth: 0, flex: 1, overflow: "hidden" }}>
            <div style={{ fontSize: 14, fontWeight: 600, color: "var(--aurora-fg1)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              WorkBuddy
            </div>
            <div style={{ fontSize: 11.5, color: "var(--aurora-fg3)", marginTop: 1, display: "flex", alignItems: "center", gap: 4, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {workbuddy?.account_name
                  ? `${workbuddy.account_name}${workbuddy.account_email ? " · " + workbuddy.account_email : ""}`
                  : (workbuddy?.available ? qt.workbuddyDesc : qt.localCredsMissing)}
              </span>
              {workbuddy?.probe_source && (
                <span style={{ fontSize: 10, color: "var(--aurora-fg4)", flexShrink: 0 }}>· {workbuddy.probe_source}</span>
              )}
            </div>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          {renderActiveBadge("workbuddy")}
          {workbuddy?.available ? (
            deviceOffline ? (
              <span className="quota-badge-amber px-2.5 py-0.5 rounded-full text-[11px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0">
                <span className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0" />
                <span>{workbuddy?.plan_name || "WorkBuddy 个人版"}</span>
                <span className="text-[10px] font-normal opacity-80 hidden sm:inline">{qt.offlineCache}</span>
              </span>
            ) : (
              <span className="quota-badge-teal px-2.5 py-0.5 rounded-full text-[11px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0">
                <span className={`w-1.5 h-1.5 rounded-full ${isStaleLive ? "bg-amber-500" : "bg-teal-500"} shrink-0`} />
                <span>{workbuddy?.plan_name || "WorkBuddy 个人版"}</span>
                <span className="text-[10px] font-normal opacity-75 hidden sm:inline">{isStaleLive ? qt.cached : qt.connected}</span>
              </span>
            )
          ) : (
            <span className="quota-badge-neutral px-2.5 py-0.5 rounded-full text-[11px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 text-red-500">
              <span className="w-1.5 h-1.5 rounded-full bg-red-400 shrink-0" />
              {qt.notRunning}
            </span>
          )}
        </div>
      </div>

      {!workbuddy?.available && (
        <div
          style={{
            fontSize: 12,
            color: "#EF4444",
            background: "rgba(239, 68, 68, 0.08)",
            padding: "8px 12px",
            borderRadius: 8,
            border: "1px solid rgba(239, 68, 68, 0.2)",
          }}
        >
          {workbuddy?.error || qt.workbuddyFallbackError}
        </div>
      )}

      {workbuddy?.available && (
        <div
          style={{
            padding: "10px 12px",
            borderRadius: 8,
            background: "var(--aurora-chip)",
            border: "1px solid var(--aurora-border)",
            display: "flex",
            flexDirection: "column",
            gap: 6,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 12 }}>
            <span style={{ color: "var(--aurora-fg3)" }}>{qt.localGatewayAndQuota}</span>
            <span className="quota-badge-teal px-2 py-0.5 rounded text-[11px] font-semibold whitespace-nowrap shrink-0">
              {(workbuddy.details?.gateway_online || workbuddy.details?.gateway_alive) ? qt.acpGatewayOnline : qt.dynamicFreeCalls}
            </span>
          </div>
          <div style={{ fontSize: 11.5, color: "var(--aurora-fg2)", lineHeight: 1.5 }}>
            {workbuddy.quota_desc || qt.workbuddyDefaultDesc}
          </div>
        </div>
      )}

      {workbuddy?.available && workbuddy?.models && workbuddy.models.length > 0 && (
        <div>
          <button
            type="button"
            onClick={() => setExpandedMap((prev) => ({ ...prev, workbuddy: !prev.workbuddy }))}
            style={{
              background: "transparent",
              border: "none",
              padding: 0,
              cursor: "pointer",
              fontSize: 11.5,
              color: "var(--aurora-accent)",
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
            }}
          >
            <span>{expandedMap.workbuddy ? qt.collapseModels : fmt(qt.viewAvailableModels, { count: workbuddy.models.length })}</span>
            <Icon name={expandedMap.workbuddy ? "chevron_up" : "chevron_down"} size={12} />
          </button>

          {expandedMap.workbuddy && (
            <div
              style={{
                marginTop: 8,
                display: "flex",
                flexDirection: "column",
                gap: 6,
                padding: "8px 10px",
                borderRadius: 8,
                background: "var(--aurora-chip)",
                border: "1px solid var(--aurora-border)",
                maxHeight: "180px",
                overflowY: "auto",
              }}
            >
              {workbuddy.models.map((m, idx) => (
                <div
                  key={idx}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    fontSize: 11.5,
                    padding: "3px 0",
                  }}
                >
                  <span style={{ color: "var(--aurora-fg1)", fontWeight: 500 }}>{m.label}</span>
                  <span className="quota-badge-teal px-2 py-0.5 rounded text-[11px] font-semibold">
                    {m.status_text || qt.freeQuotaAvailable}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );

  const renderToolCard = (key: QuotaToolKey) => {
    switch (key) {
      case "antigravity":
        return renderAntigravityCard();
      case "claude_code":
        return renderClaudeCodeCard();
      case "codex":
        return renderCodexCard();
      case "workbuddy":
        return renderWorkbuddyCard();
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={qt.dialogAria}
      className="app-region-no-drag fixed inset-0 z-[9999] flex items-end sm:items-center justify-center p-0 sm:p-4"
      style={{ paddingBottom: "var(--memento-tabbar-inset, 0px)" }}
    >
      {/* Backdrop */}
      <div
        onClick={onClose}
        style={{
          position: "absolute",
          inset: 0,
          background: "rgba(0, 0, 0, 0.5)",
          backdropFilter: "blur(6px)",
          WebkitBackdropFilter: "blur(6px)",
        }}
      />

      {/* Modal Dialog */}
      <Glass
        padding="0"
        radius={20}
        className="memento-popover-solid rounded-t-2xl rounded-b-none sm:rounded-[20px]"
        style={{
          position: "relative",
          width: "100%",
          maxWidth: "540px",
          maxHeight: "min(88dvh, calc(100dvh - 16px - var(--memento-tabbar-inset, 0px)))",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          boxShadow: "0 24px 56px -12px rgba(15, 10, 40, 0.34), 0 4px 14px -4px rgba(15, 10, 40, 0.12)",
          border: "1px solid var(--aurora-border-strong)",
          background: "var(--aurora-surface-solid)",
          zIndex: 10,
        }}
      >
        <div className="sm:hidden flex justify-center pt-2.5 pb-0.5 shrink-0">
          <div className="h-1 w-9 rounded-full bg-[var(--aurora-border-strong)]" />
        </div>
        {/* Header */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "14px 18px",
            borderBottom: "1px solid var(--aurora-border)",
            background: "var(--aurora-surface-solid)",
            gap: 8,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: 1, paddingRight: 4 }}>
            <div
              style={{
                width: 32,
                height: 32,
                borderRadius: 9,
                background: "var(--aurora-accent-soft)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: "var(--aurora-accent)",
                flexShrink: 0,
              }}
            >
              <Icon name="activity" size={17} />
            </div>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div
                style={{
                  fontSize: 15,
                  fontWeight: 600,
                  color: "var(--aurora-fg1)",
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  minWidth: 0,
                }}
              >
                <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                  {qt.title}
                </span>
                {deviceBadge.kind === "offline" && (
                  <span className="quota-badge-amber px-2 py-0.5 rounded-full text-[10px] font-semibold whitespace-nowrap shrink-0">
                    {qt.deviceOffline}
                  </span>
                )}
                {deviceBadge.kind === "stale" && (
                  <span className="quota-badge-amber px-2 py-0.5 rounded-full text-[10px] font-semibold whitespace-nowrap shrink-0">
                    {qt.dataStale}
                  </span>
                )}
              </div>
              <div
                style={{
                  fontSize: 11.5,
                  color: "var(--aurora-fg4)",
                  marginTop: 2,
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                {data?.device_name ? fmt(qt.probeDevice, { name: data.device_name }) : qt.subtitle}
              </div>
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
            <button
              type="button"
              onClick={toggleAll}
              aria-label={allExpanded ? qt.collapseAll : qt.expandAll}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                padding: "6px 10px",
                borderRadius: 8,
                background: "var(--aurora-chip)",
                border: "1px solid var(--aurora-border)",
                color: "var(--aurora-fg2)",
                fontSize: 12,
                fontWeight: 500,
                cursor: "pointer",
                transition: "background-color 0.15s ease, border-color 0.15s ease",
                whiteSpace: "nowrap",
                flexShrink: 0,
                userSelect: "none",
              }}
            >
              <Icon name={allExpanded ? "chevron_up" : "chevron_down"} size={13} style={{ flexShrink: 0 }} />
              <span className="hidden min-[440px]:inline">{allExpanded ? qt.collapseAll : qt.expandAll}</span>
            </button>

            <button
              type="button"
              onClick={() => loadQuotas(true)}
              disabled={refreshing || loading}
              aria-label={qt.refreshAria}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                padding: "6px 12px",
                borderRadius: 8,
                background: "var(--aurora-chip)",
                border: "1px solid var(--aurora-border)",
                color: "var(--aurora-fg2)",
                fontSize: 12,
                fontWeight: 500,
                cursor: refreshing ? "not-allowed" : "pointer",
                transition: "background-color 0.15s ease, opacity 0.15s ease",
                whiteSpace: "nowrap",
                flexShrink: 0,
                userSelect: "none",
                opacity: refreshing ? 0.8 : 1,
              }}
            >
              <Icon
                name="refresh"
                size={13}
                style={{
                  animation: refreshing ? "spin 1s linear infinite" : "none",
                  color: refreshing ? "var(--aurora-accent)" : "inherit",
                  flexShrink: 0,
                }}
              />
              <span className="hidden min-[380px]:inline">{refreshing ? qt.probing : qt.refresh}</span>
            </button>

            <button
              type="button"
              onClick={onClose}
              aria-label={qt.close}
              className="flex h-9 w-9 items-center justify-center rounded-lg text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors cursor-pointer shrink-0"
              style={{ background: "transparent", border: "none" }}
            >
              <Icon name="close" size={16} />
            </button>
          </div>
        </div>

        {/* Content list or Skeleton */}
        {loading && !data ? (
          <div style={{ padding: "20px", display: "flex", flexDirection: "column", gap: 14 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--aurora-fg3)", fontSize: 12 }}>
              <Icon name="refresh" size={13} style={{ animation: "spin 1s linear infinite", color: "var(--aurora-accent)" }} />
              <span>{qt.loadingHint}</span>
            </div>
            {[1, 2, 3, 4].map((i) => (
              <div
                key={i}
                style={{
                  padding: "16px",
                  borderRadius: 14,
                  border: "1px solid var(--aurora-border)",
                  background: "var(--aurora-surface-solid)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 12,
                }}
                className="animate-pulse"
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <div style={{ width: 30, height: 30, borderRadius: 8, background: "var(--aurora-chip)" }} />
                    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                      <div style={{ width: 110, height: 13, borderRadius: 4, background: "var(--aurora-chip)" }} />
                      <div style={{ width: 80, height: 10, borderRadius: 4, background: "var(--aurora-chip)" }} />
                    </div>
                  </div>
                  <div style={{ width: 60, height: 18, borderRadius: 999, background: "var(--aurora-chip)" }} />
                </div>
                <div style={{ width: "100%", height: 7, borderRadius: 999, background: "var(--aurora-chip)" }} />
              </div>
            ))}
          </div>
        ) : (
          <div style={{ padding: "16px 20px", overflowY: "auto", display: "flex", flexDirection: "column", gap: 14 }}>
            {(deviceOffline || isStaleLive) && (
              <div
                data-testid="quota-stale-banner"
                style={{
                  padding: "9px 12px",
                  borderRadius: 10,
                  fontSize: 12,
                  lineHeight: 1.45,
                  color: "var(--aurora-warn, #D97706)",
                  background: "color-mix(in srgb, var(--aurora-warn, #D97706) 10%, transparent)",
                  border: "1px solid color-mix(in srgb, var(--aurora-warn, #D97706) 28%, transparent)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                <span>
                  {deviceBadge.detail}
                  {data?.updated_at ? fmt(qt.lastReport, { time: new Date(data.updated_at).toLocaleString(locale) }) : ""}
                </span>
              </div>
            )}
            {toolsOrder.map((key) => renderToolCard(key))}
          </div>
        )}

        {/* Footer info */}
        <div
          style={{
            padding: "10px 20px max(10px, env(safe-area-inset-bottom, 0px))",
            background: "var(--aurora-chip)",
            borderTop: "1px solid var(--aurora-border)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            fontSize: 11,
            color: "var(--aurora-fg3)",
          }}
        >
          <span>{qt.footerSource}</span>
          <span>{data?.updated_at ? fmt(qt.updatedAt, { time: new Date(data.updated_at).toLocaleTimeString(locale) }) : ""}</span>
        </div>
      </Glass>
    </div>
  );
}
