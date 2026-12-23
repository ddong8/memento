"use client";

import { useEffect, useState, useTransition, useMemo } from "react";
import { api, type AgentQuotasResponse } from "@/lib/api-client";
import { Glass } from "@/components/aurora/primitives";
import { Icon } from "@/components/aurora/Icon";
import { BrandMark } from "@/components/aurora/BrandMark";
import {
  resolveQuotaToolsOrder,
  normalizeToolKey,
  type QuotaToolKey,
} from "./AgentQuotaPopover";
import { isQuotaOffline, quotaDeviceBadge } from "@/lib/ask/quota-status";
import { subscribeDeviceWakeups } from "@/lib/ask/device-polling";
import { onLiveEvent } from "@/lib/live-events";

export interface AgentQuotaCardProps {
  deviceId?: string;
  activeTool?: string;
  recentTools?: string[];
}

const BADGE_SUCCESS =
  "bg-[var(--aurora-success-soft)] text-[var(--aurora-success)] border border-[color-mix(in_srgb,var(--aurora-success)_28%,transparent)]";
const BADGE_WARN =
  "bg-[var(--aurora-warn-soft)] text-[var(--aurora-warn)] border border-[color-mix(in_srgb,var(--aurora-warn)_28%,transparent)]";
const BADGE_INFO =
  "bg-[var(--aurora-info-soft)] text-[var(--aurora-info)] border border-[color-mix(in_srgb,var(--aurora-info)_28%,transparent)]";
const BADGE_NEUTRAL =
  "bg-[var(--aurora-chip)] text-[var(--aurora-fg2)] border border-[var(--aurora-border-strong)]";

function formatRelativeReset(isoStr?: string | null): string {
  if (!isoStr) return "";
  try {
    const d = new Date(isoStr);
    const diffMs = d.getTime() - Date.now();
    if (diffMs <= 0) return "即将重置";
    const mins = Math.floor(diffMs / 60000);
    if (mins < 60) return `${mins} 分钟后重置`;
    const hours = Math.floor(mins / 60);
    const remMins = mins % 60;
    return `${hours} 小时 ${remMins} 分钟后重置`;
  } catch {
    return "";
  }
}

export function AgentQuotaCard({ deviceId, activeTool, recentTools }: AgentQuotaCardProps) {
  const [data, setData] = useState<AgentQuotasResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [expandedAgy, setExpandedAgy] = useState(true);
  const [, startTransition] = useTransition();

  const normalizedActive = normalizeToolKey(activeTool);
  const toolsOrder = useMemo(
    () => resolveQuotaToolsOrder(activeTool, recentTools),
    [activeTool, recentTools]
  );

  const loadQuotas = async (forceRefresh = false) => {
    try {
      if (forceRefresh) setRefreshing(true);
      else setLoading(true);

      const res = forceRefresh
        ? await api.refreshAgentQuotas(deviceId)
        : await api.getAgentQuotas(deviceId, { skipCache: true });

      startTransition(() => {
        setData(res);
      });
    } catch (e) {
      console.error("Failed to load agent quotas:", e);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    let alive = true;
    const fetchLatest = () => {
      api
        .getAgentQuotas(deviceId, { skipCache: true })
        .then((res) => {
          if (!alive) return;
          startTransition(() => {
            setData(res);
          });
        })
        .catch((e) => {
          console.error("Failed to load agent quotas:", e);
        })
        .finally(() => {
          if (alive) {
            setLoading(false);
            setRefreshing(false);
          }
        });
    };
    fetchLatest();
    const offDevice = subscribeDeviceWakeups(fetchLatest);
    const offQuotas = onLiveEvent("device_quotas", fetchLatest);
    return () => {
      alive = false;
      offDevice();
      offQuotas();
    };
  }, [deviceId]);

  const tools = data?.tools || {};
  const deviceOffline = isQuotaOffline(data);
  const deviceBadge = quotaDeviceBadge(data);
  const isStaleLive = Boolean(data?.stale && !deviceOffline && !data?.is_fallback);
  const agy = tools.antigravity;
  const claude = tools.claude_code;
  const codex = tools.codex;
  const workbuddy = tools.workbuddy;

  const getCardStyle = (toolKey: QuotaToolKey) => {
    const isCurrentActive = toolKey === normalizedActive;
    return {
      padding: "14px 16px",
      borderRadius: 14,
      border: isCurrentActive
        ? "1.5px solid var(--aurora-accent)"
        : "1px solid var(--aurora-border)",
      background: "var(--aurora-surface-solid)",
      boxShadow: isCurrentActive
        ? "0 0 0 1px color-mix(in srgb, var(--aurora-accent) 22%, transparent), 0 4px 16px -2px color-mix(in srgb, var(--aurora-accent) 16%, transparent)"
        : undefined,
      display: "flex",
      flexDirection: "column" as const,
      gap: 12,
      transition: "background-color 0.2s ease, border-color 0.2s ease, box-shadow 0.2s ease",
    };
  };

  const renderActiveBadge = (toolKey: QuotaToolKey) => {
    if (toolKey !== normalizedActive) return null;
    return (
      <span
        className="px-2 py-0.5 rounded-full text-[10px] font-semibold inline-flex items-center gap-1 whitespace-nowrap shrink-0"
        style={{
          background: "var(--aurora-accent-soft)",
          color: "var(--aurora-accent)",
          border: "1px solid var(--aurora-accent-border)",
        }}
      >
        <span className="w-1.5 h-1.5 rounded-full bg-[var(--aurora-accent)] animate-pulse shrink-0" />
        当前使用
      </span>
    );
  };

  const renderAntigravityCard = () => (
    <div key="antigravity" style={getCardStyle("antigravity")}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: 1, overflow: "hidden" }}>
          <div
            style={{
              width: 32,
              height: 32,
              borderRadius: 8,
              background: "var(--aurora-info-soft)",
              color: "var(--aurora-info)",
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
            <div style={{ fontSize: 13.5, fontWeight: 600, color: "var(--aurora-fg1)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              Google Antigravity
            </div>
            <div style={{ fontSize: 11, color: "var(--aurora-fg4)", marginTop: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {agy?.account_email || agy?.account_name || "已关联本地服务"}
            </div>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
          {renderActiveBadge("antigravity")}
          <span className={`${deviceOffline ? BADGE_WARN : BADGE_INFO} px-2.5 py-0.5 rounded-full text-[10.5px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0`}>
            <span className={`w-1.5 h-1.5 rounded-full ${!agy?.available ? "bg-[var(--aurora-danger)]" : deviceOffline || isStaleLive ? "bg-[var(--aurora-warn)]" : "bg-[var(--aurora-success)]"} shrink-0`} />
            <span>{agy?.plan_name || "Google AI Pro"}</span>
          </span>
        </div>
      </div>

      {/* Quota Progress */}
      <div>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 11.5, marginBottom: 5 }}>
          <span style={{ color: "var(--aurora-fg3)" }}>
            {agy?.models?.find((m) => m.remaining_percent != null)?.label || agy?.models?.[0]?.label || "Gemini 3.8 Flash"}
          </span>
          <span style={{ fontWeight: 600, color: (agy?.remaining_percent ?? 0) > 30 ? "var(--aurora-accent)" : (agy?.remaining_percent ?? 0) > 15 ? "var(--aurora-warn)" : "var(--aurora-danger)" }}>
            {agy?.remaining_percent != null ? `${agy.remaining_percent}% 剩余` : "活跃中"}
          </span>
        </div>
        {agy?.remaining_percent != null && (
          <div
            style={{
              height: 6,
              borderRadius: 999,
              background: "var(--aurora-chip)",
              border: "1px solid var(--aurora-border)",
              overflow: "hidden",
            }}
          >
            <div
              style={{
                height: "100%",
                width: `${Math.min(100, Math.max(0, agy.remaining_percent))}%`,
                borderRadius: 999,
                background: agy.remaining_percent > 30
                  ? "var(--aurora-accent)"
                  : agy.remaining_percent > 15
                    ? "var(--aurora-warn)"
                    : "var(--aurora-danger)",
                transition: "width 0.4s ease",
              }}
            />
          </div>
        )}
        {agy?.reset_time && (
          <div style={{ fontSize: 10.5, color: "var(--aurora-fg4)", marginTop: 4, display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 4 }}>
            <Icon name="clock" size={11} />
            <span>{formatRelativeReset(agy.reset_time)}</span>
          </div>
        )}
      </div>

      {/* Model accordion */}
      {agy?.models && agy.models.length > 0 && (
        <div style={{ borderTop: "1px dashed var(--aurora-border)", paddingTop: 8, marginTop: 2 }}>
          <button
            type="button"
            onClick={() => setExpandedAgy(!expandedAgy)}
            style={{
              background: "transparent",
              border: "none",
              padding: 0,
              cursor: "pointer",
              fontSize: 11,
              color: "var(--aurora-accent)",
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
            }}
          >
            <span>{expandedAgy ? "收起明细" : `查看 ${agy.models.length} 个模型额度`}</span>
            <Icon name={expandedAgy ? "chevron_up" : "chevron_down"} size={11} />
          </button>

          {expandedAgy && (
            <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 4, maxHeight: "140px", overflowY: "auto" }}>
              {agy.models.map((m, idx) => (
                <div key={idx} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11 }}>
                  <span style={{ maxWidth: "160px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--aurora-fg2)" }}>
                    {m.label}
                  </span>
                  <span className={`${BADGE_INFO} px-1.5 py-0.5 rounded text-[10.5px] font-semibold`}>
                    {m.status_text || (m.remaining_percent != null ? `${m.remaining_percent}%` : "无配额限制")}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );

  const renderClaudeCodeCard = () => (
    <div key="claude_code" style={getCardStyle("claude_code")}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: 1, overflow: "hidden" }}>
          <div
            style={{
              width: 32,
              height: 32,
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
            <div style={{ fontSize: 13.5, fontWeight: 600, color: "var(--aurora-fg1)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              Claude Code
            </div>
            <div style={{ fontSize: 11, color: "var(--aurora-fg4)", marginTop: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {claude?.account_email || "Anthropic 智能体"}
            </div>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
          {renderActiveBadge("claude_code")}
          <span className={`${BADGE_WARN} px-2.5 py-0.5 rounded-full text-[10.5px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0`}>
            <span className={`w-1.5 h-1.5 rounded-full ${!claude?.available ? "bg-[var(--aurora-danger)]" : deviceOffline || isStaleLive ? "bg-[var(--aurora-warn)]" : "bg-[var(--aurora-success)]"} shrink-0`} />
            <span>{claude?.plan_name || "Claude Pro"}</span>
          </span>
        </div>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 11.5 }}>
        <div style={{ display: "flex", justifyContent: "space-between", color: "var(--aurora-fg3)" }}>
          <span>授权状态</span>
          <span style={{ color: !claude?.available ? "var(--aurora-fg4)" : deviceOffline ? "var(--aurora-warn)" : "var(--aurora-success)", fontWeight: 500 }}>
            {!claude?.available ? "未检测到凭证" : deviceOffline ? "离线缓存" : "正常登录授权"}
          </span>
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", color: "var(--aurora-fg3)" }}>
          <span>订阅计划</span>
          <span style={{ color: "var(--aurora-fg2)", fontWeight: 500 }}>{claude?.tier || "PRO"}</span>
        </div>
        {claude?.remaining_percent != null ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <div style={{ display: "flex", justifyContent: "space-between", color: "var(--aurora-fg3)" }}>
              <span>滑动窗口额度</span>
              <span style={{ fontWeight: 600, color: claude.remaining_percent > 30 ? "var(--aurora-accent)" : claude.remaining_percent > 15 ? "var(--aurora-warn)" : "var(--aurora-danger)" }}>
                {claude.remaining_percent}% 剩余
              </span>
            </div>
            <div style={{ height: 5, borderRadius: 999, background: "var(--aurora-chip)", border: "1px solid var(--aurora-border)", overflow: "hidden" }}>
              <div
                style={{
                  height: "100%",
                  width: `${Math.min(100, Math.max(0, claude.remaining_percent))}%`,
                  borderRadius: 999,
                  background: claude.remaining_percent > 30 ? "var(--aurora-accent)" : claude.remaining_percent > 15 ? "var(--aurora-warn)" : "var(--aurora-danger)",
                }}
              />
            </div>
          </div>
        ) : (
          <div style={{ display: "flex", justifyContent: "space-between", color: "var(--aurora-fg3)" }}>
            <span>限流监控</span>
            <span style={{ color: "var(--aurora-fg4)" }}>5小时滑动窗口利用中</span>
          </div>
        )}
        {claude?.models && claude.models.length > 0 && (
          <div style={{ borderTop: "1px dashed var(--aurora-border)", paddingTop: 6, marginTop: 2, display: "flex", flexDirection: "column", gap: 3 }}>
            {claude.models.map((m, idx) => (
              <div key={idx} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11 }}>
                <span style={{ maxWidth: "160px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--aurora-fg2)" }}>{m.label}</span>
                <span className={`${BADGE_WARN} px-1.5 py-0.5 rounded text-[10.5px] font-semibold`}>
                  {m.status_text || (m.remaining_percent != null ? `${m.remaining_percent}%` : "可用")}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );

  const renderCodexCard = () => (
    <div key="codex" style={getCardStyle("codex")}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: 1, overflow: "hidden" }}>
          <div
            style={{
              width: 32,
              height: 32,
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
            <div style={{ fontSize: 13.5, fontWeight: 600, color: "var(--aurora-fg1)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              OpenAI Codex
            </div>
            <div style={{ fontSize: 11, color: "var(--aurora-fg4)", marginTop: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {codex?.account_email ? `${codex.account_name ? codex.account_name + " · " : ""}${codex.account_email}` : "Codex 智能体"}
            </div>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
          {renderActiveBadge("codex")}
          <span className={`${deviceOffline ? BADGE_WARN : BADGE_SUCCESS} px-2.5 py-0.5 rounded-full text-[10.5px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0`}>
            <span className={`w-1.5 h-1.5 rounded-full ${!codex?.available ? "bg-[var(--aurora-danger)]" : deviceOffline || isStaleLive ? "bg-[var(--aurora-warn)]" : "bg-[var(--aurora-success)]"} shrink-0`} />
            <span>{codex?.plan_name || "ChatGPT Plus"}</span>
          </span>
        </div>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 11.5 }}>
        <div style={{ display: "flex", justifyContent: "space-between", color: "var(--aurora-fg3)" }}>
          <span>授权状态</span>
          <span style={{ color: !codex?.available ? "var(--aurora-fg4)" : deviceOffline ? "var(--aurora-warn)" : "var(--aurora-success)", fontWeight: 500 }}>
            {!codex?.available ? "未检测到凭证" : deviceOffline ? "离线缓存" : "正常登录授权"}
          </span>
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", color: "var(--aurora-fg3)" }}>
          <span>订阅计划</span>
          <span style={{ color: "var(--aurora-fg2)", fontWeight: 500 }}>{codex?.tier || "PLUS"}</span>
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", color: "var(--aurora-fg3)" }}>
          <span>限额机制</span>
          <span className={`${BADGE_SUCCESS} px-1.5 py-0.5 rounded text-[10.5px] font-semibold`}>
            {codex?.quota_type === "token_payg" ? "API Key 结算" : (codex?.tier === "FREE" ? "动态队列" : "Plus 动态速率")}
          </span>
        </div>
        {codex?.remaining_percent != null && (
          <div style={{ display: "flex", justifyContent: "space-between", color: "var(--aurora-fg3)" }}>
            <span>剩余额度</span>
            <span style={{ fontWeight: 600, color: codex.remaining_percent > 30 ? "var(--aurora-accent)" : codex.remaining_percent > 15 ? "var(--aurora-warn)" : "var(--aurora-danger)" }}>
              {`${codex.remaining_percent}% 剩余`}
              {codex.reset_time ? ` · ${new Date(codex.reset_time).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })} 恢复` : ""}
            </span>
          </div>
        )}
        {codex?.models && codex.models.length > 0 && (
          <div style={{ borderTop: "1px dashed var(--aurora-border)", paddingTop: 6, marginTop: 2, display: "flex", flexDirection: "column", gap: 3 }}>
            {codex.models.map((m, idx) => (
              <div key={idx} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11 }}>
                <span style={{ maxWidth: "160px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--aurora-fg2)" }}>{m.label}</span>
                <span className={`${BADGE_SUCCESS} px-1.5 py-0.5 rounded text-[10.5px] font-semibold`}>
                  {m.status_text || "Plus 动态保障"}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );

  const renderWorkbuddyCard = () => (
    <div key="workbuddy" style={getCardStyle("workbuddy")}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: 1, overflow: "hidden" }}>
          <div
            style={{
              width: 32,
              height: 32,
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
            <div style={{ fontSize: 13.5, fontWeight: 600, color: "var(--aurora-fg1)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              WorkBuddy
            </div>
            <div style={{ fontSize: 11, color: "var(--aurora-fg4)", marginTop: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {workbuddy?.account_name
                ? `${workbuddy.account_name}${workbuddy.account_email ? " · " + workbuddy.account_email : ""}`
                : "腾讯全场景智能体工作台"}
            </div>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
          {renderActiveBadge("workbuddy")}
          <span className={`${deviceOffline ? BADGE_WARN : BADGE_SUCCESS} px-2.5 py-0.5 rounded-full text-[10.5px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0`}>
            <span className={`w-1.5 h-1.5 rounded-full ${!workbuddy?.available ? "bg-[var(--aurora-danger)]" : deviceOffline || isStaleLive ? "bg-[var(--aurora-warn)]" : "bg-[var(--aurora-success)]"} shrink-0`} />
            <span>{workbuddy?.plan_name || "WorkBuddy 个人版"}</span>
          </span>
        </div>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 11.5 }}>
        <div style={{ display: "flex", justifyContent: "space-between", color: "var(--aurora-fg3)" }}>
          <span>授权状态</span>
          <span style={{ color: !workbuddy?.available ? "var(--aurora-fg4)" : deviceOffline ? "var(--aurora-warn)" : "var(--aurora-success)", fontWeight: 500 }}>
            {!workbuddy?.available ? "未检测到凭证" : deviceOffline ? "离线缓存" : "正常登录授权"}
          </span>
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", color: "var(--aurora-fg3)" }}>
          <span>订阅计划</span>
          <span style={{ color: "var(--aurora-fg2)", fontWeight: 500 }}>{workbuddy?.tier || "CN"}</span>
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", color: "var(--aurora-fg3)" }}>
          <span>连接状态</span>
          <span className={`${BADGE_SUCCESS} px-1.5 py-0.5 rounded text-[10.5px] font-semibold`}>
            {workbuddy?.details?.gateway_online ? "网关在线" : "账号凭据正常"}
          </span>
        </div>
        {workbuddy?.models && workbuddy.models.length > 0 && (
          <div style={{ borderTop: "1px dashed var(--aurora-border)", paddingTop: 6, marginTop: 2, display: "flex", flexDirection: "column", gap: 3 }}>
            {workbuddy.models.map((m, idx) => (
              <div key={idx} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11 }}>
                <span style={{ maxWidth: "160px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--aurora-fg2)" }}>{m.label}</span>
                <span className={`${BADGE_SUCCESS} px-1.5 py-0.5 rounded text-[10.5px] font-semibold`}>
                  {m.status_text || "免费额度可用"}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );

  const renderToolCard = (key: QuotaToolKey) => {
    switch (key) {
      case "antigravity":
        return renderAntigravityCard();
      case "claude_code":
        return renderClaudeCodeCard();
      case "codex":
        return renderCodexCard();
      case "workbuddy":
        return renderWorkbuddyCard();
    }
  };

  return (
    <Glass className="p-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-5 pb-4 border-b border-[var(--aurora-border)]">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl flex items-center justify-center text-[var(--aurora-accent)]" style={{ background: "var(--aurora-accent-soft)" }}>
            <Icon name="activity" size={20} />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold text-[var(--aurora-fg1)]">
                AI 工具原生订阅与额度监控
              </h3>
              <span
                data-testid="quota-card-status-pill"
                className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${
                  deviceBadge.kind === "live"
                    ? BADGE_SUCCESS
                    : deviceBadge.kind === "offline" || deviceBadge.kind === "stale"
                      ? BADGE_WARN
                      : BADGE_NEUTRAL
                }`}
              >
                {deviceBadge.label}
              </span>
            </div>
            <p className="text-xs text-[var(--aurora-fg4)] mt-0.5">
              {data?.device_name ? `当前探测设备：${data.device_name}` : "实时监控各智能体额度与滑动窗口"}
              {data?.updated_at ? ` · 更新于 ${new Date(data.updated_at).toLocaleTimeString()}` : ""}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 self-end sm:self-auto">
          <button
            type="button"
            onClick={() => loadQuotas(true)}
            disabled={refreshing || loading}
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
              transition: "background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease, opacity 0.15s ease",
            }}
          >
            <Icon
              name="refresh"
              size={13}
              style={{
                animation: refreshing ? "spin 1s linear infinite" : "none",
                color: refreshing ? "var(--aurora-accent)" : "inherit",
              }}
            />
            <span>{refreshing ? "探测中..." : "重新探测"}</span>
          </button>
        </div>
      </div>

      {/* Offline / Stale Banner */}
      {(deviceOffline || isStaleLive) && (
        <div
          style={{
            marginBottom: 14,
            padding: "8px 12px",
            borderRadius: 10,
            fontSize: 12,
            color: "var(--aurora-warn)",
            background: "var(--aurora-warn-soft)",
            border: "1px solid color-mix(in srgb, var(--aurora-warn) 28%, transparent)",
          }}
        >
          {deviceBadge.detail}
        </div>
      )}

      {/* Grid of Tools or Skeleton */}
      {loading && !data ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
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
                  <div style={{ width: 32, height: 32, borderRadius: 8, background: "var(--aurora-chip)" }} />
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <div style={{ width: 100, height: 13, borderRadius: 4, background: "var(--aurora-chip)" }} />
                    <div style={{ width: 70, height: 10, borderRadius: 4, background: "var(--aurora-chip)" }} />
                  </div>
                </div>
                <div style={{ width: 50, height: 18, borderRadius: 999, background: "var(--aurora-chip)" }} />
              </div>
              <div style={{ width: "100%", height: 6, borderRadius: 999, background: "var(--aurora-chip)" }} />
              <div style={{ width: "60%", height: 10, borderRadius: 4, background: "var(--aurora-chip)" }} />
            </div>
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {toolsOrder.map((key) => renderToolCard(key))}
        </div>
      )}
    </Glass>
  );
}
