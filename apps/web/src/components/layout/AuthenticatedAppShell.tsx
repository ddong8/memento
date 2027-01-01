"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";
import { useAuth } from "@/lib/auth-context";
import {
  applyPendingBuildUpdate,
  isNewBuildAvailable,
  subscribeNewBuildAvailable,
} from "@/lib/build-update";
import { PluginProvider } from "@/lib/plugins-context";
import { DeviceProvider, useDevice } from "@/lib/device-context";
import { RemoteDesktopPortalProvider } from "@/lib/remote-desktop/portal-context";
import { I18nProvider } from "@/lib/i18n/provider";
import { useI18n } from "@/lib/i18n";
import zhCNCore, { zhCNCoreRaw } from "@/lib/i18n/zh-CN-core";
import type { Locale } from "@/lib/i18n/types";
import { SidebarProvider, useSidebar } from "@/lib/sidebar-context";
import Sidebar from "@/components/layout/Sidebar";
import Header from "@/components/layout/Header";
import RouteKeepAlive from "@/components/layout/RouteKeepAlive";
import { MobilePullToRefresh } from "@/components/layout/MobilePullToRefresh";
import { MobileRoutePrewarmer } from "@/components/layout/MobileRoutePrewarmer";
import { GlobalDialogHost } from "@/components/ui/ConfirmDialog";
import { ErrorBoundary } from "@/components/aurora/ErrorBoundary";
import { Icon } from "@/components/aurora/Icon";
import { useMobileOverlay } from "@/lib/mobile-overlay";

const CommandPalette = dynamic(() => import("@/components/CommandPalette"), { ssr: false });
const MobileConnectModal = dynamic(() => import("@/components/server/MobileConnectModal"), { ssr: false });
const ActiveRunsMonitor = dynamic(() => import("@/components/agent/ActiveRunsMonitor"), { ssr: false });
const AgentQuotaPopover = dynamic(
  () => import("@/components/quota/AgentQuotaPopover").then((m) => m.AgentQuotaPopover),
  { ssr: false },
);

export interface AuthenticatedAppShellProps {
  locale: Locale;
  onLocaleChange: (next: Locale) => void;
  children: React.ReactNode;
}

const DESKTOP_SIDEBAR_MEDIA_QUERY = "(min-width: 1024px)";

function subscribeDesktopViewport(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  const mql = window.matchMedia(DESKTOP_SIDEBAR_MEDIA_QUERY);
  const listener = () => onChange();
  if (typeof mql.addEventListener === "function") {
    mql.addEventListener("change", listener);
    return () => mql.removeEventListener("change", listener);
  }
  if (typeof mql.addListener === "function") {
    mql.addListener(listener);
    return () => mql.removeListener(listener);
  }
  return () => {};
}

function getDesktopViewportSnapshot(): boolean {
  if (typeof window === "undefined") return true;
  if (typeof window.matchMedia === "function") {
    return window.matchMedia(DESKTOP_SIDEBAR_MEDIA_QUERY).matches;
  }
  return typeof window.innerWidth === "number" ? window.innerWidth >= 1024 : true;
}

function getDesktopViewportServerSnapshot(): boolean {
  return true;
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
  const { locale } = useI18n();
  const pathname = usePathname();
  const isDesktopViewport = useSyncExternalStore(
    subscribeDesktopViewport,
    getDesktopViewportSnapshot,
    getDesktopViewportServerSnapshot,
  );
  const [sidebarEverOpened, setSidebarEverOpened] = useState(false);
  if (sidebarOpen && !sidebarEverOpened) {
    setSidebarEverOpened(true);
  }
  const isAskRoute = Boolean(pathname && (pathname === "/ask" || pathname.startsWith("/ask/")));
  const isRemoteDesktopRoute = Boolean(pathname && /^\/devices\/[^/]+\/remote(?:\/|$)/.test(pathname));
  const isFullViewportRoute = isAskRoute || isRemoteDesktopRoute;
  const shouldMountSidebar = !isRemoteDesktopRoute && (isDesktopViewport || sidebarOpen || sidebarEverOpened);
  const isStageRoute = Boolean(
    pathname &&
      (pathname === "/memory" ||
        pathname === "/memory/persona" ||
        pathname.startsWith("/memory/persona/") ||
        pathname === "/skills" ||
        pathname.startsWith("/skills/")),
  );

  useMobileOverlay(isRemoteDesktopRoute, { bg: "#0B0D10" });

  useEffect(() => {
    const handleToggle = () => setSidebarOpen((v) => !v);
    window.addEventListener("memento_toggle_sidebar", handleToggle);
    return () => window.removeEventListener("memento_toggle_sidebar", handleToggle);
  }, [setSidebarOpen]);

  const isGroupedRoute = !isAskRoute && !isStageRoute && !isRemoteDesktopRoute;

  useEffect(() => {
    if (typeof document === "undefined") return;
    const nextSurface = isGroupedRoute ? "grouped" : "canvas";
    const root = document.documentElement;
    if (root.getAttribute("data-route-surface") !== nextSurface) {
      root.setAttribute("data-route-surface", nextSurface);
    }
    window.dispatchEvent(new Event("memento_route_surface"));
  }, [isGroupedRoute]);

  return (
    <div data-memento-shell="1" className={`min-h-dvh ${isFullViewportRoute ? "h-[100dvh] overflow-hidden" : ""}`}>
      {shouldMountSidebar && (
        <ErrorBoundary label="Sidebar" variant="inline" className="fixed left-3 top-3 z-40 max-w-xs">
          <Sidebar open={sidebarOpen} onClose={() => setSidebarOpen(false)} />
        </ErrorBoundary>
      )}
      <div
        className={`memento-main-pane transition-[margin-left] duration-200 ease-in-out ${
          isRemoteDesktopRoute ? "" : collapsed ? "lg:ml-[84px]" : "lg:ml-60"
        } relative ${isFullViewportRoute ? "h-full overflow-hidden" : isGroupedRoute ? "memento-grouped-main min-h-dvh" : ""}`}
      >
        <ErrorBoundary label="Header" variant="inline" className={isFullViewportRoute ? "hidden" : "mx-3 mt-2"}>
          <Header onMenuToggle={() => setSidebarOpen((v) => !v)} className={isFullViewportRoute ? "hidden" : "flex"} />
        </ErrorBoundary>
        <MobilePullToRefresh
          pathname={pathname || "/"}
          enabled={!isFullViewportRoute && !isStageRoute}
          isZh={locale.startsWith("zh")}
        />
        <main
          className={
            isFullViewportRoute
              ? "p-0 h-full overflow-hidden"
              : isStageRoute
                ? "memento-scroll-main memento-stage-main pt-[calc(3.5rem+env(safe-area-inset-top,0px))] px-3 pb-2 sm:pt-[calc(4rem+env(safe-area-inset-top,0px))] sm:px-5 sm:pb-5 md:pt-[calc(4rem+env(safe-area-inset-top,0px))] md:px-7 md:pb-6"
                : "memento-scroll-main memento-grouped-main min-h-dvh pt-[calc(3.5rem+env(safe-area-inset-top,0px))] px-3 pb-4 sm:pt-[calc(4rem+env(safe-area-inset-top,0px))] sm:px-5 sm:pb-5 md:pt-[calc(4rem+env(safe-area-inset-top,0px))] md:px-7 md:pb-6"
          }
        >
          <RouteKeepAlive key={user?.id ?? "anon"}>{children}</RouteKeepAlive>
        </main>
      </div>
    </div>
  );
}

function QuotaPopoverPortal({ onClose }: { onClose: () => void }) {
  const { selectedDeviceId } = useDevice();
  return (
    <AgentQuotaPopover
      isOpen={true}
      onClose={onClose}
      deviceId={selectedDeviceId && selectedDeviceId !== "all" ? selectedDeviceId : undefined}
    />
  );
}

const noopBuildSubscribe = () => () => {};
const getServerBuildAvailable = () => false;

function BuildUpdatePill() {
  const subscribe = typeof subscribeNewBuildAvailable === "function" ? subscribeNewBuildAvailable : noopBuildSubscribe;
  const getSnapshot = typeof isNewBuildAvailable === "function" ? isNewBuildAvailable : getServerBuildAvailable;
  const available = useSyncExternalStore(subscribe, getSnapshot, getServerBuildAvailable);
  const [dismissed, setDismissed] = useState(false);
  const { locale } = useI18n();
  if (!available || dismissed) return null;
  const isEn = locale === "en-US";
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="build-update-pill"
      className="memento-popover-solid memento-pop-in fixed right-4 z-50 flex items-center gap-2.5 px-3.5 py-2 rounded-full border"
      style={{
        bottom: "calc(16px + max(env(safe-area-inset-bottom, 0px), var(--memento-tabbar-inset, 0px)))",
        background: "var(--aurora-surface-solid)",
        borderColor: "var(--aurora-border-strong)",
        color: "var(--aurora-fg1)",
        fontSize: 12.5,
      }}
    >
      <span
        aria-hidden="true"
        style={{
          width: 7,
          height: 7,
          borderRadius: 9999,
          background: "var(--aurora-send-bg)",
          flexShrink: 0,
        }}
      />
      <span style={{ fontWeight: 500, whiteSpace: "nowrap" }}>
        {isEn ? "New version ready" : "页面有新版本"}
      </span>
      <button
        type="button"
        onClick={() => applyPendingBuildUpdate()}
        style={{
          border: 0,
          borderRadius: 9999,
          padding: "4px 10px",
          fontSize: 12,
          fontWeight: 600,
          background: "var(--aurora-send-bg)",
          color: "var(--aurora-send-fg)",
          cursor: "pointer",
          whiteSpace: "nowrap",
        }}
      >
        {isEn ? "Refresh" : "立即刷新"}
      </button>
      <button
        type="button"
        aria-label={isEn ? "Dismiss" : "稍后"}
        onClick={() => setDismissed(true)}
        className="memento-touch-target"
        style={{
          border: 0,
          background: "transparent",
          color: "var(--aurora-fg4)",
          padding: 2,
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          cursor: "pointer",
        }}
      >
        <Icon name="close" size={14} />
      </button>
    </div>
  );
}

function AuthenticatedShellOverlaysAndChrome({ children }: { children: React.ReactNode }) {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [commandPaletteMounted, setCommandPaletteMounted] = useState(false);
  const [mobileConnectMounted, setMobileConnectMounted] = useState(false);
  const [quotaOpen, setQuotaOpen] = useState(false);

  useEffect(() => {
    if (mobileConnectMounted) return;
    const onOpenMobileConnect = () => setMobileConnectMounted(true);
    window.addEventListener("memento:open-mobile-connect", onOpenMobileConnect);
    return () => window.removeEventListener("memento:open-mobile-connect", onOpenMobileConnect);
  }, [mobileConnectMounted]);

  useEffect(() => {
    if (commandPaletteMounted) return;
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
  }, [commandPaletteMounted]);

  useEffect(() => {
    const onOpenQuota = () => setQuotaOpen(true);
    window.addEventListener("memento:open-quota", onOpenQuota);
    return () => window.removeEventListener("memento:open-quota", onOpenQuota);
  }, []);

  return (
    <>
      <GlobalDialogHost />
      {mobileConnectMounted && (
        <ErrorBoundary label="MobileConnectModal" fallback={null}>
          <MobileConnectModal initialOpen />
        </ErrorBoundary>
      )}
      {commandPaletteMounted && (
        <ErrorBoundary label="CommandPalette" fallback={null}>
          <CommandPalette initialOpen />
        </ErrorBoundary>
      )}
      {quotaOpen && (
        <ErrorBoundary label="AgentQuotaPopover" fallback={null}>
          <QuotaPopoverPortal onClose={() => setQuotaOpen(false)} />
        </ErrorBoundary>
      )}
      <ErrorBoundary label="ActiveRunsMonitor" fallback={null}>
        <ActiveRunsMonitor />
      </ErrorBoundary>
      <BuildUpdatePill />
      <MobileRoutePrewarmer />
      <AppShellInner sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen}>
        {children}
      </AppShellInner>
    </>
  );
}

/**
 * Authenticated-only workspace shell (full i18n dictionary, Plugin/Sidebar/Device providers,
 * RouteKeepAlive, GlobalDialogHost, Sidebar, Header, ActiveRunsMonitor, CommandPalette,
 * MobileConnectModal, and AgentQuotaPopover). Dynamically imported by ClientLayout so pure
 * public routes (`/`, `/auth/*`, `/s/*`, unauthenticated `/privacy` & `/support`) never
 * download authenticated shell bundles.
 */
export default function AuthenticatedAppShell({
  locale,
  onLocaleChange,
  children,
}: AuthenticatedAppShellProps) {
  const pathname = usePathname();
  return (
    <I18nProvider
      locale={locale}
      onLocaleChange={onLocaleChange}
      initialTranslations={zhCNCore}
      coreBaseTranslations={zhCNCoreRaw as unknown as Record<string, unknown>}
      lazyNamespaces
      pathname={pathname}
    >
      <PluginProvider>
        <SidebarProvider>
          <DeviceProvider>
            <RemoteDesktopPortalProvider>
              <AuthenticatedShellOverlaysAndChrome>{children}</AuthenticatedShellOverlaysAndChrome>
            </RemoteDesktopPortalProvider>
          </DeviceProvider>
        </SidebarProvider>
      </PluginProvider>
    </I18nProvider>
  );
}
