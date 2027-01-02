// File ingestion, title healing, project resolution, full-text indexing & message extraction
// (server/server/services/ingest_service.py).
import { randomUUID } from "node:crypto";

import { and, eq, isNull, like, or, sql } from "drizzle-orm";
import type { Redis } from "ioredis";

import { cacheDeletePrefixes } from "../cache";
import type { Db } from "../db/client";
import { documents, documentVersions, projects, syncState, tools } from "../db/pulled/schema";
import { logServerDiagIfUnexpected } from "../diag-log";
import { normalizeUuid } from "../http";
import { pgMs } from "../pytime";
import { sessionActivity } from "./claude-session";
import * as contentStaging from "./content-staging";
import { EMBED_CATEGORIES } from "./embedding";
import { stripProfileBlock } from "./profile-scopes";
import { dropExcluded, updateSyncState, type SyncStateRow } from "./project-exclusion";
import { scheduleForDocument } from "./session-timeline";
import { publishEventThrottled } from "./sse";
import { MAX_INPUT_CHARS } from "./tokenize";
import {
  extractTokenUsageEvents,
  isCodexExternalImportContent,
  persistTokenUsageEvents,
  type ExtractedTokenEvent,
} from "./token-usage";
import {
  propagateAntigravityAnnotationTitle,
  syncConversationMessagesAndTitle,
  upsertDocumentSearchIndex,
} from "./ingest/message-sync";
import {
  cleanSourcePath,
  clearKnownToolsCacheForTests,
  ensureTool,
  extractWorkspaceFromContent,
  hasRealProject,
  IGNORE_PROJECT_NAMES,
  inferProjectCandidate,
  isInvalidProjectName,
  isJunkProject,
  markToolKnown,
  normalizeProjectSpec,
  prettifyProjectName,
  STRIP_EDGE_RE,
} from "./ingest/project-resolver";
import {
  claimSlice,
  collectIngestCachePrefixes,
  computeSourceTime,
  createIngestSideEffects,
  DOC_VERSION_THROTTLE_MS,
  lastDocVersionWrite,
  lastProjectUpdatedTouch,
  lastToolSyncTouch,
  latestTime,
  lockSlice,
  OffsetMismatch,
  PROJECT_UPDATED_TOUCH_MS,
  recordTouch,
  resetDocVersionThrottleForTests,
  sliceLockKey,
  SYNCED_AT_THROTTLE_MS,
  TOOL_LAST_SYNC_TOUCH_MS,
  type ClaimSliceResult,
  type DeferredTokenUsageWrite,
  type IngestSideEffects,
} from "./ingest/side-effects";
import {
  extractCustomTitle,
  extractLatestAiTitle,
  extractSessionId,
  inferCategory,
  isJunkOrUuidTitle,
  parentSessionIdFromContent,
  parsePbtxtAnnotationTitle,
  resanitize,
  safeDecodePbtxtString,
  stripInjectedContext,
  titleFromUserMessages,
  TOOL_DISPLAY_NAMES,
} from "./ingest/title-category";

export { isAgentInjectedMessage, stripMementoContext } from "./injected-context";
export {
  clearMachineLookupCacheForTests,
  invalidateMachineLookupCache,
} from "./device-cache";
export {
  cleanSourcePath,
  clearKnownToolsCacheForTests,
  ensureTool,
  extractWorkspaceFromContent,
  IGNORE_PROJECT_NAMES,
  isInvalidProjectName,
  isJunkProject,
  markToolKnown,
  prettifyProjectName,
  claimSlice,
  computeSourceTime,
  createIngestSideEffects,
  DOC_VERSION_THROTTLE_MS,
  latestTime,
  lockSlice,
  OffsetMismatch,
  resetDocVersionThrottleForTests,
  sliceLockKey,
  SYNCED_AT_THROTTLE_MS,
  extractCustomTitle,
  extractLatestAiTitle,
  inferCategory,
  isJunkOrUuidTitle,
  parentSessionIdFromContent,
  safeDecodePbtxtString,
  stripInjectedContext,
  titleFromUserMessages,
  TOOL_DISPLAY_NAMES,
};
export type { ClaimSliceResult, DeferredTokenUsageWrite, IngestSideEffects };

async function ensureProjectWithState(
  db: Db,
  toolId: string,
  rawHash: string,
  rawSourcePath?: string | null,
  cacheDb?: Db,
): Promise<{ project: typeof projects.$inferSelect; created: boolean }> {
  const { title: projectHash, sourcePath } = normalizeProjectSpec(rawHash, rawSourcePath);
  const slug = `${toolId}/${projectHash}`;
  const [existing] = await db.select().from(projects).where(eq(projects.slug, slug)).limit(1);
  if (!existing) {
    // A brand-new standalone database starts with an empty `tools` table, while `projects.tool_id`
    // has a foreign key to `tools.id`: ensure the tool row exists before inserting the project so
    // POST /api/ingest/discovery and GET /api/projects never silently drop discovered projects.
    if (cacheDb) {
      await ensureTool(db, toolId, cacheDb);
    } else {
      await ensureTool(db, toolId);
    }
    const [inserted] = await db
      .insert(projects)
      .values({ id: randomUUID(), slug, title: projectHash, toolId, sourcePath: sourcePath || projectHash, visibility: "private" })
      .onConflictDoNothing()
      .returning();
    if (inserted) return { project: inserted, created: true };
    const [again] = await db.select().from(projects).where(eq(projects.slug, slug)).limit(1);
    return { project: again!, created: false };
  }
  if (sourcePath) {
    const oldSp = existing.sourcePath ?? "";
    const oldLast = oldSp.replaceAll("\\", "/").replace(/\/+$/, "").split("/").pop()!.toLowerCase();
    const dirty = /["\r\n]/.test(oldSp);
    if (!oldSp || oldSp === existing.title || oldSp.length < 10 || isInvalidProjectName(oldLast) || dirty) {
      const [updated] = await db.update(projects).set({ sourcePath }).where(eq(projects.id, existing.id)).returning();
      return { project: updated ?? existing, created: false };
    }
  }
  return { project: existing, created: false };
}

export async function ensureProject(db: Db, toolId: string, rawHash: string, rawSourcePath?: string | null) {
  const { project } = await ensureProjectWithState(db, toolId, rawHash, rawSourcePath);
  return project;
}

/**
 * Flushes cache invalidations, SSE events, timeline syncs, and throttled `tools.last_sync_at` /
 * `projects.updated_at` touches AFTER the ingest DB transaction commits (eliminating Redis I/O inside
 * DB tx & hot `tools`/`projects` row locks).
 */
export async function flushIngestSideEffects(
  db: Db,
  redis: Redis | null,
  fx: IngestSideEffects,
): Promise<void> {
  for (const tid of fx.confirmedToolIds) {
    markToolKnown(db, tid);
  }
  const nowMs = Date.now();
  const staleToolIds: string[] = [];
  for (const tid of fx.touchToolIds) {
    const prev = lastToolSyncTouch.get(tid) ?? 0;
    if (nowMs - prev >= TOOL_LAST_SYNC_TOUCH_MS) {
      recordTouch(lastToolSyncTouch, tid, nowMs);
      staleToolIds.push(tid);
    }
  }
  const staleProjectIds: string[] = [];
  for (const pid of fx.touchProjectIds) {
    const prev = lastProjectUpdatedTouch.get(pid) ?? 0;
    if (nowMs - prev >= PROJECT_UPDATED_TOUCH_MS) {
      recordTouch(lastProjectUpdatedTouch, pid, nowMs);
      staleProjectIds.push(pid);
    }
  }
  if (staleToolIds.length || staleProjectIds.length) {
    const nowIso = new Date(nowMs).toISOString();
    await Promise.allSettled([
      ...staleToolIds.map((tid) => db.update(tools).set({ lastSyncAt: nowIso }).where(eq(tools.id, tid))),
      ...staleProjectIds.map((pid) => db.update(projects).set({ updatedAt: nowIso }).where(eq(projects.id, pid))),
    ]);
  }
  for (const item of fx.tokenUsageWrites) {
    if (!item.events.length) continue;
    try {
      await persistTokenUsageEvents({
        db,
        events: item.events,
        documentId: item.documentId,
        machineId: item.machineId,
        userId: item.userId,
      });
    } catch (diagErr) {
      logServerDiagIfUnexpected("token-usage.flushIngestSideEffects", diagErr, {
        toolId: item.toolId,
        documentId: item.documentId,
      });
    }
  }
  if (fx.cachePrefixes.size) {
    await cacheDeletePrefixes(redis, fx.cachePrefixes).catch((diagErr) => {
      logServerDiagIfUnexpected("ingest-service.flushIngestSideEffects.cache", diagErr);
    });
  }
  for (const ev of fx.events) {
    publishEventThrottled(ev.type, ev.payload, ev.userId);
  }
  for (const [docId, sid] of fx.timelineSyncs) {
    scheduleForDocument(db, docId, sid, redis);
  }
}

export interface IngestFileParams {
  db: Db;
  redis: Redis | null;
  toolId: string;
  category: string;
  contentType: string;
  relativePath: string;
  content: string;
  contentHash: string;
  fileSize: number;
  mode: string;
  offset: number;
  metadata: Record<string, unknown>;
  timestamp?: number | null;
  machineId?: string | null;
  userId?: string | null;
  endOffset?: number | null;
  sideEffects?: IngestSideEffects;
  collectSettings?: unknown;
  preloadedSyncRow?: SyncStateRow | null;
  cacheDb?: Db;
}

async function findParentDocTitle(db: Db, toolId: string, parentSid: string): Promise<string | null> {
  // Query exact indexed `metadata->>'session_id'` first (hits `idx_documents_metadata_session_id`),
  // only falling back to `relative_path LIKE` (`idx_documents_path_trgm`) when not found to avoid OR-induced seq scans.
  const [exactDoc] = await db
    .select({ title: documents.title })
    .from(documents)
    .where(and(eq(documents.toolId, toolId), sql`${documents.metadata}->>'session_id' = ${parentSid}`))
    .limit(1);
  if (exactDoc?.title) return exactDoc.title;
  const [pathDoc] = await db
    .select({ title: documents.title })
    .from(documents)
    .where(and(eq(documents.toolId, toolId), like(documents.relativePath, `%${parentSid}%`)))
    .limit(1);
  return pathDoc?.title ?? null;
}

async function tryFastPathDedup(opts: {
  db: Db;
  redis: Redis | null;
  syncRow: SyncStateRow;
  toolId: string;
  category: string;
  relativePath: string;
  mode: string;
  content: string;
  metadata: Record<string, unknown>;
  machUuid: string | null;
  endOffset: number | null;
  nowIso: string;
  sideEffects?: IngestSideEffects;
}): Promise<{ id: string; title: string | null; toolId: string; category: string } | null> {
  const { db, redis, syncRow, toolId, category, relativePath, mode, content, metadata, machUuid, endOffset, nowIso, sideEffects } = opts;
  await db.update(syncState).set({ lastSyncedAt: nowIso, lastEndOffset: endOffset }).where(eq(syncState.id, syncRow.id));
  const [existingDoc] = await db
    .select({
      id: documents.id,
      toolId: documents.toolId,
      category: documents.category,
      title: documents.title,
      machineId: documents.machineId,
      projectId: documents.projectId,
      metadata: documents.metadata,
    })
    .from(documents)
    .where(
      and(
        eq(documents.toolId, toolId),
        eq(documents.relativePath, relativePath),
        machUuid ? or(eq(documents.machineId, machUuid), isNull(documents.machineId)) : sql`true`,
      ),
    )
    .limit(1);
  if (!existingDoc) return null;

  const docPatch: Partial<typeof documents.$inferInsert> = {};
  if (machUuid && !existingDoc.machineId) docPatch.machineId = machUuid;
  let incomingHash = (metadata.project_hash || metadata.project_name) as string | null | undefined;
  if (isJunkProject(incomingHash, metadata.project_path as string | undefined) || (mode === "delta" && (await hasRealProject(db, existingDoc.projectId)))) {
    incomingHash = null;
  } else if (!incomingHash && metadata.project_path) {
    incomingHash = String(metadata.project_path).replaceAll("\\", "/").replace(/\/+$/, "").split("/").pop();
  }
  let curMd = (existingDoc.metadata && typeof existingDoc.metadata === "object" ? existingDoc.metadata : {}) as Record<string, unknown>;
  if (incomingHash && !isInvalidProjectName(incomingHash)) {
    const cleanH = prettifyProjectName(incomingHash).replace(STRIP_EDGE_RE, "");
    if (cleanH && !isInvalidProjectName(cleanH)) {
      const [pRow] = await db.select({ id: projects.id }).from(projects).where(eq(projects.slug, `${toolId}/${cleanH}`)).limit(1);
      if (pRow && existingDoc.projectId !== pRow.id) {
        docPatch.projectId = pRow.id;
        curMd = { ...curMd, project_hash: cleanH, ...(metadata.project_path ? { project_path: metadata.project_path } : {}) };
        docPatch.metadata = curMd;
      }
    }
  }

  let newTitle = metadata.title ? String(metadata.title).trim() : null;
  const sid = extractSessionId(metadata, relativePath);
  const titleIsJunk = isJunkOrUuidTitle(existingDoc.title, sid);
  let validNew = Boolean(newTitle) && !isJunkOrUuidTitle(newTitle, sid);
  if (content && category === "conversation") {
    const customCand = extractCustomTitle(content, sid);
    if (customCand && !isJunkOrUuidTitle(customCand, sid)) {
      newTitle = customCand;
      validNew = true;
    } else {
      const aiCand = extractLatestAiTitle(content);
      if (aiCand && !isJunkOrUuidTitle(aiCand, sid)) {
        newTitle = aiCand;
        validNew = true;
      }
    }
  }
  if (titleIsJunk && !validNew) {
    const mCand = metadata.name || metadata.first_user_message;
    if (mCand && !isJunkOrUuidTitle(String(mCand), sid)) {
      newTitle = String(mCand).trim().split("\n")[0]!.slice(0, 60);
      validNew = true;
    }
  }
  const parentSid = (content ? parentSessionIdFromContent(content) : null) || (typeof metadata.parent_session_id === "string" ? metadata.parent_session_id : null);
  if (parentSid) {
    if (curMd.parent_session_id !== parentSid || !curMd.is_subagent) {
      curMd = { ...curMd, parent_session_id: parentSid, is_subagent: true };
      docPatch.metadata = curMd;
    }
    const parentTitle = await findParentDocTitle(db, toolId, parentSid);
    if (parentTitle && !isJunkOrUuidTitle(parentTitle, parentSid)) {
      newTitle = toolId === "codex" ? `审核: ${parentTitle}` : parentTitle;
      validNew = true;
    }
  }
  if (content && isCodexExternalImportContent(toolId, content) && curMd.is_external_import !== true) {
    curMd = { ...curMd, is_external_import: true };
    docPatch.metadata = curMd;
  }
  if (
    validNew &&
    newTitle &&
    (titleIsJunk || ["antigravity", "claude_code", "codex", "workbuddy", "cursor", "gemini", "opencode", "kiro", "copilot", "alma"].includes(toolId)) &&
    existingDoc.title !== newTitle
  ) {
    docPatch.title = newTitle;
  }
  if (Object.keys(docPatch).length) {
    await db.update(documents).set(docPatch).where(eq(documents.id, existingDoc.id));
    if (docPatch.title && category === "conversation" && sid) {
      if (sideEffects) sideEffects.timelineSyncs.set(existingDoc.id, sid);
      else scheduleForDocument(db, existingDoc.id, sid, redis);
    }
  }
  return { id: existingDoc.id, title: docPatch.title ?? existingDoc.title, toolId: existingDoc.toolId, category: existingDoc.category };
}

export async function ingestFile(params: IngestFileParams): Promise<{ id: string; title: string | null; toolId: string; category: string }> {
  const { db, redis, toolId, contentType, relativePath, contentHash, fileSize, mode, offset, timestamp, machineId, userId, endOffset = null } = params;
  const metadata: Record<string, unknown> = { ...(params.metadata ?? {}) };
  const category = inferCategory(toolId, params.category, contentType, relativePath);
  const machUuid = normalizeUuid(machineId);
  const now = new Date();
  const nowIso = now.toISOString();

  // Fast-path dedup (reuse transaction-preloaded syncRow when provided by ingestOne)
  let syncRow: SyncStateRow | undefined;
  if ("preloadedSyncRow" in params && params.preloadedSyncRow !== undefined) {
    syncRow = params.preloadedSyncRow ?? undefined;
  } else {
    const [fetched] = await db
      .select()
      .from(syncState)
      .where(and(eq(syncState.toolId, toolId), eq(syncState.relativePath, relativePath), machUuid ? eq(syncState.machineId, machUuid) : sql`true`))
      .limit(1);
    syncRow = fetched;
  }
  if (category !== "discovery" && syncRow && syncRow.lastHash === contentHash && (mode !== "delta" || syncRow.lastOffset === offset)) {
    const deduped = await tryFastPathDedup({
      db,
      redis,
      syncRow,
      toolId,
      category,
      relativePath,
      mode,
      content: params.content,
      metadata,
      machUuid,
      endOffset,
      nowIso,
      sideEffects: params.sideEffects,
    });
    if (deduped) return deduped;
  }

  let content = params.content.replaceAll("\u0000", "");
  const sanitized = resanitize(content);
  content = sanitized.text;
  const hadSensitive = sanitized.hadSensitive;
  if (category !== "conversation") content = stripProfileBlock(content);

  await ensureTool(db, toolId, params.cacheDb);

  // Project resolution
  const { projectHash, projectPath, metaProjectPath } = inferProjectCandidate({
    toolId,
    category,
    content,
    relativePath,
    metadata,
  });

  let projectId: string | null = null;
  let projectCreated = false;
  if (projectHash) {
    const normalizedSpec = normalizeProjectSpec(projectHash, projectPath ?? metaProjectPath);
    // Check project exclusion BEFORE creating any row in `projects` so excluded projects never leave orphan rows.
    if (category !== "discovery" && category !== "system") {
      await dropExcluded(db, userId, machineId, toolId, relativePath, normalizedSpec.title, contentHash, offset, endOffset, {
        collectSettings: params.collectSettings,
      });
    }
    const { project: proj, created: pCreated } = await ensureProjectWithState(db, toolId, projectHash, projectPath ?? metaProjectPath, params.cacheDb);
    projectId = proj.id;
    projectCreated = pCreated;
  }
  if (!projectId) {
    const sidHint = (metadata.session_id || metadata.cascade_id) as string | undefined;
    if (sidHint) {
      const [row] = await db
        .select({ projectId: documents.projectId })
        .from(documents)
        .where(and(eq(documents.toolId, toolId), sql`${documents.metadata}->>'session_id' = ${sidHint}`, sql`${documents.projectId} IS NOT NULL`))
        .limit(1);
      if (row?.projectId) {
        projectId = row.projectId;
        if (category !== "discovery" && category !== "system") {
          const [p] = await db.select({ title: projects.title }).from(projects).where(eq(projects.id, projectId)).limit(1);
          await dropExcluded(db, userId, machineId, toolId, relativePath, p?.title ?? null, contentHash, offset, endOffset, {
            collectSettings: params.collectSettings,
          });
        }
      }
    }
  }

  // Existing document lookup (without loading content column; O(1) TOAST header octet_length avoids re-querying in shouldStage)
  const [existing] = await db
    .select({
      id: documents.id,
      toolId: documents.toolId,
      projectId: documents.projectId,
      machineId: documents.machineId,
      category: documents.category,
      title: documents.title,
      metadata: documents.metadata,
      needsReview: documents.needsReview,
      embeddingStatus: documents.embeddingStatus,
      sourceModifiedAt: documents.sourceModifiedAt,
      syncedAt: documents.syncedAt,
      contentOctetLen: sql<number>`coalesce(octet_length(${documents.content}), 0)::int`,
    })
    .from(documents)
    .where(
      and(
        eq(documents.toolId, toolId),
        eq(documents.relativePath, relativePath),
        machUuid ? or(eq(documents.machineId, machUuid), isNull(documents.machineId)) : sql`true`,
      ),
    )
    .limit(1);

  let title = String(metadata.title ?? relativePath.split("/").pop() ?? "").trim();
  delete metadata.title;
  const sid = extractSessionId(metadata, relativePath);
  if (sid && !metadata.session_id) metadata.session_id = sid;
  if (toolId === "claude_code" && category === "conversation" && content) {
    Object.assign(metadata, sessionActivity(content));
  }
  let titleIsJunk = isJunkOrUuidTitle(title, sid);
  let detectedParentSid: string | null = null;
  if (category === "conversation") {
    detectedParentSid =
      (content ? parentSessionIdFromContent(content) : null) ||
      (typeof metadata.parent_session_id === "string" && metadata.parent_session_id.trim() ? metadata.parent_session_id.trim() : null);
    if (detectedParentSid) {
      metadata.parent_session_id = detectedParentSid;
      if (!("is_subagent" in metadata)) metadata.is_subagent = true;
    }
    if (content && isCodexExternalImportContent(toolId, content)) {
      metadata.is_external_import = true;
    }
  }
  if (titleIsJunk && content && category === "conversation") {
    if (detectedParentSid) {
      const parentTitle = await findParentDocTitle(db, toolId, detectedParentSid);
      if (parentTitle && !isJunkOrUuidTitle(parentTitle, detectedParentSid)) {
        title = toolId === "codex" ? `审核: ${parentTitle}` : parentTitle;
        titleIsJunk = false;
      }
    }
    if (titleIsJunk) {
      const cand = extractLatestAiTitle(content);
      if (cand && !isJunkOrUuidTitle(cand, sid)) {
        title = cand;
        titleIsJunk = false;
      }
    }
    if (titleIsJunk && toolId === "antigravity" && sid) {
      const [ann] = await db
        .select({ title: documents.title, content: documents.content })
        .from(documents)
        .where(and(eq(documents.toolId, "antigravity"), eq(documents.category, "state"), like(documents.relativePath, `%annotations/${sid}.pbtxt`)))
        .limit(1);
      const candAnn = ann ? parsePbtxtAnnotationTitle(ann.title, ann.content, sid) : null;
      if (candAnn) {
        title = candAnn;
        titleIsJunk = false;
      }
    }
    if (titleIsJunk && toolId === "antigravity") {
      const reqM = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(content.slice(0, 15_000));
      if (reqM) {
        const cand = reqM[1]!.trim().split("\n")[0]!.slice(0, 60);
        if (!isJunkOrUuidTitle(cand, sid)) {
          title = cand;
          titleIsJunk = false;
        }
      }
    }
    if (titleIsJunk) {
      const cand = metadata.name || metadata.first_user_message || metadata.title;
      if (cand) {
        const s = String(cand).trim().split("\n")[0]!.slice(0, 60);
        if (!isJunkOrUuidTitle(s, sid)) {
          title = s;
          titleIsJunk = false;
        }
      }
    }
  }

  let docId: string;
  let finalTitle = title;
  let finalProjectId = projectId;
  let prevTitle: string | null = null;
  let indexUnchanged = false;
  let indexBody: string | null = null;
  let staged = false;
  const created = !existing;
  let finalMeta = metadata;
  let prevSourceMod: string | null = null;
  const pendingDocPatch: Partial<typeof documents.$inferInsert> = {};

  if (!existing) {
    docId = randomUUID();
    const srcMod = timestamp ? new Date(timestamp * 1000).toISOString() : nowIso;
    prevSourceMod = srcMod;
    const initialEmbeddingStatus =
      (EMBED_CATEGORIES as readonly string[]).includes(category) || category === "notes" ? "pending" : "skipped";
    await db.insert(documents).values({
      id: docId,
      toolId,
      projectId,
      machineId: machUuid,
      relativePath,
      category,
      contentType,
      title,
      content,
      contentHash,
      fileSizeBytes: fileSize,
      metadata,
      visibility: "private",
      needsReview: hadSensitive,
      embeddingStatus: initialEmbeddingStatus,
      embeddingAttempts: 0,
      knowledgeStatus: "pending",
      knowledgeAttempts: 0,
      syncedAt: nowIso,
      sourceModifiedAt: srcMod,
    });
    indexBody = content;
  } else {
    docId = existing.id;
    prevTitle = existing.title;
    prevSourceMod = existing.sourceModifiedAt;
    const isConvDelta = mode === "delta" && existing.category === "conversation";
    const prevSyncedMs = existing.syncedAt ? (pgMs(existing.syncedAt) ?? 0) : 0;
    const shouldUpdateSyncedAt = !isConvDelta || !prevSyncedMs || now.getTime() - prevSyncedMs >= SYNCED_AT_THROTTLE_MS;

    pendingDocPatch.contentHash = contentHash;
    pendingDocPatch.fileSizeBytes = fileSize;
    if (hadSensitive && !existing.needsReview) pendingDocPatch.needsReview = true;
    if (shouldUpdateSyncedAt) pendingDocPatch.syncedAt = nowIso;
    if (existing.category !== category && (existing.category === "conversation" || existing.category === "notes")) {
      pendingDocPatch.category = category;
    }
    if (((EMBED_CATEGORIES as readonly string[]).includes(category) || category === "notes") && existing.embeddingStatus !== "pending") {
      pendingDocPatch.embeddingStatus = "pending";
    }

    const rawOctetLen = (existing as { contentOctetLen?: unknown }).contentOctetLen;
    const contentOctetLen =
      typeof rawOctetLen === "number" && Number.isFinite(rawOctetLen)
        ? rawOctetLen
        : typeof rawOctetLen === "string" && rawOctetLen !== "" && Number.isFinite(Number(rawOctetLen))
          ? Number(rawOctetLen)
          : undefined;
    staged = isConvDelta && (await contentStaging.shouldStage(db, docId, redis, { contentOctetLen }));
    let current: string | null = null;
    if (mode === "delta" && !staged) {
      const [cRow] = await db.select({ content: documents.content }).from(documents).where(eq(documents.id, docId)).limit(1);
      current = cRow?.content ?? null;
      staged = existing.category === "conversation" && contentStaging.pastStageThreshold(current);
    }
    if (staged) {
      await contentStaging.stageDelta(db, docId, content, redis);
      indexUnchanged = true;
      indexBody = null;
    } else if (mode === "delta") {
      indexUnchanged = Boolean(current) && current!.length >= MAX_INPUT_CHARS;
      const nextContent = contentStaging.appendContent(current, content);
      pendingDocPatch.content = nextContent;
      if (!current) pendingDocPatch.contentS3Key = null;
      indexBody = nextContent;
    } else {
      pendingDocPatch.content = content;
      pendingDocPatch.contentS3Key = null;
      if (existing.category === "conversation") {
        await contentStaging.dropPending(db, docId, { category: existing.category, redis });
      }
      indexBody = content;
    }

    const keepProject = mode === "delta" && (await hasRealProject(db, existing.projectId));
    const oldMd = (existing.metadata && typeof existing.metadata === "object" ? existing.metadata : {}) as Record<string, unknown>;
    const newMd: Record<string, unknown> = { ...oldMd, ...metadata };
    if (keepProject) {
      for (const k of ["project_path", "project_hash"]) {
        if (k in oldMd) newMd[k] = oldMd[k];
        else delete newMd[k];
      }
    }
    finalMeta = newMd;
    pendingDocPatch.metadata = newMd;
    if (machUuid && !existing.machineId) pendingDocPatch.machineId = machUuid;
    if (title && !isJunkOrUuidTitle(title, sid)) {
      finalTitle = title;
      if (title !== existing.title) pendingDocPatch.title = title;
    } else {
      finalTitle = existing.title ?? title;
    }
    finalProjectId = existing.projectId;
    if (projectId && existing.projectId !== projectId && !keepProject) {
      let shouldReplace = true;
      if (existing.projectId) {
        const [oldP] = await db.select({ title: projects.title }).from(projects).where(eq(projects.id, existing.projectId)).limit(1);
        const [newP] = await db.select({ title: projects.title }).from(projects).where(eq(projects.id, projectId)).limit(1);
        if (oldP && newP) {
          const oldDummy = /^\d+$/.test(oldP.title) || IGNORE_PROJECT_NAMES.has(oldP.title.toLowerCase());
          const newDummy = /^\d+$/.test(newP.title) || IGNORE_PROJECT_NAMES.has(newP.title.toLowerCase());
          if (newDummy && !oldDummy) shouldReplace = false;
        }
      }
      if (shouldReplace) {
        pendingDocPatch.projectId = projectId;
        finalProjectId = projectId;
      }
    }
    // Skip delta churn in `document_versions` and throttle frequent full-file updates to >= 30 min per doc.
    if (mode !== "delta") {
      const nowMs = now.getTime();
      const prevLocalMs = lastDocVersionWrite.get(docId) ?? 0;
      const lastVerMs = Math.max(prevLocalMs, prevSyncedMs);
      if (nowMs - lastVerMs >= DOC_VERSION_THROTTLE_MS) {
        recordTouch(lastDocVersionWrite, docId, nowMs);
        await db.insert(documentVersions).values({ documentId: docId, contentHash, fileSizeBytes: fileSize });
      }
    }
  }

  // Antigravity annotation propagates title to parent conversation
  if (toolId === "antigravity" && relativePath.includes("annotations")) {
    const annTitle = await propagateAntigravityAnnotationTitle({ db, relativePath, metadata, content, finalTitle });
    if (annTitle && finalTitle !== annTitle) {
      finalTitle = annTitle;
      pendingDocPatch.title = annTitle;
    }
  }

  // Extract per-call token telemetry in memory BEFORE any 10MB content capping or retention pruning,
  // and defer DB persistence to post-commit `flushIngestSideEffects` so telemetry write errors can never
  // poison the active ingest transaction (Postgres 25P02).
  let extractedTokenEvents: ExtractedTokenEvent[] = [];
  if (category === "conversation" && content && finalMeta.is_external_import !== true) {
    try {
      extractedTokenEvents = extractTokenUsageEvents({
        toolId,
        contentType,
        relativePath,
        content,
        sessionId: sid,
        fallbackTimestamp: timestamp ? new Date(timestamp * 1000).toISOString() : nowIso,
        userId: userId ?? null,
      });
    } catch (diagErr) {
      logServerDiagIfUnexpected("token-usage.extractInIngest", diagErr, { toolId, documentId: docId });
    }
  }

  // Extract conversation messages before updating `documents` so self-healed `title` and `sourceModifiedAt`
  // merge into a single `UPDATE documents` statement per ingest transaction.
  let latestMsg: Date | null = null;
  if (category === "conversation" && (contentType === "jsonl" || (contentType === "json" && (toolId === "hermes" || toolId === "gemini")))) {
    const syncRes = await syncConversationMessagesAndTitle({
      db,
      docId,
      toolId,
      contentType,
      content,
      mode,
      fileSize,
      endOffset,
      sid,
      finalTitle,
      finalMeta,
      prevSourceMod,
      nowIso,
    });
    latestMsg = syncRes.latestMsg;
    if (syncRes.updatedTitle) {
      finalTitle = syncRes.updatedTitle;
      pendingDocPatch.title = syncRes.updatedTitle;
    }
  }

  const nextSourceMod = computeSourceTime(prevSourceMod, category, timestamp, latestMsg, now, created);
  if (nextSourceMod !== undefined) {
    const prevMs = prevSourceMod ? pgMs(prevSourceMod) : null;
    const nextMs = nextSourceMod ? Date.parse(nextSourceMod) : Number.NaN;
    if (prevMs === null || Number.isNaN(nextMs) || nextMs !== prevMs) {
      pendingDocPatch.sourceModifiedAt = nextSourceMod;
    }
  }
  if (Object.keys(pendingDocPatch).length) {
    await db.update(documents).set(pendingDocPatch).where(eq(documents.id, docId));
  }

  // Full-text index upsert: skip synchronous GIN rebuilds for staged conversation deltas (high-frequency
  // incremental appends) — mergePending / tsvector-backfill refresh document_search once the session settles.
  if (!staged && !(indexUnchanged && finalTitle === prevTitle)) {
    await upsertDocumentSearchIndex(db, docId, finalTitle, indexBody);
  }

  // Tool stats: avoid full `SELECT COUNT(*)` + hot `UPDATE tools` row-lock contention on every delta ingest.
  // Only increment `total_files` when a new document is created; defer `last_sync_at` touch post-commit.
  if (created) {
    await db
      .update(tools)
      .set({
        lastSyncAt: nowIso,
        totalFiles: sql`coalesce(${tools.totalFiles}, 0) + 1`,
      })
      .where(eq(tools.id, toolId));
    recordTouch(lastToolSyncTouch, toolId, now.getTime());
  }

  // Sync state
  await updateSyncState(db, toolId, relativePath, contentHash, offset, machineId, endOffset);

  const fx = params.sideEffects ?? createIngestSideEffects();
  fx.confirmedToolIds.add(toolId);
  if (!created) fx.touchToolIds.add(toolId);
  if (finalProjectId) fx.touchProjectIds.add(finalProjectId);
  if (extractedTokenEvents.length) {
    fx.tokenUsageWrites.push({
      toolId,
      documentId: docId,
      machineId: machUuid,
      userId: userId ?? null,
      events: extractedTokenEvents,
    });
  }

  // Collect user cache prefixes to invalidate post-commit
  if (userId) {
    const prefixes = collectIngestCachePrefixes({
      userId,
      created,
      mode,
      offset,
      category,
      relativePath,
      machUuid,
      existingMachineId: existing?.machineId,
      existingProjectId: existing?.projectId,
      finalProjectId,
      projectCreated,
      syncRow,
      prevTimestampIso: prevSourceMod ?? existing?.syncedAt,
      nextTimestampIso: nextSourceMod ?? nowIso,
    });
    for (const p of prefixes) fx.cachePrefixes.add(p);
  }

  fx.events.push({
    type: "file_synced",
    payload: { document_id: docId, tool_id: toolId, category, relative_path: relativePath, title: finalTitle },
    userId: userId ?? null,
  });
  if (category === "conversation" && sid) {
    fx.timelineSyncs.set(docId, sid);
  }

  // If caller did not pass a post-commit collector (direct unit call), flush immediately.
  if (!params.sideEffects) {
    await flushIngestSideEffects(params.cacheDb ?? db, redis, fx);
  }

  return { id: docId, title: finalTitle, toolId, category };
}
