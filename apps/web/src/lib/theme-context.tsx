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
  Record<Theme, { surface: string; pageBg: string; border: string; accent: string; accentSoft: string; fg: string }>
> = {
  aurora: {
    light: { surface: "#FFFFFF", pageBg: "#F8F8FA", border: "rgba(18, 20, 26, 0.14)", accent: "#2B4C7E", accentSoft: "rgba(43, 76, 126, 0.085)", fg: "#373C47" },
    dark: { surface: "#181B21", pageBg: "#121418", border: "rgba(255, 255, 255, 0.15)", accent: "#93B1D8", accentSoft: "rgba(147, 177, 216, 0.12)", fg: "#C8CDD6" },
  },
  arc: {
    light: { surface: "#FFFFFF", pageBg: "#FAF8F5", border: "rgba(0, 0, 0, 0.13)", accent: "#8C5A2B", accentSoft: "rgba(140, 90, 43, 0.085)", fg: "#3D3935" },
    dark: { surface: "#1A1816", pageBg: "#121110", border: "rgba(255, 255, 255, 0.13)", accent: "#D8B27A", accentSoft: "rgba(216, 178, 122, 0.12)", fg: "#CAC5BD" },
  },
  baseline: {
    light: { surface: "#FFFFFF", pageBg: "#F7F9F8", border: "rgba(15, 23, 42, 0.16)", accent: "#1B5E4B", accentSoft: "rgba(27, 94, 75, 0.085)", fg: "#33423D" },
    dark: { surface: "#181E1C", pageBg: "#111514", border: "rgba(148, 163, 184, 0.28)", accent: "#7CC6AE", accentSoft: "rgba(124, 198, 174, 0.12)", fg: "#C5D1CC" },
  },
};

let lastSentDesktopTheme: string | null = null;
let lastSentDesktopSkin: Skin | null = null;
let lastSentDesktopGlass: boolean | null = null;
let lastDesktopBridgeRef: unknown = null;
let lastAppliedThemeKey: string | null = null;
let lastComputedChrome: {
  surface: string;
  pageBg: string;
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
  // Skip redundant getComputedStyle() reads when focus/app_active fires with unchanged skin/theme/glass.
  const isDark = theme === "dark";
  const themeKey = `${skin}|${theme}|${glassVal}|${nativeGlassVal}`;
  let chrome = lastComputedChrome;
  if (attrsChanged || themeKey !== lastAppliedThemeKey || !chrome) {
    const fallback = SKIN_CHROME[skin]?.[theme] ?? SKIN_CHROME.aurora[theme];
    const cs = typeof window !== "undefined" ? window.getComputedStyle(root) : null;
    const pickVar = (name: string, fb: string) => cs?.getPropertyValue(name)?.trim() || fb;
    chrome = {
      surface: pickVar("--aurora-surface-solid", fallback.surface),
      pageBg: pickVar("--aurora-bg", fallback.pageBg),
      border: pickVar("--aurora-border-strong", fallback.border),
      accent: pickVar("--aurora-accent", fallback.accent),
      accentSoft: pickVar("--aurora-accent-soft", fallback.accentSoft),
      fg: pickVar("--aurora-fg2", fallback.fg),
    };
    lastAppliedThemeKey = themeKey;
    lastComputedChrome = chrome;
  }

  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement("meta");
    meta.name = "theme-color";
    document.head.appendChild(meta);
  }
  if (meta.content !== chrome.surface) {
    meta.content = chrome.surface;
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

  // Sync <html data-*> attrs + favicon link after hydration and whenever theme/skin/glass change.
  useEffect(() => {
    if (!hydrated) return;
    applyAttrs(skin, theme, glass);
    const onActive = () => applyAttrs(skin, theme, glass);
    window.addEventListener("focus", onActive);
    window.addEventListener("memento_app_active", onActive);
    return () => {
      window.removeEventListener("focus", onActive);
      window.removeEventListener("memento_app_active", onActive);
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
