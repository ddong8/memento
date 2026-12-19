// Conversation configuration inference, concrete device resolution, conversation creation, and session-device reconciliation.
import { randomUUID } from "node:crypto";

import { and, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";

import type { UserRow } from "../../auth/current-user";
import type { Settings } from "../../config";
import { withoutNul, type Db } from "../../db/client";
import { askConversations, documents, machines } from "../../db/pulled/schema";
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

const asObj = (v: unknown): Record<string, unknown> => asPlainObj(v, { parseJsonString: true });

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
      const nextCfg = {
        ...((existing.config && typeof existing.config === "object" ? existing.config : {}) as Record<string, unknown>),
        ...(opts.config || {}),
      };
      const patch: Partial<typeof askConversations.$inferInsert> = {};
      if (opts.deviceId && opts.deviceId !== existing.deviceId) patch.deviceId = opts.deviceId.slice(0, 255);
      if (opts.cwd && opts.cwd !== existing.cwd) patch.cwd = opts.cwd.slice(0, 500);
      if (opts.config && Object.keys(opts.config).length) patch.config = withoutNul(nextCfg);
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
