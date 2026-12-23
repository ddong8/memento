"use client";

import { useState } from "react";
import { Icon } from "./aurora/Icon";
import ExecutionCard, { ToolCallItem } from "./ExecutionCard";
import { useI18n } from "@/lib/i18n";
import { isMemoryOrWebTool, isNonDeviceTool, isPlanTool } from "@/lib/ask/tool-meta";

export interface ExecutionTabsProps {
  calls: ToolCallItem[];
  parentContent?: string;
  /** The user's message for this round (cards don't echo it as 提示词) */
  userPrompt?: string;
  onSmartCompactAndRetry?: (sessionId?: string) => void;
}

function getDeviceIcon(name: string, groupKey = ""): Parameters<typeof Icon>[0]["name"] {
  if (groupKey === "__memory_tools__") return "brain";
  if (groupKey === "__plan_tools__") return "target";
  if (groupKey === "__list_devices__") return "layers";
  const lower = name.toLowerCase();
  if (lower.includes("mac") || lower.includes("apple") || lower.includes("darwin")) return "apple";
  if (lower.includes("win") || lower.includes("pc")) return "windows";
  if (lower.includes("linux") || lower.includes("ubuntu") || lower.includes("debian")) return "linux";
  return "devices";
}

function isCallRunning(call: ToolCallItem, hasParentContent?: boolean): boolean {
  const callStatus = call.status;
  if (
    ((isNonDeviceTool(call.name) || call.name === "list_devices") && Boolean(call.result)) ||
    call.result?.status === "succeeded" ||
    call.result?.status === "failed" ||
    call.result?.status === "timeout" ||
    callStatus === "executed" ||
    callStatus === "succeeded" ||
    callStatus === "failed"
  ) {
    return false;
  }
  // An answered turn is over, even if the agent left background work (still_running) behind
  if (hasParentContent) return false;
  if (call.result?.status === "still_running") return true;
  return !call.result || call.result.status === "running" || call.result.status === "queued";
}

function isCallFailed(call: ToolCallItem): boolean {
  const callStatus = call.status;
  if (call.result?.status === "failed" || callStatus === "failed") return true;
  if (isNonDeviceTool(call.name) && Boolean(call.result?.error)) return true;
  const command = (call.args?.command as string) || (call.args?.prompt as string) || "";
  const isMatchFilter = Boolean(command && /(grep|findstr|lsof|pgrep|which)\b/i.test(command));
  const isExit1NoMatch = Boolean(
    call.result?.exit_code === 1 && isMatchFilter && (!call.result.stderr || call.result.stderr.trim().length === 0)
  );
  return Boolean(
    !isExit1NoMatch &&
    (call.result && typeof call.result.exit_code === "number" && call.result.exit_code !== 0)
  );
}

function isCallSuccess(call: ToolCallItem, hasParentContent?: boolean): boolean {
  if (isCallRunning(call, hasParentContent)) return false;
  if (isCallFailed(call)) return false;
  const callStatus = call.status;
  return Boolean(
    ((isNonDeviceTool(call.name) || call.name === "list_devices") && Boolean(call.result) && !call.result?.error) ||
    call.result?.status === "succeeded" ||
    callStatus === "executed" ||
    callStatus === "succeeded" ||
    hasParentContent ||
    (Boolean(call.result) && call.result?.exit_code === 0 && !call.result?.error)
  );
}

function getCallKey(call: ToolCallItem): string {
  if (call.name === "list_devices") {
    return "__list_devices__";
  }
  if (isMemoryOrWebTool(call.name)) {
    return "__memory_tools__";
  }
  if (isPlanTool(call.name)) {
    return "__plan_tools__";
  }
  const name = call.result?.device_name || call.device_name;
  if (name) return name.toLowerCase().trim();
  return ((call.result?.device_id || call.args?.device_id || "device") as string).toLowerCase().trim();
}

function getCallLabel(call: ToolCallItem, defaultLabel: string, discoveryLabel: string): string {
  if (call.name === "list_devices") {
    return discoveryLabel;
  }
  if (isMemoryOrWebTool(call.name)) {
    return "MCP 记忆工具";
  }
  if (isPlanTool(call.name)) {
    return "协作任务";
  }
  return call.result?.device_name || call.device_name || (call.args?.device_id as string) || defaultLabel;
}

export default function ExecutionTabs({ calls, parentContent, userPrompt, onSmartCompactAndRetry }: ExecutionTabsProps) {
  const { t } = useI18n();
  const [activeTab, setActiveTab] = useState<string>("all");

  if (!calls || calls.length === 0) return null;

  const defaultLabel = t.ask.unknownDevice || "设备";
  const discoveryLabel = t.ask.deviceDiscovery || "设备发现";

  // Group calls by unique device key
  const groupMap = new Map<string, { key: string; name: string; isSystem: boolean; calls: ToolCallItem[] }>();

  for (const call of calls) {
    const key = getCallKey(call);
    const name = getCallLabel(call, defaultLabel, discoveryLabel);
    const isSystem = call.name === "list_devices";
    if (!groupMap.has(key)) {
      groupMap.set(key, { key, name, isSystem, calls: [] });
    }
    const group = groupMap.get(key)!;
    if (call.result?.device_name && group.name !== call.result.device_name) {
      group.name = call.result.device_name;
    }
    group.calls.push(call);
  }

  const groups = Array.from(groupMap.values());

  // If only 1 device/group, render directly without extra tab overhead
  if (groups.length <= 1) {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {calls.map((call, idx) => (
          <ExecutionCard
            key={call.id || idx}
            call={call}
            parentContent={parentContent}
            userPrompt={userPrompt}
            onSmartCompactAndRetry={onSmartCompactAndRetry}
          />
        ))}
      </div>
    );
  }

  const hasParent = Boolean(parentContent && parentContent.trim().length > 0);
  const allTab = {
    key: "all",
    name: t.ask.allDevices || "全部",
    icon: "layers" as const,
    count: calls.length,
    isRunning: calls.some((c) => isCallRunning(c, hasParent)),
    isFailed: calls.some(isCallFailed),
    isSuccess: calls.every((c) => isCallSuccess(c, hasParent)),
  };

  const deviceTabs = groups.map((g) => ({
    key: g.key,
    name: g.name,
    icon: getDeviceIcon(g.name, g.key),
    count: g.calls.length,
    isRunning: g.calls.some((c) => isCallRunning(c, hasParent)),
    isFailed: g.calls.some(isCallFailed),
    isSuccess: g.calls.every((c) => isCallSuccess(c, hasParent)),
  }));

  const tabs = [allTab, ...deviceTabs];
  const selectedTab = tabs.some((tb) => tb.key === activeTab) ? activeTab : "all";

  return (
    <div style={{ margin: "10px 0", maxWidth: "100%", minWidth: 0 }}>
      {/* Tab bar */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 4,
          padding: "4px",
          background: "var(--aurora-chip, rgba(20, 24, 36, 0.05))",
          borderRadius: 12,
          border: "1px solid var(--aurora-border)",
          marginBottom: 10,
          overflowX: "auto",
          maxWidth: "100%",
          scrollbarWidth: "none",
          WebkitOverflowScrolling: "touch",
        }}
      >
        {tabs.map((tb) => {
          const isActive = selectedTab === tb.key;
          return (
            <button
              key={tb.key}
              type="button"
              onClick={() => setActiveTab(tb.key)}
              className="active:scale-[0.98]"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 7,
                padding: "6px 12px",
                fontSize: 12,
                fontWeight: isActive ? 600 : 500,
                borderRadius: 8,
                border: "1px solid",
                borderColor: isActive ? "var(--aurora-border-strong)" : "transparent",
                background: isActive ? "var(--aurora-surface-solid)" : "transparent",
                color: isActive ? "var(--aurora-accent)" : "var(--aurora-fg2)",
                boxShadow: isActive ? "0 1px 4px rgba(0, 0, 0, 0.08)" : "none",
                cursor: "pointer",
                transition: "background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease, box-shadow 0.15s ease, transform 0.15s ease",
                whiteSpace: "nowrap",
                userSelect: "none",
              }}
            >
              <Icon
                name={tb.icon}
                size={13}
                style={{
                  color: isActive ? "var(--aurora-accent)" : "var(--aurora-fg3)",
                }}
              />
              <span>{tb.name}</span>
              <span
                style={{
                  fontSize: 10,
                  padding: "1px 6px",
                  borderRadius: 9999,
                  background: isActive
                    ? "var(--aurora-accent-soft)"
                    : "rgba(100, 116, 139, 0.12)",
                  color: isActive
                    ? "var(--aurora-accent)"
                    : "var(--aurora-fg3)",
                  fontWeight: 600,
                }}
              >
                {tb.count}
              </span>

              {/* Status indicator badge */}
              {tb.isRunning ? (
                <span
                  aria-label={t.ask.statusStreaming || "运行中"}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    width: 12,
                    height: 12,
                  }}
                >
                  <span
                    className="animate-pulse"
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: "50%",
                      background: "var(--aurora-accent)",
                      boxShadow: "0 0 8px var(--aurora-accent)",
                    }}
                  />
                </span>
              ) : tb.isFailed ? (
                <span
                  aria-label={t.ask.statusFailed || "失败"}
                  style={{
                    color: "var(--aurora-danger)",
                    display: "inline-flex",
                    alignItems: "center",
                    lineHeight: 1,
                  }}
                >
                  <Icon name="close" size={11.5} strokeWidth={2.4} />
                </span>
              ) : tb.isSuccess ? (
                <span
                  aria-label={t.ask.statusSucceeded || "完成"}
                  style={{
                    color: "var(--aurora-success)",
                    display: "inline-flex",
                    alignItems: "center",
                    lineHeight: 1,
                  }}
                >
                  <Icon name="check" size={11.5} strokeWidth={2.4} />
                </span>
              ) : null}
            </button>
          );
        })}
      </div>

      {/* Execution cards container */}
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {calls.map((call, idx) => {
          const callKey = getCallKey(call);
          const isVisible = selectedTab === "all" || callKey === selectedTab;
          return (
            <div
              key={call.id || idx}
              style={{
                display: isVisible ? "block" : "none",
              }}
            >
              <ExecutionCard
                call={call}
                parentContent={parentContent}
                userPrompt={userPrompt}
                onSmartCompactAndRetry={onSmartCompactAndRetry}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
