"use client";

import { Btn, Chip, Glass } from "@/components/aurora/primitives";
import { ProfileEditor } from "@/components/persona/ProfileEditor";
import MarkdownViewer from "@/components/viewers/MarkdownViewer";
import type { ProfileState } from "@/lib/api-client";
import { fmt, useI18n } from "@/lib/i18n";
import { formatTime } from "@/lib/persona/sections";
import type { PersonaBusyKind } from "./types";

interface PersonaSourceTabProps {
  state: ProfileState | null;
  draft: ProfileState["draft"];
  published: ProfileState["published"];
  diff: { added: string[]; removed: string[] } | null;
  editing: "draft" | "published" | null;
  setEditing: (next: "draft" | "published" | null) => void;
  showHistory: boolean;
  setShowHistory: (fn: (prev: boolean) => boolean) => void;
  busy: PersonaBusyKind;
  onSaveDraft: (content: string) => void;
  onDiscardDraft: () => void;
  onPublish: () => void;
  onRollbackTo: (version: number) => Promise<void>;
}

export function PersonaSourceTab({
  state,
  draft,
  published,
  diff,
  editing,
  setEditing,
  showHistory,
  setShowHistory,
  busy,
  onSaveDraft,
  onDiscardDraft,
  onPublish,
  onRollbackTo,
}: PersonaSourceTabProps) {
  const { t } = useI18n();
  const p = t.persona;

  return (
    <div className="space-y-3">
      {draft && (
        <Glass padding={14} radius={16} style={{ border: "1px solid var(--aurora-accent)" }}>
          <div className="flex items-center gap-2 mb-2">
            <Chip tone="accent" icon="edit">
              {p.draft}
            </Chip>
            <span className="text-xs text-[var(--aurora-fg4)] font-mono">
              {formatTime(draft.updated_at)}
            </span>
          </div>

          {editing === "draft" ? (
            <ProfileEditor
              initial={draft.content}
              onSave={onSaveDraft}
              onCancel={() => setEditing(null)}
              busy={busy !== null}
            />
          ) : (
            <>
              {diff && published && (diff.added.length > 0 || diff.removed.length > 0) && (
                <div className="mb-2.5 p-2 rounded-xl bg-[var(--aurora-chip)] border border-[var(--aurora-border)] text-xs font-mono">
                  <div className="font-bold text-[var(--aurora-fg1)] mb-1">{p.sourceDiffLabel}</div>
                  {diff.added.map((l) => (
                    <div key={`+${l}`} className="text-[var(--aurora-success)]">
                      + {l.slice(2)}
                    </div>
                  ))}
                  {diff.removed.map((l) => (
                    <div key={`-${l}`} className="text-[var(--aurora-danger)] line-through">
                      − {l.slice(2)}
                    </div>
                  ))}
                </div>
              )}
              <div className="prose max-w-none text-xs">
                <MarkdownViewer content={draft.content} />
              </div>
              <div className="flex gap-2 justify-end mt-2.5">
                <Btn
                  variant="ghost"
                  size="sm"
                  icon="trash"
                  onClick={onDiscardDraft}
                  disabled={busy !== null}
                >
                  {p.discard}
                </Btn>
                <Btn
                  variant="glass"
                  size="sm"
                  icon="edit"
                  onClick={() => setEditing("draft")}
                  disabled={busy !== null}
                >
                  {p.edit}
                </Btn>
                <Btn size="sm" icon="rocket" onClick={onPublish} disabled={busy !== null}>
                  {busy === "publish" ? p.publishing : p.publishNewVersion}
                </Btn>
              </div>
            </>
          )}
        </Glass>
      )}

      <Glass padding={14} radius={16}>
        <div className="flex items-center justify-between gap-2 flex-wrap mb-2">
          <div className="flex items-center gap-2 flex-wrap">
            <Chip tone="success" icon="check">
              {p.sourcePublishedBadge}
            </Chip>
            <span className="text-xs text-[var(--aurora-fg4)] font-mono">
              v{published?.version} · {formatTime(published?.published_at)}
            </span>
            {Boolean(published?.stats && (published.stats as Record<string, unknown>).auto_published) && (
              <Chip tone="neutral">{p.sourceAutoPublished}</Chip>
            )}
          </div>
          <div className="flex items-center gap-1.5 flex-wrap">
            {(state?.history?.length ?? 0) > 1 && editing === null && (
              <Btn
                variant="ghost"
                size="sm"
                onClick={() => setShowHistory((v) => !v)}
                disabled={busy !== null}
              >
                {showHistory
                  ? p.sourceHideHistory
                  : fmt(p.sourceShowHistory, { count: state!.history.length })}
              </Btn>
            )}
            {!draft && editing === null && (
              <Btn variant="ghost" size="sm" icon="edit" onClick={() => setEditing("published")}>
                {p.sourceManualEdit}
              </Btn>
            )}
          </div>
        </div>

        {showHistory && state?.history && state.history.length > 1 && (
          <div className="mb-3 p-2.5 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] space-y-1.5">
            <div className="text-[11px] font-semibold text-[var(--aurora-fg3)]">
              {p.sourceHistoryHeader}
            </div>
            {state.history.map((h) => {
              const isCur = h.version === published?.version;
              return (
                <div
                  key={h.version}
                  className="flex items-center justify-between gap-2 text-xs py-1 border-t border-[var(--aurora-border)] first:border-t-0"
                >
                  <div className="flex items-center gap-2 min-w-0 flex-wrap">
                    <span className="font-mono font-semibold text-[var(--aurora-fg1)]">
                      v{h.version}
                    </span>
                    <span className="text-[11px] text-[var(--aurora-fg4)] font-mono">
                      {formatTime(h.published_at)}
                    </span>
                    {h.auto_published && <Chip tone="neutral">{p.sourceAutoPublished}</Chip>}
                    {typeof h.rolled_back_from === "number" && (
                      <Chip tone="neutral">
                        {fmt(p.sourceRolledBackFrom, { version: h.rolled_back_from })}
                      </Chip>
                    )}
                    {isCur && <Chip tone="success">{p.sourceCurrent}</Chip>}
                  </div>
                  {!isCur && (
                    <Btn
                      variant="glass"
                      size="sm"
                      disabled={busy !== null}
                      onClick={() => void onRollbackTo(h.version)}
                    >
                      {busy === "rollback" ? p.sourceRollingBack : p.sourceRestoreVersion}
                    </Btn>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {editing === "published" ? (
          <ProfileEditor
            initial={published?.content || "### 沟通\n- \n\n### 铁律\n- \n"}
            onSave={onSaveDraft}
            onCancel={() => setEditing(null)}
            busy={busy !== null}
          />
        ) : published ? (
          <div className="prose max-w-none text-xs leading-relaxed p-3 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)]">
            <MarkdownViewer content={published.content} />
          </div>
        ) : (
          <p className="text-xs text-[var(--aurora-fg3)]">{p.sourceEmptyPublished}</p>
        )}
      </Glass>
    </div>
  );
}
