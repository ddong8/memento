// @vitest-environment happy-dom
import React, { act, useEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/lib/i18n/zh-CN";
import {
  ActiveStreamingTurnStore,
  findWaitingQuestionInTurn,
} from "../src/components/ask/ActiveStreamingTurnBubble";
import { ActiveWaitingQuestionBanner } from "../src/components/ask/AskInputBanners";
import { AskEnvironmentToolbelt } from "../src/components/ask/AskEnvironmentToolbelt";
import {
  MediaInspectorProvider,
  useMediaInspector,
  type MediaItem,
} from "../src/components/viewers/MediaInspectorContext";
import { VideoPlayer } from "../src/components/viewers/VideoPlayer";
import { withTaskEvent } from "../src/lib/ask/run-events";
import type { Turn } from "../src/lib/ask/turns";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("Web perf, streaming UX, purity, and VideoPlayer cleanup regressions", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("ActiveWaitingQuestionBanner appears immediately on live kind=question event without re-rendering parent and hides when answered", async () => {
    const store = new ActiveStreamingTurnStore();
    const parentRenderLog: number[] = [];

    function AskShellHarness() {
      const bottomRef = useRef<HTMLDivElement | null>(null);
      useEffect(() => {
        parentRenderLog.push(1);
      });
      return (
        <div>
          <ActiveWaitingQuestionBanner
            store={store}
            staticWaitingQuestion={null}
            isZh={true}
            bottomRef={bottomRef}
          />
          <div ref={bottomRef} />
        </div>
      );
    }

    await act(async () => {
      root.render(<AskShellHarness />);
    });

    expect(parentRenderLog.length).toBe(1);
    expect(host.textContent).not.toContain("Agent 等待确认");

    // Normal streaming tokens must NOT trigger parent re-renders or show banner
    const baseTurn: Turn = {
      role: "assistant",
      content: "正在排查问题",
      toolCalls: [
        {
          id: "tc_1",
          name: "run_on_device",
          args: {},
          device_name: "mac-studio",
          result: { task_id: "task_42", status: "running", device_name: "mac-studio", events: [] },
        },
      ],
    };
    await act(async () => {
      store.set({ ...baseTurn, content: "正在排查问题..." });
    });
    expect(parentRenderLog.length).toBe(1);
    expect(host.textContent).not.toContain("Agent 等待确认");

    // Live kind=question waiting event arrives during streaming -> banner renders immediately!
    const waitingTurn = withTaskEvent(baseTurn, {
      type: "task_event",
      task_id: "task_42",
      event: {
        kind: "question",
        id: "q_1",
        status: "waiting",
        question: "是否继续执行数据库迁移？",
      } as never,
    });
    expect(findWaitingQuestionInTurn(waitingTurn)?.question.question).toBe("是否继续执行数据库迁移？");

    await act(async () => {
      store.set(waitingTurn);
    });
    expect(parentRenderLog.length).toBe(1);
    expect(host.textContent).toContain("Agent 等待确认");
    expect(host.textContent).toContain("是否继续执行数据库迁移？");

    // Once answered -> banner immediately disappears!
    const answeredTurn = withTaskEvent(waitingTurn, {
      type: "task_event",
      task_id: "task_42",
      event: {
        kind: "question",
        id: "q_1",
        status: "answered",
        answer: "确认执行",
      } as never,
    });
    await act(async () => {
      store.set(answeredTurn);
    });
    expect(parentRenderLog.length).toBe(1);
    expect(host.textContent).not.toContain("Agent 等待确认");
  });

  it("MediaInspectorContext updates existing media content immutably without in-place mutation", async () => {
    const inspectorHolder: { current: ReturnType<typeof useMediaInspector> } = { current: null };
    const snapshots: MediaItem[][] = [];

    function Probe() {
      const inspector = useMediaInspector();
      useEffect(() => {
        inspectorHolder.current = inspector;
        if (inspector) {
          snapshots.push(inspector.mediaList);
        }
      });
      return (
        <div data-testid="active-content">
          {inspector?.activeMedia?.content ?? ""}
        </div>
      );
    }

    await act(async () => {
      root.render(
        <MediaInspectorProvider>
          <Probe />
        </MediaInspectorProvider>,
      );
    });

    await act(async () => {
      inspectorHolder.current?.openMediaByUrl("/tmp/report.md", "report.md", "v1 content");
    });

    const firstList = snapshots[snapshots.length - 1]!;
    expect(firstList).toHaveLength(1);
    const originalItemRef = firstList[0]!;
    expect(originalItemRef.content).toBe("v1 content");

    // Updating the same URL with new content must create a NEW MediaItem object, leaving originalItemRef untouched
    await act(async () => {
      inspectorHolder.current?.openMediaByUrl("/tmp/report.md", "report.md", "v2 content");
    });

    const secondList = snapshots[snapshots.length - 1]!;
    expect(secondList).toHaveLength(1);
    expect(secondList[0]).not.toBe(originalItemRef);
    expect(originalItemRef.content).toBe("v1 content");
    expect(secondList[0]!.content).toBe("v2 content");
    expect(host.querySelector('[data-testid="active-content"]')?.textContent).toBe("v2 content");

    // Register a second item and verify next/prev/selectIndex navigation
    await act(async () => {
      inspectorHolder.current?.registerMedia({ url: "/tmp/chart.png", title: "chart.png", id: "media-2" });
    });
    await act(async () => {
      inspectorHolder.current?.nextMedia();
    });
    expect(inspectorHolder.current?.activeMedia?.id).toBe("media-2");
    await act(async () => {
      inspectorHolder.current?.prevMedia();
    });
    expect(inspectorHolder.current?.activeMedia?.url).toBe("/tmp/report.md");
  });

  it("VideoPlayer cleans up AudioContext, timers, subtitle AbortController + Blob URL on unmount and throttles timeupdate", async () => {
    vi.useFakeTimers();
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");

    const closeAudioCtx = vi.fn().mockResolvedValue(undefined);
    const connectGain = vi.fn();
    const connectSource = vi.fn();
    class FakeAudioContext {
      state = "running";
      destination = {};
      createMediaElementSource() {
        return { connect: connectSource };
      }
      createGain() {
        return { gain: { value: 1 }, connect: connectGain };
      }
      resume = vi.fn().mockResolvedValue(undefined);
      close = closeAudioCtx;
    }

    const origAudioContext = (window as unknown as { AudioContext?: unknown }).AudioContext;
    const origFetch = globalThis.fetch;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;

    let capturedSignal: AbortSignal | undefined;
    let resolveSubFetch: ((res: Response) => void) | null = null;
    const createObjSpy = vi.fn(() => "blob:subtitle-race-1");
    const revokeObjSpy = vi.fn();

    (window as unknown as { AudioContext?: unknown }).AudioContext = FakeAudioContext;
    URL.createObjectURL = createObjSpy;
    URL.revokeObjectURL = revokeObjSpy;
    globalThis.fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => {
        resolveSubFetch = resolve;
      });
    }) as unknown as typeof fetch;

    const pauseSpy = vi.fn();
    const loadSpy = vi.fn();
    window.HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    window.HTMLMediaElement.prototype.pause = pauseSpy;
    window.HTMLMediaElement.prototype.load = loadSpy;

    try {
      await act(async () => {
        root.render(
          <VideoPlayer
            src="https://example.com/demo.mp4"
            title="demo.mp4"
            subtitles="https://example.com/demo.vtt"
          />,
        );
      });

      expect(capturedSignal).toBeDefined();
      expect(capturedSignal?.aborted).toBe(false);

      // Enable audio boost to instantiate AudioContext and schedule flash timer
      const boostBtn = host.querySelector('button[aria-label*="音量增强"]') as HTMLButtonElement | null;
      expect(boostBtn).not.toBeNull();
      await act(async () => {
        boostBtn?.click();
      });

      // Verify timeupdate is throttled to ~250ms while seeked updates immediately
      const video = host.querySelector("video") as HTMLVideoElement;
      expect(video).not.toBeNull();
      Object.defineProperty(video, "duration", { configurable: true, value: 120 });
      Object.defineProperty(video, "paused", { configurable: true, value: false });
      Object.defineProperty(video, "ended", { configurable: true, value: false });

      const timeStampEl = () => host.querySelector("div.text-\\[11px\\].font-mono")?.textContent || "";

      vi.setSystemTime(new Date("2026-12-12T10:00:00.000Z"));
      await act(async () => {
        video.currentTime = 10;
        video.dispatchEvent(new Event("timeupdate"));
      });
      expect(timeStampEl()).toContain("00:10");

      // 80ms later: throttled (still displays 00:10)
      vi.advanceTimersByTime(80);
      await act(async () => {
        video.currentTime = 15;
        video.dispatchEvent(new Event("timeupdate"));
      });
      expect(timeStampEl()).toContain("00:10");

      // After >=250ms: updates to 00:20
      vi.advanceTimersByTime(200);
      await act(async () => {
        video.currentTime = 20;
        video.dispatchEvent(new Event("timeupdate"));
      });
      expect(timeStampEl()).toContain("00:20");

      // Explicit seek updates immediately even 10ms after previous timeupdate
      vi.advanceTimersByTime(10);
      await act(async () => {
        video.currentTime = 45;
        video.dispatchEvent(new Event("seeked"));
      });
      expect(timeStampEl()).toContain("00:45");

      // Unmount while subtitle fetch is still pending and flash timer is active
      clearTimeoutSpy.mockClear();
      await act(async () => {
        root.unmount();
      });

      expect(capturedSignal?.aborted).toBe(true);
      expect(closeAudioCtx).toHaveBeenCalledTimes(1);
      expect(clearTimeoutSpy).toHaveBeenCalled();
      expect(pauseSpy).toHaveBeenCalled();
      expect(loadSpy).toHaveBeenCalled();

      // Even if a late subtitle fetch resolves after unmount, no Blob URL is leaked
      await act(async () => {
        resolveSubFetch?.(
          new Response("WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n你好", { status: 200 }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      if (createObjSpy.mock.calls.length > 0) {
        expect(revokeObjSpy).toHaveBeenCalledWith("blob:subtitle-race-1");
      }
    } finally {
      (window as unknown as { AudioContext?: unknown }).AudioContext = origAudioContext;
      globalThis.fetch = origFetch;
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it("enforces runtime guards for lazy loading, conditional mounts, memoization, and 100dvh layout", async () => {
    // 1) AskEnvironmentToolbelt is wrapped in React.memo to isolate streaming re-renders
    expect((AskEnvironmentToolbelt as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for("react.memo"));

    // 2) VideoPlayer injects 100dvh fullscreen CSS (not 100vh that clips under mobile URL bars)
    await act(async () => {
      root.render(<VideoPlayer src="https://example.com/demo.mp4" title="demo.mp4" />);
    });
    const styleText = Array.from(host.querySelectorAll("style"))
      .map((s) => s.textContent || "")
      .join("\n");
    expect(styleText).toContain("height: 100dvh !important;");
    expect(styleText).toContain("max-height: 100dvh !important;");

    // 3) MarkdownViewer, StudioPage, and PersonaPage do NOT statically pull in heavy MediaPreview/Studio/Avatar modules
    vi.resetModules();
    const poison = (name: string) => () => {
      throw new Error(`Forbidden eager static import: ${name}`);
    };
    vi.doMock("@/components/viewers/MediaPreview", poison("MediaPreview"));
    vi.doMock("@/components/studio/StudioComputePanel", poison("StudioComputePanel"));
    vi.doMock("@/components/studio/StudioPublishPanel", poison("StudioPublishPanel"));
    vi.doMock("@/components/persona/AvatarOnboardingModal", poison("AvatarOnboardingModal"));

    try {
      const mdMod = await import("@/components/viewers/MarkdownViewer");
      expect(mdMod.default).toBeTruthy();

      const studioMod = await import("@/app/studio/page");
      expect(typeof studioMod.default).toBe("function");

      const personaMod = await import("@/app/memory/persona/page");
      expect(typeof personaMod.default).toBe("function");
    } finally {
      vi.doUnmock("@/components/viewers/MediaPreview");
      vi.doUnmock("@/components/studio/StudioComputePanel");
      vi.doUnmock("@/components/studio/StudioPublishPanel");
      vi.doUnmock("@/components/persona/AvatarOnboardingModal");
    }

    // 4) ConversationViewer uses 100dvh height and only mounts MediaInspectorPanel when inspector is active
    vi.resetModules();
    const inspectorMounted = vi.fn();
    vi.doMock("@/components/viewers/MediaInspectorPanel", () => ({
      MediaInspectorPanel: () => {
        inspectorMounted();
        return <div data-testid="mounted-inspector" />;
      },
    }));
    vi.doMock("@/lib/api-client", () => ({
      api: {
        getMessages: vi.fn(async () => ({ messages: [], has_more: false })),
      },
    }));
    try {
      const { default: ConversationViewer } = await import("@/components/viewers/ConversationViewer");
      await act(async () => {
        root.render(<ConversationViewer documentId="doc-1" totalMessages={0} />);
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(host.innerHTML).toContain("h-[calc(100dvh-8rem)]");
      expect(inspectorMounted).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("@/components/viewers/MediaInspectorPanel");
      vi.doUnmock("@/lib/api-client");
    }
  });
});
