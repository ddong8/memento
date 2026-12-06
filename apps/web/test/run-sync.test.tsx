// @vitest-environment happy-dom
import { act, useCallback, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AskConversationDetail, AskRunSummary } from "@/lib/api-client";

const mocks = vi.hoisted(() => ({
  listAskRuns: vi.fn<(...args: unknown[]) => Promise<AskRunSummary[]>>(),
  cancelAskRun: vi.fn(),
  getAskConversation: vi.fn<(...args: unknown[]) => Promise<AskConversationDetail>>(),
  getAskRunStatus: vi.fn(),
  forgetRunStatus: vi.fn(),
  invalidateApiCache: vi.fn(),
  liveListeners: new Map<string, Set<(e: { type: string; data: Record<string, unknown> }) => void>>(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/memory",
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/api-client", () => ({
  api: {
    listAskRuns: (...args: unknown[]) => mocks.listAskRuns(...args),
    cancelAskRun: (...args: unknown[]) => mocks.cancelAskRun(...args),
    getAskConversation: (...args: unknown[]) => mocks.getAskConversation(...args),
    getAskRunStatus: (...args: unknown[]) => mocks.getAskRunStatus(...args),
  },
  forgetRunStatus: (...args: unknown[]) => mocks.forgetRunStatus(...args),
  invalidateApiCache: (...args: unknown[]) => mocks.invalidateApiCache(...args),
}));
vi.mock("@/lib/sidebar-context", () => ({ useSidebar: () => ({ collapsed: false }) }));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { id: "u" }, token: "t" }) }));
vi.mock("@/lib/native-notify", () => ({ sendLocalNotification: vi.fn() }));
vi.mock("@/lib/live-events", () => ({
  onLiveEvent: (type: string, cb: (e: { type: string; data: Record<string, unknown> }) => void) => {
    let set = mocks.liveListeners.get(type);
    if (!set) {
      set = new Set();
      mocks.liveListeners.set(type, set);
    }
    set.add(cb);
    return () => set?.delete(cb);
  },
  onLiveStatus: () => () => {},
  useLiveConnected: () => true,
  isLiveConnected: () => true,
}));

import ActiveRunsMonitor from "../src/components/agent/ActiveRunsMonitor";
import { useAskRunWatchdog } from "../src/hooks/ask/useAskRunWatchdog";
import type { Turn } from "../src/lib/ask/turns";
import {
  clearAllRunningTurnSnapshots,
  clearRunningTurnSnapshot,
  matchRunningTurnSnapshot,
  saveRunningTurnSnapshot,
} from "../src/lib/ask/run-snapshot";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function emitLive(type: string, data: Record<string, unknown>) {
  for (const cb of mocks.liveListeners.get(type) ?? []) {
    cb({ type, data });
  }
}

describe("ActiveRunsMonitor resume and new-run sync", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.liveListeners.clear();
    mocks.listAskRuns.mockReset();
    mocks.forgetRunStatus.mockReset();
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("does not suppress a genuinely newer run started right after memento_ask_done on the same conversation", async () => {
    const baseSec = Math.floor(Date.now() / 1000);
    const firstRun: AskRunSummary = {
      conversation_id: "conv-1",
      title: "第一轮",
      question: "第一轮",
      device_name: "mac",
      started_at: baseSec - 30,
      elapsed_seconds: 30,
      done: false,
      cancelled: false,
      failed: false,
      events: 1,
    };
    mocks.listAskRuns.mockResolvedValue([firstRun]);

    await act(async () => {
      root.render(<ActiveRunsMonitor />);
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(container.querySelector('[data-testid="active-runs-chip"]')).not.toBeNull();

    // First run finishes locally
    const finishedNowSec = Math.floor(Date.now() / 1000);
    const secondRun: AskRunSummary = {
      ...firstRun,
      title: "第二轮",
      question: "第二轮",
      started_at: finishedNowSec + 1,
      elapsed_seconds: 1,
      done: false,
    };
    mocks.listAskRuns.mockResolvedValue([secondRun]);

    await act(async () => {
      window.dispatchEvent(new CustomEvent("memento_ask_done", { detail: { conversation_id: "conv-1" } }));
      // Advance past the 150ms deferred fetch; previously locallyFinishedMapRef suppressed conv-1 for 60s
      await vi.advanceTimersByTimeAsync(250);
    });

    // The brand-new run on conv-1 must be visible right away
    expect(container.querySelector('[data-testid="active-runs-chip"]')).not.toBeNull();

    // Also verify an ask_run { done: false } push clears local suppression even for an earlier started_at
    const earlierRun: AskRunSummary = {
      ...firstRun,
      started_at: finishedNowSec - 120,
      done: false,
    };
    mocks.listAskRuns.mockResolvedValue([earlierRun]);
    await act(async () => {
      window.dispatchEvent(new CustomEvent("memento_ask_done", { detail: { conversation_id: "conv-1" } }));
      emitLive("ask_run", { conversation_id: "conv-1", done: false });
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(container.querySelector('[data-testid="active-runs-chip"]')).not.toBeNull();
  });

  it("broadcasts memento_active_runs_update when waking via memento_wake_stream so HistoryDrawer stays in sync", async () => {
    const baseSec = Math.floor(Date.now() / 1000);
    mocks.listAskRuns.mockResolvedValueOnce([]);

    const updates: string[][] = [];
    const onUpdate = (e: Event) => {
      const ids = (e as CustomEvent<{ conversation_ids?: string[] }>).detail?.conversation_ids;
      if (Array.isArray(ids)) updates.push(ids);
    };
    window.addEventListener("memento_active_runs_update", onUpdate);

    try {
      await act(async () => {
        root.render(<ActiveRunsMonitor />);
        await vi.advanceTimersByTimeAsync(20);
      });
      expect(updates.at(-1)).toEqual([]);

      // While user was away, conv-2 started running on another device
      mocks.listAskRuns.mockResolvedValueOnce([
        {
          conversation_id: "conv-2",
          title: "后台新任务",
          question: "后台新任务",
          device_name: "mac",
          started_at: baseSec,
          elapsed_seconds: 5,
          done: false,
          cancelled: false,
          failed: false,
          events: 1,
        },
      ]);

      await act(async () => {
        window.dispatchEvent(new CustomEvent("memento_wake_stream", { detail: { force: true } }));
        await vi.advanceTimersByTimeAsync(20);
      });

      expect(updates.at(-1)).toEqual(["conv-2"]);
      expect(container.querySelector('[data-testid="active-runs-chip"]')).not.toBeNull();
    } finally {
      window.removeEventListener("memento_active_runs_update", onUpdate);
    }
  });
});

describe("running turn snapshot zero-replay cache", () => {
  beforeEach(() => {
    clearAllRunningTurnSnapshots();
  });

  afterEach(() => {
    clearAllRunningTurnSnapshots();
  });

  it("matches the same live run for incremental after=lastId resume and rejects new or truncated runs", () => {
    const t0 = 1_796_440_000;
    saveRunningTurnSnapshot({
      convId: "conv-long",
      startedAtSec: t0,
      lastId: 642,
      question: "分析长任务",
      userTurn: { role: "user", content: "分析长任务" },
      assistantTurn: { role: "assistant", content: "已完成前半部分", thinking: "思考中", toolCalls: [] },
      nowMs: 100_000,
    });

    // Exact same run (with server events >= lastId): instant match
    const hit = matchRunningTurnSnapshot("conv-long", {
      question: "分析长任务",
      startedAtSec: t0 + 1,
      serverEvents: 660,
      nowMs: 105_000,
    });
    expect(hit).not.toBeNull();
    expect(hit!.lastId).toBe(642);
    expect(hit!.assistantTurn.content).toBe("已完成前半部分");

    // Brand-new run on same conversation (different startedAtSec): must not reuse stale snapshot
    expect(
      matchRunningTurnSnapshot("conv-long", {
        question: "分析长任务",
        startedAtSec: t0 + 120,
        serverEvents: 700,
        nowMs: 110_000,
      }),
    ).toBeNull();

    // Server reports fewer events than cached lastId: fall back to full replay from 0
    expect(
      matchRunningTurnSnapshot("conv-long", {
        question: "分析长任务",
        startedAtSec: t0,
        serverEvents: 10,
        nowMs: 105_000,
      }),
    ).toBeNull();

    // Expired after 30 minutes
    expect(
      matchRunningTurnSnapshot("conv-long", {
        question: "分析长任务",
        startedAtSec: t0,
        serverEvents: 700,
        nowMs: 100_000 + 31 * 60_000,
      }),
    ).toBeNull();
  });

  it("caps LRU at 8 conversations and clears explicitly on run end", () => {
    for (let i = 1; i <= 10; i++) {
      saveRunningTurnSnapshot({
        convId: `c-${i}`,
        startedAtSec: 1000 + i,
        lastId: i * 10,
        question: `q-${i}`,
        userTurn: { role: "user", content: `q-${i}` },
        assistantTurn: { role: "assistant", content: `a-${i}` },
        nowMs: 1000 + i,
      });
    }
    expect(matchRunningTurnSnapshot("c-1", { question: "q-1", startedAtSec: 1001, nowMs: 2000 })).toBeNull();
    expect(matchRunningTurnSnapshot("c-2", { question: "q-2", startedAtSec: 1002, nowMs: 2000 })).toBeNull();
    expect(matchRunningTurnSnapshot("c-10", { question: "q-10", startedAtSec: 1010, nowMs: 2000 })?.lastId).toBe(100);

    clearRunningTurnSnapshot("c-10");
    expect(matchRunningTurnSnapshot("c-10", { question: "q-10", startedAtSec: 1010, nowMs: 2000 })).toBeNull();
  });
});

function noopGetAskCache() {
  return null;
}

function WatchdogHarness({
  convId,
  initialTurns,
  onTurns,
  onAttach,
  onFileSynced,
}: {
  convId: string;
  initialTurns: Turn[];
  onTurns: (turns: Turn[]) => void;
  onAttach: (
    cid: string,
    question: string,
    baseTurns: Turn[],
    runImages?: string[],
    runStartedAt?: number | null,
    runEvents?: number | null,
  ) => Promise<void>;
  onFileSynced?: (toolId: string) => void;
}) {
  const activeConversationIdRef = useRef<string | null>(convId);
  const streamingRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const lastStreamActivityRef = useRef(0);
  const turnsRef = useRef<Turn[]>(initialTurns);
  const pendingScrollToBottomRef = useRef(false);
  const activeRunCursorRef = useRef(null);
  const lastWakeAtRef = useRef(0);
  const kickStreamRef = useRef<(() => void) | null>(null);
  const loadConversationRef = useRef(async () => {});
  const attachRunRef = useRef<typeof onAttach | null>(onAttach);
  const postNativeLiveActivityRef = useRef(null);
  const onConversationFileSyncedRef = useRef<((toolId: string) => void) | null>(onFileSynced ?? null);

  const setTurns = useCallback(
    (updater: Turn[] | ((prev: Turn[]) => Turn[])) => {
      const next = typeof updater === "function" ? updater(turnsRef.current) : updater;
      turnsRef.current = next;
      onTurns(next);
    },
    [onTurns],
  );
  const noop = useCallback(() => {}, []);

  useAskRunWatchdog({
    activeConversationId: convId,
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
    getAskCache: noopGetAskCache,
    setTurns,
    setStreaming: noop,
    setHasMoreTurns: noop,
    setTotalTurns: noop,
    scrollConversationToBottom: noop,
    loadConversations: noop,
    onConversationFileSyncedRef,
  });
  return null;
}

describe("useAskRunWatchdog idle-wake atomic active_run reuse", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mocks.liveListeners.clear();
    mocks.getAskConversation.mockReset();
    mocks.getAskRunStatus.mockReset();
    mocks.forgetRunStatus.mockReset();
    mocks.invalidateApiCache.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("wakes on an idle conversation with zero /run 404 probes and merges finished turns", async () => {
    const applied: Turn[][] = [];
    const onAttach = vi.fn<(...args: unknown[]) => Promise<void>>().mockResolvedValue(undefined);
    mocks.getAskConversation.mockResolvedValue({
      id: "conv-idle",
      title: "空闲会话",
      turns: [
        { role: "user", content: "q1" },
        { role: "assistant", content: "a1" },
      ],
      total_turns: 2,
      has_more: false,
      device_id: null,
      cwd: null,
      active_run: null,
      created_at: null,
      updated_at: null,
    });

    await act(async () => {
      root.render(
        <WatchdogHarness
          convId="conv-idle"
          initialTurns={[{ role: "user", content: "q1" }]}
          onTurns={(t) => applied.push(t)}
          onAttach={onAttach}
        />,
      );
    });

    await act(async () => {
      window.dispatchEvent(new CustomEvent("memento_wake_stream", { detail: { force: true } }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mocks.getAskConversation).toHaveBeenCalledTimes(1);
    expect(mocks.getAskConversation).toHaveBeenCalledWith("conv-idle", 40, { timeoutMs: 8000 });
    expect(mocks.getAskRunStatus).not.toHaveBeenCalled();
    expect(onAttach).not.toHaveBeenCalled();
    expect(applied.at(-1)?.map((t) => t.content)).toEqual(["q1", "a1"]);
  });

  it("attaches immediately via atomic active_run on idle wake without calling /run", async () => {
    const onAttach = vi.fn<(...args: unknown[]) => Promise<void>>().mockResolvedValue(undefined);
    mocks.getAskConversation.mockResolvedValue({
      id: "conv-started-elsewhere",
      title: "异地新任务",
      turns: [{ role: "user", content: "old" }],
      total_turns: 1,
      has_more: false,
      device_id: null,
      cwd: null,
      active_run: {
        conversation_id: "conv-started-elsewhere",
        title: "异地新任务",
        question: "从手机发起的问题",
        started_at: 1_796_440_000,
        elapsed_seconds: 3,
        done: false,
        cancelled: false,
        failed: false,
        events: 5,
      },
      created_at: null,
      updated_at: null,
    });

    await act(async () => {
      root.render(
        <WatchdogHarness
          convId="conv-started-elsewhere"
          initialTurns={[{ role: "user", content: "old" }]}
          onTurns={() => {}}
          onAttach={onAttach}
        />,
      );
    });

    await act(async () => {
      window.dispatchEvent(new CustomEvent("memento_wake_stream", { detail: { force: true } }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mocks.getAskConversation).toHaveBeenCalledTimes(1);
    expect(mocks.getAskRunStatus).not.toHaveBeenCalled();
    expect(onAttach).toHaveBeenCalledTimes(1);
    expect(onAttach).toHaveBeenCalledWith(
      "conv-started-elsewhere",
      "从手机发起的问题",
      [{ role: "user", content: "old" }],
      undefined,
      1_796_440_000,
      5,
    );
  });

  it("forwards conversation file_synced live events to onConversationFileSyncedRef and ignores non-conversation files", async () => {
    const syncedTools: string[] = [];
    const onAttach = vi.fn<(...args: unknown[]) => Promise<void>>().mockResolvedValue(undefined);
    await act(async () => {
      root.render(
        <WatchdogHarness
          convId="conv-live"
          initialTurns={[]}
          onTurns={() => {}}
          onAttach={onAttach}
          onFileSynced={(toolId) => syncedTools.push(toolId)}
        />,
      );
    });

    const listeners = mocks.liveListeners.get("file_synced");
    expect(listeners && listeners.size > 0).toBe(true);
    await act(async () => {
      listeners?.forEach((cb) => cb({ type: "file_synced", data: { category: "memory", tool_id: "claude_code" } }));
      listeners?.forEach((cb) => cb({ type: "file_synced", data: { category: "conversation", tool_id: "cursor" } }));
    });
    expect(syncedTools).toEqual(["cursor"]);
  });
});
