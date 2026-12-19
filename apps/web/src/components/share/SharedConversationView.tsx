"use client";

import { useMemo, useState } from "react";
import { Icon } from "@/components/aurora/Icon";
import { MementoMark } from "@/components/aurora/MementoMark";
import MarkdownViewer from "@/components/viewers/MarkdownViewer";
import { fmt, useI18n } from "@/lib/i18n";
import {
  buildConversationOutline,
  formatToolDisplayName,
  normalizeSharedSources,
} from "@/lib/share-export";
import { SharedAttachmentsList, SharedImagesGrid } from "./SharedMediaWidgets";
import {
  copyTextSafe,
  formatTimeReadable,
  type ConversationShareData,
  type SharedConversationItem,
  type SharedTurn,
} from "./types";

export function SharedConversationView({
  data,
  onOpenImage,
}: {
  data: ConversationShareData;
  onOpenImage: (src: string, name: string) => void;
}) {
  const { t, locale } = useI18n();
  const s = t.share;
  const [activeIdx, setActiveIdx] = useState<number>(0);
  const [showAll, setShowAll] = useState<boolean>(false);
  const isMulti = data.conversations.length > 1;

  return (
    <div className="space-y-6">
      {isMulti && (
        <section className="rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] p-3 sm:p-4">
          <div className="flex items-center justify-between gap-2 pb-3 mb-3 border-b border-[var(--aurora-border)] flex-wrap">
            <span className="text-[12.5px] font-semibold text-[var(--aurora-fg2)] flex items-center gap-1.5">
              <Icon name="book" size={14} />
              <span>{fmt(s.conversationsCount, { count: data.conversations.length })}</span>
            </span>
            <div className="inline-flex items-center p-0.5 rounded-lg bg-[var(--aurora-chip)] border border-[var(--aurora-border)] text-[12px]">
              <button
                type="button"
                onClick={() => setShowAll(false)}
                className={`px-2.5 py-1 rounded-md font-medium transition-colors cursor-pointer ${
                  !showAll
                    ? "bg-[var(--aurora-surface-solid)] text-[var(--aurora-fg1)] shadow-xs"
                    : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)]"
                }`}
              >
                {s.singleRead}
              </button>
              <button
                type="button"
                onClick={() => setShowAll(true)}
                className={`px-2.5 py-1 rounded-md font-medium transition-colors cursor-pointer ${
                  showAll
                    ? "bg-[var(--aurora-surface-solid)] text-[var(--aurora-fg1)] shadow-xs"
                    : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)]"
                }`}
              >
                {s.expandAll}
              </button>
            </div>
          </div>

          {!showAll && (
            <div className="flex items-center gap-2 overflow-x-auto pb-0.5">
              {data.conversations.map((c, i) => {
                const active = activeIdx === i;
                return (
                  <button
                    key={c.id || i}
                    type="button"
                    onClick={() => setActiveIdx(i)}
                    className={`px-3 py-1.5 rounded-xl text-[12px] font-medium shrink-0 cursor-pointer transition-colors flex items-center gap-1.5 border ${
                      active
                        ? "bg-[var(--aurora-accent-soft)] border-[var(--aurora-accent-border)] text-[var(--aurora-accent)] font-semibold"
                        : "bg-[var(--aurora-chip)] border-transparent text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)]"
                    }`}
                  >
                    <span className="truncate max-w-[180px] sm:max-w-[240px]">
                      {c.title || fmt(s.chatIndex, { n: i + 1 })}
                    </span>
                    <span className="text-[11px] opacity-70">{c.turns.length}</span>
                  </button>
                );
              })}
            </div>
          )}
        </section>
      )}

      {showAll ? (
        <div className="space-y-12">
          {data.conversations.map((conv, idx) => (
            <ConversationEditorialBlock
              key={conv.id || idx}
              conv={conv}
              locale={locale}
              index={idx}
              total={data.conversations.length}
              onOpenImage={onOpenImage}
            />
          ))}
        </div>
      ) : (
        <ConversationEditorialBlock
          conv={data.conversations[activeIdx] || data.conversations[0]}
          locale={locale}
          index={activeIdx}
          total={data.conversations.length}
          onOpenImage={onOpenImage}
        />
      )}
    </div>
  );
}

function ConversationEditorialBlock({
  conv,
  locale,
  index,
  total,
  onOpenImage,
}: {
  conv: SharedConversationItem;
  locale: string;
  index: number;
  total: number;
  onOpenImage: (src: string, name: string) => void;
}) {
  const { t } = useI18n();
  const s = t.share;
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const [outlineOpen, setOutlineOpen] = useState(false);

  const convPrefix = `c${index}-t`;
  const outline = useMemo(
    () => buildConversationOutline(conv?.turns || [], convPrefix),
    [conv, convPrefix],
  );
  const questionNumberByIdx = useMemo(() => {
    const map = new Map<number, number>();
    let n = 0;
    for (let i = 0; i < (conv?.turns?.length || 0); i++) {
      if (conv.turns[i]?.role === "user") {
        n += 1;
        map.set(i, n);
      }
    }
    return map;
  }, [conv]);
  const toolLabel = formatToolDisplayName(conv?.tool_id) || "Memento AI";

  const copyContent = async (text: string, idx: number) => {
    const ok = await copyTextSafe(text);
    if (ok) {
      setCopiedIndex(idx);
      setTimeout(() => setCopiedIndex(null), 1800);
    }
  };

  if (!conv) return null;

  return (
    <section className="min-w-0">
      {(total > 1 || conv.is_partial || (conv.tool_id && conv.tool_id !== "ask")) && (
        <div className="mb-5 pb-3 border-b border-[var(--aurora-border)] flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2 min-w-0">
            {total > 1 && (
              <span className="text-[11px] font-mono px-2 py-0.5 rounded-md bg-[var(--aurora-chip)] text-[var(--aurora-fg3)] border border-[var(--aurora-border)] shrink-0">
                #{index + 1}
              </span>
            )}
            {total > 1 && (
              <h2 className="m-0 text-[16px] sm:text-[18px] font-semibold text-[var(--aurora-fg1)] truncate">
                {conv.title}
              </h2>
            )}
          </div>
          <div className="flex items-center gap-2 text-[11.5px] text-[var(--aurora-fg3)] flex-wrap">
            {conv.tool_id && conv.tool_id !== "ask" && (
              <span className="px-2 py-0.5 rounded-md bg-[var(--aurora-chip)] border border-[var(--aurora-border)] text-[var(--aurora-fg2)] font-medium">
                {toolLabel}
              </span>
            )}
            {conv.is_partial && (
              <span className="px-2 py-0.5 rounded-md bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)] border border-[var(--aurora-accent-border)] font-medium">
                {conv.total_original_messages
                  ? fmt(s.curatedExcerptOf, {
                      count: conv.turns.length,
                      total: conv.total_original_messages,
                    })
                  : fmt(s.curatedExcerpt, { count: conv.turns.length })}
              </span>
            )}
          </div>
        </div>
      )}

      {outline.length >= 2 && (
        <div className="mb-6 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] overflow-hidden">
          <button
            type="button"
            onClick={() => setOutlineOpen((v) => !v)}
            className="w-full px-3.5 py-2.5 flex items-center justify-between text-[12.5px] font-medium text-[var(--aurora-fg2)] hover:bg-[var(--aurora-chip)]/60 transition-colors cursor-pointer"
          >
            <span className="inline-flex items-center gap-2">
              <Icon name="book" size={14} />
              <span>{fmt(s.outlineTitle, { count: outline.length })}</span>
            </span>
            <Icon name={outlineOpen ? "chevron_up" : "chevron_down"} size={14} />
          </button>
          {outlineOpen && (
            <div className="px-3.5 pb-3 pt-1 border-t border-[var(--aurora-border)] flex flex-col gap-1">
              {outline.map((item, i) => (
                <button
                  key={item.anchorId}
                  type="button"
                  onClick={() => {
                    const el = document.getElementById(item.anchorId);
                    el?.scrollIntoView({ behavior: "smooth", block: "start" });
                    setOutlineOpen(false);
                  }}
                  className="text-left px-2.5 py-1.5 rounded-lg text-[12.5px] text-[var(--aurora-fg2)] hover:text-[var(--aurora-accent)] hover:bg-[var(--aurora-chip)] transition-colors flex items-baseline gap-2 cursor-pointer"
                >
                  <span className="text-[11px] font-mono text-[var(--aurora-fg4)] shrink-0">
                    {i + 1})
                  </span>
                  <span className="truncate">{item.label}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="space-y-6">
        {conv.turns.map((turn, idx) => {
          const isUser = turn.role === "user";
          const questionNumber = questionNumberByIdx.get(idx) ?? 1;
          const anchorId = `${convPrefix}-${idx}`;
          const turnTime = formatTimeReadable(turn.created_at, locale);
          const sources = normalizeSharedSources(turn.sources);

          if (isUser) {
            return (
              <div
                key={idx}
                id={anchorId}
                style={{ contentVisibility: "auto", containIntrinsicSize: "auto 240px" }}
                className="scroll-mt-20 rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] px-4 sm:px-5 py-3.5 sm:py-4"
              >
                <div className="flex items-center justify-between gap-2 mb-2">
                  <div className="flex items-center gap-2 text-[12px] font-medium text-[var(--aurora-fg3)]">
                    <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)] text-[11px] font-semibold">
                      {fmt(s.promptIndex, { n: questionNumber })}
                    </span>
                    {turnTime && <span className="text-[11px] text-[var(--aurora-fg4)]">{turnTime}</span>}
                  </div>
                  {turn.content && (
                    <button
                      type="button"
                      onClick={() => void copyContent(turn.content, idx)}
                      className="inline-flex items-center gap-1 text-[11.5px] text-[var(--aurora-fg4)] hover:text-[var(--aurora-fg1)] transition-colors cursor-pointer px-1.5 py-0.5 rounded-md hover:bg-[var(--aurora-chip)]"
                    >
                      <Icon name={copiedIndex === idx ? "check" : "copy"} size={12} />
                      <span>{copiedIndex === idx ? s.copiedShort : s.copyShort}</span>
                    </button>
                  )}
                </div>

                <SharedImagesGrid images={turn.images} onOpenImage={onOpenImage} />
                <SharedAttachmentsList attachments={turn.attachments} />

                {turn.content && turn.content.trim() && (
                  <div className="min-w-0 text-[14.5px] leading-[1.68] text-[var(--aurora-fg1)] break-words">
                    <MarkdownViewer content={turn.content} compactText={true} inheritFontSize />
                  </div>
                )}
              </div>
            );
          }

          return (
            <div
              key={idx}
              id={anchorId}
              style={{ contentVisibility: "auto", containIntrinsicSize: "auto 240px" }}
              className="scroll-mt-20 pb-6 border-b border-[var(--aurora-border)]/70 last:border-b-0 last:pb-0 min-w-0"
            >
              <div className="flex items-center justify-between gap-2 mb-3">
                <div className="flex items-center gap-2 min-w-0">
                  <MementoMark size={20} />
                  <span className="text-[13px] font-semibold text-[var(--aurora-fg1)] truncate">
                    {toolLabel}
                  </span>
                  {turnTime && <span className="text-[11.5px] text-[var(--aurora-fg4)]">{turnTime}</span>}
                </div>
                {turn.content && (
                  <button
                    type="button"
                    onClick={() => void copyContent(turn.content, idx)}
                    className="inline-flex items-center gap-1 text-[11.5px] text-[var(--aurora-fg4)] hover:text-[var(--aurora-fg1)] transition-colors cursor-pointer px-2 py-1 rounded-lg hover:bg-[var(--aurora-chip)]"
                  >
                    <Icon name={copiedIndex === idx ? "check" : "copy"} size={12} />
                    <span>{copiedIndex === idx ? s.copiedShort : s.copyShort}</span>
                  </button>
                )}
              </div>

              {turn.thinking && turn.thinking.trim() && (
                <SharedThinkingBlock thinking={turn.thinking} />
              )}

              {turn.toolCalls && turn.toolCalls.length > 0 && (
                <SharedToolCallsStrip toolCalls={turn.toolCalls} />
              )}

              <SharedImagesGrid images={turn.images} onOpenImage={onOpenImage} />
              <SharedAttachmentsList attachments={turn.attachments} />

              {turn.content && turn.content.trim() && (
                <div className="min-w-0 text-[15px] leading-[1.72] text-[var(--aurora-fg1)] overflow-x-hidden">
                  <MarkdownViewer content={turn.content} inheritFontSize />
                </div>
              )}

              {sources.length > 0 && (
                <div className="mt-4 pt-3 border-t border-[var(--aurora-border)]/60">
                  <div className="text-[11px] font-medium text-[var(--aurora-fg4)] mb-2">
                    {s.sourcesTitle}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {sources.map((src, sIdx) =>
                      src.url ? (
                        <a
                          key={sIdx}
                          href={src.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11.5px] bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] text-[var(--aurora-fg2)] hover:text-[var(--aurora-accent)] hover:border-[var(--aurora-accent-border)] transition-colors max-w-[260px]"
                          style={{ textDecoration: "none" }}
                        >
                          <Icon name="link" size={11} />
                          <span className="truncate">{src.title || src.url}</span>
                        </a>
                      ) : (
                        <span
                          key={sIdx}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11.5px] bg-[var(--aurora-chip)] border border-[var(--aurora-border)] text-[var(--aurora-fg3)] max-w-[260px]"
                        >
                          <Icon name="file_text" size={11} />
                          <span className="truncate">{src.title}</span>
                        </span>
                      ),
                    )}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function SharedThinkingBlock({ thinking }: { thinking: string }) {
  const { t } = useI18n();
  const s = t.share;
  const [open, setOpen] = useState(false);
  return (
    <div className="mb-3.5 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full px-3.5 py-2 flex items-center justify-between text-[12px] font-medium text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)]/60 transition-colors cursor-pointer"
      >
        <span className="inline-flex items-center gap-1.5">
          <Icon name="brain" size={14} />
          <span>{s.thinkingProcess}</span>
        </span>
        <span className="inline-flex items-center gap-1 text-[11px] text-[var(--aurora-fg4)]">
          <span>{open ? s.hide : s.show}</span>
          <Icon name={open ? "chevron_up" : "chevron_down"} size={13} />
        </span>
      </button>
      {open && (
        <div className="px-3.5 py-3 border-t border-[var(--aurora-border)] max-h-72 overflow-y-auto text-[12.5px] leading-relaxed text-[var(--aurora-fg2)] bg-[var(--aurora-chip)]/35">
          <MarkdownViewer content={thinking} compactText={true} inheritFontSize />
        </div>
      )}
    </div>
  );
}

function SharedToolCallsStrip({
  toolCalls,
}: {
  toolCalls: NonNullable<SharedTurn["toolCalls"]>;
}) {
  const { t } = useI18n();
  const s = t.share;
  const [expandedIdx, setExpandedIdx] = useState<number | null>(null);
  return (
    <div className="mb-3.5 space-y-2">
      <div className="flex flex-wrap gap-1.5">
        {toolCalls.map((tc, idx) => {
          const active = expandedIdx === idx;
          const hasArgs = tc.args !== undefined && tc.args !== null && tc.args !== "";
          return (
            <button
              key={idx}
              type="button"
              onClick={() => hasArgs && setExpandedIdx(active ? null : idx)}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11.5px] font-mono border transition-colors ${
                hasArgs ? "cursor-pointer" : "cursor-default"
              } ${
                active
                  ? "bg-[var(--aurora-accent-soft)] border-[var(--aurora-accent-border)] text-[var(--aurora-accent)]"
                  : "bg-[var(--aurora-chip)] border-[var(--aurora-border)] text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)]"
              }`}
            >
              <Icon name="terminal" size={12} />
              <span>{tc.name || "tool"}</span>
              {hasArgs && <Icon name={active ? "chevron_up" : "chevron_down"} size={11} />}
            </button>
          );
        })}
      </div>
      {expandedIdx !== null && toolCalls[expandedIdx] && (
        <div className="rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] p-3 text-[12px] font-mono text-[var(--aurora-fg2)] overflow-x-auto max-h-48">
          <div className="text-[11px] font-sans text-[var(--aurora-fg4)] mb-1">
            {s.argumentsLabel} · {toolCalls[expandedIdx]!.name || "tool"}
          </div>
          <pre className="m-0 whitespace-pre-wrap break-all">
            {typeof toolCalls[expandedIdx]!.args === "string"
              ? toolCalls[expandedIdx]!.args
              : JSON.stringify(toolCalls[expandedIdx]!.args, null, 2)}
          </pre>
        </div>
      )}
    </div>
  );
}
