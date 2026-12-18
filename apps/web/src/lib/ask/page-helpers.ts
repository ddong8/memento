import type { DeviceSummary, ProjectSummary } from "@/lib/api-client";
import type { RunningTurnSnapshot } from "@/lib/ask/run-snapshot";
import {
  type ChatAttachment,
  type ExecutionMode,
  type Turn,
  normalizeEpochMs,
  normalizeIsoTimestamp,
} from "@/lib/ask/turns";

/** Resolve a raw device id, database id, or hostname (with optional OS suffix/.local) to its canonical device_id. */
export function normalizeDeviceIdFromList(
  devStr: string | null | undefined,
  devices: DeviceSummary[],
): string {
  if (!devStr || devStr === "auto" || devStr === "ask_only" || devStr === "all") return devStr || "auto";
  const clean = devStr
    .trim()
    .replace(/\s*\([^)]*\)\s*$/, "")
    .replace(/\.local$/i, "")
    .toLowerCase();
  const found = devices.find(
    (d) =>
      d.device_id === devStr ||
      d.id === devStr ||
      d.name === devStr ||
      d.name?.toLowerCase() === clean ||
      d.name
        ?.replace(/\s*\([^)]*\)\s*$/, "")
        .replace(/\.local$/i, "")
        .toLowerCase() === clean,
  );
  return found ? found.device_id : devStr;
}

/** Match a working directory path against the project list when project_id is absent. */
export function matchProjectByCwd(projects: ProjectSummary[], targetCwd: string): ProjectSummary | undefined {
  const cleanCwd = targetCwd.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  if (!cleanCwd) return undefined;
  const folderName = cleanCwd.split("/").filter(Boolean).pop();
  return projects.find((p) => {
    if (!p.source_path) return false;
    const sp = p.source_path.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    if (sp === cleanCwd) return true;
    if (sp.endsWith(cleanCwd) || cleanCwd.endsWith(sp)) return true;
    if (sp.includes(cleanCwd) || cleanCwd.includes(sp)) return true;
    if (folderName && (p.title?.toLowerCase() === folderName || p.slug?.toLowerCase() === folderName)) return true;
    return false;
  });
}

/** Synthesize a fallback prompt when the user sends only images or file attachments. */
export function resolveQuestionForAttachments(
  rawQuestion: string,
  sendImages: string[],
  sendAttachments: ChatAttachment[],
  locale: string,
): string {
  if (rawQuestion) return rawQuestion;
  if (sendAttachments.length > 0) {
    if (locale === "zh-CN") {
      return sendAttachments.length === 1
        ? `请分析附件：${sendAttachments[0]!.name}`
        : `请分析这 ${sendAttachments.length} 个附件`;
    }
    return sendAttachments.length === 1
      ? `Please analyze attachment: ${sendAttachments[0]!.name}`
      : `Please analyze these ${sendAttachments.length} attachments`;
  }
  if (sendImages.length > 0) {
    return locale === "zh-CN" ? "请分析这张图片" : "Please analyze this image";
  }
  return "";
}

/** Build the compact history payload sent with POST /api/ask. */
export function buildAskHistoryPayload(turns: Turn[]) {
  return turns
    .filter((x) => !x.error)
    .map((x) => ({
      role: x.role,
      content: x.content,
      images: x.images,
      attachments: x.attachments,
      created_at: x.created_at,
      started_at: x.started_at,
      duration_ms: x.duration_ms,
      tool_calls: x.toolCalls?.map((tc) => ({
        name: tc.name,
        args: tc.args,
        device_name: tc.device_name || tc.result?.device_name,
        status: tc.result?.status,
        exit_code: tc.result?.exit_code,
        stdout: tc.result?.stdout ? tc.result.stdout.slice(-2000) : undefined,
        stderr: tc.result?.stderr ? tc.result.stderr.slice(-2000) : undefined,
        error: tc.result?.error,
      })),
    }));
}

/** Construct the initial turn array when attaching to an active run (with optional zero-replay snapshot). */
export function buildAttachTurns(params: {
  baseTurns: Turn[];
  question: string;
  cachedSnap: RunningTurnSnapshot | null;
  runImages?: string[];
  runAttachments?: ChatAttachment[];
  resolvedStartedAtMs: number;
}): Turn[] {
  const { baseTurns, question, cachedSnap, runImages, runAttachments, resolvedStartedAtMs } = params;
  let turnsToUse = [...baseTurns];
  const len = turnsToUse.length;
  const last = len > 0 ? turnsToUse[len - 1] : null;
  const secondLast = len > 1 ? turnsToUse[len - 2] : null;
  const runStartedIso = new Date(normalizeEpochMs(resolvedStartedAtMs)).toISOString();
  const effectiveImgs = runImages && runImages.length > 0 ? runImages : undefined;
  const effectiveAtts = runAttachments && runAttachments.length > 0 ? runAttachments : undefined;

  if (cachedSnap) {
    const snapUser: Turn = {
      ...cachedSnap.userTurn,
      images: cachedSnap.userTurn.images || effectiveImgs,
      attachments: cachedSnap.userTurn.attachments || effectiveAtts,
      created_at: normalizeIsoTimestamp(cachedSnap.userTurn.created_at) || runStartedIso,
    };
    const snapAsst: Turn = {
      ...cachedSnap.assistantTurn,
      started_at: normalizeIsoTimestamp(cachedSnap.assistantTurn.started_at) || snapUser.created_at || runStartedIso,
    };
    if (last?.role === "assistant" && secondLast?.role === "user" && secondLast.content === question) {
      turnsToUse = [...turnsToUse.slice(0, -2), snapUser, snapAsst];
    } else if (last?.role === "user" && last.content === question) {
      turnsToUse = [...turnsToUse.slice(0, -1), snapUser, snapAsst];
    } else {
      turnsToUse.push(snapUser, snapAsst);
    }
  } else if (last?.role === "assistant" && secondLast?.role === "user" && secondLast.content === question) {
    const normUserCreated = normalizeIsoTimestamp(secondLast.created_at) || runStartedIso;
    const normAsstStarted = normalizeIsoTimestamp(last.started_at) || normUserCreated;
    turnsToUse = [
      ...turnsToUse.slice(0, -2),
      {
        ...secondLast,
        images: secondLast.images || effectiveImgs,
        attachments: secondLast.attachments || effectiveAtts,
        created_at: normUserCreated,
      },
      { role: "assistant", content: "", toolCalls: [], started_at: normAsstStarted },
    ];
  } else if (last?.role === "user" && last.content === question) {
    const normUserCreated = normalizeIsoTimestamp(last.created_at) || runStartedIso;
    turnsToUse[turnsToUse.length - 1] = {
      ...last,
      images: last.images || effectiveImgs,
      attachments: last.attachments || effectiveAtts,
      created_at: normUserCreated,
    };
    turnsToUse.push({ role: "assistant", content: "", toolCalls: [], started_at: normUserCreated });
  } else {
    turnsToUse.push(
      { role: "user", content: question, images: effectiveImgs, attachments: effectiveAtts, created_at: runStartedIso },
      { role: "assistant", content: "", toolCalls: [], started_at: runStartedIso },
    );
  }
  return turnsToUse;
}

/** Finalize an assistant turn when the run's `done` event arrives. */
export function applyDoneToTurn(
  turn: Turn,
  doneMeta: { assistant_created_at?: string; duration_ms?: number; cached?: boolean },
): Turn {
  const doneIso = doneMeta.assistant_created_at || new Date().toISOString();
  const startIso = normalizeIsoTimestamp(turn.started_at);
  const computedDur =
    typeof doneMeta.duration_ms === "number"
      ? doneMeta.duration_ms
      : startIso
        ? Math.max(0, new Date(doneIso).getTime() - new Date(startIso).getTime())
        : undefined;
  const calls = (turn.toolCalls || []).map((c) => {
    if (!c.result || c.result.status === "running" || c.result.status === "queued") {
      return {
        ...c,
        result: {
          ...(c.result || {}),
          status: c.result?.status === "queued" ? "succeeded" : c.result?.status || "succeeded",
        },
      };
    }
    return c;
  });
  return {
    ...turn,
    toolCalls: calls,
    started_at: startIso || turn.started_at,
    created_at: doneIso,
    ...(computedDur !== undefined ? { duration_ms: computedDur } : {}),
    ...(doneMeta.cached ? { cached: true } : {}),
  };
}

/** Compute localized desktop + compact composer placeholder texts for the current execution mode/device. */
export function computeAskPlaceholders(params: {
  executionMode: ExecutionMode;
  selectedDevice: string;
  currentDev?: DeviceSummary;
  isZh: boolean;
  labels: {
    placeholderAgent: string;
    placeholderClaude?: string;
    placeholderCodex?: string;
    placeholderAntigravity?: string;
    placeholderShell?: string;
    placeholderAskOnly: string;
  };
}): { placeholderText: string; compactPlaceholderText: string } {
  const { executionMode, selectedDevice, currentDev, isZh, labels } = params;
  let placeholderText = labels.placeholderAgent;
  let compactPlaceholderText = isZh ? "向 AI 执事提问..." : "Ask Memento...";

  if (executionMode === "claude") {
    placeholderText = isZh ? "向 Claude Code 派发任务或提问..." : labels.placeholderClaude || "Dispatch task to Claude Code...";
    compactPlaceholderText = isZh ? "向 Claude Code 提问..." : "Ask Claude Code...";
  } else if (executionMode === "codex") {
    placeholderText = isZh ? "向 Codex 派发任务或提问..." : labels.placeholderCodex || "Dispatch task to OpenAI Codex...";
    compactPlaceholderText = isZh ? "向 Codex 提问..." : "Ask Codex...";
  } else if (executionMode === "antigravity") {
    placeholderText = isZh ? "向 Antigravity 派发任务或提问..." : labels.placeholderAntigravity || "Dispatch task to Antigravity...";
    compactPlaceholderText = isZh ? "向 Antigravity 提问..." : "Ask Antigravity...";
  } else if (executionMode === "workbuddy") {
    placeholderText = isZh ? "向 WorkBuddy 派发任务或提问..." : "Dispatch task to WorkBuddy...";
    compactPlaceholderText = isZh ? "向 WorkBuddy 提问..." : "Ask WorkBuddy...";
  } else if (executionMode === "shell") {
    placeholderText = isZh ? "输入要在目标机执行的 Shell 命令..." : labels.placeholderShell || "Execute Shell command on target device...";
    compactPlaceholderText = isZh ? "输入 Shell 命令..." : "Run shell command...";
  } else if (selectedDevice === "ask_only") {
    placeholderText = labels.placeholderAskOnly;
    compactPlaceholderText = isZh ? "向 AI 执事提问..." : "Ask Memento...";
  } else if (currentDev) {
    placeholderText = isZh ? `在 ${currentDev.name} 上执行任务或提问...` : `Run task or question on ${currentDev.name}...`;
    compactPlaceholderText = isZh ? "向 AI 执事提问..." : "Ask Memento...";
  }

  return { placeholderText, compactPlaceholderText };
}
