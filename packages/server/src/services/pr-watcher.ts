// Durable PostgreSQL-backed PR watcher with grace period for empty CI checks,
// per-SHA/check/conflict/comment deduplication, and multi-replica cluster locking.
import { randomUUID } from "node:crypto";

import { and, asc, desc, eq, inArray } from "drizzle-orm";

import type { UserRow } from "../auth/current-user";
import type { Deps } from "../context";
import { withoutNul, type Db } from "../db/client";
import { prWatches, users } from "../db/pulled/schema";
import { logServerDiagIfUnexpected } from "../diag-log";
import { HttpError, normalizeUuid } from "../http";
import { pgMs, pgToIso } from "../pytime";
import { cluster } from "./cluster";
import { notifyUser } from "./notify";

/** Grace period before concluding a newly created PR / commit has no automated CI checks. */
export const EMPTY_CHECKS_GRACE_MS = 5 * 60_000;
/** Default watch lifetime (24 hours) before expiring cleanly. */
export const DEFAULT_WATCH_TTL_MS = 24 * 3600_000;
/** Short distributed lock protecting multi-replica PR watch ticks. */
export const PR_WATCH_TICK_LOCK_KEY = "memento:prwatch:tick";
/** GitHub CLI JSON fields fetched per PR watch poll. */
export const PR_WATCH_VIEW_FIELDS =
  "number,title,url,state,headRefOid,mergeable,statusCheckRollup,comments,reviews";

export type PrWatchRow = typeof prWatches.$inferSelect;

export type RunGhFn = (
  deps: Deps,
  user: UserRow,
  deviceId: string,
  cwd: string,
  args: string,
  timeoutSec?: number,
) => Promise<string>;

export interface PrSnapshot {
  state: string;
  title?: string | null;
  url?: string | null;
  headRefOid?: string | null;
  headSha?: string | null;
  mergeable?: string | null;
  statusCheckRollup?: Record<string, unknown>[] | null;
  latestCommentId?: string | null;
  latestCommentAuthor?: string | null;
  latestCommentBody?: string | null;
}

export interface SummarizedPrChecks {
  state: "none" | "pending" | "success" | "failure";
  passed: number;
  failed: number;
  pending: number;
  total: number;
  failedNames: string[];
}

export interface PrWatchNotification {
  kind: "risky" | "task_done";
  title: string;
  body: string;
  url: string | null;
}

export interface PrSnapshotEvaluation {
  patch: Partial<typeof prWatches.$inferInsert>;
  notifications: PrWatchNotification[];
  nextStatus: string;
}

export function summarizePrChecks(rollup: readonly Record<string, unknown>[] | null | undefined): SummarizedPrChecks {
  let passed = 0;
  let failed = 0;
  let pending = 0;
  const failedSet = new Set<string>();
  for (const c of rollup ?? []) {
    const status = String(c.status ?? "").toUpperCase();
    const conclusion = String(c.conclusion ?? c.state ?? "").toUpperCase();
    const name = String(c.name || c.context || "check").trim() || "check";
    if (status && status !== "COMPLETED") {
      pending++;
    } else if (conclusion === "SUCCESS" || conclusion === "NEUTRAL" || conclusion === "SKIPPED") {
      passed++;
    } else if (conclusion === "PENDING" || conclusion === "EXPECTED" || conclusion === "") {
      pending++;
    } else {
      failed++;
      failedSet.add(name);
    }
  }
  const total = passed + failed + pending;
  const state: SummarizedPrChecks["state"] = !total ? "none" : failed ? "failure" : pending ? "pending" : "success";
  const failedNames = [...failedSet].sort((a, b) => a.localeCompare(b));
  return { state, passed, failed, pending, total, failedNames };
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function extractLatestActivityComment(raw: Record<string, unknown>): {
  id: string | null;
  author: string | null;
  body: string | null;
} {
  if (typeof raw.latestCommentId === "string" && raw.latestCommentId.trim()) {
    return {
      id: raw.latestCommentId.trim(),
      author: typeof raw.latestCommentAuthor === "string" ? raw.latestCommentAuthor.trim() : null,
      body: typeof raw.latestCommentBody === "string" ? raw.latestCommentBody : null,
    };
  }
  interface Candidate {
    id: string;
    author: string;
    body: string;
    ts: number;
    seq: number;
  }
  const candidates: Candidate[] = [];
  let seq = 0;

  if (Array.isArray(raw.comments)) {
    for (const item of raw.comments) {
      const rec = asRecord(item);
      if (!rec) continue;
      const id = String(rec.id ?? rec.databaseId ?? "").trim();
      if (!id) continue;
      const authorRec = asRecord(rec.author);
      const author = String(authorRec?.login ?? rec.author ?? "").trim();
      const body = String(rec.body ?? "").trim();
      const ts = pgMs(typeof rec.createdAt === "string" ? rec.createdAt : null) ?? 0;
      candidates.push({ id, author, body, ts, seq: seq++ });
    }
  }

  if (Array.isArray(raw.reviews)) {
    for (const item of raw.reviews) {
      const rec = asRecord(item);
      if (!rec) continue;
      const id = String(rec.id ?? rec.databaseId ?? "").trim();
      const state = String(rec.state ?? "").toUpperCase();
      const body = String(rec.body ?? "").trim();
      if (!id) continue;
      if (!body && state !== "CHANGES_REQUESTED" && state !== "APPROVED") continue;
      const authorRec = asRecord(rec.author);
      const author = String(authorRec?.login ?? rec.author ?? "").trim();
      const labelBody = body || (state === "CHANGES_REQUESTED" ? "请求修改变更" : state === "APPROVED" ? "批准了此 PR" : "");
      const ts = pgMs(typeof rec.submittedAt === "string" ? rec.submittedAt : typeof rec.createdAt === "string" ? rec.createdAt : null) ?? 0;
      candidates.push({ id: `review:${id}`, author, body: labelBody, ts, seq: seq++ });
    }
  }

  if (!candidates.length) return { id: null, author: null, body: null };
  candidates.sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.seq - b.seq));
  const latest = candidates[candidates.length - 1]!;
  return { id: latest.id, author: latest.author || null, body: latest.body || null };
}

export function parseGhPrSnapshot(raw: Record<string, unknown>): PrSnapshot {
  const latest = extractLatestActivityComment(raw);
  const rollup = Array.isArray(raw.statusCheckRollup)
    ? raw.statusCheckRollup.filter((x): x is Record<string, unknown> => Boolean(asRecord(x)))
    : [];
  return {
    state: String(raw.state ?? "OPEN").trim().toUpperCase() || "OPEN",
    title: typeof raw.title === "string" ? raw.title : null,
    url: typeof raw.url === "string" ? raw.url : null,
    headRefOid: typeof raw.headRefOid === "string" ? raw.headRefOid : typeof raw.headSha === "string" ? raw.headSha : null,
    mergeable: typeof raw.mergeable === "string" ? raw.mergeable : null,
    statusCheckRollup: rollup,
    latestCommentId: latest.id,
    latestCommentAuthor: latest.author,
    latestCommentBody: latest.body,
  };
}

function buildNotifyUrl(watchRow: Pick<PrWatchRow, "conversationId" | "prUrl">, prUrl: string): string | null {
  if (watchRow.conversationId) {
    return `/ask?conv=${watchRow.conversationId}`;
  }
  const fallback = (prUrl || watchRow.prUrl || "").trim();
  return fallback || null;
}

/**
 * Pure state-transition evaluator for a durable PR watch row.
 * Guarantees:
 * - Empty CI checks (`checks.state === "none"`) NEVER prematurely stop watching;
 * - New commits (`headSha` changes) reset `emptyChecksSince` and per-SHA check dedup keys;
 * - CI failures, CI passes, merge conflicts, and new review comments notify at most once per distinct event;
 * - Terminal PR states (`MERGED` / `CLOSED`) and TTL expiration cleanly end the watch.
 */
export function evaluatePrSnapshot(
  watchRow: PrWatchRow,
  snapshot: PrSnapshot,
  nowMs = Date.now(),
): PrSnapshotEvaluation {
  const nowIso = new Date(nowMs).toISOString();
  const prState = String(snapshot.state || "OPEN").trim().toUpperCase() || "OPEN";
  const nextTitle = (snapshot.title ?? watchRow.prTitle ?? "").trim();
  const nextUrl = (snapshot.url ?? watchRow.prUrl ?? "").trim();
  const prevSha = (watchRow.headSha || "").trim();
  const nextSha = (snapshot.headRefOid ?? snapshot.headSha ?? prevSha ?? "").trim().slice(0, 64);
  const shaChanged = Boolean(nextSha && prevSha && nextSha !== prevSha);
  const label = `PR #${watchRow.prNumber}${nextTitle ? ` ${nextTitle}` : ""}`;
  const notifyUrl = buildNotifyUrl(watchRow, nextUrl);
  const checks = summarizePrChecks(snapshot.statusCheckRollup);
  const notifications: PrWatchNotification[] = [];

  // 1) Terminal PR states: MERGED / CLOSED
  if (prState === "MERGED" || prState === "CLOSED") {
    const nextStatus = prState === "MERGED" ? "merged" : "closed";
    if (watchRow.status === "watching") {
      notifications.push({
        kind: "task_done",
        title: prState === "MERGED" ? "PR 已合并" : "PR 已关闭",
        body: `${label} ${prState === "MERGED" ? "已合并" : "已关闭"}，已停止盯控`,
        url: notifyUrl,
      });
    }
    return {
      nextStatus,
      notifications,
      patch: {
        prTitle: nextTitle,
        prUrl: nextUrl,
        headSha: nextSha,
        status: nextStatus,
        lastCheckState: checks.state,
        lastCheckSummary: prState === "MERGED" ? "PR 已合并" : "PR 已关闭",
        hasUnreadAttention: false,
        attentionKind: "",
        attentionSummary: "",
        lastCheckedAt: nowIso,
        updatedAt: nowIso,
      },
    };
  }

  // 2) Expiry check
  const expiresAtMs = pgMs(watchRow.expiresAt);
  if (expiresAtMs !== null && nowMs >= expiresAtMs) {
    if (watchRow.status === "watching") {
      notifications.push({
        kind: "task_done",
        title: "PR 盯控已到期",
        body: `${label} 盯控时长已到期，已停止自动盯控`,
        url: notifyUrl,
      });
    }
    return {
      nextStatus: "timeout",
      notifications,
      patch: {
        prTitle: nextTitle,
        prUrl: nextUrl,
        headSha: nextSha,
        status: "timeout",
        lastCheckState: checks.state,
        lastCheckedAt: nowIso,
        updatedAt: nowIso,
      },
    };
  }

  // 3) Active OPEN PR evaluation
  let nextEmptyChecksSince: string | null = shaChanged ? null : watchRow.emptyChecksSince;
  let nextLastCheckState: string = checks.state;
  let nextLastCheckSummary = watchRow.lastCheckSummary;
  let nextLastNotifiedCheckKey = watchRow.lastNotifiedCheckKey;
  let nextLastNotifiedMergeable = watchRow.lastNotifiedMergeable;
  let nextLastNotifiedCommentId = watchRow.lastNotifiedCommentId;
  let nextHasUnreadAttention = watchRow.hasUnreadAttention;
  let nextAttentionKind = watchRow.attentionKind;
  let nextAttentionSummary = watchRow.attentionSummary;

  let highPriorityAttentionSetThisTick = false;
  const shaKey = nextSha || "unknown";

  if (checks.state === "none") {
    if (!nextEmptyChecksSince) {
      nextEmptyChecksSince = nowIso;
    }
    const emptySinceMs = pgMs(nextEmptyChecksSince) ?? nowMs;
    nextLastCheckState = "none";
    if (nowMs - emptySinceMs >= EMPTY_CHECKS_GRACE_MS) {
      nextLastCheckSummary = "未检测到需要运行的自动检查";
    } else {
      nextLastCheckSummary = "等待 CI 检查注册…";
    }
  } else if (checks.state === "pending") {
    nextEmptyChecksSince = null;
    nextLastCheckState = "pending";
    nextLastCheckSummary = `CI 运行中：${checks.passed} 通过，${checks.pending} 进行中`;
  } else if (checks.state === "failure") {
    nextEmptyChecksSince = null;
    nextLastCheckState = "failure";
    const failedNamesSorted = checks.failedNames.join(",");
    const preview =
      checks.failedNames.slice(0, 3).join("、") +
      (checks.failedNames.length > 3 ? ` 等 ${checks.failedNames.length} 项` : "");
    nextLastCheckSummary = `CI 失败：${checks.failed} 项失败（${preview}），${checks.passed} 项通过`;
    const dedupKey = `${shaKey}:failure:${failedNamesSorted}`.slice(0, 255);
    if (dedupKey !== watchRow.lastNotifiedCheckKey) {
      nextLastNotifiedCheckKey = dedupKey;
      nextHasUnreadAttention = true;
      nextAttentionKind = "ci_failure";
      nextAttentionSummary = `CI 失败：${checks.failed} 项失败（${preview}）`;
      highPriorityAttentionSetThisTick = true;
      notifications.push({
        kind: "risky",
        title: "CI 失败",
        body: `${label}：${checks.failed} 项检查失败（${preview}）`,
        url: notifyUrl,
      });
    }
  } else if (checks.state === "success") {
    nextEmptyChecksSince = null;
    nextLastCheckState = "success";
    nextLastCheckSummary = `${checks.passed} 项检查全部通过`;
    const dedupKey = `${shaKey}:success`.slice(0, 255);
    if (nextAttentionKind === "ci_failure") {
      nextHasUnreadAttention = false;
      nextAttentionKind = "";
      nextAttentionSummary = "";
    }
    if (dedupKey !== watchRow.lastNotifiedCheckKey) {
      nextLastNotifiedCheckKey = dedupKey;
      notifications.push({
        kind: "task_done",
        title: "CI 通过",
        body: `${label}：${checks.passed} 项检查全部通过`,
        url: notifyUrl,
      });
    }
  }

  // 4) Merge conflict tracking
  const mergeable = String(snapshot.mergeable || "").trim().toUpperCase();
  if (mergeable === "CONFLICTING") {
    if (watchRow.lastNotifiedMergeable !== "CONFLICTING") {
      nextLastNotifiedMergeable = "CONFLICTING";
      nextHasUnreadAttention = true;
      nextAttentionKind = "merge_conflict";
      nextAttentionSummary = "存在合并冲突，需要处理";
      highPriorityAttentionSetThisTick = true;
      notifications.push({
        kind: "risky",
        title: "PR 存在合并冲突",
        body: `${label}：存在合并冲突，需要处理`,
        url: notifyUrl,
      });
    }
  } else if (mergeable === "MERGEABLE") {
    nextLastNotifiedMergeable = "MERGEABLE";
    if (nextAttentionKind === "merge_conflict") {
      nextHasUnreadAttention = false;
      nextAttentionKind = "";
      nextAttentionSummary = "";
    }
  }

  // 5) New review/PR comment tracking (skip initial baseline capture on first poll)
  const latestCommentId = (snapshot.latestCommentId ?? "").trim().slice(0, 128);
  const isInitialBaseline = !watchRow.lastCheckedAt && !watchRow.lastNotifiedCommentId;
  if (latestCommentId) {
    if (isInitialBaseline) {
      nextLastNotifiedCommentId = latestCommentId;
    } else if (latestCommentId !== watchRow.lastNotifiedCommentId) {
      nextLastNotifiedCommentId = latestCommentId;
      const author = (snapshot.latestCommentAuthor ?? "").trim() || "评审人";
      const bodyPreview = (snapshot.latestCommentBody ?? "").replace(/\s+/g, " ").trim().slice(0, 140);
      const commentSummary = bodyPreview ? `${author}: ${bodyPreview}` : `${author} 发表了新的评论`;
      if (!highPriorityAttentionSetThisTick) {
        nextHasUnreadAttention = true;
        nextAttentionKind = "review_comment";
        nextAttentionSummary = commentSummary;
      }
      notifications.push({
        kind: "task_done",
        title: "PR 有新评论",
        body: `${label} · ${commentSummary}`,
        url: notifyUrl,
      });
    }
  }

  return {
    nextStatus: "watching",
    notifications,
    patch: {
      prTitle: nextTitle,
      prUrl: nextUrl,
      headSha: nextSha,
      status: "watching",
      lastCheckState: nextLastCheckState,
      lastCheckSummary: nextLastCheckSummary,
      lastNotifiedCheckKey: nextLastNotifiedCheckKey,
      lastNotifiedMergeable: nextLastNotifiedMergeable,
      lastNotifiedCommentId: nextLastNotifiedCommentId,
      hasUnreadAttention: nextHasUnreadAttention,
      attentionKind: nextAttentionKind,
      attentionSummary: nextAttentionSummary,
      emptyChecksSince: nextEmptyChecksSince,
      lastCheckedAt: nowIso,
      updatedAt: nowIso,
    },
  };
}

export function serializePrWatch(row: PrWatchRow): Record<string, unknown> {
  return {
    id: row.id,
    user_id: row.userId,
    device_id: row.deviceId,
    cwd: row.cwd,
    repo: row.repo,
    pr_number: row.prNumber,
    pr_url: row.prUrl,
    pr_title: row.prTitle,
    head_sha: row.headSha,
    conversation_id: row.conversationId,
    status: row.status,
    last_check_state: row.lastCheckState,
    last_check_summary: row.lastCheckSummary,
    has_unread_attention: row.hasUnreadAttention,
    attention_kind: row.attentionKind,
    attention_summary: row.attentionSummary,
    empty_checks_since: pgToIso(row.emptyChecksSince),
    last_checked_at: pgToIso(row.lastCheckedAt),
    expires_at: pgToIso(row.expiresAt),
    created_at: pgToIso(row.createdAt),
    updated_at: pgToIso(row.updatedAt),
  };
}

export interface UpsertPrWatchOptions {
  userId: string;
  deviceId: string;
  cwd: string;
  prNumber: number;
  conversationId?: string | null;
  prTitle?: string;
  prUrl?: string;
  repo?: string;
  headSha?: string;
  ttlMs?: number;
}

export async function upsertPrWatch(deps: Pick<Deps, "db">, opts: UpsertPrWatchOptions): Promise<PrWatchRow> {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const ttlMs = Math.max(60_000, opts.ttlMs ?? DEFAULT_WATCH_TTL_MS);
  const expiresIso = new Date(nowMs + ttlMs).toISOString();
  const cwd = opts.cwd.trim();
  const deviceId = opts.deviceId.trim().slice(0, 128);
  const prTitle = (opts.prTitle ?? "").trim();
  const prUrl = (opts.prUrl ?? "").trim();
  const repo = (opts.repo ?? "").trim().slice(0, 255);
  const headSha = (opts.headSha ?? "").trim().slice(0, 64);

  const conflictSet: Partial<typeof prWatches.$inferInsert> = {
    status: "watching",
    expiresAt: expiresIso,
    emptyChecksSince: null,
    updatedAt: nowIso,
  };
  if (opts.conversationId !== undefined) conflictSet.conversationId = opts.conversationId;
  if (prTitle) conflictSet.prTitle = prTitle;
  if (prUrl) conflictSet.prUrl = prUrl;
  if (repo) conflictSet.repo = repo;
  if (headSha) conflictSet.headSha = headSha;

  const [row] = await deps.db
    .insert(prWatches)
    .values(
      withoutNul({
        id: randomUUID(),
        userId: opts.userId,
        deviceId,
        cwd,
        repo,
        prNumber: opts.prNumber,
        prUrl,
        prTitle,
        headSha,
        conversationId: opts.conversationId ?? null,
        status: "watching",
        lastCheckState: "pending",
        lastCheckSummary: "",
        lastNotifiedCheckKey: "",
        lastNotifiedCommentId: "",
        lastNotifiedMergeable: "",
        hasUnreadAttention: false,
        attentionKind: "",
        attentionSummary: "",
        emptyChecksSince: null,
        lastCheckedAt: null,
        expiresAt: expiresIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      }),
    )
    .onConflictDoUpdate({
      target: [prWatches.userId, prWatches.deviceId, prWatches.cwd, prWatches.prNumber],
      set: withoutNul(conflictSet),
    })
    .returning();

  if (!row) {
    throw new HttpError(500, "创建或更新 PR 盯控记录失败");
  }
  return row;
}

export async function listUserPrWatches(db: Db, userId: string, limit = 50): Promise<PrWatchRow[]> {
  return db
    .select()
    .from(prWatches)
    .where(eq(prWatches.userId, userId))
    .orderBy(desc(prWatches.updatedAt))
    .limit(Math.max(1, Math.min(limit, 200)));
}

export async function stopUserPrWatch(db: Db, userId: string, watchId: string): Promise<PrWatchRow | null> {
  const id = normalizeUuid(watchId);
  if (!id) return null;
  const nowIso = new Date().toISOString();
  const [row] = await db
    .update(prWatches)
    .set({
      status: "stopped",
      hasUnreadAttention: false,
      attentionKind: "",
      attentionSummary: "",
      updatedAt: nowIso,
    })
    .where(and(eq(prWatches.id, id), eq(prWatches.userId, userId)))
    .returning();
  return row ?? null;
}

export interface PollPrWatchResult {
  status: string;
  notified: number;
  skipped?: boolean;
  transientError?: number;
  error?: string;
}

export async function pollPrWatchOnce(
  deps: Deps,
  watch: PrWatchRow,
  runGhFn: RunGhFn,
  opts?: { user?: UserRow; nowMs?: number },
): Promise<PollPrWatchResult> {
  if (watch.status !== "watching") {
    return { status: watch.status, notified: 0, skipped: true };
  }
  const nowMs = opts?.nowMs ?? Date.now();
  let user = opts?.user;
  if (!user) {
    const [u] = await deps.db.select().from(users).where(eq(users.id, watch.userId)).limit(1);
    if (!u) {
      return { status: watch.status, notified: 0, skipped: true };
    }
    user = u;
  }

  let rawOut: string;
  try {
    rawOut = await runGhFn(
      deps,
      user,
      watch.deviceId,
      watch.cwd,
      `pr view ${watch.prNumber} --json ${PR_WATCH_VIEW_FIELDS}`,
      30,
    );
  } catch (err) {
    const expiresAtMs = pgMs(watch.expiresAt);
    if (expiresAtMs !== null && nowMs >= expiresAtMs) {
      const nowIso = new Date(nowMs).toISOString();
      const updated = await deps.db
        .update(prWatches)
        .set({ status: "timeout", lastCheckedAt: nowIso, updatedAt: nowIso })
        .where(and(eq(prWatches.id, watch.id), eq(prWatches.userId, watch.userId), eq(prWatches.status, "watching")))
        .returning({ id: prWatches.id });
      if (updated.length) {
        const label = `PR #${watch.prNumber}${watch.prTitle ? ` ${watch.prTitle}` : ""}`;
        await notifyUser(deps, watch.userId, "task_done", "PR 盯控已到期", `${label} 盯控时长已到期，已停止自动盯控`, {
          url: buildNotifyUrl(watch, watch.prUrl),
        }).catch((diagErr) => {
          logServerDiagIfUnexpected("pr-watcher.pollPrWatchOnce.expireNotify", diagErr);
        });
      }
      return { status: "timeout", notified: updated.length ? 1 : 0 };
    }
    if (err instanceof HttpError && (err.status === 503 || err.status === 504)) {
      // Device offline or transient gh timeout: keep watching without mutating terminal status.
      return { status: "watching", notified: 0, transientError: err.status };
    }
    logServerDiagIfUnexpected("pr-watcher.pollPrWatchOnce.runGh", err, {
      watchId: watch.id,
      prNumber: watch.prNumber,
    });
    return {
      status: "watching",
      notified: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(rawOut);
    const rec = asRecord(raw);
    if (!rec) throw new Error("gh output is not a JSON object");
    parsed = rec;
  } catch (err) {
    logServerDiagIfUnexpected("pr-watcher.pollPrWatchOnce.parseJson", err, {
      watchId: watch.id,
      prNumber: watch.prNumber,
    });
    return { status: "watching", notified: 0, error: "invalid_gh_json" };
  }

  const snapshot = parseGhPrSnapshot(parsed);
  const evaluation = evaluatePrSnapshot(watch, snapshot, nowMs);

  const updated = await deps.db
    .update(prWatches)
    .set(withoutNul(evaluation.patch))
    .where(and(eq(prWatches.id, watch.id), eq(prWatches.userId, watch.userId), eq(prWatches.status, "watching")))
    .returning({ id: prWatches.id });

  if (!updated.length) {
    // Watch was concurrently stopped/updated to non-watching state; suppress stale notifications.
    return { status: "stopped", notified: 0, skipped: true };
  }

  let notified = 0;
  for (const n of evaluation.notifications) {
    try {
      await notifyUser(deps, watch.userId, n.kind, n.title, n.body, { url: n.url });
      notified++;
    } catch (diagErr) {
      logServerDiagIfUnexpected("pr-watcher.pollPrWatchOnce.notify", diagErr, {
        watchId: watch.id,
        title: n.title,
      });
    }
  }
  return { status: evaluation.nextStatus, notified };
}

export interface TickActivePrWatchesResult {
  locked: boolean;
  checked: number;
  notified: number;
  errors: number;
}

export async function tickActivePrWatches(
  deps: Deps,
  runGhFn: RunGhFn,
  opts?: { limit?: number; nowMs?: number; concurrency?: number },
): Promise<TickActivePrWatchesResult> {
  const tok = await cluster.tryLock(PR_WATCH_TICK_LOCK_KEY, 55);
  if (!tok) {
    return { locked: false, checked: 0, notified: 0, errors: 0 };
  }
  try {
    const limit = Math.max(1, Math.min(opts?.limit ?? 40, 100));
    const watches = await deps.db
      .select()
      .from(prWatches)
      .where(eq(prWatches.status, "watching"))
      .orderBy(asc(prWatches.lastCheckedAt))
      .limit(limit);

    if (!watches.length) {
      return { locked: true, checked: 0, notified: 0, errors: 0 };
    }

    const userIds = [...new Set(watches.map((w) => w.userId))];
    const userRows = await deps.db.select().from(users).where(inArray(users.id, userIds));
    const userById = new Map<string, UserRow>(userRows.map((u) => [u.id, u]));

    let checked = 0;
    let notified = 0;
    let errors = 0;
    const concurrency = Math.max(1, Math.min(opts?.concurrency ?? 4, 8));
    let cursor = 0;

    const worker = async () => {
      while (cursor < watches.length) {
        const idx = cursor++;
        const watch = watches[idx]!;
        const user = userById.get(watch.userId);
        if (!user) continue;
        try {
          const res = await pollPrWatchOnce(deps, watch, runGhFn, { user, nowMs: opts?.nowMs });
          checked++;
          notified += res.notified;
          if (res.error) errors++;
        } catch (err) {
          errors++;
          logServerDiagIfUnexpected("pr-watcher.tickActivePrWatches.item", err, {
            watchId: watch.id,
            prNumber: watch.prNumber,
          });
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, watches.length) }, () => worker()));
    return { locked: true, checked, notified, errors };
  } finally {
    await cluster.unlock(PR_WATCH_TICK_LOCK_KEY, tok).catch((diagErr) => {
      logServerDiagIfUnexpected("pr-watcher.tickActivePrWatches.unlock", diagErr);
    });
  }
}
