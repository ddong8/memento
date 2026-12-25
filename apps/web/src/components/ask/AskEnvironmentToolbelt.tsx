"use client";

import { compatibleEffort, effortChoices } from "@/lib/ask/reasoning-effort";

import { memo, useMemo, useState, useSyncExternalStore, type Dispatch, type RefObject, type SetStateAction } from "react";
import dynamic from "next/dynamic";

import { Icon } from "@/components/aurora/Icon";
import { CustomSelect, type CustomSelectOption } from "@/components/ui/CustomSelect";

const RemoteDirectoryPickerModal = dynamic(
  () => import("@/components/ask/RemoteDirectoryPickerModal").then((m) => m.RemoteDirectoryPickerModal),
  { ssr: false },
);
import { desktop } from "@/lib/desktop";
import type { AgentCapabilities, AgentQuotasResponse, AskConversationSummary, DeviceSummary, ProjectSummary, RemoteDirectoryRoot } from "@/lib/api-client";
import { isCliAgentMode } from "@/lib/ask/agent-modes";
import { FALLBACK_AGENT_MODELS, resolveSafeProjectName } from "@/lib/ask/cache";
import { isConcreteDevice, isDeviceOnline, pathWithin, projectPathOn } from "@/lib/ask/devices";
import { detectCrossOsCwdMismatch, resolveDirectoryPickerMode } from "@/lib/ask/directory-picker";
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
  localDesktopDeviceId: string | null;
  isCurrentDevOnline: boolean;
  cwd: string;
  cwdRef: RefObject<string>;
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
  refreshSessionsOnOpen?: () => void;
  reloadCapabilities: (manual?: boolean) => Promise<void>;
  persistCurrentConfig: (patch: Record<string, unknown>) => void;
  takeOverCascade: () => void;
  setCwd: Dispatch<SetStateAction<string>>;
  setShowCwd: Dispatch<SetStateAction<boolean>>;
  pinDeviceForCwd: (devId: string, pickedCwd: string) => void;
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
  const { devices, selectedDevice, codeDevice, localDesktopDeviceId, isCurrentDevOnline, cwd, cwdRef, showCwd, worktreeMode, folderDev } = deviceState;
  const { projects, selectedProjectId, selectedProjectIdRef, selectedProjectTitle } = projectState;
  const { sessions, selectedSessionId, loadingSessions, sessionsReqRef, conversations, activeConversation } = sessionState;
  const { executionMode, capabilities, quotasData, selectedModel, selectedEffort, isCustomModel, isRefreshingCaps, permissionMode } = modelState;
  const {
    handleDeviceChange,
    handleCodeDeviceChange,
    handleSelectProject,
    handleSelectSession,
    refreshSessionsOnOpen,
    reloadCapabilities,
    persistCurrentConfig,
    takeOverCascade,
    setCwd,
    setShowCwd,
    pinDeviceForCwd,
    setWorktreeMode,
    setSelectedProjectId,
    setSelectedSessionId,
    setSessions,
    setSelectedModel,
    setSelectedEffort,
    setIsCustomModel,
    setPermissionMode,
  } = actions;
  const hasNativePicker = useSyncExternalStore(noopSubscribe, readCanPickDir, readServerCanPickDir);
  const [remotePickerOpen, setRemotePickerOpen] = useState(false);

  const targetDirDeviceId = folderDev(selectedDevice);
  const targetDirDevice = useMemo(
    () => devices.find((d) => d.device_id === targetDirDeviceId || d.id === targetDirDeviceId) ?? null,
    [devices, targetDirDeviceId],
  );
  const pickerDecision = useMemo(
    () =>
      resolveDirectoryPickerMode({
        targetDeviceId: targetDirDeviceId,
        devices,
        localDesktopDeviceId,
        hasNativePicker,
      }),
    [targetDirDeviceId, devices, localDesktopDeviceId, hasNativePicker],
  );
  const canPickDir = pickerDecision.mode === "native" || pickerDecision.mode === "remote";
  const cwdOsMismatch = useMemo(
    () => detectCrossOsCwdMismatch(cwd, targetDirDevice, isZh),
    [cwd, targetDirDevice, isZh],
  );
  const remoteQuickPaths = useMemo<RemoteDirectoryRoot[]>(() => {
    if (pickerDecision.mode !== "remote") return [];
    const out: RemoteDirectoryRoot[] = [];
    for (const p of projects) {
      const folder = projectPathOn(p, pickerDecision.deviceId);
      if (folder) {
        out.push({ label: p.title || p.slug || folder, path: folder });
      }
      if (out.length >= 6) break;
    }
    return out;
  }, [pickerDecision, projects]);

  const deviceOptions = useMemo<CustomSelectOption[]>(() => {
    const opts: CustomSelectOption[] = [{ value: "auto", label: t.ask.autoDispatch }];
    if (selectedDevice && !["auto", "ask_only", "all"].includes(selectedDevice) && !devices.some((d) => d.device_id === selectedDevice)) {
      opts.push({ value: selectedDevice, label: selectedDevice, dot: "offline" });
    }
    for (const d of devices) {
      const isOnline = isDeviceOnline(d);
      opts.push({
        value: d.device_id,
        label: d.name,
        sublabel: isOnline ? (isZh ? "在线" : "Online") : (isZh ? "离线" : "Offline"),
        dot: isOnline ? "online" : "offline",
      });
    }
    opts.push({ value: "ask_only", label: t.ask.askOnly });
    return opts;
  }, [devices, selectedDevice, t.ask.autoDispatch, t.ask.askOnly, isZh]);

  const codeDeviceOptions = useMemo<CustomSelectOption[]>(() => {
    const opts: CustomSelectOption[] = [{ value: "", label: t.ask.codeOnExecutor }];
    if (codeDevice && !devices.some((d) => d.device_id === codeDevice)) {
      opts.push({ value: codeDevice, label: codeDevice, dot: "offline" });
    }
    for (const d of devices) {
      if (d.device_id === selectedDevice) continue;
      const isOnline = isDeviceOnline(d);
      opts.push({
        value: d.device_id,
        label: d.name,
        sublabel: isOnline ? (isZh ? "在线" : "Online") : (isZh ? "离线" : "Offline"),
        dot: isOnline ? "online" : "offline",
      });
    }
    return opts;
  }, [codeDevice, devices, selectedDevice, t.ask.codeOnExecutor, isZh]);

  const modelOptions = useMemo<CustomSelectOption[]>(() => {
    const baseList =
      capabilities?.models && capabilities.models.length > 0
        ? capabilities.models
        : FALLBACK_AGENT_MODELS[executionMode] || [];
    const liveQuotaModels =
      executionMode === "antigravity" ? quotasData?.tools?.antigravity?.models || [] : [];
    let list = baseList;
    if (liveQuotaModels.length > 0) {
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
      list = merged;
    }
    const opts: CustomSelectOption[] = list.map((m) => {
      const limit = modelLimitOf(quotasData, executionMode, m.id);
      const note = limit ? modelLimitLabel(limit, isZh) : "";
      return {
        value: m.id,
        label: limit ? `${m.name} · ${note}` : m.name,
        sublabel: limit ? limit.message : m.desc,
        dot: limit ? "warn" : undefined,
      };
    });
    opts.push({
      value: "__custom__",
      label: isZh ? "自定义输入任意模型…" : "Custom model…",
      dot: "accent",
    });
    return opts;
  }, [capabilities, executionMode, quotasData, isZh]);

  const effortOptions = useMemo<CustomSelectOption[]>(() =>
    effortChoices(executionMode, capabilities, selectedModel, isZh).map(opt => ({
      value: opt.id, label: opt.name, sublabel: opt.desc,
    })), [capabilities, executionMode, selectedModel, isZh]);

  function chooseModel(model: string) {
    const effort = compatibleEffort(executionMode, capabilities, model, selectedEffort);
    setSelectedModel(model);
    if (effort !== selectedEffort) setSelectedEffort(effort);
    persistCurrentConfig({ model, effort });
  }

  const permissionOptions = useMemo<CustomSelectOption[]>(
    () => PERMISSION_MODE_OPTIONS.map((opt) => ({ value: opt.id, label: isZh ? opt.zh : opt.en })),
    [isZh],
  );

  const projectOptions = useMemo<CustomSelectOption[]>(() => {
    const opts: CustomSelectOption[] = [
      {
        value: "",
        label: projects.length === 0 ? (isZh ? "暂无项目" : "No projects") : (isZh ? "选择项目 (可选)…" : "Select project (optional)…"),
      },
    ];
    if (selectedProjectId && !projects.some((p) => p.id === selectedProjectId) && !isConcreteDevice(selectedDevice)) {
      const fallbackTitle = resolveSafeProjectName({
        projectId: selectedProjectId,
        projectTitle: selectedProjectTitle,
        projects,
        cwd,
        isZh,
      });
      opts.push({ value: selectedProjectId, label: fallbackTitle });
    }
    for (const p of projects) {
      if (isConcreteDevice(selectedDevice)) {
        const hasPathOnDev = projectPathOn(p, folderDev(selectedDevice));
        if (hasPathOnDev !== undefined && !hasPathOnDev) continue;
      }
      const safeOptionTitle = resolveSafeProjectName({
        projectId: p.id,
        projectTitle: p.title || p.slug,
        isZh,
      });
      opts.push({ value: p.id, label: safeOptionTitle });
    }
    return opts;
  }, [projects, selectedProjectId, selectedProjectTitle, selectedDevice, cwd, folderDev, isZh]);

  const sessionOptions = useMemo<CustomSelectOption[]>(() => {
    const opts: CustomSelectOption[] = [
      {
        value: "",
        label: loadingSessions ? (isZh ? "加载会话列表中…" : "Loading sessions…") : (isZh ? "+ 新建独立会话" : "+ New Session"),
      },
    ];
    if (selectedSessionId && !sessions.some((s) => (s.session_id || s.conversation_id) === selectedSessionId)) {
      const isCurrentActive = Boolean(
        activeConversation &&
          (activeConversation.config?.session_id === selectedSessionId || activeConversation.id === selectedSessionId),
      );
      const matchedConv = isCurrentActive
        ? activeConversation
        : conversations.find((c) => c.config?.session_id === selectedSessionId || c.id === selectedSessionId);
      const fallbackTitle =
        matchedConv?.title || (selectedSessionId.length > 25 ? selectedSessionId.slice(0, 25) + "…" : selectedSessionId);
      opts.push({
        value: selectedSessionId,
        label: fallbackTitle.length > 25 ? fallbackTitle.slice(0, 25) + "…" : fallbackTitle,
      });
    }
    for (const s of sessions) {
      const sid = s.session_id || s.conversation_id;
      const size = s.resume ? formatContextTokens(s.resume.context_tokens, isZh) : undefined;
      const matched = conversations.find((c) => c.config?.session_id === sid || c.id === sid);
      const cleanTitle =
        (!isJunkSessionTitle(matched?.title) ? matched?.title : undefined) ||
        (!isJunkSessionTitle(s.title) ? s.title : undefined) ||
        matched?.title ||
        s.title;
      const display = cleanTitle || (sid ? sid.slice(0, 10) + "…" : "会话");
      opts.push({
        value: sid,
        label: display.length > 25 ? display.slice(0, 25) + "…" : display,
        sublabel: size,
      });
    }
    return opts;
  }, [loadingSessions, selectedSessionId, sessions, activeConversation, conversations, isZh]);

  const applyPickedDirectory = (picked: string, lockDeviceId?: string) => {
    const clean = picked.trim();
    if (!clean) return;
    takeOverCascade();
    cwdRef.current = clean;
    setCwd(clean);
    setShowCwd(true);
    if (lockDeviceId) {
      pinDeviceForCwd(lockDeviceId, clean);
      return;
    }
    const proj = projects.find((p) => p.id === selectedProjectId);
    const root = projectPathOn(proj, folderDev(selectedDevice));
    if (proj && (!root || !pathWithin(clean, root))) {
      ++sessionsReqRef.current;
      setSelectedProjectId("");
      selectedProjectIdRef.current = "";
      setSelectedSessionId("");
      setSessions([]);
      persistCurrentConfig({ cwd: clean, project_id: "", session_id: "" });
    } else {
      persistCurrentConfig({ cwd: clean });
    }
  };

  const handlePickDirectory = async () => {
    if (configLocked) return;
    if (pickerDecision.mode === "remote") {
      setRemotePickerOpen(true);
      return;
    }
    if (pickerDecision.mode === "native") {
      const picker = desktop()?.pickDirectory;
      if (!picker) {
        setShowCwd(true);
        return;
      }
      try {
        const picked = await picker(cwd.trim() || undefined);
        setShowCwd(true);
        if (!picked) return;
        applyPickedDirectory(picked, pickerDecision.lockDeviceId);
      } catch {
        setShowCwd(true);
      }
      return;
    }
    setShowCwd(true);
  };

  return (
    <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 8, flexWrap: "wrap", width: "100%", maxWidth: "100%", minWidth: 0, boxSizing: "border-box" }}>
      {/* Target device selector */}
      <div
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 6,
          background: !isCurrentDevOnline && selectedDevice !== "auto" && selectedDevice !== "ask_only" ? "var(--aurora-danger-soft)" : "var(--aurora-chip)",
          border: !isCurrentDevOnline && selectedDevice !== "auto" && selectedDevice !== "ask_only" ? "1px solid color-mix(in srgb, var(--aurora-danger) 50%, transparent)" : "1px solid var(--aurora-border)",
          borderRadius: 10,
          padding: "4px 10px",
          fontSize: 12,
          maxWidth: "100%",
          minWidth: 0,
          overflow: "hidden",
          boxSizing: "border-box",
        }}
      >
        <Icon name="devices" size={13} style={{ color: !isCurrentDevOnline && selectedDevice !== "auto" && selectedDevice !== "ask_only" ? "var(--aurora-danger)" : "var(--aurora-accent)", flexShrink: 0 }} />
        <CustomSelect
          value={selectedDevice}
          disabled={configLocked}
          onChange={handleDeviceChange}
          options={deviceOptions}
          ariaLabel={isZh ? "执行设备" : "Execution device"}
          menuTitle={isZh ? "选择执行设备" : "Select Device"}
          maxWidthClass="max-w-[min(220px,60vw)]"
          className="text-[12px] font-medium"
        />
        {!isCurrentDevOnline && selectedDevice !== "auto" && selectedDevice !== "ask_only" && (
          <span
            style={{
              fontSize: 11,
              color: "var(--aurora-danger)",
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
          <CustomSelect
            value={codeDevice}
            disabled={configLocked}
            onChange={handleCodeDeviceChange}
            options={codeDeviceOptions}
            ariaLabel={t.ask.codeOn}
            menuTitle={t.ask.codeDeviceHint}
            maxWidthClass="max-w-[min(180px,50vw)]"
            className={`text-[12px] ${codeDevice ? "font-semibold" : "font-medium"}`}
          />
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
              border: `1px solid ${cwdOsMismatch ? "color-mix(in srgb, var(--aurora-danger) 55%, transparent)" : "var(--aurora-border)"}`,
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
              tabIndex={configLocked ? -1 : undefined}
              onChange={(e) => {
                takeOverCascade();
                cwdRef.current = e.target.value;
                setCwd(e.target.value);
                persistCurrentConfig({ cwd: e.target.value });
              }}
              onBlur={() => {
                // A folder outside the project's no longer belongs to that project or its sessions
                const proj = projects.find((p) => p.id === selectedProjectId);
                const root = projectPathOn(proj, folderDev(selectedDevice));
                if (proj && cwd.trim() && (!root || !pathWithin(cwd, root))) {
                  ++sessionsReqRef.current;
                  setSelectedProjectId("");
                  selectedProjectIdRef.current = "";
                  setSelectedSessionId("");
                  setSessions([]);
                  persistCurrentConfig({ project_id: "", session_id: "" });
                }
              }}
              placeholder={t.ask.cwdPlaceholder}
              className={`${configLocked ? "pointer-events-none text-[12px]" : "text-[16px] md:text-[12px]"}`}
              style={{
                background: "transparent",
                border: "none",
                outline: "none",
                color: "var(--aurora-fg1)",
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
                className="memento-touch-target"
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
              aria-label={isZh ? "收起工作目录" : "Hide working directory"}
              className="memento-touch-target inline-flex items-center justify-center min-h-[28px] min-w-[28px] -my-1 -mr-1.5 rounded-md hover:bg-[var(--aurora-surface-solid)] transition-colors"
              style={{ background: "none", border: "none", color: "var(--aurora-fg4)", cursor: "pointer", padding: 0, flexShrink: 0 }}
            >
              <Icon name="close" size={12} />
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
            className="memento-touch-target"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 5,
              // Neutral even when set (folder, model, effort almost always are): purple marks only
              // what is switched away from the default (独立分支, a resumed session)
              background: "var(--aurora-chip)",
              border: "1px solid",
              borderColor: cwdOsMismatch ? "color-mix(in srgb, var(--aurora-danger) 55%, transparent)" : "var(--aurora-border)",
              borderRadius: 10,
              padding: "4px 10px",
              fontSize: 12,
              fontWeight: 500,
              color: "var(--aurora-fg1)",
              cursor: "pointer",
              transition: "border-color 0.15s ease, background-color 0.15s ease",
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
          >
            <Icon name="sparkles" size={13} style={{ color: "var(--aurora-accent)", flexShrink: 0 }} />
            <input
              type="text"
              value={selectedModel}
              onChange={(e) => {
                chooseModel(e.target.value);
              }}
              placeholder={isZh ? "输入模型名称" : "Enter model name"}
              autoFocus
              className="text-[16px] md:text-[12px]"
              style={{
                background: "transparent",
                border: "none",
                outline: "none",
                color: "var(--aurora-fg1)",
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
                chooseModel("");
              }}
              aria-label={isZh ? "返回快捷预设列表" : "Return to preset list"}
              className="memento-touch-target inline-flex items-center justify-center min-h-[28px] min-w-[28px] -my-1 -mr-1.5 rounded-md hover:bg-[var(--aurora-surface-solid)] transition-colors"
              style={{ background: "none", border: "none", color: "var(--aurora-fg4)", cursor: "pointer", padding: 0, flexShrink: 0 }}
            >
              <Icon name="close" size={12} />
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
          >
            <Icon name="sparkles" size={13} style={{ color: selectedModel ? "var(--aurora-accent)" : "var(--aurora-fg3)", flexShrink: 0 }} />
            <CustomSelect
              value={selectedModel}
              onChange={(val) => {
                if (val === "__custom__") {
                  setIsCustomModel(true);
                  chooseModel("");
                } else {
                  chooseModel(val);
                }
              }}
              options={modelOptions}
              searchable={modelOptions.length > 8}
              ariaLabel={isZh ? "选择调用的模型" : "Select model"}
              menuTitle={isZh ? "选择调用的模型" : "Select Model"}
              maxWidthClass="max-w-[min(200px,50vw)]"
              className={`text-[12px] ${selectedModel ? "font-semibold" : "font-medium"}`}
            />
            <button
              type="button"
              onClick={() => reloadCapabilities(true)}
              disabled={isRefreshingCaps}
              aria-label={isZh ? "刷新模型列表" : "Refresh models"}
              className="memento-touch-target inline-flex items-center justify-center min-h-[28px] min-w-[28px] -my-1 -mr-1.5 rounded-md text-[var(--aurora-fg3)] hover:text-[var(--aurora-accent)] hover:bg-[var(--aurora-surface-solid)] transition-colors"
              style={{
                background: "none",
                border: "none",
                cursor: "pointer",
                opacity: isRefreshingCaps ? 0.5 : 0.85,
                flexShrink: 0,
              }}
            >
              <Icon name="refresh" size={12} className={isRefreshingCaps ? "animate-spin" : ""} />
            </button>
          </div>
        )
      )}

      {/* Agent Reasoning Effort selector */}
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
        >
          <Icon name="brain" size={13} style={{ color: selectedEffort ? "var(--aurora-accent)" : "var(--aurora-fg3)", flexShrink: 0 }} />
          <CustomSelect
            value={selectedEffort}
            onChange={(val) => {
              setSelectedEffort(val);
              persistCurrentConfig({ effort: val });
            }}
            options={effortOptions}
            ariaLabel={isZh ? "推理思考强度" : "Reasoning effort"}
            menuTitle={isZh ? "推理思考强度" : "Reasoning Effort"}
            maxWidthClass="max-w-[min(170px,40vw)]"
            className={`text-[12px] ${selectedEffort ? "font-semibold" : "font-medium"}`}
          />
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
        >
          <Icon name="lock" size={13} style={{ color: permissionMode !== "full" ? "var(--aurora-accent)" : "var(--aurora-fg3)", flexShrink: 0 }} />
          <CustomSelect
            value={permissionMode}
            onChange={(val) => {
              const next = normalizePermissionMode(val);
              setPermissionMode(next);
              rememberPermissionMode(next);
              persistCurrentConfig({ permission_mode: next });
            }}
            options={permissionOptions}
            ariaLabel={isZh ? "权限模式" : "Permission mode"}
            menuTitle={isZh ? "智能体执行权限" : "Permission Mode"}
            maxWidthClass="max-w-[min(200px,46vw)]"
            className={`text-[12px] ${permissionMode !== "full" ? "font-semibold" : "font-medium"}`}
          />
        </div>
      )}

      {/* Own worktree and branch for the agent */}
      {isCliAgentMode(executionMode) && (
        <button
          type="button"
          className="memento-touch-target"
          onClick={() => {
            const next = !worktreeMode;
            setWorktreeMode(next);
            persistCurrentConfig({ worktree: next });
          }}
          aria-pressed={worktreeMode}
          aria-label={worktreeMode ? t.taskRun.worktreeOn : t.taskRun.worktreeOff}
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
        >
          <Icon name="code" size={13} style={{ color: "var(--aurora-fg3)", flexShrink: 0 }} />
          <CustomSelect
            value={selectedProjectId}
            disabled={configLocked}
            onChange={(val) => {
              if (configLockedRef.current) return;
              takeOverCascade();
              void handleSelectProject(val);
            }}
            options={projectOptions}
            searchable={projectOptions.length > 8}
            ariaLabel={isZh ? "关联项目代码库" : "Associate project repository"}
            menuTitle={isZh ? "选择关联项目" : "Select Project"}
            maxWidthClass="max-w-[min(200px,50vw)]"
            className="text-[12px] font-medium"
          />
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
          >
            <Icon name="clock" size={13} style={{ color: selectedSessionId ? "var(--aurora-accent)" : "var(--aurora-fg3)", flexShrink: 0 }} />
            <CustomSelect
              value={selectedSessionId}
              disabled={loadingSessions || configLocked}
              onOpen={refreshSessionsOnOpen}
              onChange={(val) => {
                if (!configLockedRef.current) void handleSelectSession(val);
              }}
              options={sessionOptions}
              searchable={sessionOptions.length > 8}
              ariaLabel={isZh ? "续接该项目下的历史会话" : "Resume historical session"}
              menuTitle={isZh ? "选择历史会话" : "Select Session"}
              maxWidthClass="max-w-[min(220px,55vw)]"
              className={`text-[12px] ${selectedSessionId ? "font-semibold" : "font-medium"}`}
            />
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
          >
            <Icon name="clock" size={13} style={{ color: "var(--aurora-fg3)", opacity: 0.6, flexShrink: 0 }} />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{isZh ? "选项目看历史会话" : "Select project for sessions"}</span>
          </div>
        )
      )}

      {cwdOsMismatch && !configLocked && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            flexBasis: "100%",
            padding: "5px 10px",
            borderRadius: 9,
            background: "var(--aurora-danger-soft)",
            border: "1px solid color-mix(in srgb, var(--aurora-danger) 36%, transparent)",
            color: "var(--aurora-danger)",
            fontSize: 11,
            lineHeight: 1.4,
          }}
        >
          <Icon name="alert" size={13} style={{ flexShrink: 0 }} />
          <span style={{ flex: 1, minWidth: 0 }}>{cwdOsMismatch}</span>
          {canPickDir && (
            <button
              type="button"
              className="memento-touch-target"
              onClick={() => void handlePickDirectory()}
              style={{
                background: "var(--aurora-surface-solid)",
                border: "1px solid color-mix(in srgb, var(--aurora-danger) 45%, transparent)",
                borderRadius: 6,
                color: "var(--aurora-danger)",
                cursor: "pointer",
                fontSize: 11,
                fontWeight: 500,
                padding: "2px 8px",
                whiteSpace: "nowrap",
                flexShrink: 0,
              }}
            >
              {isZh ? "浏览目标设备" : "Browse Target"}
            </button>
          )}
        </div>
      )}

      {pickerDecision.mode === "remote" && remotePickerOpen && (
        <RemoteDirectoryPickerModal
          open={remotePickerOpen}
          deviceId={pickerDecision.deviceId}
          deviceName={pickerDecision.deviceName}
          deviceOs={pickerDecision.os}
          initialPath={cwdOsMismatch ? "" : cwd.trim()}
          quickPaths={remoteQuickPaths}
          isZh={isZh}
          onClose={() => setRemotePickerOpen(false)}
          onSelect={(picked) => applyPickedDirectory(picked)}
        />
      )}
    </div>
  );
});
