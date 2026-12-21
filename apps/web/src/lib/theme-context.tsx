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
    light: { surface: "#FFFFFF", pageBg: "#F7F9FC", border: "rgba(24, 18, 42, 0.14)", accent: "#6246C9", accentSoft: "rgba(98, 70, 201, 0.10)", fg: "#343D52" },
    dark: { surface: "#191D2A", pageBg: "#10121B", border: "rgba(255, 255, 255, 0.16)", accent: "#A78BFA", accentSoft: "rgba(167, 139, 250, 0.15)", fg: "#CDD4E3" },
  },
  arc: {
    light: { surface: "#FFFFFF", pageBg: "#FAFAF7", border: "rgba(0, 0, 0, 0.13)", accent: "#C2410C", accentSoft: "rgba(194, 65, 12, 0.10)", fg: "#3A3A38" },
    dark: { surface: "#141413", pageBg: "#0B0B0A", border: "rgba(255, 255, 255, 0.13)", accent: "#F97316", accentSoft: "rgba(249, 115, 22, 0.16)", fg: "#C8C8C3" },
  },
  baseline: {
    light: { surface: "#FFFFFF", pageBg: "#F9FAFB", border: "#D1D5DB", accent: "#2563EB", accentSoft: "rgba(37, 99, 235, 0.12)", fg: "#374151" },
    dark: { surface: "#1E293B", pageBg: "#0F172A", border: "#475569", accent: "#3B82F6", accentSoft: "rgba(59, 130, 246, 0.18)", fg: "#CBD5E1" },
  },
};

let lastSentDesktopTheme: string | null = null;
let lastSentDesktopGlass: boolean | null = null;

function applyAttrs(skin: Skin, theme: Theme, glass: boolean) {
  if (typeof document === "undefined") return;
  document.documentElement.setAttribute("data-skin", skin);
  document.documentElement.setAttribute("data-theme", theme);
  document.documentElement.setAttribute("data-glass", glass ? "on" : "off");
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

  // Sync theme-color and native shell status bar + bottom tab bar with the exact active skin tokens
  const isDark = theme === "dark";
  const fallback = SKIN_CHROME[skin]?.[theme] ?? SKIN_CHROME.aurora[theme];
  const cs = typeof window !== "undefined" ? window.getComputedStyle(document.documentElement) : null;
  const pickVar = (name: string, fb: string) => cs?.getPropertyValue(name)?.trim() || fb;
  const surface = pickVar("--aurora-surface-solid", fallback.surface);
  const pageBg = pickVar("--aurora-bg", fallback.pageBg);
  const border = pickVar("--aurora-border-strong", fallback.border);
  const accent = pickVar("--aurora-accent", fallback.accent);
  const accentSoft = pickVar("--aurora-accent-soft", fallback.accentSoft);
  const fg = pickVar("--aurora-fg2", fallback.fg);

  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement("meta");
    meta.name = "theme-color";
    document.head.appendChild(meta);
  }
  meta.content = surface;

  // The desktop app: what the system draws (title bar on Windows, macOS vibrancy, scroll bars, menus).
  // Deduplicate IPC writes so routine window focus / wake events never re-apply Windows 11 Mica or rewrite prefs to disk.
  const dt = window.mementoDesktop;
  document.documentElement.setAttribute("data-native-glass", dt?.nativeGlass ? "1" : "0");
  // Not chosen in the app: "system", so the page keeps seeing the system's changes (Electron's
  // prefers-color-scheme follows nativeTheme.themeSource)
  let chosen: string | null = null;
  try { chosen = localStorage.getItem("dr_theme"); } catch (err) { logWebDiagIfUnexpected("theme-context:applyAttrs", err); }
  const desiredDesktopTheme: "light" | "dark" | "system" = chosen === "light" || chosen === "dark" ? theme : "system";
  if (dt?.setTheme && lastSentDesktopTheme !== desiredDesktopTheme) {
    lastSentDesktopTheme = desiredDesktopTheme;
    void dt.setTheme(desiredDesktopTheme)?.catch?.((err) => {
      lastSentDesktopTheme = null;
      logWebDiagIfUnexpected("theme-context:applyAttrs:L92", err);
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
    try {
      bridge.postMessage(
        JSON.stringify({
          type: "theme",
          bg: surface,
          pageBg,
          surface,
          border,
          accent,
          accentSoft,
          fg,
          dark: isDark,
          glass,
        }),
      );
    } catch (err) { logWebDiagIfUnexpected("theme-context:applyAttrs:L112", err); }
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
