import { existsSync } from "node:fs";
import { access } from "node:fs/promises";

import type { UploadResult } from "../ingest.js";
import {
  BACKOFF_MAX_MS,
  BACKOFF_MIN_MS,
  DEBOUNCE_MS,
  FILE_BACKOFF_MAX_MS,
  FILE_BACKOFF_MIN_MS,
  isJsonl,
  LARGE_FILE_BYTES,
  LARGE_FILE_GAP_MS,
  sleep,
  WHOLE_BATCH_FILES,
  type CollectStats,
  type Log,
} from "./constants.js";

export interface UploadQueueCallbacks {
  isDisposed: () => boolean;
  syncFile: (file: string, toolId: string, fromBacklog: boolean) => Promise<boolean>;
  syncWholeFiles: (items: [string, string][], fromBacklog?: boolean) => Promise<boolean>;
  onDebounceDue?: (file: string, toolId: string) => void;
  backoffMinMs?: number;
  backoffMaxMs?: number;
  fileBackoffMinMs?: number;
  fileBackoffMaxMs?: number;
  log: Log;
}

/**
 * Dual-lane priority upload queue (live changed files preempt backlog scan/resync files),
 * per-file/global exponential backoff, large-file debounce throttling, and collection telemetry.
 */
/** Upper bound on per-file tracking maps so deleted or virtual entries cannot grow unboundedly. */
const MAX_TRACKED_FILES = 10_000;
const PRUNE_CONCURRENCY = 32;

function diskPathOf(key: string): string {
  const hashIdx = key.indexOf("#");
  return hashIdx > 0 ? key.slice(0, hashIdx) : key;
}

async function defaultExistsAsync(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

export class UploadQueue {
  private readonly failures = new Map<string, number>();
  /** When a file the server turned down may go again */
  private readonly retryAt = new Map<string, number>();
  private readonly debounce = new Map<string, NodeJS.Timeout>();
  readonly lastUpload = new Map<string, number>();
  /** Files that just changed */
  readonly urgent: [string, string][] = [];
  /** Files a scan, resync or reconcile found */
  readonly queue: [string, string][] = [];
  private readonly queued = new Set<string>();
  private backoffUntil = 0;
  private retryableFailures = 0;
  private backoffTimer: NodeJS.Timeout | undefined;
  private backoffResolve: (() => void) | undefined;
  private _processing = false;
  private pruning: Promise<number> | null = null;
  private readonly counters = { uploads: 0, bytes: 0, conflicts: 0, reconciled: 0, resent: 0 };
  private lastUploadAt: number | null = null;
  private lastReconcileAt: number | null = null;
  private lastError: { message: string; at: number } | null = null;
  private readonly startedAt = Date.now();

  constructor(private readonly cb: UploadQueueCallbacks) {}

  get processing(): boolean {
    return this._processing;
  }

  /** Upload a changed file after it settles; a large one at most every LARGE_FILE_GAP_MS. */
  schedule(file: string, toolId: string, currentOffset: number): void {
    const large = currentOffset >= LARGE_FILE_BYTES;
    const pending = this.debounce.get(file);
    if (pending && large) return; // already due: it reads up to the end when it runs
    clearTimeout(pending);
    const sinceLast = Date.now() - (this.lastUpload.get(file) ?? 0);
    const delay = large ? Math.max(DEBOUNCE_MS, LARGE_FILE_GAP_MS - sinceLast) : DEBOUNCE_MS;
    const timer = setTimeout(() => {
      this.debounce.delete(file);
      if (this.cb.onDebounceDue) this.cb.onDebounceDue(file, toolId);
      else this.enqueue(file, toolId, true);
    }, delay);
    timer.unref?.();
    this.debounce.set(file, timer);
  }

  /** Queue a file to go up; `urgent`: it just changed, so it goes before what a scan found. */
  enqueue(file: string, toolId: string, urgent = false): void {
    if (this.cb.isDisposed()) return;
    if (this.queued.has(file)) {
      if (!urgent) return;
      const i = this.queue.findIndex(([f]) => f === file);
      if (i === -1) return; // already among the urgent ones
      this.queue.splice(i, 1);
    }
    this.queued.add(file);
    (urgent ? this.urgent : this.queue).push([file, toolId]);
    void this.process();
  }

  /** A file from the backlog that stopped for the urgent ones: first in the backlog again. */
  resumeFirst(file: string, toolId: string): void {
    if (this.queued.has(file)) {
      const i = this.queue.findIndex(([f]) => f === file);
      if (i === -1) return; // it changed meanwhile: among the urgent ones
      this.queue.splice(i, 1);
    }
    this.queued.add(file);
    this.queue.unshift([file, toolId]);
  }

  /**
   * Re-queues a file after a transient retryable upload failure while preserving lane priority
   * (`urgent` stays ahead of backlog). The processing loop waits for `backoffUntil` before retrying.
   */
  requeueForRetry(file: string, toolId: string, urgent: boolean): void {
    if (this.cb.isDisposed()) return;
    if (this.queued.has(file)) {
      if (!urgent) return;
      const i = this.queue.findIndex(([f]) => f === file);
      if (i === -1) return; // already in urgent lane
      this.queue.splice(i, 1);
    }
    this.queued.add(file);
    (urgent ? this.urgent : this.queue).unshift([file, toolId]);
    void this.process();
  }

  hasUrgent(): boolean {
    return this.urgent.length > 0;
  }

  hasFailure(file: string): boolean {
    return this.failures.has(file);
  }

  /** Whether uploads are currently paused by global retryable backoff or (when `file` is given) per-file rejection backoff. */
  isBackedOff(file?: string, now = Date.now()): boolean {
    if (this.backoffUntil > now) return true;
    if (file !== undefined && (this.retryAt.get(file) ?? 0) > now) return true;
    return false;
  }

  clearAllFailures(): void {
    this.failures.clear();
    this.retryAt.clear();
  }

  clearFileFailure(file: string): void {
    this.failures.delete(file);
    this.retryAt.delete(file);
  }

  /** Drops all per-file tracking state for a disappeared or unwatched file. */
  forgetFile(file: string): void {
    this.failures.delete(file);
    this.retryAt.delete(file);
    this.lastUpload.delete(file);
    const pending = this.debounce.get(file);
    if (pending) {
      clearTimeout(pending);
      this.debounce.delete(file);
    }
  }

  /** Prunes stale entries for files that no longer exist on disk (sync compatibility helper). */
  pruneMissing(exists: (p: string) => boolean = existsSync): void {
    const checked = new Map<string, boolean>();
    const fileGone = (key: string): boolean => {
      const diskPath = diskPathOf(key);
      let ok = checked.get(diskPath);
      if (ok === undefined) {
        ok = exists(diskPath);
        checked.set(diskPath, ok);
      }
      return !ok;
    };
    for (const f of [...this.failures.keys()]) if (fileGone(f)) this.failures.delete(f);
    for (const f of [...this.retryAt.keys()]) if (fileGone(f)) this.retryAt.delete(f);
    for (const f of [...this.lastUpload.keys()]) if (fileGone(f)) this.lastUpload.delete(f);
  }

  /**
   * Asynchronously prunes stale entries with bounded concurrency (`fs.promises.access` by default),
   * avoiding synchronous `existsSync` stalls on the event loop during periodic rescans.
   */
  pruneMissingAsync(
    exists: (p: string) => Promise<boolean> = defaultExistsAsync,
    concurrency = PRUNE_CONCURRENCY,
  ): Promise<number> {
    if (this.pruning) return this.pruning;
    const run = (async (): Promise<number> => {
      const failureSnap = [...this.failures.entries()];
      const retrySnap = [...this.retryAt.entries()];
      const uploadSnap = [...this.lastUpload.entries()];
      const uniquePaths = new Set<string>();
      for (const [k] of failureSnap) uniquePaths.add(diskPathOf(k));
      for (const [k] of retrySnap) uniquePaths.add(diskPathOf(k));
      for (const [k] of uploadSnap) uniquePaths.add(diskPathOf(k));
      if (uniquePaths.size === 0) return 0;

      const paths = [...uniquePaths];
      const missing = new Set<string>();
      let cursor = 0;
      const workers = Math.min(Math.max(1, concurrency), paths.length);
      await Promise.all(
        Array.from({ length: workers }, async () => {
          for (;;) {
            if (this.cb.isDisposed()) return;
            const idx = cursor++;
            if (idx >= paths.length) return;
            const p = paths[idx]!;
            let ok = false;
            try {
              ok = await exists(p);
            } catch {
              ok = false;
            }
            if (!ok) missing.add(p);
          }
        }),
      );
      if (this.cb.isDisposed() || missing.size === 0) return 0;

      let pruned = 0;
      for (const [k, val] of failureSnap) {
        if (missing.has(diskPathOf(k)) && this.failures.get(k) === val) {
          this.failures.delete(k);
          pruned++;
        }
      }
      for (const [k, val] of retrySnap) {
        if (missing.has(diskPathOf(k)) && this.retryAt.get(k) === val) {
          this.retryAt.delete(k);
          pruned++;
        }
      }
      for (const [k, val] of uploadSnap) {
        if (missing.has(diskPathOf(k)) && this.lastUpload.get(k) === val) {
          this.lastUpload.delete(k);
          pruned++;
        }
      }
      return pruned;
    })().finally(() => {
      if (this.pruning === run) this.pruning = null;
    });
    this.pruning = run;
    return run;
  }

  private trimMap<V>(map: Map<string, V>): void {
    while (map.size > MAX_TRACKED_FILES) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  recordUploaded(file: string, bytes: number): void {
    const now = Date.now();
    this.lastUpload.delete(file);
    this.lastUpload.set(file, now);
    this.trimMap(this.lastUpload);
    this.lastUploadAt = now;
    this.failures.delete(file);
    this.retryAt.delete(file);
    this.retryableFailures = 0;
    this.backoffUntil = 0;
    this.wakeBackoff();
    this.counters.uploads++;
    this.counters.bytes += bytes;
  }

  /**
   * An upload that failed: everything waits a while when it may pass, the file alone when it was
   * turned down. `wait: false` only counts it (one file of a batch the rest of which went in).
   */
  recordFailed(file: string, result: UploadResult, wait = true): number {
    const fails = (this.failures.get(file) ?? 0) + 1;
    this.failures.delete(file);
    this.failures.set(file, fails);
    this.trimMap(this.failures);
    this.lastError = { message: result.error ?? "upload failed", at: Date.now() };
    if (!wait) return fails;
    if (result.retryable !== false) {
      this.retryableFailures++;
      const minMs = this.cb.backoffMinMs ?? BACKOFF_MIN_MS;
      const maxMs = this.cb.backoffMaxMs ?? BACKOFF_MAX_MS;
      this.backoffUntil = Date.now() + Math.min(minMs * 2 ** (this.retryableFailures - 1), maxMs);
    } else {
      const fileMinMs = this.cb.fileBackoffMinMs ?? FILE_BACKOFF_MIN_MS;
      const fileMaxMs = this.cb.fileBackoffMaxMs ?? FILE_BACKOFF_MAX_MS;
      this.retryAt.delete(file);
      this.retryAt.set(file, Date.now() + Math.min(fileMinMs * 2 ** (fails - 1), fileMaxMs));
      this.trimMap(this.retryAt);
    }
    return fails;
  }

  recordConflict(): void {
    this.counters.conflicts++;
  }

  recordReconciled(changed: number): void {
    this.lastReconcileAt = Date.now();
    this.counters.reconciled += changed;
  }

  recordResent(found: number): void {
    this.counters.resent += found;
  }

  stats(offsetFilesCount: number): CollectStats {
    const iso = (t: number | null | undefined) => (t ? new Date(t).toISOString() : null);
    return {
      files: offsetFilesCount,
      queued: this.urgent.length + this.queue.length,
      urgent: this.urgent.length,
      failing: this.failures.size,
      backoff_until: this.backoffUntil > Date.now() ? iso(this.backoffUntil) : null,
      ...this.counters,
      last_upload_at: iso(this.lastUploadAt),
      last_reconcile_at: iso(this.lastReconcileAt),
      last_error: this.lastError?.message.slice(0, 300) ?? null,
      last_error_at: iso(this.lastError?.at),
      started_at: new Date(this.startedAt).toISOString(),
    };
  }

  dispose(): void {
    for (const t of this.debounce.values()) clearTimeout(t);
    this.debounce.clear();
    this.wakeBackoff();
    this.queue.length = 0;
    this.urgent.length = 0;
    this.queued.clear();
  }

  private waitForBackoff(ms: number): Promise<void> {
    if (ms <= 0 || this.cb.isDisposed()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.backoffResolve = resolve;
      this.backoffTimer = setTimeout(() => {
        this.backoffTimer = undefined;
        this.backoffResolve = undefined;
        resolve();
      }, ms);
      this.backoffTimer.unref?.();
    });
  }

  private wakeBackoff(): void {
    if (this.backoffTimer) {
      clearTimeout(this.backoffTimer);
      this.backoffTimer = undefined;
    }
    if (this.backoffResolve) {
      const resolve = this.backoffResolve;
      this.backoffResolve = undefined;
      resolve();
    }
  }

  /** `first` and up to a batch more of the queued files (in its lane) that go up whole. */
  private takeWholeFiles(first: [string, string], lane: [string, string][] = this.queue): [string, string][] {
    const group = [first];
    for (let i = 0; i < lane.length && group.length < WHOLE_BATCH_FILES; ) {
      const item = lane[i]!;
      if (isJsonl(item[0]) || (this.retryAt.get(item[0]) ?? 0) > Date.now()) {
        i++;
        continue;
      }
      lane.splice(i, 1);
      this.queued.delete(item[0]);
      group.push(item);
    }
    return group;
  }

  private async process(): Promise<void> {
    if (this._processing || this.cb.isDisposed()) return;
    this._processing = true;
    try {
      await sleep(0); // a scan enqueues its files in one go: let it finish, so they can go up together
      while (!this.cb.isDisposed()) {
        const wait = this.backoffUntil - Date.now();
        if (wait > 0) {
          await this.waitForBackoff(wait);
          continue;
        }
        const lane = this.urgent.length ? this.urgent : this.queue;
        if (!lane.length) break;
        const fromBacklog = lane === this.queue;
        const [file, toolId] = lane.shift()!;
        this.queued.delete(file);
        if ((this.retryAt.get(file) ?? 0) > Date.now()) continue; // the rescan brings it back once it may go
        let uploaded = false;
        try {
          uploaded = isJsonl(file)
            ? await this.cb.syncFile(file, toolId, fromBacklog)
            : await this.cb.syncWholeFiles(this.takeWholeFiles([file, toolId], lane), fromBacklog);
        } catch (e) {
          this.cb.log(`Error syncing ${file}: ${e instanceof Error ? e.message : e}`);
        }
        if (uploaded && this.backoffUntil <= Date.now() && (this.urgent.length || this.queue.length)) await sleep(100);
      }
    } finally {
      this._processing = false;
    }
  }
}
