// Maintenance, retention, storage GC, health & observability scheduled jobs.
import { promisify } from "node:util";
import { gzip } from "node:zlib";

const gzipAsync = promisify(gzip);

import { and, eq, inArray, sql } from "drizzle-orm";

import { loadSettings } from "../../config";
import { users } from "../../db/pulled/schema";
import { formatErr, logWarnThrottled } from "../../lib/throttled-log";
import * as aiHealth from "../ai-health";
import { backfillAskConversationTurnsWithFastPath, resetAskTurnsBackfillCache } from "../ask-store";
import { cluster } from "../cluster";
import { aiFailing, topReasons } from "../health-service";
import { metrics, persistMetricsSnapshot, type MetricAnomaly } from "../metrics";
import { notifyUser } from "../notify";
import {
  abortStaleS3MultipartUploads,
  cleanupOrphanUploadedFiles,
  cleanupStaleLocalMultipartDirs,
  uploadBytes,
} from "../storage";
import { getRuntimeSystemSettings } from "../system-settings";
import { backfillHistoricalTokenUsage } from "../token-usage";
import type { SchedulerDeps } from "./types";

const HEALTH_ALERT_COOLDOWN = 6 * 3600;
const BALANCE_ALERT_COOLDOWN = 24 * 3600;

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
  const manifest = await gzipAsync(Buffer.from(JSON.stringify(snapshot), "utf8"));
  await uploadBytes(deps.settings, key, manifest, "application/gzip");
  console.log(`[scheduler] weekly-db-stats-snapshot uploaded: ${key} (${Object.keys(counts).length} tables)`);
  return { ok: true, kind: "weekly-db-stats-snapshot", key, tables: Object.keys(counts).length, counts };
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

export { resetAskTurnsBackfillCache };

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

// 27) token-usage-backfill (*/2 * * * *) — idempotently populates `token_usage_events` from existing
// historical conversation documents using a cursor in `system_settings` (zero UPDATE churn on `documents`).
export async function runTokenUsageBackfill(
  deps: SchedulerDeps,
  opts?: { batchSize?: number; force?: boolean },
): Promise<{ processed_docs: number; persisted_events: number; done: boolean; skipped?: boolean }> {
  return backfillHistoricalTokenUsage(deps.db, opts);
}

export const DOC_VERSIONS_RETENTION_DAYS = 30;
export const DOC_VERSIONS_KEEP_PER_DOC = 20;
export const DOC_VERSIONS_PRUNE_LIMIT = 5000;
export const DOC_VERSIONS_MAX_BATCHES = 20;

/**
 * Safe, bounded `document_versions` retention pruner: deletes excess historical rows ONLY when BOTH
 * older than `retentionDays` (default 30 days) AND ranked beyond the latest `keepPerDoc` versions
 * (default 20) of that `document_id`. Pre-filters only `document_id`s with rows older than cutoff
 * before window ranking, and runs up to `maxBatches` (default 20) x `limit` (default 5000) = 100,000 rows/day.
 */
export async function pruneOldDocumentVersions(
  deps: Pick<SchedulerDeps, "db">,
  opts?: {
    keepPerDoc?: number;
    retentionDays?: number;
    limit?: number;
    maxBatches?: number;
  },
): Promise<{ deleted: number; batches: number; keep_per_doc: number; retention_days: number; limit: number }> {
  const keepPerDoc = Math.max(1, Math.trunc(opts?.keepPerDoc ?? DOC_VERSIONS_KEEP_PER_DOC));
  const limit = Math.max(1, Math.min(50_000, Math.trunc(opts?.limit ?? DOC_VERSIONS_PRUNE_LIMIT)));
  if (opts?.retentionDays !== undefined && opts.retentionDays <= 0) {
    return { deleted: 0, batches: 0, keep_per_doc: keepPerDoc, retention_days: 0, limit };
  }
  const retentionDays = Math.max(1, Math.trunc(opts?.retentionDays ?? DOC_VERSIONS_RETENTION_DAYS));
  const maxBatches = Math.max(1, Math.min(100, Math.trunc(opts?.maxBatches ?? DOC_VERSIONS_MAX_BATCHES)));

  let totalDeleted = 0;
  let batches = 0;
  for (let i = 0; i < maxBatches; i++) {
    const deleted = (await deps.db.execute(sql`
      WITH cutoff AS (
        SELECT now() - (${retentionDays} * interval '1 day') AS ts
      ),
      candidate_docs AS (
        SELECT DISTINCT dv.document_id
        FROM document_versions dv, cutoff
        WHERE dv.synced_at < cutoff.ts
      ),
      ranked AS (
        SELECT dv.id,
               dv.synced_at,
               row_number() OVER (PARTITION BY document_id ORDER BY synced_at DESC, id DESC) AS rn
        FROM document_versions dv
        JOIN candidate_docs USING (document_id)
      ),
      doomed AS (
        SELECT r.id FROM ranked r, cutoff
        WHERE r.synced_at < cutoff.ts
          AND r.rn > ${keepPerDoc}
        LIMIT ${limit}
      )
      DELETE FROM document_versions dv
      USING doomed
      WHERE dv.id = doomed.id
      RETURNING dv.id
    `)) as unknown as { id: string }[];

    batches++;
    const count = Array.isArray(deleted) ? deleted.length : 0;
    totalDeleted += count;
    if (count < limit) break;
  }

  return {
    deleted: totalDeleted,
    batches,
    keep_per_doc: keepPerDoc,
    retention_days: retentionDays,
    limit,
  };
}

// 24) daily-table-retention (35 4 * * *) — user conversation & task records are permanent assets:
// `device_tasks` and `document_versions` default to 0 (keep forever, never trimmed/deleted unless an admin
// explicitly opts in via MEMENTO_TASK_RETENTION_DAYS / MEMENTO_DOC_VERSIONS_RETENTION_DAYS or Admin System Settings).
// Pure operational telemetry (`metrics_snapshots`) defaults to 30 days and can also be disabled with 0 or
// MEMENTO_TABLE_RETENTION_ENABLED=false.
export async function runDailyTableRetention(
  deps: SchedulerDeps,
  opts?: {
    taskDays?: number;
    versionKeepPerDoc?: number;
    versionDays?: number;
    metricsDays?: number;
    taskBatchSize?: number;
    versionBatchSize?: number;
    versionLimit?: number;
    metricsBatchSize?: number;
    maxBatches?: number;
  },
): Promise<{ tasks_trimmed: number; document_versions_deleted: number; metrics_snapshots_deleted: number; skipped?: boolean }> {
  const hasExplicitOptOverride =
    opts?.taskDays !== undefined || opts?.versionDays !== undefined || opts?.metricsDays !== undefined;
  if (deps.settings?.tableRetentionEnabled === false && !hasExplicitOptOverride) {
    return { tasks_trimmed: 0, document_versions_deleted: 0, metrics_snapshots_deleted: 0, skipped: true };
  }

  const runtimeCfg = await getRuntimeSystemSettings(deps.db, deps.settings, deps.redis?.() ?? null);
  const rawTaskDays = opts?.taskDays !== undefined ? opts.taskDays : runtimeCfg.task_retention_days;
  const rawVersionDays = opts?.versionDays !== undefined ? opts.versionDays : runtimeCfg.doc_versions_retention_days;
  const rawMetricsDays = opts?.metricsDays !== undefined ? opts.metricsDays : runtimeCfg.metrics_retention_days;

  const taskDays = rawTaskDays > 0 ? Math.max(7, Math.trunc(rawTaskDays)) : 0;
  const versionKeepPerDoc = Math.max(1, Math.trunc(opts?.versionKeepPerDoc ?? deps.settings?.docVersionsKeepPerDoc ?? DOC_VERSIONS_KEEP_PER_DOC));
  const versionDays = rawVersionDays > 0 ? Math.max(1, Math.trunc(rawVersionDays)) : 0;
  const metricsDays = rawMetricsDays > 0 ? Math.max(7, Math.trunc(rawMetricsDays)) : 0;
  const taskBatchSize = Math.max(10, opts?.taskBatchSize ?? 200);
  const metricsBatchSize = Math.max(10, opts?.metricsBatchSize ?? 1000);
  const maxBatches = Math.max(1, opts?.maxBatches ?? 10);
  const versionLimit = Math.max(
    1,
    opts?.versionLimit ??
      (opts?.versionBatchSize !== undefined ? opts.versionBatchSize * maxBatches : DOC_VERSIONS_PRUNE_LIMIT),
  );

  const nowMs = Date.now();
  let tasksTrimmed = 0;
  if (taskDays > 0) {
    const taskCutoffIso = new Date(nowMs - taskDays * 86400_000).toISOString();
    for (let i = 0; i < maxBatches; i++) {
      const trimmed = (await deps.db.execute(sql`
        WITH doomed AS (
          SELECT id FROM device_tasks
          WHERE (status IN ('succeeded', 'failed', 'timeout', 'cancelled') OR (status = 'still_running' AND finished_at IS NOT NULL))
            AND coalesce(finished_at, created_at) < ${taskCutoffIso}::timestamptz
            AND (
              jsonb_array_length(coalesce(events, '[]'::jsonb)) > 0
              OR (length(coalesce(stdout, '')) > 500 AND right(coalesce(stdout, ''), 10) <> '…[trimmed]')
              OR (length(coalesce(stderr, '')) > 500 AND right(coalesce(stderr, ''), 10) <> '…[trimmed]')
              OR (payload ? 'system_prompt_append')
            )
          LIMIT ${taskBatchSize}
        )
        UPDATE device_tasks t
        SET
          events = '[]'::jsonb,
          stdout = CASE WHEN length(coalesce(t.stdout, '')) > 500 AND right(coalesce(t.stdout, ''), 10) <> '…[trimmed]' THEN left(t.stdout, 490) || '…[trimmed]' ELSE t.stdout END,
          stderr = CASE WHEN length(coalesce(t.stderr, '')) > 500 AND right(coalesce(t.stderr, ''), 10) <> '…[trimmed]' THEN left(t.stderr, 490) || '…[trimmed]' ELSE t.stderr END,
          payload = CASE WHEN t.payload ? 'system_prompt_append' THEN t.payload - 'system_prompt_append' ELSE t.payload END
        FROM doomed
        WHERE t.id = doomed.id
        RETURNING t.id
      `)) as unknown as { id: string }[];
      const count = Array.isArray(trimmed) ? trimmed.length : 0;
      tasksTrimmed += count;
      if (count < taskBatchSize) break;
    }
  }

  let docVersionsDeleted = 0;
  if (versionDays > 0) {
    const prunedVersions = await pruneOldDocumentVersions(deps, {
      keepPerDoc: versionKeepPerDoc,
      retentionDays: versionDays,
      limit: opts?.versionBatchSize ?? versionLimit,
      maxBatches: opts?.maxBatches ?? DOC_VERSIONS_MAX_BATCHES,
    });
    docVersionsDeleted = prunedVersions.deleted;
  }

  let metricsSnapshotsDeleted = 0;
  if (metricsDays > 0) {
    const metricsCutoffIso = new Date(nowMs - metricsDays * 86400_000).toISOString();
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

// 11) audit-retention (20 4 * * *) — bounded batch DELETE to avoid large single-tx locks/WAL bursts
export async function runAuditRetention(
  deps: SchedulerDeps,
  opts?: { batchSize?: number; maxBatches?: number },
) {
  const days = deps.settings.auditRetentionDays;
  if (!days || days <= 0) return { kept: "all" };
  const batchSize = Math.max(100, Math.min(50_000, Math.trunc(opts?.batchSize ?? 5000)));
  const maxBatches = Math.max(1, Math.min(200, Math.trunc(opts?.maxBatches ?? 20)));
  const cutoffIso = new Date(Date.now() - days * 86400_000).toISOString();
  let removed = 0;
  for (let i = 0; i < maxBatches; i++) {
    const deleted = (await deps.db.execute(sql`
      WITH doomed AS (
        SELECT id FROM access_logs
        WHERE created_at < ${cutoffIso}::timestamptz
        LIMIT ${batchSize}
      )
      DELETE FROM access_logs a
      USING doomed
      WHERE a.id = doomed.id
      RETURNING a.id
    `)) as unknown as { id: string }[];
    const count = Array.isArray(deleted) ? deleted.length : 0;
    removed += count;
    if (count < batchSize) break;
  }
  return { removed, days };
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
