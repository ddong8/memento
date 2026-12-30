"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useAuth } from "@/lib/auth-context";
import { useI18n } from "@/lib/i18n";
import { Icon } from "@/components/aurora/Icon";
import { ThemeToggle } from "@/components/aurora/primitives";

import { useIsDesktopApp, useIsMacDesktop } from "@/hooks/useClientEnv";
import { useSidebar } from "@/lib/sidebar-context";

export default function Header({ onMenuToggle, className = "" }: { onMenuToggle: () => void; className?: string }) {
  const { user } = useAuth();
  const { t } = useI18n();
  const { collapsed, toggleCollapsed } = useSidebar();
  const pathname = usePathname();
  // The top bar is the desktop window's title bar: it drags the window (on Windows the system's
  // minimize / maximize / close buttons sit over its right end, see globals.css)
  const isDesktopApp = useIsDesktopApp();
  const isMacDesktop = useIsMacDesktop();
  const [macFullScreen, setMacFullScreen] = useState(false);

  useEffect(() => {
    if (!isMacDesktop) return;
    const fills = (w: number, h: number) => w >= window.screen.width && h >= window.screen.height;
    const settle = () => setMacFullScreen(fills(window.outerWidth, window.outerHeight));
    const timers: number[] = [];
    const onResize = () => {
      setMacFullScreen(fills(window.innerWidth, window.innerHeight));
      timers.splice(0).forEach((timerId) => window.clearTimeout(timerId));
      timers.push(window.setTimeout(settle, 800), window.setTimeout(settle, 1600));
    };
    settle();
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      timers.forEach((timerId) => window.clearTimeout(timerId));
    };
  }, [isMacDesktop]);

  const needsMacTrafficLightPad = isMacDesktop && !macFullScreen;
  const isStageRoute = Boolean(
    pathname &&
      (pathname === "/memory" ||
        pathname === "/memory/persona" ||
        pathname.startsWith("/memory/persona/") ||
        pathname === "/skills" ||
        pathname.startsWith("/skills/")),
  );
  const isAskRoute = Boolean(pathname && (pathname === "/ask" || pathname.startsWith("/ask/")));
  const isRemoteDesktopRoute = Boolean(pathname && /^\/devices\/[^/]+\/remote(?:\/|$)/.test(pathname));
  const isGroupedRoute = !isAskRoute && !isStageRoute && !isRemoteDesktopRoute;

  if (isRemoteDesktopRoute) return null;

  const pageMeta = (() => {
    if (!pathname) return { title: t.app.title, icon: "sparkles" as const };
    if (pathname.startsWith("/ask")) return { title: t.nav.ask, icon: "terminal" as const };
    if (pathname.startsWith("/studio")) return { title: t.nav.studio, icon: "film" as const };
    if (pathname.startsWith("/plugins")) return { title: t.nav.plugins, icon: "box" as const };
    if (pathname.startsWith("/memory/persona")) return { title: t.nav.persona, icon: "user" as const };
    if (pathname.startsWith("/memory")) return { title: t.nav.memory, icon: "brain" as const };
    if (pathname.startsWith("/daily")) return { title: t.nav.daily, icon: "calendar" as const };
    if (pathname.startsWith("/inbox") || pathname.startsWith("/tasks")) return { title: t.nav.inbox, icon: "check" as const };
    if (pathname.startsWith("/plans")) return { title: t.nav.plans, icon: "layers" as const };
    if (pathname.startsWith("/profile")) return { title: t.nav.profile, icon: "settings" as const };
    if (pathname.startsWith("/projects")) return { title: t.nav.projects, icon: "folder" as const };
    if (pathname.startsWith("/skills")) return { title: t.nav.skills, icon: "sparkles" as const };
    if (pathname.startsWith("/app")) return { title: t.nav.overview, icon: "grid" as const };
    // Pages reached from menus and links: their own name in the bar, not "Memento"
    if (pathname.startsWith("/tools")) return { title: t.nav.allTools, icon: "grid" as const };
    if (pathname.startsWith("/devices")) return { title: t.nav.devices, icon: "devices" as const };
    if (pathname.startsWith("/search")) return { title: t.nav.search, icon: "search" as const };
    if (pathname.startsWith("/status")) return { title: t.nav.health, icon: "activity" as const };
    if (pathname.startsWith("/collector")) return { title: t.nav.collector, icon: "terminal" as const };
    if (pathname.startsWith("/admin")) return { title: t.nav.admin, icon: "lock" as const };
    if (pathname.startsWith("/support")) return { title: t.nav.support, icon: "message" as const };
    if (pathname.startsWith("/privacy")) return { title: t.nav.privacy, icon: "lock" as const };
    if (pathname.startsWith("/documents")) return { title: t.documents, icon: "book" as const };
    if (pathname.startsWith("/conversations")) return { title: t.conversations, icon: "message" as const };
    return { title: t.app.title, icon: "sparkles" as const };
  })();

  return (
    <header
      data-grouped={isGroupedRoute ? "1" : "0"}
      className={`memento-header-bar memento-glass-bar pt-[env(safe-area-inset-top,0px)] h-[calc(2.75rem+env(safe-area-inset-top,0px))] sm:h-[calc(3rem+env(safe-area-inset-top,0px))] flex items-center justify-between ${
        needsMacTrafficLightPad
          ? "pl-[86px] pr-3 sm:pr-5 md:pr-7 lg:pl-7"
          : "px-3 sm:px-5 md:px-7"
      } fixed top-0 left-0 ${collapsed ? "lg:left-[84px]" : "lg:left-60"} right-0 z-20 transition-[left] duration-200 ease-in-out ${isDesktopApp ? "app-region-drag" : ""} ${className}`}
      style={{
        borderBottom: "1px solid var(--aurora-border)",
      }}
    >
      <div className="flex items-center gap-2 sm:gap-2.5 min-w-0 flex-1">
        {/* Mobile menu */}
        <button
          type="button"
          onClick={onMenuToggle}
          aria-label={t.nav.openMenuAria}
          className="memento-touch-target lg:hidden flex items-center justify-center min-h-[36px] min-w-[36px] -ml-1.5 rounded-lg active:bg-[var(--aurora-chip)] hover:bg-[var(--aurora-chip)] transition-colors app-region-no-drag"
          style={{ color: "var(--aurora-fg2)" }}
        >
          <Icon name="menu" size={19} />
        </button>

        {/* Desktop Sidebar toggle when collapsed */}
        {collapsed && (
          <button
            type="button"
            onClick={toggleCollapsed}
            aria-label={t.nav.expandSidebarAria}
            className="memento-touch-target hidden lg:flex items-center justify-center min-h-[32px] min-w-[32px] rounded-lg text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors app-region-no-drag"
            style={{ border: "none", background: "transparent", cursor: "pointer" }}
          >
            <Icon name="sidebar" size={16} />
          </button>
        )}

        {/* Current Section Title (Mobile & Desktop) */}
        <div className="flex items-center gap-2 min-w-0">
          <Icon
            name={pageMeta.icon}
            size={16.5}
            style={{ color: "var(--aurora-fg3)", flexShrink: 0 }}
          />
          <span
            className="truncate text-[14px] sm:text-[14.5px]"
            style={{
              fontWeight: 600,
              color: "var(--aurora-fg1)",
              letterSpacing: "-0.015em",
            }}
          >
            {pageMeta.title}
          </span>
        </div>

      </div>

      <div className="flex items-center gap-2 app-region-no-drag">
        <ThemeToggle />
        {!user && (
          <Link
            href="/auth/login"
            style={{ fontSize: 13, color: "var(--aurora-accent)", fontWeight: 500, letterSpacing: "-0.01em" }}
          >
            {t.login}
          </Link>
        )}
      </div>
    </header>
  );
}
