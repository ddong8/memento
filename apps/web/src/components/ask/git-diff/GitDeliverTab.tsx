"use client";

import React from "react";
import { Icon } from "@/components/aurora/Icon";
import { Btn } from "@/components/aurora/primitives";
import type { GitDeliverResponse, GitDiffFile } from "@/lib/api-client";
import { fmt } from "@/lib/i18n";
import { COMMIT_PREFIXES, STATUS_BADGE, type GitDiffStrings } from "./types";

export interface GitDeliverTabProps {
  gd: GitDiffStrings;
  branch?: string;
  files: GitDiffFile[];
  selectedDeliverFiles: Set<string>;
  commitMessage: string;
  doPush: boolean;
  doCreatePr: boolean;
  prTitle: string;
  prBase: string;
  prBody: string;
  delivering: boolean;
  deliverResult: GitDeliverResponse | null;
  copiedSha: boolean;
  aiSuggestSlot: React.ReactNode;
  onSelectAllFiles: () => void;
  onSelectNoFiles: () => void;
  onToggleFile: (path: string, checked: boolean) => void;
  onCommitMessageChange: (val: string) => void;
  onApplyPrefix: (prefix: string) => void;
  onDoPushChange: (next: boolean) => void;
  onDoCreatePrChange: (next: boolean) => void;
  onPrTitleChange: (val: string) => void;
  onPrBaseChange: (val: string) => void;
  onPrBodyChange: (val: string) => void;
  onDeliver: () => void;
  onCopySha: (sha: string) => void;
}

export function GitDeliverTab({
  gd,
  branch,
  files,
  selectedDeliverFiles,
  commitMessage,
  doPush,
  doCreatePr,
  prTitle,
  prBase,
  prBody,
  delivering,
  deliverResult,
  copiedSha,
  aiSuggestSlot,
  onSelectAllFiles,
  onSelectNoFiles,
  onToggleFile,
  onCommitMessageChange,
  onApplyPrefix,
  onDoPushChange,
  onDoCreatePrChange,
  onPrTitleChange,
  onPrBaseChange,
  onPrBodyChange,
  onDeliver,
  onCopySha,
}: GitDeliverTabProps) {
  return (
    <div
      className="flex-1 overflow-y-auto overflow-x-hidden p-4 sm:p-6"
      style={{
        paddingBottom: "calc(2rem + var(--memento-tabbar-inset, 0px) + env(safe-area-inset-bottom, 0px))",
      }}
    >
      <div className="max-w-2xl mx-auto flex flex-col gap-4">
        <div className="rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-mute)]/50 overflow-hidden">
          <div className="px-3.5 py-2.5 border-b border-[var(--aurora-border)] flex items-center justify-between gap-2">
            <span className="text-[12.5px] font-semibold text-[var(--aurora-fg1)]">
              {fmt(gd.filesToStage, { selected: selectedDeliverFiles.size, total: files.length })}
            </span>
            {files.length > 0 && (
              <div className="flex items-center gap-2 text-[11.5px]">
                <button
                  type="button"
                  onClick={onSelectAllFiles}
                  className="text-[var(--aurora-accent)] cursor-pointer"
                  style={{ border: "none", background: "transparent" }}
                >
                  {gd.selectAll}
                </button>
                <button
                  type="button"
                  onClick={onSelectNoFiles}
                  className="text-[var(--aurora-fg3)] cursor-pointer"
                  style={{ border: "none", background: "transparent" }}
                >
                  {gd.selectNone}
                </button>
              </div>
            )}
          </div>
          {files.length === 0 ? (
            <div className="px-3.5 py-4 text-[12px] text-[var(--aurora-fg3)]">{gd.noUncommittedFiles}</div>
          ) : (
            <div className="max-h-48 overflow-y-auto divide-y divide-[var(--aurora-border)]/50">
              {files.map((f) => {
                const checked = selectedDeliverFiles.has(f.path);
                const st = STATUS_BADGE[f.status] || STATUS_BADGE.M!;
                return (
                  <label
                    key={f.path}
                    className="px-3.5 py-2 flex items-center gap-2.5 cursor-pointer hover:bg-[var(--aurora-chip)]/50"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) => onToggleFile(f.path, e.target.checked)}
                    />
                    <span
                      className="text-[10px] font-semibold px-1.5 py-0.5 rounded shrink-0"
                      style={{ background: st.bg, color: st.color }}
                    >
                      {f.status}
                    </span>
                    <span className="text-[12px] font-mono text-[var(--aurora-fg1)] truncate flex-1">{f.path}</span>
                    <span className="text-[11px] font-mono shrink-0 flex items-center gap-1">
                      <span style={{ color: "var(--aurora-success)" }}>+{f.additions}</span>
                      <span style={{ color: "var(--aurora-danger)" }}>-{f.deletions}</span>
                    </span>
                  </label>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <label className="text-[12.5px] font-semibold text-[var(--aurora-fg1)]">{gd.commitMessage}</label>
            <div className="flex items-center gap-1 flex-wrap">
              {aiSuggestSlot}
              {COMMIT_PREFIXES.map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => onApplyPrefix(p)}
                  className="px-2 py-0.5 rounded-md text-[11px] font-mono text-[var(--aurora-fg2)] border border-[var(--aurora-border)] bg-[var(--aurora-chip)] hover:border-[var(--aurora-accent)] cursor-pointer"
                >
                  {p}
                </button>
              ))}
            </div>
          </div>
          <textarea
            value={commitMessage}
            onChange={(e) => onCommitMessageChange(e.target.value)}
            rows={3}
            placeholder={gd.commitPlaceholder}
            className="w-full rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-mute)] px-3 py-2 text-[13px] text-[var(--aurora-fg1)] outline-none focus:border-[var(--aurora-accent)]"
          />
        </div>

        <div className="rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-mute)]/50 p-3.5 flex flex-col gap-3">
          <label className="flex items-center justify-between gap-3 cursor-pointer">
            <div>
              <div className="text-[12.5px] font-semibold text-[var(--aurora-fg1)]">{gd.pushAfterCommit}</div>
              <div className="text-[11.5px] text-[var(--aurora-fg3)]">
                {fmt(gd.pushAfterCommitSub, { branch: branch || gd.currentBranch })}
              </div>
            </div>
            <input
              type="checkbox"
              checked={doPush || doCreatePr}
              disabled={doCreatePr}
              onChange={(e) => onDoPushChange(e.target.checked)}
              className="w-4 h-4 accent-[var(--aurora-accent)]"
            />
          </label>

          <div className="border-t border-[var(--aurora-border)]/70" />

          <label className="flex items-center justify-between gap-3 cursor-pointer">
            <div>
              <div className="text-[12.5px] font-semibold text-[var(--aurora-fg1)]">{gd.createPr}</div>
              <div className="text-[11.5px] text-[var(--aurora-fg3)]">{gd.createPrSub}</div>
            </div>
            <input
              type="checkbox"
              checked={doCreatePr}
              onChange={(e) => onDoCreatePrChange(e.target.checked)}
              className="w-4 h-4 accent-[var(--aurora-accent)]"
            />
          </label>

          {doCreatePr && (
            <div className="pt-2 border-t border-[var(--aurora-border)]/70 flex flex-col gap-2.5">
              <input
                type="text"
                value={prTitle}
                onChange={(e) => onPrTitleChange(e.target.value)}
                placeholder={gd.prTitlePlaceholder}
                className="w-full rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] px-3 py-1.5 text-[12.5px] text-[var(--aurora-fg1)] outline-none focus:border-[var(--aurora-accent)]"
              />
              <input
                type="text"
                value={prBase}
                onChange={(e) => onPrBaseChange(e.target.value)}
                placeholder={gd.prBasePlaceholder}
                className="w-full rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] px-3 py-1.5 text-[12.5px] text-[var(--aurora-fg1)] outline-none focus:border-[var(--aurora-accent)]"
              />
              <textarea
                value={prBody}
                onChange={(e) => onPrBodyChange(e.target.value)}
                rows={3}
                placeholder={gd.prBodyPlaceholder}
                className="w-full rounded-lg border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] px-3 py-1.5 text-[12.5px] text-[var(--aurora-fg1)] outline-none focus:border-[var(--aurora-accent)]"
              />
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2">
          <Btn
            variant="primary"
            size="md"
            icon="rocket"
            disabled={!commitMessage.trim() || delivering}
            onClick={onDeliver}
          >
            {delivering
              ? gd.delivering
              : doCreatePr
              ? gd.commitPushPr
              : doPush
              ? gd.commitAndPush
              : gd.commitChanges}
          </Btn>
        </div>

        {deliverResult && (
          <div
            className="rounded-xl p-3.5 border flex flex-col gap-2 text-[12.5px]"
            style={{
              background: deliverResult.ok ? "var(--aurora-success-soft)" : "var(--aurora-danger-soft)",
              borderColor: deliverResult.ok
                ? "color-mix(in srgb, var(--aurora-success) 35%, transparent)"
                : "color-mix(in srgb, var(--aurora-danger) 35%, transparent)",
            }}
          >
            <div className="flex items-center gap-2 font-semibold text-[var(--aurora-fg1)]">
              <Icon
                name={deliverResult.ok ? "check" : "alert"}
                size={14}
                style={{ color: deliverResult.ok ? "var(--aurora-success)" : "var(--aurora-danger)" }}
              />
              <span>{deliverResult.summary || (deliverResult.ok ? gd.execSuccess : gd.execFailed)}</span>
            </div>
            {deliverResult.commit_sha && (
              <div className="flex items-center gap-2 text-[12px] font-mono text-[var(--aurora-fg2)]">
                <span>Commit: {deliverResult.commit_sha.slice(0, 10)}</span>
                <button
                  type="button"
                  onClick={() => onCopySha(deliverResult.commit_sha || "")}
                  className="text-[var(--aurora-accent)] cursor-pointer inline-flex items-center"
                  style={{ border: "none", background: "transparent" }}
                >
                  <Icon name={copiedSha ? "check" : "copy"} size={12} />
                </button>
              </div>
            )}
            {deliverResult.pr_url && (
              <a
                href={deliverResult.pr_url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--aurora-accent)] underline break-all"
              >
                <Icon name="external_link" size={12.5} />
                <span>{deliverResult.pr_url}</span>
              </a>
            )}
            {(deliverResult.error || deliverResult.pr_error) && (
              <div className="text-[12px] text-[var(--aurora-danger)] whitespace-pre-wrap break-words">
                {deliverResult.error || deliverResult.pr_error}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
