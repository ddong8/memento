"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "@/lib/api-client";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";
import { isLiveConnected, onLiveEvent } from "@/lib/live-events";

interface UseHistoryLiveRunsParams {
  open: boolean;
  runningConversationIds?: Set<string>;
  onRefreshConversations?: () => void;
}

export function useHistoryLiveRuns({
  open,
  runningConversationIds,
  onRefreshConversations,
}: UseHistoryLiveRunsParams): Set<string> {
  const [polledRunningIds, setPolledRunningIds] = useState<Set<string>>(new Set());
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onRefreshRef = useRef(onRefreshConversations);

  useEffect(() => {
    onRefreshRef.current = onRefreshConversations;
  }, [onRefreshConversations]);

  useEffect(() => {
    if (!open) return;
    onRefreshRef.current?.();
  }, [open]);

  useEffect(() => {
    return () => {
      if (refreshTimerRef.current) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!open) return;

    const triggerDebouncedRefresh = () => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = setTimeout(() => {
        onRefreshRef.current?.();
      }, 400);
    };

    let mounted = true;
    const fetchActiveRuns = async () => {
      try {
        const runs = await api.listAskRuns(0);
        if (!mounted || !Array.isArray(runs)) return;
        const activeIds = new Set<string>();
        runs.forEach((r) => {
          if (!r.done && !r.cancelled && !r.failed) {
            activeIds.add(r.conversation_id);
          }
        });
        setPolledRunningIds(activeIds);
      } catch (err) {
        logWebDiagIfUnexpected("history-drawer:list-runs", err);
      }
    };

    void fetchActiveRuns();
    const offLive = onLiveEvent("ask_run", (e) => {
      const run = e.data as { conversation_id?: string; done?: boolean };
      const convId = run.conversation_id;
      if (!convId) return void fetchActiveRuns();
      setPolledRunningIds((prev) => {
        if (prev.has(convId) === !run.done) return prev;
        const next = new Set(prev);
        if (run.done) next.delete(convId);
        else next.add(convId);
        return next;
      });
      triggerDebouncedRefresh();
    });

    const shown = () => window.location.pathname.startsWith("/ask");
    const interval = setInterval(() => {
      if (!isLiveConnected() && shown()) void fetchActiveRuns();
    }, 2500);

    let lastSlow = 0;
    const slowInterval = setInterval(() => {
      if (!shown()) return;
      if (isLiveConnected() && Date.now() - lastSlow < 120_000) return;
      lastSlow = Date.now();
      void fetchActiveRuns();
    }, 30_000);

    const handleStart = (e: Event) => {
      const convId = (
        e as CustomEvent<{ id?: string; conversation_id?: string; conversation_ids?: unknown } | undefined>
      ).detail?.conversation_id;
      if (convId) {
        setPolledRunningIds((prev) => new Set([...prev, convId]));
        triggerDebouncedRefresh();
      }
    };
    const handleDone = (e: Event) => {
      const convId = (
        e as CustomEvent<{ id?: string; conversation_id?: string; conversation_ids?: unknown } | undefined>
      ).detail?.conversation_id;
      if (convId) {
        setPolledRunningIds((prev) => {
          const next = new Set(prev);
          next.delete(convId);
          return next;
        });
        triggerDebouncedRefresh();
      }
    };
    const handleUpdate = (e: Event) => {
      const ids = (
        e as CustomEvent<{ id?: string; conversation_id?: string; conversation_ids?: unknown } | undefined>
      ).detail?.conversation_ids;
      if (Array.isArray(ids)) {
        setPolledRunningIds(new Set<string>(ids));
      }
    };
    const handleResumeSync = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (shown()) void fetchActiveRuns();
    };

    window.addEventListener("memento_ask_start", handleStart);
    window.addEventListener("memento_ask_done", handleDone);
    window.addEventListener("memento_active_runs_update", handleUpdate);
    window.addEventListener("memento_wake_stream", handleResumeSync);
    window.addEventListener("memento_app_active", handleResumeSync);
    document.addEventListener("visibilitychange", handleResumeSync);

    return () => {
      mounted = false;
      clearInterval(interval);
      clearInterval(slowInterval);
      offLive();
      window.removeEventListener("memento_ask_start", handleStart);
      window.removeEventListener("memento_ask_done", handleDone);
      window.removeEventListener("memento_active_runs_update", handleUpdate);
      window.removeEventListener("memento_wake_stream", handleResumeSync);
      window.removeEventListener("memento_app_active", handleResumeSync);
      document.removeEventListener("visibilitychange", handleResumeSync);
    };
  }, [open]);

  return useMemo(() => {
    const combined = new Set(polledRunningIds);
    if (runningConversationIds) {
      for (const id of runningConversationIds) {
        combined.add(id);
      }
    }
    return combined;
  }, [polledRunningIds, runningConversationIds]);
}
