"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Icon } from "@/components/aurora/Icon";
import { MementoMark } from "@/components/aurora/MementoMark";
import { Btn } from "@/components/aurora/primitives";
import { getApiBase } from "@/lib/api-client";
import { logWebDiag } from "@/lib/diag-log";
import { fmt, useI18n } from "@/lib/i18n";
import { shareLinkToWeChat } from "@/lib/media-share";
import { showInAppToast } from "@/lib/native-notify";
import {
  buildSharedConversationsMarkdown,
  sanitizeExportFilename,
} from "@/lib/share-export";
import { useTheme } from "@/lib/theme-context";
import { SharedConversationView } from "./SharedConversationView";
import { SharedDailyView, SharedMemoryView } from "./SharedDailyMemoryView";
import { SharedHeaderBar } from "./SharedHeaderBar";
import {
  ShareLoadingSkeleton,
  ShareStateShell,
  SharedImageLightbox,
} from "./SharedMediaWidgets";
import { SharedTimelineView } from "./SharedTimelineView";
import {
  copyTextSafe,
  formatDateReadable,
  shareFetch,
  type ShareData,
  type ShareErrState,
  type ShareMeta,
} from "./types";

export function SharedPageClient({ token }: { token: string }) {
  const { t, locale } = useI18n();
  const s = t.share;
  const { theme, toggleTheme } = useTheme();
  const [meta, setMeta] = useState<ShareMeta | null>(null);
  const [payload, setPayload] = useState<ShareData | null>(null);
  const [error, setError] = useState<ShareErrState>(null);
  const [copiedAll, setCopiedAll] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [showBackTop, setShowBackTop] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<{ src: string; name: string } | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const r = await shareFetch(`${getApiBase()}/api/share/public/${token}`);
        if (r.status === 401) {
          if (alive) setError("login_required");
          return;
        }
        if (r.status === 403) {
          if (alive) setError("forbidden");
          return;
        }
        if (r.status === 404) {
          if (alive) setError("not_found");
          return;
        }
        if (r.status === 410) {
          const d = await r.json().catch((parseErr) => {
            logWebDiag("share.parse_410_body_failed", parseErr);
            return {};
          });
          if (alive) setError(d.detail === "expired" ? "expired" : "revoked");
          return;
        }
        if (!r.ok) {
          if (alive) setError("load_failed");
          return;
        }
        const m: ShareMeta = await r.json();
        if (!alive) return;
        setMeta(m);

        const r2 = await shareFetch(`${getApiBase()}/api/share/public/${token}/data`);
        if (!r2.ok) {
          if (alive) setError("load_failed");
          return;
        }
        const d2: ShareData = await r2.json();
        if (alive) setPayload(d2);
      } catch (err) {
        logWebDiag("share.load_public_share_failed", err, { token });
        if (alive) setError("load_failed");
      }
    })();
    return () => {
      alive = false;
    };
  }, [token]);

  useEffect(() => {
    if (!meta) return;
    const titleText = (meta.title || "").trim() || s.defaultConvTitle;
    document.title = `${titleText} · Memento`;
  }, [meta, s.defaultConvTitle]);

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
    const md = buildSharedConversationsMarkdown(
      displayTitle,
      payload.data.conversations,
      meta.owner_name,
    );
    const ok = await copyTextSafe(md);
    if (ok) {
      setCopiedAll(true);
      showInAppToast(s.copiedFullMd, displayTitle);
      setTimeout(() => setCopiedAll(false), 2000);
    }
  }, [payload, meta, displayTitle, s.copiedFullMd]);

  const handleDownloadMarkdown = useCallback(() => {
    if (!payload || payload.kind !== "conversation" || !meta) return;
    const md = buildSharedConversationsMarkdown(
      displayTitle,
      payload.data.conversations,
      meta.owner_name,
    );
    const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = blobUrl;
    const filename = sanitizeExportFilename(displayTitle, "md");
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(blobUrl), 1500);
    showInAppToast(s.exportedMd, filename);
  }, [payload, meta, displayTitle, s.exportedMd]);

  if (error === "login_required") {
    const next =
      typeof window !== "undefined"
        ? `${window.location.pathname}${window.location.search}`
        : `/s/${token}`;
    return (
      <ShareStateShell
        icon="lock"
        title={s.privateShareTitle}
        description={s.directedHint}
        action={
          <Link href={`/auth/login?next=${encodeURIComponent(next)}`} style={{ textDecoration: "none" }}>
            <Btn size="sm" icon="arrow_right">
              {t.login}
            </Btn>
          </Link>
        }
      />
    );
  }

  if (error === "expired") {
    return (
      <ShareStateShell icon="clock" title={s.expiredTitle} description={s.expiredNotice} />
    );
  }

  if (error === "not_found" || error === "revoked" || error === "forbidden") {
    return (
      <ShareStateShell icon="alert" title={s.unavailableTitle} description={s.revokedNotice} />
    );
  }

  if (error === "load_failed") {
    return (
      <ShareStateShell
        icon="alert"
        title={s.loadFailedTitle}
        description={s.loadFailedDesc}
        action={
          <Btn size="sm" onClick={() => window.location.reload()}>
            {s.reload}
          </Btn>
        }
      />
    );
  }

  if (!meta || !payload) {
    return <ShareLoadingSkeleton />;
  }

  const kindLabel =
    meta.kind === "timeline"
      ? s.targetTimeline
      : meta.kind === "daily"
        ? s.targetDaily
        : meta.kind === "conversation"
          ? s.targetConversation
          : s.targetMemory;

  const ownerInitial = (meta.owner_name || "M").trim().slice(0, 1).toUpperCase();
  const totalTurns =
    payload.kind === "conversation"
      ? payload.data.conversations.reduce((acc, c) => acc + c.turns.length, 0)
      : 0;

  return (
    <div className="min-h-dvh overflow-x-hidden bg-[var(--aurora-bg)] text-[var(--aurora-fg1)]">
      <SharedHeaderBar
        kindLabel={kindLabel}
        isConversation={payload.kind === "conversation"}
        copiedAll={copiedAll}
        copiedLink={copiedLink}
        theme={theme}
        onCopyFullMarkdown={() => void handleCopyFullMarkdown()}
        onDownloadMarkdown={handleDownloadMarkdown}
        onCopyLink={() => void handleCopyLink()}
        onToggleTheme={toggleTheme}
      />

      <article className="max-w-[860px] mx-auto px-4 sm:px-6 pt-7 sm:pt-10 pb-20">
        <div className="pb-6 mb-7 border-b border-[var(--aurora-border)]">
          <div className="flex items-center gap-2 mb-3 sm:hidden">
            <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium bg-[var(--aurora-chip)] text-[var(--aurora-fg3)] border border-[var(--aurora-border)]">
              {kindLabel}
            </span>
            {meta.directed && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)]">
                <Icon name="lock" size={11} />
                {s.audienceUser}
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
                <span>{fmt(s.messagesCount, { count: totalTurns })}</span>
              </span>
            )}

            <span className="inline-flex items-center gap-1.5">
              <Icon name="eye" size={13} />
              <span>{fmt(s.viewsCount, { count: meta.view_count })}</span>
            </span>

            {meta.directed && (
              <span className="hidden sm:inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)]">
                <Icon name="lock" size={11} />
                {s.audienceUser}
              </span>
            )}

            {meta.expires_at && (
              <span className="inline-flex items-center gap-1 text-[var(--aurora-fg4)]">
                <Icon name="clock" size={12} />
                <span>
                  {s.expiresAt} {formatDateReadable(meta.expires_at, locale)}
                </span>
              </span>
            )}
          </div>
        </div>

        {payload.kind === "timeline" && <SharedTimelineView data={payload.data} />}
        {payload.kind === "daily" && <SharedDailyView data={payload.data} />}
        {payload.kind === "memory" && <SharedMemoryView data={payload.data} />}
        {payload.kind === "conversation" && (
          <SharedConversationView
            data={payload.data}
            onOpenImage={(src, name) => setLightboxImage({ src, name })}
          />
        )}

        <footer className="mt-14 pt-6 border-t border-[var(--aurora-border)] flex flex-col sm:flex-row items-center justify-between gap-3 text-[12px] text-[var(--aurora-fg4)]">
          <div className="flex items-center gap-2">
            <MementoMark size={18} />
            <span>{s.hostedBy}</span>
          </div>
          <Link
            href="/"
            className="inline-flex items-center gap-1 text-[var(--aurora-accent)] hover:underline font-medium"
            style={{ textDecoration: "none" }}
          >
            <span>{s.exploreMemento}</span>
            <Icon name="arrow_right" size={12} />
          </Link>
        </footer>
      </article>

      {showBackTop && (
        <button
          type="button"
          onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })}
          className="fixed bottom-[calc(1.5rem+env(safe-area-inset-bottom,0px))] right-5 z-30 w-10 h-10 rounded-full bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border-strong)] shadow-lg flex items-center justify-center text-[var(--aurora-fg2)] hover:text-[var(--aurora-accent)] transition-colors cursor-pointer"
          aria-label={s.backToTop}
        >
          <Icon name="chevron_up" size={16} />
        </button>
      )}

      {lightboxImage && (
        <SharedImageLightbox image={lightboxImage} onClose={() => setLightboxImage(null)} />
      )}
    </div>
  );
}
