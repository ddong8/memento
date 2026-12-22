// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isGroupedTopBarPath,
  isReactNativeSafeColor,
  resetThemeSyncStateForTests,
  ThemeProvider,
} from "../src/lib/theme-context";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("mobile adaptation v250 regressions", () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    resetThemeSyncStateForTests();
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    });
    document.documentElement.removeAttribute("data-route-surface");
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-skin");
    document.documentElement.classList.remove("memento-native-shell");
    host = document.createElement("div");
    document.body.appendChild(host);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    host.remove();
    delete (window as { ReactNativeWebView?: unknown }).ReactNativeWebView;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("rejects CSS Color 4 syntax (oklch/lab/color/color-mix) and only accepts RN-safe hex/rgb colors", () => {
    expect(isReactNativeSafeColor("#0066CC")).toBe(true);
    expect(isReactNativeSafeColor("#fff")).toBe(true);
    expect(isReactNativeSafeColor("rgba(0, 113, 227, 0.09)")).toBe(true);
    expect(isReactNativeSafeColor("rgb(28, 28, 30)")).toBe(true);
    expect(isReactNativeSafeColor("oklch(52.5% 0.195 256)")).toBe(false);
    expect(isReactNativeSafeColor("color(display-p3 0 0.4 0.8)")).toBe(false);
    expect(isReactNativeSafeColor("color-mix(in srgb, #0071E3 50%, #fff)")).toBe(false);
    expect(isReactNativeSafeColor("")).toBe(false);
  });

  it("classifies grouped vs canvas routes consistently with Header.tsx", () => {
    expect(isGroupedTopBarPath("/ask")).toBe(false);
    expect(isGroupedTopBarPath("/ask/123")).toBe(false);
    expect(isGroupedTopBarPath("/memory")).toBe(false);
    expect(isGroupedTopBarPath("/memory/persona")).toBe(false);
    expect(isGroupedTopBarPath("/skills")).toBe(false);
    expect(isGroupedTopBarPath("/")).toBe(false);
    expect(isGroupedTopBarPath("/daily")).toBe(true);
    expect(isGroupedTopBarPath("/inbox")).toBe(true);
    expect(isGroupedTopBarPath("/profile")).toBe(true);
    expect(isGroupedTopBarPath("/app")).toBe(true);
  });

  it("ThemeProvider never posts oklch() to ReactNativeWebView and syncs topBarBg per route surface", async () => {
    const posted: Array<Record<string, unknown>> = [];
    (window as { ReactNativeWebView?: { postMessage: (msg: string) => void } }).ReactNativeWebView = {
      postMessage: (msg: string) => posted.push(JSON.parse(msg) as Record<string, unknown>),
    };
    const origGetComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((el) => {
      const base = origGetComputedStyle(el);
      return new Proxy(base, {
        get(target, prop, receiver) {
          if (prop === "getPropertyValue") {
            return (name: string) => {
              if (name === "--aurora-accent") return "oklch(52.5% 0.195 256)";
              if (name === "--aurora-bg") return "#FFFFFF";
              if (name === "--aurora-bg-grouped") return "#F5F5F7";
              if (name === "--aurora-surface-solid") return "#FFFFFF";
              return target.getPropertyValue(name);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    });

    document.documentElement.setAttribute("data-route-surface", "canvas");
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <ThemeProvider>
          <div>child</div>
        </ThemeProvider>,
      );
    });

    expect(posted.length).toBeGreaterThanOrEqual(1);
    const first = posted[0]!;
    expect(first.accent).toBe("#0066CC");
    expect(String(first.accent)).not.toContain("oklch");
    expect(first.topBarBg).toBe("#FFFFFF");

    // Switching to a grouped page updates topBarBg to #F5F5F7 seamlessly
    await act(async () => {
      document.documentElement.setAttribute("data-route-surface", "grouped");
      window.dispatchEvent(new Event("memento_route_surface"));
    });

    const latest = posted.at(-1)!;
    expect(latest.topBarBg).toBe("#F5F5F7");
  });

  it("globals.css excludes html.memento-native-shell from Display P3 oklch() overrides and hides ActiveRunsMonitor when Ask more menu is open", () => {
    const css = fs.readFileSync(path.resolve(__dirname, "../src/app/globals.css"), "utf-8");
    const p3Start = css.indexOf("@media (color-gamut: p3)");
    expect(p3Start).toBeGreaterThan(-1);
    const p3End = css.indexOf("/* System High-Contrast", p3Start);
    const p3Section = css.slice(p3Start, p3End);
    expect(p3Section).not.toMatch(/(?:^|\n)\s*:root(?:\s*[,{[]|\[data-)/);
    expect(p3Section).toContain(":root:not(.memento-native-shell)");
    expect(css).toContain('body:has([data-ask-more-menu-open="true"]) .memento-active-runs-dock');
    expect(css).toContain(".memento-scroll-fade-x");
    expect(css).toContain(".memento-scroll-fade-right");
  });

  it("DailyClient uses --aurora-send-bg for hot heatmap tiles so dark-mode white text keeps high contrast", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../src/app/daily/DailyClient.tsx"), "utf-8");
    expect(src).toContain("var(--aurora-send-bg)");
    expect(src).not.toContain("color-mix(in oklch, var(--aurora-accent)");
  });
});
