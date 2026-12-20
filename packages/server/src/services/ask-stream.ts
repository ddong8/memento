// Direct agent SSE streaming facade: 20ms chunk coalescing, session reconciliation & handover resume
// (server/server/services/ask_stream.py).
// Submodules live under `./ask-stream/` (formatting, session-prep, stream-helpers, guard-verify, persistence).
import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import type { UserRow } from "../auth/current-user";
import type { Deps } from "../context";
import { withoutNul } from "../db/client";
import { deviceTasks } from "../db/pulled/schema";
import { logServerDiagIfUnexpected } from "../diag-log";
import { normalizeUuid } from "../http";
import { cleanSessionId } from "./agent-ids";
import { askRuns, type RunStreamFactory } from "./ask-runs";
import { recordStoppedOrphans } from "./ask-store";
import { prepareAgentAttachments, type ChatAttachment } from "./chat-attachments";
import { prepareAgentImages } from "./chat-images";
import { isDetached } from "./detach";
import { detectCrossOsCwdError } from "./device-dirs";
import { deliverTask } from "./device-dispatch";
import type { MachineRow } from "./device-merge";
import { deviceHasFeature } from "./device-reports";
import { guardEnabled } from "./guard-service";
import { dedupeMindResonanceBlocks } from "./mind-resonance-service";
import { createTaskDeadline, deviceEnvBlock, ORPHAN_STOPPED, resolveDeviceForUser, stopOrphanedAgentTasks } from "./orchestrator";
import { getPublishedProfileContent, replyRulesBlock } from "./profile-read";
import { stripHallucinatedSystemMessages } from "./reply-sanitize";
import { wsManager } from "./ws-manager";

import {
  CHUNK_COALESCE_MS,
  cleanStderrNoise,
  formatAskSseFrame,
  formatSummaryText,
  MAX_TASK_EVENTS,
  nextSession,
  SSE_HEADERS,
  stripImagesAndSystemPrompt,
  TRANSIENT_LINE_RE,
  type AskStreamEvent,
} from "./ask-stream/formatting";
import { runDirectGuardAndAutoVerify } from "./ask-stream/guard-verify";
import { buildRawTaskResult, persistDirectAgentRun, runResponse } from "./ask-stream/persistence";
import { buildMindResonanceAppend, buildPreRunNoticeFrames, prepareCrossDeviceSession } from "./ask-stream/session-prep";
import {
  buildDirectRunArgs,
  buildDirectToolCallItem,
  buildResumerOpts,
  createDirectStreamEventState,
  formatDirectTimeoutMessage,
  processDirectStreamEvent,
  rawResultFromTaskRow,
} from "./ask-stream/stream-helpers";

export { cleanStderrNoise, formatAskSseFrame, nextSession, normalizeUuid, runResponse, SSE_HEADERS };
export type { AskStreamEvent };

function cleanAgentSummary(text: string): string {
  if (!text) return "";
  const sanitized = stripHallucinatedSystemMessages(text);
  const lines = sanitized.replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((l) => {
    const trimmed = l.trim();
    return Boolean(trimmed) && !TRANSIENT_LINE_RE.test(trimmed);
  });
  if (start === -1) return sanitized.replace(/\r\n/g, "\n").trim();
  return lines
    .slice(start)
    .filter((l) => !l.trim().startsWith("[STATUS_STILL_RUNNING:"))
    .join("\n")
    .trim();
}

function continuedNote(compactedFrom?: string | null, nextSid?: string | null): string {
  if (!compactedFrom || !nextSid || nextSid === compactedFrom) return "";
  return `\n\n> 🔀 已新开会话 \`${nextSid.slice(0, 8)}\`，接续自 \`${compactedFrom.slice(0, 8)}\`。`;
}

function canCarrySession(home: MachineRow, target: MachineRow, user: UserRow, settings: Deps["settings"], binary: string): boolean {
  if (!home.collectorTokenHash || !wsManager.isOnline(home.collectorTokenHash)) return false;
  const feature =
    binary === "codex" ? "codex_session_sync" : binary === "workbuddy" ? "workbuddy_session_sync" : "session_sync";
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
  let taskId: string | null = typeof ckpt.task_id === "string" ? ckpt.task_id : null;
  const callId = typeof ckpt.call_id === "string" && ckpt.call_id ? ckpt.call_id : `direct_${randomUUID().replaceAll("-", "").slice(0, 8)}`;

  const evState = createDirectStreamEventState({
    sessionId: origSessionId,
    streamedText: typeof ckpt.streamed_text === "string" ? ckpt.streamed_text : "",
    liveEvents: Array.isArray(ckpt.live_events)
      ? (ckpt.live_events as unknown[])
          .filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === "object" && !Array.isArray(e))
          .slice(-MAX_TASK_EVENTS)
          .map((e) => ({ ...e }))
      : [],
    thinkingBuf: Array.isArray(ckpt.thinking)
      ? (ckpt.thinking as unknown[]).filter((t): t is string => typeof t === "string" && t.length > 0)
      : [],
    activeWorktree:
      opts.worktreePath || opts.worktreeBranch
        ? { ...(opts.worktreePath ? { path: opts.worktreePath } : {}), ...(opts.worktreeBranch ? { branch: opts.worktreeBranch } : {}) }
        : null,
  });

  let resultDict: Record<string, unknown> | null = null;
  const extraToolCalls: Record<string, unknown>[] = [];
  let streamError: string | null = null;
  let persisted = false;
  let cancelled = false;
  let detached = false;
  let summaryTextFinal = "";
  let assistantCreatedAtFinal = new Date().toISOString();
  let durationMsFinal = 0;
  let persistedAttachments: ChatAttachment[] | null = opts.attachments?.length ? opts.attachments : null;

  const machine = await resolveDeviceForUser(deps, user, opts.device);
  const deviceId = machine?.collectorTokenHash || machine?.name || opts.device;
  const deviceName = machine?.name || opts.device;

  let compactedFrom: string | null =
    (typeof ckpt.compacted_from === "string" && ckpt.compacted_from) || opts.compactedFrom || null;
  let compactReason: string | null = null;
  let sessionHomeId: string | null = null;
  let agentPrompt = opts.question;
  let parentSessionId: string | null = null;
  let workspace: { source_device_id: string; source_path: string; source_name: string } | null = null;

  if (!opts.resume && action === "agent") {
    const prep = await prepareCrossDeviceSession(deps, user, machine, {
      question: opts.question,
      binary,
      cwd: opts.cwd,
      sourceDeviceId: opts.sourceDeviceId,
      fork: opts.fork,
      compactMode: opts.compactMode,
      compactedFrom,
      sessionId: evState.sessionId,
      canCarry: canCarrySession,
    });
    ({ compactedFrom, compactReason, sessionHomeId, agentPrompt, parentSessionId, workspace } = prep);
    evState.sessionId = prep.sessionId;
  }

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
      if (!opts.fork && !compactedFrom && ran && setOut === (evState.sessionId ?? "")) evState.sessionId = ran;
    }
  }

  const runArgs = buildDirectRunArgs({
    action, deviceId, cwd: opts.cwd, timeoutSeconds: opts.timeoutSeconds, convId: opts.convId,
    question: opts.question, agentPrompt, binary, model: opts.model, effort: opts.effort,
    permissionMode: opts.permissionMode, sessionId: evState.sessionId, sessionHomeId, parentSessionId,
    compactReason, workspace, projectId: opts.projectId, fork: opts.fork,
    worktree: opts.worktree, worktreePath: opts.worktreePath, worktreeBranch: opts.worktreeBranch, convTitle: opts.convTitle,
  });
  const toolCallItem = buildDirectToolCallItem({ ckpt, callId, deviceName, runArgs, action, binary, question: opts.question });
  const buildResultFromRaw = (raw: Record<string, unknown>, fallbackEvents: Record<string, unknown>[]) =>
    buildRawTaskResult({ raw, fallbackEvents, taskId, deviceId, deviceName, action, binary, streamedText: evState.streamedText, sessionId: evState.sessionId, origSessionId });

  const persist = async () => {
    if (persisted || detached) return;
    persisted = true;
    const saved = await persistDirectAgentRun(deps, user, {
      convId: opts.convId, question: opts.question, cwd: opts.cwd, model: opts.model,
      permissionMode: opts.permissionMode, switchedFromMode: opts.switchedFromMode, images: opts.images,
      persistedAttachments, action, binary, deviceId, deviceName, taskId,
      sessionId: evState.sessionId, origSessionId, compactedFrom, userCreatedAt, startedAt,
      cancelled, streamError, streamedText: evState.streamedText, summaryTextFinal, resultDict,
      toolCallItem, extraToolCalls, liveEvents: evState.liveEvents, thinkingBuf: evState.thinkingBuf,
      activeWorktree: evState.activeWorktree, cleanSummary: cleanAgentSummary, formatContinuedNote: continuedNote,
    });
    assistantCreatedAtFinal = saved.assistantCreatedAt;
    durationMsFinal = saved.durationMs;
  };

  try {
    if (!opts.resume) {
      yield `data: ${JSON.stringify({ type: "sources", sources: [] })}\n\n`;
      yield `data: ${JSON.stringify({ type: "tool_call", id: callId, tool_call_id: callId, name: "run_on_device", args: stripImagesAndSystemPrompt(runArgs), device_name: deviceName, call: toolCallItem })}\n\n`;
      for (const frame of buildPreRunNoticeFrames({ callId, deviceName, binary, sessionId: evState.sessionId, origSessionId, compactedFrom, compactReason, orphans })) {
        yield frame;
      }
    }

    if (!settings.remoteExec) {
      streamError = "远程执行未开启（MEMENTO_REMOTE_EXEC=0）";
      summaryTextFinal = `❌ ${streamError}`;
      yield `data: ${JSON.stringify({ type: "delta", text: summaryTextFinal })}\n\n`;
      return;
    }

    if (!opts.resume && !opts.sourceDeviceId && !evState.sessionId && opts.cwd) {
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
      const { resonanceAppend, skipReplyRulesOnResume } =
        action === "agent"
          ? await buildMindResonanceAppend(deps, user, { question: opts.question, cwd: opts.cwd, sessionId: evState.sessionId, convId: opts.convId, binary, liveRules: opts.liveRules })
          : { resonanceAppend: "", skipReplyRulesOnResume: false };

      taskId = randomUUID();
      const timeoutSec = Math.min(86400, Math.max(60, opts.timeoutSeconds ?? (action === "agent" ? 7200 : 60)));
      const agentImages = opts.images?.length
        ? await prepareAgentImages(settings, db, user.id, opts.convId, deviceId, opts.images).catch(() => null)
        : null;
      const agentAttachments = opts.attachments?.length
        ? await prepareAgentAttachments(settings, user, opts.convId, [deviceName, deviceId], opts.attachments).catch(() => null)
        : null;
      if (agentAttachments?.updated.length) persistedAttachments = agentAttachments.updated;

      const envBlock = action === "agent" && !evState.sessionId ? deviceEnvBlock(machine, user, settings) : "";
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
        .values(withoutNul({
          id: taskId, deviceId, machineId: machine?.id ?? null, userId: user.id,
          action, payload, status: "queued", alerts: [], events: [],
          sessionId: evState.sessionId, timeoutSeconds: timeoutSec, createdAt: new Date().toISOString(),
        }))
        .returning();

      streamQ = await wsManager.subscribeTask(taskId);
      const { sent: delivered } = await deliverTask(db, task!, machine, { waitForReconnect: true });
      if (!delivered) {
        await wsManager.unsubscribeTask(taskId);
        streamQ = null;
        streamError = `设备「${deviceName}」当前离线或未连接到服务器。`;
        summaryTextFinal = `❌ ${streamError}`;
        yield `data: ${JSON.stringify({ type: "tool_result", task_id: taskId, tool_call_id: callId, result: { task_id: taskId, device_id: deviceId, device_name: deviceName, action, status: "failed", error: streamError } })}\n\n`;
        yield `data: ${JSON.stringify({ type: "delta", text: summaryTextFinal })}\n\n`;
        return;
      }
    } else {
      streamQ = await wsManager.subscribeTask(taskId);
      const [row] = await db.select().from(deviceTasks).where(eq(deviceTasks.id, taskId)).limit(1);
      if (!row || String(row.userId ?? "") !== String(user.id)) {
        await wsManager.unsubscribeTask(taskId);
        streamQ = null;
        streamError = "要继续跟进的设备任务不存在";
        summaryTextFinal = `❌ ${streamError}`;
        yield `data: ${JSON.stringify({ type: "tool_result", task_id: taskId, tool_call_id: callId, result: { task_id: taskId, device_id: deviceId, device_name: deviceName, action, status: "failed", error: streamError } })}\n\n`;
        yield `data: ${JSON.stringify({ type: "delta", text: summaryTextFinal })}\n\n`;
        return;
      }
      if (row.finishedAt) {
        resultDict = buildResultFromRaw(rawResultFromTaskRow(row), evState.liveEvents);
        await wsManager.unsubscribeTask(taskId);
        streamQ = null;
        yield `data: ${JSON.stringify({ type: "tool_result", task_id: taskId, tool_call_id: callId, result: resultDict })}\n\n`;
      }
    }

    if (!resultDict && streamQ) {
      yield `data: ${JSON.stringify({ type: "task_progress", task_id: taskId, tool_call_id: callId, device_name: deviceName, device_id: deviceId, action, ...(action === "agent" ? { binary } : {}), status: "running" })}\n\n`;
      yield `data: ${JSON.stringify({ type: "checkpoint", data: { task_id: taskId, session_id: evState.sessionId, call_id: callId, call: toolCallItem, action, user_created_at: userCreatedAt, started_at: startedAt / 1000, compacted_from: compactedFrom } })}\n\n`;

      const timeoutMs = (opts.timeoutSeconds && opts.timeoutSeconds > 0 ? opts.timeoutSeconds : action === "agent" ? 7200 : 120) * 1000;
      const deadline = createTaskDeadline({ action, timeoutMs, startedAtMs: startedAt >= Date.UTC(2020, 0, 1) ? startedAt : Date.now() });
      let lastPingAt = Date.now();

      const flushChunk = (): string | null => {
        if (!evState.pendingChunk || !evState.pendingChunk.text) return null;
        const out = `data: ${JSON.stringify({ type: "task_chunk", task_id: taskId, tool_call_id: callId, device_name: deviceName, action, ...(action === "agent" ? { binary } : {}), stream: evState.pendingChunk.stream, text: evState.pendingChunk.text })}\n\n`;
        evState.pendingChunk = null;
        evState.lastChunkFlush = Date.now();
        return out;
      };
      const flushThinking = (): string | null => {
        if (!evState.pendingThinking) return null;
        const out = `data: ${JSON.stringify({ type: "thinking", text: evState.pendingThinking })}\n\n`;
        evState.pendingThinking = "";
        evState.lastThinkingFlush = Date.now();
        return out;
      };

      try {
        while (!deadline.expired()) {
          if (isDetached(signal)) { detached = true; return; }
          if (signal?.aborted) { cancelled = true; await wsManager.sendCancel(deviceId, taskId); return; }
          const remainingMs = deadline.remainingMs();
          if (remainingMs <= 0) break;
          const ev = await streamQ.get(Math.max(20, Math.min(evState.pendingChunk || evState.pendingThinking ? CHUNK_COALESCE_MS : 3000, remainingMs)));
          if (signal?.aborted) {
            if (isDetached(signal)) { detached = true; return; }
            cancelled = true;
            await wsManager.sendCancel(deviceId, taskId);
            return;
          }
          if (!ev) {
            const ft = flushThinking();
            if (ft) yield ft;
            const fc = flushChunk();
            if (fc) yield fc;
            const [fresh] = await db.select().from(deviceTasks).where(eq(deviceTasks.id, taskId)).limit(1);
            if (fresh?.finishedAt) {
              resultDict = buildResultFromRaw(rawResultFromTaskRow(fresh), evState.liveEvents);
              yield `data: ${JSON.stringify({ type: "tool_result", task_id: taskId, tool_call_id: callId, result: resultDict })}\n\n`;
              break;
            }
            if (Date.now() - lastPingAt >= 15_000) {
              lastPingAt = Date.now();
              yield 'data: {"type":"ping"}\n\n';
            }
            continue;
          }

          const step = processDirectStreamEvent(ev, evState, {
            taskId, callId, deviceId, deviceName, action, binary,
            touchDeadline: () => deadline.touch(),
            flushChunk,
            flushThinking,
            buildResultFromRaw,
          });
          for (const frame of step.frames) yield frame;
          if (step.finishedResult) {
            resultDict = step.finishedResult;
            break;
          }
        }
        const tailThink = flushThinking();
        if (tailThink) yield tailThink;
        const tailFlushed = flushChunk();
        if (tailFlushed) yield tailFlushed;
      } finally {
        if (taskId) await wsManager.unsubscribeTask(taskId, { keepClusterClaim: detached });
      }

      if (!resultDict && !cancelled && !detached && !streamError && taskId) {
        const [fresh] = await db.select().from(deviceTasks).where(eq(deviceTasks.id, taskId)).limit(1);
        if (fresh?.finishedAt) {
          resultDict = buildResultFromRaw(rawResultFromTaskRow(fresh), evState.liveEvents);
          yield `data: ${JSON.stringify({ type: "tool_result", task_id: taskId, tool_call_id: callId, result: resultDict })}\n\n`;
        }
      }
      if (!resultDict && !cancelled && !detached && !streamError) {
        streamError = formatDirectTimeoutMessage(action, timeoutMs, deadline.hitWallCap(), deadline.wallCapMs);
        resultDict = buildResultFromRaw({ status: "timeout", stdout: evState.streamedText, error: streamError, session_id: evState.sessionId, events: evState.liveEvents }, evState.liveEvents);
        yield `data: ${JSON.stringify({ type: "tool_result", task_id: taskId, tool_call_id: callId, result: resultDict })}\n\n`;
      }
    }

    const finalSid = nextSession(resultDict, evState.sessionId, origSessionId, binary);
    summaryTextFinal = formatSummaryText(resultDict, streamError, evState.streamedText, action, binary, compactedFrom, finalSid, {
      cleanSummary: cleanAgentSummary,
      formatContinuedNote: continuedNote,
    });
    if (action === "agent" && !cancelled && !detached && guardEnabled(user)) {
      const guardGen = runDirectGuardAndAutoVerify(deps, user, {
        machine, deviceId, deviceName, action, binary, cwd: opts.cwd, timeoutSeconds: opts.timeoutSeconds,
        runArgs, finalSid, summaryText: summaryTextFinal, resultDict, liveEvents: evState.liveEvents,
        streamError, signal, buildResultFromRaw, cleanSummary: cleanAgentSummary, formatContinuedNote: continuedNote,
      });
      for (;;) {
        const step = await guardGen.next();
        if (step.done) {
          summaryTextFinal = step.value.summaryText;
          cancelled = cancelled || step.value.cancelled;
          detached = detached || step.value.detached;
          extraToolCalls.push(...step.value.extraToolCalls);
          if (detached) return;
          break;
        }
        yield step.value;
      }
    }
    yield `data: ${JSON.stringify({ type: "delta", text: summaryTextFinal })}\n\n`;
  } finally {
    await persist();
  }

  yield `data: ${JSON.stringify({ type: "done", assistant_created_at: assistantCreatedAtFinal, duration_ms: durationMsFinal })}\n\n`;
}

askRuns.resumers["direct_agent"] = (kwargs, ckpt): RunStreamFactory => {
  return (deps, user, signal) => directAgentStream(deps, user, buildResumerOpts(kwargs, ckpt), signal);
};
