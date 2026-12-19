// @vitest-environment happy-dom
import React, { act, useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AskStream } from "@memento/core";
import { ActiveStreamingTurnStore } from "../src/components/ask/ActiveStreamingTurnBubble";
import { useAskStreamRunner } from "../src/hooks/ask/useAskStreamRunner";
import {
  applyDoneToTurn,
  buildAskHistoryPayload,
  buildAttachTurns,
  computeAskPlaceholders,
  matchProjectByCwd,
  normalizeDeviceIdFromList,
  resolveQuestionForAttachments,
} from "../src/lib/ask/page-helpers";
import type { Turn } from "../src/lib/ask/turns";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("AskStream integration and ask/page.tsx slimdown guards", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("delegates Web SSE streaming directly to @memento/core AskStream and removes hand-rolled SSE loops from ask/page.tsx", async () => {
    const reconnectSpy = vi.fn();
    const detachSpy = vi.fn();

    const makeFakeStream = (onDone: () => void) => {
      const fake = {
        reconnect: reconnectSpy,
        detach: detachSpy,
        stop: vi.fn(),
        done: new Promise<void>((resolve) => {
          queueMicrotask(() => {
            onDone();
            resolve();
          });
        }),
      };
      return fake as unknown as AskStream;
    };

    const askSpy = vi.spyOn(AskStream, "ask").mockImplementation((_body, options) => {
      return makeFakeStream(() => {
        options.onEvent?.({ type: "conversation_id", id: "conv-stream-1", execution_mode: "claude" } as never, 1);
        options.onEvent?.({ type: "delta", content: "来自 AskStream 的回答" } as never, 2);
        options.onEvent?.({ type: "done", assistant_created_at: "2026-12-18T00:00:05.000Z" } as never, 3);
        options.onDone?.();
      });
    });

    const attachSpy = vi.spyOn(AskStream, "attach").mockImplementation((_convId, _after, options) => {
      return makeFakeStream(() => {
        options.onEvent?.({ type: "delta", content: "重连增量" } as never, 10);
        options.onEvent?.({ type: "done", assistant_created_at: "2026-12-18T00:00:08.000Z" } as never, 11);
        options.onDone?.();
      });
    });

    const runnerHolder: { current: ReturnType<typeof useAskStreamRunner> | null } = { current: null };
    const kickHolder: { current: (() => void) | null } = { current: null };
    const store = new ActiveStreamingTurnStore();
    const activeConvIds: Array<string | null> = [];
    const streamingChanges: boolean[] = [];

    function Harness() {
      const turnsRef = useRef<Turn[]>([
        { role: "user", content: "hi" },
        { role: "assistant", content: "" },
      ]);
      const streamingTurnStoreRef = useRef(store);
      const streamingRef = useRef(false);
      const abortRef = useRef<AbortController | null>(null);
      const kickStreamRef = useRef<(() => void) | null>(null);
      const lastStreamActivityRef = useRef(0);
      const activeRunCursorRef = useRef(null);
      const activeConversationIdRef = useRef<string | null>(null);
      const openedConvIdRef = useRef<string | null>(null);
      const hiddenUrlRef = useRef<string | null>(null);
      const lastSentQuestionRef = useRef("hi");
      const selectedProjectTitleRef = useRef("");
      const isUnmountedRef = useRef(false);
      const userCancelledRef = useRef(false);
      const pendingScrollToBottomRef = useRef(false);
      const noop = () => {};

      const runner = useAskStreamRunner({
        locale: "zh-CN",
        errorFallbackText: "请求失败",
        attachSyncStepLabel: "正在同步任务进度...",
        selectedDevice: "dev-mac",
        executionMode: "claude",
        selectedModel: "claude-sonnet-4-6",
        selectedEffort: "",
        cwd: "/repo",
        selectedProjectId: "",
        selectedSessionId: "",
        worktreeMode: false,
        codeDevice: "",
        turnsRef,
        streamingTurnStoreRef,
        streamingRef,
        abortRef,
        kickStreamRef,
        lastStreamActivityRef,
        activeRunCursorRef,
        activeConversationIdRef,
        openedConvIdRef,
        hiddenUrlRef,
        lastSentQuestionRef,
        selectedProjectTitleRef,
        isUnmountedRef,
        userCancelledRef,
        pendingScrollToBottomRef,
        getAskCache: () => null,
        replaceAskUrl: noop,
        patchLast: (fn) => {
          const cur = turnsRef.current[turnsRef.current.length - 1];
          if (cur) {
            const next = fn(cur);
            turnsRef.current = [...turnsRef.current.slice(0, -1), next];
            store.set(next);
          }
        },
        cancelScheduledTurnFlush: noop,
        setStaticTurns: noop,
        setStreaming: (v) => {
          if (typeof v === "boolean") streamingChanges.push(v);
        },
        setIsReconnecting: noop,
        setActiveConversationId: (v) => {
          if (typeof v === "string" || v === null) activeConvIds.push(v);
        },
        setAiContext: noop,
        setSelectedDevice: noop,
        setSelectedSessionId: noop,
        setCompactMode: noop,
        setBackgroundTasks: noop,
        setSessionCostTick: noop,
        normalizeDeviceId: (d) => d || "auto",
        persistCurrentConfig: noop,
        updateFollowUps: noop,
        postNativeLiveActivity: noop,
        scrollConversationToBottom: noop,
        loadConversations: noop,
      });

      useEffect(() => {
        runnerHolder.current = runner;
        kickHolder.current = () => kickStreamRef.current?.();
      }, [runner]);

      return null;
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(React.createElement(Harness));
      });

      // 1) New ask run delegates directly to AskStream.ask
      const ctrl = new AbortController();
      await act(async () => {
        const p = runnerHolder.current!.startAskStream(
          { question: "hi", execution_mode: "claude" } as never,
          { lastId: 0, convId: null, executionMode: "claude" },
          ctrl,
        );
        // Trigger manual kick -> delegates to streamRef.reconnect()
        kickHolder.current?.();
        await p;
      });

      expect(askSpy).toHaveBeenCalledTimes(1);
      expect(reconnectSpy).toHaveBeenCalledTimes(1);
      expect(activeConvIds).toContain("conv-stream-1");

      // 2) Mid-run reattach delegates directly to AskStream.attach
      await act(async () => {
        await runnerHolder.current!.attachRun(
          "conv-stream-1",
          "hi",
          [{ role: "user", content: "hi" }],
        );
      });
      expect(attachSpy).toHaveBeenCalledTimes(1);
      expect(streamingChanges).toContain(true);
      expect(streamingChanges[streamingChanges.length - 1]).toBe(false);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("extracts pure page helpers cleanly with exact semantics", () => {
    const devices = [
      { id: "db-1", device_id: "dev-mac", name: "MacBook-Pro.local (Darwin)", online: true },
    ] as Parameters<typeof normalizeDeviceIdFromList>[1];

    expect(normalizeDeviceIdFromList("MacBook-Pro", devices)).toBe("dev-mac");
    expect(normalizeDeviceIdFromList("auto", devices)).toBe("auto");

    const projects = [
      { id: "p1", title: "memento", slug: "memento", source_path: "/Users/dev/memento" },
    ] as Parameters<typeof matchProjectByCwd>[0];
    expect(matchProjectByCwd(projects, "/Users/dev/memento/")?.id).toBe("p1");

    expect(resolveQuestionForAttachments("", ["data:image/png;base64,abc"], [], "zh-CN")).toBe("请分析这张图片");
    expect(
      resolveQuestionForAttachments(
        "",
        [],
        [{ id: "a1", name: "spec.pdf", mime: "application/pdf", size: 10, kind: "document", url: "/x" }],
        "en-US",
      ),
    ).toBe("Please analyze attachment: spec.pdf");

    const history = buildAskHistoryPayload([
      { role: "user", content: "q1" },
      { role: "assistant", content: "err", error: true },
      { role: "assistant", content: "a1", toolCalls: [{ id: "tc1", name: "run", args: {}, result: { status: "succeeded", stdout: "x".repeat(3000) } }] },
    ]);
    expect(history).toHaveLength(2);
    expect(history[1]!.tool_calls?.[0]?.stdout?.length).toBe(2000);

    const attached = buildAttachTurns({
      baseTurns: [{ role: "user", content: "hi", created_at: "2026-12-18T00:00:00.000Z" }],
      question: "hi",
      cachedSnap: null,
      resolvedStartedAtMs: Date.parse("2026-12-18T00:00:00.000Z"),
    });
    expect(attached).toHaveLength(2);
    expect(attached[1]!.role).toBe("assistant");

    const finalized = applyDoneToTurn(
      {
        role: "assistant",
        content: "ok",
        started_at: "2026-12-18T00:00:00.000Z",
        toolCalls: [{ id: "tc1", name: "run", args: {}, result: { status: "queued" } }],
      },
      { assistant_created_at: "2026-12-18T00:00:05.000Z", cached: true },
    );
    expect(finalized.duration_ms).toBe(5000);
    expect(finalized.cached).toBe(true);
    expect(finalized.toolCalls?.[0]?.result?.status).toBe("succeeded");

    const placeholders = computeAskPlaceholders({
      executionMode: "claude",
      selectedDevice: "auto",
      isZh: true,
      labels: { placeholderAgent: "agent", placeholderAskOnly: "ask" },
    });
    expect(placeholders.placeholderText).toContain("Claude Code");
  });
});
