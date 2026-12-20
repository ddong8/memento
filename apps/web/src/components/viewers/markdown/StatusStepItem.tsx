"use client";

import { Children, cloneElement, isValidElement, type ComponentProps, type ReactNode } from "react";
import type { ExtraProps } from "react-markdown";
import { Icon, type IconName } from "@/components/aurora/Icon";
import type { Translations } from "@/lib/i18n/zh-CN";
import { STATUS_BLOCKQUOTE_RE, extractPlainText } from "./normalize";

const ICON_ZAP = "\u26A1";
const ICON_CLOCK = "\u23F3";
const ICON_CHECK = "\u2705";
const ICON_STOP = "\u23F9";
const ICON_EMPTY = "\u{1F233}";
const ICON_FAIL = "\u274C";

export function StatusStepItem({ icon, text, isStreaming = false }: { icon: string; text: string; isStreaming?: boolean }) {
  let iconName: IconName = "info";
  let fgColor = "var(--aurora-fg2)";
  let bgColor = "var(--aurora-chip)";
  let borderColor = "var(--aurora-border)";
  let iconColor = "var(--aurora-fg3)";
  let pulse = false;

  if (icon === ICON_ZAP) {
    iconName = "zap";
    fgColor = "var(--aurora-warn)";
    bgColor = "var(--aurora-warn-soft)";
    borderColor = "color-mix(in srgb, var(--aurora-warn) 30%, transparent)";
    iconColor = "var(--aurora-warn)";
  } else if (icon === ICON_CLOCK) {
    iconName = "clock";
    fgColor = "var(--aurora-info)";
    bgColor = "var(--aurora-info-soft)";
    borderColor = "color-mix(in srgb, var(--aurora-info) 30%, transparent)";
    iconColor = "var(--aurora-info)";
    pulse = isStreaming;
  } else if (icon === ICON_CHECK) {
    iconName = "check";
    fgColor = "var(--aurora-success)";
    bgColor = "var(--aurora-success-soft)";
    borderColor = "color-mix(in srgb, var(--aurora-success) 30%, transparent)";
    iconColor = "var(--aurora-success)";
  } else if (icon.startsWith(ICON_STOP) || icon === ICON_EMPTY) {
    iconName = "stop";
    fgColor = "var(--aurora-fg2)";
    bgColor = "var(--aurora-chip)";
    borderColor = "var(--aurora-border-strong)";
    iconColor = "var(--aurora-fg3)";
  } else if (icon === ICON_FAIL) {
    iconName = "alert";
    fgColor = "var(--aurora-danger)";
    bgColor = "var(--aurora-danger-soft)";
    borderColor = "color-mix(in srgb, var(--aurora-danger) 30%, transparent)";
    iconColor = "var(--aurora-danger)";
  }

  return (
    <div className="not-prose my-1.5 flex items-center">
      <div
        className="inline-flex items-center gap-2 px-2.5 py-1 rounded-md border text-xs font-mono max-w-full shadow-xs select-none"
        style={{
          color: fgColor,
          background: bgColor,
          borderColor,
        }}
      >
        <span
          className={`shrink-0 inline-flex items-center ${pulse ? "animate-pulse" : ""}`}
          style={{ color: iconColor }}
        >
          <Icon name={iconName} size={13} />
        </span>
        <span className="truncate max-w-[620px] font-medium leading-relaxed">{text}</span>
      </div>
    </div>
  );
}

type AlertKind = "NOTE" | "TIP" | "IMPORTANT" | "WARNING" | "CAUTION";
const ALERT_MARKER_RE = /^\s*\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*\n?/i;

function stripFirstAlertMarker(nodes: ReactNode): { node: ReactNode; stripped: boolean } {
  let stripped = false;
  const cleaned = Children.map(nodes, (child) => {
    if (stripped || child == null) return child;
    if (typeof child === "string") {
      if (ALERT_MARKER_RE.test(child)) {
        stripped = true;
        return child.replace(ALERT_MARKER_RE, "");
      }
      return child;
    }
    if (isValidElement<{ children?: ReactNode }>(child) && child.props?.children != null) {
      const inner = stripFirstAlertMarker(child.props.children);
      if (inner.stripped) {
        stripped = true;
        const remaining = extractPlainText(inner.node).trim();
        if (!remaining && Children.count(inner.node) <= 1) {
          return null;
        }
        return cloneElement(child, undefined, inner.node);
      }
    }
    return child;
  });
  return { node: cleaned, stripped };
}

export function MarkdownBlockquote({
  children,
  m,
  compactText,
  inheritFontSize,
  ...props
}: ComponentProps<"blockquote"> &
  ExtraProps & {
    m: Translations["markdown"];
    compactText: boolean;
    inheritFontSize: boolean;
  }) {
  const { node: _node, ...rest } = props;
  void _node;
  const text = extractPlainText(children).trim();
  // 如果引用块内部实际上是执行状态或进度提示，直接展开子元素，不再嵌套大块引用框
  if (STATUS_BLOCKQUOTE_RE.test(text)) {
    return <div className="my-1">{children}</div>;
  }

  const alertMatch = text.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\s|$)/i);
  if (alertMatch) {
    const kind = alertMatch[1]!.toUpperCase() as AlertKind;
    const alertStyles: Record<
      AlertKind,
      { label: string; icon: "file_text" | "sparkles" | "zap" | "alert"; accent: string; bg: string; border: string }
    > = {
      NOTE: {
        label: m.alertNote,
        icon: "file_text",
        accent: "var(--aurora-info, #2563EB)",
        bg: "var(--aurora-info-soft, rgba(37, 99, 235, 0.08))",
        border: "color-mix(in srgb, var(--aurora-info, #2563EB) 30%, transparent)",
      },
      TIP: {
        label: m.alertTip,
        icon: "sparkles",
        accent: "var(--aurora-success, #059669)",
        bg: "var(--aurora-success-soft, rgba(5, 150, 105, 0.08))",
        border: "color-mix(in srgb, var(--aurora-success, #059669) 30%, transparent)",
      },
      IMPORTANT: {
        label: m.alertImportant,
        icon: "zap",
        accent: "var(--aurora-accent, #2563EB)",
        bg: "var(--aurora-accent-soft, rgba(37, 99, 235, 0.08))",
        border: "color-mix(in srgb, var(--aurora-accent, #2563EB) 30%, transparent)",
      },
      WARNING: {
        label: m.alertWarning,
        icon: "alert",
        accent: "var(--aurora-warn, #B45309)",
        bg: "var(--aurora-warn-soft, rgba(217, 119, 6, 0.10))",
        border: "color-mix(in srgb, var(--aurora-warn, #B45309) 32%, transparent)",
      },
      CAUTION: {
        label: m.alertCaution,
        icon: "alert",
        accent: "var(--aurora-danger, #DC2626)",
        bg: "var(--aurora-danger-soft, rgba(220, 38, 38, 0.08))",
        border: "color-mix(in srgb, var(--aurora-danger, #DC2626) 32%, transparent)",
      },
    };
    const cfg = alertStyles[kind];
    const cleanedChildren = stripFirstAlertMarker(children).node;
    return (
      <div
        role="note"
        className={`not-prose w-full box-border my-3 rounded-xl px-3.5 py-2.5 text-[var(--aurora-fg2)] ${
          inheritFontSize ? "text-[1em]" : compactText ? "text-[13px]" : "text-[14px]"
        } leading-relaxed`}
        style={{
          background: cfg.bg,
          border: `1px solid ${cfg.border}`,
          borderLeft: `3.5px solid ${cfg.accent}`,
        }}
      >
        <div className="flex items-center gap-1.5 font-semibold text-xs mb-1" style={{ color: cfg.accent }}>
          <Icon name={cfg.icon} size={13} />
          <span>{cfg.label}</span>
        </div>
        <div className="[&>p]:my-0.5 [&>p:first-child]:mt-0 [&>p:last-child]:mb-0">{cleanedChildren}</div>
      </div>
    );
  }

  return (
    <blockquote
      className="w-full box-border my-2.5 border-l-4 border-[var(--aurora-accent)] bg-[var(--aurora-accent-soft)] px-3.5 py-2 rounded-r-lg text-[var(--aurora-fg2)]"
      {...rest}
    >
      {children}
    </blockquote>
  );
}
