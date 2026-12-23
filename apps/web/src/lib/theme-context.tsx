"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

type Theme = "light" | "dark";
export type Skin = "aurora" | "arc" | "baseline";

interface ThemeCtx {
  theme: Theme;
  skin: Skin;
  glass: boolean;
  setTheme: (t: Theme) => void;
  setSkin: (s: Skin) => void;
  setGlass: (on: boolean) => void;
  toggleTheme: () => void;
}

const Ctx = createContext<ThemeCtx>({
  theme: "light",
  skin: "aurora",
  glass: true,
  setTheme: () => {},
  setSkin: () => {},
  setGlass: () => {},
  toggleTheme: () => {},
});

const SKINS: Skin[] = ["aurora", "arc", "baseline"];

const SKIN_CHROME: Record<
  Skin,
  Record<Theme, { surface: string; pageBg: string; bgGrouped: string; border: string; accent: string; accentSoft: string; fg: string }>
> = {
  aurora: {
    light: { surface: "#FFFFFF", pageBg: "#FFFFFF", bgGrouped: "#F5F5F7", border: "rgba(0, 0, 0, 0.145)", accent: "#0066CC", accentSoft: "rgba(0, 113, 227, 0.09)", fg: "#424245" },
    dark: { surface: "#242426", pageBg: "#1C1C1E", bgGrouped: "#161618", border: "rgba(255, 255, 255, 0.18)", accent: "#70BCFF", accentSoft: "rgba(112, 188, 255, 0.15)", fg: "#E5E5EA" },
  },
  arc: {
    light: { surface: "#FFFFFF", pageBg: "#FFFFFF", bgGrouped: "#F7F5F0", border: "rgba(0, 0, 0, 0.13)", accent: "#BA4A00", accentSoft: "rgba(200, 81, 3, 0.085)", fg: "#433D36" },
    dark: { surface: "#23211E", pageBg: "#1A1917", bgGrouped: "#141311", border: "rgba(255, 255, 255, 0.13)", accent: "#FFB05C", accentSoft: "rgba(255, 176, 92, 0.15)", fg: "#E6E1D9" },
  },
  baseline: {
    light: { surface: "#FFFFFF", pageBg: "#FFFFFF", bgGrouped: "#F4F8F6", border: "rgba(15, 27, 23, 0.15)", accent: "#047857", accentSoft: "rgba(4, 120, 87, 0.085)", fg: "#31453D" },
    dark: { surface: "#202824", pageBg: "#171D1A", bgGrouped: "#111614", border: "rgba(255, 255, 255, 0.18)", accent: "#4ADE9F", accentSoft: "rgba(74, 222, 159, 0.15)", fg: "#DCECE5" },
  },
};

const RN_SAFE_COLOR_RE =
  /^(?:#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})|rgba?\(\s*[\d.\s,%/-]+\))$/i;

/**
 * Only `#hex` and `rgb()/rgba()` are universally parseable by React Native (`Text`, `View`, `react-native-svg`).
 * Rejects CSS Color Level 4 syntax (`oklch(...)`, `lab(...)`, `color(...)`, `color-mix(...)`) so Display P3
 * progressive enhancements never break native iOS/Android icons or labels.
 */
export function isReactNativeSafeColor(value: string | null | undefined): boolean {
  if (!value) return false;
  return RN_SAFE_COLOR_RE.test(value.trim());
}

/** Match Header.tsx grouped top-bar routes so the native status-bar safe area blends seamlessly without a seam. */
export function isGroupedTopBarPath(pathname: string | null | undefined): boolean {
  const clean = (pathname || "").split(/[?#]/)[0]?.replace(/\/+$/, "") || "/";
  if (
    clean === "/" ||
    clean === "/ask" ||
    clean.startsWith("/ask/") ||
    clean === "/memory" ||
    clean === "/memory/persona" ||
    clean.startsWith("/memory/persona/") ||
    clean === "/skills" ||
    clean.startsWith("/skills/")
  ) {
    return false;
  }
  return true;
}

let lastSentDesktopTheme: string | null = null;
let lastSentDesktopSkin: Skin | null = null;
let lastSentDesktopGlass: boolean | null = null;
let lastDesktopBridgeRef: unknown = null;
let lastAppliedThemeKey: string | null = null;
let lastComputedChrome: {
  surface: string;
  pageBg: string;
  topBarBg: string;
  border: string;
  accent: string;
  accentSoft: string;
  fg: string;
} | null = null;
let lastSentMobileThemeSig: string | null = null;
let lastMobileBridgeRef: unknown = null;

export function resetThemeSyncStateForTests() {
  lastSentDesktopTheme = null;
  lastSentDesktopSkin = null;
  lastSentDesktopGlass = null;
  lastDesktopBridgeRef = null;
  lastAppliedThemeKey = null;
  lastComputedChrome = null;
  lastSentMobileThemeSig = null;
  lastMobileBridgeRef = null;
}

function setAttrIfChanged(el: HTMLElement, name: string, value: string): boolean {
  if (el.getAttribute(name) === value) return false;
  el.setAttribute(name, value);
  return true;
}

function applyAttrs(skin: Skin, theme: Theme, glass: boolean) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const dt = window.mementoDesktop;
  const glassVal = glass ? "on" : "off";
  const nativeGlassVal = dt?.nativeGlass ? "1" : "0";

  let attrsChanged = false;
  if (setAttrIfChanged(root, "data-skin", skin)) attrsChanged = true;
  if (setAttrIfChanged(root, "data-theme", theme)) attrsChanged = true;
  if (setAttrIfChanged(root, "data-glass", glassVal)) attrsChanged = true;
  if (setAttrIfChanged(root, "data-native-glass", nativeGlassVal)) attrsChanged = true;

  // Keep the official Memento App Icon across all skins (query version busts edge cache)
  const href = "/favicon-aurora.svg?v=4";
  let link = document.querySelector<HTMLLinkElement>("link[rel~='icon'][data-skin-icon]");
  if (!link) {
    link = document.createElement("link");
    link.rel = "icon";
    link.type = "image/svg+xml";
    link.setAttribute("data-skin-icon", "1");
    document.head.appendChild(link);
  }
  if (link.href !== location.origin + href) link.href = href;

  // Sync theme-color and native shell status bar + bottom tab bar with the exact active skin tokens.
  // Skip redundant getComputedStyle() reads when focus/app_active fires with unchanged skin/theme/glass/routeSurface.
  const isDark = theme === "dark";
  const routeSurfaceAttr = root.getAttribute("data-route-surface");
  const isGroupedSurface =
    routeSurfaceAttr === "grouped"
      ? true
      : routeSurfaceAttr === "canvas"
        ? false
        : isGroupedTopBarPath(typeof window !== "undefined" ? window.location?.pathname : "/");
  const routeSurfaceKey = isGroupedSurface ? "grouped" : "canvas";
  const themeKey = `${skin}|${theme}|${glassVal}|${nativeGlassVal}|${routeSurfaceKey}`;
  let chrome = lastComputedChrome;
  if (attrsChanged || themeKey !== lastAppliedThemeKey || !chrome) {
    const fallback = SKIN_CHROME[skin]?.[theme] ?? SKIN_CHROME.aurora[theme];
    const cs = typeof window !== "undefined" ? window.getComputedStyle(root) : null;
    const pickSafeVar = (name: string, fb: string) => {
      const raw = cs?.getPropertyValue(name)?.trim() || "";
      return isReactNativeSafeColor(raw) ? raw : fb;
    };
    const pageBg = pickSafeVar("--aurora-bg", fallback.pageBg);
    const bgGrouped = pickSafeVar("--aurora-bg-grouped", fallback.bgGrouped);
    chrome = {
      surface: pickSafeVar("--aurora-surface-solid", fallback.surface),
      pageBg,
      topBarBg: isGroupedSurface ? bgGrouped : pageBg,
      border: pickSafeVar("--aurora-border-strong", fallback.border),
      accent: pickSafeVar("--aurora-accent", fallback.accent),
      accentSoft: pickSafeVar("--aurora-accent-soft", fallback.accentSoft),
      fg: pickSafeVar("--aurora-fg2", fallback.fg),
    };
    lastAppliedThemeKey = themeKey;
    lastComputedChrome = chrome;
  }

  // Update every existing <meta name="theme-color"> in place (never .remove() React/Next-managed <head> tags,
  // which causes React 19 router reconciliation to throw `Cannot read properties of null (reading 'removeChild')`).
  // Setting `content` on both light/dark media-scoped tags guarantees the active theme-color matches `chrome.topBarBg`
  // regardless of OS prefers-color-scheme overrides.
  const allThemeMetas = Array.from(document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'));
  if (allThemeMetas.length === 0) {
    const meta = document.createElement("meta");
    meta.name = "theme-color";
    meta.content = chrome.topBarBg;
    document.head.appendChild(meta);
  } else {
    for (const meta of allThemeMetas) {
      if (meta.content !== chrome.topBarBg) {
        meta.content = chrome.topBarBg;
      }
    }
  }

  // The desktop app: what the system draws (title bar on Windows, macOS vibrancy, scroll bars, menus).
  // Deduplicate IPC writes so routine window focus / wake events never re-apply Windows 11 Mica or rewrite prefs to disk.
  if (dt !== lastDesktopBridgeRef) {
    lastDesktopBridgeRef = dt;
    lastSentDesktopTheme = null;
    lastSentDesktopSkin = null;
    lastSentDesktopGlass = null;
  }
  // Not chosen in the app: "system", so the page keeps seeing the system's changes (Electron's
  // prefers-color-scheme follows nativeTheme.themeSource)
  let chosen: string | null = null;
  try { chosen = localStorage.getItem("dr_theme"); } catch (err) { logWebDiagIfUnexpected("theme-context:applyAttrs", err); }
  const desiredDesktopTheme: "light" | "dark" | "system" = chosen === "light" || chosen === "dark" ? theme : "system";
  if (dt?.setTheme && lastSentDesktopTheme !== desiredDesktopTheme) {
    lastSentDesktopTheme = desiredDesktopTheme;
    lastSentDesktopSkin = skin;
    void dt.setTheme(desiredDesktopTheme, skin)?.catch?.((err) => {
      lastSentDesktopTheme = null;
      lastSentDesktopSkin = null;
      logWebDiagIfUnexpected("theme-context:applyAttrs:L92", err);
    });
  } else if (dt?.setSkin && lastSentDesktopSkin !== skin) {
    lastSentDesktopSkin = skin;
    void dt.setSkin(skin)?.catch?.((err) => {
      lastSentDesktopSkin = null;
      logWebDiagIfUnexpected("theme-context:applyAttrs:setSkin", err);
    });
  }
  if (dt?.setGlass && lastSentDesktopGlass !== glass) {
    lastSentDesktopGlass = glass;
    void dt.setGlass(glass)?.catch?.((err) => {
      lastSentDesktopGlass = null;
      logWebDiagIfUnexpected("theme-context:applyAttrs:L93", err);
    });
  }

  const bridge = window.ReactNativeWebView;
  if (bridge?.postMessage) {
    const mobilePayload = JSON.stringify({
      type: "theme",
      bg: chrome.surface,
      pageBg: chrome.pageBg,
      surface: chrome.surface,
      topBarBg: chrome.topBarBg,
      border: chrome.border,
      accent: chrome.accent,
      accentSoft: chrome.accentSoft,
      fg: chrome.fg,
      dark: isDark,
      glass,
    });
    if (bridge !== lastMobileBridgeRef || lastSentMobileThemeSig !== mobilePayload) {
      try {
        bridge.postMessage(mobilePayload);
        lastMobileBridgeRef = bridge;
        lastSentMobileThemeSig = mobilePayload;
      } catch (err) {
        lastSentMobileThemeSig = null;
        logWebDiagIfUnexpected("theme-context:applyAttrs:L112", err);
      }
    }
  }
}

function readInitialTheme(): Theme {
  if (typeof window === "undefined") return "light";
  try {
    const saved = localStorage.getItem("dr_theme") as Theme | null;
    if (saved === "light" || saved === "dark") return saved;
  } catch (err) { logWebDiagIfUnexpected("theme-context:readInitialTheme", err); }
  try {
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  } catch {
    return "light";
  }
}

function readInitialSkin(): Skin {
  if (typeof window === "undefined") return "aurora";
  try {
    const saved = localStorage.getItem("dr_skin") as Skin | null;
    return saved && SKINS.includes(saved) ? saved : "aurora";
  } catch {
    return "aurora";
  }
}

function readInitialGlass(): boolean {
  if (typeof window === "undefined") return true;
  try {
    return localStorage.getItem("dr_glass") !== "off";
  } catch {
    return true;
  }
}

interface ThemeSnapshot {
  theme: Theme;
  skin: Skin;
  glass: boolean;
}

const SERVER_THEME_SNAPSHOT: ThemeSnapshot = {
  theme: "light",
  skin: "aurora",
  glass: true,
};

let clientThemeSnapshot: ThemeSnapshot | null = null;
const themeListeners = new Set<() => void>();
let cleanupThemeMedia: (() => void) | null = null;

function notifyThemeListeners() {
  for (const cb of themeListeners) cb();
}

function readClientThemeSnapshot(): ThemeSnapshot {
  return {
    theme: readInitialTheme(),
    skin: readInitialSkin(),
    glass: readInitialGlass(),
  };
}

function getClientThemeSnapshot(): ThemeSnapshot {
  if (!clientThemeSnapshot) {
    clientThemeSnapshot = readClientThemeSnapshot();
  }
  return clientThemeSnapshot;
}

function getServerThemeSnapshot(): ThemeSnapshot {
  return SERVER_THEME_SNAPSHOT;
}

function publishThemeSnapshot(next: ThemeSnapshot) {
  clientThemeSnapshot = next;
  notifyThemeListeners();
}

function subscribeTheme(cb: () => void) {
  const wasEmpty = themeListeners.size === 0;
  themeListeners.add(cb);
  if (wasEmpty && typeof window !== "undefined") {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    const onMediaChange = (e: MediaQueryListEvent) => {
      let saved: string | null = null;
      try { saved = localStorage.getItem("dr_theme"); } catch (err) { logWebDiagIfUnexpected("theme-context:onMediaChange", err); }
      if (saved === "light" || saved === "dark") return;
      const cur = getClientThemeSnapshot();
      const nextTheme: Theme = e.matches ? "dark" : "light";
      if (cur.theme !== nextTheme) {
        publishThemeSnapshot({ ...cur, theme: nextTheme });
      }
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key !== null && e.key !== "dr_theme" && e.key !== "dr_skin" && e.key !== "dr_glass") return;
      const next = readClientThemeSnapshot();
      const cur = getClientThemeSnapshot();
      if (cur.theme !== next.theme || cur.skin !== next.skin || cur.glass !== next.glass) {
        publishThemeSnapshot(next);
      }
    };
    mq?.addEventListener("change", onMediaChange);
    window.addEventListener("storage", onStorage);
    cleanupThemeMedia = () => {
      mq?.removeEventListener("change", onMediaChange);
      window.removeEventListener("storage", onStorage);
    };
  }
  return () => {
    themeListeners.delete(cb);
    if (themeListeners.size === 0) {
      cleanupThemeMedia?.();
      cleanupThemeMedia = null;
      clientThemeSnapshot = null;
    }
  };
}

const noopSubscribe = () => () => {};
const getHydratedTrue = () => true;
const getHydratedFalse = () => false;

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  // Hydrate with SSR's light/aurora/glass=true first, then switch immediately to the client's
  // resolved theme/skin/glass via useSyncExternalStore. PLATFORM_SCRIPT already sets <html data-*>
  // synchronously before first paint, so there is zero FOUC and zero React #418 hydration mismatch.
  const { theme, skin, glass } = useSyncExternalStore(
    subscribeTheme,
    getClientThemeSnapshot,
    getServerThemeSnapshot,
  );
  const hydrated = useSyncExternalStore(noopSubscribe, getHydratedTrue, getHydratedFalse);

  // Sync <html data-*> attrs + favicon link + native topBarBg after hydration and on route/theme changes.
  useEffect(() => {
    if (!hydrated) return;
    applyAttrs(skin, theme, glass);
    const onActive = () => applyAttrs(skin, theme, glass);
    window.addEventListener("focus", onActive);
    window.addEventListener("memento_app_active", onActive);
    window.addEventListener("memento_route_surface", onActive);
    window.addEventListener("popstate", onActive);
    return () => {
      window.removeEventListener("focus", onActive);
      window.removeEventListener("memento_app_active", onActive);
      window.removeEventListener("memento_route_surface", onActive);
      window.removeEventListener("popstate", onActive);
    };
  }, [hydrated, skin, theme, glass]);

  const setTheme = useCallback(
    (t: Theme) => {
      try { localStorage.setItem("dr_theme", t); } catch (err) { logWebDiagIfUnexpected("theme-context:ThemeProvider", err); }
      const cur = getClientThemeSnapshot();
      publishThemeSnapshot({ ...cur, theme: t });
      applyAttrs(cur.skin, t, cur.glass);
    },
    [],
  );

  const setSkin = useCallback(
    (s: Skin) => {
      try { localStorage.setItem("dr_skin", s); } catch (err) { logWebDiagIfUnexpected("theme-context:ThemeProvider:L272", err); }
      const cur = getClientThemeSnapshot();
      publishThemeSnapshot({ ...cur, skin: s });
      applyAttrs(s, cur.theme, cur.glass);
    },
    [],
  );

  const setGlass = useCallback(
    (on: boolean) => {
      try { localStorage.setItem("dr_glass", on ? "on" : "off"); } catch (err) { logWebDiagIfUnexpected("theme-context:ThemeProvider:L282", err); }
      const cur = getClientThemeSnapshot();
      publishThemeSnapshot({ ...cur, glass: on });
      applyAttrs(cur.skin, cur.theme, on);
    },
    [],
  );

  const toggleTheme = useCallback(() => {
    setTheme(theme === "dark" ? "light" : "dark");
  }, [setTheme, theme]);

  const contextValue = useMemo(
    () => ({ theme, skin, glass, setTheme, setSkin, setGlass, toggleTheme }),
    [theme, skin, glass, setTheme, setSkin, setGlass, toggleTheme],
  );

  return (
    <Ctx.Provider value={contextValue}>
      {children}
    </Ctx.Provider>
  );
}

export const useTheme = () => useContext(Ctx);
