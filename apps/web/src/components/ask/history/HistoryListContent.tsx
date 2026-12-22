"use client";

import React from "react";
import { Btn } from "@/components/aurora/primitives";
import type { AskConversationSummary, DeviceSummary, ProjectSummary } from "@/lib/api-client";
import type { Translations } from "@/lib/i18n/zh-CN";
import { ConversationItem } from "./ConversationItem";
import { VIRTUAL_OVERSCAN } from "./grouping";
import type { ConversationGroup, VirtualHistoryLayout } from "./types";

function GroupHeaderRow({ groupId, title, count }: { groupId: string; title: string; count: number }) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 6,
        padding: "6px 6px 4px 6px",
        fontSize: 11,
        fontWeight: 600,
        color: "var(--aurora-fg4)",
        letterSpacing: "0.02em",
        userSelect: "none",
      }}
    >
      <span
        style={{
          width: 5,
          height: 5,
          borderRadius: "50%",
          background:
            groupId === "running"
              ? "var(--aurora-success)"
              : groupId === "pinned"
              ? "var(--aurora-warn)"
              : "var(--aurora-accent)",
          opacity: 0.85,
          flexShrink: 0,
        }}
      />
      <span>{title}</span>
      <span style={{ fontSize: 10.5, opacity: 0.6, fontVariantNumeric: "tabular-nums" }}>({count})</span>
    </div>
  );
}

export interface HistoryListContentProps {
  conversationGroups: ConversationGroup[];
  filteredConversations: AskConversationSummary[];
  virtualLayout: VirtualHistoryLayout | null;
  viewportMetrics: { scrollTop: number; height: number };
  renderLimit: number;
  activeConversationId: string | null;
  batchSelectMode: boolean;
  selectedConvIds: Set<string>;
  liveRunningIds: Set<string>;
  searchQuery: string;
  devices: DeviceSummary[];
  projects?: ProjectSummary[];
  isZh: boolean;
  t: Translations;
  onSelectItem: (id: string) => void;
  onToggleBatch: (id: string) => void;
  onPrefetchTurns?: (id: string) => void;
  onTogglePinConversation: (e: React.MouseEvent, id: string, pinned?: boolean) => void;
  onOpenSingleShare: (id: string, title?: string) => void;
  onRenameConversation: (id: string, newTitle: string) => void;
  onDeleteConversation: (e: React.MouseEvent, id: string) => void;
  onExpandAll: () => void;
  onToggleSelectAll: () => void;
  onOpenBatchShare: (selectedIds: string[]) => void;
}

export function HistoryListContent({
  conversationGroups,
  filteredConversations,
  virtualLayout,
  viewportMetrics,
  renderLimit,
  activeConversationId,
  batchSelectMode,
  selectedConvIds,
  liveRunningIds,
  searchQuery,
  devices,
  projects,
  isZh,
  t,
  onSelectItem,
  onToggleBatch,
  onPrefetchTurns,
  onTogglePinConversation,
  onOpenSingleShare,
  onRenameConversation,
  onDeleteConversation,
  onExpandAll,
  onToggleSelectAll,
  onOpenBatchShare,
}: HistoryListContentProps) {
  const renderItem = (c: AskConversationSummary) => (
    <ConversationItem
      key={c.id}
      conversation={c}
      isActive={c.id === activeConversationId}
      isBatchMode={batchSelectMode}
      isSelected={selectedConvIds.has(c.id)}
      isRunning={liveRunningIds.has(c.id)}
      searchQuery={searchQuery}
      devices={devices}
      projects={projects}
      onSelect={onSelectItem}
      onToggleBatch={onToggleBatch}
      onPrefetch={onPrefetchTurns}
      onTogglePin={onTogglePinConversation}
      onShare={onOpenSingleShare}
      onRename={onRenameConversation}
      onDelete={onDeleteConversation}
      isZh={isZh}
      t={t}
    />
  );

  return (
    <>
      {conversationGroups.length === 0 ? (
        <div
          style={{
            textAlign: "center",
            padding: "48px 20px",
            color: "var(--aurora-fg4)",
            fontSize: 13,
          }}
        >
          {searchQuery ? (isZh ? "未找到匹配的会话" : "No matching sessions found") : t.ask.noHistory}
        </div>
      ) : virtualLayout ? (
        (() => {
          const { rows, totalHeight } = virtualLayout;
          const viewTop = viewportMetrics.scrollTop;
          const viewBottom = viewTop + Math.max(viewportMetrics.height, 360);
          let lo = 0;
          let hi = rows.length - 1;
          while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (rows[mid]!.top + rows[mid]!.height < viewTop) lo = mid + 1;
            else hi = mid;
          }
          const startIdx = Math.max(0, lo - VIRTUAL_OVERSCAN);
          let endIdx = startIdx;
          while (endIdx < rows.length && rows[endIdx]!.top <= viewBottom) endIdx++;
          endIdx = Math.min(rows.length, endIdx + VIRTUAL_OVERSCAN);
          const topSpacer = startIdx > 0 ? rows[startIdx]!.top : 0;
          const lastVisible = endIdx > 0 ? rows[endIdx - 1]! : null;
          const bottomSpacer = lastVisible ? Math.max(0, totalHeight - (lastVisible.top + lastVisible.height)) : 0;
          const visibleRows = rows.slice(startIdx, endIdx);
          return (
            <div data-virtualized-history="true" style={{ display: "flex", flexDirection: "column", gap: 3 }}>
              {topSpacer > 0 && <div aria-hidden="true" style={{ height: topSpacer, flexShrink: 0 }} />}
              {visibleRows.map((row) =>
                row.kind === "header" ? (
                  <GroupHeaderRow key={row.key} groupId={row.groupId} title={row.title} count={row.count} />
                ) : (
                  renderItem(row.conversation)
                ),
              )}
              {bottomSpacer > 0 && <div aria-hidden="true" style={{ height: bottomSpacer, flexShrink: 0 }} />}
            </div>
          );
        })()
      ) : (
        (() => {
          let runningRenderCount = 0;
          return (
            <>
              {conversationGroups.map((group) => {
                const remainingQuota = renderLimit - runningRenderCount;
                if (remainingQuota <= 0) return null;
                const itemsToRender = group.items.slice(0, remainingQuota);
                runningRenderCount += itemsToRender.length;
                return (
                  <div
                    key={group.id}
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 3,
                      marginBottom: 8,
                    }}
                  >
                    <GroupHeaderRow groupId={group.id} title={group.title} count={group.items.length} />
                    {itemsToRender.map(renderItem)}
                  </div>
                );
              })}
              {filteredConversations.length > renderLimit && (
                <div style={{ textAlign: "center", padding: "10px 0 6px" }}>
                  <button
                    type="button"
                    onClick={onExpandAll}
                    style={{
                      padding: "6px 14px",
                      borderRadius: 8,
                      border: "1px dashed var(--aurora-border)",
                      background: "var(--aurora-surface)",
                      color: "var(--aurora-fg3)",
                      fontSize: 12,
                      cursor: "pointer",
                      transition: "background-color 0.15s ease, border-color 0.15s ease",
                    }}
                  >
                    {isZh
                      ? `展开剩余 ${filteredConversations.length - renderLimit} 条会话 (已加载 ${renderLimit}/${filteredConversations.length})`
                      : `Load remaining ${filteredConversations.length - renderLimit} (loaded ${renderLimit}/${filteredConversations.length})`}
                  </button>
                </div>
              )}
            </>
          );
        })()
      )}

      {batchSelectMode && (
        <div
          style={{
            position: "sticky",
            bottom: 0,
            margin: "12px -16px -16px -16px",
            padding: "12px 16px",
            background: "var(--aurora-surface-solid)",
            borderTop: "1px solid var(--aurora-border)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            zIndex: 10,
            backdropFilter: "blur(12px)",
          }}
        >
          <div style={{ fontSize: 12, color: "var(--aurora-fg2)", fontWeight: 500 }}>
            {isZh ? "已选择 " : "Selected "}
            <span style={{ color: "var(--aurora-accent)", fontWeight: 700 }}>{selectedConvIds.size}</span>
            {isZh ? " 个对话" : " sessions"}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button
              type="button"
              onClick={onToggleSelectAll}
              style={{
                padding: "5px 10px",
                borderRadius: 8,
                fontSize: 11.5,
                background: "var(--aurora-chip)",
                border: "1px solid var(--aurora-border)",
                color: "var(--aurora-fg2)",
                cursor: "pointer",
              }}
            >
              {selectedConvIds.size === filteredConversations.length
                ? isZh
                  ? "取消全选"
                  : "Deselect"
                : isZh
                ? "全选"
                : "Select all"}
            </button>
            <Btn
              variant="primary"
              size="sm"
              icon="share"
              disabled={selectedConvIds.size === 0}
              onClick={() => onOpenBatchShare(Array.from(selectedConvIds))}
            >
              {isZh ? "生成多对话分享链接 ↗" : "Batch Share ↗"}
            </Btn>
          </div>
        </div>
      )}
    </>
  );
}
