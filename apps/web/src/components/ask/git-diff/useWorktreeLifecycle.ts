"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/api-client";
import { formatApiError } from "@/lib/ask/git-review";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";
import { showInAppToast } from "@/lib/native-notify";
import type { GitDiffStrings, WorktreeStatusSnapshot } from "./types";

interface UseWorktreeLifecycleParams {
  open: boolean;
  deviceId: string;
  worktreePath?: string | null;
  worktreeBranch?: string | null;
  worktreeRepo?: string | null;
  conversationId?: string | null;
  onWorktreeChanged?: () => void;
  gd: GitDiffStrings;
}

export function useWorktreeLifecycle({
  open,
  deviceId,
  worktreePath,
  worktreeBranch,
  worktreeRepo,
  conversationId,
  onWorktreeChanged,
  gd,
}: UseWorktreeLifecycleParams) {
  const [wtStatus, setWtStatus] = useState<WorktreeStatusSnapshot | null>(null);
  const [wtStrategy, setWtStrategy] = useState<"merge" | "squash" | "rebase">("merge");
  const [wtBusy, setWtBusy] = useState<"" | "merge" | "cleanup">("");

  const wtKey = open && deviceId && worktreePath ? `${deviceId}\0${worktreePath}` : "";
  const [prevWtKey, setPrevWtKey] = useState(wtKey);
  if (wtKey !== prevWtKey) {
    setPrevWtKey(wtKey);
    if (!wtKey) setWtStatus(null);
  }

  useEffect(() => {
    if (!open || !deviceId || !worktreePath) return;
    let cancelled = false;
    api
      .getWorktreeStatus({ device_id: deviceId, worktree_path: worktreePath })
      .then((res) => {
        if (!cancelled) {
          setWtStatus({
            exists: Boolean(res.exists),
            branch: res.branch,
            target_branch: res.target_branch,
            ahead: res.ahead,
            dirty_count: res.dirty_count,
          });
        }
      })
      .catch((err) => {
        logWebDiagIfUnexpected("git-diff:worktree-status", err);
        if (!cancelled) setWtStatus(null);
      });
    return () => {
      cancelled = true;
    };
  }, [open, deviceId, worktreePath]);

  const handleMergeWorktree = async () => {
    if (!worktreePath || wtBusy) return;
    setWtBusy("merge");
    try {
      const res = await api.mergeWorktree({
        device_id: deviceId,
        worktree_path: worktreePath,
        repo_root: worktreeRepo || undefined,
        branch: wtStatus?.branch || worktreeBranch || undefined,
        strategy: wtStrategy,
        cleanup: true,
        conversation_id: conversationId || undefined,
      });
      if (res.ok) {
        showInAppToast(gd.wtMergedTitle, res.summary || "");
        setWtStatus({ exists: false });
        onWorktreeChanged?.();
      } else {
        showInAppToast(gd.wtMergeFailed, res.error || "");
      }
    } catch (e) {
      showInAppToast(gd.wtMergeFailed, formatApiError(e, ""));
    } finally {
      setWtBusy("");
    }
  };

  const handleCleanupWorktree = async () => {
    if (!worktreePath || wtBusy) return;
    setWtBusy("cleanup");
    try {
      await api.cleanupWorktree({
        device_id: deviceId,
        worktree_path: worktreePath,
        repo_root: worktreeRepo || undefined,
        branch: wtStatus?.branch || worktreeBranch || undefined,
        delete_branch: true,
        conversation_id: conversationId || undefined,
      });
      showInAppToast(gd.wtCleanedTitle, worktreeBranch || worktreePath);
      setWtStatus({ exists: false });
      onWorktreeChanged?.();
    } catch (e) {
      showInAppToast(gd.wtCleanupFailed, formatApiError(e, ""));
    } finally {
      setWtBusy("");
    }
  };

  return {
    wtStatus,
    wtStrategy,
    setWtStrategy,
    wtBusy,
    handleMergeWorktree,
    handleCleanupWorktree,
  };
}
