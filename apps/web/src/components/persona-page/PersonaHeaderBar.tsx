"use client";

import { Icon } from "@/components/aurora/Icon";
import { Btn } from "@/components/aurora/primitives";
import { fmt, useI18n } from "@/lib/i18n";
import type { PersonaBusyKind } from "./types";

interface PersonaHeaderBarProps {
  version: number;
  level: number;
  isPanelCollapsed: boolean;
  hasDraft: boolean;
  busy: PersonaBusyKind;
  onToggleCollapse: () => void;
  onOpenAvatarCustomizer: () => void;
  onRegenerate: () => void;
  onPublish: () => void;
}

export function PersonaHeaderBar({
  version,
  level,
  isPanelCollapsed,
  hasDraft,
  busy,
  onToggleCollapse,
  onOpenAvatarCustomizer,
  onRegenerate,
  onPublish,
}: PersonaHeaderBarProps) {
  const { t } = useI18n();
  const p = t.persona;

  return (
    <div className="flex items-center justify-between gap-2 pb-1 border-b border-[var(--aurora-border)] shrink-0">
      <div className="hidden sm:flex items-center gap-2 min-w-0">
        <div className="w-7 h-7 rounded-xl flex items-center justify-center bg-[var(--aurora-success-soft)] text-[var(--aurora-success)] shadow-xs shrink-0">
          <Icon name="user" size={16} />
        </div>
        <div className="flex items-center gap-1.5 min-w-0">
          <h1 className="text-xs sm:text-base font-bold text-[var(--aurora-fg1)] tracking-tight truncate">
            {p.pageTitle}
          </h1>
          <span className="text-[11px] px-2 py-0.5 rounded-full font-medium bg-[var(--aurora-success-soft)] text-[var(--aurora-success)] hidden md:flex items-center gap-1 font-mono shrink-0">
            <span className="w-1.5 h-1.5 rounded-full bg-[var(--aurora-success)] breathing-glow-emerald" />
            {fmt(p.syncedToolsBadge, { version, count: 5 })}
          </span>
        </div>
      </div>

      <div className="flex sm:hidden items-center gap-1.5 text-[11px] font-mono text-[var(--aurora-fg3)] min-w-0 truncate">
        <span className="w-1.5 h-1.5 rounded-full bg-[var(--aurora-success)] shrink-0" />
        <span className="truncate">
          v{version} · Lv.{level}
        </span>
      </div>

      <div className="flex items-center gap-1.5 shrink-0 flex-nowrap overflow-x-auto no-scrollbar">
        <Btn
          variant={isPanelCollapsed ? "glass" : "primary"}
          size="sm"
          onClick={onToggleCollapse}
          icon={isPanelCollapsed ? "book" : "maximize"}
          aria-label={isPanelCollapsed ? p.togglePanelExpandAria : p.togglePanelFullscreenAria}
        >
          <span className="hidden sm:inline">
            {isPanelCollapsed ? p.togglePanelRules : p.togglePanelFullscreen}
          </span>
        </Btn>
        <Btn
          variant="glass"
          size="sm"
          icon="sparkles"
          onClick={onOpenAvatarCustomizer}
          aria-label={p.customizeAvatarAria}
        >
          <span className="hidden sm:inline">{p.customizeAvatar}</span>
        </Btn>
        <Btn
          variant="glass"
          size="sm"
          icon="refresh"
          onClick={onRegenerate}
          disabled={busy !== null}
        >
          <span className="hidden sm:inline">
            {busy === "regenerate" ? p.regenerating : p.aiDistill}
          </span>
        </Btn>
        {hasDraft && (
          <Btn size="sm" icon="rocket" onClick={onPublish} disabled={busy !== null}>
            {busy === "publish" ? p.publishing : p.publishNewVersion}
          </Btn>
        )}
      </div>
    </div>
  );
}
