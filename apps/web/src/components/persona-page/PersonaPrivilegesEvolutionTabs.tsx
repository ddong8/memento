"use client";

import { Icon } from "@/components/aurora/Icon";
import { Glass } from "@/components/aurora/primitives";
import type { DailyDate } from "@/lib/api-client";
import { fmt, useI18n } from "@/lib/i18n";
import { PRIVILEGE_TIERS } from "@/lib/persona/sections";
import type { PersonaEvolutionData, TriggerSynapseFn } from "./types";

export function PersonaPrivilegesTab({
  evolutionData,
}: {
  evolutionData: PersonaEvolutionData;
}) {
  const { t } = useI18n();
  const p = t.persona;

  return (
    <div className="space-y-3 memento-fade-in">
      <div className="p-3.5 rounded-2xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] flex items-center justify-between gap-3 flex-wrap">
        <div>
          <div className="flex items-center gap-2">
            <Icon name="star" size={15} />
            <h3 className="text-xs sm:text-sm font-bold text-[var(--aurora-fg1)]">
              {p.privilegesTitle}
            </h3>
            <span className="text-[11px] font-mono px-2 py-0.5 rounded-full font-bold bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)] border border-[var(--aurora-accent-border)]">
              {p.privilegesRange}
            </span>
          </div>
          <p className="text-[11px] text-[var(--aurora-fg3)] mt-1 leading-relaxed">
            {p.privilegesDesc}
          </p>
        </div>
        <div className="shrink-0 text-right">
          <span className="text-xs font-mono font-bold text-[var(--aurora-accent)]">
            {fmt(p.privilegesCurrentLevel, { level: evolutionData.level })}
          </span>
          <div className="text-[10px] font-mono text-[var(--aurora-fg4)] mt-0.5">
            {fmt(p.privilegesTotalExp, { exp: evolutionData.exp })}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        {PRIVILEGE_TIERS.map((tier) => {
          const isUnlocked = evolutionData.level >= tier.level;
          return (
            <div
              key={tier.level}
              className={`p-3.5 rounded-2xl border transition-[background-color,border-color,opacity] duration-150 flex flex-col justify-between ${
                isUnlocked
                  ? "bg-[var(--aurora-surface-solid)] border-[var(--aurora-border-strong)] shadow-xs"
                  : "bg-[var(--aurora-chip)]/40 border-[var(--aurora-border)] opacity-60"
              }`}
            >
              <div>
                <div className="flex items-center justify-between pb-1.5 mb-1.5 border-b border-[var(--aurora-border)]/50">
                  <div className="flex items-center gap-2">
                    <span
                      className={`text-[10px] font-mono font-bold px-2 py-0.5 rounded-lg border ${
                        isUnlocked
                          ? "bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)] border-[var(--aurora-accent-border)]"
                          : "bg-[var(--aurora-chip)] text-[var(--aurora-fg4)] border-[var(--aurora-border)]"
                      }`}
                    >
                      Lv.{tier.level}
                    </span>
                    <span className="text-xs font-bold text-[var(--aurora-fg1)]">{tier.name}</span>
                  </div>
                  <span
                    className={`text-[11px] font-mono px-2 py-0.5 rounded-full font-semibold ${
                      isUnlocked
                        ? "bg-[var(--aurora-success-soft)] text-[var(--aurora-success)]"
                        : "bg-[var(--aurora-chip)] text-[var(--aurora-fg4)]"
                    }`}
                  >
                    {isUnlocked ? p.privilegeUnlocked : p.privilegeLocked}
                  </span>
                </div>

                <p className="text-[11.5px] text-[var(--aurora-fg3)] leading-relaxed mb-2.5">
                  {tier.desc}
                </p>
              </div>

              <div className="flex flex-wrap gap-1">
                {tier.capabilities.map((cap, capIdx) => (
                  <span
                    key={capIdx}
                    className={`text-[11px] font-mono px-1.5 py-0.5 rounded-md ${
                      isUnlocked
                        ? "bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] border border-[var(--aurora-border)]"
                        : "bg-[var(--aurora-surface-mute)] text-[var(--aurora-fg4)]"
                    }`}
                  >
                    • {cap}
                  </span>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function PersonaEvolutionTab({
  dailyHistory,
  onSparkEvolution,
  onTriggerSynapse,
}: {
  dailyHistory: DailyDate[];
  onSparkEvolution: () => void;
  onTriggerSynapse: TriggerSynapseFn;
}) {
  const { t, locale } = useI18n();
  const p = t.persona;

  return (
    <div className="space-y-3">
      <div className="p-3 rounded-2xl border border-[var(--aurora-warn)]/30 bg-[var(--aurora-surface-solid)] flex items-center justify-between gap-3 flex-wrap">
        <div>
          <div className="flex items-center gap-1.5">
            <Icon name="sparkles" size={15} />
            <h3 className="text-xs font-bold text-[var(--aurora-fg1)]">{p.evoTitle}</h3>
          </div>
          <p className="text-[11px] text-[var(--aurora-fg3)] mt-0.5">{p.evoDesc}</p>
        </div>
        <button
          type="button"
          onClick={onSparkEvolution}
          className="px-2.5 py-1.5 rounded-xl text-[11.5px] font-medium flex items-center gap-1 transition-[background-color,border-color,transform] duration-150 active:scale-[0.98] shadow-xs shrink-0 cursor-pointer"
          style={{
            background: "var(--aurora-warn-soft)",
            color: "var(--aurora-warn)",
            border: "1px solid color-mix(in srgb, var(--aurora-warn) 38%, transparent)",
          }}
        >
          <span>{p.evoSparkBtn}</span>
        </button>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        {dailyHistory.length > 0 ? (
          dailyHistory.map((item) => {
            const isToday = item.date === new Date().toISOString().slice(0, 10);
            return (
              <div
                key={item.date}
                onClick={() =>
                  onTriggerSynapse(
                    fmt(p.evoRecallSynapse, { date: item.date, count: item.document_count }),
                    "evolution",
                  )
                }
                className={`p-3 rounded-xl border transition-[background-color,border-color,box-shadow] duration-150 cursor-pointer flex items-center justify-between gap-2.5 ${
                  isToday
                    ? "bg-[var(--aurora-surface-solid)] shadow-xs"
                    : "bg-[var(--aurora-surface-solid)] border-[var(--aurora-border)] hover:border-[var(--aurora-border-strong)]"
                }`}
                style={isToday ? { borderColor: "var(--aurora-warn)" } : undefined}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="flex flex-col items-center justify-center w-9 h-9 rounded-lg bg-[var(--aurora-chip)] border border-[var(--aurora-border)] shrink-0 font-mono">
                    <span className="text-[11px] text-[var(--aurora-fg4)] uppercase leading-none">
                      {new Date(item.date).toLocaleString(locale, { month: "short" })}
                    </span>
                    <span className="text-xs font-bold text-[var(--aurora-fg1)] leading-none mt-0.5">
                      {new Date(item.date).getDate()}
                    </span>
                  </div>

                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-semibold text-[var(--aurora-fg1)] font-mono">
                        {item.date}
                      </span>
                      {isToday && (
                        <span className="text-[11px] px-1.5 py-0.5 rounded-full font-bold bg-[var(--aurora-success-soft)] text-[var(--aurora-success)] leading-none">
                          {p.evoTodayBadge}
                        </span>
                      )}
                    </div>
                    <div className="text-[10px] text-[var(--aurora-fg3)] truncate mt-0.5">
                      {p.evoDocsPrefix} <strong>{item.document_count}</strong> {p.evoDocsUnit}
                      {item.tools && item.tools.length > 0 && ` · ${item.tools.join(", ")}`}
                    </div>
                  </div>
                </div>

                <span className="text-[11px] text-[var(--aurora-accent)] font-mono font-medium shrink-0">
                  +{item.document_count * 20} EXP
                </span>
              </div>
            );
          })
        ) : (
          <Glass padding={16} radius={14} className="col-span-full text-center text-xs text-[var(--aurora-fg3)]">
            {p.evoSyncing}
          </Glass>
        )}
      </div>
    </div>
  );
}
