"use client";

import { Icon } from "@/components/aurora/Icon";
import { fmt, useI18n } from "@/lib/i18n";
import type { ChapterTab, PersonaEvolutionData, TriggerSynapseFn } from "./types";

interface PersonaPanelTabsBarProps {
  activeTab: ChapterTab;
  chapterTabs: Array<{ id: ChapterTab; label: string; count?: number; color: string }>;
  searchQuery: string;
  onSelectTab: (tab: ChapterTab) => void;
  onSearchChange: (q: string) => void;
  onCollapsePanel: () => void;
  onTriggerSynapse: TriggerSynapseFn;
}

export function PersonaPanelTabsBar({
  activeTab,
  chapterTabs,
  searchQuery,
  onSelectTab,
  onSearchChange,
  onCollapsePanel,
  onTriggerSynapse,
}: PersonaPanelTabsBarProps) {
  const { t } = useI18n();
  const p = t.persona;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-none py-0.5 min-w-0 flex-1">
          {chapterTabs.map((tab) => {
            const isSelected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  onSelectTab(tab.id);
                  if (["brain", "communication", "tech", "execution", "project"].includes(tab.id)) {
                    onTriggerSynapse(fmt(p.focusDimSynapse, { label: tab.label }), tab.id);
                  }
                }}
                className={`px-2.5 py-1.5 rounded-xl text-[11.5px] font-medium transition-[background-color,border-color,color] duration-150 shrink-0 flex items-center gap-1.5 border cursor-pointer ${
                  isSelected
                    ? "shadow-xs font-semibold"
                    : "border-transparent text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)]/70"
                }`}
                style={{
                  backgroundColor: isSelected
                    ? `color-mix(in srgb, ${tab.color} 14%, transparent)`
                    : undefined,
                  borderColor: isSelected
                    ? `color-mix(in srgb, ${tab.color} 38%, transparent)`
                    : undefined,
                  color: isSelected ? tab.color : undefined,
                }}
              >
                <span className="font-sans">{tab.label}</span>
                {tab.count !== undefined && (
                  <span
                    className="text-[11px] font-mono px-1.5 py-0.5 rounded-full font-bold transition-colors leading-none"
                    style={{
                      backgroundColor: isSelected
                        ? `color-mix(in srgb, ${tab.color} 18%, transparent)`
                        : "var(--aurora-chip)",
                      color: isSelected ? tab.color : "var(--aurora-fg3)",
                      border: isSelected
                        ? `1px solid color-mix(in srgb, ${tab.color} 32%, transparent)`
                        : "1px solid var(--aurora-border)",
                    }}
                  >
                    {tab.count}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={onCollapsePanel}
          className="hidden lg:inline-flex items-center justify-center h-8 w-8 rounded-lg text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] transition-colors shadow-2xs shrink-0 cursor-pointer"
          aria-label={p.collapsePanelAria}
        >
          <Icon name="sidebar" size={14} />
        </button>
      </div>

      {["brain", "communication", "tech", "execution", "project", "all"].includes(activeTab) && (
        <div className="relative w-full sm:w-64">
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder={p.filterRulesPlaceholder}
            className="w-full pl-7 pr-8 py-1.5 text-[16px] sm:text-xs rounded-lg bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-[var(--aurora-fg1)] placeholder-[var(--aurora-fg4)] focus:outline-hidden focus:border-[var(--aurora-accent)]"
          />
          <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--aurora-fg4)] pointer-events-none">
            <Icon name="search" size={13} />
          </span>
          {searchQuery && (
            <button
              type="button"
              onClick={() => onSearchChange("")}
              aria-label={p.clearSearchAria}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1.5 text-[var(--aurora-fg4)] hover:text-[var(--aurora-fg1)] cursor-pointer"
            >
              <Icon name="close" size={12} />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function PersonaMobileKpiStrip({
  evolutionData,
  onSparkEvolution,
}: {
  evolutionData: PersonaEvolutionData;
  onSparkEvolution: () => void;
}) {
  const { t } = useI18n();
  const p = t.persona;
  return (
    <div className="grid grid-cols-3 gap-1.5 lg:hidden">
      <div className="px-2 py-2 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-center min-w-0">
        <div className="text-sm font-bold text-[var(--aurora-accent)] font-mono tabular-nums leading-tight">
          Lv.{evolutionData.level}
        </div>
        <div className="text-[11px] text-[var(--aurora-fg3)] truncate mt-0.5">
          {evolutionData.exp}/1000 EXP
        </div>
      </div>
      <div className="px-2 py-2 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-center min-w-0">
        <div className="text-sm font-bold text-[var(--aurora-success)] font-mono tabular-nums leading-tight">
          {fmt(p.kpiMobileDays, { days: evolutionData.activeDays })}
        </div>
        <div className="text-[11px] text-[var(--aurora-fg3)] truncate mt-0.5">
          {fmt(p.kpiMobileToday, { count: evolutionData.todayDocs || 1 })}
        </div>
      </div>
      <button
        type="button"
        onClick={onSparkEvolution}
        className="px-2 py-2 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-center min-w-0 cursor-pointer"
      >
        <div className="text-sm font-bold font-mono leading-tight" style={{ color: "var(--aurora-warn)" }}>
          {p.kpiMobileSync}
        </div>
        <div className="text-[11px] text-[var(--aurora-fg3)] truncate mt-0.5">
          {p.kpiMobileTapResonate}
        </div>
      </button>
    </div>
  );
}
