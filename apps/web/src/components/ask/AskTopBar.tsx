"use client";

import { memo, useEffect, useRef, useState } from "react";
import { api, type AgentQuotasResponse } from "@/lib/api-client";
import { Icon } from "@/components/aurora/Icon";
import { BrandMark } from "@/components/aurora/BrandMark";
import { Btn, ThemeToggle } from "@/components/aurora/primitives";
import { useMediaInspector } from "@/components/viewers/MediaInspectorContext";
import { usePlugins } from "@/lib/plugins-context";
import type { resolveConversationAgent } from "@/lib/ask/conversation-agent";
import { useI18n } from "@/lib/i18n";
import { useTheme } from "@/lib/theme-context";
import { useSidebar } from "@/lib/sidebar-context";
import { useIsDesktopApp, useIsMacDesktop } from "@/hooks/useClientEnv";
import { hasNativeMenu, popupNativeMenu, type NativeMenuItem } from "@/lib/native-menu";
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
  const { t } = useI18n();
  const tb = t.askTopBar;
  const inspector = useMediaInspector();
  const { isPluginReady } = usePlugins();
  const studioReady = isPluginReady("studio");
  const openStudio = () => {
    if (typeof window.__memento_navigate === "function") {
      window.__memento_navigate("/studio");
    } else if (typeof window !== "undefined") {
      window.location.assign(new URL("/studio", window.location.origin).toString());
    }
  };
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

  // The desktop app shows this menu as the system's own menu; a browser and the mobile app get the page's
  const openMoreMenu = async () => {
    if (!hasNativeMenu()) {
      setMoreMenuOpen((v) => !v);
      return;
    }
    const barWidth = topBarInnerRef.current?.clientWidth || window.innerWidth;
    const hideDesktopPrimary = barWidth < 520;
    const hideGit = barWidth < 680;
    const hideSecondary = barWidth < 1160;
    const items: NativeMenuItem[] = [];
    if (hideDesktopPrimary) {
      if (inspector && inspector.mediaList.length > 0) {
        items.push({ id: "workbench", label: inspector.isOpen ? tb.closeWorkbench : tb.openWorkbench });
      }
      if (studioReady) {
        items.push({ id: "studio", label: tb.aiStudioPlugin });
      }
      items.push({ id: "quota", label: tb.aiQuotas });
      items.push({ id: "theme", label: tb.toggleTheme });
      items.push({ type: "separator" });
    }
    if (activeConversationId) {
      if (hideGit && canReviewGit && onOpenGitDiff) {
        items.push({ id: "git_diff", label: tb.diffReviewAndGit });
      }
      if (hideSecondary && turnCount > 0 && onOpenHandoff) {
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
      className={`memento-glass-chrome memento-glass-bar ask-gutter-x border-b border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)]/96 shrink-0 select-none relative z-20 ${isDesktopApp ? "app-region-drag" : ""}`}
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
            <div
              className="w-5 h-5 rounded-md flex items-center justify-center shrink-0"
              style={{
                background: agentColor + "16",
                border: `1px solid ${agentColor}30`,
              }}
              aria-hidden="true"
            >
              <BrandMark id={agent.brandId} size={13} colored />
            </div>
          ) : (
            <div
              className="w-5 h-5 rounded-md flex items-center justify-center shrink-0 bg-[var(--aurora-accent-soft)] border border-[var(--aurora-border)]"
              aria-hidden="true"
            >
              <Icon
                name={agent.id === "shell" ? "terminal" : agent.id === "ai" ? "brain" : "sparkles"}
                size={11.5}
                style={{ color: agentColor }}
              />
            </div>
          )}
          <h1 className="text-[13.5px] sm:text-[14px] font-semibold text-[var(--aurora-fg1)] truncate tracking-tight">
            {title}
          </h1>
        </div>
      </div>

      <div className="flex items-center gap-1 sm:gap-1.5 shrink-0 relative app-region-no-drag">
        {/* 工作台独立视窗快捷开关 (按顶栏实际可用宽度 @container askbar 自适应显隐与文案) */}
        {inspector && inspector.mediaList.length > 0 && (
          <div className="askbar-show-520 shrink-0">
            <Btn
              // Open: a quiet accent tint, not the solid gradient of the send button (it outweighed the whole header)
              variant="glass"
              size="sm"
              icon="sidebar"
              onClick={inspector.toggleInspector}
              aria-label={inspector.isOpen ? tb.closeWorkbench : tb.openWorkbenchPreview}
              className="memento-touch-target"
              style={inspector.isOpen ? { background: "var(--aurora-accent-soft)", color: "var(--aurora-accent)", borderColor: "color-mix(in srgb, var(--aurora-accent) 30%, transparent)" } : undefined}
            >
              <span className="flex items-center gap-1 sm:gap-1.5">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 shrink-0" />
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
                <span className="text-[10.5px] leading-none px-1.5 py-0.5 rounded-full font-mono font-bold tabular-nums" style={{ background: "var(--aurora-chip)" }}>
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
              variant="glass"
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
              variant="glass"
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

        {/* AI 订阅与额度监控入口 (随顶栏容器宽度自适应，杜绝挤压标题或溢出 Windows 标题栏按钮) */}
        <div className="askbar-show-520 shrink-0">
          <Btn
            variant="glass"
            size="sm"
            icon="activity"
            onMouseEnter={() => {
              void api.getAgentQuotas(selectedDevice);
            }}
            onClick={() => onOpenQuota()}
            className="memento-touch-target"
            aria-label={
              modelQuota?.perModel && modelQuota.percent != null
                ? `${tb.currentModelQuota} ${modelQuota.label}: ${Math.round(modelQuota.percent)}%`
                : tb.viewAiQuotas
            }
          >
            <span className="flex items-center gap-1">
              <span
                className={`askbar-show-1380-block w-1.5 h-1.5 rounded-full ${
                  quotasData?.device_online === false ? "bg-amber-400" : "bg-cyan-400"
                }`}
              />
              <span className="askbar-show-1380 text-xs font-medium">{tb.aiQuotaShort}</span>
              {(() => {
                if (quotasData?.device_online === false) {
                  return (
                    <span className="quota-badge-amber text-[10.5px] font-semibold px-1.5 py-0.5 rounded-full">
                      {tb.quotaOffline}
                    </span>
                  );
                }
                if (quotasData?.is_fallback) {
                  return (
                    <span className="quota-badge-neutral text-[10.5px] font-semibold px-1.5 py-0.5 rounded-full">
                      {tb.quotaUnreported}
                    </span>
                  );
                }
                const targetTool = executionMode === "claude"
                  ? quotasData?.tools?.claude_code
                  : executionMode === "codex"
                  ? quotasData?.tools?.codex
                  : executionMode === "workbuddy"
                  ? quotasData?.tools?.workbuddy
                  : quotasData?.tools?.antigravity;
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
                    <span className="quota-badge-neutral text-[10px] font-bold px-1.5 py-0.5 rounded-full">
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

        {/* 历史对话按钮 (全端统一常驻展示于新增会话旁) */}
        <Btn
          variant="glass"
          size="sm"
          icon="clock"
          onClick={onOpenHistory}
          aria-label={tb.viewHistory}
          className="memento-touch-target shrink-0"
        >
          <span className="askbar-show-860">{t.ask.historyTitle}</span>
          {conversationCount > 0 && (
            <span
              style={{
                fontSize: 10.5,
                padding: "1px 5px",
                borderRadius: 999,
                background: "var(--aurora-chip)",
                color: "var(--aurora-fg3)",
                marginLeft: 2,
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {conversationCount}
            </span>
          )}
        </Btn>

        {/* 新建会话按钮 */}
        <Btn
          variant="glass"
          size="sm"
          icon="plus"
          onClick={onNewChat}
          aria-label={t.ask.newChat}
          className="memento-touch-target shrink-0 askbar-icon-1020"
        >
          <span className="askbar-show-1020">{t.ask.newChat}</span>
        </Btn>

        {/* 顶栏可用宽度充裕 (>= 1160px) 时平铺二级操作按钮，中等及窄屏平滑收纳到「更多」菜单 */}
        {activeConversationId && turnCount > 0 && (
          <div className="askbar-show-1160 items-center gap-1 sm:gap-1.5">
            {onOpenHandoff && (
              <Btn
                variant="glass"
                size="sm"
                icon="arrow_right"
                onClick={onOpenHandoff}
                aria-label={tb.handoffToAgent}
                className="memento-touch-target shrink-0 askbar-icon-1380"
              >
                <span className="askbar-show-1380 font-medium">{tb.handoffShort}</span>
              </Btn>
            )}
            <Btn
              variant={selecting ? "primary" : "glass"}
              size="sm"
              icon="layers"
              onClick={() => {
                onToggleSelectTurns();
              }}
              aria-label={tb.selectMessagesAria}
              className="memento-touch-target shrink-0 askbar-icon-1380"
            >
              <span className="askbar-show-1380">{tb.selectShort}</span>
            </Btn>
            <Btn
              variant="glass"
              size="sm"
              icon="download"
              onClick={onExportMarkdown}
              aria-label={tb.exportMarkdown}
              className="memento-touch-target shrink-0 askbar-icon-1380"
            >
              <span className="askbar-show-1380">{tb.exportShort}</span>
            </Btn>
            <Btn
              variant="glass"
              size="sm"
              icon="share"
              onClick={() => onShare()}
              aria-label={tb.shareFullAria}
              className="memento-touch-target shrink-0 askbar-icon-1380"
            >
              <span className="askbar-show-1380">{tb.shareShort}</span>
            </Btn>
          </div>
        )}
        {/* 更多菜单：顶栏宽度不足 1160px 时收纳二级操作（含窄屏下的主入口） */}
        <div ref={moreRef} className="askbar-only-lt-1160 relative shrink-0">
          <Btn
            variant={selecting ? "primary" : "glass"}
            size="sm"
            icon="more"
            onClick={() => void openMoreMenu()}
            aria-label={tb.moreActions}
            className="memento-touch-target shrink-0"
            style={{ width: 32, padding: 0 }}
          />

          {moreMenuOpen && (
            <>
              <div
                className="fixed inset-0 z-40"
                onClick={() => setMoreMenuOpen(false)}
              />
              <div
                className="memento-popover-solid absolute right-0 top-10 z-50 min-w-[200px] py-1.5 rounded-xl border border-[var(--aurora-border-strong)] bg-[var(--aurora-surface-solid)] shadow-2xl flex flex-col gap-0.5 animate-in fade-in zoom-in-95 duration-100"
              >
                {/* 窄顶栏专属：工作台媒体/研报视窗 */}
                {inspector && inspector.mediaList.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      inspector.toggleInspector();
                    }}
                    className="askbar-only-lt-520 px-3 py-2 text-xs items-center justify-between hover:bg-[var(--aurora-chip)] transition-colors text-left text-[var(--aurora-fg1)]"
                  >
                    <span className="flex items-center gap-2">
                      <Icon name="sidebar" size={14} className="text-emerald-400" />
                      <span>{inspector.isOpen ? tb.closeWorkbench : tb.openWorkbench}</span>
                    </span>
                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400 font-mono font-bold">
                      {inspector.mediaList.length}
                    </span>
                  </button>
                )}

                {/* 窄顶栏专属：工作台插件 · AI 演播台 */}
                {studioReady && (
                  <button
                    type="button"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      openStudio();
                    }}
                    className="askbar-only-lt-520 px-3 py-2 text-xs items-center justify-between hover:bg-[var(--aurora-chip)] transition-colors text-left text-[var(--aurora-fg1)]"
                  >
                    <span className="flex items-center gap-2">
                      <Icon name="film" size={14} className="text-[var(--aurora-accent)]" />
                      <span>{tb.aiStudio}</span>
                    </span>
                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)] font-medium">
                      {tb.workbenchShort}
                    </span>
                  </button>
                )}

                {/* 窄顶栏专属：AI 额度查看 */}
                <button
                  type="button"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    onOpenQuota();
                  }}
                  className="askbar-only-lt-520 px-3 py-2 text-xs items-center justify-between hover:bg-[var(--aurora-chip)] transition-colors text-left text-[var(--aurora-fg1)]"
                >
                  <span className="flex items-center gap-2">
                    <Icon name="activity" size={14} className="text-cyan-400" />
                    <span>{tb.aiQuotas}</span>
                  </span>
                  {(() => {
                    const targetTool = executionMode === "claude"
                      ? quotasData?.tools?.claude_code
                      : executionMode === "codex"
                      ? quotasData?.tools?.codex
                      : executionMode === "workbuddy"
                      ? quotasData?.tools?.workbuddy
                      : quotasData?.tools?.antigravity;
                    const percent = modelQuota?.percent ?? targetTool?.remaining_percent;
                    if (percent != null) {
                      return (
                        <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-full quota-badge-teal">
                          {Math.round(percent)}%
                        </span>
                      );
                    }
                    return null;
                  })()}
                </button>

                {/* 窄顶栏专属：主题切换 */}
                <button
                  type="button"
                  onClick={() => {
                    toggleTheme();
                    setMoreMenuOpen(false);
                  }}
                  className="askbar-only-lt-520 px-3 py-2 text-xs items-center justify-between hover:bg-[var(--aurora-chip)] transition-colors text-left text-[var(--aurora-fg1)]"
                >
                  <span className="flex items-center gap-2">
                    <Icon name={theme === "dark" ? "sun" : "moon"} size={14} className="text-amber-400" />
                    <span>{tb.toggleTheme}</span>
                  </span>
                  <span className="text-[10px] text-[var(--aurora-fg3)] capitalize">{theme}</span>
                </button>

                <div className="askbar-sep-lt-520 my-1 border-t border-[var(--aurora-border)]" />

                {canReviewGit && onOpenGitDiff && (
                  <button
                    type="button"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      onOpenGitDiff();
                    }}
                    className="askbar-only-lt-680 px-3 py-2 text-xs items-center gap-2.5 text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors text-left"
                  >
                    <Icon name="code" size={14} className="text-[var(--aurora-accent)]" />
                    <span>{tb.diffReviewAndGit}</span>
                  </button>
                )}

                {activeConversationId && turnCount > 0 && onOpenHandoff && (
                  <button
                    type="button"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      onOpenHandoff();
                    }}
                    className="px-3 py-2 text-xs flex items-center gap-2.5 text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors text-left"
                  >
                    <Icon name="arrow_right" size={14} className="text-[var(--aurora-accent)]" />
                    <span>{tb.handoffToAgent}</span>
                  </button>
                )}

                {activeConversationId && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        onToggleSelectTurns();
                        setMoreMenuOpen(false);
                      }}
                      className={`px-3 py-2 text-xs flex items-center gap-2.5 hover:bg-[var(--aurora-chip)] transition-colors text-left ${
                        selecting ? "text-[var(--aurora-accent)] font-semibold" : "text-[var(--aurora-fg1)]"
                      }`}
                    >
                      <Icon name="layers" size={14} />
                      <span>{selecting ? tb.exitSelection : tb.selectMessages}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        onExportMarkdown();
                        setMoreMenuOpen(false);
                      }}
                      className="px-3 py-2 text-xs flex items-center gap-2.5 text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors text-left"
                    >
                      <Icon name="download" size={14} />
                      <span>{tb.exportMarkdown}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        onShare();
                        setMoreMenuOpen(false);
                      }}
                      className="px-3 py-2 text-xs flex items-center gap-2.5 text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors text-left"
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
        {/* 桌面端明暗主题切换 */}
        <div className="askbar-show-520 shrink-0">
          <ThemeToggle />
        </div>
      </div>
      </div>
    </header>
  );
});
