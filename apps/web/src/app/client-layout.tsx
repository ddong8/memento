"use client";

import { startTransition, useCallback, useEffect, useState, useSyncExternalStore } from "react";
import dynamic from "next/dynamic";
import { usePathname, useRouter } from "next/navigation";
import { AuthProvider, useAuth } from "@/lib/auth-context";
import { ThemeProvider } from "@/lib/theme-context";
import { PublicI18nProvider } from "@/lib/i18n/public-provider";
import { isLocale, useI18n } from "@/lib/i18n/context";
import type { Locale } from "@/lib/i18n/types";
import { AuroraBackdrop } from "@/components/aurora/AuroraBackdrop";
import { ErrorBoundary } from "@/components/aurora/ErrorBoundary";
import { installChunkErrorRecovery, reloadIfNewBuild, watchForNewBuild } from "@/lib/build-update";
import { consumePendingServerSwitchModal } from "@/lib/server-endpoint";
import { isTrustedMessageOrigin, resolveSafeInternalUrl } from "@/lib/navigation-security";
import { logWebDiag } from "@/lib/diag-log";
import { bindPageVisibilityAttribute } from "@/lib/page-visibility";
import { readLastAskConversationId, setLastAskConversationId } from "@/lib/ask/last-conversation";

const ServerSwitchModal = dynamic(() => import("@/components/server/ServerSwitchModal"), { ssr: false });
// Authenticated-only providers & chrome: dynamically split so pure public routes ("/", "/auth/*",
// "/s/*", and unauthenticated "/privacy" & "/support") never download PluginProvider, DeviceProvider,
// SidebarProvider, RouteKeepAlive, GlobalDialogHost, Sidebar, Header, ActiveRunsMonitor, CommandPalette,
// or full authenticated i18n slices in their initial JS bundle.
let authedShellPreloadPromise: Promise<unknown> | null = null;

/** Eagerly fetch the AuthenticatedAppShell chunk in parallel with `/api/auth/me` once a token is present. */
export function preloadAuthenticatedAppShell(): Promise<unknown> {
  if (!authedShellPreloadPromise) {
    authedShellPreloadPromise = import("@/components/layout/AuthenticatedAppShell").catch((err) => {
      authedShellPreloadPromise = null;
      throw err;
    });
  }
  return authedShellPreloadPromise;
}

const AuthenticatedAppShell = dynamic(() => import("@/components/layout/AuthenticatedAppShell"), {
  ssr: false,
  loading: () => <AuthTransitionShell />,
});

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
  const prefs =
    navigator.languages && navigator.languages.length
      ? navigator.languages
      : [navigator.language || ""];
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
  const isShareRoute = Boolean(pathname && (pathname === "/s" || pathname.startsWith("/s/")));

  const handleSetLocale = useCallback((l: Locale) => {
    publishLocale(l);
  }, []);

  // Pause CSS animations via html[data-page-hidden="1"] whenever the tab/WebView is hidden
  useEffect(() => bindPageVisibilityAttribute(), []);

  // Catch ChunkLoadError / failed Next.js chunk scripts & CSS / rejected dynamic imports globally
  useEffect(() => installChunkErrorRecovery(), []);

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
      <PublicI18nProvider locale={locale} onLocaleChange={handleSetLocale} includeShare={isShareRoute}>
        <DocumentLocaleSync pathname={pathname} />
        <AuthProvider>
          <AuroraBackdrop />
          <ErrorBoundary variant="page" label="AppShell">
            <AppShell locale={locale} onLocaleChange={handleSetLocale}>
              {children}
            </AppShell>
          </ErrorBoundary>
        </AuthProvider>
      </PublicI18nProvider>
    </ThemeProvider>
  );
}

/**
 * Public routes that intentionally render without the authenticated app chrome when logged out
 * (or always, for landing/share/auth pages). Protected app routes instead show a theme-aware
 * loading shell during auth verification / redirect-to-login transitions to prevent white flashes.
 */
export function isPublicRoutePath(pathname: string | null): boolean {
  if (!pathname) return true;
  return (
    pathname === "/" ||
    pathname === "/s" ||
    pathname.startsWith("/s/") ||
    pathname === "/auth" ||
    pathname.startsWith("/auth/") ||
    pathname === "/privacy" ||
    pathname.startsWith("/privacy/") ||
    pathname === "/support" ||
    pathname.startsWith("/support/")
  );
}

function AuthTransitionShell() {
  return (
    <div
      data-memento-shell="loading"
      aria-busy="true"
      className="min-h-dvh w-full overflow-x-hidden flex"
      style={{ background: "var(--aurora-bg)" }}
    >
      <aside
        aria-hidden="true"
        className="hidden lg:flex w-60 shrink-0 flex-col justify-between p-4 border-r"
        style={{
          borderColor: "var(--aurora-border)",
          background: "var(--aurora-surface-mute)",
        }}
      >
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-2.5 px-1 py-1">
            <div className="aurora-skeleton h-7 w-7 rounded-lg" />
            <div className="aurora-skeleton h-4 w-24 rounded-md" />
          </div>
          <div className="mt-2 flex flex-col gap-2">
            <div className="aurora-skeleton h-9 w-full rounded-xl" />
            <div className="aurora-skeleton h-9 w-full rounded-xl" />
            <div className="aurora-skeleton h-9 w-11/12 rounded-xl" />
            <div className="aurora-skeleton h-9 w-5/6 rounded-xl" />
          </div>
        </div>
        <div className="flex items-center gap-2.5 px-1 pt-3 border-t" style={{ borderColor: "var(--aurora-border)" }}>
          <div className="aurora-skeleton h-8 w-8 rounded-full" />
          <div className="flex flex-1 flex-col gap-2">
            <div className="aurora-skeleton h-3 w-20 rounded" />
            <div className="aurora-skeleton h-3 w-28 rounded" />
          </div>
        </div>
      </aside>

      <div className="flex-1 min-w-0 flex flex-col p-4 sm:p-6 gap-4">
        <div className="flex items-center justify-between gap-3">
          <div className="aurora-skeleton h-7 w-40 rounded-lg" />
          <div className="flex items-center gap-2">
            <div className="aurora-skeleton h-7 w-20 rounded-lg" />
            <div className="aurora-skeleton h-7 w-7 rounded-lg" />
          </div>
        </div>
        <div className="flex-1 flex flex-col gap-3 max-w-3xl w-full mx-auto pt-4">
          <div className="aurora-skeleton h-16 w-full rounded-2xl" />
          <div className="aurora-skeleton h-28 w-full rounded-2xl" />
          <div className="aurora-skeleton h-20 w-4/5 rounded-2xl" />
        </div>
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
function AppShell({
  locale,
  onLocaleChange,
  children,
}: {
  locale: Locale;
  onLocaleChange: (next: Locale) => void;
  children: React.ReactNode;
}) {
  const { token, loading } = useAuth();
  const [serverSwitchMounted, setServerSwitchMounted] = useState(false);
  const pathname = usePathname();
  const router = useRouter();

  const isAuthedApp = isAuthedAppLayout(pathname, loading, token);
  const isPublicRoute = isPublicRoutePath(pathname);

  // Kick off AuthenticatedAppShell chunk download as soon as a token is present on an app route,
  // running in parallel with `/api/auth/me` instead of waiting serially behind it.
  useEffect(() => {
    const path = pathname || "";
    const isPlainPublic =
      path === "/" ||
      path === "/s" ||
      path.startsWith("/s/") ||
      path === "/auth" ||
      path.startsWith("/auth/");
    if (isPlainPublic) return;
    let hasToken = Boolean(token);
    if (!hasToken && typeof window !== "undefined") {
      try {
        hasToken = Boolean(localStorage.getItem("dr_token"));
      } catch {
        hasToken = false;
      }
    }
    if (hasToken) {
      void preloadAuthenticatedAppShell().catch((err) => {
        logWebDiag("layout.preload_authed_shell_failed", err);
      });
    }
  }, [pathname, token]);

  // Lazy-mount ServerSwitchModal only when actually invoked (works on /auth/login as well as authed routes)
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
        startTransition(() => {
          router.push(targetUrl);
        });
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
      startTransition(() => {
        router.push(safePath);
      });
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
          startTransition(() => {
            router.push("/ask");
          });
          return;
        }
        startTransition(() => {
          router.push(parsed.pathname + parsed.search + parsed.hash);
        });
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
      {serverSwitchMounted && (
        <ErrorBoundary label="ServerSwitchModal" fallback={null}>
          <ServerSwitchModal initialOpen />
        </ErrorBoundary>
      )}
      {!isAuthedApp ? (
        isPublicRoute ? (
          <main className="min-h-dvh" data-memento-shell="public">
            {children}
          </main>
        ) : (
          <AuthTransitionShell />
        )
      ) : (
        <AuthenticatedAppShell locale={locale} onLocaleChange={onLocaleChange}>
          {children}
        </AuthenticatedAppShell>
      )}
    </>
  );
}
