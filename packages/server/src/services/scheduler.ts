// Scheduled job registry & multi-replica cron runner (Asia/Shanghai timezone + cluster mutex leasing).
// Domain jobs are organized under `./scheduler/` while preserving 100% of original exports & blueprint anchors.
import { Cron } from "croner";
import { and, eq, inArray, isNull, lt, sql } from "drizzle-orm";

import { deviceTasks } from "../db/pulled/schema";
import { logServerDiagIfUnexpected } from "../diag-log";
import { formatErr, logErrorThrottled } from "../lib/throttled-log";
import { pgMs } from "../pytime";
import { CLAIM_PREFIX } from "./ask-run-remote";
import { cluster } from "./cluster";
import { mergeDue } from "./content-staging";
import { runAllUsersNightlyDreaming } from "./dreaming-service";
import { embedPendingDocuments } from "./embedding";
import { runCompaction } from "./memory-compaction";
import { backfillMemoryVectors } from "./memory-vectors";
import { auditDue } from "./message-audit";
import { tickActivePrWatches } from "./pr-watcher";
import { runGh } from "../routes/git-review";
import {
  runDailyDigest,
  runKnowledgeRetry,
  runTitleBackfill,
  runTsvectorBackfill,
} from "./scheduler/digest-jobs";
import {
  runEvaluateLearning,
  runEvaluateRetrieval,
  runLearnCorrections,
  runLearnTodos,
  runMemoryLifecycle,
  runRemindTodos,
  runReviewSessions,
} from "./scheduler/learning-jobs";
import {
  DOC_VERSIONS_KEEP_PER_DOC,
  DOC_VERSIONS_PRUNE_LIMIT,
  DOC_VERSIONS_RETENTION_DAYS,
  pruneOldDocumentVersions,
  resetAskTurnsBackfillCache,
  runAskTurnsBackfill,
  runAuditRetention,
  runDailyTableRetention,
  runHealthCheck,
  runMetricsAnomalyCheck,
  runStorageOrphanGc,
  runTokenUsageBackfill,
  runWeeklyBackup,
} from "./scheduler/maintenance-jobs";
import type { JobSpec, SchedulerDeps } from "./scheduler/types";
import { wsManager } from "./ws-manager";

export {
  DOC_VERSIONS_KEEP_PER_DOC,
  DOC_VERSIONS_PRUNE_LIMIT,
  DOC_VERSIONS_RETENTION_DAYS,
  pruneOldDocumentVersions,
  resetAskTurnsBackfillCache,
  runAskTurnsBackfill,
  runAuditRetention,
  runDailyDigest,
  runDailyTableRetention,
  runEvaluateLearning,
  runEvaluateRetrieval,
  runHealthCheck,
  runKnowledgeRetry,
  runLearnCorrections,
  runLearnTodos,
  runMemoryLifecycle,
  runMetricsAnomalyCheck,
  runRemindTodos,
  runReviewSessions,
  runStorageOrphanGc,
  runTitleBackfill,
  runTokenUsageBackfill,
  runTsvectorBackfill,
  runWeeklyBackup,
  type JobSpec,
  type SchedulerDeps,
};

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

const TZ = "Asia/Shanghai";

// 12) close-stale-tasks (9,19,29,39,49,59 * * * *)
export function overdueTaskReason(
  t: { action?: string | null; status: string; createdAt: string | null; dispatchedAt: string | null; timeoutSeconds: number | null },
  nowMs = Date.now(),
  opts?: { watched?: boolean; lastActivityMs?: number | null; activeRun?: boolean },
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
  const budgetMs = t.timeoutSeconds && t.timeoutSeconds > 0 ? t.timeoutSeconds * 1000 : openEndedMs;
  const maxWallMs = Math.max(openEndedMs, t.timeoutSeconds && t.timeoutSeconds > 0 ? budgetMs + graceMs : openEndedMs);
  // Active tasks with a live watcher or an active/handing-over conversation run use activity-based
  // timeouts: never prematurely reap them at timeout + 1h wall clock; only enforce the 24h ceiling.
  if (opts?.watched || opts?.activeRun) {
    return nowMs - startedMs > maxWallMs ? "长任务已持续超过 24 小时上限，已由服务端结束跟踪" : null;
  }
  // If the device recently reported task activity (task_chunk / agent_event / task_progress / WS ping
  // running_task_ids), measure silence from lastActivityMs instead of wall-clock startedMs so multi-hour
  // tasks (>3h) are never falsely reaped during rolling deploys, handover windows, or async dispatch.
  const isAgent = !t.action || t.action === "agent";
  if (isAgent && typeof opts?.lastActivityMs === "number" && Number.isFinite(opts.lastActivityMs) && opts.lastActivityMs > startedMs) {
    if (nowMs - startedMs > maxWallMs) {
      return "长任务已持续超过 24 小时上限，已由服务端结束跟踪";
    }
    if (nowMs - opts.lastActivityMs <= budgetMs + graceMs) {
      return null;
    }
    return "超过超时时间仍未收到设备回报（设备可能已离线或重启），已由服务端结束";
  }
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
    .select({
      id: deviceTasks.id,
      action: deviceTasks.action,
      status: deviceTasks.status,
      createdAt: deviceTasks.createdAt,
      dispatchedAt: deviceTasks.dispatchedAt,
      timeoutSeconds: deviceTasks.timeoutSeconds,
      error: deviceTasks.error,
      conversationId: sql<string | null>`${deviceTasks.payload}->>'conversation_id'`,
    })
    .from(deviceTasks)
    .where(and(inArray(deviceTasks.status, ["queued", "running", "still_running"]), isNull(deviceTasks.finishedAt), lt(deviceTasks.createdAt, cutoffIso)));
  let closed = 0;
  const nowIso = new Date(nowMs).toISOString();
  for (const t of openTasks) {
    let watched = false;
    let lastActivityMs: number | null = null;
    let activeRun = false;
    if (t.status === "running") {
      // Fail safe: when cluster Redis is started/configured (`cluster.configured`) but temporarily
      // disconnected (`!cluster.available`), skip reaping running tasks rather than falsely killing them.
      if (cluster.configured && !cluster.available) continue;
      try {
        watched = await wsManager.isWatched(t.id);
        if (!watched) {
          lastActivityMs = await wsManager.getTaskActivityMs(t.id);
          const fallbackPayload = (t as { payload?: unknown }).payload;
          const pl = fallbackPayload && typeof fallbackPayload === "object" && !Array.isArray(fallbackPayload) ? (fallbackPayload as Record<string, unknown>) : null;
          const rawConvId = typeof t.conversationId === "string" ? t.conversationId : typeof pl?.conversation_id === "string" ? pl.conversation_id : "";
          const convId = rawConvId.trim();
          if (convId) {
            activeRun = (await cluster.owner(CLAIM_PREFIX + convId)) !== null;
          }
        }
      } catch (diagErr) {
        // Transient Redis/cluster read error: fail safe and retry on the next 10-minute tick.
        logServerDiagIfUnexpected("scheduler.runCloseStaleTasks.clusterCheck", diagErr);
        continue;
      }
    }
    const reason = overdueTaskReason(t, nowMs, { watched, lastActivityMs, activeRun });
    if (!reason) continue;
    await deps.db
      .update(deviceTasks)
      .set({ status: "timeout", error: t.error ? `${t.error}\n${reason}` : reason, finishedAt: nowIso })
      .where(and(eq(deviceTasks.id, t.id), isNull(deviceTasks.finishedAt), inArray(deviceTasks.status, ["queued", "running", "still_running"])));
    closed++;
  }
  return { open: openTasks.length, closed };
}

// All 27 scheduled jobs (Asia/Shanghai)
export const SCHEDULED_JOBS: JobSpec[] = [
  { name: "daily-digest", cron: "30 23 * * *", leaseSeconds: 600, heavy: true, run: (d) => runDailyDigest(d, 0) },
  { name: "daily-digest-late", cron: "30 3 * * *", leaseSeconds: 600, heavy: true, run: (d) => runDailyDigest(d, -1) },
  { name: "nightly-dreaming", cron: "0 3 * * *", leaseSeconds: 1800, heavy: true, run: (d) => runAllUsersNightlyDreaming(d, 1) },
  { name: "embedding-retry", cron: "* * * * *", leaseSeconds: 55, run: (d) => embedPendingDocuments(d.db, d.settings, 50, d.redis()) },
  { name: "merge-staged-deltas", cron: "* * * * *", leaseSeconds: 55, run: (d) => mergeDue(d.db, 50, d.redis()) },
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
  { name: "token-usage-backfill", cron: "*/2 * * * *", leaseSeconds: 180, run: runTokenUsageBackfill },
];

export const SCHEDULER_SLOW_JOB_LOG_MS = 1000;
export const PR_WATCH_TICK_INTERVAL_MS = 60_000;

export function shouldLogScheduledJob(
  spec: Pick<JobSpec, "heavy">,
  durationMs: number,
  failed: boolean,
): boolean {
  return Boolean(spec.heavy) || failed || durationMs >= SCHEDULER_SLOW_JOB_LOG_MS;
}

function summarizeJobOutcome(outcome: unknown): unknown {
  if (outcome === undefined || outcome === null) return undefined;
  if (typeof outcome === "number" || typeof outcome === "boolean") return outcome;
  if (typeof outcome === "string") return outcome.slice(0, 200);
  if (typeof outcome === "object" && !Array.isArray(outcome)) {
    const compact: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(outcome as Record<string, unknown>).slice(0, 12)) {
      if (v === null || typeof v === "number" || typeof v === "boolean") compact[k] = v;
      else if (typeof v === "string") compact[k] = v.slice(0, 160);
      else if (Array.isArray(v)) compact[`${k}_count`] = v.length;
    }
    if (Object.keys(compact).length) return compact;
  }
  return undefined;
}

/**
 * Runs a single scheduled job with timing and emits a concise structured JSON log line ONLY when
 * `spec.heavy === true`, when the job threw an error, or when execution took `>= 1000` ms.
 */
export async function executeScheduledJob(
  job: JobSpec,
  deps: SchedulerDeps,
  nowMs: () => number = () => performance.now(),
): Promise<{ ok: boolean; durationMs: number }> {
  const started = nowMs();
  let failed = false;
  let errMsg = "";
  let summary: unknown;
  try {
    const outcome = await job.run(deps);
    summary = summarizeJobOutcome(outcome);
  } catch (e) {
    failed = true;
    errMsg = formatErr(e);
    logErrorThrottled(`scheduler:job:${job.name}`, `scheduled job ${job.name} failed`, {
      job: job.name,
      err: errMsg,
    });
  } finally {
    const durationMs = Math.max(0, Math.round(nowMs() - started));
    if (shouldLogScheduledJob(job, durationMs, failed)) {
      const entry: Record<string, unknown> = {
        t: new Date().toISOString(),
        kind: "cron",
        job: job.name,
        ok: !failed,
        ms: durationMs,
      };
      if (job.heavy) entry.heavy = true;
      if (summary !== undefined) entry.result = summary;
      if (failed) entry.err = errMsg;
      console.log(JSON.stringify(entry));
    }
  }
  return { ok: !failed, durationMs: Math.max(0, Math.round(nowMs() - started)) };
}

export class Scheduler {
  private tasks: Cron[] = [];
  private running = new Set<string>();
  private prWatchTimer: NodeJS.Timeout | null = null;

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
            const res = await executeScheduledJob(job, deps);
            failed = !res.ok;
          } finally {
            // Keep a minimum 5s dedup window after normal completion so clock-skewed replicas never double-run fast jobs;
            // release immediately on failure so recovery isn't blocked.
            await lock.release(failed ? 0 : 5);
          }
        };
        void (async () => {
          if (job.perReplica) {
            await executeScheduledJob(job, deps);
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
    if (deps.settings.enableScheduler && !this.prWatchTimer) {
      this.prWatchTimer = setInterval(() => {
        if (!deps.settings.remoteExec || this.running.has("pr-watch-tick")) return;
        this.running.add("pr-watch-tick");
        void tickActivePrWatches(deps, runGh)
          .catch((err) => {
            logErrorThrottled("scheduler:job:pr-watch-tick", "scheduled job pr-watch-tick failed", {
              job: "pr-watch-tick",
              err: formatErr(err),
            });
          })
          .finally(() => {
            this.running.delete("pr-watch-tick");
          });
      }, PR_WATCH_TICK_INTERVAL_MS);
      this.prWatchTimer.unref?.();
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
    if (this.prWatchTimer) {
      clearInterval(this.prWatchTimer);
      this.prWatchTimer = null;
    }
  }
}

export const scheduler = new Scheduler();
