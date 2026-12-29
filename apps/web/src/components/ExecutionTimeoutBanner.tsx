"use client";

import { memo } from "react";
import { Icon } from "./aurora/Icon";

export interface ExecutionTimeoutLiveBannerProps {
  retryCount: number;
  isZh: boolean;
  hasExpandedBody: boolean;
}

export const ExecutionTimeoutLiveBanner = memo(function ExecutionTimeoutLiveBanner({
  retryCount,
  isZh,
  hasExpandedBody,
}: ExecutionTimeoutLiveBannerProps) {
  const attemptNum = Math.max(1, retryCount);
  return (
    <div
      role="status"
      data-testid="execution-timeout-live-banner"
      style={{
        display: "flex",
        alignItems: "flex-start",
        gap: 9,
        padding: "9px 12px",
        background: "var(--aurora-warn-soft)",
        borderBottom: hasExpandedBody ? "1px solid var(--aurora-border)" : "none",
        color: "var(--aurora-fg1)",
        fontSize: 12,
      }}
    >
      <span
        aria-hidden="true"
        style={{
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          width: 22,
          height: 22,
          borderRadius: 6,
          flexShrink: 0,
          marginTop: 1,
          background: "color-mix(in srgb, var(--aurora-warn) 14%, transparent)",
          border: "1px solid color-mix(in srgb, var(--aurora-warn) 26%, transparent)",
          color: "var(--aurora-warn)",
        }}
      >
        <Icon name="clock" size={12.5} strokeWidth={2.1} />
      </span>

      <div style={{ flex: 1, minWidth: 0 }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            flexWrap: "wrap",
            fontWeight: 600,
            color: "var(--aurora-warn)",
            lineHeight: 1.4,
          }}
        >
          <span
            aria-hidden="true"
            className="inline-block h-1.5 w-1.5 rounded-full animate-pulse shrink-0"
            style={{ background: "var(--aurora-warn)" }}
          />
          <span>
            {isZh ? "模型首字响应较慢，正在自动重试" : "Model response is slow — retrying automatically"}
          </span>
        </div>
        <div style={{ color: "var(--aurora-fg2)", lineHeight: 1.55, marginTop: 2 }}>
          {isZh
            ? `底层正在第 ${attemptNum} 次重试（单次 5 分钟超时），若不想继续等待可点击停止并使用「瘦身续接」。`
            : `Retrying in background (attempt ${attemptNum}, 5m idle timeout per attempt). If you prefer not to wait, stop the run and use Compact & Continue.`}
        </div>
      </div>
    </div>
  );
});

export interface ExecutionTimeoutRecoveryBannerProps {
  retryCount: number;
  isZh: boolean;
  hasExpandedBody: boolean;
  onCompactAndRetry?: () => void;
}

export const ExecutionTimeoutRecoveryBanner = memo(function ExecutionTimeoutRecoveryBanner({
  retryCount,
  isZh,
  hasExpandedBody,
  onCompactAndRetry,
}: ExecutionTimeoutRecoveryBannerProps) {
  return (
    <div
      role="status"
      data-testid="execution-timeout-recovery-banner"
      style={{
        display: "flex",
        alignItems: "flex-start",
        gap: 10,
        padding: "11px 13px",
        background: "var(--aurora-warn-soft)",
        borderTop: hasExpandedBody ? "1px solid var(--aurora-border)" : "none",
        color: "var(--aurora-fg1)",
        fontSize: 12,
      }}
    >
      <span
        aria-hidden="true"
        style={{
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          width: 26,
          height: 26,
          borderRadius: 7,
          flexShrink: 0,
          marginTop: 1,
          background: "color-mix(in srgb, var(--aurora-warn) 14%, transparent)",
          border: "1px solid color-mix(in srgb, var(--aurora-warn) 26%, transparent)",
          color: "var(--aurora-warn)",
        }}
      >
        <Icon name="clock" size={14} strokeWidth={2.1} />
      </span>

      <div style={{ flex: 1, minWidth: 0 }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 6,
          }}
        >
          <div style={{ fontSize: 12.5, fontWeight: 600, color: "var(--aurora-warn)", lineHeight: 1.4 }}>
            {isZh ? "会话上下文过载，模型响应超时" : "Session context overloaded — stream response timed out"}
          </div>
          {retryCount > 1 && (
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                fontSize: 10.5,
                fontWeight: 600,
                padding: "1px 7px",
                borderRadius: 9999,
                background: "color-mix(in srgb, var(--aurora-warn) 14%, transparent)",
                border: "1px solid color-mix(in srgb, var(--aurora-warn) 26%, transparent)",
                color: "var(--aurora-warn)",
                whiteSpace: "nowrap",
              }}
            >
              {isZh ? `已重试 ${retryCount} 次` : `${retryCount} attempts`}
            </span>
          )}
        </div>

        <div style={{ color: "var(--aurora-fg2)", lineHeight: 1.55, marginTop: 4 }}>
          {isZh
            ? "当前历史会话累积了大量未缓存上下文或高分辨率图片/视频，触发了单次 5 分钟流式响应超时。建议一键压缩上下文并轻装重试，保持对话连贯并恢复快速响应。"
            : "This session has accumulated heavy uncached context or high-resolution media, hitting the 5-minute stream idle timeout. Compacting the context preserves continuity and restores fast responses."}
        </div>

        {onCompactAndRetry && (
          <div style={{ marginTop: 10, display: "flex", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onCompactAndRetry();
              }}
              className="bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] hover:bg-[var(--aurora-send-bg-hover)] active:scale-[0.98] transition-[background-color,transform] duration-150 focus-visible:outline-2 focus-visible:outline-[var(--aurora-accent)] focus-visible:outline-offset-2"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                border: "none",
                borderRadius: 8,
                padding: "6px 13px",
                fontSize: 12,
                fontWeight: 600,
                cursor: "pointer",
                boxShadow: "var(--aurora-btn-shadow)",
              }}
            >
              <Icon name="sparkles" size={13} />
              <span>{isZh ? "压缩上下文并轻装重试" : "Compact context & retry"}</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
});
