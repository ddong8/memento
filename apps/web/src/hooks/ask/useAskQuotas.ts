"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { api, type AgentQuotasResponse } from "@/lib/api-client";
import { getLocalCachedQuotas, QUOTAS_CACHE_KEY } from "@/lib/ask/cache";
import { subscribeDeviceWakeups } from "@/lib/ask/device-polling";
import { isConcreteDevice } from "@/lib/ask/devices";
import type { ExecutionMode, LooseToolCall, Turn } from "@/lib/ask/turns";
import { onLiveEvent } from "@/lib/live-events";
import { useVisibilityPoll } from "@/hooks/useVisibilityPoll";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

export interface UseAskQuotasParams {
  selectedDevice: string;
  executionMode: ExecutionMode;
  turns: Turn[];
  initialQuotas?: AgentQuotasResponse | null;
}

/**
 * Manages live agent quota state, localStorage device-scoped caching, SSE wakeups,
 * visibility-gated 60s background refresh, and active/recent tool derivation for /ask.
 */
export function useAskQuotas({
  selectedDevice,
  executionMode,
  turns,
  initialQuotas,
}: UseAskQuotasParams) {
  const [quotasData, setQuotasData] = useState<AgentQuotasResponse | null>(
    () => initialQuotas ?? getLocalCachedQuotas(selectedDevice),
  );
  const [prevDevice, setPrevDevice] = useState(selectedDevice);
  if (prevDevice !== selectedDevice) {
    setPrevDevice(selectedDevice);
    setQuotasData(getLocalCachedQuotas(selectedDevice));
  }
  const refreshQuotasNowRef = useRef<(() => void) | null>(null);

  const { conversationActiveTool, conversationRecentTools } = useMemo(() => {
    const active = executionMode;
    const recent: string[] = [];
    for (let i = turns.length - 1; i >= 0; i--) {
      const turn = turns[i];
      const calls: LooseToolCall[] = turn.toolCalls || turn.tool_calls || [];
      for (let j = calls.length - 1; j >= 0; j--) {
        const call = calls[j];
        if (!call) continue;
        const b = (
          (call.args?.binary as string | undefined) ||
          call.binary ||
          call.call?.binary ||
          ((call.result as { binary?: string } | undefined)?.binary) ||
          ""
        ).toLowerCase();
        const name = (call.name || call.call?.name || "").toLowerCase();
        if (b.includes("claude") || name === "claude") recent.push("claude_code");
        else if (b.includes("codex") || name === "codex") recent.push("codex");
        else if (b.includes("agy") || b.includes("antigravity") || name === "antigravity") recent.push("antigravity");
        else if (b.includes("workbuddy") || name === "workbuddy") recent.push("workbuddy");
      }
    }
    return {
      conversationActiveTool: active,
      conversationRecentTools: recent,
    };
  }, [executionMode, turns]);

  useEffect(() => {
    let cancelled = false;
    const fetchQuotas = async (force = false, skipCache = false) => {
      if (!force && typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (!force && typeof window !== "undefined" && !window.location.pathname.startsWith("/ask")) return;
      try {
        const res = await api.getAgentQuotas(selectedDevice, { skipCache });
        if (!cancelled && res) {
          setQuotasData(res);
          try {
            const k = isConcreteDevice(selectedDevice) ? `${QUOTAS_CACHE_KEY}_${selectedDevice}` : QUOTAS_CACHE_KEY;
            localStorage.setItem(k, JSON.stringify(res));
          } catch (err) { logWebDiagIfUnexpected("useAskQuotas:fetchQuotas", err); }
        }
      } catch (err) {
        logWebDiagIfUnexpected("useAskQuotas:fetchQuotas:L82", err);
      }
    };
    refreshQuotasNowRef.current = () => {
      void fetchQuotas(true, true);
    };
    void fetchQuotas(true, true);
    const offDevice = subscribeDeviceWakeups(() => void fetchQuotas(true, true));
    const offQuotas = onLiveEvent("device_quotas", () => void fetchQuotas(true, true));
    return () => {
      cancelled = true;
      refreshQuotasNowRef.current = null;
      offDevice();
      offQuotas();
    };
  }, [selectedDevice]);

  useVisibilityPoll(
    async () => {
      refreshQuotasNowRef.current?.();
    },
    {
      intervalMs: 60_000,
      routePrefix: "/ask",
      tickOnVisible: false,
    },
  );

  return {
    quotasData,
    setQuotasData,
    refreshQuotasNowRef,
    conversationActiveTool,
    conversationRecentTools,
  };
}
