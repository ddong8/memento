"use client";

import { memo } from "react";
import dynamic from "next/dynamic";

const AiContextBar = dynamic(() => import("@/components/ask/AiContextBar"), { ssr: false });
import {
  AttachedImagesPreview,
  QueuedFollowUpsTray,
  type AttachedFileItem,
  type AttachedImageItem,
} from "@/components/ask/AskInputBanners";
import type { FollowUp } from "@/lib/ask/followups";
import type { AiContextStats, ExecutionMode } from "@/lib/ask/turns";

export interface AskFooterBannersProps {
  streaming: boolean;
  backgroundTasks?: Array<{ id: string; description?: string }>;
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
  streaming,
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
      {waitingFollowUps.length > 0 && (
        <QueuedFollowUpsTray items={waitingFollowUps} isZh={isZh} onRemove={onRemoveFollowUp} />
      )}

      {(attachedImages.length > 0 || attachedFiles.length > 0) && (
        <AttachedImagesPreview
          attachedImages={attachedImages}
          attachedFiles={attachedFiles}
          isZh={isZh}
          onRemove={onRemoveImage}
          onRemoveFile={onRemoveFile}
          onRetryFile={onRetryFile}
        />
      )}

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
