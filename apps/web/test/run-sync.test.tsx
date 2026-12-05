// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AskRunSummary } from "@/lib/api-client";

const mocks = vi.hoisted(() => ({
  listAskRuns: vi.fn<(...args: unknown[]) => Promise<AskRunSummary[]>>(),
  cancelAskRun: vi.fn(),
  forgetRunStatus: vi.fn(),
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
  },
  forgetRunStatus: (...args: unknown[]) => mocks.forgetRunStatus(...args),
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
}));

import ActiveRunsMonitor from "../src/components/agent/ActiveRunsMonitor";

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
