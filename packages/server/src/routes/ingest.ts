// Ingest API (server/server/api/ingest.py): /api/ingest/* (/file, /files, /reconcile, /discovery, /heartbeat, /lan-hello).
import { createHash, createHmac, randomBytes } from "node:crypto";

import { and, eq, isNotNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { Redis } from "ioredis";

import { cacheDeletePrefixes } from "../cache";
import { verifyCollectorToken } from "../auth/current-user";
import { dashboardPrefix, devicesListPrefix, devicesStatsPrefix, projectsListPrefix, toolsListPrefix } from "../services/cache-keys";
import { isTrustedProxyIp, normalizeIp } from "../client-ip";
import { loadSettings } from "../config";
import type { AppEnv } from "../context";
import type { Db } from "../db/client";
import { documents, machines, syncState } from "../db/pulled/schema";
import { HttpError, normalizeUuid, parseJsonObject, parseOptionalJsonObject } from "../http";
import { cleanLogLines, storeDeviceLog } from "../services/device-logs";
import { ensureDevice, ensureDeviceWithState, invalidateMachineLookupCache, notifyDeviceStatusChange } from "../services/device-service";
import {
  claimSlice,
  createIngestSideEffects,
  ensureProject,
  ensureTool,
  flushIngestSideEffects,
  ingestFile,
  isInvalidProjectName,
  lockSlice,
  OffsetMismatch,
  prettifyProjectName,
  type IngestSideEffects,
} from "../services/ingest-service";
import { droppedSlice, ProjectExcluded, type SyncStateRow } from "../services/project-exclusion";
import { syncNativeSessionTitle } from "../services/session-timeline";
import { publishEvent } from "../services/sse";
import { logServerDiag, logServerDiagIfUnexpected } from "../diag-log";

export const ingestRoutes = new Hono<AppEnv>();

// Keep concurrent ingest slots strictly below the DB pool size (default 20 -> 12) so sync storms never starve Web auth/UI queries
const DB_POOL_SIZE = Math.max(4, loadSettings().dbPoolSize);
export const MAX_CONCURRENT_INGEST = Math.min(12, Math.max(4, Math.floor(DB_POOL_SIZE * 0.6)));
let activeIngest = 0;
const ingestWaiters: (() => void)[] = [];

async function withIngestSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeIngest >= MAX_CONCURRENT_INGEST) {
    await new Promise<void>((resolve) => ingestWaiters.push(resolve));
  }
  activeIngest++;
  try {
    return await fn();
  } finally {
    activeIngest--;
    const next = ingestWaiters.shift();
    if (next) next();
  }
}

interface IngestFileReq {
  tool: string;
  category: string;
  content_type: string;
  relative_path: string;
  hash: string;
  mode: string;
  offset: number;
  file_size: number;
  sync_strategy: string;
  metadata: Record<string, unknown>;
  timestamp: number | null;
  content: string;
  end_offset: number | null;
}

function parseIngestFileReq(raw: unknown, prefix: (string | number)[] = ["body"]): IngestFileReq {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HttpError(422, [{ type: "model_attributes_type", loc: prefix, msg: "Input should be a valid dictionary or object", input: raw }]);
  }
  const b = raw as Record<string, unknown>;
  const reqStr = (k: string): string => {
    if (!(k in b)) throw new HttpError(422, [{ type: "missing", loc: [...prefix, k], msg: "Field required", input: b }]);
    if (typeof b[k] !== "string") throw new HttpError(422, [{ type: "string_type", loc: [...prefix, k], msg: "Input should be a valid string", input: b[k] }]);
    return b[k] as string;
  };
  const optStr = (k: string, def: string): string => {
    if (!(k in b) || b[k] === undefined) return def;
    if (typeof b[k] !== "string") throw new HttpError(422, [{ type: "string_type", loc: [...prefix, k], msg: "Input should be a valid string", input: b[k] }]);
    return b[k] as string;
  };
  const optInt = (k: string, def: number): number => {
    if (!(k in b) || b[k] === undefined) return def;
    if (typeof b[k] !== "number" || !Number.isInteger(b[k])) throw new HttpError(422, [{ type: "int_parsing", loc: [...prefix, k], msg: "Input should be a valid integer", input: b[k] }]);
    return b[k] as number;
  };
  const optNullableInt = (k: string): number | null => {
    if (!(k in b) || b[k] === undefined || b[k] === null) return null;
    if (typeof b[k] !== "number" || !Number.isInteger(b[k])) throw new HttpError(422, [{ type: "int_parsing", loc: [...prefix, k], msg: "Input should be a valid integer", input: b[k] }]);
    return b[k] as number;
  };
  const optNullableNum = (k: string): number | null => {
    if (!(k in b) || b[k] === undefined || b[k] === null) return null;
    if (typeof b[k] !== "number" || !Number.isFinite(b[k])) throw new HttpError(422, [{ type: "float_parsing", loc: [...prefix, k], msg: "Input should be a valid number", input: b[k] }]);
    return b[k] as number;
  };
  let metadata: Record<string, unknown> = {};
  if ("metadata" in b && b.metadata !== undefined) {
    if (!b.metadata || typeof b.metadata !== "object" || Array.isArray(b.metadata)) {
      throw new HttpError(422, [{ type: "dict_type", loc: [...prefix, "metadata"], msg: "Input should be a valid dictionary", input: b.metadata }]);
    }
    metadata = b.metadata as Record<string, unknown>;
  }
  return {
    tool: reqStr("tool"),
    category: reqStr("category"),
    content_type: reqStr("content_type"),
    relative_path: reqStr("relative_path"),
    hash: reqStr("hash"),
    mode: optStr("mode", "full"),
    offset: optInt("offset", 0),
    file_size: optInt("file_size", 0),
    sync_strategy: optStr("sync_strategy", "full"),
    metadata,
    timestamp: optNullableNum("timestamp"),
    content: optStr("content", ""),
    end_offset: optNullableInt("end_offset"),
  };
}

type IngestOneResult =
  | { ok: true; documentId: string; nextOffset: number | null }
  | { ok: false; expectedOffset: number };

async function ingestOne(
  db: Db,
  redis: Redis | null,
  f: IngestFileReq,
  machineId: string,
  userId: string,
  sideEffects: IngestSideEffects,
  collectSettings?: unknown,
): Promise<IngestOneResult> {
  return db.transaction(async (tx) => {
    const tdb = tx as unknown as Db;
    await lockSlice(tdb, machineId, f.tool, f.relative_path);
    const mid = normalizeUuid(machineId);
    let syncRow: SyncStateRow | null | undefined;
    if (mid) {
      const [fetched] = await tdb
        .select()
        .from(syncState)
        .where(and(eq(syncState.machineId, mid), eq(syncState.toolId, f.tool), eq(syncState.relativePath, f.relative_path)))
        .limit(1);
      syncRow = fetched ?? null;
    }
    if (
      await droppedSlice(tdb, userId, machineId, f.tool, f.relative_path, f.hash, f.offset, f.end_offset, {
        collectSettings,
        ...(mid ? { syncRow } : {}),
      })
    ) {
      return { ok: true, documentId: "", nextOffset: f.end_offset };
    }
    if (f.end_offset !== null) {
      const claim = await claimSlice(tdb, f.tool, f.relative_path, machineId, f.mode, f.offset, f.end_offset, {
        alreadyLocked: true,
        ...(mid ? { syncRow } : {}),
      });
      if (!claim.ok) return { ok: false, expectedOffset: claim.mismatch };
      if (claim.claimed) return { ok: true, documentId: claim.claimed[0], nextOffset: claim.claimed[1] };
    }
    try {
      const doc = await ingestFile({
        db: tdb,
        redis,
        toolId: f.tool,
        category: f.category,
        contentType: f.content_type,
        relativePath: f.relative_path,
        content: f.content,
        contentHash: f.hash,
        fileSize: f.file_size || Buffer.byteLength(f.content, "utf8"),
        mode: f.mode,
        offset: f.offset,
        metadata: f.metadata,
        timestamp: f.timestamp,
        machineId,
        userId,
        endOffset: f.end_offset,
        sideEffects,
        collectSettings,
        ...(mid ? { preloadedSyncRow: syncRow } : {}),
        cacheDb: db,
      });
      return { ok: true, documentId: doc.id, nextOffset: f.end_offset };
    } catch (e) {
      if (e instanceof ProjectExcluded) return { ok: true, documentId: "", nextOffset: f.end_offset };
      throw e;
    }
  });
}

ingestRoutes.post("/file", async (c) => {
  const user = await verifyCollectorToken(c);
  const { db, redis } = c.var.deps;
  const body = await parseJsonObject(c);
  const req = parseIngestFileReq(body);
  const deviceId = c.req.header("x-device-id") ?? "unknown";
  const deviceName = c.req.header("x-device-name") ?? "unknown";
  const devicePlatform = c.req.header("x-device-platform") ?? "unknown";

  return withIngestSlot(async () => {
    const machine = await ensureDevice(db, deviceId, deviceName, devicePlatform, user.id);
    const fx = createIngestSideEffects();
    const r = redis();
    try {
      const res = await ingestOne(db, r, req, machine.id, user.id, fx, user.collectSettings);
      if (!res.ok) {
        throw new HttpError(409, { expected_offset: res.expectedOffset });
      }
      await flushIngestSideEffects(db, r, fx);
      return c.json({ status: "ok", document_id: res.documentId, message: "Ingested successfully", next_offset: res.nextOffset });
    } catch (e) {
      if (e instanceof OffsetMismatch) {
        throw new HttpError(409, { expected_offset: e.expected });
      }
      throw e;
    }
  });
});

ingestRoutes.post("/files", async (c) => {
  const user = await verifyCollectorToken(c);
  const { db, redis } = c.var.deps;
  const body = await parseJsonObject(c);
  if (!Array.isArray(body.files) || body.files.length < 1 || body.files.length > 100) {
    throw new HttpError(422, [{ type: "list_type", loc: ["body", "files"], msg: "files must be a list of 1..100 items", input: body.files }]);
  }
  const files = body.files.map((item, i) => parseIngestFileReq(item, ["body", "files", i]));
  const deviceId = c.req.header("x-device-id") ?? "unknown";
  const deviceName = c.req.header("x-device-name") ?? "unknown";
  const devicePlatform = c.req.header("x-device-platform") ?? "unknown";

  return withIngestSlot(async () => {
    const machine = await ensureDevice(db, deviceId, deviceName, devicePlatform, user.id);
    const results: Record<string, unknown>[] = [];
    const r = redis();
    const fx = createIngestSideEffects();
    for (const f of files) {
      try {
        const res = await ingestOne(db, r, f, machine.id, user.id, fx, user.collectSettings);
        if (!res.ok) {
          results.push({ ok: false, expected_offset: res.expectedOffset });
        } else {
          results.push({ ok: true, document_id: res.documentId, next_offset: res.nextOffset });
        }
      } catch (e) {
        if (e instanceof OffsetMismatch) {
          results.push({ ok: false, expected_offset: e.expected });
        } else {
          results.push({ ok: false, error: String(e).slice(0, 200) });
        }
      }
    }
    // Single deduplicated post-commit flush for the entire batch
    await flushIngestSideEffects(db, r, fx);
    return c.json({ status: "ok", results });
  });
});

ingestRoutes.post("/reconcile", async (c) => {
  const user = await verifyCollectorToken(c);
  const { db } = c.var.deps;
  const body = await parseJsonObject(c);
  if (!Array.isArray(body.files) || body.files.length > 1000) {
    throw new HttpError(422, [{ type: "list_type", loc: ["body", "files"], msg: "files must be a list of at most 1000 items", input: body.files }]);
  }
  const rawFiles = body.files;
  const deviceId = c.req.header("x-device-id") ?? "unknown";
  const deviceName = c.req.header("x-device-name") ?? "unknown";
  const devicePlatform = c.req.header("x-device-platform") ?? "unknown";

  return withIngestSlot(async () => {
    const machine = await ensureDevice(db, deviceId, deviceName, devicePlatform, user.id);
    const wanted = new Map<string, number>();
    const pairs: [string, string][] = [];
    for (let i = 0; i < rawFiles.length; i++) {
      const f = rawFiles[i];
      if (!f || typeof f !== "object" || Array.isArray(f)) {
        throw new HttpError(422, [{ type: "model_attributes_type", loc: ["body", "files", i], msg: "Invalid item", input: f }]);
      }
      const rec = f as Record<string, unknown>;
      if (typeof rec.tool !== "string" || typeof rec.relative_path !== "string" || typeof rec.offset !== "number" || !Number.isInteger(rec.offset)) {
        throw new HttpError(422, [{ type: "value_error", loc: ["body", "files", i], msg: "tool, relative_path and integer offset required", input: f }]);
      }
      const key = `${rec.tool}\x00${rec.relative_path}`;
      if (!wanted.has(key)) pairs.push([rec.tool, rec.relative_path]);
      wanted.set(key, rec.offset);
    }

    const out: { tool: string; relative_path: string; expected_offset: number }[] = [];
    if (pairs.length) {
      const tuples = sql.join(
        pairs.map(([t, p]) => sql`(${t}, ${p})`),
        sql`, `,
      );
      const rows = await db
        .select({ toolId: syncState.toolId, relativePath: syncState.relativePath, lastEndOffset: syncState.lastEndOffset })
        .from(syncState)
        .where(and(eq(syncState.machineId, machine.id), isNotNull(syncState.lastEndOffset), sql`(${syncState.toolId}, ${syncState.relativePath}) IN (${tuples})`));
      for (const r of rows) {
        if (r.toolId && r.lastEndOffset !== null && wanted.get(`${r.toolId}\x00${r.relativePath}`) !== r.lastEndOffset) {
          out.push({ tool: r.toolId, relative_path: r.relativePath, expected_offset: r.lastEndOffset });
        }
      }
    }
    return c.json({ status: "ok", files: out });
  });
});

function normalizeDiscoveryTools(rawTools: unknown): {
  toolsData: Record<string, unknown>;
  toolIds: string[];
  projectSpecs: { toolId: string; name: string; path: string | null }[];
} {
  const toolsData = (rawTools && typeof rawTools === "object" && !Array.isArray(rawTools) ? structuredClone(rawTools) : {}) as Record<string, unknown>;
  const toolIds: string[] = [];
  const projectSpecs: { toolId: string; name: string; path: string | null }[] = [];

  for (const [tId, info] of Object.entries(toolsData)) {
    if (!info || typeof info !== "object" || Array.isArray(info)) continue;
    if (tId && tId !== "system") {
      toolIds.push(tId);
    }
    const toolInfo = info as Record<string, unknown>;
    if (typeof toolInfo.root === "string") {
      let r = toolInfo.root;
      try {
        r = decodeURIComponent(r);
      } catch (diagErr) {
        logServerDiagIfUnexpected("ingest.top.L314", diagErr);
      }
      toolInfo.root = r.replace(/^\\\\?\?\\/, "");
    }
    if (Array.isArray(toolInfo.projects)) {
      for (const proj of toolInfo.projects) {
        if (!proj || typeof proj !== "object" || Array.isArray(proj)) continue;
        const pr = proj as Record<string, unknown>;
        if (typeof pr.path === "string") {
          let p = pr.path;
          try {
            p = decodeURIComponent(p);
          } catch (diagErr) {
            logServerDiagIfUnexpected("ingest.top.L327", diagErr);
          }
          pr.path = p.replace(/^\\\\?\?\\/, "");
        }
        const pPath = typeof pr.path === "string" ? pr.path : null;
        const pName = (typeof pr.name === "string" && pr.name) || (pPath || "").replaceAll("\\", "/").replace(/\/+$/, "").split("/").pop() || "";
        if (pName) {
          const cleanName = prettifyProjectName(pName);
          if (cleanName && !isInvalidProjectName(cleanName)) {
            projectSpecs.push({ toolId: tId, name: cleanName, path: pPath });
          }
        }
      }
    }
  }

  return { toolsData, toolIds, projectSpecs };
}

ingestRoutes.post("/discovery", async (c) => {
  const user = await verifyCollectorToken(c);
  const { db, redis } = c.var.deps;
  const req = await parseJsonObject(c);
  const deviceId = typeof req.device_id === "string" ? req.device_id : "unknown";
  const deviceName = typeof req.device_name === "string" ? req.device_name : "";
  const platform = typeof req.platform === "string" ? req.platform : "";

  return withIngestSlot(async () => {
    const { machine, becameOnline } = await ensureDeviceWithState(db, deviceId, deviceName, platform, user.id);
    if (becameOnline) {
      await notifyDeviceStatusChange(c.var.deps, machine, { online: true });
    }

    const { toolsData, toolIds, projectSpecs } = normalizeDiscoveryTools(req.tools);
    const discoveryContent = JSON.stringify(toolsData, null, 2);
    const contentHash = createHash("sha256").update(discoveryContent, "utf8").digest("hex");
    const relPath = `discovery/${deviceId}.json`;

    // Fast short-circuit: compare normalized payload hash against stored discovery doc BEFORE
    // running 20-80 serial ensureTool/ensureProject queries and busting 6 Redis prefixes.
    const [existingDoc] = await db
      .select({ id: documents.id, contentHash: documents.contentHash })
      .from(documents)
      .where(
        and(
          eq(documents.machineId, machine.id),
          eq(documents.toolId, "system"),
          eq(documents.category, "discovery"),
          eq(documents.relativePath, relPath),
        ),
      )
      .limit(1);
    if (existingDoc && existingDoc.contentHash === contentHash) {
      return c.json({ status: "ok", tools_discovered: Object.keys(toolsData).length, unchanged: true });
    }

    for (const tId of toolIds) {
      try {
        await ensureTool(db, tId);
      } catch (diagErr) {
        logServerDiag("ingest.top.L305", diagErr);
      }
    }
    for (const spec of projectSpecs) {
      try {
        await ensureProject(db, spec.toolId, spec.name, spec.path);
      } catch (diagErr) {
        logServerDiag("ingest.top.L339", diagErr);
      }
    }

    const r = redis();
    await ingestFile({
      db,
      redis: r,
      toolId: "system",
      category: "discovery",
      contentType: "json",
      relativePath: relPath,
      content: discoveryContent,
      contentHash,
      fileSize: discoveryContent.length,
      mode: "full",
      offset: 0,
      metadata: { device_id: deviceId, device_name: deviceName, platform, tool_count: Object.keys(toolsData).length },
      machineId: machine.id,
      userId: user.id,
    });
    const bustPrefixes = [
      devicesListPrefix(user.id),
      devicesStatsPrefix(user.id),
      toolsListPrefix(user.id),
      projectsListPrefix(user.id),
      dashboardPrefix(user.id),
    ];
    await cacheDeletePrefixes(r, bustPrefixes).catch((diagErr) => {
      logServerDiagIfUnexpected("ingest.discovery.cacheBust", diagErr);
    });
    publishEvent(
      "device_discovery",
      {
        device_id: deviceId,
        machine_id: String(machine.id),
        name: machine.name,
        tools: Object.keys(toolsData),
      },
      user.id,
    );
    return c.json({ status: "ok", tools_discovered: Object.keys(toolsData).length });
  });
});

function lanKey(secretKey: string, deviceId: string): string {
  return createHmac("sha256", secretKey).update(`lan:${deviceId}`, "utf8").digest("hex");
}

export function cameFromLan(
  xff: string | undefined,
  remoteAddr: string | null,
  opts?: { trustProxy?: boolean },
): boolean {
  const peerIp = normalizeIp(remoteAddr);
  // Only trust X-Forwarded-For when MEMENTO_TRUST_PROXY=true or direct socket peer is a private/loopback proxy.
  const trustedPeer = Boolean(opts?.trustProxy) || (peerIp !== null && isTrustedProxyIp(peerIp));
  if (!trustedPeer) return false;
  const hops = (xff ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean);
  if (!hops.length) return peerIp !== null && isTrustedProxyIp(peerIp);
  return hops.every((h) => isTrustedProxyIp(h));
}

ingestRoutes.post("/heartbeat", async (c) => {
  const user = await verifyCollectorToken(c);
  const { db, settings } = c.var.deps;
  const deviceId = c.req.header("x-device-id") ?? "unknown";
  const deviceName = c.req.header("x-device-name") ?? "unknown";
  const devicePlatform = c.req.header("x-device-platform") ?? "unknown";

  let body: Record<string, unknown> | null = null;
  try {
    body = await parseOptionalJsonObject(c);
  } catch (diagErr) {
    logServerDiagIfUnexpected("ingest.heartbeat.parseBody", diagErr, undefined, { ignoreSyntaxError: true });
    body = null;
  }
  const collect = body?.collect;
  const collectStatus =
    collect && typeof collect === "object" && !Array.isArray(collect) && JSON.stringify(collect).length <= 16_000
      ? (collect as Record<string, unknown>)
      : null;

  const ensured = await ensureDeviceWithState(db, deviceId, deviceName, devicePlatform, user.id, { collectStatus });
  const machine = ensured.machine;
  if (ensured.becameOnline) {
    await notifyDeviceStatusChange(c.var.deps, machine, { online: true });
  }

  const resp: Record<string, unknown> = {
    status: "ok",
    device_id: machine.id,
    received_at: new Date().toISOString().replace("Z", "+00:00"),
  };
  const lanUrls = settings.lanUrls
    .split(",")
    .map((u) => u.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  if (lanUrls.length) {
    resp.lan = { urls: lanUrls, key: lanKey(settings.secretKey, deviceId) };
  }
  if (settings.remoteExec) {
    let key = machine.remoteExecKey;
    if (!key) {
      key = randomBytes(32).toString("base64url");
      await db.update(machines).set({ remoteExecKey: key }).where(eq(machines.id, machine.id));
      invalidateMachineLookupCache(db, machine.id);
    }
    resp.remote_exec_key = key;
  }
  return c.json(resp);
});

// The device's log, sent when the user (or an agent through MCP) asked for it
ingestRoutes.post("/device-log", async (c) => {
  const user = await verifyCollectorToken(c);
  const deviceId = c.req.header("x-device-id") ?? "unknown";
  const deviceName = c.req.header("x-device-name") ?? "unknown";
  const devicePlatform = c.req.header("x-device-platform") ?? "unknown";
  const body = await parseJsonObject(c);
  const machine = await ensureDevice(c.var.deps.db, deviceId, deviceName, devicePlatform, user.id);
  const lines = cleanLogLines(body.lines);
  await storeDeviceLog(c.var.deps, String(machine.id), lines);
  return c.json({ status: "ok", lines: lines.length });
});

// Out-of-band native session renames from Codex / WorkBuddy / Antigravity metadata stores
ingestRoutes.post("/sync-titles", async (c) => {
  const user = await verifyCollectorToken(c);
  const { db, redis } = c.var.deps;
  const deviceId = c.req.header("x-device-id") ?? "unknown";
  const deviceName = c.req.header("x-device-name") ?? "unknown";
  const devicePlatform = c.req.header("x-device-platform") ?? "unknown";
  const body = await parseJsonObject(c);
  const rawItems = Array.isArray(body.items) ? body.items.slice(0, 200) : [];

  return withIngestSlot(async () => {
    const machine = await ensureDevice(db, deviceId, deviceName, devicePlatform, user.id);
    let docsUpdated = 0;
    let convsUpdated = 0;
    const r = redis();
    for (const item of rawItems) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const toolId = typeof rec.tool === "string" ? rec.tool.trim().toLowerCase() : "";
      const sessionId = typeof rec.session_id === "string" ? rec.session_id.trim() : "";
      const title = typeof rec.title === "string" ? rec.title.trim() : "";
      if (!toolId || !sessionId || !title) continue;
      const res = await syncNativeSessionTitle(db, r, {
        userId: user.id,
        machineId: machine.id,
        toolId,
        sessionId,
        title,
        skipCacheBust: true,
      });
      docsUpdated += res.docsUpdated;
      convsUpdated += res.convsUpdated;
    }
    if ((docsUpdated > 0 || convsUpdated > 0) && user.id) {
      const prefixes: string[] = [];
      if (convsUpdated > 0) prefixes.push(`ask_conv_list:${user.id}:`);
      if (docsUpdated > 0) {
        prefixes.push(`project:conv:${user.id}:`, `project:conv:v2:${user.id}:`, `project:conv:v3:${user.id}:`);
      }
      await cacheDeletePrefixes(r, prefixes).catch((diagErr) => {
        logServerDiagIfUnexpected("ingest.top.L516", diagErr);
      });
    }
    return c.json({ ok: true, docs_updated: docsUpdated, convs_updated: convsUpdated });
  });
});

ingestRoutes.get("/lan-hello", (c) => {
  const device = c.req.query("device");
  const challenge = c.req.query("challenge");
  if (device === undefined) {
    throw new HttpError(422, [{ type: "missing", loc: ["query", "device"], msg: "Field required", input: null }]);
  }
  if (challenge === undefined) {
    throw new HttpError(422, [{ type: "missing", loc: ["query", "challenge"], msg: "Field required", input: null }]);
  }
  const xff = c.req.header("x-forwarded-for");
  const remoteAddr = c.env?.incoming?.socket?.remoteAddress ?? null;
  if (!cameFromLan(xff, remoteAddr, { trustProxy: c.var.deps.settings.trustProxy }) || challenge.length < 8 || challenge.length > 128) {
    throw new HttpError(404, "Not Found");
  }
  const proof = createHmac("sha256", lanKey(c.var.deps.settings.secretKey, device)).update(challenge, "utf8").digest("hex");
  return c.json({ proof });
});
