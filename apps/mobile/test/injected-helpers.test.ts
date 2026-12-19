import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { INJECTED_CLIENT_HELPERS, tabBarInsetScript, VIEWPORT_META_CONTENT } from "../src/lib/injected-client-helpers";

const indexSrc = readFileSync(join(__dirname, "../src/app/index.tsx"), "utf8");
const helpersModSrc = readFileSync(join(__dirname, "../src/lib/injected-client-helpers.ts"), "utf8");

/** The document-start helper script, as the web view receives it. */
function helperScript(): string {
  return INJECTED_CLIENT_HELPERS;
}

describe("native shell helpers injected into the web view", () => {
  it("wait for <html> instead of throwing when Android runs them before it exists", () => {
    const html = {
      classes: new Set<string>(),
      classList: { add: (...c: string[]) => c.forEach((x) => html.classes.add(x)) },
      getAttribute: () => null,
      appendChild: () => undefined,
      style: { setProperty: () => undefined },
    };
    const doc: Record<string, unknown> = {
      documentElement: null,
      head: null,
      addEventListener: () => undefined,
      querySelector: () => null,
      createElement: () => ({ setAttribute: () => undefined, style: {} }),
    };
    const observers: Array<{ cb: (m: unknown[], o: unknown) => void; off?: boolean }> = [];
    class FakeObserver {
      cb: (m: unknown[], o: unknown) => void;
      off?: boolean;
      constructor(cb: (m: unknown[], o: unknown) => void) {
        this.cb = cb;
        observers.push(this);
      }
      observe() {}
      disconnect() {
        this.off = true;
      }
    }
    const win: Record<string, unknown> = {
      navigator: {},
      history: { pushState: () => undefined, replaceState: () => undefined },
      location: { pathname: "/ask", search: "" },
      addEventListener: () => undefined,
      matchMedia: () => ({ matches: false, addEventListener: () => undefined }),
      ReactNativeWebView: { postMessage: () => undefined },
    };
    const run = new Function(
      "document", "window", "MutationObserver", "history", "location", "localStorage", "navigator", "setTimeout", "requestAnimationFrame",
      helperScript(),
    );
    expect(() =>
      run(doc, win, FakeObserver, win.history, win.location, { getItem: () => null, setItem: () => undefined }, {}, () => 0, () => 0),
    ).not.toThrow();
    expect(win.__memento_native_helpers_installed).toBeFalsy();

    doc.documentElement = html;
    doc.head = html;
    observers[0].cb([], observers[0]);
    expect([...html.classes].sort()).toEqual(["memento-glass-tabbar", "memento-native-shell"]);
    expect(win.__memento_native_helpers_installed).toBe(true);
    expect(observers[0].off).toBe(true);
  });

  it("re-mark <html> and publish the tab bar layout whenever it changes, and keeps injected JS extracted out of index.tsx", () => {
    const script = tabBarInsetScript({ inset: 76, compact: false, side: 0, bottom: 8 });
    expect(script).toContain('h.classList.add("memento-native-shell","memento-glass-tabbar");h.classList.toggle("memento-tabbar-compact"');
    expect(script).toContain('h.style.setProperty("--memento-tabbar-side"');
    expect(script).toContain('h.style.setProperty("--memento-tabbar-bottom"');
    expect(script).toContain("window.__memento_tabbar_compact=");
    expect(helpersModSrc).not.toContain('document.documentElement.style.setProperty("--memento-tabbar-inset"');
    // Inline JS blob is extracted from index.tsx into src/lib/injected-client-helpers.ts
    expect(indexSrc).toContain('from "../lib/injected-client-helpers"');
    expect(indexSrc).not.toContain("const INJECTED_CLIENT_HELPERS = `");
    expect(indexSrc).not.toContain("user-scalable=no");
  });

  it("keeps the bottom tab bar permanently full-width while scrolling (never emits tabbar_compact)", () => {
    const listeners: Record<string, (e: { target: unknown }) => void> = {};
    const html: Record<string, unknown> = {
      nodeType: 1,
      classList: { add: () => undefined },
      getAttribute: () => null,
      appendChild: () => undefined,
      style: { setProperty: () => undefined },
    };
    const doc: Record<string, unknown> = {
      documentElement: html,
      head: html,
      addEventListener: (type: string, fn: (e: { target: unknown }) => void) => (listeners[type] = fn),
      querySelector: () => null,
      createElement: () => ({ setAttribute: () => undefined, style: {} }),
    };
    const posted: Array<{ type: string; compact?: boolean }> = [];
    const win: Record<string, unknown> = {
      innerHeight: 800,
      navigator: {},
      history: { pushState: () => undefined, replaceState: () => undefined },
      location: { pathname: "/ask", search: "" },
      addEventListener: () => undefined,
      matchMedia: () => ({ matches: false, addEventListener: () => undefined }),
      ReactNativeWebView: { postMessage: (m: string) => posted.push(JSON.parse(m)) },
    };
    class NoopObserver {
      observe() {}
      disconnect() {}
    }
    new Function(
      "document", "window", "MutationObserver", "history", "location", "localStorage", "navigator", "setTimeout", "requestAnimationFrame", "getComputedStyle",
      helperScript(),
    )(doc, win, NoopObserver, win.history, win.location, { getItem: () => null, setItem: () => undefined }, {}, () => 0, () => 0,
      () => ({ getPropertyValue: () => "1" }));

    expect(listeners.scroll).toBeUndefined();
    expect(posted.filter((m) => m.type === "tabbar_compact")).toEqual([]);
  });

  it("forwards window.alert to native alert bridge, syncs data-overlay, and configures accessible viewport without locking user zoom", () => {
    const attrs = new Map<string, string>();
    const injectedStyles: Array<{ innerHTML?: string }> = [];
    const createdElements: Array<{ tag: string; name?: string; content?: string; innerHTML?: string }> = [];
    const html: Record<string, unknown> = {
      nodeType: 1,
      classList: { add: () => undefined },
      getAttribute: (k: string) => attrs.get(k) ?? null,
      appendChild: (el: { innerHTML?: string }) => injectedStyles.push(el),
      style: { setProperty: () => undefined },
    };
    const doc: Record<string, unknown> = {
      documentElement: html,
      head: html,
      addEventListener: () => undefined,
      querySelector: () => null,
      createElement: (tag: string) => {
        const el = { tag, setAttribute: () => undefined, style: {}, innerHTML: "", name: "", content: "" };
        createdElements.push(el);
        return el;
      },
    };
    const posted: Array<Record<string, unknown>> = [];
    const observers: Array<{ cb: () => void }> = [];
    class CaptureObserver {
      cb: () => void;
      constructor(cb: () => void) {
        this.cb = cb;
        observers.push(this);
      }
      observe() {}
      disconnect() {}
    }
    const win: Record<string, unknown> = {
      innerHeight: 800,
      navigator: {},
      history: { pushState: () => undefined, replaceState: () => undefined },
      location: { pathname: "/ask", search: "" },
      addEventListener: () => undefined,
      matchMedia: () => ({ matches: false, addEventListener: () => undefined }),
      ReactNativeWebView: { postMessage: (m: string) => posted.push(JSON.parse(m)) },
    };

    new Function(
      "document", "window", "MutationObserver", "history", "location", "localStorage", "navigator", "setTimeout", "requestAnimationFrame", "getComputedStyle",
      helperScript(),
    )(doc, win, CaptureObserver, win.history, win.location, { getItem: () => null, setItem: () => undefined }, {}, () => 0, () => 0,
      () => ({ getPropertyValue: () => "" }));

    // window.alert sends type: "alert" (never swallowed by denied notification permissions)
    (win.alert as (msg: string) => void)("配置已保存");
    expect(posted).toContainEqual({ type: "alert", title: "Memento 提示", body: "配置已保存" });

    // data-overlay attribute syncs overlay darkening state
    attrs.set("data-overlay", "dark");
    observers.forEach((o) => o.cb());
    expect(posted).toContainEqual({ type: "overlay", active: true, dark: true });
    attrs.delete("data-overlay");
    observers.forEach((o) => o.cb());
    expect(posted).toContainEqual({ type: "overlay", active: false });

    // Viewport meta preserves safe-area coverage without disabling pinch-zoom (no user-scalable=no / maximum-scale=1.0)
    const viewportMeta = createdElements.find((el) => el.tag === "meta" && el.name === "viewport");
    expect(viewportMeta?.content).toBe(VIEWPORT_META_CONTENT);
    expect(viewportMeta?.content).not.toContain("user-scalable=no");
    expect(viewportMeta?.content).not.toContain("maximum-scale=1.0");
    expect(viewportMeta?.content).toContain("viewport-fit=cover");

    // Injected CSS avoids overriding compact code blocks and excludes data-compact-input
    const css = injectedStyles.map((s) => s.innerHTML || "").join("\n");
    expect(css).not.toContain("padding: 16px !important");
    expect(css).not.toContain("font-size: 13.5px !important");
    expect(css).toContain("data-compact-input");
    expect(css).toContain("data-compact-filter");
  });
});
