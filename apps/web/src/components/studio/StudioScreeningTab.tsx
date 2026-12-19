"use client";

import type { ReactNode } from "react";
import { Btn, Chip, Glass } from "@/components/aurora/primitives";
import { CustomSelect } from "@/components/ui/CustomSelect";
import type { AskConversationSummary } from "@/lib/api-client";
import { fmt, useI18n } from "@/lib/i18n";
import type { StudioEpisodeDetail, StudioTask } from "@/lib/studio-api";
import { STUDIO_FIELD_STYLE } from "./studio-constants";

interface StudioScreeningTabProps {
  detail: StudioEpisodeDetail;
  renderTask: StudioTask | null;
  episodePreviewSrc: string;
  episodePreviewPending: boolean;
  conversations: AskConversationSummary[];
  targetConvId: string;
  onSelectTargetConv: (id: string) => void;
  publishNote: string;
  onPublishNoteChange: (v: string) => void;
  busyAction: string;
  publishedConvId: string;
  onPublishToChat: () => void;
  onGoPublishTab: () => void;
  onOpenPublishedChat: (convId: string) => void;
  renderVideoPlayer: (src: string, title: string) => ReactNode;
}

export function StudioScreeningTab({
  detail,
  renderTask,
  episodePreviewSrc,
  episodePreviewPending,
  conversations,
  targetConvId,
  onSelectTargetConv,
  publishNote,
  onPublishNoteChange,
  busyAction,
  publishedConvId,
  onPublishToChat,
  onGoPublishTab,
  onOpenPublishedChat,
  renderVideoPlayer,
}: StudioScreeningTabProps) {
  const { t } = useI18n();
  const st = t.studio;

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,440px)_1fr]">
      <Glass padding="16px" radius={16} className="min-w-0">
        <div className="flex items-center justify-between gap-2 mb-3">
          <h3 className="text-sm font-semibold truncate" style={{ color: "var(--aurora-fg1)" }}>
            {detail.project.name} · {detail.episode.title}
          </h3>
          {renderTask && (
            <Chip>
              {renderTask.status === "running"
                ? st.statusRendering
                : renderTask.status === "succeeded" || renderTask.status === "done"
                  ? st.statusReady
                  : renderTask.status}
            </Chip>
          )}
        </div>

        {episodePreviewSrc ? (
          renderVideoPlayer(
            episodePreviewSrc,
            `${detail.project.name} · ${detail.episode.title}`,
          )
        ) : episodePreviewPending ? (
          <div
            className="rounded-xl p-10 text-center text-xs"
            style={{ background: "var(--aurora-chip)", color: "var(--aurora-fg4)" }}
          >
            {st.preparingStream}
          </div>
        ) : (
          <div
            className="rounded-xl p-10 text-center text-xs"
            style={{ background: "var(--aurora-chip)", color: "var(--aurora-fg4)" }}
          >
            {st.notRenderedYet}
          </div>
        )}
      </Glass>

      <Glass padding="18px" radius={16} className="space-y-4 min-w-0">
        <div>
          <h3 className="text-sm font-semibold" style={{ color: "var(--aurora-fg1)" }}>
            {st.archiveTitle}
          </h3>
          <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--aurora-fg3)" }}>
            {st.archiveDesc}
          </p>
        </div>

        <div>
          <label className="block text-xs mb-1.5" style={{ color: "var(--aurora-fg2)" }}>
            {st.targetConversation}
          </label>
          <CustomSelect
            value={targetConvId}
            onChange={onSelectTargetConv}
            options={[
              { value: "", label: fmt(st.newDedicatedConv, { name: detail.project.name }) },
              ...conversations.map((c) => ({ value: c.id, label: c.title || st.untitledConv })),
            ]}
            variant="field"
            size="sm"
            searchable={conversations.length > 8}
            style={{ padding: "8px 10px", borderRadius: 10, fontSize: 13 }}
            ariaLabel={st.targetConversation}
            menuTitle={st.targetConversation}
          />
        </div>

        <div>
          <label className="block text-xs mb-1.5" style={{ color: "var(--aurora-fg2)" }}>
            {st.optionalNote}
          </label>
          <input
            value={publishNote}
            onChange={(e) => onPublishNoteChange(e.target.value)}
            placeholder={st.publishNotePlaceholder}
            style={STUDIO_FIELD_STYLE}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2.5 pt-1">
          <Btn
            icon="sparkles"
            onClick={onPublishToChat}
            disabled={busyAction === "publish"}
          >
            {busyAction === "publish" ? st.archivingAndSending : st.sendToChatPlay}
          </Btn>

          <Btn icon="rocket" variant="ghost" onClick={onGoPublishTab}>
            {st.goMultiPlatform}
          </Btn>

          {publishedConvId && (
            <Btn
              icon="message"
              variant="ghost"
              onClick={() => onOpenPublishedChat(publishedConvId)}
            >
              {st.openChatNow}
            </Btn>
          )}
        </div>
      </Glass>
    </div>
  );
}
