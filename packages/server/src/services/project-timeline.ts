// Project timeline & multi-session conversation aggregation extracted from routes/projects.ts.
import { randomUUID } from "node:crypto";

import { and, asc, count, desc, eq, ilike, inArray, isNull, lte, or, sql, type SQL } from "drizzle-orm";

import type { UserRow } from "../auth/current-user";
import { cacheGet, cacheSet, getLocalKeyEpochToken } from "../cache";
import type { Deps } from "../context";
import type { Db } from "../db/client";
import { conversationMessages, documents, projects, tools } from "../db/pulled/schema";
import { HttpError } from "../http";
import { pgToIso } from "../pytime";
import { projectConvPrefix, projectTimelineKey } from "./cache-keys";
import { resumeCost, sessionActivity } from "./claude-session";
import { cluster } from "./cluster";
import type { MachineRow } from "./device-merge";
import {
  cleanSourcePath,
  isJunkOrUuidTitle,
  isJunkProject,
  safeDecodePbtxtString,
  stripInjectedContext,
  titleFromUserMessages,
} from "./ingest-service";
import { isAgentInjectedMessage } from "./injected-context";
import { reconcileProjectDocuments } from "./project-maintenance";
import { isExportNoise, resolveCodebaseBlueprint } from "./project-overview";
import { deviceIndex, discoveredFor, discoveredProjects, pickProjectPath, type Placement } from "./project-placement";
import { findMachineByIdOrHash } from "./user-filter";
import { machineFilter, userMachineIds } from "./visibility";

export const PROJECT_TIMELINE_MAX_DOCS = 2000;

export async function getProjectTimelineData(
  deps: Deps,
  user: UserRow,
  projectId: string,
  opts: { offset: number; limit: number; category: string | null; order: "asc" | "desc" },
) {
  const { db, settings } = deps;
  const redis = deps.redis();
  const { offset, limit, category, order } = opts;

  const cacheKey = projectTimelineKey(user.id, projectId, category, offset, limit, order);
  const cached = await cacheGet(redis, cacheKey);
  if (cached != null) return cached;

  const mids = await userMachineIds(db, user, settings);
  const [project] = await db.select().from(projects).where(eq(projects.id, projectId)).limit(1);
  if (!project) throw new HttpError(404, "Not Found");

  const toolRows = await db.select().from(tools);
  const toolMap = new Map(toolRows.map((t) => [t.id, { display_name: t.displayName, icon: t.icon }]));

  const conds: SQL[] = [eq(documents.projectId, projectId)];
  if (category) conds.push(eq(documents.category, category));
  const mf = machineFilter(mids, documents.machineId);
  if (mf) conds.push(mf);

  const happenedExpr = sql`coalesce(${documents.sourceModifiedAt}, ${documents.syncedAt})`;
  const allRows = await db
    .select({
      id: documents.id,
      toolId: documents.toolId,
      category: documents.category,
      contentType: documents.contentType,
      relativePath: documents.relativePath,
      title: documents.title,
      fileSizeBytes: documents.fileSizeBytes,
      aiSummary: documents.aiSummary,
      metadata: documents.metadata,
      sourceModifiedAt: documents.sourceModifiedAt,
      syncedAt: documents.syncedAt,
    })
    .from(documents)
    .where(and(...conds))
    .orderBy(order === "asc" ? asc(happenedExpr) : desc(happenedExpr))
    .limit(PROJECT_TIMELINE_MAX_DOCS);

  const sessionsMap = new Map<string, Record<string, unknown>>();
  const standalone: Record<string, unknown>[] = [];

  for (const r of allRows) {
    if (isExportNoise(r.relativePath)) continue;
    const md = (r.metadata && typeof r.metadata === "object" ? r.metadata : {}) as Record<string, unknown>;
    const sessionId = (md.session_id || md.cascade_id || "") as string;
    const ts = pgToIso(r.sourceModifiedAt ?? r.syncedAt) ?? "";
    const toolInfo = toolMap.get(r.toolId);

    if (!sessionId) {
      const ev: Record<string, unknown> = {
        id: r.id,
        type: r.category,
        tool_id: r.toolId,
        tool_name: toolInfo?.display_name ?? r.toolId,
        title: r.title || r.relativePath.split("/").pop(),
        relative_path: r.relativePath,
        content_type: r.contentType,
        timestamp: ts,
        file_size_bytes: r.fileSizeBytes,
        ai_summary: r.aiSummary,
      };
      if (r.category === "conversation") {
        ev.preview_messages = [];
        ev.message_count = 0;
      }
      standalone.push(ev);
      continue;
    }

    let sess = sessionsMap.get(sessionId);
    if (!sess) {
      sess = {
        session_id: sessionId,
        type: "session",
        tool_id: r.toolId,
        tool_name: toolInfo?.display_name ?? r.toolId,
        timestamp: ts,
        conversation: null,
        artifacts: [] as Record<string, unknown>[],
      };
      sessionsMap.set(sessionId, sess);
    }
    if (ts > String(sess.timestamp)) sess.timestamp = ts;

    if (r.category === "conversation") {
      let cTitle = r.title || "";
      if (isJunkOrUuidTitle(cTitle, sessionId)) cTitle = String(md.title || md.ai_title || "");
      if (isJunkOrUuidTitle(cTitle, sessionId)) cTitle = sessionId ? sessionId.slice(0, 8) : "会话";
      sess.conversation = {
        id: r.id,
        title: cTitle,
        message_count: 0,
        preview_messages: [],
        file_size_bytes: r.fileSizeBytes,
      };
    } else if (r.category === "plan") {
      const docType = (r.relativePath.split("/").pop() || "").split(".")[0] || "plan";
      (sess.artifacts as Record<string, unknown>[]).push({
        id: r.id,
        title: r.title || docType,
        doc_type: docType,
        content_preview: null,
        file_size_bytes: r.fileSizeBytes,
      });
    } else {
      (sess.artifacts as Record<string, unknown>[]).push({
        id: r.id,
        title: r.title || r.relativePath.split("/").pop(),
        doc_type: r.category,
        content_preview: null,
        file_size_bytes: r.fileSizeBytes,
      });
    }
  }

  const allEvents = [...sessionsMap.values(), ...standalone];
  allEvents.sort((a, b) => {
    const ta = String(a.timestamp ?? "");
    const tb = String(b.timestamp ?? "");
    return order === "desc" ? (tb > ta ? 1 : tb < ta ? -1 : 0) : ta > tb ? 1 : ta < tb ? -1 : 0;
  });
  const total = allEvents.length;
  const page = allEvents.slice(offset, offset + limit);

  for (const ev of page) {
    if (ev.type === "session") {
      const conv = ev.conversation as { title?: string } | null;
      const arts = (ev.artifacts as { title?: string }[]) ?? [];
      if (conv) {
        let t = conv.title;
        if (!t || t === "transcript" || t === "transcript.jsonl") t = String(ev.session_id).slice(0, 8);
        ev.title = t;
      } else if (arts.length) {
        ev.title = arts[0]!.title;
      } else {
        ev.title = String(ev.session_id).slice(0, 8);
      }
    }
  }

  const pageConvIds = new Set<string>();
  const pagePlanIds = new Set<string>();
  for (const ev of page) {
    if (ev.type === "session") {
      const conv = ev.conversation as { id: string } | null;
      if (conv) pageConvIds.add(conv.id);
      for (const a of (ev.artifacts as { id: string }[]) ?? []) pagePlanIds.add(a.id);
    } else if (ev.type === "conversation") {
      pageConvIds.add(String(ev.id));
    } else {
      pagePlanIds.add(String(ev.id));
    }
  }

  const msgCounts = new Map<string, number>();
  const previews = new Map<string, Record<string, unknown>[]>();
  const planPreviews = new Map<string, string>();
  const convIdArr = [...pageConvIds];
  const planIdArr = [...pagePlanIds];
  const convIdsLit = `{${convIdArr.join(",")}}`;

  const [cntRows, prevRows, pRows] = await Promise.all([
    convIdArr.length
      ? db
          .select({ did: conversationMessages.documentId, n: count() })
          .from(conversationMessages)
          .where(and(inArray(conversationMessages.documentId, convIdArr), sql`${conversationMessages.role} IN ('user', 'assistant')`))
          .groupBy(conversationMessages.documentId)
      : Promise.resolve([]),
    convIdArr.length
      ? (db.execute(sql`
          SELECT sub.document_id, sub.role, sub.content, sub.timestamp, sub.line_number
          FROM unnest(${convIdsLit}::uuid[]) AS d(id)
          CROSS JOIN LATERAL (
            SELECT document_id, role, left(content, 300) AS content, timestamp, line_number
            FROM conversation_messages
            WHERE document_id = d.id
              AND role IN ('user', 'assistant')
            ORDER BY line_number ASC
            LIMIT 4
          ) sub
          ORDER BY sub.document_id, sub.line_number
        `) as unknown as Promise<{ document_id: string; role: string; content: string | null; timestamp: string | null }[]>)
      : Promise.resolve([]),
    planIdArr.length
      ? db
          .select({
            id: documents.id,
            category: documents.category,
            content: sql<string | null>`left(${documents.content}, 500)`,
          })
          .from(documents)
          .where(inArray(documents.id, planIdArr))
      : Promise.resolve([]),
  ]);

  for (const r of cntRows) msgCounts.set(r.did, Number(r.n ?? 0));
  for (const r of prevRows) {
    const lst = previews.get(r.document_id) ?? [];
    if (lst.length < 4) {
      lst.push({
        role: r.role,
        content: (r.content || "").slice(0, 300),
        tool_name: "",
        timestamp: pgToIso(r.timestamp),
      });
      previews.set(r.document_id, lst);
    }
  }
  for (const r of pRows) {
    if (r.content) planPreviews.set(r.id, r.content.slice(0, r.category === "plan" ? 500 : 300));
  }

  for (const ev of page) {
    if (ev.type === "session") {
      const conv = ev.conversation as Record<string, unknown> | null;
      if (conv) {
        conv.message_count = msgCounts.get(String(conv.id)) ?? 0;
        conv.preview_messages = previews.get(String(conv.id)) ?? [];
      }
      for (const a of (ev.artifacts as Record<string, unknown>[]) ?? []) {
        a.content_preview = planPreviews.get(String(a.id)) ?? null;
      }
    } else if (ev.type === "conversation") {
      ev.message_count = msgCounts.get(String(ev.id)) ?? 0;
      ev.preview_messages = previews.get(String(ev.id)) ?? [];
    } else {
      ev.content_preview = planPreviews.get(String(ev.id)) ?? null;
    }
  }

  const payload = {
    project: {
      id: project.id,
      slug: project.slug,
      title: project.title,
      tool_id: project.toolId,
      source_path: cleanSourcePath(project.sourcePath),
    },
    total,
    offset,
    limit,
    events: page,
  };
  await cacheSet(redis, cacheKey, payload, 30);
  return payload;
}

const UUID_FIND_RE = /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/;

export interface ProjectConversationsOptions {
  sessionOffset?: number;
  sessionLimit?: number;
  maxMessagesPerSession?: number;
  order?: "asc" | "desc";
  deviceId?: string | null;
  artifacts?: boolean;
  conversationId?: string | null;
  asOfIso?: string | null;
}

export const PROJECT_CONV_L1_TTL_SEC = 15;
export const PROJECT_CONV_L1_TTL_MS = PROJECT_CONV_L1_TTL_SEC * 1000;
export const PROJECT_CONV_L1_MAX = 128;
export const PROJECT_CONV_REDIS_TTL_SEC = 60;

const PROJECT_CONV_EPOCH_MAX = 4096;

interface ProjectConvL1Entry {
  value: unknown;
  expiresAt: number;
  cacheEpochToken: string;
  globalEpoch: number;
  userEpoch: number;
  projectEpoch: number;
}

interface ProjectConvEpochSnapshot {
  cacheEpochToken: string;
  globalEpoch: number;
  userEpoch: number;
  projectEpoch: number;
}

const projectConvInflightByDb = new WeakMap<object, Map<string, Promise<unknown>>>();
const projectConvL1ByDb = new WeakMap<object, Map<string, ProjectConvL1Entry>>();
const projectConvUserEpochs = new Map<string, number>();
const projectConvProjectEpochs = new Map<string, number>();
let projectConvGlobalEpoch = 0;

function bumpBoundedEpoch(map: Map<string, number>, key: string): void {
  if (!key) return;
  const prev = map.get(key) ?? 0;
  map.delete(key);
  map.set(key, prev + 1);
  while (map.size > PROJECT_CONV_EPOCH_MAX) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * Tight per-document message fetch cap for preview mode (`maxMessagesPerSession > 0`).
 * Leaves headroom for a handful of agent-injected rows stripped in Node while cutting
 * over-fetch on small previews (e.g. max=5 drops from 51 rows down to 14 rows per doc).
 */
export function computeProjectConvPerDocCap(maxMessagesPerSession: number): number {
  if (!Number.isFinite(maxMessagesPerSession) || maxMessagesPerSession <= 0) return 0;
  return Math.min(Math.max(maxMessagesPerSession * 2 + 4, 14), Math.max(maxMessagesPerSession * 3, 60));
}

export function invalidateProjectConvL1(
  projectId?: string | null,
  userId?: string | null,
  db?: Db | null,
): void {
  if (projectId) {
    bumpBoundedEpoch(projectConvProjectEpochs, projectId);
  } else if (userId) {
    bumpBoundedEpoch(projectConvUserEpochs, userId);
  } else {
    projectConvGlobalEpoch += 1;
    projectConvUserEpochs.clear();
    projectConvProjectEpochs.clear();
  }
  if (db) {
    const map = projectConvL1ByDb.get(db as unknown as object);
    if (map) {
      if (!projectId && !userId) {
        map.clear();
      } else {
        const prefix = userId ? projectConvPrefix(userId, projectId) : null;
        const projNeedle = projectId ? `:${projectId}:` : null;
        for (const k of [...map.keys()]) {
          if ((prefix && k.startsWith(prefix)) || (!prefix && projNeedle && k.includes(projNeedle))) {
            map.delete(k);
          }
        }
      }
    }
  }
}

export function getProjectConvL1SizeForTests(db: Db): number {
  return projectConvL1ByDb.get(db as unknown as object)?.size ?? 0;
}

export function clearProjectConversationsInflightForTests(): void {
  projectConvGlobalEpoch += 1;
  projectConvUserEpochs.clear();
  projectConvProjectEpochs.clear();
}

function captureProjectConvEpochSnapshot(cacheKey: string, userId: string, projectId: string): ProjectConvEpochSnapshot {
  return {
    cacheEpochToken: getLocalKeyEpochToken(cacheKey),
    globalEpoch: projectConvGlobalEpoch,
    userEpoch: projectConvUserEpochs.get(userId) ?? 0,
    projectEpoch: projectConvProjectEpochs.get(projectId) ?? 0,
  };
}

function isProjectConvSnapshotCurrent(cacheKey: string, userId: string, projectId: string, snap: ProjectConvEpochSnapshot): boolean {
  return (
    getLocalKeyEpochToken(cacheKey) === snap.cacheEpochToken &&
    projectConvGlobalEpoch === snap.globalEpoch &&
    (projectConvUserEpochs.get(userId) ?? 0) === snap.userEpoch &&
    (projectConvProjectEpochs.get(projectId) ?? 0) === snap.projectEpoch
  );
}

function getProjectConvL1(db: Db, cacheKey: string, userId: string, projectId: string): unknown {
  const map = projectConvL1ByDb.get(db as unknown as object);
  if (!map) return undefined;
  const entry = map.get(cacheKey);
  if (!entry) return undefined;
  if (
    entry.expiresAt <= Date.now() ||
    !isProjectConvSnapshotCurrent(cacheKey, userId, projectId, entry)
  ) {
    map.delete(cacheKey);
    return undefined;
  }
  map.delete(cacheKey);
  map.set(cacheKey, entry);
  return entry.value;
}

function setProjectConvL1(
  db: Db,
  cacheKey: string,
  userId: string,
  projectId: string,
  value: unknown,
  snap: ProjectConvEpochSnapshot,
): void {
  if (!isProjectConvSnapshotCurrent(cacheKey, userId, projectId, snap)) return;
  const dbKey = db as unknown as object;
  let map = projectConvL1ByDb.get(dbKey);
  if (!map) {
    map = new Map();
    projectConvL1ByDb.set(dbKey, map);
  }
  const nowMs = Date.now();
  map.delete(cacheKey);
  if (map.size >= PROJECT_CONV_L1_MAX) {
    for (const [k, e] of map) {
      if (e.expiresAt <= nowMs || e.globalEpoch !== projectConvGlobalEpoch || e.cacheEpochToken !== getLocalKeyEpochToken(k)) {
        map.delete(k);
      }
    }
    while (map.size >= PROJECT_CONV_L1_MAX) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  map.set(cacheKey, {
    value,
    expiresAt: nowMs + PROJECT_CONV_L1_TTL_MS,
    cacheEpochToken: snap.cacheEpochToken,
    globalEpoch: snap.globalEpoch,
    userEpoch: snap.userEpoch,
    projectEpoch: snap.projectEpoch,
  });
}

export function projectConversationsCacheKey(
  userId: string,
  projectId: string,
  opts: ProjectConversationsOptions = {},
): string {
  const conversationId = opts.conversationId ?? null;
  const sessionOffset = conversationId ? 0 : (opts.sessionOffset ?? 0);
  const sessionLimit = opts.sessionLimit ?? 10;
  const maxMessagesPerSession = opts.maxMessagesPerSession ?? 0;
  const order = opts.order ?? "asc";
  const deviceId = opts.deviceId ?? null;
  const artifactsFlag = opts.artifacts ?? true;
  const asOfKey = opts.asOfIso || "live";
  const devKey = deviceId || "all";
  return `${projectConvPrefix(userId, projectId)}${devKey}:${sessionOffset}:${sessionLimit}:${maxMessagesPerSession}:${order}:${asOfKey}:${artifactsFlag ? 1 : 0}:${conversationId || ""}`;
}

export async function getProjectConversationsData(
  deps: Deps,
  user: UserRow,
  projectId: string,
  opts: ProjectConversationsOptions = {},
) {
  const { db, settings } = deps;
  const redis = deps.redis();
  const conversationId = opts.conversationId ?? null;
  const sessionOffset = conversationId ? 0 : (opts.sessionOffset ?? 0);
  const sessionLimit = opts.sessionLimit ?? 10;
  const maxMessagesPerSession = opts.maxMessagesPerSession ?? 0;
  const order = opts.order ?? "asc";
  const deviceId = opts.deviceId ?? null;
  const artifactsFlag = opts.artifacts ?? true;
  const asOfIso = opts.asOfIso ?? null;

  // Check per-Db L1 + Redis cache BEFORE issuing any PostgreSQL metadata/project/machine queries.
  const cacheKey = projectConversationsCacheKey(user.id, projectId, {
    sessionOffset,
    sessionLimit,
    maxMessagesPerSession,
    order,
    deviceId,
    artifacts: artifactsFlag,
    conversationId,
    asOfIso,
  });
  const l1Hit = getProjectConvL1(db, cacheKey, user.id, projectId);
  if (l1Hit !== undefined && l1Hit !== null) return l1Hit;

  const snapBefore = captureProjectConvEpochSnapshot(cacheKey, user.id, projectId);
  if (redis) {
    const cached = await cacheGet(redis, cacheKey, PROJECT_CONV_L1_TTL_SEC);
    if (cached != null) {
      setProjectConvL1(db, cacheKey, user.id, projectId, cached, snapBefore);
      return cached;
    }
  }

  const dbKey = db as unknown as object;
  let inflightMap = projectConvInflightByDb.get(dbKey);
  if (!inflightMap) {
    inflightMap = new Map();
    projectConvInflightByDb.set(dbKey, inflightMap);
  }
  const inflightKey = `${cacheKey}@${snapBefore.cacheEpochToken}:${snapBefore.globalEpoch}:${snapBefore.userEpoch}:${snapBefore.projectEpoch}`;
  const existing = inflightMap.get(inflightKey);
  if (existing) return existing;

  const compute = async () => {
    const needsMachineLookup = Boolean(deviceId && !["auto", "ask_only", "all"].includes(deviceId));
    const [mids, projRows, resolvedMachine] = await Promise.all([
      userMachineIds(db, user, settings),
      db.select().from(projects).where(eq(projects.id, projectId)).limit(1),
      needsMachineLookup ? findMachineByIdOrHash(db, settings, deviceId!, user) : Promise.resolve(null),
    ]);
    const project = projRows[0];
    if (!project) throw new HttpError(404, "Not Found");

    let targetMid: string | null = null;
    const targetMachine: MachineRow | null = resolvedMachine;
    if (needsMachineLookup) {
      if (targetMachine) {
        targetMid = targetMachine.id;
      } else {
        return {
          project: { id: project.id, slug: project.slug, title: project.title, source_path: "" },
          total_sessions: 0,
          session_offset: sessionOffset,
          session_limit: sessionLimit,
          order,
          sessions: [],
        };
      }
    }

    cluster.spawn(async () => {
      await reconcileProjectDocuments(db, project, targetMid);
    });

  const convConds: SQL[] = [
    eq(documents.projectId, projectId),
    eq(documents.category, "conversation"),
    inArray(documents.contentType, ["jsonl", "json"]),
  ];
  if (targetMid !== null) {
    const nm = (targetMachine?.name || "").toLowerCase();
    const isWin = ["windows", "desktop-", "laptop-", "win-", "admin"].some((k) => nm.includes(k));
    if (isWin) {
      convConds.push(
        or(
          eq(documents.machineId, targetMid),
          and(
            isNull(documents.machineId),
            or(
              sql`${documents.metadata}->>'project_path' ILIKE '%d:/%'`,
              sql`${documents.metadata}->>'project_path' ILIKE '%c:/%'`,
              ilike(documents.relativePath, "%users-admin%"),
            ),
          ),
        )!,
      );
    } else {
      // Derive optional home-folder handle from current user info instead of hardcoded personal usernames.
      const emailLocal = (user.email || "").split("@", 1)[0]?.trim().toLowerCase() ?? "";
      const safeHandle = /^[a-z0-9._-]{3,40}$/.test(emailLocal) ? emailLocal : "";
      const isDarwin = nm.includes("darwin") || nm.includes("mac");
      if (isDarwin && safeHandle) {
        const homePat = `%/users/${safeHandle}/%`;
        convConds.push(
          or(
            eq(documents.machineId, targetMid),
            and(
              isNull(documents.machineId),
              or(ilike(documents.relativePath, homePat), sql`${documents.metadata}->>'project_path' ILIKE ${homePat}`),
            ),
          )!,
        );
      } else {
        convConds.push(eq(documents.machineId, targetMid));
      }
    }
  } else {
    const mf = machineFilter(mids, documents.machineId);
    if (mf) convConds.push(mf);
  }
  if (asOfIso) convConds.push(lte(documents.syncedAt, asOfIso));

  type ConvDocMeta = {
    id: string;
    relativePath: string;
    machineId: string | null;
    toolId: string;
    title: string | null;
    metadata: unknown;
    sourceModifiedAt: string | null;
    syncedAt: string;
    fileSizeBytes: number;
    category: string;
    contentType: string;
  };

  const allConvs: ConvDocMeta[] = await db
    .select({
      id: documents.id,
      relativePath: documents.relativePath,
      machineId: documents.machineId,
      toolId: documents.toolId,
      title: documents.title,
      metadata: documents.metadata,
      sourceModifiedAt: documents.sourceModifiedAt,
      syncedAt: documents.syncedAt,
      fileSizeBytes: documents.fileSizeBytes,
      category: documents.category,
      contentType: documents.contentType,
    })
    .from(documents)
    .where(and(...convConds));

  const mainConvs: ConvDocMeta[] = [];
  const subagentMap = new Map<string, ConvDocMeta[]>();
  const parentPathToId = new Map<string, string>();
  const sidToRp = new Map<string, string>();
  const subagentParentSid = new Map<string, string>();

  for (const d of allConvs) {
    const rp = d.relativePath || "";
    const md = (d.metadata && typeof d.metadata === "object" ? d.metadata : {}) as Record<string, unknown>;
    const docSid = typeof md.session_id === "string" ? md.session_id : null;
    const stem = (rp.split("/").pop() || "").replace(/\.jsonl$/, "");
    const uMatch = UUID_FIND_RE.exec(stem) ?? UUID_FIND_RE.exec(rp);
    const docUuid = uMatch ? uMatch[1]! : null;
    const isSub = rp.includes("/subagents/") || Boolean(md.is_subagent);
    if (!isSub) {
      if (docSid) sidToRp.set(docSid, rp);
      if (docUuid) sidToRp.set(docUuid, rp);
    } else if (typeof md.parent_session_id === "string" && md.parent_session_id) {
      if (docSid) subagentParentSid.set(docSid, md.parent_session_id);
      if (docUuid) subagentParentSid.set(docUuid, md.parent_session_id);
    }
  }

  const resolveRootParentRp = (startSid: string): string | null => {
    let cur = startSid;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      if (sidToRp.has(cur)) return sidToRp.get(cur)!;
      cur = subagentParentSid.get(cur) ?? "";
    }
    return null;
  };

  for (const d of allConvs) {
    const rp = d.relativePath || "";
    if (isExportNoise(rp)) continue;
    const md = (d.metadata && typeof d.metadata === "object" ? d.metadata : {}) as Record<string, unknown>;
    const parentSid = typeof md.parent_session_id === "string" ? md.parent_session_id : null;
    const resolvedParentRp = parentSid ? resolveRootParentRp(parentSid) : null;
    if (rp.includes("/subagents/")) {
      const parentBase = `${rp.split("/subagents/")[0]}.jsonl`;
      const arr = subagentMap.get(parentBase) ?? [];
      arr.push(d);
      subagentMap.set(parentBase, arr);
    } else if (resolvedParentRp) {
      const arr = subagentMap.get(resolvedParentRp) ?? [];
      arr.push(d);
      subagentMap.set(resolvedParentRp, arr);
    } else {
      mainConvs.push(d);
      parentPathToId.set(rp, d.id);
    }
  }

  for (const [parentBase, children] of subagentMap) {
    if (!parentPathToId.has(parentBase) && children.length) {
      const first = children[0]!;
      const sid = (parentBase.split("/").pop() || "").replace(/\.jsonl$/, "");
      const proxyDoc: ConvDocMeta = {
        id: randomUUID(),
        relativePath: parentBase,
        machineId: first.machineId,
        toolId: project.toolId || "unknown",
        title: `${project.title} 会话`,
        metadata: { session_id: sid, is_subagent: false, project_hash: project.title, synthetic: true },
        sourceModifiedAt: first.sourceModifiedAt,
        syncedAt: first.syncedAt,
        fileSizeBytes: 0,
        category: "conversation",
        contentType: "jsonl",
      };
      mainConvs.push(proxyDoc);
      parentPathToId.set(parentBase, proxyDoc.id);
    }
  }

  const convTs = new Map<string, number>();
  const toMs = (s: string | Date | null | undefined) => {
    if (!s) return 0;
    if (s instanceof Date) return Number.isNaN(s.getTime()) ? 0 : s.getTime();
    const iso = pgToIso(s) ?? s;
    const t = Date.parse(iso);
    return Number.isNaN(t) ? 0 : t;
  };
  const filteredPreSort = conversationId ? mainConvs.filter((d) => d.id === conversationId) : mainConvs;
  // Single-session fetch (`conversationId` specified) yields <=1 session; skip full-project timestamp LATERAL scan.
  if (!conversationId && mainConvs.length) {
    const queryIdSet = new Set<string>();
    for (const d of mainConvs) {
      queryIdSet.add(d.id);
      for (const ch of subagentMap.get(d.relativePath) ?? []) queryIdSet.add(ch.id);
    }
    const queryIdsLit = `{${[...queryIdSet].join(",")}}`;
    const tsRows = (await db.execute(
      order === "desc"
        ? sql`
            SELECT d.id AS did, sub.ts
            FROM unnest(${queryIdsLit}::uuid[]) AS d(id)
            CROSS JOIN LATERAL (
              SELECT timestamp AS ts
              FROM conversation_messages
              WHERE document_id = d.id AND timestamp IS NOT NULL
              ORDER BY timestamp DESC
              LIMIT 1
            ) sub
          `
        : sql`
            SELECT d.id AS did, sub.ts
            FROM unnest(${queryIdsLit}::uuid[]) AS d(id)
            CROSS JOIN LATERAL (
              SELECT timestamp AS ts
              FROM conversation_messages
              WHERE document_id = d.id AND timestamp IS NOT NULL
              ORDER BY timestamp ASC
              LIMIT 1
            ) sub
          `,
    )) as unknown as { did: string; ts: string | Date | null }[];
    const aggTsMap = new Map(tsRows.map((r) => [String(r.did), toMs(r.ts)]));

    for (const d of mainConvs) {
      const cands: number[] = [];
      const selfTs = aggTsMap.get(d.id);
      if (selfTs) cands.push(selfTs);
      for (const ch of subagentMap.get(d.relativePath) ?? []) {
        const ct = aggTsMap.get(ch.id) || toMs(ch.sourceModifiedAt ?? ch.syncedAt);
        if (ct) cands.push(ct);
      }
      if (cands.length) {
        convTs.set(d.id, order === "desc" ? Math.max(...cands) : Math.min(...cands));
      } else {
        convTs.set(d.id, toMs(d.sourceModifiedAt ?? d.syncedAt));
      }
    }
    mainConvs.sort((a, b) => {
      const ta = convTs.get(a.id) ?? toMs(a.syncedAt);
      const tb = convTs.get(b.id) ?? toMs(b.syncedAt);
      return order === "asc" ? ta - tb : tb - ta;
    });
  }

  const filteredMain = conversationId ? filteredPreSort : mainConvs;
  const totalSessions = filteredMain.length;
  const pageConvs = filteredMain.slice(sessionOffset, sessionOffset + sessionLimit);

  const docsNeedingTitle = pageConvs.filter((d) => {
    const md = (d.metadata && typeof d.metadata === "object" ? d.metadata : {}) as Record<string, unknown>;
    return isJunkOrUuidTitle(d.title, typeof md.session_id === "string" ? md.session_id : null) || !d.title?.trim();
  });

  const neededIds: string[] = [];
  for (const d of pageConvs) {
    neededIds.push(d.id);
    for (const ch of subagentMap.get(d.relativePath) ?? []) neededIds.push(ch.id);
  }

  const backfillIds = pageConvs
    .filter((d) => {
      const md = (d.metadata && typeof d.metadata === "object" ? d.metadata : {}) as Record<string, unknown>;
      return d.toolId === "claude_code" && !("context_tokens" in md);
    })
    .slice(0, 10)
    .map((d) => d.id);

  // Batch prefetch Antigravity annotations & subagent parent titles upfront (eliminates per-session N+1 queries)
  const pageSessionIds = new Map<string, string>();
  const agyAnnSids = new Set<string>();
  const parentLookupSids = new Set<string>();
  for (const d of pageConvs) {
    const md = (d.metadata && typeof d.metadata === "object" ? d.metadata : {}) as Record<string, unknown>;
    let sid =
      (typeof md.session_id === "string" && md.session_id) ||
      (typeof md.cascade_id === "string" && md.cascade_id) ||
      (d.relativePath ? d.relativePath.split("/").pop()!.split(".")[0]! : d.id);
    if ((!sid || sid === "transcript") && d.relativePath.includes("brain/")) {
      const bm = /brain\/([0-9a-fA-F-]+)\//.exec(d.relativePath);
      if (bm) sid = bm[1]!;
    }
    pageSessionIds.set(d.id, sid);
    if (d.toolId === "antigravity" && sid) agyAnnSids.add(sid);
    if (typeof md.parent_session_id === "string" && md.parent_session_id) parentLookupSids.add(md.parent_session_id);
  }

  const docContents = new Map<string, string>();
  const plansBySession = new Map<string, { id: string; title: string | null; relativePath: string; fileSizeBytes: number; content: string | null }[]>();
  const msgsByDoc = new Map<string, Record<string, unknown>[]>();
  const shownByDoc = new Map<string, number>();
  const annBySid = new Map<string, { title: string | null; content: string | null }>();
  const parentTitleBySid = new Map<string, string>();

  const loadMessages = async () => {
    if (!neededIds.length) return;
    const pushRow = (r: {
      documentId: string;
      role: string | null;
      content: string | null;
      messageType: string | null;
      timestamp: string | Date | null;
      metadata: unknown;
    }) => {
      let content = r.content || "";
      if (r.role === "user") {
        // An agent's injected instructions aren't the user's message; Memento's context ahead of a question is cut off
        if (isAgentInjectedMessage(content)) return;
        content = stripInjectedContext(content).trim();
        if (!content) return;
      }
      const list = msgsByDoc.get(r.documentId) ?? [];
      const meta = (r.metadata && typeof r.metadata === "object" ? r.metadata : {}) as Record<string, unknown>;
      list.push({
        role: r.role,
        content,
        thinking: meta.thinking ?? null,
        tool_name: typeof meta.tool_name === "string" ? meta.tool_name : "",
        tool_input: typeof meta.tool_input === "string" ? meta.tool_input : "",
        raw_type: r.messageType || "",
        timestamp: pgToIso(r.timestamp instanceof Date ? r.timestamp.toISOString() : r.timestamp),
      });
      msgsByDoc.set(r.documentId, list);
    };

    if (maxMessagesPerSession > 0) {
      // Slice per-document in PostgreSQL via LATERAL + idx_conv_msg_doc_dialogue instead of shipping every row of
      // multi-thousand-message sessions into Node. Fetch cap+1 to know which docs actually need an exact count query.
      const perDocCap = computeProjectConvPerDocCap(maxMessagesPerSession);
      const idsLit = `{${neededIds.join(",")}}`;
      const asOfFilter = asOfIso
        ? sql`AND (cm.timestamp IS NULL OR cm.timestamp <= ${asOfIso}::timestamptz)`
        : sql``;
      const orderDir = order === "desc" ? sql.raw("DESC") : sql.raw("ASC");

      const lateralRows = (await db.execute(sql`
        SELECT m.document_id, m.role, m.content, m.message_type, m.timestamp, m.line_number, m.metadata
        FROM unnest(${idsLit}::uuid[]) AS doc(id)
        CROSS JOIN LATERAL (
          SELECT cm.document_id, cm.role, cm.content, cm.message_type, cm.timestamp, cm.line_number, cm.metadata
          FROM conversation_messages cm
          WHERE cm.document_id = doc.id
            AND cm.role IN ('user', 'assistant')
            AND cm.content NOT LIKE '[Result]%'
            AND cm.content NOT LIKE '[Tool:%'
            AND NOT (cm.role = 'user' AND cm.content LIKE '{"tool_use_id"%')
            ${asOfFilter}
          ORDER BY cm.line_number ${orderDir}
          LIMIT ${perDocCap + 1}
        ) m
      `)) as unknown as {
        document_id: string;
        role: string | null;
        content: string | null;
        message_type: string | null;
        timestamp: string | Date | null;
        line_number: number;
        metadata: unknown;
      }[];

      const truncatedDocIds: string[] = [];
      const rawCountByDoc = new Map<string, number>();
      for (const r of lateralRows) {
        const docId = String(r.document_id);
        const seenRaw = (rawCountByDoc.get(docId) ?? 0) + 1;
        rawCountByDoc.set(docId, seenRaw);
        if (seenRaw > perDocCap) {
          if (!truncatedDocIds.includes(docId)) truncatedDocIds.push(docId);
          continue;
        }
        pushRow({
          documentId: docId,
          role: r.role,
          content: r.content,
          messageType: r.message_type,
          timestamp: r.timestamp,
          metadata: r.metadata,
        });
      }
      for (const docId of neededIds) {
        if (!truncatedDocIds.includes(docId)) {
          shownByDoc.set(docId, (msgsByDoc.get(docId) ?? []).length);
        }
      }
      if (truncatedDocIds.length) {
        const truncLit = `{${truncatedDocIds.join(",")}}`;
        const cntRows = (await db.execute(sql`
          SELECT cm.document_id, count(*)::int AS cnt
          FROM conversation_messages cm
          WHERE cm.document_id = ANY(${truncLit}::uuid[])
            AND cm.role IN ('user', 'assistant')
            AND cm.content NOT LIKE '[Result]%'
            AND cm.content NOT LIKE '[Tool:%'
            AND NOT (cm.role = 'user' AND cm.content LIKE '{"tool_use_id"%')
            ${asOfFilter}
          GROUP BY cm.document_id
        `)) as unknown as { document_id: string; cnt: number }[];
        for (const cr of cntRows) {
          shownByDoc.set(String(cr.document_id), Number(cr.cnt ?? 0));
        }
      }
      if (order === "desc") {
        for (const list of msgsByDoc.values()) list.reverse();
      }
    } else {
      const msgConds: SQL[] = [
        inArray(conversationMessages.documentId, neededIds),
        sql`${conversationMessages.role} IN ('user', 'assistant')`,
        sql`${conversationMessages.content} NOT LIKE '[Result]%'`,
        sql`${conversationMessages.content} NOT LIKE '[Tool:%'`,
        sql`NOT (${conversationMessages.role} = 'user' AND ${conversationMessages.content} LIKE '{"tool_use_id"%')`,
      ];
      if (asOfIso) msgConds.push(or(isNull(conversationMessages.timestamp), lte(conversationMessages.timestamp, asOfIso))!);

      const rows = await db
        .select({
          documentId: conversationMessages.documentId,
          role: conversationMessages.role,
          content: conversationMessages.content,
          messageType: conversationMessages.messageType,
          timestamp: conversationMessages.timestamp,
          lineNumber: conversationMessages.lineNumber,
          metadata: conversationMessages.metadata,
        })
        .from(conversationMessages)
        .where(and(...msgConds));

      rows.sort((a, b) => {
        const cmp = a.documentId < b.documentId ? -1 : a.documentId > b.documentId ? 1 : (a.lineNumber ?? 0) - (b.lineNumber ?? 0);
        return order === "desc" ? -cmp : cmp;
      });

      for (const r of rows) {
        shownByDoc.set(r.documentId, (shownByDoc.get(r.documentId) ?? 0) + 1);
        pushRow(r);
      }
      if (order === "desc") {
        for (const list of msgsByDoc.values()) list.reverse();
      }
    }
  };

  // Run all mutually independent page enrichment queries concurrently on cache miss.
  const [devRefs, codebaseBlueprint] = await Promise.all([
    pageConvs.length ? deviceIndex(db, settings, user) : Promise.resolve(new Map()),
    resolveCodebaseBlueprint(deps, project, mids),
    (async () => {
      if (!docsNeedingTitle.length) return;
      const cRows = await db
        .select({ id: documents.id, snippet: sql<string>`substr(${documents.content}, 1, 65536)` })
        .from(documents)
        .where(inArray(documents.id, docsNeedingTitle.map((d) => d.id)));
      for (const r of cRows) docContents.set(r.id, r.snippet || "");
    })(),
    (async () => {
      if (!artifactsFlag) return;
      const pConds: SQL[] = [eq(documents.projectId, projectId), eq(documents.category, "plan")];
      if (targetMid !== null) pConds.push(eq(documents.machineId, targetMid));
      else {
        const mf = machineFilter(mids, documents.machineId);
        if (mf) pConds.push(mf);
      }
      const pRows = await db
        .select({
          id: documents.id,
          title: documents.title,
          relativePath: documents.relativePath,
          metadata: documents.metadata,
          fileSizeBytes: documents.fileSizeBytes,
          content: sql<string | null>`substr(${documents.content}, 1, 5000)`,
        })
        .from(documents)
        .where(and(...pConds));
      for (const p of pRows) {
        if (isExportNoise(p.relativePath)) continue;
        const md = (p.metadata && typeof p.metadata === "object" ? p.metadata : {}) as Record<string, unknown>;
        const sid = typeof md.session_id === "string" ? md.session_id : "";
        if (sid) {
          const arr = plansBySession.get(sid) ?? [];
          arr.push(p);
          plansBySession.set(sid, arr);
        }
      }
    })(),
    loadMessages(),
    (async () => {
      if (!backfillIds.length) return;
      const tails = await db
        .select({ id: documents.id, tail: sql<string | null>`right(${documents.content}, 2000000)` })
        .from(documents)
        .where(inArray(documents.id, backfillIds));
      const foundById = new Map(tails.map((r) => [r.id, sessionActivity(r.tail || "")]));
      for (const d of pageConvs) {
        const f = foundById.get(d.id);
        if (f && Object.keys(f).length) {
          const merged = { ...((d.metadata && typeof d.metadata === "object" ? d.metadata : {}) as Record<string, unknown>), ...f };
          d.metadata = merged;
        }
      }
    })(),
    (async () => {
      if (!agyAnnSids.size) return;
      const annConds = [...agyAnnSids].map((s) => sql`${documents.relativePath} LIKE ${`%annotations/${s}.pbtxt`}`);
      const annRows = await db
        .select({ relativePath: documents.relativePath, title: documents.title, content: documents.content })
        .from(documents)
        .where(and(eq(documents.toolId, "antigravity"), eq(documents.category, "state"), or(...annConds)!));
      for (const row of annRows) {
        const m = /annotations\/([^/]+)\.pbtxt$/.exec(row.relativePath || "");
        if (m && m[1] && !annBySid.has(m[1])) {
          annBySid.set(m[1], { title: row.title, content: row.content });
        }
      }
    })(),
    (async () => {
      if (!parentLookupSids.size) return;
      const pSids = [...parentLookupSids];
      const pRows = await db
        .select({ toolId: documents.toolId, title: documents.title, metadata: documents.metadata, relativePath: documents.relativePath })
        .from(documents)
        .where(sql`${documents.metadata}->>'session_id' IN (${sql.join(pSids.map((s) => sql`${s}`), sql`, `)})`);
      for (const r of pRows) {
        const md = (r.metadata && typeof r.metadata === "object" ? r.metadata : {}) as Record<string, unknown>;
        const ps = typeof md.session_id === "string" ? md.session_id : "";
        if (ps && r.title && !parentTitleBySid.has(`${r.toolId}:${ps}`)) {
          parentTitleBySid.set(`${r.toolId}:${ps}`, r.title);
        }
      }
    })(),
  ]);

  const sessions: Record<string, unknown>[] = [];
  for (const d of pageConvs) {
    const md = (d.metadata && typeof d.metadata === "object" ? d.metadata : {}) as Record<string, unknown>;
    const sessionId = pageSessionIds.get(d.id) ?? d.id;
    const ts = pgToIso(d.sourceModifiedAt ?? d.syncedAt) ?? "";

    let messages = [...(msgsByDoc.get(d.id) ?? [])];
    const childDocs = subagentMap.get(d.relativePath) ?? [];
    for (const ch of childDocs) {
      const chMd = (ch.metadata && typeof ch.metadata === "object" ? ch.metadata : {}) as Record<string, unknown>;
      const childName =
        (typeof chMd.subagent_name === "string" && chMd.subagent_name) ||
        ch.title ||
        (ch.relativePath.split("/").pop() || "").replace(/\.jsonl$/, "");
      for (const m of msgsByDoc.get(ch.id) ?? []) {
        messages.push({ ...m, subagent_name: childName });
      }
    }

    if (messages.length && messages[0]!.timestamp) {
      messages.sort((a, b) => String(a.timestamp || "").localeCompare(String(b.timestamp || "")));
    }
    const totalMsgs = (shownByDoc.get(d.id) ?? 0) + childDocs.reduce((acc, ch) => acc + (shownByDoc.get(ch.id) ?? 0), 0);
    if (maxMessagesPerSession && messages.length > maxMessagesPerSession) {
      messages = order === "asc" ? messages.slice(0, maxMessagesPerSession) : messages.slice(-maxMessagesPerSession);
    }

    const artifacts = (plansBySession.get(sessionId) ?? []).map((p) => {
      const docType = (p.relativePath.split("/").pop() || "").split(".")[0] || "plan";
      return {
        id: p.id,
        title: p.title || docType,
        doc_type: docType,
        content: p.content ? p.content.slice(0, 5000) : null,
        file_size_bytes: p.fileSizeBytes,
      };
    });

    let convTitle = (d.title || "").trim();
    let isJunk = isJunkOrUuidTitle(convTitle, sessionId);

    // 1. Claude Code latest aiTitle (resolved in-memory on read; background title-backfill handles DB persistence)
    if (d.toolId === "claude_code" && docContents.has(d.id)) {
      const matches = [...docContents.get(d.id)!.matchAll(/"aiTitle"\s*:\s*"([^"]+)"/g)];
      const latestAi = matches.length ? matches[matches.length - 1]![1]!.trim() : "";
      if (latestAi && !isJunkOrUuidTitle(latestAi, sessionId)) {
        if (convTitle !== latestAi) convTitle = latestAi;
        isJunk = false;
      }
    }

    // 1.1 Antigravity official title (from pre-fetched annotations map)
    if (d.toolId === "antigravity") {
      if (typeof md.title === "string" && md.title && !isJunkOrUuidTitle(md.title, sessionId)) {
        const cand = md.title.trim();
        if (convTitle !== cand) convTitle = cand;
        isJunk = false;
      }
      if (isJunk || convTitle.includes("<USER_REQUEST>") || convTitle.startsWith("💬") || convTitle.includes("\n") || convTitle.length > 35) {
        const annDoc = annBySid.get(sessionId);
        if (annDoc) {
          let candAnn = annDoc.title || "";
          if (!candAnn && annDoc.content) {
            const m = /title:\s*"([^"]+)"/.exec(annDoc.content);
            if (m) candAnn = m[1]!.trim();
          }
          if (candAnn && !candAnn.includes("(.*?)") && !candAnn.endsWith(".pbtxt")) {
            if (candAnn.includes("\\")) candAnn = safeDecodePbtxtString(candAnn);
            if (!isJunkOrUuidTitle(candAnn, sessionId)) {
              if (convTitle !== candAnn) convTitle = candAnn;
              isJunk = false;
            }
          }
        }
      }
    }

    // 2. Metadata name / title / ai_title / first_user_message
    if (isJunk) {
      const mTitle = md.name || md.title || md.ai_title || md.first_user_message;
      if (mTitle && !isJunkOrUuidTitle(String(mTitle), sessionId)) {
        convTitle = String(mTitle).trim();
        isJunk = false;
      }
    }

    // 3. Fallback aiTitle in content
    if (isJunk && docContents.has(d.id)) {
      const matches = [...docContents.get(d.id)!.matchAll(/"aiTitle"\s*:\s*"([^"]+)"/g)];
      const cand = matches.length ? matches[matches.length - 1]![1]!.trim() : "";
      if (cand && !isJunkOrUuidTitle(cand, sessionId)) {
        convTitle = cand;
        isJunk = false;
      }
    }

    // 4. Parent title if subagent (from pre-fetched batch map)
    if (isJunk && typeof md.parent_session_id === "string" && md.parent_session_id) {
      const parentSid = md.parent_session_id;
      const pTitle = parentTitleBySid.get(`${d.toolId}:${parentSid}`);
      if (pTitle && !isJunkOrUuidTitle(pTitle, parentSid)) {
        convTitle = d.toolId === "codex" ? `审核: ${pTitle}` : pTitle;
        isJunk = false;
      }
    }

    // 5. Fallback to user messages
    if (isJunk) {
      const uMsgs = messages.filter((m) => m.role === "user").map((m) => String(m.content || ""));
      const cTitle = titleFromUserMessages(uMsgs, sessionId);
      if (cTitle) {
        convTitle = cTitle;
        isJunk = false;
      }
    }

    if (isJunk) convTitle = sessionId ? sessionId.slice(0, 8) : "会话";
    convTitle = convTitle.trim();

    const fsBytes = d.fileSizeBytes || 0;
    const resume = d.toolId === "claude_code" ? resumeCost(md, settings) : {};
    const hasResume = Object.keys(resume).length > 0;
    const estTokens = (hasResume ? Number(resume.context_tokens) : 0) || Math.max(totalMsgs * 250, Math.floor(fsBytes / 4));
    const compactRec = hasResume ? Boolean(resume.heavy) : totalMsgs > 35 || fsBytes > 300_000;
    const devRef = d.machineId ? devRefs.get(d.machineId) : undefined;

    sessions.push({
      session_id: sessionId,
      title: convTitle,
      conversation_id: d.id,
      timestamp: ts,
      message_count: totalMsgs,
      file_size_bytes: fsBytes,
      estimated_tokens: estTokens,
      compact_recommended: compactRec,
      resume: hasResume ? resume : null,
      messages,
      truncated: Boolean(maxMessagesPerSession && totalMsgs > maxMessagesPerSession),
      artifacts,
      device_id: devRef?.deviceId ?? null,
      device_name: devRef?.name ?? null,
    });
  }

  let sourcePath = "";
  if (targetMachine) {
    const pls: Placement[] = allConvs.map((d) => {
      const md = (d.metadata && typeof d.metadata === "object" ? d.metadata : {}) as Record<string, unknown>;
      return {
        machineId: d.machineId,
        path: typeof md.project_path === "string" ? md.project_path : null,
        documents: 1,
        lastActive: toMs(d.syncedAt),
        lastActiveRaw: pgToIso(d.syncedAt),
      };
    });
    sourcePath = pickProjectPath(pls, project.slug, project.title) || "";
    if (!sourcePath) {
      const found = discoveredFor(project.slug, await discoveredProjects(db, targetMachine, mids, project.toolId));
      sourcePath = found.map((x) => cleanSourcePath(x.path)).find((cp) => Boolean(cp && !isJunkProject(null, cp))) || "";
    }
  } else {
    sourcePath = cleanSourcePath(project.sourcePath) || "";
  }

  const payload = {
    project: { id: project.id, slug: project.slug, title: project.title, source_path: sourcePath },
    codebase_blueprint: codebaseBlueprint,
    total_sessions: totalSessions,
    session_offset: sessionOffset,
    session_limit: sessionLimit,
    order,
    sessions,
  };
  if (isProjectConvSnapshotCurrent(cacheKey, user.id, projectId, snapBefore)) {
    setProjectConvL1(db, cacheKey, user.id, projectId, payload, snapBefore);
    if (redis) {
      await cacheSet(redis, cacheKey, payload, PROJECT_CONV_REDIS_TTL_SEC);
    }
  }
  return payload;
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
