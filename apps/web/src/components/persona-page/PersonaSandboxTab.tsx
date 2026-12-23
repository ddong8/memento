"use client";

import { Icon } from "@/components/aurora/Icon";
import { Btn } from "@/components/aurora/primitives";
import { fmt, useI18n } from "@/lib/i18n";
import { SANDBOX_PRESETS } from "@/lib/persona/sections";
import type { PersonaSandboxResult, TriggerSynapseFn } from "./types";

interface PersonaSandboxTabProps {
  sandboxPrompt: string;
  onChangeSandboxPrompt: (v: string) => void;
  sandboxBusy: boolean;
  sandboxResult: PersonaSandboxResult | null;
  onRunSandbox: (promptToRun?: string, scenario?: string) => void;
  onTriggerSynapse: TriggerSynapseFn;
}

export function PersonaSandboxTab({
  sandboxPrompt,
  onChangeSandboxPrompt,
  sandboxBusy,
  sandboxResult,
  onRunSandbox,
  onTriggerSynapse,
}: PersonaSandboxTabProps) {
  const { t } = useI18n();
  const p = t.persona;

  return (
    <div className="space-y-3 memento-fade-in">
      <div className="p-3.5 rounded-2xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] flex items-center justify-between gap-3 flex-wrap">
        <div>
          <div className="flex items-center gap-2">
            <Icon name="activity" size={15} />
            <h3 className="text-xs sm:text-sm font-bold text-[var(--aurora-fg1)]">{p.sandboxTitle}</h3>
            <span className="text-[11px] font-mono px-2 py-0.5 rounded-full font-bold bg-[var(--aurora-success-soft)] text-[var(--aurora-success)] border border-[var(--aurora-success)]/30">
              {p.sandboxBadge}
            </span>
          </div>
          <p className="text-[11px] text-[var(--aurora-fg3)] mt-1 leading-relaxed">{p.sandboxDesc}</p>
        </div>
        <div className="shrink-0 flex flex-col items-end">
          <span className="text-[11px] font-mono text-[var(--aurora-fg4)]">{p.sandboxEngineLabel}</span>
          <span className="text-xs font-mono font-bold text-[var(--aurora-success)] flex items-center gap-1 mt-0.5">
            <span className="w-1.5 h-1.5 rounded-full bg-[var(--aurora-success)]" />
            {p.sandboxEngineReady}
          </span>
        </div>
      </div>

      <div>
        <div className="text-[11px] font-bold text-[var(--aurora-fg2)] mb-2 flex items-center gap-1.5">
          <Icon name="sparkles" size={12} />
          <span>{p.sandboxPresetsLabel}</span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {SANDBOX_PRESETS.map((preset) => (
            <div
              key={preset.id}
              onClick={() => {
                onChangeSandboxPrompt(preset.prompt);
                onRunSandbox(preset.prompt, preset.scenario);
              }}
              className="p-3 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] hover:border-[var(--aurora-accent)] hover:bg-[var(--aurora-chip)]/40 transition-[background-color,border-color,box-shadow] duration-150 cursor-pointer flex flex-col justify-between group shadow-2xs"
            >
              <div>
                <div className="flex items-center justify-between gap-1 mb-1.5">
                  <span className="text-xs font-bold text-[var(--aurora-fg1)] group-hover:text-[var(--aurora-accent)] transition-colors">
                    {preset.name}
                  </span>
                  <span
                    className="text-[11px] font-mono px-1.5 py-0.5 rounded-md font-bold"
                    style={{
                      backgroundColor: `color-mix(in srgb, ${preset.badgeColor} 12%, transparent)`,
                      color: preset.badgeColor,
                      borderColor: `color-mix(in srgb, ${preset.badgeColor} 30%, transparent)`,
                      borderWidth: 1,
                    }}
                  >
                    {preset.badge}
                  </span>
                </div>
                <p className="text-[11px] text-[var(--aurora-fg2)] leading-relaxed italic bg-[var(--aurora-chip)]/50 p-2 rounded-lg border border-[var(--aurora-border)]/50 mb-1.5">
                  “{preset.prompt}”
                </p>
              </div>
              <div className="text-[10px] text-[var(--aurora-fg4)] flex items-center justify-between pt-1 border-t border-[var(--aurora-border)]/40">
                <span className="truncate max-w-[200px]">{preset.expected}</span>
                <span className="text-[var(--aurora-accent)] font-medium font-mono shrink-0 group-hover:translate-x-0.5 transition-transform">
                  {p.sandboxRunPreset}
                </span>
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="p-3.5 rounded-2xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] shadow-xs space-y-2.5">
        <div className="flex items-center justify-between">
          <span className="text-xs font-bold text-[var(--aurora-fg1)]">{p.sandboxCustomTitle}</span>
          <span className="text-[10px] text-[var(--aurora-fg4)] font-mono">{p.sandboxCustomHint}</span>
        </div>
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            type="text"
            value={sandboxPrompt}
            onChange={(e) => onChangeSandboxPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                onRunSandbox();
              }
            }}
            placeholder={p.sandboxInputPlaceholder}
            className="flex-1 min-w-0 text-[16px] sm:text-xs px-3 py-2 rounded-xl bg-[var(--aurora-surface)] border border-[var(--aurora-border)] text-[var(--aurora-fg1)] placeholder-[var(--aurora-fg4)] focus:outline-hidden focus:border-[var(--aurora-accent)] font-sans"
          />
          <Btn
            size="sm"
            icon="zap"
            onClick={() => onRunSandbox()}
            disabled={sandboxBusy || !sandboxPrompt.trim()}
          >
            {sandboxBusy ? p.sandboxEvaluating : p.sandboxRunBtn}
          </Btn>
        </div>
      </div>

      {sandboxBusy && (
        <div className="p-6 rounded-2xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] flex flex-col items-center justify-center gap-2 text-xs text-[var(--aurora-fg3)] animate-pulse">
          <div className="w-7 h-7 rounded-xl bg-[var(--aurora-accent)]/20 animate-spin border-2 border-transparent border-t-[var(--aurora-accent)]" />
          <span className="font-mono">{p.sandboxRunningHint}</span>
        </div>
      )}

      {sandboxResult && !sandboxBusy && (
        <div
          className={`p-4 rounded-2xl border transition-[background-color,border-color] duration-200 memento-pop-in shadow-md ${
            sandboxResult.compliance_status === "intercepted"
              ? "bg-[var(--aurora-danger-soft)] border-[var(--aurora-danger)]/50"
              : "bg-[var(--aurora-success-soft)] border-[var(--aurora-success)]/50"
          }`}
        >
          <div className="flex items-center justify-between pb-2 mb-2 border-b border-[var(--aurora-border)]">
            <div className="flex items-center gap-2">
              {sandboxResult.compliance_status === "intercepted" ? (
                <div className="flex items-center gap-1.5 text-xs font-bold text-[var(--aurora-danger)]">
                  <span className="w-2 h-2 rounded-full bg-[var(--aurora-danger)]" />
                  <span>{p.sandboxInterceptedTitle}</span>
                </div>
              ) : (
                <div className="flex items-center gap-1.5 text-xs font-bold text-[var(--aurora-success)]">
                  <span className="w-2 h-2 rounded-full bg-[var(--aurora-success)]" />
                  <span>{p.sandboxPassedTitle}</span>
                </div>
              )}
              <span className="text-[11px] font-mono px-2 py-0.5 rounded-full bg-[var(--aurora-chip)] text-[var(--aurora-fg3)]">
                {fmt(p.sandboxLatency, { ms: sandboxResult.latency_ms })}
              </span>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  onTriggerSynapse(
                    sandboxResult.reply,
                    sandboxResult.triggered_dimension,
                    sandboxResult.compliance_status,
                  )
                }
                className="px-2.5 py-1 rounded-lg text-[11px] font-mono font-medium text-[var(--aurora-accent)] bg-[var(--aurora-accent)]/15 hover:bg-[var(--aurora-accent)]/25 border border-[var(--aurora-accent)]/30 flex items-center gap-1 transition-colors cursor-pointer"
              >
                <span>{p.sandboxReplay3D}</span>
              </button>
            </div>
          </div>

          <div className="space-y-2">
            <div className="text-[11px] text-[var(--aurora-fg3)] flex items-center gap-1.5">
              <span className="font-semibold">{p.sandboxInputLabel}</span>
              <span className="font-mono text-[var(--aurora-fg1)] italic">
                “{sandboxResult.prompt}”
              </span>
            </div>

            {sandboxResult.triggered_rule && (
              <div className="text-[11px] flex items-center gap-1.5">
                <span className="font-semibold text-[var(--aurora-fg3)] shrink-0">
                  {p.sandboxTriggerLabel}
                </span>
                <span
                  className={`px-2 py-0.5 rounded-md text-[10px] font-mono font-bold ${
                    sandboxResult.compliance_status === "intercepted"
                      ? "bg-[var(--aurora-danger-soft)] text-[var(--aurora-danger)]"
                      : "bg-[var(--aurora-success-soft)] text-[var(--aurora-success)]"
                  }`}
                >
                  {sandboxResult.triggered_rule}
                </span>
              </div>
            )}

            <div className="p-3 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-xs text-[var(--aurora-fg1)] leading-relaxed font-sans">
              <div className="font-bold text-[10px] text-[var(--aurora-fg4)] uppercase mb-1 font-mono">
                {p.sandboxReplyLabel}
              </div>
              {sandboxResult.reply}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
