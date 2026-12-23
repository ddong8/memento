import { mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { AgyConversationStateReader } from "../src/agy-acp-runner/helpers.js";
import type { CollectorConfig } from "../src/config.js";
import { ENV_CACHE_TTL_MS, executionEnvironment, resetExecutionEnvironmentCache } from "../src/exec-env.js";
import type { IngestClient, IngestDocument, UploadResult } from "../src/ingest.js";
import { ReadOnlySqliteCache, sqliteRun, sqliteRunBatch, sqliteStatFingerprint } from "../src/sqlite.js";
import { createCoalescedProbeRunner } from "../src/task-runner-process.js";
import { WatcherStateStore } from "../src/watcher/state-store.js";
import { syncJsonlFile, syncWholeFilesBatch, type SyncFilesContext } from "../src/watcher/sync-files.js";
import { UploadQueue } from "../src/watcher/upload-queue.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  resetExecutionEnvironmentCache();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("executionEnvironment single-flight deduplication and cache TTL", () => {
  it("shares a single login-shell / registry probe across concurrent callers and returns isolated copies", async () => {
    resetExecutionEnvironmentCache();
    expect(ENV_CACHE_TTL_MS).toBeGreaterThanOrEqual(10 * 60_000);

    let probes = 0;
    const probeUnix = async () => {
      probes++;
      await new Promise((r) => setTimeout(r, 40));
      return "/usr/local/bin:/usr/bin";
    };
    const probeWin = async () => {
      probes++;
      await new Promise((r) => setTimeout(r, 40));
      return [];
    };

    const opts = { probeLoginShellPath: probeUnix, probeWindowsRegistryPath: probeWin };
    const results = await Promise.all([
      executionEnvironment(opts),
      executionEnvironment(opts),
      executionEnvironment(opts),
      executionEnvironment(opts),
      executionEnvironment(opts),
    ]);

    expect(probes).toBe(1);
    expect(results).toHaveLength(5);
    // Callers receive independent shallow copies so mutating one does not pollute the cache or siblings.
    results[0]!.MEMENTO_MUTATION_TEST = "dirty";
    const cached = await executionEnvironment(opts);
    expect(probes).toBe(1);
    expect(cached.MEMENTO_MUTATION_TEST).toBeUndefined();

    // Explicit refresh triggers a new probe.
    await executionEnvironment({ ...opts, refresh: true });
    expect(probes).toBe(2);

    // Cache reset clears cache and triggers a fresh probe.
    resetExecutionEnvironmentCache();
    await executionEnvironment(opts);
    expect(probes).toBe(3);
  });

  it("prevents an older in-flight probe from poisoning cache after resetExecutionEnvironmentCache()", async () => {
    resetExecutionEnvironmentCache();
    const extraDir = makeTempDir("exec-env-reset-");
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let calls = 0;

    const first = executionEnvironment({
      probeLoginShellPath: async () => {
        calls++;
        await firstGate;
        return undefined;
      },
      probeWindowsRegistryPath: async () => {
        calls++;
        await firstGate;
        return [];
      },
    });

    // Reset while first probe is still in flight; start a second probe that resolves with extraDir.
    resetExecutionEnvironmentCache();
    const second = await executionEnvironment({
      probeLoginShellPath: async () => {
        calls++;
        return extraDir;
      },
      probeWindowsRegistryPath: async () => {
        calls++;
        return [extraDir];
      },
    });

    releaseFirst();
    await first;

    const after = await executionEnvironment({
      probeLoginShellPath: async () => {
        calls++;
        return undefined;
      },
      probeWindowsRegistryPath: async () => {
        calls++;
        return [];
      },
    });

    expect(calls).toBe(2);
    const pathKey = Object.keys(after).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
    expect(after[pathKey]).toBe(second[pathKey]);
    expect(after[pathKey]).toContain(extraDir);
  });
});

describe("UploadQueue retryable failure re-enqueueing", () => {
  function buildHarness(opts: {
    ingestDocument: (doc: IngestDocument) => Promise<UploadResult>;
    ingestBatch?: (docs: IngestDocument[]) => Promise<UploadResult[]>;
    backoffMinMs?: number;
  }) {
    const home = makeTempDir("upload-retry-");
    const projDir = join(home, ".claude", "projects", "-tmp-demo");
    mkdirSync(projDir, { recursive: true });
    const state = new WatcherStateStore(home);
    let disposed = false;
    const config = {
      serverUrl: "http://127.0.0.1:1",
      token: "tok",
      deviceId: "d1",
      deviceName: "dev",
      platform: "Darwin",
      extraWatchDirs: [],
    } as CollectorConfig;
    const ingest = {
      ingestDocument: opts.ingestDocument,
      ingestBatch: opts.ingestBatch ?? (async (docs: IngestDocument[]) => Promise.all(docs.map((d) => opts.ingestDocument(d)))),
      reconcile: async () => null,
    } as unknown as IngestClient;

    const queue = new UploadQueue({
      isDisposed: () => disposed,
      syncFile: (file, toolId, fromBacklog) =>
        syncJsonlFile(makeCtx(), file, toolId, `projects/-tmp-demo/${file.split(/[/\\]/).pop()}`, fromBacklog),
      syncWholeFiles: (items, fromBacklog) => syncWholeFilesBatch(makeCtx(), items, fromBacklog),
      backoffMinMs: opts.backoffMinMs ?? 40,
      backoffMaxMs: 200,
      log: () => {},
    });

    const makeCtx = (): SyncFilesContext => ({
      config,
      ingest,
      state,
      queue,
      home,
      log: () => {},
      isDisposed: () => disposed,
      toolOf: () => "claude_code",
      clearScannedStat: () => {},
      sqliteDbSignatures: new Map(),
    });

    return {
      home,
      projDir,
      state,
      queue,
      dispose: () => {
        disposed = true;
        queue.dispose();
      },
    };
  }

  async function waitUntil(pred: () => boolean, timeoutMs = 2_000): Promise<void> {
    const start = Date.now();
    while (!pred()) {
      if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for condition");
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  it("automatically retries a retryable JSONL failure right after backoff expires while preserving urgent priority", async () => {
    const attempts: { file: string; at: number }[] = [];
    let urgentFailuresLeft = 1;

    const h = buildHarness({
      backoffMinMs: 50,
      ingestDocument: async (doc) => {
        attempts.push({ file: doc.relativePath, at: Date.now() });
        if (doc.relativePath.endsWith("urgent.jsonl") && urgentFailuresLeft > 0) {
          urgentFailuresLeft--;
          return { ok: false, retryable: true, error: "HTTP 503: temporary" };
        }
        return { ok: true };
      },
    });

    try {
      const urgentFile = join(h.projDir, "urgent.jsonl");
      const backlogFile = join(h.projDir, "backlog.jsonl");
      const row = `${JSON.stringify({ type: "user", cwd: "/tmp/demo", message: { role: "user", content: "hello" } })}\n`;
      writeFileSync(urgentFile, row, "utf8");
      writeFileSync(backlogFile, row, "utf8");

      h.queue.enqueue(backlogFile, "claude_code", false);
      h.queue.enqueue(urgentFile, "claude_code", true);

      await waitUntil(() => !h.queue.processing && h.queue.urgent.length === 0 && h.queue.queue.length === 0 && attempts.length >= 3);

      // Urgent file ran first, failed retryably, waited >= backoff (~50ms), retried STILL ahead of backlog, then backlog ran.
      expect(attempts.map((a) => a.file.split("/").pop())).toEqual(["urgent.jsonl", "urgent.jsonl", "backlog.jsonl"]);
      const gapMs = attempts[1]!.at - attempts[0]!.at;
      expect(gapMs).toBeGreaterThanOrEqual(35);
      expect(gapMs).toBeLessThan(1_000);
      expect(h.state.offsets.get(urgentFile)).toBe(Buffer.byteLength(row));
      expect(h.queue.stats(2)).toMatchObject({ uploads: 2, failing: 0, backoff_until: null });
    } finally {
      h.dispose();
    }
  });

  it("automatically retries retryable whole-file batch failures after backoff without re-enqueueing non-retryable rejections", async () => {
    const batchAttempts: string[][] = [];
    const singleAttempts: string[] = [];
    let transientFails = 1;

    const h = buildHarness({
      backoffMinMs: 40,
      ingestDocument: async (doc) => {
        singleAttempts.push(doc.relativePath);
        if (doc.relativePath.endsWith("retry-one.md") && transientFails > 0) {
          transientFails--;
          return { ok: false, retryable: true, error: "HTTP 502" };
        }
        return { ok: true };
      },
      ingestBatch: async (docs) => {
        batchAttempts.push(docs.map((d) => d.relativePath.split("/").pop()!));
        if (batchAttempts.length === 1) {
          return docs.map((d) =>
            d.relativePath.endsWith("reject.md")
              ? { ok: false, retryable: false, error: "HTTP 413" }
              : { ok: false, retryable: true, error: "HTTP 503" },
          );
        }
        return docs.map(() => ({ ok: true }));
      },
    });

    try {
      const f1 = join(h.projDir, "a.md");
      const f2 = join(h.projDir, "reject.md");
      writeFileSync(f1, "# note a\n", "utf8");
      writeFileSync(f2, "# too large\n", "utf8");

      h.queue.enqueue(f1, "claude_code", true);
      h.queue.enqueue(f2, "claude_code", true);

      await waitUntil(() => !h.queue.processing && h.queue.urgent.length === 0 && h.queue.queue.length === 0 && singleAttempts.length >= 1);

      // First call sent both in batch; `a.md` (retryable) was re-enqueued & succeeded via single upload, `reject.md` (non-retryable) was NOT re-enqueued.
      expect(batchAttempts).toEqual([["a.md", "reject.md"]]);
      expect(singleAttempts.map((p) => p.split("/").pop())).toEqual(["a.md"]);
      expect(h.state.mtimes.has(f1)).toBe(true);
      expect(h.state.mtimes.has(f2)).toBe(false);
    } finally {
      h.dispose();
    }
  });
});

describe("SQLite stat fingerprint, ReadOnlySqliteCache, and AgyConversationStateReader", () => {
  it("tracks DB + -wal fingerprints, reuses read-only handles across WAL writes & inode swaps, and skips unchanged reads", () => {
    const dir = makeTempDir("sqlite-cache-");
    const dbPath = join(dir, "conversation_summaries.db");

    expect(sqliteStatFingerprint(dbPath)).toBeNull();

    // Enable WAL mode outside a transaction (SQLite forbids PRAGMA journal_mode inside BEGIN/COMMIT).
    expect(sqliteRun(dbPath, "PRAGMA journal_mode=WAL")).toBe(true);
    const ok = sqliteRunBatch(dbPath, [
      "CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, status text, not_fully_idle numeric, step_count integer, killed numeric)",
      ["INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)", ["cid-1", "CASCADE_RUN_STATUS_RUNNING", 1, 3, 0]],
    ]);
    expect(ok).toBe(true);

    const fp1 = sqliteStatFingerprint(dbPath);
    expect(fp1).not.toBeNull();

    const isWin = process.platform === "win32";
    const expectedCacheSize = isWin ? 0 : 1;
    const cache = new ReadOnlySqliteCache(4);
    try {
      // Repeated queries reuse one cached connection on POSIX, while Windows closes immediately to avoid NTFS WAL EBUSY locks.
      const rows1 = cache.query(dbPath, "SELECT status, step_count FROM conversation_summaries WHERE conversation_id = ?", ["cid-1"]);
      expect(rows1).toEqual([["CASCADE_RUN_STATUS_RUNNING", 3]]);
      expect(cache.size).toBe(expectedCacheSize);

      // Update row via separate writer (WAL write) -> cached read-only handle immediately sees committed change & fingerprint changes.
      expect(
        sqliteRun(dbPath, "UPDATE conversation_summaries SET status = ?, not_fully_idle = 0, step_count = 7 WHERE conversation_id = ?", [
          "CASCADE_RUN_STATUS_IDLE",
          "cid-1",
        ]),
      ).toBe(true);
      const fp2 = sqliteStatFingerprint(dbPath);
      expect(fp2).not.toBeNull();
      expect(fp2!.fingerprint).not.toBe(fp1!.fingerprint);

      const rows2 = cache.query(dbPath, "SELECT status, step_count FROM conversation_summaries WHERE conversation_id = ?", ["cid-1"]);
      expect(rows2).toEqual([["CASCADE_RUN_STATUS_IDLE", 7]]);
      expect(cache.size).toBe(expectedCacheSize);

      // Atomic file replacement (new inode on POSIX, clean replace without EBUSY on Windows) opens the replacement DB cleanly.
      const replacement = join(dir, "replacement.db");
      expect(
        sqliteRunBatch(replacement, [
          "CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, status text, not_fully_idle numeric, step_count integer, killed numeric)",
          ["INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)", ["cid-1", "CASCADE_RUN_STATUS_DONE", 0, 99, 0]],
        ]),
      ).toBe(true);
      rmSync(`${dbPath}-wal`, { force: true });
      rmSync(`${dbPath}-shm`, { force: true });
      renameSync(replacement, dbPath);
      const fp3 = sqliteStatFingerprint(dbPath);
      expect(fp3).not.toBeNull();
      if (!isWin) {
        expect(fp3?.inodeKey).not.toBe(fp2?.inodeKey);
      }

      const rows3 = cache.query(dbPath, "SELECT status, step_count FROM conversation_summaries WHERE conversation_id = ?", ["cid-1"]);
      expect(rows3).toEqual([["CASCADE_RUN_STATUS_DONE", 99]]);
      expect(cache.size).toBe(expectedCacheSize);
    } finally {
      cache.closeAll();
      expect(cache.size).toBe(0);
    }

    // AgyConversationStateReader skips SQLite queries whenever DB + -wal fingerprint is unchanged.
    let queryCalls = 0;
    const reader = new AgyConversationStateReader(dbPath, 100, (p, cid, connCache) => {
      queryCalls++;
      const rows = connCache.query(
        p,
        "SELECT status, not_fully_idle, step_count, killed FROM conversation_summaries WHERE conversation_id = ? LIMIT 1",
        [cid],
      );
      const r = rows?.[0];
      if (!r) return null;
      return { status: String(r[0]), notFullyIdle: Boolean(r[1]), stepCount: Number(r[2]), killed: Boolean(r[3]) };
    });
    try {
      const s1 = reader.read("cid-1", false, 1_000);
      expect(s1).toEqual({ status: "CASCADE_RUN_STATUS_DONE", notFullyIdle: false, stepCount: 99, killed: false });
      expect(queryCalls).toBe(1);

      // Even well past minReadIntervalMs (100ms), unchanged DB + -wal fingerprint returns cached rows with 0 SQLite reads.
      const s2 = reader.read("cid-1", false, 5_000);
      const s3 = reader.read("cid-1", false, 10_000);
      expect(s2).toEqual(s1);
      expect(s3).toEqual(s1);
      expect(queryCalls).toBe(1);

      // Modifying -wal changes fingerprint -> triggers fresh SQLite read.
      writeFileSync(`${dbPath}-wal`, "", "utf8");
      const walFuture = new Date(Date.now() + 5_000);
      utimesSync(`${dbPath}-wal`, walFuture, walFuture);
      reader.read("cid-1", false, 15_000);
      expect(queryCalls).toBe(2);

      // force=true bypasses fingerprint cache.
      reader.read("cid-1", true, 15_010);
      expect(queryCalls).toBe(3);
    } finally {
      reader.close();
    }
  });
});

describe("createCoalescedProbeRunner reentrancy guard", () => {
  it("never overlaps concurrent probes on t=0 + t=40ms burst triggers and coalesces into one trailing rerun", async () => {
    let active = 0;
    let peakActive = 0;
    let totalRuns = 0;
    let stopped = false;

    const runner = createCoalescedProbeRunner(async () => {
      active++;
      peakActive = Math.max(peakActive, active);
      totalRuns++;
      await new Promise((r) => setTimeout(r, 60));
      active--;
    }, () => stopped);

    // Burst: immediate trigger + rapid follow-ups while the first probe is still running.
    runner.trigger();
    await new Promise((r) => setTimeout(r, 15));
    runner.trigger();
    runner.trigger();
    await new Promise((r) => setTimeout(r, 25));
    runner.trigger();

    await runner.waitIdle();
    expect(peakActive).toBe(1);
    expect(totalRuns).toBe(2);

    // Stopping mid-probe cancels any queued trailing rerun.
    let runsAfterStop = 0;
    const stoppable = createCoalescedProbeRunner(async () => {
      runsAfterStop++;
      await new Promise((r) => setTimeout(r, 30));
    }, () => stopped);

    stoppable.trigger();
    stoppable.trigger(); // marks pending
    stopped = true;
    await stoppable.waitIdle();
    expect(runsAfterStop).toBe(1);
  });
});
