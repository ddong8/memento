import { describe, expect, it, vi } from "vitest";
import {
  buildEscapeKeyEventScript,
  buildWebViewAuthBootstrapScript,
  buildWebViewAuthClearScript,
  buildWebViewAuthSyncScript,
  INJECTED_CLIENT_HELPERS,
  NATIVE_SHELL_CSS,
  tabBarInsetScript,
  VIEWPORT_META_CONTENT,
} from "../src/lib/injected-client-helpers";

function makeFakeJwt(payload: Record<string, unknown>): string {
  const b64url = (obj: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
  return `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url(payload)}.sig`;
}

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

    // MutationObserver watches data-overlay, data-overlay-bg, and data-overlay-immersive
    expect(observers.some((o) => o.options?.attributeFilter?.includes("data-overlay-bg"))).toBe(true);
    expect(observers.some((o) => o.options?.attributeFilter?.includes("data-overlay-immersive"))).toBe(true);

    // data-overlay + data-overlay-bg attribute syncs overlay darkening state and explicit fullscreen bg
    attrs.set("data-overlay", "dark");
    observers.forEach((o) => o.cb());
    expect(posted.at(-1)).toEqual({ type: "overlay", active: true, dark: true, immersive: false });

    // Updating data-overlay-bg while data-overlay remains active posts the explicit backdrop color
    attrs.set("data-overlay-bg", "#000000");
    observers.forEach((o) => o.cb());
    expect(posted.at(-1)).toEqual({ type: "overlay", active: true, dark: true, bg: "#000000", immersive: false });

    // Removing data-overlay-bg while data-overlay remains active falls back to dimmed surface (bg omitted)
    attrs.delete("data-overlay-bg");
    observers.forEach((o) => o.cb());
    expect(posted.at(-1)).toEqual({ type: "overlay", active: true, dark: true, immersive: false });

    // Removing data-overlay clears native overlay state
    attrs.delete("data-overlay");
    observers.forEach((o) => o.cb());
    expect(posted.at(-1)).toEqual({ type: "overlay", active: false, immersive: false });

    // Native App shell viewport locks 1.0 scale so iOS WKWebView never auto-zooms chrome off-screen
    const viewportMeta = createdElements.find((el) => el.tag === "meta" && el.name === "viewport");
    expect(viewportMeta?.content).toBe(VIEWPORT_META_CONTENT);
    expect(viewportMeta?.content).toContain("user-scalable=no");
    expect(viewportMeta?.content).toContain("maximum-scale=1.0");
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

  it("never clobbers an existing newer dr_token or runtime-updated custom server on WebView reload / process termination", () => {
    const runScript = (
      script: string,
      location: { origin: string; pathname: string },
      store: Map<string, string>,
      dispatched: Array<{ type: string; detail?: unknown }> = [],
    ) => {
      const localStorage = {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k),
      };
      const CustomEventCtor = class {
        type: string;
        detail: unknown;
        constructor(type: string, init?: { detail?: unknown }) {
          this.type = type;
          this.detail = init?.detail;
        }
      };
      const win = {
        location,
        dispatchEvent: (ev: { type: string; detail?: unknown }) => {
          dispatched.push({ type: ev.type, detail: ev.detail });
          return true;
        },
      };
      new Function("window", "localStorage", "CustomEvent", script)(win, localStorage, CustomEventCtor);
      return store;
    };

    const origin = "https://mem.ihasy.com";
    const loc = { origin, pathname: "/ask" };

    // 1) Stale frozen bootstrap script (T0 at t=1000) runs first on empty localStorage -> seeds T0
    const jwtT0 = makeFakeJwt({ sub: "user-1", exp: 1_700_001_000 });
    const jwtT1 = makeFakeJwt({ sub: "user-1", exp: 1_700_087_400 });
    const jwtUser2 = makeFakeJwt({ sub: "user-2", exp: 1_700_090_000 });
    const frozenBootstrap = buildWebViewAuthBootstrapScript({
      origin,
      token: jwtT0,
      customApiBase: null,
      tokenUpdatedAt: 1000,
    });
    const store = new Map<string, string>();
    runScript(frozenBootstrap, loc, store);
    expect(store.get("dr_token")).toBe(jwtT0);
    expect(store.get("memento_dr_token_ts")).toBe("1000");

    // 2) Mobile refreshes JWT to T1 & updates relay customApiBase at t=2000 via authoritative sync script
    const dispatched: Array<{ type: string; detail?: unknown }> = [];
    const syncT1 = buildWebViewAuthSyncScript({
      origin,
      token: jwtT1,
      customApiBase: "https://mem.ihasy.com/api/relay/t/relay-1",
      syncToken: true,
      syncCustomApiBase: true,
      updatedAt: 2000,
    });
    runScript(syncT1, loc, store, dispatched);
    expect(store.get("dr_token")).toBe(jwtT1);
    expect(store.get("memento_dr_token_ts")).toBe("2000");
    expect(store.get("memento_custom_server")).toBe("https://mem.ihasy.com/api/relay/t/relay-1");
    expect(dispatched).toEqual([
      { type: "memento_api_base_changed", detail: "https://mem.ihasy.com/api/relay/t/relay-1" },
    ]);

    // 3) WKWebView process terminates and reloads -> frozen bootstrap (T0, customApiBase: null) re-runs -> MUST NOT clobber T1 or relay-1!
    runScript(frozenBootstrap, loc, store);
    expect(store.get("dr_token")).toBe(jwtT1);
    expect(store.get("memento_custom_server")).toBe("https://mem.ihasy.com/api/relay/t/relay-1");

    // 4) Unstamped existing opaque dr_token (e.g. Web sliding refresh) is NEVER clobbered by bootstrap
    const webStore = new Map<string, string>([["dr_token", "web-refreshed-opaque-token"]]);
    runScript(
      buildWebViewAuthBootstrapScript({ origin, token: "older-opaque-token", customApiBase: null, tokenUpdatedAt: 5000 }),
      loc,
      webStore,
    );
    expect(webStore.get("dr_token")).toBe("web-refreshed-opaque-token");

    // 5) Web sliding refresh with same-timestamp mount (ts=1000) is NEVER clobbered when frozen bootstrap (ts=1000) reloads
    const webJwtStore = new Map<string, string>([
      ["dr_token", jwtT1],
      ["memento_dr_token_ts", "1000"],
    ]);
    runScript(frozenBootstrap, loc, webJwtStore);
    expect(webJwtStore.get("dr_token")).toBe(jwtT1);

    // 6) Authoritative sync script on onLoadEnd never downgrades a strictly newer same-user Web JWT
    runScript(
      buildWebViewAuthSyncScript({ origin, token: jwtT0, syncToken: true, updatedAt: 3000 }),
      loc,
      webJwtStore,
    );
    expect(webJwtStore.get("dr_token")).toBe(jwtT1);

    // 7) Switching account (different JWT sub) on the same origin immediately overwrites old user's token before page JS runs
    const switchedBootstrap = buildWebViewAuthBootstrapScript({
      origin,
      token: jwtUser2,
      customApiBase: null,
      tokenUpdatedAt: 5000,
    });
    runScript(switchedBootstrap, loc, store);
    expect(store.get("dr_token")).toBe(jwtUser2);
    expect(store.has("memento_custom_server")).toBe(false);

    // 8) Re-login with a strictly newer JWT for the same user replaces an expired unstamped localStorage JWT
    const expiredStore = new Map<string, string>([["dr_token", jwtT0]]);
    runScript(
      buildWebViewAuthBootstrapScript({ origin, token: jwtT1, customApiBase: null, tokenUpdatedAt: 6000 }),
      loc,
      expiredStore,
    );
    expect(expiredStore.get("dr_token")).toBe(jwtT1);

    // 9) Clear script removes auth keys on matching origin only
    runScript(buildWebViewAuthClearScript(origin), { origin: "https://other.example", pathname: "/ask" }, store);
    expect(store.get("dr_token")).toBe(jwtUser2);
    runScript(buildWebViewAuthClearScript(origin), loc, store);
    expect(store.has("dr_token")).toBe(false);
    expect(store.has("dr_refresh_token")).toBe(false);
    expect(store.has("memento_dr_token_ts")).toBe(false);

    // 10) dr_refresh_token syncs via bootstrap & runtime sync scripts, respects origin/login guards, rotates cleanly, and clears on sign-out / account switch
    const rtStore = new Map<string, string>();
    const rtBootstrap = buildWebViewAuthBootstrapScript({
      origin,
      token: jwtT0,
      refreshToken: "rt-seed-1",
      customApiBase: null,
      tokenUpdatedAt: 1000,
    });
    runScript(rtBootstrap, loc, rtStore);
    expect(rtStore.get("dr_token")).toBe(jwtT0);
    expect(rtStore.get("dr_refresh_token")).toBe("rt-seed-1");

    // Runtime sync rotates both dr_token and dr_refresh_token
    runScript(
      buildWebViewAuthSyncScript({
        origin,
        token: jwtT1,
        refreshToken: "rt-rotated-2",
        syncToken: true,
        updatedAt: 2000,
      }),
      loc,
      rtStore,
    );
    expect(rtStore.get("dr_token")).toBe(jwtT1);
    expect(rtStore.get("dr_refresh_token")).toBe("rt-rotated-2");

    // Frozen bootstrap replay on WKWebView reload MUST NOT downgrade dr_refresh_token back to rt-seed-1
    runScript(rtBootstrap, loc, rtStore);
    expect(rtStore.get("dr_token")).toBe(jwtT1);
    expect(rtStore.get("dr_refresh_token")).toBe("rt-rotated-2");

    // Switching to another user without a refreshToken removes previous user's dr_refresh_token
    runScript(
      buildWebViewAuthBootstrapScript({
        origin,
        token: jwtUser2,
        refreshToken: null,
        customApiBase: null,
        tokenUpdatedAt: 3000,
      }),
      loc,
      rtStore,
    );
    expect(rtStore.get("dr_token")).toBe(jwtUser2);
    expect(rtStore.has("dr_refresh_token")).toBe(false);

    // Cross-origin and /auth/login never receive dr_refresh_token
    const foreignRtStore = new Map<string, string>();
    runScript(rtBootstrap, { origin: "https://evil.example", pathname: "/ask" }, foreignRtStore);
    expect(foreignRtStore.has("dr_refresh_token")).toBe(false);
    const loginRtStore = new Map<string, string>();
    runScript(rtBootstrap, { origin, pathname: "/auth/login" }, loginRtStore);
    expect(loginRtStore.has("dr_refresh_token")).toBe(false);

    // Clear script wipes dr_refresh_token on matching origin only
    rtStore.set("dr_refresh_token", "rt-active");
    runScript(buildWebViewAuthClearScript(origin), { origin: "https://evil.example", pathname: "/ask" }, rtStore);
    expect(rtStore.get("dr_refresh_token")).toBe("rt-active");
    runScript(buildWebViewAuthClearScript(origin), loc, rtStore);
    expect(rtStore.has("dr_refresh_token")).toBe(false);
  });

  it("deduplicates postTheme() bridge traffic and isolates overlay MutationObserver from getComputedStyle reads", () => {
    const attrs = new Map<string, string>([["data-theme", "dark"]]);
    const html: Record<string, unknown> = {
      nodeType: 1,
      classList: { add: () => undefined },
      getAttribute: (k: string) => attrs.get(k) ?? null,
      appendChild: () => undefined,
      style: { setProperty: () => undefined },
    };
    const doc: Record<string, unknown> = {
      documentElement: html,
      head: html,
      addEventListener: () => undefined,
      querySelector: () => null,
      createElement: () => ({ setAttribute: () => undefined, style: {}, innerHTML: "", name: "", content: "" }),
    };
    const posted: Array<Record<string, unknown>> = [];
    const observers: Array<{ cb: () => void; filter: string[] }> = [];
    class SplitObserver {
      cb: () => void;
      filter: string[] = [];
      constructor(cb: () => void) {
        this.cb = cb;
      }
      observe(_target: unknown, options?: { attributeFilter?: string[] }) {
        this.filter = options?.attributeFilter ?? [];
        observers.push({ cb: this.cb, filter: this.filter });
      }
      disconnect() {}
    }
    const locationObj = { pathname: "/ask", search: "" };
    const historyObj = {
      pushState: (_s: unknown, _t: string, url?: string) => {
        if (url) {
          const [p, q] = url.split("?");
          locationObj.pathname = p || "/ask";
          locationObj.search = q ? `?${q}` : "";
        }
      },
      replaceState: () => undefined,
    };
    const getComputedStyleSpy = vi.fn(() => ({
      getPropertyValue: (k: string) =>
        k === "--aurora-surface-solid"
          ? "#242426"
          : k === "--aurora-bg"
            ? "#1C1C1E"
            : k === "--aurora-bg-grouped"
              ? "#161618"
              : "",
    }));
    const win: Record<string, unknown> = {
      navigator: {},
      history: historyObj,
      location: locationObj,
      addEventListener: () => undefined,
      matchMedia: () => ({ matches: false, addEventListener: () => undefined }),
      getComputedStyle: getComputedStyleSpy,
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
      SplitObserver,
      win.history,
      win.location,
      { getItem: () => null, setItem: () => undefined },
      {},
      () => 0,
      () => 0,
      getComputedStyleSpy,
    );

    // Two disjoint MutationObservers: theme observer vs overlay observer
    const themeObserver = observers.find((o) => o.filter.includes("data-theme"));
    const overlayObserver = observers.find((o) => o.filter.includes("data-overlay"));
    expect(themeObserver).toBeDefined();
    expect(overlayObserver).toBeDefined();
    expect(themeObserver!.filter).not.toContain("data-overlay");
    expect(themeObserver!.filter).not.toContain("data-overlay-bg");
    expect(themeObserver!.filter).not.toContain("data-overlay-immersive");
    expect(overlayObserver!.filter.sort()).toEqual(["data-overlay", "data-overlay-bg", "data-overlay-immersive"]);

    // Initial mount posted theme once
    expect(posted.filter((m) => m.type === "theme")).toHaveLength(1);
    const initialStyleCalls = getComputedStyleSpy.mock.calls.length;

    // 1) Identical theme mutation & same-surface history.pushState (/ask?id=1 -> /ask?id=2) post ZERO duplicate theme messages
    themeObserver!.cb();
    historyObj.pushState(null, "", "/ask?id=1");
    historyObj.pushState(null, "", "/ask?id=2");
    expect(posted.filter((m) => m.type === "theme")).toHaveLength(1);

    // 2) Toggling data-overlay / data-overlay-bg calls ONLY overlayObserver -> ZERO getComputedStyle calls & ZERO theme posts!
    getComputedStyleSpy.mockClear();
    attrs.set("data-overlay", "dark");
    overlayObserver!.cb();
    attrs.set("data-overlay-bg", "#000000");
    overlayObserver!.cb();
    attrs.delete("data-overlay");
    attrs.delete("data-overlay-bg");
    overlayObserver!.cb();
    expect(getComputedStyleSpy).not.toHaveBeenCalled();
    expect(posted.filter((m) => m.type === "theme")).toHaveLength(1);
    expect(posted.filter((m) => m.type === "overlay")).toEqual([
      { type: "overlay", active: true, dark: true, immersive: false },
      { type: "overlay", active: true, dark: true, bg: "#000000", immersive: false },
      { type: "overlay", active: false, immersive: false },
    ]);

    // 3) Navigating to a grouped route (/profile) changes topBarBg -> posts updated theme once
    historyObj.pushState(null, "", "/profile");
    expect(posted.filter((m) => m.type === "theme")).toHaveLength(2);
    expect(initialStyleCalls).toBeGreaterThan(0);
  });

  it("buildEscapeKeyEventScript dispatches a bubbling cancelable Escape keydown event", () => {
    const dispatched: Array<{ type: string; init: Record<string, unknown> }> = [];
    class FakeKeyboardEvent {
      type: string;
      init: Record<string, unknown>;
      constructor(type: string, init: Record<string, unknown>) {
        this.type = type;
        this.init = init;
      }
    }
    const fakeDoc = {
      body: { id: "body" },
      activeElement: null as unknown,
      contains: () => true,
      dispatchEvent: (ev: FakeKeyboardEvent) => {
        dispatched.push({ type: ev.type, init: ev.init });
        return true;
      },
    };
    const fakeWin = {
      dispatchEvent: (ev: FakeKeyboardEvent) => {
        dispatched.push({ type: ev.type, init: ev.init });
        return true;
      },
    };
    const result = new Function("document", "window", "KeyboardEvent", `return (${buildEscapeKeyEventScript().replace(/;true;$/, "")}, true)`)(
      fakeDoc,
      fakeWin,
      FakeKeyboardEvent,
    );
    expect(result).toBe(true);
    expect(dispatched).toEqual([
      {
        type: "keydown",
        init: { key: "Escape", code: "Escape", keyCode: 27, which: 27, bubbles: true, cancelable: true },
      },
    ]);
  });

  it("replaces only our early placeholder and locks React-owned SSR viewport metas in-place via head MutationObserver", () => {
    type FakeMeta = {
      name: string;
      content: string;
      parentNode: unknown;
      attrs: Map<string, string>;
      getAttribute: (k: string) => string | null;
      setAttribute: (k: string, v: string) => void;
    };
    const metas: FakeMeta[] = [];
    const mkEl = (tag: string): FakeMeta & { tag: string; innerHTML: string } => {
      const attrs = new Map<string, string>();
      return {
        tag,
        name: "",
        content: "",
        innerHTML: "",
        parentNode: null,
        attrs,
        getAttribute(k: string) {
          return k === "content" ? this.content : (this.attrs.get(k) ?? null);
        },
        setAttribute(k: string, v: string) {
          if (k === "content") this.content = v;
          else this.attrs.set(k, v);
        },
      };
    };
    const head = {
      appendChild: (el: FakeMeta) => {
        el.parentNode = head;
        if (el.name === "viewport" && !metas.includes(el)) metas.push(el);
      },
      removeChild: (el: FakeMeta) => {
        const idx = metas.indexOf(el);
        if (idx >= 0) metas.splice(idx, 1);
        el.parentNode = null;
      },
    };
    const observers: Array<{ target: unknown; cb: () => void }> = [];
    class FakeObserver {
      cb: () => void;
      target: unknown = null;
      constructor(cb: () => void) {
        this.cb = cb;
      }
      observe(target: unknown) {
        this.target = target;
        observers.push(this);
      }
      disconnect() {}
    }
    const html = {
      classList: { add: () => undefined },
      getAttribute: () => null,
      appendChild: (el: FakeMeta) => head.appendChild(el),
    };
    const doc = {
      documentElement: html,
      head,
      createElement: (tag: string) => mkEl(tag),
      querySelector: () => metas[0] ?? null,
      querySelectorAll: () => [...metas],
      addEventListener: () => undefined,
    };
    const win: Record<string, unknown> = {
      location: { pathname: "/ask" },
      history: { pushState: () => undefined, replaceState: () => undefined },
      navigator: {},
      addEventListener: () => undefined,
      matchMedia: () => ({ matches: false }),
      getComputedStyle: () => ({ getPropertyValue: () => "" }),
      ReactNativeWebView: { postMessage: () => undefined },
    };

    new Function(
      "document",
      "window",
      "MutationObserver",
      "history",
      "location",
      "localStorage",
      "navigator",
      helperScript(),
    )(doc, win, FakeObserver, win.history, win.location, { getItem: () => null }, {});

    expect(metas).toHaveLength(1);
    const placeholder = metas[0];
    expect(placeholder.getAttribute("data-memento-vp")).toBe("1");
    expect(placeholder.content).toBe(VIEWPORT_META_CONTENT);

    // Simulate Next.js appending its React-owned viewport meta with maximum-scale=5 after document-start
    const reactMeta = mkEl("meta");
    reactMeta.name = "viewport";
    reactMeta.content = "width=device-width, initial-scale=1, maximum-scale=5, viewport-fit=cover";
    head.appendChild(reactMeta);
    expect(metas).toHaveLength(2);

    // Firing head MutationObserver removes ONLY our placeholder and locks React's meta in-place
    observers.filter((o) => o.target === head).forEach((o) => o.cb());
    expect(metas).toHaveLength(1);
    expect(metas[0]).toBe(reactMeta);
    expect(placeholder.parentNode).toBeNull();
    expect(reactMeta.content).toBe(VIEWPORT_META_CONTENT);
  });
});
