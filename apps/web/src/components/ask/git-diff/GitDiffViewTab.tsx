"use client";

import React, { useMemo, useState } from "react";
import { Icon } from "@/components/aurora/Icon";
import { Btn } from "@/components/aurora/primitives";
import type { GitDiffFile, GitDiffLine } from "@/lib/api-client";
import type { InlineDiffComment } from "@/lib/ask/git-review";
import { fmt } from "@/lib/i18n";
import { STATUS_BADGE, type DraftCommentAnchor, type GitDiffStrings, type SplitRow } from "./types";
import { inferDiffLanguage, renderHighlightedDiffLine } from "./diff-highlight";

/** Default rendered diff-line budget before switching to hunk-level progressive expansion. */
export const DIFF_PROGRESSIVE_LINE_LIMIT = 400;

export interface GitDiffViewTabProps {
  gd: GitDiffStrings;
  files: GitDiffFile[];
  activeFile: GitDiffFile | undefined;
  selectedScopeValue: string;
  latestCommit: { sha: string; short_sha: string; subject: string } | undefined;
  commentCountByFile: Map<string, number>;
  commentsByAnchor: Map<string, InlineDiffComment[]>;
  diffSearch: string;
  diffLayout: "unified" | "split";
  activeFileSplitHunks: SplitRow[][] | null;
  draftAnchor: DraftCommentAnchor | null;
  draftText: string;
  onSelectPath: (path: string) => void;
  onScopeChange: (val: string) => void;
  onDiffSearchChange: (q: string) => void;
  onToggleDiffLayout: (next: "unified" | "split") => void;
  onLineClick: (filePath: string, line: GitDiffLine) => void;
  onDeleteComment: (id: string) => void;
  onDraftTextChange: (text: string) => void;
  onCancelDraft: () => void;
  onSaveComment: () => void;
}

export function GitDiffViewTab({
  gd,
  files,
  activeFile,
  selectedScopeValue,
  latestCommit,
  commentCountByFile,
  commentsByAnchor,
  diffSearch,
  diffLayout,
  activeFileSplitHunks,
  draftAnchor,
  draftText,
  onSelectPath,
  onScopeChange,
  onDiffSearchChange,
  onToggleDiffLayout,
  onLineClick,
  onDeleteComment,
  onDraftTextChange,
  onCancelDraft,
  onSaveComment,
}: GitDiffViewTabProps) {
  const [expandedFiles, setExpandedFiles] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedHunks, setExpandedHunks] = useState<ReadonlySet<string>>(() => new Set());

  const isZh = /[\u4e00-\u9fff]/.test(gd.layoutUnified);
  const trimmedQuery = diffSearch.trim().toLowerCase();
  const activeLang = useMemo(() => inferDiffLanguage(activeFile?.path), [activeFile?.path]);

  const hunkRowCounts = useMemo(() => {
    if (!activeFile) return [] as number[];
    return activeFile.hunks.map((hunk, hIdx) =>
      diffLayout === "split" ? (activeFileSplitHunks?.[hIdx]?.length ?? 0) : hunk.lines.length,
    );
  }, [activeFile, diffLayout, activeFileSplitHunks]);

  const totalRenderedLines = useMemo(
    () => hunkRowCounts.reduce((acc, count) => acc + count, 0),
    [hunkRowCounts],
  );

  const isProgressiveActive = Boolean(
    activeFile &&
      !trimmedQuery &&
      totalRenderedLines > DIFF_PROGRESSIVE_LINE_LIMIT &&
      !expandedFiles.has(activeFile.path),
  );

  const hunkExpansion = useMemo(() => {
    if (!activeFile) return { limits: [] as number[], hiddenTotal: 0 };
    if (!isProgressiveActive) {
      return { limits: hunkRowCounts, hiddenTotal: 0 };
    }
    let remainingBudget = DIFF_PROGRESSIVE_LINE_LIMIT;
    let hiddenTotal = 0;
    const limits = hunkRowCounts.map((count, hIdx) => {
      const hunkKey = `${activeFile.path}#${hIdx}`;
      const hasDraftInHunk = Boolean(
        draftAnchor &&
          draftAnchor.path === activeFile.path &&
          activeFile.hunks[hIdx]?.lines.some((l) => (l.new_line ?? l.old_line) === draftAnchor.line),
      );
      if (expandedHunks.has(hunkKey) || hasDraftInHunk) {
        remainingBudget = Math.max(0, remainingBudget - count);
        return count;
      }
      if (remainingBudget >= count) {
        remainingBudget -= count;
        return count;
      }
      const shown = remainingBudget;
      remainingBudget = 0;
      hiddenTotal += count - shown;
      return shown;
    });
    return { limits, hiddenTotal };
  }, [activeFile, isProgressiveActive, hunkRowCounts, expandedHunks, draftAnchor]);

  const expandHunk = (hunkKey: string) => {
    setExpandedHunks((prev) => {
      const next = new Set(prev);
      next.add(hunkKey);
      return next;
    });
  };

  const expandWholeFile = (filePath: string) => {
    setExpandedFiles((prev) => {
      const next = new Set(prev);
      next.add(filePath);
      return next;
    });
  };

  if (files.length === 0) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-3 p-8 text-center">
        <Icon name="check" size={22} style={{ color: "var(--aurora-success)" }} />
        <div className="text-[14px] font-semibold text-[var(--aurora-fg1)]">
          {selectedScopeValue ? gd.noChangesInScope : gd.workingTreeClean}
        </div>
        <div className="text-[12px] text-[var(--aurora-fg3)] max-w-md leading-relaxed">{gd.cleanHint}</div>
        {!selectedScopeValue && latestCommit && (
          <Btn variant="primary" size="sm" icon="code" onClick={() => onScopeChange(`commit:${latestCommit.sha}`)}>
            {fmt(gd.reviewLatestCommit, {
              sha: latestCommit.short_sha,
              subject: latestCommit.subject.length > 32 ? `${latestCommit.subject.slice(0, 32)}…` : latestCommit.subject,
            })}
          </Btn>
        )}
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col md:flex-row overflow-hidden">
      {/* Mobile horizontal file strip */}
      <div className="md:hidden px-3 py-2 border-b border-[var(--aurora-border)] flex items-center gap-1.5 overflow-x-auto shrink-0">
        {files.map((f) => {
          const active = f.path === activeFile?.path;
          const cCount = commentCountByFile.get(f.path) || 0;
          const shortName = f.path.split("/").pop() || f.path;
          return (
            <button
              key={f.path}
              type="button"
              onClick={() => onSelectPath(f.path)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11.5px] font-mono shrink-0 cursor-pointer"
              style={{
                background: active ? "var(--aurora-accent-soft)" : "var(--aurora-chip)",
                border: `1px solid ${active ? "var(--aurora-accent)" : "var(--aurora-border)"}`,
                color: active ? "var(--aurora-accent)" : "var(--aurora-fg2)",
              }}
            >
              <span className="max-w-[160px] truncate">{shortName}</span>
              {cCount > 0 && (
                <span
                  className="px-1 rounded-full text-[10px] font-bold"
                  style={{ background: "var(--aurora-accent)", color: "#fff" }}
                >
                  {cCount}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Desktop file list sidebar */}
      <aside className="hidden md:flex flex-col w-64 shrink-0 border-r border-[var(--aurora-border)] overflow-y-auto bg-[var(--aurora-surface-mute)]/50">
        <div className="px-3 py-2 text-[11px] font-semibold text-[var(--aurora-fg3)] border-b border-[var(--aurora-border)]">
          {fmt(gd.changedFiles, { count: files.length })}
        </div>
        <div className="p-1.5 flex flex-col gap-0.5">
          {files.map((f) => {
            const active = f.path === activeFile?.path;
            const st = STATUS_BADGE[f.status] || STATUS_BADGE.M!;
            const cCount = commentCountByFile.get(f.path) || 0;
            const parts = f.path.split("/");
            const baseName = parts.pop() || f.path;
            const dirName = parts.join("/");
            return (
              <button
                key={f.path}
                type="button"
                onClick={() => onSelectPath(f.path)}
                className="w-full text-left px-2.5 py-2 rounded-lg transition-colors cursor-pointer flex flex-col gap-0.5"
                style={{
                  background: active ? "var(--aurora-accent-soft)" : "transparent",
                  border: active
                    ? "1px solid color-mix(in srgb, var(--aurora-accent) 32%, transparent)"
                    : "1px solid transparent",
                }}
              >
                <div className="flex items-center justify-between gap-1.5 min-w-0">
                  <span
                    className="text-[12px] font-mono font-medium truncate"
                    style={{ color: active ? "var(--aurora-accent)" : "var(--aurora-fg1)" }}
                  >
                    {baseName}
                  </span>
                  <span
                    className="text-[10px] font-semibold px-1.5 py-0.5 rounded shrink-0"
                    style={{ background: st.bg, color: st.color }}
                  >
                    {f.status}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-1 text-[10.5px] font-mono">
                  <span className="text-[var(--aurora-fg4)] truncate">{dirName || "."}</span>
                  <span className="flex items-center gap-1.5 shrink-0">
                    {cCount > 0 && (
                      <span
                        className="px-1 rounded text-[10px] font-bold"
                        style={{ background: "var(--aurora-accent)", color: "#fff" }}
                      >
                        {cCount}
                      </span>
                    )}
                    {f.additions > 0 && <span style={{ color: "var(--aurora-success)" }}>+{f.additions}</span>}
                    {f.deletions > 0 && <span style={{ color: "var(--aurora-danger)" }}>-{f.deletions}</span>}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </aside>

      {/* Main Diff Viewer */}
      <div className="flex-1 min-w-0 overflow-y-auto overflow-x-hidden flex flex-col">
        {activeFile && (
          <>
            <div className="px-3 sm:px-4 py-2 border-b border-[var(--aurora-border)] flex flex-wrap items-center justify-between gap-2 bg-[var(--aurora-surface-solid)] sticky top-0 z-10">
              <div className="flex items-center gap-2 min-w-0 flex-1">
                <Icon name="file_text" size={13} style={{ color: "var(--aurora-fg3)", flexShrink: 0 }} />
                <span className="text-[12px] font-mono font-semibold text-[var(--aurora-fg1)] truncate">
                  {activeFile.old_path ? `${activeFile.old_path} → ${activeFile.path}` : activeFile.path}
                </span>
              </div>
              <div className="flex items-center gap-2 shrink-0 flex-wrap">
                <input
                  type="text"
                  value={diffSearch}
                  onChange={(e) => onDiffSearchChange(e.target.value)}
                  data-testid="diff-search-input"
                  placeholder={gd.findInDiff}
                  className="w-32 sm:w-44 px-2 py-0.5 rounded-md text-[11.5px] bg-[var(--aurora-surface-mute)] border border-[var(--aurora-border)] text-[var(--aurora-fg1)] outline-none focus:border-[var(--aurora-accent)]"
                />
                <div className="inline-flex items-center rounded-md border border-[var(--aurora-border)] p-0.5 bg-[var(--aurora-surface-mute)]">
                  <button
                    type="button"
                    data-testid="diff-layout-unified"
                    onClick={() => onToggleDiffLayout("unified")}
                    className="px-1.5 py-0.5 rounded text-[11px] font-medium cursor-pointer"
                    style={{
                      background: diffLayout === "unified" ? "var(--aurora-surface-solid)" : "transparent",
                      color: diffLayout === "unified" ? "var(--aurora-fg1)" : "var(--aurora-fg3)",
                    }}
                  >
                    {gd.layoutUnified}
                  </button>
                  <button
                    type="button"
                    data-testid="diff-layout-split"
                    onClick={() => onToggleDiffLayout("split")}
                    className="px-1.5 py-0.5 rounded text-[11px] font-medium cursor-pointer"
                    style={{
                      background: diffLayout === "split" ? "var(--aurora-surface-solid)" : "transparent",
                      color: diffLayout === "split" ? "var(--aurora-fg1)" : "var(--aurora-fg3)",
                    }}
                  >
                    {gd.layoutSplit}
                  </button>
                </div>
              </div>
            </div>

            {activeFile.binary ? (
              <div className="p-6 text-[12.5px] text-[var(--aurora-fg3)] text-center">{gd.binaryFile}</div>
            ) : activeFile.hunks.length === 0 ? (
              <div className="p-6 text-[12.5px] text-[var(--aurora-fg3)] text-center">
                {activeFile.truncated ? gd.fileTruncated : gd.emptyOrModeOnly}
              </div>
            ) : (
              <div
                className="font-mono text-[12px] leading-[1.55]"
                style={{
                  paddingBottom: "calc(4.5rem + var(--memento-tabbar-inset, 0px) + env(safe-area-inset-bottom, 0px))",
                }}
              >
                {activeFile.hunks.map((hunk, hIdx) => {
                  const q = trimmedQuery;
                  const hunkKey = `${activeFile.path}#${hIdx}`;
                  const totalHunkRows = hunkRowCounts[hIdx] ?? 0;
                  const visibleRowLimit = hunkExpansion.limits[hIdx] ?? totalHunkRows;
                  const hiddenInHunk = Math.max(0, totalHunkRows - visibleRowLimit);
                  const visibleSplitRows =
                    diffLayout === "split"
                      ? (activeFileSplitHunks?.[hIdx] ?? []).slice(0, visibleRowLimit)
                      : null;
                  const visibleUnifiedLines =
                    diffLayout === "unified" ? hunk.lines.slice(0, visibleRowLimit) : null;
                  return (
                    <div key={`${activeFile.path}-${hIdx}`} className="border-b border-[var(--aurora-border)]">
                      <div
                        className="px-3 py-1 text-[11px] text-[var(--aurora-fg3)] border-b border-[var(--aurora-border)]/60 flex items-center justify-between gap-2 overflow-x-auto overscroll-x-contain whitespace-nowrap"
                        style={{ background: "var(--aurora-surface-mute)" }}
                      >
                        <span className="truncate">{hunk.header}</span>
                        {hiddenInHunk > 0 && visibleRowLimit === 0 && (
                          <button
                            type="button"
                            data-testid={`diff-expand-hunk-${hIdx}`}
                            onClick={() => expandHunk(hunkKey)}
                            className="px-2 py-0.5 rounded-md text-[11px] font-sans font-medium text-[var(--aurora-accent)] bg-[var(--aurora-accent-soft)] border border-[var(--aurora-accent)]/30 cursor-pointer shrink-0 hover:opacity-90"
                          >
                            {isZh ? `展开其余 ${hiddenInHunk} 行` : `Expand remaining ${hiddenInHunk} lines`}
                          </button>
                        )}
                      </div>
                      {visibleRowLimit > 0 && (
                        <div className="overflow-x-auto overscroll-x-contain">
                          <div className={diffLayout === "split" ? "min-w-full w-full md:w-max" : "min-w-full w-max"}>
                            {diffLayout === "split"
                              ? (visibleSplitRows ?? []).map((row, rIdx) => {
                                  const lMatch = Boolean(q && row.left?.content.toLowerCase().includes(q));
                                  const rMatch = Boolean(q && row.right?.content.toLowerCase().includes(q));
                                  if (q && !lMatch && !rMatch) return null;
                                  return (
                                    <div
                                      key={rIdx}
                                      className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-[var(--aurora-border)]/50 md:min-w-[680px]"
                                    >
                                      <div
                                        role={row.left ? "button" : undefined}
                                        tabIndex={row.left ? 0 : undefined}
                                        onClick={() => row.left && onLineClick(activeFile.path, row.left)}
                                        className={`flex items-stretch ${row.left ? "cursor-pointer hover:brightness-95 dark:hover:brightness-110" : ""}`}
                                        style={{
                                          background: lMatch
                                            ? "var(--aurora-warn-soft)"
                                            : row.left?.type === "del"
                                            ? "var(--aurora-danger-soft)"
                                            : "transparent",
                                        }}
                                      >
                                        <span className="w-9 px-1 text-right select-none text-[11px] text-[var(--aurora-fg4)] shrink-0 border-r border-[var(--aurora-border)]/40 tabular-nums">
                                          {row.left?.old_line ?? ""}
                                        </span>
                                        <span
                                          className="w-4 text-center select-none font-bold shrink-0"
                                          style={{ color: row.left?.type === "del" ? "var(--aurora-danger)" : "var(--aurora-fg4)" }}
                                        >
                                          {row.left?.type === "del" ? "-" : " "}
                                        </span>
                                        <span className="flex-1 pr-2 whitespace-pre text-[var(--aurora-fg1)]">
                                          {row.left ? renderHighlightedDiffLine(row.left.content, activeLang) : ""}
                                        </span>
                                      </div>
                                      <div
                                        role={row.right ? "button" : undefined}
                                        tabIndex={row.right ? 0 : undefined}
                                        onClick={() => row.right && onLineClick(activeFile.path, row.right)}
                                        className={`flex items-stretch ${row.right ? "cursor-pointer hover:brightness-95 dark:hover:brightness-110" : ""}`}
                                        style={{
                                          background: rMatch
                                            ? "var(--aurora-warn-soft)"
                                            : row.right?.type === "add"
                                            ? "var(--aurora-success-soft)"
                                            : "transparent",
                                        }}
                                      >
                                        <span className="w-9 px-1 text-right select-none text-[11px] text-[var(--aurora-fg4)] shrink-0 border-r border-[var(--aurora-border)]/40 tabular-nums">
                                          {row.right?.new_line ?? ""}
                                        </span>
                                        <span
                                          className="w-4 text-center select-none font-bold shrink-0"
                                          style={{ color: row.right?.type === "add" ? "var(--aurora-success)" : "var(--aurora-fg4)" }}
                                        >
                                          {row.right?.type === "add" ? "+" : " "}
                                        </span>
                                        <span className="flex-1 pr-2 whitespace-pre text-[var(--aurora-fg1)]">
                                          {row.right ? renderHighlightedDiffLine(row.right.content, activeLang) : ""}
                                        </span>
                                      </div>
                                    </div>
                                  );
                                })
                              : (visibleUnifiedLines ?? []).map((line, lIdx) => {
                                  const searchHit = Boolean(q && line.content.toLowerCase().includes(q));
                                  if (q && !searchHit) return null;
                                  const anchorLine = line.new_line ?? line.old_line;
                                  const side: "new" | "old" = line.new_line != null ? "new" : "old";
                                  const isDraftTarget =
                                    draftAnchor &&
                                    draftAnchor.path === activeFile.path &&
                                    draftAnchor.line === anchorLine &&
                                    draftAnchor.side === side;
                                  const lineComments =
                                    anchorLine != null
                                      ? commentsByAnchor.get(`${activeFile.path}\0${side}\0${anchorLine}`) ?? []
                                      : [];
                                  const rowBg = searchHit
                                    ? "var(--aurora-warn-soft)"
                                    : line.type === "add"
                                    ? "var(--aurora-success-soft)"
                                    : line.type === "del"
                                    ? "var(--aurora-danger-soft)"
                                    : "transparent";
                                  const signColor =
                                    line.type === "add"
                                      ? "var(--aurora-success)"
                                      : line.type === "del"
                                      ? "var(--aurora-danger)"
                                      : "var(--aurora-fg4)";
                                  return (
                                    <div key={lIdx}>
                                      <div
                                        role="button"
                                        tabIndex={0}
                                        onClick={() => onLineClick(activeFile.path, line)}
                                        onKeyDown={(e) => {
                                          if (e.key === "Enter" || e.key === " ") {
                                            e.preventDefault();
                                            onLineClick(activeFile.path, line);
                                          }
                                        }}
                                        className="flex items-stretch hover:brightness-95 dark:hover:brightness-110 cursor-pointer group"
                                        style={{ background: rowBg }}
                                      >
                                        <span className="w-8 sm:w-10 px-1 sm:px-1.5 text-right select-none text-[11px] text-[var(--aurora-fg4)] shrink-0 border-r border-[var(--aurora-border)]/40 tabular-nums">
                                          {line.old_line ?? ""}
                                        </span>
                                        <span className="w-8 sm:w-10 px-1 sm:px-1.5 text-right select-none text-[11px] text-[var(--aurora-fg4)] shrink-0 border-r border-[var(--aurora-border)]/40 tabular-nums">
                                          {line.new_line ?? ""}
                                        </span>
                                        <span
                                          className="w-5 text-center select-none font-bold shrink-0"
                                          style={{ color: signColor }}
                                        >
                                          {line.type === "add" ? "+" : line.type === "del" ? "-" : " "}
                                        </span>
                                        <span className="flex-1 pr-3 whitespace-pre text-[var(--aurora-fg1)]">
                                          {renderHighlightedDiffLine(line.content, activeLang)}
                                        </span>
                                        <span className="px-2 opacity-60 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 text-[10.5px] text-[var(--aurora-accent)] select-none shrink-0 flex items-center transition-opacity">
                                          <Icon name="plus" size={11} />
                                        </span>
                                      </div>

                                      {lineComments.map((c) => (
                                        <div
                                          key={c.id}
                                          className="mx-3 my-1.5 p-2.5 rounded-lg border flex items-start justify-between gap-2 font-sans text-[12px]"
                                          style={{
                                            background: "var(--aurora-accent-soft)",
                                            borderColor: "color-mix(in srgb, var(--aurora-accent) 35%, transparent)",
                                          }}
                                        >
                                          <div className="min-w-0 flex-1">
                                            <div className="text-[11px] font-mono text-[var(--aurora-accent)] font-semibold mb-0.5">
                                              {c.path}:{c.line}
                                            </div>
                                            <div className="text-[var(--aurora-fg1)] whitespace-pre-wrap break-words">
                                              {c.comment}
                                            </div>
                                          </div>
                                          <button
                                            type="button"
                                            onClick={() => onDeleteComment(c.id)}
                                            aria-label={gd.deleteComment}
                                            className="p-1 rounded hover:bg-black/10 text-[var(--aurora-fg3)] cursor-pointer shrink-0"
                                            style={{ border: "none", background: "transparent" }}
                                          >
                                            <Icon name="trash" size={12} />
                                          </button>
                                        </div>
                                      ))}

                                      {isDraftTarget && (
                                        <div
                                          className="mx-3 my-2 p-2.5 rounded-xl border border-[var(--aurora-accent)] bg-[var(--aurora-surface-solid)] font-sans shadow-sm"
                                          onClick={(e) => e.stopPropagation()}
                                        >
                                          <div className="text-[11px] font-mono text-[var(--aurora-accent)] font-semibold mb-1.5">
                                            {fmt(gd.commentOn, { path: draftAnchor.path, line: draftAnchor.line })}
                                          </div>
                                          <textarea
                                            value={draftText}
                                            onChange={(e) => onDraftTextChange(e.target.value)}
                                            onKeyDown={(e) => {
                                              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                                                e.preventDefault();
                                                onSaveComment();
                                              }
                                            }}
                                            rows={2}
                                            autoFocus
                                            placeholder={gd.commentPlaceholder}
                                            className="w-full rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-surface-mute)] px-2.5 py-1.5 text-[12.5px] text-[var(--aurora-fg1)] outline-none focus:border-[var(--aurora-accent)] resize-y"
                                          />
                                          <div className="mt-2 flex items-center justify-end gap-1.5">
                                            <Btn variant="glass" size="sm" onClick={onCancelDraft}>
                                              {gd.cancel}
                                            </Btn>
                                            <Btn
                                              variant="primary"
                                              size="sm"
                                              onClick={onSaveComment}
                                              disabled={!draftText.trim()}
                                            >
                                              {gd.addComment}
                                            </Btn>
                                          </div>
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}
                          </div>
                        </div>
                      )}
                      {hiddenInHunk > 0 && visibleRowLimit > 0 && (
                        <div className="px-3 py-2 border-t border-[var(--aurora-border)]/60 bg-[var(--aurora-surface-mute)]/70 flex flex-wrap items-center justify-between gap-2 font-sans">
                          <span className="text-[11.5px] text-[var(--aurora-fg3)]">
                            {isZh
                              ? `大文件已渐进渲染，当前块还有 ${hiddenInHunk} 行未展开`
                              : `Large diff truncated: ${hiddenInHunk} more lines in this hunk`}
                          </span>
                          <button
                            type="button"
                            data-testid={`diff-expand-hunk-${hIdx}`}
                            onClick={() => expandHunk(hunkKey)}
                            className="px-2.5 py-1 rounded-lg text-[11.5px] font-medium text-[var(--aurora-accent)] bg-[var(--aurora-accent-soft)] border border-[var(--aurora-accent)]/35 cursor-pointer hover:opacity-90"
                          >
                            {isZh ? `展开其余 ${hiddenInHunk} 行` : `Expand remaining ${hiddenInHunk} lines`}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
                {hunkExpansion.hiddenTotal > 0 && (
                  <div className="px-3 py-3 flex flex-wrap items-center justify-center gap-2 bg-[var(--aurora-surface-mute)]/50 border-b border-[var(--aurora-border)] font-sans">
                    <button
                      type="button"
                      data-testid="diff-expand-all-remaining"
                      onClick={() => expandWholeFile(activeFile.path)}
                      className="px-3.5 py-1.5 rounded-lg text-[12px] font-semibold text-[var(--aurora-accent)] bg-[var(--aurora-accent-soft)] border border-[var(--aurora-accent)]/40 cursor-pointer hover:opacity-90"
                    >
                      {isZh
                        ? `展开其余 ${hunkExpansion.hiddenTotal} 行`
                        : `Expand remaining ${hunkExpansion.hiddenTotal} lines`}
                    </button>
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
