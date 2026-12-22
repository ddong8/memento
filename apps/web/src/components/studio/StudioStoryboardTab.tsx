"use client";

import type { ReactNode } from "react";
import { Btn, Glass } from "@/components/aurora/primitives";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { fmt, useI18n } from "@/lib/i18n";
import type { StudioBatchState, StudioEpisodeDetail, StudioShot } from "@/lib/studio-api";
import { STUDIO_FIELD_STYLE } from "./studio-constants";
import { StudioShotCard } from "./StudioShotCard";

interface StudioStoryboardTabProps {
  detail: StudioEpisodeDetail;
  storyDraft: string;
  onStoryDraftChange: (v: string) => void;
  breakdownCount: number;
  onBreakdownCountChange: (v: number) => void;
  busyAction: string;
  batchState: StudioBatchState | null;
  chainFrames: boolean;
  onChainFramesChange: (v: boolean) => void;
  onBreakdown: () => void;
  onBatchGenerate: () => void;
  onBatchAnimate: () => void;
  onSyncAudio: () => void;
  onConfirmStory: () => void;
  onBatchUpscale: () => void;
  onShotPatch: (sid: string, patch: Partial<StudioShot>) => Promise<void>;
  onShotAction: (
    sid: string,
    kind: "generate" | "tts" | "animate" | "linkprev" | "lipsync",
  ) => void;
  renderShotClip: (assetPath: string) => ReactNode;
}

export function StudioStoryboardTab({
  detail,
  storyDraft,
  onStoryDraftChange,
  breakdownCount,
  onBreakdownCountChange,
  busyAction,
  batchState,
  chainFrames,
  onChainFramesChange,
  onBreakdown,
  onBatchGenerate,
  onBatchAnimate,
  onSyncAudio,
  onConfirmStory,
  onBatchUpscale,
  onShotPatch,
  onShotAction,
  renderShotClip,
}: StudioStoryboardTabProps) {
  const { t } = useI18n();
  const st = t.studio;

  return (
    <div className="space-y-4">
      <Glass padding="14px 16px" radius={16}>
        <div className="flex items-center justify-between gap-2 mb-2">
          <span className="text-xs font-semibold" style={{ color: "var(--aurora-fg2)" }}>
            {st.storyBreakdownTitle}
          </span>
          <div className="flex items-center gap-2">
            <CustomSelect
              value={String(breakdownCount)}
              onChange={(v) => onBreakdownCountChange(Number(v))}
              options={[6, 8, 10, 12].map((n) => ({
                value: String(n),
                label: fmt(st.shotsCountOption, { n }),
              }))}
              variant="field"
              size="xs"
              maxWidthClass="w-[96px]"
              style={{ padding: "5px 8px", borderRadius: 10, fontSize: 13 }}
              ariaLabel={st.breakdownCountAria}
              menuTitle={st.breakdownCountAria}
            />
            <Btn
              icon="sparkles"
              onClick={onBreakdown}
              disabled={!storyDraft.trim() || busyAction === "breakdown"}
            >
              {busyAction === "breakdown" ? st.breakingDown : st.aiBreakdown}
            </Btn>
          </div>
        </div>
        <textarea
          value={storyDraft}
          onChange={(e) => onStoryDraftChange(e.target.value)}
          rows={3}
          placeholder={st.storyPlaceholder}
          style={{ ...STUDIO_FIELD_STYLE, resize: "vertical", lineHeight: 1.55 }}
        />

        <div
          className="mt-3 pt-3 flex flex-wrap items-center justify-between gap-2"
          style={{ borderTop: "1px solid var(--aurora-border)" }}
        >
          <div className="flex flex-wrap items-center gap-2">
            <Btn
              icon="image"
              variant="ghost"
              onClick={onBatchGenerate}
              disabled={!!busyAction || !!batchState?.running || detail.shots.length === 0}
            >
              {st.batchGenerate}
            </Btn>
            <Btn
              icon="film"
              variant="ghost"
              onClick={onBatchAnimate}
              disabled={!!busyAction || !!batchState?.running || detail.shots.length === 0}
            >
              {st.batchAnimate}
            </Btn>
            <Btn
              icon="clock"
              variant="ghost"
              onClick={onSyncAudio}
              disabled={!!busyAction || detail.shots.length === 0}
            >
              {busyAction === "sync_audio" ? st.syncingAudio : st.syncAudio}
            </Btn>
            <Btn
              icon="check"
              variant={detail.episode.story_confirmed ? "primary" : "ghost"}
              onClick={onConfirmStory}
              disabled={!!busyAction || detail.shots.length === 0}
            >
              {detail.episode.story_confirmed ? st.storyConfirmed : st.confirmStory}
            </Btn>
            <Btn
              icon="zap"
              variant="ghost"
              onClick={onBatchUpscale}
              disabled={
                !!busyAction ||
                !!batchState?.running ||
                !detail.episode.story_confirmed ||
                detail.shots.length === 0
              }
            >
              {st.batchUpscale}
            </Btn>
          </div>

          <label
            className="inline-flex items-center gap-1.5 text-xs cursor-pointer"
            style={{ color: "var(--aurora-fg3)" }}
          >
            <input
              type="checkbox"
              checked={chainFrames}
              onChange={(e) => onChainFramesChange(e.target.checked)}
            />
            {st.chainFramesLabel}
          </label>
        </div>

        {batchState && (batchState.running || batchState.total > 0) && (
          <div
            className="mt-2.5 rounded-xl px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2"
            style={{
              background: "var(--aurora-chip)",
              border: "1px solid var(--aurora-border)",
              color: "var(--aurora-fg2)",
            }}
          >
            <span>
              {batchState.running
                ? fmt(st.batchRunning, {
                    mode:
                      batchState.mode === "upscale"
                        ? st.batchModeUpscale
                        : batchState.mode === "animate"
                          ? st.batchModeAnimate
                          : st.batchModeImages,
                    done: batchState.done,
                    total: batchState.total,
                  })
                : fmt(st.batchRecent, {
                    succeeded: batchState.succeeded,
                    total: batchState.total,
                    failed:
                      batchState.failed > 0
                        ? fmt(st.batchFailedSuffix, { count: batchState.failed })
                        : "",
                  })}
            </span>
            {batchState.errors?.length > 0 && (
              <span style={{ color: "var(--aurora-danger)" }}>{batchState.errors[0]}</span>
            )}
          </div>
        )}
      </Glass>

      <div className="space-y-3">
        {detail.shots.map((shot) => (
          <StudioShotCard
            key={shot.id}
            shot={shot}
            aspect={detail.episode.aspect}
            busyAction={busyAction}
            onShotPatch={onShotPatch}
            onShotAction={onShotAction}
            renderShotClip={renderShotClip}
          />
        ))}
      </div>
    </div>
  );
}
