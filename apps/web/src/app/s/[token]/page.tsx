"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { SiWechat } from "@/components/icons/BrandIcons";
import { getApiBase } from "@/lib/api-client";
import { useI18n } from "@/lib/i18n";
import { INLINE_VIDEO_ATTRS, appendIosFirstFrameHash, applyInlineVideoAttributes } from "@/lib/video-compat";
import { useTheme } from "@/lib/theme-context";
import { Btn, Chip } from "@/components/aurora/primitives";
import { Icon, type IconName } from "@/components/aurora/Icon";
import { MementoMark } from "@/components/aurora/MementoMark";
import { ChatBubble } from "@/components/viewers/ConversationViewer";
import MarkdownViewer from "@/components/viewers/MarkdownViewer";
import { applyMediaSessionMetadata } from "@/components/viewers/media-session";
import { showInAppToast } from "@/lib/native-notify";
import { shareMediaFile, shareLinkToWeChat, getShareToWeChatLabel } from "@/lib/media-share";
import {
  buildConversationOutline,
  buildSharedConversationsMarkdown,
  buildSharedDownloadUrl,
  formatByteSize,
  formatToolDisplayName,
  inferAttachmentCategory,
  normalizeSharedSources,
  resolveSharedMediaUrl,
  sanitizeExportFilename,
  type SharedAttachment,
} from "@/lib/share-export";

interface ShareMeta {
  kind: "timeline" | "daily" | "memory" | "conversation";
  target_id: string;
  title: string | null;
  owner_name: string;
  expires_at: string | null;
  created_at: string;
  view_count: number;
  directed: boolean;
}

export interface SharedTurn {
  role: string;
  content: string;
  images?: string[];
  attachments?: SharedAttachment[];
  thinking?: string | null;
  toolCalls?: Array<{
    name?: string;
    args?: unknown;
    result?: unknown;
  }>;
  sources?: unknown[];
  created_at?: string | null;
}

export interface SharedConversationItem {
  id: string;
  title: string;
  type: "ask" | "collected";
  tool_id?: string;
  created_at: string | null;
  updated_at?: string | null;
  message_count?: number;
  is_partial?: boolean;
  total_original_messages?: number;
  turns: SharedTurn[];
}

export interface ConversationShareData {
  total_conversations: number;
  conversations: SharedConversationItem[];
}

type ShareData =
  | { kind: "timeline"; data: TimelineData }
  | { kind: "daily"; data: DailyData }
  | { kind: "memory"; data: MemoryData }
  | { kind: "conversation"; data: ConversationShareData };

interface SessionMessage {
  role: string;
  content: string;
  thinking?: string | null;
  tool_name?: string;
  tool_input?: string;
  timestamp?: string | null;
}
interface SessionArtifact {
  id: string;
  title: string;
  doc_type: string;
  content: string | null;
}
interface Session {
  session_id: string;
  title: string;
  conversation_id: string;
  timestamp: string;
  message_count: number;
  messages: SessionMessage[];
  artifacts: SessionArtifact[];
  truncated?: boolean;
}
interface TimelineData {
  project: { id: string; title: string; source_path: string };
  total_sessions: number;
  sessions: Session[];
}
interface DailyConv {
  id: string;
  tool_id: string;
  title: string;
  user_messages: number;
  assistant_messages: number;
}
interface DailyData {
  date: string;
  total_messages: number;
  overview: {
    conversations: DailyConv[];
    tool_stats: Record<string, number>;
  };
  summaries: Array<{
    id: string;
    tool_id: string | null;
    title: string;
    summary: string;
  }>;
}
interface MemoryNode {
  id: string;
  name: string;
  type: string;
  summary: string | null;
}
interface MemoryEdge {
  source: string;
  target: string;
  type: string;
  strength: number;
}
interface MemoryData {
  nodes: MemoryNode[];
  edges: MemoryEdge[];
  total_entities: number;
  total_relations: number;
}

type ErrState = "not_found" | "expired" | "revoked" | "load_failed" | "login_required" | "forbidden" | null;

function shareFetch(url: string): Promise<Response> {
  // Plain fetch + bearer if available. Bypasses authFetch's auto-redirect on
  // 401 so /s/<token> renders its own sign-in card preserving the return path.
  const headers: Record<string, string> = {};
  if (typeof window !== "undefined") {
    const token = localStorage.getItem("dr_token");
    if (token) headers["Authorization"] = `Bearer ${token}`;
  }
  return fetch(url, { headers });
}

async function copyTextSafe(text: string): Promise<boolean> {
  if (!text) return false;
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fallback
    }
  }
  if (typeof document !== "undefined") {
    try {
      const el = document.createElement("textarea");
      el.value = text;
      el.setAttribute("readonly", "");
      el.style.position = "fixed";
      el.style.left = "-9999px";
      document.body.appendChild(el);
      el.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(el);
      return ok;
    } catch {
      return false;
    }
  }
  return false;
}

function formatDateReadable(iso: string | null | undefined, locale: string): string {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleDateString(locale, { year: "numeric", month: "short", day: "numeric" });
  } catch {
    return "";
  }
}

function formatTimeReadable(iso: string | null | undefined, locale: string): string {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

export default function PublicSharePage() {
  const params = useParams();
  const token = params.token as string;
  const { t, locale } = useI18n();
  const { theme, toggleTheme } = useTheme();
  const [meta, setMeta] = useState<ShareMeta | null>(null);
  const [payload, setPayload] = useState<ShareData | null>(null);
  const [error, setError] = useState<ErrState>(null);
  const [copiedAll, setCopiedAll] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [showBackTop, setShowBackTop] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<{ src: string; name: string } | null>(null);
  const isZh = locale.startsWith("zh");

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const r = await shareFetch(`${getApiBase()}/api/share/public/${token}`);
        if (r.status === 401) { if (alive) setError("login_required"); return; }
        if (r.status === 403) { if (alive) setError("forbidden"); return; }
        if (r.status === 404) { if (alive) setError("not_found"); return; }
        if (r.status === 410) {
          const d = await r.json().catch(() => ({}));
          if (alive) setError(d.detail === "expired" ? "expired" : "revoked");
          return;
        }
        if (!r.ok) { if (alive) setError("load_failed"); return; }
        const m: ShareMeta = await r.json();
        if (!alive) return;
        setMeta(m);

        const r2 = await shareFetch(`${getApiBase()}/api/share/public/${token}/data`);
        if (!r2.ok) { if (alive) setError("load_failed"); return; }
        const d2: ShareData = await r2.json();
        if (alive) setPayload(d2);
      } catch {
        if (alive) setError("load_failed");
      }
    })();
    return () => { alive = false; };
  }, [token]);

  useEffect(() => {
    if (!meta) return;
    const titleText = (meta.title || "").trim() || (isZh ? "对话分享" : "Shared conversation");
    document.title = `${titleText} · Memento`;
  }, [meta, isZh]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onScroll = () => setShowBackTop(window.scrollY > 560);
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  useEffect(() => {
    if (!lightboxImage) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setLightboxImage(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lightboxImage]);

  const displayTitle = useMemo(() => {
    if (!meta) return "";
    if (meta.title && meta.title.trim()) return meta.title.trim();
    if (payload?.kind === "conversation" && payload.data.conversations[0]?.title) {
      return payload.data.conversations[0].title;
    }
    return meta.target_id;
  }, [meta, payload]);

  const handleCopyLink = useCallback(async () => {
    const shareUrl = typeof window !== "undefined" ? window.location.href : "";
    if (!shareUrl) return;
    const res = await shareLinkToWeChat({ title: displayTitle || "Memento", url: shareUrl });
    if (res.ok && (res.channel === "clipboard" || res.channel === "desktop-wechat")) {
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 2000);
    }
  }, [displayTitle]);

  const handleCopyFullMarkdown = useCallback(async () => {
    if (!payload || payload.kind !== "conversation" || !meta) return;
    const md = buildSharedConversationsMarkdown(displayTitle, payload.data.conversations, meta.owner_name);
    const ok = await copyTextSafe(md);
    if (ok) {
      setCopiedAll(true);
      showInAppToast(isZh ? "已复制全文 Markdown" : "Full Markdown copied", displayTitle);
      setTimeout(() => setCopiedAll(false), 2000);
    }
  }, [payload, meta, displayTitle, isZh]);

  const handleDownloadMarkdown = useCallback(() => {
    if (!payload || payload.kind !== "conversation" || !meta) return;
    const md = buildSharedConversationsMarkdown(displayTitle, payload.data.conversations, meta.owner_name);
    const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = blobUrl;
    a.download = sanitizeExportFilename(displayTitle, "md");
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(blobUrl), 1500);
    showInAppToast(isZh ? "已导出 Markdown 文档" : "Exported Markdown", sanitizeExportFilename(displayTitle, "md"));
  }, [payload, meta, displayTitle, isZh]);

  if (error === "login_required") {
    const next = typeof window !== "undefined"
      ? `${window.location.pathname}${window.location.search}`
      : `/s/${token}`;
    return (
      <ShareStateShell
        icon="lock"
        title={isZh ? "定向加密分享" : "Private shared link"}
        description={t.share.directedHint}
        action={
          <Link href={`/auth/login?next=${encodeURIComponent(next)}`} style={{ textDecoration: "none" }}>
            <Btn size="sm" icon="arrow_right">{t.login}</Btn>
          </Link>
        }
      />
    );
  }

  if (error === "expired") {
    return (
      <ShareStateShell
        icon="clock"
        title={isZh ? "分享链接已过期" : "Share link expired"}
        description={t.share.expiredNotice}
      />
    );
  }

  if (error === "not_found" || error === "revoked" || error === "forbidden") {
    return (
      <ShareStateShell
        icon="alert"
        title={isZh ? "无法查看此分享" : "Share unavailable"}
        description={t.share.revokedNotice}
      />
    );
  }

  if (error === "load_failed") {
    return (
      <ShareStateShell
        icon="alert"
        title={isZh ? "加载分享内容失败" : "Failed to load shared content"}
        description={isZh ? "网络波动或服务暂时不可用，请刷新页面重试。" : "Network error. Please refresh and try again."}
        action={
          <Btn size="sm" onClick={() => window.location.reload()}>
            {isZh ? "重新加载" : "Reload"}
          </Btn>
        }
      />
    );
  }

  if (!meta || !payload) {
    return <ShareLoadingSkeleton />;
  }

  const kindLabel =
    meta.kind === "timeline" ? t.share.targetTimeline :
    meta.kind === "daily" ? t.share.targetDaily :
    meta.kind === "conversation" ? (t.share.targetConversation || "对话分享") :
    t.share.targetMemory;

  const ownerInitial = (meta.owner_name || "M").trim().slice(0, 1).toUpperCase();
  const totalTurns =
    payload.kind === "conversation"
      ? payload.data.conversations.reduce((acc, c) => acc + c.turns.length, 0)
      : 0;

  return (
    <div className="min-h-dvh overflow-x-hidden bg-[var(--aurora-bg)] text-[var(--aurora-fg1)]">
      {/* Sticky Minimal Brand Topbar */}
      <header className="app-region-drag sticky top-0 z-30 border-b border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)]/92 backdrop-blur-md pt-[env(safe-area-inset-top,0px)]">
        <div className="max-w-[860px] mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-3">
          <Link href="/" className="app-region-no-drag flex items-center gap-2.5 min-w-0 group" style={{ textDecoration: "none" }}>
            <MementoMark size={26} />
            <span className="text-[14px] font-semibold tracking-tight text-[var(--aurora-fg1)]">
              Memento
            </span>
            <span className="hidden sm:inline-block h-3.5 w-px bg-[var(--aurora-border)]" />
            <span className="hidden sm:inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium bg-[var(--aurora-chip)] text-[var(--aurora-fg3)] border border-[var(--aurora-border)]">
              {kindLabel}
            </span>
          </Link>

          <div className="app-region-no-drag flex items-center gap-1.5 shrink-0">
            {payload.kind === "conversation" && (
              <>
                <button
                  type="button"
                  onClick={handleCopyFullMarkdown}
                  className="app-region-no-drag inline-flex items-center gap-1.5 h-9 sm:h-8 px-2.5 rounded-lg text-[12px] font-medium text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] border border-transparent hover:border-[var(--aurora-border)] transition-colors cursor-pointer"
                  aria-label={isZh ? "复制全文" : "Copy full text"}
                >
                  <Icon name={copiedAll ? "check" : "copy"} size={14} />
                  <span className="hidden sm:inline">{copiedAll ? (isZh ? "已复制" : "Copied") : (isZh ? "复制全文" : "Copy")}</span>
                </button>
                <button
                  type="button"
                  onClick={handleDownloadMarkdown}
                  className="app-region-no-drag inline-flex items-center gap-1.5 h-9 sm:h-8 px-2.5 rounded-lg text-[12px] font-medium text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] border border-transparent hover:border-[var(--aurora-border)] transition-colors cursor-pointer"
                  aria-label={isZh ? "导出 Markdown" : "Export Markdown"}
                >
                  <Icon name="download" size={14} />
                  <span className="hidden sm:inline">{isZh ? "导出 MD" : "Export"}</span>
                </button>
              </>
            )}
            <button
              type="button"
              onClick={handleCopyLink}
              className="app-region-no-drag inline-flex items-center gap-1.5 h-9 sm:h-8 px-2.5 rounded-lg text-[12px] font-medium bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)] border border-[var(--aurora-accent-border)] hover:opacity-90 transition-opacity cursor-pointer"
              aria-label={isZh ? "分享链接" : "Share link"}
            >
              <Icon name={copiedLink ? "check" : "share"} size={13} />
              <span>{copiedLink ? (isZh ? "已复制" : "Copied") : (isZh ? "分享" : "Share")}</span>
            </button>
            <button
              type="button"
              onClick={toggleTheme}
              className="app-region-no-drag inline-flex items-center justify-center w-9 h-9 sm:w-8 sm:h-8 rounded-lg text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] transition-colors cursor-pointer"
              aria-label={theme === "dark" ? "切换为浅色模式" : "切换为深色模式"}
            >
              <Icon name={theme === "dark" ? "sun" : "moon"} size={14} />
            </button>
          </div>
        </div>
      </header>

      {/* Editorial Reading Canvas */}
      <article className="max-w-[860px] mx-auto px-4 sm:px-6 pt-7 sm:pt-10 pb-20">
        {/* Document Header */}
        <div className="pb-6 mb-7 border-b border-[var(--aurora-border)]">
          <div className="flex items-center gap-2 mb-3 sm:hidden">
            <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium bg-[var(--aurora-chip)] text-[var(--aurora-fg3)] border border-[var(--aurora-border)]">
              {kindLabel}
            </span>
            {meta.directed && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)]">
                <Icon name="lock" size={11} />
                {t.share.audienceUser}
              </span>
            )}
          </div>

          <h1 className="m-0 text-[22px] sm:text-[28px] font-semibold tracking-[-0.02em] leading-[1.32] text-[var(--aurora-fg1)] break-words">
            {displayTitle}
          </h1>

          <div className="mt-4 flex items-center flex-wrap gap-x-4 gap-y-2 text-[12.5px] text-[var(--aurora-fg3)]">
            {meta.owner_name && (
              <div className="inline-flex items-center gap-2 text-[var(--aurora-fg2)] font-medium">
                <span className="w-6 h-6 rounded-full bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)] border border-[var(--aurora-accent-border)] inline-flex items-center justify-center text-[11px] font-semibold shrink-0">
                  {ownerInitial}
                </span>
                <span>{meta.owner_name}</span>
              </div>
            )}

            {meta.created_at && (
              <span className="inline-flex items-center gap-1.5">
                <Icon name="calendar" size={13} />
                <span>{formatDateReadable(meta.created_at, locale)}</span>
              </span>
            )}

            {payload.kind === "conversation" && totalTurns > 0 && (
              <span className="inline-flex items-center gap-1.5">
                <Icon name="message" size={13} />
                <span>{isZh ? `${totalTurns} 条消息` : `${totalTurns} messages`}</span>
              </span>
            )}

            <span className="inline-flex items-center gap-1.5">
              <Icon name="eye" size={13} />
              <span>{isZh ? `${meta.view_count} 次阅读` : `${meta.view_count} views`}</span>
            </span>

            {meta.directed && (
              <span className="hidden sm:inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)]">
                <Icon name="lock" size={11} />
                {t.share.audienceUser}
              </span>
            )}

            {meta.expires_at && (
              <span className="inline-flex items-center gap-1 text-[var(--aurora-fg4)]">
                <Icon name="clock" size={12} />
                <span>
                  {t.share.expiresAt} {formatDateReadable(meta.expires_at, locale)}
                </span>
              </span>
            )}
          </div>
        </div>

        {/* Payload Views */}
        {payload.kind === "timeline" && <TimelineView data={payload.data} locale={locale} t={t} isZh={isZh} />}
        {payload.kind === "daily" && <DailyView data={payload.data} isZh={isZh} />}
        {payload.kind === "memory" && <MemoryView data={payload.data} isZh={isZh} />}
        {payload.kind === "conversation" && (
          <ConversationShareView
            data={payload.data}
            locale={locale}
            isZh={isZh}
            onOpenImage={(src, name) => setLightboxImage({ src, name })}
          />
        )}

        {/* Editorial Footer */}
        <footer className="mt-14 pt-6 border-t border-[var(--aurora-border)] flex flex-col sm:flex-row items-center justify-between gap-3 text-[12px] text-[var(--aurora-fg4)]">
          <div className="flex items-center gap-2">
            <MementoMark size={18} />
            <span>{isZh ? "由 Memento 数字大脑托管与呈现" : "Hosted & presented by Memento"}</span>
          </div>
          <Link
            href="/"
            className="inline-flex items-center gap-1 text-[var(--aurora-accent)] hover:underline font-medium"
            style={{ textDecoration: "none" }}
          >
            <span>{isZh ? "了解 Memento" : "Explore Memento"}</span>
            <Icon name="arrow_right" size={12} />
          </Link>
        </footer>
      </article>

      {/* Back to top */}
      {showBackTop && (
        <button
          type="button"
          onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })}
          className="fixed bottom-[calc(1.5rem+env(safe-area-inset-bottom,0px))] right-5 z-30 w-10 h-10 rounded-full bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border-strong)] shadow-lg flex items-center justify-center text-[var(--aurora-fg2)] hover:text-[var(--aurora-accent)] transition-colors cursor-pointer"
          aria-label={isZh ? "回到顶部" : "Back to top"}
        >
          <Icon name="chevron_up" size={16} />
        </button>
      )}

      {/* Full-Screen Image Lightbox */}
      {lightboxImage && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={lightboxImage.name}
          onClick={() => setLightboxImage(null)}
          className="app-region-no-drag fixed inset-0 z-50 bg-black/82 backdrop-blur-sm flex flex-col items-center justify-center px-4 pt-[calc(1rem+env(safe-area-inset-top,0px))] pb-[calc(1rem+env(safe-area-inset-bottom,0px))]"
        >
          <div
            className="w-full max-w-4xl flex items-center justify-between gap-3 mb-3 text-white min-w-0"
            onClick={(e) => e.stopPropagation()}
          >
            <span className="text-[13px] font-medium truncate opacity-90 min-w-0">{lightboxImage.name}</span>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() =>
                  void shareMediaFile({
                    url: lightboxImage.src,
                    filename: lightboxImage.name,
                    title: lightboxImage.name,
                  })
                }
                className="inline-flex items-center gap-1.5 h-9 px-3 rounded-lg text-[12px] font-medium bg-[#07C160] text-white hover:opacity-95 transition-opacity cursor-pointer"
              >
                <SiWechat size={14} />
                <span>{getShareToWeChatLabel()}</span>
              </button>
              <a
                href={buildSharedDownloadUrl(lightboxImage.src)}
                download={lightboxImage.name}
                className="inline-flex items-center gap-1.5 h-9 px-3 rounded-lg text-[12px] font-medium bg-white/14 text-white hover:bg-white/22 transition-colors"
                style={{ textDecoration: "none" }}
              >
                <Icon name="download" size={13} />
                <span>{isZh ? "下载" : "Download"}</span>
              </a>
              <button
                type="button"
                onClick={() => setLightboxImage(null)}
                className="w-9 h-9 rounded-lg bg-white/14 hover:bg-white/24 text-white flex items-center justify-center cursor-pointer"
                aria-label="关闭预览"
              >
                <Icon name="close" size={15} />
              </button>
            </div>
          </div>
          <img
            src={lightboxImage.src}
            alt={lightboxImage.name}
            onClick={(e) => e.stopPropagation()}
            className="max-w-full max-h-[82dvh] rounded-xl object-contain shadow-2xl"
          />
        </div>
      )}
    </div>
  );
}

function ShareStateShell({
  icon,
  title,
  description,
  action,
}: {
  icon: IconName;
  title: string;
  description: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="min-h-dvh bg-[var(--aurora-bg)] flex flex-col items-center justify-center px-4 pt-[calc(3.5rem+env(safe-area-inset-top,0px))] pb-10 relative">
      <div className="app-region-drag fixed top-0 left-0 right-0 h-12 z-10" aria-hidden="true" />
      <div className="w-full max-w-[400px] rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] p-7 sm:p-8 text-center shadow-sm">
        <div className="w-12 h-12 rounded-2xl bg-[var(--aurora-chip)] border border-[var(--aurora-border)] text-[var(--aurora-fg3)] flex items-center justify-center mx-auto mb-4">
          <Icon name={icon} size={22} />
        </div>
        <h1 className="m-0 text-[17px] font-semibold text-[var(--aurora-fg1)]">{title}</h1>
        <p className="mt-2 mb-0 text-[13px] leading-relaxed text-[var(--aurora-fg3)]">{description}</p>
        {action && <div className="mt-5 flex justify-center">{action}</div>}
      </div>
      <Link
        href="/"
        className="mt-6 inline-flex items-center gap-2 text-[12px] text-[var(--aurora-fg4)] hover:text-[var(--aurora-fg2)] transition-colors"
        style={{ textDecoration: "none" }}
      >
        <MementoMark size={16} />
        <span>Memento</span>
      </Link>
    </div>
  );
}

function ShareLoadingSkeleton() {
  return (
    <div className="min-h-dvh bg-[var(--aurora-bg)]">
      <div className="app-region-drag h-14 border-b border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] pt-[env(safe-area-inset-top,0px)]" />
      <div className="max-w-[860px] mx-auto px-4 sm:px-6 pt-9 space-y-6 animate-pulse">
        <div className="space-y-3 pb-6 border-b border-[var(--aurora-border)]">
          <div className="h-7 w-2/3 rounded-lg bg-[var(--aurora-chip)]" />
          <div className="h-4 w-1/3 rounded-md bg-[var(--aurora-chip)]" />
        </div>
        <div className="rounded-2xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] p-5 space-y-2.5">
          <div className="h-3.5 w-20 rounded bg-[var(--aurora-chip)]" />
          <div className="h-4 w-5/6 rounded bg-[var(--aurora-chip)]" />
        </div>
        <div className="space-y-3 pt-2">
          <div className="h-4 w-28 rounded bg-[var(--aurora-chip)]" />
          <div className="h-4 w-full rounded bg-[var(--aurora-chip)]" />
          <div className="h-4 w-11/12 rounded bg-[var(--aurora-chip)]" />
          <div className="h-4 w-3/4 rounded bg-[var(--aurora-chip)]" />
        </div>
      </div>
    </div>
  );
}

function ConversationShareView({
  data,
  locale,
  isZh,
  onOpenImage,
}: {
  data: ConversationShareData;
  locale: string;
  isZh: boolean;
  onOpenImage: (src: string, name: string) => void;
}) {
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
              <span>
                {isZh ? `共 ${data.conversations.length} 篇对话` : `${data.conversations.length} conversations`}
              </span>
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
                {isZh ? "单篇阅读" : "Single"}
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
                {isZh ? "合并展开" : "Expand all"}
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
                      {c.title || (isZh ? `对话 ${i + 1}` : `Chat ${i + 1}`)}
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
              isZh={isZh}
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
          isZh={isZh}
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
  isZh,
  index,
  total,
  onOpenImage,
}: {
  conv: SharedConversationItem;
  locale: string;
  isZh: boolean;
  index: number;
  total: number;
  onOpenImage: (src: string, name: string) => void;
}) {
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const [outlineOpen, setOutlineOpen] = useState(false);

  const convPrefix = `c${index}-t`;
  const outline = useMemo(() => buildConversationOutline(conv?.turns || [], convPrefix), [conv, convPrefix]);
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
      {/* Sub-header only when multi-conversation or partial excerpt */}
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
                {isZh
                  ? `精选片段 · ${conv.turns.length}${conv.total_original_messages ? ` / ${conv.total_original_messages}` : ""} 条`
                  : `Curated · ${conv.turns.length}${conv.total_original_messages ? ` / ${conv.total_original_messages}` : ""}`}
              </span>
            )}
          </div>
        </div>
      )}

      {/* Quick Question Outline when conversation has multiple Q&A rounds */}
      {outline.length >= 2 && (
        <div className="mb-6 rounded-xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] overflow-hidden">
          <button
            type="button"
            onClick={() => setOutlineOpen((v) => !v)}
            className="w-full px-3.5 py-2.5 flex items-center justify-between text-[12.5px] font-medium text-[var(--aurora-fg2)] hover:bg-[var(--aurora-chip)]/60 transition-colors cursor-pointer"
          >
            <span className="inline-flex items-center gap-2">
              <Icon name="book" size={14} />
              <span>{isZh ? `问答目录（共 ${outline.length} 轮提问）` : `Outline (${outline.length} prompts)`}</span>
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

      {/* Editorial Conversation Stream */}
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
                      {isZh ? `提问 ${questionNumber}` : `Prompt ${questionNumber}`}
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
                      <span>{copiedIndex === idx ? (isZh ? "已复制" : "Copied") : (isZh ? "复制" : "Copy")}</span>
                    </button>
                  )}
                </div>

                <SharedImagesGrid images={turn.images} onOpenImage={onOpenImage} isZh={isZh} />
                <SharedAttachmentsList attachments={turn.attachments} isZh={isZh} />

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
              {/* Assistant Role Header */}
              <div className="flex items-center justify-between gap-2 mb-3">
                <div className="flex items-center gap-2 min-w-0">
                  <MementoMark size={20} />
                  <span className="text-[13px] font-semibold text-[var(--aurora-fg1)] truncate">
                    {toolLabel}
                  </span>
                  {turnTime && (
                    <span className="text-[11.5px] text-[var(--aurora-fg4)]">{turnTime}</span>
                  )}
                </div>
                {turn.content && (
                  <button
                    type="button"
                    onClick={() => void copyContent(turn.content, idx)}
                    className="inline-flex items-center gap-1 text-[11.5px] text-[var(--aurora-fg4)] hover:text-[var(--aurora-fg1)] transition-colors cursor-pointer px-2 py-1 rounded-lg hover:bg-[var(--aurora-chip)]"
                  >
                    <Icon name={copiedIndex === idx ? "check" : "copy"} size={12} />
                    <span>{copiedIndex === idx ? (isZh ? "已复制" : "Copied") : (isZh ? "复制" : "Copy")}</span>
                  </button>
                )}
              </div>

              {/* Collapsible Thinking Process */}
              {turn.thinking && turn.thinking.trim() && (
                <SharedThinkingBlock thinking={turn.thinking} isZh={isZh} />
              )}

              {/* Tool Calls Strip */}
              {turn.toolCalls && turn.toolCalls.length > 0 && (
                <SharedToolCallsStrip toolCalls={turn.toolCalls} isZh={isZh} />
              )}

              {/* Assistant Images & Attachments */}
              <SharedImagesGrid images={turn.images} onOpenImage={onOpenImage} isZh={isZh} />
              <SharedAttachmentsList attachments={turn.attachments} isZh={isZh} />

              {/* Full-Width Assistant Markdown Body */}
              {turn.content && turn.content.trim() && (
                <div className="min-w-0 text-[15px] leading-[1.72] text-[var(--aurora-fg1)] overflow-x-hidden">
                  <MarkdownViewer content={turn.content} inheritFontSize />
                </div>
              )}

              {/* Citation Sources */}
              {sources.length > 0 && (
                <div className="mt-4 pt-3 border-t border-[var(--aurora-border)]/60">
                  <div className="text-[11px] font-medium text-[var(--aurora-fg4)] mb-2">
                    {isZh ? "参考来源" : "Sources"}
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

function SharedThinkingBlock({ thinking, isZh }: { thinking: string; isZh: boolean }) {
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
          <span>{isZh ? "深度思考过程" : "Thinking process"}</span>
        </span>
        <span className="inline-flex items-center gap-1 text-[11px] text-[var(--aurora-fg4)]">
          <span>{open ? (isZh ? "收起" : "Hide") : (isZh ? "展开" : "Show")}</span>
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
  isZh,
}: {
  toolCalls: NonNullable<SharedTurn["toolCalls"]>;
  isZh: boolean;
}) {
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
            {isZh ? "调用参数" : "Arguments"} · {toolCalls[expandedIdx]!.name || "tool"}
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

function SharedImagesGrid({
  images,
  onOpenImage,
  isZh,
}: {
  images?: string[];
  onOpenImage: (src: string, name: string) => void;
  isZh: boolean;
}) {
  if (!images || images.length === 0) return null;
  const resolvedList = images.map((raw, idx) => ({
    src: resolveSharedMediaUrl(raw),
    name: `memento-image-${idx + 1}.png`,
  })).filter((x) => Boolean(x.src));

  if (resolvedList.length === 0) return null;

  return (
    <div className={`mb-3 grid gap-2.5 ${resolvedList.length === 1 ? "grid-cols-1 max-w-md" : "grid-cols-2 sm:grid-cols-3"}`}>
      {resolvedList.map((img, i) => (
        <button
          key={i}
          type="button"
          onClick={() => onOpenImage(img.src, img.name)}
          className="group relative rounded-xl overflow-hidden border border-[var(--aurora-border)] bg-[var(--aurora-chip)] cursor-pointer text-left block p-0"
          aria-label={isZh ? "点击查看大图" : "View full image"}
        >
          <img
            src={img.src}
            alt={img.name}
            loading="lazy"
            className="w-full h-44 sm:h-48 object-cover transition-transform duration-200 group-hover:scale-[1.02] block"
          />
        </button>
      ))}
    </div>
  );
}

function SharedAttachmentsList({
  attachments,
  isZh,
}: {
  attachments?: SharedAttachment[];
  isZh: boolean;
}) {
  if (!attachments || attachments.length === 0) return null;
  const shareLabel = getShareToWeChatLabel();

  return (
    <div className="mb-3.5 flex flex-col gap-2.5">
      {attachments.map((att, idx) => {
        const category = inferAttachmentCategory(att);
        const src = resolveSharedMediaUrl(att.url);
        const dlHref = buildSharedDownloadUrl(att.url);
        const sizeStr = formatByteSize(att.size);
        const ext = (att.name || "").split(".").pop()?.toUpperCase() || "";
        const iconName: IconName =
          category === "audio" ? "music" :
          category === "video" ? "film" :
          category === "image" ? "image" :
          category === "document" || category === "text" ? "file_text" :
          "paperclip";
        const kindTag =
          category === "audio" ? (isZh ? "音频" : "Audio") :
          category === "video" ? (isZh ? "视频" : "Video") :
          category === "image" ? (isZh ? "图片" : "Image") :
          category === "document" ? (isZh ? "文档" : "Document") :
          category === "text" ? (isZh ? "文本" : "Text") :
          (isZh ? "文件" : "File");

        return (
          <div
            key={att.id || `${att.url}-${idx}`}
            className="rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)] p-3 flex flex-col gap-2.5 min-w-0"
          >
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-9 h-9 rounded-lg bg-[var(--aurora-chip)] border border-[var(--aurora-border)] text-[var(--aurora-accent)] flex items-center justify-center shrink-0">
                <Icon name={iconName} size={16} />
              </div>
              <div className="flex-1 min-w-0">
                <div className="text-[13px] font-medium text-[var(--aurora-fg1)] truncate">
                  {att.name}
                </div>
                <div className="text-[11px] text-[var(--aurora-fg3)] flex items-center gap-1.5 mt-0.5">
                  <span>{kindTag}{ext && ext.length <= 6 ? ` · ${ext}` : ""}</span>
                  {sizeStr && <span>· {sizeStr}</span>}
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {src && (
                  <button
                    type="button"
                    onClick={() =>
                      void shareMediaFile({
                        url: src,
                        filename: att.name,
                        mimeType: att.mime,
                        title: att.name,
                      })
                    }
                    className="inline-flex items-center gap-1 h-7 px-2.5 rounded-lg text-[11.5px] font-medium bg-[#07C160]/12 text-[#07C160] border border-[#07C160]/25 hover:bg-[#07C160]/18 transition-colors cursor-pointer"
                  >
                    <SiWechat size={13} />
                    <span>{shareLabel}</span>
                  </button>
                )}
                {dlHref && (
                  <a
                    href={dlHref}
                    download={att.name}
                    className="inline-flex items-center justify-center w-7 h-7 rounded-lg text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] transition-colors"
                    aria-label={isZh ? "下载原件" : "Download file"}
                  >
                    <Icon name="download" size={13} />
                  </a>
                )}
              </div>
            </div>

            {category === "audio" && src && (
              <audio
                controls
                preload="metadata"
                src={src}
                onPlay={() =>
                  applyMediaSessionMetadata({
                    title: att.name || "语音附件",
                    playbackState: "playing",
                  })
                }
                onPause={() =>
                  applyMediaSessionMetadata({
                    title: att.name || "语音附件",
                    playbackState: "paused",
                  })
                }
                className="w-full h-9 block"
              />
            )}

            {category === "video" && src && (
              <video
                ref={applyInlineVideoAttributes}
                controls
                playsInline
                {...INLINE_VIDEO_ATTRS}
                preload="metadata"
                src={appendIosFirstFrameHash(src)}
                className="w-full max-h-[420px] rounded-lg bg-black block"
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

function TimelineView({
  data,
  locale,
  t,
  isZh,
}: {
  data: TimelineData;
  locale: string;
  t: ReturnType<typeof useI18n>["t"];
  isZh: boolean;
}) {
  return (
    <div className="space-y-6">
      {data.sessions.map((s) => (
        <section
          key={s.session_id || s.conversation_id}
          className="rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] p-4 sm:p-6"
        >
          <div className="flex items-start justify-between gap-3 pb-3 mb-4 border-b border-[var(--aurora-border)]">
            <div className="min-w-0">
              <h2 className="m-0 text-[15.5px] font-semibold text-[var(--aurora-fg1)] break-words">
                {s.title}
              </h2>
              <div className="text-[12px] text-[var(--aurora-fg3)] mt-1 flex items-center gap-2 flex-wrap">
                <span>{new Date(s.timestamp).toLocaleString(locale)}</span>
                <span>·</span>
                <span>{isZh ? `${s.message_count} 条消息` : `${s.message_count} messages`}</span>
                {s.truncated && (
                  <Chip>{isZh ? "节选预览" : "Preview"}</Chip>
                )}
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-3">
            {s.messages.map((m, i) => (
              <ChatBubble
                key={i}
                msg={{
                  id: i,
                  line_number: i,
                  role: m.role,
                  content: m.content,
                  tool_name: m.tool_name,
                  tool_input: m.tool_input,
                  timestamp: m.timestamp ?? null,
                }}
                locale={locale}
                t={t}
              />
            ))}
          </div>

          {s.artifacts.length > 0 && (
            <div className="mt-5 pt-4 border-t border-[var(--aurora-border)]">
              <div className="text-[12px] font-semibold text-[var(--aurora-fg3)] mb-2">
                {isZh ? `关联产物 (${s.artifacts.length})` : `Artifacts (${s.artifacts.length})`}
              </div>
              <div className="space-y-2">
                {s.artifacts.map((a) => (
                  <details
                    key={a.id}
                    className="rounded-xl border border-[var(--aurora-border)] bg-[var(--aurora-chip)]/40 px-3.5 py-2 text-[12.5px]"
                  >
                    <summary className="cursor-pointer font-medium text-[var(--aurora-fg2)] select-none">
                      [{a.doc_type}] {a.title}
                    </summary>
                    <div className="mt-2.5 pt-2.5 border-t border-[var(--aurora-border)] overflow-x-auto">
                      <MarkdownViewer content={a.content || ""} />
                    </div>
                  </details>
                ))}
              </div>
            </div>
          )}
        </section>
      ))}
    </div>
  );
}

function DailyView({ data, isZh }: { data: DailyData; isZh: boolean }) {
  const toolEntries = Object.entries(data.overview.tool_stats || {});
  return (
    <div className="space-y-6">
      {/* Metrics Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
        <div className="rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] p-4">
          <div className="text-[11.5px] text-[var(--aurora-fg3)]">{isZh ? "当日会话" : "Sessions"}</div>
          <div className="text-[22px] font-semibold text-[var(--aurora-fg1)] mt-1">
            {data.overview.conversations.length}
          </div>
        </div>
        <div className="rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] p-4">
          <div className="text-[11.5px] text-[var(--aurora-fg3)]">{isZh ? "交互消息" : "Messages"}</div>
          <div className="text-[22px] font-semibold text-[var(--aurora-fg1)] mt-1">
            {data.total_messages}
          </div>
        </div>
        <div className="col-span-2 sm:col-span-1 rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] p-4">
          <div className="text-[11.5px] text-[var(--aurora-fg3)]">{isZh ? "使用工具" : "Tools"}</div>
          <div className="flex flex-wrap gap-1.5 mt-2">
            {toolEntries.length === 0 ? (
              <span className="text-[12px] text-[var(--aurora-fg4)]">—</span>
            ) : (
              toolEntries.map(([tool, count]) => (
                <span
                  key={tool}
                  className="px-2 py-0.5 rounded-md text-[11px] bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] border border-[var(--aurora-border)]"
                >
                  {formatToolDisplayName(tool)} · {count}
                </span>
              ))
            )}
          </div>
        </div>
      </div>

      {/* Daily Summaries */}
      {data.summaries.length > 0 && (
        <div className="space-y-4">
          {data.summaries.map((s) => (
            <section
              key={s.id}
              className="rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] p-5 sm:p-6"
            >
              <div className="flex items-center justify-between gap-2 pb-3 mb-4 border-b border-[var(--aurora-border)]">
                <h2 className="m-0 text-[16px] font-semibold text-[var(--aurora-fg1)]">{s.title}</h2>
                {s.tool_id && (
                  <span className="px-2 py-0.5 rounded-md text-[11px] bg-[var(--aurora-chip)] text-[var(--aurora-fg3)] border border-[var(--aurora-border)]">
                    {formatToolDisplayName(s.tool_id)}
                  </span>
                )}
              </div>
              <MarkdownViewer content={s.summary} />
            </section>
          ))}
        </div>
      )}

      {/* Session Index */}
      {data.overview.conversations.length > 0 && (
        <section className="rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] overflow-hidden">
          <div className="px-5 py-3.5 border-b border-[var(--aurora-border)] text-[13px] font-semibold text-[var(--aurora-fg2)]">
            {isZh ? "会话明细" : "Conversation index"}
          </div>
          <div className="divide-y divide-[var(--aurora-border)]">
            {data.overview.conversations.map((c) => (
              <div
                key={c.id}
                className="px-5 py-3 flex items-center justify-between gap-3 text-[13px]"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span className="px-2 py-0.5 rounded-md text-[11px] bg-[var(--aurora-chip)] text-[var(--aurora-fg3)] border border-[var(--aurora-border)] shrink-0">
                    {formatToolDisplayName(c.tool_id)}
                  </span>
                  <span className="text-[var(--aurora-fg1)] truncate">{c.title}</span>
                </div>
                <span className="text-[11.5px] font-mono text-[var(--aurora-fg4)] shrink-0">
                  {c.user_messages}↑ {c.assistant_messages}↓
                </span>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

function MemoryView({ data, isZh }: { data: MemoryData; isZh: boolean }) {
  const byType = data.nodes.reduce<Record<string, MemoryNode[]>>((acc, n) => {
    (acc[n.type] = acc[n.type] || []).push(n);
    return acc;
  }, {});

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3">
        <div className="rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] p-4">
          <div className="text-[11.5px] text-[var(--aurora-fg3)]">{isZh ? "知识实体" : "Entities"}</div>
          <div className="text-[22px] font-semibold text-[var(--aurora-fg1)] mt-1">{data.total_entities}</div>
        </div>
        <div className="rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] p-4">
          <div className="text-[11.5px] text-[var(--aurora-fg3)]">{isZh ? "关联关系" : "Relations"}</div>
          <div className="text-[22px] font-semibold text-[var(--aurora-fg1)] mt-1">{data.total_relations}</div>
        </div>
      </div>

      {Object.keys(byType).sort().map((type) => (
        <section
          key={type}
          className="rounded-2xl bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border)] p-4 sm:p-5"
        >
          <div className="flex items-center justify-between pb-3 mb-3 border-b border-[var(--aurora-border)]">
            <span className="text-[12.5px] font-semibold text-[var(--aurora-fg1)] uppercase tracking-wide">
              {type}
            </span>
            <span className="text-[11.5px] font-mono text-[var(--aurora-fg4)]">{byType[type].length}</span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {byType[type].map((n) => (
              <div
                key={n.id}
                className="rounded-xl bg-[var(--aurora-chip)]/50 border border-[var(--aurora-border)] p-3"
              >
                <div className="text-[13.5px] font-medium text-[var(--aurora-fg1)]">{n.name}</div>
                {n.summary && (
                  <div className="text-[12px] leading-relaxed text-[var(--aurora-fg3)] mt-1">
                    {n.summary}
                  </div>
                )}
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
