"use client";

import React from "react";
import { Icon } from "@/components/aurora/Icon";
import { Btn } from "@/components/aurora/primitives";
import { CustomSelect } from "@/components/ui/CustomSelect";
import type { GitDiffResponse } from "@/lib/api-client";
import { fmt } from "@/lib/i18n";
import type { GitDiffStrings, GitDiffTab, WorktreeStatusSnapshot } from "./types";

export interface GitScopeAndWorktreeBarsProps {
  gd: GitDiffStrings;
  activeTab: GitDiffTab;
  loading: boolean;
  diffData: GitDiffResponse | null;
  filesCount: number;
  selectedScopeValue: string;
  isCheckpointScope: boolean;
  onScopeChange: (val: string) => void;
  confirmRestore: boolean;
  onToggleConfirmRestore: () => void;
  onCancelRestore: () => void;
  conversationId?: string | null;
  matchedRewindKeepTurns: number | null;
  rewindTurnsToo: boolean;
  onRewindTurnsTooChange: (next: boolean) => void;
  restoring: boolean;
  onRestoreCheckpoint: () => void;
  worktreePath?: string | null;
  worktreeBranch?: string | null;
  wtStatus: WorktreeStatusSnapshot | null;
  wtStrategy: "merge" | "squash" | "rebase";
  wtBusy: "" | "merge" | "cleanup";
  onWtStrategyChange: (next: "merge" | "squash" | "rebase") => void;
  onMergeWorktree: () => void;
  onCleanupWorktree: () => void;
}

export function GitScopeAndWorktreeBars({
  gd,
  activeTab,
  loading,
  diffData,
  filesCount,
  selectedScopeValue,
  isCheckpointScope,
  onScopeChange,
  confirmRestore,
  onToggleConfirmRestore,
  onCancelRestore,
  conversationId,
  matchedRewindKeepTurns,
  rewindTurnsToo,
  onRewindTurnsTooChange,
  restoring,
  onRestoreCheckpoint,
  worktreePath,
  worktreeBranch,
  wtStatus,
  wtStrategy,
  wtBusy,
  onWtStrategyChange,
  onMergeWorktree,
  onCleanupWorktree,
}: GitScopeAndWorktreeBarsProps) {
  const checkpoints = diffData?.checkpoints || [];
  const recentCommits = diffData?.recent_commits || [];

  return (
    <>
      {(activeTab === "diff" || activeTab === "deliver") && (
        <div
          className="px-3 sm:px-5 py-2 border-b border-[var(--aurora-border)] flex flex-wrap items-center justify-between gap-2 shrink-0 text-[12px]"
          style={{ background: "var(--aurora-surface-mute)" }}
        >
          <div className="flex items-center gap-2 min-w-0 flex-1 flex-wrap">
            <Icon name="clock" size={13} style={{ color: "var(--aurora-fg3)", flexShrink: 0 }} />
            <CustomSelect
              value={selectedScopeValue}
              onChange={onScopeChange}
              disabled={loading || activeTab === "deliver"}
              options={[
                { value: "", label: gd.workingTreeScope },
                ...checkpoints.map((cp, idx) => ({
                  value: `cp:${cp.id}`,
                  label: fmt(gd.checkpointItem, {
                    index: idx + 1,
                    id: cp.id.slice(0, 14),
                    time: cp.created_at ? ` (${cp.created_at.slice(5, 16).replace("T", " ")})` : "",
                  }),
                  group: gd.checkpointGroup,
                })),
                ...recentCommits.map((cm) => ({
                  value: `commit:${cm.sha}`,
                  label: `${cm.short_sha} · ${cm.subject.length > 44 ? `${cm.subject.slice(0, 44)}…` : cm.subject}`,
                  group: gd.recentCommitsGroup,
                })),
              ]}
              variant="field"
              size="xs"
              searchable={checkpoints.length + recentCommits.length > 8}
              maxWidthClass="w-full sm:w-auto sm:max-w-[360px]"
              className="font-medium"
              style={{ background: "var(--aurora-surface-solid)" }}
              ariaLabel={gd.selectScope}
              menuTitle={gd.selectScope}
            />

            {isCheckpointScope && activeTab === "diff" && (
              <button
                type="button"
                onClick={onToggleConfirmRestore}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11.5px] font-semibold shrink-0 cursor-pointer"
                style={{
                  background: "var(--aurora-warn-soft)",
                  border: "1px solid color-mix(in srgb, var(--aurora-warn) 35%, transparent)",
                  color: "var(--aurora-warn)",
                }}
              >
                <Icon name="refresh" size={11.5} />
                <span>{gd.revertTurn}</span>
              </button>
            )}

            {diffData?.legacy_fallback && (
              <span
                className="text-[11px] px-2 py-0.5 rounded-full shrink-0"
                style={{
                  background: "var(--aurora-chip)",
                  border: "1px solid var(--aurora-border)",
                  color: "var(--aurora-fg3)",
                }}
              >
                {fmt(gd.compatMode, { version: diffData.client_version || gd.olderVersion })}
              </span>
            )}
          </div>

          {diffData?.ok && (
            <div className="flex items-center gap-2.5 text-[11.5px] font-mono shrink-0">
              <span className="text-[var(--aurora-fg3)]">
                {fmt(gd.filesCount, { count: diffData.total_files ?? filesCount })}
              </span>
              <span style={{ color: "var(--aurora-success)", fontWeight: 600 }}>+{diffData.total_additions ?? 0}</span>
              <span style={{ color: "var(--aurora-danger)", fontWeight: 600 }}>-{diffData.total_deletions ?? 0}</span>
            </div>
          )}
        </div>
      )}

      {worktreePath && wtStatus?.exists && (
        <div
          data-testid="worktree-manage-bar"
          className="px-3 sm:px-5 py-2 border-b border-[var(--aurora-border)] flex flex-wrap items-center justify-between gap-2 shrink-0 text-[12px]"
          style={{ background: "color-mix(in srgb, var(--aurora-accent) 7%, var(--aurora-surface-solid))" }}
        >
          <div className="flex items-center gap-2 min-w-0 flex-wrap">
            <span className="px-2 py-0.5 rounded-full text-[11px] font-mono font-semibold text-[var(--aurora-accent)] bg-[var(--aurora-accent-soft)]">
              Worktree · {wtStatus.branch || worktreeBranch}
            </span>
            {typeof wtStatus.ahead === "number" && (
              <span className="text-[11.5px] text-[var(--aurora-fg2)]">
                {fmt(gd.wtAhead, { branch: wtStatus.target_branch || gd.wtDefaultBranch, ahead: wtStatus.ahead })}
              </span>
            )}
            {(wtStatus.dirty_count ?? 0) > 0 && (
              <span className="text-[11px] text-[var(--aurora-warn)] font-medium">
                {fmt(gd.wtUncommitted, { count: wtStatus.dirty_count ?? 0 })}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
            <CustomSelect
              value={wtStrategy}
              onChange={(v) => onWtStrategyChange(v as "merge" | "squash" | "rebase")}
              disabled={wtBusy !== ""}
              options={[
                { value: "merge", label: gd.wtMerge },
                { value: "squash", label: gd.wtSquash },
                { value: "rebase", label: gd.wtRebase },
              ]}
              variant="field"
              size="xs"
              maxWidthClass="w-auto min-w-[96px]"
              style={{ background: "var(--aurora-surface-solid)" }}
              ariaLabel={gd.wtSelectStrategy}
              menuTitle={gd.wtSelectStrategy}
            />
            <button
              type="button"
              disabled={wtBusy !== ""}
              onClick={onMergeWorktree}
              className="px-2.5 py-1 rounded-lg text-[11.5px] font-semibold bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] hover:bg-[var(--aurora-send-bg-hover)] disabled:opacity-50 disabled:hover:bg-[var(--aurora-send-bg)] transition-colors cursor-pointer"
            >
              {wtBusy === "merge" ? gd.wtMerging : gd.wtMergeToMain}
            </button>
            <button
              type="button"
              disabled={wtBusy !== ""}
              onClick={onCleanupWorktree}
              className="px-2.5 py-1 rounded-lg text-[11.5px] font-medium disabled:opacity-50 cursor-pointer"
              style={{
                color: "var(--aurora-danger)",
                background: "var(--aurora-danger-soft)",
                border: "1px solid color-mix(in srgb, var(--aurora-danger) 35%, transparent)",
              }}
            >
              {wtBusy === "cleanup" ? gd.wtCleaning : gd.wtCleanup}
            </button>
          </div>
        </div>
      )}

      {confirmRestore && isCheckpointScope && (
        <div
          className="px-3 sm:px-5 py-2.5 border-b flex flex-wrap items-center justify-between gap-2 shrink-0 text-[12px]"
          style={{
            background: "var(--aurora-warn-soft)",
            borderColor: "color-mix(in srgb, var(--aurora-warn) 32%, transparent)",
          }}
        >
          <div className="flex flex-col gap-1 text-[var(--aurora-fg1)] min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <Icon name="alert" size={14} style={{ color: "var(--aurora-warn)", flexShrink: 0 }} />
              <span className="leading-snug">{gd.confirmRestoreDesc}</span>
            </div>
            {conversationId && matchedRewindKeepTurns !== null && (
              <label className="inline-flex items-center gap-1.5 text-[11.5px] text-[var(--aurora-fg2)] pl-5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={rewindTurnsToo}
                  onChange={(e) => onRewindTurnsTooChange(e.target.checked)}
                  data-testid="checkpoint-rewind-turns-toggle"
                />
                <span>{fmt(gd.rewindTurnsLabel, { count: matchedRewindKeepTurns })}</span>
              </label>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Btn variant="glass" size="sm" onClick={onCancelRestore} disabled={restoring}>
              {gd.cancel}
            </Btn>
            <button
              type="button"
              onClick={onRestoreCheckpoint}
              disabled={restoring}
              className="px-3 py-1.5 rounded-lg text-[12px] font-semibold bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] hover:bg-[var(--aurora-send-bg-hover)] transition-colors cursor-pointer disabled:opacity-60 disabled:hover:bg-[var(--aurora-send-bg)] border-0"
            >
              {restoring ? gd.restoring : gd.confirmRevert}
            </button>
          </div>
        </div>
      )}
    </>
  );
}
