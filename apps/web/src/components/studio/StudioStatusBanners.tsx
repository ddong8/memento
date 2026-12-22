"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { Icon } from "@/components/aurora/Icon";
import { Btn, Glass, Skeleton } from "@/components/aurora/primitives";
import { fmt, useI18n } from "@/lib/i18n";
import { usePlugins } from "@/lib/plugins-context";

export function StudioNoticeBar({
  notice,
  onClose,
}: {
  notice: { ok: boolean; text: string };
  onClose: () => void;
}) {
  return (
    <Glass
      padding="10px 14px"
      radius={12}
      style={{
        marginBottom: 14,
        borderColor: notice.ok ? "var(--aurora-accent)" : "var(--aurora-danger)",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 10,
      }}
    >
      <span style={{ fontSize: 13, color: notice.ok ? "var(--aurora-fg1)" : "var(--aurora-danger)" }}>
        {notice.text}
      </span>
      <button
        type="button"
        onClick={onClose}
        style={{ background: "none", border: "none", color: "var(--aurora-fg3)", cursor: "pointer" }}
      >
        <Icon name="close" size={14} />
      </button>
    </Glass>
  );
}

export function StudioOfflineBanner({
  filmkitUrl,
  onRecheck,
}: {
  filmkitUrl: string;
  onRecheck: () => void;
}) {
  const { t } = useI18n();
  const st = t.studio;
  return (
    <Glass padding={20} radius={16} style={{ marginBottom: 16 }}>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-sm font-semibold" style={{ color: "var(--aurora-fg1)" }}>
            <Icon name="alert" size={16} style={{ color: "var(--aurora-warn)" }} />
            <span>{st.engineOfflineTitle}</span>
          </div>
          <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--aurora-fg3)" }}>
            {fmt(st.engineOfflineDesc, { url: filmkitUrl })}
          </p>
        </div>
        <Btn icon="refresh" onClick={onRecheck}>
          {st.recheck}
        </Btn>
      </div>
    </Glass>
  );
}

export function StudioLoadingSkeleton() {
  return (
    <div className="space-y-4 py-2">
      <Glass padding="16px" radius={16} className="space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
          <Skeleton width="100%" height={36} radius={10} />
          <Skeleton width="100%" height={36} radius={10} />
          <Skeleton width="100%" height={36} radius={10} />
        </div>
        <Skeleton width="72%" height={14} />
      </Glass>
      <div className="flex gap-2">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} width={96} height={34} radius={12} />
        ))}
      </div>
      <Glass padding="16px" radius={16} className="space-y-3">
        <Skeleton width="35%" height={14} />
        <Skeleton width="100%" height={84} radius={10} />
      </Glass>
    </div>
  );
}

export function StudioPluginGate({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  const st = t.studio;
  const { loaded, isPluginReady } = usePlugins();
  if (!loaded) {
    return (
      <div className="w-full max-w-6xl mx-auto py-4 space-y-4">
        <Skeleton width={260} height={14} />
        <Skeleton width="100%" height={116} radius={16} />
        <Skeleton width="100%" height={200} radius={16} />
      </div>
    );
  }
  if (!isPluginReady("studio")) {
    return (
      <div className="max-w-xl mx-auto py-16 px-4">
        <Glass className="p-7 text-center space-y-4">
          <div
            className="w-12 h-12 rounded-2xl mx-auto flex items-center justify-center"
            style={{
              background: "var(--aurora-accent-soft)",
              color: "var(--aurora-accent)",
              border: "1px solid var(--aurora-border)",
            }}
          >
            <Icon name="film" size={24} />
          </div>
          <h2 className="text-lg font-semibold text-[var(--aurora-fg1)]">{st.pluginNotReadyTitle}</h2>
          <p className="text-sm leading-relaxed text-[var(--aurora-fg3)]">{st.pluginNotReadyDesc}</p>
          <div className="pt-2 flex items-center justify-center gap-3">
            <Link href="/plugins?highlight=studio" style={{ textDecoration: "none" }}>
              <Btn icon="box">{st.goPluginMarket}</Btn>
            </Link>
          </div>
        </Glass>
      </div>
    );
  }
  return <>{children}</>;
}
