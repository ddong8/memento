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
 * Native mobile App shell viewport meta content:
 * locks page scale at 1.0 (`maximum-scale=1.0, user-scalable=no`) inside WKWebView / Android WebView
 * so tapping compact inputs or accidental two-finger swipes never zoom the entire App chrome off-screen
 * or push the Ask config drawer underneath the native floating TabBar. Fullscreen media viewers provide
 * their own dedicated pinch-to-zoom gestures.
 */
export const VIEWPORT_META_CONTENT =
  "width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover";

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
      touch-action: pan-x pan-y;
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
      font-size: 16px;
      min-width: 0;
    }
    @media (min-width: 768px) {
      .ask-footer-extras select, .ask-footer-extras input {
        font-size: 12px;
      }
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
  let lastThemePayload = "";
  const postTheme = () => {
    if (!window.ReactNativeWebView || !window.ReactNativeWebView.postMessage) return;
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
    const payload = JSON.stringify({ type: "theme", bg: surface, pageBg, surface, topBarBg, border, accent, accentSoft, fg, dark: isDark, glass });
    if (payload === lastThemePayload) return;
    lastThemePayload = payload;
    window.ReactNativeWebView.postMessage(payload);
  };
  postTheme();
  let lastOverlayActive = false;
  let lastOverlayBg = "";
  let lastOverlayImmersive = false;
  const syncOverlay = () => {
    const root = document.documentElement;
    const val = (root.getAttribute("data-overlay") || "").trim().toLowerCase();
    const active = val === "1" || val === "true" || val === "dim" || val === "dark";
    const rawBg = active ? (root.getAttribute("data-overlay-bg") || "").trim() : "";
    const rawImmersive = active ? (root.getAttribute("data-overlay-immersive") || "").trim().toLowerCase() : "";
    const immersive = rawImmersive === "1" || rawImmersive === "true";
    if (active === lastOverlayActive && rawBg === lastOverlayBg && immersive === lastOverlayImmersive) return;
    lastOverlayActive = active;
    lastOverlayBg = rawBg;
    lastOverlayImmersive = immersive;
    const bg = rawBg || undefined;
    if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
      window.ReactNativeWebView.postMessage(JSON.stringify({ type: "overlay", active, dark: active ? true : undefined, bg, immersive }));
    }
  };
  syncOverlay();
  let themeRafId = 0;
  const schedulePostTheme = () => {
    if (typeof window.requestAnimationFrame === "function") {
      if (themeRafId) return;
      themeRafId = window.requestAnimationFrame(() => {
        themeRafId = 0;
        postTheme();
      });
      return;
    }
    postTheme();
  };
  new MutationObserver(() => {
    schedulePostTheme();
  }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-skin", "data-glass", "data-route-surface"] });
  new MutationObserver(() => {
    syncOverlay();
  }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-overlay", "data-overlay-bg", "data-overlay-immersive"] });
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

  // 2b. Native Screen Orientation Bridge (Remote Desktop landscape / auto / portrait lock)
  window.__memento_set_orientation = function(mode) {
    try {
      if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
        window.ReactNativeWebView.postMessage(JSON.stringify({ type: "orientation", mode: mode || "portrait" }));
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
  // 7. Route tracking for native TabBar synchronization & process-recovery URL restore
  const postRoute = () => {
    if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
      const path = window.location.pathname;
      const search = window.location.search || "";
      const href = search ? path + search : undefined;
      window.ReactNativeWebView.postMessage(JSON.stringify({ type: "route", path, href }));
    }
  };
  postRoute();

  let lastThemePathname = window.location ? window.location.pathname : "";
  const syncThemeOnPathChange = () => {
    const nextPath = window.location ? window.location.pathname : "";
    if (nextPath !== lastThemePathname) {
      lastThemePathname = nextPath;
      schedulePostTheme();
    }
  };
  const wrapHistory = (method) => {
    const orig = history[method];
    return function(...args) {
      const ret = orig.apply(this, args);
      postRoute();
      syncThemeOnPathChange();
      return ret;
    };
  };
  history.pushState = wrapHistory("pushState");
  history.replaceState = wrapHistory("replaceState");
  window.addEventListener("popstate", () => {
    postRoute();
    syncThemeOnPathChange();
  });

  // 8. Robust Alert Fallback Bridge: forward to native Alert directly so original message is never swallowed when notification permission is off
  window.alert = function(msg) {
    try {
      if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
        window.ReactNativeWebView.postMessage(JSON.stringify({ type: "alert", title: "Memento 提示", body: String(msg ?? "") }));
      }
    } catch (e) { void e; }
  };

  // 9. Android-only passive capture scroll listener: pauses native BlurView GPU readback during scroll gestures
  if (typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent || "")) {
    let scrollActive = false;
    let scrollIdleTimer = 0;
    const postScrollActivity = (active) => {
      if (scrollActive === active) return;
      scrollActive = active;
      try {
        if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
          window.ReactNativeWebView.postMessage(JSON.stringify({ type: "scroll_activity", active }));
        }
      } catch (e) { void e; }
    };
    const onScrollActivity = () => {
      if (!scrollActive) postScrollActivity(true);
      if (scrollIdleTimer && typeof clearTimeout === "function") clearTimeout(scrollIdleTimer);
      if (typeof setTimeout === "function") {
        scrollIdleTimer = setTimeout(() => {
          scrollIdleTimer = 0;
          postScrollActivity(false);
        }, 220);
      }
    };
    if (window.addEventListener) {
      window.addEventListener("scroll", onScrollActivity, { passive: true, capture: true });
    }
  }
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
  // 5. Inject native mobile shell styles
  const nativeStyle = document.createElement("style");
  nativeStyle.innerHTML = ${encodedCss};
  (document.head || document.documentElement).appendChild(nativeStyle);

  // 6. Viewport lock: keep all <meta name="viewport"> nodes locked to 1.0 scale in-place without
  // ever calling removeChild on framework-managed SSR meta nodes (React 19 hydration safety);
  // only remove our own early placeholder (data-memento-vp="1") once the page's own meta exists.
  const enforceViewport = () => {
    try {
      const metas = document.querySelectorAll
        ? document.querySelectorAll('meta[name="viewport"], meta[name="VIEWPORT"]')
        : [];
      if (!metas || metas.length === 0) {
        let vMeta = document.querySelector ? document.querySelector('meta[name="viewport"]') : null;
        if (!vMeta) {
          vMeta = document.createElement("meta");
          vMeta.name = "viewport";
          if (vMeta.setAttribute) vMeta.setAttribute("data-memento-vp", "1");
          (document.head || document.documentElement).appendChild(vMeta);
        }
        if (vMeta.content !== ${encodedViewport}) {
          vMeta.content = ${encodedViewport};
        }
        return;
      }
      let hasPageMeta = false;
      for (let i = 0; i < metas.length; i += 1) {
        const el = metas[i];
        if (el && (!el.getAttribute || el.getAttribute("data-memento-vp") !== "1")) {
          hasPageMeta = true;
        }
      }
      for (let i = 0; i < metas.length; i += 1) {
        const el = metas[i];
        if (!el) continue;
        if (hasPageMeta && el.getAttribute && el.getAttribute("data-memento-vp") === "1") {
          if (el.parentNode) el.parentNode.removeChild(el);
          continue;
        }
        if (el.content !== ${encodedViewport}) {
          el.content = ${encodedViewport};
        }
      }
    } catch (e) { void e; }
  };
  enforceViewport();
  if (document.addEventListener) {
    document.addEventListener("DOMContentLoaded", enforceViewport, { once: true });
    const blockPinchGesture = (ev) => {
      if (
        document.documentElement &&
        document.documentElement.getAttribute &&
        (document.documentElement.getAttribute("data-overlay") === "1" ||
          document.documentElement.getAttribute("data-overlay-immersive") === "1" ||
          document.documentElement.getAttribute("data-overlay-immersive") === "true")
      ) {
        return;
      }
      if (ev && ev.cancelable) ev.preventDefault();
    };
    document.addEventListener("gesturestart", blockPinchGesture, { passive: false });
    document.addEventListener("gesturechange", blockPinchGesture, { passive: false });
    document.addEventListener("focusout", () => {
      enforceViewport();
      if (window.visualViewport && window.visualViewport.scale > 1.01 && window.scrollTo) {
        window.scrollTo(0, window.scrollY || 0);
      }
    }, { passive: true });
  }
  if (typeof MutationObserver === "function") {
    const hasMetaMutation = (muts) => {
      if (!muts || !muts.length) return true;
      for (let i = 0; i < muts.length; i += 1) {
        const r = muts[i];
        if (!r) continue;
        if (r.type === "attributes") {
          const t = r.target;
          if (!t || !t.nodeName || String(t.nodeName).toUpperCase() === "META") return true;
          continue;
        }
        const added = r.addedNodes;
        if (added && added.length) {
          for (let j = 0; j < added.length; j += 1) {
            const n = added[j];
            if (n && n.nodeName && String(n.nodeName).toUpperCase() === "META") return true;
          }
        }
      }
      return false;
    };
    const observeHead = () => {
      const headEl = document.head;
      if (!headEl) return false;
      new MutationObserver((muts) => {
        if (hasMetaMutation(muts)) enforceViewport();
      }).observe(headEl, {
        childList: true,
        attributes: true,
        attributeFilter: ["content"],
      });
      return true;
    };
    if (!observeHead() && document.documentElement) {
      const waitHead = new MutationObserver(() => {
        if (observeHead()) {
          enforceViewport();
          waitHead.disconnect();
        }
      });
      waitHead.observe(document.documentElement, { childList: true });
    }
  }
  if (window.addEventListener) {
    window.addEventListener("pageshow", enforceViewport);
    if (window.visualViewport && window.visualViewport.addEventListener) {
      window.visualViewport.addEventListener("resize", () => {
        if (window.visualViewport.scale > 1.01) {
          enforceViewport();
          if (window.scrollX > 0 && window.scrollTo) window.scrollTo(0, window.scrollY || 0);
        }
      });
    }
  }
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

const JWT_PAYLOAD_DECODER_SNIPPET = `var __jwt=function(t){try{var p=String(t||"").split(".");if(p.length!==3||typeof atob!=="function")return null;var b=p[1].replace(/-/g,"+").replace(/_/g,"/");while(b.length%4)b+="=";var o=JSON.parse(atob(b));return o&&typeof o==="object"?o:null;}catch(e){return null;}};`;

/**
 * Build the document-start auth & custom-server bootstrap script injected BEFORE page scripts execute.
 * Strictly guards writes to the configured `origin` (never leaks `dr_token` to third-party origins),
 * skips `/auth/login` & `/auth/register`, and NEVER clobbers an existing newer `dr_token` or runtime-updated
 * `memento_custom_server` in `localStorage` on WebView reload / WKWebView process termination.
 */
export function buildWebViewAuthBootstrapScript(opts: {
  origin: string;
  token: string | null;
  refreshToken?: string | null;
  customApiBase: string | null;
  tokenUpdatedAt?: number;
}): string {
  const normalizedOrigin = opts.origin.trim().replace(/\/+$/, "");
  const seedTs =
    typeof opts.tokenUpdatedAt === "number" && Number.isFinite(opts.tokenUpdatedAt) && opts.tokenUpdatedAt > 0
      ? Math.floor(opts.tokenUpdatedAt)
      : 0;
  const cleanRefresh =
    typeof opts.refreshToken === "string" && opts.refreshToken.trim() ? opts.refreshToken.trim() : null;
  const serverApply = opts.customApiBase
    ? `localStorage.setItem("memento_custom_server",${JSON.stringify(opts.customApiBase)});`
    : `localStorage.removeItem("memento_custom_server");`;
  const serverOp = `var __srvTs=Number(localStorage.getItem("memento_custom_server_ts")||"0")||0;if(!(__srvTs>0&&__srvTs>${seedTs})){${serverApply}${seedTs > 0 ? `localStorage.setItem("memento_custom_server_ts",${JSON.stringify(String(seedTs))});` : ""}}`;
  const refreshOnSeed = cleanRefresh
    ? `localStorage.setItem("dr_refresh_token",${JSON.stringify(cleanRefresh)});`
    : `if(__diffUser){localStorage.removeItem("dr_refresh_token");}`;
  const refreshFillIfMissing = cleanRefresh
    ? `else if(!localStorage.getItem("dr_refresh_token")){localStorage.setItem("dr_refresh_token",${JSON.stringify(cleanRefresh)});}`
    : "";
  const tokenOp = opts.token
    ? `if(!/^\\/auth\\/(?:login|register)(?:\\/|$)/.test(window.location.pathname||"")){${JWT_PAYLOAD_DECODER_SNIPPET}var __cur=localStorage.getItem("dr_token");var __curTs=Number(localStorage.getItem("memento_dr_token_ts")||"0")||0;var __seed=${JSON.stringify(opts.token)};var __cj=__cur?__jwt(__cur):null;var __sj=__jwt(__seed);var __diffUser=Boolean(__cj&&__sj&&__cj.sub&&__sj.sub&&__cj.sub!==__sj.sub);var __sameUserJwt=Boolean(__cj&&__sj&&__cj.sub&&__sj.sub&&__cj.sub===__sj.sub&&typeof __cj.exp==="number"&&typeof __sj.exp==="number");var __curNewerJwt=Boolean(__sameUserJwt&&__cj.exp>=__sj.exp);var __seedStrictlyNewerJwt=Boolean(__sameUserJwt&&__sj.exp>__cj.exp);var __shouldSeed=!__cur||__diffUser||__seedStrictlyNewerJwt||(${seedTs}>0&&__curTs>0&&${seedTs}>__curTs&&!__curNewerJwt);if(__shouldSeed){localStorage.setItem("dr_token",__seed);${seedTs > 0 ? `localStorage.setItem("memento_dr_token_ts",${JSON.stringify(String(seedTs))});` : ""}${refreshOnSeed}}${refreshFillIfMissing}}`
    : "";
  return `(function(){try{if(!window.location||window.location.origin!==${JSON.stringify(normalizedOrigin)})return;${serverOp}${tokenOp}}catch(e){void e;}})();`;
}

/**
 * Authoritative runtime auth / custom-server sync script injected via `injectJavaScript` on token refresh,
 * server switch, foreground resume, `reconnectWebView`, `recoverWebViewProcess`, and `onLoadEnd`.
 * Records timestamps so frozen document-start bootstrap scripts can never clobber freshly synced state on reload.
 */
export function buildWebViewAuthSyncScript(opts: {
  origin: string;
  token?: string | null;
  refreshToken?: string | null;
  customApiBase?: string | null;
  syncToken?: boolean;
  syncCustomApiBase?: boolean;
  dispatchApiBaseChanged?: boolean;
  updatedAt?: number;
}): string {
  const normalizedOrigin = opts.origin.trim().replace(/\/+$/, "");
  const ts =
    typeof opts.updatedAt === "number" && Number.isFinite(opts.updatedAt) && opts.updatedAt > 0
      ? Math.floor(opts.updatedAt)
      : Date.now();
  const cleanRefresh =
    typeof opts.refreshToken === "string" && opts.refreshToken.trim() ? opts.refreshToken.trim() : null;
  const parts: string[] = [];

  if (opts.syncCustomApiBase) {
    const nextVal = opts.customApiBase ? opts.customApiBase : null;
    const applyServer = nextVal
      ? `localStorage.setItem("memento_custom_server",${JSON.stringify(nextVal)});`
      : `localStorage.removeItem("memento_custom_server");`;
    const dispatch = opts.dispatchApiBaseChanged
      ? `window.dispatchEvent(new CustomEvent("memento_api_base_changed",{detail:${JSON.stringify(nextVal)}}));`
      : `if(__prevSrv!==${JSON.stringify(nextVal)}){window.dispatchEvent(new CustomEvent("memento_api_base_changed",{detail:${JSON.stringify(nextVal)}}));}`;
    parts.push(
      `var __prevSrv=localStorage.getItem("memento_custom_server")||null;${applyServer}localStorage.setItem("memento_custom_server_ts",${JSON.stringify(String(ts))});${dispatch}`,
    );
  }

  if (opts.syncToken && opts.token) {
    const refreshSyncOp = cleanRefresh
      ? `localStorage.setItem("dr_refresh_token",${JSON.stringify(cleanRefresh)});`
      : "";
    const refreshFallbackOp = cleanRefresh
      ? `else if(!localStorage.getItem("dr_refresh_token")){localStorage.setItem("dr_refresh_token",${JSON.stringify(cleanRefresh)});}`
      : "";
    parts.push(
      `if(!/^\\/auth\\/(?:login|register)(?:\\/|$)/.test(window.location.pathname||"")){${JWT_PAYLOAD_DECODER_SNIPPET}var __cur=localStorage.getItem("dr_token");var __next=${JSON.stringify(opts.token)};var __cj=__cur?__jwt(__cur):null;var __nj=__jwt(__next);var __curStrictlyNewerSameUser=Boolean(__cj&&__nj&&__cj.sub&&__nj.sub&&__cj.sub===__nj.sub&&typeof __cj.exp==="number"&&typeof __nj.exp==="number"&&__cj.exp>__nj.exp);if(!__curStrictlyNewerSameUser){localStorage.setItem("dr_token",__next);localStorage.setItem("memento_dr_token_ts",${JSON.stringify(String(ts))});${refreshSyncOp}}${refreshFallbackOp}}`,
    );
  }

  if (parts.length === 0) return "true;";
  return `(function(){try{if(!window.location||window.location.origin!==${JSON.stringify(normalizedOrigin)})return;${parts.join("")}}catch(e){void e;}})();true;`;
}

/** Best-effort localStorage auth cleanup script injected before explicit native sign-out. */
export function buildWebViewAuthClearScript(origin: string): string {
  const normalizedOrigin = origin.trim().replace(/\/+$/, "");
  return `(function(){try{if(!window.location||window.location.origin!==${JSON.stringify(normalizedOrigin)})return;localStorage.removeItem("dr_token");localStorage.removeItem("dr_refresh_token");localStorage.removeItem("memento_dr_token_ts");localStorage.removeItem("memento_custom_server");localStorage.removeItem("memento_custom_server_ts");}catch(e){void e;}})();true;`;
}

/**
 * Dispatch a bubbling cancelable Escape keydown event into the active WebView document/window
 * so Android hardware Back cleanly closes active Web modals, lightboxes, and drawers.
 */
export function buildEscapeKeyEventScript(): string {
  return `(function(){try{var ev=new KeyboardEvent("keydown",{key:"Escape",code:"Escape",keyCode:27,which:27,bubbles:true,cancelable:true});var ae=document.activeElement;var target=ae&&ae!==document.body&&(!document.contains||document.contains(ae))?ae:document;target.dispatchEvent(ev);}catch(e){try{window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",code:"Escape",keyCode:27,which:27,bubbles:true,cancelable:true}));}catch(e2){void e2;}}})();true;`;
}

/**
 * Notify the WebView synchronously when the native app truly enters `"background"`
 * so Web can pause WebGL/3D canvases, flush drafts, and clear stuck touch state immediately.
 */
export function buildAppBackgroundEventScript(ts = Date.now()): string {
  const safeTs = typeof ts === "number" && Number.isFinite(ts) ? Math.floor(ts) : Date.now();
  return `(function(){try{window.dispatchEvent(new CustomEvent("memento_app_background",{detail:{ts:${safeTs}}}));}catch(e){try{window.dispatchEvent(new Event("memento_app_background"));}catch(e2){void e2;}}})();true;`;
}

/**
 * Notify the WebView when returning to `"active"` with structured away-duration & phase metadata.
 */
export function buildAppActiveEventScript(opts: {
  wasAwayMs: number;
  fromBackground: boolean;
  immediate?: boolean;
}): string {
  const detail = {
    wasAwayMs:
      typeof opts.wasAwayMs === "number" && Number.isFinite(opts.wasAwayMs)
        ? Math.max(0, Math.round(opts.wasAwayMs))
        : 0,
    fromBackground: Boolean(opts.fromBackground),
    immediate: Boolean(opts.immediate),
  };
  return `(function(){try{window.dispatchEvent(new CustomEvent("memento_app_active",{detail:${JSON.stringify(detail)}}));}catch(e){try{window.dispatchEvent(new Event("memento_app_active"));}catch(e2){void e2;}}})();true;`;
}

/**
 * Notify the WebView to refresh streams/data using updated credentials or API base
 * without forcing a duplicate `memento_app_active` jump-to-bottom scroll.
 */
export function buildWakeStreamEventScript(opts: { force?: boolean; wasAwayMs?: number } = {}): string {
  const detail = {
    force: opts.force !== false,
    wasAwayMs:
      typeof opts.wasAwayMs === "number" && Number.isFinite(opts.wasAwayMs)
        ? Math.max(0, Math.round(opts.wasAwayMs))
        : 0,
  };
  return `(function(){try{window.dispatchEvent(new CustomEvent("memento_wake_stream",{detail:${JSON.stringify(detail)}}));}catch(e){try{window.dispatchEvent(new Event("memento_wake_stream"));}catch(e2){void e2;}}})();true;`;
}

/**
 * Lightweight JS bridge liveness probe injected after extended background stays (>15s).
 * A responsive WebView replies immediately with `{ type: "pong", id }`; silence after 3.5s triggers seamless recovery.
 */
export function buildWebViewLivenessPingScript(id: number): string {
  const safeId = typeof id === "number" && Number.isFinite(id) ? Math.floor(id) : 0;
  return `(function(){try{if(window.ReactNativeWebView&&typeof window.ReactNativeWebView.postMessage==="function"){window.ReactNativeWebView.postMessage(JSON.stringify({type:"pong",id:${safeId}}));}}catch(e){void e;}})();true;`;
}

/**
 * Publishes the floating tab bar's layout to the page (and re-marks `<html>` in case the
 * document-start script ran before `<html>` existed). Safe to run at any point of the page's life.
 */
export function tabBarInsetScript(l: TabBarLayout): string {
  return `(function(){var h=document.documentElement;if(!h)return;h.classList.add("memento-native-shell","memento-glass-tabbar");h.classList.toggle("memento-tabbar-compact",${l.compact});h.style.setProperty("--memento-tabbar-inset","${l.inset}px");h.style.setProperty("--memento-tabbar-side","${l.side}px");h.style.setProperty("--memento-tabbar-bottom","${l.bottom}px");window.__memento_tabbar_compact=${l.compact};})(); true;`;
}
