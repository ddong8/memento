import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { INJECTED_CLIENT_HELPERS } from "../src/lib/injected-client-helpers";
import { resolveKeyboardTransitionDurationMs } from "../src/lib/webview-bridge";

describe("mobile native shell smoothness optimizations", () => {
  it("resolveKeyboardTransitionDurationMs clamps keyboard transition durations cleanly and falls back safely", () => {
    expect(resolveKeyboardTransitionDurationMs(0)).toBe(220);
    expect(resolveKeyboardTransitionDurationMs(undefined)).toBe(220);
    expect(resolveKeyboardTransitionDurationMs(250)).toBe(250);
    expect(resolveKeyboardTransitionDurationMs(40)).toBe(150);
    expect(resolveKeyboardTransitionDurationMs(900)).toBe(340);
  });

  it("wires rAF-coalesced Fabric-safe iOS keyboard handling, static platform WebViewBlurHost, and pauses Android blur while TabBar is hidden", () => {
    const indexSrc = readFileSync(join(__dirname, "../src/app/index.tsx"), "utf8");
    const chromeSrc = readFileSync(join(__dirname, "../src/components/WebShellChrome.tsx"), "utf8");

    expect(indexSrc).toContain('const WebViewBlurHost = Platform.OS === "android" ? BlurTargetView : View;');
    expect(indexSrc).toContain("<WebViewBlurHost");
    expect(indexSrc).toContain("resolveKeyboardTransitionDurationMs");
    expect(indexSrc).toContain("scheduleIosKeyboardUpdate");
    expect(indexSrc).toContain("pullToRefreshEnabled={!isRemoteImmersive && false}");
    expect(indexSrc).not.toContain("LayoutAnimation");
    expect(chromeSrc).toContain('enabled={glassEnabled && (Platform.OS !== "android" || !tabBarHidden)}');
    expect(chromeSrc).toContain('blurTarget={Platform.OS === "android" && !tabBarHidden ? blurTargetRef : undefined}');
  });

  it("skips forced getComputedStyle on query-only history updates, coalesces pathname theme reads via rAF, and ignores non-meta head mutations", () => {
    const html: Record<string, unknown> = {
      nodeType: 1,
      classList: { add: () => undefined },
      getAttribute: () => null,
      appendChild: () => undefined,
      style: { setProperty: () => undefined },
    };
    let headQueryCount = 0;
    const headObservers: Array<{ cb: (muts?: Array<{ type: string; target?: { nodeName?: string }; addedNodes?: Array<{ nodeName?: string }> }>) => void }> = [];
    const doc: Record<string, unknown> = {
      documentElement: html,
      head: html,
      addEventListener: () => undefined,
      querySelector: () => null,
      querySelectorAll: () => {
        headQueryCount += 1;
        return [];
      },
      createElement: () => ({ setAttribute: () => undefined, style: {}, innerHTML: "", name: "", content: "" }),
    };

    class CaptureObserver {
      cb: (muts?: Array<{ type: string; target?: { nodeName?: string }; addedNodes?: Array<{ nodeName?: string }> }>) => void;
      target: unknown;
      constructor(cb: (muts?: Array<{ type: string; target?: { nodeName?: string }; addedNodes?: Array<{ nodeName?: string }> }>) => void) {
        this.cb = cb;
      }
      observe(target: unknown, opts?: { childList?: boolean }) {
        this.target = target;
        if (opts?.childList) headObservers.push(this);
      }
      disconnect() {}
    }

    const posted: Array<Record<string, unknown>> = [];
    const rafQueue: Array<() => void> = [];
    const getComputedStyleSpy = vi.fn(() => ({
      getPropertyValue: (k: string) => (k === "--aurora-bg" ? "#FFFFFF" : ""),
    }));
    const locationObj = { pathname: "/ask", search: "?id=conv-1" };
    const historyObj = {
      pushState: (_s: unknown, _t: string, url?: string) => {
        if (!url) return;
        const [p, q] = url.split("?");
        locationObj.pathname = p || locationObj.pathname;
        locationObj.search = q ? `?${q}` : "";
      },
      replaceState: (_s: unknown, _t: string, url?: string) => {
        if (!url) return;
        const [p, q] = url.split("?");
        locationObj.pathname = p || locationObj.pathname;
        locationObj.search = q ? `?${q}` : "";
      },
    };
    const win: Record<string, unknown> = {
      navigator: {},
      history: historyObj,
      location: locationObj,
      addEventListener: () => undefined,
      matchMedia: () => ({ matches: false, addEventListener: () => undefined }),
      getComputedStyle: getComputedStyleSpy,
      requestAnimationFrame: (cb: () => void) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
      ReactNativeWebView: { postMessage: (m: string) => posted.push(JSON.parse(m)) },
    };

    new Function(
      "document",
      "window",
      "MutationObserver",
      "history",
      "location",
      "localStorage",
      "navigator",
      "setTimeout",
      "requestAnimationFrame",
      "getComputedStyle",
      INJECTED_CLIENT_HELPERS,
    )(
      doc,
      win,
      CaptureObserver,
      win.history,
      win.location,
      { getItem: () => null, setItem: () => undefined },
      {},
      () => 0,
      win.requestAnimationFrame,
      getComputedStyleSpy,
    );

    const initialStyleCalls = getComputedStyleSpy.mock.calls.length;
    expect(initialStyleCalls).toBe(1);

    // 1) Switching conversations (?id=conv-2) on /ask posts route but triggers ZERO getComputedStyle calls
    historyObj.pushState(null, "", "/ask?id=conv-2");
    historyObj.replaceState(null, "", "/ask?id=conv-3");
    expect(getComputedStyleSpy.mock.calls.length).toBe(initialStyleCalls);
    expect(rafQueue).toHaveLength(0);

    // 2) Switching pathname (/ask -> /profile -> /daily) coalesces into a single rAF theme read
    historyObj.pushState(null, "", "/profile");
    historyObj.pushState(null, "", "/daily");
    expect(getComputedStyleSpy.mock.calls.length).toBe(initialStyleCalls);
    expect(rafQueue).toHaveLength(1);
    rafQueue.shift()!();
    expect(getComputedStyleSpy.mock.calls.length).toBe(initialStyleCalls + 1);

    // 3) Head MutationObserver ignores <title>/<style> updates and only re-checks viewport on <meta> changes
    expect(headObservers.length).toBeGreaterThanOrEqual(1);
    const beforeHeadQueries = headQueryCount;
    headObservers[0].cb([{ type: "childList", addedNodes: [{ nodeName: "TITLE" }, { nodeName: "STYLE" }] }]);
    expect(headQueryCount).toBe(beforeHeadQueries);
    headObservers[0].cb([{ type: "childList", addedNodes: [{ nodeName: "META" }] }]);
    expect(headQueryCount).toBe(beforeHeadQueries + 1);
  });
});
