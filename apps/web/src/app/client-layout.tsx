"use client";

import { useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { AuthProvider, useAuth } from "@/lib/auth-context";
import { PluginProvider } from "@/lib/plugins-context";
import { DeviceProvider } from "@/lib/device-context";
import { ThemeProvider } from "@/lib/theme-context";
import { I18nContext, locales, type Locale } from "@/lib/i18n";
import Sidebar from "@/components/layout/Sidebar";
import Header from "@/components/layout/Header";
import { AuroraBackdrop } from "@/components/aurora/AuroraBackdrop";
import CommandPalette from "@/components/CommandPalette";
import ActiveRunsMonitor from "@/components/agent/ActiveRunsMonitor";
import ServerSwitchModal from "@/components/server/ServerSwitchModal";
import MobileConnectModal from "@/components/server/MobileConnectModal";
import { reloadIfNewBuild, watchForNewBuild } from "@/lib/build-update";

/** Detect the best initial locale: user's saved choice → browser preference → zh-CN default. */
function detectInitialLocale(): Locale {
  if (typeof window === "undefined") return "zh-CN";
  const saved = localStorage.getItem("dr_locale") as Locale | null;
  if (saved && saved in locales) return saved;
  // Browser preference. navigator.languages is ordered by priority.
  const prefs = (navigator.languages && navigator.languages.length
    ? navigator.languages
    : [navigator.language || ""]);
  for (const p of prefs) {
    const lower = p.toLowerCase();
    if (lower.startsWith("zh")) return "zh-CN";
    if (lower.startsWith("en")) return "en-US";
  }
  return "zh-CN";
}

export default function ClientLayout({ children }: { children: React.ReactNode }) {
  // Lazy init: first saved choice, else browser pref, else zh-CN. Avoids
  // setState-in-effect cascading render.
  const [locale, setLocale] = useState<Locale>(detectInitialLocale);
  const t = locales[locale].translations;
  const pathname = usePathname();

  const handleSetLocale = (l: Locale) => {
    setLocale(l);
    localStorage.setItem("dr_locale", l);
  };

  // Server metadata (layout.tsx) hard-codes English tab title since it can't
  // read locale. On every route change, Next.js App Router re-applies the
  // layout metadata — including the English title — which clobbers whatever
  // we set on mount. Re-assert on every locale AND pathname change.
  useEffect(() => {
    document.title = `${t.app.title} — ${t.app.subtitle}`;
    document.documentElement.lang = locale === "zh-CN" ? "zh" : "en";
  }, [locale, t.app.title, t.app.subtitle, pathname]);

  // Register PWA Service Worker for cache-first static asset delivery
  useEffect(() => {
    if (typeof window !== "undefined" && "serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js").catch(() => {});
    }
  }, []);

  return (
    <ThemeProvider>
      <I18nContext.Provider value={{ locale, t, setLocale: handleSetLocale }}>
        <AuthProvider>
          <PluginProvider>
            <AuroraBackdrop />
            <AppShell>{children}</AppShell>
          </PluginProvider>
        </AuthProvider>
      </I18nContext.Provider>
    </ThemeProvider>
  );
}

import { SidebarProvider, useSidebar } from "@/lib/sidebar-context";
import RouteKeepAlive from "@/components/layout/RouteKeepAlive";

function AppShellInner({
  sidebarOpen,
  setSidebarOpen,
  children,
}: {
  sidebarOpen: boolean;
  setSidebarOpen: React.Dispatch<React.SetStateAction<boolean>>;
  children: React.ReactNode;
}) {
  const { collapsed } = useSidebar();
  const pathname = usePathname();
  const isAskRoute = Boolean(pathname && (pathname === "/ask" || pathname.startsWith("/ask/")));
  const isStageRoute = Boolean(
    pathname &&
      (pathname === "/memory" ||
        pathname === "/memory/persona" ||
        pathname.startsWith("/memory/persona/") ||
        pathname === "/skills" ||
        pathname.startsWith("/skills/")),
  );

  useEffect(() => {
    const handleToggle = () => setSidebarOpen((v) => !v);
    window.addEventListener("memento_toggle_sidebar", handleToggle);
    return () => window.removeEventListener("memento_toggle_sidebar", handleToggle);
  }, [setSidebarOpen]);

  return (
    <div className={`min-h-screen ${isAskRoute ? "h-[100dvh] overflow-hidden" : ""}`}>
      <Sidebar open={sidebarOpen} onClose={() => setSidebarOpen(false)} />
      <div className={`memento-main-pane transition-[margin-left] duration-200 ease-in-out ${collapsed ? "lg:ml-[68px]" : "lg:ml-60"} relative z-0 ${isAskRoute ? "h-full overflow-hidden" : ""}`}>
        <Header onMenuToggle={() => setSidebarOpen((v) => !v)} className={isAskRoute ? "hidden" : "flex"} />
        <main
          className={
            isAskRoute
              ? "p-0 h-full overflow-hidden"
              : isStageRoute
                ? "memento-scroll-main memento-stage-main pt-14 px-3 pb-2 sm:pt-16 sm:px-5 sm:pb-5 md:pt-16 md:px-7 md:pb-6"
                : "memento-scroll-main pt-14 px-3 pb-4 sm:pt-16 sm:px-5 sm:pb-5 md:pt-16 md:px-7 md:pb-6"
          }
        >
          <RouteKeepAlive>{children}</RouteKeepAlive>
        </main>
      </div>
    </div>
  );
}

/** Renders Sidebar+Header only inside the authenticated app; the public
 *  landing page ("/") and auth pages always use plain layout. */
function AppShell({ children }: { children: React.ReactNode }) {
  const { token, loading } = useAuth();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const pathname = usePathname();
  const router = useRouter();

  useEffect(() => {
    if (typeof window !== "undefined") {
      const openAskChat = (convId: string, options?: { force?: boolean }) => {
        if (!convId) return;
        try {
          localStorage.setItem("memento_last_ask_conv_id", convId);
          localStorage.setItem("memento_pending_jump_conv_id", convId);
        } catch {}
        const targetUrl = `/ask?id=${encodeURIComponent(convId)}&scroll=bottom`;
        if (!window.location.pathname.startsWith("/ask")) {
          router.push(targetUrl);
        } else {
          window.history.pushState(null, "", targetUrl);
        }
        const dispatchSwitch = () => {
          window.dispatchEvent(
            new CustomEvent("memento_switch_chat", {
              detail: { id: convId, forceReload: Boolean(options?.force), scrollToBottom: true },
            })
          );
        };
        dispatchSwitch();
      };

      (window as unknown as { __memento_client_push?: (path: string) => void }).__memento_client_push = (path: string) => {
        router.push(path);
      };
      (window as unknown as { __memento_open_chat?: (id: string, options?: { force?: boolean }) => void }).__memento_open_chat = openAskChat;
      (window as unknown as { __memento_navigate?: (url: string) => void }).__memento_navigate = (url: string) => {
        if (!url) return;
        try {
          const parsed = new URL(url, window.location.origin);
          if (parsed.pathname === "/ask" || parsed.pathname.startsWith("/ask/")) {
            const id = parsed.searchParams.get("id") || localStorage.getItem("memento_last_ask_conv_id");
            if (id) {
              openAskChat(id);
              return;
            }
            router.push("/ask");
            return;
          }
          if (parsed.origin === window.location.origin) {
            router.push(parsed.pathname + parsed.search + parsed.hash);
            return;
          }
        } catch {}
        window.location.href = url;
      };

      const handleNativeMessage = (event: MessageEvent) => {
        try {
          const raw = typeof event.data === "string" ? JSON.parse(event.data) : event.data;
          if (raw && raw.type === "deep_link" && raw.url) {
            (window as unknown as { __memento_navigate?: (url: string) => void }).__memento_navigate?.(raw.url);
          }
        } catch {}
      };
      window.addEventListener("message", handleNativeMessage);
      return () => {
        window.removeEventListener("message", handleNativeMessage);
        if (typeof window !== "undefined") {
          delete (window as unknown as { __memento_client_push?: unknown }).__memento_client_push;
        }
      };
    }
  }, [router]);

  // Save current route for seamless session restoration on reopening
  useEffect(() => {
    if (typeof window === "undefined" || !pathname) return;
    const isPublic = pathname === "/" || pathname.startsWith("/auth/") || pathname.startsWith("/s/");
    if (!isPublic) {
      try {
        const full = window.location.pathname + window.location.search;
        localStorage.setItem("memento_last_route", full);
      } catch {}
    }
  }, [pathname]);

  // Long-open windows (desktop, phone) reload onto a newly deployed build
  useEffect(() => watchForNewBuild(), []);
  useEffect(() => reloadIfNewBuild(), [pathname]);

  // Always plain layout for the marketing landing page — its own nav is
  // rendered by the landing component itself.
  const isLanding = pathname === "/";
  // Public share pages are read-only and shouldn't show the app sidebar
  // (visitors have no account; the sidebar wouldn't work anyway).
  const isSharePage = pathname.startsWith("/s/") || pathname === "/s";

  if (isLanding || isSharePage || loading || !token) {
    return (
      <>
        <ServerSwitchModal />
        <MobileConnectModal />
        <main className="min-h-screen">{children}</main>
      </>
    );
  }

  return (
    <SidebarProvider>
      <DeviceProvider>
        <ServerSwitchModal />
        <MobileConnectModal />
        {/* Global Cmd/Ctrl+K search. Inside DeviceProvider (it reads the device
            filter) and inside the authed branch, so it never mounts on the
            landing or public share pages. */}
        <CommandPalette />
        <ActiveRunsMonitor />
        <AppShellInner sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen}>
          {children}
        </AppShellInner>
      </DeviceProvider>
    </SidebarProvider>
  );
}
