"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useParams } from "next/navigation";
import Link from "next/link";
import { getApiBase, authFetch, ConversationMessage, type DailyTokenUsage } from "@/lib/api-client";
import { logWebDiag } from "@/lib/diag-log";
import { useI18n, fmt } from "@/lib/i18n";
import { computeTokenCacheHitPct, formatTokenCompact, formatTokenReadable } from "@/lib/token-format";
import { ChatBubble } from "@/components/viewers/ConversationViewer";
import { Icon, ToolGlyph } from "@/components/aurora/Icon";
import { Btn, Chip, Glass, TopBar, SectionLabel, Skeleton } from "@/components/aurora/primitives";
import { alertDialog } from "@/components/ui/ConfirmDialog";

const MarkdownViewer = dynamic(
  () => import("@/components/viewers/MarkdownViewer"),
  { ssr: false }
);

const ShareModal = dynamic(
  () => import("@/components/ShareModal").then((m) => m.ShareModal),
  { ssr: false }
);

type I18nT = ReturnType<typeof useI18n>["t"];

interface DailySummary { title?: string; summary?: string }
interface DailyConversation {
  id: string; tool_id: string; content_type: string; title: string;
  user_messages: number; assistant_messages: number;
}
interface DailyKeyChange { id: string; category: string; title: string }
interface DailyOverview {
  conversations?: DailyConversation[];
  key_changes?: DailyKeyChange[];
  tool_stats?: Record<string, number>;
}
interface DailyDetail {
  total_messages?: number;
  token_usage?: DailyTokenUsage;
  overview?: DailyOverview;
  summaries?: DailySummary[];
}

interface RawDailyMessage {
  role: string | null;
  content: string;
  timestamp: string | null;
  conversation_title?: string;
  tool_id?: string;
}

export default function DailyDetailPage() {
  const params = useParams();
  const dateStr = params.date as string;
  return <DailyDetailInner key={dateStr} dateStr={dateStr} />;
}

function DailyDetailInner({ dateStr }: { dateStr: string }) {
  const [data, setData] = useState<DailyDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [generating, setGenerating] = useState(false);
  const [aiSummary, setAiSummary] = useState<string | null>(null);
  const [shareOpen, setShareOpen] = useState(false);
  const { t, locale } = useI18n();
  const isZh = locale.startsWith("zh");

  useEffect(() => {
    const ctrl = new AbortController();
    const tz = new Date().getTimezoneOffset();
    authFetch(`${getApiBase()}/api/daily/${encodeURIComponent(dateStr)}?tz_offset=${tz}`, {
      signal: ctrl.signal,
    })
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return (await r.json()) as DailyDetail;
      })
      .then((d: DailyDetail) => {
        if (ctrl.signal.aborted) return;
        setLoadError(null);
        setData(d);
        // summary title is produced server-side by the AI summary pipeline; match any title that
        // contains a known marker. The English pipeline emits "AI Daily Summary", Chinese "AI 日报".
        const existing = d.summaries?.find((s) => !!s.title && /AI\s*(?:\u65e5\u62a5|Daily)/i.test(s.title));
        setAiSummary(existing?.summary ?? null);
      })
      .catch((err: unknown) => {
        if (ctrl.signal.aborted) return;
        setLoadError(err instanceof Error ? err.message : String(err));
      });
    return () => ctrl.abort();
  }, [dateStr, reloadNonce]);

  const handleRetry = () => {
    setLoadError(null);
    setData(null);
    setAiSummary(null);
    setReloadNonce((n) => n + 1);
  };

  const handleGenerate = async () => {
    setGenerating(true);
    try {
      const res = await authFetch(`${getApiBase()}/api/daily/${encodeURIComponent(dateStr)}/generate-summary`, { method: "POST" });
      if (res.ok) {
        const result = await res.json();
        setAiSummary(result.summary);
      } else {
        await alertDialog({ title: "生成日报失败", message: t.daily.generateFailed, tone: "danger" });
      }
    } catch {
      await alertDialog({ title: "生成日报失败", message: t.daily.generateFailed, tone: "danger" });
    }
    finally { setGenerating(false); }
  };

  if (loadError && !data) {
    return (
      <div className="max-w-4xl mx-auto py-10" role="alert">
        <Glass padding={28} radius={20} className="max-w-md mx-auto text-center space-y-3">
          <div
            className="w-11 h-11 rounded-2xl mx-auto flex items-center justify-center"
            style={{ background: "var(--aurora-danger-soft)", color: "var(--aurora-danger)" }}
          >
            <Icon name="alert" size={20} />
          </div>
          <div className="text-[15px] font-semibold" style={{ color: "var(--aurora-fg1)" }}>
            {isZh ? "日报详情加载失败" : "Unable to load daily report"}
          </div>
          <p className="text-[13px] leading-relaxed" style={{ color: "var(--aurora-fg3)" }}>
            {isZh
              ? `请检查网络连接或稍后重试。（${loadError}）`
              : `Please check your connection and try again. (${loadError})`}
          </p>
          <div className="pt-1 flex justify-center">
            <Btn size="sm" icon="refresh" onClick={handleRetry}>
              {isZh ? "重新加载" : "Retry"}
            </Btn>
          </div>
        </Glass>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="max-w-4xl mx-auto pb-12 space-y-4">
        <div className="flex items-center justify-between gap-3 py-2">
          <div className="space-y-2">
            <Skeleton width={160} height={24} />
            <Skeleton width={240} height={14} />
          </div>
          <div className="flex gap-2">
            <Skeleton width={76} height={32} radius={10} />
            <Skeleton width={96} height={32} radius={10} />
          </div>
        </div>
        <Skeleton width="100%" height={180} radius={22} />
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <Skeleton width="100%" height={200} radius={20} />
          <Skeleton width="100%" height={200} radius={20} />
        </div>
      </div>
    );
  }

  const overview = data.overview || {};
  const conversations = overview.conversations || [];
  const keyChanges = overview.key_changes || [];
  const toolStats = overview.tool_stats || {};
  const tokenUsage = data.token_usage;
  const hasTokenUsage = Boolean(tokenUsage && tokenUsage.total_tokens > 0);
  const cacheHitPct = hasTokenUsage
    ? computeTokenCacheHitPct(tokenUsage!.input_tokens, tokenUsage!.cache_read_tokens, tokenUsage!.cache_write_tokens)
    : null;
  const baseSubtitle = fmt(t.daily.subtitle, {
    conversations: conversations.length,
    tools: Object.keys(toolStats).length,
    messages: data.total_messages || 0,
  });

  return (
    <div className="max-w-4xl mx-auto pb-12">
      <TopBar
        keepMobileTitle
        title={dateStr}
        subtitle={
          hasTokenUsage
            ? `${baseSubtitle} · ${formatTokenReadable(tokenUsage!.total_tokens, locale)} Token`
            : baseSubtitle
        }
        right={
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <Btn variant="glass" size="sm" icon="link" onClick={() => setShareOpen(true)}>
              {t.share.shared}
            </Btn>
            <Btn size="sm" onClick={handleGenerate} disabled={generating} icon="sparkles">
              {generating ? t.daily.generating : aiSummary ? t.daily.regenerate : t.daily.generate}
            </Btn>
          </div>
        }
      />
      {shareOpen && (
        <ShareModal
          open={shareOpen}
          onClose={() => setShareOpen(false)}
          kind="daily"
          targetId={dateStr}
          title={dateStr}
        />
      )}

      {aiSummary && (
        <Glass padding={22} radius={22} style={{ marginBottom: 18 }}>
          <div>
            <Chip tone="accent" icon="sparkles" style={{ marginBottom: 10 }}>{t.daily.aiSummaryChip}</Chip>
            <div className="max-w-none">
              <MarkdownViewer content={aiSummary} />
            </div>
          </div>
        </Glass>
      )}

      {hasTokenUsage && tokenUsage && (
        <Glass padding={18} radius={20} style={{ marginBottom: 18 }}>
          <div className="flex flex-wrap items-baseline justify-between gap-2 mb-3">
            <SectionLabel style={{ margin: 0 }}>{t.daily.dailyTokenUsage}</SectionLabel>
            <div className="flex items-center gap-2 text-[12px] text-[var(--aurora-fg3)] [font-variant-numeric:tabular-nums]">
              <span>{fmt(t.daily.tokenCalls, { count: tokenUsage.calls.toLocaleString() })}</span>
              {cacheHitPct !== null && (
                <>
                  <span>·</span>
                  <span style={{ color: "var(--aurora-accent)", fontWeight: 500 }}>
                    {fmt(t.daily.cacheHitRate, { pct: cacheHitPct })}
                  </span>
                </>
              )}
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 mb-3">
            <div className="rounded-xl bg-[var(--aurora-bg-grouped)] border border-[var(--aurora-border)] px-3 py-2.5 col-span-2 sm:col-span-1">
              <div className="text-[11px] text-[var(--aurora-fg3)]">Token</div>
              <div className="text-[18px] font-semibold text-[var(--aurora-fg1)] mt-0.5 [font-variant-numeric:tabular-nums]">
                {formatTokenReadable(tokenUsage.total_tokens, locale)}
              </div>
            </div>
            <div className="rounded-xl bg-[var(--aurora-bg-grouped)] border border-[var(--aurora-border)] px-3 py-2.5">
              <div className="text-[11px] text-[var(--aurora-fg3)]">{t.daily.tokenCacheRead}</div>
              <div className="text-[15px] font-semibold text-[var(--aurora-fg1)] mt-0.5 [font-variant-numeric:tabular-nums]">
                {formatTokenReadable(tokenUsage.cache_read_tokens, locale)}
              </div>
            </div>
            <div className="rounded-xl bg-[var(--aurora-bg-grouped)] border border-[var(--aurora-border)] px-3 py-2.5">
              <div className="text-[11px] text-[var(--aurora-fg3)]">{t.daily.tokenInput}</div>
              <div className="text-[15px] font-semibold text-[var(--aurora-fg1)] mt-0.5 [font-variant-numeric:tabular-nums]">
                {formatTokenReadable(tokenUsage.input_tokens, locale)}
              </div>
            </div>
            <div className="rounded-xl bg-[var(--aurora-bg-grouped)] border border-[var(--aurora-border)] px-3 py-2.5">
              <div className="text-[11px] text-[var(--aurora-fg3)]">{t.daily.tokenCacheWrite}</div>
              <div className="text-[15px] font-semibold text-[var(--aurora-fg1)] mt-0.5 [font-variant-numeric:tabular-nums]">
                {formatTokenReadable(tokenUsage.cache_write_tokens, locale)}
              </div>
            </div>
            <div className="rounded-xl bg-[var(--aurora-bg-grouped)] border border-[var(--aurora-border)] px-3 py-2.5">
              <div className="text-[11px] text-[var(--aurora-fg3)]">{t.daily.tokenOutput}</div>
              <div className="text-[15px] font-semibold text-[var(--aurora-fg1)] mt-0.5 [font-variant-numeric:tabular-nums]">
                {formatTokenReadable(tokenUsage.output_tokens, locale)}
              </div>
            </div>
          </div>

          {tokenUsage.by_model.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              <span className="text-[11px] text-[var(--aurora-fg3)] mr-1">{t.daily.topModels}:</span>
              {tokenUsage.by_model.slice(0, 6).map((m) => (
                <span
                  key={`${m.tool_id}:${m.model}`}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11.5px] bg-[var(--aurora-chip)] border border-[var(--aurora-border)] text-[var(--aurora-fg2)] [font-variant-numeric:tabular-nums]"
                >
                  <ToolGlyph id={m.tool_id} size={13} />
                  <span className="font-mono truncate max-w-[160px]">{m.model}</span>
                  <span className="font-semibold text-[var(--aurora-fg1)]">{formatTokenCompact(m.total_tokens)}</span>
                </span>
              ))}
            </div>
          )}
        </Glass>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4" style={{ marginBottom: 18 }}>
        <Glass padding={18} radius={20}>
          <SectionLabel style={{ margin: "0 0 12px" }}>{t.daily.toolUsage}</SectionLabel>
          {Object.keys(toolStats).length === 0 ? (
            <p style={{ fontSize: 12, color: "var(--aurora-fg4)" }}>{t.daily.noToolMessages}</p>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {Object.entries(toolStats).sort(([, a], [, b]) => (b as number) - (a as number)).map(([tid, count]) => {
                const toolTok = tokenUsage?.by_tool?.[tid]?.total_tokens ?? 0;
                return (
                  <div key={tid} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                      <ToolGlyph id={tid} size={22} />
                      <span style={{ fontSize: 13, color: "var(--aurora-fg1)", textTransform: "capitalize" }}>
                        {tid.replace("_", " ")}
                      </span>
                    </div>
                    <div className="flex items-baseline gap-2 shrink-0 [font-variant-numeric:tabular-nums]">
                      {toolTok > 0 && (
                        <span className="text-[11.5px] font-mono text-[var(--aurora-fg3)]">
                          {formatTokenCompact(toolTok)} tok
                        </span>
                      )}
                      <span style={{ fontSize: 13, fontWeight: 600, color: "var(--aurora-fg1)" }}>{count as number}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </Glass>

        <Glass padding={18} radius={20}>
          <SectionLabel style={{ margin: "0 0 12px" }}>{fmt(t.daily.conversationsHeader, { count: conversations.length })}</SectionLabel>
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            {conversations.length === 0 && (
              <p style={{ fontSize: 12, color: "var(--aurora-fg4)" }}>{t.daily.noConversations}</p>
            )}
            {conversations.slice(0, 30).map((c: { id: string; tool_id: string; content_type: string; title: string; user_messages: number; assistant_messages: number }) => (
              <Link key={c.id} href={c.content_type === "jsonl" ? `/conversations/${c.id}` : `/documents/${c.id}`}
                style={{
                  display: "flex", alignItems: "center", gap: 10,
                  padding: "6px 8px", borderRadius: 10,
                  textDecoration: "none", color: "var(--aurora-fg1)",
                }}>
                <ToolGlyph id={c.tool_id} size={20} />
                <span style={{ flex: 1, fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {c.title}
                </span>
                <span style={{ fontSize: 11, color: "var(--aurora-fg4)" }}>
                  {(c.user_messages || 0) + (c.assistant_messages || 0)}
                </span>
              </Link>
            ))}
            {conversations.length > 30 && (
              <p style={{ fontSize: 11, color: "var(--aurora-fg4)", padding: "4px 8px" }}>
                {fmt(t.daily.moreItems, { count: conversations.length - 30 })}
              </p>
            )}
          </div>
        </Glass>
      </div>

      {keyChanges.length > 0 && (
        <Glass padding={18} radius={20} style={{ marginBottom: 18 }}>
          <SectionLabel style={{ margin: "0 0 12px" }}>{fmt(t.daily.keyChanges, { count: keyChanges.length })}</SectionLabel>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1">
            {keyChanges.slice(0, 20).map((c: { id: string; category: string; title: string }) => (
              <Link key={c.id} href={`/documents/${c.id}`}
                style={{
                  display: "flex", alignItems: "center", gap: 8, padding: "6px 8px",
                  borderRadius: 8, textDecoration: "none",
                  color: "var(--aurora-fg1)",
                }}>
                <Chip>{c.category}</Chip>
                <span style={{ fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {c.title}
                </span>
              </Link>
            ))}
          </div>
        </Glass>
      )}

      {/* Daily conversation flow */}
      <DailyConversationFlow dateStr={dateStr} t={t} locale={locale} />

    </div>
  );
}

function DailyConversationFlow({ dateStr, t, locale }: { dateStr: string; t: I18nT; locale: string }) {
  const [messages, setMessages] = useState<RawDailyMessage[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [visibleCount, setVisibleCount] = useState(40);
  const flowAbortRef = useRef<AbortController | null>(null);
  const PAGE_SIZE = 200;
  const BATCH_STEP = 40;

  useEffect(() => {
    return () => {
      flowAbortRef.current?.abort();
    };
  }, []);

  const loadMessages = async (append = false) => {
    flowAbortRef.current?.abort();
    const ctrl = new AbortController();
    flowAbortRef.current = ctrl;
    setLoading(true);
    try {
      const currentOffset = append ? messages.length : 0;
      const tz = new Date().getTimezoneOffset();
      const res = await authFetch(
        `${getApiBase()}/api/daily/${encodeURIComponent(dateStr)}/messages?offset=${currentOffset}&limit=${PAGE_SIZE}&tz_offset=${tz}`,
        { signal: ctrl.signal },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (ctrl.signal.aborted) return;
      const newMsgs = Array.isArray(data?.messages) ? data.messages : [];
      if (append) {
        setMessages((prev) => [...prev, ...newMsgs]);
        setVisibleCount((prev) => prev + BATCH_STEP);
      } else {
        setMessages(newMsgs);
        setVisibleCount(BATCH_STEP);
      }
      setTotal(data.total || 0);
      setHasMore(currentOffset + newMsgs.length < (data.total || 0));
      setLoaded(true);
    } catch (err) {
      if (ctrl.signal.aborted) return;
      logWebDiag("daily.load_messages_failed", err, { dateStr, append });
    }
    finally {
      if (!ctrl.signal.aborted) setLoading(false);
    }
  };

  // Convert to ChatBubble format with useMemo to avoid re-allocating on unrelated renders
  const chatMessages: ConversationMessage[] = useMemo(
    () =>
      messages.map((m, idx) => ({
        id: idx,
        line_number: idx + 1,
        role: m.role,
        content: m.content,
        thinking: null,
        tool_name: "",
        tool_input: "",
        raw_type: "",
        timestamp: m.timestamp,
      })),
    [messages],
  );

  const visibleMessages = useMemo(
    () => chatMessages.slice(0, visibleCount),
    [chatMessages, visibleCount],
  );
  const hasBufferedMore = visibleCount < messages.length;
  const showLoadMore = hasBufferedMore || hasMore;

  const handleLoadMore = () => {
    if (hasBufferedMore) {
      setVisibleCount((prev) => prev + BATCH_STEP);
    } else if (hasMore) {
      void loadMessages(true);
    }
  };

  return (
    <div style={{ marginBottom: 18 }}>
      {!loaded ? (
        <Btn variant="glass" onClick={() => loadMessages()} disabled={loading} icon="message" style={{ width: "100%", justifyContent: "center" }}>
          {loading ? t.loading : t.daily.expandFlow}
        </Btn>
      ) : (
        <Glass padding={18} radius={20}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
            <h3 style={{ fontSize: 12, fontWeight: 600, color: "var(--aurora-fg3)", textTransform: "uppercase", letterSpacing: "0.04em" }}>
              {fmt(t.daily.flowHeader, { count: total })}
            </h3>
            <button
              onClick={() => setLoaded(false)}
              style={{ fontSize: 11, color: "var(--aurora-fg4)", background: "transparent", border: 0, cursor: "pointer" }}
            >
              {t.daily.collapse}
            </button>
          </div>
          <div className="space-y-3 max-w-3xl mx-auto">
            {visibleMessages.map((msg, idx) => {
              const raw = messages[idx];
              const convTitle = raw?.conversation_title || "";
              const prevTitle = idx > 0 ? (messages[idx - 1]?.conversation_title || "") : "";
              const toolId = raw?.tool_id || "";
              const showHeader = Boolean(convTitle && convTitle !== prevTitle);
              return (
                <div
                  key={idx}
                  style={{
                    contentVisibility: "auto",
                    containIntrinsicSize: "0 80px",
                  }}
                >
                  {showHeader && (
                    <div style={{ display: "flex", alignItems: "center", gap: 10, margin: "12px 0" }}>
                      <div style={{ flex: 1, borderTop: "1px solid var(--aurora-border)" }} />
                      <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "3px 10px", borderRadius: 9999, background: "var(--aurora-chip)", color: "var(--aurora-fg3)", fontSize: 11 }}>
                        <ToolGlyph id={toolId} size={16} />
                        <span>{convTitle}</span>
                      </div>
                      <div style={{ flex: 1, borderTop: "1px solid var(--aurora-border)" }} />
                    </div>
                  )}
                  <ChatBubble msg={msg} locale={locale} t={t} />
                </div>
              );
            })}
            {messages.length === 0 && (
              <p style={{ textAlign: "center", color: "var(--aurora-fg4)", fontSize: 13, padding: 16 }}>
                {t.daily.noMessages}
              </p>
            )}
            {showLoadMore && (
              <div style={{ textAlign: "center", padding: 12 }}>
                <Btn variant="ghost" size="sm" onClick={handleLoadMore} disabled={loading}>
                  {loading
                    ? t.loading
                    : fmt(t.daily.loadMore, {
                        loaded: Math.min(visibleCount, messages.length),
                        total: Math.max(total, messages.length),
                      })}
                </Btn>
              </div>
            )}
          </div>
        </Glass>
      )}
    </div>
  );
}

