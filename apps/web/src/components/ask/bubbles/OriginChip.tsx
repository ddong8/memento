"use client";

import { Icon } from "@/components/aurora/Icon";
import { originLabel } from "@/lib/ask/turns";

/** Said in the tool's own app: it reached this conversation from the session, not from Memento */
export function OriginChip({ origin }: { origin: string }) {
  const label = originLabel(origin);
  if (!label) return null;
  return (
    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-[var(--aurora-chip)] border border-[var(--aurora-border)]/60 text-[10px] sm:text-[10.5px] text-[var(--aurora-fg2)] whitespace-nowrap shrink-0">
      <Icon name="external_link" size={9.5} />
      <span>{label}</span>
    </span>
  );
}
