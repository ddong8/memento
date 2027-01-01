"use client";

import { useEffect, useRef, useState, useCallback } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { api, forgetRunStatus, type AskRunSummary } from "@/lib/api-client";
import { useSidebar } from "@/lib/sidebar-context";
import { Icon } from "@/components/aurora/Icon";
import { useAuth } from "@/lib/auth-context";
import { sendLocalNotification } from "@/lib/native-notify";
import { onLiveEvent, onLiveStatus, useLiveConnected } from "@/lib/live-events";
import { ACTIVE_CHAT_CHANGE_EVENT, readLastAskConversationId, setLastAskConversationId } from "@/lib/ask/last-conversation";
import { ACP_MODES } from "@/lib/ask/agent-modes";
import { broadcastActiveRunsUpdate } from "@/lib/ask/active-runs-sync";
import { postNativeLiveActivityBridge } from "@/lib/ask/live-activity";
import { fmt, useI18n } from "@/lib/i18n";
import zhAsk from "@/lib/i18n/zh-CN/ask";
import { useDialogFocusTrap } from "@/lib/dialog-focus-trap";
import { useMobileOverlay } from "@/lib/mobile-overlay";
import { APP_ACTIVE_EVENT, APP_BACKGROUND_EVENT } from "@/lib/mobile-lifecycle";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

const MAX_TRACKED_RUN_ENTRIES = 200;
export const ACTIVE_RUNS_MOBILE_COLD_START_DELAY_MS = 650;
export const ACTIVE_RUNS_MOBILE_IDLE_TIMEOUT_MS = 900;

/**
 * Returns true when the very first cold-start `listAskRuns()` fetch should yield briefly to
 * primary `/ask` conversation loading on mobile networks:
 * - Always on native mobile shells (`data-client="mobile"`).
 * - On mobile web viewports (`innerWidth < 768`) when landing on `/ask` (or `/`).
 */
export function shouldDeferInitialRunsFetch(pathname: string | null | undefined): boolean {
  if (typeof window === "undefined") return false;
  if (typeof document !== "undefined" && document.documentElement?.getAttribute("data-client") === "mobile") {
    return true;
  }
  if (window.innerWidth >= 768) return false;
  return !pathname || pathname === "/" || pathname === "/ask" || pathname.startsWith("/ask/");
}

function addBoundedSet<T>(set: Set<T>, value: T, max = MAX_TRACKED_RUN_ENTRIES): void {
  if (set.has(value)) set.delete(value);
  set.add(value);
  while (set.size > max) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, max = MAX_TRACKED_RUN_ENTRIES): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function addBoundedDismissed(prev: Set<string>, id: string): Set<string> {
  const next = new Set(prev);
  addBoundedSet(next, id);
  return next;
}

export default function ActiveRunsMonitor() {
  const { token } = useAuth();
  const { t } = useI18n();
  const ar = t.activeRuns?.runningChip ? t.activeRuns : zhAsk.activeRuns;
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [activeChatId, setActiveChatId] = useState<string | null>(() => {
    if (typeof window === "undefined") return null;
    return new URLSearchParams(window.location.search).get("id") || readLastAskConversationId();
  });

  // 精准同步当前正在观察的会话ID，监听 URL、路由与页面内动态切换事件
  useEffect(() => {
    const syncCurrentId = (newId?: string | null) => {
      if (typeof window === "undefined") return;
      const urlId = new URLSearchParams(window.location.search).get("id");
      const storedId = readLastAskConversationId();
      setActiveChatId(newId || urlId || storedId || null);
    };

    const handleActiveChat = (e: Event) => {
      syncCurrentId((e as CustomEvent<{ id?: string; conversation_id?: string; conversation_ids?: unknown } | undefined>).detail?.id);
    };
    const handlePopState = () => syncCurrentId();

    window.addEventListener("popstate", handlePopState);
    window.addEventListener(ACTIVE_CHAT_CHANGE_EVENT, handleActiveChat);
    return () => {
      window.removeEventListener("popstate", handlePopState);
      window.removeEventListener(ACTIVE_CHAT_CHANGE_EVENT, handleActiveChat);
    };
  }, [pathname, searchParams]);

  const currentConvId = pathname === "/ask" ? (searchParams.get("id") || activeChatId) : null;
  // Read by the polling and event handlers, so switching conversations does not rebuild them (each
  // rebuild fetched the run list again)
  const pathnameRef = useRef(pathname);
  const currentConvIdRef = useRef(currentConvId);
  useEffect(() => {
    pathnameRef.current = pathname;
    currentConvIdRef.current = currentConvId;
  }, [pathname, currentConvId]);
  // The user is looking at this conversation right now. A new chat being written is not looking at
  // any run: one ending elsewhere then still notifies.
  const isWatching = useCallback((convId: string) => {
    return (
      pathnameRef.current === "/ask" &&
      currentConvIdRef.current === convId &&
      typeof document !== "undefined" &&
      document.visibilityState === "visible" &&
      (typeof document.hasFocus !== "function" || document.hasFocus())
    );
  }, []);

  const [runs, setRuns] = useState<AskRunSummary[]>([]);
  const [now, setNow] = useState<number>(() => Date.now());
  const [collapsed, setCollapsed] = useState<boolean>(true);
  const [isMobile, setIsMobile] = useState<boolean>(false);
  const [isWide, setIsWide] = useState<boolean>(false);
  const { collapsed: sidebarCollapsed } = useSidebar();
  const [dismissedNotificationIds, setDismissedNotificationIds] = useState<Set<string>>(new Set());
  const [notifyingConvIds, setNotifyingConvIds] = useState<Set<string>>(new Set());
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const updateSize = () => {
      setIsMobile(window.innerWidth < 768);
      setIsWide(window.innerWidth >= 1024);
    };
    updateSize();
    window.addEventListener("resize", updateSize);
    return () => window.removeEventListener("resize", updateSize);
  }, []);

  // Keep track of previously active conversation IDs so we know when one transitions to done
  const activeIdsRef = useRef<Set<string>>(new Set());
  const notifiedConvIdsRef = useRef<Set<string>>(new Set());
  const seenFinishedWhileVisibleRef = useRef<Set<string>>(new Set());
  const completedNoticeTimerRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const locallyFinishedMapRef = useRef<Map<string, number>>(new Map());
  // Mirror active runs to iOS Dynamic Island from ANY page (even when user is outside /ask or task started on desktop)
  const syncedLiveActivitiesRef = useRef<Map<string, string>>(new Map());
  const pendingFetchTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const initialFetchDoneRef = useRef(false);
  const cancelInitialDeferRef = useRef<(() => void) | null>(null);

  const cancelInitialDefer = useCallback(() => {
    const cancel = cancelInitialDeferRef.current;
    if (cancel) {
      cancelInitialDeferRef.current = null;
      cancel();
    }
  }, []);

  // Clean up all completion notice timers and deferred fetch timers on unmount
  useEffect(() => {
    const noticeTimers = completedNoticeTimerRef.current;
    const fetchTimers = pendingFetchTimersRef.current;
    return () => {
      cancelInitialDefer();
      for (const timer of noticeTimers.values()) clearTimeout(timer);
      noticeTimers.clear();
      for (const timer of fetchTimers) clearTimeout(timer);
      fetchTimers.clear();
    };
  }, [cancelInitialDefer]);

  const scheduleFetchRuns = useCallback((fn: () => void, delayMs: number) => {
    const timer = setTimeout(() => {
      pendingFetchTimersRef.current.delete(timer);
      fn();
    }, delayMs);
    pendingFetchTimersRef.current.add(timer);
  }, []);

  const syncRunsToNativeLiveActivity = useCallback((runList: AskRunSummary[]) => {
    if (typeof window === "undefined" || !window.ReactNativeWebView?.postMessage) return;
    const synced = syncedLiveActivitiesRef.current;
    const seenActive = new Set<string>();

    for (const r of runList) {
      const cid = r.conversation_id;
      if (!cid) continue;
      const isTerminal = Boolean(r.done || r.cancelled || r.failed);
      if (!isTerminal) {
        seenActive.add(cid);
        const status = r.step_type && r.step_type !== "init" ? (r.step_type === "tool_call" ? "tool" : r.step_type) : "running";
        const step = r.current_step || "正在执行中...";
        const stepCount = Math.max(1, Math.trunc(r.step_count ?? 1));
        const sig = `${status}|${step}|${stepCount}|${r.tool_name ?? ""}|${r.execution_mode ?? ""}`;
        const prevSig = synced.get(cid);
        if (prevSig !== sig) {
          postNativeLiveActivityBridge({
            action: prevSig ? "update" : "start",
            conversationId: cid,
            title: r.title || r.question || "后台任务",
            executionMode: r.execution_mode,
            model: r.model,
            deviceName: r.device_name || "云端",
            status,
            currentStep: step,
            stepCount,
            toolName: r.tool_name ?? null,
            startedAtEpoch: r.started_at,
          });
          synced.set(cid, sig);
        }
      } else if (synced.has(cid)) {
        const endStatus = r.cancelled ? "cancelled" : r.failed ? "error" : "done";
        const endStep = r.cancelled ? "已停止" : r.failed ? "任务失败" : "任务完成";
        postNativeLiveActivityBridge({
          action: "end",
          conversationId: cid,
          title: r.title || r.question || "后台任务",
          executionMode: r.execution_mode,
          model: r.model,
          deviceName: r.device_name || "云端",
          status: endStatus,
          currentStep: endStep,
          stepCount: Math.max(1, Math.trunc(r.step_count ?? 1)),
          toolName: null,
          startedAtEpoch: r.started_at,
        });
        synced.delete(cid);
      }
    }

    // Also end any previously synced run that disappeared from the recent list altogether
    for (const cid of Array.from(synced.keys())) {
      if (!seenActive.has(cid)) {
        postNativeLiveActivityBridge({
          action: "end",
          conversationId: cid,
          status: "done",
          currentStep: "任务完成",
        });
        synced.delete(cid);
      }
    }
  }, []);

  useEffect(() => {
    syncRunsToNativeLiveActivity(runs);
  }, [runs, syncRunsToNativeLiveActivity]);

  const hasActiveRuns = runs.some((r) => !r.done);
  const hasVisibleNotifications = runs.some(
    (r) =>
      r.done &&
      notifyingConvIds.has(r.conversation_id) &&
      !dismissedNotificationIds.has(r.conversation_id),
  );

  // Local ticker every 1000ms for smooth elapsed seconds updates (pauses cleanly while hidden or in mobile background)
  useEffect(() => {
    if (!hasActiveRuns && !hasVisibleNotifications) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    let appBackgrounded = false;
    const isHidden = () =>
      appBackgrounded ||
      (typeof document !== "undefined" && (document.hidden || document.visibilityState === "hidden"));
    const stop = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    const start = () => {
      if (isHidden()) {
        stop();
        return;
      }
      if (timer !== null) return;
      timer = setInterval(() => {
        if (isHidden()) {
          stop();
          return;
        }
        setNow(Date.now());
      }, 1000);
    };
    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && (document.hidden || document.visibilityState === "hidden")) {
        stop();
      } else {
        appBackgrounded = false;
        setNow(Date.now());
        start();
      }
    };
    const onAppBackground = () => {
      appBackgrounded = true;
      stop();
    };
    const onAppActive = () => {
      appBackgrounded = false;
      if (typeof document === "undefined" || (!document.hidden && document.visibilityState !== "hidden")) {
        setNow(Date.now());
        start();
      }
    };
    start();
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.addEventListener(APP_BACKGROUND_EVENT, onAppBackground);
      window.addEventListener(APP_ACTIVE_EVENT, onAppActive);
    }
    return () => {
      stop();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener(APP_BACKGROUND_EVENT, onAppBackground);
        window.removeEventListener(APP_ACTIVE_EVENT, onAppActive);
      }
    };
  }, [hasActiveRuns, hasVisibleNotifications]);

  // Brief local guard so a run that just ended locally doesn't flash back to "running" during a poll race,
  // while never suppressing a genuinely newer run (started_at after finishedAtMs) or an explicit start push.
  const sanitizeRuns = useCallback((data: AskRunSummary[]) => {
    const nowTs = Date.now();
    return data.map((r) => {
      const finishedAtMs = locallyFinishedMapRef.current.get(r.conversation_id);
      if (!finishedAtMs) return r;
      const runStartMs = r.started_at ? r.started_at * 1000 : 0;
      if ((!r.done && runStartMs > finishedAtMs - 2000) || nowTs - finishedAtMs >= 8_000) {
        locallyFinishedMapRef.current.delete(r.conversation_id);
        return r;
      }
      return { ...r, done: true, finished_at: r.finished_at || finishedAtMs / 1000 };
    });
  }, []);

  // Poll server for active and recently finished runs
  const loadRuns = useCallback(async () => {
    try {
      // Ask for runs active or finished in the last 20 seconds
      const data = await api.listAskRuns(20);
      if (!Array.isArray(data)) return;

      const sanitizedData = sanitizeRuns(data);

      const currentActiveIds = new Set<string>();
      sanitizedData.forEach((r) => {
        if (!r.done) currentActiveIds.add(r.conversation_id);
      });

      // Check transitions: was active previously, now done
      sanitizedData.forEach((r) => {
        if (
          r.done &&
          activeIdsRef.current.has(r.conversation_id) &&
          !notifiedConvIdsRef.current.has(r.conversation_id)
        ) {
          addBoundedSet(notifiedConvIdsRef.current, r.conversation_id);
          const isActivelyWatching = isWatching(r.conversation_id);
          // 如果用户当前就在 /ask 页面、窗口处于前台且查看的就是该会话，直接静默消除通知
          if (isActivelyWatching) {
            addBoundedSet(seenFinishedWhileVisibleRef.current, r.conversation_id);
            setDismissedNotificationIds((prev) => addBoundedDismissed(prev, r.conversation_id));
          } else {
            const summaryText = (r.question || r.title || ar.notifyDefaultBody).trim().slice(0, 60);
            const bodyText = r.device_name ? `${r.device_name}：${summaryText}` : summaryText;
            void sendLocalNotification(
              r.failed ? ar.notifyFailed : ar.notifyCompleted,
              bodyText,
              `/ask?id=${r.conversation_id}&scroll=bottom`,
              { skipInAppToast: true, serverBacked: true }
            );
            if (!completedNoticeTimerRef.current.has(r.conversation_id)) {
              const cid = r.conversation_id;
              setNotifyingConvIds((prev) => addBoundedDismissed(prev, cid));
              const noticeTimer = setTimeout(() => {
                completedNoticeTimerRef.current.delete(cid);
                setNotifyingConvIds((prev) => {
                  if (!prev.has(cid)) return prev;
                  const next = new Set(prev);
                  next.delete(cid);
                  return next;
                });
                setDismissedNotificationIds((prev) => addBoundedDismissed(prev, cid));
              }, 6000);
              setBoundedMap(completedNoticeTimerRef.current, cid, noticeTimer);
            }
          }
        }
      });

      activeIdsRef.current = currentActiveIds;
      setNow(Date.now());
      setRuns(sanitizedData);
      broadcastActiveRunsUpdate(Array.from(currentActiveIds));
    } catch (err) {
      logWebDiagIfUnexpected("ActiveRunsMonitor:ActiveRunsMonitor", err);
    }
  }, [isWatching, sanitizeRuns, ar.notifyDefaultBody, ar.notifyFailed, ar.notifyCompleted]);

  // One request at a time: what asks for one meanwhile (a push, the poll, the page coming back) gets
  // one more after it, not one each
  const fetchingRef = useRef(false);
  const refetchRef = useRef(false);
  const fetchRuns = useCallback(async () => {
    if (!token) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    cancelInitialDefer();
    initialFetchDoneRef.current = true;
    if (fetchingRef.current) {
      refetchRef.current = true;
      return;
    }
    fetchingRef.current = true;
    try {
      do {
        refetchRef.current = false;
        await loadRuns();
      } while (refetchRef.current);
    } finally {
      fetchingRef.current = false;
    }
  }, [token, loadRuns, cancelInitialDefer]);

  // 监听任务结束与启动事件，实现零延迟即时响应，打破 1.5s~4s 纯轮询固有滞后
  useEffect(() => {
    const handleAskDone = (e: Event) => {
      const convId = (e as CustomEvent<{ id?: string; conversation_id?: string; conversation_ids?: unknown } | undefined>).detail?.conversation_id;
      forgetRunStatus(convId);
      if (convId) {
        setBoundedMap(locallyFinishedMapRef.current, convId, Date.now());
        activeIdsRef.current.delete(convId);
        broadcastActiveRunsUpdate(Array.from(activeIdsRef.current));
        const alreadyNotified = notifiedConvIdsRef.current.has(convId);
        addBoundedSet(notifiedConvIdsRef.current, convId);
        const isActivelyWatching = isWatching(convId);
        setNow(Date.now());
        setRuns((prev) => {
          const target = prev.find((r) => r.conversation_id === convId);
          if (target && !isActivelyWatching && !alreadyNotified) {
            const summaryText = (target.question || target.title || ar.notifyDefaultBody).trim().slice(0, 60);
            const bodyText = target.device_name ? `${target.device_name}：${summaryText}` : summaryText;
            void sendLocalNotification(
              target.failed ? ar.notifyFailed : ar.notifyCompleted,
              bodyText,
              `/ask?id=${convId}&scroll=bottom`,
              { skipInAppToast: true, serverBacked: true }
            );
          }
          return prev.map((r) =>
            r.conversation_id === convId ? { ...r, done: true, finished_at: Date.now() / 1000 } : r
          );
        });
        if (isActivelyWatching) {
          addBoundedSet(seenFinishedWhileVisibleRef.current, convId);
          setDismissedNotificationIds((prev) => addBoundedDismissed(prev, convId));
        }
      }
      scheduleFetchRuns(fetchRuns, 150);
    };

    const handleAskStart = (e: Event) => {
      const convId = (e as CustomEvent<{ id?: string; conversation_id?: string; conversation_ids?: unknown } | undefined>).detail?.conversation_id;
      forgetRunStatus(convId);
      if (convId) {
        locallyFinishedMapRef.current.delete(convId);
        addBoundedSet(activeIdsRef.current, convId);
        broadcastActiveRunsUpdate(Array.from(activeIdsRef.current));
        notifiedConvIdsRef.current.delete(convId);
        seenFinishedWhileVisibleRef.current.delete(convId);
        const existingTimer = completedNoticeTimerRef.current.get(convId);
        if (existingTimer) {
          clearTimeout(existingTimer);
          completedNoticeTimerRef.current.delete(convId);
        }
        setNotifyingConvIds((prev) => {
          if (!prev.has(convId)) return prev;
          const next = new Set(prev);
          next.delete(convId);
          return next;
        });
        setDismissedNotificationIds((prev) => {
          const next = new Set(prev);
          next.delete(convId);
          return next;
        });
        setNow(Date.now());
      }
      scheduleFetchRuns(fetchRuns, 150);
    };

    window.addEventListener("memento_ask_done", handleAskDone);
    window.addEventListener("memento_ask_start", handleAskStart);
    return () => {
      window.removeEventListener("memento_ask_done", handleAskDone);
      window.removeEventListener("memento_ask_start", handleAskStart);
    };
  }, [fetchRuns, isWatching, scheduleFetchRuns, ar.notifyDefaultBody, ar.notifyFailed, ar.notifyCompleted]);

  // A run starting or ending anywhere (another tab, device or the phone) is pushed: refresh at once
  const live = useLiveConnected();
  useEffect(() => {
    if (!token) return;
    let pending: ReturnType<typeof setTimeout> | null = null;
    const refresh = () => {
      if (pending) clearTimeout(pending);
      pending = setTimeout(() => void fetchRuns(), 150);
    };
    const offEvent = onLiveEvent("ask_run", (e) => {
      const d = e.data as { conversation_id?: string; done?: boolean } | undefined;
      if (d?.conversation_id && d.done === false) {
        locallyFinishedMapRef.current.delete(d.conversation_id);
      }
      if (cancelInitialDeferRef.current) {
        cancelInitialDefer();
        initialFetchDoneRef.current = true;
        if (pending) {
          clearTimeout(pending);
          pending = null;
        }
        void fetchRuns();
        return;
      }
      refresh();
    });
    // A run this tab hasn't listed yet keeps sending steps (or one it marked finished, whose server
    // side is still winding down): fetch for it once every 5 s, not on each step
    const unlistedFetchedAt = new Map<string, number>();
    // A running run moving on is pushed too: show its new step without fetching the list
    const offStep = onLiveEvent("ask_run_step", (e) => {
      const step = e.data as Partial<AskRunSummary> & { conversation_id?: string };
      const convId = step.conversation_id;
      if (!convId) return;
      if (cancelInitialDeferRef.current) {
        cancelInitialDefer();
        initialFetchDoneRef.current = true;
        if (pending) {
          clearTimeout(pending);
          pending = null;
        }
        void fetchRuns();
      }
      setRuns((prev) => {
        const i = prev.findIndex((r) => r.conversation_id === convId && !r.done);
        if (i < 0) {
          const ts = Date.now();
          if (ts - (unlistedFetchedAt.get(convId) || 0) > 5000) {
            setBoundedMap(unlistedFetchedAt, convId, ts);
            refresh();
          }
          return prev;
        }
        const next = prev.slice();
        next[i] = {
          ...prev[i],
          current_step: step.current_step ?? prev[i].current_step,
          step_type: step.step_type ?? prev[i].step_type,
          tool_name: step.tool_name ?? prev[i].tool_name,
          step_count: step.step_count ?? prev[i].step_count,
        };
        return next;
      });
    });
    const offStatus = onLiveStatus((up) => {
      // Do not prematurely cancel the mobile cold-start idle deferral on initial SSE handshake;
      // only catch up when reconnecting after the initial fetch has already happened.
      if (up && initialFetchDoneRef.current && !cancelInitialDeferRef.current) {
        refresh();
      }
    });
    return () => {
      offEvent();
      offStep();
      offStatus();
      if (pending) clearTimeout(pending);
    };
  }, [token, fetchRuns, cancelInitialDefer]);

  useEffect(() => {
    if (!token) {
      cancelInitialDefer();
      initialFetchDoneRef.current = false;
      return;
    }
    if (initialFetchDoneRef.current || !shouldDeferInitialRunsFetch(pathnameRef.current)) {
      initialFetchDoneRef.current = true;
      void fetchRuns();
      return;
    }
    cancelInitialDefer();
    let cancelled = false;
    let idleId: number | null = null;
    let delayTimer: ReturnType<typeof setTimeout> | null = null;
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    const runDeferred = () => {
      if (cancelled) return;
      cancelInitialDeferRef.current = null;
      initialFetchDoneRef.current = true;
      void fetchRuns();
    };
    if (typeof w.requestIdleCallback === "function") {
      idleId = w.requestIdleCallback(runDeferred, { timeout: ACTIVE_RUNS_MOBILE_IDLE_TIMEOUT_MS });
    } else {
      delayTimer = setTimeout(runDeferred, ACTIVE_RUNS_MOBILE_COLD_START_DELAY_MS);
    }
    cancelInitialDeferRef.current = () => {
      cancelled = true;
      if (idleId !== null && typeof w.cancelIdleCallback === "function") {
        w.cancelIdleCallback(idleId);
        idleId = null;
      }
      if (delayTimer !== null) {
        clearTimeout(delayTimer);
        delayTimer = null;
      }
    };
    return () => {
      cancelInitialDefer();
    };
  }, [token, fetchRuns, cancelInitialDefer]);

  useEffect(() => {
    if (!token) return;
    // Not fetching here: the push connection dropping or coming back (which changes the interval)
    // isn't news by itself, and its coming back fetches already (above)

    // Starts, steps and ends are pushed (above) and the elapsed time ticks locally, so with the push
    // connection up the poll is only a fallback: 45 s while a run is going, 2 minutes idle. Without
    // it, 2 s keeps a running run's step current and 30 s catches one starting.
    const intervalTime = hasActiveRuns ? (live ? 45_000 : 2000) : live ? 120_000 : 30000;
    let interval: ReturnType<typeof setInterval> | null = null;
    let appBackgrounded = false;

    const isHidden = () =>
      appBackgrounded ||
      (typeof document !== "undefined" && (document.hidden || document.visibilityState === "hidden"));

    const stop = () => {
      if (interval !== null) {
        clearInterval(interval);
        interval = null;
      }
    };

    const start = () => {
      if (isHidden()) {
        stop();
        return;
      }
      if (interval !== null) return;
      interval = setInterval(() => {
        if (isHidden()) {
          stop();
          return;
        }
        void fetchRuns();
      }, intervalTime);
    };

    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && (document.hidden || document.visibilityState === "hidden")) {
        stop();
      } else {
        appBackgrounded = false;
        start();
      }
    };

    const onAppBackground = () => {
      appBackgrounded = true;
      stop();
    };

    const onAppActive = () => {
      appBackgrounded = false;
      if (typeof document === "undefined" || (!document.hidden && document.visibilityState !== "hidden")) {
        start();
      }
    };

    start();
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.addEventListener(APP_BACKGROUND_EVENT, onAppBackground);
      window.addEventListener(APP_ACTIVE_EVENT, onAppActive);
    }
    return () => {
      stop();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener(APP_BACKGROUND_EVENT, onAppBackground);
        window.removeEventListener(APP_ACTIVE_EVENT, onAppActive);
      }
    };
  }, [token, fetchRuns, hasActiveRuns, live]);

  const lastHiddenAtRef = useRef<number>(0);
  const lastResumeSyncAtRef = useRef<number>(0);
  const resumeSyncingRef = useRef(false);
  const autoJumpedKeysRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!token || typeof document === "undefined") return;

    const syncAfterResume = async (fromVisibilityChange: boolean, force = false) => {
      if (document.visibilityState === "hidden") {
        lastHiddenAtRef.current = Date.now();
        return;
      }
      if (cancelInitialDeferRef.current) {
        cancelInitialDefer();
        initialFetchDoneRef.current = true;
      }
      // Coming back fires visibilitychange, focus and the app's own wake events, on a phone spread over
      // a second or more: one sync, unless it couldn't reach the server or caller forced a route-return sync
      if (resumeSyncingRef.current || (!force && Date.now() - lastResumeSyncAtRef.current < 3000)) return;
      lastResumeSyncAtRef.current = Date.now();
      const hiddenSince =
        lastHiddenAtRef.current > 0
          ? lastHiddenAtRef.current
          : fromVisibilityChange
            ? Date.now() - 180_000
            : 0;
      lastHiddenAtRef.current = 0;
      let recent: AskRunSummary[];
      resumeSyncingRef.current = true;
      try {
        recent = await api.listAskRuns(300, { force: true });
      } catch {
        // No network yet (or the server's trouble): the next wake event tries again, still knowing since when
        lastResumeSyncAtRef.current = 0;
        if (lastHiddenAtRef.current === 0) lastHiddenAtRef.current = hiddenSince;
        return;
      } finally {
        resumeSyncingRef.current = false;
      }
      try {
        if (!Array.isArray(recent)) return;
        const sanitizedRecent = sanitizeRuns(recent);
        const prevActiveIds = activeIdsRef.current;
        const nextActiveIds = new Set<string>();
        sanitizedRecent.forEach((r) => {
          if (!r.done) nextActiveIds.add(r.conversation_id);
        });
        activeIdsRef.current = nextActiveIds;
        setNow(Date.now());
        setRuns(sanitizedRecent);
        broadcastActiveRunsUpdate(Array.from(nextActiveIds));
        const finishedWhileHidden = sanitizedRecent.find((r) => {
          if (!r.done || r.cancelled || !r.conversation_id) return false;
          if (seenFinishedWhileVisibleRef.current.has(r.conversation_id)) return false;
          const finMs = (r.finished_at || 0) * 1000;
          const key = `${r.conversation_id}:${Math.round(r.finished_at || 0)}`;
          if (autoJumpedKeysRef.current.has(key)) return false;
          if (hiddenSince > 0 && finMs >= hiddenSince - 5000) return true;
          if (prevActiveIds.has(r.conversation_id)) return true;
          return false;
        });
        if (finishedWhileHidden) {
          const convId = finishedWhileHidden.conversation_id;
          const key = `${convId}:${Math.round(finishedWhileHidden.finished_at || 0)}`;
          addBoundedSet(autoJumpedKeysRef.current, key);
          // On the chat page what the user has open stays: a new chat being written or another
          // conversation was swapped for the finished one, often a moment after they had left it.
          // The conversation open refreshes itself when the page wakes; another one keeps its notice.
          if (pathnameRef.current === "/ask") {
            if (currentConvIdRef.current === convId) {
              addBoundedSet(seenFinishedWhileVisibleRef.current, convId);
              setDismissedNotificationIds((prev) => addBoundedDismissed(prev, convId));
            }
            return;
          }
          addBoundedSet(seenFinishedWhileVisibleRef.current, convId);
          setDismissedNotificationIds((prev) => addBoundedDismissed(prev, convId));
          if (typeof window.__memento_open_chat === "function") {
            window.__memento_open_chat(convId, { force: true });
          }
        }
      } catch (err) { logWebDiagIfUnexpected("ActiveRunsMonitor:syncAfterResume", err); }
    };

    const onVisibilityChange = () => {
      void syncAfterResume(true);
    };
    const onFocus = () => {
      if (lastHiddenAtRef.current > 0) {
        void syncAfterResume(false);
      }
    };
    const onBlur = () => {
      if (lastHiddenAtRef.current === 0) {
        lastHiddenAtRef.current = Date.now();
      }
    };

    const onWake = (e: Event) => {
      const force =
        typeof CustomEvent !== "undefined" && e instanceof CustomEvent
          ? Boolean((e.detail as { force?: boolean } | undefined)?.force)
          : false;
      void syncAfterResume(true, force);
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    window.addEventListener("memento_app_active", onWake);
    window.addEventListener("memento_wake_stream", onWake);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("memento_app_active", onWake);
      window.removeEventListener("memento_wake_stream", onWake);
    };
  }, [token, sanitizeRuns, cancelInitialDefer]);

  const activeRuns = runs.filter((r) => !r.done);
  // Only runs seen finishing while this page was open (they get the 6 s dismiss timer); runs that had
  // already finished when the page loaded used to pile up as five notices at once. At most two shown.
  const recentFinishedRuns = runs
    .filter(
      (r) =>
        r.done &&
        notifyingConvIds.has(r.conversation_id) &&
        !dismissedNotificationIds.has(r.conversation_id) &&
        now / 1000 - (r.finished_at || 0) < 20,
    )
    .slice(0, 2);

  // Suppress floating dock for runs that are already actively in the user's viewport on /ask. In a new
  // chat only its own run, the moment before its conversation id comes back; any other run stays in
  // the dock (hiding it there left no way to see or stop it).
  const unobservedActiveRuns = activeRuns.filter((r) => {
    if (pathname === "/ask") {
      if (currentConvId && r.conversation_id === currentConvId) return false;
      if (!currentConvId && now / 1000 - (r.started_at || 0) < 8) return false;
    }
    return true;
  });
  const showFloatingDock = unobservedActiveRuns.length > 0;
  const mobileSheetOpen = showFloatingDock && isMobile && !collapsed;
  useMobileOverlay(mobileSheetOpen);
  useDialogFocusTrap(panelRef, mobileSheetOpen);

  useEffect(() => {
    if (!showFloatingDock || collapsed) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setCollapsed(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showFloatingDock, collapsed]);

  // The sidebar is always shown from lg up: the dock sits in it there
  const docked = isWide;
  // A collapsed sidebar is 68px wide: just the pulsing dot
  const iconOnly = docked && sidebarCollapsed && collapsed;
  // Phones: label, timer and count like everywhere, without the word 展开 (a bare dot and time was easy to miss)
  const compactMobile = isMobile && collapsed;

  // Handle task stop/cancel
  const handleCancel = async (e: React.MouseEvent, convId: string) => {
    e.stopPropagation();
    try {
      setCancellingId(convId);
      setBoundedMap(locallyFinishedMapRef.current, convId, Date.now());
      // 立即在前端标记已停止，无需等待后端与轮询回包
      setRuns((prev) =>
        prev.map((r) => (r.conversation_id === convId ? { ...r, done: true, cancelled: true } : r))
      );
      await api.cancelAskRun(convId);
      scheduleFetchRuns(fetchRuns, 200);
    } catch (err) {
      console.error("Failed to cancel run:", err);
    } finally {
      setCancellingId(null);
    }
  };

  const handleDismissNotice = (e: React.MouseEvent, convId: string) => {
    e.stopPropagation();
    const timer = completedNoticeTimerRef.current.get(convId);
    if (timer) {
      clearTimeout(timer);
      completedNoticeTimerRef.current.delete(convId);
    }
    setNotifyingConvIds((prev) => {
      if (!prev.has(convId)) return prev;
      const next = new Set(prev);
      next.delete(convId);
      return next;
    });
    setDismissedNotificationIds((prev) => addBoundedDismissed(prev, convId));
  };

  const jumpToChat = (convId: string) => {
    if (typeof window !== "undefined") {
      setLastAskConversationId(convId);
      try {
        localStorage.setItem("memento_pending_jump_conv_id", convId);
      } catch (err) { logWebDiagIfUnexpected("ActiveRunsMonitor:jumpToChat", err); }
      if (typeof window.__memento_open_chat === "function") {
        window.__memento_open_chat(convId);
      } else {
        const targetUrl = `/ask?id=${encodeURIComponent(convId)}&scroll=bottom`;
        if (!window.location.pathname.startsWith("/ask")) {
          router.push(targetUrl);
        } else {
          window.history.pushState(null, "", targetUrl);
        }
        window.dispatchEvent(
          new CustomEvent("memento_switch_chat", {
            detail: { id: convId, forceReload: true, scrollToBottom: true },
          })
        );
      }
    }
  };

  // If nothing active and no recent notifications, render nothing
  if (activeRuns.length === 0 && recentFinishedRuns.length === 0) {
    return null;
  }

  // Helper to format elapsed duration
  const formatDuration = (startedAtSec: number, finishedAtSec?: number | null) => {
    const end = finishedAtSec ? finishedAtSec * 1000 : now;
    const diffSec = Math.max(0, Math.floor((end - startedAtSec * 1000) / 1000));
    const mins = Math.floor(diffSec / 60);
    const secs = diffSec % 60;
    if (mins > 0) return fmt(ar.durationMinSec, { m: mins, s: secs });
    return fmt(ar.durationSec, { s: secs });
  };

  // Mode badge stylings (theme-aware across light and dark modes)
  const getModeBadge = (mode?: string | null) => {
    const m = (mode || "ai").trim().toLowerCase();
    if (m === "claude") {
      return {
        label: "Claude",
        bgColor: "var(--aurora-accent-soft)",
        borderColor: "var(--aurora-accent-border)",
        textColor: "var(--aurora-accent)",
        icon: "zap",
      };
    }
    if (m === "codex") {
      return {
        label: "Codex",
        bgColor: "var(--aurora-success-soft)",
        borderColor: "color-mix(in srgb, var(--aurora-success) 32%, transparent)",
        textColor: "var(--aurora-success)",
        icon: "terminal",
      };
    }
    if (m === "antigravity") {
      return {
        label: "Antigravity",
        bgColor: "var(--aurora-info-soft)",
        borderColor: "color-mix(in srgb, var(--aurora-info) 32%, transparent)",
        textColor: "var(--aurora-info)",
        icon: "rocket",
      };
    }
    if (m === "workbuddy") {
      return {
        label: "WorkBuddy",
        bgColor: "var(--aurora-success-soft)",
        borderColor: "color-mix(in srgb, var(--aurora-success) 28%, transparent)",
        textColor: "var(--aurora-success)",
        icon: "sparkles",
      };
    }
    if (m === "shell") {
      return {
        label: "Shell",
        bgColor: "var(--aurora-chip)",
        borderColor: "var(--aurora-border-strong)",
        textColor: "var(--aurora-fg2)",
        icon: "terminal",
      };
    }
    if (m === "agent") {
      return {
        label: "Agent",
        bgColor: "var(--aurora-warn-soft)",
        borderColor: "color-mix(in srgb, var(--aurora-warn) 32%, transparent)",
        textColor: "var(--aurora-warn)",
        icon: "sparkles",
      };
    }
    const acp = ACP_MODES.find((item) => item.id === m);
    if (acp) {
      return {
        label: acp.label,
        bgColor: `color-mix(in srgb, ${acp.color} 14%, transparent)`,
        borderColor: `color-mix(in srgb, ${acp.color} 32%, transparent)`,
        textColor: acp.color,
        icon: "sparkles",
      };
    }
    if (m && m !== "ai" && m !== "rag") {
      const customLabel = m
        .split(/[-_]+/)
        .map((part) => (part ? part[0]!.toUpperCase() + part.slice(1) : ""))
        .join(" ");
      return {
        label: customLabel,
        bgColor: "var(--aurora-accent-soft)",
        borderColor: "var(--aurora-accent-border)",
        textColor: "var(--aurora-accent)",
        icon: "sparkles",
      };
    }
    return {
      label: "Memento AI",
      bgColor: "var(--aurora-accent-soft)",
      borderColor: "var(--aurora-accent-border)",
      textColor: "var(--aurora-accent)",
      icon: "brain",
    };
  };

  const getStepIcon = (type?: string): Parameters<typeof Icon>[0]["name"] => {
    if (type === "tool_call" || type === "executing") return "terminal";
    if (type === "thinking") return "brain";
    if (type === "generating") return "sparkles";
    if (type === "done") return "check";
    if (type === "error") return "close";
    return "activity";
  };

  return (
    <>
      {/* 1. Finished Notifications Toasts (顶部右上角瞬态通知栏) */}
      {recentFinishedRuns.length > 0 && (
        <div
          className="fixed z-50 pointer-events-none transition-[opacity,transform] duration-300"
          style={{
            top: isMobile ? "calc(env(safe-area-inset-top, 0px) + 54px)" : "76px",
            right: isMobile ? "12px" : "calc(var(--inspector-width, 0px) + 24px)",
            maxWidth: isMobile ? "calc(100vw - 24px)" : "390px",
            width: "100%",
          }}
        >
          <div className="flex flex-col gap-2.5 pointer-events-auto items-end">
            {recentFinishedRuns.map((r) => {
              const isCurrentChat = currentConvId === r.conversation_id;
              if (isCurrentChat) return null; // Don't show toast if user is already watching it
              const isError = r.failed;
              return (
                <div
                  key={`notice-${r.conversation_id}`}
                  onClick={() => jumpToChat(r.conversation_id)}
                  className="group cursor-pointer rounded-2xl p-3.5 transition-transform duration-200 hover:scale-[1.02] w-full"
                  style={{
                    background: "var(--aurora-surface-solid)",
                    border: isError
                      ? "1px solid color-mix(in srgb, var(--aurora-danger) 28%, transparent)"
                      : "1px solid color-mix(in srgb, var(--aurora-success) 28%, transparent)",
                    boxShadow: "var(--aurora-card-shadow-hover)",
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Icon
                        name={isError ? "close" : "check"}
                        size={14}
                        style={{ color: isError ? "var(--aurora-danger)" : "var(--aurora-success)" }}
                      />
                      <span className="text-xs font-semibold text-[var(--aurora-fg1)] tracking-wide">
                        {isError ? ar.taskFailed : ar.taskCompleted}
                      </span>
                      <span className="text-[11px] text-[var(--aurora-fg3)]">
                        ({formatDuration(r.started_at, r.finished_at)})
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <span className="text-[11px] font-medium text-[var(--aurora-accent)] group-hover:underline flex items-center gap-0.5">
                        {ar.viewResult} <Icon name="arrow_right" size={12} />
                      </span>
                      <button
                        onClick={(e) => handleDismissNotice(e, r.conversation_id)}
                        aria-label={ar.collapse}
                        className="memento-touch-target p-1 text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] rounded-lg transition-colors ml-1"
                      >
                        <Icon name="close" size={13} />
                      </button>
                    </div>
                  </div>
                  <p className="mt-1 text-xs text-[var(--aurora-fg2)] line-clamp-1 pl-6">
                    {r.question || r.title || ar.noDescription}
                  </p>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Mobile expanded sheet backdrop */}
      {mobileSheetOpen && (
        <div
          data-testid="active-runs-backdrop"
          aria-hidden="true"
          onClick={() => setCollapsed(true)}
          className="memento-backdrop-scrim memento-fade-in fixed inset-0 z-40 bg-black/45"
        />
      )}

      {/* 2. Active Runs Floating Dock (右侧靠中间垂直居中，零功能冲突，单手大拇指舒适区) */}
      {showFloatingDock && (
        <div
          data-mobile-header-chip={isMobile && collapsed && !pathname?.startsWith("/ask") ? "1" : undefined}
          data-active-runs-collapsed={collapsed ? "true" : "false"}
          className={`memento-active-runs-dock fixed ${collapsed && !docked ? "z-[25]" : "z-50"} pointer-events-none transition-[opacity,transform,width] duration-300 ease-out`}
          style={
            docked
              ? // Wide screens: docked cleanly inside the 240px sidebar (10px side padding + 1px right border -> 219px),
                // matching the exact left/right edges of the devices & user cards below.
                collapsed
                ? sidebarCollapsed
                  ? { left: 22, bottom: 152, width: 40 }
                  : { left: 10, bottom: 152, width: 219 }
                : { left: 10, bottom: 152, width: 390 }
              : isMobile
                ? collapsed
                  ? // Phones (collapsed): compact chip in the top bar left of the theme button (on /ask, just under it);
                    // capped width + paired Header title clearance prevents colliding with narrow-screen header titles.
                    {
                      top: pathname?.startsWith("/ask") ? "calc(env(safe-area-inset-top, 0px) + 52px)" : "calc(env(safe-area-inset-top, 0px) + 8px)",
                      right: pathname?.startsWith("/ask") ? "10px" : "54px",
                      maxWidth: pathname?.startsWith("/ask") ? "calc(100vw - 20px)" : "min(188px, calc(100vw - 180px))",
                      width: "auto",
                    }
                  : // Phones (expanded): full-width floating card with symmetric 10px side margins so it never overflows off-screen
                    {
                      top: pathname?.startsWith("/ask") ? "calc(env(safe-area-inset-top, 0px) + 52px)" : "calc(env(safe-area-inset-top, 0px) + 8px)",
                      left: "10px",
                      right: "10px",
                      maxWidth: "calc(100vw - 20px)",
                      width: "auto",
                    }
                : {
                  top: "48%",
                  right: `calc(var(--inspector-width, 0px) + ${collapsed ? 16 : 20}px)`,
                  transform: "translateY(-50%)",
                  maxWidth: isMobile ? "calc(100vw - 24px)" : "390px",
                  width: collapsed ? "auto" : (isMobile ? "calc(100vw - 24px)" : "390px"),
                }
          }
        >
          <div className={`pointer-events-auto flex flex-col ${docked ? "items-stretch" : "items-end"}`}>
            {collapsed ? (
              docked ? (
                // Sidebar docked card: opaque theme surface, strict width containment, 2-row compact layout so timer/count
                // and "展开" never push past the sidebar border.
                <button
                  type="button"
                  onClick={() => setCollapsed(false)}
                  className={`cursor-pointer text-left border rounded-xl overflow-hidden box-border transition-colors duration-150 group hover:border-[var(--aurora-border-strong)] ${
                    iconOnly ? "h-9 w-10 flex items-center justify-center p-0" : "w-full px-2.5 py-2 flex flex-col gap-1.5"
                  }`}
                  style={{
                    background: "var(--aurora-surface-solid)",
                    borderColor: "var(--aurora-border-strong)",
                    boxShadow: "var(--aurora-card-shadow)",
                    color: "var(--aurora-fg1)",
                  }}
                  aria-label={ar.expandAria}
                  data-testid="active-runs-chip"
                >
                  {iconOnly ? (
                    <span className="relative flex h-2.5 w-2.5 flex-shrink-0">
                      <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[var(--aurora-success)] opacity-75"></span>
                      <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-[var(--aurora-success)]"></span>
                    </span>
                  ) : (
                    <>
                      <div className="flex items-center justify-between gap-2 min-w-0">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="relative flex h-2 w-2 flex-shrink-0">
                            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[var(--aurora-success)] opacity-75"></span>
                            <span className="relative inline-flex rounded-full h-2 w-2 bg-[var(--aurora-success)]"></span>
                          </span>
                          <span className="text-[12px] font-semibold text-[var(--aurora-fg1)] leading-none truncate">
                            {ar.runningChip}
                          </span>
                        </div>
                        <span
                          className="text-[11px] flex items-center gap-0.5 font-medium whitespace-nowrap shrink-0 text-[var(--aurora-fg2)] group-hover:text-[var(--aurora-fg1)] group-hover:underline"
                        >
                          {ar.expand} <Icon name="chevron_up" size={12} />
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-1.5 min-w-0">
                        <span className="text-[11px] text-[var(--aurora-fg3)] truncate min-w-0 flex-1">
                          {unobservedActiveRuns[0].question || unobservedActiveRuns[0].title || ar.backgroundTask}
                        </span>
                        <div className="flex items-center gap-1 shrink-0">
                          <span
                            className="text-[10.5px] font-mono tabular-nums px-1.5 py-0.5 rounded-full border whitespace-nowrap leading-none"
                            style={{
                              color: "var(--aurora-fg2)",
                              background: "var(--aurora-chip)",
                              borderColor: "var(--aurora-border)",
                            }}
                          >
                            {formatDuration(unobservedActiveRuns[0].started_at)}
                          </span>
                          {unobservedActiveRuns.length > 1 && (
                            <span
                              className="px-1.5 py-0.5 rounded-full border text-[10px] font-mono font-semibold leading-none whitespace-nowrap"
                              style={{
                                background: "var(--aurora-chip)",
                                color: "var(--aurora-fg2)",
                                borderColor: "var(--aurora-border)",
                              }}
                            >
                              +{unobservedActiveRuns.length - 1}
                            </span>
                          )}
                        </div>
                      </div>
                    </>
                  )}
                </button>
              ) : (
                // Mobile / floating pill: opaque surface in both light and dark themes
                <button
                  type="button"
                  onClick={() => setCollapsed(false)}
                  className="cursor-pointer flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 border shadow-lg transition-transform duration-150 hover:scale-[1.02] group rounded-full ml-auto max-w-full overflow-hidden box-border"
                  style={{
                    background: "var(--aurora-surface-solid)",
                    borderColor: "var(--aurora-border-strong)",
                    boxShadow: "var(--aurora-card-shadow-hover)",
                    color: "var(--aurora-fg1)",
                  }}
                  aria-label={ar.expandAria}
                  data-testid="active-runs-chip"
                >
                  <span className="relative flex h-2 w-2 flex-shrink-0">
                    <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[var(--aurora-success)] opacity-75"></span>
                    <span className="relative inline-flex rounded-full h-2 w-2 bg-[var(--aurora-success)]"></span>
                  </span>
                  <span className="text-xs font-semibold text-[var(--aurora-fg1)] whitespace-nowrap truncate min-w-0">
                    {ar.runningChip}
                  </span>
                  <span
                    className="text-[11px] font-mono tabular-nums px-1.5 py-0.5 rounded-full border whitespace-nowrap shrink-0"
                    style={{
                      color: "var(--aurora-fg2)",
                      background: "var(--aurora-chip)",
                      borderColor: "var(--aurora-border)",
                    }}
                  >
                    {formatDuration(unobservedActiveRuns[0].started_at)}
                  </span>
                  {unobservedActiveRuns.length > 1 && (
                    <span
                      className="px-1.5 py-0.5 rounded-full border text-[10px] font-mono font-semibold shrink-0"
                      style={{
                        background: "var(--aurora-chip)",
                        color: "var(--aurora-fg2)",
                        borderColor: "var(--aurora-border)",
                      }}
                    >
                      +{unobservedActiveRuns.length - 1}
                    </span>
                  )}
                  <span
                    className="text-[11px] flex items-center gap-0.5 font-medium whitespace-nowrap shrink-0 pl-0.5 text-[var(--aurora-fg2)] group-hover:text-[var(--aurora-fg1)] group-hover:underline"
                  >
                    {compactMobile ? null : ar.expand} <Icon name="chevron_down" size={12} />
                  </span>
                </button>
              )
            ) : (
              <div
                ref={panelRef}
                role={mobileSheetOpen ? "dialog" : undefined}
                aria-modal={mobileSheetOpen ? "true" : undefined}
                aria-label={ar.runningPanelTitle}
                className="memento-popover-solid memento-pop-in rounded-2xl border overflow-hidden w-full flex flex-col"
                style={{
                  background: "var(--aurora-surface-solid)",
                  borderColor: "var(--aurora-border-strong)",
                  color: "var(--aurora-fg1)",
                  maxHeight: isMobile
                    ? "min(480px, calc(100dvh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 88px))"
                    : "min(480px, 70dvh)",
                }}
                data-testid="active-runs-panel"
              >
                {/* Header bar */}
                <div
                  className="flex items-center justify-between px-3.5 py-2.5 border-b shrink-0"
                  style={{
                    background: "var(--aurora-chip)",
                    borderColor: "var(--aurora-border)",
                  }}
                >
                  <div className="flex items-center gap-2.5">
                    <span className="relative flex h-2.5 w-2.5">
                      <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[var(--aurora-success)] opacity-75"></span>
                      <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-[var(--aurora-success)]"></span>
                    </span>
                    <span className="text-xs font-semibold text-[var(--aurora-fg1)] tracking-wide flex items-center gap-1.5">
                      {ar.runningPanelTitle}
                      <span
                        className="px-1.5 py-0.5 rounded-full text-[10px] font-mono font-semibold"
                        style={{
                          background: "var(--aurora-accent-soft)",
                          color: "var(--aurora-accent)",
                        }}
                      >
                        {unobservedActiveRuns.length}
                      </span>
                    </span>
                  </div>

                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setCollapsed(true)}
                      aria-label={ar.collapseAria}
                      className="memento-touch-target px-2 py-1 rounded-lg text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-surface-solid)] transition-colors flex items-center gap-1 text-[11px]"
                    >
                      <span>{ar.collapse}</span>
                      <Icon name={docked ? "chevron_down" : "chevron_up"} size={13} />
                    </button>
                  </div>
                </div>

                {/* Expanded list of active runs */}
                <div
                  className="divide-y divide-[var(--aurora-border)] overflow-y-auto flex-1"
                  style={{
                    overscrollBehavior: "contain",
                    WebkitOverflowScrolling: "touch",
                  }}
                >
                  {unobservedActiveRuns.map((run) => {
                    const badge = getModeBadge(run.execution_mode);
                    const isCurrentChat = currentConvId === run.conversation_id;
                    const isCancelling = cancellingId === run.conversation_id;

                    return (
                      <div
                        key={run.conversation_id}
                        className="p-3.5 flex flex-col gap-2 hover:bg-[var(--aurora-chip)]/50 transition-colors"
                      >
                        {/* Top status info line */}
                        <div className="flex items-start justify-between gap-2 min-w-0">
                          <div className="flex items-center gap-1.5 flex-wrap min-w-0 flex-1">
                            {/* Mode tag */}
                            <span
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium border shrink-0"
                              style={{
                                background: badge.bgColor,
                                borderColor: badge.borderColor,
                                color: badge.textColor,
                              }}
                            >
                              <span>{badge.label}</span>
                            </span>

                            {/* Model or device info */}
                            {run.model && (
                              <span
                                className="px-1.5 py-0.5 rounded text-[10px] font-mono border max-w-full truncate"
                                style={{
                                  background: "var(--aurora-chip)",
                                  borderColor: "var(--aurora-border)",
                                  color: "var(--aurora-fg2)",
                                }}
                              >
                                {run.model}
                              </span>
                            )}
                            {run.device_name && (
                              <span
                                className="px-1.5 py-0.5 rounded text-[10px] border max-w-full truncate"
                                style={{
                                  background: "var(--aurora-chip)",
                                  borderColor: "var(--aurora-border)",
                                  color: "var(--aurora-fg3)",
                                }}
                              >
                                {run.device_name}
                              </span>
                            )}
                          </div>

                          {/* Live Timer */}
                          <div
                            className="flex items-center gap-1 font-mono text-xs px-2 py-0.5 rounded-full border flex-shrink-0"
                            style={{
                              color: "var(--aurora-success)",
                              background: "var(--aurora-success-soft)",
                              borderColor: "color-mix(in srgb, var(--aurora-success) 30%, transparent)",
                            }}
                          >
                            <Icon name="clock" size={11} />
                            <span>{formatDuration(run.started_at)}</span>
                          </div>
                        </div>

                        {/* Question / Task title */}
                        <div className="text-xs font-medium text-[var(--aurora-fg1)] line-clamp-1">
                          {run.question || run.title || ar.backgroundLongTask}
                        </div>

                        {/* Current Step */}
                        <div
                          className="rounded-xl px-2.5 py-2 flex items-center gap-2 border"
                          style={{
                            background: "var(--aurora-chip)",
                            borderColor: "var(--aurora-border)",
                          }}
                        >
                          <Icon name={getStepIcon(run.step_type)} size={12} className="flex-shrink-0 animate-pulse" style={{ color: "var(--aurora-accent)" }} />
                          <span className="text-[11px] text-[var(--aurora-fg2)] line-clamp-1 font-mono flex-1">
                            {run.current_step || ar.executing}
                          </span>
                        </div>

                        {/* Action buttons */}
                        <div className="flex items-center justify-between gap-2 pt-1">
                          <span className="text-[10px] text-[var(--aurora-fg3)]">
                            {fmt(ar.stepsCount, { count: run.events ?? 0 })}
                          </span>

                          <div className="flex items-center gap-1.5">
                            {/* Jump to chat button */}
                            <button
                              type="button"
                              onClick={() => jumpToChat(run.conversation_id)}
                              className="memento-touch-target px-2.5 py-1 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-[background-color,border-color,color,transform] duration-150 active:scale-95 cursor-pointer"
                              style={{
                                background: isCurrentChat
                                  ? "var(--aurora-chip)"
                                  : "var(--aurora-accent-soft)",
                                border: isCurrentChat
                                  ? "1px solid var(--aurora-border)"
                                  : "1px solid var(--aurora-accent-border)",
                                color: isCurrentChat ? "var(--aurora-fg3)" : "var(--aurora-accent)",
                              }}
                            >
                              <span>{isCurrentChat ? ar.currentChat : ar.jumpToChat}</span>
                              <Icon name="arrow_right" size={11} />
                            </button>

                            {/* Cancel / Stop button */}
                            <button
                              type="button"
                              disabled={isCancelling}
                              onClick={(e) => handleCancel(e, run.conversation_id)}
                              className="memento-touch-target px-2 py-1 rounded-lg text-xs font-medium border transition-[background-color,border-color,color,transform] duration-150 active:scale-95 cursor-pointer flex items-center gap-1"
                              style={{
                                color: "var(--aurora-danger)",
                                background: "var(--aurora-danger-soft)",
                                borderColor: "color-mix(in srgb, var(--aurora-danger) 30%, transparent)",
                              }}
                            >
                              <span>{isCancelling ? ar.stopping : ar.stop}</span>
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}
