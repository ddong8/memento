// Direct agent SSE streaming (with 20ms chunk coalescing, session reconciliation & handover resume)
// and runResponse helper (server/server/services/ask_stream.py).
import { randomUUID } from "node:crypto";

import type { AskStreamEvent } from "@memento/core";
import { eq } from "drizzle-orm";

import type { UserRow } from "../auth/current-user";
import type { Deps } from "../context";
import { withoutNul } from "../db/client";
import { deviceTasks, machines } from "../db/pulled/schema";
import { HttpError, normalizeUuid } from "../http";
import { pgMs } from "../pytime";
import { cleanSessionId, reportedSessionId } from "./agent-ids";
import { markUsageLimit, USAGE_LIMIT } from "./agent-limits";
import { askRuns, RunConflict, type RunStreamFactory } from "./ask-runs";
import {
  appendConversationTurns,
  extractRealAssistantContent,
  extractThinkingFromEvents,
  reconcileSession,
  recordStoppedOrphans,
  sanitizeToolCallEntry,
  storeImages,
} from "./ask-store";
import { prepareAgentImages } from "./chat-images";
import { prepareAgentAttachments, type ChatAttachment } from "./chat-attachments";
import { stripHallucinatedSystemMessages } from "./reply-sanitize";
import { isDetached } from "./detach";
import { deliverTask } from "./device-dispatch";
import { resolveMerged, type MachineRow } from "./device-merge";
import { deviceHasFeature } from "./device-reports";
import { detectCrossOsCwdError } from "./device-dirs";
import {
  buildGuardAutoVerifyPrompt,
  evaluateDirectAgentCompletionGuard,
  guardEnabled,
  recordServerGuardEvent,
  resolveGuardTool,
  shouldTriggerDirectGuardAutoVerify,
} from "./guard-service";
import {
  dedupeMindResonanceBlocks,
  DELTA_RESONANCE_BUDGET_CHARS,
  renderMindResonanceMarkdown,
  resolveResonanceBudget,
  resonanceSignature,
  senseResonance,
} from "./mind-resonance-service";
import { createTaskDeadline, deviceEnvBlock, ORPHAN_STOPPED, resolveDeviceForUser, stopOrphanedAgentTasks } from "./orchestrator";
import { getPublishedProfileContent, replyRulesBlock } from "./profile-read";
import { buildCompactedContinuation, sessionMachineId } from "./session-compactor";
import { displayDeviceName } from "./task-alerts";
import { findMachineByIdOrHash } from "./user-filter";
import { userMachineIds } from "./visibility";
import { wsManager } from "./ws-manager";
import { logServerDiag, logServerDiagIfUnexpected } from "../diag-log";

export const SSE_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
};

/** Formats a contract-checked `@memento/core` `AskStreamEvent` as a single SSE data frame. */
export function formatAskSseFrame(event: AskStreamEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

export type { AskStreamEvent };

const SESSION_GONE = ["No conversation found", "session not found", "not found", "expired", "does not exist"];
const CHUNK_COALESCE_MS = 20;
const MAX_TASK_EVENTS = 800;
const MAX_COALESCE_CHARS = 32_768;

const TRANSIENT_LINE_RE =
  /^(?:(?:⚡|⏳|✅|⏹\uFE0F?|❌|🈳)\s*\[(?:后台任务|模型思考|等待用户|工具|任务在后台)[^\]]*\]|\[STATUS_STILL_RUNNING:[^\]]*\])/;

const STDERR_NOISE_RE = new RegExp(
  [
    "^\\s*npm\\s+(?:warn|WARN|notice|NOTICE)\\b.*",
    "^\\s*\\(node:\\d+\\)\\s+(?:\\[\\w+\\]\\s+)?(?:ExperimentalWarning|DeprecationWarning|Warning)\\b.*",
    "^\\s*\\(Use `node --trace-warnings \\.\\.\\.` to show where the warning was created\\)",
    "^\\s*Debugger attached\\..*",
    "^\\s*Waiting for the debugger to disconnect\\..*",
    "^\\s*Browserslist: caniuse-lite is outdated\\..*",
    "^\\s*(?:To|From)\\s+https?://.*",
    "^\\s*\\*\\s+\\[(?:new branch|new tag|branch)\\]\\s+.*",
    "^\\s*Switched to (?:a new )?branch\\s+.*",
    "^\\s*Already on\\s+.*",
    "^\\s*session id:\\s*[0-9a-fA-F-]+\\s*$",
  ]
    .map((p) => `(?:${p})`)
    .join("|"),
  "i",
);

export function cleanStderrNoise(stderr: string): string {
  if (!stderr) return "";
  return stderr
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim();
      return Boolean(trimmed) && !STDERR_NOISE_RE.test(trimmed);
    })
    .join("\n")
    .trim();
}

function cleanAgentSummary(text: string): string {
  if (!text) return "";
  const sanitized = stripHallucinatedSystemMessages(text);
  const lines = sanitized.replace(/\r\n/g, "\n").split("\n");
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    if (!TRANSIENT_LINE_RE.test(trimmed)) {
      start = i;
      break;
    }
  }
  if (start === -1) return sanitized.replace(/\r\n/g, "\n").trim();
  return lines
    .slice(start)
    .filter((l) => !l.trim().startsWith("[STATUS_STILL_RUNNING:"))
    .join("\n")
    .trim();
}

function continuedNote(compactedFrom?: string | null, nextSession?: string | null): string {
  if (!compactedFrom || !nextSession || nextSession === compactedFrom) return "";
  return `\n\n> 🔀 已新开会话 \`${nextSession.slice(0, 8)}\`，接续自 \`${compactedFrom.slice(0, 8)}\`。`;
}

export function nextSession(result: Record<string, unknown> | null, curSession?: string | null, origSession?: string | null, binary?: string | null): string | null {
  if (!result) return cleanSessionId(curSession, binary) ?? cleanSessionId(origSession, binary);
  const asked = new Set([curSession, origSession].filter((s): s is string => Boolean(s)));
  const reported =
    cleanSessionId(result.session_id, binary) ??
    reportedSessionId(typeof result.stderr === "string" ? result.stderr : null, binary);
  const errors = `${result.error ?? ""}\n${result.stderr ?? ""}`;
  const gone = asked.size > 0 && SESSION_GONE.some((s) => errors.includes(s));
  if (reported && !(gone && asked.has(reported))) return reported;
  if (gone) return "";
  if (result.status === "failed") return null;
  return cleanSessionId(curSession, binary) ?? cleanSessionId(origSession, binary);
}

function mergeLiveEvent(list: Record<string, unknown>[], ev: Record<string, unknown>): void {
  if (ev.kind === "tool" && typeof ev.id === "string" && ev.id) {
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i]?.kind === "tool" && list[i]?.id === ev.id) {
        list[i] = { ...list[i], ...ev };
        return;
      }
    }
  }
  if (ev.kind === "thinking" && ev.id == null && typeof ev.text === "string" && ev.text) {
    const prev = list[list.length - 1];
    if (prev && prev.kind === "thinking" && prev.id == null && prev.subagent_id === ev.subagent_id && typeof prev.text === "string") {
      list[list.length - 1] = { ...prev, text: prev.text + ev.text };
      return;
    }
  }
  list.push(ev);
  if (list.length > MAX_TASK_EVENTS) list.splice(0, list.length - MAX_TASK_EVENTS);
}

function stripImagesAndSystemPrompt(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (k === "system_prompt_append") continue;
    if (k === "images") {
      if (Array.isArray(v)) out[k] = v.map((_, i) => `<image attachment ${i + 1}>`);
      continue;
    }
    if (k === "attachments") {
      if (Array.isArray(v)) {
        out[k] = v.map((item) => {
          if (!item || typeof item !== "object") return item;
          const a = item as Record<string, unknown>;
          return { id: a.id, name: a.name, disk_name: a.disk_name, mime: a.mime, size: a.size, kind: a.kind };
        });
      }
      continue;
    }
    out[k] = v;
  }
  return out;
}

function formatSummaryText(
  resultDict: Record<string, unknown> | null,
  streamError: string | null,
  streamedText: string,
  action: "agent" | "shell",
  binary: string,
  compactedFrom: string | null | undefined,
  finalSid: string | null,
): string {
  let answer = "";
  if (resultDict) {
    const rawStdout =
      typeof resultDict.stdout === "string" && resultDict.stdout.trim()
        ? resultDict.stdout
        : streamedText || (typeof resultDict.stdout === "string" ? resultDict.stdout : "");
    const stdout = extractRealAssistantContent(
      rawStdout,
      Array.isArray(resultDict.events) ? resultDict.events : [],
    );
    const stderrClean = cleanStderrNoise(typeof resultDict.stderr === "string" ? resultDict.stderr : "");
    const status = String(resultDict.status || "");
    const exitCode = typeof resultDict.exit_code === "number" ? resultDict.exit_code : null;
    const errMsg =
      String(resultDict.error || "").trim() ||
      stderrClean ||
      (exitCode !== null && exitCode !== 0 ? `退出码 ${exitCode}` : "") ||
      "任务异常结束";

    const nonEmptyLines = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const isOnlyToolCalls =
      action === "agent" &&
      nonEmptyLines.length > 0 &&
      nonEmptyLines.every((l) => l.startsWith("[Tool:") || l.startsWith("⚡ [") || l.startsWith("[Tool "));

    if (resultDict.error_type === USAGE_LIMIT) {
      const toolName =
        ({
          claude: "Claude Code",
          codex: "Codex",
          antigravity: "Antigravity",
          workbuddy: "WorkBuddy",
          cursor: "Cursor",
          gemini: "Gemini CLI",
          opencode: "OpenCode",
          kiro: "Kiro",
          copilot: "GitHub Copilot",
        } as Record<string, string>)[binary] ?? binary;
      const note = `⛔ ${toolName} 的额度已用完（${errMsg}），这一步没做完。额度恢复后发送“继续”接着做。`;
      const before = stdout ? cleanAgentSummary(stdout.replace(errMsg, "")).trim() : "";
      answer = before ? `${before}\n\n> ${note}` : note;
    } else if (status === "failed") {
      answer = action === "agent" && stdout ? `${cleanAgentSummary(stdout)}\n\n> ❌ *[任务执行遇到错误: ${errMsg}]*` : `❌ ${errMsg}`;
    } else if (status === "timeout" || exitCode === 124) {
      const timeoutNote =
        typeof resultDict.error === "string" && resultDict.error.trim()
          ? resultDict.error.trim()
          : "任务执行耗时较长触发安全保护中断，已记录上述排查过程。请发送“继续”以获取完整结论";
      answer = stdout
        ? `${cleanAgentSummary(stdout)}\n\n> ⚠️ ${timeoutNote}`
        : `⚠️ 任务执行超时（${errMsg.slice(0, 100)}）。您可以发送“继续”继续获取结果。`;
    } else if (status === "still_running") {
      answer = stdout ? `${cleanAgentSummary(stdout)}\n\n> ⏳ *[智能体结束时还有它启动的后台任务没有跑完]*` : "⏳ 智能体结束时还有它启动的后台任务没有跑完。";
    } else if (action === "agent" && stdout) {
      answer = isOnlyToolCalls
        ? `${stdout}\n\n> 💡 *[阶段工具排查已完成，正在生成结论。如未显示完整回复，请发送“继续”]*`
        : cleanAgentSummary(stdout) || `✅ ${binary.charAt(0).toUpperCase() + binary.slice(1)} 任务在设备上执行完毕。`;
    } else if (stdout) {
      answer = action === "shell" ? `\`\`\`\n${stdout}\n\`\`\`` : cleanAgentSummary(stdout);
    } else if (status === "succeeded" || exitCode === 0) {
      if (stderrClean && SESSION_GONE.some((s) => stderrClean.includes(s))) {
        answer = `⚠️ 历史会话未在设备上找到或已过期（${stderrClean.slice(0, 120)}）。已自动为您重置会话，请重新提问。`;
      } else if (stderrClean) {
        answer = `⚠️ 任务执行完成但无输出（${stderrClean.slice(0, 120)}）。`;
      } else {
        answer = `✅ ${binary.charAt(0).toUpperCase() + binary.slice(1)} 任务在设备上执行完毕。`;
      }
    } else {
      answer = `⚠️ 任务执行完成（${errMsg.slice(0, 100)}）。`;
    }
  } else if (streamError) {
    answer = `❌ ${streamError}`;
  } else if (streamedText.trim()) {
    answer = cleanAgentSummary(streamedText);
  } else {
    answer = "任务执行结束。";
  }
  return answer + continuedNote(compactedFrom, finalSid);
}

async function workspaceSpec(
  deps: Deps,
  user: UserRow,
  targetMachine: MachineRow | null,
  sourceDeviceId: string,
  path: string,
): Promise<{ source_device_id: string; source_path: string; source_name: string } | null> {
  const src = await resolveMerged(deps.db, await findMachineByIdOrHash(deps.db, deps.settings, sourceDeviceId, user));
  if (!src?.collectorTokenHash) return null;
  if (targetMachine && targetMachine.id === src.id) return null;
  return {
    source_device_id: src.collectorTokenHash,
    source_path: path,
    source_name: displayDeviceName(src.name || "") || "源设备",
  };
}

function canCarrySession(home: MachineRow, target: MachineRow, user: UserRow, settings: Deps["settings"], binary: string): boolean {
  if (!home.collectorTokenHash || !wsManager.isOnline(home.collectorTokenHash)) return false;
  const feature =
    binary === "codex"
      ? "codex_session_sync"
      : binary === "workbuddy"
        ? "workbuddy_session_sync"
        : "session_sync";
  return deviceHasFeature(home.name, feature, user, settings) && deviceHasFeature(target.name, feature, user, settings);
}

export async function* directAgentStream(
  deps: Deps,
  user: UserRow,
  opts: {
    convId: string;
    convTitle?: string | null;
    question: string;
    device: string;
    executionMode: string;
    cwd?: string | null;
    sessionId?: string | null;
    permissionMode?: string | null;
    model?: string | null;
    effort?: string | null;
    projectId?: string | null;
    fork?: boolean | null;
    compactMode?: boolean | null;
    sourceDeviceId?: string | null;
    worktree?: boolean;
    worktreePath?: string | null;
    worktreeBranch?: string | null;
    portableContext?: string | null;
    switchedFromMode?: string | null;
    images?: string[] | null;
    attachments?: ChatAttachment[] | null;
    compactedFrom?: string | null;
    liveRules?: string[] | null;
    action?: "agent" | "shell";
    timeoutSeconds?: number;
    checkpoint?: Record<string, unknown> | null;
    resume?: boolean;
  },
  signal?: AbortSignal,
): AsyncGenerator<string, void, void> {
  const { db, settings } = deps;
  const redis = deps.redis();
  const ckpt = opts.checkpoint ?? {};
  const userCreatedAt = typeof ckpt.user_created_at === "string" ? ckpt.user_created_at : new Date().toISOString();
  const startedAt = typeof ckpt.started_at === "number" ? ckpt.started_at * 1000 : Date.now();
  const action = opts.action ?? (opts.executionMode === "shell" ? "shell" : "agent");
  const binary = opts.executionMode;
  const origSessionId = cleanSessionId(opts.sessionId, binary);
  let sessionId = origSessionId;
  let taskId: string | null = typeof ckpt.task_id === "string" ? ckpt.task_id : null;
  const callId = typeof ckpt.call_id === "string" && ckpt.call_id ? ckpt.call_id : `direct_${randomUUID().replaceAll("-", "").slice(0, 8)}`;

  let resultDict: Record<string, unknown> | null = null;
  const extraToolCalls: Record<string, unknown>[] = [];
  let streamError: string | null = null;
  const liveEvents: Record<string, unknown>[] = Array.isArray(ckpt.live_events)
    ? (ckpt.live_events as unknown[])
        .filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === "object" && !Array.isArray(e))
        .slice(-MAX_TASK_EVENTS)
        .map((e) => ({ ...e }))
    : [];
  const thinkingBuf: string[] = Array.isArray(ckpt.thinking)
    ? (ckpt.thinking as unknown[]).filter((t): t is string => typeof t === "string" && t.length > 0)
    : [];
  let streamedText = typeof ckpt.streamed_text === "string" ? ckpt.streamed_text : "";
  let persisted = false;
  let cancelled = false;
  let detached = false;
  let summaryTextFinal = "";
  let assistantCreatedAtFinal = new Date().toISOString();
  let durationMsFinal = 0;
  let persistedAttachments: ChatAttachment[] | null = opts.attachments?.length ? opts.attachments : null;
  let activeWorktree: { path?: string; branch?: string; repo?: string } | null =
    opts.worktreePath || opts.worktreeBranch
      ? { ...(opts.worktreePath ? { path: opts.worktreePath } : {}), ...(opts.worktreeBranch ? { branch: opts.worktreeBranch } : {}) }
      : null;

  const machine = await resolveDeviceForUser(deps, user, opts.device);
  const deviceId = machine?.collectorTokenHash || machine?.name || opts.device;
  const deviceName = machine?.name || opts.device;

  // Cross-device workspace relay & session continuation (matching Python ask_stream.py _prepare_agent_args)
  let compactedFrom: string | null =
    (typeof ckpt.compacted_from === "string" && ckpt.compacted_from) || opts.compactedFrom || null;
  let effectiveCompact = opts.compactMode ?? null;
  let compactReason: string | null = null;
  let sessionHomeId: string | null = null;
  let agentPrompt = opts.question;
  let parentSessionId: string | null = null;
  let workspace: { source_device_id: string; source_path: string; source_name: string } | null = null;

  if (!opts.resume && action === "agent") {
    if (opts.sourceDeviceId && opts.cwd) {
      try {
        workspace = await workspaceSpec(deps, user, machine, opts.sourceDeviceId, opts.cwd);
      } catch (diagErr) {
        logServerDiagIfUnexpected("ask-stream.directAgentStream.L403", diagErr);
      }
    }
    if (effectiveCompact === null && sessionId && !opts.fork && machine) {
      try {
        const mids = await userMachineIds(db, user, settings);
        const homeId = await sessionMachineId(db, sessionId, mids);
        if (homeId && homeId !== machine.id) {
          const [homeRow] = await db.select().from(machines).where(eq(machines.id, homeId)).limit(1);
          const home = await resolveMerged(db, homeRow);
          if (home && home.id !== machine.id) {
            if ((binary === "claude" || binary === "codex" || binary === "workbuddy") && canCarrySession(home, machine, user, settings, binary)) {
              sessionHomeId = home.id;
            } else {
              effectiveCompact = true;
              compactReason = "elsewhere";
            }
          }
        }
      } catch (diagErr) {
        logServerDiag("ask-stream.directAgentStream.L423", diagErr);
      }
    }
    if (effectiveCompact === true && sessionId) {
      try {
        const mids = await userMachineIds(db, user, settings);
        const comp = await buildCompactedContinuation(db, settings, redis, user, sessionId, opts.question, 6, mids);
        const injected = typeof comp.injected_context === "string" ? comp.injected_context.trim() : "";
        if (injected) {
          parentSessionId = sessionId;
          compactedFrom = sessionId;
          agentPrompt = `${injected}\n\n当前用户指令：\n${opts.question}`;
          sessionId = null;
        }
      } catch (diagErr) {
        logServerDiagIfUnexpected("ask-stream.directAgentStream.L438", diagErr);
      }
    }
  }

  // Tasks of this conversation still going with no run following them: stopped before this question starts a
  // second agent beside them in the same session; their questions kept in the conversation; this question goes on
  // in the session the stopped task ran in when it asked for the one that task set out from (ask_stream.py)
  let orphans: (typeof deviceTasks.$inferSelect)[] = [];
  if (!opts.resume && action !== "shell") {
    try {
      orphans = await stopOrphanedAgentTasks(deps, user.id, opts.convId);
      if (orphans.length) await recordStoppedOrphans(db, opts.convId, orphans.map((o) => o.id), ORPHAN_STOPPED);
    } catch (diagErr) {
      logServerDiagIfUnexpected("ask-stream.directAgentStream.L452", diagErr);
    }
    for (const old of orphans) {
      const setOut = String(((old.payload ?? {}) as Record<string, unknown>).session_id ?? "");
      const ran = cleanSessionId(old.sessionId, binary);
      if (!opts.fork && !compactedFrom && ran && setOut === (sessionId ?? "")) sessionId = ran;
    }
  }

  const runArgs: Record<string, unknown> = {
    action,
    device_id: deviceId,
    cwd: opts.cwd || "",
    timeout_seconds: Math.min(86400, Math.max(0, opts.timeoutSeconds ?? (action === "agent" ? 7200 : 60))),
    conversation_id: opts.convId,
    user_question: opts.question,
    ...(action === "shell" ? { command: opts.question } : { prompt: agentPrompt, binary }),
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.effort ? { effort: opts.effort } : {}),
    ...(action === "agent" && opts.permissionMode && opts.permissionMode !== "full" ? { permission_mode: opts.permissionMode } : {}),
    ...(sessionId ? { session_id: sessionId } : {}),
    ...(sessionHomeId ? { session_home: sessionHomeId } : {}),
    ...(parentSessionId ? { compact_mode: true, parent_session_id: parentSessionId } : {}),
    ...(compactReason ? { compact_reason: compactReason } : {}),
    ...(workspace ? { workspace } : {}),
    ...(opts.projectId ? { project_id: opts.projectId } : {}),
    ...(opts.fork != null ? { fork: opts.fork } : {}),
    ...(opts.worktree && action === "agent" ? { worktree: true } : {}),
    ...(opts.worktree && opts.worktreePath && action === "agent" ? { worktree_path: opts.worktreePath } : {}),
    ...(opts.worktree && opts.worktreeBranch && action === "agent" ? { worktree_branch: opts.worktreeBranch } : {}),
    ...(opts.convTitle && action === "agent" ? { title: opts.convTitle } : {}),
  };

  const toolCallItem: Record<string, unknown> =
    ckpt.call && typeof ckpt.call === "object"
      ? { ...(ckpt.call as Record<string, unknown>) }
      : {
          id: callId,
          tool_call_id: callId,
          name: "run_on_device",
          device_name: deviceName,
          args: stripImagesAndSystemPrompt(runArgs),
          command: action === "shell" ? opts.question : `[${binary}] ${opts.question.slice(0, 80)}`,
          action,
          ...(action === "agent" ? { binary } : {}),
          status: "running",
        };

  const buildResultFromRaw = (raw: Record<string, unknown>, fallbackEvents: Record<string, unknown>[]): Record<string, unknown> => {
    const rawEvents = Array.isArray(raw.events) && raw.events.length ? (raw.events as Record<string, unknown>[]) : fallbackEvents;
    const events = rawEvents.slice(-MAX_TASK_EVENTS);
    const stderrStr = typeof raw.stderr === "string" ? raw.stderr : "";
    const sid = cleanSessionId(raw.session_id, binary) ?? reportedSessionId(stderrStr, binary);
    const stdoutStr =
      typeof raw.stdout === "string" && raw.stdout.trim()
        ? raw.stdout
        : streamedText || (typeof raw.stdout === "string" ? raw.stdout : "");
    const res: Record<string, unknown> = markUsageLimit({
      task_id: taskId,
      device_id: deviceId,
      device_name: deviceName,
      action,
      ...(action === "agent" ? { binary } : {}),
      status: raw.status ?? "succeeded",
      exit_code: raw.exit_code ?? null,
      stdout: stdoutStr,
      stderr: stderrStr,
      error: raw.error ?? null,
      error_type: raw.error_type ?? null,
      session_id: sid,
      alerts: Array.isArray(raw.alerts) ? raw.alerts : [],
      events,
    });
    if (action === "agent" && nextSession(res, sessionId, origSessionId, binary) === "") {
      res.session_reset = true;
    }
    return res;
  };

  const persist = async () => {
    // Handed over at a release: the replica that adopts the run follows the task and saves the answer
    if (persisted || detached) return;
    persisted = true;
    durationMsFinal = Math.max(0, Date.now() - startedAt);
    const finalSid = nextSession(resultDict, sessionId, origSessionId, binary);
    if (finalSid) await reconcileSession(db, opts.convId, finalSid, binary).catch((diagErr) => { logServerDiagIfUnexpected("ask-stream.persist.L538", diagErr); });

    const answer =
      summaryTextFinal ||
      (cancelled
        ? "⏹ 已停止"
        : formatSummaryText(resultDict, streamError, streamedText, action, binary, compactedFrom, finalSid));

    const savedCall: Record<string, unknown> = sanitizeToolCallEntry({ ...toolCallItem });
    if (resultDict) {
      savedCall.result = resultDict;
      savedCall.status = resultDict.status === "succeeded" || resultDict.status === "still_running" ? "executed" : String(resultDict.status || "executed");
    } else if (cancelled) {
      savedCall.status = "failed";
      savedCall.result = {
        task_id: taskId,
        device_id: deviceId,
        device_name: deviceName,
        action,
        status: "cancelled",
        error: "已手动停止",
        events: liveEvents.slice(-MAX_TASK_EVENTS),
      };
    } else if (streamError) {
      savedCall.status = "failed";
      savedCall.result = {
        task_id: taskId,
        device_id: deviceId,
        device_name: deviceName,
        action,
        status: "failed",
        error: streamError,
        events: liveEvents.slice(-MAX_TASK_EVENTS),
      };
    } else {
      savedCall.status = "executed";
      savedCall.result = {
        task_id: taskId,
        device_id: deviceId,
        device_name: deviceName,
        action,
        status: "succeeded",
        stdout: answer,
        exit_code: 0,
        events: liveEvents.slice(-MAX_TASK_EVENTS),
      };
    }

    const fromBuf = thinkingBuf.join("").trim();
    const fromEvents = extractThinkingFromEvents((resultDict?.events as unknown[]) ?? liveEvents);
    const persistedThinking = (fromBuf.length >= fromEvents.length ? fromBuf : fromEvents) || null;

    const configPatch: Record<string, unknown> = {
      _rewound_at: null,
      ...(opts.permissionMode ? { permission_mode: opts.permissionMode } : {}),
      ...(activeWorktree?.path ? { worktree_path: activeWorktree.path } : {}),
      ...(activeWorktree?.branch ? { worktree_branch: activeWorktree.branch } : {}),
      ...(activeWorktree?.repo ? { worktree_repo: activeWorktree.repo } : {}),
    };

    const saved = await appendConversationTurns(db, opts.convId, {
      settings,
      userId: user.id,
      question: opts.question,
      answer,
      thinking: persistedThinking,
      toolCalls: [savedCall, ...extraToolCalls],
      images: opts.images ?? null,
      attachments: persistedAttachments,
      userCreatedAt,
      startedAt: userCreatedAt,
      durationMs: durationMsFinal,
      taskId,
      agentSessionId: finalSid || null,
      forgetSession: finalSid === "",
      model: opts.model ?? null,
      executionMode: action === "shell" ? "shell" : binary,
      switchedFromMode: opts.switchedFromMode ?? null,
      configPatch,
      deviceId,
      cwd: opts.cwd ?? null,
    });
    assistantCreatedAtFinal = saved.assistantCreatedAt;
  };

  try {
    if (!opts.resume) {
      yield `data: ${JSON.stringify({ type: "sources", sources: [] })}\n\n`;
      yield `data: ${JSON.stringify({
        type: "tool_call",
        id: callId,
        tool_call_id: callId,
        name: "run_on_device",
        args: stripImagesAndSystemPrompt(runArgs),
        device_name: deviceName,
        call: toolCallItem,
      })}\n\n`;
      if (compactedFrom) {
        const note =
          compactReason === "elsewhere"
            ? `\n⚡ [跨设备续接] 原会话 ${compactedFrom.slice(0, 8)} 不在这台设备上，它所在的设备现在取不到（不在线、Memento 版本低于 1.0.118，或不是 Claude Code 的会话）；这次用它的核心记忆快照在这台设备上新开一个会话，之后这个对话都在新会话里原样继续。\n\n`
            : `\n⚡ [瘦身续接] 这次从原会话 ${compactedFrom.slice(0, 8)} 的核心记忆快照新开一个会话接着做，之后这个对话都在新会话里继续，原会话不会再写入。\n\n`;
        yield `data: ${JSON.stringify({ type: "task_chunk", task_id: null, tool_call_id: callId, device_name: deviceName, stream: "stdout", text: note })}\n\n`;
      }
      for (const old of orphans) {
        const pl = (old.payload ?? {}) as Record<string, unknown>;
        let asked = String(pl.user_question ?? "").trim().replace(/\n/g, " ");
        asked = asked ? `「${asked.slice(0, 40)}${asked.length > 40 ? "…" : ""}」` : "";
        const began = pgMs(old.dispatchedAt || old.createdAt);
        const mins = began === null ? null : Math.floor((Date.now() - began) / 60_000);
        const since = mins === null ? "" : mins < 1 ? "（刚开始）" : `（${mins} 分钟前开始）`;
        const its = cleanSessionId(old.sessionId, binary) || String(pl.session_id ?? "");
        const then = its && (its === sessionId || its === origSessionId) ? "这次在它的会话里接着执行，它做到的部分智能体都能看到" : "这次重新执行";
        const note = `\n⚡ [接替] 上一次的提问${asked}${since}还在设备上运行，但没有回答在跟进；已先停掉它，${then}。\n\n`;
        yield `data: ${JSON.stringify({ type: "task_chunk", task_id: null, tool_call_id: callId, device_name: old.deviceId, stream: "stdout", text: note })}\n\n`;
      }
    }

    if (!settings.remoteExec) {
      streamError = "远程执行未开启（MEMENTO_REMOTE_EXEC=0）";
      summaryTextFinal = `❌ ${streamError}`;
      yield `data: ${JSON.stringify({ type: "delta", text: summaryTextFinal })}\n\n`;
      return;
    }

    if (!opts.resume && !opts.sourceDeviceId && !sessionId && opts.cwd) {
      const cwdErr = detectCrossOsCwdError(machine, user, settings, opts.cwd);
      if (cwdErr) {
        streamError = cwdErr;
        summaryTextFinal = cwdErr;
        yield `data: ${JSON.stringify({ type: "delta", text: summaryTextFinal })}\n\n`;
        return;
      }
    }

    let streamQ: Awaited<ReturnType<typeof wsManager.subscribeTask>> | null = null;
    if (!opts.resume || !taskId) {
      const isStatefulAcp = binary === "agy" || binary.includes("antigravity");
      let resonanceAppend = "";
      let skipReplyRulesOnResume = false;
      if (action === "agent") {
        try {
          const res = await senseResonance(db, redis, user, {
            query: opts.question,
            project: opts.cwd ?? null,
            action: "agent",
            sessionId,
            convId: opts.convId,
            settings,
          });
          const sig = resonanceSignature(res, opts.liveRules);
          const projSig = (opts.cwd || "").trim().toLowerCase();
          const sigKey = `mind_resonance:last_sig:${user.id}:${opts.convId}`;
          let prevSig: { sig?: string; proj?: string } | null = null;
          if (sessionId && redis) {
            const rawPrev = await redis.get(sigKey).catch(() => null);
            if (rawPrev) {
              try {
                prevSig = JSON.parse(rawPrev) as { sig?: string; proj?: string };
              } catch {
                prevSig = null;
              }
            }
          }
          if (sessionId && prevSig?.sig === sig) {
            // Identical Mind Resonance already active in this resumed session -> avoid duplicate context bloat
            resonanceAppend = opts.liveRules?.length
              ? `【当前会话实时纠偏与行为守则】：\n${opts.liveRules.slice(0, 5).map((r) => `- ${r.replace(/^[-* ]+|[-* ]+$/g, "")}`).join("\n")}`
              : "";
            if (isStatefulAcp) skipReplyRulesOnResume = true;
          } else if (sessionId && prevSig?.sig) {
            // Topic/scenario shifted mid-session -> send compact delta within tight budget (skip stubborn/blueprint already in base prompt)
            resonanceAppend = isStatefulAcp
              ? opts.liveRules?.length
                ? `【当前会话实时纠偏与行为守则】：\n${opts.liveRules.slice(0, 5).map((r) => `- ${r.replace(/^[-* ]+|[-* ]+$/g, "")}`).join("\n")}`
                : ""
              : renderMindResonanceMarkdown(res, opts.liveRules, {
                  maxChars: DELTA_RESONANCE_BUDGET_CHARS,
                  compactDelta: true,
                  skipBlueprint: prevSig.proj === projSig,
                  skipStubborn: true,
                });
            if (isStatefulAcp) skipReplyRulesOnResume = true;
          } else if (sessionId && isStatefulAcp) {
            // Resumed Antigravity session already holds its initial persisted systemPrompt.append; only forward live steering
            resonanceAppend = opts.liveRules?.length
              ? `【当前会话实时纠偏与行为守则】：\n${opts.liveRules.slice(0, 5).map((r) => `- ${r.replace(/^[-* ]+|[-* ]+$/g, "")}`).join("\n")}`
              : "";
            skipReplyRulesOnResume = true;
          } else {
            resonanceAppend = renderMindResonanceMarkdown(res, opts.liveRules, {
              maxChars: resolveResonanceBudget(user),
            });
          }
          if (redis) {
            await redis.set(sigKey, JSON.stringify({ sig, proj: projSig }), "EX", 6 * 3600).catch((diagErr) => { logServerDiagIfUnexpected("ask-stream.directAgentStream.L733", diagErr); });
          }
        } catch (diagErr) {
          logServerDiagIfUnexpected("ask-stream.directAgentStream.L735", diagErr, undefined, { ignoreSyntaxError: true });
        }
      }

      taskId = randomUUID();
      const timeoutSec = Math.min(86400, Math.max(60, opts.timeoutSeconds ?? (action === "agent" ? 7200 : 60)));
      // The device gets the image data and the names to write it under; the prompt says where it is
      let agentImages: Awaited<ReturnType<typeof prepareAgentImages>> | null = null;
      if (opts.images?.length) {
        agentImages = await prepareAgentImages(settings, db, user.id, opts.convId, deviceId, opts.images).catch(() => null);
      }
      let agentAttachments: Awaited<ReturnType<typeof prepareAgentAttachments>> | null = null;
      if (opts.attachments?.length) {
        agentAttachments = await prepareAgentAttachments(settings, user, opts.convId, [deviceName, deviceId], opts.attachments).catch(() => null);
        if (agentAttachments?.updated.length) {
          persistedAttachments = agentAttachments.updated;
        }
      }
      // Device environment fingerprint for a brand-new agent session (not resumed)
      const envBlock = action === "agent" && !sessionId ? deviceEnvBlock(machine, user, settings) : "";
      // The user's reply rules last: what stateless CLI agents read most recently on every run;
      // skip re-appending on resumed stateful ACP sessions so systemPrompt.append never stacks duplicates.
      const replyRules =
        action === "agent" && !skipReplyRulesOnResume
          ? replyRulesBlock(await getPublishedProfileContent(db, redis, user).catch(() => null))
          : "";
      const combinedSysAppend = dedupeMindResonanceBlocks(
        [opts.portableContext?.trim(), resonanceAppend.trim(), envBlock, replyRules].filter(Boolean).join("\n\n"),
      );
      const attachmentPrefix = [agentImages?.note, agentAttachments?.note].filter(Boolean).join("\n\n");
      const payload: Record<string, unknown> = {
        ...runArgs,
        timeout_seconds: timeoutSec,
        ...(agentImages?.data.length ? { images: agentImages.data, image_names: agentImages.names } : {}),
        ...(agentAttachments?.dispatch.length ? { attachments: agentAttachments.dispatch } : {}),
        ...(attachmentPrefix && action === "agent" ? { prompt: `${attachmentPrefix}\n\n${String(runArgs.prompt ?? "")}` } : {}),
        ...(combinedSysAppend ? { system_prompt_append: combinedSysAppend } : {}),
      };
      const [task] = await db
        .insert(deviceTasks)
        .values(
          withoutNul({
            id: taskId,
            deviceId,
            machineId: machine?.id ?? null,
            userId: user.id,
            action,
            payload,
            status: "queued",
            alerts: [],
            events: [],
            sessionId,
            timeoutSeconds: timeoutSec,
            createdAt: new Date().toISOString(),
          }),
        )
        .returning();

      // Subscribe BEFORE sending so no early chunk/event is ever missed.
      streamQ = await wsManager.subscribeTask(taskId);
      const { sent: delivered } = await deliverTask(db, task!, machine, { waitForReconnect: true });
      if (!delivered) {
        await wsManager.unsubscribeTask(taskId);
        streamQ = null;
        streamError = `设备「${deviceName}」当前离线或未连接到服务器。`;
        summaryTextFinal = `❌ ${streamError}`;
        yield `data: ${JSON.stringify({
          type: "tool_result",
          task_id: taskId,
          tool_call_id: callId,
          result: { task_id: taskId, device_id: deviceId, device_name: deviceName, action, status: "failed", error: streamError },
        })}\n\n`;
        yield `data: ${JSON.stringify({ type: "delta", text: summaryTextFinal })}\n\n`;
        return;
      }
    } else {
      // Taking a run over (a release): follow the task the old replica dispatched. Subscribed first, so nothing it
      // sends from now on is missed; if it already ended during handover, pick up the finished row immediately.
      streamQ = await wsManager.subscribeTask(taskId);
      const [row] = await db.select().from(deviceTasks).where(eq(deviceTasks.id, taskId)).limit(1);
      if (!row || String(row.userId ?? "") !== String(user.id)) {
        // Gone (or not this user's): waiting for it would hold the run until its timeout, two hours for an agent
        await wsManager.unsubscribeTask(taskId);
        streamQ = null;
        streamError = "要继续跟进的设备任务不存在";
        summaryTextFinal = `❌ ${streamError}`;
        yield `data: ${JSON.stringify({
          type: "tool_result",
          task_id: taskId,
          tool_call_id: callId,
          result: { task_id: taskId, device_id: deviceId, device_name: deviceName, action, status: "failed", error: streamError },
        })}\n\n`;
        yield `data: ${JSON.stringify({ type: "delta", text: summaryTextFinal })}\n\n`;
        return;
      }
      if (row.finishedAt) {
        resultDict = buildResultFromRaw(
          {
            status: row.status,
            exit_code: row.exitCode,
            stdout: row.stdout || "",
            stderr: row.stderr || "",
            error: row.error,
            session_id: row.sessionId,
            alerts: row.alerts,
            events: row.events,
          },
          liveEvents,
        );
        await wsManager.unsubscribeTask(taskId);
        streamQ = null;
        yield `data: ${JSON.stringify({ type: "tool_result", task_id: taskId, tool_call_id: callId, result: resultDict })}\n\n`;
      }
    }

    if (!resultDict && streamQ) {
      yield `data: ${JSON.stringify({
        type: "task_progress",
        task_id: taskId,
        tool_call_id: callId,
        device_name: deviceName,
        device_id: deviceId,
        action,
        ...(action === "agent" ? { binary } : {}),
        status: "running",
      })}\n\n`;
      yield `data: ${JSON.stringify({
        type: "checkpoint",
        data: {
          task_id: taskId,
          session_id: sessionId,
          call_id: callId,
          call: toolCallItem,
          action,
          user_created_at: userCreatedAt,
          started_at: startedAt / 1000,
          compacted_from: compactedFrom,
        },
      })}\n\n`;

      const timeoutMs = (opts.timeoutSeconds && opts.timeoutSeconds > 0 ? opts.timeoutSeconds : action === "agent" ? 7200 : 120) * 1000;
      const deadlineStartedAt = startedAt >= Date.UTC(2020, 0, 1) ? startedAt : Date.now();
      const deadline = createTaskDeadline({ action, timeoutMs, startedAtMs: deadlineStartedAt });
      let pendingChunk: { stream: string; text: string } | null = null;
      let lastChunkFlush = Date.now();
      let pendingThinking = "";
      let lastThinkingFlush = Date.now();
      let lastPingAt = Date.now();

      const flushChunk = (): string | null => {
        if (!pendingChunk || !pendingChunk.text) return null;
        const out = `data: ${JSON.stringify({
          type: "task_chunk",
          task_id: taskId,
          tool_call_id: callId,
          device_name: deviceName,
          action,
          ...(action === "agent" ? { binary } : {}),
          stream: pendingChunk.stream,
          text: pendingChunk.text,
        })}\n\n`;
        pendingChunk = null;
        lastChunkFlush = Date.now();
        return out;
      };

      const flushThinking = (): string | null => {
        if (!pendingThinking) return null;
        const out = `data: ${JSON.stringify({ type: "thinking", text: pendingThinking })}\n\n`;
        pendingThinking = "";
        lastThinkingFlush = Date.now();
        return out;
      };

      try {
        while (!deadline.expired()) {
          if (isDetached(signal)) {
            detached = true;
            return;
          }
          if (signal?.aborted) {
            cancelled = true;
            await wsManager.sendCancel(deviceId, taskId);
            return;
          }
          const remainingMs = deadline.remainingMs();
          if (remainingMs <= 0) break;
          const pollWaitMs = Math.max(20, Math.min(pendingChunk || pendingThinking ? CHUNK_COALESCE_MS : 3000, remainingMs));
          const ev = await streamQ.get(pollWaitMs);
          // Stopped while waiting: the stop marks the task cancelled in its row too, which the idle poll below would
          // read as the task's own end and save as "任务执行完成（Cancelled by user）"; the stop wins
          if (signal?.aborted) {
            if (isDetached(signal)) {
              detached = true;
              return;
            }
            cancelled = true;
            await wsManager.sendCancel(deviceId, taskId);
            return;
          }
          if (!ev) {
            const flushedThink = flushThinking();
            if (flushedThink) yield flushedThink;
            const flushed = flushChunk();
            if (flushed) yield flushed;
            const [fresh] = await db.select().from(deviceTasks).where(eq(deviceTasks.id, taskId)).limit(1);
            if (fresh?.finishedAt) {
              resultDict = buildResultFromRaw(
                {
                  status: fresh.status,
                  exit_code: fresh.exitCode,
                  stdout: fresh.stdout || "",
                  stderr: fresh.stderr || "",
                  error: fresh.error,
                  session_id: fresh.sessionId,
                  alerts: fresh.alerts,
                  events: fresh.events,
                },
                liveEvents,
              );
              yield `data: ${JSON.stringify({ type: "tool_result", task_id: taskId, tool_call_id: callId, result: resultDict })}\n\n`;
              break;
            }
            if (Date.now() - lastPingAt >= 15_000) {
              lastPingAt = Date.now();
              yield 'data: {"type":"ping"}\n\n';
            }
            continue;
          }

          const t = String(ev.type ?? "");
          if (typeof ev.session_id === "string" && cleanSessionId(ev.session_id, binary)) {
            sessionId = cleanSessionId(ev.session_id, binary);
            yield `data: ${JSON.stringify({ type: "checkpoint", data: { task_id: taskId, session_id: sessionId } })}\n\n`;
          }

          if (t === "task_chunk") {
            const streamName = String(ev.stream || "stdout");
            const chunkText = typeof ev.text === "string" ? ev.text : "";
            if (!chunkText) continue;
            deadline.touch();
            const flushedThink = flushThinking();
            if (flushedThink) yield flushedThink;
            if (streamName !== "stderr") streamedText += chunkText;
            if (pendingChunk && pendingChunk.stream === streamName && pendingChunk.text.length + chunkText.length < MAX_COALESCE_CHARS) {
              pendingChunk.text += chunkText;
            } else {
              const flushed = flushChunk();
              if (flushed) yield flushed;
              pendingChunk = { stream: streamName, text: chunkText };
              lastChunkFlush = Date.now();
            }
            if (Date.now() - lastChunkFlush >= CHUNK_COALESCE_MS) {
              const flushed = flushChunk();
              if (flushed) yield flushed;
            }
            continue;
          }

          if (t === "thinking" && typeof ev.text === "string" && ev.text) {
            deadline.touch();
            const flushed = flushChunk();
            if (flushed) yield flushed;
            thinkingBuf.push(ev.text);
            if (pendingThinking && pendingThinking.length + ev.text.length >= MAX_COALESCE_CHARS) {
              const flushedThink = flushThinking();
              if (flushedThink) yield flushedThink;
            }
            if (!pendingThinking) lastThinkingFlush = Date.now();
            pendingThinking += ev.text;
            if (Date.now() - lastThinkingFlush >= CHUNK_COALESCE_MS) {
              const flushedThink = flushThinking();
              if (flushedThink) yield flushedThink;
            }
            continue;
          }

          if (t === "task_event" && ev.event && typeof ev.event === "object") {
            const inner = ev.event as Record<string, unknown>;
            if (inner.kind === "thinking") {
              const thinkText = typeof inner.text === "string" ? inner.text : "";
              if (thinkText) {
                deadline.touch();
                mergeLiveEvent(liveEvents, inner);
                thinkingBuf.push(thinkText);
                const flushed = flushChunk();
                if (flushed) yield flushed;
                if (pendingThinking && pendingThinking.length + thinkText.length >= MAX_COALESCE_CHARS) {
                  const flushedThink = flushThinking();
                  if (flushedThink) yield flushedThink;
                }
                if (!pendingThinking) lastThinkingFlush = Date.now();
                pendingThinking += thinkText;
                if (Date.now() - lastThinkingFlush >= CHUNK_COALESCE_MS) {
                  const flushedThink = flushThinking();
                  if (flushedThink) yield flushedThink;
                }
              }
              continue;
            }
          }

          const flushedThink = flushThinking();
          if (flushedThink) yield flushedThink;
          const flushed = flushChunk();
          if (flushed) yield flushed;

          if (t === "task_finished" || t === "task_result") {
            const raw = t === "task_finished" && ev.result && typeof ev.result === "object" ? (ev.result as Record<string, unknown>) : ev;
            resultDict = buildResultFromRaw(raw, liveEvents);
            yield `data: ${JSON.stringify({ type: "tool_result", task_id: taskId, tool_call_id: callId, result: resultDict })}\n\n`;
            break;
          }

          if (t === "task_progress") {
            deadline.touch();
            yield `data: ${JSON.stringify({
              type: "task_progress",
              task_id: taskId,
              tool_call_id: callId,
              device_name: deviceName,
              device_id: deviceId,
              action,
              ...(action === "agent" ? { binary } : {}),
              status: ev.status ?? "running",
            })}\n\n`;
            continue;
          }

          if (t === "task_alert") {
            deadline.touch();
            yield `data: ${JSON.stringify({
              type: "task_alert",
              task_id: taskId,
              tool_call_id: callId,
              device_name: deviceName,
              alert: ev.alert,
            })}\n\n`;
            continue;
          }

          if (t === "task_event" && ev.event && typeof ev.event === "object") {
            deadline.touch();
            const inner = ev.event as Record<string, unknown>;
            mergeLiveEvent(liveEvents, inner);
            if (inner.kind === "worktree" && (inner.status === "created" || inner.status === "reused" || inner.status === "kept")) {
              activeWorktree = {
                path: typeof inner.path === "string" ? inner.path : activeWorktree?.path,
                branch: typeof inner.branch === "string" ? inner.branch : activeWorktree?.branch,
                repo: typeof inner.repo === "string" ? inner.repo : activeWorktree?.repo,
              };
            }
            if (inner.kind === "session" && typeof inner.session_id === "string" && cleanSessionId(inner.session_id, binary)) {
              sessionId = cleanSessionId(inner.session_id, binary);
              yield `data: ${JSON.stringify({ type: "checkpoint", data: { task_id: taskId, session_id: sessionId } })}\n\n`;
            }
            yield `data: ${JSON.stringify({
              type: "task_event",
              task_id: taskId,
              tool_call_id: callId,
              device_name: deviceName,
              action,
              ...(action === "agent" ? { binary } : {}),
              event: inner,
            })}\n\n`;
            continue;
          }
        }
        const tailThink = flushThinking();
        if (tailThink) yield tailThink;
        const tailFlushed = flushChunk();
        if (tailFlushed) yield tailFlushed;
      } finally {
        if (taskId) await wsManager.unsubscribeTask(taskId);
      }

      if (!resultDict && !cancelled && !detached && !streamError && taskId) {
        const [fresh] = await db.select().from(deviceTasks).where(eq(deviceTasks.id, taskId)).limit(1);
        if (fresh?.finishedAt) {
          resultDict = buildResultFromRaw(
            {
              status: fresh.status,
              exit_code: fresh.exitCode,
              stdout: fresh.stdout || "",
              stderr: fresh.stderr || "",
              error: fresh.error,
              session_id: fresh.sessionId,
              alerts: fresh.alerts,
              events: fresh.events,
            },
            liveEvents,
          );
          yield `data: ${JSON.stringify({ type: "tool_result", task_id: taskId, tool_call_id: callId, result: resultDict })}\n\n`;
        }
      }

      if (!resultDict && !cancelled && !detached && !streamError) {
        const hitWallCap = deadline.hitWallCap();
        const timeoutMsg = hitWallCap
          ? `智能体持续运行已达 ${Math.round(deadline.wallCapMs / 3600_000)} 小时跟踪上限，服务端已暂停跟踪；若设备仍在执行，完成后会自动补写结果。`
          : action === "agent"
            ? `超过 ${Math.max(1, Math.round(timeoutMs / 60_000))} 分钟未收到设备任何新进展，服务端已暂停跟踪；请发送“继续”查看最新状态。`
            : `命令执行超过 ${Math.max(1, Math.round(timeoutMs / 1000))} 秒未返回结果，已超时。`;
        streamError = timeoutMsg;
        resultDict = buildResultFromRaw(
          {
            status: "timeout",
            stdout: streamedText,
            error: timeoutMsg,
            session_id: sessionId,
            events: liveEvents,
          },
          liveEvents,
        );
        yield `data: ${JSON.stringify({ type: "tool_result", task_id: taskId, tool_call_id: callId, result: resultDict })}\n\n`;
      }
    }

    const finalSid = nextSession(resultDict, sessionId, origSessionId, binary);
    summaryTextFinal = formatSummaryText(resultDict, streamError, streamedText, action, binary, compactedFrom, finalSid);
    if (action === "agent" && !cancelled && !detached && guardEnabled(user)) {
      const innerEvents = Array.isArray(resultDict?.events) && (resultDict.events as unknown[]).length
        ? (resultDict.events as Record<string, unknown>[])
        : liveEvents;
      const taskFailed = Boolean(streamError || resultDict?.status === "failed" || resultDict?.status === "timeout");
      const guardRes = evaluateDirectAgentCompletionGuard(summaryTextFinal, innerEvents, { taskFailed });
      if (guardRes) {
        const guardTool = resolveGuardTool(binary);
        void recordServerGuardEvent(db, user.id, {
          tool: guardTool,
          sessionId: finalSid,
          outcome: guardRes.outcome,
          blocked: guardRes.blocked,
          followup: false,
          deploy: guardRes.deploy,
          claim: guardRes.claim,
          check: guardRes.check,
          cwd: opts.cwd ?? null,
        });

        let finalBlockedNotice: string | null = null;
        if (
          shouldTriggerDirectGuardAutoVerify({
            user,
            guardRes,
            sessionId: finalSid,
            cancelled,
            detached,
            taskFailed,
            aborted: signal?.aborted,
            alreadyRetried: false,
          })
        ) {
          // Pre-delivery interception: automatically run one verification turn on the same session
          const verifyPrompt = buildGuardAutoVerifyPrompt(guardRes);
          const verifyCallId = randomUUID();
          const verifyTaskId = randomUUID();
          const verifyTimeoutSec = Math.min(600, Math.max(60, opts.timeoutSeconds ?? 600));
          const verifyRunArgs: Record<string, unknown> = {
            ...runArgs,
            prompt: verifyPrompt,
            session_id: finalSid,
            timeout_seconds: verifyTimeoutSec,
          };
          const verifyCallItem: Record<string, unknown> = {
            id: verifyCallId,
            tool_call_id: verifyCallId,
            name: "run_on_device",
            args: stripImagesAndSystemPrompt(verifyRunArgs),
            command: `[${binary}] 完成守门员自动补验`,
            action,
            binary,
            status: "running",
            device_name: deviceName,
            task_id: verifyTaskId,
          };
          yield `data: ${JSON.stringify({
            type: "alert",
            level: "info",
            code: "completion_guard_auto_verify",
            tool: guardTool,
            outcome: guardRes.outcome,
            message:
              guardRes.outcome === "failed_check"
                ? "完成守门员交付前拦截：检测到上次验证失败，正在同一会话自动触发修复与复验..."
                : "完成守门员交付前拦截：未检测到改动后的有效验证，正在同一会话自动触发补验闭环...",
          })}\n\n`;
          yield `data: ${JSON.stringify({
            type: "tool_call",
            id: verifyCallId,
            tool_call_id: verifyCallId,
            name: "run_on_device",
            args: stripImagesAndSystemPrompt(verifyRunArgs),
            device_name: deviceName,
            call: verifyCallItem,
          })}\n\n`;

          const verifyEvents: Record<string, unknown>[] = [];
          let verifyStreamedText = "";
          let verifyResultDict: Record<string, unknown> | null = null;
          let verifyError: string | null = null;

          const [verifyTask] = await db
            .insert(deviceTasks)
            .values(
              withoutNul({
                id: verifyTaskId,
                deviceId,
                machineId: machine?.id ?? null,
                userId: user.id,
                action,
                payload: verifyRunArgs,
                status: "queued",
                alerts: [],
                events: [],
                sessionId: finalSid,
                timeoutSeconds: verifyTimeoutSec,
                createdAt: new Date().toISOString(),
              }),
            )
            .returning();

          const verifyQ = await wsManager.subscribeTask(verifyTaskId);
          try {
            const { sent: verifySent } = await deliverTask(db, verifyTask!, machine, { waitForReconnect: false });
            if (verifySent) {
              yield `data: ${JSON.stringify({
                type: "task_progress",
                task_id: verifyTaskId,
                tool_call_id: verifyCallId,
                device_name: deviceName,
                device_id: deviceId,
                action,
                binary,
                status: "running",
              })}\n\n`;
              const verifyDeadline = createTaskDeadline({ action, timeoutMs: verifyTimeoutSec * 1000, startedAtMs: Date.now() });
              while (true) {
                if (isDetached(signal)) {
                  detached = true;
                  return;
                }
                if (signal?.aborted) {
                  cancelled = true;
                  await wsManager.sendCancel(deviceId, verifyTaskId).catch((diagErr) => { logServerDiagIfUnexpected("ask-stream.directAgentStream.L1280", diagErr); });
                  break;
                }
                const ev = await verifyQ.get(1000);
                if (signal?.aborted) {
                  if (isDetached(signal)) {
                    detached = true;
                    return;
                  }
                  cancelled = true;
                  await wsManager.sendCancel(deviceId, verifyTaskId).catch((diagErr) => { logServerDiagIfUnexpected("ask-stream.directAgentStream.L1290", diagErr); });
                  break;
                }
                if (!ev) {
                  if (verifyDeadline.expired()) {
                    verifyError = "自动补验超时";
                    break;
                  }
                  continue;
                }
                const evType = String(ev.type ?? "");
                if (evType === "task_finished") {
                  verifyResultDict = buildResultFromRaw(ev, verifyEvents);
                  yield `data: ${JSON.stringify({ type: "tool_result", task_id: verifyTaskId, tool_call_id: verifyCallId, result: verifyResultDict })}\n\n`;
                  break;
                }
                if (evType === "task_chunk" && typeof ev.text === "string" && ev.text) {
                  verifyDeadline.touch();
                  if (String(ev.stream ?? "stdout") !== "stderr") verifyStreamedText += ev.text;
                  yield `data: ${JSON.stringify({
                    type: "task_chunk",
                    task_id: verifyTaskId,
                    tool_call_id: verifyCallId,
                    device_name: deviceName,
                    action,
                    binary,
                    stream: String(ev.stream ?? "stdout"),
                    text: ev.text,
                  })}\n\n`;
                } else if (evType === "task_event" && ev.event && typeof ev.event === "object") {
                  verifyDeadline.touch();
                  const inner = ev.event as Record<string, unknown>;
                  mergeLiveEvent(verifyEvents, inner);
                  yield `data: ${JSON.stringify({
                    type: "task_event",
                    task_id: verifyTaskId,
                    tool_call_id: verifyCallId,
                    device_name: deviceName,
                    action,
                    binary,
                    event: inner,
                  })}\n\n`;
                }
              }
            } else {
              verifyError = "设备暂不可达，无法执行自动补验";
            }
          } finally {
            await wsManager.unsubscribeTask(verifyTaskId);
          }

          if (verifyResultDict) {
            extraToolCalls.push(
              sanitizeToolCallEntry({
                ...verifyCallItem,
                status: verifyResultDict.status === "succeeded" ? "executed" : String(verifyResultDict.status ?? "failed"),
                result: verifyResultDict,
              }),
            );
          }

          const verifyFailed = Boolean(
            verifyError || !verifyResultDict || verifyResultDict.status === "failed" || verifyResultDict.status === "timeout",
          );
          const verifyText = verifyResultDict
            ? formatSummaryText(verifyResultDict, verifyError, verifyStreamedText, action, binary, null, finalSid)
            : "";
          const combinedEvents = [...innerEvents, ...verifyEvents];
          // A follow-up that silently drops the original claim is not a successful check.
          const recheck = evaluateDirectAgentCompletionGuard(
            [summaryTextFinal, verifyText].join("\n"), combinedEvents,
            { taskFailed: verifyFailed, requireEvidence: true },
          );

          void recordServerGuardEvent(db, user.id, {
            tool: guardTool,
            sessionId: finalSid,
            outcome: recheck?.outcome ?? (verifyFailed ? "failed_check" : "no_evidence"),
            blocked: !recheck || recheck.blocked || verifyFailed,
            followup: true,
            deploy: guardRes.deploy || Boolean(recheck?.deploy),
            claim: recheck?.claim ?? guardRes.claim,
            check: recheck?.check ?? guardRes.check,
            cwd: opts.cwd ?? null,
          });

          if (!verifyFailed && verifyText && recheck?.outcome === "verified") {
            summaryTextFinal = verifyText;
            yield `data: ${JSON.stringify({
              type: "alert",
              level: "info",
              code: "completion_guard_verified",
              tool: guardTool,
              outcome: recheck.outcome,
              message: "完成守门员自动补验已通过，已更新为核实后的结论。",
            })}\n\n`;
          } else if (recheck?.outcome === "disclosed" && verifyText && !verifyFailed) {
            summaryTextFinal = verifyText;
          } else {
            finalBlockedNotice =
              verifyError
                ? `完成守门员提醒（${verifyError}）：回答宣称已完成，但未检测到改动后的有效验证步骤。`
                : recheck?.outcome === "failed_check" || verifyFailed
                  ? "完成守门员提醒（自动补验后仍未通过）：验证命令执行失败，请人工确认后再视为完成。"
                  : "完成守门员提醒（自动补验后仍缺少有效验证证据）：请核实实际执行结果。";
            if (verifyText && !verifyFailed) summaryTextFinal = verifyText;
          }
        } else if (guardRes.blocked) {
          finalBlockedNotice =
            guardRes.outcome === "failed_check"
              ? "完成守门员提醒：回答宣称已完成/修复，但最后一次检查命令执行失败且未见后续通过验证。"
              : "完成守门员提醒：回答宣称已完成/上线，但工具轨迹中未检测到改动后的有效验证步骤。";
        }

        if (finalBlockedNotice) {
          yield `data: ${JSON.stringify({
            type: "alert",
            level: "warn",
            code: "completion_guard",
            tool: guardTool,
            outcome: guardRes.outcome,
            message: finalBlockedNotice,
          })}\n\n`;
          summaryTextFinal = `${summaryTextFinal}\n\n> ⚠️ ${finalBlockedNotice}`;
        }
      }
    }
    yield `data: ${JSON.stringify({ type: "delta", text: summaryTextFinal })}\n\n`;
  } finally {
    await persist();
  }

  yield `data: ${JSON.stringify({ type: "done", assistant_created_at: assistantCreatedAtFinal, duration_ms: durationMsFinal })}\n\n`;
}

askRuns.resumers["direct_agent"] = (kwargs, ckpt): RunStreamFactory => {
  return (deps, user, signal) =>
    directAgentStream(
      deps,
      user,
      {
        convId: String(kwargs.conv_id ?? kwargs.convId),
        convTitle: typeof kwargs.conv_title === "string" ? kwargs.conv_title : null,
        question: String(kwargs.question ?? ""),
        device: String(kwargs.device ?? ""),
        executionMode: String(kwargs.execution_mode ?? kwargs.executionMode ?? "claude"),
        cwd: typeof kwargs.cwd === "string" ? kwargs.cwd : null,
        sessionId: typeof ckpt.session_id === "string" ? ckpt.session_id : typeof kwargs.session_id === "string" ? kwargs.session_id : null,
        permissionMode: typeof kwargs.permission_mode === "string" ? kwargs.permission_mode : null,
        model: typeof kwargs.model === "string" ? kwargs.model : null,
        effort: typeof kwargs.effort === "string" ? kwargs.effort : null,
        projectId: typeof kwargs.project_id === "string" ? kwargs.project_id : null,
        timeoutSeconds:
          typeof kwargs.timeout_seconds === "number"
            ? kwargs.timeout_seconds
            : typeof kwargs.timeoutSeconds === "number"
              ? kwargs.timeoutSeconds
              : undefined,
        compactedFrom: typeof ckpt.compacted_from === "string" ? ckpt.compacted_from : typeof kwargs.compacted_from === "string" ? kwargs.compacted_from : null,
        checkpoint: ckpt,
        resume: true,
      },
      signal,
    );
};

export async function runResponse(
  deps: Deps,
  convId: string,
  user: UserRow,
  question: string,
  requestId: string | null | undefined,
  factory: RunStreamFactory,
  opts: {
    executionMode?: string | null;
    model?: string | null;
    deviceName?: string | null;
    title?: string | null;
    images?: string[] | null;
    attachments?: ChatAttachment[] | null;
    resume?: { kind: string; kwargs: Record<string, unknown>; checkpoint?: Record<string, unknown> } | null;
    signal?: AbortSignal;
    storeImagesTimeoutMs?: number;
  } = {},
): Promise<Response> {
  let images = opts.images ?? [];
  if (images.length) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      images = await Promise.race([
        storeImages(deps.settings, images),
        new Promise<string[]>((r) => {
          timer = setTimeout(() => r(images), opts.storeImagesTimeoutMs ?? 5000);
        }),
      ]);
    } catch (diagErr) {
      logServerDiagIfUnexpected("ask-stream.runResponse.L1485", diagErr);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  let run;
  try {
    run = await askRuns.start(deps, convId, user, question, factory, {
      requestId: requestId ?? null,
      executionMode: opts.executionMode,
      model: opts.model,
      deviceName: opts.deviceName,
      title: opts.title,
      images,
      attachments: opts.attachments ?? undefined,
      resume: opts.resume,
    });
  } catch (e) {
    if (e instanceof RunConflict) {
      throw new HttpError(409, "这个对话还有任务在运行，请等它结束或先停止");
    }
    throw e;
  }

  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for await (const frame of run.stream(0, opts.signal)) {
          controller.enqueue(encoder.encode(frame));
        }
      } catch (diagErr) {
        logServerDiagIfUnexpected("ask-stream.start.L1517", diagErr);
      } finally {
        try {
          controller.close();
        } catch (diagErr) {
          logServerDiagIfUnexpected("ask-stream.start.L1522", diagErr);
        }
      }
    },
  });

  return new Response(body, {
    status: 200,
    headers: {
      ...SSE_HEADERS,
      "X-Ask-Run-Id": run.runId,
      "X-Ask-Conversation-Id": convId,
    },
  });
}

export { normalizeUuid };
