"use client";

import { Icon } from "@/components/aurora/Icon";
import { Btn, Glass } from "@/components/aurora/primitives";
import { InlineMarkdown } from "@/components/ui/InlineMarkdown";
import { logWebDiag } from "@/lib/diag-log";
import { fmt, useI18n } from "@/lib/i18n";
import {
  getRulePriority,
  SANDBOX_PRESETS,
  type PersonaSection,
  type RulePriority,
} from "@/lib/persona/sections";
import type { PersonaBusyKind, PersonaPriorityCounts, TriggerSynapseFn } from "./types";

interface PersonaRulesTabProps {
  priorityFilter: RulePriority;
  onChangePriorityFilter: (next: RulePriority) => void;
  priorityCounts: PersonaPriorityCounts;
  displayedSections: PersonaSection[];
  selectedRuleKey: string | null;
  searchQuery: string;
  onClearSearch: () => void;
  isAddingItem: boolean;
  setIsAddingItem: (v: boolean) => void;
  newItemText: string;
  setNewItemText: (v: string) => void;
  busy: PersonaBusyKind;
  onAddItem: (sectionTitle: string, itemText: string) => Promise<void>;
  onDeleteItem: (sectionTitle: string, itemIdx: number) => Promise<void>;
  onTriggerSynapse: TriggerSynapseFn;
  onNotify: (msg: string) => void;
  onRunRedlinePreset: (prompt: string, scenario: string) => void;
}

export function PersonaRulesTab({
  priorityFilter,
  onChangePriorityFilter,
  priorityCounts,
  displayedSections,
  selectedRuleKey,
  searchQuery,
  onClearSearch,
  isAddingItem,
  setIsAddingItem,
  newItemText,
  setNewItemText,
  busy,
  onAddItem,
  onDeleteItem,
  onTriggerSynapse,
  onNotify,
  onRunRedlinePreset,
}: PersonaRulesTabProps) {
  const { t } = useI18n();
  const p = t.persona;

  const poseByDim = (dim: string) => {
    if (dim === "brain") return p.poseBrain;
    if (dim === "communication") return p.poseCommunication;
    if (dim === "tech") return p.poseTech;
    if (dim === "execution") return p.poseExecution;
    return p.poseProject;
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5 text-[11px]">
        <button
          type="button"
          onClick={() => onChangePriorityFilter("ALL")}
          className={`px-2.5 py-1 rounded-lg font-mono transition-[background-color,border-color,color] duration-150 border shrink-0 whitespace-nowrap cursor-pointer ${
            priorityFilter === "ALL"
              ? "bg-[var(--aurora-chip)] text-[var(--aurora-fg1)] border-[var(--aurora-border-strong)] font-bold shadow-2xs"
              : "bg-[var(--aurora-surface-solid)] border-[var(--aurora-border)] text-[var(--aurora-fg3)]"
          }`}
        >
          {fmt(p.filterAll, { count: priorityCounts.total })}
        </button>
        <button
          type="button"
          onClick={() => onChangePriorityFilter("P0")}
          className={`px-2.5 py-1 rounded-lg font-mono transition-[background-color,border-color,color] duration-150 flex items-center gap-1.5 border shrink-0 whitespace-nowrap cursor-pointer ${
            priorityFilter === "P0"
              ? "bg-[var(--aurora-danger-soft)] text-[var(--aurora-danger)] border-[var(--aurora-danger)]/50 font-bold shadow-2xs"
              : "bg-[var(--aurora-surface-solid)] border-[var(--aurora-border)] text-[var(--aurora-danger)]/85"
          }`}
        >
          <span className="w-1.5 h-1.5 rounded-full bg-[var(--aurora-danger)]" />
          <span>{fmt(p.filterP0, { count: priorityCounts.p0 })}</span>
        </button>
        <button
          type="button"
          onClick={() => onChangePriorityFilter("P1")}
          className={`px-2.5 py-1 rounded-lg font-mono transition-[background-color,border-color,color] duration-150 flex items-center gap-1.5 border shrink-0 whitespace-nowrap cursor-pointer ${
            priorityFilter === "P1"
              ? "bg-[var(--aurora-warn-soft)] text-[var(--aurora-warn)] border-[var(--aurora-warn)]/50 font-bold shadow-2xs"
              : "bg-[var(--aurora-surface-solid)] border-[var(--aurora-border)] text-[var(--aurora-warn)]/85"
          }`}
        >
          <span>{fmt(p.filterP1, { count: priorityCounts.p1 })}</span>
        </button>
        <button
          type="button"
          onClick={() => onChangePriorityFilter("P2")}
          className={`px-2.5 py-1 rounded-lg font-mono transition-[background-color,border-color,color] duration-150 flex items-center gap-1.5 border shrink-0 whitespace-nowrap cursor-pointer ${
            priorityFilter === "P2"
              ? "bg-[var(--aurora-success-soft)] text-[var(--aurora-success)] border-[var(--aurora-success)]/50 font-bold shadow-2xs"
              : "bg-[var(--aurora-surface-solid)] border-[var(--aurora-border)] text-[var(--aurora-success)]/85"
          }`}
        >
          <span>{fmt(p.filterP2, { count: priorityCounts.p2 })}</span>
        </button>
        <button
          type="button"
          onClick={() =>
            onRunRedlinePreset(SANDBOX_PRESETS[0].prompt, SANDBOX_PRESETS[0].scenario)
          }
          className="ml-auto text-[11px] font-mono px-2.5 py-1 rounded-lg bg-[var(--aurora-surface-solid)] hover:bg-[var(--aurora-danger-soft)] text-[var(--aurora-danger)] border border-[var(--aurora-danger)]/35 flex items-center gap-1.5 shrink-0 whitespace-nowrap cursor-pointer"
        >
          <span className="w-1.5 h-1.5 rounded-full bg-[var(--aurora-danger)]" />
          <span>{p.verifyRedline}</span>
        </button>
      </div>

      {displayedSections.length > 0 ? (
        displayedSections.map((sec, secIdx) => (
          <div
            key={secIdx}
            className="p-3.5 rounded-2xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] shadow-2xs transition-[border-color,box-shadow] duration-150 hover:border-[var(--aurora-border-strong)]"
          >
            <div className="flex items-center justify-between gap-2 flex-wrap pb-2 mb-2 border-b border-[var(--aurora-border)]">
              <div className="flex items-center gap-2 min-w-0">
                <div
                  className="w-6 h-6 rounded-lg flex items-center justify-center shadow-xs shrink-0"
                  style={{ backgroundColor: `color-mix(in srgb, ${sec.accent} 12%, transparent)`, color: sec.accent }}
                >
                  <Icon name={sec.icon} size={13} />
                </div>
                <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                  <h3 className="text-xs font-bold text-[var(--aurora-fg1)] tracking-tight truncate">
                    {sec.title}
                  </h3>
                  <span
                    className="text-[11px] font-mono px-1.5 py-0.5 rounded-full font-medium"
                    style={{ backgroundColor: `color-mix(in srgb, ${sec.accent} 12%, transparent)`, color: sec.accent }}
                  >
                    {sec.badge}
                  </span>
                  <span
                    className="text-[11px] font-mono px-2 py-0.5 rounded-full border border-[var(--aurora-border)] hidden sm:inline-flex items-center gap-1"
                    style={{ backgroundColor: `color-mix(in srgb, ${sec.accent} 9%, transparent)`, color: sec.accent }}
                  >
                    <span>{p.posePrefix}</span>
                    <strong className="font-semibold">{poseByDim(sec.dimension)}</strong>
                  </span>
                </div>
              </div>

              <div className="flex items-center gap-1.5">
                <span className="text-[11px] font-mono px-1.5 py-0.5 rounded-full bg-[var(--aurora-chip)] text-[var(--aurora-fg3)] font-semibold">
                  {fmt(p.sectionCount, { count: sec.items.length })}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setIsAddingItem(true);
                    setNewItemText("");
                  }}
                  className="text-[11px] font-medium text-[var(--aurora-accent)] hover:underline flex items-center gap-0.5 cursor-pointer"
                >
                  <span>{p.addRuleBtn}</span>
                </button>
              </div>
            </div>

            {isAddingItem && (
              <div className="mb-2.5 p-2 rounded-xl bg-[var(--aurora-chip)] border border-[var(--aurora-accent)] flex flex-col sm:flex-row gap-2 memento-fade-in">
                <input
                  type="text"
                  value={newItemText}
                  onChange={(e) => setNewItemText(e.target.value)}
                  placeholder={fmt(p.addRulePlaceholder, { title: sec.title })}
                  className="flex-1 text-[16px] sm:text-xs px-2.5 py-1.5 rounded-lg bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-[var(--aurora-fg1)] focus:outline-hidden focus:border-[var(--aurora-accent)]"
                  autoFocus
                />
                <div className="flex items-center gap-1 justify-end">
                  <Btn
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setIsAddingItem(false);
                      setNewItemText("");
                    }}
                  >
                    {p.cancel}
                  </Btn>
                  <Btn
                    size="sm"
                    icon="check"
                    onClick={() => void onAddItem(sec.title, newItemText)}
                    disabled={!newItemText.trim() || busy !== null}
                  >
                    {p.saveBtn}
                  </Btn>
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 xl:grid-cols-2 gap-2">
              {sec.items.map((item, itemIdx) => {
                const isSelected = selectedRuleKey === item;
                const priority = getRulePriority(item, sec.dimension);
                const isP0 = priority === "P0";
                const isP1 = priority === "P1";
                const priorityBorderColor = isSelected
                  ? "var(--aurora-accent)"
                  : isP0
                    ? "var(--aurora-danger)"
                    : isP1
                      ? "var(--aurora-warn)"
                      : sec.accent;

                return (
                  <div
                    key={itemIdx}
                    onClick={() => onTriggerSynapse(item, sec.dimension, isP0 ? "intercepted" : "pass")}
                    className={`group p-2.5 rounded-xl border transition-[background-color,border-color,box-shadow] duration-150 cursor-pointer flex flex-col gap-1.5 text-xs leading-relaxed relative overflow-hidden min-w-0 ${
                      isSelected
                        ? "bg-[var(--aurora-chip)] border-[var(--aurora-accent)] shadow-sm ring-1 ring-[var(--aurora-accent)]/30"
                        : "bg-[var(--aurora-surface)] border-[var(--aurora-border)] hover:border-[var(--aurora-border-strong)] hover:bg-[var(--aurora-chip)]/50"
                    }`}
                    style={{
                      borderLeftWidth: 3,
                      borderLeftColor: priorityBorderColor,
                    }}
                  >
                    <div className="flex items-center justify-between gap-2 min-w-0">
                      <div className="flex items-center gap-1.5 shrink-0">
                        <span className="font-mono text-[11px] font-bold text-[var(--aurora-fg4)]">
                          {itemIdx + 1})
                        </span>
                        {isP0 ? (
                          <span className="text-[11px] font-mono font-bold px-1.5 py-0.5 rounded-md bg-[var(--aurora-danger-soft)] text-[var(--aurora-danger)] border border-[var(--aurora-danger)]/30 leading-none">
                            {p.badgeP0}
                          </span>
                        ) : isP1 ? (
                          <span className="text-[11px] font-mono font-bold px-1.5 py-0.5 rounded-md bg-[var(--aurora-warn-soft)] text-[var(--aurora-warn)] border border-[var(--aurora-warn)]/30 leading-none">
                            {p.badgeP1}
                          </span>
                        ) : (
                          <span className="text-[11px] font-mono font-medium px-1.5 py-0.5 rounded-md bg-[var(--aurora-success-soft)] text-[var(--aurora-success)] border border-[var(--aurora-success)]/30 leading-none">
                            {p.badgeP2}
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onTriggerSynapse(item, sec.dimension, isP0 ? "intercepted" : "pass");
                          }}
                          className="px-2 py-1 min-h-[28px] rounded-md text-[11px] font-mono font-medium flex items-center gap-0.5 text-[var(--aurora-accent)] bg-[var(--aurora-accent)]/10 hover:bg-[var(--aurora-accent)]/20 transition-colors border border-[var(--aurora-accent)]/30 cursor-pointer"
                          aria-label={p.link3DAria}
                        >
                          <span>{p.link3D}</span>
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void navigator.clipboard.writeText(item).catch((err) => {
                              logWebDiag("persona.rule_copy_failed", err);
                            });
                            onNotify(p.ruleCopiedNotice);
                          }}
                          className="memento-touch-target inline-flex items-center justify-center min-h-[28px] min-w-[28px] rounded-md text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors cursor-pointer"
                          aria-label={p.copyShortAria}
                        >
                          <Icon name="copy" size={12} />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void onDeleteItem(sec.title, itemIdx);
                          }}
                          className="memento-touch-target inline-flex items-center justify-center min-h-[28px] min-w-[28px] rounded-md text-[var(--aurora-fg3)] hover:text-[var(--aurora-danger)] hover:bg-[var(--aurora-danger-soft)] opacity-70 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 transition-opacity cursor-pointer"
                          aria-label={p.deleteRuleAria}
                        >
                          <Icon name="trash" size={12} />
                        </button>
                      </div>
                    </div>

                    <div className="font-normal text-[13px] sm:text-xs text-[var(--aurora-fg1)] select-text break-words leading-relaxed">
                      <InlineMarkdown text={item} />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ))
      ) : (
        <Glass padding={20} radius={16} className="text-center text-xs text-[var(--aurora-fg3)] space-y-1.5">
          <div>{p.noMatchingRules}</div>
          {searchQuery && (
            <button
              type="button"
              onClick={onClearSearch}
              className="text-xs text-[var(--aurora-accent)] hover:underline font-medium cursor-pointer"
            >
              {p.clearFilter}
            </button>
          )}
        </Glass>
      )}
    </div>
  );
}
