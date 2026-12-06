"use client";

import { memo, type RefObject } from "react";
import { Icon } from "@/components/aurora/Icon";
import type { FollowUp } from "@/lib/ask/followups";

export interface AttachedImageItem {
  id: string;
  name: string;
  dataUrl: string;
  size: number;
}

export interface BackgroundTaskItem {
  id: string;
  description?: string;
}

export interface SuggestedDeviceItem {
  reason: string;
  device: {
    device_id: string;
    name: string;
  };
}

export const SpeechHintPill = memo(function SpeechHintPill({
  speechHint,
  onDismiss,
}: {
  speechHint: string | null;
  onDismiss: () => void;
}) {
  if (!speechHint) return null;
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        padding: "5px 12px",
        marginBottom: 6,
        borderRadius: 10,
        background: "var(--aurora-accent-soft)",
        border: "1px solid var(--aurora-accent-border, var(--aurora-border-strong))",
        fontSize: 12.5,
        color: "var(--aurora-accent)",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <Icon name="microphone" size={13} />
        <span>{speechHint}</span>
      </div>
      <button
        type="button"
        onClick={onDismiss}
        style={{
          background: "none",
          border: "none",
          color: "inherit",
          cursor: "pointer",
          fontSize: 13,
          opacity: 0.7,
          padding: "0 4px",
        }}
      >
        ✕
      </button>
    </div>
  );
});

export const BackgroundTasksBanner = memo(function BackgroundTasksBanner({
  streaming,
  backgroundTasks,
  isZh,
}: {
  streaming: boolean;
  backgroundTasks: readonly BackgroundTaskItem[];
  isZh: boolean;
}) {
  if (!streaming || backgroundTasks.length === 0) return null;
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        margin: "0 2px 8px 2px",
        padding: "6px 10px",
        borderRadius: 10,
        border: "1px solid var(--aurora-border)",
        background: "var(--aurora-chip)",
        fontSize: 12.5,
        color: "var(--aurora-fg2)",
      }}
      title={backgroundTasks.map((b) => b.description || b.id).join("\n")}
    >
      <Icon name="refresh" size={12} className="animate-spin" />
      <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        {isZh
          ? `还在等 ${backgroundTasks.length} 个后台任务：${backgroundTasks.map((b) => b.description || b.id).join("、")}`
          : `Waiting on ${backgroundTasks.length} background task(s): ${backgroundTasks.map((b) => b.description || b.id).join(", ")}`}
      </span>
      <span className="hidden sm:inline" style={{ flexShrink: 0, fontSize: 11, color: "var(--aurora-fg3)" }}>
        {isZh ? "结束后本轮才完成，点停止会一起结束" : "The reply ends with them; Stop ends them too"}
      </span>
    </div>
  );
});

export const QueuedFollowUpsTray = memo(function QueuedFollowUpsTray({
  items,
  isZh,
  onRemove,
}: {
  items: readonly FollowUp[];
  isZh: boolean;
  onRemove: (item: FollowUp) => void;
}) {
  if (items.length === 0) return null;
  const hasQueued = items.some((f) => f.status === "queued");

  return (
    <div
      data-queued-followups-tray="true"
      style={{
        margin: "0 2px 10px 2px",
        borderRadius: 12,
        border: "1px solid var(--aurora-border)",
        background: "var(--aurora-surface-solid)",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          padding: "6px 11px",
          background: "var(--aurora-chip)",
          borderBottom: "1px solid var(--aurora-border)",
          fontSize: 11.5,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
          <span
            aria-hidden="true"
            className={hasQueued ? undefined : "animate-pulse"}
            style={{
              width: 6,
              height: 6,
              borderRadius: "50%",
              background: hasQueued ? "var(--aurora-warn)" : "var(--aurora-accent)",
              flexShrink: 0,
            }}
          />
          <span style={{ fontWeight: 600, color: "var(--aurora-fg2)", whiteSpace: "nowrap" }}>
            {hasQueued
              ? (isZh ? `待发追问 · ${items.length} 条` : `Queued follow-ups · ${items.length}`)
              : (isZh ? "追问发送中" : "Sending follow-up")}
          </span>
        </div>
        {hasQueued && (
          <span className="hidden sm:inline" style={{ color: "var(--aurora-fg3)", fontSize: 11, whiteSpace: "nowrap" }}>
            {isZh ? "本轮结束后自动发送" : "Sends automatically after this reply"}
          </span>
        )}
      </div>
      <div style={{ display: "flex", flexDirection: "column" }}>
        {items.map((f, idx) => (
          <div
            key={f.id}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              padding: "7px 11px",
              borderTop: idx > 0 ? "1px solid var(--aurora-border)" : undefined,
              minWidth: 0,
            }}
          >
            {items.length > 1 ? (
              <span
                style={{
                  fontSize: 11,
                  color: "var(--aurora-fg3)",
                  fontVariantNumeric: "tabular-nums",
                  flexShrink: 0,
                  minWidth: 16,
                }}
              >
                {idx + 1})
              </span>
            ) : (
              <Icon
                name={f.status === "queued" ? "clock" : "refresh"}
                size={12}
                className={f.status === "sending" ? "animate-spin" : undefined}
                style={{ color: f.status === "queued" ? "var(--aurora-warn)" : "var(--aurora-accent)" }}
              />
            )}
            <span
              className="line-clamp-2"
              style={{
                flex: 1,
                minWidth: 0,
                fontSize: 13,
                lineHeight: 1.45,
                color: "var(--aurora-fg1)",
                wordBreak: "break-word",
                overflowWrap: "anywhere",
              }}
            >
              {f.text || (isZh ? `${f.images?.length ?? 0} 张图片` : `${f.images?.length ?? 0} image(s)`)}
            </span>
            <span
              style={{
                flexShrink: 0,
                fontSize: 11,
                color: f.status === "queued" ? "var(--aurora-warn)" : "var(--aurora-fg3)",
                whiteSpace: "nowrap",
              }}
            >
              {f.status === "queued"
                ? (isZh ? "排队中" : "Queued")
                : (isZh ? "发送中" : "Sending")}
            </span>
            {f.status === "queued" && (
              <button
                type="button"
                onClick={() => onRemove(f)}
                aria-label={isZh ? "撤回追问" : "Remove queued follow-up"}
                className="inline-flex items-center justify-center rounded-md text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors cursor-pointer shrink-0"
                style={{
                  width: 24,
                  height: 24,
                  border: "none",
                  background: "transparent",
                }}
              >
                <Icon name="close" size={12} />
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
});

export const AttachedImagesPreview = memo(function AttachedImagesPreview({
  attachedImages,
  isZh,
  onRemove,
}: {
  attachedImages: readonly AttachedImageItem[];
  isZh: boolean;
  onRemove: (id: string) => void;
}) {
  if (attachedImages.length === 0) return null;
  return (
    <div
      style={{
        display: "flex",
        gap: 8,
        flexWrap: "wrap",
        padding: "4px 2px 10px 2px",
        alignItems: "center",
      }}
    >
      {attachedImages.map((img) => (
        <div
          key={img.id}
          style={{
            position: "relative",
            borderRadius: 10,
            overflow: "hidden",
            border: "1px solid var(--aurora-border)",
            background: "rgba(0,0,0,0.25)",
            boxShadow: "0 2px 8px rgba(0,0,0,0.2)",
          }}
        >
          <img
            src={img.dataUrl}
            alt={img.name}
            style={{
              width: 48,
              height: 48,
              objectFit: "cover",
              display: "block",
            }}
          />
          <button
            type="button"
            onClick={() => onRemove(img.id)}
            title={isZh ? "移除图片" : "Remove image"}
            style={{
              position: "absolute",
              top: 2,
              right: 2,
              width: 16,
              height: 16,
              borderRadius: 999,
              background: "rgba(0,0,0,0.75)",
              color: "#fff",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontSize: 10,
              border: "none",
              cursor: "pointer",
            }}
          >
            ✕
          </button>
        </div>
      ))}
      <span style={{ fontSize: 11, color: "var(--aurora-fg3)" }}>
        {isZh ? `已附加 ${attachedImages.length} 张图片` : `${attachedImages.length} image(s) attached`}
      </span>
    </div>
  );
});

export const WaitingQuestionBanner = memo(function WaitingQuestionBanner({
  activeWaitingQuestion,
  isZh,
  bottomRef,
}: {
  activeWaitingQuestion: { taskId?: string; question?: unknown } | null;
  isZh: boolean;
  bottomRef: RefObject<HTMLDivElement | null>;
}) {
  if (!activeWaitingQuestion) return null;
  const q = activeWaitingQuestion.question as { id?: string; question?: string } | undefined;
  return (
    <div
      onClick={() => {
        const targetId = `question-prompt-${q?.id || activeWaitingQuestion.taskId || "active"}`;
        const el = document.getElementById(targetId);
        if (el) {
          el.scrollIntoView({ behavior: "smooth", block: "center" });
        } else {
          bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
        }
      }}
      style={{
        margin: "0 0 8px 0",
        padding: "8px 12px",
        borderRadius: 10,
        background: "var(--aurora-warn-soft)",
        border: "1px solid color-mix(in srgb, var(--aurora-warn) 36%, transparent)",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
        cursor: "pointer",
      }}
      className="animate-pulse"
      title={isZh ? "点击定位到提问并进行回复" : "Click to view and answer the question"}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0, flex: 1 }}>
        <span style={{ color: "#D97706", display: "flex", flexShrink: 0 }}>
          <Icon name="message" size={14} />
        </span>
        <span style={{ fontSize: 12.5, fontWeight: 600, color: "#B45309", whiteSpace: "nowrap", flexShrink: 0 }}>
          {isZh ? "Agent 等待确认" : "Agent waiting"}
        </span>
        <span style={{ fontSize: 12, color: "var(--aurora-fg2)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {q?.question || (isZh ? "请回复..." : "Please respond...")}
        </span>
      </div>
      <span
        style={{
          fontSize: 11.5,
          fontWeight: 600,
          color: "var(--aurora-accent)",
          background: "var(--aurora-surface-solid)",
          padding: "2px 8px",
          borderRadius: 6,
          border: "1px solid var(--aurora-border-strong)",
          flexShrink: 0,
        }}
      >
        {isZh ? "立即回复 ↓" : "Respond ↓"}
      </span>
    </div>
  );
});

export const SuggestedDevicePill = memo(function SuggestedDevicePill({
  suggestedDevice,
  configLocked,
  isZh,
  onSwitch,
}: {
  suggestedDevice: SuggestedDeviceItem | null;
  configLocked: boolean;
  isZh: boolean;
  onSwitch: (deviceId: string) => void;
}) {
  if (!suggestedDevice || configLocked) return null;
  return (
    <div
      style={{
        margin: "0 0 8px 0",
        padding: "6px 12px",
        borderRadius: 9,
        background: "var(--aurora-accent-soft)",
        border: "1px solid var(--aurora-accent-border)",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
        fontSize: 12,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
        <Icon name="sparkles" size={13} style={{ color: "var(--aurora-accent)" }} />
        <span style={{ color: "var(--aurora-fg2)" }}>
          {suggestedDevice.reason}，{isZh ? "建议切换目标设备至：" : "recommended target device:"}
        </span>
        <strong style={{ color: "var(--aurora-fg1)" }}>{suggestedDevice.device.name}</strong>
      </div>
      <button
        type="button"
        onClick={() => onSwitch(suggestedDevice.device.device_id)}
        style={{
          padding: "2px 9px",
          borderRadius: 6,
          fontSize: 11.5,
          fontWeight: 600,
          border: "1px solid var(--aurora-accent)",
          background: "var(--aurora-accent)",
          color: "#fff",
          cursor: "pointer",
          flexShrink: 0,
        }}
      >
        {isZh ? "一键切换" : "Switch"}
      </button>
    </div>
  );
});
