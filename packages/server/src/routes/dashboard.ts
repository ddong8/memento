// /api/dashboard: aggregated overview for the home page (server/server/api/dashboard.py).
import { and, count, countDistinct, desc, eq, gte, inArray, sql, type SQL } from "drizzle-orm";
import { Hono } from "hono";

import { currentUser } from "../auth/current-user";
import { cacheGet, cacheSet } from "../cache";
import type { AppEnv } from "../context";
import { conversationMessages, documents, machines, projects, tools } from "../db/pulled/schema";
import { queryInt } from "../http";
import { pgToIso } from "../pytime";
import { dashboardKey } from "../services/cache-keys";
import { listActiveMachinesCached } from "../services/device-cache";
import { machineFilter, userMachineIds } from "../services/visibility";

export const dashboardRoutes = new Hono<AppEnv>();

const ofDevice = (db: Parameters<typeof userMachineIds>[0], deviceId: string) =>
  inArray(documents.machineId, db.select({ id: machines.id }).from(machines).where(eq(machines.collectorTokenHash, deviceId)));

dashboardRoutes.get("/", async (c) => {
  const { db, settings } = c.var.deps;
  const redis = c.var.deps.redis();
  const user = await currentUser(c);
  const deviceId = c.req.query("device_id") || null;
  const tzOffset = Math.max(-840, Math.min(840, queryInt(c, "tz_offset", 0)));

  const cacheKey = dashboardKey(user.id, deviceId, tzOffset);
  const cached = await cacheGet(redis, cacheKey);
  if (cached != null) return c.json(cached);

  const mids = await userMachineIds(db, user, settings);
  const docFilters: (SQL | undefined)[] = [
    deviceId ? ofDevice(db, deviceId) : undefined,
    machineFilter(mids, documents.machineId),
  ];

  // tz_offset is JS getTimezoneOffset() (e.g. -480 for UTC+8)
  const shiftMinutes = -tzOffset;
  const shiftMs = shiftMinutes * 60_000;
  const nowMs = Date.now();
  const localNow = new Date(nowMs + shiftMs);
  const todayStartIso = new Date(
    Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate()) - shiftMs,
  ).toISOString();
  const cutoffIso = new Date(nowMs - 7 * 86400_000).toISOString();
  const dayExpr = sql<string>`CAST((${documents.syncedAt} + make_interval(mins => ${shiftMinutes})) AS date)::text`;

  // Stage 1: run all 7 independent aggregations in parallel (merged todayRows+todayAgg; daily derived from toolDailyRows)
  const [toolRecords, catAggRows, todayByToolRows, convosRows, toolDailyRows, machineRows, [totalAgg]] = await Promise.all([
    db.select().from(tools).orderBy(tools.displayName),
    db
      .select({ toolId: documents.toolId, category: documents.category, n: count() })
      .from(documents)
      .where(and(...docFilters))
      .groupBy(documents.toolId, documents.category),
    db
      .select({
        toolId: documents.toolId,
        total: count(),
        conversations: sql<number>`count(*) filter (where ${documents.category} = 'conversation')`,
      })
      .from(documents)
      .where(and(gte(documents.syncedAt, todayStartIso), ...docFilters))
      .groupBy(documents.toolId),
    db
      .select({
        id: documents.id,
        toolId: documents.toolId,
        title: documents.title,
        syncedAt: documents.syncedAt,
        projectId: documents.projectId,
        fileSizeBytes: documents.fileSizeBytes,
        projectTitle: projects.title,
      })
      .from(documents)
      .leftJoin(projects, eq(documents.projectId, projects.id))
      .where(and(eq(documents.category, "conversation"), ...docFilters))
      .orderBy(desc(documents.syncedAt))
      .limit(10),
    db
      .select({ toolId: documents.toolId, day: dayExpr.as("day"), n: count() })
      .from(documents)
      .where(and(gte(documents.syncedAt, cutoffIso), ...docFilters))
      .groupBy(documents.toolId, sql.raw("day"))
      .orderBy(sql.raw("day")),
    mids !== null && mids.length === 0
      ? Promise.resolve([])
      : listActiveMachinesCached(db).then((rows) => {
          const idSet = mids !== null ? new Set(mids) : null;
          return (idSet ? rows.filter((m) => idSet.has(m.id)) : rows)
            .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
            .slice(0, 10);
        }),
    db
      .select({
        totalDocs: count(),
        totalProjects: countDistinct(documents.projectId),
      })
      .from(documents)
      .where(and(...docFilters)),
  ]);

  // Stage 2: run both dependent count lookups in parallel
  const [msgRows, devRows] = await Promise.all([
    convosRows.length
      ? db
          .select({ docId: conversationMessages.documentId, n: count() })
          .from(conversationMessages)
          .where(inArray(conversationMessages.documentId, convosRows.map((r) => r.id)))
          .groupBy(conversationMessages.documentId)
      : Promise.resolve([] as { docId: string; n: number }[]),
    machineRows.length
      ? db
          .select({ machineId: documents.machineId, n: count() })
          .from(documents)
          .where(inArray(documents.machineId, machineRows.map((m) => m.id)))
          .groupBy(documents.machineId)
      : Promise.resolve([] as { machineId: string | null; n: number }[]),
  ]);

  const categoriesByTool = new Map<string, Record<string, number>>();
  for (const r of catAggRows) {
    let map = categoriesByTool.get(r.toolId);
    if (!map) {
      map = {};
      categoriesByTool.set(r.toolId, map);
    }
    map[r.category] = Number(r.n);
  }
  const todayByTool = new Map<string, number>();
  let todayTotal = 0;
  let todayConversations = 0;
  for (const r of todayByToolRows) {
    const t = Number(r.total);
    todayByTool.set(r.toolId, t);
    todayTotal += t;
    todayConversations += Number(r.conversations);
  }

  const toolsOut = [];
  for (const t of toolRecords) {
    const categories = categoriesByTool.get(t.id) ?? {};
    const catEntries = Object.values(categories);
    if ((deviceId || mids !== null) && catEntries.length === 0) continue;
    toolsOut.push({
      id: t.id,
      display_name: t.displayName,
      total_files: deviceId || mids !== null ? catEntries.reduce((a, b) => a + b, 0) : t.totalFiles,
      last_sync_at: pgToIso(t.lastSyncAt),
      categories,
      today_count: todayByTool.get(t.id) ?? 0,
      conversation_count: categories.conversation ?? 0,
    });
  }

  const msgCounts = new Map(msgRows.map((r) => [r.docId, Number(r.n)]));
  const recentConversations = convosRows.map((r) => ({
    id: r.id,
    tool_id: r.toolId,
    title: r.title,
    synced_at: pgToIso(r.syncedAt),
    project_title: r.projectTitle ?? null,
    message_count: msgCounts.get(r.id) ?? 0,
  }));

  const dailyByDate = new Map<string, number>();
  const toolDaily: Record<string, { date: string; count: number }[]> = {};
  for (const r of toolDailyRows) {
    const cnt = Number(r.n);
    dailyByDate.set(r.day, (dailyByDate.get(r.day) ?? 0) + cnt);
    (toolDaily[r.toolId] ??= []).push({ date: r.day, count: cnt });
  }
  const daily = [...dailyByDate.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([date, cnt]) => ({ date, count: cnt }));

  const devCounts = new Map<string, number>();
  for (const r of devRows) if (r.machineId) devCounts.set(r.machineId, Number(r.n));

  const devicesOut = machineRows.map((m) => ({
    id: m.id,
    device_id: m.collectorTokenHash,
    name: m.name,
    last_heartbeat: pgToIso(m.lastHeartbeat),
    collector_version: m.collectorVersion,
    total_files: devCounts.get(m.id) ?? 0,
  }));

  const payload = {
    tools: toolsOut,
    recent_conversations: recentConversations,
    daily,
    tool_daily: toolDaily,
    devices: devicesOut,
    stats: {
      total_documents: Number(totalAgg?.totalDocs ?? 0),
      total_projects: Number(totalAgg?.totalProjects ?? 0),
      total_tools: toolsOut.length,
      total_devices: devicesOut.length,
      today_total: todayTotal,
      today_conversations: todayConversations,
    },
  };
  await cacheSet(redis, cacheKey, payload, 30);
  return c.json(payload);
});
