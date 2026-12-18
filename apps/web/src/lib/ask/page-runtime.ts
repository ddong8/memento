import { api, type AskConversationDetail, type AskConversationSummary, type ProjectSummary } from "@/lib/api-client";
import {
  conversationTurnsCache,
  forgetConversation,
  isUuidOrHash,
  type CachedAskState,
} from "@/lib/ask/cache";
import { pathWithin, projectPathOn } from "@/lib/ask/devices";
import type { LiveActivityAction } from "@/lib/ask/live-activity";
import type { ChatAttachment, ExecutionMode, Turn } from "@/lib/ask/turns";

export interface PreparedSendTurnState {
  staticList: Turn[];
  initialTurns: Turn[];
  activeTurn: Turn;
  startedAtMs: number;
}

/**
 * Builds the optimistic user + assistant turn pair and updates the in-memory turns cache
 * right before dispatching a new ask stream.
 */
export function prepareOptimisticSendTurns(params: {
  turns: Turn[];
  question: string;
  sendImages: string[];
  sendAttachments: ChatAttachment[];
  activeConversationId: string | null;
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
}): PreparedSendTurnState {
  const startedAtMs = Date.now();
  const nowIso = new Date(startedAtMs).toISOString();
  const userTurn: Turn = {
    role: "user",
    content: params.question,
    images: params.sendImages.length > 0 ? params.sendImages : undefined,
    attachments: params.sendAttachments.length > 0 ? params.sendAttachments : undefined,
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
  const staticList: Turn[] = [...params.turns.filter((x) => !x.error), userTurn];
  const initialTurns: Turn[] = [...staticList, activeTurn];

  if (params.activeConversationId) {
    conversationTurnsCache.set(params.activeConversationId, {
      turns: initialTurns,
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

  return { staticList, initialTurns, activeTurn, startedAtMs };
}

/**
 * Resolves the active run info for a freshly loaded conversation detail,
 * falling back to `/api/ask/conversations/:id/run` when omitted by older servers.
 */
export async function resolveConversationRunInfo(
  id: string,
  data: AskConversationDetail,
  forceRunCheck: boolean,
): Promise<{ runStatusOk: boolean; runInfo: AskConversationDetail["active_run"] | null }> {
  if (data.active_run !== undefined) {
    return { runStatusOk: true, runInfo: data.active_run ?? null };
  }
  const fallback = await api
    .getAskRunStatus(id, undefined, forceRunCheck ? { force: true } : undefined)
    .catch(() => ({ ok: false as const, run: null }));
  return { runStatusOk: fallback.ok, runInfo: fallback.run };
}

/**
 * Recovers cleanly when loading a conversation returns 404 by purging stale local caches
 * and navigating to the next surviving conversation (or starting a new chat).
 */
export async function recoverMissingConversation(params: {
  id: string;
  deletedConversationIds: Set<string>;
  getLastRestoredId: () => string | null;
  removeConversation: (id: string) => void;
  onLoadNext: (nextId: string) => void;
  onStartNewChat: () => void;
}): Promise<void> {
  if (params.getLastRestoredId() !== params.id) return;
  forgetConversation(params.id);
  params.deletedConversationIds.add(params.id);
  params.removeConversation(params.id);
  const list = await api.listAskConversations("all", 20).catch(() => [] as AskConversationSummary[]);
  if (params.getLastRestoredId() !== params.id) return;
  const next = (list || []).find((c) => c.id !== params.id && !params.deletedConversationIds.has(c.id));
  if (next) params.onLoadNext(next.id);
  else params.onStartNewChat();
}

export function markCacheStreamingStart(
  cache: CachedAskState | null,
  convId: string | null,
  question: string,
  startedAtMs: number,
): void {
  if (!cache) return;
  cache.streaming = true;
  cache.activeRun = { convId: convId || "", question, startedAt: startedAtMs };
}

export async function appendMissingRestoredProject(params: {
  list: ProjectSummary[];
  curProjId: string;
  isRestoring: boolean;
  isStillCurrent: () => boolean;
  onTitleFound: (title: string) => void;
}): Promise<ProjectSummary[] | null> {
  if (!params.isRestoring || !params.curProjId || params.list.some((p) => p.id === params.curProjId)) {
    return params.list;
  }
  try {
    const single = await api.getProject(params.curProjId);
    if (!params.isStillCurrent()) return null;
    if (single && single.id) {
      if (single.title && !isUuidOrHash(single.title)) {
        params.onTitleFound(single.title);
      }
      return [...params.list, single];
    }
  } catch {}
  return params.list;
}

export function applyResolvedProjectSelection(params: {
  list: ProjectSummary[];
  curProjId: string;
  preferredTitle?: string;
  prevProjects: ProjectSummary[];
  allowAutoDefault: boolean;
  listDev: string;
  devToUse: string;
  currentCwd: string;
  onSelectProject: (projectId: string, list: ProjectSummary[], dev: string) => void;
  onUpdateCwd: (folder: string) => void;
  onClearProject: () => void;
}): void {
  const pref = params.preferredTitle || params.prevProjects.find((p) => p.id === params.curProjId)?.title;
  let target = pref
    ? params.list.find(
        (p) =>
          p.title?.toLowerCase() === pref.toLowerCase() ||
          p.slug?.toLowerCase().endsWith(`/${pref.toLowerCase()}`),
      )
    : undefined;
  if (!target && params.curProjId) {
    target = params.list.find((p) => p.id === params.curProjId);
  }
  if (!target && params.allowAutoDefault) {
    target = params.list[0];
  }
  if (target && target.id !== params.curProjId) {
    params.onSelectProject(target.id, params.list, params.devToUse);
  } else if (target) {
    const folder = projectPathOn(target, params.listDev);
    if (folder && !pathWithin(params.currentCwd, folder)) {
      params.onUpdateCwd(folder);
    }
  } else if (params.curProjId) {
    params.onClearProject();
  }
}

export function serializeNativeLiveActivity(params: {
  action: LiveActivityAction;
  conversationId: string;
  title: string;
  engine: string;
  deviceId: string;
  status: string;
  sanitizedStep: string;
  stepCount?: number;
  toolName?: string | null;
  startedAtEpoch?: number;
}): string {
  const cleanTitle = params.title.replace(/\s+/g, " ").trim().slice(0, 45) || "后台任务";
  return JSON.stringify({
    type: "live_activity",
    action: params.action,
    conversationId: params.conversationId,
    title: cleanTitle,
    engine: params.engine,
    deviceName: params.deviceId && params.deviceId !== "ask_only" ? "远程设备" : "云端",
    status: params.status,
    currentStep: params.sanitizedStep,
    stepCount: params.stepCount || 1,
    toolName: params.toolName || null,
    startedAtEpoch: params.startedAtEpoch || Math.floor(Date.now() / 1000),
  });
}
