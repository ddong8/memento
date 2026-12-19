"use client";

import { Icon } from "@/components/aurora/Icon";
import { Btn, Chip, Glass } from "@/components/aurora/primitives";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { fmt, useI18n } from "@/lib/i18n";
import type {
  StudioColabAccount,
  StudioComputeState,
  StudioEpisode,
  StudioPreset,
  StudioProject,
} from "@/lib/studio-api";
import { STUDIO_FIELD_STYLE, type StudioTab } from "./studio-constants";

interface StudioControlBarProps {
  projects: StudioProject[];
  selectedProjectId: string;
  onSelectProject: (pid: string) => void;
  episodes: StudioEpisode[];
  selectedEpisodeId: string;
  onSelectEpisode: (eid: string) => void;
  showNewProject: boolean;
  onToggleNewProject: () => void;
  presets: Record<string, StudioPreset>;
  newProjPreset: string;
  onChangeNewProjPreset: (key: string) => void;
  newProjName: string;
  onChangeNewProjName: (val: string) => void;
  newProjStyle: string;
  onChangeNewProjStyle: (val: string) => void;
  onCreateProject: () => void;
  busyAction: string;
  onRender: () => void;
  compute: StudioComputeState | null;
  colabAccount: StudioColabAccount | null;
  computeOnline: boolean;
  computeBusy: boolean;
  onComputeAction: (action: "start" | "stop" | "extend") => void;
  activeTab: StudioTab;
  onChangeTab: (tab: StudioTab) => void;
  shotsCount: number;
}

export function StudioControlBar({
  projects,
  selectedProjectId,
  onSelectProject,
  episodes,
  selectedEpisodeId,
  onSelectEpisode,
  showNewProject,
  onToggleNewProject,
  presets,
  newProjPreset,
  onChangeNewProjPreset,
  newProjName,
  onChangeNewProjName,
  newProjStyle,
  onChangeNewProjStyle,
  onCreateProject,
  busyAction,
  onRender,
  compute,
  colabAccount,
  computeOnline,
  computeBusy,
  onComputeAction,
  activeTab,
  onChangeTab,
  shotsCount,
}: StudioControlBarProps) {
  const { t } = useI18n();
  const st = t.studio;

  return (
    <>
      <Glass padding="14px 16px" radius={16} style={{ marginBottom: 14 }}>
        <div className="flex flex-col gap-3">
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[1fr_1fr_auto]">
            <div className="flex items-center gap-2 min-w-0">
              <CustomSelect
                value={selectedProjectId}
                onChange={onSelectProject}
                options={projects.map((p) => ({
                  value: p.id,
                  label: fmt(st.projectPrefix, { name: p.name }),
                }))}
                variant="field"
                size="sm"
                searchable={projects.length > 8}
                maxWidthClass="flex-1 min-w-0 max-w-none"
                style={{ padding: "8px 10px", borderRadius: 10, fontSize: 13 }}
                ariaLabel={st.selectProject}
                menuTitle={st.selectProject}
              />
              <Btn icon="plus" variant="ghost" onClick={onToggleNewProject}>
                {st.newProject}
              </Btn>
            </div>

            <CustomSelect
              value={selectedEpisodeId}
              onChange={onSelectEpisode}
              options={episodes.map((ep) => ({
                value: ep.id,
                label: fmt(st.episodePrefix, { title: ep.title, count: ep.shot_count ?? 0 }),
              }))}
              variant="field"
              size="sm"
              searchable={episodes.length > 8}
              style={{ padding: "8px 10px", borderRadius: 10, fontSize: 13 }}
              ariaLabel={st.selectEpisode}
              menuTitle={st.selectEpisode}
            />

            <div className="flex flex-wrap items-center gap-2">
              <Btn
                icon="film"
                onClick={onRender}
                disabled={!selectedEpisodeId || busyAction === "render"}
              >
                {busyAction === "render" ? st.submitting : st.renderMaster}
              </Btn>
              <Btn
                icon="share"
                variant="ghost"
                onClick={() => onChangeTab("screening")}
                disabled={!selectedEpisodeId}
              >
                {st.screenAndSend}
              </Btn>
              <Btn
                icon="rocket"
                variant="ghost"
                onClick={() => onChangeTab("publish")}
                disabled={!selectedEpisodeId}
              >
                {st.multiPlatformPublish}
              </Btn>
            </div>
          </div>

          {showNewProject && (
            <div
              className="grid grid-cols-1 gap-2 pt-3 sm:grid-cols-[180px_190px_1fr_auto]"
              style={{ borderTop: "1px solid var(--aurora-border)" }}
            >
              <CustomSelect
                value={newProjPreset}
                onChange={onChangeNewProjPreset}
                options={Object.entries(presets).map(([key, meta]) => ({
                  value: key,
                  label: meta.label,
                }))}
                variant="field"
                size="sm"
                style={{ padding: "8px 10px", borderRadius: 10, fontSize: 13 }}
                ariaLabel={st.projectPreset}
                menuTitle={st.projectPreset}
              />
              <input
                value={newProjName}
                onChange={(e) => onChangeNewProjName(e.target.value)}
                placeholder={st.newProjectPlaceholder}
                style={STUDIO_FIELD_STYLE}
              />
              <input
                value={newProjStyle}
                onChange={(e) => onChangeNewProjStyle(e.target.value)}
                placeholder={st.newStylePlaceholder}
                style={STUDIO_FIELD_STYLE}
              />
              <Btn
                icon="check"
                onClick={onCreateProject}
                disabled={!newProjName.trim() || busyAction === "create_project"}
              >
                {st.confirmCreate}
              </Btn>
            </div>
          )}

          <div
            className="flex flex-col gap-2 pt-2.5 text-xs sm:flex-row sm:flex-wrap sm:items-center sm:justify-between"
            style={{ borderTop: "1px solid var(--aurora-border)", color: "var(--aurora-fg3)" }}
          >
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <Icon
                name="server"
                size={14}
                style={{
                  color: computeOnline
                    ? "var(--aurora-success)"
                    : (colabAccount?.active_assignments ?? 0) > 0
                      ? "var(--aurora-warn)"
                      : "var(--aurora-fg3)",
                }}
              />
              <span className="min-w-0 break-words">
                {st.cloudGpuLabel}
                {computeOnline
                  ? fmt(st.vramFree, {
                      gpu: compute?.gpu || st.gpuReady,
                      vram: compute?.vram_free_gb?.toFixed(1) ?? "?",
                    })
                  : computeBusy
                    ? compute?.stage || compute?.status
                    : (colabAccount?.active_assignments ?? 0) > 0
                      ? fmt(st.activeCloudInstances, {
                          count: colabAccount?.active_assignments ?? 0,
                        })
                      : st.offlineZeroCost}
              </span>
              {colabAccount?.balance_cu != null && (
                <Chip tone="accent" className="tabular-nums">
                  {fmt(st.balanceCu, { cu: colabAccount.balance_cu.toFixed(1) })}
                </Chip>
              )}
              {colabAccount && (colabAccount.usage_rate_per_hr ?? 0) > 0 && (
                <Chip tone="warn" className="tabular-nums">
                  {fmt(st.cuPerHr, { rate: (colabAccount.usage_rate_per_hr ?? 0).toFixed(1) })}
                </Chip>
              )}
              {computeOnline && compute?.auto_shutdown_in_sec != null && (
                <Chip>
                  {fmt(st.autoShutdownMins, { mins: Math.ceil(compute.auto_shutdown_in_sec / 60) })}
                </Chip>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Btn
                size="sm"
                icon="settings"
                variant="ghost"
                onClick={() => onChangeTab("compute")}
              >
                {st.computeManage}
              </Btn>
              {!computeOnline ? (
                <Btn
                  size="sm"
                  icon="zap"
                  variant="ghost"
                  onClick={() => onComputeAction("start")}
                  disabled={!!busyAction || computeBusy}
                >
                  {st.startGpu}
                </Btn>
              ) : (
                <>
                  <Btn
                    size="sm"
                    icon="clock"
                    variant="ghost"
                    onClick={() => onComputeAction("extend")}
                    disabled={!!busyAction}
                  >
                    {st.extend15m}
                  </Btn>
                  <Btn
                    size="sm"
                    icon="close"
                    variant="ghost"
                    onClick={() => onComputeAction("stop")}
                    disabled={!!busyAction}
                  >
                    {st.releaseNow}
                  </Btn>
                </>
              )}
            </div>
          </div>
        </div>
      </Glass>

      <div className="flex flex-wrap items-center gap-2 mb-3.5 max-w-full">
        {(
          [
            {
              id: "storyboard",
              label: fmt(st.tabStoryboard, { count: shotsCount }),
              icon: "layers",
            },
            { id: "cast_audio", label: st.tabCastAudio, icon: "music" },
            { id: "screening", label: st.tabScreening, icon: "film" },
            { id: "publish", label: st.tabPublish, icon: "rocket" },
            {
              id: "compute",
              label:
                colabAccount?.balance_cu != null
                  ? fmt(st.tabComputeBalance, { cu: Math.round(colabAccount.balance_cu) })
                  : st.tabComputeManage,
              icon: "server",
            },
          ] as const
        ).map((tab) => {
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => onChangeTab(tab.id)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-medium transition-colors"
              style={{
                background: active ? "var(--aurora-accent)" : "var(--aurora-surface-solid)",
                color: active ? "#FFFFFF" : "var(--aurora-fg2)",
                border: `1px solid ${active ? "var(--aurora-accent)" : "var(--aurora-border)"}`,
                cursor: "pointer",
              }}
            >
              <Icon name={tab.icon} size={14} />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>
    </>
  );
}
