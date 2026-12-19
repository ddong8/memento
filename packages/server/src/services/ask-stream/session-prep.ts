// Cross-device workspace relay, session continuation preparation, Mind Resonance delta builder & pre-run SSE notices.
import { eq } from "drizzle-orm";

import type { UserRow } from "../../auth/current-user";
import type { Deps } from "../../context";
import { deviceTasks, machines } from "../../db/pulled/schema";
import { logServerDiag, logServerDiagIfUnexpected } from "../../diag-log";
import { pgMs } from "../../pytime";
import { cleanSessionId } from "../agent-ids";
import { resolveMerged, type MachineRow } from "../device-merge";
import {
  DELTA_RESONANCE_BUDGET_CHARS,
  renderMindResonanceMarkdown,
  resolveResonanceBudget,
  resonanceSignature,
  senseResonance,
} from "../mind-resonance-service";
import { buildCompactedContinuation, sessionMachineId } from "../session-compactor";
import { displayDeviceName } from "../task-alerts";
import { findMachineByIdOrHash } from "../user-filter";
import { userMachineIds } from "../visibility";

export interface WorkspaceSpec {
  source_device_id: string;
  source_path: string;
  source_name: string;
}

export async function workspaceSpec(
  deps: Deps,
  user: UserRow,
  targetMachine: MachineRow | null,
  sourceDeviceId: string,
  path: string,
): Promise<WorkspaceSpec | null> {
  const src = await resolveMerged(deps.db, await findMachineByIdOrHash(deps.db, deps.settings, sourceDeviceId, user));
  if (!src?.collectorTokenHash) return null;
  if (targetMachine && targetMachine.id === src.id) return null;
  return {
    source_device_id: src.collectorTokenHash,
    source_path: path,
    source_name: displayDeviceName(src.name || "") || "源设备",
  };
}

export interface CrossDevicePrepResult {
  compactedFrom: string | null;
  effectiveCompact: boolean | null;
  compactReason: string | null;
  sessionHomeId: string | null;
  agentPrompt: string;
  parentSessionId: string | null;
  sessionId: string | null;
  workspace: WorkspaceSpec | null;
}

export async function prepareCrossDeviceSession(
  deps: Deps,
  user: UserRow,
  machine: MachineRow | null,
  opts: {
    question: string;
    binary: string;
    cwd?: string | null;
    sourceDeviceId?: string | null;
    fork?: boolean | null;
    compactMode?: boolean | null;
    compactedFrom: string | null;
    sessionId: string | null;
    canCarry: (home: MachineRow, target: MachineRow, user: UserRow, settings: Deps["settings"], binary: string) => boolean;
  },
): Promise<CrossDevicePrepResult> {
  const { db, settings } = deps;
  const redis = deps.redis();
  let compactedFrom = opts.compactedFrom;
  let effectiveCompact = opts.compactMode ?? null;
  let compactReason: string | null = null;
  let sessionHomeId: string | null = null;
  let agentPrompt = opts.question;
  let parentSessionId: string | null = null;
  let sessionId = opts.sessionId;
  let workspace: WorkspaceSpec | null = null;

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
          if ((opts.binary === "claude" || opts.binary === "codex" || opts.binary === "workbuddy") && opts.canCarry(home, machine, user, settings, opts.binary)) {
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

  return {
    compactedFrom,
    effectiveCompact,
    compactReason,
    sessionHomeId,
    agentPrompt,
    parentSessionId,
    sessionId,
    workspace,
  };
}

export function buildPreRunNoticeFrames(opts: {
  callId: string;
  deviceName: string;
  binary: string;
  sessionId: string | null;
  origSessionId: string | null;
  compactedFrom: string | null;
  compactReason: string | null;
  orphans: (typeof deviceTasks.$inferSelect)[];
}): string[] {
  const frames: string[] = [];
  if (opts.compactedFrom) {
    const note =
      opts.compactReason === "elsewhere"
        ? `\n⚡ [跨设备续接] 原会话 ${opts.compactedFrom.slice(0, 8)} 不在这台设备上，它所在的设备现在取不到（不在线、Memento 版本低于 1.0.118，或不是 Claude Code 的会话）；这次用它的核心记忆快照在这台设备上新开一个会话，之后这个对话都在新会话里原样继续。\n\n`
        : `\n⚡ [瘦身续接] 这次从原会话 ${opts.compactedFrom.slice(0, 8)} 的核心记忆快照新开一个会话接着做，之后这个对话都在新会话里继续，原会话不会再写入。\n\n`;
    frames.push(
      `data: ${JSON.stringify({ type: "task_chunk", task_id: null, tool_call_id: opts.callId, device_name: opts.deviceName, stream: "stdout", text: note })}\n\n`,
    );
  }
  for (const old of opts.orphans) {
    const pl = (old.payload ?? {}) as Record<string, unknown>;
    let asked = String(pl.user_question ?? "").trim().replace(/\n/g, " ");
    asked = asked ? `「${asked.slice(0, 40)}${asked.length > 40 ? "…" : ""}」` : "";
    const began = pgMs(old.dispatchedAt || old.createdAt);
    const mins = began === null ? null : Math.floor((Date.now() - began) / 60_000);
    const since = mins === null ? "" : mins < 1 ? "（刚开始）" : `（${mins} 分钟前开始）`;
    const its = cleanSessionId(old.sessionId, opts.binary) || String(pl.session_id ?? "");
    const then = its && (its === opts.sessionId || its === opts.origSessionId) ? "这次在它的会话里接着执行，它做到的部分智能体都能看到" : "这次重新执行";
    const note = `\n⚡ [接替] 上一次的提问${asked}${since}还在设备上运行，但没有回答在跟进；已先停掉它，${then}。\n\n`;
    frames.push(
      `data: ${JSON.stringify({ type: "task_chunk", task_id: null, tool_call_id: opts.callId, device_name: old.deviceId, stream: "stdout", text: note })}\n\n`,
    );
  }
  return frames;
}

export async function buildMindResonanceAppend(
  deps: Deps,
  user: UserRow,
  opts: {
    question: string;
    cwd?: string | null;
    sessionId: string | null;
    convId: string;
    binary: string;
    liveRules?: string[] | null;
  },
): Promise<{ resonanceAppend: string; skipReplyRulesOnResume: boolean }> {
  const { db, settings } = deps;
  const redis = deps.redis();
  const isStatefulAcp = opts.binary === "agy" || opts.binary.includes("antigravity");
  let resonanceAppend = "";
  let skipReplyRulesOnResume = false;

  try {
    const res = await senseResonance(db, redis, user, {
      query: opts.question,
      project: opts.cwd ?? null,
      action: "agent",
      sessionId: opts.sessionId,
      convId: opts.convId,
      settings,
    });
    const sig = resonanceSignature(res, opts.liveRules);
    const projSig = (opts.cwd || "").trim().toLowerCase();
    const sigKey = `mind_resonance:last_sig:${user.id}:${opts.convId}`;
    let prevSig: { sig?: string; proj?: string } | null = null;
    if (opts.sessionId && redis) {
      const rawPrev = await redis.get(sigKey).catch(() => null);
      if (rawPrev) {
        try {
          prevSig = JSON.parse(rawPrev) as { sig?: string; proj?: string };
        } catch {
          prevSig = null;
        }
      }
    }
    if (opts.sessionId && prevSig?.sig === sig) {
      // Identical Mind Resonance already active in this resumed session -> avoid duplicate context bloat
      resonanceAppend = opts.liveRules?.length
        ? `【当前会话实时纠偏与行为守则】：\n${opts.liveRules.slice(0, 5).map((r) => `- ${r.replace(/^[-* ]+|[-* ]+$/g, "")}`).join("\n")}`
        : "";
      if (isStatefulAcp) skipReplyRulesOnResume = true;
    } else if (opts.sessionId && prevSig?.sig) {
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
    } else if (opts.sessionId && isStatefulAcp) {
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
      await redis.set(sigKey, JSON.stringify({ sig, proj: projSig }), "EX", 6 * 3600).catch((diagErr) => {
        logServerDiagIfUnexpected("ask-stream.directAgentStream.L733", diagErr);
      });
    }
  } catch (diagErr) {
    logServerDiagIfUnexpected("ask-stream.directAgentStream.L735", diagErr, undefined, { ignoreSyntaxError: true });
  }

  return { resonanceAppend, skipReplyRulesOnResume };
}
