"use client";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { api, type AgentQuotasResponse } from "@/lib/api-client";
import { Glass } from "@/components/aurora/primitives";
import { showInAppToast } from "@/lib/native-notify";
import { modelQuotaOf } from "@/lib/ask/model-limits";
import { QUOTAS_CACHE_KEY, getLocalCachedQuotas } from "@/lib/ask/cache";
import { isConcreteDevice } from "@/lib/ask/devices";
import { isQuotaOffline, quotaDeviceBadge } from "@/lib/ask/quota-status";
import { subscribeDeviceWakeups } from "@/lib/ask/device-polling";
import { onLiveEvent } from "@/lib/live-events";
import { useI18n } from "@/lib/i18n";
import { useMobileOverlay } from "@/lib/mobile-overlay";
import { useDialogFocusTrap } from "@/lib/dialog-focus-trap";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";
import {
  DEFAULT_QUOTA_TOOLS_ORDER,
  normalizeToolKey,
  resolveQuotaToolsOrder,
  type QuotaToolKey,
} from "./quota-format";
import {
  QuotaDeviceStatusBanner,
  QuotaLoadingSkeleton,
  QuotaPopoverFooter,
  QuotaPopoverHeader,
} from "./QuotaDeviceSection";
import { AntigravityQuotaCard } from "./AntigravityQuotaCard";
import { ClaudeCodeQuotaCard } from "./ClaudeCodeQuotaCard";
import { CodexQuotaCard, WorkbuddyQuotaCard } from "./CodexWorkbuddyQuotaCards";
import { GeminiQuotaCard } from "./GeminiQuotaCard";

export { DEFAULT_QUOTA_TOOLS_ORDER, normalizeToolKey, resolveQuotaToolsOrder, type QuotaToolKey };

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
export interface AgyQuotaGroup {
  name: string;
  buckets: Array<{ label: string; remaining_percent: number; reset_time?: string }>;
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
  const isGeminiActive = activeTool?.toLowerCase() === "gemini";
  const [expandedMap, setExpandedMap] = useState<Record<QuotaToolKey, boolean>>({
    antigravity: true,
    claude_code: true,
    codex: false,
    workbuddy: false,
  });
  const [geminiExpanded, setGeminiExpanded] = useState<boolean>(() => activeTool?.toLowerCase() === "gemini");
  const [, startTransition] = useTransition();
  const dialogRef = useRef<HTMLDivElement>(null);
  useMobileOverlay(isOpen);
  useDialogFocusTrap(dialogRef, isOpen);
  const onDataChangeRef = useRef(onDataChange);
  useEffect(() => {
    onDataChangeRef.current = onDataChange;
  }, [onDataChange]);

  const normalizedActive = normalizeToolKey(activeTool);
  const toolsOrder = useMemo(() => resolveQuotaToolsOrder(activeTool, recentTools), [activeTool, recentTools]);

  // Auto-expand current active tool when popover opens or active tool changes
  const expandKey = isOpen ? (normalizedActive ?? (isGeminiActive ? "gemini" : "")) : "";
  const [prevExpandKey, setPrevExpandKey] = useState(expandKey);
  if (expandKey !== prevExpandKey) {
    setPrevExpandKey(expandKey);
    if (isOpen && normalizedActive) {
      setExpandedMap((prev) => (prev[normalizedActive] ? prev : { ...prev, [normalizedActive]: true }));
    } else if (isOpen && isGeminiActive) {
      setGeminiExpanded(true);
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

  const hasGemini = Boolean(data?.tools?.gemini);
  const allExpanded = Object.values(expandedMap).every(Boolean) && (!hasGemini || geminiExpanded);
  const toggleAll = () => {
    const next = !allExpanded;
    setExpandedMap({ antigravity: next, claude_code: next, codex: next, workbuddy: next });
    setGeminiExpanded(next);
  };

  const openFetchKey = isOpen ? (deviceId ?? "") : "";
  const loading = isOpen && !data && settledKey !== openFetchKey;

  const persistCache = (res: AgentQuotasResponse, tag: string) => {
    try {
      const key = isConcreteDevice(deviceId) ? `${QUOTAS_CACHE_KEY}_${deviceId}` : QUOTAS_CACHE_KEY;
      localStorage.setItem(key, JSON.stringify(res));
    } catch (err) {
      logWebDiagIfUnexpected(tag, err);
    }
  };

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
        persistCache(res, "AgentQuotaPopover:loadQuotas");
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
            } catch (err) {
              logWebDiagIfUnexpected("AgentQuotaPopover:fetchLatest", err);
            }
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
  const agyQuotaGroups = Array.isArray(agy?.details?.quota_groups)
    ? (agy.details.quota_groups as AgyQuotaGroup[])
    : [];
  const agyModelQuota =
    normalizeToolKey(activeTool) === "antigravity" ? modelQuotaOf(data, "antigravity", activeModelId || "") : undefined;

  const toggleTool = (key: QuotaToolKey) => setExpandedMap((prev) => ({ ...prev, [key]: !prev[key] }));

  const renderToolCard = (key: QuotaToolKey) => {
    switch (key) {
      case "antigravity":
        return (
          <AntigravityQuotaCard
            key="antigravity"
            agy={agy}
            agyModelQuota={agyModelQuota}
            quotaGroups={agyQuotaGroups}
            isActive={normalizedActive === "antigravity"}
            deviceOffline={deviceOffline}
            isStaleLive={isStaleLive}
            expanded={expandedMap.antigravity}
            onToggleExpand={() => toggleTool("antigravity")}
            qt={qt}
          />
        );
      case "claude_code":
        return (
          <ClaudeCodeQuotaCard
            key="claude_code"
            claude={tools.claude_code}
            isActive={normalizedActive === "claude_code"}
            deviceOffline={deviceOffline}
            isStaleLive={isStaleLive}
            expanded={expandedMap.claude_code}
            onToggleExpand={() => toggleTool("claude_code")}
            qt={qt}
          />
        );
      case "codex":
        return (
          <CodexQuotaCard
            key="codex"
            codex={tools.codex}
            isActive={normalizedActive === "codex"}
            deviceOffline={deviceOffline}
            isStaleLive={isStaleLive}
            expanded={expandedMap.codex}
            onToggleExpand={() => toggleTool("codex")}
            qt={qt}
          />
        );
      case "workbuddy":
        return (
          <WorkbuddyQuotaCard
            key="workbuddy"
            workbuddy={tools.workbuddy}
            isActive={normalizedActive === "workbuddy"}
            deviceOffline={deviceOffline}
            isStaleLive={isStaleLive}
            expanded={expandedMap.workbuddy}
            onToggleExpand={() => toggleTool("workbuddy")}
            qt={qt}
          />
        );
    }
  };

  const geminiCard = tools.gemini ? (
    <GeminiQuotaCard
      key="gemini"
      gemini={tools.gemini}
      isActive={isGeminiActive}
      deviceOffline={deviceOffline}
      isStaleLive={isStaleLive}
      expanded={geminiExpanded}
      onToggleExpand={() => setGeminiExpanded((prev) => !prev)}
      qt={qt}
    />
  ) : null;

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={qt.dialogAria}
      className="app-region-no-drag fixed inset-0 z-[9999] flex items-end sm:items-center justify-center p-0 sm:p-4"
      style={{ paddingBottom: "var(--memento-tabbar-inset, 0px)" }}
    >
      <div
        onClick={onClose}
        className="memento-backdrop-scrim memento-fade-in"
        style={{
          position: "absolute",
          inset: 0,
          background: "rgba(0, 0, 0, 0.5)",
        }}
      />

      <Glass
        padding="0"
        radius={20}
        className="memento-popover-solid memento-pop-in rounded-t-2xl rounded-b-none sm:rounded-[20px]"
        style={{
          position: "relative",
          width: "100%",
          maxWidth: "540px",
          maxHeight: "min(88dvh, calc(100dvh - 16px - var(--memento-tabbar-inset, 0px)))",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          border: "1px solid var(--aurora-border-strong)",
          zIndex: 10,
        }}
      >
        <div className="sm:hidden flex justify-center pt-2.5 pb-0.5 shrink-0">
          <div className="h-1 w-9 rounded-full bg-[var(--aurora-border-strong)]" />
        </div>

        <QuotaPopoverHeader
          deviceName={data?.device_name}
          deviceBadge={deviceBadge}
          allExpanded={allExpanded}
          refreshing={refreshing}
          loading={loading}
          qt={qt}
          onToggleAll={toggleAll}
          onRefresh={() => loadQuotas(true)}
          onClose={onClose}
        />

        {loading && !data ? (
          <QuotaLoadingSkeleton hint={qt.loadingHint} />
        ) : (
          <div style={{ padding: "16px 20px", overflowY: "auto", display: "flex", flexDirection: "column", gap: 14 }}>
            {(deviceOffline || isStaleLive) && (
              <QuotaDeviceStatusBanner
                detail={deviceBadge.detail}
                updatedAt={data?.updated_at}
                locale={locale}
                qt={qt}
              />
            )}
            {isGeminiActive && geminiCard}
            {toolsOrder.map((key) => renderToolCard(key))}
            {!isGeminiActive && geminiCard}
          </div>
        )}

        <QuotaPopoverFooter updatedAt={data?.updated_at} locale={locale} qt={qt} />
      </Glass>
    </div>
  );
}
