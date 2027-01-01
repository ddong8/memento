"use client";

import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useIsMacDesktop } from "@/hooks/useClientEnv";
import { useMobileOverlay } from "@/lib/mobile-overlay";
import { useDialogFocusTrap } from "@/lib/dialog-focus-trap";
import { useDrawerSwipeDismiss } from "@/lib/mobile-drawer-gesture";
import {
  resolveConversationAgent,
  safeParseConversationTime,
  sanitizeConversationTitle,
  type ConversationAgentInfo,
} from "@/lib/ask/conversation-agent";
import { hasBlockingAskOverlay } from "@/lib/ask/shortcuts";
import {
  BATCH_RENDER_SIZE,
  buildVirtualHistoryLayout,
  filterAndSortConversations,
  groupConversationsChronologically,
  INITIAL_RENDER_LIMIT,
  resolveCurrentDeviceLabel,
  VIRTUALIZE_THRESHOLD,
} from "./history/grouping";
import { HistoryDrawerHeader } from "./history/HistoryDrawerHeader";
import { HistoryListContent } from "./history/HistoryListContent";
import type { HistoryDrawerProps } from "./history/types";
import { useHistoryLiveRuns } from "./history/useHistoryLiveRuns";

export {
  resolveConversationAgent,
  safeParseConversationTime,
  sanitizeConversationTitle,
  type ConversationAgentInfo,
};

export const HistoryDrawer = memo(function HistoryDrawer({
  open,
  onClose,
  conversations,
  activeConversationId,
  selectedDevice,
  devices,
  projects,
  onSelectConversation,
  onStartNewChat,
  onDeleteConversation,
  onRenameConversation,
  onTogglePinConversation,
  onOpenSingleShare,
  onOpenBatchShare,
  onPrefetchTurns,
  onFilterDeviceChange,
  onRefreshConversations,
  isZh,
  t,
  runningConversationIds,
}: HistoryDrawerProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [filterDevice, setFilterDevice] = useState(false);
  const [batchSelectMode, setBatchSelectMode] = useState(false);
  const [selectedConvIds, setSelectedConvIds] = useState<Set<string>>(new Set());
  const isMacDesktop = useIsMacDesktop();
  const [macNarrowNonFull, setMacNarrowNonFull] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const drawerPanelRef = useRef<HTMLDivElement>(null);
  const drawerBackdropRef = useRef<HTMLDivElement>(null);
  useMobileOverlay(open);
  useDialogFocusTrap(dialogRef, open);
  const swipeHandlers = useDrawerSwipeDismiss({
    direction: "right",
    enabled: open,
    panelRef: drawerPanelRef,
    backdropRef: drawerBackdropRef,
    onDismiss: onClose,
  });

  useEffect(() => {
    if (!isMacDesktop) return;
    const update = () => {
      const full = window.outerWidth >= window.screen.width && window.outerHeight >= window.screen.height;
      setMacNarrowNonFull(!full && window.innerWidth <= 460);
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [isMacDesktop]);

  const liveRunningIds = useHistoryLiveRuns({
    open,
    runningConversationIds,
    onRefreshConversations,
  });

  const handleToggleBatch = useCallback((id: string) => {
    setSelectedConvIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const filteredConversations = useMemo(
    () =>
      filterAndSortConversations({
        conversations,
        searchQuery,
        filterDevice,
        selectedDevice,
        devices,
        liveRunningIds,
      }),
    [conversations, searchQuery, filterDevice, selectedDevice, devices, liveRunningIds],
  );

  const conversationGroups = useMemo(
    () =>
      groupConversationsChronologically({
        filteredConversations,
        searchQuery,
        liveRunningIds,
        isZh,
      }),
    [filteredConversations, searchQuery, liveRunningIds, isZh],
  );

  const [userExpandedLimit, setUserExpandedLimit] = useState<number | null>(null);
  const [prevFilterKey, setPrevFilterKey] = useState("");
  const currentFilterKey = `${open}:${searchQuery}:${filterDevice}`;
  if (currentFilterKey !== prevFilterKey) {
    setPrevFilterKey(currentFilterKey);
    setUserExpandedLimit(null);
  }

  const listContainerRef = useRef<HTMLDivElement | null>(null);
  const [viewportMetrics, setViewportMetrics] = useState<{ scrollTop: number; height: number }>({
    scrollTop: 0,
    height: 600,
  });

  useEffect(() => {
    if (!open) return;
    const el = listContainerRef.current;
    if (!el) return;
    const measure = () => {
      const h = el.clientHeight || 600;
      setViewportMetrics((prev) => (prev.height === h ? prev : { ...prev, height: h }));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [open]);

  const activeIdx = useMemo(
    () => (activeConversationId ? filteredConversations.findIndex((c) => c.id === activeConversationId) : -1),
    [activeConversationId, filteredConversations],
  );
  const baseLimit = activeIdx >= 0 ? Math.max(INITIAL_RENDER_LIMIT, activeIdx + 12) : INITIAL_RENDER_LIMIT;
  const renderLimit = userExpandedLimit !== null ? Math.max(userExpandedLimit, baseLimit) : baseLimit;
  const useVirtualWindow = filteredConversations.length > VIRTUALIZE_THRESHOLD;

  const virtualLayout = useMemo(
    () => (useVirtualWindow ? buildVirtualHistoryLayout(conversationGroups) : null),
    [useVirtualWindow, conversationGroups],
  );

  const handleSelectItem = useCallback(
    (id: string) => {
      onClose();
      onSelectConversation(id);
    },
    [onClose, onSelectConversation],
  );

  const handleListScroll = useCallback(
    (e: React.UIEvent<HTMLDivElement>) => {
      const el = e.currentTarget;
      if (useVirtualWindow) {
        const nextTop = el.scrollTop;
        const nextH = el.clientHeight || 600;
        setViewportMetrics((prev) =>
          Math.abs(prev.scrollTop - nextTop) < 16 && prev.height === nextH
            ? prev
            : { scrollTop: nextTop, height: nextH },
        );
        return;
      }
      if (el.scrollTop + el.clientHeight >= el.scrollHeight - 260) {
        setUserExpandedLimit((prev) => {
          const current = prev !== null ? Math.max(prev, baseLimit) : baseLimit;
          if (current >= filteredConversations.length) return current;
          return Math.min(current + BATCH_RENDER_SIZE, filteredConversations.length);
        });
      }
    },
    [useVirtualWindow, baseLimit, filteredConversations.length],
  );

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!window.location.pathname.startsWith("/ask")) return;
      if (e.defaultPrevented || e.isComposing || hasBlockingAskOverlay()) return;
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const currentDevName = resolveCurrentDeviceLabel(selectedDevice, devices, isZh);

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      data-ask-history-drawer="true"
      aria-label={isZh ? "历史对话" : "Conversation History"}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 60,
        display: "flex",
        justifyContent: "flex-end",
      }}
    >
      <div
        ref={drawerBackdropRef}
        onClick={onClose}
        className="memento-backdrop-scrim memento-fade-in"
        style={{
          position: "absolute",
          inset: 0,
          background: "rgba(0, 0, 0, 0.45)",
        }}
      />

      <div
        ref={drawerPanelRef}
        {...swipeHandlers}
        className="memento-slide-in-right"
        style={{
          position: "relative",
          width: "min(390px, 100vw)",
          height: "100%",
          background: "var(--aurora-surface-solid)",
          borderLeft: "1px solid var(--aurora-border)",
          boxShadow: "-8px 0 32px rgba(0, 0, 0, 0.22)",
          display: "flex",
          flexDirection: "column",
          paddingBottom: "env(safe-area-inset-bottom, 0px)",
          zIndex: 1,
        }}
      >
        <div
          data-window-controls-top
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 10,
            paddingTop: macNarrowNonFull
              ? "max(40px, env(safe-area-inset-top, 0px))"
              : "calc(14px + env(safe-area-inset-top, 0px))",
            paddingRight: 16,
            paddingBottom: 14,
            paddingLeft: 16,
            borderBottom: "1px solid var(--aurora-border)",
          }}
        >
          <HistoryDrawerHeader
            totalCount={conversations.length}
            filteredCount={filteredConversations.length}
            runningCount={liveRunningIds.size}
            filterDevice={filterDevice}
            searchQuery={searchQuery}
            selectedDevice={selectedDevice}
            currentDevName={currentDevName}
            batchSelectMode={batchSelectMode}
            isZh={isZh}
            t={t}
            onToggleBatchMode={() => {
              const next = !batchSelectMode;
              setBatchSelectMode(next);
              if (!next) setSelectedConvIds(new Set());
            }}
            onStartNewChat={onStartNewChat}
            onClose={onClose}
            onSelectFilterDevice={(onlyCurrent) => {
              setFilterDevice(onlyCurrent);
              onFilterDeviceChange?.(onlyCurrent);
            }}
            onSearchQueryChange={setSearchQuery}
          />
        </div>

        <div
          ref={listContainerRef}
          onScroll={handleListScroll}
          style={{
            flex: 1,
            overflowY: "auto",
            padding: "10px 12px",
            // Keep the last conversation reachable above the mobile app's floating tab bar
            paddingBottom: "calc(10px + var(--memento-tabbar-inset, 0px))",
            display: "flex",
            flexDirection: "column",
            gap: 6,
          }}
        >
          <HistoryListContent
            conversationGroups={conversationGroups}
            filteredConversations={filteredConversations}
            virtualLayout={virtualLayout}
            viewportMetrics={viewportMetrics}
            renderLimit={renderLimit}
            activeConversationId={activeConversationId}
            batchSelectMode={batchSelectMode}
            selectedConvIds={selectedConvIds}
            liveRunningIds={liveRunningIds}
            searchQuery={searchQuery}
            devices={devices}
            projects={projects}
            isZh={isZh}
            t={t}
            onSelectItem={handleSelectItem}
            onToggleBatch={handleToggleBatch}
            onPrefetchTurns={onPrefetchTurns}
            onTogglePinConversation={onTogglePinConversation}
            onOpenSingleShare={onOpenSingleShare}
            onRenameConversation={onRenameConversation}
            onDeleteConversation={onDeleteConversation}
            onExpandAll={() => setUserExpandedLimit(filteredConversations.length)}
            onToggleSelectAll={() => {
              if (selectedConvIds.size === filteredConversations.length) {
                setSelectedConvIds(new Set());
              } else {
                setSelectedConvIds(new Set(filteredConversations.map((c) => c.id)));
              }
            }}
            onOpenBatchShare={onOpenBatchShare}
          />
        </div>
      </div>
    </div>
  );
});
