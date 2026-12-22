"use client";

import type { ReactNode } from "react";
import type { ExecutionMode } from "@/lib/ask/turns";
import { Icon, type IconName } from "@/components/aurora/Icon";
import { BrandMark } from "@/components/aurora/BrandMark";

export interface AskModeOption {
  id: ExecutionMode;
  label: string;
  icon?: IconName;
  brandId?: string;
  color: string;
}

export function AskDragDropSurface({
  isDraggingOver,
  setIsDraggingOver,
  onDropFiles,
  isZh,
  children,
}: {
  isDraggingOver: boolean;
  setIsDraggingOver: (v: boolean) => void;
  onDropFiles: (files: FileList) => void;
  isZh: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className="ask-footer-card relative w-full max-w-full min-w-0 box-border rounded-[16px] border border-[var(--aurora-border-strong)] px-3 pt-2.5 pb-2 sm:px-4 sm:pt-3 sm:pb-2.5 transition-[border-color,background-color,box-shadow] duration-150 focus-within:border-[var(--aurora-fg3)]"
      style={
        isDraggingOver
          ? {
              background: "var(--aurora-accent-soft)",
              border: "2px dashed var(--aurora-accent)",
              boxShadow: "0 0 24px color-mix(in srgb, var(--aurora-accent) 22%, transparent)",
            }
          : undefined
      }
      onDragOver={(e) => {
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = "copy";
        if (!isDraggingOver) setIsDraggingOver(true);
      }}
      onDragEnter={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setIsDraggingOver(true);
      }}
      onDragLeave={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!e.currentTarget.contains(e.relatedTarget as Node)) {
          setIsDraggingOver(false);
        }
      }}
      onDrop={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setIsDraggingOver(false);
        if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          onDropFiles(e.dataTransfer.files);
        }
      }}
    >
      {isDraggingOver && (
        <div
          style={{
            position: "absolute",
            inset: 0,
            borderRadius: 15,
            background: "var(--aurora-accent-soft)",
            backdropFilter: "blur(3px)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 8,
            zIndex: 40,
            pointerEvents: "none",
            color: "var(--aurora-accent)",
            fontWeight: 600,
            fontSize: 13.5,
          }}
        >
          <Icon name="paperclip" size={18} />
          <span>
            {isZh
              ? "释放鼠标以附加文件（图片、音频、视频、文档等）"
              : "Drop files to attach (images, audio, video, documents…)"}
          </span>
        </div>
      )}
      {children}
    </div>
  );
}

export function AskModeSelectorBar({
  modes,
  executionMode,
  configLocked,
  onSelectMode,
  onToggleCollapse,
  isZh,
}: {
  modes: AskModeOption[];
  executionMode: ExecutionMode;
  configLocked: boolean;
  getModeQuotaSummary?: (mode: ExecutionMode) => { label: string } | null;
  onSelectMode: (mode: ExecutionMode) => void;
  onToggleCollapse: () => void;
  isZh: boolean;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
        marginBottom: 8,
        minWidth: 0,
        maxWidth: "100%",
        boxSizing: "border-box",
      }}
    >
      <div
        className="no-scrollbar"
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          overflowX: "auto",
          maxWidth: "calc(100% - 75px)",
          flex: 1,
          paddingBottom: 2,
          scrollbarWidth: "none",
          WebkitOverflowScrolling: "touch",
          touchAction: "pan-x",
          overscrollBehaviorX: "contain",
          minWidth: 0,
        }}
      >
        {modes.map((m) => {
          const isSelected = executionMode === m.id;
          return (
            <button
              key={m.id}
              type="button"
              onClick={() => onSelectMode(m.id)}
              aria-pressed={isSelected}
              disabled={configLocked}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5.5,
                background: isSelected ? "var(--aurora-nav-active-bg, var(--aurora-chip))" : "transparent",
                border: "1px solid",
                borderColor: isSelected ? "var(--aurora-border-strong)" : "transparent",
                borderRadius: 8,
                padding: "5px 9px",
                minHeight: 30,
                fontSize: 11.5,
                fontWeight: isSelected ? 600 : 500,
                color: isSelected ? "var(--aurora-nav-active-fg, var(--aurora-fg1))" : "var(--aurora-fg2)",
                cursor: configLocked ? "default" : "pointer",
                transition: "background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease",
                whiteSpace: "nowrap",
                flexShrink: 0,
              }}
            >
              {m.brandId ? (
                <BrandMark
                  id={m.brandId}
                  size={13.5}
                  colored={isSelected}
                  tint={isSelected ? undefined : "var(--aurora-fg3)"}
                />
              ) : (
                <Icon
                  name={m.icon || "sparkles"}
                  size={12.5}
                  style={{ color: isSelected ? "var(--aurora-nav-active-fg, var(--aurora-fg1))" : "var(--aurora-fg3)" }}
                />
              )}
              <span>{m.label}</span>
            </button>
          );
        })}
      </div>

      <button
        type="button"
        onClick={onToggleCollapse}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 3,
          background: "var(--aurora-chip)",
          border: "1px solid var(--aurora-border)",
          borderRadius: 8,
          padding: "3px 8px",
          color: "var(--aurora-fg3)",
          fontSize: 11.5,
          fontWeight: 500,
          cursor: "pointer",
          flexShrink: 0,
          transition: "all 0.15s ease",
        }}
        aria-label={isZh ? "收起配置面板，释放聊天区域" : "Collapse configuration panel"}
      >
        <Icon name="chevron_up" size={12} />
        <span>{isZh ? "收起" : "Collapse"}</span>
      </button>
    </div>
  );
}

export function AskVoiceRecordingBanner({
  isRecordingVoice,
  isZh,
  onStop,
}: {
  isRecordingVoice: boolean;
  isZh: boolean;
  onStop: () => void;
}) {
  if (!isRecordingVoice) return null;
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        padding: "4px 12px",
        marginBottom: 6,
        borderRadius: 10,
        background: "var(--aurora-danger-soft)",
        border: "1px solid color-mix(in srgb, var(--aurora-danger) 32%, transparent)",
        fontSize: 11.5,
        color: "var(--aurora-danger)",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <span className="w-2 h-2 rounded-full bg-[var(--aurora-danger)] animate-ping" />
        <span style={{ fontWeight: 600 }}>{isZh ? "正在听…实时转写中" : "Listening & transcribing..."}</span>
      </div>
      <button
        type="button"
        onClick={onStop}
        style={{
          background: "none",
          border: "none",
          color: "var(--aurora-danger)",
          cursor: "pointer",
          fontSize: 11,
          fontWeight: 600,
        }}
      >
        {isZh ? "完成倾听" : "Done"}
      </button>
    </div>
  );
}
