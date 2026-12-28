// Persistence, dry-run preview, active archiving, and batched idempotent import for external chats.
import { createHash, randomUUID } from "node:crypto";

import type {
  ArchivedChatMessage,
  ChatArchiveRequest,
  ChatArchiveResponse,
  ChatImportResponse,
} from "@memento/core";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Redis } from "ioredis";

import type { UserRow } from "../../auth/current-user";
import { cacheDeletePrefixes } from "../../cache";
import { withoutNul, type Db } from "../../db/client";
import { conversationMessages, documents, machines, tools, userMemories } from "../../db/pulled/schema";
import { HttpError } from "../../http";
import {
  dailyDatesPrefix,
  dailyDetailPrefix,
  dashboardPrefix,
  devicesStatsPrefix,
  hybridRankPrefix,
  projectConvPrefix,
  projectsListPrefix,
  searchPrefix,
  semanticPrefix,
  toolsListPrefix,
  userBlueprintKey,
} from "../cache-keys";
import { invalidateMachineLookupCache } from "../device-cache";
import { upsertDocumentSearchIndex } from "../ingest/message-sync";
import { TOOL_DISPLAY_NAMES } from "../ingest/title-category";
import { invalidateActiveUserMemoriesCache } from "../mind-resonance/active-memories-cache";
import { invalidateUserMachineIdsCache } from "../visibility";
import { parseExternalChatPackage } from "./parsers";
import {
  buildArchivedChatMarkdown,
  buildExternalKey,
  CHAT_IMPORT_MAX_CONVERSATIONS,
  cleanText,
  CLOUD_ARCHIVE_MACHINE_NAME,
  cloudArchiveCollectorHash,
  deriveFallbackTitle,
  MAX_TITLE_CHARS,
  normalizeExternalSourceToToolId,
  normalizeRole,
  parseIsoOrNull,
  sanitizeTitle,
  type ChatImportPreviewResponse,
} from "./types";

const MSG_INSERT_BATCH_SIZE = 500;
const EXISTING_DOC_LOOKUP_BATCH_SIZE = 500;
const PREVIEW_SAMPLE_TITLES_LIMIT = 6;

export async function ensureCloudArchiveMachine(db: Db, user: Pick<UserRow, "id">): Promise<string> {
  const tokenHash = cloudArchiveCollectorHash(user.id);
  const [existing] = await db
    .select({ id: machines.id })
    .from(machines)
    .where(and(eq(machines.userId, user.id), eq(machines.collectorTokenHash, tokenHash)))
    .limit(1);
  if (existing) return existing.id;

  const id = randomUUID();
  const nowIso = new Date().toISOString();
  await db.insert(machines).values({
    id,
    name: CLOUD_ARCHIVE_MACHINE_NAME,
    collectorTokenHash: tokenHash,
    collectorVersion: null,
    userId: user.id,
    isArchived: true,
    archivedAt: nowIso,
  });
  invalidateUserMachineIdsCache(user.id);
  invalidateMachineLookupCache(db, id);
  return id;
}

export async function ensureToolRow(db: Db, toolId: string): Promise<void> {
  const displayName =
    TOOL_DISPLAY_NAMES[toolId] ??
    toolId.replaceAll("_", " ").replace(/\b\w/g, (c) => c.toUpperCase());
  await db
    .insert(tools)
    .values({
      id: toolId,
      displayName,
      totalFiles: 0,
      totalSizeBytes: 0,
      lastSyncAt: new Date().toISOString(),
    })
    .onConflictDoNothing({ target: tools.id });
}

async function replaceConversationMessages(
  db: Db,
  docId: string,
  messages: ArchivedChatMessage[],
  fallbackTs: string,
  toolId: string,
  deleteExisting: boolean,
): Promise<void> {
  if (deleteExisting) {
    await db.delete(conversationMessages).where(eq(conversationMessages.documentId, docId));
  }
  if (!messages.length) return;
  for (let i = 0; i < messages.length; i += MSG_INSERT_BATCH_SIZE) {
    const slice = messages.slice(i, i + MSG_INSERT_BATCH_SIZE);
    const rows: (typeof conversationMessages.$inferInsert)[] = slice.map((m, idx) =>
      withoutNul({
        documentId: docId,
        lineNumber: i + idx + 1,
        messageType: m.role,
        role: m.role,
        content: m.content,
        metadata: { source: toolId },
        timestamp: m.timestamp ?? fallbackTs,
      }),
    );
    await db.insert(conversationMessages).values(rows);
  }
}

interface PersistChatDocParams {
  existingDocId: string | null;
  toolId: string;
  machineId: string;
  relativePath: string;
  title: string;
  markdownContent: string;
  contentHash: string;
  fileSizeBytes: number;
  happenedAtIso: string;
  nowIso: string;
  metadata: Record<string, unknown>;
  messages: ArchivedChatMessage[];
  summaryPatch?: { aiSummary: string | null; aiSummaryGeneratedAt: string | null };
}

async function persistChatDocument(db: Db, p: PersistChatDocParams): Promise<string> {
  if (p.existingDocId) {
    await db
      .update(documents)
      .set(
        withoutNul({
          title: p.title,
          content: p.markdownContent,
          contentHash: p.contentHash,
          fileSizeBytes: p.fileSizeBytes,
          ...(p.summaryPatch ?? {}),
          sourceModifiedAt: p.happenedAtIso,
          syncedAt: p.nowIso,
          updatedAt: p.nowIso,
          metadata: p.metadata,
          embeddingStatus: "pending",
          knowledgeStatus: "pending",
        }),
      )
      .where(eq(documents.id, p.existingDocId));
    await replaceConversationMessages(db, p.existingDocId, p.messages, p.happenedAtIso, p.toolId, true);
    await upsertDocumentSearchIndex(db, p.existingDocId, p.title, p.markdownContent);
    return p.existingDocId;
  }

  const docId = randomUUID();
  await db.insert(documents).values(
    withoutNul({
      id: docId,
      toolId: p.toolId,
      projectId: null,
      machineId: p.machineId,
      relativePath: p.relativePath,
      category: "conversation",
      contentType: "markdown",
      title: p.title,
      content: p.markdownContent,
      contentHash: p.contentHash,
      fileSizeBytes: p.fileSizeBytes,
      metadata: p.metadata,
      renderedHtml: null,
      aiSummary: p.summaryPatch?.aiSummary ?? null,
      aiSummaryGeneratedAt: p.summaryPatch?.aiSummaryGeneratedAt ?? null,
      visibility: "private",
      needsReview: false,
      embeddingStatus: "pending",
      embeddingAttempts: 0,
      knowledgeStatus: "pending",
      knowledgeAttempts: 0,
      sourceModifiedAt: p.happenedAtIso,
      syncedAt: p.nowIso,
    }),
  );
  await replaceConversationMessages(db, docId, p.messages, p.happenedAtIso, p.toolId, false);
  await upsertDocumentSearchIndex(db, docId, p.title, p.markdownContent);
  return docId;
}

async function touchToolCounters(
  db: Db,
  toolId: string,
  addedFiles: number,
  addedBytes: number,
  nowIso: string,
): Promise<void> {
  const patch: Record<string, unknown> = { lastSyncAt: nowIso };
  if (addedFiles > 0) patch.totalFiles = sql`coalesce(${tools.totalFiles}, 0) + ${addedFiles}`;
  if (addedBytes > 0) patch.totalSizeBytes = sql`coalesce(${tools.totalSizeBytes}, 0) + ${addedBytes}`;
  await db.update(tools).set(patch).where(eq(tools.id, toolId));
}

async function upsertSummaryMemory(
  db: Db,
  userId: string,
  toolId: string,
  externalKey: string,
  title: string,
  summary: string,
  project: string | null,
  nowIso: string,
): Promise<boolean> {
  const category = "context";
  const rawKey = `chat_${toolId}_${externalKey}`.toLowerCase();
  const key =
    rawKey.length <= 120
      ? rawKey
      : `chat_${toolId.slice(0, 24)}_${createHash("sha256").update(rawKey, "utf8").digest("hex").slice(0, 32)}`;
  const treePath = `/${category}/${key}`;
  const content = project ? `[${title} · ${project}] ${summary}` : `[${title}] ${summary}`;
  const source = "chat_archive";

  const [existing] = await db
    .select({ id: userMemories.id })
    .from(userMemories)
    .where(and(eq(userMemories.userId, userId), eq(userMemories.category, category), eq(userMemories.key, key)))
    .limit(1);

  if (existing) {
    await db
      .update(userMemories)
      .set(withoutNul({ content, embedding: null, confidence: 0.9, source, treePath, isFolder: false, status: "active", updatedAt: nowIso }))
      .where(eq(userMemories.id, existing.id));
  } else {
    await db.insert(userMemories).values(
      withoutNul({
        id: randomUUID(),
        userId,
        category,
        key,
        content,
        confidence: 0.9,
        source,
        parentId: null,
        treePath,
        isFolder: false,
        status: "active",
        recallCount: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
      }),
    );
  }
  invalidateActiveUserMemoriesCache(userId, db);
  return true;
}

async function bustChatImportCaches(redis: Redis | null, userId: string, includeMemoryCore: boolean): Promise<void> {
  const prefixes = [
    searchPrefix(userId),
    semanticPrefix(userId),
    hybridRankPrefix(userId),
    dailyDetailPrefix(userId),
    dailyDatesPrefix(userId),
    toolsListPrefix(userId),
    dashboardPrefix(userId),
    devicesStatsPrefix(userId),
    projectsListPrefix(userId),
    projectConvPrefix(userId),
    `ask_conv_list:${userId}:`,
    `memory:tiers:${userId}:`,
    `memory:resonance:${userId}:`,
    userBlueprintKey(userId),
  ];
  if (includeMemoryCore) {
    prefixes.push(`memory:tree:${userId}:`, `memory:core:${userId}:`, `memory:markdown:${userId}:`, `learning:check:${userId}:`);
  }
  await cacheDeletePrefixes(redis, prefixes).catch(() => 0);
}

export function previewExternalChats(
  bytes: Uint8Array,
  opts?: { filename?: string; source?: string },
): ChatImportPreviewResponse {
  const parsed = parseExternalChatPackage(bytes, opts);
  const warnings = [...parsed.warnings];
  let totalMessages = 0;
  const sampleTitles: string[] = [];

  for (const chat of parsed.conversations) {
    totalMessages += chat.messages.length;
    if (sampleTitles.length < PREVIEW_SAMPLE_TITLES_LIMIT) {
      const title = chat.title.trim();
      if (title) sampleTitles.push(title);
    }
  }

  if (parsed.conversations.length > CHAT_IMPORT_MAX_CONVERSATIONS) {
    const omitted = parsed.conversations.length - CHAT_IMPORT_MAX_CONVERSATIONS;
    warnings.push(
      `单次最多导入 ${CHAT_IMPORT_MAX_CONVERSATIONS} 条对话，导入时将截断剩余 ${omitted} 条 / Capped at ${CHAT_IMPORT_MAX_CONVERSATIONS} conversations per upload (${omitted} omitted)`,
    );
  }

  return {
    ok: true,
    detected_source: parsed.detectedSource,
    tool_id: parsed.toolId,
    total_conversations: parsed.conversations.length,
    total_messages: totalMessages,
    skipped_attachments: parsed.skippedAttachments,
    sample_titles: sampleTitles,
    warnings,
  };
}

export async function archiveExternalChat(
  db: Db,
  redis: Redis | null,
  user: UserRow,
  req: ChatArchiveRequest,
): Promise<ChatArchiveResponse> {
  const rawTitle = typeof req.title === "string" ? cleanText(req.title).replace(/\s+/g, " ") : "";
  if (!rawTitle) {
    throw new HttpError(422, [{ type: "string_too_short", loc: ["body", "title"], msg: "title must not be empty", input: req.title }]);
  }
  if (rawTitle.length > MAX_TITLE_CHARS) {
    throw new HttpError(422, [{ type: "string_too_long", loc: ["body", "title"], msg: `title must be at most ${MAX_TITLE_CHARS} characters`, input: req.title }]);
  }

  const summary = typeof req.summary === "string" ? cleanText(req.summary) : "";
  const project = typeof req.project === "string" && cleanText(req.project) ? cleanText(req.project).slice(0, 120) : null;

  const cleanMessages: ArchivedChatMessage[] = [];
  if (Array.isArray(req.messages)) {
    for (const m of req.messages) {
      if (!m || typeof m !== "object") continue;
      const role = normalizeRole(m.role);
      const content = typeof m.content === "string" ? cleanText(m.content) : "";
      if (!role || !content) continue;
      const ts = parseIsoOrNull(m.timestamp) ?? undefined;
      cleanMessages.push({ role, content, ...(ts ? { timestamp: ts } : {}) });
    }
  }

  if (!summary && !cleanMessages.length) {
    throw new HttpError(422, [
      {
        type: "value_error",
        loc: ["body", "messages"],
        msg: "summary or at least one non-empty message is required",
        input: req.messages ?? null,
      },
    ]);
  }

  const nowIso = new Date().toISOString();
  const toolId = normalizeExternalSourceToToolId(req.source);
  const lastMsgTs = cleanMessages.reduce<string | null>((acc, m) => (m.timestamp ? m.timestamp : acc), null);
  const happenedAtIso = parseIsoOrNull(req.happened_at) ?? lastMsgTs ?? nowIso;
  const externalKey = buildExternalKey(toolId, rawTitle, happenedAtIso.slice(0, 10), cleanMessages[0]?.content ?? summary, req.external_id);
  const relativePath = `${toolId}/${externalKey}.md`;

  const markdownContent = buildArchivedChatMarkdown({
    title: rawTitle,
    toolId,
    happenedAtIso,
    project,
    summary,
    messages: cleanMessages,
  });
  const contentHash = createHash("sha256").update(markdownContent, "utf8").digest("hex");
  const fileSizeBytes = Buffer.byteLength(markdownContent, "utf8");

  const machineId = await ensureCloudArchiveMachine(db, user);
  await ensureToolRow(db, toolId);

  const metadata: Record<string, unknown> = {
    origin: "chat_archive",
    import_source: (req.source ?? toolId).toString().trim() || toolId,
    ...(req.external_id?.trim() ? { external_id: req.external_id.trim() } : {}),
    ...(project ? { project_name: project } : {}),
  };

  const [existing] = await db
    .select({ id: documents.id, aiSummaryGeneratedAt: documents.aiSummaryGeneratedAt })
    .from(documents)
    .where(and(eq(documents.machineId, machineId), eq(documents.toolId, toolId), eq(documents.relativePath, relativePath)))
    .limit(1);

  const updated = Boolean(existing);
  const docId = await persistChatDocument(db, {
    existingDocId: existing?.id ?? null,
    toolId,
    machineId,
    relativePath,
    title: rawTitle,
    markdownContent,
    contentHash,
    fileSizeBytes,
    happenedAtIso,
    nowIso,
    metadata,
    messages: cleanMessages,
    summaryPatch: {
      aiSummary: summary || null,
      aiSummaryGeneratedAt: summary ? nowIso : (existing?.aiSummaryGeneratedAt ?? null),
    },
  });
  await touchToolCounters(db, toolId, updated ? 0 : 1, updated ? 0 : fileSizeBytes, nowIso);

  const memorySaved = summary
    ? await upsertSummaryMemory(db, user.id, toolId, externalKey, rawTitle, summary, project, nowIso)
    : false;
  await bustChatImportCaches(redis, user.id, memorySaved);

  return {
    ok: true,
    document_id: docId,
    tool_id: toolId,
    relative_path: relativePath,
    message_count: cleanMessages.length,
    updated,
    memory_saved: memorySaved,
  };
}

export async function importExternalChats(
  db: Db,
  redis: Redis | null,
  user: UserRow,
  bytes: Uint8Array,
  opts?: { filename?: string; source?: string },
): Promise<ChatImportResponse> {
  const parsed = parseExternalChatPackage(bytes, opts);
  const warnings = [...parsed.warnings];
  let chats = parsed.conversations;
  if (chats.length > CHAT_IMPORT_MAX_CONVERSATIONS) {
    const omitted = chats.length - CHAT_IMPORT_MAX_CONVERSATIONS;
    chats = chats.slice(0, CHAT_IMPORT_MAX_CONVERSATIONS);
    warnings.push(
      `单次最多导入 ${CHAT_IMPORT_MAX_CONVERSATIONS} 条对话，已截断剩余 ${omitted} 条 / Capped at ${CHAT_IMPORT_MAX_CONVERSATIONS} conversations per upload (${omitted} omitted)`,
    );
  }

  const nowIso = new Date().toISOString();
  const toolId = parsed.toolId;
  const machineId = await ensureCloudArchiveMachine(db, user);
  await ensureToolRow(db, toolId);

  const prepared = [];
  for (const chat of chats) {
    if (!chat.messages.length) continue;
    const happenedAtIso =
      chat.happenedAt ?? chat.messages[chat.messages.length - 1]?.timestamp ?? chat.createdAt ?? nowIso;
    const title = sanitizeTitle(
      chat.title,
      deriveFallbackTitle(chat.messages, `${TOOL_DISPLAY_NAMES[toolId] ?? toolId} 对话`),
    );
    const externalKey = buildExternalKey(toolId, title, happenedAtIso.slice(0, 10), chat.messages[0]?.content ?? title, chat.externalId);
    const relativePath = `${toolId}/${externalKey}.md`;
    const markdownContent = buildArchivedChatMarkdown({ title, toolId, happenedAtIso, messages: chat.messages });
    const contentHash = createHash("sha256").update(markdownContent, "utf8").digest("hex");
    const fileSizeBytes = Buffer.byteLength(markdownContent, "utf8");
    prepared.push({ title, relativePath, externalId: chat.externalId, markdownContent, contentHash, fileSizeBytes, happenedAtIso, messages: chat.messages });
  }

  const existingByPath = new Map<string, { id: string; contentHash: string }>();
  const uniquePaths = [...new Set(prepared.map((p) => p.relativePath))];
  for (let i = 0; i < uniquePaths.length; i += EXISTING_DOC_LOOKUP_BATCH_SIZE) {
    const chunk = uniquePaths.slice(i, i + EXISTING_DOC_LOOKUP_BATCH_SIZE);
    const rows = await db
      .select({ id: documents.id, relativePath: documents.relativePath, contentHash: documents.contentHash })
      .from(documents)
      .where(and(eq(documents.machineId, machineId), eq(documents.toolId, toolId), inArray(documents.relativePath, chunk)));
    for (const r of rows) existingByPath.set(r.relativePath, { id: r.id, contentHash: r.contentHash });
  }

  let imported = 0;
  let updated = 0;
  let skipped = 0;
  let totalMessages = 0;
  let addedBytes = 0;

  for (const item of prepared) {
    const existing = existingByPath.get(item.relativePath);
    if (existing && existing.contentHash === item.contentHash) {
      skipped++;
      continue;
    }

    const metadata: Record<string, unknown> = {
      origin: "chat_export_import",
      import_source: parsed.detectedSource,
      vendor_format: parsed.vendor,
      ...(item.externalId ? { external_id: item.externalId } : {}),
    };

    const docId = await persistChatDocument(db, {
      existingDocId: existing?.id ?? null,
      toolId,
      machineId,
      relativePath: item.relativePath,
      title: item.title,
      markdownContent: item.markdownContent,
      contentHash: item.contentHash,
      fileSizeBytes: item.fileSizeBytes,
      happenedAtIso: item.happenedAtIso,
      nowIso,
      metadata,
      messages: item.messages,
    });
    existingByPath.set(item.relativePath, { id: docId, contentHash: item.contentHash });
    totalMessages += item.messages.length;
    if (existing) {
      updated++;
    } else {
      imported++;
      addedBytes += item.fileSizeBytes;
    }
  }

  if (imported > 0 || updated > 0) {
    await touchToolCounters(db, toolId, imported, addedBytes, nowIso);
    await bustChatImportCaches(redis, user.id, false);
  }

  return {
    ok: true,
    detected_source: parsed.detectedSource,
    tool_id: toolId,
    imported,
    updated,
    skipped,
    messages: totalMessages,
    warnings,
  };
}
