"use client";

import React, { memo, useMemo, useState } from "react";
import { BrandMark } from "@/components/aurora/BrandMark";
import { Icon } from "@/components/aurora/Icon";
import type { AskConversationSummary, DeviceSummary, ProjectSummary } from "@/lib/api-client";
import { cancelPrefetchConversationTurns, resolveSafeProjectName } from "@/lib/ask/cache";
import {
  resolveConversationAgent,
  safeParseConversationTime,
  sanitizeConversationTitle,
} from "@/lib/ask/conversation-agent";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";
import type { Translations } from "@/lib/i18n/zh-CN";
import { triggerHapticFeedback } from "@/lib/native-notify";
import { resolveConversationDeviceMeta } from "./grouping";

function HighlightMatch({ text, query }: { text: string; query?: string }) {
  if (!query || !query.trim()) return <span>{text}</span>;
  const q = query.trim();
  const index = text.toLowerCase().indexOf(q.toLowerCase());
  if (index === -1) return <span>{text}</span>;
  const before = text.slice(0, index);
  const match = text.slice(index, index + q.length);
  const after = text.slice(index + q.length);
  return (
    <span>
      {before}
      <mark
        style={{
          background: "var(--aurora-warn-soft)",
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

export interface ConversationItemProps {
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
}

export const ConversationItem = memo(function ConversationItem({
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
}: ConversationItemProps) {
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

  const devMeta = useMemo(
    () => resolveConversationDeviceMeta(c, devices, isZh),
    [c, devices, isZh],
  );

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
    } catch (err) {
      logWebDiagIfUnexpected("history-drawer:format-date", err);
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
          ? "color-mix(in srgb, var(--aurora-accent) 7%, transparent)"
          : "rgba(255, 255, 255, 0.02)",
        border: "1px solid",
        borderColor: isSelected
          ? "var(--aurora-accent)"
          : isActive
          ? "var(--aurora-accent)"
          : isRunning
          ? "color-mix(in srgb, var(--aurora-accent) 36%, transparent)"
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
            ? "color-mix(in srgb, var(--aurora-accent) 11%, transparent)"
            : "var(--aurora-chip)";
          e.currentTarget.style.borderColor = isRunning ? "var(--aurora-accent)" : "var(--aurora-border)";
        }
      }}
      onMouseLeave={(e) => {
        cancelPrefetchConversationTurns(c.id);
        if (!isActive && !isSelected) {
          e.currentTarget.style.background = isRunning
            ? "color-mix(in srgb, var(--aurora-accent) 7%, transparent)"
            : "rgba(255, 255, 255, 0.02)";
          e.currentTarget.style.borderColor = isRunning
            ? "color-mix(in srgb, var(--aurora-accent) 36%, transparent)"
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
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6.5, minWidth: 0, flex: 1 }}>
              {isBatchMode && (
                <input
                  type="checkbox"
                  checked={isSelected}
                  onChange={() => onToggleBatch(c.id)}
                  style={{ width: 15, height: 15, accentColor: "var(--aurora-accent)", cursor: "pointer", flexShrink: 0 }}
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
                      border: "2px solid color-mix(in srgb, var(--aurora-accent) 24%, transparent)",
                      borderTopColor: "var(--aurora-accent)",
                      display: "inline-block",
                      boxSizing: "border-box",
                    }}
                  />
                </span>
              )}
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
                  style={{ display: "inline-flex", alignItems: "center", color: "var(--aurora-warn)", flexShrink: 0 }}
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
                      border: "1.5px solid color-mix(in srgb, var(--aurora-accent) 24%, transparent)",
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
                    background: "var(--aurora-accent-soft)",
                    border: "1px solid color-mix(in srgb, var(--aurora-accent) 24%, transparent)",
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

              <span style={{ fontSize: 11, color: "var(--aurora-fg4)", whiteSpace: "nowrap", flexShrink: 0 }}>
                {t.ask.turnsCount.replace("{n}", String(c.message_count))}
              </span>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 1, flexShrink: 0 }} onClick={(e) => e.stopPropagation()}>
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
                  color: c.config?.pinned ? "var(--aurora-warn)" : "var(--aurora-fg4)",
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
                  e.currentTarget.style.color = "var(--aurora-warn)";
                  e.currentTarget.style.opacity = "1";
                  e.currentTarget.style.background = "var(--aurora-chip)";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.color = c.config?.pinned ? "var(--aurora-warn)" : "var(--aurora-fg4)";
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
                  e.currentTarget.style.color = "var(--aurora-danger)";
                  e.currentTarget.style.opacity = "1";
                  e.currentTarget.style.background = "var(--aurora-danger-soft)";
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
