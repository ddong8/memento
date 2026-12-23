"use client";

import { useState } from "react";
import { Icon } from "@/components/aurora/Icon";
import { InlineMarkdown } from "@/components/ui/InlineMarkdown";
import type { PersonaDimension } from "@/components/persona/DigitalTwinAvatar3D";
import type { DailyDate } from "@/lib/api-client";
import { logWebDiag } from "@/lib/diag-log";
import { fmt, useI18n } from "@/lib/i18n";
import type { PersonaSection } from "@/lib/persona/sections";
import type { TriggerSynapseFn } from "./types";

interface PersonaStageOverlayProps {
  activeDimension: PersonaDimension;
  activeSection: PersonaSection | null;
  dailyHistory: DailyDate[];
  onClose: () => void;
  onOpenEditor: () => void;
  onTriggerSynapse: TriggerSynapseFn;
}

export function PersonaStageOverlay({
  activeDimension,
  activeSection,
  dailyHistory,
  onClose,
  onOpenEditor,
  onTriggerSynapse,
}: PersonaStageOverlayProps) {
  const { t } = useI18n();
  const p = t.persona;
  const [copiedRuleIndex, setCopiedRuleIndex] = useState<number | null>(null);

  if (activeDimension === "all") return null;

  const handleCopyRule = (ruleText: string, idx: number) => {
    void navigator.clipboard.writeText(ruleText).catch((err) => {
      logWebDiag("persona.overlay_copy_rule_failed", err);
    });
    setCopiedRuleIndex(idx);
    setTimeout(() => setCopiedRuleIndex(null), 2000);
  };

  const titleByDim: Record<string, string> = {
    brain: p.overlayTitleBrain,
    communication: p.overlayTitleCommunication,
    tech: p.overlayTitleTech,
    execution: p.overlayTitleExecution,
    project: p.overlayTitleProject,
    evolution: p.overlayTitleEvolution,
  };

  return (
    <>
      <div
        onClick={onClose}
        className="sm:hidden absolute inset-0 z-25 bg-black/50 memento-backdrop-scrim memento-fade-in"
      />
      <div
        onTouchStart={(e) => e.stopPropagation()}
        className="absolute z-30 max-sm:inset-x-2 max-sm:bottom-14 max-sm:max-h-[66dvh] sm:top-14 sm:right-3 sm:bottom-14 sm:w-[380px] xl:w-[440px] flex flex-col pointer-events-auto bg-[var(--aurora-surface-solid)]/96 backdrop-blur-xl border border-[var(--aurora-border-strong)] rounded-2xl shadow-2xl overflow-hidden memento-slide-in-right"
      >
        <div className="w-10 h-1 rounded-full bg-[var(--aurora-border-strong)] mx-auto my-1.5 sm:hidden shrink-0" />

        <div className="p-3.5 border-b border-[var(--aurora-border)] bg-[var(--aurora-surface-mute)] flex items-start justify-between gap-2 shrink-0">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span
                className="text-[11px] font-mono px-2 py-0.5 rounded-full font-bold uppercase"
                style={{
                  backgroundColor:
                    activeDimension === "brain"
                      ? "var(--aurora-danger-soft)"
                      : "var(--aurora-accent-soft)",
                  color:
                    activeDimension === "brain"
                      ? "var(--aurora-danger)"
                      : "var(--aurora-accent)",
                  border: `1px solid ${
                    activeDimension === "brain"
                      ? "color-mix(in srgb, var(--aurora-danger) 35%, transparent)"
                      : "color-mix(in srgb, var(--aurora-accent) 35%, transparent)"
                  }`,
                }}
              >
                {activeDimension === "brain" ? p.overlayBadgeP0 : p.overlayBadgeBaseline}
              </span>
              <span className="text-[11px] font-mono text-[var(--aurora-fg3)] px-1.5 py-0.5 rounded bg-[var(--aurora-chip)]">
                {activeSection
                  ? fmt(p.overlayRulesCount, { count: activeSection.items.length })
                  : activeDimension === "evolution"
                    ? fmt(p.overlayRoundsCount, { count: dailyHistory.length })
                    : ""}
              </span>
            </div>
            <h3 className="text-sm font-bold text-[var(--aurora-fg1)] truncate tracking-tight flex items-center gap-1.5">
              <span>{titleByDim[activeDimension] || ""}</span>
            </h3>
            <p className="text-[11.5px] text-[var(--aurora-fg3)] truncate">{p.overlayHint}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--aurora-chip)] hover:bg-[var(--aurora-border)] text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] transition-colors shrink-0 cursor-pointer"
            aria-label={p.overlayCloseAria}
          >
            <Icon name="close" size={14} />
          </button>
        </div>

        <div className="px-3.5 py-1.5 bg-[var(--aurora-surface)] border-b border-[var(--aurora-border)] flex items-center justify-between text-[11px] font-mono shrink-0">
          <span className="text-[var(--aurora-fg2)] flex items-center gap-1.5">
            <span className="w-1.5 h-1.5 rounded-full bg-[var(--aurora-success)]" />
            {p.overlaySynced5}
          </span>
          <span className="text-[var(--aurora-fg4)]">{p.overlayClickHint}</span>
        </div>

        <div
          className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-3 space-y-2 custom-scrollbar text-xs"
          style={{ WebkitOverflowScrolling: "touch" }}
        >
          {activeSection &&
            activeSection.items.map((rule, idx) => (
              <div
                key={idx}
                onClick={() => onTriggerSynapse(rule, activeDimension)}
                className="group p-2.5 rounded-xl bg-[var(--aurora-surface)] hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] hover:border-[var(--aurora-accent)] cursor-pointer transition-[background-color,border-color,transform] duration-150 active:scale-[0.99] space-y-1"
              >
                <div className="flex items-center justify-between text-[11px] font-mono text-[var(--aurora-fg3)]">
                  <span className="flex items-center gap-1.5">
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        activeDimension === "brain"
                          ? "bg-[var(--aurora-danger)]"
                          : "bg-[var(--aurora-accent)]"
                      }`}
                    />
                    <span className="font-semibold text-[var(--aurora-fg2)]">
                      {activeDimension === "brain" ? `P0-${idx + 1}` : `RULE-${idx + 1}`}
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleCopyRule(rule, idx);
                    }}
                    className="memento-touch-target opacity-70 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 hover:text-[var(--aurora-accent)] px-2 py-1 min-h-[28px] rounded-md hover:bg-[var(--aurora-surface-solid)] transition-[opacity,background-color,color] duration-150 cursor-pointer"
                    aria-label={p.copyRuleAria}
                  >
                    <span className="text-[11px] font-mono text-[var(--aurora-fg2)]">
                      {copiedRuleIndex === idx ? p.copied : p.copy}
                    </span>
                  </button>
                </div>
                <p className="text-xs text-[var(--aurora-fg1)] leading-relaxed break-words">
                  <InlineMarkdown text={rule} />
                </p>
              </div>
            ))}

          {activeDimension === "evolution" && (
            <div className="space-y-2">
              {dailyHistory.map((item, idx) => (
                <div
                  key={idx}
                  onClick={() =>
                    onTriggerSynapse(
                      fmt(p.overlayEvoSynapse, { date: item.date, count: item.document_count }),
                      "evolution",
                    )
                  }
                  className="p-2.5 rounded-xl bg-[var(--aurora-surface)] hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] cursor-pointer transition-[background-color,border-color] duration-150"
                >
                  <div
                    className="flex items-center justify-between text-[11px] font-mono"
                    style={{ color: "var(--aurora-warn)" }}
                  >
                    <span>{item.date}</span>
                    <span>+{item.document_count} EXP</span>
                  </div>
                  <p className="text-xs text-[var(--aurora-fg1)] mt-1">
                    {item.tools && item.tools.length > 0
                      ? fmt(p.overlaySyncedEnds, { tools: item.tools.join(" · ") })
                      : fmt(p.overlayEvoFallback, { count: item.document_count })}
                  </p>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="p-2.5 bg-[var(--aurora-surface-mute)] border-t border-[var(--aurora-border)] flex items-center justify-between gap-2 shrink-0">
          <div className="text-[11px] font-mono text-[var(--aurora-fg3)]">{p.overlayFooterHint}</div>
          <button
            type="button"
            onClick={onOpenEditor}
            className="px-3 py-1.5 rounded-xl text-xs font-semibold bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] hover:bg-[var(--aurora-send-bg-hover)] transition-[background-color,transform,box-shadow] duration-150 active:scale-[0.98] flex items-center gap-1 shadow-sm cursor-pointer"
          >
            <Icon name="edit" size={12} />
            <span>{p.openInEditor}</span>
          </button>
        </div>
      </div>
    </>
  );
}
