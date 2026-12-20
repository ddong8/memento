"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "@/lib/api-client";
import {
  ACTIVE_RUNS_BROADCAST_FRESH_MS,
  ACTIVE_RUNS_UPDATE_EVENT,
  getLastActiveRunsBroadcast,
} from "@/lib/ask/active-runs-sync";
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
  const [polledRunningIds, setPolledRunningIds] = useState<Set<string>>(() => {
    const snap = getLastActiveRunsBroadcast();
    if (snap && Date.now() - snap.at < ACTIVE_RUNS_BROADCAST_FRESH_MS) {
      return new Set(snap.conversationIds);
    }
    return new Set();
  });
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onRefreshRef = useRef(onRefreshConversations);
  const lastBroadcastAtRef = useRef<number>(getLastActiveRunsBroadcast()?.at ?? 0);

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

    const isVisible = () =>
      typeof document === "undefined" || document.visibilityState !== "hidden";
    const shown = () => window.location.pathname.startsWith("/ask");
    const hasFreshBroadcast = () =>
      lastBroadcastAtRef.current > 0 &&
      Date.now() - lastBroadcastAtRef.current < ACTIVE_RUNS_BROADCAST_FRESH_MS;
    const shouldPollDirectly = () =>
      isVisible() && (!isLiveConnected() || !hasFreshBroadcast());

    let mounted = true;
    const fetchActiveRuns = async () => {
      if (!isVisible()) return;
      try {
        const runs = await api.listAskRuns(0);
        if (!mounted || !Array.isArray(runs)) return;
        const activeIds = new Set<string>();
        runs.forEach((r) => {
          if (!r.done && !r.cancelled && !r.failed) {
            activeIds.add(r.conversation_id);
          }
        });
        lastBroadcastAtRef.current = Date.now();
        setPolledRunningIds(activeIds);
      } catch (err) {
        logWebDiagIfUnexpected("history-drawer:list-runs", err);
      }
    };

    // Hydrate from the latest ActiveRunsMonitor broadcast if already fresh; otherwise fetch directly once.
    const cachedBroadcast = getLastActiveRunsBroadcast();
    if (cachedBroadcast && cachedBroadcast.at > lastBroadcastAtRef.current) {
      lastBroadcastAtRef.current = cachedBroadcast.at;
      if (Date.now() - cachedBroadcast.at < ACTIVE_RUNS_BROADCAST_FRESH_MS) {
        const snapshotIds = cachedBroadcast.conversationIds;
        queueMicrotask(() => {
          if (mounted) setPolledRunningIds(new Set(snapshotIds));
        });
      }
    }
    if (shouldPollDirectly()) {
      void fetchActiveRuns();
    }

    const offLive = onLiveEvent("ask_run", (e) => {
      const run = e.data as { conversation_id?: string; done?: boolean };
      const convId = run.conversation_id;
      if (!convId) {
        if (shouldPollDirectly()) void fetchActiveRuns();
        return;
      }
      setPolledRunningIds((prev) => {
        if (prev.has(convId) === !run.done) return prev;
        const next = new Set(prev);
        if (run.done) next.delete(convId);
        else next.add(convId);
        return next;
      });
      triggerDebouncedRefresh();
    });

    let fastInterval: ReturnType<typeof setInterval> | null = null;
    let slowInterval: ReturnType<typeof setInterval> | null = null;
    let lastSlow = 0;

    const stopPolling = () => {
      if (fastInterval !== null) {
        clearInterval(fastInterval);
        fastInterval = null;
      }
      if (slowInterval !== null) {
        clearInterval(slowInterval);
        slowInterval = null;
      }
    };

    const startPolling = () => {
      if (!isVisible()) {
        stopPolling();
        return;
      }
      if (fastInterval === null) {
        fastInterval = setInterval(() => {
          if (!isVisible()) {
            stopPolling();
            return;
          }
          if (!isLiveConnected() && shown()) void fetchActiveRuns();
        }, 2500);
      }
      if (slowInterval === null) {
        slowInterval = setInterval(() => {
          if (!isVisible()) {
            stopPolling();
            return;
          }
          if (!shown()) return;
          if (isLiveConnected() && hasFreshBroadcast()) return;
          if (isLiveConnected() && Date.now() - lastSlow < ACTIVE_RUNS_BROADCAST_FRESH_MS) return;
          lastSlow = Date.now();
          void fetchActiveRuns();
        }, 30_000);
      }
    };

    startPolling();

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
        lastBroadcastAtRef.current = Date.now();
        setPolledRunningIds(new Set<string>(ids));
      }
    };
    const handleResumeSync = () => {
      if (!isVisible()) {
        stopPolling();
        return;
      }
      startPolling();
      if (shown() && shouldPollDirectly()) void fetchActiveRuns();
    };

    window.addEventListener("memento_ask_start", handleStart);
    window.addEventListener("memento_ask_done", handleDone);
    window.addEventListener(ACTIVE_RUNS_UPDATE_EVENT, handleUpdate);
    window.addEventListener("memento_wake_stream", handleResumeSync);
    window.addEventListener("memento_app_active", handleResumeSync);
    document.addEventListener("visibilitychange", handleResumeSync);

    return () => {
      mounted = false;
      stopPolling();
      offLive();
      window.removeEventListener("memento_ask_start", handleStart);
      window.removeEventListener("memento_ask_done", handleDone);
      window.removeEventListener(ACTIVE_RUNS_UPDATE_EVENT, handleUpdate);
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
