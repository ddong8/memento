"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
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
  buildConversationOutline,
  buildSharedConversationsMarkdown,
  estimateReadingMinutes,
  sanitizeExportFilename,
} from "@/lib/share-export";
import { useTheme } from "@/lib/theme-context";
import { SharedHeaderBar } from "./SharedHeaderBar";
import {
  ShareLoadingSkeleton,
  ShareStateShell,
  SharedImageLightbox,
} from "./SharedMediaWidgets";
import {
  copyTextSafe,
  formatDateReadable,
  shareFetch,
  type ShareData,
  type ShareErrState,
  type ShareMeta,
} from "./types";

function SharedViewFallback() {
  return (
    <div className="space-y-4 py-2" aria-busy="true">
      <div className="aurora-skeleton h-20 w-full rounded-2xl" />
      <div className="aurora-skeleton h-32 w-full rounded-2xl" />
      <div className="aurora-skeleton h-24 w-4/5 rounded-2xl" />
    </div>
  );
}

const SharedConversationView = dynamic(
  () => import("./SharedConversationView").then((m) => m.SharedConversationView),
  { ssr: false, loading: () => <SharedViewFallback /> },
);
const SharedTimelineView = dynamic(
  () => import("./SharedTimelineView").then((m) => m.SharedTimelineView),
  { ssr: false, loading: () => <SharedViewFallback /> },
);
const SharedDailyView = dynamic(
  () => import("./SharedDailyMemoryView").then((m) => m.SharedDailyView),
  { ssr: false, loading: () => <SharedViewFallback /> },
);
const SharedMemoryView = dynamic(
  () => import("./SharedDailyMemoryView").then((m) => m.SharedMemoryView),
  { ssr: false, loading: () => <SharedViewFallback /> },
);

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
  const [scrolledPastTitle, setScrolledPastTitle] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<{ src: string; name: string } | null>(null);
  const titleHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const progressBarRef = useRef<HTMLDivElement | null>(null);
  const showBackTopRef = useRef(false);
  const scrolledPastTitleRef = useRef(false);

  useEffect(() => {
    let alive = true;
    const metaController = new AbortController();
    const dataController = new AbortController();
    (async () => {
      try {
        const base = getApiBase();
        const metaPromise = shareFetch(`${base}/api/share/public/${token}`, { signal: metaController.signal });
        const dataPromise = shareFetch(`${base}/api/share/public/${token}/data`, { signal: dataController.signal }).catch(
          (err) => {
            if (!dataController.signal.aborted) {
              logWebDiag("share.load_public_share_data_failed", err, { token });
            }
            return null;
          },
        );

        const r = await metaPromise;
        if (!alive) return;
        if (r.status === 401) {
          dataController.abort();
          setError("login_required");
          return;
        }
        if (r.status === 403) {
          dataController.abort();
          setError("forbidden");
          return;
        }
        if (r.status === 404) {
          dataController.abort();
          setError("not_found");
          return;
        }
        if (r.status === 410) {
          dataController.abort();
          const d = await r.json().catch((parseErr) => {
            logWebDiag("share.parse_410_body_failed", parseErr);
            return {};
          });
          if (alive) setError(d.detail === "expired" ? "expired" : "revoked");
          return;
        }
        if (!r.ok) {
          dataController.abort();
          setError("load_failed");
          return;
        }

        const [m, r2] = await Promise.all([r.json() as Promise<ShareMeta>, dataPromise]);
        if (!alive) return;
        setMeta(m);

        if (!r2 || !r2.ok) {
          setError("load_failed");
          return;
        }
        const d2: ShareData = await r2.json();
        if (alive) setPayload(d2);
      } catch (err) {
        if (!alive || metaController.signal.aborted) return;
        logWebDiag("share.load_public_share_failed", err, { token });
        setError("load_failed");
      }
    })();
    return () => {
      alive = false;
      metaController.abort();
      dataController.abort();
    };
  }, [token]);

  useEffect(() => {
    if (!meta) return;
    const titleText = (meta.title || "").trim() || s.defaultConvTitle;
    document.title = `${titleText} · Memento`;
  }, [meta, s.defaultConvTitle]);

  // Keep native shell top status bar matched to --aurora-bg (canvas) on public share pages
  useEffect(() => {
    if (typeof document === "undefined") return;
    document.documentElement.setAttribute("data-route-surface", "canvas");
    window.dispatchEvent(new Event("memento_route_surface"));
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    let raf = 0;
    const updateScrollState = () => {
      raf = 0;
      const y = window.scrollY;
      const nextShowBackTop = y > 480;
      if (nextShowBackTop !== showBackTopRef.current) {
        showBackTopRef.current = nextShowBackTop;
        setShowBackTop(nextShowBackTop);
      }
      const heading = titleHeadingRef.current;
      const nextScrolledPastTitle = heading
        ? heading.getBoundingClientRect().bottom < 56
        : y > 140;
      if (nextScrolledPastTitle !== scrolledPastTitleRef.current) {
        scrolledPastTitleRef.current = nextScrolledPastTitle;
        setScrolledPastTitle(nextScrolledPastTitle);
      }
      const docHeight = document.documentElement.scrollHeight - window.innerHeight;
      const progress = docHeight > 120 ? Math.max(0, Math.min(1, y / docHeight)) : 0;
      const bar = progressBarRef.current;
      if (bar) {
        bar.style.transform = `scaleX(${progress})`;
        bar.style.opacity = progress > 0.01 ? "1" : "0";
      }
    };
    const onScroll = () => {
      if (!raf) raf = window.requestAnimationFrame(updateScrollState);
    };
    updateScrollState();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll, { passive: true });
    return () => {
      if (raf) window.cancelAnimationFrame(raf);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
    };
  }, [payload]);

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

  const hasWideDesktopRail = useMemo(() => {
    if (!payload || payload.kind !== "conversation") return false;
    if (payload.data.conversations.length > 1) return true;
    const firstTurns = payload.data.conversations[0]?.turns || [];
    return buildConversationOutline(firstTurns, "c0-t").length >= 2;
  }, [payload]);

  const readingMins = useMemo(() => {
    if (!payload || payload.kind !== "conversation") return 0;
    return estimateReadingMinutes(payload.data.conversations);
  }, [payload]);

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

  const handleOpenImage = useCallback((src: string, name: string) => {
    setLightboxImage({ src, name });
  }, []);

  const handleTriggerCopyLink = useCallback(() => {
    void handleCopyLink();
  }, [handleCopyLink]);

  const handleTriggerCopyFullMarkdown = useCallback(() => {
    void handleCopyFullMarkdown();
  }, [handleCopyFullMarkdown]);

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
    <div className="memento-share-page min-h-dvh overflow-x-clip bg-[var(--aurora-bg)] text-[var(--aurora-fg1)]">
      <SharedHeaderBar
        kindLabel={kindLabel}
        docTitle={displayTitle}
        scrolledPastTitle={scrolledPastTitle}
        progressBarRef={progressBarRef}
        wideLayout={hasWideDesktopRail}
        isConversation={payload.kind === "conversation"}
        copiedAll={copiedAll}
        copiedLink={copiedLink}
        theme={theme}
        onCopyFullMarkdown={handleTriggerCopyFullMarkdown}
        onDownloadMarkdown={handleDownloadMarkdown}
        onCopyLink={handleTriggerCopyLink}
        onToggleTheme={toggleTheme}
      />

      <main
        className={`${
          hasWideDesktopRail ? "max-w-[1120px]" : "max-w-[800px]"
        } mx-auto pl-[max(1rem,env(safe-area-inset-left,0px))] pr-[max(1rem,env(safe-area-inset-right,0px))] sm:px-6 lg:px-8 pt-6 sm:pt-10 lg:pt-12 pb-[calc(4.5rem+max(env(safe-area-inset-bottom,0px),var(--memento-tabbar-inset,0px)))]`}
      >
        {/* Editorial Document Masthead: opens directly with architectural H1 and crisp typographic metadata */}
        <header
          className={`${
            hasWideDesktopRail ? "xl:max-w-[760px]" : ""
          } pb-5 sm:pb-7 mb-6 sm:mb-8 border-b border-[var(--aurora-border)]`}
        >
          <h1
            ref={titleHeadingRef}
            className="m-0 text-[22px] sm:text-[30px] lg:text-[34px] font-semibold tracking-[-0.028em] leading-[1.26] text-[var(--aurora-fg1)] break-words [text-wrap:balance]"
          >
            {displayTitle}
          </h1>

          <div className="mt-3.5 sm:mt-4 flex items-center flex-wrap gap-x-3.5 gap-y-2 text-[13px] text-[var(--aurora-fg3)] [font-variant-numeric:tabular-nums]">
            {meta.owner_name && (
              <div className="inline-flex items-center gap-2 text-[var(--aurora-fg1)] font-medium">
                <span className="w-6 h-6 rounded-full bg-[var(--aurora-avatar-bg)] text-[var(--aurora-avatar-fg)] inline-flex items-center justify-center text-[11px] font-semibold shrink-0">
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

            {payload.kind === "conversation" && readingMins > 0 && (
              <span className="hidden xs:inline-flex items-center gap-1.5">
                <Icon name="clock" size={13} />
                <span>{fmt(s.readingTime, { mins: readingMins })}</span>
              </span>
            )}

            <span className="inline-flex items-center gap-1.5">
              <Icon name="eye" size={13} />
              <span>{fmt(s.viewsCount, { count: meta.view_count })}</span>
            </span>

            {meta.directed && (
              <span className="inline-flex items-center gap-1 text-[var(--aurora-accent)] font-medium">
                <Icon name="lock" size={12} />
                <span>{s.audienceUser}</span>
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
        </header>

        {payload.kind === "timeline" && <SharedTimelineView data={payload.data} />}
        {payload.kind === "daily" && <SharedDailyView data={payload.data} />}
        {payload.kind === "memory" && <SharedMemoryView data={payload.data} />}
        {payload.kind === "conversation" && (
          <SharedConversationView
            data={payload.data}
            enableDesktopRail={hasWideDesktopRail}
            onOpenImage={handleOpenImage}
          />
        )}

        <footer
          className={`${
            hasWideDesktopRail ? "xl:max-w-[760px]" : ""
          } mt-14 pt-6 border-t border-[var(--aurora-border)] flex flex-col sm:flex-row items-center justify-between gap-3 text-[12.5px] text-[var(--aurora-fg4)]`}
        >
          <div className="flex items-center gap-2.5">
            <MementoMark size={18} />
            <span>{s.hostedBy}</span>
          </div>
          <Link
            href="/"
            className="memento-share-no-print inline-flex items-center gap-1 text-[var(--aurora-accent)] hover:underline font-medium"
            style={{ textDecoration: "none" }}
          >
            <span>{s.exploreMemento}</span>
            <Icon name="arrow_right" size={12} />
          </Link>
        </footer>
      </main>

      {showBackTop && (
        <button
          type="button"
          onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })}
          className="memento-share-no-print memento-touch-target fixed right-4 sm:right-6 z-30 w-10 h-10 rounded-full bg-[var(--aurora-surface-solid)] border border-[var(--aurora-border-strong)] shadow-[var(--aurora-card-shadow-hover)] flex items-center justify-center text-[var(--aurora-fg2)] hover:text-[var(--aurora-accent)] hover:-translate-y-0.5 active:scale-95 transition-[transform,color,border-color] duration-150 cursor-pointer"
          style={{
            bottom: "calc(1.25rem + max(env(safe-area-inset-bottom, 0px), var(--memento-tabbar-inset, 0px)))",
          }}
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
