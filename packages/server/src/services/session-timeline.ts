// Merge CLI/IDE transcripts (ConversationMessage) into AskConversation.turns
// (server/server/services/session_timeline.py).
// Pure tool-call parsing and timeline merge/normalization helpers live under `./session-timeline/`
// while preserving 100% of public exports and `BUSINESS_BLUEPRINT.md` anchors.
import { createHash } from "node:crypto";

import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import type { Redis } from "ioredis";

import { cacheDeletePrefix } from "../cache";
import { withoutNul, type Db } from "../db/client";
import { askConversations, conversationMessages, documents, machines } from "../db/pulled/schema";
import { logServerDiagIfUnexpected } from "../diag-log";
import { pgToIso } from "../pytime";
import { loadConversationTurns, replaceConversationTurnsTx, TURNS_STORAGE_TABLE } from "./ask-store";
import { isJunkOrUuidTitle, stripInjectedContext } from "./ingest-service";
import { isAgentInjectedMessage } from "./injected-context";
import { stripHallucinatedSystemMessages } from "./reply-sanitize";
import { isCompactSummaryText } from "./session-compactor";
import {
  computeTimelineMerge,
  dropCopiesOfRun,
  MERGE_MATCH_WINDOW_MS,
  mergeSession,
  normalizeTimeline,
  toMs,
} from "./session-timeline/merge-normalize";
import {
  cleanToolOutput,
  parsePyDict,
  parseToolCall,
  stepsToToolCalls,
  TOOL_DETAIL_MAX,
  TOOL_OUTPUT_MAX,
  type RawMessageRow,
  type TimelineTurn,
} from "./session-timeline/tool-parsing";
import { publishEvent } from "./sse";

export {
  dropCopiesOfRun,
  MERGE_MATCH_WINDOW_MS,
  mergeSession,
  normalizeTimeline,
  parsePyDict,
  stepsToToolCalls,
  type RawMessageRow,
  type TimelineTurn,
};

const THINKING_TYPES = new Set(["pb_thinking", "reasoning", "thinking"]);
const SYNC_DEBOUNCE_MS = 400;

export const TIMELINE_FMT_VERSION = 10;

export function foldExchange(msgs: RawMessageRow[], origin = "agent"): TimelineTurn[] {
  const turns: TimelineTurn[] = [];
  let curAssistant: TimelineTurn | null = null;
  let lastUserPrompt = "";
  let lastUserTs: string | null = null;
  let thinkingBuf: string[] = [];
  let stepsBuf: Record<string, unknown>[] = [];
  let textBuf: string[] = [];
  let assistTs: string | null = null;
  let assistLine: number | undefined;

  const flushAssistant = () => {
    const content = textBuf.join("\n\n").trim();
    const thinking = thinkingBuf.join("\n\n").trim();
    if (!content && !thinking && !stepsBuf.length) {
      curAssistant = null;
      return;
    }
    const assistMs = toMs(assistTs);
    const lastUserMs = toMs(lastUserTs);
    const validStartedAt =
      lastUserTs && !(assistMs !== null && lastUserMs !== null && lastUserMs > assistMs + MERGE_MATCH_WINDOW_MS)
        ? lastUserTs
        : null;
    const turn: TimelineTurn = {
      role: "assistant",
      content: content || (stepsBuf.length ? `已完成 ${stepsBuf.length} 步工具调用。` : ""),
      created_at: assistTs,
      ...(validStartedAt ? { started_at: validStartedAt } : {}),
    };
    if (assistLine !== undefined) turn.line_number = assistLine;
    if (thinking) turn.thinking = thinking;
    if (stepsBuf.length) {
      turn.toolCalls = stepsToToolCalls(stepsBuf, {
        idPrefix: `session_${origin}_${assistLine ?? turns.length}`,
        origin,
        prompt: lastUserPrompt,
        stdout: content,
      });
    }
    turns.push(turn);
    curAssistant = null;
    thinkingBuf = [];
    stepsBuf = [];
    textBuf = [];
    assistTs = null;
    assistLine = undefined;
  };

  for (const m of msgs) {
    const role = (m.role || "").toLowerCase();
    const mtype = (m.messageType || "").toLowerCase();
    const meta = (m.metadata && typeof m.metadata === "object" ? m.metadata : {}) as Record<string, unknown>;
    const raw = m.content || "";
    const ts = pgToIso(m.timestamp);

    if (role === "user") {
      if (raw.startsWith("[Result]")) {
        const cleanedOut = cleanToolOutput(raw.slice("[Result]".length).trim());
        if (stepsBuf.length) {
          const last = stepsBuf[stepsBuf.length - 1]!;
          if (!last.output) {
            last.output = cleanedOut.stdout.slice(-TOOL_OUTPUT_MAX);
            last.exit_code = cleanedOut.exitCode;
            if (cleanedOut.exitCode !== 0) last.status = "failed";
          }
        } else {
          stepsBuf.push({
            type: "tool_result",
            name: "tool",
            output: cleanedOut.stdout.slice(-TOOL_OUTPUT_MAX),
            exit_code: cleanedOut.exitCode,
            status: cleanedOut.exitCode === 0 ? "done" : "failed",
            ...(ts ? { at: ts } : {}),
          });
        }
        continue;
      }
      flushAssistant();
      // Codex's AGENTS.md / environment block, stored as a user message before 1.0.197: not the user's bubble
      if (isAgentInjectedMessage(raw)) continue;
      const cleaned = stripInjectedContext(raw).trim();
      if (!cleaned || isAgentInjectedMessage(cleaned)) continue;
      // Claude Code's compaction summary: thousands of words nobody typed, shown as the user's bubble (2026-12-03)
      if (isCompactSummaryText(cleaned)) continue;
      lastUserPrompt = cleaned;
      lastUserTs = ts;
      turns.push({ role: "user", content: cleaned, created_at: ts, line_number: m.lineNumber });
      continue;
    }

    if (role === "tool") {
      if (mtype === "tool_call" || meta.tool_name) {
        if (!assistTs) assistTs = ts;
        if (assistLine === undefined) assistLine = m.lineNumber;
        stepsBuf.push(parseToolCall(raw, meta, ts));
      } else {
        const cleanedOut = cleanToolOutput(raw);
        if (stepsBuf.length && !stepsBuf[stepsBuf.length - 1]!.output) {
          const last = stepsBuf[stepsBuf.length - 1]!;
          last.output = cleanedOut.stdout.slice(-TOOL_OUTPUT_MAX);
          last.exit_code = cleanedOut.exitCode;
          if (cleanedOut.exitCode !== 0) last.status = "failed";
        } else {
          stepsBuf.push({
            type: "tool_result",
            name: "tool",
            output: cleanedOut.stdout.slice(-TOOL_OUTPUT_MAX),
            exit_code: cleanedOut.exitCode,
            status: cleanedOut.exitCode === 0 ? "done" : "failed",
            ...(ts ? { at: ts } : {}),
          });
        }
      }
      if (ts) assistTs = ts;
      continue;
    }

    if (role === "assistant") {
      if (!assistTs) assistTs = ts;
      else if (ts) assistTs = ts;
      if (assistLine === undefined) assistLine = m.lineNumber;
      const metaThinking = typeof meta.thinking === "string" ? meta.thinking.trim() : "";
      if (metaThinking) thinkingBuf.push(metaThinking);
      if (THINKING_TYPES.has(mtype)) {
        if (raw.trim() && raw.trim() !== metaThinking) thinkingBuf.push(raw.trim());
        continue;
      }
      if (meta.tool_name) {
        stepsBuf.push(parseToolCall(raw, meta, ts));
      }
      const parts = raw.split(/\[Tool: ([^\]]+)\]\n?/);
      const lead = stripHallucinatedSystemMessages(parts[0] || "").trim();
      if (lead) textBuf.push(lead);
      for (let i = 1; i < parts.length - 1; i += 2) {
        stepsBuf.push({
          type: "tool_call",
          tool: parts[i]!.trim(),
          name: parts[i]!.trim(),
          detail: (parts[i + 1] || "").slice(0, TOOL_DETAIL_MAX),
          ...(ts ? { at: ts } : {}),
        });
      }
      curAssistant = { role: "assistant", content: "" };
    }
  }
  if (curAssistant || textBuf.length || thinkingBuf.length || stepsBuf.length) flushAssistant();
  return turns;
}

export function messagesToTurns(msgs: RawMessageRow[], origin = "agent"): TimelineTurn[] {
  return foldExchange(msgs, origin);
}

export async function syncConversation(
  db: Db,
  convId: string,
  opts: { docId?: string | null; sessionId?: string | null; machineId?: string | null; redis?: Redis | null } = {},
): Promise<boolean> {
  // Fast metadata-only precheck: NEVER touch the multi-MB TOASTed `turns` column unless the source doc hash changed.
  const [conv] = await db
    .select({
      id: askConversations.id,
      title: askConversations.title,
      userId: askConversations.userId,
      config: askConversations.config,
      turnsStorage: askConversations.turnsStorage,
      messageCount: askConversations.messageCount,
      updatedAt: askConversations.updatedAt,
    })
    .from(askConversations)
    .where(eq(askConversations.id, convId))
    .limit(1);
  if (!conv) return false;
  const cfg = (conv.config && typeof conv.config === "object" ? conv.config : {}) as Record<string, unknown>;
  const sid = opts.sessionId || (typeof cfg.session_id === "string" ? cfg.session_id : null) || (typeof cfg.agent_session_id === "string" ? cfg.agent_session_id : null);

  let docId = opts.docId ?? (typeof cfg.document_id === "string" ? cfg.document_id : null);
  let docTitle: string | null = null;
  let docHash: string | null = null;
  let docToolId = "agent";

  if (!docId && sid) {
    const baseConds = [eq(documents.category, "conversation")];
    if (conv.userId) {
      const mids = (await db.select({ id: machines.id }).from(machines).where(eq(machines.userId, conv.userId))).map((m) => m.id);
      if (mids.length) baseConds.push(inArray(documents.machineId, mids));
    }
    // Split 3-way OR into exact indexed lookup first (hits idx_documents_metadata_session_id / cascade_id),
    // falling back to relative_path LIKE only on miss so Postgres avoids seq scans.
    let [doc] = await db
      .select({ id: documents.id, title: documents.title, contentHash: documents.contentHash, toolId: documents.toolId })
      .from(documents)
      .where(
        and(
          ...baseConds,
          or(sql`${documents.metadata}->>'session_id' = ${sid}`, sql`${documents.metadata}->>'cascade_id' = ${sid}`),
        ),
      )
      .orderBy(desc(documents.syncedAt))
      .limit(1);
    if (!doc) {
      [doc] = await db
        .select({ id: documents.id, title: documents.title, contentHash: documents.contentHash, toolId: documents.toolId })
        .from(documents)
        .where(and(...baseConds, sql`${documents.relativePath} LIKE ${`%${sid}%`}`))
        .orderBy(desc(documents.syncedAt))
        .limit(1);
    }
    if (doc) {
      docId = doc.id;
      docTitle = doc.title;
      docHash = doc.contentHash;
      docToolId = doc.toolId || "agent";
    }
  } else if (docId) {
    const [doc] = await db
      .select({ id: documents.id, title: documents.title, contentHash: documents.contentHash, toolId: documents.toolId })
      .from(documents)
      .where(eq(documents.id, docId))
      .limit(1);
    if (doc) {
      docTitle = doc.title;
      docHash = doc.contentHash;
      docToolId = doc.toolId || "agent";
    }
  }

  if (!docId) return false;
  const docTitleClean = docTitle ? docTitle.trim() : "";
  const validDocTitle = Boolean(docTitleClean) && !isJunkOrUuidTitle(docTitleClean, sid);
  const prevSyncedTitle = typeof cfg._synced_doc_title === "string" ? cfg._synced_doc_title : null;
  const nativeTitleChanged = validDocTitle && prevSyncedTitle !== null && prevSyncedTitle !== docTitleClean && docTitleClean !== conv.title;
  const needsJunkTitleHeal = validDocTitle && (isJunkOrUuidTitle(conv.title, sid) || conv.title === "新对话");
  if (docHash && cfg._timeline_hash === docHash && cfg._timeline_fmt === TIMELINE_FMT_VERSION && !nativeTitleChanged && !needsJunkTitleHeal) {
    return false;
  }

  // Fetch source messages & pre-compute turn merge OUTSIDE the `FOR UPDATE` row lock so the lock
  // window only covers snapshot verification and tail-diff persistence (not full-turn read + CPU merge).
  const rows = await db
    .select({
      lineNumber: conversationMessages.lineNumber,
      role: conversationMessages.role,
      messageType: conversationMessages.messageType,
      content: conversationMessages.content,
      metadata: conversationMessages.metadata,
      timestamp: conversationMessages.timestamp,
    })
    .from(conversationMessages)
    .where(eq(conversationMessages.documentId, docId))
    .orderBy(asc(conversationMessages.lineNumber));

  if (!rows.length && !nativeTitleChanged && !needsJunkTitleHeal) return false;
  const incoming = rows.length ? messagesToTurns(rows, docToolId) : [];
  const hash = docHash || createHash("sha1").update(String(rows.length)).digest("hex");

  const preSnapshot = {
    turnsStorage: conv.turnsStorage,
    messageCount: conv.messageCount,
    updatedAt: conv.updatedAt,
    timelineHash: cfg._timeline_hash,
  };
  let preloadedTurns: TimelineTurn[] | null = null;
  let precomputed: { merged: TimelineTurn[]; changed: boolean; diffStart: number } | null = null;
  if (incoming.length) {
    preloadedTurns = (await loadConversationTurns(db, convId, conv.turnsStorage)) as TimelineTurn[];
    precomputed = computeTimelineMerge(preloadedTurns, incoming);
  }

  const outcome = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select({
        title: askConversations.title,
        userId: askConversations.userId,
        config: askConversations.config,
        turnsStorage: askConversations.turnsStorage,
        messageCount: askConversations.messageCount,
        updatedAt: askConversations.updatedAt,
      })
      .from(askConversations)
      .where(eq(askConversations.id, convId))
      .for("update")
      .limit(1);
    if (!locked) return { changed: false, titleUpdated: false, title: null as string | null, userId: null as string | null };

    const latestCfg = (locked.config && typeof locked.config === "object" ? locked.config : {}) as Record<string, unknown>;
    const latestPrevSyncedTitle = typeof latestCfg._synced_doc_title === "string" ? latestCfg._synced_doc_title : null;
    const latestNativeTitleChanged =
      validDocTitle && latestPrevSyncedTitle !== null && latestPrevSyncedTitle !== docTitleClean && docTitleClean !== locked.title;
    const latestNeedsJunkTitleHeal = validDocTitle && (isJunkOrUuidTitle(locked.title, sid) || locked.title === "新对话");
    if (
      docHash &&
      latestCfg._timeline_hash === docHash &&
      latestCfg._timeline_fmt === TIMELINE_FMT_VERSION &&
      !latestNativeTitleChanged &&
      !latestNeedsJunkTitleHeal
    ) {
      return { changed: false, titleUpdated: false, title: null as string | null, userId: locked.userId };
    }

    let merged: TimelineTurn[] = [];
    let changed = false;
    let diffStart = 0;
    let prevCount = locked.messageCount ?? 0;

    if (incoming.length) {
      const snapshotStillValid =
        precomputed !== null &&
        preloadedTurns !== null &&
        locked.turnsStorage === preSnapshot.turnsStorage &&
        locked.messageCount === preSnapshot.messageCount &&
        locked.updatedAt === preSnapshot.updatedAt &&
        latestCfg._timeline_hash === preSnapshot.timelineHash;

      if (snapshotStillValid) {
        merged = precomputed!.merged;
        changed = precomputed!.changed;
        diffStart = precomputed!.diffStart;
        prevCount = preloadedTurns!.length;
      } else {
        const currentTurns = (await loadConversationTurns(tx, convId, locked.turnsStorage)) as TimelineTurn[];
        const res = computeTimelineMerge(currentTurns, incoming);
        merged = res.merged;
        changed = res.changed;
        diffStart = res.diffStart;
        prevCount = currentTurns.length;
      }
    }

    const nextCfg: Record<string, unknown> = {
      ...latestCfg,
      document_id: docId,
      _timeline_hash: hash,
      _timeline_fmt: TIMELINE_FMT_VERSION,
      ...(validDocTitle ? { _synced_doc_title: docTitleClean } : {}),
    };
    const patch: Partial<typeof askConversations.$inferInsert> = { config: withoutNul(nextCfg) };
    let titleUpdated = false;
    let nextTitle: string | null = null;

    if (latestNeedsJunkTitleHeal || latestNativeTitleChanged) {
      nextTitle = docTitleClean.slice(0, 500);
      patch.title = nextTitle;
      patch.updatedAt = new Date().toISOString();
      titleUpdated = true;
    }

    if (changed) {
      patch.updatedAt = new Date().toISOString();
      await replaceConversationTurnsTx(tx, convId, merged, patch, {
        startIndex: diffStart,
        previousCount: prevCount,
        alreadyInTable: locked.turnsStorage === TURNS_STORAGE_TABLE,
      });
    } else {
      await tx.update(askConversations).set(patch).where(eq(askConversations.id, convId));
    }
    return { changed, titleUpdated, title: nextTitle, userId: locked.userId };
  });

  if ((outcome.changed || outcome.titleUpdated) && outcome.userId) {
    if (opts.redis) {
      await cacheDeletePrefix(opts.redis, `ask_conv_list:${outcome.userId}:`).catch((diagErr) => { logServerDiagIfUnexpected("session-timeline.syncConversation.L1110", diagErr); });
    }
    publishEvent("ask_conversation_synced", { conversation_id: convId, ...(outcome.titleUpdated ? { title: outcome.title } : {}) }, outcome.userId);
  }
  return outcome.changed || outcome.titleUpdated;
}

/**
 * Propagates a native CLI / Desktop session rename into Memento's `documents` and linked `ask_conversations`
 * (reverse half of bidirectional rename), busting caches and pushing `ask_conversation_synced` live.
 */
export async function syncNativeSessionTitle(
  db: Db,
  redis: Redis | null | undefined,
  opts: {
    userId: string | null;
    machineId?: string | null;
    toolId: string;
    sessionId: string;
    title: string;
    skipCacheBust?: boolean;
  },
): Promise<{ docsUpdated: number; convsUpdated: number }> {
  const sid = opts.sessionId.trim();
  const cleanTitle = opts.title.replace(/[\r\n\t]+/g, " ").trim().slice(0, 200);
  if (!sid || !cleanTitle || isJunkOrUuidTitle(cleanTitle, sid)) {
    return { docsUpdated: 0, convsUpdated: 0 };
  }
  const nowIso = new Date().toISOString();
  const docConds = [
    eq(documents.toolId, opts.toolId),
    or(sql`${documents.metadata}->>'session_id' = ${sid}`, sql`${documents.metadata}->>'cascade_id' = ${sid}`),
  ];
  if (opts.machineId) docConds.push(eq(documents.machineId, opts.machineId));
  const updatedDocs = await db
    .update(documents)
    .set({ title: cleanTitle, updatedAt: nowIso })
    .where(and(...docConds, sql`COALESCE(${documents.title}, '') <> ${cleanTitle}`))
    .returning({ id: documents.id });

  let convsUpdated = 0;
  if (opts.userId) {
    const convRows = await db
      .select({ id: askConversations.id, title: askConversations.title, config: askConversations.config })
      .from(askConversations)
      .where(
        and(
          eq(askConversations.userId, opts.userId),
          or(sql`${askConversations.config}->>'session_id' = ${sid}`, sql`${askConversations.config}->>'agent_session_id' = ${sid}`),
        ),
      )
      .limit(20);
    for (const conv of convRows) {
      const cfg = { ...((conv.config && typeof conv.config === "object" ? conv.config : {}) as Record<string, unknown>) };
      if ((conv.title ?? "").trim() === cleanTitle && cfg._synced_doc_title === cleanTitle) continue;
      cfg._synced_doc_title = cleanTitle;
      await db
        .update(askConversations)
        .set({ title: cleanTitle, config: withoutNul(cfg), updatedAt: nowIso })
        .where(eq(askConversations.id, conv.id));
      convsUpdated++;
      publishEvent("ask_conversation_synced", { conversation_id: conv.id, title: cleanTitle }, opts.userId);
    }
    if (!opts.skipCacheBust && convsUpdated > 0 && redis) {
      await cacheDeletePrefix(redis, `ask_conv_list:${opts.userId}:`).catch((diagErr) => { logServerDiagIfUnexpected("session-timeline.syncNativeSessionTitle.L1173", diagErr); });
    }
    if (!opts.skipCacheBust && updatedDocs.length > 0 && redis) {
      await cacheDeletePrefix(redis, `project:conv:v3:${opts.userId}:`).catch((diagErr) => { logServerDiagIfUnexpected("session-timeline.syncNativeSessionTitle.projectConvBust", diagErr); });
    }
  }
  return { docsUpdated: updatedDocs.length, convsUpdated };
}

export async function syncQuietly(
  db: Db,
  convId: string,
  opts?: { docId?: string | null; sessionId?: string | null; redis?: Redis | null },
): Promise<boolean> {
  try {
    // A reply memento is running in this conversation is in the session file too: synced now, it shows as a
    // finished reply while the run (its stop button, the Dynamic Island) still goes. The run saves its own turns;
    // the next sync after it merges anything else (2026-12-04)
    if (await runningInConversation(convId)) return false;
    return await syncConversation(db, convId, opts);
  } catch (diagErr) {
    logServerDiagIfUnexpected("session-timeline.syncQuietly", diagErr, { convId });
    return false;
  }
}

async function runningInConversation(convId: string): Promise<boolean> {
  try {
    const { askRuns } = await import("./ask-runs");
    const run = await askRuns.getForConversation(convId);
    return Boolean(run && !run.done);
  } catch {
    return false;
  }
}

const scheduledSyncs = new Map<string, ReturnType<typeof setTimeout>>();

export function scheduleForDocument(db: Db, docId: string, sessionId?: string | null, redis?: Redis | null): void {
  if (!sessionId) return;
  const key = `${docId}:${sessionId}`;
  const prev = scheduledSyncs.get(key);
  if (prev) clearTimeout(prev);
  const timer = setTimeout(() => {
    scheduledSyncs.delete(key);
    void (async () => {
      try {
        const convs = await db
          .select({ id: askConversations.id })
          .from(askConversations)
          .where(
            sql`(${askConversations.config}->>'session_id' = ${sessionId} OR ${askConversations.config}->>'agent_session_id' = ${sessionId} OR ${askConversations.config}->>'document_id' = ${docId})`,
          )
          .limit(5);
        for (const c of convs) {
          await syncQuietly(db, c.id, { docId, sessionId, redis });
        }
      } catch (diagErr) {
        logServerDiagIfUnexpected("session-timeline.timer.L1226", diagErr);
      }
    })();
  }, SYNC_DEBOUNCE_MS);
  timer.unref?.();
  scheduledSyncs.set(key, timer);
}
