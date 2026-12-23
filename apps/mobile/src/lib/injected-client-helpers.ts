/**
 * Client-side WebView helper scripts injected into the Memento mobile shell.
 * Kept in a dedicated TypeScript module rather than inline inside `app/index.tsx`
 * for maintainability, testability, and Hermes-safe static string assembly.
 */

export interface TabBarLayout {
  /** Height the page keeps clear at the bottom (0 with the keyboard up) */
  inset: number;
  /** Shrunk to a pill at the bottom-left */
  compact: boolean;
  /** Width the pill takes from the left edge, gap included (0 when full width) */
  side: number;
  /** Distance of the bar from the screen bottom */
  bottom: number;
}

/**
 * Accessible mobile viewport meta content:
 * keeps `width=device-width, initial-scale=1.0, viewport-fit=cover` without locking
 * `user-scalable=no` or `maximum-scale=1.0`, so users can pinch-zoom freely while
 * horizontal overflow stays constrained by `NATIVE_SHELL_CSS` and 16px inputs avoid iOS auto-zoom.
 */
export const VIEWPORT_META_CONTENT = "width=device-width, initial-scale=1.0, viewport-fit=cover";

/** Ultra-native mobile shell CSS eliminating browser artifacts and horizontal overflow. */
export const NATIVE_SHELL_CSS = `
    *, *::before, *::after {
      -webkit-tap-highlight-color: transparent !important;
      -webkit-touch-callout: none !important;
    }
    html, body {
      -webkit-font-smoothing: antialiased !important;
      -moz-osx-font-smoothing: grayscale !important;
      text-rendering: auto !important;
      max-width: 100vw !important;
      width: 100% !important;
      overflow-x: clip !important;
      -webkit-text-size-adjust: 100% !important;
    }
    /* The page (viewport) only, not body: overflow-x: clip avoids turning body into a scroll
       container or breaking position: sticky, and keeping overscroll-behavior-y on html only
       preserves vertical page scrolling on Android. */
    html {
      overscroll-behavior-y: none !important;
    }
    input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="file"]):not([type="hidden"]):not([type="button"]):not([type="submit"]):not([data-compact-input]):not([data-compact-input] *):not([data-compact-filter]):not([data-compact-filter] *):not(.ask-footer-extras input),
    textarea:not([data-compact-input]):not([data-compact-input] *),
    select:not([data-compact-input]):not([data-compact-input] *):not([data-compact-filter]):not([data-compact-filter] *):not(.ask-footer-extras select) {
      font-size: 16px;
      max-width: 100%;
    }
    .ask-footer-extras {
      overflow-x: hidden !important;
    }
    .ask-footer-extras select, .ask-footer-extras input {
      font-size: 12px;
      min-width: 0;
    }
    body {
      -webkit-user-select: none !important;
      user-select: none !important;
    }
    .prose, .prose p, pre, code, [data-selectable], .selectable, input, textarea {
      -webkit-user-select: text !important;
      user-select: text !important;
      -webkit-touch-callout: default !important;
    }
    pre {
      max-width: 100%;
      overflow-x: auto;
    }
    button:active:not(:disabled):not([aria-disabled="true"]):not([data-no-press]),
    nav a:active {
      opacity: 0.88;
    }
    *:not(pre):not(.prose-table-wrap)::-webkit-scrollbar {
      display: none !important;
      width: 0 !important;
      height: 0 !important;
    }
    pre::-webkit-scrollbar,
    .prose-table-wrap::-webkit-scrollbar {
      height: 3px;
      width: 3px;
    }
    pre::-webkit-scrollbar-thumb,
    .prose-table-wrap::-webkit-scrollbar-thumb {
      background: rgba(128, 128, 134, 0.38);
      border-radius: 9999px;
    }
    pre::-webkit-scrollbar-track,
    .prose-table-wrap::-webkit-scrollbar-track {
      background: transparent;
    }
`;

const THEME_AND_OVERLAY_BRIDGE = `
  // 1. Theme & glass tracking (sync exact active skin CSS variables so top status bar & bottom tab bar match 1:1)
  const RN_SAFE_COLOR_RE = /^(?:#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})|rgba?\\(\\s*[\\d.\\s,%/-]+\\))$/i;
  const isGroupedPath = (p) => {
    const clean = String(p || "/").split(/[?#]/)[0].replace(/\\/+$/, "") || "/";
    return !(clean === "/" || clean === "/ask" || clean.startsWith("/ask/") || clean === "/memory" || clean === "/memory/persona" || clean.startsWith("/memory/persona/") || clean === "/skills" || clean.startsWith("/skills/"));
  };
  const postTheme = () => {
    const root = document.documentElement;
    const isDark = root.getAttribute("data-theme") === "dark" || (root.getAttribute("data-theme") !== "light" && window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
    const cs = window.getComputedStyle ? window.getComputedStyle(root) : null;
    const pick = (k, fb) => {
      const v = cs && cs.getPropertyValue(k) ? cs.getPropertyValue(k).trim() : "";
      return v && RN_SAFE_COLOR_RE.test(v) ? v : fb;
    };
    const surface = pick("--aurora-surface-solid", isDark ? "#242426" : "#FFFFFF");
    const pageBg = pick("--aurora-bg", isDark ? "#1C1C1E" : "#FFFFFF");
    const bgGrouped = pick("--aurora-bg-grouped", isDark ? "#161618" : "#F5F5F7");
    const routeSurface = root.getAttribute("data-route-surface");
    const grouped = routeSurface === "grouped" ? true : routeSurface === "canvas" ? false : isGroupedPath(window.location && window.location.pathname);
    const topBarBg = grouped ? bgGrouped : pageBg;
    const border = pick("--aurora-border-strong", isDark ? "rgba(255, 255, 255, 0.18)" : "rgba(0, 0, 0, 0.145)");
    const accent = pick("--aurora-accent", isDark ? "#70BCFF" : "#0066CC");
    const accentSoft = pick("--aurora-accent-soft", isDark ? "rgba(112, 188, 255, 0.15)" : "rgba(0, 113, 227, 0.09)");
    const fg = pick("--aurora-fg2", isDark ? "#E5E5EA" : "#424245");
    let glass = root.getAttribute("data-glass") !== "off";
    try { if (localStorage.getItem("dr_glass") === "off") glass = false; } catch (e) { void e; }
    if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
      window.ReactNativeWebView.postMessage(JSON.stringify({ type: "theme", bg: surface, pageBg, surface, topBarBg, border, accent, accentSoft, fg, dark: isDark, glass }));
    }
  };
  postTheme();
  let lastOverlayActive = false;
  let lastOverlayBg = "";
  const syncOverlay = () => {
    const root = document.documentElement;
    const val = (root.getAttribute("data-overlay") || "").trim().toLowerCase();
    const active = val === "1" || val === "true" || val === "dim" || val === "dark";
    const rawBg = active ? (root.getAttribute("data-overlay-bg") || "").trim() : "";
    if (active === lastOverlayActive && rawBg === lastOverlayBg) return;
    lastOverlayActive = active;
    lastOverlayBg = rawBg;
    const bg = rawBg || undefined;
    if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
      window.ReactNativeWebView.postMessage(JSON.stringify({ type: "overlay", active, dark: active ? true : undefined, bg }));
    }
  };
  syncOverlay();
  new MutationObserver(() => {
    postTheme();
    syncOverlay();
  }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-skin", "data-glass", "data-route-surface", "data-overlay", "data-overlay-bg"] });
`;

const HAPTIC_AND_SHARE_BRIDGE = `
  // 2. Apple Taptic Engine Native Haptics Bridge
  window.__memento_haptic = function(style) {
    try {
      if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
        window.ReactNativeWebView.postMessage(JSON.stringify({ type: "haptic", style: style || "light" }));
      }
    } catch (e) { void e; }
  };

  // 3. Native Share Bridge
  if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
    window.navigator.share = function(data) {
      try {
        window.ReactNativeWebView.postMessage(JSON.stringify({
          type: "share",
          url: (data && data.url) || "",
          title: (data && data.title) || "",
          text: (data && data.text) || "",
        }));
        return Promise.resolve();
      } catch (err) {
        return Promise.reject(err);
      }
    };
  }

  // 4. Global touch event delegation: automatically fire native haptic vibration on button / tab taps
  let touchStartX = 0;
  let touchStartY = 0;
  let touchStartTime = 0;
  window.addEventListener("touchstart", function(e) {
    if (e.touches && e.touches[0]) {
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
      touchStartTime = Date.now();
    }
  }, { passive: true });

  window.addEventListener("touchend", function(e) {
    const dt = Date.now() - touchStartTime;
    if (dt < 450 && e.changedTouches && e.changedTouches[0]) {
      const dx = Math.abs(e.changedTouches[0].clientX - touchStartX);
      const dy = Math.abs(e.changedTouches[0].clientY - touchStartY);
      if (dx < 12 && dy < 12) {
        const t = e.target;
        const el = t && t.closest ? t.closest("button, a, [role='button'], [role='tab'], input[type='checkbox'], input[type='radio'], input[type='submit'], select") : null;
        if (el && !el.disabled && el.getAttribute("aria-disabled") !== "true") {
          const role = el.getAttribute("role");
          const isTab = role === "tab" || (el.className && typeof el.className === "string" && el.className.indexOf("tab") !== -1);
          window.__memento_haptic(isTab ? "selection" : "light");
        }
      }
    }
  }, { passive: true });
`;

const ROUTE_AND_ALERT_BRIDGE = `
  // 7. Route tracking for native TabBar synchronization
  const postRoute = () => {
    if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
      window.ReactNativeWebView.postMessage(JSON.stringify({ type: "route", path: window.location.pathname }));
    }
  };
  postRoute();

  const wrapHistory = (method) => {
    const orig = history[method];
    return function(...args) {
      const ret = orig.apply(this, args);
      postRoute();
      postTheme();
      return ret;
    };
  };
  history.pushState = wrapHistory("pushState");
  history.replaceState = wrapHistory("replaceState");
  window.addEventListener("popstate", () => {
    postRoute();
    postTheme();
  });

  // 8. Robust Alert Fallback Bridge: forward to native Alert directly so original message is never swallowed when notification permission is off
  window.alert = function(msg) {
    try {
      if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
        window.ReactNativeWebView.postMessage(JSON.stringify({ type: "alert", title: "Memento 提示", body: String(msg ?? "") }));
      }
    } catch (e) { void e; }
  };
`;

/**
 * Assemble the document-start WebView bootstrap script.
 * Waits for `document.documentElement` first so Android `onPageStarted` early runs never throw.
 */
export function buildInjectedClientHelpersScript(): string {
  const encodedCss = JSON.stringify(NATIVE_SHELL_CSS);
  const encodedViewport = JSON.stringify(VIEWPORT_META_CONTENT);
  return `(() => {
 const __mementoInstall = () => {
  document.documentElement.classList.add("memento-native-shell", "memento-glass-tabbar");
  if (window.__memento_native_helpers_installed) return;
  window.__memento_native_helpers_installed = true;
${THEME_AND_OVERLAY_BRIDGE}
${HAPTIC_AND_SHARE_BRIDGE}
  // 5. Inject native mobile shell styles without blocking user zoom
  const nativeStyle = document.createElement("style");
  nativeStyle.innerHTML = ${encodedCss};
  (document.head || document.documentElement).appendChild(nativeStyle);

  // 6. Viewport configuration: preserve safe-area viewport-fit without disabling pinch-to-zoom
  let vMeta = document.querySelector('meta[name="viewport"]');
  if (!vMeta) {
    vMeta = document.createElement('meta');
    vMeta.name = 'viewport';
    (document.head || document.documentElement).appendChild(vMeta);
  }
  vMeta.content = ${encodedViewport};
${ROUTE_AND_ALERT_BRIDGE}
 };
 if (document.documentElement) __mementoInstall();
 else new MutationObserver((_, observer) => {
  if (!document.documentElement) return;
  observer.disconnect();
  __mementoInstall();
 }).observe(document, { childList: true });
})();
true;`;
}

export const INJECTED_CLIENT_HELPERS = buildInjectedClientHelpersScript();

/**
 * Build the document-start auth & custom-server bootstrap script injected BEFORE page scripts execute.
 * Strictly guards writes to the configured `origin` (never leaks `dr_token` to third-party origins)
 * and skips `/auth/login` & `/auth/register` so explicit sign-out transitions are never overwritten.
 */
export function buildWebViewAuthBootstrapScript(opts: {
  origin: string;
  token: string | null;
  customApiBase: string | null;
}): string {
  const normalizedOrigin = opts.origin.trim().replace(/\/+$/, "");
  const serverOp = opts.customApiBase
    ? `localStorage.setItem("memento_custom_server",${JSON.stringify(opts.customApiBase)});`
    : `localStorage.removeItem("memento_custom_server");`;
  const tokenOp = opts.token
    ? `if(!/^\\/auth\\/(?:login|register)(?:\\/|$)/.test(window.location.pathname||"")){localStorage.setItem("dr_token",${JSON.stringify(opts.token)});}`
    : "";
  return `(function(){try{if(!window.location||window.location.origin!==${JSON.stringify(normalizedOrigin)})return;${serverOp}${tokenOp}}catch(e){void e;}})();`;
}

/**
 * Publishes the floating tab bar's layout to the page (and re-marks `<html>` in case the
 * document-start script ran before `<html>` existed). Safe to run at any point of the page's life.
 */
export function tabBarInsetScript(l: TabBarLayout): string {
  return `(function(){var h=document.documentElement;if(!h)return;h.classList.add("memento-native-shell","memento-glass-tabbar");h.classList.toggle("memento-tabbar-compact",${l.compact});h.style.setProperty("--memento-tabbar-inset","${l.inset}px");h.style.setProperty("--memento-tabbar-side","${l.side}px");h.style.setProperty("--memento-tabbar-bottom","${l.bottom}px");window.__memento_tabbar_compact=${l.compact};})(); true;`;
}
