// Registered collector devices API: list (ETag/304/lag/audit), discovery, archive/purge, commands, P2P, agent-login & Range file streaming (server/server/api/devices.py).
import { createHash } from "node:crypto";
import { loadDeviceLog } from "../services/device-logs";
import { stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";

import { and, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { Hono, type Context } from "hono";

import { record as recordAudit } from "../audit";
import { AUTH_USER_COLUMNS, currentUser, currentUserFlexible, hydrateAuthUser, optionalUser, verifyCollectorToken, type UserRow } from "../auth/current-user";
import { cacheDeletePrefixes, cacheGet, cacheSet, getLocalKeyEpochToken } from "../cache";
import { deviceInvalidationPrefixes, devicesStatsKey } from "../services/cache-keys";
import type { Settings } from "../config";
import { auditRequest, type AppEnv, type Deps } from "../context";
import type { Db } from "../db/client";
import {
  accessLogs,
  askConversations,
  conversationMessages,
  documentEmbeddings,
  documents,
  documentVersions,
  knowledgeEntities,
  knowledgeObservations,
  knowledgeRelations,
  machines,
  projects,
  shareLinks,
  syncState,
  users,
} from "../db/pulled/schema";
import { HttpError, assertRemoteExec, normalizeUuid, pathUuid, queryOptionalInt, queryRequiredString, requiredHeader } from "../http";
import { optionalNullableString, parseJsonBody, z } from "../lib/validate";
import { pgToIso } from "../pytime";
import { loadChatImage, storageKey as chatImageStorageKey } from "../services/chat-images";
import { chatAttachmentRefKey, headChatAttachment } from "../services/chat-attachments";
import { cluster } from "../services/cluster";
import { ackCommand as redisAckCmd, pendingCommands as redisPendingCmds, pushCommand as redisPushCmd, type DeviceCommand } from "../services/device-commands";
import {
  cleanDevicePath,
  diskCacheKey,
  fileMatchesSize,
  parseByteRange,
  readLocalSlice,
  SANDBOXED_INLINE_EXTS,
  userCacheScope,
} from "../services/device-files";
import {
  activePrefetchTasks,
  backgroundPrefetchMedia,
  canUseSharedMediaCache,
  getCachedStat,
  getInitialChunk,
  getMediaCacheDir,
  hasSharedMediaCache,
  isNegativeStatCached,
  lookupKnownCache,
  makeRoomFor,
  openSharedMediaCacheStream,
  prefetchReserved,
  recordNegativeStat,
  rememberKnownCache,
  resolveServerFileAccess,
  setCachedStat,
  setInitialChunk,
} from "../services/device-media-cache";
import {
  captureMachineLookupSnapshot,
  getCachedMachine,
  invalidateMachineLookupCache,
  isCacheableMachine,
  listActiveMachinesCached,
  machineTokenLookupKey,
  refreshCachedMachineById,
  setCachedMachine,
} from "../services/device-cache";
import type { MachineRow } from "../services/device-merge";
import { deviceHasFeature, getCachedDeviceCapabilities } from "../services/device-reports";
import { createRemoteDirectory, listRemoteDirectories } from "../services/device-dirs";
import { isHeartbeatOnline, notifyDeviceStatusChange, shouldWriteHeartbeat } from "../services/device-service";
import { openRangeStream, shareFileSignatureOk } from "../services/storage";
import { getRuntimeSystemSettings } from "../services/system-settings";
import { findMachineByIdOrHash, normalizeDeviceName } from "../services/user-filter";
import { invalidateUserMachineIdsCache, seesAll, userMachineIds } from "../services/visibility";
import { wsManager } from "../services/ws-manager";
import { matchesEtag } from "../utils/common";
import { logServerDiag, logServerDiagIfUnexpected } from "../diag-log";

// In-memory fallback command queue (when no Redis), bounded by TTL and hard caps
const localCommandQueue = new Map<string, DeviceCommand[]>();
const LOCAL_CMD_TTL_SEC = 86_400;
const LOCAL_CMD_MAX_PER_DEVICE = 200;
const LOCAL_CMD_MAX_DEVICES = 500;
let localCmdCounter = 0;

function pruneLocalCommands(nowSec = Date.now() / 1000): void {
  for (const [dev, list] of [...localCommandQueue.entries()]) {
    const fresh = list.filter((c) => nowSec - (c.created_at ?? 0) <= LOCAL_CMD_TTL_SEC);
    if (!fresh.length) localCommandQueue.delete(dev);
    else if (fresh.length !== list.length) localCommandQueue.set(dev, fresh);
  }
  while (localCommandQueue.size > LOCAL_CMD_MAX_DEVICES) {
    const oldest = localCommandQueue.keys().next().value;
    if (oldest === undefined) break;
    localCommandQueue.delete(oldest);
  }
}

export async function enqueueCommand(deviceCollectorId: string, action: string, payload?: Record<string, unknown> | null): Promise<number> {
  const r = cluster.redis;
  if (r) {
    try {
      return await redisPushCmd(r, deviceCollectorId, action, payload);
    } catch (diagErr) {
      logServerDiagIfUnexpected("devices.enqueueCommand.L103", diagErr);
    }
  }
  const nowSec = Date.now() / 1000;
  pruneLocalCommands(nowSec);
  localCmdCounter += 1;
  const cmd: DeviceCommand = { id: localCmdCounter, action, created_at: nowSec, ...(payload ? { payload } : {}) };
  let list = localCommandQueue.get(deviceCollectorId) ?? [];
  if (action === "session_rename" && payload?.tool && payload?.session_id) {
    list = list.filter(
      (c) => !(c.action === "session_rename" && c.payload?.tool === payload.tool && c.payload?.session_id === payload.session_id),
    );
  }
  list.push(cmd);
  if (list.length > LOCAL_CMD_MAX_PER_DEVICE) {
    list = list.slice(list.length - LOCAL_CMD_MAX_PER_DEVICE);
  }
  localCommandQueue.delete(deviceCollectorId);
  localCommandQueue.set(deviceCollectorId, list);
  return localCmdCounter;
}

async function listPendingCommands(deviceCollectorId: string): Promise<DeviceCommand[]> {
  pruneLocalCommands();
  const out = [...(localCommandQueue.get(deviceCollectorId) ?? [])];
  const r = cluster.redis;
  if (r) {
    try {
      out.push(...(await redisPendingCmds(r, deviceCollectorId)));
    } catch (diagErr) {
      logServerDiag("devices.listPendingCommands.L133", diagErr);
    }
  }
  return out;
}

async function ackDeviceCommand(deviceCollectorId: string, cmdId: number): Promise<void> {
  const q = localCommandQueue.get(deviceCollectorId);
  if (q) {
    const rest = q.filter((c) => c.id !== cmdId);
    if (rest.length) localCommandQueue.set(deviceCollectorId, rest);
    else localCommandQueue.delete(deviceCollectorId);
  }
  const r = cluster.redis;
  if (r) {
    try {
      await redisAckCmd(r, deviceCollectorId, cmdId);
    } catch (diagErr) {
      logServerDiagIfUnexpected("devices.ackDeviceCommand.L151", diagErr);
    }
  }
}

function parseBoolParam(raw: string | undefined, fallback = false): boolean {
  if (raw === undefined) return fallback;
  const v = raw.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  if (v === "0" || v === "false" || v === "no" || v === "off") return false;
  return fallback;
}

function parsePgTsMs(ts: string | null | undefined): number | null {
  if (!ts) return null;
  const norm = ts.includes("T") ? ts : ts.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00");
  const ms = Date.parse(norm);
  return Number.isNaN(ms) ? null : ms;
}

function capsForMachine(
  m: Pick<MachineRow, "id" | "name" | "collectorTokenHash">,
  user: UserRow,
  settings: Settings,
): Record<string, unknown> | null {
  const keys = [m.collectorTokenHash, m.name, m.name ? normalizeDeviceName(m.name) : null, String(m.id)];
  for (const k of keys) {
    if (!k) continue;
    const caps = getCachedDeviceCapabilities(k, null, user, settings);
    if (caps && typeof caps === "object") return caps;
  }
  return null;
}

function acpAgentsFromCaps(caps: Record<string, unknown> | null): string[] {
  if (!caps) return [];
  return Object.entries(caps)
    .filter(([, v]) => Boolean(v && typeof v === "object" && (v as Record<string, unknown>).protocol === "acp"))
    .map(([k]) => k);
}

function capabilitiesToolIds(caps: Record<string, unknown> | null): string[] {
  if (!caps) return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(caps)) {
    if (k === "environment" || k === "system" || k === "workspace") continue;
    if (!v || typeof v !== "object") continue;
    const rec = v as Record<string, unknown>;
    if (rec.available === false) continue;
    const norm = k === "claude" ? "claude_code" : k;
    if (!out.includes(norm)) out.push(norm);
  }
  return out;
}

function machineHasFeature(caps: Record<string, unknown> | null, name: string | null | undefined, feature: string, user: UserRow, settings: Settings): boolean {
  const env = caps?.environment;
  if (env && typeof env === "object") {
    const features = (env as Record<string, unknown>).features;
    if (Array.isArray(features) && features.includes(feature)) return true;
  }
  return deviceHasFeature(name, feature, user, settings);
}

export const DEVICES_COLLECT_L1_TTL_MS = 60_000;
export const DEVICES_COLLECT_L1_MAX = 64;
export const DEVICES_STATS_L1_TTL_MS = 30_000;
export const DEVICES_STATS_L1_MAX = 128;

interface CollectMetricsL1Entry {
  value: Record<string, Record<string, unknown>>;
  expiresAt: number;
  epoch: number;
}

export interface DeviceStatsResult {
  totals: Record<string, number>;
  tools: Record<string, string[]>;
}

interface DeviceStatsL1Entry {
  value: DeviceStatsResult;
  expiresAt: number;
  cacheEpochToken: string;
  globalEpoch: number;
  userEpoch: number;
}

const collectMetricsL1ByDb = new WeakMap<object, Map<string, CollectMetricsL1Entry>>();
const collectMetricsInflightByDb = new WeakMap<object, Map<string, Promise<Record<string, Record<string, unknown>>>>>();
let collectMetricsL1Epoch = 0;

const deviceStatsL1ByDb = new WeakMap<object, Map<string, DeviceStatsL1Entry>>();
const deviceStatsInflightByDb = new WeakMap<object, Map<string, Promise<DeviceStatsResult>>>();
const deviceStatsUserEpochs = new Map<string, number>();
let deviceStatsGlobalEpoch = 0;

function bumpDeviceStatsUserEpoch(userId: string): void {
  if (!userId) return;
  const prev = deviceStatsUserEpochs.get(userId) ?? 0;
  deviceStatsUserEpochs.delete(userId);
  deviceStatsUserEpochs.set(userId, prev + 1);
  while (deviceStatsUserEpochs.size > 4096) {
    const oldest = deviceStatsUserEpochs.keys().next().value;
    if (oldest === undefined) break;
    deviceStatsUserEpochs.delete(oldest);
  }
}

export function invalidateDeviceStatsL1(userId?: string | null, db?: Db | null): void {
  if (userId) {
    bumpDeviceStatsUserEpoch(userId);
    if (db) {
      const map = deviceStatsL1ByDb.get(db as unknown as object);
      if (map) {
        const prefix = `devices:stats:${userId}:`;
        for (const k of [...map.keys()]) {
          if (k.startsWith(prefix)) map.delete(k);
        }
      }
    }
    return;
  }
  deviceStatsGlobalEpoch += 1;
  deviceStatsUserEpochs.clear();
  if (db) {
    deviceStatsL1ByDb.get(db as unknown as object)?.clear();
  }
}

export function clearDeviceMetricsCachesForTests(): void {
  collectMetricsL1Epoch += 1;
  deviceStatsGlobalEpoch += 1;
  deviceStatsUserEpochs.clear();
}

function getCollectMetricsL1(db: Db, key: string): Record<string, Record<string, unknown>> | null {
  const map = collectMetricsL1ByDb.get(db as unknown as object);
  if (!map) return null;
  const entry = map.get(key);
  if (!entry) return null;
  if (entry.epoch !== collectMetricsL1Epoch || entry.expiresAt <= Date.now()) {
    map.delete(key);
    return null;
  }
  map.delete(key);
  map.set(key, entry);
  return entry.value;
}

function setCollectMetricsL1(db: Db, key: string, value: Record<string, Record<string, unknown>>, expectedEpoch: number): void {
  if (collectMetricsL1Epoch !== expectedEpoch) return;
  const dbKey = db as unknown as object;
  let map = collectMetricsL1ByDb.get(dbKey);
  if (!map) {
    map = new Map();
    collectMetricsL1ByDb.set(dbKey, map);
  }
  const nowMs = Date.now();
  map.delete(key);
  if (map.size >= DEVICES_COLLECT_L1_MAX) {
    for (const [k, e] of map) {
      if (e.epoch !== collectMetricsL1Epoch || e.expiresAt <= nowMs) map.delete(k);
    }
    while (map.size >= DEVICES_COLLECT_L1_MAX) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  map.set(key, { value, expiresAt: nowMs + DEVICES_COLLECT_L1_TTL_MS, epoch: expectedEpoch });
}

function getDeviceStatsL1(db: Db, key: string, userId: string): DeviceStatsResult | null {
  const map = deviceStatsL1ByDb.get(db as unknown as object);
  if (!map) return null;
  const entry = map.get(key);
  if (!entry) return null;
  const curUserEpoch = deviceStatsUserEpochs.get(userId) ?? 0;
  if (
    entry.expiresAt <= Date.now() ||
    entry.globalEpoch !== deviceStatsGlobalEpoch ||
    entry.userEpoch !== curUserEpoch ||
    entry.cacheEpochToken !== getLocalKeyEpochToken(key)
  ) {
    map.delete(key);
    return null;
  }
  map.delete(key);
  map.set(key, entry);
  return entry.value;
}

function setDeviceStatsL1(
  db: Db,
  key: string,
  userId: string,
  value: DeviceStatsResult,
  snap: { cacheEpochToken: string; globalEpoch: number; userEpoch: number },
): void {
  if (
    deviceStatsGlobalEpoch !== snap.globalEpoch ||
    (deviceStatsUserEpochs.get(userId) ?? 0) !== snap.userEpoch ||
    getLocalKeyEpochToken(key) !== snap.cacheEpochToken
  ) {
    return;
  }
  const dbKey = db as unknown as object;
  let map = deviceStatsL1ByDb.get(dbKey);
  if (!map) {
    map = new Map();
    deviceStatsL1ByDb.set(dbKey, map);
  }
  const nowMs = Date.now();
  map.delete(key);
  if (map.size >= DEVICES_STATS_L1_MAX) {
    for (const [k, e] of map) {
      if (e.expiresAt <= nowMs || e.globalEpoch !== deviceStatsGlobalEpoch || e.cacheEpochToken !== getLocalKeyEpochToken(k)) {
        map.delete(k);
      }
    }
    while (map.size >= DEVICES_STATS_L1_MAX) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  map.set(key, {
    value,
    expiresAt: nowMs + DEVICES_STATS_L1_TTL_MS,
    cacheEpochToken: snap.cacheEpochToken,
    globalEpoch: snap.globalEpoch,
    userEpoch: snap.userEpoch,
  });
}

async function loadDeviceStats(
  deps: Deps,
  userId: string,
  includeArchived: boolean,
  machineList: Pick<MachineRow, "id" | "name">[],
): Promise<DeviceStatsResult> {
  if (!machineList.length) return { totals: {}, tools: {} };
  const statsCacheKey = devicesStatsKey(userId, includeArchived);
  const l1Hit = getDeviceStatsL1(deps.db, statsCacheKey, userId);
  if (l1Hit) return l1Hit;

  const snap = {
    cacheEpochToken: getLocalKeyEpochToken(statsCacheKey),
    globalEpoch: deviceStatsGlobalEpoch,
    userEpoch: deviceStatsUserEpochs.get(userId) ?? 0,
  };
  const redis = deps.redis();
  if (redis) {
    const cachedStats = (await cacheGet(redis, statsCacheKey, 15)) as { totals?: Record<string, number>; tools?: Record<string, string[]> } | null;
    if (cachedStats && typeof cachedStats === "object") {
      const normalized: DeviceStatsResult = { totals: cachedStats.totals ?? {}, tools: cachedStats.tools ?? {} };
      setDeviceStatsL1(deps.db, statsCacheKey, userId, normalized, snap);
      return normalized;
    }
  }

  const dbKey = deps.db as unknown as object;
  let inflightMap = deviceStatsInflightByDb.get(dbKey);
  if (!inflightMap) {
    inflightMap = new Map();
    deviceStatsInflightByDb.set(dbKey, inflightMap);
  }
  const inflightKey = `${statsCacheKey}@${snap.cacheEpochToken}:${snap.globalEpoch}:${snap.userEpoch}`;
  const existing = inflightMap.get(inflightKey);
  if (existing) return existing;

  const compute = async (): Promise<DeviceStatsResult> => {
    const machineIds = machineList.map((m) => m.id);
    const totals: Record<string, number> = {};
    const toolsByM: Record<string, string[]> = {};
    const [statsRows, discRows] = await Promise.all([
      deps.db
        .select({ machineId: documents.machineId, toolId: documents.toolId, cnt: sql<number>`count(*)::int` })
        .from(documents)
        .where(and(inArray(documents.machineId, machineIds), ne(documents.toolId, "system")))
        .groupBy(documents.machineId, documents.toolId),
      // Include tools discovered by the daemon before any session files have finished uploading
      deps.db
        .select({ machineId: documents.machineId, content: documents.content })
        .from(documents)
        .where(and(inArray(documents.machineId, machineIds), eq(documents.toolId, "system"), eq(documents.category, "discovery")))
        .orderBy(desc(documents.syncedAt)),
    ]);
    const nameByMid = new Map(machineList.map((m) => [m.id, m.name]));
    for (const r of statsRows) {
      const mname = r.machineId ? (nameByMid.get(r.machineId) ?? "") : "";
      totals[mname] = (totals[mname] ?? 0) + Number(r.cnt ?? 0);
      const list = (toolsByM[mname] ??= []);
      if (r.toolId && r.toolId !== "workspace" && !list.includes(r.toolId)) list.push(r.toolId);
    }
    const seenDiscMid = new Set<string>();
    for (const dr of discRows) {
      if (!dr.machineId || seenDiscMid.has(dr.machineId) || !dr.content) continue;
      seenDiscMid.add(dr.machineId);
      const mname = nameByMid.get(dr.machineId) ?? "";
      if (!mname) continue;
      try {
        const parsed = JSON.parse(dr.content) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const list = (toolsByM[mname] ??= []);
          for (const tid of Object.keys(parsed)) {
            if (tid && tid !== "system" && tid !== "workspace" && !list.includes(tid)) list.push(tid);
          }
        }
      } catch (diagErr) {
        logServerDiagIfUnexpected("devices.top.L592", diagErr, undefined, { ignoreSyntaxError: true });
      }
    }
    const result: DeviceStatsResult = { totals, tools: toolsByM };
    setDeviceStatsL1(deps.db, statsCacheKey, userId, result, snap);
    if (
      redis &&
      deviceStatsGlobalEpoch === snap.globalEpoch &&
      (deviceStatsUserEpochs.get(userId) ?? 0) === snap.userEpoch &&
      getLocalKeyEpochToken(statsCacheKey) === snap.cacheEpochToken
    ) {
      await cacheSet(redis, statsCacheKey, result, 60);
    }
    return result;
  };

  const promise = compute();
  inflightMap.set(inflightKey, promise);
  try {
    return await promise;
  } finally {
    if (inflightMap.get(inflightKey) === promise) {
      inflightMap.delete(inflightKey);
    }
  }
}

async function collectMetrics(deps: Deps, machineIds: string[]): Promise<Record<string, Record<string, unknown>>> {
  if (!machineIds.length) return {};
  const key = `devices:collect:${[...machineIds].sort().join(",")}`;
  const l1Hit = getCollectMetricsL1(deps.db, key);
  if (l1Hit) return l1Hit;

  const epochBefore = collectMetricsL1Epoch;
  const redis = deps.redis();
  if (redis) {
    const cached = (await cacheGet(redis, key, 15)) as Record<string, Record<string, unknown>> | null;
    if (cached) {
      setCollectMetricsL1(deps.db, key, cached, epochBefore);
      return cached;
    }
  }

  const dbKey = deps.db as unknown as object;
  let inflightMap = collectMetricsInflightByDb.get(dbKey);
  if (!inflightMap) {
    inflightMap = new Map();
    collectMetricsInflightByDb.set(dbKey, inflightMap);
  }
  const inflightKey = `${key}@${epochBefore}`;
  const existing = inflightMap.get(inflightKey);
  if (existing) return existing;

  const compute = async (): Promise<Record<string, Record<string, unknown>>> => {
    const out: Record<string, Record<string, unknown>> = {};
    const idArray = sql`ARRAY[${sql.join(
      machineIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    )}]::uuid[]`;

    const [lagRes, auditRes] = await Promise.all([
      deps.db.execute(sql`
        SELECT d.machine_id, count(*)::int AS cnt,
               percentile_cont(0.5) WITHIN GROUP (ORDER BY x.lag) AS p50,
               percentile_cont(0.99) WITHIN GROUP (ORDER BY x.lag) AS p99,
               max(x.lag) AS mx
        FROM (
          SELECT m.document_id, greatest(extract(epoch from m.created_at - m."timestamp"), 0) AS lag
          FROM conversation_messages m
          WHERE m."timestamp" > now() - interval '24 hours'
        ) x
        JOIN documents d ON d.id = x.document_id
        WHERE d.machine_id = ANY(${idArray}) AND d.tool_id NOT IN ('memento', 'system')
        GROUP BY d.machine_id
      `),
      deps.db.execute(sql`
        SELECT d.machine_id, a.outcome, count(*)::int AS cnt,
               coalesce(sum(a.missing), 0)::int AS missing,
               coalesce(sum(a.duplicates), 0)::int AS dups
        FROM message_audit a
        JOIN documents d ON d.id = a.document_id
        WHERE d.machine_id = ANY(${idArray})
        GROUP BY d.machine_id, a.outcome
      `),
    ]);

    for (const r of lagRes as unknown as Record<string, unknown>[]) {
      const mid = String(r.machine_id);
      out[mid] ??= {};
      out[mid]!.lag = {
        messages: Number(r.cnt ?? 0),
        p50: Math.round(Number(r.p50 ?? 0) * 10) / 10,
        p99: Math.round(Number(r.p99 ?? 0) * 10) / 10,
        max: Math.round(Number(r.mx ?? 0)),
      };
    }

    for (const r of auditRes as unknown as Record<string, unknown>[]) {
      const mid = String(r.machine_id);
      const outcome = String(r.outcome ?? "");
      const n = Number(r.cnt ?? 0);
      out[mid] ??= {};
      let audit = out[mid]!.audit as Record<string, number> | undefined;
      if (!audit) {
        audit = { checked: 0, ok: 0, needs_repair: 0, repaired: 0, missing: 0, duplicates: 0 };
        out[mid]!.audit = audit;
      }
      audit.checked! += n;
      if (outcome === "ok" || outcome === "needs_repair" || outcome === "repaired") audit[outcome]! += n;
      if (outcome === "needs_repair" || outcome === "repaired") {
        audit.missing! += Number(r.missing ?? 0);
        audit.duplicates! += Number(r.dups ?? 0);
      }
    }

    setCollectMetricsL1(deps.db, key, out, epochBefore);
    if (redis) {
      await cacheSet(redis, key, out, 300);
    }
    return out;
  };

  const promise = compute();
  inflightMap.set(inflightKey, promise);
  try {
    return await promise;
  } finally {
    if (inflightMap.get(inflightKey) === promise) {
      inflightMap.delete(inflightKey);
    }
  }
}

async function verifyDeviceOwnership(db: Db, settings: Settings, deviceDbId: string, user: UserRow): Promise<MachineRow> {
  const [machine] = await db.select().from(machines).where(eq(machines.id, deviceDbId)).limit(1);
  if (!machine || (!seesAll(user, settings) && machine.userId !== user.id)) {
    throw new HttpError(404, "Device not found");
  }
  return machine;
}

export async function purgeDeviceData(
  db: Db,
  machine: Pick<MachineRow, "id" | "userId">,
  includeSystem: boolean,
  opts: { deleteMachine?: boolean } = {},
) {
  return db.transaction(async (tx) => {
    const docConds = [eq(documents.machineId, machine.id)];
    if (!includeSystem) docConds.push(ne(documents.toolId, "system"));
    const docRows = await tx
      .select({ id: documents.id, projectId: documents.projectId })
      .from(documents)
      .where(and(...docConds));
    const docIds = docRows.map((r) => r.id);
    const touchedProjectIds = [...new Set(docRows.map((r) => r.projectId).filter((pid): pid is string => Boolean(pid)))];

    for (let i = 0; i < docIds.length; i += 500) {
      const batch = docIds.slice(i, i + 500);
      await tx.delete(accessLogs).where(inArray(accessLogs.documentId, batch));
      await tx.delete(conversationMessages).where(inArray(conversationMessages.documentId, batch));
      await tx.delete(documentVersions).where(inArray(documentVersions.documentId, batch));
      await tx.delete(documentEmbeddings).where(inArray(documentEmbeddings.documentId, batch));
      await tx.delete(knowledgeObservations).where(inArray(knowledgeObservations.sourceDocumentId, batch));
      await tx.delete(documents).where(inArray(documents.id, batch));
    }

    // Strictly scope orphan entity cleanup to this machine's owning tenant so other users' entities are never touched.
    let orphanEntityIds: string[] = [];
    if (machine.userId) {
      const orphanEntities = await tx
        .select({ id: knowledgeEntities.id })
        .from(knowledgeEntities)
        .where(
          and(
            eq(knowledgeEntities.userId, machine.userId),
            sql`NOT EXISTS (SELECT 1 FROM knowledge_observations ko WHERE ko.entity_id = ${knowledgeEntities.id})`,
          ),
        );
      orphanEntityIds = orphanEntities.map((e) => e.id);
      if (orphanEntityIds.length) {
        await tx
          .delete(knowledgeRelations)
          .where(or(inArray(knowledgeRelations.sourceId, orphanEntityIds), inArray(knowledgeRelations.targetId, orphanEntityIds)));
        await tx.delete(knowledgeEntities).where(and(eq(knowledgeEntities.userId, machine.userId), inArray(knowledgeEntities.id, orphanEntityIds)));
      }
    }

    // Only consider projects touched by this purge, and verify inside the same transaction that zero documents remain across the entire table.
    let orphanProjectIds: string[] = [];
    if (touchedProjectIds.length) {
      const stillReferenced = await tx
        .selectDistinct({ projectId: documents.projectId })
        .from(documents)
        .where(inArray(documents.projectId, touchedProjectIds));
      const referencedSet = new Set(stillReferenced.map((r) => r.projectId).filter((pid): pid is string => Boolean(pid)));
      orphanProjectIds = touchedProjectIds.filter((pid) => !referencedSet.has(pid));
      if (orphanProjectIds.length) {
        await tx.delete(projects).where(inArray(projects.id, orphanProjectIds));
      }
    }

    await tx.delete(syncState).where(eq(syncState.machineId, machine.id));
    if (opts.deleteMachine) {
      await tx.delete(machines).where(eq(machines.id, machine.id));
    }
    return {
      documents_deleted: docIds.length,
      orphaned_entities_deleted: orphanEntityIds.length,
      orphaned_projects_deleted: orphanProjectIds.length,
    };
  });
}

async function invalidateDeviceCaches(
  deps: Deps,
  userId: string,
  machineOwnerId?: string | null,
  machineId?: string | null,
): Promise<void> {
  if (machineId) {
    invalidateMachineLookupCache(deps.db, machineId);
  }
  invalidateDeviceStatsL1(userId, deps.db);
  invalidateUserMachineIdsCache(userId);
  if (machineOwnerId && machineOwnerId !== userId) {
    invalidateDeviceStatsL1(machineOwnerId, deps.db);
    invalidateUserMachineIdsCache(machineOwnerId);
  }
  await cacheDeletePrefixes(deps.redis(), deviceInvalidationPrefixes(userId));
}

function conversationOwnerVerifier(db: Db) {
  return async (convId: string, userId: string): Promise<boolean> => {
    const validConvId = normalizeUuid(convId);
    if (!validConvId) return false;
    try {
      const [row] = await db
        .select({ id: askConversations.id })
        .from(askConversations)
        .where(and(eq(askConversations.id, validConvId), eq(askConversations.userId, userId)))
        .limit(1);
      return Boolean(row);
    } catch {
      return false;
    }
  };
}

async function statOnDevices(
  deps: Deps,
  user: UserRow,
  mids: string[] | null,
  deviceId: string,
  targetMachine: MachineRow | null,
  devToken: string,
  cleanPath: string,
  allowSeesAll = true,
): Promise<[Record<string, unknown>, string]> {
  const canSeeAll = allowSeesAll && seesAll(user, deps.settings);
  let st: Record<string, unknown> = { exists: false, error: "offline" };
  const canProbeDirect = canSeeAll || Boolean(targetMachine && (mids === null || mids.includes(targetMachine.id)));
  if (canProbeDirect && devToken && devToken !== "auto") {
    st = await wsManager.requestFileStat(devToken, cleanPath);
    const errMsg = String(st.error ?? "").toLowerCase();
    if (!st.exists && (errMsg.includes("not found") || errMsg.includes("enoent"))) return [st, devToken];
    if (!st.exists && canSeeAll && deviceId !== devToken && deviceId !== "auto") {
      st = await wsManager.requestFileStat(deviceId, cleanPath);
    }
    if (!st.exists && targetMachine?.name) st = await wsManager.requestFileStat(targetMachine.name, cleanPath);
  }

  if (!st.exists && (deviceId === "auto" || !targetMachine)) {
    const machineList = canSeeAll
      ? await deps.db.select().from(machines)
      : mids && mids.length
        ? await deps.db.select().from(machines).where(inArray(machines.id, mids))
        : [];
    const candidates: string[] = [];
    for (const m of machineList) {
      for (const alias of [m.collectorTokenHash, m.name]) {
        if (alias && !candidates.includes(alias)) candidates.push(alias);
      }
    }
    if (canSeeAll) {
      for (const cid of wsManager.connectedIds()) if (!candidates.includes(cid)) candidates.push(cid);
    }
    for (const cand of candidates) {
      if (wsManager.hasDevice(cand) && cand !== devToken) {
        const cst = await wsManager.requestFileStat(cand, cleanPath, 5);
        if (cst.exists) return [cst, cand];
      }
    }
  }
  return [st, devToken];
}

function guessMime(cleanPath: string): string {
  const ext = extname(cleanPath).toLowerCase();
  const map: Record<string, string> = {
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".mov": "video/quicktime",
    ".webm": "video/webm",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".m4a": "audio/mp4",
    ".aac": "audio/mp4",
    ".srt": "text/vtt; charset=utf-8",
    ".vtt": "text/vtt; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".ppt": "application/vnd.ms-powerpoint",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".xls": "application/vnd.ms-excel",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".doc": "application/vnd.ms-word",
    ".pdf": "application/pdf",
    ".csv": "text/csv; charset=utf-8",
    ".tsv": "text/tab-separated-values; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".markdown": "text/markdown; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".log": "text/plain; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".xml": "application/xml",
    ".zip": "application/zip",
  };
  return map[ext] ?? "application/octet-stream";
}

function iceServers(settings: Settings): string[] {
  return (settings.stunUrls || "")
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);
}

const LOGIN_ACTIONS = new Set(["status", "start", "submit", "poll", "cancel"]);
const LOGIN_AGENTS = new Set(["", "claude", "codex", "agy"]);

export const deviceRoutes = new Hono<AppEnv>();

const p2pOfferBodySchema = z.object({
  sdp: z.string(),
});

const agentLoginBodySchema = z.object({
  action: optionalNullableString,
  agent: optionalNullableString,
  code: optionalNullableString,
});

const createRemoteDirBodySchema = z.object({
  parent: optionalNullableString,
  name: optionalNullableString,
});

// 1. Device list with L1/L2 caching and ETag 304
deviceRoutes.get("", async (c) => {
  const user = await currentUser(c);
  const { db, settings } = c.var.deps;
  const incArch = parseBoolParam(c.req.query("include_archived"), false);
  const listCacheKey = `devices:list:${user.id}:${incArch ? "True" : "False"}`;
  const ifNoneMatch = c.req.header("if-none-match");

  const cached = (await cacheGet(c.var.deps.redis(), listCacheKey, 3)) as { etag?: string; data?: string } | null;
  if (cached && typeof cached === "object" && cached.etag && cached.data) {
    if (matchesEtag(ifNoneMatch, cached.etag)) {
      return new Response(null, { status: 304, headers: { ETag: cached.etag, "Cache-Control": "private, no-cache" } });
    }
    return new Response(cached.data, {
      status: 200,
      headers: { "Content-Type": "application/json", ETag: cached.etag, "Cache-Control": "private, no-cache" },
    });
  }

  const canSeeAll = seesAll(user, settings);
  let machineList: MachineRow[];
  if (!incArch) {
    const activeAll = await listActiveMachinesCached(db);
    machineList = canSeeAll ? activeAll : activeAll.filter((m) => m.userId === user.id);
  } else {
    const conds = [isNull(machines.mergedInto)];
    if (!canSeeAll) conds.push(eq(machines.userId, user.id));
    machineList = await db
      .select()
      .from(machines)
      .where(and(...conds))
      .orderBy(desc(sql`coalesce(${machines.lastHeartbeat}, '1970-01-01'::timestamptz)`));
  }

  const items: Record<string, unknown>[] = [];
  if (machineList.length) {
    const machineIds = machineList.map((m) => m.id);
    const [{ totals: totalsByName, tools: toolsByName }, collectByMid] = await Promise.all([
      loadDeviceStats(c.var.deps, user.id, incArch, machineList),
      collectMetrics(c.var.deps, machineIds),
    ]);
    const seenNames = new Set<string>();
    const nowMs = Date.now();
    for (const m of machineList) {
      if (seenNames.has(m.name)) continue;
      seenNames.add(m.name);
      const hbMs = parsePgTsMs(m.lastHeartbeat);
      const ageSec = hbMs !== null ? (nowMs - hbMs) / 1000 : null;
      const candidates = [m.collectorTokenHash, m.name, normalizeDeviceName(m.name), String(m.id)];
      const hasWs = candidates.some((cand) => Boolean(cand && wsManager.hasDevice(cand)));
      const isOnline = hasWs || (ageSec !== null && ageSec < 180);
      const isArch = Boolean(m.isArchived);
      const pStatus = (m.profileStatus && typeof m.profileStatus === "object" ? m.profileStatus : {}) as Record<string, unknown>;
      const cStatus = m.collectStatus && typeof m.collectStatus === "object" && Object.keys(m.collectStatus as object).length ? m.collectStatus : null;

      const caps = capsForMachine(m, user, settings);
      const mergedTools = [...(toolsByName[m.name] ?? [])];
      for (const tid of capabilitiesToolIds(caps)) {
        if (!mergedTools.includes(tid)) mergedTools.push(tid);
      }

      items.push({
        id: String(m.id),
        name: m.name,
        device_id: m.collectorTokenHash,
        collector_version: m.collectorVersion,
        last_heartbeat: pgToIso(m.lastHeartbeat),
        online: isOnline && !isArch,
        created_at: pgToIso(m.createdAt),
        document_count: totalsByName[m.name] ?? 0,
        tools: mergedTools,
        is_archived: isArch,
        archived_at: pgToIso(m.archivedAt),
        direct_endpoints: Array.isArray(pStatus.direct_endpoints) ? pStatus.direct_endpoints : [],
        blueprint: pStatus.blueprint ?? null,
        agent_login: machineHasFeature(caps, m.name, "agent_login", user, settings),
        acp_agents: acpAgentsFromCaps(caps),
        mcp: pStatus.mcp ?? null,
        collect: cStatus,
        ...(collectByMid[String(m.id)] ?? {}),
      });
    }
  }

  const serialized = JSON.stringify(items);
  const etag = `"${createHash("md5").update(serialized, "utf8").digest("hex")}"`;
  await cacheSet(c.var.deps.redis(), listCacheKey, { etag, data: serialized }, 5);

  if (matchesEtag(ifNoneMatch, etag)) {
    return new Response(null, { status: 304, headers: { ETag: etag, "Cache-Control": "private, no-cache" } });
  }
  return new Response(serialized, {
    status: 200,
    headers: { "Content-Type": "application/json", ETag: etag, "Cache-Control": "private, no-cache" },
  });
});

// 2. Collector command polling (must come before /:device_db_id)
deviceRoutes.get("/commands", async (c) => {
  const collectorUser = await verifyCollectorToken(c);
  const xDeviceId = requiredHeader(c, "x-device-id");
  const xVersion = c.req.header("x-collector-version") ?? "";
  const tokenKey = machineTokenLookupKey(xDeviceId);
  let machine = getCachedMachine(c.var.deps.db, tokenKey);
  if (!machine) {
    const lookupSnap = captureMachineLookupSnapshot(c.var.deps.db, tokenKey);
    const [fetched] = await c.var.deps.db.select().from(machines).where(eq(machines.collectorTokenHash, xDeviceId)).limit(1);
    machine = fetched ?? null;
    if (machine && isCacheableMachine(machine)) {
      setCachedMachine(c.var.deps.db, tokenKey, machine, lookupSnap);
    }
  }
  if (machine) {
    if (machine.userId && machine.userId !== collectorUser.id && !seesAll(collectorUser, c.var.deps.settings)) {
      throw new HttpError(403, "Device access denied");
    }
    const nowMs = Date.now();
    const wasOffline = !machine.isArchived && !isHeartbeatOnline(machine.lastHeartbeat, nowMs) && !wsManager.hasDevice(xDeviceId);
    const patch: Partial<typeof machines.$inferInsert> = {};
    if (shouldWriteHeartbeat(machine.lastHeartbeat, nowMs)) patch.lastHeartbeat = new Date(nowMs).toISOString();
    if (xVersion && machine.collectorVersion !== xVersion) patch.collectorVersion = xVersion;
    if (Object.keys(patch).length) {
      await c.var.deps.db.update(machines).set(patch).where(eq(machines.id, machine.id));
      const updatedMachine: MachineRow = { ...machine, ...(patch as Partial<MachineRow>) };
      if (isCacheableMachine(updatedMachine)) {
        refreshCachedMachineById(c.var.deps.db, updatedMachine, { ensureTokenKey: true });
      }
    }
    if (wasOffline) {
      await notifyDeviceStatusChange(c.var.deps, machine, { online: true });
    }
  }
  return c.json(await listPendingCommands(xDeviceId));
});

deviceRoutes.post("/commands/:cmd_id/ack", async (c) => {
  const collectorUser = await verifyCollectorToken(c);
  const xDeviceId = requiredHeader(c, "x-device-id");
  const cachedMachine = getCachedMachine(c.var.deps.db, machineTokenLookupKey(xDeviceId));
  const machine =
    cachedMachine ??
    (
      await c.var.deps.db
        .select({ id: machines.id, userId: machines.userId })
        .from(machines)
        .where(eq(machines.collectorTokenHash, xDeviceId))
        .limit(1)
    )[0];
  if (machine && machine.userId && machine.userId !== collectorUser.id && !seesAll(collectorUser, c.var.deps.settings)) {
    throw new HttpError(403, "Device access denied");
  }
  const cmdId = Number(c.req.param("cmd_id"));
  if (!Number.isInteger(cmdId)) {
    throw new HttpError(422, [{ type: "int_parsing", loc: ["path", "cmd_id"], msg: "Invalid integer", input: c.req.param("cmd_id") }]);
  }
  await ackDeviceCommand(xDeviceId, cmdId);
  return c.json({ status: "acked", command_id: cmdId });
});

// 3. Discovery
deviceRoutes.get("/:device_db_id/discovery", async (c) => {
  const user = await currentUser(c);
  const deviceDbId = pathUuid(c, "device_db_id");
  const machine = await verifyDeviceOwnership(c.var.deps.db, c.var.deps.settings, deviceDbId, user);
  const [doc] = await c.var.deps.db
    .select()
    .from(documents)
    .where(and(eq(documents.toolId, "system"), eq(documents.category, "discovery"), eq(documents.machineId, deviceDbId)))
    .orderBy(desc(documents.syncedAt))
    .limit(1);
  if (!doc || !doc.content) return c.json({ device_id: deviceDbId, tools: {} });
  let toolsData: unknown = {};
  try {
    toolsData = JSON.parse(doc.content);
  } catch {
    toolsData = {};
  }
  return c.json({ device_id: deviceDbId, device_name: machine.name, synced_at: pgToIso(doc.syncedAt), tools: toolsData });
});

// 4. Delete / Archive / Unarchive / Purge
deviceRoutes.delete("/:device_db_id", async (c) => {
  const user = await currentUser(c);
  const deviceDbId = pathUuid(c, "device_db_id");
  const keepData = parseBoolParam(c.req.query("keep_data"), false);
  const machine = await verifyDeviceOwnership(c.var.deps.db, c.var.deps.settings, deviceDbId, user);

  if (keepData) {
    await c.var.deps.db
      .update(machines)
      .set({ isArchived: true, archivedAt: new Date().toISOString() })
      .where(eq(machines.id, deviceDbId));
    await invalidateDeviceCaches(c.var.deps, user.id, machine.userId, machine.id);
    return c.json({
      status: "archived",
      device_id: deviceDbId,
      name: machine.name,
      keep_data: true,
      documents_deleted: 0,
      orphaned_entities_deleted: 0,
      orphaned_projects_deleted: 0,
    });
  }
  const stats = await purgeDeviceData(c.var.deps.db, machine, true, { deleteMachine: true });
  await invalidateDeviceCaches(c.var.deps, user.id, machine.userId, machine.id);
  return c.json({ status: "deleted", device_id: deviceDbId, name: machine.name, keep_data: false, ...stats });
});

deviceRoutes.post("/:device_db_id/archive", async (c) => {
  const user = await currentUser(c);
  const deviceDbId = pathUuid(c, "device_db_id");
  const machine = await verifyDeviceOwnership(c.var.deps.db, c.var.deps.settings, deviceDbId, user);
  await c.var.deps.db
    .update(machines)
    .set({ isArchived: true, archivedAt: new Date().toISOString() })
    .where(eq(machines.id, deviceDbId));
  await invalidateDeviceCaches(c.var.deps, user.id, machine.userId, machine.id);
  return c.json({ status: "archived", device_id: deviceDbId, name: machine.name, keep_data: true });
});

deviceRoutes.post("/:device_db_id/unarchive", async (c) => {
  const user = await currentUser(c);
  const deviceDbId = pathUuid(c, "device_db_id");
  const machine = await verifyDeviceOwnership(c.var.deps.db, c.var.deps.settings, deviceDbId, user);
  await c.var.deps.db.update(machines).set({ isArchived: false, archivedAt: null }).where(eq(machines.id, deviceDbId));
  await invalidateDeviceCaches(c.var.deps, user.id, machine.userId, machine.id);
  return c.json({ status: "unarchived", device_id: deviceDbId, name: machine.name });
});

deviceRoutes.delete("/:device_db_id/purge", async (c) => {
  const user = await currentUser(c);
  const deviceDbId = pathUuid(c, "device_db_id");
  const machine = await verifyDeviceOwnership(c.var.deps.db, c.var.deps.settings, deviceDbId, user);
  const stats = await purgeDeviceData(c.var.deps.db, machine, false);
  await invalidateDeviceCaches(c.var.deps, user.id, machine.userId);
  return c.json({ status: "purged", device_id: deviceDbId, name: machine.name, ...stats });
});

const ALLOWED_DEVICE_COMMANDS = new Set(["resync", "rediscover", "upload_logs", "resync_files", "session_rename"]);

// 5. Queue command to device
deviceRoutes.post("/:device_db_id/command", async (c) => {
  const user = await currentUser(c);
  const deviceDbId = pathUuid(c, "device_db_id");
  const action = (c.req.query("action") || "resync").trim();
  if (!ALLOWED_DEVICE_COMMANDS.has(action)) {
    throw new HttpError(400, `Unsupported device command action: ${action}`);
  }
  const machine = await verifyDeviceOwnership(c.var.deps.db, c.var.deps.settings, deviceDbId, user);

  if (action === "resync") {
    await c.var.deps.db.transaction(async (tx) => {
      const docRows = await tx.select({ id: documents.id }).from(documents).where(eq(documents.machineId, deviceDbId));
      const docIds = docRows.map((r) => r.id);
      for (let i = 0; i < docIds.length; i += 500) {
        const batch = docIds.slice(i, i + 500);
        await tx.delete(documentEmbeddings).where(inArray(documentEmbeddings.documentId, batch));
        await tx.delete(knowledgeObservations).where(inArray(knowledgeObservations.sourceDocumentId, batch));
      }
      if (docIds.length) {
        await tx.execute(sql`UPDATE documents SET metadata = metadata - '_graph_hash' WHERE machine_id = ${deviceDbId}::uuid AND metadata ? '_graph_hash'`);
      }
    });
  }

  const cmdId = await enqueueCommand(machine.collectorTokenHash, action);
  await wsManager.sendJson(machine.collectorTokenHash, { type: "commands_pending" }).catch((diagErr) => { logServerDiagIfUnexpected("devices.top.L800", diagErr); });
  return c.json({ status: "queued", command_id: cmdId, action, device: machine.name });
});

// The log the device uploaded last (ask for a fresh one with POST /:id/command?action=upload_logs)
deviceRoutes.get("/:device_db_id/logs", async (c) => {
  const user = await currentUser(c);
  const deviceDbId = pathUuid(c, "device_db_id");
  const machine = await verifyDeviceOwnership(c.var.deps.db, c.var.deps.settings, deviceDbId, user);
  const log = await loadDeviceLog(c.var.deps, String(machine.id));
  return c.json({ device: machine.name, uploaded_at: log?.at ?? null, lines: log?.lines ?? [] });
});

// 6. File locate & P2P offer & Agent CLI login
async function authorizedMachine(c: { var: { deps: Deps }; req: { path: string; method: string; header: (k: string) => string | undefined; raw: Request } }, deviceId: string, user: UserRow) {
  const { db, settings } = c.var.deps;
  const targetMachine = await findMachineByIdOrHash(db, settings, deviceId, user);
  const mids = await userMachineIds(db, user, settings);
  if (!seesAll(user, settings) && targetMachine && mids !== null && !mids.includes(targetMachine.id)) {
    throw new HttpError(403, "Device access denied");
  }
  if (targetMachine && targetMachine.userId && targetMachine.userId !== user.id) {
    await recordAudit(db, user, "device.access_other_user", auditRequest(c as never), {
      targetUserId: targetMachine.userId,
      detail: { device: targetMachine.name },
    });
  }
  return { targetMachine, mids };
}

deviceRoutes.get("/:device_id/files/locate", async (c) => {
  const { db, settings } = c.var.deps;
  const user = await currentUser(c);
  const deviceId = c.req.param("device_id");
  const pathParam = queryRequiredString(c, "path");
  const { targetMachine, mids } = await authorizedMachine(c, deviceId, user);
  const allowSeesAll = seesAll(user, settings);
  if (!allowSeesAll && deviceId !== "auto" && (!targetMachine || (mids !== null && !mids.includes(targetMachine.id)))) {
    throw new HttpError(403, "Device access denied");
  }
  const cleanPath = cleanDevicePath(pathParam);
  const userScope = userCacheScope(user);
  const devScope = targetMachine?.collectorTokenHash || deviceId;

  if (
    (chatImageStorageKey(user.id, cleanPath) && (await loadChatImage(settings, user.id, cleanPath))) ||
    (chatAttachmentRefKey(user.id, cleanPath) && (await headChatAttachment(settings, user.id, cleanPath))) ||
    lookupKnownCache(userScope, devScope, cleanPath) !== null
  ) {
    return c.json({ local: true });
  }
  const srvRes = await resolveServerFileAccess(cleanPath, {
    userId: user.id,
    allowSeesAll,
    verifyConversationOwner: conversationOwnerVerifier(db),
  });
  if (srvRes.status === "forbidden") throw new HttpError(403, "File access denied");
  if (srvRes.status === "ok") return c.json({ local: true });
  const cached = await getCachedStat(cleanPath, userScope);
  if (cached && cached[0] > 0) {
    const sharedKey = diskCacheKey(userScope, cached[1], cleanPath, cached[0]);
    if (await hasSharedMediaCache(c.var.deps.settings, sharedKey, cached[0])) {
      return c.json({ local: true });
    }
    if (deviceId === "auto" || !targetMachine) {
      return c.json({ device: cached[1], size: cached[0], ice_servers: iceServers(c.var.deps.settings) });
    }
  }
  const initialToken = targetMachine ? targetMachine.collectorTokenHash : deviceId;
  const [st, devToken] = await statOnDevices(c.var.deps, user, mids, deviceId, targetMachine, initialToken, cleanPath);
  if (!st.exists) {
    throw new HttpError(404, `File not found on any online device: ${String(st.error || "offline")}`);
  }
  const size = Number(st.size ?? st.total_size ?? 0);
  if (size > 0) await setCachedStat(cleanPath, size, devToken, userScope);
  return c.json({ device: devToken, size, ice_servers: iceServers(c.var.deps.settings) });
});

deviceRoutes.post("/:device_id/p2p/offer", async (c) => {
  const user = await currentUser(c);
  const deviceId = c.req.param("device_id");
  const body = await parseJsonBody(c, p2pOfferBodySchema);
  const { targetMachine } = await authorizedMachine(c, deviceId, user);
  if (!targetMachine && !seesAll(user, c.var.deps.settings)) throw new HttpError(404, "Unknown device");
  const token = targetMachine?.collectorTokenHash || deviceId;
  if (!wsManager.hasDevice(token)) throw new HttpError(409, "Device is offline");
  const res = await wsManager.requestP2pAnswer(token, body.sdp, iceServers(c.var.deps.settings));
  if (res.error || !res.sdp) throw new HttpError(502, String(res.error || "no answer from device"));
  return c.json({ sdp: res.sdp });
});

deviceRoutes.post("/:device_db_id/agent-login", async (c) => {
  assertRemoteExec(c.var.deps.settings);
  const user = await currentUser(c);
  const deviceDbId = pathUuid(c, "device_db_id");
  const body = await parseJsonBody(c, agentLoginBodySchema);
  const action = body.action ?? "status";
  const agent = body.agent ?? "";
  const code = body.code ?? "";
  if (!LOGIN_ACTIONS.has(action) || !LOGIN_AGENTS.has(agent) || (action !== "status" && !agent)) {
    throw new HttpError(400, "Bad action or agent");
  }
  if (code.length > 4096) throw new HttpError(400, "Code too long");

  const machine = await verifyDeviceOwnership(c.var.deps.db, c.var.deps.settings, deviceDbId, user);
  const token = [machine.collectorTokenHash, machine.name, normalizeDeviceName(machine.name)].find((x) => Boolean(x && wsManager.hasDevice(x)));
  if (!token) throw new HttpError(409, "设备不在线");
  if (!deviceHasFeature(machine.name, "agent_login", user, c.var.deps.settings)) {
    throw new HttpError(409, "这台设备的 Memento 还不支持在网页上登录智能体，升级到 1.0.106 及以上");
  }
  const timeoutSec = action === "start" ? 30 : action === "submit" ? 60 : 40;
  const res = await wsManager.requestDevice(token, { type: "agent_login_req", action, agent, code }, timeoutSec);
  if (res.error) throw new HttpError(res.code === "timeout" ? 504 : 502, String(res.error));
  const out = { ...res };
  delete out.type;
  delete out.req_id;
  return c.json(out);
});

// 7. File streaming (GET & HEAD, with or without /:filename)
async function handleStreamDeviceFile(c: Context<AppEnv>, filenameParam?: string): Promise<Response> {
  const { db, settings } = c.var.deps;
  const deviceId = c.req.param("device_id") ?? "";
  const pathParam = queryRequiredString(c, "path");
  const shareToken = c.req.query("share_token") ?? null;
  const fileExp = queryOptionalInt(c, "file_exp");
  const fileSig = c.req.query("file_sig") ?? null;

  let cleanPath = cleanDevicePath(pathParam);
  const rawCleanPath = cleanPath;
  let isShareAccess = false;
  const viewer: UserRow | null = await optionalUser(c);
  let user: UserRow | null = viewer;

  // Evaluate explicit share_token even when the visitor is logged in as another Memento user
  // (e.g. User B viewing User A's public or directed share link); keep ?token= fallback only when anonymous.
  const effectiveToken = shareToken || (!viewer ? c.req.query("token") || null : null);
  if (effectiveToken) {
    const [stLink] = await db
      .select()
      .from(shareLinks)
      .where(and(eq(shareLinks.token, effectiveToken), isNull(shareLinks.revokedAt)))
      .limit(1);
    if (stLink) {
      const expMs = parsePgTsMs(stLink.expiresAt);
      const expired = expMs !== null && expMs <= Date.now();
      if (expired) throw new HttpError(403, "Share link expired or restricted");
      if (stLink.targetUserId !== null) {
        if (!viewer || (viewer.id !== stLink.targetUserId && viewer.id !== stLink.ownerUserId)) {
          throw new HttpError(403, "Share link expired or restricted");
        }
      }
      if (deviceId === "auto" || !shareFileSignatureOk(settings.secretKey, effectiveToken, deviceId, rawCleanPath, fileExp, fileSig)) {
        throw new HttpError(403, "Share file link expired or not signed");
      }
      const [owner] = await db.select(AUTH_USER_COLUMNS).from(users).where(eq(users.id, stLink.ownerUserId)).limit(1);
      if (!owner || owner.status !== "active") throw new HttpError(403, "Share owner inactive");
      user = hydrateAuthUser(owner);
      isShareAccess = true;
    } else if (shareToken) {
      throw new HttpError(403, "Share link expired or restricted");
    }
  }
  if (!user) user = await currentUserFlexible(c);

  const targetMachine = await findMachineByIdOrHash(db, settings, deviceId, user);
  const mids = await userMachineIds(db, user, settings);
  const allowSeesAll = !isShareAccess && seesAll(user, settings);
  if (!allowSeesAll) {
    if (deviceId !== "auto" && !targetMachine) throw new HttpError(403, "Device access denied");
    if (targetMachine && mids !== null && !mids.includes(targetMachine.id)) throw new HttpError(403, "Device access denied");
    if (isShareAccess && (!targetMachine || (mids !== null && !mids.includes(targetMachine.id)))) {
      throw new HttpError(403, "Device access denied");
    }
  }

  const ext = extname(cleanPath).toLowerCase();
  const mimeType = guessMime(cleanPath);

  const kept = await loadChatImage(settings, user.id, rawCleanPath);
  if (kept) {
    const [data, keptType] = kept;
    return new Response(c.req.method === "HEAD" ? null : new Uint8Array(data), {
      status: 200,
      headers: {
        "Content-Type": keptType,
        "Content-Length": String(data.length),
        "Cache-Control": "private, max-age=86400",
        "Accept-Ranges": "none",
      },
    });
  }

  const keptAtt = await headChatAttachment(settings, user.id, rawCleanPath);
  if (keptAtt) {
    const totalAttSize = keptAtt.size;
    const rangeHdr = c.req.header("range");
    const baseHeaders: Record<string, string> = {
      "Content-Type": keptAtt.contentType,
      "Cache-Control": "private, max-age=86400",
      "Accept-Ranges": "bytes",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox",
    };
    const [start, end, statusCode] = parseByteRange(rangeHdr, totalAttSize);
    const contentLen = end - start + 1;
    const headers: Record<string, string> = {
      ...baseHeaders,
      "Content-Length": String(contentLen),
      ...(statusCode === 206 ? { "Content-Range": `bytes ${start}-${end}/${totalAttSize}` } : {}),
    };
    if (c.req.method === "HEAD") {
      return new Response(null, { status: statusCode, headers });
    }
    const body = await openRangeStream(settings, keptAtt.key, start, end, { kind: "file" });
    if (!body) throw new HttpError(404, "Attachment file not found");
    return new Response(body, { status: statusCode, headers });
  }

  const userScope = userCacheScope(user);
  let devToken = targetMachine ? targetMachine.collectorTokenHash : deviceId;
  let cacheKey = "";
  let totalSize = 0;

  const serverAccessOpts = {
    userId: user.id,
    allowSeesAll,
    verifyConversationOwner: conversationOwnerVerifier(db),
  };
  let srvRes = await resolveServerFileAccess(cleanPath, serverAccessOpts);
  if (srvRes.status === "forbidden") throw new HttpError(403, "File access denied");
  if (srvRes.status === "not_found" && cleanPath.includes("_720p")) {
    srvRes = await resolveServerFileAccess(cleanPath.replace("_720p", ""), serverAccessOpts);
    if (srvRes.status === "forbidden") throw new HttpError(403, "File access denied");
  }
  const srvCopy = srvRes.status === "ok" ? srvRes.path : null;
  let isLocal = srvCopy !== null;
  let isSharedCache = false;
  if (srvCopy) cleanPath = srvCopy;

  const cacheDir = await getMediaCacheDir();
  if (!isLocal) {
    const known = lookupKnownCache(userScope, devToken, rawCleanPath);
    if (known && (await fileMatchesSize(known[1], known[0]))) {
      cleanPath = known[1];
      isLocal = true;
      totalSize = known[0];
    }
  }

  if (isLocal) {
    if (totalSize <= 0) totalSize = (await stat(cleanPath)).size;
  } else {
    const cachedStat = await getCachedStat(rawCleanPath, userScope);
    if (cachedStat && cachedStat[0] > 0) {
      totalSize = cachedStat[0];
      if (!isShareAccess && (deviceId === "auto" || !targetMachine)) devToken = cachedStat[1];
    }
    if (totalSize <= 0) {
      const negKey = `${userScope}:${devToken}:${rawCleanPath}`;
      if (isNegativeStatCached(negKey)) {
        throw new HttpError(404, `File not found on device (cached 404): ${rawCleanPath}`);
      }
      const [st, resolvedToken] = await statOnDevices(c.var.deps, user, mids, deviceId, targetMachine, devToken, cleanPath, allowSeesAll);
      devToken = resolvedToken;
      const errMsg = String(st.error ?? "");
      if (!st.exists && (errMsg.toLowerCase().includes("not found") || errMsg.toLowerCase().includes("enoent"))) {
        recordNegativeStat(negKey);
      }
      if (!st.exists) {
        const msg = errMsg || "offline";
        if (msg === "offline") throw new HttpError(404, `Target device is offline or disconnected from WebSocket: ${deviceId}`);
        throw new HttpError(404, `File not found on device (${cleanPath}): ${msg}`);
      }
      totalSize = Number(st.size ?? st.total_size ?? 0);
      if (totalSize > 0 && devToken) await setCachedStat(rawCleanPath, totalSize, devToken, userScope);
    }

    if (totalSize > 0) {
      cacheKey = diskCacheKey(userScope, devToken, rawCleanPath, totalSize);
      const cachedFilePath = join(cacheDir, `${cacheKey}${ext}`);
      if (await fileMatchesSize(cachedFilePath, totalSize)) {
        cleanPath = cachedFilePath;
        isLocal = true;
        rememberKnownCache(userScope, devToken, rawCleanPath, totalSize, cachedFilePath);
      } else if (canUseSharedMediaCache(settings, totalSize) && (await hasSharedMediaCache(settings, cacheKey, totalSize))) {
        isSharedCache = true;
      }
    }
  }

  const etagKey = createHash("sha256").update(`${userScope}:${devToken}:${rawCleanPath}:${totalSize}`, "utf8").digest("hex").slice(0, 24);
  const etag = `"${etagKey}"`;
  const rangeHeader = c.req.header("range");
  const ifNoneMatch = c.req.header("if-none-match");
  if (ifNoneMatch && ifNoneMatch.replace(/^[ "]+|[ "]+$/g, "") === etagKey && !rangeHeader) {
    return new Response(null, {
      status: 304,
      headers: {
        ETag: etag,
        "Cache-Control": "private, max-age=604800, stale-while-revalidate=86400",
        "Accept-Ranges": "bytes",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  const [start, end, statusCode] = parseByteRange(rangeHeader, totalSize);
  const contentLength = totalSize > 0 ? end - start + 1 : 0;

  if (!isLocal && !isSharedCache && totalSize > 0 && totalSize <= 250 * 1024 * 1024) {
    cacheKey = diskCacheKey(userScope, devToken, rawCleanPath, totalSize);
    const cachedFilePath = join(cacheDir, `${cacheKey}${ext}`);
    const isProbe = start === 0 && end <= 1;
    const runtimeCfg = await getRuntimeSystemSettings(db, settings, c.var.deps.redis());
    const cacheBudget = { mediaCacheMaxBytes: runtimeCfg.media_cache_max_mb * 1024 * 1024 };
    if (!isProbe && !activePrefetchTasks.has(cacheKey) && (await makeRoomFor(cacheDir, totalSize, cacheBudget))) {
      prefetchReserved.set(cacheKey, totalSize);
      activePrefetchTasks.add(cacheKey);
      cluster.spawn(() =>
        backgroundPrefetchMedia({
          devToken,
          deviceId: allowSeesAll ? deviceId : devToken,
          targetMachineName: targetMachine?.name ?? null,
          cleanPath: rawCleanPath,
          totalSize,
          cachedPath: cachedFilePath,
          cacheKey,
          userScope,
          settings,
          contentType: mimeType,
        }),
      );
    }
  }

  const quotedFname = encodeURIComponent(filenameParam || basename(rawCleanPath) || "media-file");
  const headers: Record<string, string> = {
    "Content-Type": mimeType,
    "Accept-Ranges": "bytes",
    "Content-Length": String(contentLength),
    "Content-Disposition": `inline; filename="${quotedFname}"; filename*=UTF-8''${quotedFname}`,
    ETag: etag,
    "Cache-Control": "private, max-age=604800, stale-while-revalidate=86400",
    "X-Content-Type-Options": "nosniff",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Range, Authorization, Content-Type, If-None-Match",
    "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges, Content-Disposition, ETag, Cache-Control",
  };
  if (SANDBOXED_INLINE_EXTS.has(ext) || mimeType.startsWith("text/html") || mimeType.startsWith("image/svg") || mimeType.startsWith("application/xhtml")) {
    headers["Content-Security-Policy"] = "sandbox";
  }
  if (statusCode === 206) headers["Content-Range"] = `bytes ${start}-${end}/${totalSize}`;

  if (c.req.method === "HEAD") return new Response(null, { status: statusCode, headers });

  if (!isLocal && isSharedCache && cacheKey && totalSize > 0) {
    const sharedStream = await openSharedMediaCacheStream(settings, cacheKey, start, end);
    if (sharedStream) {
      return new Response(sharedStream, { status: statusCode, headers });
    }
  }

  const localCopy = isLocal;
  const streamPath = cleanPath;
  const finalDevToken = devToken;
  const finalCacheKey = cacheKey;
  const finalTargetName = targetMachine?.name ?? null;

  let cancelled = false;
  let curr = start;
  let nextPromise: Promise<Buffer | null> | null = null;
  let initialHandled = false;
  const fetchChunk = async (offset: number, length: number): Promise<Buffer | null> => {
    let ch = await wsManager.requestFileChunk(finalDevToken, streamPath, offset, length);
    if ((!ch || !ch.length) && allowSeesAll && deviceId !== finalDevToken && deviceId !== "auto") {
      ch = await wsManager.requestFileChunk(deviceId, streamPath, offset, length);
    }
    if ((!ch || !ch.length) && finalTargetName) ch = await wsManager.requestFileChunk(finalTargetName, streamPath, offset, length);
    return ch;
  };
  const closeSafe = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    try {
      controller.close();
    } catch (diagErr) {
      logServerDiagIfUnexpected("devices.closeSafe.L1175", diagErr, undefined, { extraExpectedCodes: ["ERR_INVALID_STATE"] });
    }
  };

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (cancelled || totalSize <= 0 || curr > end) {
        closeSafe(controller);
        return;
      }
      try {
        if (localCopy) {
          const chunkSize = 1024 * 1024;
          const readLen = Math.min(chunkSize, end - curr + 1);
          const data = await readLocalSlice(streamPath, curr, readLen);
          if (cancelled) return;
          if (!data.length) {
            closeSafe(controller);
            return;
          }
          curr += data.length;
          controller.enqueue(new Uint8Array(data));
          if (curr > end) closeSafe(controller);
          return;
        }

        const chunkSize = 512 * 1024;
        if (!initialHandled) {
          initialHandled = true;
          if (curr === 0 && end <= 1) {
            const probe = await fetchChunk(0, Math.min(chunkSize, totalSize));
            if (cancelled) return;
            if (probe && probe.length) {
              if (finalCacheKey) setInitialChunk(finalCacheKey, probe);
              controller.enqueue(new Uint8Array(probe.subarray(0, end + 1)));
              closeSafe(controller);
              return;
            }
          }
          const init = finalCacheKey ? getInitialChunk(finalCacheKey) : null;
          if (init && curr === 0) {
            const avail = Math.min(init.length, end - curr + 1);
            if (avail > 0) {
              controller.enqueue(new Uint8Array(init.subarray(0, avail)));
              curr += avail;
              if (curr > end) {
                closeSafe(controller);
                return;
              }
              nextPromise = fetchChunk(curr, Math.min(chunkSize, end - curr + 1));
              return;
            }
          }
        }

        const readLen = Math.min(chunkSize, end - curr + 1);
        const chunk = nextPromise ? await nextPromise.catch(() => null) : await fetchChunk(curr, readLen).catch(() => null);
        nextPromise = null;
        if (cancelled) return;
        if (!chunk || !chunk.length) {
          closeSafe(controller);
          return;
        }
        curr += chunk.length;
        if (curr <= end && !cancelled) {
          nextPromise = fetchChunk(curr, Math.min(chunkSize, end - curr + 1));
        }
        controller.enqueue(new Uint8Array(chunk));
        if (curr > end) closeSafe(controller);
      } catch {
        closeSafe(controller);
      }
    },
    cancel() {
      cancelled = true;
      nextPromise = null;
    },
  });

  return new Response(body, { status: statusCode, headers });
}

deviceRoutes.get("/:device_id/files/stream", (c) => handleStreamDeviceFile(c));
deviceRoutes.on("HEAD", "/:device_id/files/stream", (c) => handleStreamDeviceFile(c));
deviceRoutes.get("/:device_id/files/stream/:filename", (c) => handleStreamDeviceFile(c, c.req.param("filename")));
deviceRoutes.on("HEAD", "/:device_id/files/stream/:filename", (c) => handleStreamDeviceFile(c, c.req.param("filename")));

function deviceCandidatesFor(machine: MachineRow, rawDeviceId: string): string[] {
  const out: string[] = [];
  for (const cand of [machine.collectorTokenHash, rawDeviceId, machine.name, machine.name ? normalizeDeviceName(machine.name) : "", String(machine.id)]) {
    if (cand && !out.includes(cand)) out.push(cand);
  }
  return out;
}

deviceRoutes.get("/:device_id/dirs", async (c) => {
  assertRemoteExec(c.var.deps.settings);
  const user = await currentUser(c);
  const deviceId = c.req.param("device_id");
  if (!deviceId || ["auto", "ask_only", "all"].includes(deviceId.toLowerCase())) {
    throw new HttpError(400, "请先选择具体设备后再浏览目录");
  }
  const { targetMachine } = await authorizedMachine(c, deviceId, user);
  if (!targetMachine) throw new HttpError(404, "未找到目标设备");
  const pathParam = c.req.query("path") ?? "";
  const showHidden = c.req.query("show_hidden") === "1" || c.req.query("show_hidden") === "true";
  const result = await listRemoteDirectories(c.var.deps, user, targetMachine, deviceCandidatesFor(targetMachine, deviceId), {
    path: pathParam,
    showHidden,
  });
  return c.json(result);
});

deviceRoutes.post("/:device_id/dirs", async (c) => {
  assertRemoteExec(c.var.deps.settings);
  const user = await currentUser(c);
  const deviceId = c.req.param("device_id");
  if (!deviceId || ["auto", "ask_only", "all"].includes(deviceId.toLowerCase())) {
    throw new HttpError(400, "请先选择具体设备后再新建目录");
  }
  const { targetMachine } = await authorizedMachine(c, deviceId, user);
  if (!targetMachine) throw new HttpError(404, "未找到目标设备");
  const body = await parseJsonBody(c, createRemoteDirBodySchema);
  const parent = body.parent ?? "";
  const name = body.name ?? "";
  const result = await createRemoteDirectory(c.var.deps, user, targetMachine, deviceCandidatesFor(targetMachine, deviceId), {
    parent,
    name,
  });
  return c.json(result);
});
