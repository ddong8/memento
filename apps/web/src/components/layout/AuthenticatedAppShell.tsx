"use client";

import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";
import { useAuth } from "@/lib/auth-context";
import { PluginProvider } from "@/lib/plugins-context";
import { DeviceProvider, useDevice } from "@/lib/device-context";
import { I18nProvider } from "@/lib/i18n/provider";
import zhCN from "@/lib/i18n/zh-CN";
import type { Locale } from "@/lib/i18n/types";
import { SidebarProvider, useSidebar } from "@/lib/sidebar-context";
import RouteKeepAlive from "@/components/layout/RouteKeepAlive";
import { GlobalDialogHost } from "@/components/ui/ConfirmDialog";
import { ErrorBoundary } from "@/components/aurora/ErrorBoundary";

const CommandPalette = dynamic(() => import("@/components/CommandPalette"), { ssr: false });
const MobileConnectModal = dynamic(() => import("@/components/server/MobileConnectModal"), { ssr: false });
const Sidebar = dynamic(() => import("@/components/layout/Sidebar"), { ssr: false });
const Header = dynamic(() => import("@/components/layout/Header"), { ssr: false });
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

  const isGroupedRoute = !isAskRoute && !isStageRoute;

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
    <div data-memento-shell="1" className={`min-h-dvh ${isAskRoute ? "h-[100dvh] overflow-hidden" : ""}`}>
      <ErrorBoundary label="Sidebar" variant="inline" className="fixed left-3 top-3 z-40 max-w-xs">
        <Sidebar open={sidebarOpen} onClose={() => setSidebarOpen(false)} />
      </ErrorBoundary>
      <div
        className={`memento-main-pane transition-[margin-left] duration-200 ease-in-out ${collapsed ? "lg:ml-[68px]" : "lg:ml-60"} relative z-0 ${isAskRoute ? "h-full overflow-hidden" : isGroupedRoute ? "memento-grouped-main min-h-dvh" : ""}`}
      >
        <ErrorBoundary label="Header" variant="inline" className={isAskRoute ? "hidden" : "mx-3 mt-2"}>
          <Header onMenuToggle={() => setSidebarOpen((v) => !v)} className={isAskRoute ? "hidden" : "flex"} />
        </ErrorBoundary>
        <main
          className={
            isAskRoute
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
  return (
    <I18nProvider locale={locale} onLocaleChange={onLocaleChange} initialTranslations={zhCN}>
      <PluginProvider>
        <SidebarProvider>
          <DeviceProvider>
            <AuthenticatedShellOverlaysAndChrome>{children}</AuthenticatedShellOverlaysAndChrome>
          </DeviceProvider>
        </SidebarProvider>
      </PluginProvider>
    </I18nProvider>
  );
}
