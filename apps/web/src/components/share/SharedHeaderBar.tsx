"use client";

import { memo, useEffect, useState, type RefObject } from "react";
import Link from "next/link";
import { Icon } from "@/components/aurora/Icon";
import { MementoMark } from "@/components/aurora/MementoMark";
import { useIsMacDesktop } from "@/hooks/useClientEnv";
import { useI18n } from "@/lib/i18n";

interface SharedHeaderBarProps {
  kindLabel: string;
  docTitle?: string;
  scrolledPastTitle?: boolean;
  progressBarRef?: RefObject<HTMLDivElement | null>;
  wideLayout?: boolean;
  isConversation: boolean;
  copiedAll: boolean;
  copiedLink: boolean;
  theme: string;
  onCopyFullMarkdown: () => void;
  onDownloadMarkdown: () => void;
  onCopyLink: () => void;
  onToggleTheme: () => void;
}

export const SharedHeaderBar = memo(function SharedHeaderBar({
  kindLabel,
  docTitle,
  scrolledPastTitle = false,
  progressBarRef,
  wideLayout = false,
  isConversation,
  copiedAll,
  copiedLink,
  theme,
  onCopyFullMarkdown,
  onDownloadMarkdown,
  onCopyLink,
  onToggleTheme,
}: SharedHeaderBarProps) {
  const { t } = useI18n();
  const s = t.share;
  const isMacDesktop = useIsMacDesktop();
  const [macFullScreen, setMacFullScreen] = useState(false);

  useEffect(() => {
    if (!isMacDesktop) return;
    const fills = (w: number, h: number) => w >= window.screen.width && h >= window.screen.height;
    const settle = () => setMacFullScreen(fills(window.outerWidth, window.outerHeight));
    const timers: number[] = [];
    const onResize = () => {
      setMacFullScreen(fills(window.innerWidth, window.innerHeight));
      timers.splice(0).forEach((timerId) => window.clearTimeout(timerId));
      timers.push(window.setTimeout(settle, 800), window.setTimeout(settle, 1600));
    };
    settle();
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      timers.forEach((timerId) => window.clearTimeout(timerId));
    };
  }, [isMacDesktop]);

  const needsMacTrafficLightPad = isMacDesktop && !macFullScreen;
  const containerMaxWidth = wideLayout ? "max-w-[1120px]" : "max-w-[800px]";

  return (
    <header
      className={`memento-share-no-print memento-header-bar app-region-drag sticky top-0 z-30 border-b border-[var(--aurora-border)] pt-[env(safe-area-inset-top,0px)] ${
        needsMacTrafficLightPad
          ? "pl-[86px] pr-[max(1rem,env(safe-area-inset-right,0px))] sm:pr-6"
          : "pl-[max(1rem,env(safe-area-inset-left,0px))] pr-[max(1rem,env(safe-area-inset-right,0px))] sm:px-6 lg:px-8"
      }`}
    >
      <div className={`${containerMaxWidth} mx-auto h-13 sm:h-14 flex items-center justify-between gap-2.5 sm:gap-4`}>
        <div className="app-region-no-drag flex items-center gap-2.5 min-w-0 flex-1">
          <Link
            href="/"
            className="inline-flex items-center gap-2.5 shrink-0 group"
            style={{ textDecoration: "none" }}
          >
            <MementoMark size={26} />
            <span className="text-[15px] font-semibold tracking-[-0.02em] text-[var(--aurora-fg1)]">
              Memento
            </span>
          </Link>

          <span className="hidden sm:inline-block h-3.5 w-px bg-[var(--aurora-border-strong)] shrink-0" aria-hidden="true" />

          {scrolledPastTitle && docTitle ? (
            <span
              className="hidden sm:block text-[13.5px] font-medium text-[var(--aurora-fg2)] truncate min-w-0 transition-opacity duration-200"
              aria-live="off"
            >
              {docTitle}
            </span>
          ) : (
            <span className="hidden sm:inline-block text-[13px] font-medium text-[var(--aurora-fg3)] truncate">
              {kindLabel}
            </span>
          )}
        </div>

        <div className="app-region-no-drag flex items-center gap-1 sm:gap-1.5 shrink-0">
          {isConversation && (
            <>
              <button
                type="button"
                onClick={onCopyFullMarkdown}
                className="memento-touch-target app-region-no-drag inline-flex items-center justify-center gap-1.5 h-9 sm:h-8 min-w-[36px] sm:min-w-0 px-2 sm:px-2.5 rounded-lg text-[12.5px] font-medium text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-[background-color,color] duration-150 cursor-pointer"
                aria-label={s.copyFull}
              >
                <Icon name={copiedAll ? "check" : "copy"} size={14} />
                <span className="hidden md:inline">
                  {copiedAll ? s.copiedShort : s.copyFull}
                </span>
              </button>
              <button
                type="button"
                onClick={onDownloadMarkdown}
                className="memento-touch-target app-region-no-drag inline-flex items-center justify-center gap-1.5 h-9 sm:h-8 min-w-[36px] sm:min-w-0 px-2 sm:px-2.5 rounded-lg text-[12.5px] font-medium text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-[background-color,color] duration-150 cursor-pointer"
                aria-label={s.exportMd}
              >
                <Icon name="download" size={14} />
                <span className="hidden md:inline">{s.exportMdShort}</span>
              </button>
            </>
          )}
          <button
            type="button"
            onClick={onCopyLink}
            className="memento-touch-target app-region-no-drag inline-flex items-center justify-center gap-1.5 h-9 sm:h-8 px-3 rounded-full text-[12.5px] font-medium bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)] border border-[var(--aurora-accent-border)] hover:opacity-90 active:scale-[0.98] transition-[opacity,transform] duration-150 cursor-pointer"
            aria-label={s.shareLinkAria}
          >
            <Icon name={copiedLink ? "check" : "share"} size={13} />
            <span>{copiedLink ? s.copiedShort : s.shareShort}</span>
          </button>
          <button
            type="button"
            onClick={onToggleTheme}
            className="memento-touch-target memento-theme-toggle app-region-no-drag inline-flex items-center justify-center w-9 h-9 sm:w-8 sm:h-8 rounded-full text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] transition-[background-color,color,border-color] duration-150 cursor-pointer"
            aria-label={theme === "dark" ? s.switchToLight : s.switchToDark}
          >
            <Icon name={theme === "dark" ? "sun" : "moon"} size={14} />
          </button>
        </div>
      </div>

      {/* Subtle GPU-composited reading progress hairline (updated imperatively via progressBarRef to avoid scroll re-renders) */}
      <div
        aria-hidden="true"
        className="absolute bottom-0 left-0 right-0 h-[2px] pointer-events-none overflow-hidden"
      >
        <div
          ref={progressBarRef}
          data-testid="share-read-progress-bar"
          className="h-full w-full bg-[var(--aurora-send-bg)] origin-left transition-transform duration-150 ease-out"
          style={{
            transform: "scaleX(0)",
            opacity: 0,
          }}
        />
      </div>
    </header>
  );
});
