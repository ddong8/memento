"use client";

import { useState } from "react";
import { Icon } from "@/components/aurora/Icon";
import { Btn, Glass } from "@/components/aurora/primitives";
import { SmoothToggle } from "@/components/aurora/SmoothToggle";
import MarkdownViewer from "@/components/viewers/MarkdownViewer";
import { api, type UserBlueprintData } from "@/lib/api-client";
import { fmt, useI18n } from "@/lib/i18n";
import type { TriggerSynapseFn } from "./types";

interface PersonaBlueprintTabProps {
  userBlueprint: UserBlueprintData | null;
  setUserBlueprint: (bp: UserBlueprintData) => void;
  blueprintAuto: boolean | null;
  blueprintAutoBusy: boolean;
  setBlueprintAuto: (v: boolean) => void;
  setBlueprintAutoBusy: (v: boolean) => void;
  onTriggerSynapse: TriggerSynapseFn;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
}

export function PersonaBlueprintTab({
  userBlueprint,
  setUserBlueprint,
  blueprintAuto,
  blueprintAutoBusy,
  setBlueprintAuto,
  setBlueprintAutoBusy,
  onTriggerSynapse,
  onNotice,
  onError,
}: PersonaBlueprintTabProps) {
  const { t } = useI18n();
  const p = t.persona;
  const [blueprintRefreshing, setBlueprintRefreshing] = useState(false);
  const [showFullUserBlueprintMd, setShowFullUserBlueprintMd] = useState(false);

  return (
    <div className="space-y-3 memento-fade-in">
      <div className="p-3.5 rounded-2xl border border-[var(--aurora-accent)]/35 bg-[var(--aurora-surface-solid)] flex items-center justify-between gap-3 flex-wrap">
        <div>
          <div className="flex items-center gap-2">
            <Icon name="layers" size={15} />
            <h3 className="text-xs sm:text-sm font-bold text-[var(--aurora-fg1)]">{p.bpTitle}</h3>
            <span className="text-[11px] font-mono px-2 py-0.5 rounded-full font-bold bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)] border border-[var(--aurora-accent-border)]">
              {p.bpBadge}
            </span>
          </div>
          <p className="text-[11px] text-[var(--aurora-fg3)] mt-1 leading-relaxed">{p.bpDesc}</p>

          {blueprintAuto !== null && (
            <div className="mt-2 flex items-center gap-2.5">
              <SmoothToggle
                size="sm"
                checked={blueprintAuto}
                disabled={blueprintAutoBusy}
                onChange={async (next) => {
                  setBlueprintAutoBusy(true);
                  setBlueprintAuto(next);
                  try {
                    const res = await api.setBlueprintSettings(next);
                    setBlueprintAuto(res.auto);
                    onNotice(res.auto ? p.bpAutoEnabledNotice : p.bpAutoDisabledNotice);
                  } catch (e) {
                    setBlueprintAuto(!next);
                    onError((e as Error).message);
                  } finally {
                    setBlueprintAutoBusy(false);
                  }
                }}
              />
              <div className="min-w-0">
                <div className="text-[11px] font-bold text-[var(--aurora-fg1)]">{p.bpAutoTitle}</div>
                <div className="text-[10px] text-[var(--aurora-fg4)] leading-snug">
                  {p.bpAutoDesc}
                </div>
              </div>
            </div>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <Btn
            variant="glass"
            size="sm"
            icon="refresh"
            disabled={blueprintRefreshing}
            onClick={async () => {
              setBlueprintRefreshing(true);
              try {
                const freshBp = await api.getUserBlueprint(true);
                setUserBlueprint(freshBp);
                onNotice(p.bpRefreshedNotice);
              } catch (e) {
                onError((e as Error).message);
              } finally {
                setBlueprintRefreshing(false);
              }
            }}
          >
            {blueprintRefreshing ? p.bpRefreshing : p.bpRefreshBtn}
          </Btn>
          {userBlueprint?.markdown && (
            <Btn
              size="sm"
              icon="arrow_down"
              onClick={() => {
                const blob = new Blob([userBlueprint.markdown], {
                  type: "text/markdown;charset=utf-8",
                });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = "USER_BLUEPRINT.md";
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                setTimeout(() => URL.revokeObjectURL(url), 0);
              }}
            >
              {p.bpDownloadBtn}
            </Btn>
          )}
        </div>
      </div>

      {userBlueprint ? (
        <>
          <div className="p-3.5 rounded-2xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] space-y-2.5">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="text-xs font-bold text-[var(--aurora-fg1)]">
                {fmt(p.bpDisciplinesTitle, { count: userBlueprint.disciplines.length })}
              </span>
              <span className="text-[10px] font-mono text-[var(--aurora-fg4)]">
                {p.bpDisciplinesHint}
              </span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {userBlueprint.disciplines.map((d) => (
                <div
                  key={d.id}
                  onClick={() => onTriggerSynapse(fmt(p.bpDisciplineSynapse, { name: d.name }), "brain")}
                  className="p-3 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-surface)] hover:border-[var(--aurora-accent)] transition-[border-color,background-color] duration-150 cursor-pointer space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold text-[var(--aurora-fg1)]">{d.name}</span>
                    <span className="text-[11px] font-mono px-1.5 py-0.5 rounded-md bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)]">
                      {fmt(p.bpRelatedProjects, { count: d.projects.length })}
                    </span>
                  </div>
                  <div className="text-[11px] font-mono text-[var(--aurora-fg4)]">{d.en_name}</div>
                  <p className="text-[11.5px] text-[var(--aurora-fg2)] leading-relaxed">
                    {d.description}
                  </p>
                  <div className="flex flex-wrap gap-1 pt-1">
                    {d.evidence.slice(0, 6).map((kw) => (
                      <span
                        key={kw}
                        className="text-[11px] font-mono px-1.5 py-0.5 rounded-md bg-[var(--aurora-chip)] text-[var(--aurora-fg3)] border border-[var(--aurora-border)]"
                      >
                        {kw}
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="p-3.5 rounded-2xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-[var(--aurora-fg1)]">
                {fmt(p.bpBusinessTitle, { count: userBlueprint.business_domains.length })}
              </span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {userBlueprint.business_domains.map((b) => (
                <div
                  key={b.id}
                  onClick={() => onTriggerSynapse(fmt(p.bpBusinessSynapse, { name: b.name }), "project")}
                  className="p-3 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-surface)] hover:border-[var(--aurora-success)] transition-[border-color,background-color] duration-150 cursor-pointer space-y-1.5"
                >
                  <div className="text-xs font-bold text-[var(--aurora-fg1)]">{b.name}</div>
                  <p className="text-[11px] text-[var(--aurora-fg2)] leading-relaxed">{b.scenarios}</p>
                  {b.projects.length > 0 && (
                    <div className="flex flex-wrap gap-1 pt-1">
                      {b.projects.map((proj) => (
                        <span
                          key={proj}
                          className="text-[11px] font-mono px-1.5 py-0.5 rounded-md bg-[var(--aurora-success-soft)] text-[var(--aurora-success)] border border-[var(--aurora-success)]/30"
                        >
                          {proj}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>

          <div className="p-3.5 rounded-2xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] space-y-2.5">
            <span className="text-xs font-bold text-[var(--aurora-fg1)] block">
              {p.bpTechRadarTitle}
            </span>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {Object.entries(userBlueprint.tech_radar).map(([key, cat]) =>
                cat.items.length > 0 ? (
                  <div
                    key={key}
                    className="p-2.5 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-surface)] space-y-1.5"
                  >
                    <div className="text-[11px] font-bold text-[var(--aurora-fg2)]">{cat.label}</div>
                    <div className="flex flex-wrap gap-1">
                      {cat.items.map((it) => (
                        <span
                          key={it}
                          className="text-[10px] font-mono px-2 py-0.5 rounded-md bg-[var(--aurora-warn-soft)] text-[var(--aurora-warn)] border border-[var(--aurora-warn)]/30 font-medium"
                        >
                          {it}
                        </span>
                      ))}
                    </div>
                  </div>
                ) : null,
              )}
            </div>
          </div>

          <div className="p-3.5 rounded-2xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] space-y-2.5">
            <span className="text-xs font-bold text-[var(--aurora-fg1)] block">
              {fmt(p.bpProjectsTitle, { count: userBlueprint.projects.length })}
            </span>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {userBlueprint.projects.map((proj) => (
                <div
                  key={proj.name}
                  className="p-2.5 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-surface)] space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold font-mono text-[var(--aurora-fg1)] truncate">
                      {proj.name}
                    </span>
                    <span className="text-[11px] font-mono text-[var(--aurora-fg4)] shrink-0">
                      {proj.has_blueprint === false
                        ? p.bpNoBlueprint
                        : fmt(p.bpProjectStats, {
                            subsystems: proj.subsystems_count,
                            models: proj.models_count,
                            routes: proj.routes_count,
                          })}
                    </span>
                  </div>
                  {proj.summary && (
                    <div className="text-[11px] text-[var(--aurora-fg2)] leading-snug line-clamp-2">
                      {proj.summary}
                    </div>
                  )}
                  {proj.tech_stack.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {proj.tech_stack.slice(0, 5).map((item) => (
                        <span
                          key={item}
                          className="text-[11px] font-mono px-1.5 py-0.5 rounded-md bg-[var(--aurora-chip)] text-[var(--aurora-fg3)]"
                        >
                          {item}
                        </span>
                      ))}
                    </div>
                  )}
                  {proj.subsystems_preview.length > 0 && (
                    <div className="text-[10px] text-[var(--aurora-fg3)] truncate pt-0.5">
                      {proj.subsystems_preview.slice(0, 2).join(" · ")}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>

          <Glass padding={14} radius={16}>
            <div className="flex items-center justify-between gap-2 flex-wrap mb-2">
              <span className="text-xs font-bold text-[var(--aurora-fg1)]">{p.bpFullDocTitle}</span>
              <Btn
                variant="ghost"
                size="sm"
                onClick={() => setShowFullUserBlueprintMd(!showFullUserBlueprintMd)}
              >
                {showFullUserBlueprintMd ? p.bpCollapseDoc : p.bpExpandDoc}
              </Btn>
            </div>
            <div
              style={{
                maxHeight: showFullUserBlueprintMd ? "none" : 360,
                overflow: showFullUserBlueprintMd ? "visible" : "hidden",
              }}
              className="prose max-w-none text-xs p-3 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)]"
            >
              <MarkdownViewer content={userBlueprint.markdown} />
            </div>
          </Glass>
        </>
      ) : (
        <Glass padding={20} radius={16} className="text-center text-xs text-[var(--aurora-fg3)]">
          {p.bpLoading}
        </Glass>
      )}
    </div>
  );
}
