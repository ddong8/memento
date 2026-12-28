"use client";

import type { AgentQuotasResponse } from "@/lib/api-client";
import { BrandMark } from "@/components/aurora/BrandMark";
import { fmt } from "@/lib/i18n";
import type { Translations } from "@/lib/i18n/zh-CN";
import { getQuotaCardStyle } from "./quota-format";
import { ActiveInChatBadge, QuotaModelsToggleButton, QuotaToolErrorAlert } from "./QuotaToolShared";

type GeminiQuotaInfo = NonNullable<AgentQuotasResponse["tools"]>["gemini"];

const BADGE_DANGER =
  "bg-[var(--aurora-danger-soft)] text-[var(--aurora-danger)] border border-[color-mix(in_srgb,var(--aurora-danger)_28%,transparent)]";

export interface GeminiQuotaCardProps {
  gemini: GeminiQuotaInfo;
  isActive: boolean;
  deviceOffline: boolean;
  isStaleLive: boolean;
  expanded: boolean;
  onToggleExpand: () => void;
  qt: Translations["quota"];
}

export function GeminiQuotaCard({
  gemini,
  isActive,
  deviceOffline,
  isStaleLive,
  expanded,
  onToggleExpand,
  qt,
}: GeminiQuotaCardProps) {
  const subtitleText = gemini?.account_email || (gemini?.available ? qt.geminiDesc : "");

  return (
    <div style={getQuotaCardStyle(isActive)} data-testid="gemini-quota-card">
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: 1, overflow: "hidden" }}>
          <div
            style={{
              width: 30,
              height: 30,
              borderRadius: 8,
              background: "var(--aurora-info-soft)",
              color: "var(--aurora-info)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <BrandMark id="gemini" size={18} colored />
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
              Gemini CLI
            </div>
            {(subtitleText || gemini?.probe_source) && (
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
                {subtitleText && (
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {subtitleText}
                  </span>
                )}
                {gemini?.probe_source && (
                  <span style={{ fontSize: 10, color: "var(--aurora-fg4)", flexShrink: 0 }}>
                    {subtitleText ? `· ${gemini.probe_source}` : gemini.probe_source}
                  </span>
                )}
              </div>
            )}
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <ActiveInChatBadge active={isActive} label={qt.activeInChat} />
          {gemini?.available ? (
            deviceOffline ? (
              <span className="quota-badge-amber px-2.5 py-0.5 rounded-full text-[11px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0">
                <span className="w-1.5 h-1.5 rounded-full bg-[var(--aurora-warn)] shrink-0" />
                <span>{gemini?.plan_name || "Gemini CLI"}</span>
                <span className="text-[10px] font-normal opacity-80 hidden sm:inline">{qt.offlineCache}</span>
              </span>
            ) : (
              <span
                className={`${isActive ? "quota-badge-blue" : "quota-badge-emerald"} px-2.5 py-0.5 rounded-full text-[11px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0`}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    isStaleLive
                      ? "bg-[var(--aurora-warn)]"
                      : isActive
                      ? "bg-[var(--aurora-accent)]"
                      : "bg-[var(--aurora-success)]"
                  } shrink-0`}
                />
                <span>{gemini?.plan_name || "Gemini CLI"}</span>
                <span className="text-[10px] font-normal opacity-75 hidden sm:inline">
                  {isStaleLive ? qt.cached : qt.connected}
                </span>
              </span>
            )
          ) : (
            <span className={`${BADGE_DANGER} px-2.5 py-0.5 rounded-full text-[11px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0`}>
              <span className="w-1.5 h-1.5 rounded-full bg-[var(--aurora-danger)] shrink-0" />
              {qt.notConfigured}
            </span>
          )}
        </div>
      </div>

      {!gemini?.available && <QuotaToolErrorAlert message={gemini?.error || qt.geminiFallbackError} />}

      {gemini?.available && (
        <div
          style={{
            padding: "10px 12px",
            borderRadius: 8,
            background: "var(--aurora-chip)",
            border: "1px solid var(--aurora-border)",
            display: "flex",
            flexDirection: "column",
            gap: 6,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 12 }}>
            <span style={{ color: "var(--aurora-fg3)", display: "inline-flex", alignItems: "center", gap: 6 }}>
              <span
                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                  deviceOffline || isStaleLive ? "bg-[var(--aurora-warn)]" : "bg-[var(--aurora-success)]"
                }`}
              />
              <span>{qt.quotaMechanism}</span>
            </span>
            <span className="quota-badge-emerald px-2 py-0.5 rounded text-[11px] font-semibold whitespace-nowrap shrink-0">
              {gemini.quota_type === "token_payg"
                ? qt.paygMode
                : gemini.tier || gemini.plan_name || qt.available}
            </span>
          </div>
          <div style={{ fontSize: 11.5, color: "var(--aurora-fg2)", lineHeight: 1.5 }}>
            {gemini.quota_desc || qt.geminiDefaultDesc}
          </div>
        </div>
      )}

      {gemini?.available && gemini?.models && gemini.models.length > 0 && (
        <div>
          <QuotaModelsToggleButton
            expanded={expanded}
            label={expanded ? qt.collapseModels : fmt(qt.viewAvailableModels, { count: gemini.models.length })}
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
              {gemini.models.map((m, idx) => (
                <div
                  key={m.model_id || idx}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    fontSize: 11.5,
                    padding: "3px 0",
                  }}
                >
                  <span style={{ color: "var(--aurora-fg1)", fontWeight: 500 }}>{m.label}</span>
                  <span className="quota-badge-emerald px-2 py-0.5 rounded text-[11px] font-semibold">
                    {m.status_text ||
                      (m.remaining_percent != null
                        ? fmt(qt.remainingSuffix, { pct: Math.round(m.remaining_percent) })
                        : qt.available)}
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
