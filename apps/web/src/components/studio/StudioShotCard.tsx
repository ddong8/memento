"use client";

import { useMediaTicketReady } from "@/lib/media-source";

import type { ReactNode } from "react";
import { Glass } from "@/components/aurora/primitives";
import { SiWechat } from "@/components/icons/BrandIcons";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { applyMediaSessionMetadata } from "@/components/viewers/media-session";
import { fmt, useI18n } from "@/lib/i18n";
import { getShareToWeChatLabel, shareMediaFile } from "@/lib/media-share";
import { studioAssetUrl, type StudioShot } from "@/lib/studio-api";
import {
  CAMERA_ANGLE_OPTION_KEYS,
  FX_OPTION_KEYS,
  MOTION_OPTION_KEYS,
  SFX_OPTION_KEYS,
  SHOT_SCALE_OPTION_KEYS,
  STUDIO_FIELD_STYLE,
  TRANSITION_OPTION_KEYS,
  VOICE_SPACE_OPTION_KEYS,
} from "./studio-constants";

interface StudioShotCardProps {
  shot: StudioShot;
  aspect: string;
  busyAction: string;
  onShotPatch: (sid: string, patch: Partial<StudioShot>) => Promise<void>;
  onShotAction: (
    sid: string,
    kind: "generate" | "tts" | "animate" | "linkprev" | "lipsync",
  ) => void;
  renderShotClip: (assetPath: string) => ReactNode;
}

export function StudioShotCard({
  shot,
  aspect,
  busyAction,
  onShotPatch,
  onShotAction,
  renderShotClip,
}: StudioShotCardProps) {
  const mediaReady = useMediaTicketReady();
  const { t } = useI18n();
  const st = t.studio;
  const activeCand = shot.active_candidate;
  const isClip = activeCand?.kind === "clip";

  return (
    <Glass padding="14px 16px" radius={16}>
      <div className="grid grid-cols-1 gap-4 md:grid-cols-[176px_1fr]">
        <div className="flex flex-col gap-2">
          <div
            className="relative w-full overflow-hidden rounded-xl flex items-center justify-center"
            style={{
              aspectRatio: aspect === "landscape" ? "16 / 9" : "9 / 16",
              maxHeight: 290,
              background: "var(--aurora-chip)",
              border: "1px solid var(--aurora-border)",
            }}
          >
            {activeCand ? (
              isClip ? (
                renderShotClip(activeCand.path)
              ) : (
                <img
                  src={mediaReady ? studioAssetUrl(activeCand.path) : undefined}
                  alt={fmt(st.shotAlt, { n: shot.sort_order })}
                  className="h-full w-full object-cover"
                />
              )
            ) : (
              <span className="text-xs" style={{ color: "var(--aurora-fg4)" }}>
                {st.noFrameYet}
              </span>
            )}
            <span
              className="absolute left-2 top-2 rounded-md px-2 py-0.5 text-[11px] font-semibold"
              style={{ background: "rgba(0, 0, 0, 0.72)", color: "#FFFFFF" }}
            >
              #{shot.sort_order} {isClip ? st.clipTag : st.stillTag}
            </span>
          </div>

          <div className="grid grid-cols-3 gap-1.5">
            <button
              type="button"
              onClick={() => onShotAction(shot.id, "generate")}
              disabled={!!busyAction}
              className="rounded-lg px-2 py-1.5 text-[11px] font-medium"
              style={{
                background: "var(--aurora-chip)",
                border: "1px solid var(--aurora-border)",
                color: "var(--aurora-fg1)",
                cursor: "pointer",
              }}
            >
              {busyAction === `generate:${shot.id}` ? st.generating : st.rollImage}
            </button>
            <button
              type="button"
              onClick={() => onShotAction(shot.id, "animate")}
              disabled={!!busyAction}
              className="rounded-lg px-2 py-1.5 text-[11px] font-medium"
              style={{
                background: "var(--aurora-chip)",
                border: "1px solid var(--aurora-border)",
                color: "var(--aurora-fg1)",
                cursor: "pointer",
              }}
            >
              {busyAction === `animate:${shot.id}` ? st.animating : st.toVideo}
            </button>
            <button
              type="button"
              onClick={() => onShotAction(shot.id, "tts")}
              disabled={!!busyAction}
              className="rounded-lg px-2 py-1.5 text-[11px] font-medium"
              style={{
                background: "var(--aurora-chip)",
                border: "1px solid var(--aurora-border)",
                color: "var(--aurora-fg1)",
                cursor: "pointer",
              }}
            >
              {busyAction === `tts:${shot.id}` ? st.synthesizing : st.previewVoice}
            </button>
          </div>

          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              onClick={() => onShotAction(shot.id, "lipsync")}
              disabled={!!busyAction || !shot.dialogue}
              className="rounded-lg px-2 py-1.5 text-[11px] font-medium"
              style={{
                background: shot.lip_sync ? "var(--aurora-send-bg)" : "var(--aurora-chip)",
                border: `1px solid ${shot.lip_sync ? "var(--aurora-send-bg)" : "var(--aurora-border)"}`,
                color: shot.lip_sync ? "var(--aurora-send-fg)" : "var(--aurora-fg1)",
                cursor: "pointer",
                opacity: !shot.dialogue ? 0.5 : 1,
              }}
            >
              {busyAction === `lipsync:${shot.id}` ? st.lipsyncing : st.lipsync}
            </button>
            <button
              type="button"
              onClick={() => onShotAction(shot.id, "linkprev")}
              disabled={!!busyAction || shot.sort_order <= 1}
              className="rounded-lg px-2 py-1.5 text-[11px] font-medium"
              style={{
                background: "var(--aurora-chip)",
                border: "1px solid var(--aurora-border)",
                color: "var(--aurora-fg1)",
                cursor: "pointer",
                opacity: shot.sort_order <= 1 ? 0.5 : 1,
              }}
            >
              {busyAction === `linkprev:${shot.id}` ? st.extractingFrame : st.usePrevFrame}
            </button>
          </div>

          {shot.tts_preview_path && (
            <div className="flex items-center gap-2">
              <audio
                src={mediaReady ? studioAssetUrl(shot.tts_preview_path) : undefined}
                controls
                className="flex-1 min-w-0 h-8"
                onPlay={() =>
                  applyMediaSessionMetadata({
                    title:
                      shot.dialogue?.trim() ||
                      fmt(st.shotVoicePreviewTitle, { n: shot.sort_order }),
                    playbackState: "playing",
                  })
                }
                onPause={() =>
                  applyMediaSessionMetadata({
                    title:
                      shot.dialogue?.trim() ||
                      fmt(st.shotVoicePreviewTitle, { n: shot.sort_order }),
                    playbackState: "paused",
                  })
                }
              />
              <button
                type="button"
                onClick={() =>
                  void shareMediaFile({
                    url: studioAssetUrl(shot.tts_preview_path!),
                    filename: `shot-${shot.sort_order}-voice.mp3`,
                    mimeType: "audio/mpeg",
                    title: shot.dialogue?.trim() || fmt(st.shotVoiceTitle, { n: shot.sort_order }),
                    preferWeChat: true,
                  })
                }
                aria-label={st.shareVoiceAria}
                className="inline-flex items-center gap-1 px-2 h-8 rounded-lg bg-[#07C160]/12 hover:bg-[#07C160]/20 text-[#07C160] border border-[#07C160]/25 text-[11px] font-medium shrink-0 cursor-pointer transition-colors"
              >
                <SiWechat size={13} />
                <span>{getShareToWeChatLabel()}</span>
              </button>
            </div>
          )}
        </div>

        <div className="space-y-2.5 min-w-0">
          <div>
            <label className="block text-[11px] mb-1" style={{ color: "var(--aurora-fg3)" }}>
              {st.dialogueLabel}
            </label>
            <input
              defaultValue={shot.dialogue}
              onBlur={(e) => {
                if (e.target.value !== shot.dialogue) {
                  void onShotPatch(shot.id, { dialogue: e.target.value });
                }
              }}
              style={STUDIO_FIELD_STYLE}
            />
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div>
              <label className="block text-[11px] mb-1" style={{ color: "var(--aurora-fg3)" }}>
                {st.actingLabel}
              </label>
              <input
                defaultValue={shot.acting || ""}
                placeholder={st.actingPlaceholder}
                onBlur={(e) => {
                  if (e.target.value !== (shot.acting || "")) {
                    void onShotPatch(shot.id, { acting: e.target.value });
                  }
                }}
                style={STUDIO_FIELD_STYLE}
              />
            </div>
            <div>
              <label className="block text-[11px] mb-1" style={{ color: "var(--aurora-fg3)" }}>
                {st.overlayLabel}
              </label>
              <input
                defaultValue={shot.overlay_text || ""}
                placeholder={st.overlayPlaceholder}
                onBlur={(e) => {
                  if (e.target.value !== (shot.overlay_text || "")) {
                    void onShotPatch(shot.id, { overlay_text: e.target.value });
                  }
                }}
                style={STUDIO_FIELD_STYLE}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 items-center">
            <CustomSelect
              value={shot.shot_scale || ""}
              onChange={(v) => void onShotPatch(shot.id, { shot_scale: v })}
              options={SHOT_SCALE_OPTION_KEYS.map((o) => ({ value: o.id, label: st[o.key] }))}
              variant="field"
              size="sm"
              style={{ padding: "8px 10px", borderRadius: 10, fontSize: 13 }}
              ariaLabel={st.shotScaleAria}
              menuTitle={st.shotScaleAria}
            />

            <CustomSelect
              value={shot.camera_angle || ""}
              onChange={(v) => void onShotPatch(shot.id, { camera_angle: v })}
              options={CAMERA_ANGLE_OPTION_KEYS.map((o) => ({ value: o.id, label: st[o.key] }))}
              variant="field"
              size="sm"
              style={{ padding: "8px 10px", borderRadius: 10, fontSize: 13 }}
              ariaLabel={st.cameraAngleAria}
              menuTitle={st.cameraAngleAria}
            />

            <label
              className="inline-flex items-center gap-1.5 text-xs cursor-pointer px-2"
              style={{ color: "var(--aurora-fg2)" }}
            >
              <input
                type="checkbox"
                checked={Boolean(shot.lip_sync)}
                onChange={(e) => void onShotPatch(shot.id, { lip_sync: e.target.checked })}
              />
              {st.closeupLipsync}
            </label>

            <label
              className="inline-flex items-center gap-1.5 text-xs cursor-pointer px-2"
              style={{ color: "var(--aurora-fg2)" }}
            >
              <input
                type="checkbox"
                checked={Boolean(shot.link_prev)}
                disabled={shot.sort_order <= 1}
                onChange={(e) => void onShotPatch(shot.id, { link_prev: e.target.checked })}
              />
              {st.linkPrevFrame}
            </label>
          </div>

          <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
            <CustomSelect
              value={shot.motion || "zoom_in"}
              onChange={(v) => void onShotPatch(shot.id, { motion: v })}
              options={MOTION_OPTION_KEYS.map((o) => ({ value: o.id, label: st[o.key] }))}
              variant="field"
              size="sm"
              style={{ padding: "8px 10px", borderRadius: 10, fontSize: 13 }}
              ariaLabel={st.motionAria}
              menuTitle={st.motionAria}
            />

            <CustomSelect
              value={shot.voice_space || "indoor_room"}
              onChange={(v) => void onShotPatch(shot.id, { voice_space: v })}
              options={VOICE_SPACE_OPTION_KEYS.map((o) => ({ value: o.id, label: st[o.key] }))}
              variant="field"
              size="sm"
              style={{ padding: "8px 10px", borderRadius: 10, fontSize: 13 }}
              ariaLabel={st.voiceSpaceAria}
              menuTitle={st.voiceSpaceAria}
            />

            <CustomSelect
              value={shot.fx || ""}
              onChange={(v) => void onShotPatch(shot.id, { fx: v })}
              options={FX_OPTION_KEYS.map((o) => ({ value: o.id, label: st[o.key] }))}
              variant="field"
              size="sm"
              style={{ padding: "8px 10px", borderRadius: 10, fontSize: 13 }}
              ariaLabel={st.fxAria}
              menuTitle={st.fxAria}
            />

            <CustomSelect
              value={shot.sfx || ""}
              onChange={(v) => void onShotPatch(shot.id, { sfx: v })}
              options={SFX_OPTION_KEYS.map((o) => ({ value: o.id, label: st[o.key] }))}
              variant="field"
              size="sm"
              searchable
              style={{ padding: "8px 10px", borderRadius: 10, fontSize: 13 }}
              ariaLabel={st.sfxAria}
              menuTitle={st.sfxAria}
            />

            <CustomSelect
              value={shot.transition || ""}
              onChange={(v) => void onShotPatch(shot.id, { transition: v })}
              options={TRANSITION_OPTION_KEYS.map((o) => ({ value: o.id, label: st[o.key] }))}
              variant="field"
              size="sm"
              style={{ padding: "8px 10px", borderRadius: 10, fontSize: 13 }}
              ariaLabel={st.transitionAria}
              menuTitle={st.transitionAria}
            />
          </div>
        </div>
      </div>
    </Glass>
  );
}
