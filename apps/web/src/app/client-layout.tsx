"use client";

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import dynamic from "next/dynamic";
import { usePathname, useRouter } from "next/navigation";
import { AuthProvider, useAuth } from "@/lib/auth-context";
import { PluginProvider } from "@/lib/plugins-context";
import { DeviceProvider } from "@/lib/device-context";
import { ThemeProvider } from "@/lib/theme-context";
import { I18nProvider, useI18n } from "@/lib/i18n/provider";
import { isLocale } from "@/lib/i18n/loader";
import type { Locale } from "@/lib/i18n/types";
import { SidebarProvider, useSidebar } from "@/lib/sidebar-context";
import RouteKeepAlive from "@/components/layout/RouteKeepAlive";
import { AuroraBackdrop } from "@/components/aurora/AuroraBackdrop";
import { GlobalDialogHost } from "@/components/ui/ConfirmDialog";
import { reloadIfNewBuild, watchForNewBuild } from "@/lib/build-update";
import { consumePendingServerSwitchModal } from "@/lib/server-endpoint";
import { isTrustedMessageOrigin, resolveSafeInternalUrl } from "@/lib/navigation-security";
import { logWebDiag } from "@/lib/diag-log";
import { bindPageVisibilityAttribute } from "@/lib/page-visibility";
import { readLastAskConversationId, setLastAskConversationId } from "@/lib/ask/last-conversation";

const CommandPalette = dynamic(() => import("@/components/CommandPalette"), { ssr: false });
const ServerSwitchModal = dynamic(() => import("@/components/server/ServerSwitchModal"), { ssr: false });
const MobileConnectModal = dynamic(() => import("@/components/server/MobileConnectModal"), { ssr: false });
// Authenticated-only chrome: dynamically split so public landing ("/"), "/auth/*", and "/s/*"
// never download Sidebar, UserMenu, Header, or ActiveRunsMonitor in their initial JS bundle.
const Sidebar = dynamic(() => import("@/components/layout/Sidebar"), { ssr: false });
const Header = dynamic(() => import("@/components/layout/Header"), { ssr: false });
const ActiveRunsMonitor = dynamic(() => import("@/components/agent/ActiveRunsMonitor"), { ssr: false });

const SERVER_LOCALE: Locale = "zh-CN";

/** Detect the best initial locale on the client: user's saved choice → browser preference → zh-CN default. */
function detectClientLocale(): Locale {
  if (typeof window === "undefined") return SERVER_LOCALE;
  try {
    const saved = localStorage.getItem("dr_locale");
    if (isLocale(saved)) return saved;
  } catch (err) {
    logWebDiag("layout.read_locale_failed", err);
  }
  // Browser preference. navigator.languages is ordered by priority.
  const prefs = (navigator.languages && navigator.languages.length
    ? navigator.languages
    : [navigator.language || ""]);
  for (const p of prefs) {
    const lower = p.toLowerCase();
    if (lower.startsWith("zh")) return "zh-CN";
    if (lower.startsWith("en")) return "en-US";
  }
  return SERVER_LOCALE;
}

let cachedClientLocale: Locale | null = null;
const localeListeners = new Set<() => void>();

function notifyLocaleListeners() {
  for (const cb of localeListeners) cb();
}

function handleLocaleStorageEvent(e: StorageEvent) {
  if (e.key !== null && e.key !== "dr_locale") return;
  const next = detectClientLocale();
  if (next !== cachedClientLocale) {
    cachedClientLocale = next;
    notifyLocaleListeners();
  }
}

function subscribeLocale(cb: () => void) {
  const wasEmpty = localeListeners.size === 0;
  localeListeners.add(cb);
  if (wasEmpty && typeof window !== "undefined") {
    window.addEventListener("storage", handleLocaleStorageEvent);
  }
  return () => {
    localeListeners.delete(cb);
    if (localeListeners.size === 0) {
      cachedClientLocale = null;
      if (typeof window !== "undefined") {
        window.removeEventListener("storage", handleLocaleStorageEvent);
      }
    }
  };
}

function getClientLocaleSnapshot(): Locale {
  if (cachedClientLocale === null) {
    cachedClientLocale = detectClientLocale();
  }
  return cachedClientLocale;
}

function getServerLocaleSnapshot(): Locale {
  return SERVER_LOCALE;
}

function publishLocale(next: Locale) {
  cachedClientLocale = next;
  try {
    localStorage.setItem("dr_locale", next);
  } catch (err) {
    logWebDiag("layout.save_locale_failed", err, { next });
  }
  notifyLocaleListeners();
}

function DocumentLocaleSync({ pathname }: { pathname: string | null }) {
  const { locale, t } = useI18n();

  // Server metadata (layout.tsx) hard-codes English tab title since it can't
  // read locale. On every route change, Next.js App Router re-applies the
  // layout metadata — including the English title — which clobbers whatever
  // we set on mount. Re-assert on every locale AND pathname change.
  useEffect(() => {
    document.documentElement.lang = locale === "zh-CN" ? "zh" : "en";
    // Preserve per-share document.title set by SSR generateMetadata and /s/[token] client state.
    if (pathname && (pathname === "/s" || pathname.startsWith("/s/"))) {
      return;
    }
    document.title = `${t.app.title} — ${t.app.subtitle}`;
  }, [locale, t.app.title, t.app.subtitle, pathname]);

  return null;
}

export default function ClientLayout({ children }: { children: React.ReactNode }) {
  // Hydrate with SSR's zh-CN first, then immediately switch to the client's saved/browser locale
  // via useSyncExternalStore — eliminates React #418 hydration mismatch without setState-in-effect.
  const locale = useSyncExternalStore(subscribeLocale, getClientLocaleSnapshot, getServerLocaleSnapshot);
  const pathname = usePathname();

  const handleSetLocale = useCallback((l: Locale) => {
    publishLocale(l);
  }, []);

  // Pause CSS animations via html[data-page-hidden="1"] whenever the tab/WebView is hidden
  useEffect(() => bindPageVisibilityAttribute(), []);

  // Register PWA Service Worker for cache-first static asset delivery
  useEffect(() => {
    if (typeof window !== "undefined" && "serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js").catch((err) => {
        logWebDiag("layout.sw_register_failed", err);
      });
    }
  }, []);

  return (
    <ThemeProvider>
      <I18nProvider locale={locale} onLocaleChange={handleSetLocale}>
        <DocumentLocaleSync pathname={pathname} />
        <AuthProvider>
          <AuroraBackdrop />
          <GlobalDialogHost />
          <AppShell>{children}</AppShell>
        </AuthProvider>
      </I18nProvider>
    </ThemeProvider>
  );
}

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
  const { user } = useAuth();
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
    <div className={`min-h-dvh ${isAskRoute ? "h-[100dvh] overflow-hidden" : ""}`}>
      <Sidebar open={sidebarOpen} onClose={() => setSidebarOpen(false)} />
      <div className={`memento-main-pane transition-[margin-left] duration-200 ease-in-out ${collapsed ? "lg:ml-[68px]" : "lg:ml-60"} relative z-0 ${isAskRoute ? "h-full overflow-hidden" : ""}`}>
        <Header onMenuToggle={() => setSidebarOpen((v) => !v)} className={isAskRoute ? "hidden" : "flex"} />
        <main
          className={
            isAskRoute
              ? "p-0 h-full overflow-hidden"
              : isStageRoute
                ? "memento-scroll-main memento-stage-main pt-[calc(3.5rem+env(safe-area-inset-top,0px))] px-3 pb-2 sm:pt-[calc(4rem+env(safe-area-inset-top,0px))] sm:px-5 sm:pb-5 md:pt-[calc(4rem+env(safe-area-inset-top,0px))] md:px-7 md:pb-6"
                : "memento-scroll-main pt-[calc(3.5rem+env(safe-area-inset-top,0px))] px-3 pb-4 sm:pt-[calc(4rem+env(safe-area-inset-top,0px))] sm:px-5 sm:pb-5 md:pt-[calc(4rem+env(safe-area-inset-top,0px))] md:px-7 md:pb-6"
          }
        >
          <RouteKeepAlive key={user?.id ?? "anon"}>{children}</RouteKeepAlive>
        </main>
      </div>
    </div>
  );
}

/**
 * Determines whether the authenticated app shell (Sidebar + Header + RouteKeepAlive) should render.
 * Public landing ("/"), public shares ("/s/*"), and all auth pages ("/auth/*") MUST stay on the
 * plain layout so logging in / registering never mounts the sidebar around the auth form or resets
 * auth-page state before navigating to /ask.
 */
export function isAuthedAppLayout(pathname: string | null, loading: boolean, token: string | null): boolean {
  const path = pathname || "";
  const isLanding = path === "/";
  const isSharePage = path.startsWith("/s/") || path === "/s";
  const isAuthPage = path === "/auth" || path.startsWith("/auth/");
  return !(isLanding || isSharePage || isAuthPage || loading || !token);
}

/** Renders Sidebar+Header only inside the authenticated app; the public
 *  landing page ("/") and auth pages always use plain layout. */
function AppShell({ children }: { children: React.ReactNode }) {
  const { token, loading } = useAuth();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [commandPaletteMounted, setCommandPaletteMounted] = useState(false);
  const [serverSwitchMounted, setServerSwitchMounted] = useState(false);
  const [mobileConnectMounted, setMobileConnectMounted] = useState(false);
  const pathname = usePathname();
  const router = useRouter();

  const isAuthedApp = isAuthedAppLayout(pathname, loading, token);

  // Lazy-mount global modals only when actually invoked (reduces initial JS payload)
  useEffect(() => {
    if (serverSwitchMounted) return;
    const onOpenServerSwitch = () => {
      consumePendingServerSwitchModal();
      setServerSwitchMounted(true);
    };
    window.addEventListener("memento:open-server-switch", onOpenServerSwitch);
    queueMicrotask(() => {
      if (consumePendingServerSwitchModal()) setServerSwitchMounted(true);
    });
    return () => window.removeEventListener("memento:open-server-switch", onOpenServerSwitch);
  }, [serverSwitchMounted]);

  useEffect(() => {
    if (mobileConnectMounted) return;
    const onOpenMobileConnect = () => setMobileConnectMounted(true);
    window.addEventListener("memento:open-mobile-connect", onOpenMobileConnect);
    return () => window.removeEventListener("memento:open-mobile-connect", onOpenMobileConnect);
  }, [mobileConnectMounted]);

  useEffect(() => {
    if (!isAuthedApp || commandPaletteMounted) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCommandPaletteMounted(true);
      }
    };
    const onOpenSearch = () => setCommandPaletteMounted(true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("memento:open-search", onOpenSearch);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("memento:open-search", onOpenSearch);
    };
  }, [isAuthedApp, commandPaletteMounted]);

  useEffect(() => {
    if (typeof window === "undefined") return;

    const openAskChat = (convId: string, options?: { force?: boolean }) => {
      if (!convId) return;
      setLastAskConversationId(convId);
      try {
        localStorage.setItem("memento_pending_jump_conv_id", convId);
      } catch (err) {
        logWebDiag("layout.save_pending_jump_failed", err, { convId });
      }
      const targetUrl = `/ask?id=${encodeURIComponent(convId)}&scroll=bottom`;
      if (!window.location.pathname.startsWith("/ask")) {
        router.push(targetUrl);
      } else {
        window.history.pushState(null, "", targetUrl);
      }
      window.dispatchEvent(
        new CustomEvent("memento_switch_chat", {
          detail: { id: convId, forceReload: Boolean(options?.force), scrollToBottom: true },
        }),
      );
    };

    const clientPush = (path: string) => {
      const safePath = resolveSafeInternalUrl(path, window.location.origin);
      if (!safePath) return;
      router.push(safePath);
    };

    const navigate = (url: string) => {
      const safePath = resolveSafeInternalUrl(url, window.location.origin);
      if (!safePath) return;
      try {
        const parsed = new URL(safePath, window.location.origin);
        if (parsed.pathname === "/ask" || parsed.pathname.startsWith("/ask/")) {
          const id = parsed.searchParams.get("id") || readLastAskConversationId();
          if (id) {
            openAskChat(id);
            return;
          }
          router.push("/ask");
          return;
        }
        router.push(parsed.pathname + parsed.search + parsed.hash);
      } catch (err) {
        logWebDiag("layout.navigate_parse_failed", err, { safePath });
      }
    };

    window.__memento_client_push = clientPush;
    window.__memento_open_chat = openAskChat;
    window.__memento_navigate = navigate;

    const handleNativeMessage = (event: MessageEvent) => {
      const hasNativeBridge = Boolean(window.ReactNativeWebView || window.mementoDesktop);
      if (!isTrustedMessageOrigin(event.origin, window.location.origin, hasNativeBridge)) {
        return;
      }
      try {
        const raw = typeof event.data === "string" ? JSON.parse(event.data) : event.data;
        if (raw && raw.type === "deep_link" && typeof raw.url === "string") {
          const safePath = resolveSafeInternalUrl(raw.url, window.location.origin);
          if (!safePath) return;
          window.__memento_navigate?.(safePath);
        }
      } catch (err) {
        logWebDiag("layout.native_message_parse_failed", err);
      }
    };
    window.addEventListener("message", handleNativeMessage);
    return () => {
      window.removeEventListener("message", handleNativeMessage);
      delete window.__memento_client_push;
      delete window.__memento_open_chat;
      delete window.__memento_navigate;
    };
  }, [router]);

  // Save current route for seamless session restoration on reopening
  useEffect(() => {
    if (typeof window === "undefined" || !pathname) return;
    const isPublic = pathname === "/" || pathname.startsWith("/auth/") || pathname.startsWith("/s/");
    if (!isPublic) {
      try {
        const full = window.location.pathname + window.location.search;
        localStorage.setItem("memento_last_route", full);
      } catch (err) {
        logWebDiag("layout.save_last_route_failed", err, { pathname });
      }
    }
  }, [pathname]);

  // Long-open windows (desktop, phone) reload onto a newly deployed build
  useEffect(() => watchForNewBuild(), []);
  useEffect(() => reloadIfNewBuild(), [pathname]);

  return (
    <>
      {serverSwitchMounted && <ServerSwitchModal initialOpen />}
      {mobileConnectMounted && <MobileConnectModal initialOpen />}
      {!isAuthedApp ? (
        <main className="min-h-dvh">{children}</main>
      ) : (
        <PluginProvider>
          <SidebarProvider>
            <DeviceProvider>
              {/* Global Cmd/Ctrl+K search. Inside DeviceProvider (it reads the device
                  filter) and inside the authed branch, so it never mounts on the
                  landing or public share pages. */}
              {commandPaletteMounted && <CommandPalette initialOpen />}
              <ActiveRunsMonitor />
              <AppShellInner sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen}>
                {children}
              </AppShellInner>
            </DeviceProvider>
          </SidebarProvider>
        </PluginProvider>
      )}
    </>
  );
}
