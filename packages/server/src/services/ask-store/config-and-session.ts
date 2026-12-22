// Conversation configuration inference, concrete device resolution, conversation creation, and session-device reconciliation.
import { randomUUID } from "node:crypto";

import { and, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";

import type { UserRow } from "../../auth/current-user";
import type { Settings } from "../../config";
import { withoutNul, type Db } from "../../db/client";
import { askConversations, deviceTasks, documents, machines, projects } from "../../db/pulled/schema";
import { logServerDiagIfUnexpected } from "../../diag-log";
import { normalizeUuid } from "../../http";
import { asObj as asPlainObj } from "../../utils/common";
import { cleanSessionId, reportedSessionId } from "../agent-ids";
import { resolveMerged, type MachineRow } from "../device-merge";
import { isJunkOrUuidTitle } from "../ingest-service";
import { findMachineByIdOrHash, normalizeDeviceName } from "../user-filter";
import { userMachineIds } from "../visibility";
import {
  ASK_CONV_META_COLUMNS,
  loadConversationTurns,
  TURNS_STORAGE_TABLE,
  type AskConversationMeta,
} from "./turns-table";

export const DEFAULT_TITLE = "新对话";

/** A saved "" model / effort / project / session is a choice (the CLI's own default): only filled when never saved */
const EMPTY_IS_A_CHOICE = new Set(["model", "effort", "project_id", "session_id", "source_device_id"]);
const NO_DEVICE = new Set(["", "auto", "ask_only", "all"]);
const LOCKED_TOPOLOGY_KEYS = ["execution_mode", "project_id", "session_id", "source_device_id", "device_id", "cwd"] as const;

const asObj = (v: unknown): Record<string, unknown> => asPlainObj(v, { parseJsonString: true });

const isConcreteDev = (v: unknown): boolean => typeof v === "string" && Boolean(v.trim()) && !NO_DEVICE.has(v.trim().toLowerCase());
const nonEmptyStr = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/**
 * A conversation that already has turns or a concrete bound session/document keeps its
 * agent, device, code device, project, session, and folder fixed (R-CONFIG-LOCK).
 */
export function isConversationTopologyLocked(conv: {
  messageCount?: number | null;
  config?: unknown;
}): boolean {
  if (Number(conv.messageCount ?? 0) > 0) return true;
  const cfg = asObj(conv.config);
  if (cleanSessionId(cfg.agent_session_id)) return true;
  if (normalizeUuid(typeof cfg.document_id === "string" ? cfg.document_id : null)) return true;
  return false;
}

/**
 * Enforces R-CONFIG-LOCK on server-side conversation updates (PATCH & getOrCreateConversation):
 * - Unlocked conversations (0 turns, no bound session/document) may freely set any field.
 * - Locked conversations still allow model, effort, permission_mode, worktree, compact_mode, title, pinned,
 *   and filling previously missing topology fields (e.g. device_id was empty/"auto", cwd/project_id was empty),
 *   but reject mutating or clearing already-bound device_id, cwd, project_id, execution_mode, source_device_id,
 *   or session_id unless `allowProviderSwitch` is explicitly set (in-thread provider handoff).
 */
export function sanitizeLockedConversationPatch(
  existing: {
    messageCount?: number | null;
    deviceId?: string | null;
    cwd?: string | null;
    config?: unknown;
  },
  incoming: {
    deviceId?: string | null;
    cwd?: string | null;
    configDelta?: Record<string, unknown>;
  },
  opts: { allowProviderSwitch?: boolean } = {},
): {
  deviceId: string | null | undefined;
  cwd: string | null | undefined;
  configDelta: Record<string, unknown>;
  blockedFields: string[];
} {
  const delta = { ...(incoming.configDelta || {}) };
  let nextDeviceId = incoming.deviceId;
  let nextCwd = incoming.cwd;
  const blockedFields: string[] = [];

  if (!isConversationTopologyLocked(existing)) {
    return { deviceId: nextDeviceId, cwd: nextCwd, configDelta: delta, blockedFields };
  }

  const prevCfg = asObj(existing.config);
  const allowSwitch = Boolean(opts.allowProviderSwitch);
  const existingDev = isConcreteDev(existing.deviceId)
    ? nonEmptyStr(existing.deviceId)
    : isConcreteDev(prevCfg.device_id)
      ? nonEmptyStr(prevCfg.device_id)
      : "";
  const existingCwd = nonEmptyStr(existing.cwd) || nonEmptyStr(prevCfg.cwd);
  const existingProj = nonEmptyStr(prevCfg.project_id);
  const existingMode = nonEmptyStr(prevCfg.execution_mode).toLowerCase();
  const existingSourceDev = nonEmptyStr(prevCfg.source_device_id);
  const existingSid = cleanSessionId(prevCfg.session_id) || cleanSessionId(prevCfg.agent_session_id) || "";

  if (!allowSwitch && existingDev) {
    if (nextDeviceId !== undefined && nonEmptyStr(nextDeviceId) !== existingDev) {
      nextDeviceId = undefined;
      blockedFields.push("device_id");
    }
    if ("device_id" in delta && nonEmptyStr(delta.device_id) !== existingDev) {
      delete delta.device_id;
      if (!blockedFields.includes("device_id")) blockedFields.push("device_id");
    }
  }

  if (!allowSwitch && existingCwd) {
    if (nextCwd !== undefined && nonEmptyStr(nextCwd) !== existingCwd) {
      nextCwd = undefined;
      blockedFields.push("cwd");
    }
    if ("cwd" in delta && nonEmptyStr(delta.cwd) !== existingCwd) {
      delete delta.cwd;
      if (!blockedFields.includes("cwd")) blockedFields.push("cwd");
    }
  }

  if (!allowSwitch && existingProj && "project_id" in delta && nonEmptyStr(delta.project_id) !== existingProj) {
    delete delta.project_id;
    blockedFields.push("project_id");
  }

  if (
    !allowSwitch &&
    existingMode &&
    existingMode !== "ai" &&
    "execution_mode" in delta &&
    nonEmptyStr(delta.execution_mode).toLowerCase() !== existingMode
  ) {
    delete delta.execution_mode;
    blockedFields.push("execution_mode");
  }

  if (!allowSwitch && existingSourceDev && "source_device_id" in delta && nonEmptyStr(delta.source_device_id) !== existingSourceDev) {
    delete delta.source_device_id;
    blockedFields.push("source_device_id");
  }

  if (!allowSwitch && existingSid && "session_id" in delta) {
    const incomingSid = nonEmptyStr(delta.session_id);
    if (!incomingSid || incomingSid !== existingSid) {
      delete delta.session_id;
      blockedFields.push("session_id");
    }
  }

  // Strip any camelCase alias for locked keys if blocked
  for (const k of LOCKED_TOPOLOGY_KEYS) {
    if (k === "execution_mode" && blockedFields.includes("execution_mode") && "executionMode" in delta) {
      delete delta.executionMode;
    }
  }

  return { deviceId: nextDeviceId, cwd: nextCwd, configDelta: delta, blockedFields };
}

function isWindowsPath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p.trim());
}

function isPosixPath(p: string): boolean {
  return p.trim().startsWith("/");
}

function machineLooksPosix(name: string | null | undefined): boolean {
  const s = (name || "").toLowerCase();
  return s.includes("darwin") || s.includes("macos") || s.includes("macbook") || s.includes("mac-mini") || s.includes("linux");
}

function machineLooksWindows(name: string | null | undefined): boolean {
  const s = (name || "").toLowerCase();
  if (machineLooksPosix(s)) return false;
  return /\bwindows\b|\bwin32\b|\bwin64\b|desktop-/.test(s);
}

function normalizePathForMatch(p: string | null | undefined): string {
  return (p || "").trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function pathMatchesProject(cwd: string, projSourcePath: string | null | undefined): boolean {
  const normCwd = normalizePathForMatch(cwd);
  const normProj = normalizePathForMatch(projSourcePath);
  if (!normCwd || !normProj) return false;
  return normCwd === normProj || normCwd.startsWith(`${normProj}/`);
}

export const RECONCILE_CACHE_TTL_MS = 30_000;
const MAX_RECONCILE_CACHE_ENTRIES = 2048;
const recentReconcileCache = new Map<string, number>();

function reconcileCacheKey(
  convId: string,
  updatedAt: string | null | undefined,
  deviceId: string | null | undefined,
  cwd: string | null | undefined,
  cfg: Record<string, unknown>,
): string {
  return [
    convId,
    updatedAt ?? "",
    deviceId ?? "",
    cwd ?? "",
    nonEmptyStr(cfg.execution_mode).toLowerCase(),
    nonEmptyStr(cfg.project_id),
    nonEmptyStr(cfg.session_id),
    nonEmptyStr(cfg.agent_session_id),
    nonEmptyStr(cfg.document_id),
    nonEmptyStr(cfg.device_id),
    nonEmptyStr(cfg.cwd),
    nonEmptyStr(cfg.source_device_id),
  ].join("|");
}

function isRecentlyReconciled(key: string, nowMs = Date.now()): boolean {
  const exp = recentReconcileCache.get(key);
  if (exp === undefined) return false;
  if (exp <= nowMs) {
    recentReconcileCache.delete(key);
    return false;
  }
  return true;
}

function markRecentlyReconciled(key: string, nowMs = Date.now()): void {
  recentReconcileCache.delete(key);
  if (recentReconcileCache.size >= MAX_RECONCILE_CACHE_ENTRIES) {
    for (const [k, exp] of recentReconcileCache) {
      if (exp <= nowMs) recentReconcileCache.delete(k);
    }
    while (recentReconcileCache.size >= MAX_RECONCILE_CACHE_ENTRIES) {
      const oldest = recentReconcileCache.keys().next().value;
      if (oldest === undefined) break;
      recentReconcileCache.delete(oldest);
    }
  }
  recentReconcileCache.set(key, nowMs + RECONCILE_CACHE_TTL_MS);
}

export function clearReconcileCacheForTests(): void {
  recentReconcileCache.clear();
}

/**
 * Reconciles a conversation's stored device/project/cwd/session against its authoritative bound
 * session document & device tasks. Repairs historical drift (such as a dirty PATCH clearing
 * session_id or pointing a Mac/filmkit conversation at a Windows/easywork-copilot project)
 * and persists the healed metadata back without touching `updated_at`.
 */
export async function reconcileConversationConfigFromBinding(
  db: Db,
  conv: {
    id: string;
    deviceId: string | null;
    cwd: string | null;
    config: unknown;
    updatedAt?: string | null;
  },
  cfg: Record<string, unknown>,
): Promise<{ deviceId: string | null; cwd: string | null; config: Record<string, unknown>; repaired: boolean }> {
  const incomingKey = reconcileCacheKey(conv.id, conv.updatedAt, conv.deviceId, conv.cwd, cfg);
  if (isRecentlyReconciled(incomingKey)) {
    return { deviceId: conv.deviceId, cwd: conv.cwd, config: { ...cfg }, repaired: false };
  }

  const nextCfg = { ...cfg };
  let nextDev = conv.deviceId;
  let nextCwd = conv.cwd;
  let repaired = false;
  let lookupFailed = false;

  // 1) Heal cleared session_id when authoritative agent_session_id is still present on the same conversation
  const agentSid = cleanSessionId(nextCfg.agent_session_id);
  const curSid = cleanSessionId(nextCfg.session_id);
  if (!curSid && agentSid) {
    nextCfg.session_id = agentSid;
    repaired = true;
  }

  const effectiveSid = cleanSessionId(nextCfg.session_id) || agentSid;
  const docId = normalizeUuid(typeof nextCfg.document_id === "string" ? nextCfg.document_id : null);
  const mode = nonEmptyStr(nextCfg.execution_mode).toLowerCase();
  const expectedTool = MODE_TOOL[mode] || null;

  if (docId || effectiveSid) {
    try {
      const docWhere = docId
        ? eq(documents.id, docId)
        : and(
            ...(expectedTool ? [eq(documents.toolId, expectedTool)] : []),
            or(
              sql`${documents.metadata}->>'session_id' = ${effectiveSid!}`,
              sql`${documents.metadata}->>'cascade_id' = ${effectiveSid!}`,
            ),
          );
      const [docRow] = await db
        .select({
          id: documents.id,
          toolId: documents.toolId,
          projectId: documents.projectId,
          machineId: documents.machineId,
        })
        .from(documents)
        .where(docWhere)
        .orderBy(desc(documents.syncedAt))
        .limit(1);

      // Only reconcile when the bound document belongs to the conversation's own tool (never clobber an explicit cross-tool handoff)
      if (docRow && (!expectedTool || !docRow.toolId || docRow.toolId === expectedTool)) {
        let docMachine: MachineRow | null = null;
        if (docRow.machineId) {
          const [m] = await db.select().from(machines).where(eq(machines.id, docRow.machineId)).limit(1);
          docMachine = await resolveMerged(db, m);
        }
        const docDev = docMachine?.collectorTokenHash || null;
        const deviceWasDrifted = Boolean(docDev && nextDev !== docDev);
        if (deviceWasDrifted && docDev) {
          nextDev = docDev;
          nextCfg.device_id = docDev;
          repaired = true;
        }

        // If cwd is missing or contradicts the bound device's OS (e.g. D:/... on macOS), heal from latest matching device_task
        const curCwd = nonEmptyStr(nextCwd) || nonEmptyStr(nextCfg.cwd);
        const sourceDev = nonEmptyStr(nextCfg.source_device_id);
        const hasRemoteCodeDevice = Boolean(sourceDev && docDev && sourceDev !== docDev);
        const osMismatch =
          !hasRemoteCodeDevice &&
          Boolean(docMachine && curCwd) &&
          ((machineLooksPosix(docMachine?.name) && isWindowsPath(curCwd)) ||
            (machineLooksWindows(docMachine?.name) && isPosixPath(curCwd)));
        if (!curCwd || osMismatch || deviceWasDrifted) {
          const taskConds = [sql`${deviceTasks.payload}->>'conversation_id' = ${conv.id}`];
          if (docDev) taskConds.push(eq(deviceTasks.deviceId, docDev));
          const [taskRow] = await db
            .select({
              cwd: sql<string | null>`${deviceTasks.payload}->>'cwd'`,
            })
            .from(deviceTasks)
            .where(and(...taskConds, sql`coalesce(${deviceTasks.payload}->>'cwd', '') != ''`))
            .orderBy(desc(deviceTasks.createdAt))
            .limit(1);
          const taskCwd = nonEmptyStr(taskRow?.cwd);
          const taskCwdMatchesOs =
            !docMachine ||
            !(
              (machineLooksPosix(docMachine.name) && isWindowsPath(taskCwd)) ||
              (machineLooksWindows(docMachine.name) && isPosixPath(taskCwd))
            );
          if (taskCwd && taskCwdMatchesOs && taskCwd !== curCwd) {
            nextCwd = taskCwd;
            nextCfg.cwd = taskCwd;
            repaired = true;
          }
        }

        // Heal project_id safely: fill when empty, or overwrite only when current project is dangling,
        // belongs to a conflicting tool, was drifted with a wrong device, or contradicts effective cwd
        // while docRow.projectId matches it (avoiding clobbering valid same-tool projects when sync mis-tagged doc.project_id).
        const curProjId = nonEmptyStr(nextCfg.project_id);
        const docProjId = docRow.projectId || "";
        if (docProjId && curProjId !== docProjId) {
          let shouldHealProject = !curProjId;
          if (!shouldHealProject) {
            const curProjUuid = normalizeUuid(curProjId);
            const lookupIds = [docProjId, ...(curProjUuid ? [curProjUuid] : [])];
            const projRows = await db
              .select({ id: projects.id, toolId: projects.toolId, sourcePath: projects.sourcePath })
              .from(projects)
              .where(inArray(projects.id, lookupIds));
            const curProj = curProjUuid ? projRows.find((p) => p.id === curProjUuid) : undefined;
            const docProj = projRows.find((p) => p.id === docProjId);
            const effectiveCwd = nonEmptyStr(nextCwd) || nonEmptyStr(nextCfg.cwd);
            const curMatchesCwd = Boolean(curProj?.sourcePath && effectiveCwd && pathMatchesProject(effectiveCwd, curProj.sourcePath));
            const docMatchesCwd = Boolean(docProj?.sourcePath && effectiveCwd && pathMatchesProject(effectiveCwd, docProj.sourcePath));
            const crossToolConflict = Boolean(expectedTool && curProj?.toolId && curProj.toolId !== expectedTool);
            if (!curProj || crossToolConflict || (deviceWasDrifted && !curMatchesCwd) || (effectiveCwd && !curMatchesCwd && docMatchesCwd)) {
              shouldHealProject = true;
            }
          }
          if (shouldHealProject) {
            nextCfg.project_id = docProjId;
            repaired = true;
          }
        }
      }
    } catch (diagErr) {
      lookupFailed = true;
      logServerDiagIfUnexpected("config-and-session.reconcileConversationConfigFromBinding.lookup", diagErr);
    }
  }

  if (repaired) {
    const dbPatch: Partial<typeof askConversations.$inferInsert> = {
      config: withoutNul(nextCfg),
    };
    if (nextDev !== conv.deviceId) dbPatch.deviceId = nextDev;
    if (nextCwd !== conv.cwd) dbPatch.cwd = nextCwd;
    await db
      .update(askConversations)
      .set(dbPatch)
      .where(eq(askConversations.id, conv.id))
      .catch((diagErr) => {
        logServerDiagIfUnexpected("config-and-session.reconcileConversationConfigFromBinding.persist", diagErr);
      });
  }

  if (!lookupFailed) {
    const settledKey = reconcileCacheKey(conv.id, conv.updatedAt, nextDev, nextCwd, nextCfg);
    markRecentlyReconciled(settledKey);
  }

  return { deviceId: nextDev, cwd: nextCwd, config: nextCfg, repaired };
}

export function inferConversationConfigDetail(
  conv: { deviceId?: string | null; cwd?: string | null; config?: unknown; turns?: unknown },
  sampleTurns?: unknown[] | null,
): [Record<string, unknown>, Record<string, unknown>] {
  const cfg = { ...asObj(conv.config) };
  const turns = (sampleTurns ?? (Array.isArray(conv.turns) ? conv.turns : [])) as Record<string, unknown>[];
  if ((cfg.session_id === undefined || cfg.session_id === null) && !cfg.agent_session_id) {
    for (let i = turns.length - 1; i >= 0; i--) {
      const sid = cleanSessionId(turns[i]?.agent_session_id);
      if (sid) {
        cfg.session_id = sid;
        break;
      }
    }
  }
  if (conv.cwd && !cfg.cwd) cfg.cwd = conv.cwd;

  const existingMode = cfg.execution_mode;
  let modeNeeded = !existingMode || existingMode === "ai";
  if (!modeNeeded && cfg.session_id && (cfg.device_id || conv.deviceId) && (conv.cwd || cfg.cwd)) {
    if (conv.deviceId && !NO_DEVICE.has(conv.deviceId) && (!cfg.device_id || cfg.device_id === "auto")) cfg.device_id = conv.deviceId;
    return [cfg, {}];
  }

  const inferred: Record<string, unknown> = {};
  const lastSaid = [...turns].reverse().find((t) => t && t.role === "assistant" && (t.execution_mode || t.executionMode));
  if (lastSaid && String(lastSaid.execution_mode || lastSaid.executionMode).toLowerCase().trim() === "ai") modeNeeded = false;

  outer: for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    if (!turn || typeof turn !== "object") continue;
    const tMode = String(turn.execution_mode || turn.executionMode || "").toLowerCase().trim();
    if (tMode && tMode !== "ai" && !("execution_mode" in inferred)) inferred.execution_mode = tMode;
    if (turn.model && !("model" in inferred)) inferred.model = String(turn.model);
    if (turn.effort && !("effort" in inferred)) inferred.effort = String(turn.effort);
    const tcs = (Array.isArray(turn.toolCalls) ? turn.toolCalls : Array.isArray(turn.tool_calls) ? turn.tool_calls : []) as unknown[];
    for (let j = tcs.length - 1; j >= 0; j--) {
      const tc = tcs[j];
      if (!tc || typeof tc !== "object") continue;
      const t = tc as Record<string, unknown>;
      const args = asObj(t.args);
      const call = asObj(t.call);
      const res = asObj(t.result);
      const binary = String(args.binary || t.binary || call.binary || res.binary || "").toLowerCase().trim();
      const action = String(res.action || args.action || t.action || call.action || (t.name === "run_on_device" && "command" in args ? "shell" : "") || "").toLowerCase().trim();
      const name = String(t.name || call.name || "").toLowerCase().trim();
      const cmd = String(args.command || args.prompt || t.command || call.command || "").toLowerCase();
      const tcCmd = String(t.command || "").toLowerCase();
      let detected: string | null = null;
      if (binary.includes("claude") || name === "claude" || cmd.includes("[claude") || tcCmd.includes("[claude")) detected = "claude";
      else if (binary.includes("codex") || name === "codex" || cmd.includes("[codex") || tcCmd.includes("[codex")) detected = "codex";
      else if (binary.includes("agy") || binary.includes("antigravity") || name === "antigravity" || cmd.includes("[antigravity") || cmd.includes("[agy")) detected = "antigravity";
      else if (binary.includes("workbuddy") || binary.includes("codebuddy") || name === "workbuddy" || cmd.includes("[workbuddy") || tcCmd.includes("[workbuddy")) detected = "workbuddy";
      else if (binary === "cursor" || binary.includes("cursor-agent") || name === "cursor" || cmd.includes("[cursor") || tcCmd.includes("[cursor")) detected = "cursor";
      else if (binary === "gemini" || binary.includes("gemini-cli") || name === "gemini" || cmd.includes("[gemini") || tcCmd.includes("[gemini")) detected = "gemini";
      else if (binary === "opencode" || binary.includes("opencode") || name === "opencode" || cmd.includes("[opencode") || tcCmd.includes("[opencode")) detected = "opencode";
      else if (binary === "kiro" || binary.includes("kiro") || name === "kiro" || cmd.includes("[kiro") || tcCmd.includes("[kiro")) detected = "kiro";
      else if (binary === "copilot" || binary.includes("copilot") || name === "copilot" || cmd.includes("[copilot") || tcCmd.includes("[copilot")) detected = "copilot";
      else if (action === "shell" || ["bash", "sh", "zsh"].includes(binary) || cmd.includes("[shell")) detected = "shell";
      if (detected && !("execution_mode" in inferred)) inferred.execution_mode = detected;

      const pid = args.project_id || call.project_id || res.project_id;
      if (pid && !("project_id" in inferred)) inferred.project_id = String(pid);
      const sid =
        cleanSessionId(res.session_id, binary) ||
        reportedSessionId(typeof res.stderr === "string" ? res.stderr : null, binary) ||
        cleanSessionId(args.session_id, binary) ||
        cleanSessionId(call.session_id, binary);
      if (sid && !("session_id" in inferred)) inferred.session_id = sid;
      const mod = args.model || call.model;
      if (mod && !("model" in inferred)) inferred.model = String(mod);
      const eff = args.effort || call.effort;
      if (eff && !("effort" in inferred)) inferred.effort = String(eff);
      const tcCwd = args.cwd || call.cwd;
      if (tcCwd && !("cwd" in inferred)) inferred.cwd = String(tcCwd);
      for (const cand of [res.device_id, res.device_name, t.device_name, args.device_id, call.device_name]) {
        if (cand && !NO_DEVICE.has(String(cand).trim())) {
          if (!("device_id" in inferred)) inferred.device_id = String(cand).trim();
          break;
        }
      }
      if (detected && inferred.session_id && inferred.project_id && inferred.device_id) break;
    }
    if (inferred.execution_mode && inferred.session_id && inferred.project_id && inferred.device_id) break outer;
  }

  if (conv.deviceId && !NO_DEVICE.has(conv.deviceId) && (!cfg.device_id || cfg.device_id === "auto")) cfg.device_id = conv.deviceId;
  if (modeNeeded && inferred.execution_mode) cfg.execution_mode = inferred.execution_mode;
  for (const k of ["project_id", "session_id", "model", "effort", "cwd", "device_id"]) {
    const cur = cfg[k];
    if (EMPTY_IS_A_CHOICE.has(k) && cur !== undefined && cur !== null) continue;
    if ((!cur || (k === "device_id" && cur === "auto")) && inferred[k]) cfg[k] = inferred[k];
  }
  return [cfg, inferred];
}

export function inferConversationConfig(
  conv: { deviceId?: string | null; cwd?: string | null; config?: unknown; turns?: unknown },
  sampleTurns?: unknown[] | null,
): Record<string, unknown> {
  return inferConversationConfigDetail(conv, sampleTurns)[0];
}

export async function resolveConcreteDeviceForConv(
  db: Db,
  user: UserRow,
  requestedDevice: string | null | undefined,
  conv?: { deviceId?: string | null; config?: unknown } | null,
): Promise<{ deviceId: string | null; machineId: string | null; deviceName: string | null }> {
  const isAuto = (v: unknown) => !v || ["auto", "cloud", "ask_only", "all"].includes(String(v).trim());
  const convDevice = [conv?.deviceId, (conv?.config as Record<string, unknown> | undefined)?.device_id].find((v) => !isAuto(v));
  const raw = (!isAuto(requestedDevice) ? requestedDevice : convDevice || "") as string;
  const trimmed = String(raw || "").trim();
  if (isAuto(trimmed)) {
    return { deviceId: null, machineId: null, deviceName: null };
  }
  const userMachines = await db
    .select()
    .from(machines)
    .where(and(eq(machines.userId, user.id), eq(machines.isArchived, false)))
    .orderBy(desc(sql`coalesce(${machines.lastHeartbeat}, '1970-01-01'::timestamptz)`));

  const normReq = normalizeDeviceName(trimmed);
  for (const m of userMachines) {
    if (
      m.id === trimmed ||
      m.collectorTokenHash === trimmed ||
      m.name === trimmed ||
      normalizeDeviceName(m.name) === normReq
    ) {
      return { deviceId: m.collectorTokenHash || m.name, machineId: m.id, deviceName: m.name };
    }
  }
  return { deviceId: trimmed, machineId: null, deviceName: trimmed };
}

export async function getOrCreateConversation(
  db: Db,
  user: UserRow,
  opts: {
    conversationId?: string | null;
    title?: string | null;
    deviceId?: string | null;
    cwd?: string | null;
    config?: Record<string, unknown> | null;
    includeTurns?: boolean;
    allowProviderSwitch?: boolean;
  } = {},
): Promise<AskConversationMeta> {
  const cid = normalizeUuid(opts.conversationId);
  if (cid) {
    const [existing] = await db
      .select(ASK_CONV_META_COLUMNS)
      .from(askConversations)
      .where(and(eq(askConversations.id, cid), eq(askConversations.userId, user.id)))
      .limit(1);
    if (existing) {
      const guarded = sanitizeLockedConversationPatch(
        existing,
        {
          deviceId: opts.deviceId ?? undefined,
          cwd: opts.cwd ?? undefined,
          configDelta: opts.config ?? {},
        },
        { allowProviderSwitch: opts.allowProviderSwitch },
      );
      const nextCfg = {
        ...((existing.config && typeof existing.config === "object" ? existing.config : {}) as Record<string, unknown>),
        ...guarded.configDelta,
      };
      const patch: Partial<typeof askConversations.$inferInsert> = {};
      if (guarded.deviceId && guarded.deviceId !== existing.deviceId) patch.deviceId = guarded.deviceId.slice(0, 255);
      if (guarded.cwd && guarded.cwd !== existing.cwd) patch.cwd = guarded.cwd.slice(0, 500);
      if (Object.keys(guarded.configDelta).length) patch.config = withoutNul(nextCfg);
      let row = existing;
      if (Object.keys(patch).length) {
        const [updated] = await db
          .update(askConversations)
          .set(patch)
          .where(eq(askConversations.id, existing.id))
          .returning(ASK_CONV_META_COLUMNS);
        if (updated) row = updated;
      }
      if (opts.includeTurns) {
        const turns = await loadConversationTurns(db, row.id, row.turnsStorage);
        return { ...row, turns };
      }
      return row;
    }
  }

  const rawTitle = (opts.title || "").trim().split("\n")[0]!.slice(0, 80);
  const title = rawTitle && !isJunkOrUuidTitle(rawTitle) ? rawTitle : DEFAULT_TITLE;
  const nowIso = new Date().toISOString();
  const [created] = await db
    .insert(askConversations)
    .values({
      id: cid ?? randomUUID(),
      userId: user.id,
      title,
      turns: [],
      turnsStorage: TURNS_STORAGE_TABLE,
      messageCount: 0,
      deviceId: opts.deviceId?.slice(0, 255) ?? null,
      cwd: opts.cwd?.slice(0, 500) ?? null,
      config: withoutNul(opts.config ?? {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    })
    .returning(ASK_CONV_META_COLUMNS);
  return { ...created!, turns: [] };
}

const MODE_TOOL: Record<string, string> = {
  claude: "claude_code",
  codex: "codex",
  antigravity: "antigravity",
  workbuddy: "workbuddy",
  cursor: "cursor",
  gemini: "gemini",
  opencode: "opencode",
  kiro: "kiro",
  copilot: "copilot",
};
const KNOWN_AGENT_TOOLS = new Set(Object.values(MODE_TOOL));

export async function sessionHome(
  db: Db,
  user: UserRow,
  settings: Settings,
  sessionId: string,
): Promise<[string | null, MachineRow] | null> {
  const mids = await userMachineIds(db, user, settings);
  const conds = [
    isNotNull(documents.machineId),
    or(
      sql`${documents.metadata}->>'session_id' = ${sessionId}`,
      sql`${documents.metadata}->>'cascade_id' = ${sessionId}`,
    ),
  ];
  if (mids !== null) {
    if (!mids.length) return null;
    conds.push(inArray(documents.machineId, mids));
  }
  const [row] = await db
    .select({ toolId: documents.toolId, machineId: documents.machineId })
    .from(documents)
    .where(and(...conds))
    .orderBy(desc(documents.updatedAt))
    .limit(1);
  if (!row?.machineId) return null;
  const [m] = await db.select().from(machines).where(eq(machines.id, row.machineId)).limit(1);
  const live = await resolveMerged(db, m);
  return live ? [row.toolId ?? null, live] : null;
}

export async function reconcileSessionDevice(
  db: Db,
  user: UserRow,
  settings: Settings,
  execMode: string,
  deviceId: string | null | undefined,
  sessionId: string | null | undefined,
  opts: { allowCrossDevice?: boolean } = {},
): Promise<[string | null, string | null]> {
  const tool = MODE_TOOL[execMode];
  const dev = deviceId ?? null;
  const sid = sessionId ?? null;
  if (!sid || !tool) return [sid, dev];
  const home = await sessionHome(db, user, settings, sid);
  if (!home) return [sid, dev];
  const [sessionTool, holder] = home;
  if (sessionTool && KNOWN_AGENT_TOOLS.has(sessionTool) && sessionTool !== tool) {
    return [null, dev];
  }
  if (dev && !["auto", "ask_only", "all"].includes(dev)) {
    if (!opts.allowCrossDevice) {
      const target = await resolveMerged(db, await findMachineByIdOrHash(db, settings, dev, user));
      if (target && target.id !== holder.id) return [null, dev];
    }
    return [sid, dev];
  }
  return [sid, holder.collectorTokenHash || dev];
}

export async function reconcileSession(
  db: Db,
  convId: string,
  sessionId: string | null | undefined,
  binary?: string | null,
): Promise<void> {
  const clean = cleanSessionId(sessionId, binary);
  if (!clean) return;
  const delta = JSON.stringify(withoutNul({ session_id: clean, agent_session_id: clean }));
  await db
    .update(askConversations)
    .set({ config: sql`${askConversations.config} || ${delta}::jsonb` })
    .where(and(eq(askConversations.id, convId), sql`NOT (${askConversations.config} @> ${delta}::jsonb)`));
}
