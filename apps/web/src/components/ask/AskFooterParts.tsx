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
      className="ask-footer-card px-2 py-2 sm:px-3.5 sm:py-2.5"
      style={{
        background: isDraggingOver ? "var(--aurora-accent-soft)" : "var(--aurora-surface-solid)",
        ...(isDraggingOver
          ? {
              border: "2px dashed var(--aurora-accent)",
              boxShadow: "0 0 24px color-mix(in srgb, var(--aurora-accent) 25%, transparent)",
            }
          : undefined),
        borderRadius: 16,
        maxWidth: "100%",
        width: "100%",
        minWidth: 0,
        boxSizing: "border-box",
        transition: "border 0.2s ease, background 0.2s ease, box-shadow 0.2s ease",
        position: "relative",
      }}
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
  getModeQuotaSummary,
  onSelectMode,
  onToggleCollapse,
  isZh,
}: {
  modes: AskModeOption[];
  executionMode: ExecutionMode;
  configLocked: boolean;
  getModeQuotaSummary: (mode: ExecutionMode) => { label: string } | null;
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
          const qSummary = getModeQuotaSummary(m.id);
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
                background: isSelected ? "var(--aurora-accent-soft)" : "transparent",
                border: "1px solid",
                borderColor: isSelected ? `color-mix(in srgb, ${m.color} 45%, transparent)` : "transparent",
                borderRadius: 8,
                padding: "5px 9px",
                minHeight: 30,
                fontSize: 11.5,
                fontWeight: isSelected ? 600 : 500,
                color: isSelected ? m.color : "var(--aurora-fg2)",
                cursor: configLocked ? "default" : "pointer",
                transition: "all 0.15s ease",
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
                  style={{ color: isSelected ? m.color : "var(--aurora-fg3)" }}
                />
              )}
              <span>{m.label}</span>
              {qSummary && (
                <span
                  style={{
                    fontSize: 10,
                    fontWeight: 600,
                    padding: "0.5px 4.5px",
                    borderRadius: 4,
                    background: isSelected ? "var(--aurora-surface-solid)" : "var(--aurora-surface)",
                    color: isSelected ? "var(--aurora-fg1)" : "var(--aurora-fg3)",
                    fontVariantNumeric: "tabular-nums",
                  }}
                >
                  {qSummary.label}
                </span>
              )}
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
        background: "rgba(239, 68, 68, 0.1)",
        border: "1px solid rgba(239, 68, 68, 0.3)",
        fontSize: 11.5,
        color: "#ef4444",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <span className="w-2 h-2 rounded-full bg-[#ef4444] animate-ping" />
        <span style={{ fontWeight: 600 }}>{isZh ? "正在听…实时转写中" : "Listening & transcribing..."}</span>
      </div>
      <button
        type="button"
        onClick={onStop}
        style={{
          background: "none",
          border: "none",
          color: "#ef4444",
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
