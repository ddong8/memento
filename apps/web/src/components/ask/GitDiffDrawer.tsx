"use client";

import dynamic from "next/dynamic";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "@/components/aurora/Icon";
import { Btn, Skeleton } from "@/components/aurora/primitives";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { api } from "@/lib/api-client";
import { formatApiError } from "@/lib/ask/git-review";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";
import { useMobileOverlay } from "@/lib/mobile-overlay";
import { useDialogFocusTrap } from "@/lib/dialog-focus-trap";
import { fmt, useI18n } from "@/lib/i18n";
import { showInAppToast } from "@/lib/native-notify";
import { buildRemoteDesktopHref, getCurrentRelativeHref } from "@/lib/remote-desktop/navigation";
import { GitDeliverTab } from "./git-diff/GitDeliverTab";
import { GitDiffViewTab } from "./git-diff/GitDiffViewTab";
import { GitScopeAndWorktreeBars } from "./git-diff/GitScopeAndWorktreeBars";
import type { GitDiffDrawerProps, GitDiffTab } from "./git-diff/types";
import { useGitDiffData } from "./git-diff/useGitDiffData";
import { useWorktreeLifecycle } from "./git-diff/useWorktreeLifecycle";
import { buildSplitRows } from "./git-diff/utils";

export { buildSplitRows };

// Secondary tabs (xterm.js, Markdown PR reviews, live preview & workspace file tree) load only when opened
const TerminalPanel = dynamic(() => import("@/components/ask/TerminalPanel").then((m) => m.TerminalPanel), { ssr: false });
const PullRequestsPanel = dynamic(
  () => import("@/components/ask/PullRequestsPanel").then((m) => m.PullRequestsPanel),
  { ssr: false },
);
const PreviewPanel = dynamic(() => import("@/components/ask/PreviewPanel").then((m) => m.PreviewPanel), { ssr: false });
const WorkspaceFilesPanel = dynamic(
  () => import("@/components/ask/WorkspaceFilesPanel").then((m) => m.WorkspaceFilesPanel),
  { ssr: false },
);

export function GitDiffDrawer({
  open,
  onClose,
  deviceId,
  deviceName,
  cwd,
  conversationId,
  turns,
  worktreePath,
  worktreeBranch,
  worktreeRepo,
  initialScope,
  onSendReviewComments,
  onRewound,
  onWorktreeChanged,
  isZh,
}: GitDiffDrawerProps) {
  const { t } = useI18n();
  const gd = t.gitDiff;
  const dialogRef = useRef<HTMLDivElement>(null);
  useMobileOverlay(open);
  useDialogFocusTrap(dialogRef, open);
  const [activeTab, setActiveTab] = useState<GitDiffTab>("diff");
  const [baseRef, setBaseRef] = useState<string>("");
  const [targetRef, setTargetRef] = useState<string>("");
  const [selectedDeliverFiles, setSelectedDeliverFiles] = useState<Set<string>>(new Set());
  const [commitMessage, setCommitMessage] = useState("");
  const [prTitle, setPrTitle] = useState("");
  const [prBody, setPrBody] = useState("");
  const [suggesting, setSuggesting] = useState(false);

  const [repos, setRepos] = useState<string[]>([]);
  const [repoPick, setRepoPick] = useState("");
  const effectiveCwd = (repoPick || initialScope?.repoRoot || cwd || "").trim();

  const wt = useWorktreeLifecycle({
    open,
    deviceId,
    worktreePath,
    worktreeBranch,
    worktreeRepo,
    conversationId,
    onWorktreeChanged,
    gd,
  });

  const reposKey = open && deviceId && cwd && !initialScope?.repoRoot ? `${deviceId}\0${cwd}` : "";
  const [prevReposKey, setPrevReposKey] = useState(reposKey);
  if (reposKey !== prevReposKey) {
    setPrevReposKey(reposKey);
    if (reposKey) setRepoPick("");
  }

  useEffect(() => {
    if (!open || !deviceId || !cwd || initialScope?.repoRoot) return;
    let cancelled = false;
    api
      .listGitRepos({ device_id: deviceId, cwd })
      .then((r) => {
        if (cancelled) return;
        setRepos(r.repos);
        if (r.repos.length && !r.repos.includes(cwd.replace(/[\\/]+$/, ""))) setRepoPick(r.repos[0]!);
      })
      .catch((err) => {
        logWebDiagIfUnexpected("git-diff:list-repos", err);
        setRepos([]);
      });
    return () => {
      cancelled = true;
    };
  }, [open, deviceId, cwd, initialScope?.repoRoot]);

  const initBase = initialScope?.baseRef || "";
  const initTarget = initialScope?.targetRef || "";
  const openScopeSig = open
    ? `${initBase}\0${initTarget}\0${initialScope?.tab ?? "diff"}\0${initialScope?.mode ?? ""}\0${initialScope?.repoRoot ?? ""}`
    : "";

  const data = useGitDiffData({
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
  });

  const [prevOpenScopeSig, setPrevOpenScopeSig] = useState(openScopeSig);
  if (openScopeSig !== prevOpenScopeSig) {
    setPrevOpenScopeSig(openScopeSig);
    if (open) {
      setBaseRef(initBase);
      setTargetRef(initTarget);
      setActiveTab(initialScope?.tab ?? "diff");
      data.resetForOpenScope(initialScope?.mode === "restore" && Boolean(initBase));
    }
  }

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const handleSendPromptAndClose = (prompt: string) => {
    if (!prompt.trim()) return;
    onSendReviewComments(prompt);
    onClose();
  };

  if (!open) return null;

  const aiSuggestButton = (
    <button
      type="button"
      data-testid="git-suggest-message"
      disabled={suggesting}
      onClick={async () => {
        setSuggesting(true);
        try {
          const res = await api.suggestGitMessage({
            device_id: deviceId,
            cwd: effectiveCwd,
            ...(selectedDeliverFiles.size > 0 ? { files: Array.from(selectedDeliverFiles) } : {}),
          });
          setCommitMessage(res.message);
          if (res.pr_title) setPrTitle(res.pr_title);
          if (res.pr_body) setPrBody(res.pr_body);
        } catch (e) {
          showInAppToast(gd.suggestFailedTitle, formatApiError(e, gd.suggestFailedFallback));
        } finally {
          setSuggesting(false);
        }
      }}
      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold text-[var(--aurora-accent)] border border-[var(--aurora-accent)]/40 bg-[var(--aurora-accent-soft)] hover:border-[var(--aurora-accent)] cursor-pointer disabled:opacity-60 disabled:cursor-wait"
    >
      <Icon name="sparkles" size={11} />
      {suggesting ? gd.writingWithAi : gd.writeWithAi}
    </button>
  );

  const tabButtonStyle = (tab: GitDiffTab) => ({
    background: activeTab === tab ? "var(--aurora-surface-solid)" : "transparent",
    color: activeTab === tab ? "var(--aurora-fg1)" : "var(--aurora-fg3)",
    border: "none",
  });

  const drawerNode = (
    <div ref={dialogRef} className="fixed inset-0 z-[90] flex justify-end overflow-hidden app-region-no-drag" role="dialog" aria-modal="true">
      <div className="fixed inset-0 bg-black/45 backdrop-blur-[2px]" onClick={onClose} />

      <div
        className="relative z-10 w-full max-w-[1060px] h-full flex flex-col border-l border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] shadow-2xl overflow-hidden"
        style={{ maxWidth: "min(1060px, 100vw)" }}
      >
        <div
          data-window-controls
          className="px-3 sm:px-5 pb-2.5 min-h-12 border-b border-[var(--aurora-border)] flex flex-wrap items-center justify-between gap-2 shrink-0 bg-[var(--aurora-surface-solid)] app-region-drag"
          style={{ paddingTop: "max(0.625rem, env(safe-area-inset-top, 0px))" }}
        >
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <div
              className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0"
              style={{
                background: "var(--aurora-accent-soft)",
                border: "1px solid color-mix(in srgb, var(--aurora-accent) 30%, transparent)",
              }}
            >
              <Icon name="code" size={14} style={{ color: "var(--aurora-accent)" }} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 min-w-0">
                <h2 className="text-[14px] font-semibold text-[var(--aurora-fg1)] truncate">{gd.title}</h2>
                {data.diffData?.branch && (
                  <span
                    className="text-[11px] font-mono px-2 py-0.5 rounded-full shrink-0"
                    style={{ background: "var(--aurora-chip)", border: "1px solid var(--aurora-border)", color: "var(--aurora-fg2)" }}
                  >
                    {data.diffData.branch}
                  </span>
                )}
              </div>
              {repos.length > 1 ? (
                <div data-testid="git-repo-picker" className="max-w-full mt-0.5">
                  <CustomSelect
                    value={effectiveCwd}
                    onChange={(v) => {
                      setRepoPick(v);
                      setBaseRef("");
                      setTargetRef("");
                    }}
                    options={repos.map((r) => ({
                      value: r,
                      label: r.replace(cwd.replace(/[\\/]+$/, ""), "") || gd.projectRoot,
                    }))}
                    variant="field"
                    size="xs"
                    searchable={repos.length > 8}
                    maxWidthClass="w-auto max-w-full"
                    className="text-[11px] font-mono"
                    ariaLabel={gd.selectRepo}
                    menuTitle={gd.selectRepo}
                  />
                </div>
              ) : (
                <div className="text-[11px] text-[var(--aurora-fg3)] truncate font-mono">
                  {[deviceName, data.diffData?.repo_root || effectiveCwd].filter(Boolean).join(" · ")}
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1.5 min-w-0 flex-1 sm:flex-initial max-w-full overflow-hidden justify-end app-region-no-drag">
            <div className="min-w-0 flex-1 sm:flex-initial overflow-hidden">
              <div
                className="no-scrollbar flex items-center p-0.5 rounded-lg border border-[var(--aurora-border)] max-w-full overflow-x-auto overscroll-x-contain whitespace-nowrap min-w-0"
                style={{ background: "var(--aurora-surface-mute)" }}
              >
                <button type="button" onClick={() => setActiveTab("diff")} className="px-2.5 py-1 rounded-md text-[12px] font-medium transition-colors cursor-pointer" style={tabButtonStyle("diff")}>
                  {gd.tabDiff}
                  {data.files.length > 0 && <span className="ml-1 text-[10.5px] tabular-nums opacity-80">{data.files.length}</span>}
                </button>
                <button type="button" data-testid="git-tab-files" onClick={() => setActiveTab("files")} className="px-2.5 py-1 rounded-md text-[12px] font-medium transition-colors cursor-pointer" style={tabButtonStyle("files")}>
                  {gd.tabFiles}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActiveTab("deliver");
                    if (data.isCheckpointScope || (targetRef && targetRef !== "WORKING_TREE")) {
                      setBaseRef("");
                      setTargetRef("");
                      void data.fetchDiff("", "");
                    }
                  }}
                  className="px-2.5 py-1 rounded-md text-[12px] font-medium transition-colors cursor-pointer"
                  style={tabButtonStyle("deliver")}
                >
                  {gd.tabDeliver}
                </button>
                <button type="button" data-testid="git-tab-prs" onClick={() => setActiveTab("pr")} className="px-2.5 py-1 rounded-md text-[12px] font-medium transition-colors cursor-pointer" style={tabButtonStyle("pr")}>
                  {gd.tabPrs}
                </button>
                <button type="button" data-testid="git-tab-terminal" onClick={() => setActiveTab("terminal")} className="px-2.5 py-1 rounded-md text-[12px] font-medium transition-colors cursor-pointer" style={tabButtonStyle("terminal")}>
                  {gd.tabTerminal}
                </button>
                <button type="button" data-testid="git-tab-preview" onClick={() => setActiveTab("preview")} className="px-2.5 py-1 rounded-md text-[12px] font-medium transition-colors cursor-pointer" style={tabButtonStyle("preview")}>
                  {gd.tabPreview}
                </button>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {deviceId && deviceId !== "auto" && deviceId !== "ask_only" && (
                <Btn
                  variant="glass"
                  size="sm"
                  icon="devices"
                  data-testid="git-open-remote-desktop-btn"
                  onClick={() => {
                    const href = buildRemoteDesktopHref(deviceId, {
                      name: deviceName || undefined,
                      from: getCurrentRelativeHref() || "/ask",
                    });
                    onClose();
                    if (typeof window.__memento_navigate === "function") {
                      window.__memento_navigate(href);
                    } else if (typeof window !== "undefined") {
                      window.location.assign(new URL(href, window.location.origin).toString());
                    }
                  }}
                  aria-label={isZh ? "打开远程桌面" : "Open Remote Desktop"}
                  title={isZh ? "打开远程桌面" : "Open Remote Desktop"}
                  style={{ width: 32, padding: 0 }}
                />
              )}
              <Btn variant="glass" size="sm" icon="refresh" onClick={() => void data.fetchDiff(baseRef, targetRef)} disabled={data.loading} aria-label={gd.refreshAria} style={{ width: 32, padding: 0 }} />
              <Btn variant="glass" size="sm" icon="close" onClick={onClose} aria-label={gd.closeAria} style={{ width: 32, padding: 0 }} />
            </div>
          </div>
        </div>

        <GitScopeAndWorktreeBars
          gd={gd}
          activeTab={activeTab}
          loading={data.loading}
          diffData={data.diffData}
          filesCount={data.files.length}
          selectedScopeValue={data.selectedScopeValue}
          isCheckpointScope={data.isCheckpointScope}
          onScopeChange={data.handleScopeChange}
          confirmRestore={data.confirmRestore}
          onToggleConfirmRestore={() => data.setConfirmRestore((v) => !v)}
          onCancelRestore={() => data.setConfirmRestore(false)}
          conversationId={conversationId}
          matchedRewindKeepTurns={data.matchedRewindKeepTurns}
          rewindTurnsToo={data.rewindTurnsToo}
          onRewindTurnsTooChange={data.setRewindTurnsToo}
          restoring={data.restoring}
          onRestoreCheckpoint={() => void data.handleRestoreCheckpoint()}
          worktreePath={worktreePath}
          worktreeBranch={worktreeBranch}
          wtStatus={wt.wtStatus}
          wtStrategy={wt.wtStrategy}
          wtBusy={wt.wtBusy}
          onWtStrategyChange={wt.setWtStrategy}
          onMergeWorktree={() => void wt.handleMergeWorktree()}
          onCleanupWorktree={() => void wt.handleCleanupWorktree()}
        />

        {activeTab === "files" ? (
          <WorkspaceFilesPanel deviceId={deviceId} cwd={effectiveCwd} isZh={isZh} onSendToAgent={handleSendPromptAndClose} />
        ) : activeTab === "preview" ? (
          <div className="flex-1 min-h-0 flex flex-col overflow-y-auto">
            <PreviewPanel deviceId={deviceId} isZh={isZh} onSendToAgent={handleSendPromptAndClose} />
          </div>
        ) : activeTab === "terminal" ? (
          <div className="flex-1 min-h-0 flex flex-col">
            <TerminalPanel deviceId={deviceId} cwd={effectiveCwd} isZh={isZh} />
          </div>
        ) : activeTab === "pr" ? (
          <div className="flex-1 overflow-y-auto min-h-0">
            <PullRequestsPanel deviceId={deviceId} cwd={effectiveCwd} isZh={isZh} onSendToAgent={handleSendPromptAndClose} />
          </div>
        ) : data.loading && !data.diffData ? (
          <div className="flex-1 flex flex-col md:flex-row overflow-hidden">
            <div className="hidden md:flex flex-col w-64 shrink-0 border-r border-[var(--aurora-border)] p-3 gap-2.5 bg-[var(--aurora-surface-mute)]/50">
              <Skeleton width="55%" height={14} />
              {Array.from({ length: 7 }).map((_, i) => (
                <Skeleton key={i} width={`${72 + (i % 3) * 9}%`} height={34} radius={8} />
              ))}
            </div>
            <div className="flex-1 p-4 sm:p-5 flex flex-col gap-3">
              <div className="flex items-center justify-between gap-3">
                <Skeleton width="42%" height={18} />
                <Skeleton width={120} height={26} />
              </div>
              <Skeleton width="100%" height={28} />
              {Array.from({ length: 10 }).map((_, i) => (
                <Skeleton key={i} width={`${55 + ((i * 17) % 42)}%`} height={16} radius={5} />
              ))}
            </div>
          </div>
        ) : data.error ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center">
            <Icon name="alert" size={22} style={{ color: "var(--aurora-danger)" }} />
            <div className="text-[13px] text-[var(--aurora-fg1)] max-w-md">{data.error}</div>
            <Btn variant="glass" size="sm" icon="refresh" onClick={() => void data.fetchDiff(baseRef, targetRef)}>
              {gd.retry}
            </Btn>
          </div>
        ) : activeTab === "diff" ? (
          <GitDiffViewTab
            gd={gd}
            files={data.files}
            activeFile={data.activeFile}
            selectedScopeValue={data.selectedScopeValue}
            latestCommit={data.recentCommits[0]}
            commentCountByFile={data.commentCountByFile}
            commentsByAnchor={data.commentsByAnchor}
            diffSearch={data.diffSearch}
            diffLayout={data.diffLayout}
            activeFileSplitHunks={data.activeFileSplitHunks}
            draftAnchor={data.draftAnchor}
            draftText={data.draftText}
            onSelectPath={data.setSelectedPath}
            onScopeChange={data.handleScopeChange}
            onDiffSearchChange={data.setDiffSearch}
            onToggleDiffLayout={data.toggleDiffLayout}
            onLineClick={data.handleLineClick}
            onDeleteComment={(id) => data.setComments((prev) => prev.filter((c) => c.id !== id))}
            onDraftTextChange={data.setDraftText}
            onCancelDraft={() => {
              data.setDraftAnchor(null);
              data.setDraftText("");
            }}
            onSaveComment={data.handleSaveComment}
          />
        ) : (
          <GitDeliverTab
            gd={gd}
            branch={data.diffData?.branch}
            files={data.files}
            selectedDeliverFiles={selectedDeliverFiles}
            commitMessage={commitMessage}
            doPush={data.doPush}
            doCreatePr={data.doCreatePr}
            prTitle={prTitle}
            prBase={data.prBase}
            prBody={prBody}
            delivering={data.delivering}
            deliverResult={data.deliverResult}
            copiedSha={data.copiedSha}
            aiSuggestSlot={aiSuggestButton}
            onSelectAllFiles={() => setSelectedDeliverFiles(new Set(data.files.map((f) => f.path)))}
            onSelectNoFiles={() => setSelectedDeliverFiles(new Set())}
            onToggleFile={(path, checked) => {
              setSelectedDeliverFiles((prev) => {
                const next = new Set(prev);
                if (checked) next.add(path);
                else next.delete(path);
                return next;
              });
            }}
            onCommitMessageChange={setCommitMessage}
            onApplyPrefix={(p) =>
              setCommitMessage((prev) => (prev.startsWith(p) ? prev : `${p} ${prev.replace(/^[a-z]+:\s*/i, "")}`))
            }
            onDoPushChange={data.setDoPush}
            onDoCreatePrChange={(checked) => {
              data.setDoCreatePr(checked);
              if (checked) data.setDoPush(true);
            }}
            onPrTitleChange={setPrTitle}
            onPrBaseChange={data.setPrBase}
            onPrBodyChange={setPrBody}
            onDeliver={() => void data.handleDeliver()}
            onCopySha={data.handleCopySha}
          />
        )}

        {activeTab === "diff" && data.comments.length > 0 && (
          <div
            className="px-3 sm:px-5 pt-2.5 border-t border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] flex flex-wrap items-center justify-between gap-2 shrink-0"
            style={{
              paddingBottom: "calc(max(0.625rem, env(safe-area-inset-bottom, 0px)) + var(--memento-tabbar-inset, 0px))",
            }}
          >
            <div className="flex items-center gap-2 text-[12.5px] text-[var(--aurora-fg1)]">
              <span
                className="w-5 h-5 rounded-full inline-flex items-center justify-center text-[11px] font-bold bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)]"
              >
                {data.comments.length}
              </span>
              <span className="font-medium">{fmt(gd.commentsReady, { count: data.comments.length })}</span>
            </div>
            <div className="flex items-center gap-2">
              <Btn variant="glass" size="sm" onClick={() => data.setComments([])}>
                {gd.clear}
              </Btn>
              <Btn variant="primary" size="sm" icon="arrow_right" onClick={data.handleSendAllComments}>
                {fmt(gd.sendCommentsToAgent, { count: data.comments.length })}
              </Btn>
            </div>
          </div>
        )}
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(drawerNode, document.body) : drawerNode;
}
