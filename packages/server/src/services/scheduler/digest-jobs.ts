// Content & indexing scheduled jobs: daily digest, knowledge retry, title backfill, tsvector backfill.
import { randomUUID } from "node:crypto";

import { and, asc, desc, eq, gte, inArray, isNull, notLike, sql, type SQL } from "drizzle-orm";

import { conversationMessages, dailySummaries, documents } from "../../db/pulled/schema";
import { generateDailySummaryFromDigests } from "../ai-summary";
import { extractKnowledgeFromDocument, GRAPH_HEAD_CHARS, GRAPH_TAIL_CHARS, MAX_GRAPH_CHARS } from "../graph-service";
import {
  extractLatestAiTitle,
  isJunkOrUuidTitle,
  parentSessionIdFromContent,
  safeDecodePbtxtString,
  titleFromUserMessages,
} from "../ingest-service";
import { CHAT_MESSAGE_SQL } from "../pulse";
import { tokenizeForIndex } from "../tokenize";
import { userMachineIds } from "../visibility";
import { activeUsers, type SchedulerDeps } from "./types";
import { logServerDiagIfUnexpected } from "../../diag-log";

// 1 & 2) daily-digest (23:30) and daily-digest-late (03:30, offsetDays=-1)
export async function runDailyDigest(deps: SchedulerDeps, offsetDays = 0): Promise<Record<string, unknown>> {
  const cstNow = new Date(Date.now() + 8 * 3600_000 + offsetDays * 86400_000);
  const dateStr = cstNow.toISOString().slice(0, 10);
  const dayStart = `${dateStr}T00:00:00+08:00`;
  const nextDate = new Date(Date.parse(`${dateStr}T00:00:00Z`) + 86400_000).toISOString().slice(0, 10);
  const dayEnd = `${nextDate}T00:00:00+08:00`;

  const allUsers = await activeUsers(deps.db);
  let generated = 0;
  for (const user of allUsers) {
    const mids = await userMachineIds(deps.db, user, deps.settings);
    const msgs = await deps.db
      .select({
        documentId: conversationMessages.documentId,
        role: conversationMessages.role,
        content: conversationMessages.content,
      })
      .from(conversationMessages)
      .innerJoin(documents, eq(conversationMessages.documentId, documents.id))
      .where(
        and(
          sql`${conversationMessages.timestamp} >= ${dayStart}::timestamptz`,
          sql`${conversationMessages.timestamp} < ${dayEnd}::timestamptz`,
          CHAT_MESSAGE_SQL,
          notLike(documents.relativePath, "%/subagents/%"),
          mids !== null ? (mids.length ? inArray(documents.machineId, mids) : sql`false`) : sql`true`,
        ),
      )
      .orderBy(asc(conversationMessages.timestamp));
    if (!msgs.length) continue;

    const byDoc = new Map<string, typeof msgs>();
    for (const m of msgs) {
      const list = byDoc.get(m.documentId) ?? [];
      list.push(m);
      byDoc.set(m.documentId, list);
    }
    const docIds = [...byDoc.keys()];
    const docRows = await deps.db
      .select({ id: documents.id, toolId: documents.toolId, title: documents.title })
      .from(documents)
      .where(inArray(documents.id, docIds));
    const docMap = new Map(docRows.map((d) => [d.id, d]));

    const convData = [];
    const toolCounts: Record<string, number> = {};
    for (const [docId, list] of byDoc.entries()) {
      const d = docMap.get(docId);
      const toolId = d?.toolId ?? "unknown";
      toolCounts[toolId] = (toolCounts[toolId] ?? 0) + 1;
      const parts = list
        .map((m) => {
          const text = (m.content || "").slice(0, 800);
          return text ? `${m.role === "user" ? "👤 用户" : "🤖 AI"}: ${text}` : "";
        })
        .filter(Boolean);
      convData.push({ tool_id: toolId, title: d?.title || docId, digest: parts.join("\n") });
    }

    const [existing] = await deps.db
      .select()
      .from(dailySummaries)
      .where(and(eq(dailySummaries.summaryDate, dateStr), isNull(dailySummaries.toolId), eq(dailySummaries.userId, user.id)))
      .limit(1);

    const summaryText = await generateDailySummaryFromDigests(deps.settings, deps.redis(), dateStr, convData, {
      user,
      requireComplete: Boolean(existing),
    });
    if (!summaryText) continue;

    const srcIds = docRows.slice(0, 100).map((d) => d.id);
    if (existing) {
      await deps.db
        .update(dailySummaries)
        .set({ title: `AI 日报 - ${dateStr}`, summary: summaryText, highlights: { tool_counts: toolCounts }, sourceDocumentIds: srcIds })
        .where(eq(dailySummaries.id, existing.id));
    } else {
      await deps.db.insert(dailySummaries).values({
        id: randomUUID(),
        userId: user.id,
        summaryDate: dateStr,
        toolId: null,
        title: `AI 日报 - ${dateStr}`,
        summary: summaryText,
        highlights: { tool_counts: toolCounts },
        sourceDocumentIds: srcIds,
      });
    }
    generated++;
  }
  return { date: dateStr, generated };
}

// 7) knowledge-retry (2,17,32,47 * * * *) — explicit TOAST-free projection avoids loading 8x10MB
//    full `documents.content` / `rendered_html` into api-worker heap; conversations only fetch
//    char_length + left/right 2000 for change hashing (dialogue comes from conversation_messages),
//    and non-conversation graph categories fetch bounded head/tail slices.
//    Literal predicate aligns with partial index `idx_documents_knowledge_status`.
export async function runKnowledgeRetry(deps: SchedulerDeps): Promise<Record<string, number>> {
  const docs = await deps.db
    .select({
      id: documents.id,
      category: documents.category,
      metadata: documents.metadata,
      machineId: documents.machineId,
      knowledgeAttempts: documents.knowledgeAttempts,
      sourceModifiedAt: documents.sourceModifiedAt,
      syncedAt: documents.syncedAt,
      contentLen: sql<number>`CASE
        WHEN ${documents.category} IN ('conversation', 'memory', 'learning', 'plan', 'identity', 'note', 'notes')
          THEN coalesce(char_length(${documents.content}), 0)
        ELSE 0
      END`,
      contentHead: sql<string | null>`CASE
        WHEN ${documents.category} = 'conversation' THEN left(${documents.content}, 2000)
        WHEN ${documents.category} IN ('memory', 'learning', 'plan', 'identity', 'note', 'notes') THEN
          CASE
            WHEN coalesce(char_length(${documents.content}), 0) <= ${MAX_GRAPH_CHARS} THEN left(${documents.content}, ${MAX_GRAPH_CHARS})
            ELSE left(${documents.content}, ${GRAPH_HEAD_CHARS})
          END
        ELSE NULL
      END`,
      contentTail: sql<string | null>`CASE
        WHEN ${documents.category} = 'conversation' THEN right(${documents.content}, 2000)
        WHEN ${documents.category} IN ('memory', 'learning', 'plan', 'identity', 'note', 'notes') THEN
          CASE
            WHEN coalesce(char_length(${documents.content}), 0) <= ${MAX_GRAPH_CHARS} THEN NULL
            ELSE right(${documents.content}, ${GRAPH_TAIL_CHARS})
          END
        ELSE NULL
      END`,
    })
    .from(documents)
    .where(sql`${documents.knowledgeStatus} IN ('failed', 'pending') AND ${documents.knowledgeAttempts} < 5`)
    .limit(8);
  let retried = 0;
  let recovered = 0;
  for (const doc of docs) {
    try {
      const n = await extractKnowledgeFromDocument(deps.db, deps.settings, deps.redis(), doc);
      retried++;
      if (n > 0) recovered++;
    } catch (diagErr) {
      logServerDiagIfUnexpected("scheduler.digest-jobs.runKnowledgeRetry.L130", diagErr);
    }
  }
  return { scanned: docs.length, retried, recovered };
}

// 9) title-backfill (7 * * * *) — bounded recency window + batch cap to avoid hourly full-table N+1 scans
const MAX_TITLE_BACKFILL_DOCS = 500;
const TITLE_BACKFILL_WINDOW_MS = 7 * 86400_000;

export async function runTitleBackfill(deps: SchedulerDeps): Promise<{ scanned: number; healed: number }> {
  let scanned = 0;
  let healed = 0;
  const nowMs = Date.now();
  const recentSince = new Date(nowMs - 3 * 3600_000).toISOString();
  const windowSince = new Date(nowMs - TITLE_BACKFILL_WINDOW_MS).toISOString();
  const parentTitleCache = new Map<string, string | null>();

  const rows = await deps.db
    .select({
      id: documents.id,
      title: documents.title,
      metadata: documents.metadata,
      relativePath: documents.relativePath,
      updatedAt: documents.updatedAt,
    })
    .from(documents)
    .where(gte(documents.syncedAt, windowSince))
    .orderBy(desc(documents.syncedAt))
    .limit(MAX_TITLE_BACKFILL_DOCS);

  for (const r of rows) {
    const recent = Boolean(r.updatedAt && r.updatedAt >= recentSince);
    const meta = r.metadata && typeof r.metadata === "object" ? { ...(r.metadata as Record<string, unknown>) } : {};
    let sid = typeof meta.session_id === "string" ? meta.session_id : null;
    let cand: string | null = null;

    let parentSid = typeof meta.parent_session_id === "string" ? meta.parent_session_id : null;
    if (!parentSid && recent && (r.relativePath.includes("agent-") || r.relativePath.includes("rollout-"))) {
      const [cRow] = await deps.db
        .select({ content: sql<string | null>`left(${documents.content}, 4096)` })
        .from(documents)
        .where(eq(documents.id, r.id))
        .limit(1);
      if (cRow?.content) parentSid = parentSessionIdFromContent(cRow.content);
    }
    if (parentSid && (recent || isJunkOrUuidTitle(r.title, sid))) {
      let pTitle: string | null;
      if (parentTitleCache.has(parentSid)) {
        pTitle = parentTitleCache.get(parentSid) ?? null;
      } else {
        // Query exact indexed metadata->>'session_id' first (hits idx_documents_metadata_session_id);
        // only fall back to relative_path LIKE when not found, avoiding OR-induced sequential scans.
        const [exactRow] = await deps.db
          .select({ title: documents.title })
          .from(documents)
          .where(sql`${documents.metadata}->>'session_id' = ${parentSid}`)
          .limit(1);
        if (exactRow?.title) {
          pTitle = exactRow.title;
        } else {
          const [pathRow] = await deps.db
            .select({ title: documents.title })
            .from(documents)
            .where(sql`${documents.relativePath} LIKE ${`%${parentSid}%`}`)
            .limit(1);
          pTitle = pathRow?.title ?? null;
        }
        parentTitleCache.set(parentSid, pTitle);
      }
      if (pTitle && !isJunkOrUuidTitle(pTitle, parentSid)) {
        cand = r.relativePath.includes("rollout-") ? `审核: ${pTitle}` : pTitle;
      }
    }
    if ((!sid || sid === "transcript") && r.relativePath.includes("brain/")) {
      const bm = /brain\/([0-9a-fA-F-]+)\//.exec(r.relativePath);
      if (bm) {
        sid = bm[1]!;
        meta.session_id = sid;
        await deps.db.update(documents).set({ metadata: meta }).where(eq(documents.id, r.id));
      }
    }
    if (!cand && recent && r.relativePath.includes("projects/") && r.relativePath.endsWith(".jsonl") && !parentSid) {
      const [cRow] = await deps.db
        .select({
          content: sql<string | null>`substring(${documents.content} FROM position('"aiTitle"' in ${documents.content}))`,
        })
        .from(documents)
        .where(and(eq(documents.id, r.id), sql`position('"aiTitle"' in ${documents.content}) > 0`))
        .limit(1);
      const aiCand = extractLatestAiTitle(cRow?.content);
      if (aiCand && !isJunkOrUuidTitle(aiCand, sid)) cand = aiCand;
    }
    if (!cand && r.relativePath.includes("antigravity") && (r.relativePath.includes("brain/") || r.relativePath.includes("conversations/"))) {
      const mTitle = typeof meta.title === "string" ? meta.title.trim() : "";
      if (mTitle && !isJunkOrUuidTitle(mTitle, sid)) cand = mTitle;
      if (!cand && sid) {
        const [ann] = await deps.db
          .select({ title: documents.title, content: documents.content })
          .from(documents)
          .where(and(eq(documents.toolId, "antigravity"), eq(documents.category, "state"), sql`${documents.relativePath} LIKE ${`%annotations/${sid}.pbtxt`}`))
          .limit(1);
        if (ann) {
          let ca = ann.title || "";
          if (!ca && ann.content) {
            const mm = /title:\s*"([^"]+)"/.exec(ann.content);
            if (mm) ca = mm[1]!.trim();
          }
          if (ca && !ca.includes("(.*?)") && !ca.endsWith(".pbtxt")) {
            if (ca.includes("\\")) ca = safeDecodePbtxtString(ca);
            if (!isJunkOrUuidTitle(ca, sid)) cand = ca;
          }
        }
      }
    }
    if (!cand && !isJunkOrUuidTitle(r.title, sid)) continue;
    scanned++;
    if (!cand) {
      const nameCand = String(meta.name || meta.title || meta.first_user_message || "").trim();
      if (nameCand) cand = titleFromUserMessages([nameCand], sid);
    }
    if (!cand) {
      const msgs = await deps.db
        .select({ content: conversationMessages.content })
        .from(conversationMessages)
        .where(and(eq(conversationMessages.documentId, r.id), eq(conversationMessages.role, "user")))
        .orderBy(asc(conversationMessages.lineNumber))
        .limit(8);
      cand = titleFromUserMessages(msgs.map((m) => m.content), sid);
    }
    if (cand && cand !== r.title) {
      await deps.db.update(documents).set({ title: cand }).where(eq(documents.id, r.id));
      healed++;
    }
  }
  return { scanned, healed };
}

// 19) tsvector-backfill (25 4 * * *) — batched multi-row INSERT per 100-doc chunk
export async function runTsvectorBackfill(deps: SchedulerDeps) {
  let total = 0;
  let updated = 0;
  while (true) {
    const rows = (await deps.db.execute(sql`
      SELECT d.id, d.title, substr(d.content, 1, 200000) AS content
      FROM documents d
      LEFT JOIN document_search ds ON ds.document_id = d.id
      WHERE ds.document_id IS NULL
      LIMIT 100
    `)) as unknown as { id: string; title: string | null; content: string | null }[];
    if (!rows.length) break;
    const tuples: SQL[] = [];
    for (const r of rows) {
      total++;
      const tsvInput = tokenizeForIndex(`${r.title || ""} ${r.content || ""}`);
      tuples.push(sql`(${String(r.id)}::uuid, to_tsvector('simple', ${tsvInput}))`);
    }
    if (tuples.length) {
      await deps.db.execute(sql`
        INSERT INTO document_search (document_id, content_tsv)
        VALUES ${sql.join(tuples, sql`, `)}
        ON CONFLICT (document_id) DO NOTHING
      `);
      updated += tuples.length;
    }
  }
  return { scanned: total, updated };
}
