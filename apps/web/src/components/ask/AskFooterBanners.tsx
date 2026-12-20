"use client";

import { memo } from "react";
import dynamic from "next/dynamic";
import { AskVoiceRecordingBanner } from "@/components/ask/AskFooterParts";

const AiContextBar = dynamic(() => import("@/components/ask/AiContextBar"), { ssr: false });
import {
  AttachedImagesPreview,
  BackgroundTasksBanner,
  QueuedFollowUpsTray,
  SpeechHintPill,
  type AttachedFileItem,
  type AttachedImageItem,
} from "@/components/ask/AskInputBanners";
import type { FollowUp } from "@/lib/ask/followups";
import type { AiContextStats, ExecutionMode } from "@/lib/ask/turns";

export interface AskFooterBannersProps {
  isRecordingVoice: boolean;
  onStopVoice: () => void;
  speechHint: string | null;
  onDismissSpeechHint: () => void;
  streaming: boolean;
  backgroundTasks: Array<{ id: string; description?: string }>;
  waitingFollowUps: FollowUp[];
  onRemoveFollowUp: (f: FollowUp) => void;
  attachedImages: readonly AttachedImageItem[];
  attachedFiles: readonly AttachedFileItem[];
  onRemoveImage: (id: string) => void;
  onRemoveFile: (id: string) => void;
  onRetryFile: (id: string) => void;
  executionMode: ExecutionMode;
  aiContext: AiContextStats | null;
  turnCount: number;
  activeConversationId: string | null;
  isCompactingAi: boolean;
  aiCompactSavedText: string | null;
  onCompactAiNow: () => void;
  onResetAiCheckpoint: () => void;
  isZh: boolean;
}

export const AskFooterBanners = memo(function AskFooterBanners({
  isRecordingVoice,
  onStopVoice,
  speechHint,
  onDismissSpeechHint,
  streaming,
  backgroundTasks,
  waitingFollowUps,
  onRemoveFollowUp,
  attachedImages,
  attachedFiles,
  onRemoveImage,
  onRemoveFile,
  onRetryFile,
  executionMode,
  aiContext,
  turnCount,
  activeConversationId,
  isCompactingAi,
  aiCompactSavedText,
  onCompactAiNow,
  onResetAiCheckpoint,
  isZh,
}: AskFooterBannersProps) {
  return (
    <>
      <AskVoiceRecordingBanner isRecordingVoice={isRecordingVoice} isZh={isZh} onStop={onStopVoice} />
      <SpeechHintPill speechHint={speechHint} onDismiss={onDismissSpeechHint} />
      <BackgroundTasksBanner streaming={streaming} backgroundTasks={backgroundTasks} isZh={isZh} />

      {waitingFollowUps.length > 0 && (
        <QueuedFollowUpsTray items={waitingFollowUps} isZh={isZh} onRemove={onRemoveFollowUp} />
      )}

      <AttachedImagesPreview
        attachedImages={attachedImages}
        attachedFiles={attachedFiles}
        isZh={isZh}
        onRemove={onRemoveImage}
        onRemoveFile={onRemoveFile}
        onRetryFile={onRetryFile}
      />

      {executionMode === "ai" && (turnCount > 0 || Boolean(aiContext?.has_checkpoint)) && (
        <AiContextBar
          stats={aiContext}
          turnCount={turnCount}
          canCompactNow={Boolean(activeConversationId && turnCount >= 4)}
          isCompacting={isCompactingAi}
          streaming={streaming}
          lastSavedText={aiCompactSavedText}
          isZh={isZh}
          onCompactNow={onCompactAiNow}
          onResetCheckpoint={activeConversationId ? onResetAiCheckpoint : undefined}
        />
      )}
    </>
  );
});
