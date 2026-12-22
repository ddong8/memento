import type { GitDiffLine } from "@/lib/api-client";
import type { OpenGitDiffEventDetail } from "@/lib/ask/git-review";
import type { useI18n } from "@/lib/i18n";

export type GitDiffTab = "diff" | "files" | "deliver" | "pr" | "terminal" | "preview";

export type GitDiffStrings = ReturnType<typeof useI18n>["t"]["gitDiff"];

export interface GitDiffDrawerProps {
  open: boolean;
  onClose: () => void;
  deviceId: string;
  deviceName?: string;
  cwd: string;
  conversationId?: string | null;
  turns?: Array<{ role: string; task_id?: string; toolCalls?: Array<{ result?: { task_id?: string } }> }>;
  worktreePath?: string | null;
  worktreeBranch?: string | null;
  worktreeRepo?: string | null;
  initialScope?: OpenGitDiffEventDetail | null;
  onSendReviewComments: (prompt: string) => void;
  onRewound?: (keepTurns: number) => void;
  onWorktreeChanged?: () => void;
  isZh: boolean;
}

export interface SplitRow {
  left: GitDiffLine | null;
  right: GitDiffLine | null;
}

export interface WorktreeStatusSnapshot {
  exists: boolean;
  branch?: string;
  target_branch?: string;
  ahead?: number;
  dirty_count?: number;
}

export interface DraftCommentAnchor {
  path: string;
  line: number;
  side: "new" | "old";
  lineText: string;
}

export const STATUS_BADGE: Record<
  string,
  { key: "statusAdded" | "statusModified" | "statusDeleted" | "statusRenamed"; color: string; bg: string }
> = {
  A: { key: "statusAdded", color: "var(--aurora-success)", bg: "var(--aurora-success-soft)" },
  M: { key: "statusModified", color: "var(--aurora-warn)", bg: "var(--aurora-warn-soft)" },
  D: { key: "statusDeleted", color: "var(--aurora-danger)", bg: "var(--aurora-danger-soft)" },
  R: { key: "statusRenamed", color: "var(--aurora-info)", bg: "var(--aurora-info-soft)" },
};

export const COMMIT_PREFIXES = ["feat:", "fix:", "refactor:", "chore:", "docs:"];
