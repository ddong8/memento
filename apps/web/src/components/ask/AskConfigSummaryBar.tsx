"use client";

// The one-line summary of a conversation's settings above the input (agent, device, project, model…), shown
// while the settings panel is collapsed; a click opens it. Split out of app/ask/page.tsx (7300 lines).
import { BrandMark } from "@/components/aurora/BrandMark";
import { Icon } from "@/components/aurora/Icon";
import { api, type DeviceSummary, type ProjectSummary } from "@/lib/api-client";
import { ACP_MODES } from "@/lib/ask/agent-modes";
import { resolveSafeProjectName } from "@/lib/ask/cache";
import { permissionModeLabel, supportsPermissionModes, type PermissionMode } from "@/lib/ask/permission-mode";
import { isJunkSessionTitle, type AgentSessionItem } from "@/lib/ask/sessions";
import type { ExecutionMode } from "@/lib/ask/turns";
import type { useI18n } from "@/lib/i18n";

export interface AskConfigSummaryBarProps {
  t: ReturnType<typeof useI18n>["t"];
  isZh: boolean;
  executionMode: ExecutionMode;
  selectedDevice: string;
  currentDev: DeviceSummary | undefined;
  isCurrentDevOnline: boolean;
  selectedProjectId: string;
  selectedProjectTitle: string;
  projects: ProjectSummary[];
  cwd: string;
  selectedModel: string;
  selectedEffort: string;
  permissionMode: PermissionMode;
  selectedSessionId: string;
  sessions: AgentSessionItem[];
  sessionPicked: boolean;
  displayConvTitle: string;
  activeConversationId: string | null;
  getModeQuotaSummary: (mode: ExecutionMode) => { label: string; percent?: number; isPro?: boolean } | null;
  toggleConfigCollapsed: () => void;
  setQuotaOpen: (open: boolean) => void;
}

export function AskConfigSummaryBar({
  t,
  isZh,
  executionMode,
  selectedDevice,
  currentDev,
  isCurrentDevOnline,
  selectedProjectId,
  selectedProjectTitle,
  projects,
  cwd,
  selectedModel,
  selectedEffort,
  permissionMode,
  selectedSessionId,
  sessions,
  sessionPicked,
  displayConvTitle,
  activeConversationId,
  getModeQuotaSummary,
  toggleConfigCollapsed,
  setQuotaOpen,
}: AskConfigSummaryBarProps) {
  return (
    <div
      onClick={toggleConfigCollapsed}
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 6,
        marginBottom: 5,
        padding: "0 0 5px 0",
        borderBottom: "1px solid var(--aurora-border)",
        cursor: "pointer",
        transition: "all 0.15s ease",
        userSelect: "none",
        minWidth: 0,
        maxWidth: "100%",
        boxSizing: "border-box",
      }}
  >
    <div
      className="no-scrollbar"
      style={{
        display: "flex",
        alignItems: "center",
        gap: 4,
        overflowX: "auto",
        scrollbarWidth: "none",
        WebkitOverflowScrolling: "touch",
        touchAction: "pan-x",
        minWidth: 0,
        flex: 1,
      }}
    >
      {/* Current Mode Badge */}
      {(() => {
        const currentMode = [
          { id: "ai" as const, label: t.ask.modeAi || "AI 编排", icon: "brain" as const, color: "var(--aurora-accent)" },
          { id: "claude" as const, label: t.ask.modeClaude || "Claude Code", brandId: "claude_code" as const, color: "#D97757" },
          { id: "codex" as const, label: t.ask.modeCodex || "Codex", brandId: "codex" as const, color: "#10A37F" },
          { id: "antigravity" as const, label: t.ask.modeAntigravity || "Antigravity", brandId: "antigravity" as const, color: "#3186FF" },
          { id: "workbuddy" as const, label: "WorkBuddy", brandId: "workbuddy" as const, color: "#0EC7A8" },
          ...ACP_MODES.map((m) => ({ id: m.id, label: m.label, icon: "sparkles" as const, brandId: undefined, color: m.color })),
          { id: "shell" as const, label: t.ask.modeShell || "Shell 终端", icon: "terminal" as const, color: "#38BDF8" },
        ].find((m) => m.id === executionMode) || { id: "ai" as const, label: "AI 编排", icon: "brain" as const, color: "var(--aurora-accent)" };

        const modeQuota = getModeQuotaSummary(executionMode);

        const isAgentMode = ["antigravity", "claude", "codex", "workbuddy"].includes(executionMode);
        return (
          <span
            onMouseEnter={() => {
              if (isAgentMode) void api.getAgentQuotas(selectedDevice);
            }}
            // The agent chip opens its quota (as it did before 3b1f1013): only the rest of the bar
            // expands the settings. Phones have no hover, so the quotas are fetched on the tap too.
            onClick={(e) => { if (isAgentMode) { e.stopPropagation(); void api.getAgentQuotas(selectedDevice); setQuotaOpen(true); } }}
            role={isAgentMode ? "button" : undefined}
            tabIndex={isAgentMode ? 0 : undefined}
            onKeyDown={(event) => {
              if (isAgentMode && (event.key === "Enter" || event.key === " ")) {
                event.preventDefault();
                event.currentTarget.click();
              }
            }}
            className="ask-mode-chip"
            data-testid="ask-mode-chip"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              padding: "2px 6.5px",
              borderRadius: 6,
              background: "var(--aurora-accent-soft)",
              border: `1px solid color-mix(in srgb, ${currentMode.color} 35%, transparent)`,
              color: currentMode.color,
              fontSize: 11,
              fontWeight: 600,
              whiteSpace: "nowrap",
              flexShrink: 0,
              cursor: "pointer",
            }}
          >
            {currentMode.brandId ? (
              <BrandMark id={currentMode.brandId} size={12} colored />
            ) : (
              <Icon name={currentMode.icon || "sparkles"} size={11.5} style={{ color: currentMode.color }} />
            )}
            <span>{currentMode.label}</span>
            {modeQuota && (
              <span
                style={{
                  fontSize: 10,
                  fontWeight: 600,
                  padding: "0 4px",
                  borderRadius: 4,
                  background: "var(--aurora-surface-solid)",
                  color: modeQuota.percent != null && modeQuota.percent < 30 ? "#F59E0B" : "inherit",
                  fontVariantNumeric: "tabular-nums",
                  cursor: "pointer",
                }}
              >
                {modeQuota.label}
              </span>
            )}
          </span>
        );
      })()}

      {/* Target Device Badge: phones keep just the online dot (the name truncated to "haix…" said nothing);
          an offline device still shows its name in red */}
      <span
        className={
          !isCurrentDevOnline && selectedDevice !== "auto" && selectedDevice !== "ask_only"
            ? "min-w-[54px] shrink max-w-[104px] sm:max-w-[220px] sm:shrink-0"
            : "shrink-0 sm:min-w-[54px] sm:max-w-[220px]"
        }
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 4,
          padding: "2px 6px",
          borderRadius: 6,
          background: !isCurrentDevOnline && selectedDevice !== "auto" && selectedDevice !== "ask_only" ? "rgba(239, 68, 68, 0.1)" : "var(--aurora-chip)",
          color: !isCurrentDevOnline && selectedDevice !== "auto" && selectedDevice !== "ask_only" ? "#ef4444" : "var(--aurora-fg2)",
          fontSize: 11,
          fontWeight: 500,
          whiteSpace: "nowrap",
          overflow: "hidden",
        }}
      >
        <span
          style={{
            width: 5.5,
            height: 5.5,
            borderRadius: 999,
            background: !isCurrentDevOnline && selectedDevice !== "auto" && selectedDevice !== "ask_only" ? "#ef4444" : "#10B981",
            flexShrink: 0,
          }}
        />
        <span
          className={!isCurrentDevOnline && selectedDevice !== "auto" && selectedDevice !== "ask_only" ? "" : "hidden sm:inline"}
          style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
        >
          {(() => {
            if (selectedDevice === "auto") return t.ask.autoDispatch;
            if (selectedDevice === "ask_only") return t.ask.askOnly;
            const rawName = currentDev?.name || selectedDevice;
            const baseName = rawName
              .replace(/\s*\([^)]*\)$/, "")
              .replace(/\.local$/i, "")
              .replace(/([a-zA-Z0-9_-]+)de(Mac(?:Book(?:-Pro|-Air)?|-mini|-Studio|-Pro)|iMac)/i, "$1 $2")
              .replace(/([a-zA-Z0-9_-]+)的(Mac(?:Book(?:-Pro|-Air)?|-mini|-Studio|-Pro)|iMac)/i, "$1 $2")
              .replace(/MacBook-Pro/i, "MacBook Pro")
              .replace(/MacBook-Air/i, "MacBook Air")
              .replace(/Mac-mini/i, "Mac mini")
              .replace(/Mac-Studio/i, "Mac Studio")
              .replace(/Mac-Pro/i, "Mac Pro");
            const shortName = baseName || (selectedDevice.length > 8 ? selectedDevice.slice(0, 8) : selectedDevice);
            return `${shortName}${!isCurrentDevOnline ? (isZh ? " (离线)" : " (Offline)") : ""}`;
          })()}
        </span>
      </span>

      {/* Associated Project Badge */}
      {selectedProjectId && (() => {
        const displayTitle = resolveSafeProjectName({
          projectId: selectedProjectId,
          projectTitle: selectedProjectTitle,
          projects,
          cwd,
          isZh,
        });
        return (
          <span
            className="min-w-[54px] shrink max-w-[132px] sm:max-w-[200px] sm:shrink-0"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 3.5,
              padding: "2px 6px",
              borderRadius: 6,
              background: "var(--aurora-chip)",
              color: "var(--aurora-fg2)",
              fontSize: 11,
              fontWeight: 500,
              whiteSpace: "nowrap",
              overflow: "hidden",
            }}
          >
            <Icon name="code" size={11} style={{ color: "var(--aurora-fg3)", flexShrink: 0 }} />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{displayTitle}</span>
          </span>
        );
      })()}

      {/* CWD snippet if no project but cwd is set */}
      {!selectedProjectId && cwd && (() => {
        const safeFolder = resolveSafeProjectName({ cwd, isZh });
        return (
          <span
            className="min-w-[54px] shrink max-w-[132px] sm:max-w-[190px] sm:shrink-0"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 3.5,
              padding: "2px 6px",
              borderRadius: 6,
              background: "var(--aurora-chip)",
              color: "var(--aurora-fg3)",
              fontSize: 11,
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            <Icon name="folder" size={11} style={{ color: "var(--aurora-accent)", flexShrink: 0 }} />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{safeFolder}</span>
          </span>
        );
      })()}

      {/* Selected Model Badge */}
      {selectedModel && (
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 4,
            padding: "2.5px 7px",
            borderRadius: 6,
            background: "var(--aurora-chip)",
            color: "var(--aurora-fg3)",
            fontSize: 11,
            whiteSpace: "nowrap",
            flexShrink: 0,
          }}
        >
          <Icon name="sparkles" size={10.5} style={{ color: "var(--aurora-accent)" }} />
          <span className="hidden sm:inline">{selectedModel}</span>
          {/* Phones: "claude-opus-5-5" -> "opus-5-5", the agent chip already says Claude */}
          <span className="sm:hidden">{selectedModel.replace(/^(claude|gpt|gemini)-/i, "")}</span>
        </span>
      )}

      {/* Asks before acting: worth seeing at a glance, phones too */}
      {supportsPermissionModes(executionMode) && permissionMode !== "full" && (
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 3,
            padding: "2.5px 6px",
            borderRadius: 6,
            background: "var(--aurora-accent-soft)",
            color: "var(--aurora-accent)",
            fontSize: 11,
            fontWeight: 600,
            whiteSpace: "nowrap",
            flexShrink: 0,
          }}
        >
          <Icon name="lock" size={10.5} />
          <span className="hidden sm:inline">{permissionModeLabel(permissionMode, isZh)}</span>
        </span>
      )}

      {/* Reasoning Effort Badge (phones: in the config panel, the bar stays one readable line) */}
      {selectedEffort && (
        <span
          className="hidden sm:inline-flex"
          style={{
            alignItems: "center",
            gap: 3,
            padding: "2.5px 6px",
            borderRadius: 6,
            background: "var(--aurora-chip)",
            color: "var(--aurora-fg3)",
            fontSize: 11,
            whiteSpace: "nowrap",
            flexShrink: 0,
          }}
        >
          <Icon name="brain" size={10.5} style={{ color: "var(--aurora-accent)" }} />
          <span>{selectedEffort}</span>
        </span>
      )}

      {/* Resumed Session Badge */}
      {selectedSessionId && (
        <span
          className="hidden sm:inline-flex sm:max-w-[220px]"
          style={{
            alignItems: "center",
            gap: 4,
            padding: "2.5px 7.5px",
            borderRadius: 6,
            background: "var(--aurora-accent-soft)",
            border: "1px solid color-mix(in srgb, var(--aurora-accent) 30%, transparent)",
            color: "var(--aurora-accent)",
            fontSize: 11,
            fontWeight: 600,
            whiteSpace: "nowrap",
            flexShrink: 0,
            overflow: "hidden",
          }}
        >
          <Icon name="clock" size={11} style={{ flexShrink: 0 }} />
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {(() => {
              const s = sessions.find((x) => (x.session_id || x.conversation_id) === selectedSessionId);
              // The session picked is always the open conversation's own (picking one opens its
              // conversation), so that conversation's title names it, even before the session is
              // collected into the list (it showed the raw id: 2026-11-14)
              const convTitle = activeConversationId ? displayConvTitle : undefined;
              const title = (!isJunkSessionTitle(convTitle) ? convTitle : undefined)
                || (!isJunkSessionTitle(s?.title) ? s?.title : undefined)
                || convTitle
                || s?.title
                || selectedSessionId;
              return `${sessionPicked ? (isZh ? "续: " : "Resuming: ") : (isZh ? "会话: " : "Session: ")}${title}`;
            })()}
          </span>
        </span>
      )}
    </div>

    {/* Expand button */}
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        toggleConfigCollapsed();
      }}
      aria-label={isZh ? "展开完整配置面板" : "Expand configuration panel"}
      aria-expanded={false}
      className="min-h-[38px] min-w-[38px] sm:min-h-[32px] sm:min-w-[32px] justify-center"
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 3,
        background: "var(--aurora-chip)",
        border: "1px solid var(--aurora-border)",
        borderRadius: 7,
        padding: "0 8px",
        color: "var(--aurora-fg2)",
        fontSize: 11.5,
        fontWeight: 500,
        cursor: "pointer",
        flexShrink: 0,
      }}
    >
      <Icon name="chevron_down" size={12} />
      {/* Phones: the whole bar opens the settings, the arrow is enough */}
      <span className="hidden sm:inline">{isZh ? "展开配置" : "Expand"}</span>
    </button>
  </div>
  );
}
