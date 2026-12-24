import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { CollectorConfig } from "../src/config.js";
import type { IngestClient, IngestDocument, UploadResult } from "../src/ingest.js";
import { WatcherStateStore } from "../src/watcher/state-store.js";
import { syncJsonlFile, syncSqliteAcpStore, type SyncFilesContext } from "../src/watcher/sync-files.js";
import { UploadQueue } from "../src/watcher/upload-queue.js";

const tempDirs: string[] = [];
const cleanups: Array<() => void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function openSqlite(dbPath: string) {
  const mod = (
    process as unknown as {
      getBuiltinModule?: (id: string) => {
        DatabaseSync?: new (path: string) => {
          exec: (sql: string) => void;
          prepare: (sql: string) => { run: (...args: unknown[]) => void };
          close: () => void;
        };
      };
    }
  ).getBuiltinModule?.("node:sqlite");
  return mod?.DatabaseSync ? new mod.DatabaseSync(dbPath) : null;
}

function buildSyncContext(opts: {
  home: string;
  ingestDocument: (doc: IngestDocument) => Promise<UploadResult>;
  backoffMinMs?: number;
  backoffMaxMs?: number;
  fileBackoffMinMs?: number;
  fileBackoffMaxMs?: number;
}) {
  const state = new WatcherStateStore(opts.home);
  let disposed = false;
  const config: CollectorConfig = {
    serverUrl: "http://127.0.0.1:1",
    token: "tok",
    deviceId: "d1",
    deviceName: "dev",
    platform: "Darwin",
    extraWatchDirs: [],
  };
  const ingest = {
    ingestDocument: opts.ingestDocument,
    ingestBatch: async (docs: IngestDocument[]) => Promise.all(docs.map((d) => opts.ingestDocument(d))),
    reconcile: async () => null,
  } as unknown as IngestClient;
  const queue = new UploadQueue({
    isDisposed: () => disposed,
    syncFile: async () => false,
    syncWholeFiles: async () => false,
    backoffMinMs: opts.backoffMinMs ?? 40,
    backoffMaxMs: opts.backoffMaxMs ?? 200,
    fileBackoffMinMs: opts.fileBackoffMinMs ?? 40,
    fileBackoffMaxMs: opts.fileBackoffMaxMs ?? 200,
    log: () => {},
  });
  cleanups.push(() => {
    disposed = true;
    queue.dispose();
  });
  const ctx: SyncFilesContext = {
    config,
    ingest,
    state,
    queue,
    home: opts.home,
    log: () => {},
    isDisposed: () => disposed,
    toolOf: () => "claude_code",
    clearScannedStat: () => {},
    sqliteDbSignatures: new Map(),
  };
  return { ctx, state, queue };
}

function jsonlRow(content: string): string {
  return `${JSON.stringify({ type: "user", cwd: "/tmp/demo", message: { role: "user", content } })}\n`;
}

describe("syncJsonlFile readBuf growth on 409 rewind and burst writes", () => {
  it("grows readBuf after a small initial delta hits 409 expectedOffset: 0 so a multi-line file re-uploads in 1 batch instead of 1 line per POST", async () => {
    const home = makeTempDir("memento-rewind-small-");
    const projDir = join(home, ".claude", "projects", "-tmp-demo");
    mkdirSync(projDir, { recursive: true });
    const file = join(projDir, "rewind.jsonl");

    // 40 historical lines (~220B each = ~9 KB) + 1 tiny appended line (~75B)
    const history = Array.from({ length: 40 }, (_, i) => jsonlRow(`history-${i}-${"x".repeat(140)}`)).join("");
    const tinyDelta = jsonlRow("ok");
    writeFileSync(file, history + tinyDelta, "utf8");

    const historyBytes = Buffer.byteLength(history, "utf8");
    const totalBytes = Buffer.byteLength(history + tinyDelta, "utf8");
    const sent: IngestDocument[] = [];

    const { ctx, state } = buildSyncContext({
      home,
      ingestDocument: async (doc) => {
        sent.push(doc);
        if (sent.length === 1) return { ok: false, expectedOffset: 0 };
        return { ok: true };
      },
    });

    // Pretend everything before the tiny tail was synced -> initial readBuf starts tiny (~75 bytes)
    state.offsets.set(file, historyBytes);

    const uploaded = await syncJsonlFile(ctx, file, "claude_code", "projects/-tmp-demo/rewind.jsonl");
    expect(uploaded).toBe(true);
    // 1 initial delta (409 rewind) + 1 batched full upload covering all 41 lines (NOT 41 single-line POSTs!)
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({ mode: "delta", offset: historyBytes, endOffset: totalBytes });
    expect(sent[1]).toMatchObject({ mode: "full", offset: 0, endOffset: totalBytes });
    expect(sent[1]!.content.split("\n")).toHaveLength(41);
    expect(state.offsets.get(file)).toBe(totalBytes);
  });

  it("caps grown readBuf at MAX_BATCH (512 KB) after 409 rewind on a >512 KB file and re-uploads in 512 KB batches", async () => {
    const home = makeTempDir("memento-rewind-large-");
    const projDir = join(home, ".claude", "projects", "-tmp-demo");
    mkdirSync(projDir, { recursive: true });
    const file = join(projDir, "large-rewind.jsonl");

    // 150 lines x ~5 KB = ~750 KB (> 512 KB MAX_BATCH) + tiny 75-byte delta
    const history = Array.from({ length: 150 }, (_, i) => jsonlRow(`big-${i}-${"a".repeat(4900)}`)).join("");
    const tinyDelta = jsonlRow("tail");
    writeFileSync(file, history + tinyDelta, "utf8");

    const historyBytes = Buffer.byteLength(history, "utf8");
    const totalBytes = Buffer.byteLength(history + tinyDelta, "utf8");
    const sent: IngestDocument[] = [];

    const { ctx, state } = buildSyncContext({
      home,
      ingestDocument: async (doc) => {
        sent.push(doc);
        if (sent.length === 1) return { ok: false, expectedOffset: 0 };
        return { ok: true };
      },
    });
    state.offsets.set(file, historyBytes);

    await syncJsonlFile(ctx, file, "claude_code", "projects/-tmp-demo/large-rewind.jsonl");
    // 1 initial 409 + 2 batched 512 KB chunks = 3 total POSTs (NOT 151 single-line POSTs!)
    expect(sent).toHaveLength(3);
    expect(sent[1]).toMatchObject({ mode: "full", offset: 0 });
    expect(sent[1]!.endOffset).toBeGreaterThan(400 * 1024);
    expect(sent[1]!.endOffset).toBeLessThanOrEqual(512 * 1024);
    expect(sent[2]).toMatchObject({ mode: "delta", offset: sent[1]!.endOffset, endOffset: totalBytes });
    expect(state.offsets.get(file)).toBe(totalBytes);
  });

  it("grows readBuf when a file experiences burst growth during an active sync loop", async () => {
    const home = makeTempDir("memento-burst-grow-");
    const projDir = join(home, ".claude", "projects", "-tmp-demo");
    mkdirSync(projDir, { recursive: true });
    const file = join(projDir, "burst.jsonl");

    const initial = jsonlRow("first");
    const smallDelta = jsonlRow("b");
    const secondLine = jsonlRow("mid-write");
    const halfLineHead = secondLine.slice(0, 20);
    const halfLineTail = secondLine.slice(20);
    // File initially has 1 complete small line + 20 bytes of an in-progress line (~95 bytes total delta)
    writeFileSync(file, initial + smallDelta + halfLineHead, "utf8");

    const initialBytes = Buffer.byteLength(initial, "utf8");
    const burst = halfLineTail + Array.from({ length: 25 }, (_, i) => jsonlRow(`burst-${i}-${"z".repeat(160)}`)).join("");
    const sent: IngestDocument[] = [];

    const { ctx, state } = buildSyncContext({
      home,
      ingestDocument: async (doc) => {
        sent.push(doc);
        if (sent.length === 1) {
          // Simulate writer completing the partial line and dumping 25 burst lines (~5.5 KB) while POST #1 is in flight
          appendFileSync(file, burst, "utf8");
        }
        return { ok: true };
      },
    });
    state.offsets.set(file, initialBytes);

    await syncJsonlFile(ctx, file, "claude_code", "projects/-tmp-demo/burst.jsonl");
    const finalSize = statSync(file).size;
    // 1 small delta + 1 batched delta covering the completed line + all 25 burst lines (NOT 26 single-line POSTs!)
    expect(sent).toHaveLength(2);
    expect(sent[1]!.content.split("\n")).toHaveLength(26);
    expect(sent[1]!.endOffset).toBe(finalSize);
    expect(state.offsets.get(file)).toBe(finalSize);
  });
});

describe("syncSqliteAcpStore incremental delta uploads, fallback, and UploadQueue backoff", () => {
  function createOpenCodeDb(dbPath: string): boolean {
    const db = openSqlite(dbPath);
    if (!db) return false;
    try {
      db.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, time_created INTEGER);
        CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, data TEXT, time_created INTEGER);
      `);
    } finally {
      db.close();
    }
    return true;
  }

  function mutateOpenCodeDb(dbPath: string, fn: (db: NonNullable<ReturnType<typeof openSqlite>>) => void): void {
    const db = openSqlite(dbPath)!;
    try {
      fn(db);
    } finally {
      db.close();
    }
  }

  it("uploads OpenCode session full -> prefix append delta -> divergence/shrink fallback to full -> 409 expectedOffset:0 fallback to full", async () => {
    const home = makeTempDir("memento-sqlite-delta-");
    const dbPath = join(home, "opencode.db");
    if (!createOpenCodeDb(dbPath)) return;

    mutateOpenCodeDb(dbPath, (db) => {
      db.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?)").run("ses_1", "/tmp/oc", "OC Session", 1700000000000, 1700000002000);
      db.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run("m1", "ses_1", JSON.stringify({ role: "user", time: { created: 1700000001000 } }), 1700000001000);
      db.prepare("INSERT INTO part VALUES (?, ?, ?, ?)").run("p1", "m1", JSON.stringify({ type: "text", text: "第一句提问" }), 1700000001000);
      db.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run("m2", "ses_1", JSON.stringify({ role: "assistant", time: { created: 1700000002000 } }), 1700000002000);
      db.prepare("INSERT INTO part VALUES (?, ?, ?, ?)").run("p2", "m2", JSON.stringify({ type: "text", text: "第一句回答" }), 1700000002000);
    });

    const sent: IngestDocument[] = [];
    let forceConflictOnce = false;
    const { ctx, queue } = buildSyncContext({
      home,
      ingestDocument: async (doc) => {
        sent.push(doc);
        if (forceConflictOnce && doc.mode === "delta") {
          forceConflictOnce = false;
          return { ok: false, expectedOffset: 0 };
        }
        return { ok: true };
      },
    });

    // 1) Initial sync -> mode: "full"
    expect(await syncSqliteAcpStore(ctx, "opencode", dbPath, { force: true })).toBe(1);
    expect(sent).toHaveLength(1);
    const full1 = sent[0]!;
    expect(full1.mode).toBe("full");
    expect(full1.offset).toBe(0);
    const bytes1 = Buffer.byteLength(full1.content, "utf8");
    expect(full1.endOffset).toBe(bytes1);
    expect(full1.content.split("\n")).toHaveLength(2);

    // 2) Prefix append (2 new messages) -> mode: "delta" with ONLY appended suffix
    mutateOpenCodeDb(dbPath, (db) => {
      db.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run("m3", "ses_1", JSON.stringify({ role: "user", time: { created: 1700000003000 } }), 1700000003000);
      db.prepare("INSERT INTO part VALUES (?, ?, ?, ?)").run("p3", "m3", JSON.stringify({ type: "text", text: "第二句提问" }), 1700000003000);
      db.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run("m4", "ses_1", JSON.stringify({ role: "assistant", time: { created: 1700000004000 } }), 1700000004000);
      db.prepare("INSERT INTO part VALUES (?, ?, ?, ?)").run("p4", "m4", JSON.stringify({ type: "text", text: "第二句回答" }), 1700000004000);
      db.prepare("UPDATE session SET time_updated = ? WHERE id = ?").run(1700000004000, "ses_1");
    });

    expect(await syncSqliteAcpStore(ctx, "opencode", dbPath, { force: true })).toBe(1);
    expect(sent).toHaveLength(2);
    const delta1 = sent[1]!;
    expect(delta1.mode).toBe("delta");
    expect(delta1.offset).toBe(bytes1);
    const reconstructed2 = `${full1.content}\n${delta1.content}`;
    const bytes2 = Buffer.byteLength(reconstructed2, "utf8");
    expect(delta1.endOffset).toBe(bytes2);
    expect(delta1.fileSize).toBe(bytes2);
    expect(delta1.content).toContain("第二句提问");
    expect(delta1.content).toContain("第二句回答");
    expect(delta1.content).not.toContain("第一句提问");

    // 3) Prefix divergence (earlier message edited in place, content grows) -> falls back to mode: "full"
    mutateOpenCodeDb(dbPath, (db) => {
      db.prepare("UPDATE part SET data = ? WHERE id = ?").run(JSON.stringify({ type: "text", text: "第一句被修改后的更长内容" }), "p1");
      db.prepare("UPDATE session SET time_updated = ? WHERE id = ?").run(1700000005000, "ses_1");
    });

    expect(await syncSqliteAcpStore(ctx, "opencode", dbPath, { force: true })).toBe(1);
    expect(sent).toHaveLength(3);
    const fullAfterDiverge = sent[2]!;
    expect(fullAfterDiverge.mode).toBe("full");
    expect(fullAfterDiverge.offset).toBe(0);
    expect(fullAfterDiverge.content).toContain("第一句被修改后的更长内容");
    expect(fullAfterDiverge.content.split("\n")).toHaveLength(4);

    // 4) Content shrink (delete last message) -> falls back to mode: "full"
    mutateOpenCodeDb(dbPath, (db) => {
      db.prepare("DELETE FROM part WHERE id = ?").run("p4");
      db.prepare("DELETE FROM message WHERE id = ?").run("m4");
      db.prepare("UPDATE session SET time_updated = ? WHERE id = ?").run(1700000006000, "ses_1");
    });

    expect(await syncSqliteAcpStore(ctx, "opencode", dbPath, { force: true })).toBe(1);
    expect(sent).toHaveLength(4);
    expect(sent[3]!.mode).toBe("full");
    expect(sent[3]!.offset).toBe(0);
    expect(sent[3]!.content.split("\n")).toHaveLength(3);

    // 5) Server requests offset reset (409 expectedOffset: 0) on a delta -> falls back cleanly to mode: "full"
    forceConflictOnce = true;
    mutateOpenCodeDb(dbPath, (db) => {
      db.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run("m5", "ses_1", JSON.stringify({ role: "assistant", time: { created: 1700000007000 } }), 1700000007000);
      db.prepare("INSERT INTO part VALUES (?, ?, ?, ?)").run("p5", "m5", JSON.stringify({ type: "text", text: "触发重置测试" }), 1700000007000);
      db.prepare("UPDATE session SET time_updated = ? WHERE id = ?").run(1700000007000, "ses_1");
    });

    expect(await syncSqliteAcpStore(ctx, "opencode", dbPath, { force: true })).toBe(1);
    expect(sent).toHaveLength(6);
    expect(sent[4]!.mode).toBe("delta");
    expect(sent[5]!.mode).toBe("full");
    expect(sent[5]!.offset).toBe(0);
    expect(sent[5]!.content).toContain("触发重置测试");
    expect(sent[5]!.content.split("\n")).toHaveLength(4);
    expect(queue.stats(0).conflicts).toBe(1);
  });

  it("persists SQLite prefix fingerprint across restarts so Kiro appends still upload via mode: delta", async () => {
    const home = makeTempDir("memento-kiro-delta-");
    const dbPath = join(home, "data.sqlite3");
    const db = openSqlite(dbPath);
    if (!db) return;
    const history = [
      {
        user: { content: { Prompt: { prompt: "Kiro turn 1" } }, timestamp: "2026-12-20T00:00:00Z" },
        assistant: { Response: { content: "Kiro reply 1" }, timestamp: "2026-12-20T00:00:01Z" },
      },
    ];
    try {
      db.exec(`CREATE TABLE conversations_v2 (key TEXT, conversation_id TEXT PRIMARY KEY, value TEXT, created_at INTEGER, updated_at INTEGER);`);
      db.prepare("INSERT INTO conversations_v2 VALUES (?, ?, ?, ?, ?)").run(
        "/tmp/kiro",
        "kiro-1",
        JSON.stringify({ conversation_id: "kiro-1", history }),
        1700000000000,
        1700000001000,
      );
    } finally {
      db.close();
    }

    const sent: IngestDocument[] = [];
    const run1 = buildSyncContext({
      home,
      ingestDocument: async (doc) => {
        sent.push(doc);
        return { ok: true };
      },
    });
    expect(await syncSqliteAcpStore(run1.ctx, "kiro", dbPath, { force: true })).toBe(1);
    await run1.state.saveOffsets(true);
    expect(sent[0]!.mode).toBe("full");
    const bytes1 = Buffer.byteLength(sent[0]!.content, "utf8");

    // Append turn 2 and run with a brand-new WatcherStateStore (simulating daemon restart)
    history.push({
      user: { content: { Prompt: { prompt: "Kiro turn 2" } }, timestamp: "2026-12-20T00:01:00Z" },
      assistant: { Response: { content: "Kiro reply 2" }, timestamp: "2026-12-20T00:01:01Z" },
    });
    const db2 = openSqlite(dbPath)!;
    try {
      db2.prepare("UPDATE conversations_v2 SET value = ?, updated_at = ? WHERE conversation_id = ?").run(
        JSON.stringify({ conversation_id: "kiro-1", history }),
        1700000002000,
        "kiro-1",
      );
    } finally {
      db2.close();
    }

    const run2 = buildSyncContext({
      home,
      ingestDocument: async (doc) => {
        sent.push(doc);
        return { ok: true };
      },
    });
    expect(await syncSqliteAcpStore(run2.ctx, "kiro", dbPath, { force: true })).toBe(1);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.mode).toBe("delta");
    expect(sent[1]!.offset).toBe(bytes1);
    expect(sent[1]!.content).toContain("Kiro turn 2");
    expect(sent[1]!.content).not.toContain("Kiro turn 1");
  });

  it("honors UploadQueue global retryable backoff and per-session non-retryable backoff", async () => {
    const home = makeTempDir("memento-sqlite-backoff-");
    const dbPath = join(home, "opencode.db");
    if (!createOpenCodeDb(dbPath)) return;

    mutateOpenCodeDb(dbPath, (db) => {
      db.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?)").run("s_a", "/tmp/oc", "Session A", 1700000000000, 1700000002000);
      db.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run("ma1", "s_a", JSON.stringify({ role: "user" }), 1700000002000);
      db.prepare("INSERT INTO part VALUES (?, ?, ?, ?)").run("pa1", "ma1", JSON.stringify({ type: "text", text: "msg A" }), 1700000002000);

      db.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?)").run("s_b", "/tmp/oc", "Session B", 1700000000000, 1700000001000);
      db.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run("mb1", "s_b", JSON.stringify({ role: "user" }), 1700000001000);
      db.prepare("INSERT INTO part VALUES (?, ?, ?, ?)").run("pb1", "mb1", JSON.stringify({ type: "text", text: "msg B" }), 1700000001000);
    });

    // Part A: Retryable 503 engages global backoff, stops loop immediately, and blocks follow-up calls until backoff expires
    const attempts: string[] = [];
    let failRetryable = true;
    let rejectSessionA = false;
    const { ctx, queue } = buildSyncContext({
      home,
      backoffMinMs: 50,
      backoffMaxMs: 200,
      fileBackoffMinMs: 50,
      fileBackoffMaxMs: 200,
      ingestDocument: async (doc) => {
        attempts.push(String(doc.metadata?.session_id));
        if (failRetryable) {
          return { ok: false, retryable: true, error: "HTTP 503: busy" };
        }
        if (rejectSessionA && doc.metadata?.session_id === "s_a") {
          return { ok: false, retryable: false, error: "HTTP 413: payload too large" };
        }
        return { ok: true };
      },
    });

    expect(await syncSqliteAcpStore(ctx, "opencode", dbPath)).toBe(0);
    // Stopped immediately after first session failed with 503 (did NOT hammer server with s_b)
    expect(attempts).toEqual(["s_a"]);
    expect(queue.isBackedOff()).toBe(true);
    expect(queue.stats(0).backoff_until).not.toBeNull();

    // Immediate second call while backed off skips completely (0 HTTP attempts)
    expect(await syncSqliteAcpStore(ctx, "opencode", dbPath, { force: true })).toBe(0);
    expect(attempts).toEqual(["s_a"]);

    // Wait for global backoff to expire -> next call proceeds; simulate non-retryable 413 on s_a while s_b succeeds
    await new Promise((r) => setTimeout(r, 70));
    expect(queue.isBackedOff()).toBe(false);
    failRetryable = false;
    rejectSessionA = true;

    expect(await syncSqliteAcpStore(ctx, "opencode", dbPath)).toBe(1);
    expect(attempts).toEqual(["s_a", "s_a", "s_b"]);
    expect(queue.isBackedOff()).toBe(false);
    expect(queue.isBackedOff(`${dbPath}#s_a`)).toBe(true);

    // Immediate retry skips per-session backed-off s_a (0 extra HTTP attempts)
    expect(await syncSqliteAcpStore(ctx, "opencode", dbPath, { force: true })).toBe(0);
    expect(attempts).toEqual(["s_a", "s_a", "s_b"]);

    // After per-session exponential backoff expires (fails=2 => 50ms * 2 = 100ms), s_a retries and succeeds cleanly
    await new Promise((r) => setTimeout(r, 130));
    expect(queue.isBackedOff(`${dbPath}#s_a`)).toBe(false);
    rejectSessionA = false;
    expect(await syncSqliteAcpStore(ctx, "opencode", dbPath)).toBe(1);
    expect(attempts).toEqual(["s_a", "s_a", "s_b", "s_a"]);
    expect(queue.stats(0)).toMatchObject({ uploads: 2, failing: 0, backoff_until: null });
  });
});
