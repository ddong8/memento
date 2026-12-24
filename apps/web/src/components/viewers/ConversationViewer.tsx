"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { api, ConversationMessage } from "@/lib/api-client";
import { useI18n, fmt } from "@/lib/i18n";
import { Icon } from "@/components/aurora/Icon";
import { stripHallucinatedSystemMessages } from "@/lib/ask/turns";
import { MediaInspectorProvider, useMediaInspector } from "./MediaInspectorContext";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

const MarkdownViewer = dynamic(() => import("./MarkdownViewer"), {
  ssr: false,
  loading: () => <div className="aurora-skeleton h-4 w-3/4 rounded" aria-hidden="true" />,
});

const MediaInspectorPanel = dynamic(
  () => import("./MediaInspectorPanel").then((m) => m.MediaInspectorPanel),
  { ssr: false }
);

interface Artifact {
  id: string;
  title: string;
  relative_path: string;
  content: string | null;
  file_size_bytes: number;
}

const MSG_VIRTUALIZE_THRESHOLD = 60;
const MSG_VIRTUAL_OVERSCAN = 8;
const MSG_GAP_PX = 16;

function estimateMessageHeight(msg: ConversationMessage): number {
  const role = msg.role || msg.message_type || "unknown";
  if (role === "user") return 110;
  if (role === "tool") return 130;
  const len = msg.content?.length || 0;
  return len > 400 ? 280 : 180;
}

const MeasuredMessageRow = memo(function MeasuredMessageRow({
  index,
  observeRow,
  unobserveRow,
  children,
}: {
  index: number;
  observeRow: (el: HTMLDivElement, index: number) => void;
  unobserveRow: (el: HTMLDivElement) => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    observeRow(el, index);
    return () => unobserveRow(el);
  }, [index, observeRow, unobserveRow]);

  return <div ref={ref}>{children}</div>;
});

function ConversationViewerContent({
  documentId,
  totalMessages,
  artifacts,
}: {
  documentId: string;
  totalMessages: number;
  artifacts?: Artifact[];
}) {
  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const inspector = useMediaInspector();
  const [loadingMore, setLoadingMore] = useState(false);
  const [settledDocId, setSettledDocId] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(true);
  const containerRef = useRef<HTMLDivElement>(null);
  const offsetRef = useRef(0);
  const loadingRef = useRef(false);
  const [measuredHeights, setMeasuredHeights] = useState<ReadonlyMap<number, number>>(() => new Map());
  const pendingHeightsRef = useRef<Map<number, number>>(new Map());
  const heightFlushRafRef = useRef<number>(0);
  const [viewport, setViewport] = useState<{ scrollTop: number; height: number }>({ scrollTop: 0, height: 720 });
  const { t, locale } = useI18n();

  const [prevDocId, setPrevDocId] = useState(documentId);
  if (documentId !== prevDocId) {
    setPrevDocId(documentId);
    setMessages([]);
    setMeasuredHeights(new Map());
    setHasMore(true);
    setViewport((prev) => ({ ...prev, scrollTop: 0 }));
  }

  const loading = loadingMore || settledDocId !== documentId;

  const reportRowHeight = useCallback((index: number, height: number) => {
    const queued = pendingHeightsRef.current.get(index);
    if (queued !== undefined && Math.abs(queued - height) < 4) return;
    pendingHeightsRef.current.set(index, height);
    if (!heightFlushRafRef.current) {
      heightFlushRafRef.current = requestAnimationFrame(() => {
        heightFlushRafRef.current = 0;
        const batch = pendingHeightsRef.current;
        if (batch.size === 0) return;
        const updates = Array.from(batch.entries());
        batch.clear();
        setMeasuredHeights((prev) => {
          let changed = false;
          for (const [idx, h] of updates) {
            const cur = prev.get(idx);
            if (cur === undefined || Math.abs(cur - h) >= 4) {
              changed = true;
              break;
            }
          }
          if (!changed) return prev;
          const next = new Map(prev);
          for (const [idx, h] of updates) {
            const cur = next.get(idx);
            if (cur === undefined || Math.abs(cur - h) >= 4) {
              next.set(idx, h);
            }
          }
          return next;
        });
      });
    }
  }, []);

  const rowIndexMapRef = useRef<Map<Element, number>>(new Map());
  const sharedRowObserverRef = useRef<ResizeObserver | null>(null);
  const reportRowHeightRef = useRef(reportRowHeight);
  useEffect(() => {
    reportRowHeightRef.current = reportRowHeight;
  }, [reportRowHeight]);

  const getSharedRowObserver = useCallback((): ResizeObserver | null => {
    if (typeof ResizeObserver === "undefined") return null;
    if (!sharedRowObserverRef.current) {
      sharedRowObserverRef.current = new ResizeObserver((entries) => {
        for (const entry of entries) {
          const idx = rowIndexMapRef.current.get(entry.target);
          if (idx === undefined) continue;
          const h = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect?.height ?? 0;
          if (h > 10) reportRowHeightRef.current(idx, Math.round(h));
        }
      });
    }
    return sharedRowObserverRef.current;
  }, []);

  const observeRow = useCallback(
    (el: HTMLDivElement, index: number) => {
      const alreadyTracked = rowIndexMapRef.current.has(el);
      rowIndexMapRef.current.set(el, index);
      if (!alreadyTracked) {
        getSharedRowObserver()?.observe(el);
      }
    },
    [getSharedRowObserver],
  );

  const unobserveRow = useCallback((el: HTMLDivElement) => {
    rowIndexMapRef.current.delete(el);
    sharedRowObserverRef.current?.unobserve(el);
  }, []);

  useEffect(() => {
    const map = rowIndexMapRef.current;
    return () => {
      if (heightFlushRafRef.current) cancelAnimationFrame(heightFlushRafRef.current);
      sharedRowObserverRef.current?.disconnect();
      sharedRowObserverRef.current = null;
      map.clear();
    };
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      const h = el.clientHeight || 720;
      setViewport((prev) => (prev.height === h ? prev : { ...prev, height: h }));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const loadMore = async () => {
    if (loadingRef.current || !hasMore) return;
    loadingRef.current = true;
    setLoadingMore(true);
    try {
      const res = await api.getMessages(documentId, offsetRef.current, 50);
      if (res.messages.length > 0) {
        setMessages((prev) => {
          const existingIds = new Set(prev.map((m) => m.id));
          const newMsgs = res.messages.filter((m) => !existingIds.has(m.id));
          return [...prev, ...newMsgs];
        });
        offsetRef.current += res.messages.length;
      }
      setHasMore(offsetRef.current < res.total);
    } catch (e) {
      console.error("Failed to load messages:", e);
    } finally {
      setLoadingMore(false);
      loadingRef.current = false;
    }
  };

  useEffect(() => {
    let alive = true;
    pendingHeightsRef.current.clear();
    offsetRef.current = 0;
    loadingRef.current = true;
    api
      .getMessages(documentId, 0, 50)
      .then((res) => {
        if (!alive) return;
        setMessages(res.messages);
        offsetRef.current = res.messages.length;
        setHasMore(res.messages.length < res.total);
      })
      .catch((e) => {
        if (alive) console.error("Failed to load messages:", e);
      })
      .finally(() => {
        loadingRef.current = false;
        if (alive) setSettledDocId(documentId);
      });
    return () => {
      alive = false;
    };
  }, [documentId]);

  const handleScroll = () => {
    const el = containerRef.current;
    if (!el) return;
    if (messages.length > MSG_VIRTUALIZE_THRESHOLD) {
      const nextTop = el.scrollTop;
      const nextH = el.clientHeight || 720;
      setViewport((prev) =>
        Math.abs(prev.scrollTop - nextTop) < 24 && prev.height === nextH
          ? prev
          : { scrollTop: nextTop, height: nextH },
      );
    }
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 300) {
      loadMore();
    }
  };

  const syncTurnsMedia = inspector?.syncTurnsMedia;
  useEffect(() => {
    if (syncTurnsMedia && messages.length > 0) {
      syncTurnsMedia(messages.map((m) => ({ content: m.content || "", role: m.role })));
    }
  }, [messages, syncTurnsMedia]);

  // Precompute previous user message timestamps in a single O(N) linear pass
  // to eliminate O(N^2) backward scans during message list rendering.
  const prevUserTimestamps = useMemo(() => {
    const arr: (string | null)[] = new Array(messages.length).fill(null);
    let lastUserTs: string | null = null;
    for (let i = 0; i < messages.length; i++) {
      arr[i] = lastUserTs;
      const r = messages[i].role || messages[i].message_type;
      if (r === "user" && !messages[i].content?.startsWith("[Result]")) {
        lastUserTs = messages[i].timestamp || null;
      }
    }
    return arr;
  }, [messages]);

  const virtualWindow = useMemo(() => {
    if (messages.length <= MSG_VIRTUALIZE_THRESHOLD) return null;
    const offsets: number[] = new Array(messages.length);
    const heights: number[] = new Array(messages.length);
    let y = 0;
    for (let i = 0; i < messages.length; i++) {
      offsets[i] = y;
      const h = measuredHeights.get(i) ?? estimateMessageHeight(messages[i]!);
      heights[i] = h;
      y += h + MSG_GAP_PX;
    }
    const totalHeight = y;
    const viewTop = viewport.scrollTop;
    const viewBottom = viewTop + Math.max(viewport.height, 480);
    let lo = 0;
    let hi = messages.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (offsets[mid]! + heights[mid]! < viewTop) lo = mid + 1;
      else hi = mid;
    }
    const startIdx = Math.max(0, lo - MSG_VIRTUAL_OVERSCAN);
    let endIdx = startIdx;
    while (endIdx < messages.length && offsets[endIdx]! <= viewBottom) endIdx++;
    endIdx = Math.min(messages.length, endIdx + MSG_VIRTUAL_OVERSCAN);
    const topSpacer = startIdx > 0 ? offsets[startIdx]! : 0;
    const lastIdx = endIdx - 1;
    const bottomSpacer =
      lastIdx >= 0 ? Math.max(0, totalHeight - (offsets[lastIdx]! + heights[lastIdx]! + MSG_GAP_PX)) : 0;
    return { startIdx, endIdx, topSpacer, bottomSpacer };
  }, [messages, measuredHeights, viewport.scrollTop, viewport.height]);

  return (
    <div className="flex h-[calc(100dvh-8rem)] sm:h-[calc(100dvh-10rem)] md:h-[calc(100dvh-12rem)] min-w-0 overflow-hidden">
      <div
        ref={containerRef}
        onScroll={handleScroll}
        className="ask-center-pane flex-1 min-w-0 h-full overflow-y-auto"
      >
        <div className="ask-gutter-x w-full">
          <div style={{ fontSize: 11, color: "var(--aurora-fg4)", marginBottom: 16, textAlign: "center" }}>
            {fmt(t.conversation.messagesTotal, { total: totalMessages, loaded: messages.length })}
          </div>

          <div
            className="ask-content-column space-y-4 pb-8"
            data-virtualized-messages={virtualWindow ? "true" : undefined}
          >
            {virtualWindow ? (
              <>
                {virtualWindow.topSpacer > 0 && (
                  <div aria-hidden="true" style={{ height: virtualWindow.topSpacer, marginTop: 0 }} />
                )}
                {messages.slice(virtualWindow.startIdx, virtualWindow.endIdx).map((msg, offset) => {
                  const idx = virtualWindow.startIdx + offset;
                  return (
                    <MeasuredMessageRow
                      key={`${msg.id}-${idx}`}
                      index={idx}
                      observeRow={observeRow}
                      unobserveRow={unobserveRow}
                    >
                      <ChatBubble
                        msg={msg}
                        prevUserTimestamp={prevUserTimestamps[idx]}
                        locale={locale}
                        t={t}
                      />
                    </MeasuredMessageRow>
                  );
                })}
                {virtualWindow.bottomSpacer > 0 && (
                  <div aria-hidden="true" style={{ height: virtualWindow.bottomSpacer }} />
                )}
              </>
            ) : (
              messages.map((msg, idx) => (
                <div
                  key={`${msg.id}-${idx}`}
                  style={{
                    contentVisibility: "auto",
                    containIntrinsicSize: msg.role === "user" ? "0 80px" : "0 160px",
                  }}
                >
                  <ChatBubble
                    msg={msg}
                    prevUserTimestamp={prevUserTimestamps[idx]}
                    locale={locale}
                    t={t}
                  />
                </div>
              ))
            )}

            {artifacts && artifacts.length > 0 && !hasMore && (
              <>
                <div style={{ display: "flex", justifyContent: "center" }}>
                  <div
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      padding: "4px 12px",
                      borderRadius: 9999,
                      border: "1px solid var(--aurora-border)",
                      background: "var(--aurora-warn-soft)",
                      color: "var(--aurora-warn)",
                      fontSize: 11,
                      fontWeight: 600,
                    }}
                  >
                    <Icon name="file_text" size={12} /> Brain Artifacts ({artifacts.length})
                  </div>
                </div>
                {artifacts.map((art) => (
                  <ArtifactBubble key={art.id} artifact={art} />
                ))}
              </>
            )}
          </div>

          {loading && (
            <div style={{ textAlign: "center", padding: 12, color: "var(--aurora-fg4)", fontSize: 13 }}>{t.conversation.loadingMore}</div>
          )}
          {!hasMore && messages.length > 0 && (
            <div style={{ textAlign: "center", padding: 12, color: "var(--aurora-fg4)", fontSize: 13 }}>{t.conversation.allLoaded}</div>
          )}
        </div>
      </div>

      {/* 右侧媒体独立视窗（桌面端并列第三栏，平板/手机滑出抽屉） */}
      {inspector?.isOpen && inspector.activeMedia && <MediaInspectorPanel />}
    </div>
  );
}

export default function ConversationViewer(props: {
  documentId: string;
  totalMessages: number;
  artifacts?: Artifact[];
}) {
  return (
    <MediaInspectorProvider>
      <ConversationViewerContent {...props} />
    </MediaInspectorProvider>
  );
}

export const ChatBubble = memo(function ChatBubble({
  msg,
  prevUserTimestamp,
  locale,
  t,
}: {
  msg: ConversationMessage;
  prevUserTimestamp?: string | null;
  locale: string;
  t: ReturnType<typeof useI18n>["t"];
}) {
  let role = msg.role || msg.message_type || "unknown";
  let toolName = msg.tool_name ?? "";
  let toolInput = msg.tool_input ?? "";
  let content = msg.content || "";
  const thinking = msg.thinking?.trim() || "";
  const [expanded, setExpanded] = useState(false);
  const [showThinking, setShowThinking] = useState(false);
  const [copied, setCopied] = useState(false);

  const handleCopy = (text: string, e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (!text) return;
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }).catch((err) => { logWebDiagIfUnexpected("ConversationViewer:handleCopy", err); });
  };

  // Legacy fallback: convert old [Result] / [Tool: ...] messages into tool roles
  if (role === "user" && content.startsWith("[Result]")) {
    role = "tool";
    content = content.replace(/^\[Result\]\s*/, "");
  } else if (role === "assistant" && content.startsWith("[Tool:")) {
    role = "tool";
    const match = content.match(/^\[Tool:\s*([^\]]+)\]\s*([\s\S]*)$/);
    if (match) {
      toolName = toolName || match[1].trim();
      toolInput = toolInput || match[2].trim();
      content = "";
    }
  }

  // Format toolInput: if it's JSON containing "command" (e.g. Bash), extract command cleanly
  let displayInput = toolInput;
  if (toolInput) {
    try {
      const parsed = JSON.parse(toolInput);
      if (typeof parsed === "object" && parsed !== null) {
        if (parsed.command) {
          displayInput = parsed.command;
        } else {
          displayInput = JSON.stringify(parsed, null, 2);
        }
      }
    } catch (err) { logWebDiagIfUnexpected("ConversationViewer:op", err, undefined, { ignoreSyntaxError: true }); }
  }

  // User — right aligned, clean neutral user bubble matching Ask UserBubble.
  // OpenClaw subagent sessions inject a synthetic "user" message at the top
  // that starts with `[Subagent Context]` — it's the parent agent's task
  // dispatch, not a human chat. Render these as a gray "子任务派发" card
  // (centered, muted) so users don't mistake them for their own chat input.
  if (role === "user") {
    const isSubagentDispatch = msg.content.startsWith("[Subagent Context]")
      || msg.content.includes("\n[Subagent Context]");
    if (isSubagentDispatch) {
      const isLong = msg.content.length > 360 || msg.content.split("\n").length > 8;
      return (
        <div style={{ display: "flex", justifyContent: "center", margin: "6px 0" }}>
          <div
            style={{
              maxWidth: "92%",
              minWidth: 0,
              padding: "10px 14px",
              borderRadius: 12,
              background: "var(--aurora-chip)",
              border: "1px dashed var(--aurora-border)",
              fontSize: 12.5,
              lineHeight: 1.5,
              color: "var(--aurora-fg2)",
              wordBreak: "break-word",
              overflowWrap: "anywhere",
            }}
          >
            <div style={{
              fontSize: 10,
              fontWeight: 600,
              color: "var(--aurora-fg4)",
              textTransform: "uppercase",
              letterSpacing: "0.08em",
              marginBottom: 6,
              display: "flex",
              alignItems: "center",
              gap: 6,
            }}>
              <span>{t.conversation.subagentDispatch}</span>
              {msg.timestamp && (
                <span style={{ fontWeight: 400, textTransform: "none", letterSpacing: 0, color: "var(--aurora-fg4)" }}>
                  · {new Date(msg.timestamp).toLocaleString(locale)}
                </span>
              )}
            </div>
            <div className={isLong && !expanded ? "max-h-[220px] overflow-hidden" : ""}>
              <MarkdownViewer content={msg.content} compactText />
            </div>
            {isLong && (
              <button
                type="button"
                onClick={() => setExpanded(!expanded)}
                style={{
                  display: "block",
                  marginTop: 8,
                  paddingTop: 6,
                  width: "100%",
                  textAlign: "left",
                  borderTop: expanded ? "none" : "1px solid var(--aurora-border)",
                  fontSize: 11.5,
                  color: "var(--aurora-accent)",
                  background: "transparent",
                  borderLeft: 0,
                  borderRight: 0,
                  borderBottom: 0,
                  cursor: "pointer",
                }}
              >
                {expanded ? t.conversation.collapse : t.conversation.expandAll}
              </button>
            )}
          </div>
        </div>
      );
    }

    const isLong = msg.content.length > 500 || msg.content.split("\n").length > 10;
    return (
      <div style={{ display: "flex", justifyContent: "flex-end" }}>
        <div className="max-w-[92%] sm:max-w-[78%] min-w-0">
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginBottom: 5, alignItems: "center", padding: "0 4px" }}>
            {msg.timestamp && (
              <span style={{ fontSize: 10.5, color: "var(--aurora-fg4)" }}>
                {new Date(msg.timestamp).toLocaleString(locale)}
              </span>
            )}
            <span style={{ fontSize: 10.5, fontWeight: 600, color: "var(--aurora-accent)" }}>User</span>
          </div>
          <div
            style={{
              padding: "12px 16px",
              borderRadius: "20px 20px 6px 20px",
              background: "var(--aurora-user-bubble)",
              color: "var(--aurora-fg1)",
              border: "1px solid var(--aurora-user-bubble-border)",
              fontSize: 14,
              lineHeight: 1.65,
              letterSpacing: 0,
              wordBreak: "break-word",
              overflowWrap: "anywhere",
              boxShadow: "var(--aurora-bubble-bevel)",
            }}
          >
            <div className={isLong && !expanded ? "max-h-[260px] overflow-hidden" : ""}>
              <MarkdownViewer content={msg.content} />
            </div>
            {isLong && (
              <button
                type="button"
                onClick={() => setExpanded(!expanded)}
                style={{
                  display: "block",
                  marginTop: 8,
                  paddingTop: 6,
                  width: "100%",
                  textAlign: "left",
                  borderTop: expanded ? "none" : "1px solid var(--aurora-border)",
                  fontSize: 11.5,
                  color: "var(--aurora-accent)",
                  background: "transparent",
                  borderLeft: 0,
                  borderRight: 0,
                  borderBottom: 0,
                  cursor: "pointer",
                }}
              >
                {expanded ? t.conversation.collapse : t.conversation.expandAll}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  // Assistant — left aligned, clean solid surface
  if (role === "assistant") {
    const cleanAssistant = stripHallucinatedSystemMessages(msg.content);
    const isLong = cleanAssistant.length > 600 || cleanAssistant.split("\n").length > 14;
    const hasSeparateThinking = Boolean(thinking && thinking !== cleanAssistant.trim());
    let durText: string | null = null;
    if (prevUserTimestamp && msg.timestamp) {
      const diffMs = new Date(msg.timestamp).getTime() - new Date(prevUserTimestamp).getTime();
      if (Number.isFinite(diffMs) && diffMs > 0) {
        const sec = diffMs / 1000;
        if (sec < 60) {
          durText = `${sec < 10 ? sec.toFixed(1) : Math.round(sec)}s`;
        } else {
          const m = Math.floor(sec / 60);
          const s = Math.round(sec % 60);
          durText = s > 0 ? `${m}m ${s}s` : `${m}m`;
        }
      }
    }

    return (
      <div style={{ display: "flex", justifyContent: "flex-start" }}>
        <div className="max-w-[92%] sm:max-w-[78%] min-w-0">
          <div style={{ display: "flex", gap: 8, marginBottom: 5, alignItems: "center", padding: "0 4px" }}>
            <span style={{ fontSize: 10.5, fontWeight: 600, color: "var(--aurora-success)" }}>Assistant</span>
            {msg.timestamp && (
              <span style={{ fontSize: 10.5, color: "var(--aurora-fg4)", fontVariantNumeric: "tabular-nums" }}>
                {new Date(msg.timestamp).toLocaleString(locale)}
              </span>
            )}
            {durText && (
              <span
                style={{
                  fontSize: 10,
                  color: "var(--aurora-fg4)",
                  padding: "0px 5px",
                  borderRadius: 4,
                  background: "var(--aurora-chip)",
                  fontVariantNumeric: "tabular-nums",
                }}
              >
                {locale.startsWith("zh") ? `耗时 ${durText}` : `${durText}`}
              </span>
            )}
          </div>
          <div
            style={{
              padding: "12px 16px",
              borderRadius: "20px 20px 20px 6px",
              background: "var(--aurora-surface-solid)",
              color: "var(--aurora-fg1)",
              fontSize: 14,
              lineHeight: 1.65,
              letterSpacing: 0,
              border: "1px solid var(--aurora-border)",
              boxShadow: "var(--aurora-bubble-bevel)",
            }}
          >
            <div className={isLong && !expanded ? "max-h-[320px] overflow-hidden" : ""}>
              <MarkdownViewer content={cleanAssistant} />
            </div>
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: 12,
                marginTop: 8,
                paddingTop: isLong && !expanded ? 8 : 0,
                borderTop: isLong && !expanded ? "1px solid var(--aurora-border)" : "none",
              }}
            >
              {isLong && (
                <button
                  type="button"
                  onClick={() => setExpanded(!expanded)}
                  style={{ fontSize: 11.5, color: "var(--aurora-accent)", background: "transparent", border: 0, cursor: "pointer", textDecoration: "underline" }}
                >
                  {expanded ? t.conversation.collapse : t.conversation.expandAll}
                </button>
              )}
              {hasSeparateThinking && (
                <button
                  type="button"
                  onClick={() => setShowThinking((v) => !v)}
                  style={{ fontSize: 11.5, color: "var(--aurora-warn)", background: "transparent", border: 0, cursor: "pointer", textDecoration: "underline" }}
                >
                  {showThinking ? t.conversation.hideThinking : t.conversation.showThinking}
                </button>
              )}
            </div>
            {showThinking && hasSeparateThinking && (
              <div
                style={{
                  marginTop: 12,
                  borderRadius: 12,
                  border: "1px solid color-mix(in srgb, var(--aurora-warn) 28%, var(--aurora-border))",
                  background: "var(--aurora-warn-soft)",
                  padding: "10px 12px",
                  color: "var(--aurora-warn)",
                  ...({
                    "--aurora-fg1": "var(--aurora-warn)",
                    "--aurora-fg2": "var(--aurora-warn)",
                  } as React.CSSProperties),
                }}
              >
                <div style={{ marginBottom: 6, fontSize: 10.5, fontWeight: 600, textTransform: "uppercase", letterSpacing: "0.04em", color: "var(--aurora-warn)" }}>
                  {t.conversation.thinking}
                </div>
                <div className="max-w-none">
                  <MarkdownViewer content={thinking} />
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  // Tool use — centered
  if (role === "tool") {
    return (
      <div style={{ display: "flex", justifyContent: "center" }}>
        <div
          style={{
            background: "var(--aurora-chip)",
            border: "1px solid var(--aurora-border)",
            borderRadius: 14,
            padding: "8px 14px",
            fontSize: 12,
            color: "var(--aurora-fg2)",
            maxWidth: "90%",
          }}
        >
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8, color: "var(--aurora-fg3)", marginBottom: displayInput || content ? 6 : 0, flexWrap: "wrap" }}>
            <Icon name="terminal" size={13} style={{ color: "var(--aurora-accent)" }} />
            <span style={{ fontFamily: "var(--font-mono)", fontWeight: 600, fontSize: 11.5 }}>{toolName || "Tool"}</span>
            {msg.status && (
              <span
                style={{
                  fontSize: 10,
                  fontWeight: 600,
                  padding: "1px 6px",
                  borderRadius: 999,
                  background:
                    msg.status === "failed" || (typeof msg.exit_code === "number" && msg.exit_code !== 0)
                      ? "var(--aurora-danger-soft)"
                      : msg.status === "running"
                      ? "var(--aurora-accent-soft)"
                      : "var(--aurora-success-soft)",
                  color:
                    msg.status === "failed" || (typeof msg.exit_code === "number" && msg.exit_code !== 0)
                      ? "var(--aurora-danger)"
                      : msg.status === "running"
                      ? "var(--aurora-accent)"
                      : "var(--aurora-success)",
                  border: `1px solid ${
                    msg.status === "failed" || (typeof msg.exit_code === "number" && msg.exit_code !== 0)
                      ? "color-mix(in srgb, var(--aurora-danger) 28%, transparent)"
                      : msg.status === "running"
                      ? "color-mix(in srgb, var(--aurora-accent) 28%, transparent)"
                      : "color-mix(in srgb, var(--aurora-success) 28%, transparent)"
                  }`,
                }}
              >
                {msg.status === "failed" || (typeof msg.exit_code === "number" && msg.exit_code !== 0)
                  ? (msg.exit_code !== undefined && msg.exit_code !== null ? `exit ${msg.exit_code}` : "failed")
                  : msg.status === "running"
                  ? "running"
                  : (msg.exit_code === 0 ? "exit 0" : "succeeded")}
              </span>
            )}
            {msg.timestamp && (
              <span style={{ fontSize: 10, color: "var(--aurora-fg4)", fontVariantNumeric: "tabular-nums" }}>
                {new Date(msg.timestamp).toLocaleString(locale)}
              </span>
            )}
            <button
              type="button"
              onClick={(e) => handleCopy(content || displayInput || "", e)}
              aria-label={copied ? (locale.startsWith("zh") ? "已复制" : "Copied") : (locale.startsWith("zh") ? "复制内容" : "Copy content")}
              style={{
                marginLeft: "auto",
                background: "transparent",
                border: "none",
                cursor: "pointer",
                padding: "2px 6px",
                borderRadius: 4,
                color: copied ? "var(--aurora-success)" : "var(--aurora-fg4)",
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                fontSize: 10.5,
                transition: "color 0.15s ease",
              }}
            >
              <Icon name={copied ? "check" : "copy"} size={11} />
              <span>{copied ? (locale.startsWith("zh") ? "已复制" : "Copied") : ""}</span>
            </button>
          </div>
          {msg.error && (
            <div
              style={{
                marginTop: 4,
                marginBottom: 6,
                padding: "4px 8px",
                borderRadius: 6,
                background: "var(--aurora-danger-soft)",
                border: "1px solid color-mix(in srgb, var(--aurora-danger) 24%, transparent)",
                fontSize: 11,
                color: "var(--aurora-danger)",
                fontFamily: "var(--font-mono)",
              }}
            >
              {msg.error}
            </div>
          )}
          {displayInput && (
            <pre
              style={{
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
                maxHeight: 180,
                overflow: "hidden",
                background: "var(--aurora-surface-solid)",
                border: "1px solid var(--aurora-border)",
                borderRadius: 8,
                padding: 8,
                fontFamily: "var(--font-mono)",
                fontSize: 11,
                color: "var(--aurora-fg2)",
              }}
            >
              {displayInput}
            </pre>
          )}
          {content && content !== `[${toolName}]` && (
            <div>
              <pre
                style={{
                  marginTop: 4,
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-word",
                  maxHeight: expanded ? "none" : 240,
                  overflow: "hidden",
                  background: "var(--aurora-surface-solid)",
                  border: "1px solid var(--aurora-border)",
                  borderRadius: 8,
                  padding: 8,
                  fontFamily: "var(--font-mono)",
                  fontSize: 11,
                  color: "var(--aurora-fg3)",
                }}
              >
                {content.length > 800 && !expanded ? content.slice(0, 800) + "..." : content}
              </pre>
              {content.length > 800 && (
                <button
                  type="button"
                  onClick={() => setExpanded(!expanded)}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    marginTop: 4,
                    fontSize: 11,
                    color: "var(--aurora-accent)",
                    background: "transparent",
                    border: 0,
                    cursor: "pointer",
                    padding: 0,
                  }}
                >
                  <Icon name={expanded ? "chevron_up" : "chevron_down"} size={12} />
                  <span>{expanded ? t.conversation.collapse : t.conversation.expandAll}</span>
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  // System — centered amber
  return (
    <div style={{ display: "flex", justifyContent: "center" }}>
      <div
        style={{
          background: "var(--aurora-warn-soft)",
          border: "1px solid var(--aurora-border)",
          borderRadius: 12,
          padding: "6px 12px",
          fontSize: 12,
          color: "var(--aurora-warn)",
          maxWidth: "85%",
        }}
      >
        <span style={{ fontWeight: 600 }}>System: </span>
        {msg.content.length > 200 ? msg.content.slice(0, 200) + "..." : msg.content}
      </div>
    </div>
  );
});

function ArtifactBubble({ artifact }: { artifact: Artifact }) {
  const [expanded, setExpanded] = useState(false);
  const { t } = useI18n();
  return (
    <div style={{ display: "flex", justifyContent: "center" }}>
      <div style={{ maxWidth: "90%", width: "100%" }}>
        <div
          style={{
            border: "1px solid var(--aurora-border)",
            borderRadius: 14,
            overflow: "hidden",
            background: "var(--aurora-chip)",
          }}
        >
          <button
            onClick={() => setExpanded(!expanded)}
            style={{
              width: "100%",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              padding: "10px 14px",
              textAlign: "left",
              background: "transparent",
              border: 0,
              cursor: "pointer",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <div
                style={{
                  width: 28, height: 28, borderRadius: 8,
                  background: "var(--aurora-send-bg)",
                  color: "var(--aurora-send-fg)",
                  display: "flex", alignItems: "center", justifyContent: "center",
                }}
              >
                <Icon name="file_text" size={13} />
              </div>
              <span style={{ fontSize: 13, fontWeight: 500, color: "var(--aurora-fg1)", letterSpacing: "-0.01em" }}>
                {artifact.title}
              </span>
              <span style={{ fontSize: 11, color: "var(--aurora-fg4)" }}>
                {(artifact.file_size_bytes / 1024).toFixed(1)}KB
              </span>
            </div>
            <Icon
              name="chevron_down"
              size={14}
              style={{
                color: "var(--aurora-fg4)",
                transform: expanded ? "rotate(180deg)" : "none",
                transition: "transform .15s",
              }}
            />
          </button>
          {expanded && artifact.content && (
            <div
              style={{
                padding: "12px 16px",
                borderTop: "1px solid var(--aurora-border)",
                maxHeight: 400,
                overflowY: "auto",
                background: "var(--aurora-surface-solid)",
              }}
            >
              <MarkdownViewer content={artifact.content} />
            </div>
          )}
          {expanded && !artifact.content && (
            <div
              style={{
                padding: "12px 16px",
                borderTop: "1px solid var(--aurora-border)",
                background: "var(--aurora-surface-solid)",
              }}
            >
              <Link
                href={`/documents/${artifact.id}`}
                style={{ fontSize: 13, color: "var(--aurora-accent)", fontWeight: 500, textDecoration: "none" }}
              >
                {t.common.viewFullDocument}
              </Link>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
