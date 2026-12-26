// Conversation message extraction, Codex user_history supplement, Antigravity annotation propagation
// & full-text index upsert extracted from ingest-service.ts.
import { and, eq, like, or, sql } from "drizzle-orm";

import type { Db } from "../../db/client";
import { conversationMessages, documents } from "../../db/pulled/schema";
import { jsonSessionMessagesToStore, messagesToStore } from "../conversation-parser";
import * as messageStore from "../message-store";
import { MAX_INPUT_CHARS, tokenizeForIndex } from "../tokenize";
import { latestTime } from "./side-effects";
import {
  extractCustomTitle,
  extractLatestAiTitle,
  isJunkOrUuidTitle,
  parsePbtxtAnnotationTitle,
  titleFromUserMessages,
} from "./title-category";

export async function propagateAntigravityAnnotationTitle(opts: {
  db: Db;
  relativePath: string;
  metadata: Record<string, unknown>;
  content: string;
  finalTitle: string;
}): Promise<string | null> {
  const { db, relativePath, metadata, content, finalTitle } = opts;
  const annSid = String(metadata.session_id || relativePath.split("/").pop()!.replace(".pbtxt", "")).trim();
  let annTitle =
    finalTitle &&
    !["transcript", "transcript.jsonl"].includes(finalTitle) &&
    !finalTitle.endsWith(".pbtxt") &&
    !finalTitle.includes("\\") &&
    !finalTitle.includes("(.*?)")
      ? finalTitle
      : null;
  if (!annTitle && content) {
    annTitle = parsePbtxtAnnotationTitle(null, content, annSid);
  }
  if (!annSid || !annTitle) return null;
  await db
    .update(documents)
    .set({ title: annTitle })
    .where(
      and(
        eq(documents.toolId, "antigravity"),
        eq(documents.category, "conversation"),
        or(sql`${documents.metadata}->>'session_id' = ${annSid}`, like(documents.relativePath, `%${annSid}%`)),
      ),
    );
  return annTitle;
}

export async function syncConversationMessagesAndTitle(opts: {
  db: Db;
  docId: string;
  toolId: string;
  contentType: string;
  content: string;
  mode: string;
  fileSize: number;
  endOffset: number | null;
  sid: string;
  finalTitle: string;
  finalMeta: Record<string, unknown>;
  prevSourceMod: string | null;
  nowIso: string;
}): Promise<{ latestMsg: Date | null; updatedTitle: string | null }> {
  const { db, docId, toolId, contentType, content, mode, fileSize, endOffset, sid, finalTitle, finalMeta, prevSourceMod, nowIso } = opts;
  const complete = endOffset !== null && endOffset >= fileSize;

  if (contentType === "json" && (toolId === "hermes" || toolId === "gemini")) {
    const msgs = jsonSessionMessagesToStore(content, toolId);
    const plan = messageStore.planAlignment(await messageStore.storedRows(db, docId), msgs);
    await messageStore.applyAlignment(db, docId, plan);
    return { latestMsg: latestTime(msgs), updatedTitle: null };
  }

  const msgs = await messageStore.storeSlice(db, docId, (seen) => messagesToStore(content, toolId, seen), mode !== "delta", complete);
  const latestMsg = latestTime(msgs);
  let updatedTitle: string | null = null;
  const userMsgs = msgs.filter((m) => m.role === "user").slice(0, 25).map((m) => m.content);
  const aiCand = extractLatestAiTitle(content);
  if (aiCand && !isJunkOrUuidTitle(aiCand, sid)) {
    if (aiCand !== finalTitle) updatedTitle = aiCand;
  } else if (isJunkOrUuidTitle(finalTitle, sid)) {
    const cand = extractCustomTitle(content, sid) || (userMsgs.length ? titleFromUserMessages(userMsgs, sid) : null);
    if (cand && cand !== finalTitle) updatedTitle = cand;
  }

  // Codex history / first_user_message supplement (batched insert with onConflictDoNothing)
  const userHistory = Array.isArray(finalMeta.user_history) ? finalMeta.user_history : [];
  if (userHistory.length) {
    const existingRows = await db
      .select({ content: conversationMessages.content })
      .from(conversationMessages)
      .where(and(eq(conversationMessages.documentId, docId), eq(conversationMessages.role, "user")));
    const existingTexts = new Set(existingRows.map((r) => r.content));
    const toInsert: (typeof conversationMessages.$inferInsert)[] = [];
    for (const entry of userHistory) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const text = String(rec.text ?? "").trim();
      const tsEpoch = Number(rec.ts ?? 0);
      if (!text || existingTexts.has(text)) continue;
      existingTexts.add(text);
      toInsert.push({
        documentId: docId,
        lineNumber: -1000 + toInsert.length,
        messageType: "history_user_message",
        role: "user",
        content: text.replaceAll("\u0000", ""),
        metadata: {},
        timestamp: tsEpoch ? new Date(tsEpoch * 1000).toISOString() : null,
      });
    }
    if (toInsert.length) {
      await db.insert(conversationMessages).values(toInsert).onConflictDoNothing();
    }
  } else if (typeof finalMeta.first_user_message === "string" && finalMeta.first_user_message.trim()) {
    const [exUser] = await db
      .select({ id: conversationMessages.id })
      .from(conversationMessages)
      .where(and(eq(conversationMessages.documentId, docId), eq(conversationMessages.role, "user")))
      .limit(1);
    if (!exUser) {
      await db
        .insert(conversationMessages)
        .values({
          documentId: docId,
          lineNumber: 0,
          messageType: "first_user_message",
          role: "user",
          content: finalMeta.first_user_message.trim().replaceAll("\u0000", ""),
          metadata: {},
          timestamp: prevSourceMod || nowIso,
        })
        .onConflictDoNothing();
    }
  }

  return { latestMsg, updatedTitle };
}

export async function upsertDocumentSearchIndex(
  db: Db,
  docId: string,
  finalTitle: string,
  indexBody: string | null,
): Promise<void> {
  let body = indexBody;
  if (body === null) {
    const [sub] = await db
      .select({ body: sql<string>`substr(${documents.content}, 1, ${MAX_INPUT_CHARS})` })
      .from(documents)
      .where(eq(documents.id, docId))
      .limit(1);
    body = sub?.body ?? "";
  }
  const tsvInput = tokenizeForIndex(`${finalTitle || ""} ${body || ""}`);
  await db.execute(sql`
    INSERT INTO document_search (document_id, content_tsv)
    VALUES (${docId}::uuid, to_tsvector('simple', ${tsvInput}))
    ON CONFLICT (document_id) DO UPDATE SET content_tsv = EXCLUDED.content_tsv
    WHERE document_search.content_tsv IS DISTINCT FROM EXCLUDED.content_tsv
  `);
}
