"use client";

import type { Dispatch, SetStateAction } from "react";
import dynamic from "next/dynamic";
import {
  invalidateApiCache,
  type AskConversationSummary,
  type ConversationHandoffResponse,
  type DeviceSummary,
  type ProjectSummary,
} from "@/lib/api-client";
import type { OpenGitDiffEventDetail } from "@/lib/ask/git-review";
import type { ExecutionMode, Source, Turn } from "@/lib/ask/turns";
import type { Translations } from "@/lib/i18n/zh-CN";

const ShortcutsDialog = dynamic(
  () => import("@/components/ask/ShortcutsDialog").then((m) => m.ShortcutsDialog),
  { ssr: false },
);
const SourcesDrawer = dynamic(
  () => import("@/components/ask/SourcesDrawer").then((m) => m.SourcesDrawer),
  { ssr: false },
);

const ShareModal = dynamic(
  () => import("@/components/ShareModal").then((m) => m.ShareModal),
  { ssr: false },
);
const GitDiffDrawer = dynamic(
  () => import("@/components/ask/GitDiffDrawer").then((m) => m.GitDiffDrawer),
  { ssr: false },
);
const HandoffModal = dynamic(
  () => import("@/components/ask/HandoffModal").then((m) => m.HandoffModal),
  { ssr: false },
);
const HistoryDrawer = dynamic(
  () => import("@/components/ask/HistoryDrawer").then((m) => m.HistoryDrawer),
  { ssr: false },
);

export interface AskOverlaysProps {
  // Share modal
  shareModalOpen: boolean;
  shareTargetId: string;
  shareTitle: string;
  shareContent: string;
  shareInitialTab: "link" | "publish";
  onCloseShareModal: () => void;

  // Shortcuts dialog
  shortcutsOpen: boolean;
  onCloseShortcuts: () => void;

  // Git diff drawer
  gitDiffOpen: boolean;
  onCloseGitDiff: () => void;
  effectiveGitDevice: string;
  effectiveGitDeviceName: string;
  effectiveGitCwd: string;
  gitDiffInit: OpenGitDiffEventDetail | null;
  onSendGitReviewComments: (prompt: string) => void;

  // Handoff modal
  handoffOpen: boolean;
  onCloseHandoff: () => void;
  displayConvTitle: string;
  executionMode: ExecutionMode;
  onHandoffCreated: (res: ConversationHandoffResponse, autoSend: boolean) => Promise<void>;
  onInThreadSwitch: (opts: {
    targetMode: string;
    targetDeviceId?: string;
    targetModel?: string;
    targetEffort?: string;
    instruction?: string;
    autoSend: boolean;
  }) => Promise<void>;

  // History drawer
  historyOpen: boolean;
  onCloseHistory: () => void;
  conversations: AskConversationSummary[];
  activeConversationId: string | null;
  selectedDevice: string;
  devices: DeviceSummary[];
  projects: ProjectSummary[];
  turns: Turn[];
  runningConversationIds: Set<string>;
  onOpenFromHistory: (id: string) => void;
  onStartNewChat: () => void;
  onDeleteConversation: (e: React.MouseEvent, id: string) => Promise<void>;
  onRenameConversation: (id: string, newTitle: string) => Promise<void>;
  onTogglePinConversation: (e: React.MouseEvent, id: string, currentPinned?: boolean) => Promise<void>;
  onOpenSingleShare: (id: string, title?: string) => void;
  onOpenBatchShare: (selectedIds: string[]) => void;
  onPrefetchTurns: (id: string, delayMs?: number) => void;
  onFilterDeviceChange: (filterCurrent: boolean) => void;
  onRefreshConversations: () => void;

  // Rewind & worktree updates
  setTurns: Dispatch<SetStateAction<Turn[]>>;
  setSelectedSessionId: Dispatch<SetStateAction<string>>;
  setWorktreeMode: Dispatch<SetStateAction<boolean>>;
  loadConversation: (id: string, options?: { limit?: number; preserveScroll?: boolean; force?: boolean }) => Promise<void>;
  loadConversations: (filterDev?: string, opts?: { force?: boolean }) => Promise<void>;

  // Sources drawer
  sourcesOpen: boolean;
  selectedSources: Source[];
  onCloseSources: () => void;

  // Locale
  isZh: boolean;
  t: Translations;
}

export function AskOverlays({
  shareModalOpen,
  shareTargetId,
  shareTitle,
  shareContent,
  shareInitialTab,
  onCloseShareModal,
  shortcutsOpen,
  onCloseShortcuts,
  gitDiffOpen,
  onCloseGitDiff,
  effectiveGitDevice,
  effectiveGitDeviceName,
  effectiveGitCwd,
  gitDiffInit,
  onSendGitReviewComments,
  handoffOpen,
  onCloseHandoff,
  displayConvTitle,
  executionMode,
  onHandoffCreated,
  onInThreadSwitch,
  historyOpen,
  onCloseHistory,
  conversations,
  activeConversationId,
  selectedDevice,
  devices,
  projects,
  turns,
  runningConversationIds,
  onOpenFromHistory,
  onStartNewChat,
  onDeleteConversation,
  onRenameConversation,
  onTogglePinConversation,
  onOpenSingleShare,
  onOpenBatchShare,
  onPrefetchTurns,
  onFilterDeviceChange,
  onRefreshConversations,
  setTurns,
  setSelectedSessionId,
  setWorktreeMode,
  loadConversation,
  loadConversations,
  sourcesOpen,
  selectedSources,
  onCloseSources,
  isZh,
  t,
}: AskOverlaysProps) {
  const activeConvConfig = conversations.find((c) => c.id === activeConversationId)?.config;
  const worktreePath =
    typeof activeConvConfig?.worktree_path === "string" ? String(activeConvConfig.worktree_path) : null;
  const worktreeBranch =
    typeof activeConvConfig?.worktree_branch === "string" ? String(activeConvConfig.worktree_branch) : null;
  const worktreeRepo =
    typeof activeConvConfig?.worktree_repo === "string" ? String(activeConvConfig.worktree_repo) : null;

  return (
    <>
      {shareModalOpen && (
        <ShareModal
          open={shareModalOpen}
          onClose={onCloseShareModal}
          kind="conversation"
          targetId={shareTargetId}
          title={shareTitle}
          content={shareContent}
          initialTab={shareInitialTab}
        />
      )}

      {shortcutsOpen && <ShortcutsDialog open={shortcutsOpen} onClose={onCloseShortcuts} isZh={isZh} />}

      {gitDiffOpen && (
        <GitDiffDrawer
          open={gitDiffOpen}
          onClose={onCloseGitDiff}
          deviceId={effectiveGitDevice}
          deviceName={effectiveGitDeviceName}
          cwd={worktreePath || effectiveGitCwd}
          conversationId={activeConversationId}
          turns={turns as Array<{ role: string; task_id?: string; toolCalls?: Array<{ result?: { task_id?: string } }> }>}
          worktreePath={worktreePath}
          worktreeBranch={worktreeBranch}
          worktreeRepo={worktreeRepo}
          initialScope={gitDiffInit}
          onSendReviewComments={onSendGitReviewComments}
          onRewound={(keepTurns) => {
            setTurns((prev) => prev.slice(0, keepTurns));
            setSelectedSessionId("");
            if (activeConversationId) {
              invalidateApiCache(`/api/ask/conversations/${activeConversationId}`);
              void loadConversation(activeConversationId, { force: true });
            }
            void loadConversations(undefined, { force: true });
          }}
          onWorktreeChanged={() => {
            setWorktreeMode(false);
            if (activeConversationId) {
              invalidateApiCache(`/api/ask/conversations/${activeConversationId}`);
              void loadConversation(activeConversationId, { force: true });
            }
            void loadConversations(undefined, { force: true });
          }}
          isZh={isZh}
        />
      )}

      {handoffOpen && (
        <HandoffModal
          open={handoffOpen}
          onClose={onCloseHandoff}
          conversationId={activeConversationId}
          conversationTitle={displayConvTitle}
          currentMode={executionMode}
          currentDeviceId={selectedDevice}
          cwd={effectiveGitCwd}
          devices={devices}
          onHandoffCreated={(res, autoSend) => void onHandoffCreated(res, autoSend)}
          onInThreadSwitch={(opts) => void onInThreadSwitch(opts)}
          isZh={isZh}
        />
      )}

      {historyOpen && (
        <HistoryDrawer
          open={historyOpen}
          onClose={onCloseHistory}
          conversations={conversations}
          activeConversationId={activeConversationId}
          selectedDevice={selectedDevice}
          devices={devices}
          projects={projects}
          onSelectConversation={onOpenFromHistory}
          onStartNewChat={onStartNewChat}
          onDeleteConversation={onDeleteConversation}
          onRenameConversation={onRenameConversation}
          onTogglePinConversation={onTogglePinConversation}
          onOpenSingleShare={onOpenSingleShare}
          onOpenBatchShare={onOpenBatchShare}
          onPrefetchTurns={onPrefetchTurns}
          onFilterDeviceChange={onFilterDeviceChange}
          onRefreshConversations={onRefreshConversations}
          isZh={isZh}
          t={t}
          runningConversationIds={runningConversationIds}
        />
      )}

      {sourcesOpen && <SourcesDrawer sources={selectedSources} onClose={onCloseSources} />}
    </>
  );
}
