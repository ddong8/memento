"use client";

import React from "react";
import { createPortal } from "react-dom";
import { ErrorBoundary } from "@/components/aurora/ErrorBoundary";
import { useMobileOverlay } from "@/lib/mobile-overlay";
import { INLINE_VIDEO_ATTRS } from "@/lib/video-compat";
import { VideoControlsBar } from "./video/VideoControlsBar";
import { VideoOverlays } from "./video/VideoOverlays";
import { VideoTopBar } from "./video/VideoTopBar";
import type { VideoPlayerProps } from "./video/types";
import { useVideoPlayerController } from "./video/useVideoPlayerController";

export type { VideoPlayerProps };

const FULLSCREEN_STYLE_CSS = `
  :fullscreen, :-webkit-full-screen, :-moz-full-screen, :-ms-fullscreen {
    width: 100vw !important;
    height: 100dvh !important;
    max-width: 100vw !important;
    max-height: 100dvh !important;
    margin: 0 !important;
    padding: 0 !important;
    border: 0 !important;
    border-radius: 0 !important;
    background-color: #000000 !important;
    display: flex !important;
    flex-direction: column !important;
    justify-content: center !important;
    align-items: center !important;
  }
  video::cue {
    background-color: rgba(0, 0, 0, 0.78);
    color: #ffffff;
    font-size: 14.5px;
    font-weight: 500;
    line-height: 1.45;
    text-shadow: 0 1px 2px rgba(0, 0, 0, 0.9);
    padding: 2px 8px;
    border-radius: 4px;
  }
`;

function VideoPlayerInner(props: VideoPlayerProps) {
  const { src, autoPlay = false, className = "" } = props;
  const { setContainerRef, setVideoElementRef, setPreviewCanvasRef, ...ctrl } = useVideoPlayerController(props);
  useMobileOverlay(ctrl.effectiveFullscreen, { bg: "#000000" });

  const playerContent = (
    <div
      ref={setContainerRef}
      tabIndex={0}
      onMouseMove={ctrl.triggerControlsActivity}
      onMouseEnter={ctrl.markPreloadActive}
      onMouseLeave={() => ctrl.isPlaying && ctrl.setShowControls(false)}
      className={`relative group w-full overflow-hidden transition-[border-radius,border-color,box-shadow] duration-300 focus:outline-none focus:ring-1 focus:ring-[var(--aurora-accent)]/50 ${
        ctrl.effectiveFullscreen
          ? "!fixed !inset-0 !z-[999999] !m-0 !w-screen !h-[100dvh] !max-w-none !max-h-none !rounded-none !border-0 bg-black flex flex-col justify-center items-center"
          : `my-4 rounded-2xl border border-[var(--aurora-border-strong)] bg-black/90 shadow-2xl ${className}`
      }`}
      style={{
        boxShadow: ctrl.effectiveFullscreen
          ? "none"
          : "0 12px 36px -8px rgba(0, 0, 0, 0.4), 0 0 0 1px var(--aurora-border-strong)",
        ...(ctrl.effectiveFullscreen && ctrl.landscapeRotatedStyle ? ctrl.landscapeRotatedStyle : {}),
      }}
    >
      <style dangerouslySetInnerHTML={{ __html: FULLSCREEN_STYLE_CSS }} />

      {/* Top Bar Overlay */}
      <div
        className={`absolute top-0 inset-x-0 z-20 flex items-center justify-between gap-2 px-3 sm:px-4 py-2.5 sm:py-3 bg-gradient-to-b from-black/85 via-black/40 to-transparent transition-opacity duration-300 ${
          ctrl.effectiveFullscreen ? "pt-[max(0.75rem,env(safe-area-inset-top))]" : ""
        } ${!ctrl.isScreenLocked && (ctrl.showControls || !ctrl.isPlaying) ? "opacity-100" : "opacity-0 pointer-events-none"}`}
      >
        <VideoTopBar
          vp={ctrl.vp}
          src={src}
          displayTitle={ctrl.displayTitle}
          downloadFilename={ctrl.downloadFilename}
          finalDownloadUrl={ctrl.finalDownloadUrl}
          localPath={ctrl.localPath}
          effectiveFullscreen={ctrl.effectiveFullscreen}
          copied={ctrl.copied}
          hasInspector={Boolean(ctrl.inspector)}
          isPlayingInInspector={ctrl.isPlayingInInspector}
          hasSubtitles={ctrl.hasSubtitles}
          showTranscript={ctrl.showTranscript}
          direct={ctrl.direct}
          isCached={ctrl.isCached}
          showMobileMoreMenu={ctrl.showMobileMoreMenu}
          quality={ctrl.quality}
          filterMode={ctrl.filterMode}
          fitMode={ctrl.fitMode}
          abLoop={ctrl.abLoop}
          audioBoost={ctrl.audioBoost}
          onToggleFullscreen={() => void ctrl.toggleFullscreen()}
          onRevealFolder={ctrl.handleRevealFolder}
          onCaptureFrame={() => void ctrl.captureFrame()}
          onCopyLink={() => void ctrl.handleCopyLink()}
          onShare={() => void ctrl.handleShare()}
          onOpenInspector={() => ctrl.inspector?.openMediaByUrl(src, ctrl.displayTitle)}
          onExternalOpen={() => void ctrl.handleExternalOpen()}
          onToggleTranscript={() => {
            ctrl.setShowTranscript((v) => !v);
            ctrl.triggerControlsActivity();
          }}
          onToggleMobileMoreMenu={() => {
            ctrl.setShowMobileMoreMenu((v) => !v);
            ctrl.setShowRateMenu(false);
            ctrl.setShowQualityMenu(false);
            ctrl.triggerControlsActivity();
          }}
          onCloseMobileMoreMenu={() => ctrl.setShowMobileMoreMenu(false)}
          onToggleQuality={() => ctrl.handleQualityChange(ctrl.quality === "1080p" ? "720p" : "1080p")}
          onCycleFilter={ctrl.cycleFilterMode}
          onCycleFit={ctrl.cycleFitMode}
          onToggleAbLoop={ctrl.toggleAbPoint}
          onToggleAudioBoost={ctrl.toggleAudioBoost}
        />
      </div>

      {/* Main Video Stage */}
      <div
        className={`relative w-full flex items-center justify-center bg-black cursor-pointer select-none transition-[height,max-height] duration-300 ${
          ctrl.effectiveFullscreen
            ? "flex-1 h-full max-h-none w-full"
            : ctrl.aspectRatio && ctrl.aspectRatio < 0.9
            ? "max-h-[75dvh]"
            : "aspect-video"
        }`}
        style={
          ctrl.effectiveFullscreen
            ? { height: "100%", width: "100%" }
            : ctrl.aspectRatio && ctrl.aspectRatio < 0.9
            ? { aspectRatio: `${ctrl.aspectRatio}` }
            : undefined
        }
        onClick={(e) => {
          if (ctrl.touchGestures.isRecentDoubleTap(e.timeStamp)) return;
          if (!ctrl.effectiveFullscreen) {
            void ctrl.handleEnterFullscreenAndPlay();
          } else {
            ctrl.togglePlay();
          }
        }}
        onTouchStart={ctrl.touchGestures.handleTouchStart}
        onTouchMove={ctrl.touchGestures.handleTouchMove}
        onTouchEnd={ctrl.touchGestures.handleTouchEnd}
        onTouchCancel={ctrl.touchGestures.handleTouchEnd}
      >
        <video
          ref={setVideoElementRef}
          src={ctrl.videoSrc}
          poster={ctrl.effectivePoster}
          autoPlay={autoPlay}
          playsInline
          {...INLINE_VIDEO_ATTRS}
          preload={ctrl.shouldPreload ? "auto" : "metadata"}
          onPlay={() => ctrl.setIsPlaying(true)}
          onPause={() => ctrl.setIsPlaying(false)}
          onEnded={ctrl.handleVideoEnded}
          onSeeked={ctrl.handleVideoSeeked}
          onTimeUpdate={ctrl.handleVideoTimeUpdate}
          onProgress={ctrl.handleVideoProgress}
          onLoadedMetadata={ctrl.handleLoadedMetadata}
          onCanPlay={ctrl.handleCanPlayOrPlaying}
          onWaiting={() => ctrl.setIsLoading(true)}
          onPlaying={ctrl.handleCanPlayOrPlaying}
          onError={ctrl.handleVideoError}
          className={`w-full h-full transition-[filter,opacity,transform] duration-300 ${
            ctrl.fitMode === "cover" ? "object-cover" : ctrl.fitMode === "fill" ? "object-fill" : "object-contain"
          }`}
          style={{ filter: ctrl.videoFilterStyle }}
        >
          {ctrl.vttBlobUrl && (
            <track
              key={ctrl.vttBlobUrl}
              kind="subtitles"
              src={ctrl.vttBlobUrl}
              srcLang="zh"
              label={ctrl.vp.subtitlesTrackLabel}
              default={ctrl.subtitlesVisible}
            />
          )}
        </video>

        <VideoOverlays
          vp={ctrl.vp}
          displayTitle={ctrl.displayTitle}
          localPath={ctrl.localPath}
          finalDownloadUrl={ctrl.finalDownloadUrl}
          downloadFilename={ctrl.downloadFilename}
          effectiveFullscreen={ctrl.effectiveFullscreen}
          isPlaying={ctrl.isPlaying}
          isLoading={ctrl.isLoading}
          hasError={ctrl.hasError}
          isRecovering={ctrl.isRecovering}
          retryCount={ctrl.retryCount}
          isCapturing={ctrl.isCapturing}
          resumeNotice={ctrl.resumeNotice}
          flashAction={ctrl.flashAction}
          gestureOverlay={ctrl.touchGestures.gestureOverlay}
          isLongPressing2x={ctrl.touchGestures.isLongPressing2x}
          longPressSpeed={ctrl.touchGestures.longPressSpeed}
          seekFeedback={ctrl.touchGestures.seekFeedback}
          isScreenLocked={ctrl.isScreenLocked}
          showControls={ctrl.showControls}
          showTranscript={ctrl.showTranscript}
          hasSubtitles={ctrl.hasSubtitles}
          filteredCues={ctrl.filteredCues}
          currentTime={ctrl.currentTime}
          transcriptSearch={ctrl.transcriptSearch}
          onRestartFromBeginning={ctrl.handleRestartFromBeginning}
          onDismissResume={() => ctrl.setResumeNotice(null)}
          onEnterFullscreenAndPlay={() => void ctrl.handleEnterFullscreenAndPlay()}
          onExternalOpen={() => void ctrl.handleExternalOpen()}
          onRevealFolder={ctrl.handleRevealFolder}
          onToggleScreenLock={ctrl.handleToggleScreenLock}
          onTranscriptSearchChange={ctrl.setTranscriptSearch}
          onJumpToCue={ctrl.handleJumpToCue}
          onCloseTranscript={() => ctrl.setShowTranscript(false)}
        />
      </div>

      {/* Bottom Floating Controls */}
      <div
        className={`absolute bottom-0 inset-x-0 z-20 px-3 sm:px-4 py-2 sm:py-3 bg-gradient-to-t from-black/90 via-black/50 to-transparent transition-opacity duration-300 ${
          ctrl.effectiveFullscreen ? "pb-[max(0.75rem,env(safe-area-inset-bottom))]" : ""
        } ${!ctrl.isScreenLocked && (ctrl.showControls || !ctrl.isPlaying) ? "opacity-100" : "opacity-0 pointer-events-none"}`}
      >
        <VideoControlsBar
          vp={ctrl.vp}
          src={src}
          setPreviewCanvasRef={setPreviewCanvasRef}
          hoverInfo={ctrl.hoverInfo}
          duration={ctrl.duration}
          currentTime={ctrl.currentTime}
          bufferedProgress={ctrl.bufferedProgress}
          abLoop={ctrl.abLoop}
          isPlaying={ctrl.isPlaying}
          isMuted={ctrl.isMuted}
          volume={ctrl.volume}
          audioBoost={ctrl.audioBoost}
          quality={ctrl.quality}
          showQualityMenu={ctrl.showQualityMenu}
          playbackRate={ctrl.playbackRate}
          showRateMenu={ctrl.showRateMenu}
          effectiveFullscreen={ctrl.effectiveFullscreen}
          hasSubtitles={ctrl.hasSubtitles}
          subtitlesVisible={ctrl.subtitlesVisible}
          filterMode={ctrl.filterMode}
          fitMode={ctrl.fitMode}
          isLandscapeRotated={ctrl.isLandscapeRotated}
          onProgressMouseMove={ctrl.handleProgressMouseMove}
          onProgressMouseLeave={ctrl.handleProgressMouseLeave}
          onSeek={ctrl.handleSeek}
          onTogglePlay={ctrl.togglePlay}
          onStepFrame={ctrl.stepFrame}
          onToggleMute={ctrl.toggleMute}
          onVolumeChange={ctrl.handleVolumeChange}
          onToggleAudioBoost={ctrl.toggleAudioBoost}
          onToggleQualityMenu={() => {
            ctrl.setShowQualityMenu((v) => !v);
            ctrl.setShowRateMenu(false);
          }}
          onQualityChange={ctrl.handleQualityChange}
          onToggleRateMenu={() => {
            ctrl.setShowRateMenu((v) => !v);
            ctrl.setShowQualityMenu(false);
          }}
          onChangeRate={ctrl.changeRate}
          onToggleSubtitles={ctrl.handleToggleSubtitles}
          onTogglePiP={() => void ctrl.togglePiP()}
          onToggleAbPoint={ctrl.toggleAbPoint}
          onCycleFilterMode={ctrl.cycleFilterMode}
          onCycleFitMode={ctrl.cycleFitMode}
          onEnterNativeFullscreen={ctrl.enterNativeFullscreen}
          onToggleLandscapeRotation={ctrl.toggleLandscapeRotation}
          onToggleFullscreen={() => void ctrl.toggleFullscreen()}
        />
      </div>
    </div>
  );

  if (ctrl.isPseudoFullscreen && ctrl.isClientMounted && typeof document !== "undefined") {
    return createPortal(playerContent, document.body);
  }

  return playerContent;
}

export function VideoPlayer(props: VideoPlayerProps) {
  return (
    <ErrorBoundary variant="card" label="Video Player" resetKey={props.src}>
      <VideoPlayerInner {...props} />
    </ErrorBoundary>
  );
}
