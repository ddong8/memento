import { describe, expect, it } from "vitest";
import {
  buildWebViewAuthBootstrapScript,
  INJECTED_CLIENT_HELPERS,
  NATIVE_SHELL_CSS,
  tabBarInsetScript,
  VIEWPORT_META_CONTENT,
} from "../src/lib/injected-client-helpers";

/** The document-start helper script, as the web view receives it. */
function helperScript(): string {
  return INJECTED_CLIENT_HELPERS;
}

describe("native shell helpers injected into the web view", () => {
  it("wait for <html> instead of throwing when Android runs them before it exists", () => {
    const cssProps = new Map<string, string>();
    const html = {
      classes: new Set<string>(),
      classList: { add: (...c: string[]) => c.forEach((x) => html.classes.add(x)) },
      getAttribute: () => null,
      appendChild: () => undefined,
      style: { setProperty: (k: string, v: string) => cssProps.set(k, v) },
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
      "document",
      "window",
      "MutationObserver",
      "history",
      "location",
      "localStorage",
      "navigator",
      "setTimeout",
      "requestAnimationFrame",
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
    // Bootstrap script does not write --memento-tabbar-inset; tabBarInsetScript owns dynamic layout vars.
    expect(cssProps.has("--memento-tabbar-inset")).toBe(false);
  });

  it("re-marks <html> and publishes exact CSS layout variables when tabBarInsetScript executes", () => {
    const classes = new Set<string>();
    const cssProps = new Map<string, string>();
    const html = {
      classList: {
        add: (...c: string[]) => c.forEach((x) => classes.add(x)),
        toggle: (name: string, force?: boolean) => {
          if (force) classes.add(name);
          else classes.delete(name);
        },
      },
      style: {
        setProperty: (k: string, v: string) => cssProps.set(k, v),
      },
    };
    const win: Record<string, unknown> = {};
    const doc = { documentElement: html };

    const script = tabBarInsetScript({ inset: 76, compact: false, side: 0, bottom: 8 });
    new Function("document", "window", script)(doc, win);

    expect([...classes].sort()).toEqual(["memento-glass-tabbar", "memento-native-shell"]);
    expect(cssProps.get("--memento-tabbar-inset")).toBe("76px");
    expect(cssProps.get("--memento-tabbar-side")).toBe("0px");
    expect(cssProps.get("--memento-tabbar-bottom")).toBe("8px");
    expect(win.__memento_tabbar_compact).toBe(false);

    // Executing with null documentElement (early page boot) must stay safe
    expect(() => new Function("document", "window", script)({ documentElement: null }, {})).not.toThrow();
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
      helperScript(),
    )(
      doc,
      win,
      NoopObserver,
      win.history,
      win.location,
      { getItem: () => null, setItem: () => undefined },
      {},
      () => 0,
      () => 0,
      () => ({ getPropertyValue: () => "1" }),
    );

    expect(listeners.scroll).toBeUndefined();
    expect(posted.filter((m) => m.type === "tabbar_compact")).toEqual([]);
  });

  it("forwards window.alert, theme tokens, history navigation, data-overlay, and accessible viewport without locking user zoom", () => {
    const attrs = new Map<string, string>([["data-theme", "dark"]]);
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
    const observers: Array<{ cb: () => void; options?: { attributeFilter?: string[] } }> = [];
    class CaptureObserver {
      cb: () => void;
      options?: { attributeFilter?: string[] };
      constructor(cb: () => void) {
        this.cb = cb;
        observers.push(this);
      }
      observe(_target: unknown, options?: { attributeFilter?: string[] }) {
        this.options = options;
      }
      disconnect() {}
    }
    const locationObj = { pathname: "/ask", search: "" };
    const historyObj = {
      pushState: (_s: unknown, _t: string, url?: string) => {
        if (url) locationObj.pathname = url;
      },
      replaceState: () => undefined,
    };
    const win: Record<string, unknown> = {
      innerHeight: 800,
      navigator: {},
      history: historyObj,
      location: locationObj,
      addEventListener: () => undefined,
      matchMedia: () => ({ matches: false, addEventListener: () => undefined }),
      getComputedStyle: () => ({
        getPropertyValue: (k: string) =>
          k === "--aurora-surface-solid"
            ? "#191D2A"
            : k === "--aurora-bg"
              ? "#1C1C1E"
              : k === "--aurora-bg-grouped"
                ? "#161618"
                : k === "--aurora-accent"
                  ? "oklch(77.5% 0.145 250)"
                  : "",
      }),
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
      helperScript(),
    )(
      doc,
      win,
      CaptureObserver,
      win.history,
      win.location,
      { getItem: () => null, setItem: () => undefined },
      {},
      () => 0,
      () => 0,
      win.getComputedStyle,
    );

    // Theme post includes synced CSS variable surface + topBarBg and rejects oklch() back to sRGB fallback
    expect(posted).toContainEqual(
      expect.objectContaining({
        type: "theme",
        bg: "#191D2A",
        surface: "#191D2A",
        topBarBg: "#1C1C1E",
        accent: "#70BCFF",
        dark: true,
        glass: true,
      }),
    );

    // Navigating to a grouped route updates topBarBg to --aurora-bg-grouped seamlessly
    historyObj.pushState(null, "", "/profile");
    expect(posted).toContainEqual({ type: "route", path: "/profile" });
    expect(posted).toContainEqual(
      expect.objectContaining({ type: "theme", topBarBg: "#161618", dark: true }),
    );

    // Wrapped history.pushState notifies native tab bar
    historyObj.pushState(null, "", "/memory");
    expect(posted).toContainEqual({ type: "route", path: "/memory" });
    expect(posted).toContainEqual(
      expect.objectContaining({ type: "theme", topBarBg: "#1C1C1E", dark: true }),
    );

    // window.alert sends type: "alert" (never swallowed by denied notification permissions)
    (win.alert as (msg: string) => void)("配置已保存");
    expect(posted).toContainEqual({ type: "alert", title: "Memento 提示", body: "配置已保存" });

    // MutationObserver watches both data-overlay and data-overlay-bg
    expect(observers.some((o) => o.options?.attributeFilter?.includes("data-overlay-bg"))).toBe(true);

    // data-overlay + data-overlay-bg attribute syncs overlay darkening state and explicit fullscreen bg
    attrs.set("data-overlay", "dark");
    observers.forEach((o) => o.cb());
    expect(posted.at(-1)).toEqual({ type: "overlay", active: true, dark: true });

    // Updating data-overlay-bg while data-overlay remains active posts the explicit backdrop color
    attrs.set("data-overlay-bg", "#000000");
    observers.forEach((o) => o.cb());
    expect(posted.at(-1)).toEqual({ type: "overlay", active: true, dark: true, bg: "#000000" });

    // Removing data-overlay-bg while data-overlay remains active falls back to dimmed surface (bg omitted)
    attrs.delete("data-overlay-bg");
    observers.forEach((o) => o.cb());
    expect(posted.at(-1)).toEqual({ type: "overlay", active: true, dark: true });

    // Removing data-overlay clears native overlay state
    attrs.delete("data-overlay");
    observers.forEach((o) => o.cb());
    expect(posted.at(-1)).toEqual({ type: "overlay", active: false });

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

  it("avoids CSS !important conflicts, scopes text selection & scrollbars cleanly, and skips haptics on disabled buttons", () => {
    // 1) html, body uses overflow-x: clip (never overflow-x: hidden, which breaks position: sticky)
    const htmlBodyMatch = NATIVE_SHELL_CSS.match(/html,\s*body\s*\{[\s\S]*?\}/);
    expect(htmlBodyMatch).not.toBeNull();
    expect(htmlBodyMatch![0]).toContain("overflow-x: clip !important");
    expect(htmlBodyMatch![0]).not.toContain("overflow-x: hidden");

    // 2) Active tap feedback stays subtle without hijacking Web transitions or stacking scale transforms
    expect(NATIVE_SHELL_CSS).not.toContain("scale: 0.975 !important");
    expect(NATIVE_SHELL_CSS).not.toContain("transition: scale");
    expect(NATIVE_SHELL_CSS).not.toMatch(/transform:\s*scale\(/);

    // 3) Text selection is narrowed to prose/code/input containers (never blanket `p` inside buttons/nav)
    expect(NATIVE_SHELL_CSS).toContain(".prose, .prose p, pre, code, [data-selectable], .selectable, input, textarea");
    expect(NATIVE_SHELL_CSS).not.toMatch(/^\s*p,\s*pre,\s*code/m);

    // 4) Preserves subtle horizontal scrollbar indicator on `pre` and `.prose-table-wrap`
    expect(NATIVE_SHELL_CSS).toContain("*:not(pre):not(.prose-table-wrap)::-webkit-scrollbar");
    expect(NATIVE_SHELL_CSS).toContain("pre::-webkit-scrollbar");
    expect(NATIVE_SHELL_CSS).toContain(".prose-table-wrap::-webkit-scrollbar");

    // 5) Global pre rule preserves horizontal scroll containment without forcing white-space: pre-wrap
    const preMatch = NATIVE_SHELL_CSS.match(/\n\s*pre\s*\{[\s\S]*?\}/);
    expect(preMatch).not.toBeNull();
    expect(preMatch![0]).toContain("max-width: 100%");
    expect(preMatch![0]).toContain("overflow-x: auto");
    expect(preMatch![0]).not.toContain("white-space: pre-wrap");
    expect(preMatch![0]).not.toContain("word-break: break-word");
    expect(NATIVE_SHELL_CSS).not.toContain("white-space: pre-wrap");

    // 6) Global touchend haptic delegation skips disabled and aria-disabled="true" elements
    const listeners: Record<string, (e: unknown) => void> = {};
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
      addEventListener: () => undefined,
      querySelector: () => null,
      createElement: () => ({ setAttribute: () => undefined, style: {} }),
    };
    const posted: Array<Record<string, unknown>> = [];
    const win: Record<string, unknown> = {
      navigator: {},
      history: { pushState: () => undefined, replaceState: () => undefined },
      location: { pathname: "/ask", search: "" },
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        listeners[type] = fn;
      },
      matchMedia: () => ({ matches: false, addEventListener: () => undefined }),
      ReactNativeWebView: { postMessage: (m: string) => posted.push(JSON.parse(m)) },
    };
    class NoopObserver {
      observe() {}
      disconnect() {}
    }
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
      helperScript(),
    )(doc, win, NoopObserver, win.history, win.location, { getItem: () => null, setItem: () => undefined }, {}, () => 0, () => 0);

    const simulateTap = (el: { disabled?: boolean; attrs?: Record<string, string>; className?: string }) => {
      const target = {
        closest: () => ({
          disabled: Boolean(el.disabled),
          className: el.className ?? "",
          getAttribute: (k: string) => el.attrs?.[k] ?? null,
        }),
      };
      listeners.touchstart?.({ touches: [{ clientX: 50, clientY: 50 }] });
      listeners.touchend?.({ changedTouches: [{ clientX: 50, clientY: 50 }], target });
    };

    posted.length = 0;
    simulateTap({ disabled: true });
    simulateTap({ attrs: { "aria-disabled": "true" } });
    expect(posted.filter((m) => m.type === "haptic")).toEqual([]);

    simulateTap({ attrs: { role: "tab" } });
    expect(posted.filter((m) => m.type === "haptic")).toEqual([{ type: "haptic", style: "selection" }]);
  });

  it("buildWebViewAuthBootstrapScript seeds dr_token and memento_custom_server only on matching origin and skips auth login/register", () => {
    const runWith = (
      script: string,
      location: { origin: string; pathname: string },
      initialStorage: Record<string, string> = {},
    ) => {
      const store = new Map<string, string>(Object.entries(initialStorage));
      const localStorage = {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k),
      };
      new Function("window", "localStorage", script)({ location }, localStorage);
      return store;
    };

    // 1) Matching origin on /ask writes dr_token and custom relay server before page JS executes
    const relayScript = buildWebViewAuthBootstrapScript({
      origin: "https://mem.ihasy.com/",
      token: "test-direct-token",
      customApiBase: "https://mem.ihasy.com/api/relay/t/t_abc",
    });
    const askStore = runWith(relayScript, { origin: "https://mem.ihasy.com", pathname: "/ask" });
    expect(askStore.get("dr_token")).toBe("test-direct-token");
    expect(askStore.get("memento_custom_server")).toBe("https://mem.ihasy.com/api/relay/t/t_abc");

    // 2) Null customApiBase clears stale memento_custom_server while preserving dr_token write
    const cloudScript = buildWebViewAuthBootstrapScript({
      origin: "https://mem.ihasy.com",
      token: "test-cloud-token",
      customApiBase: null,
    });
    const cloudStore = runWith(
      cloudScript,
      { origin: "https://mem.ihasy.com", pathname: "/ask" },
      { memento_custom_server: "https://stale.example" },
    );
    expect(cloudStore.get("dr_token")).toBe("test-cloud-token");
    expect(cloudStore.has("memento_custom_server")).toBe(false);

    // 3) Cross-origin page never receives dr_token or server overrides
    const foreignStore = runWith(relayScript, { origin: "https://evil.example", pathname: "/ask" });
    expect(foreignStore.has("dr_token")).toBe(false);
    expect(foreignStore.has("memento_custom_server")).toBe(false);

    // 4) Auth login/register pages never get dr_token written back during explicit sign-out transitions
    const loginStore = runWith(relayScript, { origin: "https://mem.ihasy.com", pathname: "/auth/login" });
    expect(loginStore.has("dr_token")).toBe(false);
    const registerStore = runWith(relayScript, { origin: "https://mem.ihasy.com", pathname: "/auth/register" });
    expect(registerStore.has("dr_token")).toBe(false);
  });
});
