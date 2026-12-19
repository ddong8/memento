"use client";

import { useMediaTicketReady } from "@/lib/media-source";

import { Suspense, useEffect, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { api } from "@/lib/api-client";
import { readLastAskConversationId, setLastAskConversationId } from "@/lib/ask/last-conversation";
import { logWebDiag } from "@/lib/diag-log";
import { fmt } from "@/lib/i18n";
import { studioApi, studioAssetUrl, studioEpisodeVideoUrl } from "@/lib/studio-api";
import {
  INLINE_VIDEO_ATTRS,
  appendIosFirstFrameHash,
  applyInlineVideoAttributes,
} from "@/lib/video-compat";
import { Skeleton } from "@/components/aurora/primitives";
import { useRouteShown } from "@/components/layout/RouteKeepAlive";
import { StudioCastAudioTab } from "@/components/studio/StudioCastAudioTab";
import { StudioControlBar } from "@/components/studio/StudioControlBar";
import { StudioScreeningTab } from "@/components/studio/StudioScreeningTab";
import {
  StudioLoadingSkeleton,
  StudioNoticeBar,
  StudioOfflineBanner,
  StudioPluginGate,
} from "@/components/studio/StudioStatusBanners";
import { StudioStoryboardTab } from "@/components/studio/StudioStoryboardTab";
import { useStudioWorkspace } from "@/components/studio/useStudioWorkspace";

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

function StudioInner() {
  const router = useRouter();
  const ws = useStudioWorkspace();
  const {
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
  } = ws;

  // Refresh conversation target when returning to /studio under RouteKeepAlive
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
      .catch((err) => {
        logWebDiag("studio.route_shown_list_conversations_failed", err);
      });
  });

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
        .catch((err) => {
          logWebDiag("studio.compute_account_refresh_failed", err, { action });
        });
      notify(
        true,
        action === "start"
          ? st.computeStartedToast
          : action === "stop"
            ? st.computeStoppedToast
            : st.computeExtendedToast,
      );
    } catch (e) {
      notify(false, (e as Error).message);
    } finally {
      setBusyAction("");
    }
  };

  const episodeVideoVersion =
    renderVersionOverride || detail?.episode.last_task_id || renderTask?.id || "";

  // Probe whether the 720p streaming derivative is ready before picking the playback URL
  const streamKey = selectedEpisodeId ? `${selectedEpisodeId}:${episodeVideoVersion}` : "";
  const [streamChoice, setStreamChoice] = useState<{ key: string; stream: boolean } | null>(null);
  useEffect(() => {
    if (!streamKey || publishedVideoUrl) return;
    let cancelled = false;
    const eid = selectedEpisodeId;
    studioApi
      .getEpisodeStreamStatus(eid)
      .then((res) => !cancelled && setStreamChoice({ key: streamKey, stream: Boolean(res.ready) }))
      .catch((err) => {
        logWebDiag("studio.episode_stream_status_failed", err, { eid });
        if (!cancelled) setStreamChoice({ key: streamKey, stream: false });
      });
    return () => {
      cancelled = true;
    };
  }, [streamKey, selectedEpisodeId, publishedVideoUrl]);
  const streamDecided = streamChoice?.key === streamKey;

  const mediaReady = useMediaTicketReady();
  const episodePreviewSrc = useMemo(() => {
    if (publishedVideoUrl) return publishedVideoUrl;
    if (!mediaReady || !selectedEpisodeId || !streamDecided) return "";
    return studioEpisodeVideoUrl(
      selectedEpisodeId,
      episodeVideoVersion,
      Boolean(streamChoice?.stream),
    );
  }, [
    publishedVideoUrl,
    mediaReady,
    selectedEpisodeId,
    episodeVideoVersion,
    streamDecided,
    streamChoice?.stream,
  ]);
  const episodePreviewPending = Boolean(selectedEpisodeId && !publishedVideoUrl && !streamDecided);

  const computeOnline = compute?.status === "ready";
  const computeBusy = Boolean(
    compute && ["connecting", "awaiting_gpu", "booting", "stopping"].includes(compute.status),
  );

  return (
    <div className="w-full max-w-6xl mx-auto pb-16 min-w-0 overflow-x-hidden">
      <p className="text-[12.5px] text-[var(--aurora-fg3)] mb-3 px-0.5 leading-relaxed">
        {st.subtitle}
      </p>

      {notice && <StudioNoticeBar notice={notice} onClose={() => setNotice(null)} />}

      {!loading && health && !health.online && (
        <StudioOfflineBanner filmkitUrl={health.filmkit_url} onRecheck={bootstrap} />
      )}

      {loading && <StudioLoadingSkeleton />}

      {!loading && health?.online && (
        <>
          <StudioControlBar
            projects={projects}
            selectedProjectId={selectedProjectId}
            onSelectProject={(pid) => {
              setSelectedProjectId(pid);
              setPublishedVideoUrl("");
              void loadProject(pid);
            }}
            episodes={episodes}
            selectedEpisodeId={selectedEpisodeId}
            onSelectEpisode={(eid) => {
              setSelectedEpisodeId(eid);
              setPublishedVideoUrl("");
              void loadEpisode(eid);
            }}
            showNewProject={showNewProject}
            onToggleNewProject={() => setShowNewProject((v) => !v)}
            presets={presets}
            newProjPreset={newProjPreset}
            onChangeNewProjPreset={(key) => {
              setNewProjPreset(key);
              if (presets[key]?.style) setNewProjStyle(presets[key].style);
            }}
            newProjName={newProjName}
            onChangeNewProjName={setNewProjName}
            newProjStyle={newProjStyle}
            onChangeNewProjStyle={setNewProjStyle}
            onCreateProject={ws.handleCreateProject}
            busyAction={busyAction}
            onRender={ws.handleRender}
            compute={compute}
            colabAccount={colabAccount}
            computeOnline={computeOnline}
            computeBusy={computeBusy}
            onComputeAction={handleComputeAction}
            activeTab={activeTab}
            onChangeTab={setActiveTab}
            shotsCount={detail?.shots.length ?? 0}
          />

          {activeTab === "storyboard" && detail && (
            <StudioStoryboardTab
              detail={detail}
              storyDraft={storyDraft}
              onStoryDraftChange={setStoryDraft}
              breakdownCount={breakdownCount}
              onBreakdownCountChange={setBreakdownCount}
              busyAction={busyAction}
              batchState={batchState}
              chainFrames={chainFrames}
              onChainFramesChange={setChainFrames}
              onBreakdown={ws.handleBreakdown}
              onBatchGenerate={ws.handleBatchGenerate}
              onBatchAnimate={ws.handleBatchAnimate}
              onSyncAudio={ws.handleSyncAudio}
              onConfirmStory={ws.handleConfirmStory}
              onBatchUpscale={ws.handleBatchUpscale}
              onShotPatch={ws.handleShotPatch}
              onShotAction={ws.handleShotAction}
              renderShotClip={(assetPath) => (
                <video
                  ref={applyInlineVideoAttributes}
                  src={mediaReady ? appendIosFirstFrameHash(studioAssetUrl(assetPath)) : undefined}
                  controls
                  playsInline
                  {...INLINE_VIDEO_ATTRS}
                  muted
                  preload="none"
                  className="h-full w-full object-cover"
                />
              )}
            />
          )}

          {activeTab === "cast_audio" && detail && (
            <StudioCastAudioTab
              detail={detail}
              voices={voices}
              bgmList={bgmList}
              bgmPrompt={bgmPrompt}
              onBgmPromptChange={setBgmPrompt}
              busyAction={busyAction}
              onGenerateBgm={ws.handleGenerateBgm}
              onReloadEpisode={loadEpisode}
              onNotify={notify}
            />
          )}

          {activeTab === "screening" && detail && (
            <StudioScreeningTab
              detail={detail}
              renderTask={renderTask}
              episodePreviewSrc={episodePreviewSrc}
              episodePreviewPending={episodePreviewPending}
              conversations={conversations}
              targetConvId={targetConvId}
              onSelectTargetConv={(v) => {
                targetConvManuallyPickedRef.current = true;
                setTargetConvId(v);
              }}
              publishNote={publishNote}
              onPublishNoteChange={setPublishNote}
              busyAction={busyAction}
              publishedConvId={publishedConvId}
              onPublishToChat={handlePublishToChat}
              onGoPublishTab={() => setActiveTab("publish")}
              onOpenPublishedChat={(convId) => {
                setLastAskConversationId(convId);
                if (typeof window.__memento_open_chat === "function") {
                  window.__memento_open_chat(convId);
                } else {
                  router.push(`/ask?id=${encodeURIComponent(convId)}`);
                }
              }}
              renderVideoPlayer={(src, title) => <VideoPlayer src={src} title={title} />}
            />
          )}

          {activeTab === "publish" && detail && (
            <StudioPublishPanel
              episode={detail.episode}
              onNotify={notify}
              onGoScreening={() => setActiveTab("screening")}
            />
          )}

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
      <StudioPluginGate>
        <StudioInner />
      </StudioPluginGate>
    </Suspense>
  );
}
