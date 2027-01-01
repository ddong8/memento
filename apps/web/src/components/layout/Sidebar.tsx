"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { preloadI18nNamespacesForPath, useI18n } from "@/lib/i18n";
import { getApiBase, authFetch, api } from "@/lib/api-client";
import { TODOS_CHANGED_EVENT } from "@/lib/api/memory";
import { useDevice } from "@/lib/device-context";
import { onLiveEvent } from "@/lib/live-events";
import {
  getLastAskHref,
  getServerAskHrefSnapshot,
  subscribeLastAskHref,
} from "@/lib/ask/last-conversation";
import { Icon } from "@/components/aurora/Icon";
import { MementoMark } from "@/components/aurora/MementoMark";
import { UserMenu } from "@/components/UserMenu";
import { desktop, type DesktopUpdateProgress } from "@/lib/desktop";
import { useIsClient, useIsDesktopApp, useIsMacDesktop } from "@/hooks/useClientEnv";
import { useMobileOverlay } from "@/lib/mobile-overlay";
import { useDrawerSwipeDismiss } from "@/lib/mobile-drawer-gesture";
import { useSidebar } from "@/lib/sidebar-context";
import { version as WEB_PKG_VERSION } from "../../../package.json";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

const WEB_VERSION = `v${WEB_PKG_VERSION}`;

export function parseMobileAppVersion(userAgent: string | null | undefined): string | null {
  if (!userAgent) return null;
  const match = /MementoMobile\/(\d+\.\d+\.\d+)/i.exec(userAgent);
  return match ? match[1] : null;
}

export function formatVersionTag(version: string): string {
  const trimmed = version.trim();
  return trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
}

type IconName = Parameters<typeof Icon>[0]["name"];

export function getIdlePrewarmRoutes(isMobileViewport: boolean, currentPathname?: string | null): string[] {
  const candidates = isMobileViewport
    ? ["/ask", "/memory", "/daily", "/inbox", "/profile"]
    : ["/ask", "/app", "/inbox", "/projects", "/memory"];
  const normalizedCurrent = (currentPathname || "").split(/[?#]/)[0].replace(/\/+$/, "") || "/";
  return candidates.filter((route) => route !== normalizedCurrent);
}

export default function Sidebar({ open, onClose }: { open: boolean; onClose: () => void }) {
  useMobileOverlay(open);
  const pathname = usePathname();
  const router = useRouter();
  const { t, locale } = useI18n();
  const { collapsed, toggleCollapsed } = useSidebar();
  const { devices } = useDevice();
  const { totalDevices, onlineCount } = useMemo(() => {
    const list = Array.isArray(devices) ? devices : [];
    const online = list.filter((d) => Boolean(d.online)).length;
    return { totalDevices: list.length, onlineCount: online };
  }, [devices]);
  const [todoCount, setTodoCount] = useState<number>(0);
  const isMacDesktop = useIsMacDesktop();
  const macKeys = useIsClient() && /Mac|iPhone|iPad/.test(navigator.platform);
  const isDesktopApp = useIsDesktopApp();
  const [appVersion, setAppVersion] = useState(WEB_VERSION);
  const [updateAvailable, setUpdateAvailable] = useState<string | null>(null);
  const [updateProgress, setUpdateProgress] = useState<DesktopUpdateProgress | null>(null);

  useEffect(() => {
    const d = desktop();
    if (d) {
      d.info()
        .then((info) => {
          if (info?.version) {
            setAppVersion(formatVersionTag(info.version));
          }
        })
        .catch((err) => { logWebDiagIfUnexpected("Sidebar:Sidebar", err); });
      return;
    }
    const mobileVer =
      typeof navigator !== "undefined" ? parseMobileAppVersion(navigator.userAgent) : null;
    if (mobileVer) {
      // The app's version is in the phone's user agent, known only in the browser (not at server render)
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setAppVersion(formatVersionTag(mobileVer));
    }
  }, []);

  // macOS full screen hides the traffic lights, so the room kept for them above the brand goes too. A full-screen
  // window fills the whole screen (a zoomed window still has the menu bar above it). On the resize that enters or
  // leaves full screen only the page size is new: the window's outer size still reads the old one until the
  // animation ends (measured in Electron 44), so the page size answers at once and the outer size, which page
  // zoom doesn't skew, settles it a moment later.
  const [macFullScreen, setMacFullScreen] = useState(false);
  useEffect(() => {
    if (!isMacDesktop) return;
    const fills = (w: number, h: number) => w >= window.screen.width && h >= window.screen.height;
    const settle = () => setMacFullScreen(fills(window.outerWidth, window.outerHeight));
    const timers: number[] = [];
    const onResize = () => {
      setMacFullScreen(fills(window.innerWidth, window.innerHeight));
      timers.splice(0).forEach((t) => window.clearTimeout(t));
      timers.push(window.setTimeout(settle, 800), window.setTimeout(settle, 1600));
    };
    settle();
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      timers.forEach((t) => window.clearTimeout(t));
    };
  }, [isMacDesktop]);

  // Fetch uncompleted todos once on mount, then update via todo mutation events & live SSE (no 60s full polling)
  useEffect(() => {
    const token = typeof window !== "undefined" ? localStorage.getItem("dr_token") : null;
    if (!token) return;
    let alive = true;

    const fetchTodos = async () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      try {
        const data = (await api.getTodos()) as { counts?: Record<string, number>; open?: unknown[] };
        if (!alive) return;
        const counts = data?.counts;
        const openTodos = typeof counts?.open === "number" ? counts.open : (Array.isArray(data?.open) ? data.open.length : 0);
        setTodoCount(openTodos);
      } catch (err) { logWebDiagIfUnexpected("Sidebar:fetchTodos", err); }
    };

    void fetchTodos();

    const onTodosChanged = (e: Event) => {
      const detail = (e as CustomEvent<{ openCount?: unknown }>).detail;
      if (typeof detail?.openCount === "number" && Number.isFinite(detail.openCount)) {
        setTodoCount(detail.openCount);
        return;
      }
      void fetchTodos();
    };
    window.addEventListener(TODOS_CHANGED_EVENT, onTodosChanged);
    const offTodoLive = onLiveEvent("todo_updated", (ev) => {
      const openCount = (ev.data as { open_count?: unknown } | undefined)?.open_count;
      if (typeof openCount === "number" && Number.isFinite(openCount)) {
        setTodoCount(openCount);
        return;
      }
      void fetchTodos();
    });
    const offNotifLive = onLiveEvent("notification", (ev) => {
      const data = ev.data as { kind?: unknown; url?: unknown } | undefined;
      const kind = typeof data?.kind === "string" ? data.kind : "";
      const url = typeof data?.url === "string" ? data.url : "";
      if (kind.includes("todo") || url.startsWith("/inbox")) {
        void fetchTodos();
      }
    });

    return () => {
      alive = false;
      window.removeEventListener(TODOS_CHANGED_EVENT, onTodosChanged);
      offTodoLive();
      offNotifLive();
    };
  }, []);

  // Check update version (only desktop app has an in-app updater; mobile updates via TestFlight/APK and web reloads via /build-id)
  useEffect(() => {
    const d = desktop();
    if (!d) return;
    const check = async () => {
      let plat = "web";
      let currentVer = WEB_VERSION.replace(/^v/, "");
      try {
        const info = await d.info();
        if (info?.platform) plat = info.platform;
        if (info?.version) currentVer = info.version.replace(/^v/, "");
      } catch (err) { logWebDiagIfUnexpected("Sidebar:check", err); }
      try {
        const r = await authFetch(`${getApiBase()}/api/system/update/check?platform=${encodeURIComponent(plat)}&version=${encodeURIComponent(currentVer)}`);
        const data = await r.json();
        if (data?.has_update && data.latest_version) {
          setUpdateAvailable(formatVersionTag(data.latest_version));
        }
      } catch (err) { logWebDiagIfUnexpected("Sidebar:check:L182", err); }
    };
    void check();
  }, []);

  // Subscribe to live desktop updater progress (downloading percentage, ready-to-install, error)
  useEffect(() => {
    const d = desktop();
    if (!d?.onUpdateProgress) return;
    return d.onUpdateProgress((progress) => {
      setUpdateProgress(progress);
      if (progress.version && (progress.status === "available" || progress.status === "downloading" || progress.status === "downloaded")) {
        setUpdateAvailable(formatVersionTag(progress.version));
      }
    });
  }, []);

  const [optimisticNav, setOptimisticNav] = useState<{ from: string; to: string } | null>(null);

  const effectivePath = optimisticNav && optimisticNav.from === pathname ? optimisticNav.to : pathname;

  // Pre-warm primary top routes gradually during browser idle time so we never burst 9 simultaneous
  // RSC prefetches over HTTP/1.1 standalone (where 1 of 6 origin sockets is held by SSE).
  // On mobile viewports / native App shell, prioritize the 5 native bottom tabs + i18n slices + lightweight inbox data.
  useEffect(() => {
    if (typeof window === "undefined") return;
    let cancelled = false;
    let idleHandle: number | null = null;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const prewarmRoutes = () => {
      if (cancelled) return;
      const isMobile =
        document.documentElement?.getAttribute("data-client") === "mobile" || window.innerWidth < 768;
      const conn = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
      const constrainedNet = Boolean(conn?.saveData || conn?.effectiveType === "2g" || conn?.effectiveType === "slow-2g");
      const routes = getIdlePrewarmRoutes(isMobile, pathname);
      routes.forEach((r, idx) => {
        const t = setTimeout(() => {
          if (cancelled) return;
          preloadI18nNamespacesForPath(locale, r);
          try {
            router.prefetch(r);
          } catch (err) { logWebDiagIfUnexpected("Sidebar:prewarmRoutes", err); }
          if (isMobile && !constrainedNet && r === "/inbox") {
            void api.getTodos().catch((err) => { logWebDiagIfUnexpected("Sidebar:prewarmRoutes:todos", err); });
          }
        }, idx * 350);
        timers.push(t);
      });
    };

    const startTimer = setTimeout(() => {
      if (cancelled) return;
      if (typeof window.requestIdleCallback === "function") {
        idleHandle = window.requestIdleCallback(prewarmRoutes, { timeout: 2500 });
      } else {
        prewarmRoutes();
      }
    }, 1500);
    timers.push(startTimer);

    return () => {
      cancelled = true;
      if (idleHandle !== null && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleHandle);
      }
      for (const t of timers) clearTimeout(t);
    };
  }, [locale, pathname, router]);

  const handleNavClick = () => {
    if (typeof window !== "undefined" && window.innerWidth < 1024) onClose();
  };

  const handleItemHover = (targetHref: string) => {
    const resolvedHref = targetHref === "/ask" || targetHref.startsWith("/ask?") ? getLastAskHref() : targetHref;
    preloadI18nNamespacesForPath(locale, targetHref);
    try {
      router.prefetch(resolvedHref);
    } catch (err) { logWebDiagIfUnexpected("Sidebar:handleItemHover", err); }

    // Pre-warm data caches for specific modules on mouse hover
    if (targetHref === "/inbox") {
      void api.getTodos().catch((err) => { logWebDiagIfUnexpected("Sidebar:handleItemHover:L255", err); });
    } else if (targetHref === "/projects") {
      void api.listProjects().catch((err) => { logWebDiagIfUnexpected("Sidebar:handleItemHover:L257", err); });
    } else if (targetHref === "/app" || targetHref === "/devices") {
      void api.getDevices().catch((err) => { logWebDiagIfUnexpected("Sidebar:handleItemHover:L259", err); });
    }
  };

  const handleItemClick = (targetHref: string) => {
    const targetPath = targetHref.split(/[?#]/)[0] || targetHref;
    // Redundant click guard: prevent re-triggering transitions when already on the same pathname
    if (effectivePath === targetPath) {
      if (typeof window !== "undefined" && window.innerWidth < 1024) onClose();
      return;
    }

    setOptimisticNav({ from: pathname, to: targetPath });
    if (typeof window !== "undefined") {
      try {
        localStorage.setItem("memento_last_route", targetHref);
        localStorage.setItem("memento_last_menu_route", targetHref);
      } catch (err) { logWebDiagIfUnexpected("Sidebar:handleItemClick", err); }

      if (typeof navigator !== "undefined" && "vibrate" in navigator) {
        try {
          navigator.vibrate(8);
        } catch (err) { logWebDiagIfUnexpected("Sidebar:handleItemClick:L281", err); }
      }

      if (window.innerWidth < 1024) {
        onClose();
      }
    }
  };

  const handleOpenSearch = () => {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("memento:open-search"));
    }
  };

  const askHref = useSyncExternalStore(
    subscribeLastAskHref,
    getLastAskHref,
    getServerAskHrefSnapshot,
  );

  const isAskActive = effectivePath === "/ask" || (effectivePath.startsWith("/ask/") && !effectivePath.startsWith("/ask/tools"));

  const handleAskLinkClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    // Already on AI 执事: never let Next Link navigate to a stale ?id= or reload
    if (isAskActive) {
      e.preventDefault();
      if (typeof window !== "undefined" && window.innerWidth < 1024) onClose();
      return;
    }
    // Always resolve the live conversation ID at click time so switching back
    // from 演播台 or any other menu returns to the exact previous conversation.
    const liveHref = getLastAskHref();
    handleItemClick(liveHref);
    if (liveHref !== askHref) {
      e.preventDefault();
      router.push(liveHref);
    }
  };
  const isOverviewActive = effectivePath === "/app";
  const isPersonaActive = effectivePath.startsWith("/memory/persona");
  const isMemoryActive = (effectivePath === "/memory" || effectivePath.startsWith("/memory/")) && !isPersonaActive;
  const isSkillsActive = effectivePath === "/skills" || effectivePath.startsWith("/skills/");
  const isDailyActive = effectivePath === "/daily" || effectivePath.startsWith("/daily/");
  const isProjectsActive = effectivePath === "/projects" || effectivePath.startsWith("/projects/");
  const isInboxActive = effectivePath === "/inbox" || effectivePath.startsWith("/inbox/");
  const isPlansActive = effectivePath === "/plans" || effectivePath.startsWith("/plans/");
  const isDevicesActive = effectivePath === "/devices" || effectivePath.startsWith("/devices/");
  const isPluginsActive = effectivePath === "/plugins" || effectivePath.startsWith("/plugins/");

  const sidebarPanelRef = useRef<HTMLElement>(null);
  const sidebarBackdropRef = useRef<HTMLDivElement>(null);
  const sidebarSwipeHandlers = useDrawerSwipeDismiss({
    direction: "left",
    enabled: open,
    panelRef: sidebarPanelRef,
    backdropRef: sidebarBackdropRef,
    onDismiss: onClose,
  });

  return (
    <>
      {open && (
        <div
          ref={sidebarBackdropRef}
          className="memento-backdrop-scrim memento-fade-in fixed inset-0 bg-black/45 z-30 lg:hidden"
          onClick={onClose}
        />
      )}

      <aside
        ref={sidebarPanelRef}
        {...sidebarSwipeHandlers}
        className={[
          "fixed left-0 top-0 z-40 flex flex-col h-dvh select-none",
          "transition-[width,transform] duration-200 ease-in-out",
          open ? "translate-x-0" : "-translate-x-full",
          "lg:!translate-x-0",
          collapsed ? "w-[84px]" : "w-60",
        ].join(" ")}
        style={{
          background: "var(--aurora-sidebar)",
          borderRight: "1px solid var(--aurora-border)",
          color: "var(--aurora-fg2)",
          paddingTop: "env(safe-area-inset-top, 0px)",
        }}
      >
        {/* Brand & Collapse Header — locked to 48px (h-12) across all states so its bottom hairline aligns 1:1 with the center & right column headers */}
        <div
          className={`flex items-center shrink-0 ${
            isMacDesktop && !macFullScreen
              ? collapsed
                ? "h-12 px-2 justify-center app-region-drag" // 84px wide: traffic lights sit cleanly at x=18..76 inside the 48px bar with zero overflow
                : // The traffic lights take x 18-76 (measured on the client, 11-16), centered 24px down; 92px leaves a 16px gap (trafficLightPosition 18,18 in the desktop
                  // main process): inside a 48px bar, so the brand moves right of them and this bar's bottom line
                  // lines up with the center and right columns' headers instead of sitting 30px lower
                  "h-12 pl-[92px] pr-3.5 justify-between app-region-drag"
              : isDesktopApp
                ? collapsed
                  ? "h-12 px-2 justify-center app-region-drag"
                  : "h-12 px-3.5 justify-between app-region-drag"
                : collapsed
                  ? "h-12 px-2 justify-center"
                  : "h-12 px-3.5 justify-between"
          }`}
          style={{ borderBottom: "1px solid var(--aurora-border)" }}
        >
          {!(isMacDesktop && !macFullScreen && collapsed) && (
            <Link
              href={askHref}
              prefetch={true}
              onClick={handleAskLinkClick}
              className={`flex items-center gap-2.5 min-w-0 app-region-no-drag ${
                collapsed ? "w-full justify-center" : "flex-1"
              }`}
              aria-label={collapsed ? t.nav.ask : undefined}
            >
              <MementoMark size={26} radius={7} />
              {!collapsed && (
                <div
                  className="min-w-0 flex-1"
                  style={{
                    fontSize: 15,
                    fontWeight: 700,
                    color: "var(--aurora-fg1)",
                    letterSpacing: "-0.025em",
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    lineHeight: 1.2,
                  }}
                >
                  {t.app.title}
                </div>
              )}
            </Link>
          )}

          {/* Desktop Collapse Toggle */}
          {!collapsed && (
            <button
              type="button"
              onClick={toggleCollapsed}
              aria-label={macKeys ? "折叠侧边栏 (⌘B)" : "折叠侧边栏 (Ctrl+B)"}
              className="memento-touch-target hidden lg:flex items-center justify-center w-7 h-7 rounded-lg text-[var(--aurora-fg4)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors app-region-no-drag"
              style={{ border: "none", background: "transparent", cursor: "pointer" }}
            >
              <Icon name="sidebar" size={15} />
            </button>
          )}

          {/* Mobile close button */}
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭侧边栏"
            className="memento-touch-target lg:hidden flex h-9 w-9 -mr-1.5 items-center justify-center rounded-lg hover:bg-[var(--aurora-chip)] active:bg-[var(--aurora-chip)] transition-colors app-region-no-drag"
            style={{ color: "var(--aurora-fg3)" }}
          >
            <Icon name="close" size={18} />
          </button>
        </div>

        {/* macOS non-fullscreen collapsed rail: show centered brand mark cleanly below the 48px traffic-light header */}
        {isMacDesktop && !macFullScreen && collapsed && (
          <div className="pt-2.5 pb-0.5 flex justify-center shrink-0">
            <Link
              href={askHref}
              prefetch={true}
              onClick={handleAskLinkClick}
              className="memento-touch-target flex items-center justify-center w-9 h-9 rounded-lg hover:bg-[var(--aurora-chip)] active:scale-[0.985] transition-[background-color,transform] duration-150 app-region-no-drag"
              aria-label={t.nav.ask}
            >
              <MementoMark size={24} radius={7} />
            </Link>
          </div>
        )}

        {/* Global Search Button (⌘K) */}
        <div className={`px-2.5 pt-2.5 pb-1 shrink-0 ${collapsed ? "flex justify-center" : ""}`}>
          <button
            type="button"
            onClick={handleOpenSearch}
            className={`memento-touch-target flex items-center rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-chip)] hover:border-[var(--aurora-border-strong)] hover:bg-[var(--aurora-surface-mute)] active:scale-[0.985] transition-[background-color,border-color,color,box-shadow,transform] duration-150 group ${
              collapsed
                ? "w-9 h-8 justify-center"
                : "w-full justify-between px-2.5 py-1.5"
            }`}
            style={{
              color: "var(--aurora-fg3)",
              boxShadow: "var(--aurora-inset-shadow, inset 0 1px 2px rgba(0,0,0,0.06))",
              cursor: "pointer",
            }}
            aria-label="快速检索记忆与会话"
          >
            <div className="flex items-center gap-2 min-w-0">
              <Icon name="search" size={13.5} style={{ color: "var(--aurora-fg3)", flexShrink: 0 }} />
              {!collapsed && (
                <span
                  style={{ fontSize: 12, color: "var(--aurora-fg3)" }}
                  className="group-hover:text-[var(--aurora-fg1)] transition-colors"
                >
                  {t.nav.searchPlaceholder || "快速检索..."}
                </span>
              )}
            </div>
            {!collapsed && (
              <span className="hidden lg:inline-flex shrink-0">
                <kbd className="memento-kbd">{macKeys ? "⌘K" : "Ctrl K"}</kbd>
              </span>
            )}
          </button>
        </div>

        {/* Navigation Sections */}
        <nav className="workspace-nav flex-1 overflow-y-auto py-1.5 scrollbar-none">
          {/* Section 1: 主控制台 */}
          <SectionHeader label={t.nav.sectionExecutive || "主控制台"} collapsed={collapsed} />
          <NavRow
            href={askHref}
            label={t.nav.ask || "AI 执事"}
            icon="sparkles"
            active={isAskActive}
            collapsed={collapsed}
            onLinkClick={handleAskLinkClick}
            onHover={handleItemHover}
          />
          <NavRow
            href="/app"
            label={t.nav.overview || "全景总览"}
            icon="home"
            active={isOverviewActive}
            collapsed={collapsed}
            onNavigate={handleItemClick}
            onHover={handleItemHover}
          />

          {/* Section 2: 认知大脑 */}
          <SectionHeader
            label={t.nav.sectionBrain || "认知大脑"}
            collapsed={collapsed}
            style={{ marginTop: collapsed ? 0 : 8 }}
          />
          <NavRow
            href="/memory"
            label={t.nav.memory || "长期记忆"}
            icon="brain"
            active={isMemoryActive}
            collapsed={collapsed}
            onNavigate={handleItemClick}
            onHover={handleItemHover}
          />
          <NavRow
            href="/memory/persona"
            label={t.nav.persona || "个人画像"}
            icon="user"
            active={isPersonaActive}
            collapsed={collapsed}
            onNavigate={handleItemClick}
            onHover={handleItemHover}
          />
          <NavRow
            href="/skills"
            label={t.nav.skills || "技能进化"}
            icon="zap"
            active={isSkillsActive}
            collapsed={collapsed}
            onNavigate={handleItemClick}
            onHover={handleItemHover}
          />

          {/* Section 3: 任务与资产 (待办置顶) */}
          <SectionHeader
            label={t.nav.sectionWorkspace || "任务与资产"}
            collapsed={collapsed}
            style={{ marginTop: collapsed ? 0 : 8 }}
          />
          <NavRow
            href="/inbox"
            label={t.nav.inbox || "工作待办"}
            icon="inbox"
            active={isInboxActive}
            badge={todoCount > 0 ? String(todoCount) : undefined}
            collapsed={collapsed}
            onNavigate={handleItemClick}
            onHover={handleItemHover}
          />
          <NavRow
            href="/plans"
            label="协作任务"
            icon="layers"
            active={isPlansActive}
            collapsed={collapsed}
            onNavigate={handleItemClick}
            onHover={handleItemHover}
          />
          <NavRow
            href="/devices"
            label={locale.startsWith("zh") ? "远程桌面" : "Remote Desktop"}
            icon="devices"
            active={isDevicesActive}
            badge={onlineCount > 0 ? String(onlineCount) : undefined}
            collapsed={collapsed}
            onNavigate={handleItemClick}
            onHover={handleItemHover}
          />
          <NavRow
            href="/projects"
            label={t.nav.projects || "项目工程"}
            icon="folder"
            active={isProjectsActive}
            collapsed={collapsed}
            onNavigate={handleItemClick}
            onHover={handleItemHover}
          />
          <NavRow
            href="/daily"
            label={t.nav.daily || "作息节律"}
            icon="calendar"
            active={isDailyActive}
            collapsed={collapsed}
            onNavigate={handleItemClick}
            onHover={handleItemHover}
          />
          <NavRow
            href="/plugins"
            label="插件市场"
            icon="box"
            active={isPluginsActive}
            collapsed={collapsed}
            onNavigate={handleItemClick}
            onHover={handleItemHover}
          />
        </nav>

        {/* Bottom Section: User Menu + Compact Device Status & Version Strip */}
        <div
          className="p-2.5"
          style={{
            borderTop: "1px solid var(--aurora-border)",
            // In the mobile app the floating native tab bar covers the bottom of the drawer: lift the user card above it
            paddingBottom: "calc(max(0.625rem, env(safe-area-inset-bottom, 0.625rem)) + var(--memento-tabbar-inset, 0px))",
          }}
        >
          {/* User profile identity card & dropup menu */}
          <UserMenu variant="sidebar" collapsed={collapsed} onNavClick={handleNavClick} />

          {/* Collapsed rail: online status icon + expand sidebar toggle */}
          {collapsed ? (
            <div className="mt-1.5 flex flex-col items-center gap-1.5">
              <Link
                href="/profile?tab=devices"
                prefetch={true}
                onClick={() => handleItemClick("/profile?tab=devices")}
                className="memento-touch-target w-9 h-8 mx-auto flex items-center justify-center rounded-lg border border-[var(--aurora-border)] hover:border-[var(--aurora-border-strong)] hover:bg-[var(--aurora-chip)] active:scale-[0.985] transition-[background-color,border-color,color,transform] duration-150"
                style={{
                  color: "var(--aurora-fg2)",
                  textDecoration: "none",
                }}
                aria-label={onlineCount > 0 ? `${onlineCount} 台在线` : "无在线设备"}
              >
                <span
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: 9999,
                    background: onlineCount > 0 ? "var(--aurora-success)" : "var(--aurora-fg4)",
                    boxShadow: onlineCount > 0 ? "0 0 0 2.5px var(--aurora-success-soft)" : undefined,
                    flexShrink: 0,
                  }}
                />
              </Link>
              <button
                type="button"
                onClick={toggleCollapsed}
                aria-label={macKeys ? "展开侧边栏 (⌘B)" : "展开侧边栏 (Ctrl+B)"}
                className="memento-touch-target w-9 h-8 mx-auto flex items-center justify-center rounded-lg border border-[var(--aurora-border)] hover:border-[var(--aurora-border-strong)] text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] active:scale-[0.985] transition-[background-color,border-color,color,transform] duration-150"
                style={{ background: "transparent", cursor: "pointer" }}
              >
                <Icon name="sidebar" size={14} />
              </button>
            </div>
          ) : (
            <>
              {updateProgress && (updateProgress.status === "downloading" || updateProgress.status === "checking" || updateProgress.status === "downloaded" || updateProgress.status === "installing" || updateProgress.status === "error") ? (
                <div
                  className="mt-1.5 w-full rounded-xl border px-2.5 py-2"
                  style={{
                    background: "var(--aurora-chip)",
                    borderColor: updateProgress.status === "error" ? "color-mix(in srgb, var(--aurora-danger) 35%, transparent)" : "var(--aurora-border)",
                  }}
                >
                  <div className="flex items-center justify-between gap-2 text-[11px] font-medium">
                    <span
                      className="truncate"
                      style={{
                        color: updateProgress.status === "error" ? "var(--aurora-danger)" : "var(--aurora-fg1)",
                      }}
                    >
                      {updateProgress.status === "checking" && "正在检查更新…"}
                      {updateProgress.status === "downloading" &&
                        `正在下载${updateProgress.version ? ` ${formatVersionTag(updateProgress.version)}` : "更新"}`}
                      {updateProgress.status === "downloaded" && "新版本已就绪"}
                      {updateProgress.status === "installing" && "正在安装更新…"}
                      {updateProgress.status === "error" && (updateProgress.message || "更新失败")}
                    </span>
                    {updateProgress.status === "downloading" && typeof updateProgress.percent === "number" && (
                      <span
                        className="shrink-0 font-mono tabular-nums text-[10.5px]"
                        style={{ color: "var(--aurora-accent)" }}
                      >
                        {Math.max(0, Math.min(100, Math.round(updateProgress.percent)))}%
                      </span>
                    )}
                    {updateProgress.status === "error" && (
                      <button
                        type="button"
                        onClick={() => {
                          const d = desktop();
                          if (d?.checkForUpdates) {
                            setUpdateProgress({ status: "checking", version: updateAvailable ?? undefined });
                            void d.checkForUpdates();
                          }
                        }}
                        className="shrink-0 text-[10.5px] font-semibold"
                        style={{ color: "var(--aurora-accent)", background: "transparent", border: "none", cursor: "pointer" }}
                      >
                        重试
                      </button>
                    )}
                  </div>
                  {updateProgress.status === "downloading" && (
                    <div
                      className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full"
                      style={{ background: "var(--aurora-border)" }}
                    >
                      <div
                        className="h-full rounded-full transition-[width] duration-200"
                        style={{
                          width: `${Math.max(4, Math.min(100, Math.round(updateProgress.percent ?? 0)))}%`,
                          background: "var(--aurora-accent)",
                        }}
                      />
                    </div>
                  )}
                </div>
              ) : null}

              <div className="flex items-center justify-between gap-2 px-1.5 pt-2">
                <Link
                  href="/profile?tab=devices"
                  prefetch={true}
                  onClick={() => handleItemClick("/profile?tab=devices")}
                  className="group/status flex items-center gap-2 min-w-0 hover:bg-[var(--aurora-chip)] rounded-lg px-2 py-1 transition-[background-color,color] duration-150"
                  style={{
                    color: "var(--aurora-fg3)",
                    textDecoration: "none",
                  }}
                  aria-label={onlineCount > 0 ? `${onlineCount} 台在线` : "无在线设备"}
                >
                  <span
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: 9999,
                      background: onlineCount > 0 ? "var(--aurora-success)" : "var(--aurora-fg4)",
                      boxShadow: onlineCount > 0 ? "0 0 0 2.5px var(--aurora-success-soft)" : undefined,
                      flexShrink: 0,
                    }}
                  />
                  <span
                    className="truncate text-[11.5px] font-medium tabular-nums text-[var(--aurora-fg3)] group-hover/status:text-[var(--aurora-fg1)] transition-colors"
                  >
                    {onlineCount > 0 && totalDevices > onlineCount
                      ? `${onlineCount}/${totalDevices} 台在线`
                      : onlineCount > 0
                        ? `${onlineCount} 台在线`
                        : "无在线设备"}
                  </span>
                </Link>

                {updateAvailable && (!updateProgress || updateProgress.status === "idle" || updateProgress.status === "available") ? (
                  <div className="flex items-center shrink-0">
                    <span className="sr-only">{appVersion}</span>
                    <button
                      type="button"
                      aria-label={`升级至 ${updateAvailable}`}
                      onClick={() => {
                        const d = desktop();
                        if (d?.checkForUpdates) {
                          setUpdateProgress({ status: "checking", version: updateAvailable });
                          void d.checkForUpdates().catch(() => {
                            setUpdateProgress({ status: "error", message: "检查更新失败" });
                          });
                        }
                      }}
                      className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium transition-[background-color,border-color,transform] duration-150 active:scale-95 whitespace-nowrap"
                      style={{
                        background: "var(--aurora-accent-soft)",
                        color: "var(--aurora-accent)",
                        border: "1px solid var(--aurora-accent-border)",
                        cursor: "pointer",
                        fontFamily: "var(--font-sans)",
                      }}
                    >
                      <Icon name="arrow_up" size={10} />
                      <span>更新 {updateAvailable}</span>
                    </button>
                  </div>
                ) : (
                  <span className="text-[10.5px] font-mono text-[var(--aurora-fg4)] opacity-80 shrink-0 tabular-nums tracking-tight px-1">
                    {appVersion}
                  </span>
                )}
              </div>
            </>
          )}
        </div>
      </aside>
    </>
  );
}

const SectionHeader = memo(function SectionHeader({
  label,
  collapsed = false,
  style,
}: {
  label: string;
  collapsed?: boolean;
  style?: React.CSSProperties;
}) {
  if (collapsed) {
    return (
      <div
        style={{
          height: 1,
          background: "var(--aurora-border)",
          margin: "8px 12px",
          opacity: 0.5,
          ...style,
        }}
      />
    );
  }

  return (
    <div
      style={{
        padding: "10px 16px 4px",
        fontSize: 11,
        fontWeight: 500,
        color: "var(--aurora-fg4)",
        letterSpacing: "0.015em",
        opacity: 0.78,
        display: "flex",
        alignItems: "center",
        ...style,
      }}
    >
      {label}
    </div>
  );
});

const NavRow = memo(function NavRow({
  href,
  label,
  icon,
  active,
  badge,
  collapsed = false,
  onClick,
  onLinkClick,
  onNavigate,
  onHover,
}: {
  href: string;
  label: string;
  icon: IconName;
  active: boolean;
  badge?: string;
  collapsed?: boolean;
  onClick?: () => void;
  onLinkClick?: (e: React.MouseEvent<HTMLAnchorElement>) => void;
  onNavigate?: (href: string) => void;
  onHover?: (href: string) => void;
}) {
  const handleClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (onLinkClick) {
      onLinkClick(e);
      return;
    }
    if (onNavigate) {
      onNavigate(href);
    }
    if (onClick) {
      onClick();
    }
  };

  const handleMouseEnter = () => {
    if (onHover) {
      onHover(href);
    }
  };

  return (
    <Link
      href={href}
      prefetch={true}
      onClick={handleClick}
      onMouseEnter={handleMouseEnter}
      onTouchStart={handleMouseEnter}
      aria-label={collapsed ? label + (badge ? ` (${badge})` : "") : undefined}
      aria-current={active ? "page" : undefined}
      className={`group flex items-center relative select-none border transition-[background-color,color,border-color,transform] duration-150 active:scale-[0.985] ${
        collapsed ? "justify-center py-2 px-0 mx-2 my-0.5" : "justify-start py-1.5 px-3 mx-2 my-0.5"
      } rounded-lg ${
        active
          ? "bg-[var(--aurora-nav-active-bg)] border-transparent text-[var(--aurora-nav-active-fg)] font-semibold"
          : "border-transparent text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] font-normal"
      }`}
      style={{
        letterSpacing: "-0.01em",
        fontSize: 13,
        textDecoration: "none",
      }}
    >
      <div style={{ position: "relative", display: "flex", alignItems: "center", justifyContent: "center" }}>
        <Icon
          name={icon}
          size={16.5}
          color={active ? "var(--aurora-accent)" : undefined}
          className={active ? undefined : "text-[var(--aurora-fg3)] group-hover:text-[var(--aurora-fg1)] transition-colors"}
        />
        {collapsed && badge && (
          <span
            style={{
              position: "absolute",
              top: -6,
              right: -8,
              minWidth: 16,
              height: 16,
              padding: "0 4px",
              borderRadius: 9999,
              background: "var(--aurora-send-bg)",
              color: "var(--aurora-send-fg)",
              fontSize: 10.5,
              fontWeight: 700,
              lineHeight: 1,
              fontVariantNumeric: "tabular-nums",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              border: "1.5px solid var(--aurora-sidebar)",
              boxShadow: "0 2px 4px rgba(0,0,0,0.2)",
            }}
          >
            {badge}
          </span>
        )}
      </div>

      {!collapsed && (
        <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", marginLeft: 10 }}>
          {label}
        </span>
      )}

      {!collapsed && badge && (
        <span
          style={{
            fontSize: 10,
            fontWeight: 600,
            padding: "1px 6px",
            borderRadius: 6,
            background: active ? "var(--aurora-accent-soft)" : "var(--aurora-chip)",
            color: active ? "var(--aurora-accent)" : "var(--aurora-fg3)",
            border: active ? "1px solid var(--aurora-accent-border)" : "1px solid var(--aurora-border)",
            fontVariantNumeric: "tabular-nums",
          }}
        >
          {badge}
        </span>
      )}
    </Link>
  );
});
