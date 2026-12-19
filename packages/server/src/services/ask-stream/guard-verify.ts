// Pre-delivery completion guard & automatic same-session verification turn for direct agent runs.
import { randomUUID } from "node:crypto";

import type { UserRow } from "../../auth/current-user";
import type { Deps } from "../../context";
import { withoutNul } from "../../db/client";
import { deviceTasks } from "../../db/pulled/schema";
import { logServerDiagIfUnexpected } from "../../diag-log";
import { sanitizeToolCallEntry } from "../ask-store";
import { isDetached } from "../detach";
import { deliverTask } from "../device-dispatch";
import type { MachineRow } from "../device-merge";
import {
  buildGuardAutoVerifyPrompt,
  evaluateDirectAgentCompletionGuard,
  recordServerGuardEvent,
  resolveGuardTool,
  shouldTriggerDirectGuardAutoVerify,
} from "../guard-service";
import { createTaskDeadline } from "../orchestrator";
import { wsManager } from "../ws-manager";
import { formatSummaryText, mergeLiveEvent, stripImagesAndSystemPrompt } from "./formatting";

export interface DirectGuardOutcome {
  summaryText: string;
  cancelled: boolean;
  detached: boolean;
  extraToolCalls: Record<string, unknown>[];
}

export async function* runDirectGuardAndAutoVerify(
  deps: Deps,
  user: UserRow,
  opts: {
    machine: MachineRow | null;
    deviceId: string;
    deviceName: string;
    action: "agent" | "shell";
    binary: string;
    cwd?: string | null;
    timeoutSeconds?: number;
    runArgs: Record<string, unknown>;
    finalSid: string | null;
    summaryText: string;
    resultDict: Record<string, unknown> | null;
    liveEvents: Record<string, unknown>[];
    streamError: string | null;
    signal?: AbortSignal;
    buildResultFromRaw: (raw: Record<string, unknown>, fallbackEvents: Record<string, unknown>[]) => Record<string, unknown>;
    cleanSummary?: (text: string) => string;
    formatContinuedNote?: (from?: string | null, next?: string | null) => string;
  },
): AsyncGenerator<string, DirectGuardOutcome, void> {
  const { db } = deps;
  const { machine, deviceId, deviceName, action, binary, runArgs, finalSid, signal } = opts;
  let summaryTextFinal = opts.summaryText;
  let cancelled = false;
  let detached = false;
  const extraToolCalls: Record<string, unknown>[] = [];

  const innerEvents =
    Array.isArray(opts.resultDict?.events) && (opts.resultDict.events as unknown[]).length
      ? (opts.resultDict.events as Record<string, unknown>[])
      : opts.liveEvents;
  const taskFailed = Boolean(opts.streamError || opts.resultDict?.status === "failed" || opts.resultDict?.status === "timeout");
  const guardRes = evaluateDirectAgentCompletionGuard(summaryTextFinal, innerEvents, { taskFailed });
  if (!guardRes) {
    return { summaryText: summaryTextFinal, cancelled, detached, extraToolCalls };
  }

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
            return { summaryText: summaryTextFinal, cancelled, detached, extraToolCalls };
          }
          if (signal?.aborted) {
            cancelled = true;
            await wsManager.sendCancel(deviceId, verifyTaskId).catch((diagErr) => {
              logServerDiagIfUnexpected("ask-stream.directAgentStream.L1280", diagErr);
            });
            break;
          }
          const ev = await verifyQ.get(1000);
          if (signal?.aborted) {
            if (isDetached(signal)) {
              detached = true;
              return { summaryText: summaryTextFinal, cancelled, detached, extraToolCalls };
            }
            cancelled = true;
            await wsManager.sendCancel(deviceId, verifyTaskId).catch((diagErr) => {
              logServerDiagIfUnexpected("ask-stream.directAgentStream.L1290", diagErr);
            });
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
            verifyResultDict = opts.buildResultFromRaw(ev, verifyEvents);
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
      ? formatSummaryText(verifyResultDict, verifyError, verifyStreamedText, action, binary, null, finalSid, {
          cleanSummary: opts.cleanSummary,
          formatContinuedNote: opts.formatContinuedNote,
        })
      : "";
    const combinedEvents = [...innerEvents, ...verifyEvents];
    // A follow-up that silently drops the original claim is not a successful check.
    const recheck = evaluateDirectAgentCompletionGuard([summaryTextFinal, verifyText].join("\n"), combinedEvents, {
      taskFailed: verifyFailed,
      requireEvidence: true,
    });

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
      finalBlockedNotice = verifyError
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

  return { summaryText: summaryTextFinal, cancelled, detached, extraToolCalls };
}
