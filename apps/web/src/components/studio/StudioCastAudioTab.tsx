"use client";

import { useMediaTicketReady } from "@/lib/media-source";

import { Icon } from "@/components/aurora/Icon";
import { Btn, Glass } from "@/components/aurora/primitives";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { fmt, useI18n } from "@/lib/i18n";
import {
  studioApi,
  studioAssetUrl,
  type StudioBgmItem,
  type StudioCharacter,
  type StudioEpisodeDetail,
  type StudioVoiceOption,
} from "@/lib/studio-api";
import { STUDIO_FIELD_STYLE } from "./studio-constants";

interface StudioCastAudioTabProps {
  detail: StudioEpisodeDetail;
  voices: StudioVoiceOption[];
  bgmList: StudioBgmItem[];
  bgmPrompt: string;
  onBgmPromptChange: (v: string) => void;
  busyAction: string;
  onGenerateBgm: () => void;
  onReloadEpisode: (eid: string) => Promise<void>;
  onNotify: (ok: boolean, text: string) => void;
}

export function StudioCastAudioTab({
  detail,
  voices,
  bgmList,
  bgmPrompt,
  onBgmPromptChange,
  busyAction,
  onGenerateBgm,
  onReloadEpisode,
  onNotify,
}: StudioCastAudioTabProps) {
  const mediaReady = useMediaTicketReady();
  const { t } = useI18n();
  const st = t.studio;

  return (
    <div className="space-y-4">
      <Glass padding="16px" radius={16}>
        <h3 className="text-sm font-semibold mb-3" style={{ color: "var(--aurora-fg1)" }}>
          {fmt(st.charactersTitle, { count: detail.characters.length })}
        </h3>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          {detail.characters.map((ch: StudioCharacter) => (
            <div
              key={ch.id}
              className="rounded-xl p-3 flex flex-col gap-2"
              style={{
                background: "var(--aurora-chip)",
                border: "1px solid var(--aurora-border)",
              }}
            >
              <div className="flex items-center gap-2.5">
                {ch.reference_path ? (
                  <img
                    src={mediaReady ? studioAssetUrl(ch.reference_path) : undefined}
                    alt={ch.name}
                    className="h-12 w-12 rounded-lg object-cover shrink-0"
                  />
                ) : (
                  <div
                    className="h-12 w-12 rounded-lg flex items-center justify-center shrink-0"
                    style={{ background: "var(--aurora-surface-solid)" }}
                  >
                    <Icon name="user" size={18} />
                  </div>
                )}
                <div className="min-w-0">
                  <div className="text-sm font-semibold truncate" style={{ color: "var(--aurora-fg1)" }}>
                    {ch.name}
                  </div>
                  <div className="text-xs truncate" style={{ color: "var(--aurora-fg3)" }}>
                    {ch.role || st.roleFallback}
                  </div>
                </div>
              </div>
              <CustomSelect
                value={ch.voice}
                onChange={async (v) => {
                  await studioApi.updateCharacter(ch.id, { voice: v });
                  await onReloadEpisode(detail.episode.id);
                  onNotify(true, fmt(st.voiceUpdatedToast, { name: ch.name, voice: v }));
                }}
                options={voices.map((v) => ({ value: v.id, label: v.label }))}
                variant="field"
                size="sm"
                searchable={voices.length > 8}
                style={{ padding: "8px 10px", borderRadius: 10, fontSize: 13 }}
                ariaLabel={fmt(st.selectVoiceAria, { name: ch.name })}
                menuTitle={fmt(st.selectVoiceAria, { name: ch.name })}
              />
            </div>
          ))}
        </div>
      </Glass>

      <Glass padding="16px" radius={16} className="space-y-3">
        <h3 className="text-sm font-semibold" style={{ color: "var(--aurora-fg1)" }}>
          {st.bgmTitle}
        </h3>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_auto]">
          <input
            value={bgmPrompt}
            onChange={(e) => onBgmPromptChange(e.target.value)}
            placeholder={st.bgmPromptPlaceholder}
            style={STUDIO_FIELD_STYLE}
          />
          <Btn
            icon="music"
            onClick={onGenerateBgm}
            disabled={busyAction === "bgm_gen" || !bgmPrompt.trim()}
          >
            {busyAction === "bgm_gen" ? st.composingBgm : st.generateBgm}
          </Btn>
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
          <div>
            <label className="block text-[11px] mb-1" style={{ color: "var(--aurora-fg3)" }}>
              {st.boundBgm}
            </label>
            <CustomSelect
              value={detail.episode.bgm_path || ""}
              onChange={async (v) => {
                await studioApi.updateEpisode(detail.episode.id, { bgm_path: v });
                await onReloadEpisode(detail.episode.id);
              }}
              options={[
                { value: "", label: st.noBgm },
                ...bgmList.map((b) => ({ value: b.path, label: b.name })),
              ]}
              variant="field"
              size="sm"
              searchable={bgmList.length > 8}
              style={{ padding: "8px 10px", borderRadius: 10, fontSize: 13 }}
              ariaLabel={st.boundBgm}
              menuTitle={st.boundBgm}
            />
          </div>

          <div>
            <label className="block text-[11px] mb-1" style={{ color: "var(--aurora-fg3)" }}>
              {st.titleBannerLabel}
            </label>
            <input
              defaultValue={detail.episode.title_banner || ""}
              onBlur={(e) =>
                void studioApi.updateEpisode(detail.episode.id, { title_banner: e.target.value })
              }
              placeholder={st.titleBannerPlaceholder}
              style={STUDIO_FIELD_STYLE}
            />
          </div>

          <div>
            <label className="block text-[11px] mb-1" style={{ color: "var(--aurora-fg3)" }}>
              {st.endCardLabel}
            </label>
            <input
              defaultValue={detail.episode.end_card || ""}
              onBlur={(e) =>
                void studioApi.updateEpisode(detail.episode.id, { end_card: e.target.value })
              }
              placeholder={st.endCardPlaceholder}
              style={STUDIO_FIELD_STYLE}
            />
          </div>
        </div>
      </Glass>
    </div>
  );
}
