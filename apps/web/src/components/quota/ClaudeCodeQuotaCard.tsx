"use client";

import type { AgentQuotasResponse } from "@/lib/api-client";
import { fmt } from "@/lib/i18n";
import type { Translations } from "@/lib/i18n/zh-CN";
import { formatRelativeReset, getQuotaCardStyle, getQuotaColor } from "./quota-format";
import { ActiveInChatBadge, QuotaModelsToggleButton, QuotaToolErrorAlert } from "./QuotaToolShared";

type ClaudeQuotaInfo = NonNullable<AgentQuotasResponse["tools"]>["claude_code"];

export interface ClaudeCodeQuotaCardProps {
  claude: ClaudeQuotaInfo;
  isActive: boolean;
  deviceOffline: boolean;
  isStaleLive: boolean;
  expanded: boolean;
  onToggleExpand: () => void;
  qt: Translations["quota"];
}

export function ClaudeCodeQuotaCard({
  claude,
  isActive,
  deviceOffline,
  isStaleLive,
  expanded,
  onToggleExpand,
  qt,
}: ClaudeCodeQuotaCardProps) {
  return (
    <div style={getQuotaCardStyle(isActive)}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: 1, overflow: "hidden" }}>
          <div
            style={{
              width: 30,
              height: 30,
              borderRadius: 8,
              background: "var(--aurora-warn-soft)",
              color: "var(--aurora-warn)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontWeight: 700,
              fontSize: 14,
              flexShrink: 0,
            }}
          >
            C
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
              Claude Code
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
                {claude?.account_email || claude?.account_name || (claude?.available ? qt.claudeAuthorized : qt.localCredsMissing)}
              </span>
              {claude?.probe_source && (
                <span style={{ fontSize: 10, color: "var(--aurora-fg4)", flexShrink: 0 }}>· {claude.probe_source}</span>
              )}
            </div>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <ActiveInChatBadge active={isActive} label={qt.activeInChat} />
          {claude?.available ? (
            deviceOffline ? (
              <span className="quota-badge-amber px-2.5 py-0.5 rounded-full text-[11px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0">
                <span className="w-1.5 h-1.5 rounded-full bg-[var(--aurora-warn)] shrink-0" />
                <span>{claude?.plan_name || "Claude Pro"}</span>
                <span className="text-[10px] font-normal opacity-80 hidden sm:inline">{qt.offlineCache}</span>
              </span>
            ) : (
              <span className="quota-badge-amber px-2.5 py-0.5 rounded-full text-[11px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0">
                <span className={`w-1.5 h-1.5 rounded-full ${isStaleLive ? "bg-[var(--aurora-warn)]" : "bg-[var(--aurora-success)]"} shrink-0`} />
                <span>{claude?.plan_name || "Claude Pro"}</span>
                <span className="text-[10px] font-normal opacity-75 hidden sm:inline">
                  {isStaleLive ? qt.cached : qt.authorized}
                </span>
              </span>
            )
          ) : (
            <span
              className="quota-badge-neutral px-2.5 py-0.5 rounded-full text-[11px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
              style={{ color: "var(--aurora-danger)" }}
            >
              <span className="w-1.5 h-1.5 rounded-full bg-[var(--aurora-danger)] shrink-0" />
              {qt.notDetected}
            </span>
          )}
        </div>
      </div>

      {!claude?.available && <QuotaToolErrorAlert message={claude?.error || qt.claudeFallbackError} />}

      {claude?.available && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {claude.remaining_percent != null ? (
            (() => {
              const quotaColor = getQuotaColor(claude.remaining_percent);
              const sevenDay = claude.details?.seven_day_utilization;
              const fiveHour = claude.details?.five_hour_utilization;
              const isCritical = claude.details?.severity === "critical" || (sevenDay != null && sevenDay >= 95);

              return (
                <>
                  {isCritical && (
                    <div
                      style={{
                        fontSize: 11.5,
                        color: "var(--aurora-danger)",
                        background: "var(--aurora-danger-soft)",
                        border: "1px solid color-mix(in srgb, var(--aurora-danger) 30%, transparent)",
                        padding: "6px 10px",
                        borderRadius: 6,
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        fontWeight: 500,
                      }}
                    >
                      <svg
                        width="14"
                        height="14"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        style={{ flexShrink: 0 }}
                      >
                        <circle cx="12" cy="12" r="10" />
                        <line x1="12" y1="8" x2="12" y2="12" />
                        <line x1="12" y1="16" x2="12.01" y2="16" />
                      </svg>
                      <span>{fmt(qt.claudeCritical, { fiveHour: fiveHour ?? 0, sevenDay: sevenDay ?? 0 })}</span>
                    </div>
                  )}

                  <div
                    className="grid grid-cols-1 sm:grid-cols-2 gap-2"
                    style={{
                      padding: "10px 12px",
                      borderRadius: 10,
                      background: "var(--aurora-chip)",
                      border: "1px solid var(--aurora-border)",
                    }}
                  >
                    <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                      <span style={{ fontSize: 11, color: "var(--aurora-fg3)" }}>{qt.sevenDayWindow}</span>
                      <div style={{ display: "flex", alignItems: "baseline", gap: 6 }}>
                        <span
                          style={{
                            fontSize: 13,
                            fontWeight: 700,
                            color: sevenDay != null && sevenDay > 85 ? "var(--aurora-danger)" : "var(--aurora-fg1)",
                          }}
                        >
                          {sevenDay != null ? fmt(qt.usedPercent, { used: sevenDay }) : "-"}
                        </span>
                        {sevenDay != null && (
                          <span style={{ fontSize: 11, color: "var(--aurora-fg3)" }}>
                            {fmt(qt.leftPercent, { left: Math.max(0, 100 - sevenDay) })}
                          </span>
                        )}
                      </div>
                      {claude.details?.seven_day_resets_at && (
                        <span style={{ fontSize: 10.5, color: "var(--aurora-fg3)", marginTop: 2 }}>
                          {formatRelativeReset(claude.details.seven_day_resets_at, qt)}
                        </span>
                      )}
                    </div>

                    <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                      <span style={{ fontSize: 11, color: "var(--aurora-fg3)" }}>{qt.fiveHourWindow}</span>
                      <div style={{ display: "flex", alignItems: "baseline", gap: 6 }}>
                        <span
                          style={{
                            fontSize: 13,
                            fontWeight: 700,
                            color: fiveHour != null && fiveHour > 85 ? "var(--aurora-danger)" : "var(--aurora-fg1)",
                          }}
                        >
                          {fiveHour != null ? fmt(qt.usedPercent, { used: fiveHour }) : "-"}
                        </span>
                        {fiveHour != null && (
                          <span style={{ fontSize: 11, color: "var(--aurora-fg3)" }}>
                            {fmt(qt.leftPercent, { left: Math.max(0, 100 - fiveHour) })}
                          </span>
                        )}
                      </div>
                      {claude.details?.five_hour_resets_at && (
                        <span style={{ fontSize: 10.5, color: "var(--aurora-fg3)", marginTop: 2 }}>
                          {formatRelativeReset(claude.details.five_hour_resets_at, qt)}
                        </span>
                      )}
                    </div>
                  </div>

                  <div>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        fontSize: 12,
                        marginBottom: 6,
                      }}
                    >
                      <span style={{ color: "var(--aurora-fg3)" }}>{qt.bottleneckQuota}</span>
                      <span style={{ fontWeight: 600, color: quotaColor.text }}>
                        {fmt(qt.remainingSuffix, { pct: claude.remaining_percent })}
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
                          width: `${Math.min(100, Math.max(0, claude.remaining_percent))}%`,
                          borderRadius: 999,
                          background: quotaColor.fill,
                          transition: "width 0.4s ease",
                        }}
                      />
                    </div>
                  </div>
                </>
              );
            })()
          ) : (
            <div
              style={{
                padding: "10px 12px",
                borderRadius: 8,
                background: "var(--aurora-chip)",
                border: "1px solid var(--aurora-border)",
                display: "flex",
                flexDirection: "column",
                gap: 4,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 12 }}>
                <span style={{ color: "var(--aurora-fg3)" }}>{qt.rateLimitMode}</span>
                <span style={{ fontWeight: 600, color: "var(--aurora-warn)" }}>
                  {claude.quota_type === "token_payg" ? qt.paygMode : qt.slidingWindowMode}
                </span>
              </div>
              <div style={{ fontSize: 11.5, color: "var(--aurora-fg2)", lineHeight: 1.5 }}>
                {claude.quota_desc || qt.claudeQuotaDefaultDesc}
              </div>
            </div>
          )}
        </div>
      )}

      {claude?.available && claude?.models && claude.models.length > 0 && (
        <div>
          <QuotaModelsToggleButton
            expanded={expanded}
            label={
              expanded
                ? qt.collapseModels
                : fmt(qt.viewClaudeModels, {
                    count: claude.models.length,
                    mode: claude.quota_type === "token_payg" ? qt.paygShort : qt.sharedSubShort,
                  })
            }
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
              <div
                style={{
                  fontSize: 10.5,
                  color: "var(--aurora-fg3)",
                  paddingBottom: 4,
                  borderBottom: "1px dashed var(--aurora-border)",
                }}
              >
                {claude.quota_type === "token_payg"
                  ? claude.details?.custom_gateway
                    ? fmt(qt.claudeGatewayBilling, { gateway: String(claude.details.custom_gateway) })
                    : qt.claudeApiBilling
                  : qt.claudeSharedBilling}
              </div>
              {claude.models.map((m, idx) => (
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
                  <span style={{ color: "var(--aurora-fg1)", fontWeight: 500 }}>{m.label}</span>
                  <span className="quota-badge-amber px-2 py-0.5 rounded text-[11px] font-semibold">
                    {m.status_text || (m.remaining_percent != null ? `${m.remaining_percent}%` : qt.available)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
