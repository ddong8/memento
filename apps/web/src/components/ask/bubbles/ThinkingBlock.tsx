"use client";

import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@/components/aurora/Icon";
import { useRouteShown } from "@/components/layout/RouteKeepAlive";
import MarkdownViewer from "@/components/viewers/MarkdownViewer";
import { askShown } from "@/lib/ask/page-actions";
import { useI18n } from "@/lib/i18n";
import { formatThinkingElapsed } from "./helpers";

/** Isolated live elapsed timer so ticking while thinking never re-renders the Markdown body. */
function ThinkingDurationMeta({ isLive, charCount, startedAt }: { isLive?: boolean; charCount: number; startedAt?: string }) {
  const [elapsedSec, setElapsedSec] = useState<number>(0);
  const [finalDuration, setFinalDuration] = useState<number | null>(null);
  const startTimeRef = useRef<number | null>(null);
  const onResumeRef = useRef<() => void>(() => {});
  const startedMs = useMemo(() => {
    if (!startedAt) return null;
    const ms = new Date(startedAt).getTime();
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }, [startedAt]);

  useRouteShown(() => {
    onResumeRef.current();
  });

  useEffect(() => {
    if (isLive) {
      const now = Date.now();
      if (!startTimeRef.current) {
        startTimeRef.current = startedMs !== null && startedMs <= now ? startedMs : now;
      } else if (startedMs !== null && startedMs <= now && startedMs < startTimeRef.current) {
        startTimeRef.current = startedMs;
      }
      const isPaused = () =>
        (typeof document !== "undefined" && (document.hidden || document.visibilityState === "hidden")) ||
        !askShown();
      const syncElapsed = () => {
        if (startTimeRef.current) {
          setElapsedSec(Math.max(0, (Date.now() - startTimeRef.current) / 1000));
        }
      };
      let interval: ReturnType<typeof setInterval> | null = null;
      const stopTimer = () => {
        if (interval !== null) {
          clearInterval(interval);
          interval = null;
        }
      };
      const startTimer = () => {
        if (isPaused()) {
          stopTimer();
          return;
        }
        if (interval !== null) return;
        interval = setInterval(() => {
          if (isPaused()) {
            stopTimer();
            return;
          }
          syncElapsed();
        }, 250);
      };
      const handleVisibilityOrRoute = () => {
        if (isPaused()) {
          stopTimer();
        } else {
          syncElapsed();
          startTimer();
        }
      };
      onResumeRef.current = handleVisibilityOrRoute;
      if (!isPaused()) {
        syncElapsed();
        startTimer();
      }
      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", handleVisibilityOrRoute);
      }
      if (typeof window !== "undefined") {
        window.addEventListener("memento_wake_stream", handleVisibilityOrRoute);
        window.addEventListener("memento_app_active", handleVisibilityOrRoute);
        window.addEventListener("popstate", handleVisibilityOrRoute);
      }
      return () => {
        onResumeRef.current = () => {};
        stopTimer();
        if (typeof document !== "undefined") {
          document.removeEventListener("visibilitychange", handleVisibilityOrRoute);
        }
        if (typeof window !== "undefined") {
          window.removeEventListener("memento_wake_stream", handleVisibilityOrRoute);
          window.removeEventListener("memento_app_active", handleVisibilityOrRoute);
          window.removeEventListener("popstate", handleVisibilityOrRoute);
        }
      };
    } else if (startTimeRef.current && finalDuration === null) {
      setFinalDuration(Math.max(0.1, (Date.now() - startTimeRef.current) / 1000));
    }
  }, [isLive, finalDuration, startedMs]);

  const countLabel = charCount > 0 ? `${charCount.toLocaleString()} 字` : "";
  const duration = isLive ? elapsedSec : (finalDuration ?? elapsedSec);
  const durLabel = formatThinkingElapsed(duration);
  const speedLabel = !isLive && duration > 0.5 && charCount > 10 ? `约 ${Math.round(charCount / duration)} 字/秒` : "";

  if (isLive) {
    return (
      <span style={{ fontSize: 11.5, color: "var(--aurora-fg4)", opacity: 0.9, fontVariantNumeric: "tabular-nums" }}>
        {/* The title already says 思考中…: just the clock (and length) here, no second "推演中" */}
        {durLabel || countLabel ? `${durLabel}${durLabel && countLabel ? " · " : ""}${countLabel}` : ""}
      </span>
    );
  }
  return (
    <span
      style={{
        fontSize: 11.5,
        color: "var(--aurora-fg4)",
        opacity: 0.9,
        fontVariantNumeric: "tabular-nums",
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
      }}
    >
      ({durLabel ? `耗时 ${durLabel}` : ""}
      {countLabel ? ` · 共 ${countLabel}` : ""}
      {speedLabel ? ` · ${speedLabel}` : ""})
    </span>
  );
}

export const ThinkingBlock = memo(function ThinkingBlock({
  thinking,
  isLive,
  startedAt,
}: {
  thinking: string;
  isLive?: boolean;
  startedAt?: string;
}) {
  const { t } = useI18n();
  const [userToggled, setUserToggled] = useState<boolean>(false);
  const [manualExpanded, setManualExpanded] = useState<boolean>(false);
  const scrollContainerRef = useRef<HTMLDivElement>(null);

  // 用户规则「思考过程始终铺满全屏」：推演中和推演完都展开铺满，只有用户点胶囊才收起。
  // 10-31 一次无关提交（5af514f1）把它改回了"推演完自动收拢"，业务蓝图 R-THINKING-FULL 现由测试守着
  const expanded = userToggled ? manualExpanded : true;

  if (!thinking && !isLive) return null;

  const charCount = thinking.trim().length;
  const hasThought = charCount > 0;

  return (
    <>
      <div
        className="transition-[border-color,background-color] duration-200"
        style={{
          width: "100%",
          marginBottom: 10,
          borderRadius: 12,
          // No colored left rule (user 11-16: the purple bar Antigravity added doesn't look good)
          border: "1px solid var(--aurora-border)",
          background: "var(--aurora-thinking-header)",
          overflow: "hidden",
          maxWidth: "100%",
          minWidth: 0,
        }}
      >
        <button
          type="button"
          onClick={() => {
            setUserToggled(true);
            setManualExpanded(!expanded);
          }}
          className="group/pill hover:bg-[var(--aurora-chip)]/60 transition-colors duration-150"
          style={{
            width: "100%",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "7px 12px",
            background: "transparent",
            border: "none",
            cursor: "pointer",
            fontSize: 12.5,
            color: "var(--aurora-fg3)",
            textAlign: "left",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0, flex: 1, overflow: "hidden" }}>
            <Icon
              name="zap"
              size={13.5}
              className={isLive ? "animate-pulse" : undefined}
              style={{
                color: isLive ? "var(--aurora-accent)" : "var(--aurora-warn)",
                flexShrink: 0,
              }}
            />
            <span style={{ fontWeight: 600, color: isLive ? "var(--aurora-accent)" : "var(--aurora-fg2)", whiteSpace: "nowrap" }}>
              {isLive ? t.ask.thinking : t.ask.thinkingDone}
            </span>
            <ThinkingDurationMeta isLive={isLive} charCount={charCount} startedAt={startedAt} />
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 11.5, color: "var(--aurora-fg4)", flexShrink: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 3 }}>
              <span>{expanded ? t.ask.hideThinking : t.ask.showThinking}</span>
              <Icon name={expanded ? "chevron_up" : "chevron_down"} size={13} />
            </div>
          </div>
        </button>
        {/* Still expanded and full width (R-THINKING-FULL), but nothing streamed yet: no empty box with "..." in it,
            the pulsing header says it's thinking; the body appears with the first words */}
        {expanded && hasThought && (
          <div
            ref={scrollContainerRef}
            className="thinking-scroll-content"
            style={{
              width: "100%",
              borderTop: "1px solid color-mix(in srgb, var(--aurora-border) 85%, transparent)",
              padding: "11px 14px",
              background: "var(--aurora-thinking-bg)",
              fontSize: 14,
              lineHeight: 1.65,
              color: "var(--aurora-fg2)",
              overflowWrap: "anywhere",
              wordBreak: "break-word",
              maxWidth: "100%",
            }}
          >
            <div className="max-w-none w-full" style={{ opacity: 0.95, width: "100%", maxWidth: "100%" }}>
              <MarkdownViewer content={thinking} isStreaming={Boolean(isLive)} />
            </div>
          </div>
        )}
      </div>
    </>
  );
});
