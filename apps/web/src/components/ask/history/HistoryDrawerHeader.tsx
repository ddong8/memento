"use client";

import React from "react";
import { Icon } from "@/components/aurora/Icon";
import type { Translations } from "@/lib/i18n/zh-CN";
import { triggerHapticFeedback } from "@/lib/native-notify";

export interface HistoryDrawerHeaderProps {
  totalCount: number;
  filteredCount: number;
  runningCount: number;
  filterDevice: boolean;
  searchQuery: string;
  selectedDevice: string;
  currentDevName: string;
  batchSelectMode: boolean;
  isZh: boolean;
  t: Translations;
  onToggleBatchMode: () => void;
  onStartNewChat: () => void;
  onClose: () => void;
  onSelectFilterDevice: (onlyCurrent: boolean) => void;
  onSearchQueryChange: (q: string) => void;
}

export function HistoryDrawerHeader({
  totalCount,
  filteredCount,
  runningCount,
  filterDevice,
  searchQuery,
  selectedDevice,
  currentDevName,
  batchSelectMode,
  isZh,
  t,
  onToggleBatchMode,
  onStartNewChat,
  onClose,
  onSelectFilterDevice,
  onSearchQueryChange,
}: HistoryDrawerHeaderProps) {
  return (
    <>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <Icon name="clock" size={18} style={{ color: "var(--aurora-fg2)" }} />
          <span style={{ fontSize: 15, fontWeight: 600, color: "var(--aurora-fg1)" }}>{t.ask.historyTitle}</span>
          {totalCount > 0 && (
            <span
              style={{
                fontSize: 11,
                padding: "2px 7px",
                borderRadius: 999,
                background: "var(--aurora-chip)",
                color: "var(--aurora-fg3)",
              }}
            >
              {filterDevice || searchQuery ? `${filteredCount}/${totalCount}` : totalCount}
            </span>
          )}
          {runningCount > 0 && (
            <span
              style={{
                fontSize: 11,
                padding: "2px 8px",
                borderRadius: 999,
                background: "var(--aurora-success-soft)",
                color: "var(--aurora-success)",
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
                  border: "1.5px solid color-mix(in srgb, var(--aurora-success) 25%, transparent)",
                  borderTopColor: "var(--aurora-success)",
                  display: "inline-block",
                }}
              />
              <span>
                {runningCount} {isZh ? "运行中" : "running"}
              </span>
            </span>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <button
            type="button"
            onClick={onToggleBatchMode}
            aria-label={batchSelectMode ? (isZh ? "退出多选" : "Exit selection") : (isZh ? "多选分享" : "Batch share")}
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 4,
              padding: "0 8px",
              height: 32,
              borderRadius: 8,
              background: batchSelectMode ? "var(--aurora-nav-active-bg)" : "var(--aurora-chip)",
              border: batchSelectMode ? "1px solid var(--aurora-border-strong)" : "1px solid var(--aurora-border)",
              color: batchSelectMode ? "var(--aurora-nav-active-fg)" : "var(--aurora-fg2)",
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
            onClick={() => onSelectFilterDevice(false)}
            style={{
              padding: "4px 10px",
              borderRadius: 14,
              fontSize: 11.5,
              fontWeight: !filterDevice ? 600 : 400,
              cursor: "pointer",
              border: "1px solid",
              borderColor: !filterDevice ? "var(--aurora-send-bg)" : "var(--aurora-border)",
              background: !filterDevice ? "var(--aurora-send-bg)" : "var(--aurora-chip)",
              color: !filterDevice ? "var(--aurora-send-fg)" : "var(--aurora-fg3)",
              transition: "background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease",
            }}
          >
            全部设备
          </button>
          <button
            type="button"
            onClick={() => onSelectFilterDevice(true)}
            style={{
              padding: "4px 10px",
              borderRadius: 14,
              fontSize: 11.5,
              fontWeight: filterDevice ? 600 : 400,
              cursor: "pointer",
              border: "1px solid",
              borderColor: filterDevice ? "var(--aurora-send-bg)" : "var(--aurora-border)",
              background: filterDevice ? "var(--aurora-send-bg)" : "var(--aurora-chip)",
              color: filterDevice ? "var(--aurora-send-fg)" : "var(--aurora-fg3)",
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

      <div style={{ position: "relative", display: "flex", alignItems: "center", width: "100%" }}>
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
          onChange={(e) => onSearchQueryChange(e.target.value)}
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
            onClick={() => onSearchQueryChange("")}
            aria-label={isZh ? "清空搜索" : "Clear search"}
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
    </>
  );
}
