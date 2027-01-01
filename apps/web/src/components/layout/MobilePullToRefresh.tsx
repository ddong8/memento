"use client";

import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/aurora/Icon";
import { triggerHaptic } from "@/lib/haptics";

export const SOFT_REFRESH_EVENT = "memento:soft-refresh";

export interface SoftRefreshEventDetail {
  pathname: string;
  register: (task: Promise<unknown>) => void;
}

const PULL_TRIGGER_PX = 64;
const MAX_VISUAL_PULL_PX = 84;

/** Rubber-band damping curve so pulling down feels tactile like native iOS UIRefreshControl. */
export function computeRubberBandPull(rawDy: number): number {
  if (!Number.isFinite(rawDy) || rawDy <= 0) return 0;
  return Math.min(MAX_VISUAL_PULL_PX, Math.round(rawDy * 0.48));
}

function isMobileTouchSurface(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof document !== "undefined" && document.documentElement?.getAttribute("data-client") === "mobile") {
    return true;
  }
  if (window.innerWidth < 768) return true;
  if (typeof window.matchMedia === "function") {
    try {
      return window.matchMedia("(pointer: coarse)").matches;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * In-page zero-white-flash pull-to-refresh for mobile scroll routes (`/daily`, `/inbox`, `/profile`, etc.).
 * Dispatches `memento:soft-refresh` so active views reload data in place without tearing down
 * `RouteKeepAlive` state or SSE streams (replacing destructive native WebView full-page reloads).
 */
export function MobilePullToRefresh({
  pathname,
  enabled,
  isZh = true,
}: {
  pathname: string;
  enabled: boolean;
  isZh?: boolean;
}) {
  const [phase, setPhase] = useState<"idle" | "pulling" | "ready" | "refreshing">("idle");
  const indicatorRef = useRef<HTMLDivElement | null>(null);
  const stateRef = useRef({
    tracking: false,
    pulling: false,
    refreshing: false,
    startX: 0,
    startY: 0,
    pullPx: 0,
    crossedTrigger: false,
  });

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;

    const applyIndicator = (px: number, visible: boolean, animate: boolean) => {
      const el = indicatorRef.current;
      if (!el) return;
      el.style.transition = animate ? "transform 220ms cubic-bezier(0.22, 1, 0.36, 1), opacity 180ms ease" : "none";
      el.style.transform = `translate3d(-50%, ${visible ? Math.max(8, px - 12) : -48}px, 0)`;
      el.style.opacity = visible ? String(Math.min(1, Math.max(0.25, px / 44))) : "0";
    };

    const onTouchStart = (e: TouchEvent) => {
      const s = stateRef.current;
      if (s.refreshing || e.touches.length !== 1 || !isMobileTouchSurface()) return;
      if (document.documentElement?.getAttribute("data-overlay") === "1") return;
      if (window.scrollY > 1) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest?.("input, textarea, select, [data-no-pull-refresh], [role='dialog']")) return;
      const t = e.touches[0]!;
      s.tracking = true;
      s.pulling = false;
      s.startX = t.clientX;
      s.startY = t.clientY;
      s.pullPx = 0;
      s.crossedTrigger = false;
    };

    const onTouchMove = (e: TouchEvent) => {
      const s = stateRef.current;
      if (!s.tracking || s.refreshing || e.touches.length !== 1) return;
      if (window.scrollY > 1) {
        s.tracking = false;
        if (s.pulling) {
          s.pulling = false;
          applyIndicator(0, false, true);
          setPhase("idle");
        }
        return;
      }
      const t = e.touches[0]!;
      const dy = t.clientY - s.startY;
      const dx = t.clientX - s.startX;
      if (!s.pulling) {
        if (dy < 8) return;
        if (Math.abs(dx) > dy * 0.85) {
          s.tracking = false;
          return;
        }
        s.pulling = true;
        setPhase("pulling");
      }
      const visualPull = computeRubberBandPull(dy);
      s.pullPx = visualPull;
      applyIndicator(visualPull, visualPull > 4, false);
      const readyNow = visualPull >= PULL_TRIGGER_PX * 0.75;
      if (readyNow !== s.crossedTrigger) {
        s.crossedTrigger = readyNow;
        if (readyNow) triggerHaptic("selection");
        setPhase(readyNow ? "ready" : "pulling");
      }
    };

    const finishPull = (cancelled: boolean) => {
      const s = stateRef.current;
      if (!s.tracking) return;
      const shouldRefresh = !cancelled && s.pulling && s.crossedTrigger;
      s.tracking = false;
      s.pulling = false;
      s.crossedTrigger = false;

      if (!shouldRefresh) {
        s.pullPx = 0;
        applyIndicator(0, false, true);
        setPhase("idle");
        return;
      }

      s.refreshing = true;
      setPhase("refreshing");
      triggerHaptic("light");
      applyIndicator(54, true, true);

      const pendingTasks: Promise<unknown>[] = [];
      const detail: SoftRefreshEventDetail = {
        pathname,
        register: (task) => {
          pendingTasks.push(task);
        },
      };
      window.dispatchEvent(new CustomEvent<SoftRefreshEventDetail>(SOFT_REFRESH_EVENT, { detail }));

      const minVisualMs = new Promise<void>((r) => window.setTimeout(r, 380));
      const maxWaitMs = new Promise<void>((r) => window.setTimeout(r, 1500));
      const dataDone =
        pendingTasks.length > 0
          ? Promise.allSettled(pendingTasks).then(() => undefined)
          : Promise.resolve();

      void Promise.all([minVisualMs, Promise.race([dataDone, maxWaitMs])]).finally(() => {
        s.refreshing = false;
        s.pullPx = 0;
        applyIndicator(0, false, true);
        setPhase("idle");
      });
    };

    const onTouchEnd = () => finishPull(false);
    const onTouchCancel = () => finishPull(true);

    window.addEventListener("touchstart", onTouchStart, { passive: true });
    window.addEventListener("touchmove", onTouchMove, { passive: true });
    window.addEventListener("touchend", onTouchEnd, { passive: true });
    window.addEventListener("touchcancel", onTouchCancel, { passive: true });
    return () => {
      window.removeEventListener("touchstart", onTouchStart);
      window.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("touchend", onTouchEnd);
      window.removeEventListener("touchcancel", onTouchCancel);
    };
  }, [enabled, pathname]);

  if (!enabled) return null;

  const label =
    phase === "refreshing"
      ? isZh
        ? "正在刷新…"
        : "Refreshing…"
      : phase === "ready"
        ? isZh
          ? "松开刷新"
          : "Release to refresh"
        : isZh
          ? "下拉刷新"
          : "Pull to refresh";

  return (
    <div
      ref={indicatorRef}
      aria-live="polite"
      data-testid="mobile-soft-pull-refresh"
      style={{
        position: "fixed",
        top: "calc(env(safe-area-inset-top, 0px) + 46px)",
        left: "50%",
        transform: "translate3d(-50%, -48px, 0)",
        opacity: 0,
        pointerEvents: "none",
        zIndex: 45,
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        padding: "6px 12px",
        borderRadius: 999,
        background: "var(--aurora-surface-solid)",
        border: "1px solid var(--aurora-border-strong)",
        boxShadow: "0 6px 20px rgba(0, 0, 0, 0.14)",
        color: "var(--aurora-fg2)",
        fontSize: 12,
        fontWeight: 500,
        whiteSpace: "nowrap",
      }}
    >
      <Icon
        name="refresh"
        size={13}
        className={phase === "refreshing" ? "animate-spin" : undefined}
        style={{
          color: phase === "ready" || phase === "refreshing" ? "var(--aurora-accent)" : "var(--aurora-fg3)",
          transform: phase === "ready" ? "rotate(180deg)" : undefined,
          transition: "transform 160ms ease",
        }}
      />
      <span>{label}</span>
    </div>
  );
}
