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

const COMPACT_MODEL_TOKEN_CASE: Record<string, string> = {
  xhigh: "XHigh",
  high: "High",
  medium: "Medium",
  med: "Med",
  low: "Low",
  xlow: "XLow",
  mini: "Mini",
  nano: "Nano",
  pro: "Pro",
  flash: "Flash",
  ultra: "Ultra",
  lite: "Lite",
  codex: "Codex",
  turbo: "Turbo",
  max: "Max",
  thinking: "Thinking",
  preview: "Preview",
  exp: "Exp",
  neon: "Neon",
  carbon: "Carbon",
  helium: "Helium",
  hydrogen: "Hydrogen",
  argon: "Argon",
  krypton: "Krypton",
  xenon: "Xenon",
  opus: "Opus",
  sonnet: "Sonnet",
  haiku: "Haiku",
};

const GEMINI_CODENAME_FAMILIES = new Set([
  "neon",
  "carbon",
  "helium",
  "hydrogen",
  "argon",
  "krypton",
  "xenon",
]);

function formatModelToken(token: string): string {
  const mapped = COMPACT_MODEL_TOKEN_CASE[token.toLowerCase()];
  return mapped ?? token;
}

/**
 * Formats verbose model IDs into concise, readable labels for the composer toolbar
 * so the model name never clips down to a single character in 3-column layouts.
 */
export function formatCompactModelName(modelId: string): string {
  const trimmed = (modelId || "").trim();
  if (!trimmed) return "";

  const stripped = trimmed.replace(/-\d{8}$/, "");

  const geminiMatch = stripped.match(/^gemini-([\d.]+)-(.+)$/i);
  if (geminiMatch) {
    const version = geminiMatch[1];
    const parts = geminiMatch[2].split("-").filter(Boolean);
    const firstLower = (parts[0] || "").toLowerCase();
    if (GEMINI_CODENAME_FAMILIES.has(firstLower)) {
      return parts.map(formatModelToken).join(" ");
    }
    return [version, ...parts.map(formatModelToken)].join(" ");
  }

  const claudeMatch = stripped.match(/^claude-(opus|sonnet|haiku)-(\d+)(?:-(\d+))?(?:-(.+))?$/i);
  if (claudeMatch) {
    const family = formatModelToken(claudeMatch[1]);
    const ver = claudeMatch[3] ? `${claudeMatch[2]}.${claudeMatch[3]}` : claudeMatch[2];
    const tail = claudeMatch[4]
      ? claudeMatch[4].split("-").filter(Boolean).map(formatModelToken).join(" ")
      : "";
    return tail ? `${family} ${ver} ${tail}` : `${family} ${ver}`;
  }

  const claudeLegacyMatch = stripped.match(/^claude-(\d+)(?:[.-](\d+))?-(opus|sonnet|haiku)(?:-(.+))?$/i);
  if (claudeLegacyMatch) {
    const family = formatModelToken(claudeLegacyMatch[3]);
    const ver = claudeLegacyMatch[2] ? `${claudeLegacyMatch[1]}.${claudeLegacyMatch[2]}` : claudeLegacyMatch[1];
    const tail = claudeLegacyMatch[4]
      ? claudeLegacyMatch[4].split("-").filter(Boolean).map(formatModelToken).join(" ")
      : "";
    return tail ? `${family} ${ver} ${tail}` : `${family} ${ver}`;
  }

  const gptMatch = stripped.match(/^gpt-([\d.]+[a-z]?)(?:-(.+))?$/i);
  if (gptMatch) {
    const ver = gptMatch[1];
    const tail = gptMatch[2]
      ? gptMatch[2].split("-").filter(Boolean).map(formatModelToken).join(" ")
      : "";
    return tail ? `GPT-${ver} ${tail}` : `GPT-${ver}`;
  }

  return stripped;
}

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
  getModeQuotaSummary?: (mode: ExecutionMode) => { label: string; percent?: number; isPro?: boolean } | null;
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
        gap: 4,
        marginBottom: 0,
        padding: 0,
        cursor: "pointer",
        transition: "background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease, opacity 0.15s ease",
        userSelect: "none",
        minWidth: 0,
        width: "100%",
        maxWidth: "100%",
        boxSizing: "border-box",
      }}
    >
      <div
        className="ask-summary-strip memento-scroll-fade-right no-scrollbar pr-2"
        style={{
          display: "flex",
          alignItems: "center",
          gap: 3,
          overflowX: "auto",
          scrollbarWidth: "none",
          WebkitOverflowScrolling: "touch",
          touchAction: "pan-x",
          minWidth: 0,
          flex: 1,
        }}
      >
        {/* Current Mode Badge (quota percentage lives solely in AskTopBar; clicking still opens quota details) */}
        {(() => {
          const currentMode = [
            { id: "ai" as const, label: t.ask.modeAi || "AI 编排", icon: "brain" as const, color: "var(--aurora-accent)" },
            { id: "claude" as const, label: t.ask.modeClaude || "Claude Code", brandId: "claude_code" as const, color: "#D97757" },
            { id: "codex" as const, label: t.ask.modeCodex || "Codex", brandId: "codex" as const, color: "#10A37F" },
            { id: "antigravity" as const, label: t.ask.modeAntigravity || "Antigravity", brandId: "antigravity" as const, color: "#3186FF" },
            { id: "workbuddy" as const, label: "WorkBuddy", brandId: "workbuddy" as const, color: "#0EC7A8" },
            ...ACP_MODES.map((m) => ({ id: m.id, label: m.label, icon: "sparkles" as const, brandId: undefined, color: m.color })),
            { id: "shell" as const, label: t.ask.modeShell || "Shell 终端", icon: "terminal" as const, color: "var(--aurora-info)" },
          ].find((m) => m.id === executionMode) || { id: "ai" as const, label: "AI 编排", icon: "brain" as const, color: "var(--aurora-accent)" };

          const isAgentMode = ["antigravity", "claude", "codex", "workbuddy"].includes(executionMode);
          const compactMobileLabel =
            executionMode === "ai"
              ? "AI"
              : executionMode === "shell"
                ? "Shell"
                : currentMode.label;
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
              aria-label={currentMode.label}
              onKeyDown={(event) => {
                if (isAgentMode && (event.key === "Enter" || event.key === " ")) {
                  event.preventDefault();
                  event.currentTarget.click();
                }
              }}
              className={`ask-mode-chip memento-touch-target bg-[var(--aurora-chip)] hover:bg-[var(--aurora-border)] border border-[var(--aurora-border)] text-[var(--aurora-fg1)] transition-[background-color,transform] duration-150 active:scale-95 ${
                currentMode.brandId ? "px-1.5 py-1 sm:px-[7px] sm:py-[2.5px]" : "px-1.5 py-[2.5px] sm:px-[7px]"
              }`}
              data-testid="ask-mode-chip"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4.5,
                borderRadius: 7,
                fontSize: 11.5,
                fontWeight: 600,
                whiteSpace: "nowrap",
                flexShrink: 0,
                cursor: "pointer",
              }}
            >
              {currentMode.brandId ? (
                <>
                  <BrandMark id={currentMode.brandId} size={14} colored />
                  <span className="hidden sm:inline">{currentMode.label}</span>
                </>
              ) : (
                <>
                  <Icon name={currentMode.icon || "sparkles"} size={12} style={{ color: "var(--aurora-fg2)" }} />
                  <span className="sm:hidden">{compactMobileLabel}</span>
                  <span className="hidden sm:inline">{currentMode.label}</span>
                </>
              )}
            </span>
          );
        })()}

        {/* Target Device Trigger */}
        <span
          className={
            !isCurrentDevOnline && selectedDevice !== "auto" && selectedDevice !== "ask_only"
              ? "min-w-[54px] shrink max-w-[104px] sm:max-w-[132px] sm:shrink-0 px-1.5 py-[3px]"
              : "shrink-0 sm:min-w-[54px] sm:max-w-[132px] px-1 py-[3px] sm:px-[6.5px] hover:bg-[var(--aurora-chip)] transition-colors"
          }
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 4.5,
            borderRadius: 7,
            background: !isCurrentDevOnline && selectedDevice !== "auto" && selectedDevice !== "ask_only" ? "var(--aurora-danger-soft)" : "transparent",
            color: !isCurrentDevOnline && selectedDevice !== "auto" && selectedDevice !== "ask_only" ? "var(--aurora-danger)" : "var(--aurora-fg2)",
            fontSize: 11.5,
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
              background: !isCurrentDevOnline && selectedDevice !== "auto" && selectedDevice !== "ask_only" ? "var(--aurora-danger)" : "var(--aurora-success)",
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

        {/* Associated Project Trigger */}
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
              className="shrink-0 max-w-[104px] sm:max-w-[128px] hover:bg-[var(--aurora-chip)] transition-colors"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                padding: "3px 6.5px",
                borderRadius: 7,
                background: "transparent",
                color: "var(--aurora-fg2)",
                fontSize: 11.5,
                fontWeight: 500,
                whiteSpace: "nowrap",
                overflow: "hidden",
              }}
            >
              <Icon name="code" size={11.5} style={{ color: "var(--aurora-fg3)", flexShrink: 0 }} />
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{displayTitle}</span>
            </span>
          );
        })()}

        {/* CWD snippet if no project but cwd is set */}
        {!selectedProjectId && cwd && (() => {
          const safeFolder = resolveSafeProjectName({ cwd, isZh });
          return (
            <span
              className="shrink-0 max-w-[104px] sm:max-w-[128px] hover:bg-[var(--aurora-chip)] transition-colors"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                padding: "3px 6.5px",
                borderRadius: 7,
                background: "transparent",
                color: "var(--aurora-fg3)",
                fontSize: 11.5,
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
            >
              <Icon name="folder" size={11.5} style={{ color: "var(--aurora-fg3)", flexShrink: 0 }} />
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{safeFolder}</span>
            </span>
          );
        })()}

        {/* Selected Model Trigger */}
        {selectedModel && (
          <span
            className="shrink-0 max-w-[124px] sm:max-w-[168px] overflow-hidden hover:bg-[var(--aurora-chip)] transition-colors"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              padding: "3px 6.5px",
              borderRadius: 7,
              background: "transparent",
              color: "var(--aurora-fg2)",
              fontSize: 11.5,
              whiteSpace: "nowrap",
            }}
          >
            <Icon name="sparkles" size={11} style={{ color: "var(--aurora-fg3)", flexShrink: 0 }} />
            <span
              className="font-medium"
              style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
            >
              {formatCompactModelName(selectedModel)}
            </span>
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
              borderRadius: 7,
              background: "var(--aurora-chip)",
              border: "1px solid var(--aurora-border)",
              color: "var(--aurora-fg2)",
              fontSize: 11,
              fontWeight: 600,
              whiteSpace: "nowrap",
              flexShrink: 0,
            }}
          >
            <Icon name="lock" size={10.5} style={{ color: "var(--aurora-fg3)" }} />
            <span className="hidden sm:inline">{permissionModeLabel(permissionMode, isZh)}</span>
          </span>
        )}

        {/* Reasoning Effort Badge */}
        {selectedEffort && (
          <span
            className="asksummary-show-560"
            style={{
              alignItems: "center",
              gap: 3,
              padding: "2.5px 6px",
              borderRadius: 7,
              background: "transparent",
              color: "var(--aurora-fg3)",
              fontSize: 11,
              whiteSpace: "nowrap",
              flexShrink: 0,
            }}
          >
            <Icon name="brain" size={10.5} style={{ color: "var(--aurora-fg4)" }} />
            <span>{selectedEffort}</span>
          </span>
        )}

        {/* Resumed Session Badge */}
        {selectedSessionId && (
          <span
            className="asksummary-show-640 max-w-[160px] min-w-[72px] shrink"
            style={{
              alignItems: "center",
              gap: 4,
              padding: "2.5px 7px",
              borderRadius: 7,
              background: "var(--aurora-chip)",
              border: "1px solid var(--aurora-border)",
              color: "var(--aurora-fg2)",
              fontSize: 11,
              fontWeight: 500,
              whiteSpace: "nowrap",
              overflow: "hidden",
            }}
          >
            <Icon name="clock" size={11} style={{ color: "var(--aurora-fg3)", flexShrink: 0 }} />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {(() => {
                const s = sessions.find((x) => (x.session_id || x.conversation_id) === selectedSessionId);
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

      {/* Compact Advanced Config trigger */}
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          toggleConfigCollapsed();
        }}
        aria-label={isZh ? "展开完整配置面板" : "Expand configuration panel"}
        aria-expanded={false}
        className="memento-touch-target inline-flex min-h-[30px] min-w-[28px] sm:min-w-[30px] items-center justify-center gap-0.5 rounded-lg px-1 sm:px-1.5 text-[11.5px] font-medium text-[var(--aurora-fg3)] hover:text-[var(--aurora-fg1)] hover:bg-[var(--aurora-chip)] transition-[background-color,color,transform] duration-150 active:scale-95 cursor-pointer shrink-0"
        style={{ background: "transparent", border: "none" }}
      >
        <Icon name="sliders" size={13} />
        <Icon name="chevron_down" size={11} />
      </button>
    </div>
  );
}
