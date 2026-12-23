"use client";

import type { CSSProperties, ReactNode } from "react";
import { Icon, type IconName } from "./Icon";

export interface EmptyStateProps {
  icon?: IconName;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  compact?: boolean;
  className?: string;
  style?: CSSProperties;
}

/**
 * Reusable Apple-calm empty state primitive:
 * matte icon badge + clear heading + concise helper copy + optional action slot.
 * Zero gradients, respects all 3 skins x Light/Dark tokens.
 */
export function EmptyState({
  icon,
  title,
  description,
  action,
  compact = false,
  className = "",
  style,
}: EmptyStateProps) {
  return (
    <div
      className={[
        "flex flex-col items-center justify-center text-center mx-auto",
        compact ? "px-4 py-8 max-w-[320px]" : "px-6 py-12 max-w-[380px]",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
      style={style}
    >
      {icon && (
        <div
          aria-hidden="true"
          className={`flex items-center justify-center rounded-2xl shrink-0 ${
            compact ? "w-10 h-10 mb-3" : "w-12 h-12 mb-3.5"
          }`}
          style={{
            background: "var(--aurora-surface-mute)",
            border: "1px solid var(--aurora-border)",
            boxShadow: "var(--aurora-rim-top)",
            color: "var(--aurora-fg3)",
          }}
        >
          <Icon name={icon} size={compact ? 18 : 21} />
        </div>
      )}
      <div
        className={compact ? "text-[14px] font-semibold leading-snug" : "text-[15px] font-semibold leading-snug"}
        style={{
          color: "var(--aurora-fg1)",
          letterSpacing: "-0.015em",
        }}
      >
        {title}
      </div>
      {description && (
        <p
          className="mt-1.5 mb-0 text-[13px] leading-relaxed"
          style={{
            color: "var(--aurora-fg3)",
            maxWidth: 320,
          }}
        >
          {description}
        </p>
      )}
      {action && (
        <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
          {action}
        </div>
      )}
    </div>
  );
}
