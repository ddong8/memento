"use client";

import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useProgressiveCount } from "@/lib/use-progressive";
import dynamic from "next/dynamic";
import { useParams } from "next/navigation";
import Link from "next/link";
import { authFetch, ConversationMessage } from "@/lib/api-client";
import { sessionsUrl } from "@/lib/session-preview";
import { MoreMessages } from "@/components/viewers/MoreMessages";
import { useI18n } from "@/lib/i18n";
import { ChatBubble } from "@/components/viewers/ConversationViewer";
import { Icon } from "@/components/aurora/Icon";
import { Btn, Glass, Skeleton, TopBar } from "@/components/aurora/primitives";

const MarkdownViewer = dynamic(() => import("@/components/viewers/MarkdownViewer"), {
  ssr: false,
  loading: () => <div className="aurora-skeleton h-4 w-3/4 rounded" aria-hidden="true" />,
});

const ShareModal = dynamic(
  () => import("@/components/ShareModal").then((m) => m.ShareModal),
  { ssr: false }
);

interface Artifact {
  id: string;
  title: string;
  doc_type: string;
  content: string | null;
  file_size_bytes: number;
}

interface Session {
  session_id: string;
  title: string;
  conversation_id: string;
  timestamp: string;
  message_count: number;
  messages: (ConversationMessage & { subagent_name?: string })[];
  /** Only a preview of the messages came; 「展开全部」 fetches the rest */
  truncated?: boolean;
  artifacts: Artifact[];
}

interface ProjectConversationsResponse {
  project: { id: string; slug: string; title: string; source_path: string };
  total_sessions: number;
  sessions: Session[];
}

export default function ProjectTimelinePage() {
  const params = useParams();
  const projectId = params.id as string;
  const { t, locale } = useI18n();
  const dateFmt = locale === "zh-CN" ? "zh-CN" : "en-US";

  const [data, setData] = useState<ProjectConversationsResponse | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [loading, setLoading] = useState(true);
  const [hasMore, setHasMore] = useState(true);
  const [order, setOrder] = useState<"asc" | "desc">("asc");
  const [shareOpen, setShareOpen] = useState(false);
  const offsetRef = useRef(0);

  const [prevProjectId, setPrevProjectId] = useState(projectId);
  if (projectId !== prevProjectId) {
    setPrevProjectId(projectId);
    setData(null);
    setSessions([]);
    setHasMore(true);
    setLoading(true);
  }

  const onWhole = useCallback((conversationId: string, messages: SessionMessage[]) => {
    setSessions((prev) => prev.map((s) => (s.conversation_id === conversationId ? { ...s, messages, truncated: false } : s)));
  }, []);

  const loadMore = async () => {
    setLoading(true);
    try {
      const off = offsetRef.current;
      // 每个会话先带最近（正序时是最早）的一段，「展开全部」再取这个会话的全部消息：内容一条不丢，
      // 首屏不再被一个几千条的长会话拖住（原来一页 880 KB，其中一个会话 840 KB）。
      const res: ProjectConversationsResponse = await authFetch(sessionsUrl(projectId, off, order)).then((r) => r.json());

      if (!data) setData(res);
      setSessions((prev) => [...prev, ...res.sessions]);
      offsetRef.current += res.sessions.length;
      setHasMore(offsetRef.current < res.total_sessions);
    } catch (e) {
      console.error(e);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    offsetRef.current = 0;
    authFetch(sessionsUrl(projectId, 0, order))
      .then((r) => r.json() as Promise<ProjectConversationsResponse>)
      .then((res) => {
        if (cancelled) return;
        setData(res);
        setSessions(res.sessions);
        offsetRef.current = res.sessions.length;
        setHasMore(res.sessions.length < res.total_sessions);
      })
      .catch((e) => {
        if (!cancelled) console.error(e);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, order]);

  const toggleOrder = () => {
    setOrder((prev) => (prev === "asc" ? "desc" : "asc"));
    setSessions([]);
    setHasMore(true);
    setLoading(true);
  };

  if (!data && loading) {
    return (
      <div className="max-w-4xl mx-auto pb-12 space-y-4 py-2" aria-busy="true" aria-label={t.loading}>
        <Skeleton width={160} height={14} radius={6} />
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-2 flex-1 min-w-0">
            <Skeleton width={220} height={24} radius={8} />
            <Skeleton width="68%" height={13} radius={6} />
          </div>
          <div className="flex gap-2">
            <Skeleton width={76} height={32} radius={10} />
            <Skeleton width={92} height={32} radius={10} />
          </div>
        </div>
        {[0, 1, 2].map((i) => (
          <Glass key={i} padding={18} radius={18} className="space-y-3">
            <div className="flex items-center justify-between gap-3">
              <Skeleton width="48%" height={16} radius={6} />
              <Skeleton width={88} height={12} radius={6} />
            </div>
            <Skeleton width="90%" height={13} radius={6} />
            <Skeleton width="72%" height={13} radius={6} />
          </Glass>
        ))}
      </div>
    );
  }

  return (
    <div className="max-w-4xl mx-auto pb-12 overflow-x-hidden">
      <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--aurora-fg4)", marginBottom: 8 }}>
        <Link href="/projects" style={{ color: "var(--aurora-fg4)" }}>{t.projects}</Link>
        <Icon name="chevron_right" size={12} />
        {data?.project && (
          <Link href={`/projects/${data.project.id}`} style={{ color: "var(--aurora-fg4)" }}>
            {data.project.title}
          </Link>
        )}
      </div>
      <TopBar
        keepMobileTitle
        title={data?.project?.title || ""}
        subtitle={
          <span className="block break-all min-w-0">
            {`${data?.project?.source_path || ""} · ${data?.total_sessions || 0}`}
          </span>
        }
        right={
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <Btn variant="glass" size="sm" icon="link" onClick={() => setShareOpen(true)}>
              {t.share.shared}
            </Btn>
            <Btn variant="glass" size="sm" icon={order === "asc" ? "arrow_up" : "arrow_down"}
                 onClick={toggleOrder}>
              {order === "asc" ? t.timeline?.oldToNew || "Oldest first" : t.timeline?.newToOld || "Newest first"}
            </Btn>
          </div>
        }
      />

      {/* Continuous message flow */}
      <div className="space-y-3">
        {sessions.map((session, sIdx) => (
          <SessionMessages
            key={session.session_id || sIdx} session={session} dateFmt={dateFmt} locale={locale} t={t}
            projectId={projectId} order={order} onWhole={onWhole}
          />
        ))}
      </div>

      {hasMore && (
        <div style={{ textAlign: "center", marginTop: 24 }}>
          <Btn variant="glass" size="sm" onClick={() => loadMore()} disabled={loading}>
            {loading ? t.loading : t.timeline.loadMore}
          </Btn>
        </div>
      )}
      {!hasMore && sessions.length > 0 && (
        <div style={{ textAlign: "center", color: "var(--aurora-fg4)", fontSize: 12, marginTop: 20 }}>{t.timeline.allLoaded}</div>
      )}
      {!loading && sessions.length === 0 && (
        <div className="aurora-card" style={{ textAlign: "center", padding: 40, color: "var(--aurora-fg4)", fontSize: 13 }}>{t.timeline.noEvents}</div>
      )}
      {shareOpen && (
        <ShareModal
          open={shareOpen}
          onClose={() => setShareOpen(false)}
          kind="timeline"
          targetId={projectId}
          title={data?.project?.title || ""}
        />
      )}
    </div>
  );
}

type SessionMessage = ConversationMessage & { subagent_name?: string };

const SessionMessages = memo(function SessionMessages({
  session, dateFmt, locale, t, projectId, order, onWhole,
}: {
  session: Session;
  projectId: string;
  order: "asc" | "desc";
  onWhole: (conversationId: string, messages: SessionMessage[]) => void;
  dateFmt: string;
  locale: string;
  t: ReturnType<typeof useI18n>["t"];
}) {
  // Default-collapsed: bigger sessions (>30 messages) hide their bodies until
  // the user clicks the header. Saves React from mounting hundreds of
  // ChatBubble + Markdown components on first paint, especially on phones.
  const [expanded, setExpanded] = useState(session.messages.length <= 30);

  // Pull the first human-typed prompt and the last assistant reply for the
  // collapsed preview — gives the user enough context to decide whether to
  // open the session without rendering everything.
  const firstUserMsg = session.messages.find((m) => m.role === "user" && m.content && !m.content.startsWith("[Result]") && !m.content.startsWith("[Tool:"));
  const lastAssistantMsg = [...session.messages].reverse().find((m) => m.role === "assistant" && m.content && !m.content.startsWith("[Tool:"));

  // Snippet renderer: strip the most common markdown syntax so the preview
  // reads as plain text. Doing real markdown rendering on a 240-char snippet
  // is fragile (block elements eat the line-clamp; truncated mid-syntax
  // looks weird). Quick regex pass is good enough for "is this the session
  // I want to open" decisions.
  const stripMd = (s: string): string => {
    return s
      .replace(/```[\s\S]*?```/g, " ")            // fenced code blocks
      .replace(/`([^`]+)`/g, "$1")                // inline code
      .replace(/!\[[^\]]*\]\([^)]+\)/g, " ")      // images
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")    // links → text
      .replace(/^#+\s+/gm, "")                    // ATX headings
      .replace(/^\s*[-*+]\s+/gm, "")              // bullet markers
      .replace(/^\s*\d+\.\s+/gm, "")              // ordered list markers
      .replace(/^\s*>\s?/gm, "")                  // blockquote markers
      .replace(/\*\*([^*]+)\*\*/g, "$1")          // bold
      .replace(/\*([^*]+)\*/g, "$1")              // italic
      .replace(/__([^_]+)__/g, "$1")              // __bold__
      .replace(/_([^_]+)_/g, "$1")                // _italic_
      .replace(/~~([^~]+)~~/g, "$1")              // strikethrough
      .replace(/\n{2,}/g, " · ")                   // collapse paragraph breaks into a separator
      .replace(/\n/g, " ")                         // collapse single newlines
      .replace(/\s+/g, " ")
      .trim();
  };

  // Group consecutive subagent messages for collapsible rendering
  type MsgItem = { msg: SessionMessage; isSubagent: boolean; subagentName: string };
  const items: MsgItem[] = session.messages.map((m) => ({
    msg: m,
    isSubagent: !!m.subagent_name,
    subagentName: m.subagent_name || "",
  }));

  // Build render groups: consecutive subagent messages → one collapsible block
  type RenderGroup = { type: "msg"; item: MsgItem } | { type: "subagent"; name: string; items: MsgItem[] };
  const groups: RenderGroup[] = [];
  for (const item of items) {
    if (item.isSubagent) {
      const last = groups[groups.length - 1];
      if (last && last.type === "subagent" && last.name === item.subagentName) {
        last.items.push(item);
      } else {
        groups.push({ type: "subagent", name: item.subagentName, items: [item] });
      }
    } else {
      groups.push({ type: "msg", item });
    }
  }
  // An expanded session of thousands of messages is built a slice at a time as the reader scrolls
  const { count: shownGroups, done: allShown, sentinelRef } = useProgressiveCount(groups.length);
  const hidden = session.truncated ? Math.max(session.message_count - session.messages.length, 0) : 0;
  const more = hidden > 0 && (
    <MoreMessages<SessionMessage>
      projectId={projectId} conversationId={session.conversation_id} hidden={hidden}
      order={order} locale={locale} onLoaded={(m) => onWhole(session.conversation_id, m)}
    />
  );

  return (
    <>
      <button
        onClick={() => setExpanded(!expanded)}
        style={{
          display: "flex", alignItems: "center", gap: 10, margin: "24px 0",
          width: "100%", background: "transparent", border: 0, cursor: "pointer",
          padding: 0,
        }}
      >
        <div style={{ flex: 1, borderTop: "1px solid var(--aurora-border)", minWidth: 20 }} />
        <div
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            padding: "4px 12px",
            borderRadius: 9999,
            background: "var(--aurora-chip)",
            color: "var(--aurora-fg3)",
            fontSize: 11,
            maxWidth: "80%",
            flexWrap: "wrap",
            justifyContent: "center",
          }}
        >
          <Icon
            name="chevron_down" size={11}
            style={{ color: "var(--aurora-fg4)", transform: expanded ? "none" : "rotate(-90deg)", transition: "transform .15s" }}
          />
          <span
            style={{
              fontWeight: 600,
              color: "var(--aurora-fg2)",
              overflow: "hidden",
              textOverflow: "ellipsis",
              maxWidth: 180,
              whiteSpace: "nowrap",
            }}
          >
            {session.title}
          </span>
          <span>·</span>
          <span style={{ whiteSpace: "nowrap" }}>{new Date(session.timestamp).toLocaleDateString(dateFmt)}</span>
          {session.message_count > 0 && (<><span>·</span><span>{session.message_count}</span></>)}
        </div>
        <div style={{ flex: 1, borderTop: "1px solid var(--aurora-border)", minWidth: 20 }} />
      </button>

      {!expanded && (firstUserMsg || lastAssistantMsg) && (
        <div className="space-y-4 max-w-3xl mx-auto" style={{ marginBottom: 12 }}>
          {firstUserMsg && (
            <ChatBubble
              msg={{
                id: -1, line_number: -1, role: "user",
                // Truncate first so MarkdownViewer doesn't have to render
                // huge blocks for a preview. ChatBubble's own ">500 chars =
                // collapsed" rule will further trim if needed.
                content: stripMd(firstUserMsg.content).slice(0, 280),
                tool_name: "", tool_input: "", raw_type: "",
                timestamp: firstUserMsg.timestamp ?? null,
              }}
              locale={locale}
              t={t}
            />
          )}
          {lastAssistantMsg && (
            <ChatBubble
              msg={{
                id: -2, line_number: -2, role: "assistant",
                content: stripMd(lastAssistantMsg.content).slice(0, 280),
                tool_name: "", tool_input: "", raw_type: "",
                timestamp: lastAssistantMsg.timestamp ?? null,
              }}
              locale={locale}
              t={t}
            />
          )}
          <div style={{ textAlign: "center", marginTop: 12 }}>
            <button
              onClick={() => setExpanded(true)}
              style={{
                fontSize: 12, color: "var(--aurora-accent)",
                background: "var(--aurora-accent-soft)",
                border: 0, borderRadius: 9999,
                padding: "6px 14px", cursor: "pointer",
              }}
            >
              {t.timeline.expandSession || "展开"} · {session.message_count - 2}
            </button>
          </div>
        </div>
      )}

      {expanded && (
      /* Messages with subagent groups collapsed inline */
      <div className="space-y-4 max-w-3xl mx-auto">
        {order === "desc" && more}
        {(allShown ? groups : groups.slice(0, shownGroups)).map((g, gIdx) => {
          if (g.type === "msg") {
            const m = g.item.msg;
            const cm: ConversationMessage = {
              id: gIdx, line_number: gIdx + 1, role: m.role, content: m.content,
              thinking: m.thinking || null, tool_name: m.tool_name || "",
              tool_input: m.tool_input || "", raw_type: m.raw_type || "",
              timestamp: m.timestamp || null,
            };
            return <ChatBubble key={`${session.session_id}-${gIdx}`} msg={cm} locale={locale} t={t} />;
          }
          // Subagent group — collapsed inline
          return (
            <details
              key={`${session.session_id}-sub-${gIdx}`}
              style={{
                border: "1px solid var(--aurora-border)",
                borderRadius: 14,
                overflow: "hidden",
                background: "var(--aurora-accent-soft)",
              }}
            >
              <summary
                style={{
                  cursor: "pointer",
                  padding: "8px 14px",
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  fontSize: 12,
                  color: "var(--aurora-accent)",
                  fontWeight: 500,
                }}
              >
                <Icon name="layers" size={13} />
                <span style={{ fontWeight: 600 }}>{g.name}</span>
                <span style={{ opacity: 0.7 }}>· {g.items.length}</span>
              </summary>
              <div className="space-y-3" style={{ padding: "12px 8px", borderTop: "1px solid var(--aurora-border)", background: "var(--aurora-surface-solid)" }}>
                {g.items.map((item, iIdx) => {
                  const m = item.msg;
                  const cm: ConversationMessage = {
                    id: iIdx, line_number: iIdx + 1, role: m.role, content: m.content,
                    thinking: m.thinking || null, tool_name: m.tool_name || "",
                    tool_input: m.tool_input || "", raw_type: m.raw_type || "",
                    timestamp: m.timestamp || null,
                  };
                  return <ChatBubble key={`sub-${gIdx}-${iIdx}`} msg={cm} locale={locale} t={t} />;
                })}
              </div>
            </details>
          );
        })}
        {!allShown && (
          <div ref={sentinelRef} style={{ textAlign: "center", color: "var(--aurora-fg4)", fontSize: 12, padding: "16px 0" }}>
            {t.loading}
          </div>
        )}
        {order === "asc" && allShown && more}
      </div>
      )}

      {/* Artifacts inline — only when session expanded, after its last message */}
      {expanded && allShown && session.artifacts.length > 0 && (
        <div className="space-y-2 my-4 max-w-3xl mx-auto">
          {session.artifacts.map((art) => (
            <InlineArtifact key={art.id} artifact={art} />
          ))}
        </div>
      )}
    </>
  );
});

function InlineArtifact({ artifact }: { artifact: Artifact }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div style={{ display: "flex", justifyContent: "center" }}>
      <div style={{ maxWidth: "85%", width: "100%" }}>
        <div
          style={{
            border: "1px solid var(--aurora-border)",
            borderRadius: 14,
            overflow: "hidden",
            background: "var(--aurora-accent-soft)",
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
                  display: "flex", alignItems: "center", justifyContent: "center",
                }}
              >
                <Icon name="file_text" size={13} style={{ color: "var(--aurora-send-fg)" }} />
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
        </div>
      </div>
    </div>
  );
}
