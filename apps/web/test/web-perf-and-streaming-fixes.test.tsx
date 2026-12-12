// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import React, { act, useEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ActiveStreamingTurnStore,
  findWaitingQuestionInTurn,
} from "../src/components/ask/ActiveStreamingTurnBubble";
import { ActiveWaitingQuestionBanner } from "../src/components/ask/AskInputBanners";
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
      const boostBtn = host.querySelector('button[title*="BOOST"], button[title*="200%"]') as HTMLButtonElement | null;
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

  it("enforces source guards for lazy loading, conditional mounts, hidden-tab throttle, memoization, and 100dvh", () => {
    const srcRoot = path.resolve(__dirname, "../src");
    const read = (rel: string) => fs.readFileSync(path.join(srcRoot, rel), "utf8");

    const markdown = read("components/viewers/MarkdownViewer.tsx");
    expect(markdown).not.toContain('from "./MediaPreview"');
    expect(markdown).toContain('import("./VideoPlayer")');
    expect(markdown).toContain('import("./AudioPlayer")');

    const askPage = read("app/ask/page.tsx");
    expect(askPage).toContain("{quotaOpen && (");
    expect(askPage).toContain("<ConditionalMediaInspectorPanel />");
    expect(askPage).toContain("!inspector.isOpen && inspector.mediaList.length === 0");
    expect(askPage).toContain("hiddenFlushTimerRef");
    expect(askPage).toContain("visibilitychange");
    expect(askPage).toContain("<ActiveWaitingQuestionBanner");
    expect(askPage).toContain("const toolbeltActions = useMemo(");

    const toolbelt = read("components/ask/AskEnvironmentToolbelt.tsx");
    expect(toolbelt).toContain("export const AskEnvironmentToolbelt = memo(");

    const convViewer = read("components/viewers/ConversationViewer.tsx");
    expect(convViewer).toContain("h-[calc(100dvh-8rem)]");
    expect(convViewer).toContain("(inspector?.isOpen || (inspector?.mediaList.length ?? 0) > 0) && <MediaInspectorPanel />");

    const videoPlayer = read("components/viewers/VideoPlayer.tsx");
    expect(videoPlayer).toContain("height: 100dvh !important;");
    expect(videoPlayer).toContain("max-height: 100dvh !important;");

    const studioPage = read("app/studio/page.tsx");
    expect(studioPage).toContain('import("@/components/studio/StudioComputePanel")');
    expect(studioPage).toContain('import("@/components/studio/StudioPublishPanel")');
    expect(studioPage).toContain('import("@/components/viewers/VideoPlayer")');

    const personaPage = read("app/memory/persona/page.tsx");
    expect(personaPage).toContain('import("@/components/persona/AvatarOnboardingModal")');
    expect(personaPage).toContain("{isAvatarModalOpen && (");
  });
});
