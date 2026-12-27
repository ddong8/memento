import { useEffect, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { api, forgetRunStatus, invalidateApiCache } from "@/lib/api-client";
import type { CachedAskState } from "@/lib/ask/cache";
import type { LiveActivityAction } from "@/lib/ask/live-activity";
import { clearRunningTurnSnapshot } from "@/lib/ask/run-snapshot";
import { mergeFinishedTurns, turnsChanged, type ChatAttachment, type Turn } from "@/lib/ask/turns";
import { isLiveConnected, onLiveEvent } from "@/lib/live-events";
import { APP_ACTIVE_EVENT, APP_BACKGROUND_EVENT, parseAppActiveEvent } from "@/lib/mobile-lifecycle";

export interface LiveActivityPatch {
  conversationId?: string | null;
  status: string;
  currentStep: string;
  toolName?: string | null;
  stepCount?: number;
  startedAtEpoch?: number;
  executionMode?: string | null;
  engine?: string | null;
}

export interface ActiveRunCursor {
  convId: string;
  lastId: number;
  startedAtSec: number;
  question: string;
}

export interface UseAskRunWatchdogParams {
  activeConversationId: string | null;
  activeConversationIdRef: MutableRefObject<string | null>;
  streamingRef: MutableRefObject<boolean>;
  abortRef: MutableRefObject<AbortController | null>;
  lastStreamActivityRef: MutableRefObject<number>;
  turnsRef: MutableRefObject<Turn[]>;
  pendingScrollToBottomRef: MutableRefObject<boolean>;
  activeRunCursorRef: MutableRefObject<ActiveRunCursor | null>;
  lastWakeAtRef: MutableRefObject<number>;
  kickStreamRef: MutableRefObject<(() => void) | null>;
  loadConversationRef: MutableRefObject<
    (id: string, options?: { limit?: number; preserveScroll?: boolean; force?: boolean }) => Promise<void> | void
  >;
  attachRunRef: MutableRefObject<
    ((
      convId: string,
      question: string,
      baseTurns: Turn[],
      runImages?: string[],
      runStartedAt?: number | null,
      runEvents?: number | null,
      runAttachments?: ChatAttachment[],
    ) => Promise<void>) | null
  >;
  postNativeLiveActivityRef: MutableRefObject<((action: LiveActivityAction, patch: LiveActivityPatch) => void) | null>;
  getAskCache: () => CachedAskState | null;
  setTurns: Dispatch<SetStateAction<Turn[]>>;
  setStreaming: Dispatch<SetStateAction<boolean>>;
  setHasMoreTurns: Dispatch<SetStateAction<boolean>>;
  setTotalTurns: Dispatch<SetStateAction<number>>;
  scrollConversationToBottom: (instant?: boolean, force?: boolean) => void;
  loadConversations: (filterDev?: string, opts?: { force?: boolean }) => Promise<void> | void;
  onConversationFileSyncedRef?: MutableRefObject<((toolId: string) => void) | null>;
  wakeCoalesceMs?: number;
}

/**
 * Keeps the open conversation's run state true to the server across SSE drops,
 * background/foreground transitions, multi-device runs, and replica handovers.
 *
 * When waking while idle, reuses the atomic `active_run` returned by conditional
 * ETag `GET /api/ask/conversations/:id?limit=40` (304 = 0 bytes on unchanged idle
 * tabs) so idle wake never fires a redundant `/run` probe or logs a 404.
 */
export function useAskRunWatchdog({
  activeConversationId,
  activeConversationIdRef,
  streamingRef,
  abortRef,
  lastStreamActivityRef,
  turnsRef,
  pendingScrollToBottomRef,
  activeRunCursorRef,
  lastWakeAtRef,
  kickStreamRef,
  loadConversationRef,
  attachRunRef,
  postNativeLiveActivityRef,
  getAskCache,
  setTurns,
  setStreaming,
  setHasMoreTurns,
  setTotalTurns,
  scrollConversationToBottom,
  loadConversations,
  onConversationFileSyncedRef,
  wakeCoalesceMs = 3_000,
}: UseAskRunWatchdogParams) {
  useEffect(() => {
    let isMounted = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let doneGraceTimer: ReturnType<typeof setTimeout> | null = null;
    // Keepalives come every 8 s (server services/ask-runs.ts KEEPALIVE_SECONDS): quieter than this, dead
    const STREAM_SILENT_MS = 15000;
    const RESUME_STREAM_KICK_AWAY_MS = 2500;
    const RESUME_STREAM_KICK_SILENT_MS = 5000;
    const following = () => Boolean(abortRef.current && !abortRef.current.signal.aborted);
    const streamAlive = () => following() && Date.now() - lastStreamActivityRef.current < STREAM_SILENT_MS;

    // false: the server couldn't be asked (no network yet, its trouble), a later wake tries again
    const checkServerRun = async (resumed = false, wasAwayMs = 0, jumpToBottom = false): Promise<false | void> => {
      const convId = activeConversationIdRef.current;
      if (!convId || !isMounted) return;
      if (!resumed && typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      // When not streaming and no active run is tracked, skip empty /run polling unless the page just came back
      const cache = getAskCache();
      const runExpected = streamingRef.current || Boolean(cache?.streaming) || Boolean(cache?.activeRun);
      if (!resumed && !runExpected) {
        return;
      }
      const stillOpen = () => isMounted && activeConversationIdRef.current === convId;
      const syncScrollToBottom = (forceScroll = jumpToBottom) => {
        pendingScrollToBottomRef.current = true;
        scrollConversationToBottom(true, forceScroll);
      };

      try {
        // Idle resume fast-path: single conditional-ETag GET /conversations/:id carries atomic `active_run`.
        // Server returns 304 (0 bytes) when idle & unchanged, 200+turns when finished, or 200+active_run when running.
        // Zero `/run` 404 probes on idle wakes.
        const idleResume = resumed && !runExpected && !streamingRef.current;
        if (idleResume) {
          let data;
          try {
            data = await api.getAskConversation(convId, 40, { timeoutMs: 8_000 });
          } catch {
            if (jumpToBottom && stillOpen()) syncScrollToBottom(true);
            return false;
          }
          if (!stillOpen()) return;
          if (data && "active_run" in data) {
            const activeRun = data.active_run;
            if (activeRun && !activeRun.done && !activeRun.cancelled) {
              if (following()) {
                const maybeFrozen =
                  wasAwayMs >= RESUME_STREAM_KICK_AWAY_MS ||
                  Date.now() - lastStreamActivityRef.current >= RESUME_STREAM_KICK_SILENT_MS;
                if (jumpToBottom) syncScrollToBottom(true);
                if (!maybeFrozen && streamAlive()) return;
                kickStreamRef.current?.();
                return;
              }
              const nextTurns = data.turns ? mergeFinishedTurns(turnsRef.current, data.turns as Turn[]) : turnsRef.current;
              if (data.turns) {
                turnsRef.current = nextTurns;
                setTurns(nextTurns);
                setHasMoreTurns(Boolean(data.has_more));
                setTotalTurns(data.total_turns ?? nextTurns.length);
              }
              if (attachRunRef.current) {
                if (activeRun.attachments?.length) {
                  void attachRunRef.current(
                    convId,
                    activeRun.question || "",
                    nextTurns,
                    activeRun.images,
                    activeRun.started_at,
                    activeRun.events,
                    activeRun.attachments,
                  );
                } else {
                  void attachRunRef.current(
                    convId,
                    activeRun.question || "",
                    nextTurns,
                    activeRun.images,
                    activeRun.started_at,
                    activeRun.events,
                  );
                }
                syncScrollToBottom(jumpToBottom);
              } else {
                void loadConversationRef.current?.(convId, { force: true, preserveScroll: false });
              }
              return;
            }
            if (streamingRef.current || !data.turns) {
              if (jumpToBottom) syncScrollToBottom(true);
              return;
            }
            const prev = turnsRef.current;
            const next = mergeFinishedTurns(prev, data.turns as Turn[]);
            if (!turnsChanged(prev, next, 40)) {
              if (jumpToBottom) syncScrollToBottom(true);
              return;
            }
            turnsRef.current = next;
            setTurns(next);
            setHasMoreTurns(Boolean(data.has_more));
            setTotalTurns(data.total_turns ?? next.length);
            syncScrollToBottom(jumpToBottom);
            return;
          }
          // Backward-compatible fallback if a pre-atomic cached snapshot lacks `active_run`:
          // fall through to explicit /run probe below.
        }

        const status = await api.getAskRunStatus(convId, undefined, resumed ? { force: true, timeoutMs: 8_000 } : undefined);
        if (!stillOpen()) return;
        if (!status.ok) {
          if (jumpToBottom) syncScrollToBottom(true);
          return false; // the server's trouble: the next tick retries
        }
        const run = status.run;

        if (run && !run.done && !run.cancelled) {
          // Still running on the server
          if (following()) {
            // Returning from background on mobile usually leaves WKWebView's old SSE socket silently frozen:
            // kick immediately instead of waiting 15s-25s for timeout.
            const maybeFrozen =
              resumed &&
              (wasAwayMs >= RESUME_STREAM_KICK_AWAY_MS ||
                Date.now() - lastStreamActivityRef.current >= RESUME_STREAM_KICK_SILENT_MS);
            if (jumpToBottom) syncScrollToBottom(true);
            if (!maybeFrozen && streamAlive()) return;
            kickStreamRef.current?.();
            return;
          }
          if (!streamingRef.current) {
            // Started elsewhere (another device, or before this page opened it): the conversation with its run
            void loadConversationRef.current?.(convId, { force: true, preserveScroll: false });
            return;
          }
          if (run.attachments?.length) {
            void attachRunRef.current?.(convId, run.question || "", turnsRef.current, run.images, run.started_at, run.events, run.attachments);
          } else {
            void attachRunRef.current?.(convId, run.question || "", turnsRef.current, run.images, run.started_at, run.events);
          }
          syncScrollToBottom(jumpToBottom);
          return;
        }

        // Ended, or no longer held by the server
        if (runExpected) {
          const serverConfirmedEnded = Boolean(run && (run.done || run.cancelled));
          const settleNow = resumed && (wasAwayMs >= RESUME_STREAM_KICK_AWAY_MS || serverConfirmedEnded);
          if (streamingRef.current && streamAlive() && !settleNow) {
            if (jumpToBottom) syncScrollToBottom(true);
            // Its done frame may still be on the way; if the server already confirmed done, re-check shortly
            // instead of waiting 15–30 s on a stale heartbeat.
            if (serverConfirmedEnded && !doneGraceTimer) {
              doneGraceTimer = setTimeout(() => {
                doneGraceTimer = null;
                if (isMounted && activeConversationIdRef.current === convId && streamingRef.current) {
                  void checkServerRun(true, RESUME_STREAM_KICK_AWAY_MS, jumpToBottom);
                }
              }, 1500);
            }
            return;
          }
          // Ends the follower; its own end-of-stream bookkeeping still runs
          abortRef.current?.abort();
          const wasStreaming = streamingRef.current;
          invalidateApiCache(`/api/ask/conversations/${convId}`);
          const data = await api.getAskConversation(convId, 40, { timeoutMs: 8_000 }).catch(() => null);
          if (!stillOpen()) return;
          if (data?.turns) {
            const prev = turnsRef.current;
            const merged = mergeFinishedTurns(prev, data.turns as Turn[]);
            const changed = wasStreaming || turnsChanged(prev, merged, 40);
            turnsRef.current = merged;
            setTurns(merged);
            if (changed || jumpToBottom) {
              syncScrollToBottom(jumpToBottom);
            }
          } else if (jumpToBottom) {
            syncScrollToBottom(true);
          }
          streamingRef.current = false;
          setStreaming(false);
          clearRunningTurnSnapshot(convId);
          if (activeRunCursorRef.current?.convId === convId) activeRunCursorRef.current = null;
          const curCache = getAskCache();
          if (curCache) {
            curCache.streaming = false;
            curCache.activeRun = null;
          }
          if (typeof window !== "undefined") {
            window.dispatchEvent(
              new CustomEvent("memento_ask_done", {
                detail: { conversation_id: convId },
              }),
            );
          }
          postNativeLiveActivityRef.current?.("end", {
            conversationId: convId,
            status: run?.cancelled ? "cancelled" : run?.failed ? "error" : "done",
            currentStep: run?.cancelled ? "任务已取消" : run?.failed ? "任务失败" : "任务完成",
          });
          return;
        }

        if (resumed) {
          // Legacy fallback path when initial snapshot lacked `active_run`
          const data = await api.getAskConversation(convId, 40, { timeoutMs: 8_000 }).catch(() => null);
          if (!stillOpen() || streamingRef.current || !data?.turns) {
            if (jumpToBottom && stillOpen()) syncScrollToBottom(true);
            return;
          }
          const prev = turnsRef.current;
          const next = mergeFinishedTurns(prev, data.turns as Turn[]);
          if (!turnsChanged(prev, next, 40)) {
            if (jumpToBottom) syncScrollToBottom(true);
            return;
          }
          turnsRef.current = next;
          setTurns(next);
          setHasMoreTurns(Boolean(data.has_more));
          setTotalTurns(data.total_turns ?? next.length);
          syncScrollToBottom(jumpToBottom);
        }
      } catch {
        // Network errors are ignored; next tick will retry
        return false;
      }
    };

    // The run ending is pushed (ask_run), so with the push connection up this check while streaming
    // is only a fallback for a stream that died: 15 s, not 3 s.
    const schedule = () => {
      if (!isMounted) return;
      const delay = streamingRef.current ? (isLiveConnected() ? 15000 : 3000) : 30000;
      timer = setTimeout(async () => {
        await checkServerRun(false);
        schedule();
      }, delay);
    };

    schedule();

    const offRunEvent = onLiveEvent("ask_run", (e) => {
      const data = e.data as { conversation_id?: string; done?: boolean };
      const convId = data.conversation_id;
      if (convId && convId === activeConversationIdRef.current) {
        forgetRunStatus(convId);
        if (!streamingRef.current) {
          // Run started or ended on this currently-idle conversation (e.g. from another device, queued followup,
          // or right after switching back): attach live stream or pull the finished reply immediately.
          void checkServerRun(true, 0);
        } else if (data.done) {
          void checkServerRun(false);
        }
      }
      void loadConversations(undefined, { force: true });
    });
    // The open conversation got turns from its session (said in the tool's own app, issue #20): what was
    // saved, as when coming back to the page. A run of it going here is its own, nothing to merge then.
    const offSyncEvent = onLiveEvent("ask_conversation_synced", (e) => {
      const data = e.data as { conversation_id?: string; title?: string; pinned?: boolean };
      const convId = data.conversation_id;
      void loadConversations(undefined, { force: true });
      const isPinOnly = data.pinned !== undefined && data.title === undefined;
      if (!isPinOnly && convId && convId === activeConversationIdRef.current && !streamingRef.current) {
        void checkServerRun(true, 0);
      }
    });
    // Brand-new or updated native sessions uploaded by daemon emit `file_synced`: refresh Ask's
    // project/session picker silently so newly started native sessions appear without manual reload.
    const offFileSynced = onLiveEvent("file_synced", (e) => {
      const data = e.data as { category?: string; tool_id?: string };
      if (data.category === "conversation" && data.tool_id) {
        onConversationFileSyncedRef?.current?.(data.tool_id);
      }
    });

    // Recheck immediately when window regains visibility from background or wakes. Coming back fires
    // visibilitychange, focus, pageshow and the app's own wake events, on a phone spread over a second
    // or more: one check answers them all, unless it couldn't reach the server.
    let waking = false;
    let pendingForceWake = false;
    let pendingForceAwayMs = 0;
    let pendingForceScroll = false;
    let hiddenAt = 0;
    const markHidden = () => {
      if (!hiddenAt) hiddenAt = Date.now();
    };
    const onWake = (e?: Event) => {
      const detail =
        typeof CustomEvent !== "undefined" && e instanceof CustomEvent
          ? (e.detail as { force?: boolean; wasAwayMs?: number; scrollToBottom?: boolean } | undefined)
          : undefined;
      const isAppActive = e?.type === APP_ACTIVE_EVENT;
      const appActive = isAppActive ? parseAppActiveEvent(e) : null;
      const isRealAppResume = Boolean(appActive && !appActive.isTransientOverlay);
      const forceWake = e?.type === "online" || isRealAppResume || Boolean(detail?.force);
      const jumpToBottom = isRealAppResume || Boolean(detail?.scrollToBottom);
      const now = Date.now();
      const hiddenAwayMs = hiddenAt > 0 ? now - hiddenAt : 0;
      const rawDetailAwayMs = isAppActive
        ? (appActive?.wasAwayMs ?? 0)
        : typeof detail?.wasAwayMs === "number" && detail.wasAwayMs > 0
          ? detail.wasAwayMs
          : 0;
      const wasAwayMs = Math.max(hiddenAwayMs, rawDetailAwayMs);
      hiddenAt = 0;
      if (waking) {
        if (forceWake || jumpToBottom) {
          pendingForceWake = true;
          pendingForceAwayMs = Math.max(pendingForceAwayMs, wasAwayMs);
          if (jumpToBottom) pendingForceScroll = true;
        }
        return;
      }
      if (!forceWake && now - lastWakeAtRef.current < wakeCoalesceMs) return;
      lastWakeAtRef.current = now;
      waking = true;
      forgetRunStatus(activeConversationIdRef.current || undefined);
      void loadConversations(undefined, { force: true });
      void checkServerRun(true, wasAwayMs, jumpToBottom)
        .then((learned) => {
          if (learned === false) lastWakeAtRef.current = 0;
        })
        .finally(() => {
          waking = false;
          if (pendingForceWake && isMounted) {
            const nextAway = pendingForceAwayMs;
            const nextScroll = pendingForceScroll;
            pendingForceWake = false;
            pendingForceAwayMs = 0;
            pendingForceScroll = false;
            onWake(new CustomEvent("memento_wake_stream", { detail: { force: true, wasAwayMs: nextAway, scrollToBottom: nextScroll } }));
          }
        });
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        markHidden();
      } else if (document.visibilityState === "visible") {
        onWake();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("offline", markHidden);
    window.addEventListener("online", onWake);
    window.addEventListener("focus", onWake);
    window.addEventListener("blur", markHidden);
    window.addEventListener("pageshow", onWake);
    window.addEventListener("memento_wake_stream", onWake);
    window.addEventListener(APP_BACKGROUND_EVENT, markHidden);
    window.addEventListener(APP_ACTIVE_EVENT, onWake);

    return () => {
      isMounted = false;
      if (timer) clearTimeout(timer);
      if (doneGraceTimer) clearTimeout(doneGraceTimer);
      offRunEvent();
      offSyncEvent();
      offFileSynced();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("offline", markHidden);
      window.removeEventListener("online", onWake);
      window.removeEventListener("focus", onWake);
      window.removeEventListener("blur", markHidden);
      window.removeEventListener("pageshow", onWake);
      window.removeEventListener("memento_wake_stream", onWake);
      window.removeEventListener(APP_BACKGROUND_EVENT, markHidden);
      window.removeEventListener(APP_ACTIVE_EVENT, onWake);
    };
  }, [
    abortRef,
    activeConversationId,
    activeConversationIdRef,
    activeRunCursorRef,
    attachRunRef,
    getAskCache,
    kickStreamRef,
    lastStreamActivityRef,
    lastWakeAtRef,
    loadConversationRef,
    loadConversations,
    onConversationFileSyncedRef,
    pendingScrollToBottomRef,
    postNativeLiveActivityRef,
    scrollConversationToBottom,
    setHasMoreTurns,
    setStreaming,
    setTotalTurns,
    setTurns,
    streamingRef,
    turnsRef,
    wakeCoalesceMs,
  ]);
}
