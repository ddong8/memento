// Completion check (Stop hook) settings, device status & event stats (server/server/services/guard_service.py).
import { and, count, desc, eq, gte, isNull, lt, ne, or, sql } from "drizzle-orm";

import type { UserRow } from "../auth/current-user";
import { withoutNul, type Db } from "../db/client";
import { guardEvents, machines } from "../db/pulled/schema";
import { pgToIso } from "../pytime";
import { profileTargets } from "./profile-targets";

export const CLI_GUARD_TOOLS = ["claude_code", "codex"] as const;
export const GUARD_TOOLS = [
  "claude_code",
  "codex",
  "antigravity",
  "workbuddy",
  "opencode",
  "kiro",
  "gemini",
  "cursor",
  "memento_ask",
] as const;
export const OUTCOMES = ["verified", "no_evidence", "failed_check", "disclosed", "unread"] as const;
export const SETTING = "completion_guard";
export const AUTO_VERIFY_SETTING = "guard_auto_verify";

const GUARD_TOOL_SET = new Set<string>(GUARD_TOOLS);
const OUTCOME_SET = new Set<string>(OUTCOMES);

export function resolveGuardTool(binary?: string | null): (typeof GUARD_TOOLS)[number] {
  const b = (binary || "").trim().toLowerCase();
  if (!b) return "memento_ask";
  if (b === "agy" || b.includes("antigravity")) return "antigravity";
  if (b.includes("claude")) return "claude_code";
  if (b.includes("codex")) return "codex";
  if (b.includes("workbuddy") || b.includes("codebuddy")) return "workbuddy";
  if (b.includes("opencode")) return "opencode";
  if (b.includes("kiro")) return "kiro";
  if (b.includes("gemini")) return "gemini";
  if (b.includes("cursor")) return "cursor";
  return "memento_ask";
}

export function guardEnabled(user: Pick<UserRow, "proactiveSettings">): boolean {
  const s = user.proactiveSettings && typeof user.proactiveSettings === "object" && !Array.isArray(user.proactiveSettings)
    ? (user.proactiveSettings as Record<string, unknown>)
    : {};
  return s[SETTING] !== false;
}

export function guardAutoVerifyEnabled(user: Pick<UserRow, "proactiveSettings">): boolean {
  if (!guardEnabled(user)) return false;
  const s = user.proactiveSettings && typeof user.proactiveSettings === "object" && !Array.isArray(user.proactiveSettings)
    ? (user.proactiveSettings as Record<string, unknown>)
    : {};
  return s[AUTO_VERIFY_SETTING] !== false;
}

export function shouldTriggerDirectGuardAutoVerify(opts: {
  user: Pick<UserRow, "proactiveSettings">;
  guardRes: AskGuardEvaluation | null;
  sessionId: string | null | undefined;
  cancelled?: boolean;
  detached?: boolean;
  taskFailed?: boolean;
  aborted?: boolean;
  alreadyRetried?: boolean;
}): boolean {
  if (!opts.guardRes?.blocked) return false;
  if (!guardAutoVerifyEnabled(opts.user)) return false;
  if (!opts.sessionId || !opts.sessionId.trim()) return false;
  if (opts.cancelled || opts.detached || opts.taskFailed || opts.aborted || opts.alreadyRetried) return false;
  return opts.guardRes.outcome === "no_evidence" || opts.guardRes.outcome === "failed_check";
}

export function buildGuardAutoVerifyPrompt(guardRes: AskGuardEvaluation): string {
  const deployNote = guardRes.deploy
    ? "本次回答提到了部署或上线，请一并核实实际构建、流水线或线上健康检查状态。"
    : "";
  if (guardRes.outcome === "failed_check") {
    const checkHint = guardRes.check ? `（上次失败检查：${guardRes.check.slice(0, 120)}）` : "";
    return (
      `【完成守门员交付前拦截】你刚才的回复宣称已完成/修复，但最后一次验证命令执行失败且未见后续通过验证${checkHint}。` +
      `${deployNote}请立刻定位并修复失败项，重新执行验证命令确认全部通过后再输出最终结论；` +
      `如果受环境限制确实无法验证，请如实说明未验证部分与具体失败原因，不得宣称已完成。`
    );
  }
  return (
    `【完成守门员交付前拦截】你刚才修改了文件或执行了变更并宣称已完成，但工具轨迹中未检测到改动后的有效验证步骤。` +
    `${deployNote}请立刻在当前工作区执行对应的测试、类型检查、构建或接口核验，确认改动实际生效后再输出最终结论；` +
    `如果确实无法在当前环境验证，请如实披露尚未验证，不要宣称已完成。`
  );
}

export function guardTools(user: Pick<UserRow, "proactiveSettings">, machine: { profileTargetsOff?: unknown }): string[] {
  if (!guardEnabled(user)) return [];
  const targets = profileTargets(machine);
  return CLI_GUARD_TOOLS.filter((t) => targets.includes(t));
}

const CLAIM_DONE_RE = /(?:已经?(?:全部)?(?:完成|修好|修复|改完|改好|解决|部署|上线|发布|更新|生效)|全部(?:完成|修好|修复|改完|改好|解决|搞定)|已经好了|\b(?:fixed|resolved|deployed|completed|all done)\b)/i;
const CLAIM_DEPLOY_RE = /(?:部署|上线|发布|发版|滚动更新|pod|k8s|\bdeploy(?:ed|ment)?\b|\breleased\b)/i;
const DISCLOSED_RE = /(?:尚未验证|未(?:经过?|能|做)(?:验证|测试|确认)|未能(?:运行|连接|执行)|失败|报错|受限|无法验证|unverified|not tested|failed to)/i;
const VERIFY_CMD_RE =
  /(?:test|pytest|vitest|tsc|typecheck|lint|build|curl|wget|kubectl\s+(?:-[a-zA-Z0-9_-]+\s+\S+\s+)*(?:get|rollout|logs|describe)|gh\s+run\s+(?:watch|view|list)|git\s+status|health|verify|check|playwright|headless|screenshot)/i;
const MUTATING_TOOL_RE = /(?:edit_file|write_file|replace_file|multi_replace|apply_patch|patch|create_file|delete_file|notebook_edit|str_replace)/i;
const SHELL_TOOL_RE = /(?:run_command|bash|shell|exec|terminal|powershell|cmd)/i;
const MUTATING_SHELL_CMD_RE =
  /(?:git\s+(?:commit|push|tag|merge|rebase)|kubectl\s+(?:-[a-zA-Z0-9_-]+\s+\S+\s+)*(?:apply|patch|delete|rollout|set|scale)|sed\s+-i|perl\s+-pi|rm\s+-|mv\s+|cp\s+|docker\s+(?:build|push)|gh\s+workflow\s+run|npm\s+publish|(?:wrangler|vercel|helm|cf|railway|fly|npm\s+run)\s+deploy|\bdeploy\.sh\b|migrate|\b(?:UPDATE|INSERT\s+INTO|DELETE\s+FROM|DROP\s+TABLE|ALTER\s+TABLE)\b)/i;

export interface AskGuardEvaluation {
  outcome: (typeof OUTCOMES)[number];
  blocked: boolean;
  deploy: boolean;
  claim: string | null;
  check: string | null;
}

/**
 * Evaluate a direct agent run (Antigravity / Codex / WorkBuddy / Claude Code / etc.) against its real inner tool
 * event trace instead of blindly treating `action === "agent"` as verified.
 * Pure read-only Q&A turns with no mutating tools and no failed checks return null (zero false alarms).
 */
export function evaluateDirectAgentCompletionGuard(
  answer: string,
  events: readonly Record<string, unknown>[],
  opts: { taskFailed?: boolean } = {},
): AskGuardEvaluation | null {
  const text = (answer || "").trim();
  const claimMatch = CLAIM_DONE_RE.exec(text);
  if (!claimMatch) return null;

  const toolEvents = (events || []).filter((ev) => {
    if (!ev || typeof ev !== "object") return false;
    const kind = String(ev.kind ?? ev.type ?? "").toLowerCase();
    if (kind === "text" || kind === "text_delta" || kind === "thinking" || kind === "usage" || kind === "session" || kind === "status" || kind === "ping") {
      return false;
    }
    return kind === "tool" || kind === "tool_call" || kind === "tool_result" || Boolean(ev.name || ev.tool);
  });
  if (!toolEvents.length && !opts.taskFailed) return null;

  const deploy = CLAIM_DEPLOY_RE.test(text);
  const claim = text.slice(Math.max(0, claimMatch.index - 20), claimMatch.index + 80).replace(/\s+/g, " ").trim();
  const disclosed = DISCLOSED_RE.test(text);

  let lastMutatingIdx = -1;
  let lastPassingVerifyIdx = -1;
  let lastFailedVerifyIdx = -1;
  let lastCheckDetail: string | null = null;

  for (let i = 0; i < toolEvents.length; i++) {
    const ev = toolEvents[i]!;
    const toolName = String(ev.name ?? ev.tool ?? "").trim();
    const detail = String(ev.detail ?? ev.command ?? ev.input ?? "").trim();
    const status = String(ev.status ?? "").toLowerCase();
    const exitCode = typeof ev.exit_code === "number" ? ev.exit_code : 0;
    const isFailed = status === "failed" || status === "error" || exitCode !== 0;

    const isDirectMutate = MUTATING_TOOL_RE.test(toolName);
    const isShell = SHELL_TOOL_RE.test(toolName);
    const isShellMutate = isShell && MUTATING_SHELL_CMD_RE.test(detail);
    if (isDirectMutate || isShellMutate) {
      lastMutatingIdx = i;
    }

    const isVerify = !isDirectMutate && (VERIFY_CMD_RE.test(detail) || VERIFY_CMD_RE.test(toolName));
    if (isVerify) {
      lastCheckDetail = (detail || toolName).slice(0, 200) || lastCheckDetail;
      if (isFailed) {
        lastFailedVerifyIdx = i;
      } else {
        lastPassingVerifyIdx = i;
      }
    } else if (isFailed && (isShell || isDirectMutate)) {
      lastFailedVerifyIdx = i;
      lastCheckDetail = (detail || toolName).slice(0, 200) || lastCheckDetail;
    }
  }

  // Read-only research/Q&A turn with no edits/mutations and no failures -> do not trigger false alarms
  if (lastMutatingIdx === -1 && lastFailedVerifyIdx === -1 && !opts.taskFailed) {
    return null;
  }

  const hasUnresolvedFailure = Boolean(opts.taskFailed) || (lastFailedVerifyIdx >= 0 && lastFailedVerifyIdx > lastPassingVerifyIdx);
  const hasPassingVerifyAfterEdit =
    lastPassingVerifyIdx >= 0 && (lastMutatingIdx === -1 || lastPassingVerifyIdx > lastMutatingIdx);

  if (hasUnresolvedFailure) {
    return {
      outcome: disclosed ? "disclosed" : "failed_check",
      blocked: !disclosed,
      deploy,
      claim,
      check: lastCheckDetail,
    };
  }
  if (!hasPassingVerifyAfterEdit) {
    return {
      outcome: disclosed ? "disclosed" : "no_evidence",
      blocked: !disclosed,
      deploy,
      claim,
      check: lastCheckDetail,
    };
  }
  return {
    outcome: "verified",
    blocked: false,
    deploy,
    claim,
    check: lastCheckDetail,
  };
}

export function evaluateAskCompletionGuard(
  answer: string,
  toolCalls: readonly { name?: unknown; args?: unknown; status?: unknown; result?: unknown }[],
): AskGuardEvaluation | null {
  const text = (answer || "").trim();
  const claimMatch = CLAIM_DONE_RE.exec(text);
  if (!claimMatch) return null;

  const execCalls = toolCalls.filter((c) => c.name === "run_on_device");
  if (!execCalls.length) return null;

  const deploy = CLAIM_DEPLOY_RE.test(text);
  const claim = text.slice(Math.max(0, claimMatch.index - 20), claimMatch.index + 80).replace(/\s+/g, " ").trim();
  const disclosed = DISCLOSED_RE.test(text);

  const failedCalls = execCalls.filter((c) => {
    const res = c.result && typeof c.result === "object" ? (c.result as Record<string, unknown>) : {};
    const exitCode = typeof res.exit_code === "number" ? res.exit_code : 0;
    return c.status === "failed" || res.status === "failed" || res.status === "timeout" || exitCode !== 0;
  });

  const lastExec = execCalls[execCalls.length - 1]!;
  const lastArgs = lastExec.args && typeof lastExec.args === "object" ? (lastExec.args as Record<string, unknown>) : {};
  const lastCmd = String(lastArgs.command ?? lastArgs.prompt ?? "");
  const hasVerifyCall = execCalls.some((c) => {
    const a = c.args && typeof c.args === "object" ? (c.args as Record<string, unknown>) : {};
    const cmd = String(a.command ?? a.prompt ?? "");
    const res = c.result && typeof c.result === "object" ? (c.result as Record<string, unknown>) : {};
    const ok = c.status !== "failed" && res.status !== "failed" && (typeof res.exit_code !== "number" || res.exit_code === 0);
    return ok && (VERIFY_CMD_RE.test(cmd) || a.action === "agent");
  });

  if (failedCalls.length && !hasVerifyCall) {
    return {
      outcome: disclosed ? "disclosed" : "failed_check",
      blocked: !disclosed,
      deploy,
      claim,
      check: lastCmd.slice(0, 200) || null,
    };
  }
  if (!hasVerifyCall) {
    return {
      outcome: disclosed ? "disclosed" : "no_evidence",
      blocked: !disclosed,
      deploy,
      claim,
      check: lastCmd.slice(0, 200) || null,
    };
  }
  return {
    outcome: "verified",
    blocked: false,
    deploy,
    claim,
    check: lastCmd.slice(0, 200) || null,
  };
}

export async function recordServerGuardEvent(
  db: Db,
  userId: string,
  ev: {
    tool?: (typeof GUARD_TOOLS)[number];
    sessionId?: string | null;
    outcome: (typeof OUTCOMES)[number];
    blocked: boolean;
    followup?: boolean;
    deploy?: boolean;
    claim?: string | null;
    check?: string | null;
    cwd?: string | null;
  },
): Promise<void> {
  try {
    await db.insert(guardEvents).values(
      withoutNul({
        userId,
        machineId: null,
        tool: ev.tool ?? "memento_ask",
        sessionId: cleanText(ev.sessionId, 100),
        outcome: ev.outcome,
        blocked: ev.blocked,
        followup: Boolean(ev.followup),
        deploy: Boolean(ev.deploy),
        claim: cleanText(ev.claim, 200),
        check: cleanText(ev.check, 200),
        cwd: cleanText(ev.cwd, 300),
        saidAt: new Date().toISOString(),
      }),
    );
  } catch {
    /* non-blocking */
  }
}

function parseAt(raw: unknown): string {
  const nowMs = Date.now();
  if (typeof raw === "string") {
    const normalized = raw.replace("Z", "+00:00");
    const ms = Date.parse(normalized);
    if (Number.isFinite(ms) && ms >= nowMs - 30 * 86400_000 && ms <= nowMs + 10 * 60_000) {
      return new Date(ms).toISOString();
    }
  }
  return new Date(nowMs).toISOString();
}

function cleanText(raw: unknown, limit: number): string | null {
  if (raw == null) return null;
  const s = String(raw).trim();
  return s ? [...s].slice(0, limit).join("") : null;
}

export function buildEventRows(
  userId: string,
  machineId: string,
  events: Record<string, unknown>[],
): (typeof guardEvents.$inferInsert)[] {
  const rows: (typeof guardEvents.$inferInsert)[] = [];
  for (const e of events.slice(0, 50)) {
    const tool = String(e?.tool ?? "");
    const outcome = String(e?.outcome ?? "");
    if (!GUARD_TOOL_SET.has(tool) || !OUTCOME_SET.has(outcome)) continue;
    rows.push(
      withoutNul({
        userId,
        machineId,
        tool,
        sessionId: cleanText(e.session_id, 100),
        outcome,
        blocked: Boolean(e.blocked),
        followup: Boolean(e.followup),
        deploy: Boolean(e.deploy),
        claim: cleanText(e.claim, 200),
        check: cleanText(e.check, 200),
        cwd: cleanText(e.cwd, 300),
        saidAt: parseAt(e.at),
      }),
    );
  }
  return rows;
}

export function mergeGuardStatus(
  currentStatus: unknown,
  results: Record<string, unknown>,
): Record<string, unknown> {
  const status =
    currentStatus && typeof currentStatus === "object" && !Array.isArray(currentStatus)
      ? { ...(currentStatus as Record<string, unknown>) }
      : {};
  const filtered: Record<string, string> = {};
  for (const [k, v] of Object.entries(results || {})) {
    if (GUARD_TOOL_SET.has(k) || k === "codex_trust") {
      filtered[k] = String(v ?? "").slice(0, 200);
    }
  }
  status.guards = {
    results: filtered,
    reported_at: new Date().toISOString().replace("Z", "+00:00"),
  };
  return status;
}

export async function guardStats(db: Db, userId: string, sinceIso: string, untilIso?: string | null) {
  const conds = [
    eq(guardEvents.userId, userId),
    gte(guardEvents.saidAt, sinceIso),
    ne(guardEvents.outcome, "unread"),
  ];
  if (untilIso) conds.push(lt(guardEvents.saidAt, untilIso));
  const [r] = await db
    .select({
      claims: sql<number>`count(*) filter (where ${guardEvents.followup} is false)`.mapWith(Number),
      verified: sql<number>`count(*) filter (where ${guardEvents.followup} is false and ${guardEvents.outcome} = 'verified')`.mapWith(Number),
      disclosed: sql<number>`count(*) filter (where ${guardEvents.followup} is false and ${guardEvents.outcome} = 'disclosed')`.mapWith(Number),
      blocked: sql<number>`count(*) filter (where ${guardEvents.followup} is false and ${guardEvents.blocked} is true)`.mapWith(Number),
      followups: sql<number>`count(*) filter (where ${guardEvents.followup} is true)`.mapWith(Number),
      checkedAfter: sql<number>`count(*) filter (where ${guardEvents.followup} is true and ${guardEvents.outcome} = 'verified')`.mapWith(Number),
      disclosedAfter: sql<number>`count(*) filter (where ${guardEvents.followup} is true and ${guardEvents.outcome} = 'disclosed')`.mapWith(Number),
      deployClaims: sql<number>`count(*) filter (where ${guardEvents.followup} is false and ${guardEvents.deploy} is true)`.mapWith(Number),
    })
    .from(guardEvents)
    .where(and(...conds));
  const claims = r?.claims || 0;
  const blocked = r?.blocked || 0;
  return {
    claims,
    verified: r?.verified || 0,
    disclosed: r?.disclosed || 0,
    blocked,
    followups: r?.followups || 0,
    checked_after: r?.checkedAfter || 0,
    disclosed_after: r?.disclosedAfter || 0,
    deploy_claims: r?.deployClaims || 0,
    unchecked_rate: claims ? Math.round((blocked / claims) * 1000) / 1000 : null,
  };
}

export async function guardOverview(db: Db, user: UserRow, days = 30) {
  const sinceIso = new Date(Date.now() - days * 86400_000).toISOString();
  const machineRows = await db
    .select()
    .from(machines)
    .where(and(eq(machines.userId, user.id), isNull(machines.mergedInto), eq(machines.isArchived, false)))
    .orderBy(sql`${machines.lastHeartbeat} DESC NULLS LAST`);

  const devices: Record<string, unknown>[] = [];
  const names = new Map<string, string>();
  for (const m of machineRows) {
    names.set(m.id, m.name);
    const pStatus = m.profileStatus && typeof m.profileStatus === "object" ? (m.profileStatus as Record<string, unknown>) : {};
    const gStatus = pStatus.guards && typeof pStatus.guards === "object" ? (pStatus.guards as Record<string, unknown>) : {};
    const tools = CLI_GUARD_TOOLS.filter((t) => profileTargets(m).includes(t));
    if (!tools.length && !Object.keys(gStatus).length) continue;
    devices.push({
      id: m.id,
      name: m.name,
      tools,
      results: (gStatus.results as Record<string, unknown>) || {},
      reported_at: gStatus.reported_at ?? null,
    });
  }

  const perToolRows = await db
    .select({ tool: guardEvents.tool, n: count() })
    .from(guardEvents)
    .where(and(eq(guardEvents.userId, user.id), gte(guardEvents.saidAt, sinceIso), eq(guardEvents.followup, false)))
    .groupBy(guardEvents.tool);
  const perTool: Record<string, number> = {};
  for (const r of perToolRows) perTool[r.tool] = Number(r.n);

  const recentRows = await db
    .select()
    .from(guardEvents)
    .where(
      and(
        eq(guardEvents.userId, user.id),
        gte(guardEvents.saidAt, sinceIso),
        or(eq(guardEvents.blocked, true), eq(guardEvents.followup, true)),
      ),
    )
    .orderBy(desc(guardEvents.saidAt))
    .limit(20);

  return {
    enabled: guardEnabled(user),
    auto_verify_enabled: guardAutoVerifyEnabled(user),
    tools: [...CLI_GUARD_TOOLS],
    server_tools: [...GUARD_TOOLS],
    days,
    devices,
    stats: { ...(await guardStats(db, user.id, sinceIso)), per_tool: perTool },
    recent: recentRows.map((e) => ({
      tool: e.tool,
      device: e.machineId ? (names.get(e.machineId) ?? null) : null,
      outcome: e.outcome,
      blocked: e.blocked,
      followup: e.followup,
      deploy: e.deploy,
      claim: e.claim,
      check: e.check,
      cwd: e.cwd,
      at: pgToIso(e.saidAt),
    })),
  };
}
