"use client";

import { memo, useEffect, useMemo, useRef, useState } from "react";
import { BrandMark } from "@/components/aurora/BrandMark";
import { Icon } from "@/components/aurora/Icon";
import { MementoMark } from "@/components/aurora/MementoMark";
import MarkdownViewer from "@/components/viewers/MarkdownViewer";
import {
  answeredQuestionEntries,
  deliveredFollowUpEntries,
  isRedundantMediaFollowUpText,
  splitReplyWithFollowUps,
} from "@/lib/ask/followups";
import type { Turn } from "@/lib/ask/turns";
import { fmt, useI18n } from "@/lib/i18n";
import {
  buildConversationOutline,
  formatToolDisplayName,
  normalizeSharedSources,
  resolveToolBrandId,
  type OutlineItem,
} from "@/lib/share-export";
import { useProgressiveCount } from "@/lib/use-progressive";
import { SharedAttachmentsList, SharedImagesGrid } from "./SharedMediaWidgets";
import {
  copyTextSafe,
  formatTimeReadable,
  type ConversationShareData,
  type SharedConversationItem,
  type SharedTurn,
} from "./types";

interface RailOutlineEntry extends OutlineItem {
  convIndex: number;
}

export const SHARED_CONVERSATION_INITIAL_TURNS = 16;
const SHARED_CONVERSATION_STEP_TURNS = 24;

export const SharedConversationView = memo(function SharedConversationView({
  data,
  enableDesktopRail = false,
  onOpenImage,
}: {
  data: ConversationShareData;
  enableDesktopRail?: boolean;
  onOpenImage: (src: string, name: string) => void;
}) {
  const { t, locale } = useI18n();
  const s = t.share;
  const [activeIdx, setActiveIdx] = useState<number>(0);
  const [showAll, setShowAll] = useState<boolean>(false);
  const [activeAnchor, setActiveAnchor] = useState<string | null>(null);
  const [minVisibleByConv, setMinVisibleByConv] = useState<Record<number, number>>({});
  const [printExpanded, setPrintExpanded] = useState<boolean>(false);
  const pendingJumpAnchorRef = useRef<string | null>(null);
  const isMulti = data.conversations.length > 1;

  // Ensure printing always renders the complete conversation without progressive truncation.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const expandAllForPrint = () => {
      setPrintExpanded(true);
    };
    window.addEventListener("beforeprint", expandAllForPrint);
    const mq = typeof window.matchMedia === "function" ? window.matchMedia("print") : null;
    const onPrintMediaChange = (e: MediaQueryListEvent) => {
      if (e.matches) expandAllForPrint();
    };
    mq?.addEventListener?.("change", onPrintMediaChange);
    return () => {
      window.removeEventListener("beforeprint", expandAllForPrint);
      mq?.removeEventListener?.("change", onPrintMediaChange);
    };
  }, []);

  const visibleConversations = useMemo(
    () =>
      showAll
        ? data.conversations.map((conv, idx) => ({ conv, idx }))
        : [
            {
              conv: data.conversations[activeIdx] || data.conversations[0],
              idx: data.conversations[activeIdx] ? activeIdx : 0,
            },
          ].filter((x): x is { conv: SharedConversationItem; idx: number } => Boolean(x.conv)),
    [data.conversations, activeIdx, showAll],
  );

  const railOutline = useMemo<RailOutlineEntry[]>(() => {
    const out: RailOutlineEntry[] = [];
    for (const { conv, idx } of visibleConversations) {
      const items = buildConversationOutline(conv.turns || [], `c${idx}-t`);
      for (const item of items) {
        out.push({ ...item, convIndex: idx });
      }
    }
    return out;
  }, [visibleConversations]);

  // Complete deferred smooth scroll after expanding progressive turns for an outline jump.
  useEffect(() => {
    const anchor = pendingJumpAnchorRef.current;
    if (!anchor) return;
    const el = document.getElementById(anchor);
    if (el) {
      pendingJumpAnchorRef.current = null;
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [minVisibleByConv, printExpanded, activeIdx, showAll]);

  // Live scroll-spy for desktop sticky outline rail
  useEffect(() => {
    if (!enableDesktopRail || railOutline.length === 0 || typeof IntersectionObserver === "undefined") {
      return;
    }
    const elements = railOutline
      .map((item) => document.getElementById(item.anchorId))
      .filter((el): el is HTMLElement => Boolean(el));
    if (elements.length === 0) return;

    const visibleSet = new Set<string>();
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) visibleSet.add(entry.target.id);
          else visibleSet.delete(entry.target.id);
        }
        if (visibleSet.size > 0) {
          const firstVisible = railOutline.find((item) => visibleSet.has(item.anchorId));
          if (firstVisible) setActiveAnchor(firstVisible.anchorId);
        }
      },
      { rootMargin: "-72px 0px -58% 0px", threshold: 0 },
    );
    for (const el of elements) io.observe(el);
    return () => io.disconnect();
  }, [enableDesktopRail, railOutline, minVisibleByConv, printExpanded]);

  const jumpToOutlineItem = (item: RailOutlineEntry) => {
    setActiveAnchor(item.anchorId);
    const el = document.getElementById(item.anchorId);
    if (el) {
      pendingJumpAnchorRef.current = null;
      el.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    pendingJumpAnchorRef.current = item.anchorId;
    setMinVisibleByConv((prev) => ({
      ...prev,
      [item.convIndex]: Math.max(prev[item.convIndex] ?? 0, item.turnIndex + 2),
    }));
  };

  const resolvedActiveAnchor = activeAnchor ?? railOutline[0]?.anchorId ?? null;

  return (
    <div
      className={
        enableDesktopRail
          ? "xl:grid xl:grid-cols-[minmax(0,760px)_240px] xl:gap-12 xl:items-start"
          : ""
      }
    >
      <div className="min-w-0 space-y-6">
        {isMulti && (
          <section
            className={`memento-share-no-print pb-4 border-b border-[var(--aurora-border)] ${
              enableDesktopRail ? "xl:hidden" : ""
            }`}
          >
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <span className="text-[13px] font-semibold text-[var(--aurora-fg2)] inline-flex items-center gap-1.5 [font-variant-numeric:tabular-nums]">
                <Icon name="book" size={14} />
                <span>{fmt(s.conversationsCount, { count: data.conversations.length })}</span>
              </span>
              <div className="memento-segmented-track text-[12px]" role="tablist" aria-label={s.conversationList}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={!showAll}
                  onClick={() => setShowAll(false)}
                  className="memento-segmented-pill"
                >
                  {s.singleRead}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={showAll}
                  onClick={() => setShowAll(true)}
                  className="memento-segmented-pill"
                >
                  {s.expandAll}
                </button>
              </div>
            </div>

            {!showAll && (
              <div className="mt-3 memento-scroll-fade-x flex items-center gap-1.5 overflow-x-auto no-scrollbar py-0.5 px-1 sm:px-0">
                {data.conversations.map((c, i) => {
                  const active = activeIdx === i;
                  return (
                    <button
                      key={c.id || i}
                      type="button"
                      onClick={() => setActiveIdx(i)}
                      className={`memento-touch-target px-3 py-1.5 rounded-full text-[12.5px] font-medium shrink-0 cursor-pointer transition-[background-color,border-color,color,transform] duration-150 active:scale-95 flex items-center gap-1.5 border ${
                        active
                          ? "bg-[var(--aurora-accent-soft)] border-[var(--aurora-accent-border)] text-[var(--aurora-accent)] font-semibold"
                          : "bg-[var(--aurora-surface-mute)] border-transparent text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:border-[var(--aurora-border)]"
                      }`}
                    >
                      <span className="truncate max-w-[170px] sm:max-w-[260px]">
                        {c.title || fmt(s.chatIndex, { n: i + 1 })}
                      </span>
                      <span className="text-[11px] opacity-75 [font-variant-numeric:tabular-nums]">
                        {c.turns.length}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </section>
        )}

        <div className={showAll ? "space-y-12" : ""}>
          {visibleConversations.map(({ conv, idx }) => (
            <ConversationEditorialBlock
              key={conv.id || idx}
              conv={conv}
              locale={locale}
              index={idx}
              total={data.conversations.length}
              hideInlineOutlineOnXl={enableDesktopRail}
              minVisibleCount={minVisibleByConv[idx] ?? 0}
              forceRevealAll={printExpanded}
              onOpenImage={onOpenImage}
            />
          ))}
        </div>
      </div>

      {/* Desktop Sticky TOC & Multi-Conversation Rail (xl >= 1280px) */}
      {enableDesktopRail && (
        <aside
          aria-label={s.onThisPage}
          className="memento-share-no-print hidden xl:block sticky top-[80px] max-h-[calc(100dvh-110px)] overflow-y-auto scrollbar-thin pr-1"
        >
          {isMulti && (
            <div className="mb-6">
              <div className="flex items-center justify-between gap-2 mb-2.5">
                <span className="text-[12px] font-semibold text-[var(--aurora-fg2)]">
                  {s.conversationList}
                </span>
                <button
                  type="button"
                  onClick={() => setShowAll((v) => !v)}
                  className="text-[11.5px] font-medium text-[var(--aurora-accent)] hover:underline cursor-pointer"
                >
                  {showAll ? s.singleRead : s.expandAll}
                </button>
              </div>
              {!showAll && (
                <div className="flex flex-col gap-1">
                  {data.conversations.map((c, i) => {
                    const active = activeIdx === i;
                    return (
                      <button
                        key={c.id || i}
                        type="button"
                        onClick={() => setActiveIdx(i)}
                        className={`text-left px-2.5 py-1.5 rounded-lg text-[12.5px] transition-[background-color,color,transform] duration-150 active:scale-95 flex items-center justify-between gap-2 cursor-pointer ${
                          active
                            ? "bg-[var(--aurora-nav-active-bg)] text-[var(--aurora-nav-active-fg)] font-semibold"
                            : "text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)]"
                        }`}
                      >
                        <span className="truncate">{c.title || fmt(s.chatIndex, { n: i + 1 })}</span>
                        <span className="text-[11px] opacity-70 shrink-0 [font-variant-numeric:tabular-nums]">
                          {c.turns.length}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {railOutline.length >= 2 && (
            <nav aria-label={s.onThisPage}>
              <div className="text-[12px] font-semibold text-[var(--aurora-fg2)] mb-2.5 flex items-center justify-between">
                <span>{s.onThisPage}</span>
                <span className="text-[11px] font-normal text-[var(--aurora-fg4)] [font-variant-numeric:tabular-nums]">
                  {railOutline.length}
                </span>
              </div>
              <div className="border-l border-[var(--aurora-border)] flex flex-col gap-0.5">
                {railOutline.map((item, i) => {
                  const isActive = resolvedActiveAnchor === item.anchorId;
                  return (
                    <button
                      key={item.anchorId}
                      type="button"
                      onClick={() => jumpToOutlineItem(item)}
                      className={`-ml-px pl-3 py-1.5 text-left text-[12.5px] leading-[1.45] border-l-2 transition-[color,border-color,transform] duration-150 active:scale-95 flex items-baseline gap-1.5 cursor-pointer ${
                        isActive
                          ? "border-[var(--aurora-accent)] text-[var(--aurora-fg1)] font-medium"
                          : "border-transparent text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:border-[var(--aurora-border-strong)]"
                      }`}
                    >
                      <span className="text-[11px] text-[var(--aurora-fg4)] shrink-0 [font-variant-numeric:tabular-nums]">
                        {i + 1})
                      </span>
                      <span className="line-clamp-2 break-words">{item.label}</span>
                    </button>
                  );
                })}
              </div>
            </nav>
          )}
        </aside>
      )}
    </div>
  );
});

const ConversationEditorialBlock = memo(function ConversationEditorialBlock({
  conv,
  locale,
  index,
  total,
  hideInlineOutlineOnXl,
  minVisibleCount = 0,
  forceRevealAll = false,
  onOpenImage,
}: {
  conv: SharedConversationItem;
  locale: string;
  index: number;
  total: number;
  hideInlineOutlineOnXl: boolean;
  minVisibleCount?: number;
  forceRevealAll?: boolean;
  onOpenImage: (src: string, name: string) => void;
}) {
  const { t } = useI18n();
  const s = t.share;
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const pendingLocalAnchorRef = useRef<string | null>(null);

  const totalTurns = conv?.turns?.length || 0;
  const {
    count: progressiveCount,
    sentinelRef,
    revealTo,
    revealAll,
  } = useProgressiveCount(
    totalTurns,
    SHARED_CONVERSATION_INITIAL_TURNS,
    SHARED_CONVERSATION_STEP_TURNS,
    "1200px 0px",
  );
  const visibleCount = forceRevealAll
    ? totalTurns
    : Math.min(totalTurns, Math.max(progressiveCount, minVisibleCount));
  const allTurnsRendered = visibleCount >= totalTurns;

  useEffect(() => {
    const anchor = pendingLocalAnchorRef.current;
    if (!anchor) return;
    const el = document.getElementById(anchor);
    if (el) {
      pendingLocalAnchorRef.current = null;
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [visibleCount]);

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
  const splitResultsByIdx = useMemo(() => {
    const map = new Map<number, ReturnType<typeof splitReplyWithFollowUps>>();
    const turns = conv?.turns || [];
    for (let i = 0; i < turns.length; i++) {
      const turn = turns[i];
      if (!turn || turn.role === "user") continue;
      const turnAsAsk = turn as unknown as Turn;
      const followUpEntries = deliveredFollowUpEntries(turnAsAsk);
      const answeredEntries = answeredQuestionEntries(turnAsAsk);
      const hasFollowUpFlow =
        followUpEntries.length > 0 || (typeof turn.content === "string" && turn.content.includes("[输入]"));
      if (hasFollowUpFlow) {
        map.set(i, splitReplyWithFollowUps(turn.content || "", followUpEntries, answeredEntries));
      }
    }
    return map;
  }, [conv]);
  const toolLabel = formatToolDisplayName(conv?.tool_id) || "Memento AI";
  const brandId = resolveToolBrandId(conv?.tool_id);

  const copyContent = async (text: string, idx: number) => {
    const ok = await copyTextSafe(text);
    if (ok) {
      setCopiedIndex(idx);
      setTimeout(() => setCopiedIndex(null), 1800);
    }
  };

  if (!conv) return null;

  const showBlockHeader = total > 1 || conv.is_partial;

  return (
    <section className="min-w-0">
      {showBlockHeader && (
        <div className="mb-5 pb-3 border-b border-[var(--aurora-border)] flex items-baseline justify-between gap-3 flex-wrap">
          {total > 1 ? (
            <h2 className="m-0 text-[17px] sm:text-[19px] font-semibold tracking-[-0.02em] text-[var(--aurora-fg1)] leading-snug break-words">
              <span className="text-[var(--aurora-fg4)] font-medium mr-1.5 [font-variant-numeric:tabular-nums]">
                {index + 1})
              </span>
              {conv.title}
            </h2>
          ) : (
            <span className="text-[12.5px] font-medium text-[var(--aurora-fg3)] inline-flex items-center gap-1.5">
              {brandId ? <BrandMark id={brandId} size={14} colored /> : <MementoMark size={15} />}
              <span>{toolLabel}</span>
            </span>
          )}
          {conv.is_partial && (
            <span className="text-[12px] font-medium text-[var(--aurora-accent)] shrink-0 [font-variant-numeric:tabular-nums]">
              {conv.total_original_messages
                ? fmt(s.curatedExcerptOf, {
                    count: conv.turns.length,
                    total: conv.total_original_messages,
                  })
                : fmt(s.curatedExcerpt, { count: conv.turns.length })}
            </span>
          )}
        </div>
      )}

      {/* Inline collapsible outline for mobile / tablet (< 1280px when desktop rail is active) */}
      {outline.length >= 2 && (
        <div
          className={`memento-share-no-print mb-5 rounded-xl bg-[var(--aurora-bg-grouped)] border border-[var(--aurora-border)] overflow-hidden ${
            hideInlineOutlineOnXl ? "xl:hidden" : ""
          }`}
        >
          <button
            type="button"
            onClick={() => setOutlineOpen((v) => !v)}
            aria-expanded={outlineOpen}
            className="w-full px-3.5 py-2.5 flex items-center justify-between text-[12.5px] font-medium text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)]/60 transition-[background-color,color,transform] duration-150 active:scale-[0.985] cursor-pointer"
          >
            <span className="inline-flex items-center gap-2">
              <Icon name="book" size={14} />
              <span>{fmt(s.outlineTitle, { count: outline.length })}</span>
            </span>
            <Icon name={outlineOpen ? "chevron_up" : "chevron_down"} size={14} />
          </button>
          {outlineOpen && (
            <div className="px-2.5 pb-2.5 pt-1 border-t border-[var(--aurora-border)] flex flex-col gap-0.5">
              {outline.map((item, i) => (
                <button
                  key={item.anchorId}
                  type="button"
                  onClick={() => {
                    const el = document.getElementById(item.anchorId);
                    if (el) {
                      el.scrollIntoView({ behavior: "smooth", block: "start" });
                    } else {
                      pendingLocalAnchorRef.current = item.anchorId;
                      revealTo(item.turnIndex + 2);
                    }
                    setOutlineOpen(false);
                  }}
                  className="text-left px-2.5 py-2 rounded-lg text-[13px] text-[var(--aurora-fg2)] hover:text-[var(--aurora-accent)] hover:bg-[var(--aurora-surface-solid)] transition-[background-color,color,transform] duration-150 active:scale-95 flex items-baseline gap-2 cursor-pointer"
                >
                  <span className="text-[11.5px] text-[var(--aurora-fg4)] shrink-0 [font-variant-numeric:tabular-nums]">
                    {i + 1})
                  </span>
                  <span className="truncate">{item.label}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="space-y-6 sm:space-y-7">
        {conv.turns.slice(0, visibleCount).map((turn, idx) => {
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
                style={{ contentVisibility: "auto", containIntrinsicSize: "auto 200px" }}
                className="memento-share-prompt scroll-mt-20 rounded-2xl bg-[var(--aurora-bg-grouped)] border border-[var(--aurora-border)] shadow-[var(--aurora-rim-top)] px-4 sm:px-5 py-3.5 sm:py-4 min-w-0"
              >
                <div className="flex items-center justify-between gap-2 mb-2">
                  <div className="flex items-center gap-2 text-[12.5px] [font-variant-numeric:tabular-nums]">
                    <span className="font-semibold text-[var(--aurora-accent)]">
                      {fmt(s.promptIndex, { n: questionNumber })}
                    </span>
                    {turnTime && (
                      <span className="text-[12px] text-[var(--aurora-fg4)]">{turnTime}</span>
                    )}
                  </div>
                  {turn.content && (
                    <button
                      type="button"
                      onClick={() => void copyContent(turn.content, idx)}
                      className="memento-share-no-print memento-touch-target inline-flex items-center gap-1 text-[12px] text-[var(--aurora-fg4)] hover:text-[var(--aurora-fg1)] transition-[background-color,color,transform] duration-150 active:scale-95 cursor-pointer px-2 py-1 -mr-1.5 rounded-lg hover:bg-[var(--aurora-chip)]"
                    >
                      <Icon name={copiedIndex === idx ? "check" : "copy"} size={12} />
                      <span>{copiedIndex === idx ? s.copiedShort : s.copyShort}</span>
                    </button>
                  )}
                </div>

                <SharedImagesGrid images={turn.images} onOpenImage={onOpenImage} />
                <SharedAttachmentsList attachments={turn.attachments} />

                {turn.content && turn.content.trim() && (
                  <div className="memento-share-prose min-w-0 text-[15px] leading-[1.7] text-[var(--aurora-fg1)] break-words">
                    <MarkdownViewer content={turn.content} compactText={true} inheritFontSize />
                  </div>
                )}
              </div>
            );
          }

          const splitResult = splitResultsByIdx.get(idx) ?? null;
          const isZh = locale.startsWith("zh");

          return (
            <div
              key={idx}
              id={anchorId}
              style={{ contentVisibility: "auto", containIntrinsicSize: "auto 280px" }}
              className="scroll-mt-20 pb-7 border-b border-[var(--aurora-border)]/70 last:border-b-0 last:pb-0 min-w-0"
            >
              <div className="flex items-center justify-between gap-2 mb-3">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="w-6 h-6 rounded-lg bg-[var(--aurora-bg-grouped)] border border-[var(--aurora-border)] inline-flex items-center justify-center shrink-0">
                    {brandId ? (
                      <BrandMark id={brandId} size={14} colored />
                    ) : (
                      <MementoMark size={16} />
                    )}
                  </span>
                  <span className="text-[13.5px] font-semibold text-[var(--aurora-fg1)] truncate">
                    {toolLabel}
                  </span>
                  {turnTime && (
                    <span className="text-[12px] text-[var(--aurora-fg4)] [font-variant-numeric:tabular-nums]">
                      {turnTime}
                    </span>
                  )}
                </div>
                {turn.content && (
                  <button
                    type="button"
                    onClick={() => void copyContent(turn.content, idx)}
                    className="memento-share-no-print memento-touch-target inline-flex items-center gap-1 text-[12px] text-[var(--aurora-fg4)] hover:text-[var(--aurora-fg1)] transition-[background-color,color] duration-150 cursor-pointer px-2 py-1 -mr-1.5 rounded-lg hover:bg-[var(--aurora-chip)]"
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

              {splitResult ? (
                <div className="space-y-4">
                  {splitResult.segments.map((seg, segIdx) => {
                    if (seg.kind === "markdown") {
                      return (
                        <div
                          key={`md-${segIdx}`}
                          className="memento-share-prose min-w-0 text-[15px] sm:text-[15.5px] leading-[1.76] text-[var(--aurora-fg1)] overflow-x-clip"
                        >
                          <MarkdownViewer content={seg.text} inheritFontSize />
                        </div>
                      );
                    }
                    const showFollowUpText = !isRedundantMediaFollowUpText(seg.text, seg.images, seg.attachments);
                    const fuTime = seg.at ? formatTimeReadable(seg.at, locale) : null;
                    return (
                      <div
                        key={`fu-${segIdx}`}
                        className="rounded-xl bg-[var(--aurora-bg-grouped)] border border-[var(--aurora-border)] px-3.5 py-3 min-w-0"
                      >
                        <div className="flex items-center gap-2 text-[12px] text-[var(--aurora-fg3)] mb-2 [font-variant-numeric:tabular-nums]">
                          <span className="font-medium text-[var(--aurora-fg2)]">
                            {seg.role === "answer" ? (isZh ? "回复" : "Reply") : (isZh ? "中途追问" : "Follow-up")}
                          </span>
                          {fuTime && <span>{fuTime}</span>}
                        </div>
                        <SharedImagesGrid images={seg.images} onOpenImage={onOpenImage} />
                        <SharedAttachmentsList attachments={seg.attachments} />
                        {showFollowUpText && (
                          <div className="memento-share-prose min-w-0 text-[14.5px] leading-[1.7] text-[var(--aurora-fg1)] break-words">
                            <MarkdownViewer content={seg.text} compactText={true} inheritFontSize />
                          </div>
                        )}
                      </div>
                    );
                  })}
                  {splitResult.trailingFollowUps.length > 0 && (
                    <div className="space-y-2.5 pt-2">
                      {splitResult.trailingFollowUps.map((entry, fIdx) => {
                        const showFollowUpText = !isRedundantMediaFollowUpText(entry.text, entry.images, entry.attachments);
                        const fuTime = entry.at ? formatTimeReadable(entry.at, locale) : null;
                        return (
                          <div
                            key={`trail-${fIdx}`}
                            className="rounded-xl bg-[var(--aurora-bg-grouped)] border border-[var(--aurora-border)] px-3.5 py-3 min-w-0"
                          >
                            <div className="flex items-center gap-2 text-[12px] text-[var(--aurora-fg3)] mb-2 [font-variant-numeric:tabular-nums]">
                              <span className="font-medium text-[var(--aurora-fg2)]">
                                {isZh ? "中途追问" : "Follow-up"}
                              </span>
                              {fuTime && <span>{fuTime}</span>}
                            </div>
                            <SharedImagesGrid images={entry.images} onOpenImage={onOpenImage} />
                            <SharedAttachmentsList attachments={entry.attachments} />
                            {showFollowUpText && (
                              <div className="memento-share-prose min-w-0 text-[14.5px] leading-[1.7] text-[var(--aurora-fg1)] break-words">
                                <MarkdownViewer content={entry.text} compactText={true} inheritFontSize />
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : (
                turn.content &&
                turn.content.trim() && (
                  <div className="memento-share-prose min-w-0 text-[15px] sm:text-[15.5px] leading-[1.76] text-[var(--aurora-fg1)] overflow-x-clip">
                    <MarkdownViewer content={turn.content} inheritFontSize />
                  </div>
                )
              )}

              {sources.length > 0 && (
                <div className="mt-5 pt-3.5 border-t border-[var(--aurora-border)]/70">
                  <div className="text-[12px] font-medium text-[var(--aurora-fg3)] mb-2">
                    {s.sourcesTitle}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {sources.map((src, sIdx) =>
                      src.url ? (
                        <a
                          key={sIdx}
                          href={src.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[12px] bg-[var(--aurora-bg-grouped)] border border-[var(--aurora-border)] text-[var(--aurora-fg2)] hover:text-[var(--aurora-accent)] hover:border-[var(--aurora-accent-border)] transition-[color,border-color] duration-150 max-w-full sm:max-w-[280px]"
                          style={{ textDecoration: "none" }}
                        >
                          <Icon name="link" size={11.5} className="shrink-0" />
                          <span className="truncate">{src.title || src.url}</span>
                        </a>
                      ) : (
                        <span
                          key={sIdx}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[12px] bg-[var(--aurora-chip)] border border-[var(--aurora-border)] text-[var(--aurora-fg3)] max-w-full sm:max-w-[280px]"
                        >
                          <Icon name="file_text" size={11.5} className="shrink-0" />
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

      {!allTurnsRendered && (
        <div
          ref={sentinelRef}
          data-testid="share-progressive-sentinel"
          className="memento-share-no-print mt-6 flex items-center justify-center"
        >
          <button
            type="button"
            onClick={() => revealAll()}
            className="memento-touch-target inline-flex items-center gap-2 rounded-full border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] px-4 py-2 text-[12.5px] font-medium text-[var(--aurora-fg2)] hover:border-[var(--aurora-accent-border)] hover:text-[var(--aurora-accent)] transition-colors cursor-pointer"
          >
            <span>
              {locale.startsWith("zh")
                ? `展开剩余 ${totalTurns - visibleCount} 条消息`
                : `Show remaining ${totalTurns - visibleCount} messages`}
            </span>
          </button>
        </div>
      )}
    </section>
  );
});

function SharedThinkingBlock({ thinking }: { thinking: string }) {
  const { t } = useI18n();
  const s = t.share;
  const [open, setOpen] = useState(false);
  return (
    <div className="mb-4 rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-thinking-bg)] overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="w-full px-3.5 py-2.5 flex items-center justify-between text-[12.5px] font-medium text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-thinking-header)] transition-[background-color,color] duration-150 cursor-pointer"
      >
        <span className="inline-flex items-center gap-1.5">
          <Icon name="brain" size={14} style={{ color: "var(--aurora-accent)" }} />
          <span>{s.thinkingProcess}</span>
        </span>
        <span className="inline-flex items-center gap-1 text-[11.5px] text-[var(--aurora-fg3)]">
          <span>{open ? s.hide : s.show}</span>
          <Icon name={open ? "chevron_up" : "chevron_down"} size={13} />
        </span>
      </button>
      {open && (
        <div className="px-3.5 py-3 border-t border-[var(--aurora-border)] max-h-72 overflow-y-auto text-[13px] leading-relaxed text-[var(--aurora-fg2)] bg-[var(--aurora-surface-solid)]">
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
    <div className="mb-4 space-y-2">
      <div className="flex flex-wrap gap-1.5">
        {toolCalls.map((tc, idx) => {
          const active = expandedIdx === idx;
          const hasArgs = tc.args !== undefined && tc.args !== null && tc.args !== "";
          return (
            <button
              key={idx}
              type="button"
              onClick={() => hasArgs && setExpandedIdx(active ? null : idx)}
              aria-expanded={hasArgs ? active : undefined}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[12px] font-mono border transition-[background-color,border-color,color] duration-150 max-w-full ${
                hasArgs ? "cursor-pointer" : "cursor-default"
              } ${
                active
                  ? "bg-[var(--aurora-accent-soft)] border-[var(--aurora-accent-border)] text-[var(--aurora-accent)]"
                  : "bg-[var(--aurora-surface-mute)] border-[var(--aurora-border)] text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] hover:border-[var(--aurora-border-strong)]"
              }`}
            >
              <Icon name="terminal" size={12} className="shrink-0" />
              <span className="truncate">{tc.name || "tool"}</span>
              {hasArgs && <Icon name={active ? "chevron_up" : "chevron_down"} size={11} className="shrink-0" />}
            </button>
          );
        })}
      </div>
      {expandedIdx !== null && toolCalls[expandedIdx] && (
        <div className="rounded-xl bg-[var(--aurora-code-bg)] border border-[var(--aurora-border)] p-3.5 text-[12px] font-mono text-[var(--aurora-fg2)] overflow-x-auto max-h-56">
          <div className="text-[11.5px] font-sans text-[var(--aurora-fg3)] mb-1.5">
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
