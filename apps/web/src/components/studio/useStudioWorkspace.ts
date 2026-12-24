"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { api, type AskConversationSummary } from "@/lib/api-client";
import { readLastAskConversationId } from "@/lib/ask/last-conversation";
import { logWebDiag } from "@/lib/diag-log";
import { fmt, useI18n } from "@/lib/i18n";
import { useVisibilityPoll } from "@/hooks/useVisibilityPoll";
import {
  studioApi,
  type StudioBatchState,
  type StudioBgmItem,
  type StudioColabAccount,
  type StudioComputeState,
  type StudioEpisode,
  type StudioEpisodeDetail,
  type StudioHealth,
  type StudioPreset,
  type StudioProject,
  type StudioShot,
  type StudioTask,
  type StudioVoiceOption,
} from "@/lib/studio-api";
import {
  buildFallbackPresets,
  FALLBACK_PRESET_STYLES,
  VALID_TABS,
  type StudioTab,
} from "./studio-constants";

export function useStudioWorkspace() {
  const { t } = useI18n();
  const st = t.studio;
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
      try {
        const saved = sessionStorage.getItem("memento_studio_active_tab");
        if (saved && VALID_TABS.includes(saved as StudioTab)) {
          return saved as StudioTab;
        }
      } catch (err) {
        logWebDiag("studio.read_saved_tab_failed", err);
      }
    }
    return "storyboard";
  });

  const setActiveTab = useCallback((next: StudioTab) => {
    setActiveTabState(next);
    if (typeof window !== "undefined") {
      try {
        sessionStorage.setItem("memento_studio_active_tab", next);
      } catch (err) {
        logWebDiag("studio.save_active_tab_failed", err, { next });
      }
    }
  }, []);

  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string>("");
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  const [presets, setPresets] = useState<Record<string, StudioPreset>>(() =>
    buildFallbackPresets(st),
  );
  const [showNewProject, setShowNewProject] = useState(false);
  const [newProjPreset, setNewProjPreset] = useState("chinese_viral_skit");
  const [newProjName, setNewProjName] = useState("");
  const [newProjStyle, setNewProjStyle] = useState(FALLBACK_PRESET_STYLES.chinese_viral_skit.style);
  const [storyDraft, setStoryDraft] = useState("");
  const [breakdownCount, setBreakdownCount] = useState(14);
  const [batchState, setBatchState] = useState<StudioBatchState | null>(null);
  const [chainFrames, setChainFrames] = useState(true);

  const [bgmPrompt, setBgmPrompt] = useState(
    "Cinematic dark Chinese folklore supernatural suspense film score, purely instrumental, eerie erhu and deep cello drone, escalating tension strings",
  );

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

  const projectReqSeqRef = useRef(0);
  const episodeReqSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      projectReqSeqRef.current += 1;
      episodeReqSeqRef.current += 1;
    };
  }, []);

  const loadEpisode = useCallback(
    async (eid: string) => {
      if (!eid) return;
      const seq = ++episodeReqSeqRef.current;
      try {
        const epDetail = await studioApi.getEpisode(eid);
        if (seq !== episodeReqSeqRef.current) return;
        setDetail(epDetail);
        setStoryDraft(epDetail.episode.story_text || "");
        setRenderTask(epDetail.last_task || null);
        setPublishedVideoUrl("");
        setRenderVersionOverride("");
      } catch (e) {
        if (seq !== episodeReqSeqRef.current) return;
        notify(false, fmt(st.loadEpisodeFailed, { msg: (e as Error).message }));
      }
    },
    [notify, st.loadEpisodeFailed],
  );

  const loadProject = useCallback(
    async (pid: string, preferEpisodeId?: string) => {
      if (!pid) return;
      const seq = ++projectReqSeqRef.current;
      episodeReqSeqRef.current += 1;
      try {
        const data = await studioApi.getProject(pid);
        if (seq !== projectReqSeqRef.current) return;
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
        if (seq !== projectReqSeqRef.current) return;
        notify(false, fmt(st.loadProjectFailed, { msg: (e as Error).message }));
      }
    },
    [loadEpisode, notify, st.loadProjectFailed],
  );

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
          api.listAskConversations(undefined, 30).catch((err) => {
            logWebDiag("studio.bootstrap_list_conversations_failed", err);
            return [] as AskConversationSummary[];
          }),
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
        if (!h.online) return;

        const [projRes, voiceRes, bgmRes, presetRes] = await Promise.all([
          studioApi.listProjects(),
          studioApi.listVoices().catch((err) => {
            logWebDiag("studio.list_voices_failed", err);
            return { voices: [] };
          }),
          studioApi.listBgm().catch((err) => {
            logWebDiag("studio.list_bgm_failed", err);
            return { items: [] };
          }),
          studioApi.listPresets().catch((err) => {
            logWebDiag("studio.list_presets_failed", err);
            return { presets: buildFallbackPresets(st) };
          }),
        ]);
        if (cancelled) return;

        void studioApi
          .computeAccount(false)
          .then((res) => {
            if (cancelled) return;
            setColabAccount(res.account);
            setCompute(res.compute);
          })
          .catch((err) => {
            logWebDiag("studio.bootstrap_compute_account_failed", err);
          });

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
                : prev,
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

  const computeStatus = compute?.status;
  const computeActive = Boolean(
    computeStatus && computeStatus !== "offline" && computeStatus !== "error",
  );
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

  const renderTaskId = renderTask?.id;
  const renderTaskStatus = renderTask?.status;
  const renderActive = Boolean(
    renderTaskId && renderTaskStatus && ["queued", "running"].includes(renderTaskStatus),
  );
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
        prev ? { ...prev, shots: prev.shots.map((s) => (s.id === sid ? res.shot : s)) } : prev,
      );
    } catch (e) {
      notify(false, fmt(st.saveShotFailed, { msg: (e as Error).message }));
    }
  };

  const handleShotAction = async (
    sid: string,
    kind: "generate" | "tts" | "animate" | "linkprev" | "lipsync",
  ) => {
    setBusyAction(`${kind}:${sid}`);
    try {
      if (kind === "generate") {
        const res = await studioApi.generateShot(sid, 1);
        setDetail((prev) =>
          prev ? { ...prev, shots: prev.shots.map((s) => (s.id === sid ? res.shot : s)) } : prev,
        );
        notify(true, st.shotImageGenerated);
      } else if (kind === "tts") {
        const res = await studioApi.ttsPreviewShot(sid);
        setDetail((prev) =>
          prev ? { ...prev, shots: prev.shots.map((s) => (s.id === sid ? res.shot : s)) } : prev,
        );
        notify(true, fmt(st.ttsGenerated, { engine: res.engine || "TTS" }));
      } else if (kind === "linkprev") {
        const res = await studioApi.usePrevLastFrame(sid);
        setDetail((prev) =>
          prev ? { ...prev, shots: prev.shots.map((s) => (s.id === sid ? res.shot : s)) } : prev,
        );
        notify(true, st.prevFrameLinked);
      } else if (kind === "lipsync") {
        const res = await studioApi.lipsyncShot(sid);
        setDetail((prev) =>
          prev ? { ...prev, shots: prev.shots.map((s) => (s.id === sid ? res.shot : s)) } : prev,
        );
        notify(true, fmt(st.lipsyncDone, { source: res.source || "InfiniteTalk" }));
      } else {
        const res = await studioApi.animateShot(sid);
        setDetail((prev) =>
          prev ? { ...prev, shots: prev.shots.map((s) => (s.id === sid ? res.shot : s)) } : prev,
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
      notify(
        true,
        res.batch.total === 0
          ? st.allShotsHaveImages
          : fmt(st.batchImagesStarted, { total: res.batch.total }),
      );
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
      notify(
        true,
        res.batch.total === 0
          ? st.allShotsAnimated
          : fmt(st.batchAnimateStarted, {
              total: res.batch.total,
              chained: chainFrames ? st.batchAnimateChainedSuffix : "",
            }),
      );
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
      notify(true, nextConfirmed ? st.storyConfirmedToast : st.storyUnconfirmedToast);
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
      notify(
        true,
        res.batch.total === 0
          ? st.allShotsUpscaled
          : fmt(st.batchUpscaleStarted, { total: res.batch.total }),
      );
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
        "lyria-3-pro-preview",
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

  return {
    st,
    health,
    projects,
    selectedProjectId,
    setSelectedProjectId,
    episodes,
    selectedEpisodeId,
    setSelectedEpisodeId,
    detail,
    voices,
    bgmList,
    conversations,
    setConversations,
    compute,
    setCompute,
    colabAccount,
    setColabAccount,
    activeTab,
    setActiveTab,
    loading,
    busyAction,
    setBusyAction,
    notice,
    setNotice,
    presets,
    showNewProject,
    setShowNewProject,
    newProjPreset,
    setNewProjPreset,
    newProjName,
    setNewProjName,
    newProjStyle,
    setNewProjStyle,
    storyDraft,
    setStoryDraft,
    breakdownCount,
    setBreakdownCount,
    batchState,
    chainFrames,
    setChainFrames,
    bgmPrompt,
    setBgmPrompt,
    targetConvId,
    setTargetConvId,
    targetConvManuallyPickedRef,
    publishNote,
    setPublishNote,
    publishedConvId,
    setPublishedConvId,
    publishedVideoUrl,
    setPublishedVideoUrl,
    renderVersionOverride,
    renderTask,
    notify,
    loadEpisode,
    loadProject,
    bootstrap,
    handleCreateProject,
    handleBreakdown,
    handleShotPatch,
    handleShotAction,
    handleBatchGenerate,
    handleBatchAnimate,
    handleConfirmStory,
    handleBatchUpscale,
    handleSyncAudio,
    handleRender,
    handleGenerateBgm,
  };
}
