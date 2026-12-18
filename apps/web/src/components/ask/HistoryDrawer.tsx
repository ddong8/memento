"use client";

import type { Translations } from "@/lib/i18n/zh-CN";
import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@/components/aurora/Icon";
import { BrandMark } from "@/components/aurora/BrandMark";
import { Btn } from "@/components/aurora/primitives";
import { api, type AskConversationSummary, type DeviceSummary, type ProjectSummary } from "@/lib/api-client";
import { triggerHapticFeedback } from "@/lib/native-notify";
import { isLiveConnected, onLiveEvent } from "@/lib/live-events";
import { cancelPrefetchConversationTurns, resolveSafeProjectName } from "@/lib/ask/cache";
import { hasBlockingAskOverlay } from "@/lib/ask/shortcuts";
import { useIsMacDesktop } from "@/hooks/useClientEnv";
import {
  resolveConversationAgent,
  safeParseConversationTime,
  sanitizeConversationTitle,
  type ConversationAgentInfo,
} from "@/lib/ask/conversation-agent";

export {
  resolveConversationAgent,
  safeParseConversationTime,
  sanitizeConversationTitle,
  type ConversationAgentInfo,
};

interface HistoryDrawerProps {
  open: boolean;
  onClose: () => void;
  conversations: AskConversationSummary[];
  activeConversationId: string | null;
  selectedDevice: string;
  devices: DeviceSummary[];
  projects?: ProjectSummary[];
  onSelectConversation: (id: string) => void;
  onStartNewChat: () => void;
  onDeleteConversation: (e: React.MouseEvent, id: string) => void;
  onRenameConversation: (id: string, newTitle: string) => void;
  onTogglePinConversation: (e: React.MouseEvent, id: string, pinned?: boolean) => void;
  onOpenSingleShare: (id: string, title?: string) => void;
  onOpenBatchShare: (selectedIds: string[]) => void;
  onPrefetchTurns?: (id: string) => void;
  onFilterDeviceChange?: (filterCurrent: boolean) => void;
  onRefreshConversations?: () => void;
  isZh: boolean;
  t: Translations;
  runningConversationIds?: Set<string>;
}

function HighlightMatch({ text, query }: { text: string; query?: string }) {
  if (!query || !query.trim()) return <span>{text}</span>;
  const q = query.trim();
  const lowerText = text.toLowerCase();
  const lowerQ = q.toLowerCase();
  const index = lowerText.indexOf(lowerQ);
  if (index === -1) return <span>{text}</span>;
  const before = text.slice(0, index);
  const match = text.slice(index, index + q.length);
  const after = text.slice(index + q.length);
  return (
    <span>
      {before}
      <mark
        style={{
          background: "rgba(245, 158, 11, 0.35)",
          color: "var(--aurora-fg1)",
          padding: "1px 2px",
          borderRadius: 3,
        }}
      >
        {match}
      </mark>
      <HighlightMatch text={after} query={query} />
    </span>
  );
}

const ConversationItem = memo(function ConversationItem({
  conversation: c,
  isActive,
  isBatchMode,
  isSelected,
  isRunning,
  searchQuery,
  devices,
  projects,
  onSelect,
  onToggleBatch,
  onPrefetch,
  onTogglePin,
  onShare,
  onRename,
  onDelete,
  isZh,
  t,
}: {
  conversation: AskConversationSummary;
  isActive: boolean;
  isBatchMode: boolean;
  isSelected: boolean;
  isRunning?: boolean;
  searchQuery?: string;
  devices?: DeviceSummary[];
  projects?: ProjectSummary[];
  onSelect: (id: string) => void;
  onToggleBatch: (id: string) => void;
  onPrefetch?: (id: string) => void;
  onTogglePin: (e: React.MouseEvent, id: string, pinned?: boolean) => void;
  onShare: (id: string, title?: string) => void;
  onRename: (id: string, newTitle: string) => void;
  onDelete: (e: React.MouseEvent, id: string) => void;
  isZh: boolean;
  t: Translations;
}) {
  const [editing, setEditing] = useState(false);
  const [editTitle, setEditTitle] = useState(sanitizeConversationTitle(c.title, ""));
  const agent = useMemo(() => resolveConversationAgent(c), [c]);

  const safeProjectTitle = useMemo(() => {
    if (c.project_title && c.project_title.trim() && !/^[0-9a-fA-F-]{36}$/.test(c.project_title.trim())) {
      return c.project_title.trim();
    }
    const effectiveCwd = c.cwd || c.config?.cwd;
    const resolved = resolveSafeProjectName({
      projectId: c.project_id || c.config?.project_id,
      projectTitle: c.project_title || undefined,
      projects,
      cwd: effectiveCwd,
      isZh,
    });
    if (resolved === (isZh ? "项目代码库" : "Project")) {
      return "";
    }
    return resolved;
  }, [c.project_title, c.project_id, c.config, c.cwd, projects, isZh]);

  const devMeta = useMemo(() => {
    const isRawUuid = (str?: string) => Boolean(str && /^[0-9a-fA-F-]{36}$/.test(str));
    const rawDev = c.device_id?.trim();
    const rawName = c.device_name?.trim();
    const effectiveCwd = (c.cwd || c.config?.cwd || "").trim();

    // 1. 如果属于自动调度 / 全局执事 / 无物理绑定
    if (!rawDev || rawDev === "auto" || rawDev === "ask_only" || rawDev === "all") {
      if (effectiveCwd) {
        const isWinPath = /^[a-zA-Z]:/i.test(effectiveCwd) || effectiveCwd.includes("\\");
        if (isWinPath) {
          const winDev = devices?.find((d) => /desktop|windows/i.test(d.name));
          if (winDev?.name) {
            return {
              type: "device" as const,
              name: winDev.name.replace(/\.local$/i, "").replace(/ \(\w+\)$/, "").trim(),
            };
          }
        } else {
          const unixDev = devices?.find((d) => /mac|darwin|linux/i.test(d.name));
          if (unixDev?.name) {
            return {
              type: "device" as const,
              name: unixDev.name.replace(/\.local$/i, "").replace(/ \(\w+\)$/, "").trim(),
            };
          }
        }
      }
      return { type: "global" as const, name: isZh ? "全局执事" : "Global Agent" };
    }

    // 2. 如果后端已经给出清洗好的设备名称（非 UUID 且非 auto 且非 memento-）
    if (rawName && !isRawUuid(rawName) && rawName !== "auto" && rawName !== "ask_only" && !rawName.startsWith("memento-")) {
      return {
        type: "device" as const,
        name: rawName.replace(/\.local$/i, "").replace(/ \(\w+\)$/, "").trim(),
      };
    }

    // 3. 匹配在线设备列表
    const found = devices?.find(
      (d) => d.device_id === rawDev || d.id === rawDev || d.name === rawDev
    );
    if (found?.name) {
      return {
        type: "device" as const,
        name: found.name.replace(/\.local$/i, "").replace(/ \(\w+\)$/, "").trim(),
      };
    }

    // 4. 路径指纹推导物理设备
    if (effectiveCwd) {
      const isWinPath = /^[a-zA-Z]:/i.test(effectiveCwd) || effectiveCwd.includes("\\");
      if (isWinPath) {
        const winDev = devices?.find((d) => /desktop|windows/i.test(d.name));
        if (winDev?.name) {
          return {
            type: "device" as const,
            name: winDev.name.replace(/\.local$/i, "").replace(/ \(\w+\)$/, "").trim(),
          };
        }
      } else {
        const unixDev = devices?.find((d) => /mac|darwin|linux/i.test(d.name));
        if (unixDev?.name) {
          return {
            type: "device" as const,
            name: unixDev.name.replace(/\.local$/i, "").replace(/ \(\w+\)$/, "").trim(),
          };
        }
      }
    }

    // 5. 非 UUID 别名兜底
    if (rawDev && !isRawUuid(rawDev) && !rawDev.startsWith("memento-")) {
      return {
        type: "device" as const,
        name: rawDev.replace(/\.local$/i, "").replace(/ \(\w+\)$/, "").trim(),
      };
    }

    return { type: "global" as const, name: isZh ? "全局执事" : "Global Agent" };
  }, [c.device_name, c.device_id, c.cwd, c.config, devices, isZh]);

  const dateStr = useMemo(() => {
    const rawTime = c.updated_at || c.created_at;
    if (!rawTime) return "";
    const ms = safeParseConversationTime(rawTime);
    if (!ms) return "";
    try {
      return new Date(ms).toLocaleString(undefined, {
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch {
      return "";
    }
  }, [c.updated_at, c.created_at]);

  const handleSaveRename = () => {
    if (editTitle.trim()) {
      onRename(c.id, editTitle.trim());
    }
    setEditing(false);
  };

  return (
    <div
      data-history-item={c.id}
      onFocus={() => onPrefetch?.(c.id)}
      onClick={() => {
        triggerHapticFeedback(12);
        if (isBatchMode) {
          onToggleBatch(c.id);
        } else {
          onSelect(c.id);
        }
      }}
      style={{
        padding: "10px 12px",
        borderRadius: 10,
        background: isSelected
          ? "var(--aurora-accent-soft)"
          : isActive
          ? "var(--aurora-accent-soft)"
          : isRunning
          ? "rgba(109, 40, 217, 0.05)"
          : "rgba(255, 255, 255, 0.02)",
        border: "1px solid",
        borderColor: isSelected
          ? "var(--aurora-accent)"
          : isActive
          ? "var(--aurora-accent)"
          : isRunning
          ? "rgba(109, 40, 217, 0.35)"
          : "var(--aurora-border)",
        boxShadow: isActive ? "0 0 0 1px var(--aurora-accent)" : "none",
        cursor: "pointer",
        transition: "background-color 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease",
        display: "flex",
        flexDirection: editing ? "row" : "column",
        gap: editing ? 6 : 4,
        marginBottom: 2,
      }}
      onMouseEnter={(e) => {
        onPrefetch?.(c.id);
        if (!isActive && !isSelected) {
          e.currentTarget.style.background = isRunning
            ? "rgba(109, 40, 217, 0.08)"
            : "var(--aurora-chip)";
          e.currentTarget.style.borderColor = isRunning
            ? "var(--aurora-accent)"
            : "var(--aurora-border)";
        }
      }}
      onMouseLeave={(e) => {
        cancelPrefetchConversationTurns(c.id);
        if (!isActive && !isSelected) {
          e.currentTarget.style.background = isRunning
            ? "rgba(109, 40, 217, 0.05)"
            : "rgba(255, 255, 255, 0.02)";
          e.currentTarget.style.borderColor = isRunning
            ? "rgba(109, 40, 217, 0.35)"
            : "var(--aurora-border)";
        }
      }}
    >
      {editing ? (
        <div
          style={{ flex: 1, display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}
          onClick={(e) => e.stopPropagation()}
        >
          <input
            type="text"
            autoFocus
            value={editTitle}
            onChange={(e) => setEditTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                handleSaveRename();
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setEditing(false);
              }
            }}
            style={{
              flex: 1,
              padding: "4px 8px",
              borderRadius: 6,
              fontSize: 12.5,
              border: "1px solid var(--aurora-accent)",
              background: "var(--aurora-surface-solid)",
              color: "var(--aurora-fg1)",
              outline: "none",
              minWidth: 0,
            }}
          />
          <button
            type="button"
            onClick={handleSaveRename}
            aria-label={isZh ? "保存" : "Save"}
            style={{
              background: "transparent",
              border: "none",
              color: "var(--aurora-accent)",
              cursor: "pointer",
              padding: 4,
              minWidth: 28,
              minHeight: 28,
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name="check" size={14} />
          </button>
          <button
            type="button"
            onClick={() => setEditing(false)}
            aria-label={isZh ? "取消" : "Cancel"}
            style={{
              background: "transparent",
              border: "none",
              color: "var(--aurora-fg4)",
              cursor: "pointer",
              padding: 4,
              minWidth: 28,
              minHeight: 28,
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      ) : (
        <>
          {/* Row 1: Title and time */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              minWidth: 0,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6.5,
                minWidth: 0,
                flex: 1,
              }}
            >
              {isBatchMode && (
                <input
                  type="checkbox"
                  checked={isSelected}
                  onChange={() => onToggleBatch(c.id)}
                  style={{
                    width: 15,
                    height: 15,
                    accentColor: "var(--aurora-accent)",
                    cursor: "pointer",
                    flexShrink: 0,
                  }}
                />
              )}
              {isRunning && (
                <span
                  aria-label={isZh ? "任务正在运行中" : "Task is running"}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                    width: 14,
                    height: 14,
                    color: "var(--aurora-accent)",
                  }}
                >
                  <span
                    className="animate-spin"
                    style={{
                      width: 11,
                      height: 11,
                      borderRadius: "50%",
                      border: "2px solid rgba(109, 40, 217, 0.2)",
                      borderTopColor: "var(--aurora-accent)",
                      display: "inline-block",
                      boxSizing: "border-box",
                    }}
                  />
                </span>
              )}
              {/* Agent 智能体图标徽标 */}
              <span
                aria-hidden="true"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: 18,
                  height: 18,
                  borderRadius: 5,
                  background:
                    agent.id === "claude_code"
                      ? "rgba(217, 119, 87, 0.12)"
                      : agent.id === "antigravity"
                      ? "rgba(49, 134, 255, 0.12)"
                      : agent.id === "codex"
                      ? "rgba(16, 163, 127, 0.12)"
                      : agent.id === "workbuddy"
                      ? "rgba(14, 199, 168, 0.12)"
                      : "var(--aurora-chip)",
                  border:
                    agent.id === "claude_code"
                      ? "1px solid rgba(217, 119, 87, 0.25)"
                      : agent.id === "antigravity"
                      ? "1px solid rgba(49, 134, 255, 0.25)"
                      : agent.id === "codex"
                      ? "1px solid rgba(16, 163, 127, 0.25)"
                      : agent.id === "workbuddy"
                      ? "1px solid rgba(14, 199, 168, 0.25)"
                      : "1px solid var(--aurora-border)",
                  flexShrink: 0,
                }}
              >
                {agent.brandId ? (
                  <BrandMark id={agent.brandId} size={12} colored />
                ) : (
                  <Icon
                    name={agent.id === "ai" ? "brain" : "terminal"}
                    size={11}
                    style={{ color: agent.id === "ai" ? "var(--aurora-accent)" : "var(--aurora-fg3)" }}
                  />
                )}
              </span>

              {c.config?.pinned && (
                <span
                  aria-label={isZh ? "已置顶会话" : "Pinned"}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    color: "#f59e0b",
                    flexShrink: 0,
                  }}
                >
                  <Icon name="pin" size={12} />
                </span>
              )}

              <span
                style={{
                  fontSize: 13.5,
                  fontWeight: isActive ? 600 : 500,
                  color: isActive ? "var(--aurora-accent)" : "var(--aurora-fg1)",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  lineHeight: 1.35,
                }}
              >
                <HighlightMatch text={sanitizeConversationTitle(c.title, t.ask.title)} query={searchQuery} />
              </span>
            </div>

            {/* Date / Time */}
            <div
              style={{
                fontSize: 11,
                color: isRunning ? "var(--aurora-accent)" : "var(--aurora-fg4)",
                fontWeight: isRunning ? 600 : 400,
                flexShrink: 0,
                whiteSpace: "nowrap",
              }}
            >
              {isRunning ? (
                <span style={{ display: "inline-flex", alignItems: "center", gap: 3.5 }}>
                  <span
                    className="animate-spin"
                    style={{
                      width: 7,
                      height: 7,
                      borderRadius: "50%",
                      border: "1.5px solid rgba(109, 40, 217, 0.2)",
                      borderTopColor: "var(--aurora-accent)",
                      display: "inline-block",
                    }}
                  />
                  <span>{isZh ? "执行中" : "Running"}</span>
                </span>
              ) : (
                <span>{dateStr}</span>
              )}
            </div>
          </div>

          {/* Row 2: Tags & Quick Actions */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              minWidth: 0,
              marginTop: 2,
            }}
          >
            {/* Left: Project / Device / Turns */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 5,
                minWidth: 0,
                flex: 1,
                overflow: "hidden",
                whiteSpace: "nowrap",
              }}
            >
              {safeProjectTitle ? (
                <span
                  data-chip="project"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 3,
                    padding: "1px 5px",
                    borderRadius: 4,
                    background: "rgba(109, 40, 217, 0.08)",
                    border: "1px solid rgba(109, 40, 217, 0.2)",
                    color: "var(--aurora-accent)",
                    fontSize: 10,
                    fontWeight: 500,
                    maxWidth: 100,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    flexShrink: 0,
                  }}
                >
                  <Icon name="code" size={9.5} style={{ flexShrink: 0 }} />
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{safeProjectTitle}</span>
                </span>
              ) : null}

              {devMeta.type === "device" ? (
                <span
                  data-chip="device"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 3,
                    padding: "1px 5px",
                    borderRadius: 4,
                    background: "var(--aurora-chip)",
                    border: "1px solid var(--aurora-border)",
                    fontSize: 10,
                    fontFamily: "var(--font-mono)",
                    color: "var(--aurora-fg3)",
                    maxWidth: 110,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    flexShrink: 0,
                  }}
                >
                  <Icon name="devices" size={9.5} style={{ flexShrink: 0 }} />
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{devMeta.name}</span>
                </span>
              ) : !safeProjectTitle ? (
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 3,
                    padding: "1px 5px",
                    borderRadius: 4,
                    background: "var(--aurora-chip)",
                    border: "1px solid var(--aurora-border)",
                    fontSize: 10,
                    color: "var(--aurora-fg4)",
                    maxWidth: 100,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    flexShrink: 0,
                  }}
                >
                  <Icon name="sparkles" size={9.5} style={{ flexShrink: 0 }} />
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{devMeta.name}</span>
                </span>
              ) : null}

              {(safeProjectTitle || devMeta.name) && (
                <span style={{ color: "var(--aurora-fg4)", fontSize: 10, flexShrink: 0 }}>·</span>
              )}

              <span
                style={{
                  fontSize: 11,
                  color: "var(--aurora-fg4)",
                  whiteSpace: "nowrap",
                  flexShrink: 0,
                }}
              >
                {t.ask.turnsCount.replace("{n}", String(c.message_count))}
              </span>
            </div>

            {/* Right: Action Buttons */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 1,
                flexShrink: 0,
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                onClick={(e) => {
                  triggerHapticFeedback([10, 30, 15]);
                  onTogglePin(e, c.id, c.config?.pinned);
                }}
                aria-label={c.config?.pinned ? (isZh ? "取消置顶" : "Unpin") : (isZh ? "置顶会话" : "Pin to top")}
                style={{
                  background: "transparent",
                  border: "none",
                  color: c.config?.pinned ? "#f59e0b" : "var(--aurora-fg4)",
                  cursor: "pointer",
                  padding: 4,
                  minWidth: 28,
                  minHeight: 28,
                  borderRadius: 6,
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  opacity: c.config?.pinned ? 1 : 0.65,
                  transition: "color 0.15s ease, opacity 0.15s ease, background-color 0.15s ease",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.color = "#f59e0b";
                  e.currentTarget.style.opacity = "1";
                  e.currentTarget.style.background = "var(--aurora-chip)";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.color = c.config?.pinned ? "#f59e0b" : "var(--aurora-fg4)";
                  e.currentTarget.style.opacity = c.config?.pinned ? "1" : "0.65";
                  e.currentTarget.style.background = "transparent";
                }}
              >
                <Icon name="pin" size={12.5} />
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onShare(c.id, c.title);
                }}
                aria-label={isZh ? "分享此会话" : "Share conversation"}
                style={{
                  background: "transparent",
                  border: "none",
                  color: "var(--aurora-fg4)",
                  cursor: "pointer",
                  padding: 4,
                  minWidth: 28,
                  minHeight: 28,
                  borderRadius: 6,
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  opacity: 0.65,
                  transition: "color 0.15s ease, opacity 0.15s ease, background-color 0.15s ease",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.color = "var(--aurora-accent)";
                  e.currentTarget.style.opacity = "1";
                  e.currentTarget.style.background = "var(--aurora-chip)";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.color = "var(--aurora-fg4)";
                  e.currentTarget.style.opacity = "0.65";
                  e.currentTarget.style.background = "transparent";
                }}
              >
                <Icon name="share" size={12.5} />
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setEditing(true);
                  setEditTitle(sanitizeConversationTitle(c.title, ""));
                }}
                aria-label={isZh ? "重命名会话" : "Rename"}
                style={{
                  background: "transparent",
                  border: "none",
                  color: "var(--aurora-fg4)",
                  cursor: "pointer",
                  padding: 4,
                  minWidth: 28,
                  minHeight: 28,
                  borderRadius: 6,
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  opacity: 0.65,
                  transition: "color 0.15s ease, opacity 0.15s ease, background-color 0.15s ease",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.color = "var(--aurora-accent)";
                  e.currentTarget.style.opacity = "1";
                  e.currentTarget.style.background = "var(--aurora-chip)";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.color = "var(--aurora-fg4)";
                  e.currentTarget.style.opacity = "0.65";
                  e.currentTarget.style.background = "transparent";
                }}
              >
                <Icon name="edit" size={12.5} />
              </button>
              <button
                type="button"
                onClick={(e) => onDelete(e, c.id)}
                aria-label={t.ask.deleteConfirm}
                style={{
                  background: "transparent",
                  border: "none",
                  color: "var(--aurora-fg4)",
                  cursor: "pointer",
                  padding: 4,
                  minWidth: 28,
                  minHeight: 28,
                  borderRadius: 6,
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  opacity: 0.65,
                  transition: "color 0.15s ease, opacity 0.15s ease, background-color 0.15s ease",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.color = "#ef4444";
                  e.currentTarget.style.opacity = "1";
                  e.currentTarget.style.background = "rgba(239, 68, 68, 0.1)";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.color = "var(--aurora-fg4)";
                  e.currentTarget.style.opacity = "0.65";
                  e.currentTarget.style.background = "transparent";
                }}
              >
                <Icon name="trash" size={13} />
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
});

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
  useEffect(() => {
    if (!isMacDesktop) return;
    const update = () => {
      const full = window.outerWidth >= window.screen.width && window.outerHeight >= window.screen.height;
      // Drawer is min(390px, 100vw) anchored right: when viewport <= 460px its left edge overlaps macOS traffic lights
      setMacNarrowNonFull(!full && window.innerWidth <= 460);
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [isMacDesktop]);

  // 抽屉打开时，立即主动刷新会话列表，杜绝跨端或后台新会话未及时同步
  useEffect(() => {
    if (!open) return;
    onRefreshConversations?.();
  }, [open, onRefreshConversations]);

  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const triggerDebouncedRefresh = useCallback(() => {
    if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = setTimeout(() => {
      onRefreshConversations?.();
    }, 400);
  }, [onRefreshConversations]);

  // 跟踪本地轮询与事件推达的活跃会话 ID 集合
  const [polledRunningIds, setPolledRunningIds] = useState<Set<string>>(new Set());

  // 始终同步外部传入的 ref 供轮询闭包使用
  const runningIdsRef = useRef(runningConversationIds);
  useEffect(() => {
    runningIdsRef.current = runningConversationIds;
  }, [runningConversationIds]);

  // 派生合并活跃任务集合，彻底消除 React 19 set-state-in-effect 级联重渲染警告
  const liveRunningIds = useMemo(() => {
    const combined = new Set(polledRunningIds);
    if (runningConversationIds) {
      for (const id of runningConversationIds) {
        combined.add(id);
      }
    }
    return combined;
  }, [polledRunningIds, runningConversationIds]);

  // 当抽屉打开时，立即向后端拉取最新的活跃任务列表，并在打开期间保持轻量轮询
  useEffect(() => {
    if (!open) return;

    let mounted = true;
    const fetchActiveRuns = async () => {
      try {
        const runs = await api.listAskRuns(0);
        if (!mounted || !Array.isArray(runs)) return;
        const activeIds = new Set<string>();
        runs.forEach((r) => {
          if (!r.done && !r.cancelled && !r.failed) {
            activeIds.add(r.conversation_id);
          }
        });
        setPolledRunningIds(activeIds);
      } catch {
        // 静默兜底
      }
    };

    void fetchActiveRuns();
    // Runs starting and ending are pushed (ask_run) with what the list needs, poll slowly as a fallback
    const offLive = onLiveEvent("ask_run", (e) => {
      const run = e.data as { conversation_id?: string; done?: boolean };
      const convId = run.conversation_id;
      if (!convId) return void fetchActiveRuns();
      setPolledRunningIds((prev) => {
        if (prev.has(convId) === !run.done) return prev;
        const next = new Set(prev);
        if (run.done) next.delete(convId);
        else next.add(convId);
        return next;
      });
      // 任务启动或完成时，自动触发会话列表刷新，跨端任务零延迟展示
      triggerDebouncedRefresh();
    });
    // Not while another menu is open (the ask page goes on, hidden)
    const shown = () => window.location.pathname.startsWith("/ask");
    const interval = setInterval(() => {
      if (!isLiveConnected() && shown()) void fetchActiveRuns();
    }, 2500);
    // A safety net only: starts and ends are pushed, so with the push connection up once every 2 minutes
    let lastSlow = 0;
    const slowInterval = setInterval(() => {
      if (!shown()) return;
      if (isLiveConnected() && Date.now() - lastSlow < 120_000) return;
      lastSlow = Date.now();
      void fetchActiveRuns();
    }, 30_000);

    // 监听实时任务启动、完成和全局广播事件，达成 0ms 零延迟更新
    const handleStart = (e: Event) => {
      const convId = (e as CustomEvent<{ id?: string; conversation_id?: string; conversation_ids?: unknown } | undefined>).detail?.conversation_id;
      if (convId) {
        setPolledRunningIds((prev) => new Set([...prev, convId]));
        triggerDebouncedRefresh();
      }
    };
    const handleDone = (e: Event) => {
      const convId = (e as CustomEvent<{ id?: string; conversation_id?: string; conversation_ids?: unknown } | undefined>).detail?.conversation_id;
      if (convId) {
        setPolledRunningIds((prev) => {
          const next = new Set(prev);
          next.delete(convId);
          return next;
        });
        triggerDebouncedRefresh();
      }
    };
    const handleUpdate = (e: Event) => {
      const ids = (e as CustomEvent<{ id?: string; conversation_id?: string; conversation_ids?: unknown } | undefined>).detail?.conversation_ids;
      if (Array.isArray(ids)) {
        const set = new Set<string>(ids);
        setPolledRunningIds(set);
      }
    };
    const handleResumeSync = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (shown()) void fetchActiveRuns();
    };

    window.addEventListener("memento_ask_start", handleStart);
    window.addEventListener("memento_ask_done", handleDone);
    window.addEventListener("memento_active_runs_update", handleUpdate);
    window.addEventListener("memento_wake_stream", handleResumeSync);
    window.addEventListener("memento_app_active", handleResumeSync);
    document.addEventListener("visibilitychange", handleResumeSync);

    return () => {
      mounted = false;
      clearInterval(interval);
      clearInterval(slowInterval);
      offLive();
      window.removeEventListener("memento_ask_start", handleStart);
      window.removeEventListener("memento_ask_done", handleDone);
      window.removeEventListener("memento_active_runs_update", handleUpdate);
      window.removeEventListener("memento_wake_stream", handleResumeSync);
      window.removeEventListener("memento_app_active", handleResumeSync);
      document.removeEventListener("visibilitychange", handleResumeSync);
    };
  // Subscribed while the drawer is open; triggerDebouncedRefresh only schedules onRefreshConversations, which the
  // parent keeps stable
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const handleToggleBatch = useCallback((id: string) => {
    setSelectedConvIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const filteredConversations = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    let list = conversations;

    if (filterDevice && selectedDevice && selectedDevice !== "auto" && selectedDevice !== "ask_only") {
      const targetDev = devices?.find(
        (d) => d.device_id === selectedDevice || d.id === selectedDevice || d.name === selectedDevice
      );
      const targetName = (targetDev?.name || selectedDevice).toLowerCase();
      const targetCleanName = targetName.replace(/\.local$/i, "").replace(/ \(\w+\)$/, "").trim();
      const isWinTarget = targetName.includes("desktop") || targetName.includes("windows");

      list = list.filter((c) => {
        const rawDev = c.device_id || "";
        const rawName = (c.device_name || "").toLowerCase();
        const rawCleanName = rawName.replace(/\.local$/i, "").replace(/ \(\w+\)$/, "").trim();
        const effCwd = (c.cwd || c.config?.cwd || "").toLowerCase();

        if (rawDev === selectedDevice || rawName === targetName) return true;
        if (targetCleanName && rawCleanName && rawCleanName === targetCleanName) return true;
        if (targetDev && (rawDev === targetDev.device_id || rawDev === targetDev.id || rawDev === targetDev.name)) return true;

        // 若历史会话缺失 device_id，根据工作路径区分 Windows 与 Unix 设备
        if (!rawDev && effCwd) {
          const isWinPath = /^[a-zA-Z]:/.test(effCwd) || effCwd.includes("\\");
          if (isWinTarget && isWinPath) return true;
          if (!isWinTarget && !isWinPath) return true;
        }
        return false;
      });
    }

    if (q) {
      list = list.filter((c) => {
        const matchTitle = (c.title || "").toLowerCase().includes(q);
        const matchDev = (c.device_id || "").toLowerCase().includes(q);
        const matchId = c.id.toLowerCase().includes(q);
        return matchTitle || matchDev || matchId;
      });
    }

    return [...list].sort((a, b) => {
      const aPinned = a.config?.pinned ? 1 : 0;
      const bPinned = b.config?.pinned ? 1 : 0;
      if (aPinned !== bPinned) return bPinned - aPinned;
      const aRunning = liveRunningIds.has(a.id) ? 1 : 0;
      const bRunning = liveRunningIds.has(b.id) ? 1 : 0;
      if (aRunning !== bRunning) return bRunning - aRunning;
      const aTime = safeParseConversationTime(a.updated_at) || safeParseConversationTime(a.created_at);
      const bTime = safeParseConversationTime(b.updated_at) || safeParseConversationTime(b.created_at);
      return bTime - aTime;
    });
  }, [conversations, searchQuery, liveRunningIds, filterDevice, selectedDevice, devices]);

  // Group conversations chronologically into distinct visual timeline sections
  const conversationGroups = useMemo(() => {
    if (!filteredConversations.length) return [];
    if (searchQuery.trim()) {
      return [
        {
          id: "search",
          title: isZh ? "搜索结果" : "Search Results",
          items: filteredConversations,
        },
      ];
    }

    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const yesterdayStart = todayStart - 86400000;
    const sevenDaysStart = todayStart - 6 * 86400000;
    const thirtyDaysStart = todayStart - 29 * 86400000;

    const runningItems: AskConversationSummary[] = [];
    const pinnedItems: AskConversationSummary[] = [];
    const todayItems: AskConversationSummary[] = [];
    const yesterdayItems: AskConversationSummary[] = [];
    const past7DaysItems: AskConversationSummary[] = [];
    const past30DaysItems: AskConversationSummary[] = [];
    const olderItems: AskConversationSummary[] = [];

    for (const c of filteredConversations) {
      if (liveRunningIds.has(c.id)) {
        runningItems.push(c);
        continue;
      }
      if (c.config?.pinned) {
        pinnedItems.push(c);
        continue;
      }
      const t = safeParseConversationTime(c.updated_at) || safeParseConversationTime(c.created_at);
      if (t >= todayStart) {
        todayItems.push(c);
      } else if (t >= yesterdayStart) {
        yesterdayItems.push(c);
      } else if (t >= sevenDaysStart) {
        past7DaysItems.push(c);
      } else if (t >= thirtyDaysStart) {
        past30DaysItems.push(c);
      } else {
        olderItems.push(c);
      }
    }

    const groups: { id: string; title: string; items: AskConversationSummary[] }[] = [];
    if (runningItems.length) groups.push({ id: "running", title: isZh ? "正在执行" : "Running", items: runningItems });
    if (pinnedItems.length) groups.push({ id: "pinned", title: isZh ? "置顶会话" : "Pinned", items: pinnedItems });
    if (todayItems.length) groups.push({ id: "today", title: isZh ? "今天" : "Today", items: todayItems });
    if (yesterdayItems.length) groups.push({ id: "yesterday", title: isZh ? "昨天" : "Yesterday", items: yesterdayItems });
    if (past7DaysItems.length) groups.push({ id: "past7", title: isZh ? "前 7 天" : "Past 7 Days", items: past7DaysItems });
    if (past30DaysItems.length) groups.push({ id: "past30", title: isZh ? "近 30 天" : "Past 30 Days", items: past30DaysItems });
    if (olderItems.length) groups.push({ id: "older", title: isZh ? "更早之前" : "Earlier", items: olderItems });

    return groups;
  }, [filteredConversations, searchQuery, liveRunningIds, isZh]);

  // 性能优化：中小列表使用渐进式分段加载，超大列表（>120 条，如 500 条会话）启用轻量视口窗口化，仅挂载可见区间 ± 缓冲区节点
  const INITIAL_RENDER_LIMIT = 64;
  const BATCH_RENDER_SIZE = 64;
  const VIRTUALIZE_THRESHOLD = 120;
  const VIRTUAL_OVERSCAN = 10;
  const HEADER_ROW_HEIGHT = 32;
  const ITEM_ROW_HEIGHT = 78;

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

  const activeIdx = useMemo(() => {
    return activeConversationId ? filteredConversations.findIndex((c) => c.id === activeConversationId) : -1;
  }, [activeConversationId, filteredConversations]);

  const baseLimit = activeIdx >= 0 ? Math.max(INITIAL_RENDER_LIMIT, activeIdx + 12) : INITIAL_RENDER_LIMIT;
  const renderLimit = userExpandedLimit !== null ? Math.max(userExpandedLimit, baseLimit) : baseLimit;
  const useVirtualWindow = filteredConversations.length > VIRTUALIZE_THRESHOLD;

  type VirtualRow =
    | { kind: "header"; key: string; groupId: string; title: string; count: number; top: number; height: number }
    | { kind: "item"; key: string; conversation: AskConversationSummary; top: number; height: number };

  const virtualLayout = useMemo(() => {
    if (!useVirtualWindow) return null;
    const rows: VirtualRow[] = [];
    let offset = 0;
    for (const group of conversationGroups) {
      rows.push({
        kind: "header",
        key: `hdr:${group.id}`,
        groupId: group.id,
        title: group.title,
        count: group.items.length,
        top: offset,
        height: HEADER_ROW_HEIGHT,
      });
      offset += HEADER_ROW_HEIGHT;
      for (const c of group.items) {
        rows.push({
          kind: "item",
          key: c.id,
          conversation: c,
          top: offset,
          height: ITEM_ROW_HEIGHT,
        });
        offset += ITEM_ROW_HEIGHT;
      }
    }
    return { rows, totalHeight: offset };
  }, [useVirtualWindow, conversationGroups]);

  const handleSelectItem = useCallback(
    (id: string) => {
      onClose();
      onSelectConversation(id);
    },
    [onClose, onSelectConversation],
  );

  const handleListScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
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
  }, [useVirtualWindow, baseLimit, filteredConversations.length]);

  // Keyboard shortcut: Escape to close drawer
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      // Left open on the ask page, which goes on while another menu is open: that menu's Escape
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

  const currentDev = devices.find(
    (d) => d.device_id === selectedDevice || d.id === selectedDevice || d.name === selectedDevice
  );
  const rawDev = currentDev?.name || selectedDevice;
  const cleanedDev = rawDev.replace(/\.local$/i, "").replace(/ \(\w+\)$/, "").trim();
  const currentDevName =
    selectedDevice.startsWith("memento-") && !currentDev
      ? isZh
        ? "当前设备"
        : "Current Device"
      : cleanedDev;

  return (
    <div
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
      {/* Backdrop */}
      <div
        onClick={onClose}
        style={{
          position: "absolute",
          inset: 0,
          background: "rgba(0, 0, 0, 0.45)",
          backdropFilter: "blur(6px)",
        }}
      />

      {/* Drawer content */}
      <div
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
        {/* Drawer Header (data-window-controls-top keeps close/action buttons below Windows titleBarOverlay) */}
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
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Icon name="clock" size={18} style={{ color: "var(--aurora-accent)" }} />
              <span style={{ fontSize: 15, fontWeight: 600, color: "var(--aurora-fg1)" }}>
                {t.ask.historyTitle}
              </span>
              {conversations.length > 0 && (
                <span
                  style={{
                    fontSize: 11,
                    padding: "2px 7px",
                    borderRadius: 999,
                    background: "var(--aurora-chip)",
                    color: "var(--aurora-fg3)",
                  }}
                >
                  {filterDevice || searchQuery ? `${filteredConversations.length}/${conversations.length}` : conversations.length}
                </span>
              )}
              {liveRunningIds.size > 0 && (
                <span
                  style={{
                    fontSize: 11,
                    padding: "2px 8px",
                    borderRadius: 999,
                    background: "var(--aurora-accent-soft)",
                    color: "var(--aurora-accent)",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                    fontWeight: 500,
                  }}
                >
                  <span
                    className="animate-spin"
                    style={{
                      width: 9,
                      height: 9,
                      borderRadius: "50%",
                      border: "1.5px solid rgba(109, 40, 217, 0.25)",
                      borderTopColor: "var(--aurora-accent)",
                      display: "inline-block",
                    }}
                  />
                  <span>{liveRunningIds.size} {isZh ? "运行中" : "running"}</span>
                </span>
              )}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <button
                type="button"
                onClick={() => {
                  const next = !batchSelectMode;
                  setBatchSelectMode(next);
                  if (!next) setSelectedConvIds(new Set());
                }}
                aria-label={batchSelectMode ? (isZh ? "退出多选" : "Exit selection") : (isZh ? "多选分享" : "Batch share")}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 4,
                  padding: "0 8px",
                  height: 32,
                  borderRadius: 8,
                  background: batchSelectMode ? "var(--aurora-accent-soft)" : "var(--aurora-chip)",
                  border: batchSelectMode ? "1px solid var(--aurora-accent)" : "1px solid var(--aurora-border)",
                  color: batchSelectMode ? "var(--aurora-accent)" : "var(--aurora-fg2)",
                  cursor: "pointer",
                  fontSize: 12,
                  fontWeight: 600,
                }}
              >
                <Icon name="share" size={13} />
                <span>{batchSelectMode ? (isZh ? "退出" : "Cancel") : (isZh ? "多选" : "Select")}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  triggerHapticFeedback(15);
                  onClose();
                  onStartNewChat();
                }}
                aria-label={t.ask.newChat}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: 32,
                  height: 32,
                  borderRadius: 8,
                  background: "var(--aurora-chip)",
                  border: "1px solid var(--aurora-border)",
                  color: "var(--aurora-fg2)",
                  cursor: "pointer",
                }}
              >
                <Icon name="plus" size={15} />
              </button>
              <button
                type="button"
                onClick={onClose}
                aria-label={isZh ? "关闭抽屉" : "Close"}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: 32,
                  height: 32,
                  borderRadius: 8,
                  background: "var(--aurora-chip)",
                  border: "1px solid var(--aurora-border)",
                  color: "var(--aurora-fg2)",
                  cursor: "pointer",
                  transition: "background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease",
                }}
              >
                <Icon name="close" size={14} />
              </button>
            </div>
          </div>

          {selectedDevice && selectedDevice !== "auto" && selectedDevice !== "ask_only" && (
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <button
                type="button"
                onClick={() => {
                  setFilterDevice(false);
                  onFilterDeviceChange?.(false);
                }}
                style={{
                  padding: "4px 10px",
                  borderRadius: 14,
                  fontSize: 11.5,
                  fontWeight: !filterDevice ? 600 : 400,
                  cursor: "pointer",
                  border: "1px solid",
                  borderColor: !filterDevice ? "var(--aurora-accent)" : "var(--aurora-border)",
                  background: !filterDevice ? "var(--aurora-accent-soft)" : "var(--aurora-chip)",
                  color: !filterDevice ? "var(--aurora-accent)" : "var(--aurora-fg3)",
                  transition: "background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease",
                }}
              >
                全部设备
              </button>
              <button
                type="button"
                onClick={() => {
                  setFilterDevice(true);
                  onFilterDeviceChange?.(true);
                }}
                style={{
                  padding: "4px 10px",
                  borderRadius: 14,
                  fontSize: 11.5,
                  fontWeight: filterDevice ? 600 : 400,
                  cursor: "pointer",
                  border: "1px solid",
                  borderColor: filterDevice ? "var(--aurora-accent)" : "var(--aurora-border)",
                  background: filterDevice ? "var(--aurora-accent-soft)" : "var(--aurora-chip)",
                  color: filterDevice ? "var(--aurora-accent)" : "var(--aurora-fg3)",
                  maxWidth: 220,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  transition: "background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease",
                }}
              >
                当前设备 ({currentDevName})
              </button>
            </div>
          )}

          {/* 会话过滤搜索框 */}
          <div
            style={{
              position: "relative",
              display: "flex",
              alignItems: "center",
              width: "100%",
            }}
          >
            <div
              style={{
                position: "absolute",
                left: 10,
                display: "flex",
                alignItems: "center",
                pointerEvents: "none",
                color: "var(--aurora-fg4)",
              }}
            >
              <Icon name="search" size={13} />
            </div>
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={isZh ? "搜索会话标题或设备 ID..." : "Search sessions or device..."}
              style={{
                width: "100%",
                padding: "6px 28px 6px 30px",
                borderRadius: 8,
                fontSize: 12.5,
                border: "1px solid var(--aurora-border)",
                background: "var(--aurora-chip)",
                color: "var(--aurora-fg1)",
                outline: "none",
                boxSizing: "border-box",
              }}
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                style={{
                  position: "absolute",
                  right: 8,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: 18,
                  height: 18,
                  borderRadius: "50%",
                  background: "transparent",
                  border: "none",
                  color: "var(--aurora-fg4)",
                  cursor: "pointer",
                }}
              >
                <Icon name="close" size={12} />
              </button>
            )}
          </div>
        </div>

        {/* Drawer List */}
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
                      <div
                        key={row.key}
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
                              row.groupId === "running"
                                ? "#10b981"
                                : row.groupId === "pinned"
                                ? "#f59e0b"
                                : "var(--aurora-accent)",
                            opacity: 0.85,
                            flexShrink: 0,
                          }}
                        />
                        <span>{row.title}</span>
                        <span style={{ fontSize: 10.5, opacity: 0.6, fontVariantNumeric: "tabular-nums" }}>
                          ({row.count})
                        </span>
                      </div>
                    ) : (
                      <ConversationItem
                        key={row.key}
                        conversation={row.conversation}
                        isActive={row.conversation.id === activeConversationId}
                        isBatchMode={batchSelectMode}
                        isSelected={selectedConvIds.has(row.conversation.id)}
                        isRunning={liveRunningIds.has(row.conversation.id)}
                        searchQuery={searchQuery}
                        devices={devices}
                        projects={projects}
                        onSelect={handleSelectItem}
                        onToggleBatch={handleToggleBatch}
                        onPrefetch={onPrefetchTurns}
                        onTogglePin={onTogglePinConversation}
                        onShare={onOpenSingleShare}
                        onRename={onRenameConversation}
                        onDelete={onDeleteConversation}
                        isZh={isZh}
                        t={t}
                      />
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
                                group.id === "running"
                                  ? "#10b981"
                                  : group.id === "pinned"
                                  ? "#f59e0b"
                                  : "var(--aurora-accent)",
                              opacity: 0.85,
                              flexShrink: 0,
                            }}
                          />
                          <span>{group.title}</span>
                          <span style={{ fontSize: 10.5, opacity: 0.6, fontVariantNumeric: "tabular-nums" }}>
                            ({group.items.length})
                          </span>
                        </div>
                        {itemsToRender.map((c) => (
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
                            onSelect={handleSelectItem}
                            onToggleBatch={handleToggleBatch}
                            onPrefetch={onPrefetchTurns}
                            onTogglePin={onTogglePinConversation}
                            onShare={onOpenSingleShare}
                            onRename={onRenameConversation}
                            onDelete={onDeleteConversation}
                            isZh={isZh}
                            t={t}
                          />
                        ))}
                      </div>
                    );
                  })}
                  {filteredConversations.length > renderLimit && (
                    <div style={{ textAlign: "center", padding: "10px 0 6px" }}>
                      <button
                        type="button"
                        onClick={() => setUserExpandedLimit(filteredConversations.length)}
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
                  onClick={() => {
                    if (selectedConvIds.size === filteredConversations.length) {
                      setSelectedConvIds(new Set());
                    } else {
                      setSelectedConvIds(new Set(filteredConversations.map((c) => c.id)));
                    }
                  }}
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
                    ? (isZh ? "取消全选" : "Deselect")
                    : (isZh ? "全选" : "Select all")}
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
        </div>
      </div>
    </div>
  );
});
