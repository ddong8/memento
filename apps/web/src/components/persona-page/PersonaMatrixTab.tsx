"use client";

import { BrandMark } from "@/components/aurora/BrandMark";
import { Icon } from "@/components/aurora/Icon";
import { Chip } from "@/components/aurora/primitives";
import { SmoothToggle } from "@/components/aurora/SmoothToggle";
import CompletionGuard from "@/components/persona/CompletionGuard";
import { api, type ProfileDevice, type ProfileState } from "@/lib/api-client";
import { fmt, useI18n } from "@/lib/i18n";
import { formatTime, TARGET_META } from "@/lib/persona/sections";

interface PersonaMatrixTabProps {
  state: ProfileState | null;
  pitfallsAuto: boolean | null;
  pitfallsAutoBusy: boolean;
  setPitfallsAuto: (v: boolean) => void;
  setPitfallsAutoBusy: (v: boolean) => void;
  onToggleTarget: (device: ProfileDevice, tool: string) => void;
  onReload: () => void;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
}

export function PersonaMatrixTab({
  state,
  pitfallsAuto,
  pitfallsAutoBusy,
  setPitfallsAuto,
  setPitfallsAutoBusy,
  onToggleTarget,
  onReload,
  onNotice,
  onError,
}: PersonaMatrixTabProps) {
  const { t } = useI18n();
  const p = t.persona;

  return (
    <>
      <div className="p-3.5 rounded-2xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] shadow-xs space-y-3.5">
        <div>
          <div className="flex items-center gap-2">
            <span className="font-bold text-xs sm:text-sm text-[var(--aurora-fg1)]">
              {p.matrixTitle}
            </span>
            <span className="text-[11px] font-medium text-[#10B981] bg-[rgba(16,185,129,0.12)] px-2 py-0.5 rounded-full">
              {p.matrixGuardBadge}
            </span>
          </div>
          <p className="text-[10px] text-[var(--aurora-fg3)] mt-0.5">{p.matrixDesc}</p>

          {pitfallsAuto !== null && (
            <div className="mt-2 flex items-center gap-2.5">
              <SmoothToggle
                size="sm"
                checked={pitfallsAuto}
                disabled={pitfallsAutoBusy}
                onChange={async (next) => {
                  setPitfallsAutoBusy(true);
                  setPitfallsAuto(next);
                  try {
                    const res = await api.setProfilePitfallSettings(next);
                    setPitfallsAuto(res.enabled);
                    onNotice(res.enabled ? p.pitfallsEnabledNotice : p.pitfallsDisabledNotice);
                    onReload();
                  } catch (e) {
                    setPitfallsAuto(!next);
                    onError((e as Error).message);
                  } finally {
                    setPitfallsAutoBusy(false);
                  }
                }}
              />
              <div className="min-w-0">
                <div className="text-[11px] font-bold text-[var(--aurora-fg1)]">
                  {p.pitfallsToggleTitle}
                </div>
                <div className="text-[10px] text-[var(--aurora-fg4)] leading-snug">
                  {p.pitfallsToggleDesc}
                </div>
              </div>
            </div>
          )}
        </div>

        <div className="text-[10px] text-[var(--aurora-fg4)] leading-snug">
          {p.matrixAutoDetectHint}
        </div>

        {state?.devices.map((device) => (
          <div key={device.device_id} className="space-y-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-[var(--aurora-fg2)]">
              <Icon name="devices" size={13} />
              <span>{device.name}</span>
              {!device.online && <Chip tone="neutral">{p.offline}</Chip>}
              {device.status.reported_at && (
                <span className="text-[10px] text-[var(--aurora-fg4)] font-normal ml-auto font-mono">
                  {fmt(p.matrixLastSync, { time: formatTime(device.status.reported_at) })}
                </span>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-2">
              {state.targets.map((tool) => {
                const meta = TARGET_META[tool] || {
                  label: tool,
                  file: "~/.config",
                  desc: p.matrixFallbackDesc,
                };
                const on = device.targets.includes(tool);
                const absent = on && /not installed/.test(device.status.results?.[tool] ?? "");
                return (
                  <div
                    key={tool}
                    onClick={() => onToggleTarget(device, tool)}
                    className={`p-2.5 rounded-xl border transition-all cursor-pointer flex flex-col justify-between ${
                      on && !absent
                        ? "bg-[var(--aurora-surface)] border-[var(--aurora-accent)] shadow-2xs"
                        : "bg-[var(--aurora-chip)] border-[var(--aurora-border)] opacity-70 hover:opacity-100"
                    }`}
                  >
                    <div className="flex items-center justify-between mb-1">
                      <div className="flex items-center gap-1.5">
                        <BrandMark id={tool} size={15} colored={on && !absent} />
                        <span className="font-bold text-xs text-[var(--aurora-fg1)]">
                          {meta.label}
                        </span>
                      </div>
                      {on && !absent && (
                        <span className="flex items-center gap-1 text-[11px] text-[#10B981] font-medium bg-[rgba(16,185,129,0.12)] px-1.5 py-0.5 rounded-full">
                          <span className="w-1.5 h-1.5 rounded-full bg-[#10B981]" />
                          {p.matrixInjected}
                        </span>
                      )}
                    </div>

                    <div className="text-[11px] text-[var(--aurora-fg3)] leading-tight mb-2 truncate">
                      {meta.desc}
                    </div>

                    <div className="pt-1 border-t border-[var(--aurora-border)] flex items-center justify-between text-[11px] font-mono text-[var(--aurora-fg4)]">
                      <span className="truncate max-w-[130px]">{meta.file}</span>
                      <span style={{ color: on && !absent ? "var(--aurora-accent)" : undefined }}>
                        {absent ? p.matrixNotInstalled : on ? p.matrixActive : p.matrixDisabled}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>

            {device.pitfalls && device.pitfalls.length > 0 && (
              <div className="p-2.5 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-chip)] space-y-1.5">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[var(--aurora-fg2)]">
                  <Icon name="target" size={12} />
                  <span>{fmt(p.matrixPitfallsHeader, { count: device.pitfalls.length })}</span>
                </div>
                {device.pitfalls.map((pit) => (
                  <div key={pit.id} className="flex items-start gap-2 text-[11.5px] leading-snug">
                    <span className="shrink-0 mt-px text-[11px] font-mono text-[var(--aurora-accent)]">
                      {fmt(p.matrixPitfallHits, { hits: pit.hits })}
                    </span>
                    <span className="min-w-0 break-words text-[var(--aurora-fg2)]">{pit.line}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>

      <div className="mt-3">
        <CompletionGuard />
      </div>
    </>
  );
}
