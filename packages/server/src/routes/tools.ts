// /api/tools: AI tools and their files, optionally for one device (api/tools.py); /api/public/stats.
import { and, count, countDistinct, desc, eq, ilike, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { Hono } from "hono";

import { currentUser } from "../auth/current-user";
import { cacheGet, cacheSet, l1Set } from "../cache";
import type { AppEnv } from "../context";
import type { Db } from "../db/client";
import { conversationMessages, documents, machines, projects, tools } from "../db/pulled/schema";
import { queryInt, queryOptionalInt } from "../http";
import { logServerDiagIfUnexpected } from "../diag-log";
import { pgToIso } from "../pytime";
import { documentHappenedAt } from "../services/ask-retrieval";
import { machineFilter, userMachineIds } from "../services/visibility";

export const toolRoutes = new Hono<AppEnv>();
export const publicRoutes = new Hono<AppEnv>();

const TOOL_DISPLAY_NAMES: Record<string, string> = {
  claude_code: "Claude Code", openclaw: "OpenClaw", codex: "Codex", antigravity: "Antigravity", workbuddy: "WorkBuddy",
  obsidian: "Obsidian", cursor: "Cursor", gemini: "Gemini CLI", opencode: "OpenCode", kiro: "Kiro", copilot: "Copilot CLI",
  windsurf: "Windsurf", vscode: "VS Code", hermes: "Hermes", alma: "Alma", workspace: "本地项目",
};

const ofDevice = (db: Parameters<typeof userMachineIds>[0], deviceId: string) =>
  inArray(documents.machineId, db.select({ id: machines.id }).from(machines).where(eq(machines.collectorTokenHash, deviceId)));

const summary = (
  t: typeof tools.$inferSelect,
  totalFiles: number,
  totalSize: number,
  categories: Record<string, number>,
) => ({
  id: t.id,
  display_name: t.displayName,
  icon: t.icon,
  total_files: totalFiles,
  total_size_bytes: totalSize,
  last_sync_at: pgToIso(t.lastSyncAt),
  categories,
});

toolRoutes.get("/", async (c) => {
  const { db, settings } = c.var.deps;
  const redis = c.var.deps.redis();
  const user = await currentUser(c);
  const deviceId = c.req.query("device_id") || null;
  const key = `tools:list:${user.id}:${deviceId || "all"}`;
  const cached = await cacheGet(redis, key);
  if (cached != null) return c.json(cached);

  const mids = await userMachineIds(db, user, settings);
  const conds = [deviceId ? ofDevice(db, deviceId) : undefined, machineFilter(mids, documents.machineId)].filter(
    (cond): cond is SQL => Boolean(cond),
  );
  const [all, catRows] = await Promise.all([
    db.select().from(tools).orderBy(tools.displayName),
    db
      .select({ tool: documents.toolId, category: documents.category, n: count() })
      .from(documents)
      .where(conds.length ? and(...conds) : undefined)
      .groupBy(documents.toolId, documents.category),
  ]);
  const counts = new Map<string, number>();
  const categoriesByTool = new Map<string, Record<string, number>>();
  for (const r of catRows) {
    if (!r.tool) continue;
    const n = Number(r.n ?? 0);
    counts.set(r.tool, (counts.get(r.tool) ?? 0) + n);
    if (r.category) {
      let cats = categoriesByTool.get(r.tool);
      if (!cats) {
        cats = {};
        categoriesByTool.set(r.tool, cats);
      }
      cats[r.category] = (cats[r.category] ?? 0) + n;
    }
  }
  let res;
  if (!deviceId && mids === null) {
    res = all.map((t) => summary(t, t.totalFiles, t.totalSizeBytes, categoriesByTool.get(t.id) ?? {}));
  } else {
    res = all
      .filter((t) => counts.has(t.id))
      .map((t) => summary(t, counts.get(t.id)!, 0, categoriesByTool.get(t.id) ?? {}));
  }
  await cacheSet(redis, key, res, 30);
  return c.json(res);
});

toolRoutes.get("/:toolId", async (c) => {
  const { db, settings } = c.var.deps;
  const user = await currentUser(c);
  const toolId = c.req.param("toolId");
  const deviceId = c.req.query("device_id") || null;
  const mids = await userMachineIds(db, user, settings);
  const [tool] = await db.select().from(tools).where(eq(tools.id, toolId)).limit(1);
  if (!tool) {
    return c.json({ id: toolId, display_name: TOOL_DISPLAY_NAMES[toolId] ?? toolId, total_files: 0, total_size_bytes: 0, last_sync_at: null, categories: {} });
  }
  const rows = await db
    .select({ category: documents.category, n: count() })
    .from(documents)
    .where(and(eq(documents.toolId, toolId), deviceId ? ofDevice(db, deviceId) : undefined, machineFilter(mids, documents.machineId)))
    .groupBy(documents.category);
  const categories = Object.fromEntries(rows.map((r) => [r.category, Number(r.n)]));
  const total = rows.reduce((s, r) => s + Number(r.n), 0);
  return c.json({
    id: tool.id,
    display_name: tool.displayName,
    total_files: deviceId || mids !== null ? total : tool.totalFiles,
    total_size_bytes: tool.totalSizeBytes,
    last_sync_at: pgToIso(tool.lastSyncAt),
    categories,
  });
});

toolRoutes.get("/:toolId/files", async (c) => {
  const { db, settings } = c.var.deps;
  const user = await currentUser(c);
  const offset = queryInt(c, "offset", 0, { ge: 0, le: 100_000 });
  const limit = queryInt(c, "limit", 50, { ge: 1, le: 500 });
  const days = queryOptionalInt(c, "days", { ge: 1, le: 3650 });
  const projectRaw = (c.req.query("project") || "").trim();
  const toolId = c.req.param("toolId");
  const category = c.req.query("category") || null;
  const deviceId = c.req.query("device_id") || null;
  const mids = await userMachineIds(db, user, settings);

  const conds: (SQL | undefined)[] = [
    eq(documents.toolId, toolId),
    category ? eq(documents.category, category) : undefined,
    deviceId ? ofDevice(db, deviceId) : undefined,
    machineFilter(mids, documents.machineId),
  ];
  if (days !== null) {
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
    conds.push(sql`coalesce(${documents.sourceModifiedAt}, ${documents.syncedAt}) >= ${cutoff}::timestamptz`);
  }
  if (projectRaw) {
    const escaped = projectRaw.replace(/[%_\\]/g, (ch) => `\\${ch}`);
    const pat = `%${escaped}%`;
    const matchedProjects = db
      .select({ id: projects.id })
      .from(projects)
      .where(or(ilike(projects.title, pat), ilike(projects.slug, pat)));
    conds.push(
      or(
        inArray(documents.projectId, matchedProjects),
        ilike(documents.relativePath, pat),
        ilike(documents.title, pat),
      ),
    );
  }

  const docs = await db
    .select({
      id: documents.id,
      relativePath: documents.relativePath,
      category: documents.category,
      contentType: documents.contentType,
      title: documents.title,
      fileSizeBytes: documents.fileSizeBytes,
      syncedAt: documents.syncedAt,
      sourceModifiedAt: documents.sourceModifiedAt,
      aiSummary: documents.aiSummary,
      machineId: documents.machineId,
    })
    .from(documents)
    .where(and(...conds))
    .orderBy(desc(documents.syncedAt))
    .offset(offset)
    .limit(limit);
  const ids = [...new Set(docs.map((d) => d.machineId).filter((x): x is string => !!x))];
  const names = new Map<string, string>();
  if (ids.length) for (const m of await db.select({ id: machines.id, name: machines.name }).from(machines).where(inArray(machines.id, ids))) names.set(m.id, m.name);
  return c.json(
    docs.map((d) => ({
      id: d.id,
      relative_path: d.relativePath,
      category: d.category,
      content_type: d.contentType,
      title: d.title,
      file_size_bytes: d.fileSizeBytes,
      synced_at: pgToIso(d.syncedAt),
      happened_at: documentHappenedAt(d),
      ai_summary: d.aiSummary,
      device_name: d.machineId ? (names.get(d.machineId) ?? null) : null,
    })),
  );
});

export const PUBLIC_STATS_CACHE_KEY = "public:stats:v1";
export const PUBLIC_STATS_CACHE_TTL_SEC = 60;
export const PUBLIC_STATS_RELTUPLES_THRESHOLD = 10_000;

interface PublicStatsPayload {
  total_documents: number;
  total_messages: number;
  total_devices: number;
  total_tools: number;
}

const inFlightPublicStats = new WeakMap<object, Promise<PublicStatsPayload>>();

async function estimateConversationMessagesCount(db: Db): Promise<number> {
  if (typeof db.execute === "function") {
    try {
      const raw = await db.execute(
        sql`SELECT reltuples::bigint AS est FROM pg_class WHERE oid = to_regclass('public.conversation_messages')`,
      );
      const rows = Array.isArray(raw)
        ? raw
        : Array.isArray((raw as { rows?: unknown[] } | null)?.rows)
          ? (raw as { rows: unknown[] }).rows
          : [];
      const first = rows[0] as { est?: unknown } | undefined;
      const est = first?.est !== undefined && first?.est !== null ? Number(first.est) : Number.NaN;
      if (Number.isFinite(est) && est > PUBLIC_STATS_RELTUPLES_THRESHOLD) {
        return Math.trunc(est);
      }
    } catch (err) {
      logServerDiagIfUnexpected("public.stats.reltuples", err);
    }
  }
  const [msgs] = await db.select({ n: count(conversationMessages.id) }).from(conversationMessages);
  return Number(msgs?.n ?? 0);
}

publicRoutes.get("/stats", async (c) => {
  const { db } = c.var.deps;
  const redis = c.var.deps.redis();

  const cached = (await cacheGet(redis, PUBLIC_STATS_CACHE_KEY, PUBLIC_STATS_CACHE_TTL_SEC)) as PublicStatsPayload | null;
  if (cached && typeof cached === "object") return c.json(cached);

  const dbKey = db as unknown as object;
  let pending = inFlightPublicStats.get(dbKey);
  if (!pending) {
    pending = (async (): Promise<PublicStatsPayload> => {
      const [[docStats], totalMessages, [devices]] = await Promise.all([
        db
          .select({ totalDocs: count(documents.id), totalTools: countDistinct(documents.toolId) })
          .from(documents)
          .where(ne(documents.toolId, "system")),
        estimateConversationMessagesCount(db),
        db.select({ n: count(machines.id) }).from(machines).where(isNull(machines.mergedInto)),
      ]);
      const payload: PublicStatsPayload = {
        total_documents: Number(docStats?.totalDocs ?? 0),
        total_messages: totalMessages,
        total_devices: Number(devices?.n ?? 0),
        total_tools: Number(docStats?.totalTools ?? 0),
      };
      await cacheSet(redis, PUBLIC_STATS_CACHE_KEY, payload, PUBLIC_STATS_CACHE_TTL_SEC);
      if (redis) {
        l1Set(PUBLIC_STATS_CACHE_KEY, payload, PUBLIC_STATS_CACHE_TTL_SEC);
      }
      return payload;
    })().finally(() => {
      if (inFlightPublicStats.get(dbKey) === pending) {
        inFlightPublicStats.delete(dbKey);
      }
    });
    inFlightPublicStats.set(dbKey, pending);
  }

  return c.json(await pending);
});
