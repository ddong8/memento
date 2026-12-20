// AskConversation facade: persistence, response sanitization & turn appending
// (server/server/services/ask_store.py).
// Submodules live under `./ask-store/` (turns-table, turns-format, config-and-session, recovery).
import { randomUUID } from "node:crypto";

import { and, asc, desc, eq, gte, lt, sql } from "drizzle-orm";

import type { Settings } from "../config";
import { withoutNul, type Db } from "../db/client";
import { askConversations, askConversationTurns } from "../db/pulled/schema";
import { logServerDiagIfUnexpected } from "../diag-log";
import { signTurnAttachments, type ChatAttachment } from "./chat-attachments";
import { isJunkOrUuidTitle } from "./ingest-service";
import { dropCopiesOfRun, normalizeTimeline, stepsToToolCalls, type TimelineTurn } from "./session-timeline";
import { signMediaUrl, signVideoLinksInText, syncConversationStorageRefs } from "./storage";
import { slimHistoricalToolCall } from "./turn-slim";

import {
  DEFAULT_TITLE,
  getOrCreateConversation,
  inferConversationConfig,
  inferConversationConfigDetail,
  isConversationTopologyLocked,
  reconcileConversationConfigFromBinding,
  reconcileSession,
  reconcileSessionDevice,
  resolveConcreteDeviceForConv,
  sanitizeLockedConversationPatch,
  sessionHome,
} from "./ask-store/config-and-session";
import {
  fillStoppedTurn,
  recordStoppedOrphans,
  recoverFinishedTaskHook,
  recoverOrphanedTasksForConv,
} from "./ask-store/recovery";
import {
  buildToolCallFromDeviceTask,
  compactToolCallForStorage,
  extractRealAssistantContent,
  extractThinkingFromEvents,
  keepInline,
  MAX_INLINE_IMAGE_CHARS,
  mergeCheckedTaskIds,
  RECENT_FULL_TURNS,
  RICH_RECENT_TURNS,
  sanitizeToolCallEntry,
  slimToolCallEntry,
  storeImages,
} from "./ask-store/turns-format";
import {
  ASK_CONV_META_COLUMNS,
  ASK_TURNS_BACKFILL_EMPTY_STREAK,
  ASK_TURNS_BACKFILL_SKIP_WINDOW_MS,
  backfillAskConversationTurns,
  backfillAskConversationTurnsWithFastPath,
  buildTurnInsertRow,
  ensureConvTableBackedTx,
  ensureTurnsInTableTx,
  fetchAskUserTurnsSince,
  isTableBackedTurns,
  loadAllUserConversationTurns,
  loadConversationTurns,
  loadTurnsMapForConversations,
  markConversationTableBackedTx,
  normalizeTurnObj,
  partitionByTurnsStorage,
  replaceConversationTurnsTx,
  resetAskTurnsBackfillCache,
  sliceTurns,
  storedTurnCount,
  tailTurns,
  truncateConversationTurnsTx,
  turnCount,
  TURNS_STORAGE_JSONB,
  TURNS_STORAGE_TABLE,
  type AskConversationMeta,
  type AskConversationRow,
  type AskUserTurnSnippet,
  type DbOrTx,
  type DbTx,
  type ReplaceTurnsOptions,
} from "./ask-store/turns-table";

export {
  ASK_CONV_META_COLUMNS,
  ASK_TURNS_BACKFILL_EMPTY_STREAK,
  ASK_TURNS_BACKFILL_SKIP_WINDOW_MS,
  backfillAskConversationTurns,
  backfillAskConversationTurnsWithFastPath,
  buildToolCallFromDeviceTask,
  compactToolCallForStorage,
  ensureConvTableBackedTx,
  ensureTurnsInTableTx,
  extractRealAssistantContent,
  extractThinkingFromEvents,
  fetchAskUserTurnsSince,
  fillStoppedTurn,
  getOrCreateConversation,
  inferConversationConfig,
  inferConversationConfigDetail,
  isConversationTopologyLocked,
  isTableBackedTurns,
  loadAllUserConversationTurns,
  loadConversationTurns,
  loadTurnsMapForConversations,
  MAX_INLINE_IMAGE_CHARS,
  partitionByTurnsStorage,
  reconcileConversationConfigFromBinding,
  reconcileSession,
  sanitizeLockedConversationPatch,
  reconcileSessionDevice,
  recordStoppedOrphans,
  recoverFinishedTaskHook,
  recoverOrphanedTasksForConv,
  replaceConversationTurnsTx,
  resetAskTurnsBackfillCache,
  resolveConcreteDeviceForConv,
  sanitizeToolCallEntry,
  sessionHome,
  sliceTurns,
  storedTurnCount,
  storeImages,
  tailTurns,
  truncateConversationTurnsTx,
  turnCount,
  TURNS_STORAGE_JSONB,
  TURNS_STORAGE_TABLE,
};
export type { AskConversationMeta, AskConversationRow, AskUserTurnSnippet, DbOrTx, DbTx, ReplaceTurnsOptions };

const TAIL_DEDUP_WINDOW = 20;

export function sanitizeTurnsForResponse(turns: unknown, secretKey?: string, opts: { slimOlder?: boolean } = {}): TimelineTurn[] {
  if (!Array.isArray(turns)) return [];
  const valid = turns.filter((t): t is TimelineTurn => Boolean(t && typeof t === "object"));
  const slimBefore = opts.slimOlder ? Math.max(0, valid.length - RECENT_FULL_TURNS) : 0;
  return valid.map((t, idx) => {
    const out: TimelineTurn = { ...t };
    const isOlder = idx < slimBefore;
    if (Array.isArray(out.images)) {
      const imgs = out.images
        .filter((img): img is string => typeof img === "string" && (isOlder ? !img.startsWith("data:") : keepInline(img)))
        .slice(0, 12);
      out.images = secretKey ? imgs.map((img) => signMediaUrl(img, secretKey)) : imgs;
    }
    if (Array.isArray(out.attachments) && out.attachments.length) {
      out.attachments = signTurnAttachments(out.attachments, secretKey) as unknown as Record<string, unknown>[];
    }
    if (secretKey && typeof out.content === "string") {
      out.content = signVideoLinksInText(out.content, secretKey);
    }
    if (Array.isArray(out.toolCalls) && out.toolCalls.length) {
      out.toolCalls = out.toolCalls.map((tc) => {
        if (!tc || typeof tc !== "object") return tc;
        const clean = sanitizeToolCallEntry(tc as Record<string, unknown>);
        return isOlder ? slimHistoricalToolCall(clean, typeof out.content === "string" ? out.content : "") : clean;
      });
    } else if (Array.isArray(out.steps) && out.steps.length) {
      const built = stepsToToolCalls(out.steps, {
        idPrefix: `legacy_${idx}`,
        origin: typeof out.execution_mode === "string" && out.execution_mode ? out.execution_mode : "agent",
        stdout: typeof out.content === "string" ? out.content : "",
      });
      out.toolCalls = isOlder ? built.map((tc) => slimHistoricalToolCall(tc, typeof out.content === "string" ? out.content : "")) : built;
    }
    return out;
  });
}

export async function appendConversationTurns(
  db: Db,
  convId: string,
  opts: {
    settings?: Settings;
    userId?: string | null;
    question: string;
    answer: string;
    thinking?: string | null;
    toolCalls?: Record<string, unknown>[] | null;
    steps?: Record<string, unknown>[] | null;
    sources?: Record<string, unknown>[] | null;
    images?: string[] | null;
    attachments?: ChatAttachment[] | null;
    userCreatedAt?: string | null;
    startedAt?: string | null;
    assistantCreatedAt?: string | null;
    durationMs?: number | null;
    taskId?: string | null;
    agentSessionId?: string | null;
    model?: string | null;
    executionMode?: string | null;
    switchedFromMode?: string | null;
    forgetSession?: boolean;
    configPatch?: Record<string, unknown> | null;
    deviceId?: string | null;
    cwd?: string | null;
    titleHint?: string | null;
  },
): Promise<{ assistantCreatedAt: string; messageCount: number }> {
  let storedImgs: string[] | undefined;
  if (opts.images?.length) {
    try {
      storedImgs = opts.settings ? await storeImages(opts.settings, opts.images) : opts.images.filter(keepInline);
    } catch (err) {
      logServerDiagIfUnexpected("askStore.appendConversationTurns.storeImages", err, { convId });
      storedImgs = opts.images.filter(keepInline);
    }
  }

  const nowIso = new Date().toISOString();
  const assistantAt = opts.assistantCreatedAt || nowIso;
  const startMs = opts.userCreatedAt ? Date.parse(opts.userCreatedAt) : Date.now();
  const cleanToolCalls =
    Array.isArray(opts.toolCalls) && opts.toolCalls.length
      ? opts.toolCalls.map((tc) => compactToolCallForStorage(tc))
      : Array.isArray(opts.steps) && opts.steps.length
        ? stepsToToolCalls(opts.steps, {
            idPrefix: `run_${randomUUID().slice(0, 8)}`,
            origin: opts.executionMode || "agent",
            prompt: opts.question,
            stdout: opts.answer,
          }).map((tc) => compactToolCallForStorage(tc))
        : [];

  const storedAttachments =
    Array.isArray(opts.attachments) && opts.attachments.length
      ? opts.attachments.map((att) => ({
          ...att,
          url: typeof att.url === "string" ? att.url.split("?", 1)[0]! : att.url,
        }))
      : undefined;

  const userAt = opts.userCreatedAt || nowIso;
  const userTurn: TimelineTurn = {
    role: "user",
    content: opts.question,
    created_at: userAt,
    ...(storedImgs?.length ? { images: storedImgs } : {}),
    ...(storedAttachments?.length ? { attachments: storedAttachments as unknown as Record<string, unknown>[] } : {}),
  };
  const buildAssistTurn = (calls: Record<string, unknown>[]): TimelineTurn => ({
    role: "assistant",
    content: opts.answer,
    started_at: opts.startedAt || userAt,
    created_at: assistantAt,
    ...(opts.thinking ? { thinking: opts.thinking } : {}),
    ...(calls.length ? { toolCalls: calls } : {}),
    ...(opts.sources?.length ? { sources: opts.sources } : {}),
    ...(opts.durationMs != null ? { duration_ms: opts.durationMs } : {}),
    ...(opts.taskId ? { task_id: opts.taskId } : {}),
    ...(opts.agentSessionId ? { agent_session_id: opts.agentSessionId } : {}),
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.executionMode ? { execution_mode: opts.executionMode } : {}),
    ...(opts.switchedFromMode ? { switched_from_mode: opts.switchedFromMode } : {}),
  });

  let ownerUserId: string | null = opts.userId ?? null;
  const result = await db.transaction(async (tx) => {
    const [conv] = await tx
      .select(ASK_CONV_META_COLUMNS)
      .from(askConversations)
      .where(eq(askConversations.id, convId))
      .for("update")
      .limit(1);
    if (!conv) return { assistantCreatedAt: assistantAt, messageCount: 0 };
    if (!ownerUserId && conv.userId) ownerUserId = conv.userId;

    await ensureConvTableBackedTx(tx, convId, conv.turnsStorage);

    const curCfg = (conv.config && typeof conv.config === "object" ? conv.config : {}) as Record<string, unknown>;
    const savedTaskIds: string[] = [];
    if (opts.taskId) savedTaskIds.push(opts.taskId);
    for (const tc of cleanToolCalls) {
      const tid = (tc?.result as Record<string, unknown> | undefined)?.task_id;
      if (typeof tid === "string" && tid) savedTaskIds.push(tid);
    }
    const prevProvSessions =
      curCfg.provider_sessions && typeof curCfg.provider_sessions === "object" && !Array.isArray(curCfg.provider_sessions)
        ? { ...(curCfg.provider_sessions as Record<string, string>) }
        : {};
    if (opts.executionMode && opts.executionMode !== "shell") {
      if (opts.forgetSession) {
        delete prevProvSessions[opts.executionMode];
      } else if (opts.agentSessionId) {
        prevProvSessions[opts.executionMode] = opts.agentSessionId;
      }
    }
    const nextCfg: Record<string, unknown> = {
      ...curCfg,
      ...(opts.configPatch || {}),
      ...(opts.forgetSession
        ? { session_id: "", agent_session_id: "" }
        : opts.agentSessionId
          ? { session_id: opts.agentSessionId, agent_session_id: opts.agentSessionId }
          : {}),
      ...(opts.executionMode ? { last_execution_mode: opts.executionMode } : {}),
      ...(Object.keys(prevProvSessions).length ? { provider_sessions: prevProvSessions } : {}),
      ...(savedTaskIds.length ? { _checked_task_ids: mergeCheckedTaskIds(curCfg._checked_task_ids, savedTaskIds) } : {}),
      _turns_compacted: true,
      compact_mode: false,
    };

    let nextTitle = conv.title;
    if (!nextTitle || nextTitle === DEFAULT_TITLE || isJunkOrUuidTitle(nextTitle)) {
      const cand = (opts.titleHint || opts.question || "").trim().split("\n")[0]!.slice(0, 60);
      if (cand && !isJunkOrUuidTitle(cand)) nextTitle = cand;
    }

    const tailDesc = await tx
      .select({ turnIndex: askConversationTurns.turnIndex, payload: askConversationTurns.payload })
      .from(askConversationTurns)
      .where(eq(askConversationTurns.conversationId, convId))
      .orderBy(desc(askConversationTurns.turnIndex))
      .limit(TAIL_DEDUP_WINDOW);
    tailDesc.reverse();

    let totalTurns = tailDesc.length;
    let maxIdx = tailDesc.length ? tailDesc[tailDesc.length - 1]!.turnIndex : -1;
    if (tailDesc.length === TAIL_DEDUP_WINDOW) {
      const [cntRow] = await tx
        .select({
          cnt: sql<number>`count(*)::int`,
          maxIdx: sql<number>`coalesce(max(${askConversationTurns.turnIndex}), -1)::int`,
        })
        .from(askConversationTurns)
        .where(eq(askConversationTurns.conversationId, convId));
      totalTurns = Number(cntRow?.cnt ?? tailDesc.length);
      maxIdx = Number(cntRow?.maxIdx ?? maxIdx);
    }

    const tailPayloads = tailDesc.map((r) => normalizeTurnObj(r.payload) as TimelineTurn);
    const droppedTail = dropCopiesOfRun(tailPayloads, opts.question, opts.answer, Number.isFinite(startMs) ? startMs : null);
    const hadSessionCopy = droppedTail.length < tailPayloads.length;
    const lastTailMs = droppedTail.reduce<number | null>((acc, t) => {
      const ms = Date.parse(String(t.created_at ?? ""));
      return Number.isFinite(ms) && (acc === null || ms > acc) ? ms : acc;
    }, null);
    const needsTailReorder = tailDesc.length > 0 && lastTailMs !== null && Number.isFinite(startMs) && lastTailMs > startMs + 2000;
    const rewriteTail = hadSessionCopy || needsTailReorder;
    const probeTailLen = needsTailReorder
      ? normalizeTimeline([...droppedTail, userTurn, buildAssistTurn([])]).turns.length
      : droppedTail.length + 2;

    const newTotal = rewriteTail ? tailDesc[0]!.turnIndex + probeTailLen : totalTurns + 2;

    const newKeepRichFrom = Math.max(0, newTotal - RICH_RECENT_TURNS);
    const boundaryPatches: { turnIndex: number; slimmed: TimelineTurn }[] = [];
    if (newKeepRichFrom > 0) {
      const boundaryStart = Math.max(0, newKeepRichFrom - 4);
      const boundaryRows = await tx
        .select({ turnIndex: askConversationTurns.turnIndex, payload: askConversationTurns.payload })
        .from(askConversationTurns)
        .where(
          and(
            eq(askConversationTurns.conversationId, convId),
            gte(askConversationTurns.turnIndex, boundaryStart),
            lt(askConversationTurns.turnIndex, newKeepRichFrom),
          ),
        )
        .orderBy(asc(askConversationTurns.turnIndex));

      for (const row of boundaryRows) {
        const turn = normalizeTurnObj(row.payload) as TimelineTurn;
        if (!Array.isArray(turn.toolCalls) || !turn.toolCalls.length) continue;
        const slimmedCalls = turn.toolCalls.map((tc) =>
          tc && typeof tc === "object"
            ? slimHistoricalToolCall(slimToolCallEntry(tc as Record<string, unknown>), typeof turn.content === "string" ? turn.content : "")
            : tc,
        );
        const slimmedTurn: TimelineTurn = { ...turn, toolCalls: slimmedCalls };
        if (JSON.stringify(slimmedTurn) !== JSON.stringify(turn)) {
          boundaryPatches.push({ turnIndex: row.turnIndex, slimmed: slimmedTurn });
        }
      }
    }

    const writeAppend = async (calls: Record<string, unknown>[]) => {
      const assistTurn = buildAssistTurn(calls);
      for (const p of boundaryPatches) {
        await tx
          .update(askConversationTurns)
          .set({ payload: withoutNul(p.slimmed) })
          .where(and(eq(askConversationTurns.conversationId, convId), eq(askConversationTurns.turnIndex, p.turnIndex)));
      }

      if (rewriteTail) {
        const tailStartIdx = tailDesc[0]!.turnIndex;
        const nextTail = needsTailReorder
          ? normalizeTimeline([...droppedTail, userTurn, assistTurn]).turns
          : [...droppedTail, userTurn, assistTurn];
        const nextEndIdx = tailStartIdx + nextTail.length;
        await tx
          .delete(askConversationTurns)
          .where(and(eq(askConversationTurns.conversationId, convId), gte(askConversationTurns.turnIndex, nextEndIdx)));
        const rows = nextTail.map((turn, offset) => buildTurnInsertRow(convId, tailStartIdx + offset, turn, nowIso));
        await tx
          .insert(askConversationTurns)
          .values(rows)
          .onConflictDoUpdate({
            target: [askConversationTurns.conversationId, askConversationTurns.turnIndex],
            set: {
              role: sql`excluded.role`,
              payload: sql`excluded.payload`,
              createdAt: sql`excluded.created_at`,
            },
            setWhere: sql`${askConversationTurns.payload} IS DISTINCT FROM excluded.payload OR ${askConversationTurns.role} IS DISTINCT FROM excluded.role`,
          });
      } else {
        const nextIdx = Math.max(totalTurns, maxIdx + 1);
        await tx
          .insert(askConversationTurns)
          .values([
            buildTurnInsertRow(convId, nextIdx, userTurn, nowIso),
            buildTurnInsertRow(convId, nextIdx + 1, assistTurn, nowIso),
          ]);
      }

      await markConversationTableBackedTx(tx, convId, newTotal, {
        title: nextTitle,
        config: withoutNul(nextCfg),
        ...(opts.deviceId ? { deviceId: opts.deviceId.slice(0, 255) } : {}),
        ...(opts.cwd ? { cwd: opts.cwd.slice(0, 500) } : {}),
        updatedAt: nowIso,
      });
      return newTotal;
    };

    await tx.execute(sql`SAVEPOINT sp_append_turns`);
    try {
      const messageCount = await writeAppend(cleanToolCalls);
      await tx.execute(sql`RELEASE SAVEPOINT sp_append_turns`);
      return { assistantCreatedAt: assistantAt, messageCount };
    } catch (err) {
      logServerDiagIfUnexpected("askStore.appendConversationTurns.fallbackSlim", err, { convId });
      await tx.execute(sql`ROLLBACK TO SAVEPOINT sp_append_turns`);
      await tx.execute(sql`RELEASE SAVEPOINT sp_append_turns`);
      const messageCount = await writeAppend(cleanToolCalls.map(slimToolCallEntry));
      return { assistantCreatedAt: assistantAt, messageCount };
    }
  });
  if (result.messageCount > 0) {
    await syncConversationStorageRefs(db, convId, ownerUserId, [userTurn, buildAssistTurn([])]).catch((err) => {
      logServerDiagIfUnexpected("askStore.appendConversationTurns.syncStorageRefs", err, { convId });
    });
  }
  return result;
}
