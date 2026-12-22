import { acpModesFor, isCliAgentMode } from "@/lib/ask/agent-modes";
import {
  conversationTurnsCache,
  forgetConversation,
  getLocalConvSnapshot,
  type CachedAskState,
  type LocalConvSnapshot,
} from "@/lib/ask/cache";
import { AGENT_TOOL_ID } from "@/lib/ask/cascade";
import { isConcreteDevice } from "@/lib/ask/devices";
import {
  PERMISSION_MODE_OPTIONS,
  permissionModeLabel,
  rememberPermissionMode,
  type PermissionMode,
} from "@/lib/ask/permission-mode";
import type { AskShortcutAction } from "@/lib/ask/shortcuts";
import type { ChatAttachment, ExecutionMode, Turn } from "@/lib/ask/turns";
import {
  api,
  seedApiEtagCache,
  type AskConversationSummary,
  type DeviceSummary,
  type ProjectSummary,
} from "@/lib/api-client";
import type { AskModeOption } from "@/components/ask/AskFooterParts";
import { showInAppToast } from "@/lib/native-notify";
import { logWebDiagIfUnexpected } from "@/lib/diag-log";

// The page goes on while another menu is open (src/components/layout/RouteKeepAlive.tsx): the keys and
// pastes there aren't for it.
export function askShown(): boolean {
  return typeof window !== "undefined" && window.location.pathname.startsWith("/ask");
}

// Next follows history.replaceState into its router: setting the address from the page while hidden took
// the user back to it. Kept for when it's shown again instead.
export function replaceAskUrl(hiddenUrl: { current: string | null }, url: string): void {
  if (!askShown()) {
    hiddenUrl.current = url;
    return;
  }
  hiddenUrl.current = null;
  window.history.replaceState(null, "", url);
}

/**
 * Restore cached conversation snapshot from localStorage on cold load when URL ?id= matches,
 * seeding the HTTP ETag cache so the first network roundtrip can return 304.
 */
export function restoreInitialAskSnapshot(
  idParam: string | null,
  existingCache: CachedAskState | null,
): LocalConvSnapshot | null {
  if (existingCache || typeof window === "undefined") return null;
  const snap = getLocalConvSnapshot();
  if (!snap || !idParam || idParam !== snap.id) return null;
  if (snap.etag && snap.convDetail) {
    seedApiEtagCache(`/api/ask/conversations/${snap.id}?limit=40`, snap.etag, snap.convDetail);
    seedApiEtagCache(`/api/ask/conversations/${snap.id}`, snap.etag, snap.convDetail);
  }
  return snap;
}

export function buildOptimisticSendTurns(params: {
  existingTurns: Turn[];
  question: string;
  images: string[];
  attachments: ChatAttachment[];
  selectedModel: string;
  executionMode: ExecutionMode;
  nowIso?: string;
}): { staticList: Turn[]; initialTurns: Turn[]; activeTurn: Turn } {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const userTurn: Turn = {
    role: "user",
    content: params.question,
    images: params.images.length > 0 ? params.images : undefined,
    attachments: params.attachments.length > 0 ? params.attachments : undefined,
    created_at: nowIso,
  };
  const activeTurn: Turn = {
    role: "assistant",
    content: "",
    toolCalls: [],
    started_at: nowIso,
    model: params.selectedModel || undefined,
    execution_mode: params.executionMode,
  };
  const staticList: Turn[] = [...params.existingTurns.filter((x) => !x.error), userTurn];
  return { staticList, initialTurns: [...staticList, activeTurn], activeTurn };
}

export function cacheOptimisticTurns(params: {
  activeConversationId: string | null;
  initialTurns: Turn[];
  executionMode: ExecutionMode;
  selectedModel: string;
  selectedEffort: string;
  cwd: string;
  selectedDevice: string;
  selectedProjectId: string;
  selectedProjectTitle: string;
  effectiveSessionId: string;
  worktreeMode: boolean;
  codeDevice: string;
}): void {
  if (!params.activeConversationId) return;
  conversationTurnsCache.set(params.activeConversationId, {
    turns: params.initialTurns,
    config: {
      executionMode: params.executionMode,
      model: params.selectedModel,
      effort: params.selectedEffort,
      cwd: params.cwd,
      selectedDevice: params.selectedDevice,
      selectedProjectId: params.selectedProjectId,
      selectedProjectTitle: params.selectedProjectTitle,
      selectedSessionId: params.effectiveSessionId,
      worktreeMode: params.worktreeMode,
      codeDevice: params.codeDevice,
    },
  });
}

export function buildAllAskModeOptions(
  labels: {
    modeAi?: string;
    modeClaude?: string;
    modeCodex?: string;
    modeAntigravity?: string;
    modeShell?: string;
  },
  selectedDeviceAcpAgents: DeviceSummary["acp_agents"],
  executionMode: ExecutionMode,
): AskModeOption[] {
  return [
    { id: "ai", label: labels.modeAi || "AI 编排", icon: "brain", color: "var(--aurora-accent)" },
    { id: "claude", label: labels.modeClaude || "Claude Code", brandId: "claude_code", color: "#D97757" },
    { id: "codex", label: labels.modeCodex || "Codex", brandId: "codex", color: "#10A37F" },
    { id: "antigravity", label: labels.modeAntigravity || "Antigravity", brandId: "antigravity", color: "#3186FF" },
    { id: "workbuddy", label: "WorkBuddy", brandId: "workbuddy", color: "#0EC7A8" },
    ...acpModesFor(selectedDeviceAcpAgents, executionMode).map((m) => ({
      id: m.id,
      label: m.label,
      icon: "sparkles" as const,
      brandId: undefined,
      color: m.color,
    })),
    { id: "shell", label: labels.modeShell || "Shell 终端", icon: "terminal", color: "var(--aurora-info)" },
  ];
}

export function matchProjectTarget(
  list: ProjectSummary[],
  curProjId: string,
  preferredTitle: string | undefined,
  previousProjects: ProjectSummary[],
): ProjectSummary | undefined {
  const pref = preferredTitle || previousProjects.find((p) => p.id === curProjId)?.title;
  let target = pref
    ? list.find(
        (p) =>
          p.title?.toLowerCase() === pref.toLowerCase() ||
          p.slug?.toLowerCase().endsWith(`/${pref.toLowerCase()}`),
      )
    : undefined;
  if (!target && curProjId) {
    target = list.find((p) => p.id === curProjId);
  }
  return target;
}

export function resolveLiveActivityMeta(params: {
  cid: string;
  conversations: AskConversationSummary[];
  lastSentQuestion: string;
  executionMode: ExecutionMode;
  selectedDevice: string;
  patchEngine?: string | null;
  patchExecutionMode?: string | null;
  resolveEngine: (mode: string, model?: string) => string;
}): { title: string; engine: string; deviceName: string } {
  const targetConv = params.conversations.find((c) => c.id === params.cid);
  const convMode = targetConv?.config?.executionMode || targetConv?.config?.execution_mode;
  const convModel = targetConv?.config?.model;
  const engine = params.patchEngine
    ? params.resolveEngine(params.patchEngine, convModel)
    : params.patchExecutionMode
      ? params.resolveEngine(params.patchExecutionMode, convModel)
      : convMode
        ? params.resolveEngine(convMode, convModel)
        : params.resolveEngine(params.executionMode, convModel);
  const title = (params.lastSentQuestion || targetConv?.title || "后台任务")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 45);
  const deviceName = params.selectedDevice && params.selectedDevice !== "ask_only" ? "远程设备" : "云端";
  return { title: title || "后台任务", engine, deviceName };
}

export function runAskShortcutAction(
  action: AskShortcutAction,
  handlers: {
    startNewChat: () => void;
    handleExportMarkdown: () => void;
    toggleHistory: () => void;
    closeHistory: () => void;
    openTerminal: () => void;
    openGit: () => void;
    setPermissionMode: (updater: (prev: PermissionMode) => PermissionMode) => void;
    persistPermissionMode: (next: PermissionMode) => void;
    stopRun: () => void;
    toggleShortcuts: () => void;
    focusComposer: () => void;
    isZh: boolean;
  },
): void {
  switch (action) {
    case "new-chat":
      handlers.startNewChat();
      break;
    case "export-markdown":
      handlers.handleExportMarkdown();
      break;
    case "toggle-history":
      handlers.toggleHistory();
      break;
    case "close-history":
      handlers.closeHistory();
      break;
    case "open-terminal":
      handlers.openTerminal();
      break;
    case "open-git":
      handlers.openGit();
      break;
    case "cycle-permission-mode":
      handlers.setPermissionMode((prev) => {
        const ids = PERMISSION_MODE_OPTIONS.map((o) => o.id);
        const next = ids[(ids.indexOf(prev) + 1) % ids.length]!;
        rememberPermissionMode(next);
        handlers.persistPermissionMode(next);
        showInAppToast(handlers.isZh ? "权限模式" : "Permission mode", permissionModeLabel(next, handlers.isZh));
        return next;
      });
      break;
    case "stop-run":
      handlers.stopRun();
      break;
    case "toggle-shortcuts":
      handlers.toggleShortcuts();
      break;
    case "focus-search": {
      const searchInput =
        document.querySelector<HTMLInputElement>('input[placeholder*="搜索"]') ||
        document.querySelector<HTMLInputElement>('input[placeholder*="Search"]');
      searchInput?.focus();
      break;
    }
    case "focus-input":
      handlers.focusComposer();
      break;
  }
}

export async function recoverFromDeletedConversation404(params: {
  id: string;
  deletedIds: Set<string>;
  removeConversation: (id: string) => void;
  isStillCurrent: () => boolean;
  loadNext: (id: string) => void;
  startNewChat: () => void;
}): Promise<void> {
  forgetConversation(params.id);
  params.deletedIds.add(params.id);
  params.removeConversation(params.id);
  const list = await api.listAskConversations("all", 20).catch(() => [] as AskConversationSummary[]);
  if (!params.isStillCurrent()) return;
  const next = (list || []).find((c) => c.id !== params.id && !params.deletedIds.has(c.id));
  if (next) params.loadNext(next.id);
  else params.startNewChat();
}

export function buildAskStreamPayload(params: {
  question: string;
  images: string[];
  attachments: ChatAttachment[];
  activeConversationId: string | null;
  history: ReturnType<typeof import("@/lib/ask/page-helpers").buildAskHistoryPayload>;
  selectedDevice: string;
  cwd: string;
  executionMode: ExecutionMode;
  selectedModel: string;
  selectedEffort: string;
  permissionMode: PermissionMode;
  effectiveSessionId: string;
  forceCompact?: boolean;
  selectedProjectId: string;
  worktreeMode: boolean;
  codeDevice: string;
}) {
  return {
    question: params.question,
    images: params.images.length > 0 ? params.images : undefined,
    attachments: params.attachments.length > 0 ? params.attachments : undefined,
    request_id: crypto.randomUUID(),
    conversation_id: params.activeConversationId || undefined,
    history: params.history,
    device_id: params.selectedDevice,
    cwd: params.cwd.trim(),
    agent_mode: params.selectedDevice !== "ask_only",
    execution_mode: params.executionMode,
    model: params.selectedModel,
    effort: params.selectedEffort,
    permission_mode: params.permissionMode,
    session_id: params.effectiveSessionId,
    compact_mode: params.forceCompact || undefined,
    project_id: params.selectedProjectId,
    worktree: params.worktreeMode && isCliAgentMode(params.executionMode) ? true : undefined,
    source_device_id:
      isCliAgentMode(params.executionMode) && isConcreteDevice(params.selectedDevice) ? params.codeDevice : undefined,
  };
}

export function getAgentToolIdForMode(mode: ExecutionMode): string | undefined {
  return AGENT_TOOL_ID[mode];
}

export function refreshProjectsAfterDiscovery(params: {
  isRestoring: boolean;
  configLocked: boolean;
  streaming: boolean;
  modeNow: ExecutionMode;
  selectedProjectId: string;
  cwd: string;
  selectedDevice: string;
  folderDev: (dev: string) => string;
  setProjects: (list: ProjectSummary[]) => void;
  saveCachedProjects: (toolId: string, dev: string, list: ProjectSummary[]) => void;
  reloadProjectsForMode: (mode: ExecutionMode, dev?: string) => Promise<void> | undefined;
}): void {
  if (params.isRestoring) return;
  if (params.modeNow === "ai") {
    void api
      .listProjects()
      .then((list) => {
        if (Array.isArray(list) && list.length > 0) params.setProjects(list);
      })
      .catch((err) => { logWebDiagIfUnexpected("page-actions:refreshProjectsAfterDiscovery", err); });
  } else if (isCliAgentMode(params.modeNow)) {
    if (params.configLocked || params.streaming || (!params.selectedProjectId && params.cwd.trim())) {
      const toolId = AGENT_TOOL_ID[params.modeNow];
      const listDev = params.folderDev(params.selectedDevice);
      void api
        .listProjects(toolId, listDev)
        .then((list) => {
          if (Array.isArray(list)) {
            params.setProjects(list);
            if (toolId) params.saveCachedProjects(toolId, listDev, list);
          }
        })
        .catch((err) => { logWebDiagIfUnexpected("page-actions:refreshProjectsAfterDiscovery:L362", err); });
    } else {
      void params.reloadProjectsForMode(params.modeNow, params.selectedDevice);
    }
  }
}

export async function fetchRestoredProjectFallback(
  list: ProjectSummary[],
  curProjId: string,
  isStillLatest: () => boolean,
  onTitleResolved: (title: string) => void,
  isUuid: (s: string) => boolean,
): Promise<ProjectSummary[] | null> {
  if (!curProjId || list.some((p) => p.id === curProjId)) return list;
  try {
    const single = await api.getProject(curProjId);
    if (!isStillLatest()) return null;
    if (single && single.id) {
      if (single.title && !isUuid(single.title)) onTitleResolved(single.title);
      return [...list, single];
    }
  } catch (err) { logWebDiagIfUnexpected("page-actions:fetchRestoredProjectFallback", err); }
  return list;
}

export function applyStopRunSideEffects(params: {
  convId: string | null;
  cache: CachedAskState | null;
  clearSnapshot: (id: string | null) => void;
  postLiveActivityEnd: (convId: string) => void;
}): void {
  const { convId, cache } = params;
  params.clearSnapshot(convId);
  if (cache) {
    cache.streaming = false;
    cache.activeRun = null;
  }
  if (convId) {
    params.postLiveActivityEnd(convId);
    api.cancelAskRun(convId).catch((err) => { logWebDiagIfUnexpected("page-actions:applyStopRunSideEffects", err); });
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("memento_ask_done", { detail: { conversation_id: convId } }));
    }
  }
}

export function postNativeWebViewLiveActivity(payload: {
  action: string;
  conversationId: string;
  title: string;
  engine: string;
  deviceName: string;
  status: string;
  currentStep: string;
  stepCount?: number;
  toolName?: string | null;
  startedAtEpoch?: number;
}): void {
  try {
    const w = typeof window !== "undefined" ? window : null;
    if (!w?.ReactNativeWebView?.postMessage) return;
    w.ReactNativeWebView.postMessage(
      JSON.stringify({
        type: "live_activity",
        action: payload.action,
        conversationId: payload.conversationId,
        title: payload.title,
        engine: payload.engine,
        deviceName: payload.deviceName,
        status: payload.status,
        currentStep: payload.currentStep,
        stepCount: payload.stepCount || 1,
        toolName: payload.toolName || null,
        startedAtEpoch: payload.startedAtEpoch || Math.floor(Date.now() / 1000),
      }),
    );
  } catch (err) { logWebDiagIfUnexpected("page-actions:postNativeWebViewLiveActivity", err); }
}

export function applyResolvedProjectSelection(params: {
  target: ProjectSummary | undefined;
  list: ProjectSummary[];
  curProjId: string;
  devToUse: string;
  listDev: string;
  currentCwd: string;
  onSelectProject: (id: string, list: ProjectSummary[], dev: string) => void;
  setCwd: (cwd: string) => void;
  setShowCwd: (show: boolean) => void;
  clearProject: () => void;
  persistCleared: () => void;
  resolvePath: (p: ProjectSummary, dev: string) => string;
  isWithin: (cwd: string, folder: string) => boolean;
}): void {
  const { target, list, curProjId, devToUse, listDev, currentCwd } = params;
  if (target && target.id !== curProjId) {
    params.onSelectProject(target.id, list, devToUse);
  } else if (target) {
    const folder = params.resolvePath(target, listDev);
    if (folder && !params.isWithin(currentCwd, folder)) {
      params.setCwd(folder);
      params.setShowCwd(true);
    }
  } else if (curProjId) {
    params.clearProject();
    params.setCwd("");
    params.setShowCwd(false);
    params.persistCleared();
  }
}


