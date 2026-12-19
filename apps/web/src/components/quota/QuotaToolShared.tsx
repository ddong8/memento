"use client";

import { Icon } from "@/components/aurora/Icon";

export function ActiveInChatBadge({ active, label }: { active: boolean; label: string }) {
  if (!active) return null;
  return (
    <span
      className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
      style={{
        background: "var(--aurora-accent-soft)",
        color: "var(--aurora-accent)",
        border: "1px solid var(--aurora-accent-border)",
      }}
    >
      <span className="w-1.5 h-1.5 rounded-full bg-[var(--aurora-accent)] animate-pulse shrink-0" />
      {label}
    </span>
  );
}

export function QuotaToolErrorAlert({ message }: { message: string }) {
  return (
    <div
      style={{
        fontSize: 12,
        color: "#EF4444",
        background: "rgba(239, 68, 68, 0.08)",
        padding: "8px 12px",
        borderRadius: 8,
        border: "1px solid rgba(239, 68, 68, 0.2)",
      }}
    >
      {message}
    </div>
  );
}

export function QuotaModelsToggleButton({
  expanded,
  label,
  onToggle,
}: {
  expanded: boolean;
  label: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      style={{
        background: "transparent",
        border: "none",
        padding: 0,
        cursor: "pointer",
        fontSize: 11.5,
        color: "var(--aurora-accent)",
        display: "inline-flex",
        alignItems: "center",
        gap: 4,
      }}
    >
      <span>{label}</span>
      <Icon name={expanded ? "chevron_up" : "chevron_down"} size={12} />
    </button>
  );
}
