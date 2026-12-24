// Ask conversation CRUD, ETag 304 pagination, ensure-by-session, compact & cross-agent handoff
// (server/server/api/ask_conversations.py).
import { createHash, randomUUID } from "node:crypto";

import { and, asc, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { Hono } from "hono";

import { currentUser, type UserRow } from "../auth/current-user";
import { cacheDeletePrefix, cacheGet, cacheSet } from "../cache";
import type { AppEnv, Deps } from "../context";
import { withoutNul, type Db } from "../db/client";
import { askConversations, askConversationTurns, conversationMessages, deviceTasks, documents, machines, projects, storageObjectRefs } from "../db/pulled/schema";
import { HttpError, normalizeUuid, parseJsonObject, queryInt } from "../http";
import { pgToIso } from "../pytime";
import { askRuns } from "../services/ask-runs";
import {
  ASK_CONV_META_COLUMNS,
  ensureTurnsInTableTx,
  getOrCreateConversation,
  inferConversationConfig,
  loadConversationTurns,
  reconcileConversationConfigFromBinding,
  recoverOrphanedTasksForConv,
  resolveConcreteDeviceForConv,
  sanitizeLockedConversationPatch,
  sanitizeTurnsForResponse,
  sessionHome,
  sliceTurns,
  storedTurnCount,
  tailTurns,
  truncateConversationTurnsTx,
  turnCount,
  TURNS_STORAGE_TABLE,
} from "../services/ask-store";
import { enqueueCommand } from "./devices";
import { resolveMerged } from "../services/device-merge";
import { isInvalidProjectName, isJunkOrUuidTitle } from "../services/ingest-service";
import { askTurnsMediaRefPredicateForColumn } from "../services/media-ref-lookup";
import { buildAiContextStats, compactAiConversation, type CompactState, type HistoryTurn } from "../services/orchestrator-context";
import { messagesToTurns, syncQuietly } from "../services/session-timeline";
import { publishEvent } from "../services/sse";
import { cleanupConversationMedia, mediaUrlEpoch } from "../services/storage";
import { findMachineByIdOrHash } from "../services/user-filter";
import { seesAll, userMachineIds } from "../services/visibility";
import { wsManager } from "../services/ws-manager";
import { matchesEtag } from "../utils/common";
import { restoreCheckpointOnDevice } from "./git-review";
import { logServerDiagIfUnexpected } from "../diag-log";

export const CHECKPOINT_CONFIG_KEY = "_ai_compact";

const DOC_FALLBACK_TURNS_TTL_MS = 120_000;
const DOC_FALLBACK_TURNS_MAX = 24;
type DocFallbackEntry = {
  turns: ReturnType<typeof sanitizeTurnsForResponse>;
  convDev: string | null;
  projTitle: string | null;
  expiresAt: number;
};
const docFallbackTurnsByDb = new WeakMap<object, Map<string, DocFallbackEntry>>();

function readDocFallbackCache(db: Db, key: string): DocFallbackEntry | null {
  if (!db || typeof db !== "object") return null;
  const map = docFallbackTurnsByDb.get(db as unknown as object);
  if (!map) return null;
  const hit = map.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    map.delete(key);
    return null;
  }
  map.delete(key);
  map.set(key, hit);
  return hit;
}

function writeDocFallbackCache(db: Db, key: string, entry: DocFallbackEntry): void {
  if (!db || typeof db !== "object") return;
  const dbKey = db as unknown as object;
  let map = docFallbackTurnsByDb.get(dbKey);
  if (!map) {
    map = new Map();
    docFallbackTurnsByDb.set(dbKey, map);
  }
  const now = Date.now();
  map.delete(key);
  if (map.size >= DOC_FALLBACK_TURNS_MAX) {
    for (const [k, v] of map) {
      if (v.expiresAt <= now) map.delete(k);
    }
    while (map.size >= DOC_FALLBACK_TURNS_MAX) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  map.set(key, entry);
}

const HANDOFF_MODES: Record<string, string> = {
  ai: "AI 编排",
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  workbuddy: "WorkBuddy",
  opencode: "OpenCode",
  gemini: "Gemini CLI",
  cursor: "Cursor",
  kiro: "Kiro",
  copilot: "Copilot CLI",
};

function convEtag(
  convId: string,
  updatedAtIso: string | null,
  totalTurns: number,
  limit: number,
  before: number | null,
  device: string | null,
  pinned = false,
): string {
  const page = before === null ? `${limit}` : `${limit}:${before}`;
  const seed = `v6:${convId}:${updatedAtIso || ""}:${totalTurns}:${page}:${device || ""}:${pinned ? 1 : 0}:${mediaUrlEpoch()}`;
  return `"${createHash("sha1").update(seed, "utf8").digest("hex")}"`;
}

/** RFC 9110 weak ETag comparison: handles gzip-weakened `W/"..."` and comma-separated `If-None-Match` lists. */
export const etagMatches = matchesEtag;

export async function bustConvList(deps: Deps, userId: string): Promise<void> {
  await cacheDeletePrefix(deps.redis(), `ask_conv_list:${userId}:`).catch((diagErr) => { logServerDiagIfUnexpected("ask-conversations.bustConvList.L79", diagErr); });
}

function cleanSourcePath(raw: string | null | undefined): string {
  const p = (raw || "").trim().replaceAll("\\", "/").replace(/\/+$/, "");
  return p;
}

function cleanMachName(name: string | null | undefined): string {
  return (name || "").replace(/\s*\([^)]*\)\s*$/, "").replace(/\.local$/, "").trim();
}

async function getProjectAndMachineMaps(deps: Deps, user: UserRow) {
  const allVisible = seesAll(user, deps.settings);
  const cacheKey = `ask_conv_maps:${user.id}:${allVisible ? "all" : "own"}`;
  const cached = (await cacheGet(deps.redis(), cacheKey)) as Record<string, unknown> | null;
  if (cached && typeof cached === "object") {
    return {
      projIdMap: (cached.proj_id_map ?? {}) as Record<string, string>,
      projSlugMap: (cached.proj_slug_map ?? {}) as Record<string, string>,
      projSlugToId: (cached.proj_slug_to_id ?? {}) as Record<string, string>,
      projPathMap: (cached.proj_path_map ?? {}) as Record<string, [string, string]>,
      machMap: (cached.mach_map ?? {}) as Record<string, string>,
      machRowsSummary: (cached.mach_rows_summary ?? []) as { id: string; name: string; clean_name: string }[],
    };
  }

  const machRows = await deps.db
    .select({ id: machines.id, name: machines.name, collectorTokenHash: machines.collectorTokenHash })
    .from(machines)
    .where(eq(machines.userId, user.id));

  let projRows: { id: string; title: string; slug: string; sourcePath: string | null }[];
  if (allVisible) {
    projRows = await deps.db
      .select({ id: projects.id, title: projects.title, slug: projects.slug, sourcePath: projects.sourcePath })
      .from(projects);
  } else {
    const mids = machRows.map((m) => m.id);
    if (mids.length) {
      const visiblePids = (
        await deps.db
          .selectDistinct({ projectId: documents.projectId })
          .from(documents)
          .where(and(inArray(documents.machineId, mids), isNotNull(documents.projectId)))
      )
        .map((r) => r.projectId)
        .filter((x): x is string => Boolean(x));
      projRows = visiblePids.length
        ? await deps.db
            .select({ id: projects.id, title: projects.title, slug: projects.slug, sourcePath: projects.sourcePath })
            .from(projects)
            .where(or(inArray(projects.id, visiblePids), eq(projects.visibility, "public")))
        : await deps.db
            .select({ id: projects.id, title: projects.title, slug: projects.slug, sourcePath: projects.sourcePath })
            .from(projects)
            .where(eq(projects.visibility, "public"));
    } else {
      projRows = await deps.db
        .select({ id: projects.id, title: projects.title, slug: projects.slug, sourcePath: projects.sourcePath })
        .from(projects)
        .where(eq(projects.visibility, "public"));
    }
  }

  const projIdMap: Record<string, string> = {};
  const projSlugMap: Record<string, string> = {};
  const projSlugToId: Record<string, string> = {};
  const projPathMap: Record<string, [string, string]> = {};
  for (const p of projRows) {
    projIdMap[p.id] = p.title;
    const slugLow = (p.slug || "").toLowerCase();
    const leaf = slugLow.split("/").pop() || slugLow;
    if (slugLow) {
      projSlugMap[slugLow] = p.title;
      projSlugToId[slugLow] = p.id;
    }
    if (leaf) {
      projSlugMap[leaf] = p.title;
      projSlugToId[leaf] = p.id;
    }
    const sp = cleanSourcePath(p.sourcePath);
    if (sp) projPathMap[sp.toLowerCase()] = [p.id, p.title];
  }

  const machMap: Record<string, string> = {};
  const machRowsSummary: { id: string; name: string; clean_name: string }[] = [];
  for (const m of machRows) {
    const clean = cleanMachName(m.name);
    machMap[m.id] = clean;
    if (m.collectorTokenHash) machMap[m.collectorTokenHash] = clean;
    if (m.name) machMap[m.name] = clean;
    if (clean) machMap[clean] = clean;
    machRowsSummary.push({ id: m.id, name: m.name, clean_name: clean });
  }

  await cacheSet(
    deps.redis(),
    cacheKey,
    {
      proj_id_map: projIdMap,
      proj_slug_map: projSlugMap,
      proj_slug_to_id: projSlugToId,
      proj_path_map: projPathMap,
      mach_map: machMap,
      mach_rows_summary: machRowsSummary,
    },
    30,
  ).catch((diagErr) => { logServerDiagIfUnexpected("ask-conversations.getProjectAndMachineMaps.L175", diagErr); });

  return { projIdMap, projSlugMap, projSlugToId, projPathMap, machMap, machRowsSummary };
}

async function lookupProjectTitle(db: Db, projectId: unknown): Promise<string | null> {
  const pid = normalizeUuid(typeof projectId === "string" ? projectId : null);
  if (!pid) return null;
  const [p] = await db.select({ title: projects.title }).from(projects).where(eq(projects.id, pid)).limit(1);
  return p?.title ?? null;
}

async function resolveProjectTitleWithMap(
  db: Db,
  projectId: unknown,
  projIdMap: Record<string, string>,
): Promise<string | null> {
  const pid = normalizeUuid(typeof projectId === "string" ? projectId : null);
  if (!pid) return null;
  if (pid in projIdMap) return projIdMap[pid] ?? null;
  return lookupProjectTitle(db, pid);
}

function normalizePermissionMode(mode: string | null | undefined): string {
  const m = (mode || "full").trim().toLowerCase();
  return ["full", "default", "plan", "safe", "readonly", "accept_edits"].includes(m) ? m : "full";
}

function resolveFriendlyDeviceName(
  rawDev: string | null | undefined,
  cfg: Record<string, unknown>,
  effectiveCwd: string,
  machMap: Record<string, string>,
  machRowsSummary: { name: string; clean_name: string }[],
): string | null {
  let name: string | null = null;
  if (rawDev && !["auto", "ask_only", "all"].includes(rawDev)) {
    if (rawDev in machMap) name = machMap[rawDev]!;
    else if (typeof cfg.device_name === "string" && cfg.device_name && !["memento-", "memento"].includes(cfg.device_name)) name = cfg.device_name;
    else if (rawDev.startsWith("memento-")) {
      const clipped = rawDev.replace("memento-", "").slice(0, 8);
      if (clipped && !["memento-", "memento"].includes(clipped)) name = clipped;
    } else if (!/^[0-9a-fA-F-]{36}$/.test(rawDev)) {
      name = rawDev;
    }
  }
  if (!name && effectiveCwd) {
    const cwdLower = effectiveCwd.toLowerCase();
    const isWin = /^[a-z]:/.test(cwdLower) || effectiveCwd.includes("\\");
    for (const m of machRowsSummary) {
      const mn = m.name.toLowerCase();
      if (isWin && (mn.includes("windows") || mn.includes("desktop"))) {
        name = m.clean_name;
        break;
      }
      if (!isWin && (mn.includes("mac") || mn.includes("darwin") || mn.includes("linux"))) {
        name = m.clean_name;
        break;
      }
    }
  }
  if (!name || name === "memento-" || name === "memento") return null;
  return name;
}

function buildHandoffPrompt(opts: {
  srcTitle: string;
  srcMode: string;
  cwd: string;
  turns: HistoryTurn[];
  instruction?: string | null;
  maxRecentTurns: number;
}): string {
  const modeLabel = HANDOFF_MODES[opts.srcMode] ?? opts.srcMode;
  const lines = [
    "【跨智能体任务移交】",
    `1) 来源会话：《${opts.srcTitle}》（原执行模式：${modeLabel}）`,
  ];
  if (opts.cwd) lines.push(`2) 工作目录：${opts.cwd}`);
  const recent = opts.turns.slice(-opts.maxRecentTurns);
  if (recent.length) {
    lines.push("", `【前序对话关键脉络（最近 ${recent.length} 轮）】`);
    recent.forEach((t, i) => {
      const who = t.role === "assistant" ? "智能体" : "用户";
      const body = String(t.content || "").trim();
      const clipped = body.length > 1500 ? `${body.slice(0, 1500)}…（已截断，原文共 ${body.length} 字）` : body;
      lines.push(`${i + 1}) ${who}：${clipped}`);
    });
  }
  lines.push("");
  if (opts.instruction?.trim()) {
    lines.push("【移交后的下一步指令】", opts.instruction.trim());
  } else {
    lines.push("请先基于上述前序脉络快速核对当前工作区代码改动（可用 git status / git diff），然后无缝接续推进未完成的工作。");
  }
  return lines.join("\n");
}

async function findSessionConversation(db: Db, user: UserRow, sessionId: string): Promise<string | null> {
  const owned = eq(askConversations.userId, user.id);
  const [bound] = await db
    .select({ id: askConversations.id })
    .from(askConversations)
    .where(and(owned, sql`${askConversations.config}->>'session_id' = ${sessionId}`))
    .orderBy(desc(askConversations.updatedAt))
    .limit(1);
  if (bound) return bound.id;
  const [origin] = await db
    .select({ id: askConversations.id })
    .from(askConversations)
    .where(and(owned, sql`${askConversations.config}->>'origin_session_id' = ${sessionId}`, eq(askConversations.messageCount, 0)))
    .orderBy(desc(askConversations.updatedAt))
    .limit(1);
  return origin?.id ?? null;
}

export const askConversationRoutes = new Hono<AppEnv>();

askConversationRoutes.get("/conversations", async (c) => {
  const deps = c.get("deps");
  const user = await currentUser(c);
  const deviceId = c.req.query("device_id") || null;
  const limit = queryInt(c, "limit", 500, { ge: 1, le: 500 });
  const offset = queryInt(c, "offset", 0, { ge: 0, le: 100_000 });

  const cacheKey = `ask_conv_list:${user.id}:${deviceId || "all"}:${limit}:${offset}`;
  const cached = await cacheGet(deps.redis(), cacheKey);
  if (cached !== null) return c.json(cached);

  const conds = [eq(askConversations.userId, user.id)];
  if (deviceId && !["auto", "ask_only", "all"].includes(deviceId)) {
    const target = await findMachineByIdOrHash(deps.db, deps.settings, deviceId, user);
    const matchVals = new Set<string>([deviceId]);
    if (target) {
      matchVals.add(target.id);
      if (target.collectorTokenHash) matchVals.add(target.collectorTokenHash);
      if (target.name) matchVals.add(target.name);
      const cn = cleanMachName(target.name);
      if (cn) matchVals.add(cn);
      const merged = await deps.db.select().from(machines).where(eq(machines.mergedInto, target.id));
      for (const mm of merged) {
        matchVals.add(mm.id);
        if (mm.collectorTokenHash) matchVals.add(mm.collectorTokenHash);
        if (mm.name) matchVals.add(mm.name);
      }
    }
    conds.push(inArray(askConversations.deviceId, [...matchVals]));
  }

  const [rows, { projIdMap, projSlugMap, projSlugToId, projPathMap, machMap, machRowsSummary }] = await Promise.all([
    deps.db
      .select({
        id: askConversations.id,
        title: askConversations.title,
        createdAt: askConversations.createdAt,
        updatedAt: askConversations.updatedAt,
        deviceId: askConversations.deviceId,
        cwd: askConversations.cwd,
        config: askConversations.config,
        messageCount: askConversations.messageCount,
      })
      .from(askConversations)
      .where(and(...conds))
      .orderBy(
        sql`CASE WHEN (${askConversations.config}->>'pinned') = 'true' THEN 0 ELSE 1 END`,
        desc(askConversations.updatedAt),
      )
      .limit(limit)
      .offset(offset),
    getProjectAndMachineMaps(deps, user),
  ]);

  const outItems = rows.map((r) => {
    const cfg = { ...((r.config && typeof r.config === "object" ? r.config : {}) as Record<string, unknown>) };
    const displayTitle = r.title || "新对话";
    const effectiveCwd = String(r.cwd || cfg.cwd || "").trim();
    let resolvedPid = typeof cfg.project_id === "string" && cfg.project_id ? cfg.project_id : null;
    let pTitle: string | null = resolvedPid ? (projIdMap[resolvedPid] ?? null) : null;

    if (!pTitle && effectiveCwd) {
      const cleaned = cleanSourcePath(effectiveCwd);
      if (cleaned) {
        const lower = cleaned.toLowerCase();
        let bestMatch: [string, string] | null = null;
        let bestLen = 0;
        for (const [pPath, pair] of Object.entries(projPathMap)) {
          if (lower === pPath || lower.startsWith(`${pPath}/`)) {
            if (pPath.length > bestLen) {
              bestMatch = pair;
              bestLen = pPath.length;
            }
          }
        }
        if (bestMatch) {
          pTitle = bestMatch[1];
          if (!resolvedPid) resolvedPid = bestMatch[0];
        } else {
          const cand = cleaned.split("/").pop() || "";
          if (cand) {
            const cl = cand.toLowerCase();
            if (cl in projSlugMap) {
              pTitle = projSlugMap[cl]!;
              if (!resolvedPid) resolvedPid = projSlugToId[cl] ?? null;
            } else if (!isInvalidProjectName(cand)) {
              pTitle = cand;
            }
          }
        }
      }
    }

    const rawDev = r.deviceId || (typeof cfg.device_id === "string" ? cfg.device_id : null);
    const devFriendlyName = resolveFriendlyDeviceName(rawDev, cfg, effectiveCwd, machMap, machRowsSummary);

    return {
      id: String(r.id),
      title: displayTitle,
      created_at: pgToIso(r.createdAt),
      updated_at: pgToIso(r.updatedAt),
      device_id: r.deviceId,
      device_name: devFriendlyName,
      project_id: resolvedPid,
      project_title: pTitle,
      cwd: effectiveCwd || r.cwd,
      config: cfg,
      message_count: r.messageCount || 0,
    };
  });

  outItems.sort((a, b) => {
    const ap = a.config?.pinned ? 0 : 1;
    const bp = b.config?.pinned ? 0 : 1;
    if (ap !== bp) return ap - bp;
    const at = a.updated_at ? Date.parse(a.updated_at) : 0;
    const bt = b.updated_at ? Date.parse(b.updated_at) : 0;
    return bt - at;
  });

  await cacheSet(deps.redis(), cacheKey, outItems, 60).catch((diagErr) => { logServerDiagIfUnexpected("ask-conversations.top.L413", diagErr); });
  return c.json(outItems);
});

askConversationRoutes.get("/conversations/recent-active", async (c) => {
  const user = await currentUser(c);
  const active = await askRuns.listForUser(user.id, true);
  if (!active.length) return c.json({ id: null, active_run: false });
  const run = active[0]!;
  return c.json({
    id: String(run.conversation_id),
    title: run.title || "",
    device_id: run.device_name,
    execution_mode: run.execution_mode || "ai",
    active_run: true,
  });
});

askConversationRoutes.post("/conversations/ensure-by-session", async (c) => {
  const deps = c.get("deps");
  const user = await currentUser(c);
  const body = await parseJsonObject(c);
  const sessionId = String(body.session_id ?? "").trim();
  if (!sessionId) throw new HttpError(400, "session_id is required");

  const reqConfig: Record<string, unknown> = {
    execution_mode: typeof body.execution_mode === "string" && body.execution_mode ? body.execution_mode : "ai",
    project_id: typeof body.project_id === "string" ? body.project_id : "",
    session_id: sessionId,
    origin_session_id: sessionId,
    device_id: typeof body.device_id === "string" ? body.device_id : "",
    cwd: typeof body.cwd === "string" ? body.cwd : "",
  };

  const convId = await deps.db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`ask-ensure-by-session:${user.id}:${sessionId}`}, 0))`);
    const existing = await findSessionConversation(tx as unknown as Db, user, sessionId);
    const conv = await getOrCreateConversation(tx as unknown as Db, user, {
      conversationId: existing,
      deviceId: typeof body.device_id === "string" ? body.device_id : null,
      cwd: typeof body.cwd === "string" ? body.cwd : null,
      config: reqConfig,
    });
    return conv.id;
  });

  await syncQuietly(deps.db, convId, { sessionId, redis: deps.redis() });

  // Read active run BEFORE DB turns so a run finishing right at this instant either reports active_run!=null
  // or has already persisted its final turn to DB (matches GET /conversations/:conv_id).
  const runObj = await askRuns.getForConversation(convId);
  const rawRunSummary = runObj && runObj.userId === user.id ? runObj.summary() : null;
  const activeRun = rawRunSummary && !rawRunSummary.done && !rawRunSummary.cancelled ? rawRunSummary : null;

  // Read metadata only (never pull multi-megabyte full TOAST `turns` column) and slice only the latest turns.
  const [conv] = await deps.db.select(ASK_CONV_META_COLUMNS).from(askConversations).where(eq(askConversations.id, convId)).limit(1);
  if (!conv) throw new HttpError(404, "Conversation not found");

  const limitRaw = typeof body.limit === "number" && Number.isFinite(body.limit) ? Math.trunc(body.limit) : 40;
  const limit = limitRaw <= 0 ? 0 : Math.min(limitRaw, 500);
  const totalTurns = conv.messageCount > 0 ? conv.messageCount : await turnCount(deps.db, convId, conv.turnsStorage);
  let rawTurns: HistoryTurn[] = [];
  let hasMore = false;
  let offset = 0;
  if (totalTurns > 0) {
    if (limit > 0 && totalTurns > limit) {
      rawTurns = (await tailTurns(deps.db, convId, limit, conv.turnsStorage)) as HistoryTurn[];
      hasMore = totalTurns > rawTurns.length;
      offset = Math.max(0, totalTurns - rawTurns.length);
    } else {
      rawTurns = (await tailTurns(deps.db, convId, totalTurns, conv.turnsStorage)) as HistoryTurn[];
    }
  }

  const convWithSample = { ...conv, turns: rawTurns };
  const cfg = inferConversationConfig(convWithSample);
  const projIdFinal = String(cfg.project_id ?? (typeof body.project_id === "string" ? body.project_id : ""));
  const [resolved, projTitleFinal] = await Promise.all([
    resolveConcreteDeviceForConv(deps.db, user, typeof body.device_id === "string" ? body.device_id : null, convWithSample),
    lookupProjectTitle(deps.db, projIdFinal),
  ]);
  if (resolved.deviceId && !["auto", "ask_only", "all"].includes(resolved.deviceId)) {
    cfg.device_id = resolved.deviceId;
    if (conv.deviceId !== resolved.deviceId) {
      await deps.db.update(askConversations).set({ deviceId: resolved.deviceId, config: sql`${askConversations.config} || ${JSON.stringify({ device_id: resolved.deviceId })}::jsonb` }).where(eq(askConversations.id, conv.id));
    }
  }
  await bustConvList(deps, user.id);

  return c.json({
    id: String(conv.id),
    title: conv.title,
    turns: sanitizeTurnsForResponse(rawTurns, deps.settings.secretKey, { slimOlder: true, offset, totalTurns }),
    total_turns: totalTurns,
    has_more: hasMore,
    offset,
    device_id: resolved.deviceId || conv.deviceId,
    cwd: conv.cwd,
    execution_mode: cfg.execution_mode || (typeof body.execution_mode === "string" ? body.execution_mode : "ai"),
    model: cfg.model || "",
    effort: cfg.effort || "",
    permission_mode: cfg.permission_mode || "full",
    project_id: projIdFinal,
    project_title: projTitleFinal || "",
    session_id: cfg.session_id || sessionId,
    worktree: Boolean(cfg.worktree),
    source_device_id: cfg.source_device_id || "",
    compact_mode: false,
    config: cfg,
    active_run: activeRun,
    created_at: pgToIso(conv.createdAt),
    updated_at: pgToIso(conv.updatedAt),
  });
});

askConversationRoutes.get("/conversations/:conv_id", async (c) => {
  const deps = c.get("deps");
  const user = await currentUser(c);
  const cid = normalizeUuid(c.req.param("conv_id"));
  if (!cid) throw new HttpError(400, "Invalid conversation ID");

  const limit = queryInt(c, "limit", 0, { ge: 0, le: 500 });
  const beforeRaw = c.req.query("before");
  const before =
    beforeRaw !== undefined && beforeRaw !== "" && Number.isFinite(Number(beforeRaw))
      ? Math.max(0, Math.min(1_000_000, Math.trunc(Number(beforeRaw))))
      : null;

  // Check active run BEFORE reading conversation/turns so a run finishing right at this instant either reports
  // active_run!=null (client attaches /stream) or has already persisted its final turn to DB before we read below.
  const runObj = before === null ? await askRuns.getForConversation(cid) : null;
  const rawRunSummary = runObj && runObj.userId === user.id ? runObj.summary() : null;
  const activeRun = rawRunSummary && !rawRunSummary.done && !rawRunSummary.cancelled ? rawRunSummary : null;

  const cond = and(eq(askConversations.id, cid), eq(askConversations.userId, user.id));
  const convSelectCols = {
    id: askConversations.id,
    userId: askConversations.userId,
    title: askConversations.title,
    turnsStorage: askConversations.turnsStorage,
    deviceId: askConversations.deviceId,
    cwd: askConversations.cwd,
    config: askConversations.config,
    messageCount: askConversations.messageCount,
    createdAt: askConversations.createdAt,
    updatedAt: askConversations.updatedAt,
  };
  let [conv] = await deps.db.select(convSelectCols).from(askConversations).where(cond).limit(1);

  if (conv && before === null) {
    // Reuse the already-fetched conversation row inside syncQuietly and pre-check device_tasks against
    // conv.config._checked_task_ids so routine GETs issue 1 ask_conversations SELECT instead of 3.
    const synced = await syncQuietly(deps.db, cid, { redis: deps.redis(), conv });
    let recovered = 0;
    if (synced) {
      recovered = await recoverOrphanedTasksForConv(deps.db, cid).catch(() => 0);
    } else {
      const cfgObj = (conv.config && typeof conv.config === "object" ? conv.config : {}) as Record<string, unknown>;
      const checkedSet = new Set(
        Array.isArray(cfgObj._checked_task_ids) ? cfgObj._checked_task_ids.filter((x): x is string => typeof x === "string") : [],
      );
      let terminalTasks: { id: string }[] = [];
      try {
        terminalTasks = await deps.db
          .select({ id: deviceTasks.id })
          .from(deviceTasks)
          .where(
            and(
              sql`${deviceTasks.payload}->>'conversation_id' = ${cid}`,
              inArray(deviceTasks.status, ["succeeded", "failed", "timeout", "cancelled", "still_running"]),
            ),
          )
          .orderBy(desc(deviceTasks.finishedAt))
          .limit(10);
      } catch {
        terminalTasks = [];
      }
      if (terminalTasks.some((t) => !checkedSet.has(t.id))) {
        recovered = await recoverOrphanedTasksForConv(deps.db, cid).catch(() => 0);
      }
    }
    if (synced || recovered > 0) {
      const [refreshed] = await deps.db.select(convSelectCols).from(askConversations).where(cond).limit(1);
      if (refreshed) conv = refreshed;
    }
  }

  if (!conv) {
    // Graceful fallback: check Document with category="conversation"
    const [doc] = await deps.db
      .select({
        id: documents.id,
        title: documents.title,
        toolId: documents.toolId,
        projectId: documents.projectId,
        machineId: documents.machineId,
        metadata: documents.metadata,
        createdAt: documents.createdAt,
        syncedAt: documents.syncedAt,
      })
      .from(documents)
      .where(and(eq(documents.id, cid), eq(documents.category, "conversation")))
      .limit(1);
    if (!doc) throw new HttpError(404, "Conversation not found");
    if (!seesAll(user, deps.settings)) {
      const mids = await userMachineIds(deps.db, user, deps.settings);
      if (!doc.machineId || (mids !== null && !mids.includes(doc.machineId))) {
        throw new HttpError(404, "Conversation not found");
      }
    }

    const fallbackCacheKey = `${doc.id}:${doc.syncedAt ?? ""}`;
    let cachedDoc = readDocFallbackCache(deps.db, fallbackCacheKey);
    if (!cachedDoc) {
      const [msgs, machRows, projTitle] = await Promise.all([
        deps.db
          .select({
            lineNumber: conversationMessages.lineNumber,
            role: conversationMessages.role,
            messageType: conversationMessages.messageType,
            content: conversationMessages.content,
            metadata: conversationMessages.metadata,
            timestamp: conversationMessages.timestamp,
          })
          .from(conversationMessages)
          .where(eq(conversationMessages.documentId, doc.id))
          .orderBy(asc(conversationMessages.lineNumber)),
        doc.machineId
          ? deps.db.select().from(machines).where(eq(machines.id, doc.machineId)).limit(1)
          : Promise.resolve([]),
        lookupProjectTitle(deps.db, doc.projectId),
      ]);
      const initTurns = sanitizeTurnsForResponse(messagesToTurns(msgs, doc.toolId || "agent"), deps.settings.secretKey);
      const m = machRows[0];
      const convDev: string | null = m ? m.collectorTokenHash || m.name : null;
      cachedDoc = {
        turns: initTurns,
        convDev,
        projTitle,
        expiresAt: Date.now() + DOC_FALLBACK_TURNS_TTL_MS,
      };
      writeDocFallbackCache(deps.db, fallbackCacheKey, cachedDoc);
    }

    const initTurns = cachedDoc.turns;
    const convDev = cachedDoc.convDev;
    const projTitle = cachedDoc.projTitle;
    const totalTurns = initTurns.length;
    let pagedTurns = initTurns;
    let respOffset = 0;
    let hasMore = false;
    if (limit > 0 || before !== null) {
      const end = before !== null ? Math.min(before, totalTurns) : totalTurns;
      const start = limit > 0 ? Math.max(0, end - limit) : 0;
      pagedTurns = initTurns.slice(start, end);
      respOffset = start;
      hasMore = start > 0;
    }
    const meta = (doc.metadata && typeof doc.metadata === "object" ? doc.metadata : {}) as Record<string, unknown>;
    const modeMap: Record<string, string> = {
      claude_code: "claude",
      codex: "codex",
      antigravity: "antigravity",
      workbuddy: "workbuddy",
      cursor: "cursor",
      gemini: "gemini",
      opencode: "opencode",
      kiro: "kiro",
      copilot: "copilot",
    };
    const execMode = modeMap[doc.toolId] ?? "ai";
    const cfg: Record<string, unknown> = {
      execution_mode: execMode,
      session_id: String(meta.session_id || meta.cascade_id || ""),
      project_id: doc.projectId || "",
      cwd: String(meta.project_path || meta.cwd || ""),
      device_id: convDev || "",
    };
    return c.json({
      id: String(doc.id),
      title: doc.title || "历史会话",
      turns: pagedTurns,
      total_turns: totalTurns,
      has_more: hasMore,
      offset: respOffset,
      device_id: convDev,
      device_name: null,
      cwd: cfg.cwd || null,
      execution_mode: execMode,
      model: "",
      effort: "",
      permission_mode: "full",
      project_id: doc.projectId || "",
      project_title: projTitle || "",
      session_id: cfg.session_id,
      worktree: false,
      source_device_id: "",
      compact_mode: false,
      ai_context: buildAiContextStats(String(doc.id), initTurns, null),
      config: cfg,
      active_run: activeRun,
      created_at: pgToIso(doc.createdAt),
      updated_at: pgToIso(doc.syncedAt),
    });
  }

  const totalTurns = conv.messageCount > 0 ? conv.messageCount : await turnCount(deps.db, cid, conv.turnsStorage);
  const createdAtIso = pgToIso(conv.createdAt);
  const updatedAtIso = pgToIso(conv.updatedAt);
  const isPinned = Boolean(conv.config && typeof conv.config === "object" && (conv.config as Record<string, unknown>).pinned);
  const etag = convEtag(cid, updatedAtIso, totalTurns, limit, before, conv.deviceId, isPinned);
  if (!activeRun && etagMatches(c.req.header("if-none-match"), etag)) {
    return c.body(null, 304, { ETag: etag, "Cache-Control": "private, no-cache" });
  }

  const loadTurnsForGet = async (): Promise<{ rawTurns: HistoryTurn[]; hasMore: boolean; offset: number }> => {
    if (before !== null) {
      const pageLimit = limit > 0 ? limit : 60;
      const sliced = await sliceTurns(deps.db, cid, before, pageLimit, conv.turnsStorage);
      return {
        rawTurns: sliced.turns,
        hasMore: sliced.hasMore,
        offset: Math.max(0, before - sliced.turns.length),
      };
    }
    if (limit > 0 && totalTurns > limit) {
      const tailed = await tailTurns(deps.db, cid, limit, conv.turnsStorage);
      return {
        rawTurns: tailed,
        hasMore: totalTurns > tailed.length,
        offset: Math.max(0, totalTurns - tailed.length),
      };
    }
    const all = (await loadConversationTurns(deps.db, cid, conv.turnsStorage)) as unknown as HistoryTurn[];
    return { rawTurns: all, hasMore: false, offset: 0 };
  };

  // Overlap independent post-ETag reads with loading large turn payloads:
  // when conv.config already has complete non-ai mode/session/device/cwd, `inferConversationConfig`
  // does not inspect turns at all, so reconcile + project title + machine maps all run in parallel.
  const storedCfgObj =
    conv.config && typeof conv.config === "object" && !Array.isArray(conv.config)
      ? (conv.config as Record<string, unknown>)
      : {};
  const canPreReconcile = Boolean(
    storedCfgObj.execution_mode &&
      storedCfgObj.execution_mode !== "ai" &&
      storedCfgObj.session_id &&
      (storedCfgObj.device_id || conv.deviceId) &&
      (storedCfgObj.cwd || conv.cwd),
  );

  let rawTurns: HistoryTurn[];
  let hasMore: boolean;
  let offset: number;
  let healed: Awaited<ReturnType<typeof reconcileConversationConfigFromBinding>>;
  let machMap: Record<string, string>;
  let machRowsSummary: { id: string; name: string; clean_name: string }[];
  let projTitleVal: string | null;

  if (canPreReconcile) {
    const preRawCfg = inferConversationConfig({ deviceId: conv.deviceId, cwd: conv.cwd, config: conv.config, turns: [] });
    const [turnsRes, healedRes, mapsRes] = await Promise.all([
      loadTurnsForGet(),
      reconcileConversationConfigFromBinding(deps.db, conv, preRawCfg),
      getProjectAndMachineMaps(deps, user),
    ]);
    rawTurns = turnsRes.rawTurns;
    hasMore = turnsRes.hasMore;
    offset = turnsRes.offset;
    healed = healedRes;
    machMap = mapsRes.machMap;
    machRowsSummary = mapsRes.machRowsSummary;
    projTitleVal = await resolveProjectTitleWithMap(deps.db, healed.config.project_id, mapsRes.projIdMap);
  } else {
    const [turnsRes, mapsRes] = await Promise.all([loadTurnsForGet(), getProjectAndMachineMaps(deps, user)]);
    rawTurns = turnsRes.rawTurns;
    hasMore = turnsRes.hasMore;
    offset = turnsRes.offset;
    machMap = mapsRes.machMap;
    machRowsSummary = mapsRes.machRowsSummary;
    const rawCfg = inferConversationConfig({ deviceId: conv.deviceId, cwd: conv.cwd, config: conv.config, turns: rawTurns });
    healed = await reconcileConversationConfigFromBinding(deps.db, conv, rawCfg);
    projTitleVal = await resolveProjectTitleWithMap(deps.db, healed.config.project_id, mapsRes.projIdMap);
  }

  const cfg = healed.config;
  const effectiveDeviceId = healed.deviceId;
  const effectiveCwd = healed.cwd;
  if (healed.repaired) {
    await bustConvList(deps, user.id).catch((diagErr) => {
      logServerDiagIfUnexpected("ask-conversations.get.reconcileBust", diagErr);
    });
  }

  const convTurns = sanitizeTurnsForResponse(rawTurns, deps.settings.secretKey, {
    slimOlder: true,
    offset,
    totalTurns,
  });
  const projIdVal = String(cfg.project_id ?? "");
  const effCwd = String(effectiveCwd || cfg.cwd || "").trim();
  const devNameVal = resolveFriendlyDeviceName(effectiveDeviceId, cfg, effCwd, machMap, machRowsSummary);

  const aiCtx = buildAiContextStats(cid, rawTurns, (cfg[CHECKPOINT_CONFIG_KEY] as CompactState | undefined) ?? null, offset);
  if (totalTurns > rawTurns.length) (aiCtx as Record<string, unknown>).total_turns = totalTurns;

  if (activeRun) {
    c.header("Cache-Control", "private, no-store");
  } else {
    c.header("ETag", etag);
    c.header("Cache-Control", "private, no-cache");
  }
  return c.json({
    id: cid,
    title: conv.title,
    turns: convTurns,
    total_turns: totalTurns,
    has_more: hasMore,
    offset,
    device_id: effectiveDeviceId,
    device_name: devNameVal,
    cwd: effectiveCwd,
    execution_mode: cfg.execution_mode || "ai",
    model: cfg.model || "",
    effort: cfg.effort || "",
    permission_mode: cfg.permission_mode || "full",
    project_id: projIdVal,
    project_title: projTitleVal || "",
    session_id: cfg.session_id || "",
    worktree: Boolean(cfg.worktree),
    source_device_id: cfg.source_device_id || "",
    compact_mode: Boolean(cfg.compact_mode),
    ai_context: aiCtx,
    config: cfg,
    active_run: activeRun,
    created_at: createdAtIso,
    updated_at: updatedAtIso,
  });
});

askConversationRoutes.patch("/conversations/:conv_id", async (c) => {
  const deps = c.get("deps");
  const user = await currentUser(c);
  const cid = normalizeUuid(c.req.param("conv_id"));
  if (!cid) throw new HttpError(400, "Invalid conversation ID");
  const body = await parseJsonObject(c);

  const cond = and(eq(askConversations.id, cid), eq(askConversations.userId, user.id));
  const [conv] = await deps.db
    .select({
      id: askConversations.id,
      title: askConversations.title,
      deviceId: askConversations.deviceId,
      cwd: askConversations.cwd,
      config: askConversations.config,
      messageCount: askConversations.messageCount,
    })
    .from(askConversations)
    .where(cond)
    .limit(1);
  if (!conv) throw new HttpError(404, "Conversation not found");

  const prevCfg = (conv.config && typeof conv.config === "object" ? conv.config : {}) as Record<string, unknown>;
  const prevPinned = Boolean(prevCfg.pinned);
  const rawDelta: Record<string, unknown> = {};
  if (body.config && typeof body.config === "object" && !Array.isArray(body.config)) Object.assign(rawDelta, body.config);
  delete rawDelta[CHECKPOINT_CONFIG_KEY];
  for (const k of ["execution_mode", "model", "effort", "project_id", "session_id", "worktree", "source_device_id", "compact_mode", "pinned"] as const) {
    if (body[k] !== undefined && body[k] !== null) rawDelta[k] = body[k];
  }
  if (typeof body.permission_mode === "string") rawDelta.permission_mode = normalizePermissionMode(body.permission_mode);

  const allowProviderSwitch = body.provider_switch === true;
  const guarded = sanitizeLockedConversationPatch(
    conv,
    {
      deviceId: typeof body.device_id === "string" ? body.device_id.trim() || null : undefined,
      cwd: typeof body.cwd === "string" ? body.cwd.trim() || null : undefined,
      configDelta: rawDelta,
    },
    { allowProviderSwitch },
  );
  const delta = guarded.configDelta;

  const newTitle = typeof body.title === "string" ? body.title.trim().slice(0, 500) : null;
  if (newTitle !== null && newTitle) {
    delta._synced_doc_title = newTitle.slice(0, 200);
  }

  const hasEffectiveChange =
    newTitle !== null ||
    guarded.deviceId !== undefined ||
    guarded.cwd !== undefined ||
    Object.keys(delta).length > 0;
  if (!hasEffectiveChange) {
    return c.json({ ok: true, config: prevCfg });
  }

  const effectiveKeys = [
    ...(newTitle !== null ? ["title"] : []),
    ...(guarded.deviceId !== undefined ? ["device_id"] : []),
    ...(guarded.cwd !== undefined ? ["cwd"] : []),
    ...Object.keys(delta),
  ];
  const isPinOnlyPatch = effectiveKeys.length === 1 && effectiveKeys[0] === "pinned";
  const patch: Partial<typeof askConversations.$inferInsert> = {
    ...(isPinOnlyPatch ? {} : { updatedAt: new Date().toISOString() }),
  };
  if (newTitle !== null) patch.title = newTitle;
  if (guarded.deviceId !== undefined) patch.deviceId = guarded.deviceId;
  if (guarded.cwd !== undefined) patch.cwd = guarded.cwd;

  const [updated] = await deps.db.update(askConversations).set({
    ...patch,
    config: sql`${askConversations.config} || ${JSON.stringify(withoutNul(delta))}::jsonb`,
  }).where(cond).returning({ config: askConversations.config });
  if (!updated) throw new HttpError(404, "Conversation not found");
  const cfg = updated.config as Record<string, unknown>;
  await bustConvList(deps, user.id);

  const nextPinned = Boolean(cfg.pinned);
  const titleChanged = Boolean(newTitle && newTitle !== (conv.title ?? "").trim());
  const pinnedChanged = prevPinned !== nextPinned;
  if (titleChanged || pinnedChanged) {
    publishEvent(
      "ask_conversation_synced",
      {
        conversation_id: cid,
        ...(titleChanged ? { title: newTitle } : {}),
        ...(pinnedChanged ? { pinned: nextPinned } : {}),
      },
      user.id,
    );
  }

  if (titleChanged && newTitle) {
    const sid = String(cfg.session_id || cfg.agent_session_id || "").trim();
    if (sid) {
      const modeRaw = String(cfg.execution_mode || cfg.executionMode || "").trim().toLowerCase();
      const modeToTool: Record<string, string> = {
        claude: "claude_code",
        claude_code: "claude_code",
        codex: "codex",
        antigravity: "antigravity",
        workbuddy: "workbuddy",
        cursor: "cursor",
        gemini: "gemini",
        opencode: "opencode",
        kiro: "kiro",
        copilot: "copilot",
      };
      const mappedTool = modeToTool[modeRaw] ?? null;
      try {
        const mids = await userMachineIds(deps.db, user, deps.settings);
        const docConds = [
          or(
            sql`${documents.metadata}->>'session_id' = ${sid}`,
            sql`${documents.metadata}->>'cascade_id' = ${sid}`,
          ),
        ];
        if (mids !== null && mids.length > 0) docConds.push(inArray(documents.machineId, mids));
        if (mids === null || mids.length > 0) {
          await deps.db
            .update(documents)
            .set({ title: newTitle.slice(0, 200), updatedAt: new Date().toISOString() })
            .where(and(...docConds));
          await cacheDeletePrefix(deps.redis(), `project:conv:v3:${user.id}:`).catch((diagErr) => {
            logServerDiagIfUnexpected("ask-conversations.patch.bustProjectConv", diagErr);
          });
        }
        const home = await sessionHome(deps.db, user, deps.settings, sid);
        const targetMachine =
          home?.[1] ??
          (await resolveMerged(
            deps.db,
            await findMachineByIdOrHash(deps.db, deps.settings, patch.deviceId ?? conv.deviceId ?? "", user),
          ));
        const renameTool = home?.[0] ?? mappedTool;
        if (
          targetMachine?.collectorTokenHash &&
          renameTool &&
          ["claude_code", "codex", "antigravity", "workbuddy"].includes(renameTool)
        ) {
          const renamePayload = {
            tool: renameTool,
            session_id: sid,
            title: newTitle.slice(0, 120),
          };
          const sent = await wsManager
            .sendJson(targetMachine.collectorTokenHash, {
              type: "session_rename",
              ...renamePayload,
            })
            .catch(() => false);
          if (!sent) {
            await enqueueCommand(targetMachine.collectorTokenHash, "session_rename", renamePayload).catch((diagErr) => { logServerDiagIfUnexpected("ask-conversations.top.L853", diagErr); });
          }
        }
      } catch (diagErr) {
        logServerDiagIfUnexpected("ask-conversations.top.L856", diagErr);
      }
    }
  }

  return c.json({ ok: true, config: cfg });
});

askConversationRoutes.post("/conversations/:conv_id/compact", async (c) => {
  const deps = c.get("deps");
  const user = await currentUser(c);
  const cid = normalizeUuid(c.req.param("conv_id"));
  if (!cid) throw new HttpError(400, "Invalid conversation ID");
  let keepRecent = 4;
  try {
    const body = await parseJsonObject(c);
    if (typeof body.keep_recent === "number") keepRecent = Math.max(2, Math.min(Math.trunc(body.keep_recent), 12));
  } catch (diagErr) {
    logServerDiagIfUnexpected("ask-conversations.top.L874", diagErr);
  }

  const cond = and(eq(askConversations.id, cid), eq(askConversations.userId, user.id));
  const [conv] = await deps.db.select(ASK_CONV_META_COLUMNS).from(askConversations).where(cond).limit(1);
  if (!conv) throw new HttpError(404, "Conversation not found");

  const turns = (await loadConversationTurns(deps.db, cid, conv.turnsStorage)) as unknown as HistoryTurn[];
  const cfg = { ...((conv.config && typeof conv.config === "object" ? conv.config : {}) as Record<string, unknown>) };
  const result = await compactAiConversation(deps.settings, deps.redis(), turns, {
    user,
    existingState: (cfg[CHECKPOINT_CONFIG_KEY] as CompactState | undefined) ?? null,
    keepRecent,
  });
  const stats = buildAiContextStats(cid, turns, result.covered_turns ? result.state : (cfg[CHECKPOINT_CONFIG_KEY] as CompactState | undefined));
  if (!result.covered_turns) {
    return c.json({ ok: true, compacted: false, compacted_turns: 0, saved_tokens: 0,
      before_tokens: result.before_tokens, after_tokens: result.after_tokens, summary: result.summary,
      kept_turns: result.kept_turns, covered_turns: 0, stats, ai_context: stats });
  }
  // Summary generation can take minutes. Preserve other devices' edits and reject obsolete summaries.
  const [saved] = await deps.db.update(askConversations).set({
    config: sql`${askConversations.config} || ${JSON.stringify(withoutNul({ [CHECKPOINT_CONFIG_KEY]: result.state }))}::jsonb`,
    updatedAt: new Date().toISOString(),
  }).where(and(cond, eq(askConversations.messageCount, conv.messageCount),
    sql`coalesce(${askConversations.config}->'_ai_compact', 'null'::jsonb) = ${JSON.stringify(cfg[CHECKPOINT_CONFIG_KEY] ?? null)}::jsonb`,
  )).returning({ id: askConversations.id });
  if (!saved) throw new HttpError(409, "对话已更新，请重新压缩");
  await bustConvList(deps, user.id);
  return c.json({
    ok: true,
    conversation_id: cid,
    summary: result.summary,
    covered_turns: result.covered_turns,
    kept_turns: result.kept_turns,
    before_tokens: result.before_tokens,
    after_tokens: result.after_tokens,
    compacted: true,
    compacted_turns: result.covered_turns,
    saved_tokens: Math.max(0, result.before_tokens - result.after_tokens),
    stats,
    ai_context: stats,
  });
});

askConversationRoutes.delete("/conversations/:conv_id/compact", async (c) => {
  const deps = c.get("deps");
  const user = await currentUser(c);
  const cid = normalizeUuid(c.req.param("conv_id"));
  if (!cid) throw new HttpError(400, "Invalid conversation ID");

  const cond = and(eq(askConversations.id, cid), eq(askConversations.userId, user.id));
  const [updated] = await deps.db.update(askConversations).set({
    config: sql`${askConversations.config} - '_ai_compact'`,
    updatedAt: new Date().toISOString(),
  }).where(cond).returning({ id: askConversations.id });
  if (!updated) throw new HttpError(404, "Conversation not found");
  await bustConvList(deps, user.id);
  return c.json({ ok: true });
});

askConversationRoutes.post("/conversations/:conv_id/handoff", async (c) => {
  const deps = c.get("deps");
  const user = await currentUser(c);
  const cid = normalizeUuid(c.req.param("conv_id"));
  if (!cid) throw new HttpError(400, "Invalid conversation ID");
  const body = await parseJsonObject(c);

  const targetMode = String(body.target_execution_mode ?? "").trim().toLowerCase();
  if (!(targetMode in HANDOFF_MODES)) throw new HttpError(400, `不支持的移交目标模式：${targetMode}`);

  const cond = and(eq(askConversations.id, cid), eq(askConversations.userId, user.id));
  const [src] = await deps.db.select(ASK_CONV_META_COLUMNS).from(askConversations).where(cond).limit(1);
  if (!src) throw new HttpError(404, "Conversation not found");

  const maxRecent = Math.max(2, Math.min(Number(body.max_recent_turns ?? 6), 12));
  const srcTurns = (await tailTurns(deps.db, cid, maxRecent, src.turnsStorage)) as unknown as HistoryTurn[];
  const srcCfg = inferConversationConfig(src, srcTurns);
  const srcMode = String(srcCfg.execution_mode ?? "ai").trim().toLowerCase();
  const srcTitle = (src.title || "未命名对话").trim();
  const effCwd = String(src.cwd || srcCfg.cwd || "").trim();
  const resolved = await resolveConcreteDeviceForConv(deps.db, user, typeof body.target_device_id === "string" ? body.target_device_id : null, src);
  const effDeviceId = resolved.deviceId || src.deviceId || String(srcCfg.device_id || "");
  const effProjectId = String(srcCfg.project_id ?? "").trim();
  const effSourceDeviceId = String(srcCfg.source_device_id ?? "").trim();

  const handoffPrompt = buildHandoffPrompt({
    srcTitle,
    srcMode,
    cwd: effCwd,
    turns: srcTurns,
    instruction: typeof body.instruction === "string" ? body.instruction : null,
    maxRecentTurns: maxRecent,
  });

  const nowIso = new Date().toISOString();
  const targetLabel = HANDOFF_MODES[targetMode]!;
  const baseTitle = srcTitle.replace(/\s*·\s*移交\s+.*$/, "").trim() || srcTitle;
  const newTitle = String(body.title || `${baseTitle} · 移交 ${targetLabel}`).trim().slice(0, 120);

  const newCfg: Record<string, unknown> = {
    execution_mode: targetMode,
    model: typeof body.target_model === "string" ? body.target_model.trim() : "",
    effort: typeof body.target_effort === "string" ? body.target_effort.trim() : "",
    project_id: effProjectId,
    device_id: effDeviceId,
    cwd: effCwd,
    session_id: "",
    worktree: Boolean(srcCfg.worktree),
    source_device_id: effSourceDeviceId,
    compact_mode: false,
    handoff_from: {
      conversation_id: String(src.id),
      title: srcTitle,
      execution_mode: srcMode,
      session_id: String(srcCfg.session_id ?? ""),
      handed_off_at: nowIso,
    },
  };

  const [newConv] = await deps.db
    .insert(askConversations)
    .values({
      id: randomUUID(),
      userId: user.id,
      title: newTitle,
      deviceId: effDeviceId || null,
      cwd: effCwd || null,
      config: withoutNul(newCfg),
      turns: [],
      turnsStorage: TURNS_STORAGE_TABLE,
      messageCount: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    })
    .returning(ASK_CONV_META_COLUMNS);
  await bustConvList(deps, user.id);

  const projTitleVal = await lookupProjectTitle(deps.db, effProjectId);
  return c.json({
    conversation: {
      id: String(newConv!.id),
      title: newConv!.title,
      turns: [],
      total_turns: 0,
      has_more: false,
      offset: 0,
      device_id: newConv!.deviceId,
      cwd: newConv!.cwd,
      execution_mode: targetMode,
      model: newCfg.model,
      effort: newCfg.effort,
      project_id: effProjectId,
      project_title: projTitleVal || "",
      session_id: "",
      worktree: Boolean(newCfg.worktree),
      source_device_id: effSourceDeviceId,
      compact_mode: false,
      config: newCfg,
      created_at: pgToIso(newConv!.createdAt),
      updated_at: pgToIso(newConv!.updatedAt),
    },
    handoff_prompt: handoffPrompt,
    latest_checkpoint: null,
  });
});

askConversationRoutes.post("/conversations/:conv_id/rewind", async (c) => {
  const deps = c.get("deps");
  const user = await currentUser(c);
  const cid = normalizeUuid(c.req.param("conv_id"));
  if (!cid) throw new HttpError(400, "Invalid conversation ID");
  const body = await parseJsonObject(c);

  const cond = and(eq(askConversations.id, cid), eq(askConversations.userId, user.id));
  const [convMeta] = await deps.db
    .select({ id: askConversations.id, deviceId: askConversations.deviceId, cwd: askConversations.cwd, turnsStorage: askConversations.turnsStorage })
    .from(askConversations)
    .where(cond)
    .limit(1);
  if (!convMeta) throw new HttpError(404, "Conversation not found");

  const currentTotal = await turnCount(deps.db, cid, convMeta.turnsStorage);
  const keepRaw = Number(body.keep_turns);
  if (!Number.isInteger(keepRaw) || keepRaw < 0 || keepRaw > currentTotal) {
    throw new HttpError(400, `keep_turns 必须在 0..${currentTotal} 之间`);
  }

  let checkpointResp: Record<string, unknown> | null = null;
  const restoreRef = typeof body.restore_checkpoint_ref === "string" ? body.restore_checkpoint_ref.trim() : "";
  if (restoreRef) {
    const devId = typeof body.device_id === "string" && body.device_id.trim() ? body.device_id.trim() : String(convMeta.deviceId || "");
    const targetCwd = typeof body.cwd === "string" && body.cwd.trim() ? body.cwd.trim() : String(convMeta.cwd || "");
    if (!devId || !targetCwd) {
      throw new HttpError(400, "同步回滚代码检查点时必须提供 device_id 和 cwd");
    }
    checkpointResp = await restoreCheckpointOnDevice(deps, user, devId, targetCwd, restoreRef);
  }

  const { nextLen, removedTurns } = await deps.db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ id: askConversations.id, config: askConversations.config, turnsStorage: askConversations.turnsStorage })
      .from(askConversations)
      .where(cond)
      .for("update")
      .limit(1);
    if (!locked) throw new HttpError(404, "Conversation not found");

    if (locked.turnsStorage !== TURNS_STORAGE_TABLE) {
      await ensureTurnsInTableTx(tx, cid);
    }
    const actualTotal = await turnCount(tx, cid, TURNS_STORAGE_TABLE);
    if (keepRaw > actualTotal) {
      throw new HttpError(400, `keep_turns 必须在 0..${actualTotal} 之间`);
    }
    const nowIso = new Date().toISOString();
    const prevCfg = (locked.config && typeof locked.config === "object" ? locked.config : {}) as Record<string, unknown>;
    const nextCfg: Record<string, unknown> = {
      ...prevCfg,
      session_id: "",
      agent_session_id: "",
      provider_sessions: {},
      _rewound_at: nowIso,
    };
    const { keptCount, removedTurns: truncated } = await truncateConversationTurnsTx(tx, cid, keepRaw, {
      config: withoutNul(nextCfg),
      updatedAt: nowIso,
    });
    return { nextLen: keptCount, removedTurns: truncated };
  });

  await bustConvList(deps, user.id);
  if (removedTurns.length) {
    void cleanupConversationMedia(deps.settings, removedTurns, user.id, { db: deps.db }).catch((err) => {
      console.warn("[ask-conversations] rewind media cleanup warning:", (err as Error).message);
    });
  }

  return c.json({
    ok: true,
    id: cid,
    keep_turns: nextLen,
    removed_turns: removedTurns.length,
    total_turns: nextLen,
    checkpoint_restored: Boolean(checkpointResp?.ok),
    backup_ref: typeof checkpointResp?.backup_ref === "string" ? checkpointResp.backup_ref : null,
  });
});

askConversationRoutes.delete("/conversations/:conv_id", async (c) => {
  const deps = c.get("deps");
  const user = await currentUser(c);
  const cid = normalizeUuid(c.req.param("conv_id"));
  if (!cid) throw new HttpError(400, "Invalid conversation ID");

  const cond = and(eq(askConversations.id, cid), eq(askConversations.userId, user.id));
  const [existing] = await deps.db
    .select({ id: askConversations.id, turnsStorage: askConversations.turnsStorage })
    .from(askConversations)
    .where(cond)
    .limit(1);
  if (!existing) throw new HttpError(404, "Conversation not found");

  // Query `storage_object_refs` (O(1) ref index) + only media-bearing turns via partial index
  // `idx_ask_turns_media_refs` BEFORE delete (avoiding full `loadConversationTurns` on text-heavy chats).
  const [refRows, turnsForCleanup] = await Promise.all([
    deps.db
      .select({ objectKey: storageObjectRefs.objectKey })
      .from(storageObjectRefs)
      .where(and(eq(storageObjectRefs.refType, "conversation"), eq(storageObjectRefs.refId, cid))),
    existing.turnsStorage === TURNS_STORAGE_TABLE
      ? deps.db
          .select({ payload: askConversationTurns.payload })
          .from(askConversationTurns)
          .where(and(eq(askConversationTurns.conversationId, cid), askTurnsMediaRefPredicateForColumn(askConversationTurns.payload)))
          .then((rows) => rows.map((r) => r.payload))
      : loadConversationTurns(deps.db, cid, existing.turnsStorage),
  ]);
  const refKeys = refRows.map((r) => r.objectKey).filter(Boolean);

  const deleted = await deps.db
    .delete(askConversations)
    .where(cond)
    .returning({ id: askConversations.id });
  if (!deleted.length) throw new HttpError(404, "Conversation not found");

  await bustConvList(deps, user.id);
  // Best-effort cleanup of orphan media objects owned by the deleted conversation.
  if (turnsForCleanup.length || refKeys.length) {
    void cleanupConversationMedia(deps.settings, turnsForCleanup, user.id, {
      db: deps.db,
      excludeConvId: cid,
      extraKeys: refKeys,
    }).catch((err) => {
      console.warn("[ask-conversations] media cleanup warning:", (err as Error).message);
    });
  }
  return c.json({ ok: true });
});

export { isJunkOrUuidTitle, storedTurnCount };
