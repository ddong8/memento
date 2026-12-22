// Merge CLI/IDE transcripts (ConversationMessage) into AskConversation.turns
// (server/server/services/session_timeline.py).
// Pure tool-call parsing and timeline merge/normalization helpers live under `./session-timeline/`
// while preserving 100% of public exports and `BUSINESS_BLUEPRINT.md` anchors.
import { createHash } from "node:crypto";

import { and, asc, desc, eq, gt, gte, inArray, or, sql } from "drizzle-orm";
import type { Redis } from "ioredis";

import { cacheDeletePrefix } from "../cache";
import { withoutNul, type Db } from "../db/client";
import { askConversations, askConversationTurns, conversationMessages, documents, machines } from "../db/pulled/schema";
import { logServerDiagIfUnexpected } from "../diag-log";
import { pgToIso } from "../pytime";
import {
  loadConversationTurns,
  replaceConversationTurnsTx,
  replaceTailTurnsTx,
  tailTurns,
  TURNS_STORAGE_TABLE,
} from "./ask-store";
import { cluster } from "./cluster";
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
export const SYNC_DEBOUNCE_MS = 2500;
export const INCREMENTAL_TAIL_WINDOW = 40;
const BG_SYNC_THROTTLE_SECONDS = 2;

export const TIMELINE_FMT_VERSION = 10;
export const UNBOUND_SESSION_MISS_TTL_MS = 15_000;
const MAX_UNBOUND_SESSION_MISS_ENTRIES = 4096;

const unboundSessionLikeMissCache = new Map<string, number>();

export interface PreloadedConvForSync {
  id: string;
  title: string;
  userId: string | null;
  config: unknown;
  turnsStorage: string;
  messageCount: number;
  updatedAt: string | null;
}

function isSessionLikeMissCached(missKey: string, nowMs = Date.now()): boolean {
  const exp = unboundSessionLikeMissCache.get(missKey);
  if (exp === undefined) return false;
  if (exp <= nowMs) {
    unboundSessionLikeMissCache.delete(missKey);
    return false;
  }
  return true;
}

function recordSessionLikeMiss(missKey: string, nowMs = Date.now()): void {
  unboundSessionLikeMissCache.delete(missKey);
  if (unboundSessionLikeMissCache.size >= MAX_UNBOUND_SESSION_MISS_ENTRIES) {
    for (const [k, exp] of unboundSessionLikeMissCache) {
      if (exp <= nowMs) unboundSessionLikeMissCache.delete(k);
    }
    while (unboundSessionLikeMissCache.size >= MAX_UNBOUND_SESSION_MISS_ENTRIES) {
      const oldest = unboundSessionLikeMissCache.keys().next().value;
      if (oldest === undefined) break;
      unboundSessionLikeMissCache.delete(oldest);
    }
  }
  unboundSessionLikeMissCache.set(missKey, nowMs + UNBOUND_SESSION_MISS_TTL_MS);
}

function clearSessionLikeMissForSession(sessionId: string): void {
  if (!sessionId || !unboundSessionLikeMissCache.size) return;
  const suffix = `:${sessionId}`;
  for (const k of [...unboundSessionLikeMissCache.keys()]) {
    if (k.endsWith(suffix)) unboundSessionLikeMissCache.delete(k);
  }
}

export function clearSessionLikeMissCacheForTests(): void {
  unboundSessionLikeMissCache.clear();
}

function sameTurnAnchor(a: TimelineTurn | undefined, b: TimelineTurn | undefined): boolean {
  if (!a || !b) return false;
  return (
    a.role === b.role &&
    (a.created_at ?? null) === (b.created_at ?? null) &&
    a.content === b.content &&
    a.line_number === b.line_number
  );
}

function isPureNewExchangeStart(row: RawMessageRow | undefined): boolean {
  if (!row) return false;
  const role = (row.role || "").toLowerCase();
  const raw = row.content || "";
  return role === "user" && !raw.startsWith("[Result]");
}

function findLastUserLineInTail(tail: TimelineTurn[], maxLine: number): number | null {
  for (let i = tail.length - 1; i >= 0; i--) {
    const t = tail[i];
    if (t?.role === "user" && typeof t.line_number === "number" && t.line_number >= 0 && t.line_number <= maxLine) {
      return t.line_number;
    }
  }
  return null;
}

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
  opts: {
    docId?: string | null;
    sessionId?: string | null;
    machineId?: string | null;
    redis?: Redis | null;
    conv?: PreloadedConvForSync | null;
  } = {},
): Promise<boolean> {
  // Fast metadata-only precheck: NEVER touch the multi-MB TOASTed `turns` column unless the source doc hash changed.
  // Reuse caller-provided metadata row when available so GET /conversations/:id avoids redundant ask_conversations reads.
  let conv: PreloadedConvForSync | undefined = opts.conv && opts.conv.id === convId ? opts.conv : undefined;
  if (!conv) {
    const [fetched] = await db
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
    conv = fetched;
  }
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
    const missKey = `${conv.userId || "anon"}:${sid}`;
    // Split 3-way OR into exact indexed lookup first (hits idx_documents_metadata_session_id / cascade_id),
    // falling back to relative_path LIKE only when not negatively cached for this userId:sessionId.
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
    if (!doc && !isSessionLikeMissCached(missKey)) {
      [doc] = await db
        .select({ id: documents.id, title: documents.title, contentHash: documents.contentHash, toolId: documents.toolId })
        .from(documents)
        .where(and(...baseConds, sql`${documents.relativePath} LIKE ${`%${sid}%`}`))
        .orderBy(desc(documents.syncedAt))
        .limit(1);
      if (!doc) {
        recordSessionLikeMiss(missKey);
      }
    }
    if (doc) {
      unboundSessionLikeMissCache.delete(missKey);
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

  // Fast-path incremental append when turns are already table-backed & format-current:
  // fetch only `line_number > _timeline_last_line` + `tailTurns(db, convId, 40)` instead of scanning
  // the entire session transcript and reloading every historical turn.
  const prevLastLine =
    typeof cfg._timeline_last_line === "number" &&
    Number.isInteger(cfg._timeline_last_line) &&
    cfg._timeline_last_line >= 0
      ? cfg._timeline_last_line
      : null;
  const canTryIncremental =
    conv.turnsStorage === TURNS_STORAGE_TABLE &&
    cfg._timeline_fmt === TIMELINE_FMT_VERSION &&
    cfg.document_id === docId &&
    prevLastLine !== null &&
    (conv.messageCount ?? 0) > 0;

  interface IncrementalPlan {
    baseIdx: number;
    prevTailLen: number;
    mergedTail: TimelineTurn[];
    changed: boolean;
    diffStart: number;
    nextLastLine: number;
    hash: string;
  }

  let incrementalPlan: IncrementalPlan | null = null;
  if (canTryIncremental) {
    const [deltaInitial, tail] = await Promise.all([
      db
        .select({
          lineNumber: conversationMessages.lineNumber,
          role: conversationMessages.role,
          messageType: conversationMessages.messageType,
          content: conversationMessages.content,
          metadata: conversationMessages.metadata,
          timestamp: conversationMessages.timestamp,
        })
        .from(conversationMessages)
        .where(and(eq(conversationMessages.documentId, docId), gt(conversationMessages.lineNumber, prevLastLine!)))
        .orderBy(asc(conversationMessages.lineNumber)),
      tailTurns(db, convId, INCREMENTAL_TAIL_WINDOW, TURNS_STORAGE_TABLE),
    ]);

    if (tail.length > 0 && deltaInitial.length > 0) {
      let deltaRows: RawMessageRow[] | null = deltaInitial;
      if (!isPureNewExchangeStart(deltaInitial[0])) {
        const lastUserLine = findLastUserLineInTail(tail, prevLastLine!);
        if (lastUserLine !== null) {
          deltaRows = await db
            .select({
              lineNumber: conversationMessages.lineNumber,
              role: conversationMessages.role,
              messageType: conversationMessages.messageType,
              content: conversationMessages.content,
              metadata: conversationMessages.metadata,
              timestamp: conversationMessages.timestamp,
            })
            .from(conversationMessages)
            .where(and(eq(conversationMessages.documentId, docId), gte(conversationMessages.lineNumber, lastUserLine)))
            .orderBy(asc(conversationMessages.lineNumber));
        } else {
          deltaRows = null;
        }
      }

      if (deltaRows && deltaRows.length > 0) {
        const deltaIncoming = messagesToTurns(deltaRows, docToolId);
        const totalEst = conv.messageCount ?? tail.length;
        const baseIdx = Math.max(0, totalEst - tail.length);
        const tailAnchorMs = toMs(tail[0]?.created_at ?? tail[0]?.started_at ?? null);
        const outOfOrderBeforeTail =
          baseIdx > 0 &&
          tailAnchorMs !== null &&
          deltaIncoming.some((t) => {
            const ms = toMs(t.created_at ?? t.started_at ?? null);
            return ms !== null && ms < tailAnchorMs;
          });

        if (!outOfOrderBeforeTail) {
          const tailRes = computeTimelineMerge(tail, deltaIncoming);
          const anchorIntact =
            baseIdx === 0 || (tailRes.merged.length >= tail.length && sameTurnAnchor(tail[0], tailRes.merged[0]));
          if (anchorIntact) {
            const nextLastLine = Math.max(prevLastLine!, deltaRows[deltaRows.length - 1]!.lineNumber);
            const hash = docHash || createHash("sha1").update(`inc:${nextLastLine}:${deltaRows.length}`).digest("hex");
            incrementalPlan = {
              baseIdx,
              prevTailLen: tail.length,
              mergedTail: tailRes.merged,
              changed: tailRes.changed,
              diffStart: tailRes.diffStart,
              nextLastLine,
              hash,
            };
          }
        }
      }
    }
  }

  let fullIncoming: TimelineTurn[] = [];
  let fullHash = "";
  let fullLastLine: number | null = prevLastLine;
  let preloadedTurns: TimelineTurn[] | null = null;
  let precomputed: { merged: TimelineTurn[]; changed: boolean; diffStart: number } | null = null;

  const loadFullMessages = async (qdb: Pick<Db, "select">) => {
    const rows = await qdb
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
    return rows;
  };

  if (!incrementalPlan) {
    // Fallback full load: format upgrade, first sync, non-append edit, or empty tail.
    const rows = await loadFullMessages(db);
    if (!rows.length && !nativeTitleChanged && !needsJunkTitleHeal) return false;
    fullIncoming = rows.length ? messagesToTurns(rows, docToolId) : [];
    fullHash = docHash || createHash("sha1").update(String(rows.length)).digest("hex");
    fullLastLine = rows.length ? rows[rows.length - 1]!.lineNumber : prevLastLine;
    if (fullIncoming.length) {
      preloadedTurns = (await loadConversationTurns(db, convId, conv.turnsStorage)) as TimelineTurn[];
      precomputed = computeTimelineMerge(preloadedTurns, fullIncoming);
    }
  }

  const preSnapshot = {
    turnsStorage: conv.turnsStorage,
    messageCount: conv.messageCount,
    updatedAt: conv.updatedAt,
    timelineHash: cfg._timeline_hash,
    timelineLastLine: cfg._timeline_last_line,
  };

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

    const snapshotStillValid =
      locked.turnsStorage === preSnapshot.turnsStorage &&
      locked.messageCount === preSnapshot.messageCount &&
      locked.updatedAt === preSnapshot.updatedAt &&
      latestCfg._timeline_hash === preSnapshot.timelineHash &&
      latestCfg._timeline_last_line === preSnapshot.timelineLastLine;

    let useIncremental = false;
    if (incrementalPlan && snapshotStillValid && locked.turnsStorage === TURNS_STORAGE_TABLE) {
      const [bounds] = await tx
        .select({
          cnt: sql<number>`count(*)::int`,
          maxIdx: sql<number>`coalesce(max(${askConversationTurns.turnIndex}), -1)::int`,
        })
        .from(askConversationTurns)
        .where(eq(askConversationTurns.conversationId, convId));
      const actualCnt = Number(bounds?.cnt ?? 0);
      const actualMax = Number(bounds?.maxIdx ?? -1);
      if (actualCnt === incrementalPlan.baseIdx + incrementalPlan.prevTailLen && actualMax === actualCnt - 1) {
        useIncremental = true;
      }
    }

    let titleUpdated = false;
    let nextTitle: string | null = null;
    const applyTitlePatch = (patch: Partial<typeof askConversations.$inferInsert>) => {
      if (latestNeedsJunkTitleHeal || latestNativeTitleChanged) {
        nextTitle = docTitleClean.slice(0, 500);
        patch.title = nextTitle;
        patch.updatedAt = new Date().toISOString();
        titleUpdated = true;
      }
    };

    if (useIncremental && incrementalPlan) {
      const nextCfg: Record<string, unknown> = {
        ...latestCfg,
        document_id: docId,
        _timeline_hash: incrementalPlan.hash,
        _timeline_fmt: TIMELINE_FMT_VERSION,
        _timeline_last_line: incrementalPlan.nextLastLine,
        ...(validDocTitle ? { _synced_doc_title: docTitleClean } : {}),
      };
      const patch: Partial<typeof askConversations.$inferInsert> = { config: withoutNul(nextCfg) };
      applyTitlePatch(patch);
      if (incrementalPlan.changed) {
        patch.updatedAt = new Date().toISOString();
        await replaceTailTurnsTx(tx, convId, incrementalPlan.baseIdx, incrementalPlan.mergedTail, patch, {
          startIndex: incrementalPlan.diffStart,
          previousTailLen: incrementalPlan.prevTailLen,
        });
      } else {
        await tx.update(askConversations).set(patch).where(eq(askConversations.id, convId));
      }
      return { changed: incrementalPlan.changed, titleUpdated, title: nextTitle, userId: locked.userId };
    }

    // Full merge path (either incremental wasn't eligible or snapshot drifted before row lock)
    let incoming = fullIncoming;
    let hash = fullHash;
    let nextLastLine = fullLastLine;
    if (incrementalPlan) {
      const rows = await loadFullMessages(tx);
      incoming = rows.length ? messagesToTurns(rows, docToolId) : [];
      hash = docHash || createHash("sha1").update(String(rows.length)).digest("hex");
      nextLastLine = rows.length ? rows[rows.length - 1]!.lineNumber : prevLastLine;
    }

    let merged: TimelineTurn[] = [];
    let changed = false;
    let diffStart = 0;
    let prevCount = locked.messageCount ?? 0;

    if (incoming.length) {
      if (!incrementalPlan && snapshotStillValid && precomputed !== null && preloadedTurns !== null) {
        merged = precomputed.merged;
        changed = precomputed.changed;
        diffStart = precomputed.diffStart;
        prevCount = preloadedTurns.length;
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
      ...(nextLastLine !== null ? { _timeline_last_line: nextLastLine } : {}),
      ...(validDocTitle ? { _synced_doc_title: docTitleClean } : {}),
    };
    const patch: Partial<typeof askConversations.$inferInsert> = { config: withoutNul(nextCfg) };
    applyTitlePatch(patch);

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
  opts?: { docId?: string | null; sessionId?: string | null; redis?: Redis | null; conv?: PreloadedConvForSync | null },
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
  clearSessionLikeMissForSession(sessionId);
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
          // Lightweight per-conv cluster throttle lock coalesces concurrent ingest bursts across replicas.
          const allowed = await cluster.tryLock(`timeline-sync:bg:${c.id}`, BG_SYNC_THROTTLE_SECONDS).catch(() => true);
          if (!allowed) continue;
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
