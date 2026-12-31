"use client";

import { memo, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, type AgentQuotasResponse } from "@/lib/api-client";
import { Icon, PlatformGlyph } from "@/components/aurora/Icon";
import { BrandMark } from "@/components/aurora/BrandMark";
import { Btn, ThemeToggle } from "@/components/aurora/primitives";
import { useMediaInspector } from "@/components/viewers/MediaInspectorContext";
import { useDevice } from "@/lib/device-context";
import { usePlugins } from "@/lib/plugins-context";
import type { resolveConversationAgent } from "@/lib/ask/conversation-agent";
import { useI18n } from "@/lib/i18n";
import { useTheme } from "@/lib/theme-context";
import { useSidebar } from "@/lib/sidebar-context";
import { useIsDesktopApp, useIsMacDesktop } from "@/hooks/useClientEnv";
import { hasNativeMenu, popupNativeMenu, type NativeMenuItem } from "@/lib/native-menu";
import { buildRemoteDesktopHref, getCurrentRelativeHref } from "@/lib/remote-desktop/navigation";
import { useRemoteDesktopPortalOptional } from "@/lib/remote-desktop/portal-context";
import { readRecentRemoteDeviceIds, recordRecentRemoteDevice } from "@/lib/remote-desktop/preferences";
import type { ExecutionMode } from "@/lib/ask/turns";
import type { ModelQuota } from "@/lib/ask/model-limits";

/**
 * The bar over the conversation: history, which agent it runs on and the title, the workbench and quota
 * buttons, new chat, select / export / share / clear (in a "more" menu on narrow screens).
 */
export const AskTopBar = memo(function AskTopBar({
  conversationCount,
  turnCount,
  activeConversationId,
  title,
  agent,
  agentColor,
  executionMode,
  selectedDevice,
  quotasData,
  modelQuota,
  selecting,
  canReviewGit,
  onOpenHistory,
  onOpenQuota,
  onOpenGitDiff,
  onOpenHandoff,
  onNewChat,
  onToggleSelectTurns,
  onExportMarkdown,
  onShare,
}: {
  conversationCount: number;
  turnCount: number;
  activeConversationId: string | null;
  title: string;
  agent: ReturnType<typeof resolveConversationAgent>;
  agentColor: string;
  executionMode: ExecutionMode;
  selectedDevice: string;
  quotasData: AgentQuotasResponse | null;
  /** Quota of the model this conversation runs on (Antigravity counts each model on its own). */
  modelQuota?: ModelQuota;
  /** Picking turns to share or export */
  selecting: boolean;
  /** Whether a concrete device + working directory are active for Git diff review */
  canReviewGit?: boolean;
  onOpenHistory: () => void;
  onOpenQuota: () => void;
  onOpenGitDiff?: () => void;
  onOpenHandoff?: () => void;
  onNewChat: () => void;
  onToggleSelectTurns: () => void;
  onExportMarkdown: () => void;
  onShare: () => void;
}) {
  const { t, locale } = useI18n();
  const isZh = locale.startsWith("zh");
  const tb = t.askTopBar;
  const inspector = useMediaInspector();
  const remotePortal = useRemoteDesktopPortalOptional();
  const bgRemoteSession = remotePortal?.backgrounded ? remotePortal.session : null;
  const { devices } = useDevice();
  const { isPluginReady } = usePlugins();
  const studioReady = isPluginReady("studio");
  const navigateToPath = (targetPath: string) => {
    if (typeof window.__memento_navigate === "function") {
      window.__memento_navigate(targetPath);
    } else if (typeof window !== "undefined") {
      window.location.assign(new URL(targetPath, window.location.origin).toString());
    }
  };
  const openStudio = () => navigateToPath("/studio");
  const [remoteMenuOpen, setRemoteMenuOpen] = useState(false);
  const remoteBtnWrapRef = useRef<HTMLDivElement>(null);
  const [remotePopoverPos, setRemotePopoverPos] = useState<{ top: number; left: number; width: number } | null>(null);
  const computeRemotePopoverPos = () => {
    if (typeof window === "undefined") return null;
    const vw = window.innerWidth || 390;
    const margin = 12;
    const rect = remoteBtnWrapRef.current?.getBoundingClientRect();
    const anchorTop = rect && rect.bottom > 0 ? Math.round(rect.bottom + 8) : 54;
    if (vw < 640) {
      const width = Math.min(380, Math.max(240, vw - margin * 2));
      const left = Math.max(margin, Math.round((vw - width) / 2));
      return { top: anchorTop, left, width };
    }
    const width = Math.min(300, Math.max(260, vw - margin * 2));
    const idealLeft = rect ? Math.round(rect.right - width) : vw - width - margin;
    const left = Math.max(margin, Math.min(vw - width - margin, idealLeft));
    return { top: anchorTop, left, width };
  };
  useEffect(() => {
    if (!remoteMenuOpen || typeof window === "undefined") return;
    const syncPos = () => setRemotePopoverPos(computeRemotePopoverPos());
    syncPos();
    window.addEventListener("resize", syncPos);
    window.addEventListener("orientationchange", syncPos);
    return () => {
      window.removeEventListener("resize", syncPos);
      window.removeEventListener("orientationchange", syncPos);
    };
  }, [remoteMenuOpen]);
  const recentRemoteIds = useMemo(() => {
    void remoteMenuOpen;
    return readRecentRemoteDeviceIds();
  }, [remoteMenuOpen]);
  const recentRemoteRank = useMemo(() => {
    const map = new Map<string, number>();
    recentRemoteIds.forEach((id, idx) => map.set(id, idx));
    return map;
  }, [recentRemoteIds]);
  const remoteDevices = useMemo(() => {
    const list = Array.isArray(devices) ? devices : [];
    return [...list].sort((a, b) => {
      const aId = a.device_id || a.id;
      const bId = b.device_id || b.id;
      const aSel = Boolean(selectedDevice && (a.device_id === selectedDevice || a.id === selectedDevice));
      const bSel = Boolean(selectedDevice && (b.device_id === selectedDevice || b.id === selectedDevice));
      if (aSel !== bSel) return aSel ? -1 : 1;
      const aOn = Boolean(a.online);
      const bOn = Boolean(b.online);
      if (aOn !== bOn) return aOn ? -1 : 1;
      const aRank = recentRemoteRank.get(aId) ?? Number.MAX_SAFE_INTEGER;
      const bRank = recentRemoteRank.get(bId) ?? Number.MAX_SAFE_INTEGER;
      if (aRank !== bRank) return aRank - bRank;
      return (a.name || aId).localeCompare(b.name || bId);
    });
  }, [devices, recentRemoteRank, selectedDevice]);
  const onlineRemoteCount = useMemo(
    () => remoteDevices.filter((d) => Boolean(d.online)).length,
    [remoteDevices],
  );
  const remoteDesktopLabel = isZh ? "远程桌面" : "Remote";
  const remoteDesktopAria = isZh ? "打开远程桌面" : "Open Remote Desktop";
  const { theme, toggleTheme } = useTheme();
  const { collapsed, toggleCollapsed } = useSidebar();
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
      timers.splice(0).forEach((id) => window.clearTimeout(id));
      timers.push(window.setTimeout(settle, 800), window.setTimeout(settle, 1600));
    };
    settle();
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      timers.forEach((id) => window.clearTimeout(id));
    };
  }, [isMacDesktop]);
  const needMacTrafficPad = isMacDesktop && !macFullScreen;
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const topBarInnerRef = useRef<HTMLDivElement>(null);
  const hasNarrowGitMenuItem = Boolean(canReviewGit && onOpenGitDiff);
  const moreWrapperClass = activeConversationId
    ? "relative shrink-0"
    : "askbar-only-lt-860 relative shrink-0";

  useEffect(() => {
    if (!moreMenuOpen && !remoteMenuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        setMoreMenuOpen(false);
        setRemoteMenuOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [moreMenuOpen, remoteMenuOpen]);

  // The desktop app shows this menu as the system's own menu; a browser and the mobile app get the page's
  const openMoreMenu = async () => {
    if (!hasNativeMenu()) {
      setMoreMenuOpen((v) => !v);
      return;
    }
    const barWidth = topBarInnerRef.current?.clientWidth || window.innerWidth;
    const hideDesktopPrimary = barWidth < 520;
    const hideGit = barWidth < 680;
    const hideTheme = barWidth < 860;
    const items: NativeMenuItem[] = [];
    if (hideDesktopPrimary) {
      if (inspector && inspector.mediaList.length > 0) {
        items.push({ id: "workbench", label: inspector.isOpen ? tb.closeWorkbench : tb.openWorkbench });
      }
      if (studioReady) {
        items.push({ id: "studio", label: tb.aiStudioPlugin });
      }
    }
    if (hideTheme) {
      items.push({ id: "theme", label: tb.toggleTheme });
    }
    if ((hideDesktopPrimary || hideTheme) && (activeConversationId || (hideGit && hasNarrowGitMenuItem))) {
      items.push({ type: "separator" });
    }
    if (activeConversationId) {
      if (hideGit && canReviewGit && onOpenGitDiff) {
        items.push({ id: "git_diff", label: tb.diffReviewAndGit });
      }
      if (turnCount > 0 && onOpenHandoff) {
        items.push({ id: "handoff", label: tb.handoffToAgent });
      }
      items.push({ id: "select", label: tb.selectMessages, checked: selecting });
      items.push({ id: "export", label: tb.exportMarkdown });
      items.push({ id: "share", label: tb.shareConversation });
    } else if (hideGit && canReviewGit && onOpenGitDiff) {
      items.push({ id: "git_diff", label: tb.diffReviewAndGit });
    }
    if (!items.some((it) => !("type" in it))) return;
    const id = await popupNativeMenu(items, moreRef.current);
    if (id === undefined) {
      setMoreMenuOpen((v) => !v);
      return;
    }
    if (id === "workbench") inspector?.toggleInspector();
    else if (id === "studio") openStudio();
    else if (id === "quota") onOpenQuota();
    else if (id === "theme") toggleTheme();
    else if (id === "git_diff") onOpenGitDiff?.();
    else if (id === "handoff") onOpenHandoff?.();
    else if (id === "select") onToggleSelectTurns();
    else if (id === "export") onExportMarkdown();
    else if (id === "share") onShare();
  };

  return (
    <header
      data-grouped="0"
      className={`memento-header-bar memento-glass-bar ask-gutter-x border-b border-[var(--aurora-border)] shrink-0 select-none relative ${moreMenuOpen || remoteMenuOpen ? "z-[60]" : "z-20"} ${isDesktopApp ? "app-region-drag" : ""}`}
      style={{
        paddingTop: "env(safe-area-inset-top, 0px)",
      }}
    >
      <div
        ref={topBarInnerRef}
        className={`ask-topbar-inner w-full h-11 sm:h-12 min-w-0 flex items-center justify-between gap-1.5 sm:gap-2.5 ${needMacTrafficPad ? "max-lg:pl-[86px]" : ""} ${isDesktopApp ? "app-region-drag" : ""}`}
      >
      <div className="flex items-center gap-1.5 sm:gap-2 min-w-0 flex-1 overflow-hidden">
        {/* 移动端与平板侧边菜单开关 */}
        <button
          type="button"
          onClick={() => window.dispatchEvent(new CustomEvent("memento_toggle_sidebar"))}
          aria-label={tb.openSidebar}
          className="memento-touch-target lg:hidden flex items-center justify-center min-h-[36px] min-w-[36px] -ml-1.5 rounded-lg text-[var(--aurora-fg2)] active:bg-[var(--aurora-chip)] shrink-0 transition-colors app-region-no-drag"
        >
          <Icon name="menu" size={18} />
        </button>

        {/* 桌面端侧边栏收起时的展开开关 */}
        {collapsed && (
          <button
            type="button"
            onClick={toggleCollapsed}
            aria-label={tb.expandSidebar}
            className="memento-touch-target hidden lg:flex items-center justify-center min-h-[32px] min-w-[32px] -ml-1 rounded-lg text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] shrink-0 transition-colors app-region-no-drag"
            style={{ border: "none", background: "transparent", cursor: "pointer" }}
          >
            <Icon name="sidebar" size={16} />
          </button>
        )}

        {/* 当前会话标题与智能体图标徽章 */}
        <div className="min-w-0 flex-1 flex items-center gap-2 overflow-hidden">
          {agent.brandId ? (
            <span
              className="w-5 h-5 flex items-center justify-center shrink-0"
              aria-hidden="true"
            >
              <BrandMark id={agent.brandId} size={15} colored />
            </span>
          ) : (
            <span
              className="w-5 h-5 flex items-center justify-center shrink-0"
              aria-hidden="true"
            >
              <Icon
                name={agent.id === "shell" ? "terminal" : agent.id === "ai" ? "brain" : "sparkles"}
                size={14}
                style={{ color: agentColor }}
              />
            </span>
          )}
          <h1 className="text-[13.5px] sm:text-[14px] font-semibold text-[var(--aurora-fg1)] truncate tracking-tight">
            {title}
          </h1>
        </div>
      </div>

      <div className="flex items-center gap-0.5 sm:gap-1 shrink-0 relative app-region-no-drag">
        {/* 工作台独立视窗快捷开关 (按顶栏实际可用宽度 @container askbar 自适应显隐与文案) */}
        {inspector && inspector.mediaList.length > 0 && (
          <div className="askbar-show-520 shrink-0">
            <Btn
              variant="ghost"
              size="sm"
              icon="sidebar"
              onClick={inspector.toggleInspector}
              aria-label={inspector.isOpen ? tb.closeWorkbench : tb.openWorkbenchPreview}
              className="memento-touch-target"
              style={
                inspector.isOpen
                  ? {
                      background: "var(--aurora-nav-active-bg, var(--aurora-chip))",
                      color: "var(--aurora-nav-active-fg, var(--aurora-fg1))",
                    }
                  : undefined
              }
            >
              <span className="flex items-center gap-1">
                <span className="font-medium">
                  {inspector.isOpen ? (
                    <span className="askbar-show-860">{tb.workbenchShort}</span>
                  ) : (
                    <>
                      <span className="askbar-wb-full">
                        {inspector.mediaList.some((m) => m.type === "markdown") ? tb.workbenchPreview : tb.mediaWindow}
                      </span>
                      <span className="askbar-wb-short">{tb.workbenchShort}</span>
                    </>
                  )}
                </span>
                <span
                  className="text-[10.5px] leading-none px-1.5 py-0.5 rounded-md font-mono font-semibold tabular-nums text-[var(--aurora-fg3)]"
                  style={{ background: inspector.isOpen ? "transparent" : "var(--aurora-chip)" }}
                >
                  {inspector.mediaList.length}
                </span>
              </span>
            </Btn>
          </div>
        )}

        {/* 工作台插件：AI 演播台（仅在插件市场安装并配置后出现于工作台区，随容器宽度自动收敛为图标） */}
        {studioReady && (
          <div className="askbar-show-520 shrink-0">
            <Btn
              variant="ghost"
              size="sm"
              icon="film"
              onClick={openStudio}
              aria-label={tb.aiStudio}
              className="memento-touch-target askbar-icon-1020"
            >
              <span className="askbar-show-1020 font-medium">
                {tb.studioShort}
              </span>
            </Btn>
          </div>
        )}

        {/* 代码审阅与 Git 交付入口（随顶栏容器宽度自适应显隐与文字展开） */}
        {canReviewGit && onOpenGitDiff && (
          <div className="askbar-show-680 shrink-0">
            <Btn
              variant="ghost"
              size="sm"
              icon="code"
              onClick={onOpenGitDiff}
              aria-label={tb.diffReviewAndGit}
              className="memento-touch-target askbar-icon-1020"
            >
              <span className="askbar-show-1020 font-medium">
                {tb.diffShort}
              </span>
            </Btn>
          </div>
        )}

        {/* 工作台/演播台/Diff 与额度监控之间的精致分隔线 */}
        {((inspector && inspector.mediaList.length > 0) || studioReady) ? (
          <span className="askbar-show-520 h-3.5 w-px bg-[var(--aurora-border)] mx-0.5 shrink-0" aria-hidden="true" />
        ) : canReviewGit && onOpenGitDiff ? (
          <span className="askbar-show-680 h-3.5 w-px bg-[var(--aurora-border)] mx-0.5 shrink-0" aria-hidden="true" />
        ) : null}

        {/* 工作区常驻：远程桌面一键直达（全端可见，手机端居中自适应防裁切弹层，桌面端防越界锚定） */}
        <div ref={remoteBtnWrapRef} className="relative shrink-0" data-ask-remote-desktop-wrap="true">
          {bgRemoteSession && remotePortal ? (
            <div
              className="inline-flex items-center rounded-xl overflow-hidden"
              style={{
                background: "var(--aurora-success-soft)",
                border: "1px solid rgba(48, 209, 88, 0.35)",
              }}
            >
              <button
                type="button"
                data-testid="ask-rd-quick-restore-btn"
                aria-label={isZh ? "一键恢复后台远程桌面" : "Resume background remote desktop"}
                onClick={() => {
                  setRemoteMenuOpen(false);
                  remotePortal.restoreFullscreen();
                }}
                className="memento-touch-target inline-flex items-center gap-1.5 px-2 py-1 text-xs font-medium cursor-pointer hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
                style={{ color: "var(--aurora-success)" }}
              >
                <span className="relative inline-flex items-center shrink-0">
                  <Icon name="devices" size={14} />
                  <span
                    aria-hidden="true"
                    className="absolute -right-0.5 -top-0.5 w-2 h-2 rounded-full animate-pulse"
                    style={{ background: "var(--aurora-success)" }}
                  />
                </span>
                <span className="askbar-show-1020">{isZh ? "远程后台" : "Remote Live"}</span>
              </button>
              <button
                type="button"
                aria-label={remoteDesktopAria}
                aria-expanded={remoteMenuOpen}
                aria-haspopup="menu"
                data-testid="ask-remote-desktop-btn"
                onClick={() => {
                  setMoreMenuOpen(false);
                  setRemoteMenuOpen((v) => {
                    const next = !v;
                    if (next) setRemotePopoverPos(computeRemotePopoverPos());
                    return next;
                  });
                }}
                className="memento-touch-target inline-flex items-center justify-center px-1.5 py-1 cursor-pointer hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
                style={{
                  color: "var(--aurora-success)",
                  borderLeft: "1px solid rgba(48, 209, 88, 0.25)",
                }}
              >
                <Icon name="chevron_down" size={12} />
              </button>
            </div>
          ) : (
            <Btn
              variant="ghost"
              size="sm"
              onClick={() => {
                setMoreMenuOpen(false);
                setRemoteMenuOpen((v) => {
                  const next = !v;
                  if (next) setRemotePopoverPos(computeRemotePopoverPos());
                  return next;
                });
              }}
              aria-label={remoteDesktopAria}
              aria-expanded={remoteMenuOpen}
              aria-haspopup="menu"
              data-testid="ask-remote-desktop-btn"
              className="memento-touch-target !px-1.5 sm:!px-2"
              style={
                remoteMenuOpen
                  ? {
                      background: "var(--aurora-nav-active-bg, var(--aurora-chip))",
                      color: "var(--aurora-nav-active-fg, var(--aurora-fg1))",
                    }
                  : undefined
              }
            >
              <span className="flex items-center gap-1">
                <span className="relative inline-flex items-center shrink-0">
                  <Icon name="devices" size={14} />
                  {onlineRemoteCount > 0 && (
                    <span
                      aria-hidden="true"
                      className="absolute -right-0.5 -top-0.5 w-1.5 h-1.5 rounded-full"
                      style={{ background: "var(--aurora-success)" }}
                    />
                  )}
                </span>
                <span className="askbar-show-1020 text-xs font-medium">{remoteDesktopLabel}</span>
              </span>
            </Btn>
          )}

          {remoteMenuOpen &&
            typeof document !== "undefined" &&
            createPortal(
              <>
                <div
                  className="fixed inset-0 z-[75] bg-black/15 sm:bg-transparent"
                  onClick={() => setRemoteMenuOpen(false)}
                />
                <div
                  role="menu"
                  data-testid="ask-remote-desktop-popover"
                  aria-label={remoteDesktopAria}
                  className="memento-popover-solid memento-pop-in fixed z-[80] py-1.5 rounded-2xl border border-[var(--aurora-border-strong)] flex flex-col gap-0.5 shadow-xl"
                  style={
                    remotePopoverPos
                      ? {
                          top: `${remotePopoverPos.top}px`,
                          left: `${remotePopoverPos.left}px`,
                          width: `${remotePopoverPos.width}px`,
                          maxWidth: "calc(100vw - 24px)",
                        }
                      : {
                          top: "calc(env(safe-area-inset-top, 0px) + 52px)",
                          left: "12px",
                          right: "12px",
                          maxWidth: "380px",
                          margin: "0 auto",
                        }
                  }
                >
                  <div className="px-3.5 py-2 flex items-center justify-between gap-2 border-b border-[var(--aurora-border)]">
                    <span className="text-[12.5px] font-semibold text-[var(--aurora-fg1)]">
                      {remoteDesktopLabel}
                    </span>
                    <span className="text-[11px] text-[var(--aurora-fg3)] tabular-nums">
                      {isZh
                        ? `${onlineRemoteCount} 台在线`
                        : `${onlineRemoteCount} online`}
                    </span>
                  </div>

                  {bgRemoteSession && remotePortal && (
                    <div
                      data-testid="ask-rd-resume-active"
                      className="mx-2 mt-1.5 mb-0.5 p-2.5 rounded-xl flex items-center justify-between gap-2"
                      style={{
                        background: "var(--aurora-success-soft)",
                        border: "1px solid rgba(48, 209, 88, 0.30)",
                      }}
                    >
                      <button
                        type="button"
                        role="menuitem"
                        data-testid="ask-rd-resume-btn"
                        onClick={() => {
                          setRemoteMenuOpen(false);
                          remotePortal.restoreFullscreen();
                        }}
                        className="flex items-center gap-2 min-w-0 flex-1 text-left cursor-pointer"
                      >
                        <span
                          aria-hidden="true"
                          className="w-2 h-2 rounded-full shrink-0"
                          style={{ background: "var(--aurora-success)" }}
                        />
                        <span className="min-w-0 flex-1">
                          <span
                            className="block text-[11px] font-semibold"
                            style={{ color: "var(--aurora-success)" }}
                          >
                            {isZh ? "后台运行中 · 点击恢复" : "Running in Background · Restore"}
                          </span>
                          <span className="block text-[12.5px] font-semibold truncate text-[var(--aurora-fg1)]">
                            {bgRemoteSession.deviceName || bgRemoteSession.deviceId}
                          </span>
                        </span>
                      </button>
                      <button
                        type="button"
                        data-testid="ask-rd-close-bg-btn"
                        aria-label={isZh ? "断开后台远程会话" : "Disconnect background session"}
                        onClick={() => {
                          setRemoteMenuOpen(false);
                          remotePortal.closeSession({ navigateBack: false });
                        }}
                        className="inline-flex items-center justify-center w-7 h-7 rounded-lg shrink-0 hover:bg-black/10 dark:hover:bg-white/10 transition-colors cursor-pointer"
                        style={{ color: "var(--aurora-danger)" }}
                      >
                        <Icon name="close" size={13} />
                      </button>
                    </div>
                  )}

                  {remoteDevices.length === 0 ? (
                    <div className="px-3.5 py-4 text-[12.5px] text-[var(--aurora-fg3)] text-center">
                      {isZh ? "暂未发现设备" : "No devices found yet"}
                    </div>
                  ) : (
                    <div className="max-h-[min(56dvh,320px)] overflow-y-auto py-1 flex flex-col gap-0.5">
                      {remoteDevices.map((dev) => {
                        const targetId = dev.device_id || dev.id;
                        const devName = dev.name || targetId;
                        const isCurrent = Boolean(
                          selectedDevice && (dev.device_id === selectedDevice || dev.id === selectedDevice),
                        );
                        const isRecent = recentRemoteRank.has(targetId);
                        const isOnline = Boolean(dev.online);
                        const href = buildRemoteDesktopHref(targetId, {
                          name: devName,
                          from: getCurrentRelativeHref() || "/ask",
                        });
                        return (
                          <button
                            key={dev.id || targetId}
                            type="button"
                            role="menuitem"
                            data-testid={`ask-rd-device-${targetId}`}
                            disabled={!isOnline}
                            onClick={() => {
                              recordRecentRemoteDevice(targetId);
                              setRemoteMenuOpen(false);
                              navigateToPath(href);
                            }}
                            className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2.5 text-left text-[13px] hover:bg-[var(--aurora-chip)] active:bg-[var(--aurora-chip)] disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer"
                            style={{ color: "var(--aurora-fg1)" }}
                          >
                            <span className="flex items-center gap-2.5 min-w-0 flex-1">
                              <PlatformGlyph name={devName} size={24} />
                              <span className="min-w-0 flex-1">
                                <span className="block font-medium truncate">{devName}</span>
                                {isCurrent ? (
                                  <span className="block text-[10.5px]" style={{ color: "var(--aurora-accent)" }}>
                                    {isZh ? "当前会话设备" : "Current device"}
                                  </span>
                                ) : isRecent ? (
                                  <span className="block text-[10.5px]" style={{ color: "var(--aurora-fg3)" }}>
                                    {isZh ? "最近远程" : "Recent"}
                                  </span>
                                ) : null}
                              </span>
                            </span>
                            <span
                              className="inline-flex items-center gap-1 shrink-0 text-[11px] font-medium px-2 py-0.5 rounded-full"
                              style={{
                                background: isOnline ? "var(--aurora-success-soft)" : "var(--aurora-chip)",
                                color: isOnline ? "var(--aurora-success)" : "var(--aurora-fg4)",
                              }}
                            >
                              <span
                                aria-hidden="true"
                                className="w-1.5 h-1.5 rounded-full"
                                style={{
                                  background: isOnline ? "var(--aurora-success)" : "var(--aurora-fg4)",
                                }}
                              />
                              <span>{isOnline ? (isZh ? "连接" : "Connect") : (isZh ? "离线" : "Offline")}</span>
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  <div className="mt-0.5 pt-1 border-t border-[var(--aurora-border)] px-2 pb-0.5">
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="ask-rd-manage-all"
                      onClick={() => {
                        setRemoteMenuOpen(false);
                        navigateToPath("/devices");
                      }}
                      className="w-full px-2.5 py-2 rounded-xl flex items-center justify-between text-[12px] font-medium text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors cursor-pointer"
                    >
                      <span>{isZh ? "管理全部设备" : "Manage All Devices"}</span>
                      <Icon name="arrow_right" size={13} />
                    </button>
                  </div>
                </div>
              </>,
              document.body,
            )}
        </div>

        {/* AI 订阅与额度监控唯一权威入口（全端常驻顶栏；<520px 手机端以紧凑状态徽标直接展示，不藏进更多菜单） */}
        <div className="inline-flex shrink-0" data-ask-quota-trigger-wrap="true">
          <Btn
            variant="ghost"
            size="sm"
            onMouseEnter={() => {
              void api.getAgentQuotas(selectedDevice);
            }}
            onClick={() => onOpenQuota()}
            className="memento-touch-target !px-1.5 sm:!px-2"
            aria-label={
              modelQuota?.perModel && modelQuota.percent != null
                ? `${tb.currentModelQuota} ${modelQuota.label}: ${Math.round(modelQuota.percent)}%`
                : tb.viewAiQuotas
            }
          >
            <span className="flex items-center gap-1">
              <span className="askbar-show-520 items-center shrink-0">
                <Icon name="activity" size={13} />
              </span>
              <span
                className="askbar-show-1380-block w-1.5 h-1.5 rounded-full"
                style={{
                  background: quotasData?.device_online === false ? "var(--aurora-warn)" : "var(--aurora-info)",
                }}
              />
              <span className="askbar-show-1380 text-xs font-medium">{tb.aiQuotaShort}</span>
              {(() => {
                if (!quotasData) {
                  return (
                    <span className="quota-badge-neutral text-[10.5px] font-semibold px-1.5 py-0.5 rounded-full tabular-nums">
                      …
                    </span>
                  );
                }
                if (quotasData.device_online === false) {
                  return (
                    <span className="quota-badge-amber text-[10.5px] font-semibold px-1.5 py-0.5 rounded-full">
                      {tb.quotaOffline}
                    </span>
                  );
                }
                if (quotasData.is_fallback) {
                  return (
                    <span className="quota-badge-neutral text-[10.5px] font-semibold px-1.5 py-0.5 rounded-full">
                      {tb.quotaUnreported}
                    </span>
                  );
                }
                const targetTool = executionMode === "claude"
                  ? quotasData.tools?.claude_code
                  : executionMode === "codex"
                  ? quotasData.tools?.codex
                  : executionMode === "workbuddy"
                  ? quotasData.tools?.workbuddy
                  : executionMode === "gemini"
                  ? quotasData.tools?.gemini
                  : quotasData.tools?.antigravity;
                if (!targetTool?.available) {
                  return (
                    <span className="quota-badge-neutral text-[10.5px] font-semibold px-1.5 py-0.5 rounded-full">
                      {tb.quotaStopped}
                    </span>
                  );
                }
                const percent = modelQuota?.percent ?? targetTool?.remaining_percent;
                if (percent != null) {
                  return (
                    <span
                      className={`text-[10.5px] font-bold px-1.5 py-0.5 rounded-full tabular-nums ${
                        percent > 30 ? "quota-badge-teal" : "quota-badge-amber"
                      }`}
                    >
                      {Math.round(percent)}%
                    </span>
                  );
                }
                if (targetTool?.tier) {
                  return (
                    <span className="quota-badge-neutral text-[10.5px] font-bold px-1.5 py-0.5 rounded-full">
                      {targetTool.tier}
                    </span>
                  );
                }
                return (
                  <span className="text-[10.5px] font-semibold px-1.5 py-0.5 rounded-full quota-badge-emerald">
                    {tb.quotaAvailable}
                  </span>
                );
              })()}
            </span>
          </Btn>
        </div>

        {/* 状态工具组与操作组分隔线 */}
        <span className="askbar-show-520 h-3.5 w-px bg-[var(--aurora-border)] mx-0.5 shrink-0" aria-hidden="true" />

        {/* 历史对话按钮 (全端统一常驻展示于新增会话旁) */}
        <Btn
          variant="ghost"
          size="sm"
          icon="clock"
          onClick={onOpenHistory}
          aria-label={tb.viewHistory}
          className="memento-touch-target shrink-0"
        >
          <span className="askbar-show-860">{t.ask.historyTitle}</span>
          {conversationCount > 0 && (
            <span className="text-[11px] font-normal text-[var(--aurora-fg4)] tabular-nums ml-0.5">
              {conversationCount}
            </span>
          )}
        </Btn>

        {/* 新建会话按钮 */}
        <Btn
          variant="ghost"
          size="sm"
          icon="plus"
          onClick={onNewChat}
          aria-label={t.ask.newChat}
          className="memento-touch-target shrink-0 askbar-icon-1020"
        >
          <span className="askbar-show-1020">{t.ask.newChat}</span>
        </Btn>

        {/* 更多菜单：统一收纳二级操作（移交、多选、导出、分享）与窄顶栏折叠项；宽屏新会话无可用二级操作时隐藏触发器 */}
        <div ref={moreRef} data-ask-more-wrapper="true" className={moreWrapperClass}>
          <Btn
            variant={selecting ? "primary" : "ghost"}
            size="sm"
            icon="more"
            onClick={() => void openMoreMenu()}
            aria-label={tb.moreActions}
            aria-expanded={moreMenuOpen}
            aria-haspopup="menu"
            className="memento-touch-target shrink-0"
            style={{ width: 32, padding: 0 }}
          />

          {moreMenuOpen && (
            <>
              <div
                className="fixed inset-0 z-[55]"
                onClick={() => setMoreMenuOpen(false)}
              />
              <div
                role="menu"
                data-ask-more-menu-open="true"
                aria-label={tb.moreActions}
                className="memento-popover-solid memento-pop-in absolute right-0 top-10 z-[60] min-w-[200px] py-1.5 rounded-xl border border-[var(--aurora-border-strong)] flex flex-col gap-0.5"
              >
                {/* 窄顶栏专属：工作台媒体/研报视窗 */}
                {inspector && inspector.mediaList.length > 0 && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      inspector.toggleInspector();
                    }}
                    className="askbar-only-lt-520 px-3 py-2 text-xs items-center justify-between hover:bg-[var(--aurora-chip)] transition-[background-color,color,transform] duration-150 active:scale-[0.985] text-left text-[var(--aurora-fg1)]"
                  >
                    <span className="flex items-center gap-2">
                      <Icon name="sidebar" size={14} style={{ color: "var(--aurora-success)" }} />
                      <span>{inspector.isOpen ? tb.closeWorkbench : tb.openWorkbench}</span>
                    </span>
                    <span
                      className="text-[10.5px] px-1.5 py-0.5 rounded-full font-mono font-bold tabular-nums"
                      style={{ background: "var(--aurora-success-soft)", color: "var(--aurora-success)" }}
                    >
                      {inspector.mediaList.length}
                    </span>
                  </button>
                )}

                {/* 窄顶栏专属：工作台插件 · AI 演播台 */}
                {studioReady && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      openStudio();
                    }}
                    className="askbar-only-lt-520 px-3 py-2 text-xs items-center justify-between hover:bg-[var(--aurora-chip)] transition-[background-color,color,transform] duration-150 active:scale-[0.985] text-left text-[var(--aurora-fg1)]"
                  >
                    <span className="flex items-center gap-2">
                      <Icon name="film" size={14} className="text-[var(--aurora-accent)]" />
                      <span>{tb.aiStudio}</span>
                    </span>
                    <span className="text-[10.5px] px-1.5 py-0.5 rounded-full bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)] font-medium">
                      {tb.workbenchShort}
                    </span>
                  </button>
                )}

                {/* 窄顶栏及三栏模式专属：主题切换（< 860px 时由顶栏收拢至此） */}
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    toggleTheme();
                    setMoreMenuOpen(false);
                  }}
                  className="askbar-only-lt-860 px-3 py-2 text-xs items-center justify-between hover:bg-[var(--aurora-chip)] transition-[background-color,color,transform] duration-150 active:scale-[0.985] text-left text-[var(--aurora-fg1)]"
                >
                  <span className="flex items-center gap-2">
                    <Icon name={theme === "dark" ? "sun" : "moon"} size={14} style={{ color: "var(--aurora-warn)" }} />
                    <span>{tb.toggleTheme}</span>
                  </span>
                  <span className="text-[11px] text-[var(--aurora-fg3)]">
                    {isZh ? (theme === "dark" ? "深色" : "浅色") : theme === "dark" ? "Dark" : "Light"}
                  </span>
                </button>

                {(activeConversationId || hasNarrowGitMenuItem) && (
                  <div className="askbar-only-lt-860 my-1 border-t border-[var(--aurora-border)]" />
                )}

                {canReviewGit && onOpenGitDiff && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      onOpenGitDiff();
                    }}
                    className="askbar-only-lt-680 px-3 py-2 text-xs items-center gap-2.5 text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-[background-color,color,transform] duration-150 active:scale-[0.985] text-left"
                  >
                    <Icon name="code" size={14} className="text-[var(--aurora-accent)]" />
                    <span>{tb.diffReviewAndGit}</span>
                  </button>
                )}

                {activeConversationId && turnCount > 0 && onOpenHandoff && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      onOpenHandoff();
                    }}
                    className="px-3 py-2 text-xs flex items-center gap-2.5 text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-[background-color,color,transform] duration-150 active:scale-[0.985] text-left"
                  >
                    <Icon name="arrow_right" size={14} className="text-[var(--aurora-accent)]" />
                    <span>{tb.handoffToAgent}</span>
                  </button>
                )}

                {activeConversationId && (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        onToggleSelectTurns();
                        setMoreMenuOpen(false);
                      }}
                      className={`px-3 py-2 text-xs flex items-center gap-2.5 hover:bg-[var(--aurora-chip)] transition-[background-color,color,transform] duration-150 active:scale-[0.985] text-left ${
                        selecting ? "text-[var(--aurora-accent)] font-semibold" : "text-[var(--aurora-fg1)]"
                      }`}
                    >
                      <Icon name="layers" size={14} />
                      <span>{selecting ? tb.exitSelection : tb.selectMessages}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        onExportMarkdown();
                        setMoreMenuOpen(false);
                      }}
                      className="px-3 py-2 text-xs flex items-center gap-2.5 text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-[background-color,color,transform] duration-150 active:scale-[0.985] text-left"
                    >
                      <Icon name="download" size={14} />
                      <span>{tb.exportMarkdown}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        onShare();
                        setMoreMenuOpen(false);
                      }}
                      className="px-3 py-2 text-xs flex items-center gap-2.5 text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-[background-color,color,transform] duration-150 active:scale-[0.985] text-left"
                    >
                      <Icon name="share" size={14} />
                      <span>{tb.shareConversation}</span>
                    </button>
                  </>
                )}
              </div>
            </>
          )}
        </div>
        {/* 操作组与主题切换分隔线（与 ThemeToggle 同频 >= 860px 显示） */}
        <span className="askbar-show-860-flex h-3.5 w-px bg-[var(--aurora-border)] mx-0.5 shrink-0" aria-hidden="true" />

        {/* 桌面端宽顶栏明暗主题切换（< 860px 自动收拢至更多菜单） */}
        <div className="askbar-show-860-flex shrink-0">
          <ThemeToggle />
        </div>
      </div>
      </div>
    </header>
  );
});
