// All 21 scheduled jobs (replacing Celery Beat + Celery Workers in server/server/tasks/celery_app.py).
// Uses croner (Asia/Shanghai timezone) + cluster.holdLease so only one replica runs each tick,
// and in single-process desktop mode (no Redis) runs locally without locks.
import { pgMs } from "../pytime";
import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";

import { Cron } from "croner";
import { and, asc, desc, eq, gte, inArray, isNull, lt, notLike, sql } from "drizzle-orm";
import type { Redis } from "ioredis";

import { cacheDeletePrefix } from "../cache";
import { loadSettings, type Settings } from "../config";
import type { Db } from "../db/client";
import { formatErr, logErrorThrottled, logWarnThrottled } from "../lib/throttled-log";
import {
  accessLogs,
  conversationMessages,
  dailySummaries,
  deviceTasks,
  documents,
  documentSearch,
  evalRuns,
  todos,
  users,
} from "../db/pulled/schema";
import { generateDailySummaryFromDigests } from "./ai-summary";
import * as aiHealth from "./ai-health";
import { backfillAskConversationTurnsWithFastPath, resetAskTurnsBackfillCache } from "./ask-store";
import { cluster } from "./cluster";
import { mergeDue } from "./content-staging";
import { decayStalePendingTopics, learnFromCorrections, summarizeNewTopics, sweepAutoAcceptablePendingTopics } from "./correction-service";
import { runAllUsersNightlyDreaming } from "./dreaming-service";
import { embedPendingDocuments } from "./embedding";
import { applyRetrievalTuning, buildSet, needsNewSet, needsRollingRefresh, NoMaterial, recentRuns, regression as evalRegression, runEval } from "./eval-service";
import { deduplicateAndPruneGraph, extractKnowledgeFromDocument } from "./graph-service";
import { aiFailing, topReasons } from "./health-service";
import {
  extractLatestAiTitle,
  isJunkOrUuidTitle,
  parentSessionIdFromContent,
  safeDecodePbtxtString,
  titleFromUserMessages,
} from "./ingest-service";
import * as learningEval from "./learning-eval-service";
import { runCompaction } from "./memory-compaction";
import { wsManager } from "./ws-manager";
import { reconcile, sweepDormant } from "./memory-lifecycle";
import { backfillMemoryVectors } from "./memory-vectors";
import { auditDue } from "./message-audit";
import { metrics, persistMetricsSnapshot, type MetricAnomaly } from "./metrics";
import { notifyUser } from "./notify";
import { autoPublishProfileDraft, buildProfileDraft } from "./profile-draft";
import { getDraftProfile, getPublishedProfile, profileSaturation } from "./profile-read";
import { CHAT_MESSAGE_SQL } from "./pulse";
import { learnFromTasks, reviewSessions } from "./retrospective-service";
import { autoPromoteSkills } from "./skills";
import {
  abortStaleS3MultipartUploads,
  cleanupOrphanUploadedFiles,
  cleanupStaleLocalMultipartDirs,
  uploadBytes,
} from "./storage";
import { getRuntimeSystemSettings } from "./system-settings";
import { dueNow, learnTodos, reminderText } from "./todos";
import { tokenizeForIndex } from "./tokenize";
import { userMachineIds } from "./visibility";

export interface SchedulerDeps {
  db: Db;
  settings: Settings;
  redis: () => Redis | null;
}

export interface JobSpec {
  name: string;
  cron: string;
  leaseSeconds: number;
  perReplica?: boolean;
  /** Heavy batch maintenance job serialized by the in-process semaphore to cap DB pool & memory spikes. */
  heavy?: boolean;
  run: (deps: SchedulerDeps) => Promise<unknown>;
}

export interface HeavyJobLimiter {
  run<T>(fn: () => Promise<T>): Promise<T>;
  readonly active: number;
  readonly pending: number;
}

/** Lightweight FIFO async semaphore preventing heavy overnight jobs from piling up concurrently in one process. */
export function createHeavyJobLimiter(maxConcurrent = 1): HeavyJobLimiter {
  const cap = Math.max(1, Math.trunc(maxConcurrent));
  let activeCount = 0;
  const waiters: Array<() => void> = [];

  const acquire = async (): Promise<void> => {
    if (activeCount < cap) {
      activeCount++;
      return;
    }
    await new Promise<void>((resolve) => {
      waiters.push(() => {
        activeCount++;
        resolve();
      });
    });
  };

  const release = (): void => {
    activeCount = Math.max(0, activeCount - 1);
    const next = waiters.shift();
    if (next) next();
  };

  return {
    get active() {
      return activeCount;
    },
    get pending() {
      return waiters.length;
    },
    async run<T>(fn: () => Promise<T>): Promise<T> {
      await acquire();
      try {
        return await fn();
      } finally {
        release();
      }
    },
  };
}

export const heavyJobLimiter = createHeavyJobLimiter(1);
export { resetAskTurnsBackfillCache };

const PUSH_COOLDOWN = 3600;
const HEALTH_ALERT_COOLDOWN = 6 * 3600;
const BALANCE_ALERT_COOLDOWN = 24 * 3600;
const EVAL_EVERY_MS = (6 * 24 + 12) * 3600_000;
const TZ = "Asia/Shanghai";

async function activeUsers(db: Db) {
  return db.select().from(users).where(eq(users.status, "active"));
}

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

// 7) knowledge-retry (2,17,32,47 * * * *)
export async function runKnowledgeRetry(deps: SchedulerDeps): Promise<Record<string, number>> {
  const docs = await deps.db
    .select()
    .from(documents)
    .where(and(inArray(documents.knowledgeStatus, ["failed", "pending"]), lt(documents.knowledgeAttempts, 5)))
    .limit(8);
  let retried = 0;
  let recovered = 0;
  for (const doc of docs) {
    try {
      const n = await extractKnowledgeFromDocument(deps.db, deps.settings, deps.redis(), doc);
      retried++;
      if (n > 0) recovered++;
    } catch {
      /* continue */
    }
  }
  return { scanned: docs.length, retried, recovered };
}

// 8) weekly-db-backup (30 3 * * 0) — weekly-db-stats-snapshot: lightweight pg_stat_user_tables JSON.gz
// (table row/byte telemetry snapshot, NOT a full pg_dump; full offsite backups run separately via pg_dump cron).
export async function runWeeklyBackup(deps: SchedulerDeps): Promise<Record<string, unknown>> {
  const today = new Date().toISOString().slice(0, 10);
  const key = `backups/weekly/${today}.json.gz`;
  const rows = (await deps.db.execute(sql`
    SELECT
      relname AS name,
      coalesce(n_live_tup, 0)::bigint AS live_rows,
      coalesce(n_dead_tup, 0)::bigint AS dead_rows,
      pg_total_relation_size(relid)::bigint AS total_bytes
    FROM pg_stat_user_tables
    WHERE schemaname = 'public'
    ORDER BY relname
  `)) as unknown as { name: string; live_rows: string | number; dead_rows: string | number; total_bytes: string | number }[];

  const counts: Record<string, number> = {};
  const tableStats: Record<string, { live_rows: number; dead_rows: number; total_bytes: number }> = {};
  for (const r of rows) {
    if (!r.name || !/^[a-z_][a-z0-9_]*$/.test(r.name)) continue;
    const live = Number(r.live_rows ?? 0);
    counts[r.name] = live;
    tableStats[r.name] = {
      live_rows: live,
      dead_rows: Number(r.dead_rows ?? 0),
      total_bytes: Number(r.total_bytes ?? 0),
    };
  }
  const snapshot = {
    kind: "weekly-db-stats-snapshot",
    generated_at: new Date().toISOString(),
    counts,
    table_stats: tableStats,
  };
  const manifest = gzipSync(Buffer.from(JSON.stringify(snapshot), "utf8"));
  await uploadBytes(deps.settings, key, manifest, "application/gzip");
  console.log(`[scheduler] weekly-db-stats-snapshot uploaded: ${key} (${Object.keys(counts).length} tables)`);
  return { ok: true, kind: "weekly-db-stats-snapshot", key, tables: Object.keys(counts).length, counts };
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
        const [cRow] = await deps.db.select({ content: documents.content }).from(documents).where(eq(documents.id, r.id)).limit(1);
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
        const [cRow] = await deps.db.select({ content: documents.content }).from(documents).where(eq(documents.id, r.id)).limit(1);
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

// 22) storage-orphan-gc (45 3 * * *) — abort stale multipart uploads & delete unreferenced >24h uploaded media
export async function runStorageOrphanGc(deps: SchedulerDeps): Promise<Record<string, unknown>> {
  const [localMultipartCleaned, s3MultipartAborted, orphanFiles] = await Promise.all([
    cleanupStaleLocalMultipartDirs(deps.settings, 2 * 3600_000),
    abortStaleS3MultipartUploads(deps.settings, 2 * 3600_000),
    cleanupOrphanUploadedFiles(deps.db, deps.settings, 24 * 3600_000, 200, { redis: deps.redis() }),
  ]);
  return {
    local_multipart_cleaned: localMultipartCleaned,
    s3_multipart_aborted: s3MultipartAborted,
    orphan_files_scanned: orphanFiles.scanned,
    orphan_files_deleted: orphanFiles.deleted,
    orphan_files_skipped_by_ref_table: orphanFiles.skippedByRefTable,
    orphan_files_legacy_checked: orphanFiles.legacyChecked,
  };
}

// 23) ask-turns-backfill (*/5 * * * *) — gradually migrates legacy JSONB turns into `ask_conversation_turns`
// with a fast-path cache that skips repeated scans once consecutive empty runs confirm full migration.
export async function runAskTurnsBackfill(
  deps: SchedulerDeps,
  opts?: { batchSize?: number; nowMs?: number; skipWindowMs?: number; emptyStreakThreshold?: number },
): Promise<{ migrated: number; remaining: number; skipped?: boolean }> {
  return backfillAskConversationTurnsWithFastPath(deps.db, {
    batchSize: opts?.batchSize ?? 25,
    nowMs: opts?.nowMs,
    skipWindowMs: opts?.skipWindowMs,
    emptyStreakThreshold: opts?.emptyStreakThreshold,
  });
}

// 24) daily-table-retention (35 4 * * *) — trims heavy blobs on >30d terminal device_tasks,
// prunes >50 and >90d document_versions, and removes >30d metrics_snapshots rows.
export async function runDailyTableRetention(
  deps: SchedulerDeps,
  opts?: {
    taskDays?: number;
    versionKeepPerDoc?: number;
    versionDays?: number;
    metricsDays?: number;
    taskBatchSize?: number;
    versionBatchSize?: number;
    metricsBatchSize?: number;
    maxBatches?: number;
  },
): Promise<{ tasks_trimmed: number; document_versions_deleted: number; metrics_snapshots_deleted: number }> {
  const taskDays = Math.max(7, opts?.taskDays ?? 30);
  const versionKeepPerDoc = Math.max(10, opts?.versionKeepPerDoc ?? 50);
  const versionDays = Math.max(30, opts?.versionDays ?? 90);
  const metricsDays = Math.max(7, opts?.metricsDays ?? 30);
  const taskBatchSize = Math.max(10, opts?.taskBatchSize ?? 200);
  const versionBatchSize = Math.max(10, opts?.versionBatchSize ?? 500);
  const metricsBatchSize = Math.max(10, opts?.metricsBatchSize ?? 1000);
  const maxBatches = Math.max(1, opts?.maxBatches ?? 10);

  const nowMs = Date.now();
  const taskCutoffIso = new Date(nowMs - taskDays * 86400_000).toISOString();
  const verCutoffIso = new Date(nowMs - versionDays * 86400_000).toISOString();
  const metricsCutoffIso = new Date(nowMs - metricsDays * 86400_000).toISOString();

  let tasksTrimmed = 0;
  for (let i = 0; i < maxBatches; i++) {
    const trimmed = (await deps.db.execute(sql`
      WITH doomed AS (
        SELECT id FROM device_tasks
        WHERE status IN ('succeeded', 'failed', 'timeout', 'cancelled')
          AND coalesce(finished_at, created_at) < ${taskCutoffIso}::timestamptz
          AND (
            jsonb_array_length(coalesce(events, '[]'::jsonb)) > 0
            OR length(coalesce(stdout, '')) > 500
            OR length(coalesce(stderr, '')) > 500
            OR (payload ? 'system_prompt_append')
          )
        LIMIT ${taskBatchSize}
      )
      UPDATE device_tasks t
      SET
        events = '[]'::jsonb,
        stdout = CASE WHEN length(coalesce(t.stdout, '')) > 500 THEN left(t.stdout, 500) || '…[trimmed]' ELSE t.stdout END,
        stderr = CASE WHEN length(coalesce(t.stderr, '')) > 500 THEN left(t.stderr, 500) || '…[trimmed]' ELSE t.stderr END,
        payload = CASE WHEN t.payload ? 'system_prompt_append' THEN t.payload - 'system_prompt_append' ELSE t.payload END
      FROM doomed
      WHERE t.id = doomed.id
      RETURNING t.id
    `)) as unknown as { id: string }[];
    const count = Array.isArray(trimmed) ? trimmed.length : 0;
    tasksTrimmed += count;
    if (count < taskBatchSize) break;
  }

  let docVersionsDeleted = 0;
  for (let i = 0; i < maxBatches; i++) {
    const deleted = (await deps.db.execute(sql`
      WITH ranked AS (
        SELECT id,
               synced_at,
               row_number() OVER (PARTITION BY document_id ORDER BY synced_at DESC, id DESC) AS rn
        FROM document_versions
      ),
      doomed AS (
        SELECT id FROM ranked
        WHERE rn > ${versionKeepPerDoc}
          AND synced_at < ${verCutoffIso}::timestamptz
        LIMIT ${versionBatchSize}
      )
      DELETE FROM document_versions dv
      USING doomed
      WHERE dv.id = doomed.id
      RETURNING dv.id
    `)) as unknown as { id: string }[];
    const count = Array.isArray(deleted) ? deleted.length : 0;
    docVersionsDeleted += count;
    if (count < versionBatchSize) break;
  }

  let metricsSnapshotsDeleted = 0;
  for (let i = 0; i < maxBatches; i++) {
    const deleted = (await deps.db.execute(sql`
      WITH doomed AS (
        SELECT id FROM metrics_snapshots
        WHERE captured_at < ${metricsCutoffIso}::timestamptz
        LIMIT ${metricsBatchSize}
      )
      DELETE FROM metrics_snapshots ms
      USING doomed
      WHERE ms.id = doomed.id
      RETURNING ms.id
    `)) as unknown as { id: string }[];
    const count = Array.isArray(deleted) ? deleted.length : 0;
    metricsSnapshotsDeleted += count;
    if (count < metricsBatchSize) break;
  }

  return {
    tasks_trimmed: tasksTrimmed,
    document_versions_deleted: docVersionsDeleted,
    metrics_snapshots_deleted: metricsSnapshotsDeleted,
  };
}

// 10) health-check (5,35 * * * *)
export async function runHealthCheck(deps: SchedulerDeps): Promise<{ alerted: number; balance_alerted: number }> {
  const r = deps.redis();
  const admins = await deps.db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.status, "active"), inArray(users.role, ["owner", "admin"])));

  let alerted = 0;
  const lastHour = await aiHealth.summary(r, 1);
  if (aiFailing(lastHour) && (await aiHealth.claimAlert(r, "ai_failing", HEALTH_ALERT_COOLDOWN))) {
    const reasons = topReasons(lastHour);
    const body = `最近 1 小时 ${lastHour.calls.failed}/${lastHour.calls.total} 次 AI 调用失败${reasons ? `，主要原因：${reasons}` : ""}。在 Memento「设备 → 系统健康」查看详情。`;
    for (const a of admins) {
      if (await notifyUser(deps, a.id, "health", "Memento AI 调用异常", body, { url: "/profile?tab=health" })) alerted++;
    }
  }

  let balanceAlerted = 0;
  const aiCfg = !deps.settings.aiApiKey ? loadSettings() : deps.settings;
  const base = (aiCfg.aiBaseUrl || "").replace(/\/+$/, "");
  const key = (aiCfg.aiApiKey || "").trim();
  const runtimeCfg = await getRuntimeSystemSettings(deps.db, aiCfg, r);
  const threshold = runtimeCfg.ai_balance_alert;
  if (key && threshold > 0 && base.includes("api.deepseek.com")) {
    try {
      const resp = await fetch(`${base}/user/balance`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) });
      if (resp.ok) {
        const data = (await resp.json()) as { balance_infos?: { total_balance?: string; currency?: string }[] };
        const info = data.balance_infos?.[0];
        if (info) {
          const bal = Number(info.total_balance ?? 0);
          if (bal < threshold && (await aiHealth.claimAlert(r, "ai_balance_low", BALANCE_ALERT_COOLDOWN))) {
            const body = `DeepSeek 账户余额只剩 ${bal.toFixed(2)} ${info.currency || ""}（提醒线 ${threshold}），用完后问答、知识抽取、摘要都会失败，请尽快充值。`;
            for (const a of admins) {
              if (await notifyUser(deps, a.id, "health", "Memento AI 余额不足", body, { url: "/profile?tab=health" })) balanceAlerted++;
            }
          }
        }
      }
    } catch (err) {
      logWarnThrottled("scheduler:deepseek-balance", "DeepSeek balance check failed", { err: formatErr(err) });
    }
  }
  return { alerted, balance_alerted: balanceAlerted };
}

// 11) audit-retention (20 4 * * *)
export async function runAuditRetention(deps: SchedulerDeps) {
  const days = deps.settings.auditRetentionDays;
  if (!days || days <= 0) return { kept: "all" };
  const cutoffIso = new Date(Date.now() - days * 86400_000).toISOString();
  const removed = (await deps.db.delete(accessLogs).where(lt(accessLogs.createdAt, cutoffIso)).returning({ id: accessLogs.id })).length;
  return { removed, days };
}

// 12) close-stale-tasks (9,19,29,39,49,59 * * * *)
export function overdueTaskReason(
  t: { status: string; createdAt: string | null; dispatchedAt: string | null; timeoutSeconds: number | null },
  nowMs = Date.now(),
  opts?: { watched?: boolean },
): string | null {
  const graceMs = 3600_000;
  const openEndedMs = 24 * 3600_000;
  const createdMs = pgMs(t.createdAt) ?? nowMs;
  if (t.status === "queued") {
    return nowMs - createdMs > openEndedMs ? "设备一直没有领取这个任务（超过 24 小时），已由服务端结束" : null;
  }
  if (t.status === "still_running") {
    return nowMs - createdMs > openEndedMs ? "后台任务超过 24 小时没有新的回报，已由服务端结束跟踪" : null;
  }
  const startedMs = pgMs(t.dispatchedAt || t.createdAt) ?? nowMs;
  // Active tasks with a live watcher (directAgentStream / runOnDevice) use activity-based timeouts:
  // never prematurely reap them at timeout + 1h wall clock; only enforce the 24h absolute ceiling.
  if (opts?.watched) {
    const maxWallMs = Math.max(openEndedMs, t.timeoutSeconds && t.timeoutSeconds > 0 ? t.timeoutSeconds * 1000 + graceMs : openEndedMs);
    return nowMs - startedMs > maxWallMs ? "长任务已持续超过 24 小时上限，已由服务端结束跟踪" : null;
  }
  const budgetMs = t.timeoutSeconds && t.timeoutSeconds > 0 ? t.timeoutSeconds * 1000 : openEndedMs;
  if (nowMs - startedMs > budgetMs + graceMs) {
    return "超过超时时间仍未收到设备回报（设备可能已离线或重启），已由服务端结束";
  }
  return null;
}

export async function runCloseStaleTasks(deps: SchedulerDeps) {
  const nowMs = Date.now();
  const graceMs = 3600_000;
  const cutoffIso = new Date(nowMs - graceMs).toISOString();
  const openTasks = await deps.db
    .select()
    .from(deviceTasks)
    .where(and(inArray(deviceTasks.status, ["queued", "running", "still_running"]), isNull(deviceTasks.finishedAt), lt(deviceTasks.createdAt, cutoffIso)));
  let closed = 0;
  const nowIso = new Date(nowMs).toISOString();
  for (const t of openTasks) {
    const watched = t.status === "running" ? await wsManager.isWatched(t.id).catch(() => false) : false;
    const reason = overdueTaskReason(t, nowMs, { watched });
    if (!reason) continue;
    await deps.db
      .update(deviceTasks)
      .set({ status: "timeout", error: t.error ? `${t.error}\n${reason}` : reason, finishedAt: nowIso })
      .where(eq(deviceTasks.id, t.id));
    closed++;
  }
  return { open: openTasks.length, closed };
}

// 13) learn-corrections (*/10 * * * *)
export async function runLearnCorrections(deps: SchedulerDeps) {
  const allUsers = await activeUsers(deps.db);
  const totals = { events: 0, new_topics: 0 };
  for (const user of allUsers) {
    try {
      const res = await learnFromCorrections(deps.db, deps.settings, deps.redis(), user);
      totals.events += res.events;
      totals.new_topics += res.new_topics.length;
      if (res.auto_accepted.length && (await aiHealth.claimAlert(deps.redis(), `learned:auto:${user.id}`, PUSH_COOLDOWN))) {
        await notifyUser(
          deps,
          user.id,
          "learning",
          "Memento 已即时采纳新铁律",
          `${summarizeNewTopics(res.auto_accepted)}。该规则已自动同步写入常驻画像，后续所有交互和终端已即时生效。`,
        );
      } else if (res.new_topics.length && (await aiHealth.claimAlert(deps.redis(), `learned:${user.id}`, PUSH_COOLDOWN))) {
        const verb = res.backfill ? "从最近 30 天里找到" : "刚学到";
        await notifyUser(
          deps,
          user.id,
          "learning",
          `Memento ${verb}新的规矩`,
          `${summarizeNewTopics(res.new_topics)}。到「个人设置 → 常驻画像」确认后，各个 AI 工具下次同步就会用上。`,
        );
      }
    } catch {
      /* per-user isolate */
    }
  }
  return totals;
}

// 14) learn-todos (4,14,24,34,44,54 * * * *)
export async function runLearnTodos(deps: SchedulerDeps) {
  const allUsers = await activeUsers(deps.db);
  const totals = { created: 0, closed: 0 };
  for (const user of allUsers) {
    try {
      const res = await learnTodos(deps.db, deps.settings, deps.redis(), user);
      totals.created += res.created.length;
      totals.closed += res.closed;
    } catch {
      /* isolate */
    }
  }
  return totals;
}

// 15) review-sessions (20 2 * * *)
export async function runReviewSessions(deps: SchedulerDeps) {
  const allUsers = await activeUsers(deps.db);
  const out: Record<string, unknown> = {};
  for (const user of allUsers) {
    const run: Record<string, unknown> = { at: new Date().toISOString().replace("Z", "+00:00") };
    let sessions: Record<string, unknown>;
    try {
      sessions = await reviewSessions(deps.db, deps.settings, deps.redis(), user);
    } catch (e) {
      sessions = { error: ((e as Error).message || String(e)).slice(0, 200) };
    }
    let tasks: Record<string, unknown>;
    try {
      tasks = await learnFromTasks(deps.db, deps.settings, deps.redis(), user);
    } catch (e) {
      tasks = { error: ((e as Error).message || String(e)).slice(0, 200) };
    }
    let autoPromote: Record<string, unknown>;
    try {
      const promo = await autoPromoteSkills(deps.db, user);
      if (promo.auto_published.length || promo.auto_merged.length || promo.retired_stale > 0) {
        await cacheDeletePrefix(deps.redis(), `skills:${user.id}`).catch(() => {});
      }
      autoPromote = promo;
    } catch (e) {
      autoPromote = { error: ((e as Error).message || String(e)).slice(0, 200) };
    }
    run.sessions = sessions;
    run.tasks = tasks;
    run.auto_promote = autoPromote;
    await aiHealth.putJson(deps.redis(), `review_run:${user.id}`, run);
    const parts: string[] = [];
    const sNew = Array.isArray(sessions.skills_new) ? (sessions.skills_new as string[]) : [];
    const autoPub = Array.isArray(autoPromote.auto_published) ? (autoPromote.auto_published as string[]) : [];
    const autoMerged = Array.isArray(autoPromote.auto_merged) ? (autoPromote.auto_merged as string[]) : [];
    if (autoPub.length) parts.push(`自动发布 ${autoPub.length} 个高频技能（${autoPub.slice(0, 3).join("、")}）`);
    if (autoMerged.length) parts.push(`自动合并 ${autoMerged.length} 个技能改进`);
    if (sNew.length) parts.push(`${sNew.length} 个新技能待确认（${sNew.slice(0, 3).join("、")}）`);
    if (Number(sessions.skill_updates ?? 0) > 0) parts.push(`${sessions.skill_updates} 个技能有改进`);
    const pitfalls = Number(sessions.pitfalls_new ?? 0) + Number(tasks.pitfalls_new ?? 0);
    if (pitfalls > 0) parts.push(`记下 ${pitfalls} 个踩过的坑`);
    if (Number(sessions.todos_new ?? 0) > 0) parts.push(`${sessions.todos_new} 条没做完的事进了待办`);
    if (parts.length) {
      const base = (deps.settings.publicUrl || "").replace(/\/+$/, "");
      const url = base ? `${base}/memory?tab=skills` : "/memory?tab=skills";
      await notifyUser(deps, user.id, "learning", "Memento 昨晚的复盘", `复盘了 ${sessions.reviewed ?? 0} 个会话：${parts.join("；")}。到「记忆库 → 技能」确认。`, { url });
    }
    out[user.id] = run;
  }
  return out;
}

// 16) memory-lifecycle (10 4 * * *)
export async function runMemoryLifecycle(deps: SchedulerDeps) {
  const allUsers = await activeUsers(deps.db);
  const out: Record<string, unknown> = {};
  for (const user of allUsers) {
    const cursorKey = `reconcile_cursor:${user.id}`;
    const cursor = await aiHealth.getJson<string>(deps.redis(), cursorKey);
    const startedMs = Date.now();
    const sinceMs = cursor ? Date.parse(cursor) : null;
    let reconciled: unknown;
    try {
      reconciled = await reconcile(deps.db, deps.settings, deps.redis(), user, Number.isFinite(sinceMs) ? sinceMs : null);
      await aiHealth.putJson(deps.redis(), cursorKey, new Date(startedMs).toISOString(), 90 * 86400);
    } catch (e) {
      reconciled = { error: ((e as Error).message || String(e)).slice(0, 200) };
    }
    let dormant: unknown;
    try {
      dormant = await sweepDormant(deps.db, user);
    } catch (e) {
      dormant = { error: ((e as Error).message || String(e)).slice(0, 200) };
    }
    let decayedTopics: unknown;
    try {
      decayedTopics = await decayStalePendingTopics(deps.db, user);
    } catch (e) {
      decayedTopics = { error: ((e as Error).message || String(e)).slice(0, 200) };
    }
    let sweptCorrections: unknown;
    try {
      const promoted = await sweepAutoAcceptablePendingTopics(deps.db, user);
      sweptCorrections = { auto_accepted: promoted.map((t) => t.statement) };
    } catch (e) {
      sweptCorrections = { error: ((e as Error).message || String(e)).slice(0, 200) };
    }
    let graphHygiene: unknown;
    try {
      graphHygiene = await deduplicateAndPruneGraph(deps.db, user.id);
    } catch (e) {
      graphHygiene = { error: ((e as Error).message || String(e)).slice(0, 200) };
    }
    let profileCompact: unknown = null;
    try {
      const pub = await getPublishedProfile(deps.db, user);
      if (pub && profileSaturation(pub.content).saturated) {
        const draft = await getDraftProfile(deps.db, user);
        if (!draft) {
          const [, status] = await buildProfileDraft(deps.db, deps.settings, deps.redis(), user);
          profileCompact = { triggered: true, status };
        }
      }
      const autoPub = await autoPublishProfileDraft(deps.db, deps.redis(), user);
      if (autoPub.published) {
        profileCompact = { ...(profileCompact && typeof profileCompact === "object" ? (profileCompact as Record<string, unknown>) : {}), auto_published: autoPub };
        const base = (deps.settings.publicUrl || "").replace(/\/+$/, "");
        const url = base ? `${base}/memory` : "/memory";
        await notifyUser(
          deps,
          user.id,
          "learning",
          `Memento 已自动更新画像至 v${autoPub.version}`,
          `新草稿已通过完整性校验并自动发布（可在「认知大脑 → 个人画像」一键回退至 v${autoPub.previous_version ?? "上一版"}）。`,
          { url },
        );
      }
    } catch (e) {
      profileCompact = { error: ((e as Error).message || String(e)).slice(0, 200) };
    }
    const run = {
      at: new Date(startedMs).toISOString().replace("Z", "+00:00"),
      reconcile: reconciled,
      dormant,
      decayed_topics: decayedTopics,
      swept_corrections: sweptCorrections,
      graph_hygiene: graphHygiene,
      profile_compact: profileCompact,
    };
    await aiHealth.putJson(deps.redis(), `lifecycle_run:${user.id}`, run);
    out[user.id] = run;
  }
  return out;
}

// 18) remind-todos (5 9 * * *)
export async function runRemindTodos(deps: SchedulerDeps) {
  const allUsers = await activeUsers(deps.db);
  const nowIso = new Date().toISOString();
  let sent = 0;
  for (const user of allUsers) {
    const due = await dueNow(deps.db, user.id);
    const text = reminderText(due);
    const base = (deps.settings.publicUrl || "").replace(/\/+$/, "");
    const url = base ? `${base}/daily` : "/daily";
    if (text && (await notifyUser(deps, user.id, "todo", text[0], `${text[1]}\n打开「日报待办」查看。`, { url }))) {
      sent++;
      const ids = [...due.overdue, ...due.today].map((t) => t.id);
      if (ids.length) await deps.db.update(todos).set({ remindedAt: nowIso }).where(inArray(todos.id, ids));
    }
  }
  return { sent };
}

// 19) tsvector-backfill (25 4 * * *)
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
    for (const r of rows) {
      total++;
      const tsvInput = tokenizeForIndex(`${r.title || ""} ${r.content || ""}`);
      await deps.db
        .insert(documentSearch)
        .values({ documentId: String(r.id), contentTsv: sql`to_tsvector('simple', ${tsvInput})` as unknown as string })
        .onConflictDoNothing({ target: documentSearch.documentId });
      updated++;
    }
  }
  return { scanned: total, updated };
}

// 20) evaluate-retrieval (40 4 * * *)
export async function runEvaluateRetrieval(deps: SchedulerDeps) {
  const nowMs = Date.now();
  const out: Record<string, unknown> = {};
  for (const user of await activeUsers(deps.db)) {
    const [last] = await deps.db
      .select({ createdAt: evalRuns.createdAt })
      .from(evalRuns)
      .where(and(eq(evalRuns.userId, user.id), eq(evalRuns.trigger, "scheduled")))
      .orderBy(desc(evalRuns.createdAt))
      .limit(1);
    if (last?.createdAt) {
      const ms = pgMs(last.createdAt) ?? Number.NaN;
      if (Number.isFinite(ms) && nowMs - ms < EVAL_EVERY_MS) {
        out[user.id] = { skipped: "ran this week" };
        continue;
      }
    }
    try {
      let run = await runEval(deps.db, deps.settings, deps.redis(), user, "scheduled");
      const rollingNeeded = !needsNewSet(run) && (await needsRollingRefresh(deps.db, user, run, { nowMs }).catch(() => false));
      if (needsNewSet(run) || rollingNeeded) {
        const ver = (await buildSet(deps.db, deps.settings, deps.redis(), user)).set_version;
        run = await runEval(deps.db, deps.settings, deps.redis(), user, "scheduled", ver);
      }
      const recent = await recentRuns(deps.db, user, 6);
      const tuning = await applyRetrievalTuning(deps.db, user, run, recent).catch(() => null);
      out[user.id] = {
        set_version: run.setVersion,
        rolling_refreshed: rollingNeeded,
        hybrid: (run.metrics as Record<string, unknown>)?.hybrid,
        tuning,
      };
      const drop = evalRegression(recent);
      if (drop) {
        const was = Number(drop.was);
        const nowV = Number(drop.now);
        const change =
          drop.metric === "hit5"
            ? `前 5 命中率从最好时的 ${Math.round(was * 100)}% 降到 ${Math.round(nowV * 100)}%`
            : `MRR 从最好时的 ${was.toFixed(2)} 降到 ${nowV.toFixed(2)}`;
        await notifyUser(deps, user.id, "health", "Memento 检索变差了", `评测集 v${drop.set_version} ${change}，到「系统健康」查看。`);
      }
    } catch (e) {
      if (e instanceof NoMaterial) {
        out[user.id] = { skipped: "no documents" };
      } else {
        const msg = ((e as Error).message || String(e)).slice(0, 200);
        out[user.id] = { error: msg };
        if (await aiHealth.claimAlert(deps.redis(), `eval_failed:${user.id}`, 6 * 86400)) {
          await notifyUser(deps, user.id, "health", "Memento 检索评测没跑成", `本周检索评测出错：${msg.slice(0, 120)}。明天凌晨会自动重跑，可到「系统健康」查看。`);
        }
      }
    }
  }
  return out;
}

// 21) evaluate-learning (50 4 * * 1)
export async function runEvaluateLearning(deps: SchedulerDeps) {
  const out: Record<string, unknown> = {};
  for (const user of await activeUsers(deps.db)) {
    try {
      const weeks = await learningEval.runLearningEval(deps.db, user);
      const remediation = await learningEval
        .remediateStubbornRules(deps.db, deps.settings, deps.redis(), user)
        .catch(() => ({ applied: [], skipped: 0 }));
      const drop = learningEval.regression(await learningEval.recentWeeks(deps.db, user, 6));
      out[user.id] = { weeks, regression: drop, remediated: remediation.applied.length };
      if (drop && (await aiHealth.claimAlert(deps.redis(), `learning_eval:${user.id}:${drop.week}`, 30 * 86400))) {
        const remNote = remediation.applied.length ? `已自动强化重写 ${remediation.applied.length} 条高频再犯规矩，` : "";
        await notifyUser(
          deps,
          user.id,
          "health",
          "Memento 学过还犯变多了",
          `${learningEval.regressionText(drop)}${remNote}到「系统健康」看详情。`,
        );
      }
    } catch (e) {
      out[user.id] = { error: ((e as Error).message || String(e)).slice(0, 200) };
    }
  }
  return out;
}

// 26) metrics-anomaly-check (*/5 * * * *) — lightweight per-replica anomaly check & snapshot persistence
export async function runMetricsAnomalyCheck(
  deps?: Partial<Pick<SchedulerDeps, "db" | "settings">>,
): Promise<{ anomalies: MetricAnomaly[]; persisted: boolean }> {
  const snap = metrics.snapshot({
    podId: cluster.podId,
    buildSha: deps?.settings?.buildSha ?? "",
  });
  const anomalies = snap.anomalies;
  if (anomalies.length) {
    logWarnThrottled(
      "metrics:anomaly-check",
      "metrics_anomaly_detected",
      {
        pod_id: cluster.podId,
        count: anomalies.length,
        anomalies,
      },
      5 * 60_000,
    );
  }
  const persisted = deps?.db ? await persistMetricsSnapshot(deps.db, snap) : false;
  return { anomalies, persisted };
}

// Exact 21 scheduled jobs matching server/server/tasks/celery_app.py (Asia/Shanghai) plus TS maintenance/observability jobs
export const SCHEDULED_JOBS: JobSpec[] = [
  { name: "daily-digest", cron: "30 23 * * *", leaseSeconds: 600, heavy: true, run: (d) => runDailyDigest(d, 0) },
  { name: "daily-digest-late", cron: "30 3 * * *", leaseSeconds: 600, heavy: true, run: (d) => runDailyDigest(d, -1) },
  { name: "nightly-dreaming", cron: "0 3 * * *", leaseSeconds: 1800, heavy: true, run: (d) => runAllUsersNightlyDreaming(d, 1) },
  { name: "embedding-retry", cron: "* * * * *", leaseSeconds: 55, run: (d) => embedPendingDocuments(d.db, d.settings, 50) },
  { name: "merge-staged-deltas", cron: "* * * * *", leaseSeconds: 55, run: (d) => mergeDue(d.db, 50) },
  { name: "message-audit", cron: "3-58/5 * * * *", leaseSeconds: 240, run: (d) => auditDue(d.db, d.settings.messageAuditMode, d.redis(), 120) },
  { name: "knowledge-retry", cron: "2,17,32,47 * * * *", leaseSeconds: 600, run: runKnowledgeRetry },
  { name: "weekly-db-backup", cron: "30 3 * * 0", leaseSeconds: 1800, heavy: true, run: runWeeklyBackup },
  { name: "title-backfill", cron: "7 * * * *", leaseSeconds: 600, run: runTitleBackfill },
  { name: "health-check", cron: "5,35 * * * *", leaseSeconds: 300, run: runHealthCheck },
  { name: "audit-retention", cron: "20 4 * * *", leaseSeconds: 600, heavy: true, run: runAuditRetention },
  { name: "close-stale-tasks", cron: "9,19,29,39,49,59 * * * *", leaseSeconds: 300, run: runCloseStaleTasks },
  { name: "learn-corrections", cron: "*/10 * * * *", leaseSeconds: 500, run: runLearnCorrections },
  { name: "learn-todos", cron: "4,14,24,34,44,54 * * * *", leaseSeconds: 500, run: runLearnTodos },
  { name: "review-sessions", cron: "20 2 * * *", leaseSeconds: 2900, heavy: true, run: runReviewSessions },
  { name: "memory-lifecycle", cron: "10 4 * * *", leaseSeconds: 1700, heavy: true, run: runMemoryLifecycle },
  { name: "memory-compaction", cron: "15 4 * * *", leaseSeconds: 1200, heavy: true, run: (d) => runCompaction(d.db, d.settings, d.redis()) },
  { name: "memory-vectors", cron: "6,16,26,36,46,56 * * * *", leaseSeconds: 540, run: (d) => backfillMemoryVectors(d.db, d.settings, d.redis()) },
  { name: "remind-todos", cron: "5 9 * * *", leaseSeconds: 600, run: runRemindTodos },
  { name: "tsvector-backfill", cron: "25 4 * * *", leaseSeconds: 1700, heavy: true, run: runTsvectorBackfill },
  { name: "evaluate-retrieval", cron: "40 4 * * *", leaseSeconds: 1700, heavy: true, run: runEvaluateRetrieval },
  { name: "evaluate-learning", cron: "50 4 * * 1", leaseSeconds: 1700, heavy: true, run: runEvaluateLearning },
  { name: "storage-orphan-gc", cron: "45 3 * * *", leaseSeconds: 900, heavy: true, run: runStorageOrphanGc },
  { name: "ask-turns-backfill", cron: "*/5 * * * *", leaseSeconds: 240, run: runAskTurnsBackfill },
  { name: "daily-table-retention", cron: "35 4 * * *", leaseSeconds: 900, heavy: true, run: runDailyTableRetention },
  { name: "metrics-anomaly-check", cron: "*/5 * * * *", leaseSeconds: 60, perReplica: true, run: (d) => runMetricsAnomalyCheck(d) },
];

export class Scheduler {
  private tasks: Cron[] = [];
  private running = new Set<string>();

  start(deps: SchedulerDeps): void {
    if (this.tasks.length) return;
    // When MEMENTO_ENABLE_SCHEDULER=false (online api-ts replicas isolated from api-worker),
    // skip cluster-wide background cron jobs but still run lightweight perReplica observability ticks
    // so online HTTP/SSE/WS latency metrics keep persisting to `metrics_snapshots`.
    const jobsToRun = deps.settings.enableScheduler ? SCHEDULED_JOBS : SCHEDULED_JOBS.filter((j) => j.perReplica);
    if (!jobsToRun.length) return;
    for (const job of jobsToRun) {
      const cronTask = new Cron(job.cron, { timezone: TZ, protect: true }, () => {
        if (this.running.has(job.name)) return;
        this.running.add(job.name);
        const executeLeased = async () => {
          const leaseKey = `sched:${job.name}`;
          // Use auto-renewing mutex so long-running jobs cannot lose their lock mid-flight and run twice.
          const lock = await cluster.mutex(leaseKey, job.leaseSeconds);
          if (!lock) return;
          let failed = false;
          try {
            await job.run(deps);
          } catch (e) {
            failed = true;
            logErrorThrottled(`scheduler:job:${job.name}`, `scheduled job ${job.name} failed`, {
              job: job.name,
              err: formatErr(e),
            });
          } finally {
            // Keep a minimum 5s dedup window after normal completion so clock-skewed replicas never double-run fast jobs;
            // release immediately on failure so recovery isn't blocked.
            await lock.release(failed ? 0 : 5);
          }
        };
        void (async () => {
          if (job.perReplica) {
            try {
              await job.run(deps);
            } catch (e) {
              logErrorThrottled(`scheduler:job:${job.name}`, `scheduled job ${job.name} failed`, {
                job: job.name,
                err: formatErr(e),
              });
            }
            return;
          }
          if (job.heavy) {
            await heavyJobLimiter.run(executeLeased);
          } else {
            await executeLeased();
          }
        })().finally(() => {
          this.running.delete(job.name);
        });
      });
      this.tasks.push(cronTask);
    }
    if (deps.settings.enableScheduler) {
      console.log(`[scheduler] started ${this.tasks.length} cron jobs (${TZ})`);
    } else {
      console.log(`[scheduler] background cron disabled; started ${this.tasks.length} per-replica observability job(s) (${TZ})`);
    }
  }

  stop(): void {
    for (const t of this.tasks) t.stop();
    this.tasks = [];
  }
}

export const scheduler = new Scheduler();
