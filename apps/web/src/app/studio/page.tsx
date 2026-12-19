"use client";

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { api, AskConversationSummary } from "@/lib/api-client";
import { INLINE_VIDEO_ATTRS, appendIosFirstFrameHash, applyInlineVideoAttributes } from "@/lib/video-compat";
import { readLastAskConversationId, setLastAskConversationId } from "@/lib/ask/last-conversation";
import { useRouteShown } from "@/components/layout/RouteKeepAlive";
import { useVisibilityPoll } from "@/hooks/useVisibilityPoll";
import { usePlugins } from "@/lib/plugins-context";
import { fmt, useI18n } from "@/lib/i18n";
import {
  studioApi,
  studioAssetUrl,
  studioEpisodeVideoUrl,
  StudioBatchState,
  StudioBgmItem,
  StudioCharacter,
  StudioColabAccount,
  StudioComputeState,
  StudioEpisode,
  StudioEpisodeDetail,
  StudioHealth,
  StudioPreset,
  StudioProject,
  StudioShot,
  StudioTask,
  StudioVoiceOption,
} from "@/lib/studio-api";
import { Icon } from "@/components/aurora/Icon";
import { SiWechat } from "@/components/icons/BrandIcons";
import { getShareToWeChatLabel, shareMediaFile } from "@/lib/media-share";
import { Btn, Chip, Glass, Skeleton } from "@/components/aurora/primitives";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { applyMediaSessionMetadata } from "@/components/viewers/media-session";

const StudioComputePanel = dynamic(
  () => import("@/components/studio/StudioComputePanel").then((m) => m.StudioComputePanel),
  { ssr: false },
);
const StudioPublishPanel = dynamic(
  () => import("@/components/studio/StudioPublishPanel").then((m) => m.StudioPublishPanel),
  { ssr: false },
);
const VideoPlayer = dynamic(
  () => import("@/components/viewers/VideoPlayer").then((m) => m.VideoPlayer),
  { ssr: false },
);

type StudioTab = "storyboard" | "cast_audio" | "screening" | "publish" | "compute";

const VALID_TABS: StudioTab[] = ["storyboard", "cast_audio", "screening", "publish", "compute"];

import type { Translations } from "@/lib/i18n/zh-CN";

type StudioStrings = Translations["studio"];

const MOTION_OPTION_KEYS: Array<{ id: string; key: keyof StudioStrings }> = [
  { id: "zoom_in", key: "motion_zoom_in" },
  { id: "zoom_in_handheld", key: "motion_zoom_in_handheld" },
  { id: "shock_zoom", key: "motion_shock_zoom" },
  { id: "zoom_out", key: "motion_zoom_out" },
  { id: "pan_left", key: "motion_pan_left" },
  { id: "pan_right", key: "motion_pan_right" },
  { id: "static", key: "motion_static" },
];

const VOICE_SPACE_OPTION_KEYS: Array<{ id: string; key: keyof StudioStrings }> = [
  { id: "indoor_room", key: "voiceSpace_indoor_room" },
  { id: "close_whisper", key: "voiceSpace_close_whisper" },
  { id: "behind_door_ghost", key: "voiceSpace_behind_door_ghost" },
  { id: "cemetery_outdoor", key: "voiceSpace_cemetery_outdoor" },
  { id: "dry", key: "voiceSpace_dry" },
];

const FX_OPTION_KEYS: Array<{ id: string; key: keyof StudioStrings }> = [
  { id: "", key: "fx_none" },
  { id: "rain_mist", key: "fx_rain_mist" },
  { id: "flicker", key: "fx_flicker" },
  { id: "chromatic_shock", key: "fx_chromatic_shock" },
  { id: "riser_shake", key: "fx_riser_shake" },
  { id: "shake", key: "fx_shake" },
];

const SFX_OPTION_KEYS: Array<{ id: string; key: keyof StudioStrings }> = [
  { id: "", key: "sfx_none" },
  { id: "page_turn", key: "sfx_page_turn" },
  { id: "flashlight_click", key: "sfx_flashlight_click" },
  { id: "midnight_bell", key: "sfx_midnight_bell" },
  { id: "bulb_buzz", key: "sfx_bulb_buzz" },
  { id: "knock_3", key: "sfx_knock_3" },
  { id: "heartbeat", key: "sfx_heartbeat" },
  { id: "horror_boom", key: "sfx_horror_boom" },
  { id: "lock_slide,riser_cut", key: "sfx_lock_slide" },
];

const TRANSITION_OPTION_KEYS: Array<{ id: string; key: keyof StudioStrings }> = [
  { id: "", key: "transition_default" },
  { id: "cut", key: "transition_cut" },
  { id: "flash", key: "transition_flash" },
  { id: "fade", key: "transition_fade" },
];

const SHOT_SCALE_OPTION_KEYS: Array<{ id: string; key: keyof StudioStrings }> = [
  { id: "", key: "shotScale_auto" },
  { id: "wide", key: "shotScale_wide" },
  { id: "medium", key: "shotScale_medium" },
  { id: "ots", key: "shotScale_ots" },
  { id: "closeup", key: "shotScale_closeup" },
  { id: "extreme_closeup", key: "shotScale_extreme_closeup" },
];

const CAMERA_ANGLE_OPTION_KEYS: Array<{ id: string; key: keyof StudioStrings }> = [
  { id: "", key: "cameraAngle_default" },
  { id: "eye_level", key: "cameraAngle_eye_level" },
  { id: "low_angle", key: "cameraAngle_low_angle" },
  { id: "high_angle", key: "cameraAngle_high_angle" },
  { id: "dutch", key: "cameraAngle_dutch" },
];

const FALLBACK_PRESET_STYLES: Record<string, { labelKey: keyof StudioStrings; style: string; subtitle_preset: string }> = {
  chinese_viral_skit: {
    labelKey: "preset_chinese_viral_skit",
    style:
      "grounded contemporary mainland Chinese slice-of-life comedy and twist short video shot on Sony FX6 and ARRI Alexa Mini with 35mm and 50mm documentary-cinema primes, authentic everyday native mainland Han Chinese faces with natural ordinary non-influencer appearance, soft natural East Asian brow ridge and moderate nose bridge, natural monolid or inner-double eyelids, warm natural Chinese yellow-undertone skin with subtle pores and realistic age details, everyday mainland Chinese hairstyles and grounded domestic clothing, authentic lived-in mainland Chinese everyday environments with real local Chinese details and signage, zero Eurasian or mixed-race deep-set eyes, zero Korean plastic-surgery V-chin idol look, zero Westernized marble mansion or sterile European interior, realistic human skin micro-texture, subtle pores, zero airbrushing or beauty-filter smoothing, story-driven natural lighting with organic shadow falloff, candid lively relatable micro-expressions and comedic timing, subtle organic 35mm film grain, true live-action handheld photography",
    subtitle_preset: "cinema_sub",
  },
  live_action_drama: {
    labelKey: "preset_live_action_drama",
    style:
      "high-budget contemporary mainland Chinese S+ streaming television drama shot on ARRI Alexa Mini and Sony FX6 with 35mm, 50mm, and 85mm cinema prime lenses, authentic everyday native mainland Han Chinese faces with natural ordinary non-influencer appearance, soft natural East Asian brow ridge and moderate nose bridge, natural monolid or inner-double eyelids, warm natural Chinese yellow-undertone skin with subtle pores and realistic age details, everyday mainland Chinese hairstyles and grounded domestic clothing, authentic lived-in mainland Chinese everyday environments with real local Chinese details and signage, zero Eurasian or mixed-race deep-set eyes, zero Korean plastic-surgery V-chin idol look, zero Westernized marble mansion or sterile European interior, realistic human skin micro-texture, subtle pores, fine natural expression lines, zero airbrushing or beauty-filter smoothing, story-driven natural lighting with organic shadow falloff, restrained candid micro-expressions, subtle organic 35mm film grain, true live-action cinematography",
    subtitle_preset: "cinema_sub",
  },
  urban_romance: {
    labelKey: "preset_urban_romance",
    style:
      "contemporary mainland Chinese urban life television cinematography (Tencent/iQIYI S+ live-action look), shot on Sony FX6 cinema camera with 35mm and 50mm cinema primes, authentic everyday native mainland Han Chinese faces with natural ordinary non-influencer appearance, soft natural East Asian brow ridge and moderate nose bridge, natural monolid or inner-double eyelids, warm natural Chinese yellow-undertone skin with subtle pores, authentic lived-in mainland Chinese apartments, tea shops, and offices, zero Eurasian or mixed-race deep-set eyes, zero Korean plastic-surgery V-chin idol look, story-driven natural daylight or warm practical interior lighting, restrained candid human micro-expressions, subtle 35mm film grain, true live-action footage",
    subtitle_preset: "manga_gold",
  },
  costume_drama: {
    labelKey: "preset_costume_drama",
    style:
      "high-budget Chinese historical costume television drama shot on ARRI Alexa LF cinema camera with anamorphic prime lenses, authentic live-action native Han Chinese actors with natural East Asian bone structure, soft brow ridge, realistic human skin micro-texture and subtle pores, zero mixed-race features or airbrushed CGI look, tactile real silk, linen, and hand-stitched embroidery textures, authentic weathered Chinese grey-brick courtyard and wooden architectural details, story-driven natural daylight, mist, or warm candlelight with organic shadow falloff, restrained human micro-expressions, subtle 35mm film grain, true live-action cinematography",
    subtitle_preset: "manga_gold",
  },
  suspense_anime: {
    labelKey: "preset_suspense_anime",
    style:
      "dark Chinese supernatural anime comic style, moody volumetric lighting, crisp ink linework, cinematic suspense framing, rich shadows, masterpiece",
    subtitle_preset: "manga_gold",
  },
};

function buildFallbackPresets(st: StudioStrings): Record<string, StudioPreset> {
  const out: Record<string, StudioPreset> = {};
  for (const [id, spec] of Object.entries(FALLBACK_PRESET_STYLES)) {
    out[id] = { label: st[spec.labelKey], style: spec.style, subtitle_preset: spec.subtitle_preset };
  }
  return out;
}

const fieldStyle = {
  width: "100%",
  maxWidth: "100%",
  minWidth: 0,
  background: "var(--aurora-chip)",
  border: "1px solid var(--aurora-border)",
  borderRadius: 10,
  padding: "8px 10px",
  color: "var(--aurora-fg1)",
  fontSize: 13,
  outline: "none",
} as const;

function StudioInner() {
  const { t } = useI18n();
  const st = t.studio;
  const router = useRouter();
  const searchParams = useSearchParams();
  const initialProjectParam = searchParams.get("project") || "";
  const initialEpisodeParam = searchParams.get("episode") || "";
  const initialTabParam = searchParams.get("tab") || "";

  const [health, setHealth] = useState<StudioHealth | null>(null);
  const [projects, setProjects] = useState<StudioProject[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>(initialProjectParam);
  const [episodes, setEpisodes] = useState<StudioEpisode[]>([]);
  const [selectedEpisodeId, setSelectedEpisodeId] = useState<string>(initialEpisodeParam);
  const [detail, setDetail] = useState<StudioEpisodeDetail | null>(null);
  const [voices, setVoices] = useState<StudioVoiceOption[]>([]);
  const [bgmList, setBgmList] = useState<StudioBgmItem[]>([]);
  const [conversations, setConversations] = useState<AskConversationSummary[]>([]);
  const [compute, setCompute] = useState<StudioComputeState | null>(null);
  const [colabAccount, setColabAccount] = useState<StudioColabAccount | null>(null);

  const [activeTab, setActiveTabState] = useState<StudioTab>(() => {
    if (VALID_TABS.includes(initialTabParam as StudioTab)) {
      return initialTabParam as StudioTab;
    }
    if (typeof window !== "undefined") {
      const saved = sessionStorage.getItem("memento_studio_active_tab");
      if (saved && VALID_TABS.includes(saved as StudioTab)) {
        return saved as StudioTab;
      }
    }
    return "storyboard";
  });
  const setActiveTab = useCallback((next: StudioTab) => {
    setActiveTabState(next);
    if (typeof window !== "undefined") {
      try {
        sessionStorage.setItem("memento_studio_active_tab", next);
      } catch {}
    }
  }, []);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string>("");
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  // Project / Episode create inline state
  const [presets, setPresets] = useState<Record<string, StudioPreset>>(() => buildFallbackPresets(st));
  const [showNewProject, setShowNewProject] = useState(false);
  const [newProjPreset, setNewProjPreset] = useState("chinese_viral_skit");
  const [newProjName, setNewProjName] = useState("");
  const [newProjStyle, setNewProjStyle] = useState(FALLBACK_PRESET_STYLES.chinese_viral_skit.style);
  const [storyDraft, setStoryDraft] = useState("");
  const [breakdownCount, setBreakdownCount] = useState(14);
  const [batchState, setBatchState] = useState<StudioBatchState | null>(null);
  const [chainFrames, setChainFrames] = useState(true);

  // Lyria BGM prompt
  const [bgmPrompt, setBgmPrompt] = useState(
    "Cinematic dark Chinese folklore supernatural suspense film score, purely instrumental, eerie erhu and deep cello drone, escalating tension strings"
  );

  // Publish to chat state
  const [targetConvId, setTargetConvId] = useState<string>("");
  const targetConvManuallyPickedRef = useRef(false);
  const [publishNote, setPublishNote] = useState<string>("");
  const [publishedConvId, setPublishedConvId] = useState<string>("");
  const [publishedVideoUrl, setPublishedVideoUrl] = useState<string>("");
  const [renderVersionOverride, setRenderVersionOverride] = useState<string>("");
  const [renderTask, setRenderTask] = useState<StudioTask | null>(null);

  const notify = useCallback((ok: boolean, text: string) => {
    setNotice({ ok, text });
  }, []);

  const loadEpisode = useCallback(async (eid: string) => {
    if (!eid) return;
    try {
      const epDetail = await studioApi.getEpisode(eid);
      setDetail(epDetail);
      setStoryDraft(epDetail.episode.story_text || "");
      setRenderTask(epDetail.last_task || null);
      setPublishedVideoUrl("");
      setRenderVersionOverride("");
    } catch (e) {
      notify(false, fmt(st.loadEpisodeFailed, { msg: (e as Error).message }));
    }
  }, [notify, st.loadEpisodeFailed]);

  const loadProject = useCallback(async (pid: string, preferEpisodeId?: string) => {
    if (!pid) return;
    try {
      const data = await studioApi.getProject(pid);
      setEpisodes(data.episodes || []);
      const pick =
        (preferEpisodeId && data.episodes.find((ep) => ep.id === preferEpisodeId)?.id) ||
        data.episodes[0]?.id ||
        "";
      setSelectedEpisodeId(pick);
      if (pick) {
        await loadEpisode(pick);
      } else {
        setDetail(null);
      }
    } catch (e) {
      notify(false, fmt(st.loadProjectFailed, { msg: (e as Error).message }));
    }
  }, [loadEpisode, notify, st.loadProjectFailed]);

  const [bootstrapTick, setBootstrapTick] = useState(0);
  const bootstrap = useCallback(() => {
    setLoading(true);
    setBootstrapTick((n) => n + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      try {
        const [h, convs] = await Promise.all([
          studioApi.health(),
          api.listAskConversations(undefined, 30).catch(() => [] as AskConversationSummary[]),
        ]);
        if (cancelled) return;
        setHealth(h);
        setCompute(h.compute || null);
        setConversations(Array.isArray(convs) ? convs : []);
        if (typeof window !== "undefined" && !targetConvManuallyPickedRef.current) {
          const lastConv = readLastAskConversationId() || "";
          if (lastConv && convs.some((c) => c.id === lastConv)) {
            setTargetConvId(lastConv);
          }
        }
        if (!h.online) {
          return;
        }
        const [projRes, voiceRes, bgmRes, presetRes] = await Promise.all([
          studioApi.listProjects(),
          studioApi.listVoices().catch(() => ({ voices: [] })),
          studioApi.listBgm().catch(() => ({ items: [] })),
          studioApi.listPresets().catch(() => ({ presets: buildFallbackPresets(st) })),
        ]);
        if (cancelled) return;
        // 非阻塞同步真实 Colab 计算单元余额与云端在线实例
        void studioApi
          .computeAccount(false)
          .then((res) => {
            if (cancelled) return;
            setColabAccount(res.account);
            setCompute(res.compute);
          })
          .catch(() => {});
        const list = projRes.projects || [];
        setProjects(list);
        setVoices(voiceRes.voices || []);
        setBgmList(bgmRes.items || []);
        if (presetRes.presets && Object.keys(presetRes.presets).length > 0) {
          setPresets(presetRes.presets);
          if (presetRes.presets.chinese_viral_skit?.style) {
            setNewProjStyle((prev) =>
              prev === FALLBACK_PRESET_STYLES.chinese_viral_skit.style
                ? presetRes.presets.chinese_viral_skit.style
                : prev
            );
          }
        }

        const targetProj =
          (initialProjectParam && list.find((p) => p.id === initialProjectParam)?.id) ||
          list[0]?.id ||
          "";
        setSelectedProjectId(targetProj);
        if (targetProj) {
          await loadProject(targetProj, initialEpisodeParam);
        }
      } catch (e) {
        if (!cancelled) notify(false, (e as Error).message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [bootstrapTick, initialEpisodeParam, initialProjectParam, loadProject, notify, st]);

  // Studio is kept alive by RouteKeepAlive: when returning from AI 执事, refresh conversation list
  // and follow the latest active conversation as publish target unless the user manually picked one.
  useRouteShown(() => {
    void api
      .listAskConversations(undefined, 30)
      .then((convs) => {
        if (!Array.isArray(convs)) return;
        setConversations(convs);
        if (!targetConvManuallyPickedRef.current) {
          const lastConv = readLastAskConversationId() || "";
          if (lastConv && convs.some((c) => c.id === lastConv)) {
            setTargetConvId(lastConv);
          }
        }
      })
      .catch(() => {});
  });

  // 算力处于连接/启动/运行/关机中或处于算力页时，由父级统一轮询（隐藏标签页与切离 /studio 自动暂停）
  const computeStatus = compute?.status;
  const computeActive = Boolean(computeStatus && computeStatus !== "offline" && computeStatus !== "error");
  useVisibilityPoll(
    async (signal) => {
      const res = await studioApi.computeStatus();
      if (!signal.aborted) setCompute(res.compute);
    },
    {
      intervalMs: computeActive ? 3500 : 15000,
      enabled: computeActive || activeTab === "compute",
      routePrefix: "/studio",
    },
  );

  // Poll render task if active
  const renderTaskId = renderTask?.id;
  const renderTaskStatus = renderTask?.status;
  const renderActive = Boolean(renderTaskId && renderTaskStatus && ["queued", "running"].includes(renderTaskStatus));
  useVisibilityPoll(
    async (signal) => {
      if (!renderTaskId) return;
      const res = await studioApi.getTask(renderTaskId);
      if (signal.aborted) return;
      setRenderTask(res.task);
      if (res.task.status === "succeeded" || res.task.status === "done") {
        setRenderVersionOverride(res.task.id || String(Date.now()));
        notify(true, st.renderSucceeded);
        if (selectedEpisodeId) void loadEpisode(selectedEpisodeId);
      } else if (res.task.status === "failed") {
        notify(false, fmt(st.renderFailed, { err: res.task.error || st.renderErrorFallback }));
      }
    },
    {
      intervalMs: 3000,
      enabled: renderActive,
      routePrefix: "/studio",
    },
  );

  // Poll batch job if running
  const batchRunning = Boolean(batchState?.running);
  useVisibilityPoll(
    async (signal) => {
      if (!selectedEpisodeId) return;
      const res = await studioApi.batchStatus(selectedEpisodeId);
      if (signal.aborted) return;
      setBatchState(res.batch);
      if (!res.batch.running) {
        await loadEpisode(selectedEpisodeId);
        const modeLabel =
          res.batch.mode === "upscale"
            ? st.batchDoneModeUpscale
            : res.batch.mode === "animate"
            ? st.batchDoneModeAnimate
            : st.batchDoneModeImages;
        notify(
          res.batch.failed === 0,
          fmt(st.batchCompletedToast, {
            mode: modeLabel,
            succeeded: res.batch.succeeded,
            total: res.batch.total,
            failed: res.batch.failed > 0 ? fmt(st.batchFailedSuffix, { count: res.batch.failed }) : "",
          }),
        );
      }
    },
    {
      intervalMs: 2500,
      enabled: Boolean(selectedEpisodeId && batchRunning),
      routePrefix: "/studio",
    },
  );

  const handleCreateProject = async () => {
    if (!newProjName.trim()) return;
    setBusyAction("create_project");
    try {
      const res = await studioApi.createProject({
        name: newProjName.trim(),
        style: newProjStyle.trim(),
        preset: newProjPreset,
        aspect: "vertical",
        default_engine: "external",
      });
      setNewProjName("");
      setShowNewProject(false);
      const listRes = await studioApi.listProjects();
      setProjects(listRes.projects || []);
      setSelectedProjectId(res.project.id);
      await loadProject(res.project.id, res.default_episode?.id || res.episode?.id);
      notify(true, fmt(st.projectCreatedToast, { name: res.project.name }));
    } catch (e) {
      notify(false, (e as Error).message);
    } finally {
      setBusyAction("");
    }
  };

  const handleBreakdown = async () => {
    if (!selectedEpisodeId || !storyDraft.trim()) return;
    setBusyAction("breakdown");
    try {
      await studioApi.breakdownEpisode(selectedEpisodeId, storyDraft.trim(), breakdownCount);
      await loadEpisode(selectedEpisodeId);
      notify(true, st.breakdownDoneToast);
    } catch (e) {
      notify(false, (e as Error).message);
    } finally {
      setBusyAction("");
    }
  };

  const handleShotPatch = async (sid: string, patch: Partial<StudioShot>) => {
    try {
      const res = await studioApi.updateShot(sid, patch);
      setDetail((prev) =>
        prev
          ? { ...prev, shots: prev.shots.map((s) => (s.id === sid ? res.shot : s)) }
          : prev
      );
    } catch (e) {
      notify(false, fmt(st.saveShotFailed, { msg: (e as Error).message }));
    }
  };

  const handleShotAction = async (
    sid: string,
    kind: "generate" | "tts" | "animate" | "linkprev" | "lipsync"
  ) => {
    setBusyAction(`${kind}:${sid}`);
    try {
      if (kind === "generate") {
        const res = await studioApi.generateShot(sid, 1);
        setDetail((prev) =>
          prev ? { ...prev, shots: prev.shots.map((s) => (s.id === sid ? res.shot : s)) } : prev
        );
        notify(true, st.shotImageGenerated);
      } else if (kind === "tts") {
        const res = await studioApi.ttsPreviewShot(sid);
        setDetail((prev) =>
          prev ? { ...prev, shots: prev.shots.map((s) => (s.id === sid ? res.shot : s)) } : prev
        );
        notify(true, fmt(st.ttsGenerated, { engine: res.engine || "TTS" }));
      } else if (kind === "linkprev") {
        const res = await studioApi.usePrevLastFrame(sid);
        setDetail((prev) =>
          prev ? { ...prev, shots: prev.shots.map((s) => (s.id === sid ? res.shot : s)) } : prev
        );
        notify(true, st.prevFrameLinked);
      } else if (kind === "lipsync") {
        const res = await studioApi.lipsyncShot(sid);
        setDetail((prev) =>
          prev ? { ...prev, shots: prev.shots.map((s) => (s.id === sid ? res.shot : s)) } : prev
        );
        notify(true, fmt(st.lipsyncDone, { source: res.source || "InfiniteTalk" }));
      } else {
        const res = await studioApi.animateShot(sid);
        setDetail((prev) =>
          prev ? { ...prev, shots: prev.shots.map((s) => (s.id === sid ? res.shot : s)) } : prev
        );
        notify(true, fmt(st.shotAnimated, { source: res.source || "I2V" }));
      }
    } catch (e) {
      notify(false, (e as Error).message);
    } finally {
      setBusyAction("");
    }
  };

  const handleBatchGenerate = async () => {
    if (!selectedEpisodeId) return;
    setBusyAction("batch_gen");
    try {
      const res = await studioApi.batchGenerate(selectedEpisodeId, { force: false, max_workers: 3 });
      setBatchState(res.batch);
      if (res.batch.total === 0) {
        notify(true, st.allShotsHaveImages);
      } else {
        notify(true, fmt(st.batchImagesStarted, { total: res.batch.total }));
      }
    } catch (e) {
      notify(false, (e as Error).message);
    } finally {
      setBusyAction("");
    }
  };

  const handleBatchAnimate = async () => {
    if (!selectedEpisodeId) return;
    setBusyAction("batch_anim");
    try {
      const res = await studioApi.batchAnimate(selectedEpisodeId, {
        force: false,
        chain_frames: chainFrames,
        max_workers: 3,
      });
      setBatchState(res.batch);
      if (res.batch.total === 0) {
        notify(true, st.allShotsAnimated);
      } else {
        notify(
          true,
          fmt(st.batchAnimateStarted, {
            total: res.batch.total,
            chained: chainFrames ? st.batchAnimateChainedSuffix : "",
          })
        );
      }
    } catch (e) {
      notify(false, (e as Error).message);
    } finally {
      setBusyAction("");
    }
  };

  const handleConfirmStory = async () => {
    if (!selectedEpisodeId || !detail) return;
    const nextConfirmed = !detail.episode.story_confirmed;
    setBusyAction("confirm_story");
    try {
      await studioApi.confirmStory(selectedEpisodeId, nextConfirmed);
      await loadEpisode(selectedEpisodeId);
      notify(
        true,
        nextConfirmed ? st.storyConfirmedToast : st.storyUnconfirmedToast
      );
    } catch (e) {
      notify(false, (e as Error).message);
    } finally {
      setBusyAction("");
    }
  };

  const handleBatchUpscale = async () => {
    if (!selectedEpisodeId) return;
    setBusyAction("batch_upscale");
    try {
      const res = await studioApi.batchUpscale(selectedEpisodeId, { force: false });
      setBatchState(res.batch);
      if (res.batch.total === 0) {
        notify(true, st.allShotsUpscaled);
      } else {
        notify(true, fmt(st.batchUpscaleStarted, { total: res.batch.total }));
      }
    } catch (e) {
      notify(false, (e as Error).message);
    } finally {
      setBusyAction("");
    }
  };

  const handleSyncAudio = async () => {
    if (!selectedEpisodeId) return;
    setBusyAction("sync_audio");
    try {
      const res = await studioApi.syncAudioDurations(selectedEpisodeId);
      await loadEpisode(selectedEpisodeId);
      notify(true, fmt(st.audioSyncedToast, { count: res.adjusted?.length ?? 0 }));
    } catch (e) {
      notify(false, (e as Error).message);
    } finally {
      setBusyAction("");
    }
  };

  const handleRender = async () => {
    if (!selectedEpisodeId) return;
    setBusyAction("render");
    try {
      const res = await studioApi.renderEpisode(selectedEpisodeId);
      setRenderTask(res.task);
      setActiveTab("screening");
      notify(true, st.renderSubmittedToast);
    } catch (e) {
      notify(false, fmt(st.renderSubmitFailed, { msg: (e as Error).message }));
    } finally {
      setBusyAction("");
    }
  };

  const handleGenerateBgm = async () => {
    if (!bgmPrompt.trim() || !selectedEpisodeId) return;
    setBusyAction("bgm_gen");
    try {
      const res = await studioApi.generateBgm(
        bgmPrompt.trim(),
        detail?.project.slug || "lyria_score",
        "lyria-3-pro-preview"
      );
      const bgmRes = await studioApi.listBgm();
      setBgmList(bgmRes.items || []);
      await studioApi.updateEpisode(selectedEpisodeId, { bgm_path: res.item.path });
      await loadEpisode(selectedEpisodeId);
      notify(true, fmt(st.bgmGeneratedToast, { name: res.item.name }));
    } catch (e) {
      notify(false, fmt(st.bgmGenerateFailed, { msg: (e as Error).message }));
    } finally {
      setBusyAction("");
    }
  };

  const handlePublishToChat = async () => {
    if (!selectedEpisodeId) return;
    setBusyAction("publish");
    try {
      const res = await studioApi.publishToChat(selectedEpisodeId, {
        conversation_id: targetConvId || null,
        task_id: renderTask?.id || detail?.episode.last_task_id || null,
        note: publishNote.trim(),
      });
      setPublishedConvId(res.conversation_id);
      setPublishedVideoUrl(res.video_url);
      notify(true, fmt(st.publishedToChatToast, { title: res.conversation_title }));
    } catch (e) {
      notify(false, fmt(st.publishToChatFailed, { msg: (e as Error).message }));
    } finally {
      setBusyAction("");
    }
  };

  const handleComputeAction = async (action: "start" | "stop" | "extend") => {
    setBusyAction(`compute:${action}`);
    try {
      const res =
        action === "start"
          ? await studioApi.computeStart()
          : action === "stop"
          ? await studioApi.computeStop()
          : await studioApi.computeExtend(15);
      setCompute(res.compute);
      void studioApi
        .computeAccount(true)
        .then((accRes) => setColabAccount(accRes.account))
        .catch(() => {});
      notify(
        true,
        action === "start"
          ? st.computeStartedToast
          : action === "stop"
          ? st.computeStoppedToast
          : st.computeExtendedToast
      );
    } catch (e) {
      notify(false, (e as Error).message);
    } finally {
      setBusyAction("");
    }
  };

  const episodeVideoVersion = renderVersionOverride || detail?.episode.last_task_id || renderTask?.id || "";

  // 默认播在线观看版（短边 720、约 1.4 Mbps）：先问一次压好没有再定地址，播放途中不换文件
  const streamKey = selectedEpisodeId ? `${selectedEpisodeId}:${episodeVideoVersion}` : "";
  const [streamChoice, setStreamChoice] = useState<{ key: string; stream: boolean } | null>(null);
  useEffect(() => {
    if (!streamKey || publishedVideoUrl) return;
    let cancelled = false;
    const eid = selectedEpisodeId;
    studioApi
      .getEpisodeStreamStatus(eid)
      .then((res) => !cancelled && setStreamChoice({ key: streamKey, stream: Boolean(res.ready) }))
      .catch(() => !cancelled && setStreamChoice({ key: streamKey, stream: false }));
    return () => {
      cancelled = true;
    };
  }, [streamKey, selectedEpisodeId, publishedVideoUrl]);
  const streamDecided = streamChoice?.key === streamKey;

  const episodePreviewSrc = useMemo(() => {
    if (publishedVideoUrl) return publishedVideoUrl;
    if (!selectedEpisodeId || !streamDecided) return "";
    return studioEpisodeVideoUrl(selectedEpisodeId, episodeVideoVersion, Boolean(streamChoice?.stream));
  }, [publishedVideoUrl, selectedEpisodeId, episodeVideoVersion, streamDecided, streamChoice?.stream]);
  const episodePreviewPending = Boolean(selectedEpisodeId && !publishedVideoUrl && !streamDecided);

  const computeOnline = compute?.status === "ready";
  const computeBusy = compute && ["connecting", "awaiting_gpu", "booting", "stopping"].includes(compute.status);

  return (
    <div className="w-full max-w-6xl mx-auto pb-16 min-w-0 overflow-x-hidden">
      {/* 精简顶部说明，避免与固定 Header 重复「演播台」双重标题 */}
      <p className="text-[12.5px] text-[var(--aurora-fg3)] mb-3 px-0.5 leading-relaxed">
        {st.subtitle}
      </p>

      {/* 状态提示条 */}
      {notice && (
        <Glass
          padding="10px 14px"
          radius={12}
          style={{
            marginBottom: 14,
            borderColor: notice.ok ? "var(--aurora-accent)" : "#DC2626",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
          }}
        >
          <span style={{ fontSize: 13, color: notice.ok ? "var(--aurora-fg1)" : "#DC2626" }}>
            {notice.text}
          </span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            style={{ background: "none", border: "none", color: "var(--aurora-fg3)", cursor: "pointer" }}
          >
            <Icon name="close" size={14} />
          </button>
        </Glass>
      )}

      {/* 引擎离线提示 */}
      {!loading && health && !health.online && (
        <Glass padding={20} radius={16} style={{ marginBottom: 16 }}>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-sm font-semibold" style={{ color: "var(--aurora-fg1)" }}>
                <Icon name="alert" size={16} style={{ color: "#D97706" }} />
                <span>{st.engineOfflineTitle}</span>
              </div>
              <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--aurora-fg3)" }}>
                {fmt(st.engineOfflineDesc, { url: health.filmkit_url })}
              </p>
            </div>
            <Btn icon="refresh" onClick={bootstrap}>
              {st.recheck}
            </Btn>
          </div>
        </Glass>
      )}

      {loading && (
        <div className="space-y-4 py-2">
          <Glass padding="16px" radius={16} className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <Skeleton width="100%" height={36} radius={10} />
              <Skeleton width="100%" height={36} radius={10} />
              <Skeleton width="100%" height={36} radius={10} />
            </div>
            <Skeleton width="72%" height={14} />
          </Glass>
          <div className="flex gap-2">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} width={96} height={34} radius={12} />
            ))}
          </div>
          <Glass padding="16px" radius={16} className="space-y-3">
            <Skeleton width="35%" height={14} />
            <Skeleton width="100%" height={84} radius={10} />
          </Glass>
        </div>
      )}

      {!loading && health?.online && (
        <>
          {/* 顶栏控制条：项目/剧集切换 + 云算力状态 + 主操作 */}
          <Glass padding="14px 16px" radius={16} style={{ marginBottom: 14 }}>
            <div className="flex flex-col gap-3">
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[1fr_1fr_auto]">
                <div className="flex items-center gap-2 min-w-0">
                  <CustomSelect
                    value={selectedProjectId}
                    onChange={(pid) => {
                      setSelectedProjectId(pid);
                      setPublishedVideoUrl("");
                      void loadProject(pid);
                    }}
                    options={projects.map((p) => ({ value: p.id, label: fmt(st.projectPrefix, { name: p.name }) }))}
                    variant="field"
                    size="sm"
                    searchable={projects.length > 8}
                    maxWidthClass="flex-1 min-w-0 max-w-none"
                    style={{ padding: "8px 10px", borderRadius: 10, fontSize: 13 }}
                    ariaLabel={st.selectProject}
                    menuTitle={st.selectProject}
                  />
                  <Btn icon="plus" variant="ghost" onClick={() => setShowNewProject((v) => !v)}>
                    {st.newProject}
                  </Btn>
                </div>

                <CustomSelect
                  value={selectedEpisodeId}
                  onChange={(eid) => {
                    setSelectedEpisodeId(eid);
                    setPublishedVideoUrl("");
                    void loadEpisode(eid);
                  }}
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
                    onClick={handleRender}
                    disabled={!selectedEpisodeId || busyAction === "render"}
                  >
                    {busyAction === "render" ? st.submitting : st.renderMaster}
                  </Btn>
                  <Btn
                    icon="share"
                    variant="ghost"
                    onClick={() => setActiveTab("screening")}
                    disabled={!selectedEpisodeId}
                  >
                    {st.screenAndSend}
                  </Btn>
                  <Btn
                    icon="rocket"
                    variant="ghost"
                    onClick={() => setActiveTab("publish")}
                    disabled={!selectedEpisodeId}
                  >
                    {st.multiPlatformPublish}
                  </Btn>
                </div>
              </div>

              {/* 新建项目面板（内置 AI 短剧 / 漫剧商业预设） */}
              {showNewProject && (
                <div
                  className="grid grid-cols-1 gap-2 pt-3 sm:grid-cols-[180px_190px_1fr_auto]"
                  style={{ borderTop: "1px solid var(--aurora-border)" }}
                >
                  <CustomSelect
                    value={newProjPreset}
                    onChange={(key) => {
                      setNewProjPreset(key);
                      if (presets[key]?.style) {
                        setNewProjStyle(presets[key].style);
                      }
                    }}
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
                    onChange={(e) => setNewProjName(e.target.value)}
                    placeholder={st.newProjectPlaceholder}
                    style={fieldStyle}
                  />
                  <input
                    value={newProjStyle}
                    onChange={(e) => setNewProjStyle(e.target.value)}
                    placeholder={st.newStylePlaceholder}
                    style={fieldStyle}
                  />
                  <Btn
                    icon="check"
                    onClick={handleCreateProject}
                    disabled={!newProjName.trim() || busyAction === "create_project"}
                  >
                    {st.confirmCreate}
                  </Btn>
                </div>
              )}

              {/* Colab 云算力轻量状态条（实时额度 + 快捷启停 + 一键进入算力管理） */}
              <div
                className="flex flex-col gap-2 pt-2.5 text-xs sm:flex-row sm:flex-wrap sm:items-center sm:justify-between"
                style={{ borderTop: "1px solid var(--aurora-border)", color: "var(--aurora-fg3)" }}
              >
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <Icon
                    name="server"
                    size={14}
                    style={{
                      color:
                        computeOnline
                          ? "var(--aurora-success)"
                          : (colabAccount?.active_assignments ?? 0) > 0
                          ? "var(--aurora-warn)"
                          : "var(--aurora-fg3)",
                    }}
                  />
                  <span className="min-w-0 break-words">
                    {st.cloudGpuLabel}
                    {computeOnline
                      ? fmt(st.vramFree, { gpu: compute?.gpu || st.gpuReady, vram: compute?.vram_free_gb?.toFixed(1) ?? "?" })
                      : computeBusy
                      ? compute?.stage || compute?.status
                      : (colabAccount?.active_assignments ?? 0) > 0
                      ? fmt(st.activeCloudInstances, { count: colabAccount?.active_assignments ?? 0 })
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
                    <Chip>{fmt(st.autoShutdownMins, { mins: Math.ceil(compute.auto_shutdown_in_sec / 60) })}</Chip>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Btn
                    size="sm"
                    icon="settings"
                    variant="ghost"
                    onClick={() => setActiveTab("compute")}
                  >
                    {st.computeManage}
                  </Btn>
                  {!computeOnline ? (
                    <Btn
                      size="sm"
                      icon="zap"
                      variant="ghost"
                      onClick={() => handleComputeAction("start")}
                      disabled={!!busyAction || !!computeBusy}
                    >
                      {st.startGpu}
                    </Btn>
                  ) : (
                    <>
                      <Btn
                        size="sm"
                        icon="clock"
                        variant="ghost"
                        onClick={() => handleComputeAction("extend")}
                        disabled={!!busyAction}
                      >
                        {st.extend15m}
                      </Btn>
                      <Btn
                        size="sm"
                        icon="close"
                        variant="ghost"
                        onClick={() => handleComputeAction("stop")}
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

          {/* 工作区 Tabs（手机端自动换行，不产生横向溢出） */}
          <div className="flex flex-wrap items-center gap-2 mb-3.5 max-w-full">
            {(
              [
                { id: "storyboard", label: fmt(st.tabStoryboard, { count: detail?.shots.length ?? 0 }), icon: "layers" },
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
                  onClick={() => setActiveTab(tab.id)}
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

          {/* TAB 1: 分镜剧场 */}
          {activeTab === "storyboard" && detail && (
            <div className="space-y-4">
              {/* 剧本拆镜区 */}
              <Glass padding="14px 16px" radius={16}>
                <div className="flex items-center justify-between gap-2 mb-2">
                  <span className="text-xs font-semibold" style={{ color: "var(--aurora-fg2)" }}>
                    {st.storyBreakdownTitle}
                  </span>
                  <div className="flex items-center gap-2">
                    <CustomSelect
                      value={String(breakdownCount)}
                      onChange={(v) => setBreakdownCount(Number(v))}
                      options={[6, 8, 10, 12].map((n) => ({ value: String(n), label: fmt(st.shotsCountOption, { n }) }))}
                      variant="field"
                      size="xs"
                      maxWidthClass="w-[96px]"
                      style={{ padding: "5px 8px", borderRadius: 10, fontSize: 13 }}
                      ariaLabel={st.breakdownCountAria}
                      menuTitle={st.breakdownCountAria}
                    />
                    <Btn
                      icon="sparkles"
                      onClick={handleBreakdown}
                      disabled={!storyDraft.trim() || busyAction === "breakdown"}
                    >
                      {busyAction === "breakdown" ? st.breakingDown : st.aiBreakdown}
                    </Btn>
                  </div>
                </div>
                <textarea
                  value={storyDraft}
                  onChange={(e) => setStoryDraft(e.target.value)}
                  rows={3}
                  placeholder={st.storyPlaceholder}
                  style={{ ...fieldStyle, resize: "vertical", lineHeight: 1.55 }}
                />

                {/* 短剧量产批量流水线工具条 */}
                <div
                  className="mt-3 pt-3 flex flex-wrap items-center justify-between gap-2"
                  style={{ borderTop: "1px solid var(--aurora-border)" }}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <Btn
                      icon="image"
                      variant="ghost"
                      onClick={handleBatchGenerate}
                      disabled={!!busyAction || !!batchState?.running || detail.shots.length === 0}
                    >
                      {st.batchGenerate}
                    </Btn>
                    <Btn
                      icon="film"
                      variant="ghost"
                      onClick={handleBatchAnimate}
                      disabled={!!busyAction || !!batchState?.running || detail.shots.length === 0}
                    >
                      {st.batchAnimate}
                    </Btn>
                    <Btn
                      icon="clock"
                      variant="ghost"
                      onClick={handleSyncAudio}
                      disabled={!!busyAction || detail.shots.length === 0}
                    >
                      {busyAction === "sync_audio" ? st.syncingAudio : st.syncAudio}
                    </Btn>
                    <Btn
                      icon="check"
                      variant={detail.episode.story_confirmed ? "primary" : "ghost"}
                      onClick={handleConfirmStory}
                      disabled={!!busyAction || detail.shots.length === 0}
                    >
                      {detail.episode.story_confirmed ? st.storyConfirmed : st.confirmStory}
                    </Btn>
                    <Btn
                      icon="zap"
                      variant="ghost"
                      onClick={handleBatchUpscale}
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
                      onChange={(e) => setChainFrames(e.target.checked)}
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
                      <span style={{ color: "#DC2626" }}>{batchState.errors[0]}</span>
                    )}
                  </div>
                )}
              </Glass>

              {/* 分镜卡片列表 */}
              <div className="space-y-3">
                {detail.shots.map((shot) => {
                  const activeCand = shot.active_candidate;
                  const isClip = activeCand?.kind === "clip";
                  return (
                    <Glass key={shot.id} padding="14px 16px" radius={16}>
                      <div className="grid grid-cols-1 gap-4 md:grid-cols-[176px_1fr]">
                        {/* 左侧分镜画面预览 */}
                        <div className="flex flex-col gap-2">
                          <div
                            className="relative w-full overflow-hidden rounded-xl flex items-center justify-center"
                            style={{
                              aspectRatio: detail.episode.aspect === "landscape" ? "16 / 9" : "9 / 16",
                              maxHeight: 290,
                              background: "var(--aurora-chip)",
                              border: "1px solid var(--aurora-border)",
                            }}
                          >
                            {activeCand ? (
                              isClip ? (
                                <video
                                  ref={applyInlineVideoAttributes}
                                  src={appendIosFirstFrameHash(studioAssetUrl(activeCand.path))}
                                  controls
                                  playsInline
                                  {...INLINE_VIDEO_ATTRS}
                                  muted
                                  preload="none"
                                  className="h-full w-full object-cover"
                                />
                              ) : (
                                <img
                                  src={studioAssetUrl(activeCand.path)}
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
                              style={{ background: "rgba(15,23,42,0.78)", color: "#FFFFFF" }}
                            >
                              #{shot.sort_order} {isClip ? st.clipTag : st.stillTag}
                            </span>
                          </div>

                          <div className="grid grid-cols-3 gap-1.5">
                            <button
                              type="button"
                              onClick={() => handleShotAction(shot.id, "generate")}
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
                              onClick={() => handleShotAction(shot.id, "animate")}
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
                              onClick={() => handleShotAction(shot.id, "tts")}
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
                              onClick={() => handleShotAction(shot.id, "lipsync")}
                              disabled={!!busyAction || !shot.dialogue}
                              className="rounded-lg px-2 py-1.5 text-[11px] font-medium"
                              style={{
                                background: shot.lip_sync ? "var(--aurora-accent)" : "var(--aurora-chip)",
                                border: `1px solid ${shot.lip_sync ? "var(--aurora-accent)" : "var(--aurora-border)"}`,
                                color: shot.lip_sync ? "#FFFFFF" : "var(--aurora-fg1)",
                                cursor: "pointer",
                                opacity: !shot.dialogue ? 0.5 : 1,
                              }}
                            >
                              {busyAction === `lipsync:${shot.id}` ? st.lipsyncing : st.lipsync}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleShotAction(shot.id, "linkprev")}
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
                                src={studioAssetUrl(shot.tts_preview_path)}
                                controls
                                className="flex-1 min-w-0 h-8"
                                onPlay={() =>
                                  applyMediaSessionMetadata({
                                    title: shot.dialogue?.trim() || fmt(st.shotVoicePreviewTitle, { n: shot.sort_order }),
                                    playbackState: "playing",
                                  })
                                }
                                onPause={() =>
                                  applyMediaSessionMetadata({
                                    title: shot.dialogue?.trim() || fmt(st.shotVoicePreviewTitle, { n: shot.sort_order }),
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

                        {/* 右侧导演参数编辑 */}
                        <div className="space-y-2.5 min-w-0">
                          <div>
                            <label className="block text-[11px] mb-1" style={{ color: "var(--aurora-fg3)" }}>
                              {st.dialogueLabel}
                            </label>
                            <input
                              defaultValue={shot.dialogue}
                              onBlur={(e) => {
                                if (e.target.value !== shot.dialogue) {
                                  void handleShotPatch(shot.id, { dialogue: e.target.value });
                                }
                              }}
                              style={fieldStyle}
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
                                    void handleShotPatch(shot.id, { acting: e.target.value });
                                  }
                                }}
                                style={fieldStyle}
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
                                    void handleShotPatch(shot.id, { overlay_text: e.target.value });
                                  }
                                }}
                                style={fieldStyle}
                              />
                            </div>
                          </div>

                          {/* 短剧多机位/景别/口型/首尾帧衔接导演栏 */}
                          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 items-center">
                            <CustomSelect
                              value={shot.shot_scale || ""}
                              onChange={(v) => void handleShotPatch(shot.id, { shot_scale: v })}
                              options={SHOT_SCALE_OPTION_KEYS.map((o) => ({ value: o.id, label: st[o.key] }))}
                              variant="field"
                              size="sm"
                              style={{ padding: "8px 10px", borderRadius: 10, fontSize: 13 }}
                              ariaLabel={st.shotScaleAria}
                              menuTitle={st.shotScaleAria}
                            />

                            <CustomSelect
                              value={shot.camera_angle || ""}
                              onChange={(v) => void handleShotPatch(shot.id, { camera_angle: v })}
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
                                onChange={(e) => void handleShotPatch(shot.id, { lip_sync: e.target.checked })}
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
                                onChange={(e) => void handleShotPatch(shot.id, { link_prev: e.target.checked })}
                              />
                              {st.linkPrevFrame}
                            </label>
                          </div>

                          <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
                            <CustomSelect
                              value={shot.motion || "zoom_in"}
                              onChange={(v) => void handleShotPatch(shot.id, { motion: v })}
                              options={MOTION_OPTION_KEYS.map((o) => ({ value: o.id, label: st[o.key] }))}
                              variant="field"
                              size="sm"
                              style={{ padding: "8px 10px", borderRadius: 10, fontSize: 13 }}
                              ariaLabel={st.motionAria}
                              menuTitle={st.motionAria}
                            />

                            <CustomSelect
                              value={shot.voice_space || "indoor_room"}
                              onChange={(v) => void handleShotPatch(shot.id, { voice_space: v })}
                              options={VOICE_SPACE_OPTION_KEYS.map((o) => ({ value: o.id, label: st[o.key] }))}
                              variant="field"
                              size="sm"
                              style={{ padding: "8px 10px", borderRadius: 10, fontSize: 13 }}
                              ariaLabel={st.voiceSpaceAria}
                              menuTitle={st.voiceSpaceAria}
                            />

                            <CustomSelect
                              value={shot.fx || ""}
                              onChange={(v) => void handleShotPatch(shot.id, { fx: v })}
                              options={FX_OPTION_KEYS.map((o) => ({ value: o.id, label: st[o.key] }))}
                              variant="field"
                              size="sm"
                              style={{ padding: "8px 10px", borderRadius: 10, fontSize: 13 }}
                              ariaLabel={st.fxAria}
                              menuTitle={st.fxAria}
                            />

                            <CustomSelect
                              value={shot.sfx || ""}
                              onChange={(v) => void handleShotPatch(shot.id, { sfx: v })}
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
                              onChange={(v) => void handleShotPatch(shot.id, { transition: v })}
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
                })}
              </div>
            </div>
          )}

          {/* TAB 2: 角色与配乐 */}
          {activeTab === "cast_audio" && detail && (
            <div className="space-y-4">
              {/* 角色音色库 */}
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
                            src={studioAssetUrl(ch.reference_path)}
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
                          await loadEpisode(detail.episode.id);
                          notify(true, fmt(st.voiceUpdatedToast, { name: ch.name, voice: v }));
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

              {/* Lyria 3 Pro 电影配乐 + 片头片尾卡 */}
              <Glass padding="16px" radius={16} className="space-y-3">
                <h3 className="text-sm font-semibold" style={{ color: "var(--aurora-fg1)" }}>
                  {st.bgmTitle}
                </h3>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_auto]">
                  <input
                    value={bgmPrompt}
                    onChange={(e) => setBgmPrompt(e.target.value)}
                    placeholder={st.bgmPromptPlaceholder}
                    style={fieldStyle}
                  />
                  <Btn
                    icon="music"
                    onClick={handleGenerateBgm}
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
                        await loadEpisode(detail.episode.id);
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
                      style={fieldStyle}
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
                      style={fieldStyle}
                    />
                  </div>
                </div>
              </Glass>
            </div>
          )}

          {/* TAB 3: 成片放映与一键发送到对话播放 */}
          {activeTab === "screening" && detail && (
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
                  <VideoPlayer
                    src={episodePreviewSrc}
                    title={`${detail.project.name} · ${detail.episode.title}`}
                  />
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
                    onChange={(v) => {
                      targetConvManuallyPickedRef.current = true;
                      setTargetConvId(v);
                    }}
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
                    onChange={(e) => setPublishNote(e.target.value)}
                    placeholder={st.publishNotePlaceholder}
                    style={fieldStyle}
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2.5 pt-1">
                  <Btn
                    icon="sparkles"
                    onClick={handlePublishToChat}
                    disabled={busyAction === "publish"}
                  >
                    {busyAction === "publish" ? st.archivingAndSending : st.sendToChatPlay}
                  </Btn>

                  <Btn
                    icon="rocket"
                    variant="ghost"
                    onClick={() => setActiveTab("publish")}
                  >
                    {st.goMultiPlatform}
                  </Btn>

                  {publishedConvId && (
                    <Btn
                      icon="message"
                      variant="ghost"
                      onClick={() => {
                        setLastAskConversationId(publishedConvId);
                        if (typeof window.__memento_open_chat === "function") {
                          window.__memento_open_chat(publishedConvId);
                        } else {
                          router.push(`/ask?id=${encodeURIComponent(publishedConvId)}`);
                        }
                      }}
                    >
                      {st.openChatNow}
                    </Btn>
                  )}
                </div>
              </Glass>
            </div>
          )}

          {/* TAB 4: 多平台自动分发中心 */}
          {activeTab === "publish" && detail && (
            <StudioPublishPanel
              episode={detail.episode}
              onNotify={notify}
              onGoScreening={() => setActiveTab("screening")}
            />
          )}

          {/* TAB 5: 云算力管理 */}
          {activeTab === "compute" && (
            <StudioComputePanel
              compute={compute}
              account={colabAccount}
              onComputeChange={setCompute}
              onAccountChange={setColabAccount}
              onNotify={notify}
            />
          )}
        </>
      )}
    </div>
  );
}

function StudioPluginGate() {
  const { t } = useI18n();
  const st = t.studio;
  const { loaded, isPluginReady } = usePlugins();
  if (!loaded) {
    return (
      <div className="w-full max-w-6xl mx-auto py-4 space-y-4">
        <Skeleton width={260} height={14} />
        <Skeleton width="100%" height={116} radius={16} />
        <Skeleton width="100%" height={200} radius={16} />
      </div>
    );
  }
  if (!isPluginReady("studio")) {
    return (
      <div className="max-w-xl mx-auto py-16 px-4">
        <Glass className="p-7 text-center space-y-4">
          <div
            className="w-12 h-12 rounded-2xl mx-auto flex items-center justify-center"
            style={{
              background: "var(--aurora-accent-soft)",
              color: "var(--aurora-accent)",
              border: "1px solid var(--aurora-border)",
            }}
          >
            <Icon name="film" size={24} />
          </div>
          <h2 className="text-lg font-semibold text-[var(--aurora-fg1)]">
            {st.pluginNotReadyTitle}
          </h2>
          <p className="text-sm leading-relaxed text-[var(--aurora-fg3)]">
            {st.pluginNotReadyDesc}
          </p>
          <div className="pt-2 flex items-center justify-center gap-3">
            <Link href="/plugins?highlight=studio" style={{ textDecoration: "none" }}>
              <Btn icon="box">{st.goPluginMarket}</Btn>
            </Link>
          </div>
        </Glass>
      </div>
    );
  }
  return <StudioInner />;
}

export default function StudioPage() {
  return (
    <Suspense
      fallback={
        <div className="w-full max-w-6xl mx-auto py-4 space-y-4">
          <Skeleton width={220} height={14} />
          <Skeleton width="100%" height={116} radius={16} />
          <Skeleton width="100%" height={200} radius={16} />
        </div>
      }
    >
      <StudioPluginGate />
    </Suspense>
  );
}
