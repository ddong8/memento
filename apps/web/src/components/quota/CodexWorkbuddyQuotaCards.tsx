"use client";

import type { AgentQuotasResponse } from "@/lib/api-client";
import { BrandMark } from "@/components/aurora/BrandMark";
import { fmt } from "@/lib/i18n";
import type { Translations } from "@/lib/i18n/zh-CN";
import { getQuotaCardStyle } from "./quota-format";
import { ActiveInChatBadge, QuotaModelsToggleButton, QuotaToolErrorAlert } from "./QuotaToolShared";

type CodexQuotaInfo = NonNullable<AgentQuotasResponse["tools"]>["codex"];
type WorkbuddyQuotaInfo = NonNullable<AgentQuotasResponse["tools"]>["workbuddy"];

const BADGE_SUCCESS =
  "bg-[var(--aurora-success-soft)] text-[var(--aurora-success)] border border-[color-mix(in_srgb,var(--aurora-success)_28%,transparent)]";
const BADGE_WARN =
  "bg-[var(--aurora-warn-soft)] text-[var(--aurora-warn)] border border-[color-mix(in_srgb,var(--aurora-warn)_28%,transparent)]";
const BADGE_DANGER =
  "bg-[var(--aurora-danger-soft)] text-[var(--aurora-danger)] border border-[color-mix(in_srgb,var(--aurora-danger)_28%,transparent)]";

interface SharedCardProps {
  isActive: boolean;
  deviceOffline: boolean;
  isStaleLive: boolean;
  expanded: boolean;
  onToggleExpand: () => void;
  qt: Translations["quota"];
}

export function CodexQuotaCard({
  codex,
  isActive,
  deviceOffline,
  isStaleLive,
  expanded,
  onToggleExpand,
  qt,
}: SharedCardProps & { codex: CodexQuotaInfo }) {
  return (
    <div style={getQuotaCardStyle(isActive)}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: 1, overflow: "hidden" }}>
          <div
            style={{
              width: 30,
              height: 30,
              borderRadius: 8,
              background: "var(--aurora-success-soft)",
              color: "var(--aurora-success)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontWeight: 700,
              fontSize: 14,
              flexShrink: 0,
            }}
          >
            O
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
              OpenAI Codex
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
                {codex?.account_email
                  ? `${codex.account_name ? codex.account_name + " · " : ""}${codex.account_email}`
                  : codex?.available
                  ? qt.codexAgent
                  : qt.localCredsMissing}
              </span>
              {codex?.probe_source && (
                <span style={{ fontSize: 10, color: "var(--aurora-fg4)", flexShrink: 0 }}>· {codex.probe_source}</span>
              )}
            </div>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <ActiveInChatBadge active={isActive} label={qt.activeInChat} />
          {codex?.available ? (
            deviceOffline ? (
              <span className={`${BADGE_WARN} px-2.5 py-0.5 rounded-full text-[11px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0`}>
                <span className="w-1.5 h-1.5 rounded-full bg-[var(--aurora-warn)] shrink-0" />
                <span>{codex?.plan_name || "ChatGPT Plus"}</span>
                <span className="text-[10px] font-normal opacity-80 hidden sm:inline">{qt.offlineCache}</span>
              </span>
            ) : (
              <span className={`${BADGE_SUCCESS} px-2.5 py-0.5 rounded-full text-[11px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0`}>
                <span className={`w-1.5 h-1.5 rounded-full ${isStaleLive ? "bg-[var(--aurora-warn)]" : "bg-[var(--aurora-success)]"} shrink-0`} />
                <span>{codex?.plan_name || "ChatGPT Plus"}</span>
                <span className="text-[10px] font-normal opacity-75 hidden sm:inline">
                  {isStaleLive ? qt.cached : qt.authorized}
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

      {!codex?.available && <QuotaToolErrorAlert message={codex?.error || qt.codexFallbackError} />}

      {codex?.available && (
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
            <span style={{ color: "var(--aurora-fg3)" }}>{qt.quotaMechanism}</span>
            <span className={`${BADGE_SUCCESS} px-2 py-0.5 rounded text-[11px] font-semibold whitespace-nowrap shrink-0`}>
              {codex.quota_type === "token_payg"
                ? qt.codexPayg
                : codex.tier === "FREE"
                ? qt.codexFreeQueue
                : qt.codexPlusWindow}
            </span>
          </div>
          <div style={{ fontSize: 11.5, color: "var(--aurora-fg2)", lineHeight: 1.5 }}>
            {codex.quota_desc || qt.codexDefaultDesc}
          </div>
        </div>
      )}

      {codex?.available && codex?.models && codex.models.length > 0 && (
        <div>
          <QuotaModelsToggleButton
            expanded={expanded}
            label={expanded ? qt.collapseModels : fmt(qt.viewAvailableModels, { count: codex.models.length })}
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
              {codex.models.map((m, idx) => (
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
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <span className={`${BADGE_SUCCESS} px-2 py-0.5 rounded text-[11px] font-semibold`}>
                      {m.status_text || qt.plusProtected}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function WorkbuddyQuotaCard({
  workbuddy,
  isActive,
  deviceOffline,
  isStaleLive,
  expanded,
  onToggleExpand,
  qt,
}: SharedCardProps & { workbuddy: WorkbuddyQuotaInfo }) {
  return (
    <div style={getQuotaCardStyle(isActive)}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: 1, overflow: "hidden" }}>
          <div
            style={{
              width: 30,
              height: 30,
              borderRadius: 8,
              background: "var(--aurora-success-soft)",
              color: "var(--aurora-success)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <BrandMark id="workbuddy" size={18} colored />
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
              WorkBuddy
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
                {workbuddy?.account_name
                  ? `${workbuddy.account_name}${workbuddy.account_email ? " · " + workbuddy.account_email : ""}`
                  : workbuddy?.available
                  ? qt.workbuddyDesc
                  : qt.localCredsMissing}
              </span>
              {workbuddy?.probe_source && (
                <span style={{ fontSize: 10, color: "var(--aurora-fg4)", flexShrink: 0 }}>· {workbuddy.probe_source}</span>
              )}
            </div>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <ActiveInChatBadge active={isActive} label={qt.activeInChat} />
          {workbuddy?.available ? (
            deviceOffline ? (
              <span className={`${BADGE_WARN} px-2.5 py-0.5 rounded-full text-[11px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0`}>
                <span className="w-1.5 h-1.5 rounded-full bg-[var(--aurora-warn)] shrink-0" />
                <span>{workbuddy?.plan_name || "WorkBuddy 个人版"}</span>
                <span className="text-[10px] font-normal opacity-80 hidden sm:inline">{qt.offlineCache}</span>
              </span>
            ) : (
              <span className={`${BADGE_SUCCESS} px-2.5 py-0.5 rounded-full text-[11px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0`}>
                <span className={`w-1.5 h-1.5 rounded-full ${isStaleLive ? "bg-[var(--aurora-warn)]" : "bg-[var(--aurora-success)]"} shrink-0`} />
                <span>{workbuddy?.plan_name || "WorkBuddy 个人版"}</span>
                <span className="text-[10px] font-normal opacity-75 hidden sm:inline">
                  {isStaleLive ? qt.cached : qt.connected}
                </span>
              </span>
            )
          ) : (
            <span className={`${BADGE_DANGER} px-2.5 py-0.5 rounded-full text-[11px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0`}>
              <span className="w-1.5 h-1.5 rounded-full bg-[var(--aurora-danger)] shrink-0" />
              {qt.notRunning}
            </span>
          )}
        </div>
      </div>

      {!workbuddy?.available && <QuotaToolErrorAlert message={workbuddy?.error || qt.workbuddyFallbackError} />}

      {workbuddy?.available && (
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
            <span style={{ color: "var(--aurora-fg3)" }}>{qt.localGatewayAndQuota}</span>
            <span className={`${BADGE_SUCCESS} px-2 py-0.5 rounded text-[11px] font-semibold whitespace-nowrap shrink-0`}>
              {workbuddy.details?.gateway_online || workbuddy.details?.gateway_alive
                ? qt.acpGatewayOnline
                : qt.dynamicFreeCalls}
            </span>
          </div>
          <div style={{ fontSize: 11.5, color: "var(--aurora-fg2)", lineHeight: 1.5 }}>
            {workbuddy.quota_desc || qt.workbuddyDefaultDesc}
          </div>
        </div>
      )}

      {workbuddy?.available && workbuddy?.models && workbuddy.models.length > 0 && (
        <div>
          <QuotaModelsToggleButton
            expanded={expanded}
            label={expanded ? qt.collapseModels : fmt(qt.viewAvailableModels, { count: workbuddy.models.length })}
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
              {workbuddy.models.map((m, idx) => (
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
                  <span className={`${BADGE_SUCCESS} px-2 py-0.5 rounded text-[11px] font-semibold`}>
                    {m.status_text || qt.freeQuotaAvailable}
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
