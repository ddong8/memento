// Orphaned & stopped device task recovery into `ask_conversation_turns`.
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";

import { withoutNul, type Db } from "../../db/client";
import { askConversations, askConversationTurns, deviceTasks } from "../../db/pulled/schema";
import { normalizeUuid } from "../../http";
import { pgToIso } from "../../pytime";
import type { TimelineTurn } from "../session-timeline";
import {
  buildToolCallFromDeviceTask,
  compactToolCallForStorage,
  extractRealAssistantContent,
  mergeCheckedTaskIds,
} from "./turns-format";
import {
  appendTurnRowsTx,
  ensureConvTableBackedTx,
  normalizeTurnObj,
  tailTurns,
  TURNS_STORAGE_TABLE,
  type DbOrTx,
} from "./turns-table";

async function findRecordedTaskIdsTx(tx: DbOrTx, convId: string, candidateIds: string[]): Promise<Set<string>> {
  if (!candidateIds.length) return new Set();
  const idList = sql.join(candidateIds.map((id) => sql`${id}`), sql`, `);
  const rows = (await tx.execute(sql`
    SELECT
      payload->>'task_id' AS top_tid,
      ARRAY(
        SELECT elem->'result'->>'task_id'
        FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(payload->'toolCalls') = 'array' THEN payload->'toolCalls' ELSE '[]'::jsonb END
        ) AS elem
        WHERE elem->'result'->>'task_id' IN (${idList})
      ) AS call_tids
    FROM ask_conversation_turns
    WHERE conversation_id = ${convId}::uuid
      AND (
        payload->>'task_id' IN (${idList})
        OR EXISTS (
          SELECT 1
          FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(payload->'toolCalls') = 'array' THEN payload->'toolCalls' ELSE '[]'::jsonb END
          ) AS elem
          WHERE elem->'result'->>'task_id' IN (${idList})
        )
      )
  `)) as unknown as { top_tid: string | null; call_tids: string[] | null }[];
  const found = new Set<string>();
  for (const r of rows) {
    if (r.top_tid) found.add(r.top_tid);
    if (Array.isArray(r.call_tids)) {
      for (const cid of r.call_tids) if (cid) found.add(cid);
    }
  }
  return found;
}

export async function recordStoppedOrphans(
  db: Db,
  convId: string,
  taskIds: string[],
  reason = "任务已被用户停止。",
): Promise<void> {
  if (!taskIds.length) return;
  const uniqueIds = [...new Set(taskIds.filter(Boolean))];
  if (!uniqueIds.length) return;
  const taskRows = await db.select().from(deviceTasks).where(inArray(deviceTasks.id, uniqueIds));
  if (!taskRows.length) return;
  const taskById = new Map(taskRows.map((t) => [t.id, t]));

  await db.transaction(async (tx) => {
    const [conv] = await tx
      .select({ id: askConversations.id, turnsStorage: askConversations.turnsStorage })
      .from(askConversations)
      .where(eq(askConversations.id, convId))
      .for("update")
      .limit(1);
    if (!conv) return;
    await ensureConvTableBackedTx(tx, convId, conv.turnsStorage);

    const recorded = await findRecordedTaskIdsTx(tx, convId, uniqueIds);
    const appended: TimelineTurn[] = [];
    for (const tid of uniqueIds) {
      if (recorded.has(tid)) continue;
      const task = taskById.get(tid);
      if (!task) continue;
      const payload = (task.payload && typeof task.payload === "object" ? task.payload : {}) as Record<string, unknown>;
      const prompt = String(payload.user_question || payload.prompt || payload.command || "").trim();
      const out = extractRealAssistantContent(task.stdout, Array.isArray(task.events) ? task.events : []);
      const startIso = pgToIso(task.dispatchedAt || task.createdAt) || new Date().toISOString();
      const endIso = pgToIso(task.finishedAt) || new Date().toISOString();
      const { toolCall, thinking } = buildToolCallFromDeviceTask(task);
      const compactedCall = compactToolCallForStorage(toolCall);
      if (prompt) appended.push({ role: "user", content: prompt, created_at: startIso, task_id: tid });
      appended.push({
        role: "assistant",
        content: out ? `${out}\n\n> ⏹ ${reason}` : `⏹ ${reason}`,
        started_at: startIso,
        created_at: endIso,
        ...(thinking ? { thinking } : {}),
        toolCalls: [compactedCall],
        task_id: tid,
        ...(task.sessionId ? { agent_session_id: task.sessionId } : {}),
        ...(typeof payload.model === "string" && payload.model ? { model: payload.model } : {}),
        execution_mode: typeof payload.execution_mode === "string" ? payload.execution_mode : typeof payload.binary === "string" ? payload.binary : task.action,
      });
      recorded.add(tid);
    }

    if (appended.length) {
      await appendTurnRowsTx(tx, convId, appended);
    }
  });
}

const STOPPED_PLACEHOLDER_RE = /^\s*⏹/;

export async function fillStoppedTurn(db: Db, taskId: string): Promise<boolean> {
  const tid = normalizeUuid(taskId);
  if (!tid) return false;
  const [task] = await db.select().from(deviceTasks).where(eq(deviceTasks.id, tid)).limit(1);
  if (!task || task.status !== "cancelled") return false;
  const pl = (task.payload && typeof task.payload === "object" ? task.payload : {}) as Record<string, unknown>;
  const convId = typeof pl.conversation_id === "string" ? pl.conversation_id : "";
  const out = extractRealAssistantContent(task.stdout, Array.isArray(task.events) ? task.events : []);
  if (!convId || !out) return false;
  const { toolCall, thinking } = buildToolCallFromDeviceTask(task);
  const compactedCall = compactToolCallForStorage(toolCall);
  return db.transaction(async (tx) => {
    const [conv] = await tx
      .select({ id: askConversations.id, turnsStorage: askConversations.turnsStorage })
      .from(askConversations)
      .where(eq(askConversations.id, convId))
      .for("update")
      .limit(1);
    if (!conv) return false;
    await ensureConvTableBackedTx(tx, convId, conv.turnsStorage);

    const candidates = await tx
      .select({ turnIndex: askConversationTurns.turnIndex, payload: askConversationTurns.payload })
      .from(askConversationTurns)
      .where(
        and(
          eq(askConversationTurns.conversationId, convId),
          eq(askConversationTurns.role, "assistant"),
          sql`${askConversationTurns.payload}->>'task_id' = ${tid}`,
        ),
      )
      .orderBy(asc(askConversationTurns.turnIndex));
    const target = candidates.find((row) => {
      const p = normalizeTurnObj(row.payload) as TimelineTurn;
      return STOPPED_PLACEHOLDER_RE.test(String(p.content ?? ""));
    });
    if (!target) return false;

    const prev = normalizeTurnObj(target.payload) as TimelineTurn;
    const patched: TimelineTurn = {
      ...prev,
      content: `${out}\n\n> ⏹ 任务已被用户停止。`,
      toolCalls: [compactedCall],
      ...(thinking && !prev.thinking ? { thinking } : {}),
      ...(task.sessionId ? { agent_session_id: task.sessionId } : {}),
    };
    await tx
      .update(askConversationTurns)
      .set({ payload: withoutNul(patched) })
      .where(and(eq(askConversationTurns.conversationId, convId), eq(askConversationTurns.turnIndex, target.turnIndex)));
    await tx.update(askConversations).set({ updatedAt: new Date().toISOString() }).where(eq(askConversations.id, convId));
    return true;
  });
}

export async function recoverOrphanedTasksForConv(db: Db, convId: string): Promise<number> {
  const [taskMeta, convMetaRows] = await Promise.all([
    db
      .select({ id: deviceTasks.id })
      .from(deviceTasks)
      .where(
        and(
          sql`${deviceTasks.payload}->>'conversation_id' = ${convId}`,
          inArray(deviceTasks.status, ["succeeded", "failed", "timeout", "cancelled", "still_running"]),
        ),
      )
      .orderBy(desc(deviceTasks.finishedAt))
      .limit(10),
    db.select({ id: askConversations.id, config: askConversations.config }).from(askConversations).where(eq(askConversations.id, convId)).limit(1),
  ]);

  const convMeta = convMetaRows[0];
  if (!convMeta || !taskMeta.length) return 0;

  const cfg = (convMeta.config && typeof convMeta.config === "object" ? convMeta.config : {}) as Record<string, unknown>;
  const checkedSet = new Set(
    Array.isArray(cfg._checked_task_ids) ? cfg._checked_task_ids.filter((x): x is string => typeof x === "string") : [],
  );
  const uncheckedIds = taskMeta.map((t) => t.id).filter((id) => !checkedSet.has(id));
  if (!uncheckedIds.length) return 0;

  const tasks = await db.select().from(deviceTasks).where(inArray(deviceTasks.id, uncheckedIds)).orderBy(desc(deviceTasks.finishedAt));

  return db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ id: askConversations.id, config: askConversations.config, turnsStorage: askConversations.turnsStorage })
      .from(askConversations)
      .where(eq(askConversations.id, convId))
      .for("update")
      .limit(1);
    if (!locked) return 0;

    const latestCfg = (locked.config && typeof locked.config === "object" ? locked.config : {}) as Record<string, unknown>;
    const latestChecked = new Set(
      Array.isArray(latestCfg._checked_task_ids) ? latestCfg._checked_task_ids.filter((x): x is string => typeof x === "string") : [],
    );
    const pendingTasks = tasks.filter((t) => !latestChecked.has(t.id));
    if (!pendingTasks.length) return 0;

    await ensureConvTableBackedTx(tx, convId, locked.turnsStorage);

    const existingTaskIds = await findRecordedTaskIdsTx(
      tx,
      convId,
      pendingTasks.map((t) => t.id),
    );
    const recentTail = await tailTurns(tx, convId, 4, TURNS_STORAGE_TABLE);
    const appended: TimelineTurn[] = [];

    let recovered = 0;
    let nextSession: string | null = null;
    for (const t of [...pendingTasks].reverse()) {
      if (existingTaskIds.has(t.id)) continue;
      const pl = (t.payload && typeof t.payload === "object" ? t.payload : {}) as Record<string, unknown>;
      const prompt = String(pl.user_question || pl.prompt || pl.command || "").trim();
      const answer = extractRealAssistantContent(t.stdout, Array.isArray(t.events) ? t.events : []) || t.error || `任务状态：${t.status}`;
      const startIso = pgToIso(t.dispatchedAt || t.createdAt) || new Date().toISOString();
      const endIso = pgToIso(t.finishedAt) || new Date().toISOString();
      const durMs = Math.max(0, Date.parse(endIso) - Date.parse(startIso));
      const { toolCall, thinking } = buildToolCallFromDeviceTask(t);
      const compactedCall = compactToolCallForStorage(toolCall);
      const tailWindow = [...recentTail, ...appended].slice(-4);
      if (prompt && !tailWindow.some((x) => x.role === "user" && x.content.trim() === prompt)) {
        appended.push({ role: "user", content: prompt, created_at: startIso, task_id: t.id });
      }
      appended.push({
        role: "assistant",
        content: answer,
        started_at: startIso,
        created_at: endIso,
        ...(Number.isFinite(durMs) ? { duration_ms: durMs } : {}),
        ...(thinking ? { thinking } : {}),
        toolCalls: [compactedCall],
        task_id: t.id,
        ...(t.sessionId ? { agent_session_id: t.sessionId } : {}),
        ...(typeof pl.model === "string" && pl.model ? { model: pl.model } : {}),
        execution_mode: typeof pl.execution_mode === "string" ? pl.execution_mode : typeof pl.binary === "string" ? pl.binary : t.action,
      });
      if (t.sessionId) nextSession = t.sessionId;
      existingTaskIds.add(t.id);
      recovered++;
    }

    const nextCfg: Record<string, unknown> = {
      ...latestCfg,
      _checked_task_ids: mergeCheckedTaskIds(
        latestCfg._checked_task_ids,
        pendingTasks.map((t) => t.id),
      ),
    };
    if (recovered > 0) {
      if (nextSession) {
        nextCfg.session_id = nextSession;
        nextCfg.agent_session_id = nextSession;
      }
      await appendTurnRowsTx(tx, convId, appended, { config: withoutNul(nextCfg) });
    } else {
      await tx.update(askConversations).set({ config: withoutNul(nextCfg) }).where(eq(askConversations.id, convId));
    }
    return recovered;
  });
}

export async function recoverFinishedTaskHook(db: Db, taskId: string, watched: boolean): Promise<void> {
  if (watched) return;
  const tid = normalizeUuid(taskId);
  if (!tid) return;
  const [task] = await db.select({ payload: deviceTasks.payload }).from(deviceTasks).where(eq(deviceTasks.id, tid)).limit(1);
  const pl = (task?.payload && typeof task.payload === "object" ? task.payload : {}) as Record<string, unknown>;
  const convId = normalizeUuid(typeof pl.conversation_id === "string" ? pl.conversation_id : null);
  if (convId) await recoverOrphanedTasksForConv(db, convId);
}
