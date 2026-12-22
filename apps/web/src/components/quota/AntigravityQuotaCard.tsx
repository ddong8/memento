"use client";

import type { AgentQuotasResponse } from "@/lib/api-client";
import type { modelQuotaOf } from "@/lib/ask/model-limits";
import { fmt } from "@/lib/i18n";
import type { Translations } from "@/lib/i18n/zh-CN";
import {
  formatRelativeReset,
  getQuotaCardStyle,
  getQuotaColor,
  type AgyQuotaGroupData,
} from "./quota-format";
import { ActiveInChatBadge, QuotaModelsToggleButton, QuotaToolErrorAlert } from "./QuotaToolShared";

type ToolQuotaInfo = NonNullable<AgentQuotasResponse["tools"]>["antigravity"];
type ResolvedModelQuota = ReturnType<typeof modelQuotaOf>;

export interface AntigravityQuotaCardProps {
  agy: ToolQuotaInfo;
  agyModelQuota: ResolvedModelQuota;
  quotaGroups: AgyQuotaGroupData[];
  isActive: boolean;
  deviceOffline: boolean;
  isStaleLive: boolean;
  expanded: boolean;
  onToggleExpand: () => void;
  qt: Translations["quota"];
}

export function AntigravityQuotaCard({
  agy,
  agyModelQuota,
  quotaGroups,
  isActive,
  deviceOffline,
  isStaleLive,
  expanded,
  onToggleExpand,
  qt,
}: AntigravityQuotaCardProps) {
  return (
    <div style={getQuotaCardStyle(isActive)}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: 1, overflow: "hidden" }}>
          <div
            style={{
              width: 30,
              height: 30,
              borderRadius: 8,
              background: "var(--aurora-accent-soft)",
              color: "var(--aurora-accent)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontWeight: 700,
              fontSize: 14,
              flexShrink: 0,
            }}
          >
            A
          </div>
          <div style={{ minWidth: 0, flex: 1, overflow: "hidden" }}>
            <div
              style={{
                fontSize: 14,
                fontWeight: 600,
                color: "var(--aurora-fg1)",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              Google Antigravity
            </div>
            <div
              style={{
                fontSize: 11.5,
                color: "var(--aurora-fg3)",
                marginTop: 1,
                display: "flex",
                alignItems: "center",
                gap: 4,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {agy?.account_email || agy?.account_name || (agy?.available ? qt.localServiceLinked : qt.localServiceMissing)}
              </span>
              {agy?.probe_source && (
                <span style={{ fontSize: 10, color: "var(--aurora-fg4)", flexShrink: 0 }}>· {agy.probe_source}</span>
              )}
            </div>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <ActiveInChatBadge active={isActive} label={qt.activeInChat} />
          {agy?.available ? (
            deviceOffline ? (
              <span className="quota-badge-amber px-2.5 py-0.5 rounded-full text-[11px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0">
                <span className="w-1.5 h-1.5 rounded-full bg-[var(--aurora-warn)] shrink-0" />
                <span>{agy?.plan_name || "Google AI Pro"}</span>
                <span className="text-[10px] font-normal opacity-80 hidden sm:inline">{qt.offlineCache}</span>
              </span>
            ) : (
              <span className="quota-badge-blue px-2.5 py-0.5 rounded-full text-[11px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0">
                <span className={`w-1.5 h-1.5 rounded-full ${isStaleLive ? "bg-[var(--aurora-warn)]" : "bg-[var(--aurora-success)]"} shrink-0`} />
                <span>{agy?.plan_name || "Google AI Pro"}</span>
                <span className="text-[10px] font-normal opacity-75 hidden sm:inline">
                  {isStaleLive ? qt.cached : qt.online}
                </span>
              </span>
            )
          ) : (
            <span
              className="quota-badge-neutral px-2.5 py-0.5 rounded-full text-[11px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
              style={{ color: "var(--aurora-danger)" }}
            >
              <span className="w-1.5 h-1.5 rounded-full bg-[var(--aurora-danger)] shrink-0" />
              {qt.notStarted}
            </span>
          )}
        </div>
      </div>

      {!agy?.available && <QuotaToolErrorAlert message={agy?.error || qt.agyFallbackError} />}

      {agy?.available &&
        (agyModelQuota?.perModel ? agyModelQuota.percent : agy?.remaining_percent) != null &&
        (() => {
          const own = agyModelQuota?.perModel ? agyModelQuota : undefined;
          const pct = (own ? own.percent : agy.remaining_percent) as number;
          const resetTime = own ? own.resetTime : agy.reset_time;
          const quotaColor = getQuotaColor(pct);
          const primaryModel =
            agy?.models?.find((m) => m.model_id && m.model_id === agy.default_model) ||
            agy?.models?.find((m) => m.remaining_percent === agy.remaining_percent) ||
            agy?.models?.[0];
          return (
            <div>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 12, marginBottom: 6 }}>
                <span style={{ color: "var(--aurora-fg3)" }}>
                  {own
                    ? fmt(qt.currentModelQuota, { label: own.label })
                    : fmt(qt.defaultModelQuota, { label: primaryModel?.label || "Antigravity" })}
                </span>
                <span style={{ fontWeight: 600, color: quotaColor.text }}>
                  {fmt(qt.remainingSuffix, { pct: Math.round(pct) })}
                </span>
              </div>
              <div
                style={{
                  height: 7,
                  borderRadius: 999,
                  background: "var(--aurora-chip)",
                  border: "1px solid var(--aurora-border)",
                  overflow: "hidden",
                }}
              >
                <div
                  style={{
                    height: "100%",
                    width: `${Math.min(100, Math.max(0, pct))}%`,
                    borderRadius: 999,
                    background: quotaColor.fill,
                    transition: "width 0.4s ease",
                  }}
                />
              </div>
              {resetTime && (
                <div style={{ fontSize: 11, color: "var(--aurora-fg4)", marginTop: 5, textAlign: "right" }}>
                  {formatRelativeReset(resetTime, qt)}
                </div>
              )}
            </div>
          );
        })()}

      {agy?.available && quotaGroups.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {quotaGroups.map((group) => (
            <div
              key={group.name}
              style={{
                padding: "10px 12px",
                borderRadius: 10,
                background: "var(--aurora-chip)",
                border: "1px solid var(--aurora-border)",
              }}
            >
              <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--aurora-fg2)", marginBottom: 6 }}>
                {group.name}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {group.buckets.map((bucket) => {
                  const used = Math.max(0, Math.min(100, Math.round(100 - bucket.remaining_percent)));
                  return (
                    <div key={bucket.label} style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0 }}>
                      <span style={{ fontSize: 11, color: "var(--aurora-fg3)" }}>{bucket.label}</span>
                      <div style={{ display: "flex", alignItems: "baseline", gap: 6 }}>
                        <span style={{ fontSize: 13, fontWeight: 700, color: used > 85 ? "var(--aurora-danger)" : "var(--aurora-fg1)" }}>
                          {fmt(qt.usedPercent, { used })}
                        </span>
                        <span style={{ fontSize: 11, color: "var(--aurora-fg3)" }}>
                          {fmt(qt.leftPercent, { left: 100 - used })}
                        </span>
                      </div>
                      {bucket.reset_time && (
                        <span style={{ fontSize: 10.5, color: "var(--aurora-fg3)", marginTop: 2 }}>
                          {formatRelativeReset(bucket.reset_time, qt)}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}

      {agy?.available &&
        agy?.details &&
        [
          agy.details.available_prompt_credits,
          agy.details.monthly_prompt_credits,
          agy.details.available_flow_credits,
          agy.details.monthly_flow_credits,
        ].some((v) => v != null) && (
          <div
            className="grid grid-cols-1 sm:grid-cols-2 gap-2"
            style={{
              padding: "8px 10px",
              borderRadius: 8,
              background: "var(--aurora-chip)",
              border: "1px solid var(--aurora-border)",
            }}
          >
            <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              <span style={{ fontSize: 11, color: "var(--aurora-fg3)" }}>Prompt Credits</span>
              <span style={{ fontSize: 12, fontWeight: 600, color: "var(--aurora-fg1)" }}>
                {agy.details.available_prompt_credits ?? "-"} / {agy.details.monthly_prompt_credits ?? "-"}
              </span>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              <span style={{ fontSize: 11, color: "var(--aurora-fg3)" }}>Flow Credits</span>
              <span style={{ fontSize: 12, fontWeight: 600, color: "var(--aurora-fg1)" }}>
                {agy.details.available_flow_credits ?? "-"} / {agy.details.monthly_flow_credits ?? "-"}
              </span>
            </div>
          </div>
        )}

      {agy?.available && agy?.models && agy.models.length > 0 && (
        <div>
          <QuotaModelsToggleButton
            expanded={expanded}
            label={expanded ? qt.collapseAllModels : fmt(qt.viewAllModels, { count: agy.models.length })}
            onToggle={onToggleExpand}
          />
          {expanded && (
            <div
              style={{
                marginTop: 8,
                display: "flex",
                flexDirection: "column",
                gap: 6,
                padding: "8px 10px",
                borderRadius: 8,
                background: "var(--aurora-chip)",
                border: "1px solid var(--aurora-border)",
                maxHeight: "180px",
                overflowY: "auto",
              }}
            >
              {agy.models.map((m, idx) => {
                const current = Boolean(agyModelQuota?.perModel && m.model_id && m.model_id === agyModelQuota.modelId);
                return (
                  <div
                    key={idx}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      fontSize: 11.5,
                      padding: "3px 0",
                    }}
                  >
                    <span
                      style={{
                        color: current ? "var(--aurora-accent)" : "var(--aurora-fg1)",
                        fontWeight: current ? 700 : 500,
                        textOverflow: "ellipsis",
                        overflow: "hidden",
                        whiteSpace: "nowrap",
                        maxWidth: "260px",
                      }}
                    >
                      {m.label}
                      {current ? qt.currentChatTag : ""}
                    </span>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      {m.remaining_percent != null ? (
                        <span className="quota-badge-blue px-2 py-0.5 rounded text-[11px] font-semibold">
                          {m.status_text || `${m.remaining_percent}%`}
                        </span>
                      ) : (
                        <span className="quota-badge-neutral px-2 py-0.5 rounded text-[10.5px] font-medium">
                          {m.status_text || qt.unlimited}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
