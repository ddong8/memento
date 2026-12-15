"use client";

import { Icon } from "@/components/aurora/Icon";
import { MementoMark } from "@/components/aurora/MementoMark";
import { Glass } from "@/components/aurora/primitives";
import { useI18n } from "@/lib/i18n";

/** A conversation with nothing in it yet: what this page does and a few questions to start with. */
export function AskEmptyState({ onPick }: { onPick: (question: string) => void }) {
  const { t } = useI18n();
  return (
    <Glass padding="clamp(24px, 4vw, 38px)" radius={18} style={{ textAlign: "center", marginBottom: 20, maxWidth: "100%", minWidth: 0 }}>
      <div className="flex justify-center mb-3.5">
        <MementoMark size={44} radius={12} />
      </div>
      <h3 className="text-[16.5px] font-semibold text-[var(--aurora-fg1)] m-0 mb-1.5 tracking-[-0.02em]">
        {t.ask.title}
      </h3>
      <p className="text-[var(--aurora-fg3)] text-[13.5px] mx-auto mb-5 leading-relaxed max-w-[460px]">
        {t.ask.empty}
      </p>

      {/* Quick command actions */}
      <div className="flex gap-2 justify-center flex-wrap">
        {[
          { label: t.ask.sugGitStatus, icon: "code" as const },
          { label: t.ask.sugPorts, icon: "activity" as const },
          { label: t.ask.sugDevices, icon: "devices" as const },
          { label: t.ask.sugRecentSummary, icon: "sparkles" as const },
        ].map((s, idx) => (
          <button
            key={idx}
            type="button"
            onClick={() => onPick(s.label)}
            className="inline-flex items-center gap-1.5 min-h-[34px] px-3.5 py-1.5 rounded-[10px] bg-[var(--aurora-chip)] border border-[var(--aurora-border)] text-[var(--aurora-fg2)] text-[12.5px] font-medium cursor-pointer transition-colors hover:border-[var(--aurora-accent)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-accent-soft)] active:scale-[0.99]"
          >
            <Icon name={s.icon} size={13.5} style={{ color: "var(--aurora-accent)" }} />
            <span>{s.label}</span>
          </button>
        ))}
      </div>
    </Glass>
  );
}
