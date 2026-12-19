"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  api,
  type GitDeliverResponse,
  type GitDiffFile,
  type GitDiffLine,
  type GitDiffResponse,
} from "@/lib/api-client";
import { formatApiError, formatInlineReviewPrompt, type InlineDiffComment } from "@/lib/ask/git-review";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";
import { fmt } from "@/lib/i18n";
import { showInAppToast } from "@/lib/native-notify";
import type { DraftCommentAnchor, GitDiffDrawerProps, GitDiffStrings } from "./types";
import { buildSplitRows, findRewindKeepTurns } from "./utils";

interface UseGitDiffDataParams {
  open: boolean;
  deviceId: string;
  effectiveCwd: string;
  conversationId?: string | null;
  turns?: GitDiffDrawerProps["turns"];
  initBase: string;
  initTarget: string;
  openScopeSig: string;
  baseRef: string;
  targetRef: string;
  setBaseRef: (v: string) => void;
  setTargetRef: (v: string) => void;
  selectedDeliverFiles: Set<string>;
  setSelectedDeliverFiles: React.Dispatch<React.SetStateAction<Set<string>>>;
  commitMessage: string;
  setCommitMessage: React.Dispatch<React.SetStateAction<string>>;
  prTitle: string;
  prBody: string;
  isZh: boolean;
  gd: GitDiffStrings;
  onSendReviewComments: (prompt: string) => void;
  onClose: () => void;
  onRewound?: (keepTurns: number) => void;
}

export function useGitDiffData({
  open,
  deviceId,
  effectiveCwd,
  conversationId,
  turns,
  initBase,
  initTarget,
  openScopeSig,
  baseRef,
  targetRef,
  setBaseRef,
  setTargetRef,
  selectedDeliverFiles,
  setSelectedDeliverFiles,
  commitMessage,
  setCommitMessage,
  prTitle,
  prBody,
  isZh,
  gd,
  onSendReviewComments,
  onClose,
  onRewound,
}: UseGitDiffDataParams) {
  const [diffLayout, setDiffLayout] = useState<"unified" | "split">(() => {
    if (typeof window === "undefined") return "unified";
    return localStorage.getItem("memento_diff_layout") === "split" ? "split" : "unified";
  });
  const [diffSearch, setDiffSearch] = useState("");
  const [manualLoading, setManualLoading] = useState(false);
  const [settledEffectSig, setSettledEffectSig] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [diffData, setDiffData] = useState<GitDiffResponse | null>(null);
  const [selectedPath, setSelectedPath] = useState<string>("");

  const [comments, setComments] = useState<InlineDiffComment[]>([]);
  const [draftAnchor, setDraftAnchor] = useState<DraftCommentAnchor | null>(null);
  const [draftText, setDraftText] = useState("");

  const [confirmRestore, setConfirmRestore] = useState(false);
  const [rewindTurnsToo, setRewindTurnsToo] = useState(true);
  const [restoring, setRestoring] = useState(false);

  const [doPush, setDoPush] = useState(false);
  const [doCreatePr, setDoCreatePr] = useState(false);
  const [prBase, setPrBase] = useState("");
  const [delivering, setDelivering] = useState(false);
  const [deliverResult, setDeliverResult] = useState<GitDeliverResponse | null>(null);
  const [copiedSha, setCopiedSha] = useState(false);

  const toggleDiffLayout = (next: "unified" | "split") => {
    setDiffLayout(next);
    try {
      localStorage.setItem("memento_diff_layout", next);
    } catch (err) {
      logWebDiagIfUnexpected("git-diff:save-layout", err);
    }
  };

  const resetForOpenScope = (restoreByDefault: boolean) => {
    setConfirmRestore(restoreByDefault);
    setDeliverResult(null);
    setDraftAnchor(null);
    setDraftText("");
    if (!deviceId || !effectiveCwd) {
      setError(gd.selectDeviceFirst);
      setDiffData(null);
    } else {
      setError(null);
    }
  };

  const fetchDiff = useCallback(
    async (bRef: string, tRef: string) => {
      if (!deviceId || !effectiveCwd) {
        setError(gd.selectDeviceFirst);
        setDiffData(null);
        return;
      }
      setManualLoading(true);
      setError(null);
      try {
        const res = await api.getGitDiff({
          device_id: deviceId,
          cwd: effectiveCwd,
          ...(bRef ? { base_ref: bRef } : {}),
          ...(tRef ? { target_ref: tRef } : {}),
        });
        setDiffData(res);
        const nextFiles = res.files || [];
        setSelectedPath((prev) => (prev && nextFiles.some((f) => f.path === prev) ? prev : nextFiles[0]?.path || ""));
        setSelectedDeliverFiles(new Set(nextFiles.map((f) => f.path)));
      } catch (e: unknown) {
        setError(formatApiError(e, gd.fetchFailed));
        setDiffData(null);
      } finally {
        setManualLoading(false);
      }
    },
    [deviceId, effectiveCwd, gd.fetchFailed, gd.selectDeviceFirst, setSelectedDeliverFiles],
  );

  const effectSig = open && deviceId && effectiveCwd ? `${deviceId}\0${effectiveCwd}\0${openScopeSig}` : "";
  const loading = manualLoading || (Boolean(effectSig) && settledEffectSig !== effectSig);

  useEffect(() => {
    if (!open || !deviceId || !effectiveCwd) return;
    let cancelled = false;
    api
      .getGitDiff({
        device_id: deviceId,
        cwd: effectiveCwd,
        ...(initBase ? { base_ref: initBase } : {}),
        ...(initTarget ? { target_ref: initTarget } : {}),
      })
      .then((res) => {
        if (cancelled) return;
        setDiffData(res);
        setError(null);
        const nextFiles = res.files || [];
        setSelectedPath((prev) => (prev && nextFiles.some((f) => f.path === prev) ? prev : nextFiles[0]?.path || ""));
        setSelectedDeliverFiles(new Set(nextFiles.map((f) => f.path)));
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setError(formatApiError(e, gd.fetchFailed));
        setDiffData(null);
      })
      .finally(() => {
        if (!cancelled) setSettledEffectSig(effectSig);
      });
    return () => {
      cancelled = true;
    };
  }, [open, deviceId, effectiveCwd, initBase, initTarget, effectSig, gd.fetchFailed, setSelectedDeliverFiles]);

  const files = useMemo(() => diffData?.files || [], [diffData]);
  const activeFile: GitDiffFile | undefined = useMemo(
    () => files.find((f) => f.path === selectedPath) || files[0],
    [files, selectedPath],
  );
  const commentCountByFile = useMemo(() => {
    const map = new Map<string, number>();
    for (const c of comments) map.set(c.path, (map.get(c.path) || 0) + 1);
    return map;
  }, [comments]);
  const commentsByAnchor = useMemo(() => {
    const map = new Map<string, InlineDiffComment[]>();
    for (const c of comments) {
      const key = `${c.path}\0${c.side}\0${c.line}`;
      const bucket = map.get(key);
      if (bucket) bucket.push(c);
      else map.set(key, [c]);
    }
    return map;
  }, [comments]);
  const activeFileSplitHunks = useMemo(
    () => (diffLayout === "split" && activeFile ? activeFile.hunks.map((h) => buildSplitRows(h.lines)) : null),
    [diffLayout, activeFile],
  );

  const isCheckpointScope = Boolean(baseRef && targetRef && baseRef.startsWith("refs/memento/checkpoints/"));
  const matchedRewindKeepTurns = useMemo(
    () => findRewindKeepTurns(isCheckpointScope, baseRef, turns),
    [baseRef, isCheckpointScope, turns],
  );

  const handleScopeChange = (val: string) => {
    setConfirmRestore(false);
    setDraftAnchor(null);
    if (!val) {
      setBaseRef("");
      setTargetRef("");
      void fetchDiff("", "");
      return;
    }
    if (val.startsWith("cp:")) {
      const cp = (diffData?.checkpoints || []).find((c) => c.id === val.slice(3));
      if (cp) {
        setBaseRef(cp.before_ref);
        setTargetRef(cp.after_ref);
        void fetchDiff(cp.before_ref, cp.after_ref);
      }
      return;
    }
    if (val.startsWith("commit:")) {
      const commit = (diffData?.recent_commits || []).find((c) => c.sha === val.slice(7));
      if (commit) {
        setBaseRef(commit.parent_sha || "");
        setTargetRef(commit.sha);
        void fetchDiff(commit.parent_sha || "", commit.sha);
      }
    }
  };

  const handleLineClick = (filePath: string, line: GitDiffLine) => {
    const lineNum = line.new_line ?? line.old_line;
    if (!lineNum) return;
    setDraftAnchor({
      path: filePath,
      line: lineNum,
      side: line.new_line != null ? "new" : "old",
      lineText: line.content,
    });
    setDraftText("");
  };

  const handleSaveComment = () => {
    if (!draftAnchor || !draftText.trim()) return;
    setComments((prev) => [
      ...prev,
      {
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        path: draftAnchor.path,
        line: draftAnchor.line,
        side: draftAnchor.side,
        lineText: draftAnchor.lineText,
        comment: draftText.trim(),
      },
    ]);
    setDraftAnchor(null);
    setDraftText("");
  };

  const handleSendAllComments = () => {
    const prompt = formatInlineReviewPrompt(comments, { branch: diffData?.branch, baseRef, targetRef, isZh });
    if (!prompt) return;
    onSendReviewComments(prompt);
    setComments([]);
    onClose();
  };

  const handleRestoreCheckpoint = async () => {
    if (!isCheckpointScope || !baseRef || restoring) return;
    setRestoring(true);
    try {
      if (conversationId && rewindTurnsToo && matchedRewindKeepTurns !== null) {
        const res = await api.rewindAskConversation(conversationId, {
          keep_turns: matchedRewindKeepTurns,
          restore_checkpoint_ref: baseRef,
          device_id: deviceId,
          cwd: effectiveCwd,
        });
        setConfirmRestore(false);
        showInAppToast(gd.rewoundTitle, fmt(gd.rewoundBody, { count: res.removed_turns }));
        onRewound?.(res.keep_turns);
      } else {
        const res = await api.restoreGitCheckpoint({ device_id: deviceId, cwd: effectiveCwd, target_ref: baseRef });
        setConfirmRestore(false);
        showInAppToast(
          gd.restoredTitle,
          fmt(gd.restoredBody, { restored: res.files_restored ?? 0, removed: res.files_removed ?? 0 }),
        );
      }
      setBaseRef("");
      setTargetRef("");
      await fetchDiff("", "");
    } catch (e: unknown) {
      showInAppToast(gd.restoreFailed, formatApiError(e, gd.restoreFailedFallback));
    } finally {
      setRestoring(false);
    }
  };

  const handleDeliver = async () => {
    if (!commitMessage.trim() || delivering) return;
    setDelivering(true);
    setDeliverResult(null);
    try {
      const chosenFiles =
        selectedDeliverFiles.size > 0 && selectedDeliverFiles.size < files.length
          ? Array.from(selectedDeliverFiles)
          : undefined;
      const res = await api.deliverGitChanges({
        device_id: deviceId,
        cwd: effectiveCwd,
        message: commitMessage.trim(),
        files: chosenFiles,
        push: doPush || doCreatePr,
        create_pr: doCreatePr,
        ...(doCreatePr && prTitle.trim() ? { pr_title: prTitle.trim() } : {}),
        ...(doCreatePr && prBody.trim() ? { pr_body: prBody.trim() } : {}),
        ...(doCreatePr && prBase.trim() ? { pr_base: prBase.trim() } : {}),
      });
      setDeliverResult(res);
      if (res.ok) {
        showInAppToast(gd.deliverSuccessTitle, res.summary || "");
        setCommitMessage("");
        await fetchDiff("", "");
      } else {
        showInAppToast(gd.deliverIncompleteTitle, res.error || res.pr_error || "");
      }
    } catch (e: unknown) {
      const msg = formatApiError(e, gd.deliverFailedFallback);
      setDeliverResult({ ok: false, error: msg });
      showInAppToast(gd.deliverFailedTitle, msg);
    } finally {
      setDelivering(false);
    }
  };

  const checkpoints = diffData?.checkpoints || [];
  const recentCommits = diffData?.recent_commits || [];
  const selectedScopeValue = (() => {
    if (isCheckpointScope) {
      const cp = checkpoints.find((c) => c.before_ref === baseRef);
      return cp ? `cp:${cp.id}` : "";
    }
    if (targetRef && targetRef !== "WORKING_TREE") {
      const cm = recentCommits.find((c) => c.sha === targetRef);
      return cm ? `commit:${cm.sha}` : "";
    }
    return "";
  })();

  const handleCopySha = (sha: string) => {
    void navigator.clipboard?.writeText(sha);
    setCopiedSha(true);
    setTimeout(() => setCopiedSha(false), 1500);
  };

  return {
    diffLayout,
    toggleDiffLayout,
    diffSearch,
    setDiffSearch,
    loading,
    error,
    diffData,
    files,
    activeFile,
    setSelectedPath,
    comments,
    setComments,
    commentCountByFile,
    commentsByAnchor,
    activeFileSplitHunks,
    draftAnchor,
    setDraftAnchor,
    draftText,
    setDraftText,
    isCheckpointScope,
    matchedRewindKeepTurns,
    confirmRestore,
    setConfirmRestore,
    rewindTurnsToo,
    setRewindTurnsToo,
    restoring,
    doPush,
    setDoPush,
    doCreatePr,
    setDoCreatePr,
    prBase,
    setPrBase,
    delivering,
    deliverResult,
    copiedSha,
    recentCommits,
    selectedScopeValue,
    resetForOpenScope,
    fetchDiff,
    handleScopeChange,
    handleLineClick,
    handleSaveComment,
    handleSendAllComments,
    handleRestoreCheckpoint,
    handleDeliver,
    handleCopySha,
  };
}
