// /api/daily: browse daily activity, messages and AI summaries (server/server/api/daily.py).
import { randomUUID } from "node:crypto";

import { and, asc, count, desc, eq, gte, inArray, isNull, lt, lte, ne, notLike, or, sql, type SQL } from "drizzle-orm";
import { Hono } from "hono";

import { currentUser, type UserRow } from "../auth/current-user";
import { cacheDeletePrefix, cacheGet, cacheSet } from "../cache";
import { dailyDatesKey, dailyDetailKey, dailyDetailPrefix } from "../services/cache-keys";
import type { AppEnv, Deps } from "../context";
import { withoutNul } from "../db/client";
import { conversationMessages, dailySummaries, documents, tokenUsageEvents } from "../db/pulled/schema";
import { HttpError, queryInt } from "../http";
import { pgToIso, pyDateFromIso } from "../pytime";
import * as rateLimit from "../rate-limit";
import { generateDailySummaryFromDigests } from "../services/ai-summary";
import { CHAT_MESSAGE_SQL } from "../services/pulse";
import { seesAll, userMachineIds } from "../services/visibility";

export const dailyRoutes = new Hono<AppEnv>();

/**
 * Shared document-level filter aligned across calendar (/api/daily), single-day detail (/api/daily/:date),
 * daily message stream, and AI daily summaries:
 * - excludes system internal docs
 * - excludes tool_id = 'memento' duplicate Ask wrappers
 * - excludes Claude/agent subagent transcripts (%/subagents/%)
 * - excludes Codex Desktop external-import sessions (tagged in metadata.is_external_import without scanning TOAST)
 */
export const DAILY_DOCUMENT_FILTER_SQL = and(
  ne(documents.toolId, "system"),
  ne(documents.toolId, "memento"),
  notLike(documents.relativePath, "%/subagents/%"),
  sql`coalesce((${documents.metadata}->>'is_external_import')::boolean, false) = false`,
);

function tokenVisibilityCondition(user: UserRow, mids: string[] | null): SQL | undefined {
  if (mids === null) return undefined;
  if (mids.length > 0) {
    return or(eq(tokenUsageEvents.userId, user.id), inArray(tokenUsageEvents.machineId, mids));
  }
  return eq(tokenUsageEvents.userId, user.id);
}

function toSafeNum(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function clampTzOffset(raw: number): number {
  return Math.max(-840, Math.min(840, raw));
}

function dayBoundsUtc(dateIso: string, tzOffset: number): [string, string] {
  // tzOffset: JS getTimezoneOffset() (e.g. -480 for UTC+8) -> local = UTC - tzOffset min -> UTC = local + tzOffset min
  const [y, m, d] = dateIso.split("-").map(Number) as [number, number, number];
  const shiftMs = clampTzOffset(tzOffset) * 60_000;
  const start = new Date(Date.UTC(y, m - 1, d) + shiftMs);
  const end = new Date(Date.UTC(y, m - 1, d + 1) + shiftMs);
  return [start.toISOString(), end.toISOString()];
}

export async function getDailyData(
  deps: Deps,
  user: UserRow,
  dateStr: string,
  tzOffset: number,
  asOfIso?: string | null,
) {
  const { db, settings } = deps;
  const redis = deps.redis();
  const asOfKey = asOfIso || "live";
  const cacheKey = dailyDetailKey(user.id, dateStr, tzOffset, asOfKey);
  const cached = await cacheGet(redis, cacheKey);
  if (cached != null) return cached;

  const targetDate = pyDateFromIso(dateStr);
  if (!targetDate || dateStr.length !== 10) {
    throw new HttpError(400, "Invalid date format, use YYYY-MM-DD");
  }

  const mids = await userMachineIds(db, user, settings);
  const [dayStart, dayEnd] = dayBoundsUtc(targetDate, tzOffset);
  const tokenVisCond = tokenVisibilityCondition(user, mids);

  const msgConds: (SQL | undefined)[] = [
    gte(conversationMessages.timestamp, dayStart),
    lt(conversationMessages.timestamp, dayEnd),
    CHAT_MESSAGE_SQL,
    DAILY_DOCUMENT_FILTER_SQL,
    mids !== null ? (mids.length ? inArray(documents.machineId, mids) : sql`false`) : undefined,
    asOfIso ? lte(conversationMessages.timestamp, asOfIso) : undefined,
  ];

  const sumConds: (SQL | undefined)[] = [
    eq(dailySummaries.summaryDate, targetDate),
    !seesAll(user, settings) ? eq(dailySummaries.userId, user.id) : undefined,
    asOfIso ? lte(dailySummaries.createdAt, asOfIso) : undefined,
  ];

  const tokConds: (SQL | undefined)[] = [
    gte(tokenUsageEvents.occurredAt, dayStart),
    lt(tokenUsageEvents.occurredAt, dayEnd),
    tokenVisCond,
    asOfIso ? lte(tokenUsageEvents.occurredAt, asOfIso) : undefined,
  ];

  const [msgRows, summaries, tokenRows] = await Promise.all([
    db
      .select({
        docId: documents.id,
        toolId: documents.toolId,
        title: documents.title,
        relPath: documents.relativePath,
        contentType: documents.contentType,
        role: conversationMessages.role,
        cnt: count(),
      })
      .from(conversationMessages)
      .innerJoin(documents, eq(conversationMessages.documentId, documents.id))
      .where(and(...msgConds))
      .groupBy(documents.id, documents.toolId, documents.title, documents.relativePath, documents.contentType, conversationMessages.role),
    db.select().from(dailySummaries).where(and(...sumConds)),
    db
      .select({
        toolId: tokenUsageEvents.toolId,
        model: tokenUsageEvents.model,
        totalTokens: sql<string>`coalesce(sum(${tokenUsageEvents.totalTokens}), 0)::text`,
        inputTokens: sql<string>`coalesce(sum(${tokenUsageEvents.inputTokens}), 0)::text`,
        cacheReadTokens: sql<string>`coalesce(sum(${tokenUsageEvents.cacheReadTokens}), 0)::text`,
        cacheWriteTokens: sql<string>`coalesce(sum(${tokenUsageEvents.cacheWriteTokens}), 0)::text`,
        outputTokens: sql<string>`coalesce(sum(${tokenUsageEvents.outputTokens}), 0)::text`,
        calls: count(),
      })
      .from(tokenUsageEvents)
      .where(and(...tokConds))
      .groupBy(tokenUsageEvents.toolId, tokenUsageEvents.model),
  ]);

  const convMap = new Map<
    string,
    { id: string; tool_id: string; title: string; user_messages: number; assistant_messages: number; content_type: string }
  >();
  for (const r of msgRows) {
    let entry = convMap.get(r.docId);
    if (!entry) {
      entry = {
        id: r.docId,
        tool_id: r.toolId,
        title: r.title || r.relPath,
        user_messages: 0,
        assistant_messages: 0,
        content_type: r.contentType,
      };
      convMap.set(r.docId, entry);
    }
    const n = Number(r.cnt);
    if (r.role === "user") entry.user_messages += n;
    else if (r.role === "assistant") entry.assistant_messages += n;
  }

  const toolStats: Record<string, number> = {};
  const conversations = [...convMap.values()];
  for (const conv of conversations) {
    toolStats[conv.tool_id] = (toolStats[conv.tool_id] ?? 0) + conv.user_messages + conv.assistant_messages;
  }
  conversations.sort((a, b) => b.user_messages - a.user_messages);
  const totalMessages = conversations.reduce((s, x) => s + x.user_messages + x.assistant_messages, 0);

  const byTool: Record<
    string,
    { total_tokens: number; input_tokens: number; cache_read_tokens: number; cache_write_tokens: number; output_tokens: number; calls: number }
  > = {};
  const byModel: Array<{ model: string; tool_id: string; total_tokens: number; calls: number }> = [];
  let tokTotal = 0;
  let tokInput = 0;
  let tokCacheRead = 0;
  let tokCacheWrite = 0;
  let tokOutput = 0;
  let tokCalls = 0;

  for (const tr of tokenRows) {
    const tTotal = toSafeNum(tr.totalTokens);
    const tIn = toSafeNum(tr.inputTokens);
    const tCr = toSafeNum(tr.cacheReadTokens);
    const tCw = toSafeNum(tr.cacheWriteTokens);
    const tOut = toSafeNum(tr.outputTokens);
    const tCalls = toSafeNum(tr.calls);
    if (tTotal <= 0) continue;

    tokTotal += tTotal;
    tokInput += tIn;
    tokCacheRead += tCr;
    tokCacheWrite += tCw;
    tokOutput += tOut;
    tokCalls += tCalls;

    const existing = byTool[tr.toolId] ?? {
      total_tokens: 0,
      input_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: 0,
      calls: 0,
    };
    existing.total_tokens += tTotal;
    existing.input_tokens += tIn;
    existing.cache_read_tokens += tCr;
    existing.cache_write_tokens += tCw;
    existing.output_tokens += tOut;
    existing.calls += tCalls;
    byTool[tr.toolId] = existing;

    if (tr.model) {
      byModel.push({ model: tr.model, tool_id: tr.toolId, total_tokens: tTotal, calls: tCalls });
    }
  }
  byModel.sort((a, b) => b.total_tokens - a.total_tokens);

  const payload = {
    date: dateStr,
    total_messages: totalMessages,
    token_usage: {
      total_tokens: tokTotal,
      input_tokens: tokInput,
      cache_read_tokens: tokCacheRead,
      cache_write_tokens: tokCacheWrite,
      output_tokens: tokOutput,
      calls: tokCalls,
      by_tool: byTool,
      by_model: byModel.slice(0, 10),
    },
    overview: {
      conversations,
      key_changes: [],
      tool_stats: toolStats,
    },
    summaries: summaries.map((s) => ({
      id: s.id,
      tool_id: s.toolId,
      title: s.title,
      summary: s.summary,
      highlights: s.highlights,
    })),
  };
  await cacheSet(redis, cacheKey, payload, 60);
  return payload;
}

dailyRoutes.get("/", async (c) => {
  const { db, settings } = c.var.deps;
  const redis = c.var.deps.redis();
  const user = await currentUser(c);
  const days = queryInt(c, "days", 365, { ge: 1, le: 7300 });
  const tzOffset = clampTzOffset(queryInt(c, "tz_offset", 0));

  const cacheKey = dailyDatesKey(user.id, days, tzOffset);
  const cached = await cacheGet(redis, cacheKey);
  if (cached != null) return c.json(cached);

  const mids = await userMachineIds(db, user, settings);
  const cutoffIso = new Date(Date.now() - days * 86400_000).toISOString();
  const shiftMinutes = -tzOffset;
  const msgDayExpr = sql<string>`CAST((${conversationMessages.timestamp} + make_interval(mins => ${shiftMinutes})) AS date)::text`;
  const tokDayExpr = sql<string>`CAST((${tokenUsageEvents.occurredAt} + make_interval(mins => ${shiftMinutes})) AS date)::text`;
  const tokenVisCond = tokenVisibilityCondition(user, mids);

  const [msgRows, tokRows] = await Promise.all([
    mids !== null && !mids.length
      ? Promise.resolve([] as { day: string; total: number; tools: string[] }[])
      : db
          .select({
            day: msgDayExpr.as("day"),
            total: count(),
            tools: sql<string[]>`array_agg(DISTINCT ${documents.toolId})`,
          })
          .from(conversationMessages)
          .innerJoin(documents, eq(conversationMessages.documentId, documents.id))
          .where(
            and(
              gte(conversationMessages.timestamp, cutoffIso),
              CHAT_MESSAGE_SQL,
              DAILY_DOCUMENT_FILTER_SQL,
              mids !== null ? inArray(documents.machineId, mids) : undefined,
            ),
          )
          .groupBy(sql.raw("day"))
          .orderBy(sql.raw("day DESC")),
    db
      .select({
        day: tokDayExpr.as("day"),
        totalTokens: sql<string>`coalesce(sum(${tokenUsageEvents.totalTokens}), 0)::text`,
        inputTokens: sql<string>`coalesce(sum(${tokenUsageEvents.inputTokens}), 0)::text`,
        cacheReadTokens: sql<string>`coalesce(sum(${tokenUsageEvents.cacheReadTokens}), 0)::text`,
        cacheWriteTokens: sql<string>`coalesce(sum(${tokenUsageEvents.cacheWriteTokens}), 0)::text`,
        outputTokens: sql<string>`coalesce(sum(${tokenUsageEvents.outputTokens}), 0)::text`,
        calls: count(),
        tools: sql<string[]>`array_agg(DISTINCT ${tokenUsageEvents.toolId})`,
      })
      .from(tokenUsageEvents)
      .where(and(gte(tokenUsageEvents.occurredAt, cutoffIso), tokenVisCond))
      .groupBy(sql.raw("day"))
      .orderBy(sql.raw("day DESC")),
  ]);

  const byDay = new Map<
    string,
    {
      date: string;
      document_count: number;
      message_count: number;
      tools: Set<string>;
      tokens_total: number;
      tokens_input: number;
      tokens_cache_read: number;
      tokens_cache_write: number;
      tokens_output: number;
      token_calls: number;
    }
  >();

  for (const r of msgRows) {
    const cnt = Number(r.total);
    const toolsSet = new Set((Array.isArray(r.tools) ? r.tools : []).filter(Boolean));
    byDay.set(r.day, {
      date: r.day,
      document_count: cnt,
      message_count: cnt,
      tools: toolsSet,
      tokens_total: 0,
      tokens_input: 0,
      tokens_cache_read: 0,
      tokens_cache_write: 0,
      tokens_output: 0,
      token_calls: 0,
    });
  }

  for (const tr of tokRows) {
    const tTotal = toSafeNum(tr.totalTokens);
    if (tTotal <= 0) continue;
    let entry = byDay.get(tr.day);
    if (!entry) {
      entry = {
        date: tr.day,
        document_count: 0,
        message_count: 0,
        tools: new Set<string>(),
        tokens_total: 0,
        tokens_input: 0,
        tokens_cache_read: 0,
        tokens_cache_write: 0,
        tokens_output: 0,
        token_calls: 0,
      };
      byDay.set(tr.day, entry);
    }
    entry.tokens_total += tTotal;
    entry.tokens_input += toSafeNum(tr.inputTokens);
    entry.tokens_cache_read += toSafeNum(tr.cacheReadTokens);
    entry.tokens_cache_write += toSafeNum(tr.cacheWriteTokens);
    entry.tokens_output += toSafeNum(tr.outputTokens);
    entry.token_calls += toSafeNum(tr.calls);
    if (Array.isArray(tr.tools)) {
      for (const tid of tr.tools) {
        if (tid) entry.tools.add(tid);
      }
    }
  }

  const payload = [...byDay.values()]
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
    .map((e) => ({
      date: e.date,
      document_count: e.document_count,
      message_count: e.message_count,
      tools: [...e.tools].sort(),
      tokens_total: e.tokens_total,
      tokens_input: e.tokens_input,
      tokens_cache_read: e.tokens_cache_read,
      tokens_cache_write: e.tokens_cache_write,
      tokens_output: e.tokens_output,
      token_calls: e.token_calls,
    }));

  await cacheSet(redis, cacheKey, payload, 1800);
  return c.json(payload);
});

dailyRoutes.get("/:dateStr", async (c) => {
  const user = await currentUser(c);
  const tzOffset = clampTzOffset(queryInt(c, "tz_offset", 0));
  return c.json(await getDailyData(c.var.deps, user, c.req.param("dateStr"), tzOffset));
});

dailyRoutes.get("/:dateStr/messages", async (c) => {
  const { db, settings } = c.var.deps;
  const user = await currentUser(c);
  const dateStr = c.req.param("dateStr");
  const offset = queryInt(c, "offset", 0, { ge: 0, le: 100_000 });
  const limit = queryInt(c, "limit", 100, { ge: 1, le: 500 });
  const tzOffset = clampTzOffset(queryInt(c, "tz_offset", 0));

  const targetDate = pyDateFromIso(dateStr);
  if (!targetDate || dateStr.length !== 10) throw new HttpError(400, "Invalid date format");

  const mids = await userMachineIds(db, user, settings);
  const [dayStart, dayEnd] = dayBoundsUtc(targetDate, tzOffset);
  const where = and(
    gte(conversationMessages.timestamp, dayStart),
    lt(conversationMessages.timestamp, dayEnd),
    CHAT_MESSAGE_SQL,
    DAILY_DOCUMENT_FILTER_SQL,
    mids !== null ? (mids.length ? inArray(documents.machineId, mids) : sql`false`) : undefined,
  );

  const [[tot], rows] = await Promise.all([
    db
      .select({ n: count() })
      .from(conversationMessages)
      .innerJoin(documents, eq(conversationMessages.documentId, documents.id))
      .where(where),
    db
      .select({
        role: conversationMessages.role,
        content: conversationMessages.content,
        timestamp: conversationMessages.timestamp,
        toolId: documents.toolId,
        docTitle: documents.title,
      })
      .from(conversationMessages)
      .innerJoin(documents, eq(conversationMessages.documentId, documents.id))
      .where(where)
      .orderBy(asc(conversationMessages.timestamp), asc(conversationMessages.documentId), asc(conversationMessages.lineNumber))
      .offset(offset)
      .limit(limit),
  ]);

  return c.json({
    date: dateStr,
    total: Number(tot?.n ?? 0),
    offset,
    limit,
    messages: rows.map((r) => ({
      role: r.role,
      content: r.content || "",
      timestamp: pgToIso(r.timestamp),
      tool_id: r.toolId,
      conversation_title: r.docTitle,
    })),
  });
});

dailyRoutes.get("/:dateStr/summary", async (c) => {
  const { db, settings } = c.var.deps;
  const user = await currentUser(c);
  const dateStr = c.req.param("dateStr");
  const targetDate = pyDateFromIso(dateStr);
  if (!targetDate || dateStr.length !== 10) throw new HttpError(400, "Invalid date format");

  const [summary] = await db
    .select()
    .from(dailySummaries)
    .where(and(eq(dailySummaries.summaryDate, targetDate), isNull(dailySummaries.toolId), eq(dailySummaries.userId, user.id)))
    .limit(1);
  if (!summary) throw new HttpError(404, "No summary for this date");

  const mids = await userMachineIds(db, user, settings);
  const [dayStart, dayEnd] = dayBoundsUtc(targetDate, -480); // CST UTC+8
  let newestTs: string | null = null;
  if (mids === null || mids.length) {
    const [row] = await db
      .select({ ts: conversationMessages.timestamp })
      .from(conversationMessages)
      .innerJoin(documents, eq(conversationMessages.documentId, documents.id))
      .where(
        and(
          gte(conversationMessages.timestamp, dayStart),
          lt(conversationMessages.timestamp, dayEnd),
          CHAT_MESSAGE_SQL,
          DAILY_DOCUMENT_FILTER_SQL,
          mids !== null ? inArray(documents.machineId, mids) : undefined,
        ),
      )
      .orderBy(desc(conversationMessages.timestamp))
      .limit(1);
    newestTs = row?.ts ?? null;
  }

  const newestIso = pgToIso(newestTs);
  const createdIso = pgToIso(summary.createdAt);
  const stale = Boolean(newestIso && createdIso && Date.parse(newestIso) > Date.parse(createdIso));

  return c.json({
    date: dateStr,
    title: summary.title,
    summary: summary.summary,
    highlights: summary.highlights,
    created_at: createdIso,
    stale,
    newest_message_at: newestIso,
  });
});

dailyRoutes.post("/:dateStr/generate-summary", async (c) => {
  const { db, settings } = c.var.deps;
  const redis = c.var.deps.redis();
  const user = await currentUser(c);
  const rlKey = `daily_generate_summary:user:${user.id}`;
  await rateLimit.check(redis, rlKey, 10);
  await rateLimit.hit(redis, rlKey, 60);
  const dateStr = c.req.param("dateStr");
  const targetDate = pyDateFromIso(dateStr);
  if (!targetDate || dateStr.length !== 10) throw new HttpError(400, "Invalid date format");

  const mids = await userMachineIds(db, user, settings);
  const [dayStart, dayEnd] = dayBoundsUtc(targetDate, -480); // CST UTC+8
  if (mids !== null && !mids.length) throw new HttpError(404, "No conversation messages on this date");

  const msgs = await db
    .select({
      docId: conversationMessages.documentId,
      role: conversationMessages.role,
      content: conversationMessages.content,
      toolId: documents.toolId,
      title: documents.title,
    })
    .from(conversationMessages)
    .innerJoin(documents, eq(conversationMessages.documentId, documents.id))
    .where(
      and(
        gte(conversationMessages.timestamp, dayStart),
        lt(conversationMessages.timestamp, dayEnd),
        CHAT_MESSAGE_SQL,
        DAILY_DOCUMENT_FILTER_SQL,
        mids !== null ? inArray(documents.machineId, mids) : undefined,
      ),
    )
    .orderBy(asc(conversationMessages.timestamp));

  if (!msgs.length) throw new HttpError(404, "No conversation messages on this date");

  const byDoc = new Map<string, typeof msgs>();
  const docMap = new Map<string, { toolId: string | null; title: string | null }>();
  for (const m of msgs) {
    const arr = byDoc.get(m.docId) ?? [];
    arr.push(m);
    byDoc.set(m.docId, arr);
    if (!docMap.has(m.docId)) {
      docMap.set(m.docId, { toolId: m.toolId, title: m.title });
    }
  }
  const docIds = [...byDoc.keys()];

  const convData = docIds.map((docId) => {
    const d = docMap.get(docId);
    const parts: string[] = [];
    for (const m of byDoc.get(docId)!) {
      const prefix = m.role === "user" ? "👤 用户" : "🤖 AI";
      const text = (m.content || "").slice(0, 800);
      if (text) parts.push(`${prefix}: ${text}`);
    }
    return {
      tool_id: d?.toolId || "unknown",
      title: d?.title || docId,
      digest: parts.join("\n"),
    };
  });

  const summaryText = await generateDailySummaryFromDigests(settings, redis, targetDate, convData, { user });
  if (!summaryText) throw new HttpError(500, "AI summary generation failed");

  const title = `AI 日报 - ${dateStr}`;
  const [existing] = await db
    .select()
    .from(dailySummaries)
    .where(and(eq(dailySummaries.summaryDate, targetDate), isNull(dailySummaries.toolId), eq(dailySummaries.userId, user.id)))
    .limit(1);

  if (existing) {
    await db
      .update(dailySummaries)
      .set({ title, summary: withoutNul(summaryText), updatedAt: sql`now()` as unknown as string })
      .where(eq(dailySummaries.id, existing.id));
  } else {
    await db.insert(dailySummaries).values(
      withoutNul({
        id: randomUUID(),
        userId: user.id,
        summaryDate: targetDate,
        toolId: null,
        title,
        summary: summaryText,
      }),
    );
  }
  await cacheDeletePrefix(redis, dailyDetailPrefix(user.id, dateStr));
  return c.json({ date: dateStr, title, summary: summaryText, status: "generated" });
});
