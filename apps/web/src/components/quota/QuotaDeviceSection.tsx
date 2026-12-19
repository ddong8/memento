"use client";

import { Icon } from "@/components/aurora/Icon";
import { fmt } from "@/lib/i18n";
import type { Locale } from "@/lib/i18n/types";
import type { Translations } from "@/lib/i18n/zh-CN";
import type { QuotaDeviceBadge } from "@/lib/ask/quota-status";

export function QuotaPopoverHeader({
  deviceName,
  deviceBadge,
  allExpanded,
  refreshing,
  loading,
  qt,
  onToggleAll,
  onRefresh,
  onClose,
}: {
  deviceName?: string | null;
  deviceBadge: QuotaDeviceBadge;
  allExpanded: boolean;
  refreshing: boolean;
  loading: boolean;
  qt: Translations["quota"];
  onToggleAll: () => void;
  onRefresh: () => void;
  onClose: () => void;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        padding: "14px 18px",
        borderBottom: "1px solid var(--aurora-border)",
        background: "var(--aurora-surface-solid)",
        gap: 8,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: 1, paddingRight: 4 }}>
        <div
          style={{
            width: 32,
            height: 32,
            borderRadius: 9,
            background: "var(--aurora-accent-soft)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            color: "var(--aurora-accent)",
            flexShrink: 0,
          }}
        >
          <Icon name="activity" size={17} />
        </div>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div
            style={{
              fontSize: 15,
              fontWeight: 600,
              color: "var(--aurora-fg1)",
              display: "flex",
              alignItems: "center",
              gap: 6,
              minWidth: 0,
            }}
          >
            <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {qt.title}
            </span>
            {deviceBadge.kind === "offline" && (
              <span className="quota-badge-amber px-2 py-0.5 rounded-full text-[10px] font-semibold whitespace-nowrap shrink-0">
                {qt.deviceOffline}
              </span>
            )}
            {deviceBadge.kind === "stale" && (
              <span className="quota-badge-amber px-2 py-0.5 rounded-full text-[10px] font-semibold whitespace-nowrap shrink-0">
                {qt.dataStale}
              </span>
            )}
          </div>
          <div
            style={{
              fontSize: 11.5,
              color: "var(--aurora-fg4)",
              marginTop: 2,
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            {deviceName ? fmt(qt.probeDevice, { name: deviceName }) : qt.subtitle}
          </div>
        </div>
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
        <button
          type="button"
          onClick={onToggleAll}
          aria-label={allExpanded ? qt.collapseAll : qt.expandAll}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 4,
            padding: "6px 10px",
            borderRadius: 8,
            background: "var(--aurora-chip)",
            border: "1px solid var(--aurora-border)",
            color: "var(--aurora-fg2)",
            fontSize: 12,
            fontWeight: 500,
            cursor: "pointer",
            transition: "background-color 0.15s ease, border-color 0.15s ease",
            whiteSpace: "nowrap",
            flexShrink: 0,
            userSelect: "none",
          }}
        >
          <Icon name={allExpanded ? "chevron_up" : "chevron_down"} size={13} style={{ flexShrink: 0 }} />
          <span className="hidden min-[440px]:inline">{allExpanded ? qt.collapseAll : qt.expandAll}</span>
        </button>

        <button
          type="button"
          onClick={onRefresh}
          disabled={refreshing || loading}
          aria-label={qt.refreshAria}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 5,
            padding: "6px 12px",
            borderRadius: 8,
            background: "var(--aurora-chip)",
            border: "1px solid var(--aurora-border)",
            color: "var(--aurora-fg2)",
            fontSize: 12,
            fontWeight: 500,
            cursor: refreshing ? "not-allowed" : "pointer",
            transition: "background-color 0.15s ease, opacity 0.15s ease",
            whiteSpace: "nowrap",
            flexShrink: 0,
            userSelect: "none",
            opacity: refreshing ? 0.8 : 1,
          }}
        >
          <Icon
            name="refresh"
            size={13}
            style={{
              animation: refreshing ? "spin 1s linear infinite" : "none",
              color: refreshing ? "var(--aurora-accent)" : "inherit",
              flexShrink: 0,
            }}
          />
          <span className="hidden min-[380px]:inline">{refreshing ? qt.probing : qt.refresh}</span>
        </button>

        <button
          type="button"
          onClick={onClose}
          aria-label={qt.close}
          className="flex h-9 w-9 items-center justify-center rounded-lg text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-colors cursor-pointer shrink-0"
          style={{ background: "transparent", border: "none" }}
        >
          <Icon name="close" size={16} />
        </button>
      </div>
    </div>
  );
}

export function QuotaLoadingSkeleton({ hint }: { hint: string }) {
  return (
    <div style={{ padding: "20px", display: "flex", flexDirection: "column", gap: 14 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--aurora-fg3)", fontSize: 12 }}>
        <Icon name="refresh" size={13} style={{ animation: "spin 1s linear infinite", color: "var(--aurora-accent)" }} />
        <span>{hint}</span>
      </div>
      {[1, 2, 3, 4].map((i) => (
        <div
          key={i}
          style={{
            padding: "16px",
            borderRadius: 14,
            border: "1px solid var(--aurora-border)",
            background: "var(--aurora-surface-solid)",
            display: "flex",
            flexDirection: "column",
            gap: 12,
          }}
          className="animate-pulse"
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <div style={{ width: 30, height: 30, borderRadius: 8, background: "var(--aurora-chip)" }} />
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <div style={{ width: 110, height: 13, borderRadius: 4, background: "var(--aurora-chip)" }} />
                <div style={{ width: 80, height: 10, borderRadius: 4, background: "var(--aurora-chip)" }} />
              </div>
            </div>
            <div style={{ width: 60, height: 18, borderRadius: 999, background: "var(--aurora-chip)" }} />
          </div>
          <div style={{ width: "100%", height: 7, borderRadius: 999, background: "var(--aurora-chip)" }} />
        </div>
      ))}
    </div>
  );
}

export function QuotaDeviceStatusBanner({
  detail,
  updatedAt,
  locale,
  qt,
}: {
  detail?: string;
  updatedAt?: string | null;
  locale: Locale;
  qt: Translations["quota"];
}) {
  return (
    <div
      data-testid="quota-stale-banner"
      style={{
        padding: "9px 12px",
        borderRadius: 10,
        fontSize: 12,
        lineHeight: 1.45,
        color: "var(--aurora-warn, #D97706)",
        background: "color-mix(in srgb, var(--aurora-warn, #D97706) 10%, transparent)",
        border: "1px solid color-mix(in srgb, var(--aurora-warn, #D97706) 28%, transparent)",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
      }}
    >
      <span>
        {detail}
        {updatedAt ? fmt(qt.lastReport, { time: new Date(updatedAt).toLocaleString(locale) }) : ""}
      </span>
    </div>
  );
}

export function QuotaPopoverFooter({
  updatedAt,
  locale,
  qt,
}: {
  updatedAt?: string | null;
  locale: Locale;
  qt: Translations["quota"];
}) {
  return (
    <div
      style={{
        padding: "10px 20px max(10px, env(safe-area-inset-bottom, 0px))",
        background: "var(--aurora-chip)",
        borderTop: "1px solid var(--aurora-border)",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        fontSize: 11,
        color: "var(--aurora-fg3)",
      }}
    >
      <span>{qt.footerSource}</span>
      <span>{updatedAt ? fmt(qt.updatedAt, { time: new Date(updatedAt).toLocaleTimeString(locale) }) : ""}</span>
    </div>
  );
}
