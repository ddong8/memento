// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import React, { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActiveStreamingTurnStore } from "../src/lib/ask/streaming-turn-store";
import {
  MOBILE_STREAM_FLUSH_INTERVAL_MS,
  useAskStreamingFlush,
} from "../src/hooks/ask/useAskStreamingFlush";
import { getIdlePrewarmRoutes } from "../src/components/layout/Sidebar";
import { PLATFORM_SCRIPT } from "../src/lib/platform-script";
import { shouldDismissDrawerSwipe } from "../src/lib/mobile-drawer-gesture";
import { computeRubberBandPull, SOFT_REFRESH_EVENT } from "../src/components/layout/MobilePullToRefresh";
import type { Turn } from "../src/lib/ask/turns";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const REPO_ROOT = path.resolve(__dirname, "../../..");
const readStatic = (rel: string) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8").replace(/\r\n/g, "\n");

describe("mobile smoothness optimizations (web)", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    document.documentElement.removeAttribute("data-client");
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    document.documentElement.removeAttribute("data-client");
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("prioritizes the 5 mobile bottom-tab routes during idle prewarm and excludes the active route", () => {
    expect(getIdlePrewarmRoutes(true, "/ask")).toEqual(["/memory", "/daily", "/inbox", "/profile"]);
    expect(getIdlePrewarmRoutes(true, "/daily?date=2027-01-01")).toEqual(["/ask", "/memory", "/inbox", "/profile"]);
    expect(getIdlePrewarmRoutes(false, "/ask")).toEqual(["/app", "/inbox", "/projects", "/memory"]);
  });

  it("coalesces non-urgent streaming flushes to MOBILE_STREAM_FLUSH_INTERVAL_MS on mobile while keeping immediate flushes synchronous", () => {
    vi.useFakeTimers();
    document.documentElement.setAttribute("data-client", "mobile");

    const store = new ActiveStreamingTurnStore();
    const published: string[] = [];
    store.subscribe((t) => {
      if (t) published.push(t.content);
    });

    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    let patchLastFn: ((fn: (turn: Turn) => Turn, immediate?: boolean) => void) | null = null;
    function Harness() {
      const turnsRef = useRef<Turn[]>([]);
      const storeRef = useRef(store);
      const streamingRef = useRef(true);
      const hiddenTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
      const { patchLast } = useAskStreamingFlush({
        turnsRef,
        streamingTurnStoreRef: storeRef,
        streamingRef,
        hiddenFlushTimerRef: hiddenTimerRef,
      });
      patchLastFn = patchLast;
      return null;
    }

    act(() => {
      root.render(React.createElement(Harness));
    });

    // First token publishes on the very next rAF immediately
    patchLastFn!((t) => ({ ...t, content: "A" }));
    expect(rafQueue).toHaveLength(1);
    rafQueue.shift()!(16);
    expect(published).toEqual(["A"]);

    // Subsequent tokens arriving within 40ms are coalesced instead of re-rendering at 120Hz
    vi.advanceTimersByTime(10);
    patchLastFn!((t) => ({ ...t, content: "AB" }));
    patchLastFn!((t) => ({ ...t, content: "ABC" }));
    expect(rafQueue).toHaveLength(0);
    expect(published).toEqual(["A"]);

    // After the remaining mobile throttle window elapses, a single rAF publishes the latest coalesced text
    vi.advanceTimersByTime(MOBILE_STREAM_FLUSH_INTERVAL_MS);
    expect(rafQueue).toHaveLength(1);
    rafQueue.shift()!(60);
    expect(published).toEqual(["A", "ABC"]);

    // Immediate flushes (tool calls / completion) always bypass mobile coalescing
    patchLastFn!((t) => ({ ...t, content: "ABCD!" }), true);
    expect(published).toEqual(["A", "ABC", "ABCD!"]);
  });

  it("removes real-time 18px header backdrop-filter resampling on mobile while preserving desktop frosted glass", () => {
    const css = readStatic("apps/web/src/app/globals.css");
    const mobileBlockStart = css.indexOf("/* Tablet & Mobile GPU / iOS Keyboard Optimization */");
    expect(mobileBlockStart).toBeGreaterThan(-1);
    const mobileSection = css.slice(mobileBlockStart, mobileBlockStart + 1400);
    expect(mobileSection).not.toContain("blur(18px)");
    expect(mobileSection).toContain('html[data-glass="on"] .memento-header-bar');
    expect(mobileSection).toContain("backdrop-filter: none;");
    // Desktop vibrancy stays intact
    expect(css).toContain("backdrop-filter: blur(22px) saturate(175%);");
  });

  it("wraps clientPush/navigate route pushes in React startTransition for non-blocking mobile taps", () => {
    const layoutSrc = readStatic("apps/web/src/app/client-layout.tsx");
    expect(layoutSrc).toContain("startTransition");
    expect(layoutSrc).toMatch(/const clientPush = [\s\S]*?startTransition\(\(\) => \{\s*router\.push\(safePath\);/);
  });

  it("deduplicates head MutationObserver when native helpers are already installed and ignores non-meta head mutations", () => {
    const makeEnv = (nativeHelpersInstalled: boolean) => {
      let queryCalls = 0;
      const observers: Array<{ cb: (muts?: Array<{ type: string; target?: { nodeName?: string }; addedNodes?: Array<{ nodeName?: string }> }>) => void }> = [];
      class FakeObserver {
        cb: (muts?: Array<{ type: string; target?: { nodeName?: string }; addedNodes?: Array<{ nodeName?: string }> }>) => void;
        constructor(cb: (muts?: Array<{ type: string; target?: { nodeName?: string }; addedNodes?: Array<{ nodeName?: string }> }>) => void) {
          this.cb = cb;
          observers.push(this);
        }
        observe() {}
        disconnect() {}
      }
      const fakeDoc = {
        head: {},
        documentElement: {
          setAttribute: () => undefined,
          getAttribute: () => null,
          classList: { add: () => undefined },
        },
        querySelectorAll: () => {
          queryCalls += 1;
          return [];
        },
        addEventListener: () => undefined,
      };
      const fakeWin: Record<string, unknown> = {
        addEventListener: () => undefined,
        __memento_native_helpers_installed: nativeHelpersInstalled,
      };
      new Function("document", "navigator", "window", "MutationObserver", PLATFORM_SCRIPT)(
        fakeDoc,
        { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) MementoMobile/1.0.314", maxTouchPoints: 5 },
        fakeWin,
        FakeObserver,
      );
      return { observers, getQueryCalls: () => queryCalls };
    };

    // When native shell helpers already installed their observer, PLATFORM_SCRIPT runs one initial lockVp() and registers 0 duplicate observers
    const withNative = makeEnv(true);
    expect(withNative.observers).toHaveLength(0);
    expect(withNative.getQueryCalls()).toBe(1);

    // Without native shell helpers, head observer ignores <title>/<style>/<link> mutations and only runs on <meta> changes
    const withoutNative = makeEnv(false);
    expect(withoutNative.observers).toHaveLength(1);
    const initialCalls = withoutNative.getQueryCalls();
    withoutNative.observers[0].cb([{ type: "childList", addedNodes: [{ nodeName: "STYLE" }, { nodeName: "LINK" }] }]);
    expect(withoutNative.getQueryCalls()).toBe(initialCalls);
    withoutNative.observers[0].cb([{ type: "childList", addedNodes: [{ nodeName: "META" }] }]);
    expect(withoutNative.getQueryCalls()).toBe(initialCalls + 1);
  });

  it("dismisses mobile keyboard on send, supports finger-tracking drawer swipe dismissal, and wires in-page soft pull-to-refresh", () => {
    // 1) Pure swipe-to-dismiss decision helper (distance >= 28% OR flick velocity >= 0.45 px/ms)
    expect(shouldDismissDrawerSwipe({ dragPx: 40, panelWidth: 360, velocityPxPerMs: 0.1 })).toBe(false);
    expect(shouldDismissDrawerSwipe({ dragPx: 110, panelWidth: 360, velocityPxPerMs: 0.1 })).toBe(true);
    expect(shouldDismissDrawerSwipe({ dragPx: 48, panelWidth: 360, velocityPxPerMs: 0.6 })).toBe(true);
    expect(shouldDismissDrawerSwipe({ dragPx: 20, panelWidth: 360, velocityPxPerMs: 0.9 })).toBe(false);

    // 2) Rubber-band pull curve stays bounded & monotonic
    expect(computeRubberBandPull(0)).toBe(0);
    expect(computeRubberBandPull(-10)).toBe(0);
    expect(computeRubberBandPull(100)).toBe(48);
    expect(computeRubberBandPull(500)).toBe(84);

    // 3) Static contract checks: AskComposer blurs on mobile send, drawers wire useDrawerSwipeDismiss, pages listen for SOFT_REFRESH_EVENT
    const composerSrc = readStatic("apps/web/src/components/ask/AskComposer.tsx");
    expect(composerSrc).toContain("textareaRef.current?.blur()");
    expect(readStatic("apps/web/src/components/ask/HistoryDrawer.tsx")).toContain("useDrawerSwipeDismiss");
    expect(readStatic("apps/web/src/components/layout/Sidebar.tsx")).toContain("useDrawerSwipeDismiss");
    expect(readStatic("apps/web/src/components/layout/AuthenticatedAppShell.tsx")).toContain("MobilePullToRefresh");
    expect(readStatic("apps/web/src/app/daily/DailyClient.tsx")).toContain("SOFT_REFRESH_EVENT");
    expect(readStatic("apps/web/src/app/inbox/InboxClient.tsx")).toContain("SOFT_REFRESH_EVENT");
    expect(readStatic("apps/web/src/app/profile/page.tsx")).toContain("SOFT_REFRESH_EVENT");
    expect(SOFT_REFRESH_EVENT).toBe("memento:soft-refresh");
  });
});
