"use client";

import { memo, useSyncExternalStore, type Dispatch, type RefObject, type SetStateAction } from "react";

import { Icon } from "@/components/aurora/Icon";
import { desktop } from "@/lib/desktop";
import type { AgentCapabilities, AgentQuotasResponse, AskConversationSummary, DeviceSummary, ProjectSummary } from "@/lib/api-client";
import { isCliAgentMode } from "@/lib/ask/agent-modes";
import { FALLBACK_AGENT_MODELS, resolveSafeProjectName } from "@/lib/ask/cache";
import { isConcreteDevice, isDeviceOnline, pathWithin, projectPathOn } from "@/lib/ask/devices";
import { modelLimitLabel, modelLimitOf } from "@/lib/ask/model-limits";
import { PERMISSION_MODE_OPTIONS, normalizePermissionMode, rememberPermissionMode, supportsPermissionModes, type PermissionMode } from "@/lib/ask/permission-mode";
import { formatContextTokens, isJunkSessionTitle, type AgentSessionItem } from "@/lib/ask/sessions";
import type { ExecutionMode } from "@/lib/ask/turns";
import type { Translations } from "@/lib/i18n/zh-CN";

/**
 * The row under the composer that says where the next message runs: device, where the code is, folder, model,
 * effort, permission mode, worktree, project and session. Props are grouped by domain so callers don't pass
 * 48 flat attributes.
 */
export interface ToolbeltDeviceState {
  devices: DeviceSummary[];
  selectedDevice: string;
  codeDevice: string;
  isCurrentDevOnline: boolean;
  cwd: string;
  showCwd: boolean;
  worktreeMode: boolean;
  folderDev: (dev: string) => string;
}

export interface ToolbeltProjectState {
  projects: ProjectSummary[];
  selectedProjectId: string;
  selectedProjectIdRef: RefObject<string>;
  selectedProjectTitle: string;
}

export interface ToolbeltSessionState {
  sessions: AgentSessionItem[];
  selectedSessionId: string;
  loadingSessions: boolean;
  sessionsReqRef: RefObject<number>;
  conversations: AskConversationSummary[];
  activeConversation: AskConversationSummary | undefined;
}

export interface ToolbeltModelState {
  executionMode: ExecutionMode;
  capabilities: AgentCapabilities | null;
  quotasData: AgentQuotasResponse | null;
  selectedModel: string;
  selectedEffort: string;
  isCustomModel: boolean;
  isRefreshingCaps: boolean;
  permissionMode: PermissionMode;
}

export interface ToolbeltActions {
  handleDeviceChange: (newDev: string) => void;
  handleCodeDeviceChange: (next: string) => void;
  handleSelectProject: (projId: string, customProjects?: ProjectSummary[], explicitDev?: string) => Promise<void>;
  handleSelectSession: (sid: string) => Promise<void>;
  reloadCapabilities: (manual?: boolean) => Promise<void>;
  persistCurrentConfig: (patch: Record<string, unknown>) => void;
  takeOverCascade: () => void;
  setCwd: Dispatch<SetStateAction<string>>;
  setShowCwd: Dispatch<SetStateAction<boolean>>;
  setWorktreeMode: Dispatch<SetStateAction<boolean>>;
  setSelectedProjectId: Dispatch<SetStateAction<string>>;
  setSelectedSessionId: Dispatch<SetStateAction<string>>;
  setSessions: Dispatch<SetStateAction<AgentSessionItem[]>>;
  setSelectedModel: Dispatch<SetStateAction<string>>;
  setSelectedEffort: Dispatch<SetStateAction<string>>;
  setIsCustomModel: Dispatch<SetStateAction<boolean>>;
  setPermissionMode: Dispatch<SetStateAction<PermissionMode>>;
}

export interface AskEnvironmentToolbeltProps {
  deviceState: ToolbeltDeviceState;
  projectState: ToolbeltProjectState;
  sessionState: ToolbeltSessionState;
  modelState: ToolbeltModelState;
  actions: ToolbeltActions;
  configLocked: boolean;
  configLockedRef: RefObject<boolean>;
  isZh: boolean;
  t: Translations;
}

const noopSubscribe = () => () => {};
const readCanPickDir = () => Boolean(desktop()?.pickDirectory);
const readServerCanPickDir = () => false;

export const AskEnvironmentToolbelt = memo(function AskEnvironmentToolbelt({
  deviceState,
  projectState,
  sessionState,
  modelState,
  actions,
  configLocked,
  configLockedRef,
  isZh,
  t,
}: AskEnvironmentToolbeltProps) {
  const { devices, selectedDevice, codeDevice, isCurrentDevOnline, cwd, showCwd, worktreeMode, folderDev } = deviceState;
  const { projects, selectedProjectId, selectedProjectIdRef, selectedProjectTitle } = projectState;
  const { sessions, selectedSessionId, loadingSessions, sessionsReqRef, conversations, activeConversation } = sessionState;
  const { executionMode, capabilities, quotasData, selectedModel, selectedEffort, isCustomModel, isRefreshingCaps, permissionMode } = modelState;
  const {
    handleDeviceChange,
    handleCodeDeviceChange,
    handleSelectProject,
    handleSelectSession,
    reloadCapabilities,
    persistCurrentConfig,
    takeOverCascade,
    setCwd,
    setShowCwd,
    setWorktreeMode,
    setSelectedProjectId,
    setSelectedSessionId,
    setSessions,
    setSelectedModel,
    setSelectedEffort,
    setIsCustomModel,
    setPermissionMode,
  } = actions;
  const canPickDir = useSyncExternalStore(noopSubscribe, readCanPickDir, readServerCanPickDir);

  const handlePickDirectory = async () => {
    if (configLocked) return;
    const picker = desktop()?.pickDirectory;
    if (!picker) {
      setShowCwd(true);
      return;
    }
    try {
      const picked = await picker(cwd.trim() || undefined);
      setShowCwd(true);
      if (!picked) return;
      takeOverCascade();
      setCwd(picked);
      const proj = projects.find((p) => p.id === selectedProjectId);
      const root = projectPathOn(proj, folderDev(selectedDevice));
      if (proj && root && !pathWithin(picked, root)) {
        ++sessionsReqRef.current;
        setSelectedProjectId("");
        selectedProjectIdRef.current = "";
        setSelectedSessionId("");
        setSessions([]);
        persistCurrentConfig({ cwd: picked, project_id: "", session_id: "" });
      } else {
        persistCurrentConfig({ cwd: picked });
      }
    } catch {
      setShowCwd(true);
    }
  };

  return (
    <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 8, flexWrap: "wrap", width: "100%", maxWidth: "100%", minWidth: 0, boxSizing: "border-box" }}>
      {/* Target device selector */}
      <div
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 6,
          background: !isCurrentDevOnline && selectedDevice !== "auto" && selectedDevice !== "ask_only" ? "rgba(239, 68, 68, 0.08)" : "var(--aurora-chip)",
          border: !isCurrentDevOnline && selectedDevice !== "auto" && selectedDevice !== "ask_only" ? "1px solid rgba(239, 68, 68, 0.5)" : "1px solid var(--aurora-border)",
          borderRadius: 10,
          padding: "4px 10px",
          fontSize: 12,
          maxWidth: "100%",
          minWidth: 0,
          overflow: "hidden",
          boxSizing: "border-box",
        }}
      >
        <Icon name="devices" size={13} style={{ color: !isCurrentDevOnline && selectedDevice !== "auto" && selectedDevice !== "ask_only" ? "#ef4444" : "var(--aurora-accent)", flexShrink: 0 }} />
        <select
          value={selectedDevice}
          onChange={(e) => handleDeviceChange(e.target.value)}
          disabled={configLocked}
          style={{
            background: "transparent",
            border: "none",
            outline: "none",
            color: "var(--aurora-fg1)",
            fontSize: 12,
            fontWeight: 500,
            cursor: configLocked ? "default" : "pointer",
            maxWidth: "min(220px, 60vw)",
            flex: "1 1 auto",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            minWidth: 0,
          }}
        >
          <option value="auto" style={{ background: "var(--aurora-surface-solid)", color: "var(--aurora-fg1)" }}>
            {t.ask.autoDispatch}
          </option>
          {selectedDevice && !["auto", "ask_only", "all"].includes(selectedDevice) && !devices.some((d) => d.device_id === selectedDevice) && (
            <option value={selectedDevice} style={{ background: "var(--aurora-surface-solid)", color: "var(--aurora-fg1)" }}>
              {selectedDevice}
            </option>
          )}
          {devices.map((d) => {
            const isOnline = isDeviceOnline(d);
            return (
              <option key={d.device_id} value={d.device_id} style={{ background: "var(--aurora-surface-solid)", color: isOnline ? "var(--aurora-fg1)" : "var(--aurora-fg3)" }}>
                {isOnline ? "●" : "○"} {d.name} ({isOnline ? (isZh ? "在线" : "Online") : (isZh ? "离线" : "Offline")})
              </option>
            );
          })}
          <option value="ask_only" style={{ background: "var(--aurora-surface-solid)", color: "var(--aurora-fg1)" }}>
            {t.ask.askOnly}
          </option>
        </select>
        {!isCurrentDevOnline && selectedDevice !== "auto" && selectedDevice !== "ask_only" && (
          <span
            title={isZh ? "目标设备当前离线，请在目标机器上启动 Memento 客户端" : "Target device is offline, please start Memento on target device"}
            style={{
              fontSize: 11,
              color: "#ef4444",
              fontWeight: 600,
              display: "inline-flex",
              alignItems: "center",
              whiteSpace: "nowrap",
              flexShrink: 0,
            }}
          >
            {isZh ? "离线" : "Offline"}
          </span>
        )}
      </div>

      {/* Where the code is: another device's folder, synced to the one running the agent and back */}
      {isCliAgentMode(executionMode) && isConcreteDevice(selectedDevice) && devices.length > 1 && (
        <div
          title={t.ask.codeDeviceHint}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            background: codeDevice ? "var(--aurora-accent-soft)" : "var(--aurora-chip)",
            border: `1px solid ${codeDevice ? "var(--aurora-accent)" : "var(--aurora-border)"}`,
            borderRadius: 10,
            padding: "4px 10px",
            fontSize: 12,
            maxWidth: "100%",
            minWidth: 0,
            overflow: "hidden",
            boxSizing: "border-box",
          }}
        >
          <Icon name="code" size={13} style={{ color: codeDevice ? "var(--aurora-accent)" : "var(--aurora-fg3)", flexShrink: 0 }} />
          <span style={{ color: "var(--aurora-fg2)", whiteSpace: "nowrap", flexShrink: 0 }}>{t.ask.codeOn}</span>
          <select
            value={codeDevice}
            onChange={(e) => handleCodeDeviceChange(e.target.value)}
            disabled={configLocked}
            style={{
              background: "transparent",
              border: "none",
              outline: "none",
              color: codeDevice ? "var(--aurora-accent)" : "var(--aurora-fg1)",
              fontSize: 12,
              fontWeight: codeDevice ? 600 : 500,
              cursor: configLocked ? "default" : "pointer",
              maxWidth: "min(180px, 50vw)",
              flex: "1 1 auto",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              minWidth: 0,
            }}
          >
            <option value="" style={{ background: "var(--aurora-surface-solid)", color: "var(--aurora-fg1)" }}>
              {t.ask.codeOnExecutor}
            </option>
            {codeDevice && !devices.some((d) => d.device_id === codeDevice) && (
              <option value={codeDevice} style={{ background: "var(--aurora-surface-solid)", color: "var(--aurora-fg3)" }}>
                {codeDevice}
              </option>
            )}
            {devices
              .filter((d) => d.device_id !== selectedDevice)
              .map((d) => {
                const isOnline = isDeviceOnline(d);
                return (
                  <option key={d.device_id} value={d.device_id} style={{ background: "var(--aurora-surface-solid)", color: isOnline ? "var(--aurora-fg1)" : "var(--aurora-fg3)" }}>
                    {isOnline ? "●" : "○"} {d.name}
                  </option>
                );
              })}
          </select>
        </div>
      )}

      {/* Optional working directory selector */}
      {selectedDevice !== "ask_only" && (
        showCwd ? (
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              background: "var(--aurora-chip)",
              border: "1px solid var(--aurora-border)",
              borderRadius: 10,
              padding: "4px 10px",
              flex: 1,
              minWidth: "min(140px, 100%)",
              maxWidth: "100%",
              overflow: "hidden",
              boxSizing: "border-box",
            }}
          >
            <Icon name="folder" size={13} style={{ color: "var(--aurora-accent)", flexShrink: 0 }} />
            <input
              type="text"
              value={cwd}
              readOnly={configLocked}
              onChange={(e) => {
                takeOverCascade();
                setCwd(e.target.value);
                persistCurrentConfig({ cwd: e.target.value });
              }}
              onBlur={() => {
                // A folder outside the project's no longer belongs to that project or its sessions
                const proj = projects.find((p) => p.id === selectedProjectId);
                const root = projectPathOn(proj, folderDev(selectedDevice));
                if (proj && root && cwd.trim() && !pathWithin(cwd, root)) {
                  ++sessionsReqRef.current;
                  setSelectedProjectId("");
                  selectedProjectIdRef.current = "";
                  setSelectedSessionId("");
                  setSessions([]);
                  persistCurrentConfig({ project_id: "", session_id: "" });
                }
              }}
              placeholder={t.ask.cwdPlaceholder}
              style={{
                background: "transparent",
                border: "none",
                outline: "none",
                color: "var(--aurora-fg1)",
                fontSize: 12,
                fontFamily: "var(--font-mono)",
                width: "100%",
                flex: "1 1 auto",
                minWidth: 0,
              }}
            />
            {canPickDir && !configLocked && (
              <button
                type="button"
                onClick={() => void handlePickDirectory()}
                style={{
                  background: "var(--aurora-surface-solid)",
                  border: "1px solid var(--aurora-border)",
                  borderRadius: 6,
                  color: "var(--aurora-fg2)",
                  cursor: "pointer",
                  fontSize: 11,
                  fontWeight: 500,
                  padding: "2px 7px",
                  whiteSpace: "nowrap",
                  flexShrink: 0,
                }}
              >
                {isZh ? "浏览" : "Browse"}
              </button>
            )}
            <button
              type="button"
              onClick={() => setShowCwd(false)}
              style={{ background: "none", border: "none", color: "var(--aurora-fg4)", cursor: "pointer", padding: 0, flexShrink: 0 }}
            >
              <Icon name="close" size={11} />
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => {
              if (canPickDir && !configLocked && !cwd.trim()) {
                void handlePickDirectory();
              } else {
                setShowCwd(true);
              }
            }}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 5,
              // Neutral even when set (folder, model, effort almost always are): purple marks only
              // what is switched away from the default (独立分支, a resumed session)
              background: "var(--aurora-chip)",
              border: "1px solid",
              borderColor: "var(--aurora-border)",
              borderRadius: 10,
              padding: "4px 10px",
              fontSize: 12,
              fontWeight: 500,
              color: "var(--aurora-fg1)",
              cursor: "pointer",
              transition: "all 0.15s ease",
              maxWidth: "min(200px, 45vw)",
              minWidth: 0,
              overflow: "hidden",
              boxSizing: "border-box",
            }}
          >
            <Icon name="folder" size={12} style={{ flexShrink: 0, color: cwd ? "var(--aurora-accent)" : "var(--aurora-fg3)" }} />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {cwd ? cwd : t.ask.cwdLabel}
            </span>
          </button>
        )
      )}

      {/* Agent Model selector */}
      {isCliAgentMode(executionMode) && (
        isCustomModel ? (
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              background: "var(--aurora-chip)",
              border: "1px solid var(--aurora-accent)",
              borderRadius: 10,
              padding: "4px 10px",
              fontSize: 12,
              maxWidth: "100%",
              minWidth: 0,
              overflow: "hidden",
              boxSizing: "border-box",
            }}
            title={isZh ? "输入任意模型名称或标识符" : "Input custom model identifier"}
          >
            <Icon name="sparkles" size={13} style={{ color: "var(--aurora-accent)", flexShrink: 0 }} />
            <input
              type="text"
              value={selectedModel}
              onChange={(e) => {
                setSelectedModel(e.target.value);
                persistCurrentConfig({ model: e.target.value });
              }}
              placeholder={isZh ? "输入模型名称, 如 gpt-6-astra..." : "Model name, e.g. gpt-6-astra..."}
              autoFocus
              style={{
                background: "transparent",
                border: "none",
                outline: "none",
                color: "var(--aurora-fg1)",
                fontSize: 12,
                fontFamily: "var(--font-mono)",
                width: "min(160px, 35vw)",
                flex: "1 1 auto",
                minWidth: 0,
              }}
            />
            <button
              type="button"
              onClick={() => {
                setIsCustomModel(false);
                setSelectedModel("");
                persistCurrentConfig({ model: "" });
              }}
              style={{ background: "none", border: "none", color: "var(--aurora-fg4)", cursor: "pointer", padding: 0, flexShrink: 0 }}
              title={isZh ? "返回快捷预设列表" : "Return to preset list"}
            >
              <Icon name="close" size={11} />
            </button>
          </div>
        ) : (
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              background: "var(--aurora-chip)",
              border: "1px solid",
              borderColor: "var(--aurora-border)",
              borderRadius: 10,
              padding: "4px 10px",
              fontSize: 12,
              maxWidth: "100%",
              minWidth: 0,
              overflow: "hidden",
              boxSizing: "border-box",
            }}
            title={isZh ? "选择调用的模型" : "Select model"}
          >
            <Icon name="sparkles" size={13} style={{ color: selectedModel ? "var(--aurora-accent)" : "var(--aurora-fg3)", flexShrink: 0 }} />
            <select
              value={selectedModel}
              onChange={(e) => {
                if (e.target.value === "__custom__") {
                  setIsCustomModel(true);
                  setSelectedModel("");
                  persistCurrentConfig({ model: "" });
                } else {
                  setSelectedModel(e.target.value);
                  persistCurrentConfig({ model: e.target.value });
                }
              }}
              style={{
                background: "transparent",
                border: "none",
                outline: "none",
                color: "var(--aurora-fg1)",
                fontSize: 12,
                fontWeight: selectedModel ? 600 : 500,
                cursor: "pointer",
                maxWidth: "min(200px, 50vw)",
                flex: "1 1 auto",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                minWidth: 0,
              }}
            >
              {(() => {
                const baseList = (capabilities?.models && capabilities.models.length > 0)
                  ? capabilities.models
                  : (FALLBACK_AGENT_MODELS[executionMode] || []);
                const liveQuotaModels = executionMode === "antigravity"
                  ? (quotasData?.tools?.antigravity?.models || [])
                  : [];
                if (liveQuotaModels.length === 0) return baseList;
                const merged: Array<{ id: string; name: string; desc?: string }> = [];
                const seen = new Set<string>();
                const defItem = baseList.find((m) => m.id === "") || {
                  id: "",
                  name: `默认模型（跟随客户端配置：${liveQuotaModels[0]?.label || "Antigravity"}）`,
                  desc: "使用当前 Antigravity 客户端默认模型",
                };
                merged.push(defItem);
                seen.add("");
                for (const qm of liveQuotaModels) {
                  if (!qm.model_id || seen.has(qm.model_id)) continue;
                  seen.add(qm.model_id);
                  merged.push({
                    id: qm.model_id,
                    name: qm.label || qm.model_id,
                    desc: qm.status_text ? `${qm.status_text} (实时同步)` : "Antigravity 实时同步",
                  });
                }
                for (const bm of baseList) {
                  if (!bm.id || seen.has(bm.id)) continue;
                  seen.add(bm.id);
                  merged.push(bm);
                }
                return merged;
              })().map((m) => {
                const limit = modelLimitOf(quotasData, executionMode, m.id);
                const note = limit ? modelLimitLabel(limit, isZh) : "";
                return (
                  <option
                    key={m.id}
                    value={m.id}
                    title={limit ? `${note}（${isZh ? "选了也能跑，设备会自动换别的模型" : "still runs: the device switches to another model"}）\n${limit.message}` : m.desc}
                    style={{ background: "var(--aurora-surface-solid)", color: limit ? "var(--aurora-fg3)" : "var(--aurora-fg1)" }}
                  >
                    {limit ? `${m.name} · ${note}` : m.name}
                  </option>
                );
              })}
              <option value="__custom__" style={{ background: "var(--aurora-surface-solid)", color: "var(--aurora-accent)" }}>
                {isZh ? "自定义输入任意模型…" : "Custom model…"}
              </option>
            </select>
            <button
              type="button"
              onClick={() => reloadCapabilities(true)}
              disabled={isRefreshingCaps}
              title={isZh ? "点击自动从设备与官方在线拉取最新模型" : "Sync latest models from device & upstream"}
              style={{
                background: "none",
                border: "none",
                padding: "2px 2px",
                cursor: "pointer",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                color: "var(--aurora-fg3)",
                opacity: isRefreshingCaps ? 0.5 : 0.8,
                transition: "color 0.15s ease, opacity 0.15s ease",
                flexShrink: 0,
              }}
              onMouseEnter={(e) => (e.currentTarget.style.color = "var(--aurora-accent)")}
              onMouseLeave={(e) => (e.currentTarget.style.color = "var(--aurora-fg3)")}
            >
              <Icon name="refresh" size={12} className={isRefreshingCaps ? "animate-spin" : ""} />
            </button>
          </div>
        )
      )}

      {/* Agent Reasoning Effort selector (Low / Medium / High) */}
      {isCliAgentMode(executionMode) && (capabilities?.supports_effort || executionMode === "codex" || executionMode === "workbuddy") && (
        <div
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            background: "var(--aurora-chip)",
            border: "1px solid",
            borderColor: "var(--aurora-border)",
            borderRadius: 10,
            padding: "4px 10px",
            fontSize: 12,
            maxWidth: "100%",
            minWidth: 0,
            overflow: "hidden",
            boxSizing: "border-box",
          }}
          title={isZh ? "调节推理思考深度 (Reasoning Effort)" : "Adjust reasoning effort"}
        >
          <Icon name="brain" size={13} style={{ color: selectedEffort ? "var(--aurora-accent)" : "var(--aurora-fg3)", flexShrink: 0 }} />
          <select
            value={selectedEffort}
            onChange={(e) => {
              setSelectedEffort(e.target.value);
              persistCurrentConfig({ effort: e.target.value });
            }}
            style={{
              background: "transparent",
              border: "none",
              outline: "none",
              color: "var(--aurora-fg1)",
              fontSize: 12,
              fontWeight: selectedEffort ? 600 : 500,
              cursor: "pointer",
              maxWidth: "min(170px, 40vw)",
              flex: "1 1 auto",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              minWidth: 0,
            }}
          >
            {(capabilities?.effort_options && capabilities.effort_options.length > 0
              ? capabilities.effort_options
              : [
                  { id: "", name: isZh ? "默认思考强度（跟随配置）" : "Default effort" },
                  { id: "low", name: "Low (快速/轻量思考)" },
                  { id: "medium", name: "Medium (标准思考量)" },
                  { id: "high", name: "High (深度推理/高思考量)" },
                ]
            ).map((opt) => (
              <option key={opt.id} value={opt.id} title={opt.desc} style={{ background: "var(--aurora-surface-solid)", color: "var(--aurora-fg1)" }}>
                {opt.name}
              </option>
            ))}
          </select>
        </div>
      )}

      {/* Permission mode: when Claude Code must ask before commands / file edits (approval cards come in the reply) */}
      {supportsPermissionModes(executionMode) && (
        <div
          data-testid="ask-permission-mode"
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            background: permissionMode !== "full" ? "var(--aurora-accent-soft)" : "var(--aurora-chip)",
            border: "1px solid",
            borderColor: permissionMode !== "full" ? "var(--aurora-accent)" : "var(--aurora-border)",
            borderRadius: 10,
            padding: "4px 10px",
            fontSize: 12,
            maxWidth: "100%",
            minWidth: 0,
            overflow: "hidden",
            boxSizing: "border-box",
          }}
          title={isZh ? "智能体运行命令、修改文件前要不要先问你" : "When the agent asks before running commands or editing files"}
        >
          <Icon name="lock" size={13} style={{ color: permissionMode !== "full" ? "var(--aurora-accent)" : "var(--aurora-fg3)", flexShrink: 0 }} />
          <select
            value={permissionMode}
            onChange={(e) => {
              const next = normalizePermissionMode(e.target.value);
              setPermissionMode(next);
              rememberPermissionMode(next);
              persistCurrentConfig({ permission_mode: next });
            }}
            style={{
              background: "transparent",
              border: "none",
              outline: "none",
              color: "var(--aurora-fg1)",
              fontSize: 12,
              fontWeight: permissionMode !== "full" ? 600 : 500,
              cursor: "pointer",
              maxWidth: "min(200px, 46vw)",
              flex: "1 1 auto",
              minWidth: 0,
            }}
          >
            {PERMISSION_MODE_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id} style={{ background: "var(--aurora-surface-solid)", color: "var(--aurora-fg1)" }}>
                {isZh ? opt.zh : opt.en}
              </option>
            ))}
          </select>
        </div>
      )}

      {/* Own worktree and branch for the agent */}
      {isCliAgentMode(executionMode) && (
        <button
          type="button"
          onClick={() => {
            const next = !worktreeMode;
            setWorktreeMode(next);
            persistCurrentConfig({ worktree: next });
          }}
          aria-pressed={worktreeMode}
          title={worktreeMode ? t.taskRun.worktreeOn : t.taskRun.worktreeOff}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            background: worktreeMode ? "var(--aurora-accent-soft)" : "var(--aurora-chip)",
            border: "1px solid",
            borderColor: worktreeMode ? "var(--aurora-accent)" : "var(--aurora-border)",
            borderRadius: 10,
            padding: "4px 10px",
            fontSize: 12,
            color: worktreeMode ? "var(--aurora-accent)" : "var(--aurora-fg2)",
            fontWeight: worktreeMode ? 600 : 500,
            cursor: "pointer",
            whiteSpace: "nowrap",
            flexShrink: 0,
          }}
        >
          <Icon name="layers" size={13} style={{ flexShrink: 0 }} />
          {t.taskRun.worktree}
        </button>
      )}

      {/* Agent / AI 编排 Project selector */}
      {(executionMode === "ai" || isCliAgentMode(executionMode)) && (
        <div
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            background: "var(--aurora-chip)",
            border: "1px solid var(--aurora-border)",
            borderRadius: 10,
            padding: "4px 10px",
            fontSize: 12,
            maxWidth: "100%",
            minWidth: 0,
            overflow: "hidden",
            boxSizing: "border-box",
          }}
          title={isZh ? "关联项目代码库" : "Associate project repository"}
        >
          <Icon name="code" size={13} style={{ color: "var(--aurora-fg3)", flexShrink: 0 }} />
          <select
            value={selectedProjectId}
            disabled={configLocked}
            onChange={(e) => {
              if (configLockedRef.current) return;
              takeOverCascade();
              handleSelectProject(e.target.value);
            }}
            style={{
              background: "transparent",
              border: "none",
              outline: "none",
              color: "var(--aurora-fg1)",
              fontSize: 12,
              fontWeight: 500,
              cursor: configLocked ? "default" : "pointer",
              maxWidth: "min(200px, 50vw)",
              flex: "1 1 auto",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              minWidth: 0,
            }}
          >
            <option value="" style={{ background: "var(--aurora-surface-solid)", color: "var(--aurora-fg1)" }}>
              {projects.length === 0 ? (isZh ? "暂无项目" : "No projects") : (isZh ? "选择项目 (可选)..." : "Select project (optional)...")}
            </option>
            {selectedProjectId && !projects.some((p) => p.id === selectedProjectId) && !isConcreteDevice(selectedDevice) && (() => {
              const fallbackTitle = resolveSafeProjectName({
                projectId: selectedProjectId,
                projectTitle: selectedProjectTitle,
                projects,
                cwd,
                isZh,
              });
              return (
                <option value={selectedProjectId} style={{ background: "var(--aurora-surface-solid)", color: "var(--aurora-fg1)" }}>
                  {fallbackTitle}
                </option>
              );
            })()}
            {projects
              .filter((p) => {
                if (!isConcreteDevice(selectedDevice)) return true;
                const hasPathOnDev = projectPathOn(p, folderDev(selectedDevice));
                if (hasPathOnDev !== undefined) return Boolean(hasPathOnDev);
                return true;
              })
              .map((p) => {
              const safeOptionTitle = resolveSafeProjectName({
                projectId: p.id,
                projectTitle: p.title || p.slug,
                isZh,
              });
              return (
                <option key={p.id} value={p.id} style={{ background: "var(--aurora-surface-solid)", color: "var(--aurora-fg1)" }}>
                  {safeOptionTitle}
                </option>
              );
            })}
          </select>
        </div>
      )}

      {/* Agent Historical Session selector */}
      {isCliAgentMode(executionMode) && (
        selectedProjectId ? (
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              background: selectedSessionId ? "var(--aurora-accent-soft)" : "var(--aurora-chip)",
              border: "1px solid",
              borderColor: selectedSessionId ? "var(--aurora-accent)" : "var(--aurora-border)",
              borderRadius: 10,
              padding: "4px 10px",
              fontSize: 12,
              maxWidth: "100%",
              minWidth: 0,
              overflow: "hidden",
              boxSizing: "border-box",
            }}
            title={isZh ? "续接该项目下的历史会话" : "Resume historical session"}
          >
            <Icon name="clock" size={13} style={{ color: selectedSessionId ? "var(--aurora-accent)" : "var(--aurora-fg3)", flexShrink: 0 }} />
            <select
              value={selectedSessionId}
              onChange={(e) => {
                if (!configLockedRef.current) void handleSelectSession(e.target.value);
              }}
              disabled={loadingSessions || configLocked}
              style={{
                background: "transparent",
                border: "none",
                outline: "none",
                color: selectedSessionId ? "var(--aurora-accent)" : "var(--aurora-fg1)",
                fontSize: 12,
                fontWeight: selectedSessionId ? 600 : 500,
                cursor: configLocked ? "default" : "pointer",
                maxWidth: "min(220px, 55vw)",
                flex: "1 1 auto",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                minWidth: 0,
              }}
            >
              <option value="" style={{ background: "var(--aurora-surface-solid)", color: "var(--aurora-fg1)" }}>
                {loadingSessions ? (isZh ? "加载会话列表中..." : "Loading sessions...") : (isZh ? "+ 新建独立会话" : "+ New Session")}
              </option>
              {selectedSessionId && !sessions.some((s) => (s.session_id || s.conversation_id) === selectedSessionId) && (() => {
                const isCurrentActive = Boolean(
                  activeConversation &&
                  (activeConversation.config?.session_id === selectedSessionId ||
                   activeConversation.id === selectedSessionId)
                );
                const matchedConv = isCurrentActive
                  ? activeConversation
                  : conversations.find((c) => c.config?.session_id === selectedSessionId || c.id === selectedSessionId);
                const fallbackTitle = matchedConv?.title || (selectedSessionId.length > 25 ? selectedSessionId.slice(0, 25) + "..." : selectedSessionId);
                return (
                  <option value={selectedSessionId} style={{ background: "var(--aurora-surface-solid)", color: "var(--aurora-fg1)" }}>
                    {fallbackTitle.length > 25 ? fallbackTitle.slice(0, 25) + "..." : fallbackTitle}
                  </option>
                );
              })()}
              {sessions.map((s) => {
                const sid = s.session_id || s.conversation_id;
                const size = s.resume ? ` · ${formatContextTokens(s.resume.context_tokens, isZh)}` : "";
                const matched = conversations.find((c) => c.config?.session_id === sid || c.id === sid);
                const cleanTitle = (!isJunkSessionTitle(matched?.title) ? matched?.title : undefined)
                  || (!isJunkSessionTitle(s.title) ? s.title : undefined)
                  || matched?.title
                  || s.title;
                const display = cleanTitle || (sid ? sid.slice(0, 10) + "..." : "会话");
                return (
                  <option key={sid} value={sid} style={{ background: "var(--aurora-surface-solid)", color: "var(--aurora-fg1)" }}>
                    {display.length > 25 ? display.slice(0, 25) + "..." : display}{size}
                  </option>
                );
              })}
            </select>
          </div>
        ) : (
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              background: "var(--aurora-chip)",
              border: "1px dashed var(--aurora-border)",
              borderRadius: 10,
              padding: "4px 10px",
              fontSize: 12,
              color: "var(--aurora-fg3)",
              opacity: 0.8,
              maxWidth: "100%",
              minWidth: 0,
              overflow: "hidden",
              boxSizing: "border-box",
            }}
            title={isZh ? "请先选择项目以查看该项目的历史会话列表" : "Select a project to view its historical sessions"}
          >
            <Icon name="clock" size={13} style={{ color: "var(--aurora-fg3)", opacity: 0.6, flexShrink: 0 }} />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{isZh ? "选项目看历史会话" : "Select project for sessions"}</span>
          </div>
        )
      )}
    </div>
  );
});
