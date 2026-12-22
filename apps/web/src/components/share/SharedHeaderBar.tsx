"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Icon } from "@/components/aurora/Icon";
import { MementoMark } from "@/components/aurora/MementoMark";
import { useIsMacDesktop } from "@/hooks/useClientEnv";
import { useI18n } from "@/lib/i18n";

interface SharedHeaderBarProps {
  kindLabel: string;
  isConversation: boolean;
  copiedAll: boolean;
  copiedLink: boolean;
  theme: string;
  onCopyFullMarkdown: () => void;
  onDownloadMarkdown: () => void;
  onCopyLink: () => void;
  onToggleTheme: () => void;
}

export function SharedHeaderBar({
  kindLabel,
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

  return (
    <header
      className={`app-region-drag sticky top-0 z-30 border-b border-[var(--aurora-border)] bg-[var(--aurora-surface-solid)]/92 backdrop-blur-md pt-[env(safe-area-inset-top,0px)] ${
        needsMacTrafficLightPad ? "pl-[86px] pr-4 sm:pr-6" : "px-4 sm:px-6"
      }`}
    >
      <div className="max-w-[860px] mx-auto h-12 flex items-center justify-between gap-3">
        <Link
          href="/"
          className="app-region-no-drag flex items-center gap-2.5 min-w-0 group"
          style={{ textDecoration: "none" }}
        >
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
          {isConversation && (
            <>
              <button
                type="button"
                onClick={onCopyFullMarkdown}
                className="app-region-no-drag inline-flex items-center gap-1.5 h-9 sm:h-8 px-2.5 rounded-lg text-[12px] font-medium text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] border border-transparent hover:border-[var(--aurora-border)] transition-colors cursor-pointer"
                aria-label={s.copyFull}
              >
                <Icon name={copiedAll ? "check" : "copy"} size={14} />
                <span className="hidden sm:inline">
                  {copiedAll ? s.copiedShort : s.copyFull}
                </span>
              </button>
              <button
                type="button"
                onClick={onDownloadMarkdown}
                className="app-region-no-drag inline-flex items-center gap-1.5 h-9 sm:h-8 px-2.5 rounded-lg text-[12px] font-medium text-[var(--aurora-fg2)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] border border-transparent hover:border-[var(--aurora-border)] transition-colors cursor-pointer"
                aria-label={s.exportMd}
              >
                <Icon name="download" size={14} />
                <span className="hidden sm:inline">{s.exportMdShort}</span>
              </button>
            </>
          )}
          <button
            type="button"
            onClick={onCopyLink}
            className="app-region-no-drag inline-flex items-center gap-1.5 h-9 sm:h-8 px-2.5 rounded-lg text-[12px] font-medium bg-[var(--aurora-accent-soft)] text-[var(--aurora-accent)] border border-[var(--aurora-accent-border)] hover:opacity-90 transition-opacity cursor-pointer"
            aria-label={s.shareLinkAria}
          >
            <Icon name={copiedLink ? "check" : "share"} size={13} />
            <span>{copiedLink ? s.copiedShort : s.shareShort}</span>
          </button>
          <button
            type="button"
            onClick={onToggleTheme}
            className="app-region-no-drag inline-flex items-center justify-center w-9 h-9 sm:w-8 sm:h-8 rounded-lg text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] border border-[var(--aurora-border)] transition-colors cursor-pointer"
            aria-label={theme === "dark" ? s.switchToLight : s.switchToDark}
          >
            <Icon name={theme === "dark" ? "sun" : "moon"} size={14} />
          </button>
        </div>
      </div>
    </header>
  );
}
