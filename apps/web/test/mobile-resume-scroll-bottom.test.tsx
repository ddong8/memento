// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAskScrollGestures } from "../src/hooks/ask/useAskScrollGestures";
import { useAskNavigation } from "../src/hooks/ask/useAskNavigation";
import { useAskRunWatchdog } from "../src/hooks/ask/useAskRunWatchdog";
import { api } from "../src/lib/api-client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.appendChild(host);
  window.history.replaceState(null, "", "/ask?id=conv-1");
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("mobile resume & Dynamic Island scroll-to-latest-answer behavior", () => {
  it("clears stuck touch state & userScrolledAway on memento_app_active and re-settles after async layout expansion", () => {
    let scrollHeight = 2000;
    const scrollEl = {
      scrollTop: 300,
      clientHeight: 600,
      get scrollHeight() {
        return scrollHeight;
      },
    } as unknown as HTMLDivElement;

    const chatScrollRef = { current: scrollEl };
    const userScrolledAwayRef = { current: true };
    const isUserInteractingRef = { current: true };
    const pendingScrollToBottomRef = { current: false };
    const streamingRef = { current: false };
    let handles: ReturnType<typeof useAskScrollGestures> | null = null;

    function Harness() {
      handles = useAskScrollGestures({
        chatScrollRef,
        userScrolledAwayRef,
        isUserInteractingRef,
        pendingScrollToBottomRef,
        streamingRef,
        turns: [{ role: "assistant", content: "hello" }],
        activeConversationId: "conv-1",
        getAskCache: () => null,
      });
      return null;
    }

    root = createRoot(host);
    act(() => root!.render(<Harness />));
    vi.runAllTimers();

    // Simulate user having scrolled up and OS dropping touchend during app switch
    scrollEl.scrollTop = 250;
    userScrolledAwayRef.current = true;
    isUserInteractingRef.current = true;

    act(() => {
      window.dispatchEvent(new Event("memento_app_active"));
    });

    expect(userScrolledAwayRef.current).toBe(false);
    expect(isUserInteractingRef.current).toBe(false);

    // Immediate rAF jump to latest bottom
    vi.advanceTimersByTime(20);
    expect(scrollEl.scrollTop).toBe(2000);

    // Lazy Markdown / image expands height at 250ms -> 320ms settle pass catches up
    scrollHeight = 2800;
    vi.advanceTimersByTime(320);
    expect(scrollEl.scrollTop).toBe(2800);

    // Once user starts touching to scroll up, remaining 600ms settle pass is cancelled
    act(() => {
      handles?.handleTouchStart({ touches: [{ clientY: 400 }] } as unknown as React.TouchEvent);
    });
    scrollEl.scrollTop = 1200;
    scrollHeight = 3200;
    vi.advanceTimersByTime(400);
    expect(scrollEl.scrollTop).toBe(1200);
  });

  it("forces scroll-to-bottom and propagates scrollToBottom wake flag when tapping Dynamic Island on an open chat", () => {
    const scrollConversationToBottom = vi.fn();
    const loadConversation = vi.fn();
    const pendingScrollToBottomRef = { current: false };
    const wakeDetails: Array<Record<string, unknown>> = [];
    const onWake = (e: Event) => {
      wakeDetails.push(((e as CustomEvent).detail ?? {}) as Record<string, unknown>);
    };
    window.addEventListener("memento_wake_stream", onWake);

    function Harness() {
      useAskNavigation({
        streamingRef: { current: true },
        abortRef: { current: new AbortController() },
        activeConversationIdRef: { current: "conv-1" },
        lastRestoredIdRef: { current: "conv-1" },
        pendingScrollToBottomRef,
        getAskCache: () => null,
        loadConversation,
        scrollConversationToBottom,
      });
      return null;
    }

    root = createRoot(host);
    act(() => root!.render(<Harness />));

    act(() => {
      window.__memento_navigate?.("/ask?id=conv-1&scroll=bottom");
    });

    window.removeEventListener("memento_wake_stream", onWake);
    expect(scrollConversationToBottom).toHaveBeenCalledWith(true, true);
    expect(pendingScrollToBottomRef.current).toBe(true);
    expect(wakeDetails).toEqual([{ force: true, scrollToBottom: true }]);
  });

  it("forces scroll-to-bottom in useAskRunWatchdog on memento_app_active even when turns are already up to date", async () => {
    const existingTurns = [
      { role: "user" as const, content: "hi" },
      { role: "assistant" as const, content: "latest answer" },
    ];
    vi.spyOn(api, "getAskConversation").mockResolvedValue({
      id: "conv-1",
      title: "test",
      turns: existingTurns,
      active_run: null,
      has_more: false,
      total_turns: 2,
    } as never);

    const scrollConversationToBottom = vi.fn();
    const pendingScrollToBottomRef = { current: false };

    function Harness() {
      useAskRunWatchdog({
        activeConversationId: "conv-1",
        activeConversationIdRef: { current: "conv-1" },
        streamingRef: { current: false },
        abortRef: { current: null },
        lastStreamActivityRef: { current: 0 },
        turnsRef: { current: existingTurns },
        pendingScrollToBottomRef,
        activeRunCursorRef: { current: null },
        lastWakeAtRef: { current: 0 },
        kickStreamRef: { current: null },
        loadConversationRef: { current: vi.fn() },
        attachRunRef: { current: null },
        postNativeLiveActivityRef: { current: null },
        getAskCache: () => null,
        setTurns: vi.fn(),
        setStreaming: vi.fn(),
        setHasMoreTurns: vi.fn(),
        setTotalTurns: vi.fn(),
        scrollConversationToBottom,
        loadConversations: vi.fn(),
      });
      return null;
    }

    root = createRoot(host);
    act(() => root!.render(<Harness />));

    await act(async () => {
      window.dispatchEvent(new Event("memento_app_active"));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(scrollConversationToBottom).toHaveBeenCalledWith(true, true);
    expect(pendingScrollToBottomRef.current).toBe(true);
  });
});
