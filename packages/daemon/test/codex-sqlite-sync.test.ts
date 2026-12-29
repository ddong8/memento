import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zlib from "node:zlib";

import { afterEach, describe, expect, it } from "vitest";

import {
  canDecompressZstd,
  clearCodexThreadHistoryProjection,
  decompressCodexZstd,
  exportCodexThreadFromSqlite,
  findLatestCodexSqlite,
  readCodexGlobalStateWorkspaces,
  readCodexSqliteFallbackSessions,
  readCodexStateThreads,
} from "../src/codex-sqlite.js";
import { discoverCodex } from "../src/discovery.js";
import type { IngestClient, IngestDocument } from "../src/ingest.js";
import { contentHash } from "../src/sanitizer.js";
import {
  exportCodexSession,
  fetchCodexSession,
  findCodexSession,
  type SessionRelay,
} from "../src/session-sync.js";
import { FileWatcher, isWatchedFile, relativePathFor } from "../src/watcher.js";
import { WatcherStateStore } from "../src/watcher/state-store.js";
import { syncWholeFilesBatch, type SyncFilesContext } from "../src/watcher/sync-files.js";
import { UploadQueue } from "../src/watcher/upload-queue.js";

type ZstdZlib = typeof zlib & {
  zstdCompressSync?: (input: Uint8Array | string) => Buffer;
};

const temps: string[] = [];
function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "memento-codex-sqlite-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function zstdCompress(text: string): Buffer {
  const fn = (zlib as ZstdZlib).zstdCompressSync;
  if (typeof fn !== "function") {
    throw new Error("Node runtime lacks zlib.zstdCompressSync");
  }
  return fn(Buffer.from(text, "utf8"));
}

function openSqlite(dbPath: string) {
  const mod = (
    process as unknown as {
      getBuiltinModule?: (id: string) => {
        DatabaseSync?: new (path: string) => {
          exec: (sql: string) => void;
          prepare: (sql: string) => {
            run: (...args: unknown[]) => { changes?: number };
            get: (...args: unknown[]) => Record<string, unknown> | undefined;
            all: (...args: unknown[]) => Record<string, unknown>[];
          };
          close: () => void;
        };
      };
    }
  ).getBuiltinModule?.("node:sqlite");
  return mod?.DatabaseSync ? new mod.DatabaseSync(dbPath) : null;
}

function line(obj: Record<string, unknown>): string {
  return JSON.stringify(obj);
}

function makeRollout(sid: string, cwd: string, turns: string[]): string {
  return (
    [
      line({
        timestamp: "2026-12-19T10:00:00.000Z",
        type: "session_meta",
        payload: { id: sid, cwd, runtime_workspace_roots: [cwd], model: "gpt-5.4" },
      }),
      ...turns.flatMap((t, i) => [
        line({
          timestamp: `2026-12-19T10:00:${String(i * 2 + 1).padStart(2, "0")}.000Z`,
          type: "event_msg",
          payload: { type: "user_message", message: t },
        }),
        line({
          timestamp: `2026-12-19T10:00:${String(i * 2 + 2).padStart(2, "0")}.000Z`,
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: `收到，已处理：${t}` }],
          },
        }),
      ]),
    ].join("\n") + "\n"
  );
}

function createState5Db(
  dbPath: string,
  threads: Array<{
    id: string;
    rolloutPath: string;
    cwd: string;
    title: string;
    name?: string | null;
    model?: string;
    createdAtMs?: number;
    updatedAtMs?: number;
    archived?: number;
  }>,
  projects?: Array<{ id: string; name: string; rootPath: string }>,
): boolean {
  const db = openSqlite(dbPath);
  if (!db) return false;
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      created_at_ms INTEGER,
      updated_at_ms INTEGER,
      cwd TEXT NOT NULL,
      title TEXT NOT NULL,
      name TEXT,
      model TEXT,
      tokens_used INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE project_roots (project_id TEXT NOT NULL, position INTEGER NOT NULL, path TEXT NOT NULL);
  `);
  const insertThread = db.prepare(
    `INSERT INTO threads (id, rollout_path, created_at, updated_at, created_at_ms, updated_at_ms, cwd, title, name, model, archived)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const t of threads) {
    const cMs = t.createdAtMs ?? 1797681000000;
    const uMs = t.updatedAtMs ?? 1797682000000;
    insertThread.run(
      t.id,
      t.rolloutPath,
      Math.trunc(cMs / 1000),
      Math.trunc(uMs / 1000),
      cMs,
      uMs,
      t.cwd,
      t.title,
      t.name ?? null,
      t.model ?? "gpt-5.4",
      t.archived ?? 0,
    );
  }
  if (projects) {
    const insProj = db.prepare("INSERT INTO projects (id, name) VALUES (?, ?)");
    const insRoot = db.prepare("INSERT INTO project_roots (project_id, position, path) VALUES (?, 0, ?)");
    for (const p of projects) {
      insProj.run(p.id, p.name);
      insRoot.run(p.id, p.rootPath);
    }
  }
  db.close();
  return true;
}

function createThreadHistoryDb(
  dbPath: string,
  entries: Array<{
    threadId: string;
    turnId?: string;
    items: Array<{ itemId: string; ordinal: number; createdAtMs: number; itemType: string; item: Record<string, unknown> }>;
  }>,
): boolean {
  const db = openSqlite(dbPath);
  if (!db) return false;
  db.exec(`
    CREATE TABLE thread_turns (
      thread_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      rollout_ordinal INTEGER NOT NULL,
      status TEXT NOT NULL,
      started_at INTEGER,
      completed_at INTEGER,
      duration_ms INTEGER,
      PRIMARY KEY (thread_id, turn_id)
    );
    CREATE TABLE thread_items (
      thread_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      rollout_ordinal INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL,
      item_json TEXT NOT NULL,
      item_type TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (thread_id, turn_id, item_id)
    );
    CREATE TABLE thread_history_projection_state (
      thread_id TEXT PRIMARY KEY,
      next_rollout_byte_offset INTEGER NOT NULL,
      next_rollout_ordinal INTEGER NOT NULL,
      items_revision TEXT,
      items_revision_byte_offset INTEGER
    );
  `);
  const insTurn = db.prepare(
    "INSERT INTO thread_turns (thread_id, turn_id, rollout_ordinal, status, started_at, completed_at, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const insItem = db.prepare(
    "INSERT INTO thread_items (thread_id, turn_id, item_id, rollout_ordinal, created_at_ms, item_json, item_type) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const insProj = db.prepare(
    "INSERT INTO thread_history_projection_state (thread_id, next_rollout_byte_offset, next_rollout_ordinal, items_revision, items_revision_byte_offset) VALUES (?, ?, ?, ?, ?)",
  );
  for (const e of entries) {
    const turnId = e.turnId ?? "turn-1";
    const times = e.items.map((i) => i.createdAtMs);
    const maxMs = times.length ? Math.max(...times) : 1797682000000;
    const minMs = times.length ? Math.min(...times) : 1797681000000;
    insTurn.run(e.threadId, turnId, 1, "completed", Math.trunc(minMs / 1000), Math.trunc(maxMs / 1000), maxMs - minMs);
    for (const it of e.items) {
      insItem.run(e.threadId, turnId, it.itemId, it.ordinal, it.createdAtMs, JSON.stringify(it.item), it.itemType);
    }
    insProj.run(e.threadId, 4096, e.items.length + 1, "REV1", 4096);
  }
  db.close();
  return true;
}

describe("Codex 0.178+ zstd rollouts & SQLite storage compatibility", () => {
  it("discovers Codex workspaces from .codex-global-state.sqlite, state_*.sqlite, and .jsonl.zst rollouts and counts sessions accurately", async () => {
    const home = tempHome();
    const codexRoot = join(home, ".codex");
    const sessDir = join(codexRoot, "sessions", "2026", "12", "19");
    mkdirSync(sessDir, { recursive: true });

    // 1) .codex-global-state.sqlite with both bare and electron-owner-value keys
    const globalDb = openSqlite(join(codexRoot, ".codex-global-state.sqlite"));
    if (!globalDb) return;
    globalDb.exec("CREATE TABLE settings (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (scope, key));");
    globalDb
      .prepare("INSERT INTO settings VALUES (?, ?, ?)")
      .run(
        "global",
        "local-projects",
        JSON.stringify({ p1: { id: "p1", name: "GlobalProj", rootPaths: ["/Users/me/dev/global-proj"] } }),
      );
    globalDb
      .prepare("INSERT INTO settings VALUES (?, ?, ?)")
      .run(
        "global",
        "electron-owner-value:electron-saved-workspace-roots:ownerhash123",
        JSON.stringify(["/Users/me/dev/saved-ws"]),
      );
    globalDb
      .prepare("INSERT INTO settings VALUES (?, ?, ?)")
      .run("global", "active-workspace-roots", JSON.stringify(["/Users/me/dev/active-ws"]));
    globalDb.close();

    // 2) state_5.sqlite + older state_2.sqlite to verify highest-version selection
    createState5Db(join(codexRoot, "state_2.sqlite"), [
      { id: "old-thread", rolloutPath: "/old.jsonl", cwd: "/Users/me/dev/ignored-old", title: "old" },
    ]);
    const sid1 = "01a28e25-be79-7480-b6ac-dca4f7fe9c01";
    const sid2 = "01a28e25-be79-7480-b6ac-dca4f7fe9c02";
    const sid3 = "01a28e25-be79-7480-b6ac-dca4f7fe9c03";
    createState5Db(
      join(codexRoot, "state_5.sqlite"),
      [
        { id: sid1, rolloutPath: join(sessDir, `rollout-2026-12-19T10-00-00-${sid1}.jsonl`), cwd: "/Users/me/dev/state-cwd", title: "t1" },
        { id: sid2, rolloutPath: "/missing/rollout2.jsonl", cwd: "/Users/me/dev/state-cwd", title: "t2" },
        { id: sid3, rolloutPath: "/missing/rollout3.jsonl", cwd: "/Users/me/dev/state-cwd-2", title: "t3" },
      ],
      [{ id: "proj-state", name: "StateNamedProj", rootPath: "/Users/me/dev/state-project-root" }],
    );
    expect(findLatestCodexSqlite(codexRoot, "state_")).toBe(join(codexRoot, "state_5.sqlite"));

    // 3) Compressed .jsonl.zst rollout with a unique cwd
    if (canDecompressZstd()) {
      const zstPath = join(sessDir, `rollout-2026-12-19T10-00-00-${sid1}.jsonl.zst`);
      writeFileSync(zstPath, zstdCompress(makeRollout(sid1, "/Users/me/dev/zst-only-cwd", ["hello zstd"])));
    }

    const ws = readCodexGlobalStateWorkspaces(codexRoot);
    expect(ws.map((w) => w.path)).toEqual(
      expect.arrayContaining([
        "/Users/me/dev/global-proj",
        "/Users/me/dev/saved-ws",
        "/Users/me/dev/active-ws",
        "/Users/me/dev/state-project-root",
        "/Users/me/dev/state-cwd",
        "/Users/me/dev/state-cwd-2",
      ]),
    );
    expect(ws.find((w) => w.path === "/Users/me/dev/global-proj")?.name).toBe("GlobalProj");
    expect(ws.find((w) => w.path === "/Users/me/dev/state-project-root")?.name).toBe("StateNamedProj");

    const discovered = await discoverCodex({ home, platform: "darwin" });
    expect(discovered).not.toBeNull();
    expect(discovered!.id).toBe("codex");
    const paths = discovered!.projects.map((p) => p.path);
    expect(paths).toContain("/Users/me/dev/global-proj");
    expect(paths).toContain("/Users/me/dev/saved-ws");
    expect(paths).toContain("/Users/me/dev/active-ws");
    expect(paths).toContain("/Users/me/dev/state-cwd");
    if (canDecompressZstd()) {
      expect(paths).toContain("/Users/me/dev/zst-only-cwd");
    }
    // 3 threads in state_5.sqlite vs 1 file on disk -> Math.max(1, 3) = 3
    expect(discovered!.metadata?.total_sessions).toBe(3);

    // Schema tolerance: state_6.sqlite with minimal columns (id, rollout_path, cwd, updated_at)
    const minDb = openSqlite(join(codexRoot, "state_6.sqlite"))!;
    minDb.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, updated_at INTEGER);");
    minDb.prepare("INSERT INTO threads VALUES (?, ?, ?, ?)").run("min-1", "/p/a.jsonl", "/Users/me/dev/min", 1797681000);
    minDb.close();
    const minThreads = readCodexStateThreads(codexRoot);
    expect(minThreads).toEqual([
      {
        id: "min-1",
        rolloutPath: "/p/a.jsonl",
        cwd: "/Users/me/dev/min",
        updatedAtMs: 1797681000000,
        createdAtMs: 0,
        archived: false,
      },
    ]);
  });

  it("watches .jsonl.zst files and normalizes relativePath to canonical .jsonl", () => {
    const home = tempHome();
    const zst = join(home, ".codex", "sessions", "2026", "12", "19", "rollout-2026-12-19T19-52-49-abc.jsonl.zst");
    const plain = join(home, ".codex", "sessions", "2026", "12", "19", "rollout-2026-12-19T19-52-49-abc.jsonl");
    const junk = join(home, ".codex", "sessions", "2026", "12", "19", "rollout.txt");

    expect(isWatchedFile(zst, "codex", home)).toBe(true);
    expect(isWatchedFile(plain, "codex", home)).toBe(true);
    expect(isWatchedFile(junk, "codex", home)).toBe(false);

    expect(relativePathFor(zst, "codex")).toBe("sessions/2026/12/19/rollout-2026-12-19T19-52-49-abc.jsonl");
    expect(relativePathFor(zst, "codex")).toBe(relativePathFor(plain, "codex"));
  });

  it("decompresses .jsonl.zst rollouts in syncWholeFilesBatch with jsonl contentType, canonical path, and extracted metadata", async () => {
    if (!canDecompressZstd()) return;
    const home = tempHome();
    const codexRoot = join(home, ".codex");
    const sessDir = join(codexRoot, "sessions", "2026", "12", "19");
    mkdirSync(sessDir, { recursive: true });

    const sid = "01a28e25-be79-7480-b6ac-dca4f7fe9c99";
    const rolloutText = makeRollout(sid, "/Users/me/dev/memento", ["请排查 zstd 采集链路"]);
    const zstPath = join(sessDir, `rollout-2026-12-19T19-52-49-${sid}.jsonl.zst`);
    writeFileSync(zstPath, zstdCompress(rolloutText));
    const badZstPath = join(sessDir, `rollout-2026-12-19T19-52-50-corrupt.jsonl.zst`);
    writeFileSync(badZstPath, Buffer.from("not-valid-zstd-frame"));

    // Seed native title in state_5.sqlite so metadata extraction picks it up
    createState5Db(join(codexRoot, "state_5.sqlite"), [
      {
        id: sid,
        rolloutPath: zstPath.replace(/\.zst$/, ""),
        cwd: "/Users/me/dev/memento",
        title: "默认标题",
        name: "自定义 Codex 标题",
      },
    ]);

    // Guard check: maxOutputBytes rejects oversized decompressed buffer cleanly
    expect(decompressCodexZstd(zstdCompress("x".repeat(4096)), 512)).toBeNull();
    expect(decompressCodexZstd(Buffer.from("corrupted"))).toBeNull();

    const uploaded: IngestDocument[] = [];
    const fakeIngest = {
      ingestDocument: async (doc: IngestDocument) => {
        uploaded.push(doc);
        return { ok: true };
      },
      ingestBatch: async (docs: IngestDocument[]) => {
        uploaded.push(...docs);
        return docs.map(() => ({ ok: true }));
      },
      reconcile: async () => null,
    } as unknown as IngestClient;

    const state = new WatcherStateStore(home);
    const queue = new UploadQueue({
      isDisposed: () => false,
      syncFile: async () => false,
      syncWholeFiles: async () => false,
      onDebounceDue: () => {},
      log: () => {},
    });
    const ctx: SyncFilesContext = {
      config: { serverUrl: "http://127.0.0.1:1", token: "t", deviceId: "d1", deviceName: "mac", platform: "Darwin", extraWatchDirs: [] },
      ingest: fakeIngest,
      state,
      queue,
      home,
      log: () => {},
      isDisposed: () => false,
      toolOf: () => "codex",
      clearScannedStat: () => {},
      sqliteDbSignatures: new Map(),
    };

    const attempted = await syncWholeFilesBatch(ctx, [
      [zstPath, "codex"],
      [badZstPath, "codex"],
    ]);
    expect(attempted).toBe(true);
    expect(uploaded).toHaveLength(1);

    const doc = uploaded[0]!;
    expect(doc.toolId).toBe("codex");
    expect(doc.contentType).toBe("jsonl");
    expect(doc.relativePath).toBe(`sessions/2026/12/19/rollout-2026-12-19T19-52-49-${sid}.jsonl`);
    expect(doc.content).toContain("请排查 zstd 采集链路");
    expect(doc.contentHash).toBe(contentHash(doc.content));
    expect(doc.metadata).toMatchObject({
      session_id: sid,
      project_path: "/Users/me/dev/memento",
      project_hash: "memento",
      title: "自定义 Codex 标题",
    });

    // Unchanged .jsonl.zst is skipped on subsequent sync via mtime cache
    const secondAttempt = await syncWholeFilesBatch(ctx, [[zstPath, "codex"]]);
    expect(secondAttempt).toBe(false);
    expect(uploaded).toHaveLength(1);
    queue.dispose();
  });

  it("deduplicates SQLite fallback against on-disk .jsonl and .jsonl.zst files and projects SQLite-only threads cleanly", async () => {
    const home = tempHome();
    const codexRoot = join(home, ".codex");
    const sessDir = join(codexRoot, "sessions", "2026", "12", "19");
    mkdirSync(sessDir, { recursive: true });

    const sidPlain = "01a28e25-0000-7000-8000-000000000001";
    const sidZst = "01a28e25-0000-7000-8000-000000000002";
    const sidSqliteOnly = "01a28e25-0000-7000-8000-000000000003";

    const plainPath = join(sessDir, `rollout-2026-12-19T10-00-00-${sidPlain}.jsonl`);
    writeFileSync(plainPath, makeRollout(sidPlain, "/Users/me/dev/p1", ["plain rollout"]));

    const zstBasePath = join(sessDir, `rollout-2026-12-19T10-01-00-${sidZst}.jsonl`);
    if (canDecompressZstd()) {
      writeFileSync(`${zstBasePath}.zst`, zstdCompress(makeRollout(sidZst, "/Users/me/dev/p2", ["zst rollout"])));
    }

    const sqliteOnlyRolloutPath = join(sessDir, `rollout-2026-12-19T10-02-00-${sidSqliteOnly}.jsonl`);
    // Intentionally NOT created on disk!

    if (
      !createState5Db(join(codexRoot, "state_5.sqlite"), [
        { id: sidPlain, rolloutPath: plainPath, cwd: "/Users/me/dev/p1", title: "Plain Session", updatedAtMs: 1797681100000 },
        { id: sidZst, rolloutPath: zstBasePath, cwd: "/Users/me/dev/p2", title: "Zst Session", updatedAtMs: 1797681200000 },
        {
          id: sidSqliteOnly,
          rolloutPath: sqliteOnlyRolloutPath,
          cwd: "/Users/me/dev/memento",
          title: "SQLite Fallback Session",
          model: "gpt-5.4",
          updatedAtMs: 1797681300000,
        },
      ])
    ) {
      return;
    }

    const historyDbPath = join(codexRoot, "thread_history_1.sqlite");
    createThreadHistoryDb(historyDbPath, [
      {
        threadId: sidPlain,
        items: [
          { itemId: "u1", ordinal: 1, createdAtMs: 1797681100000, itemType: "userMessage", item: { type: "userMessage", content: [{ type: "text", text: "plain" }] } },
        ],
      },
      {
        threadId: sidZst,
        items: [
          { itemId: "u2", ordinal: 1, createdAtMs: 1797681200000, itemType: "userMessage", item: { type: "userMessage", content: [{ type: "text", text: "zst" }] } },
        ],
      },
      {
        threadId: sidSqliteOnly,
        items: [
          {
            itemId: "item-u1",
            ordinal: 1,
            createdAtMs: 1797681250000,
            itemType: "userMessage",
            item: { type: "userMessage", content: [{ type: "text", text: "帮我检查构建状态" }] },
          },
          {
            itemId: "exec-1",
            ordinal: 2,
            createdAtMs: 1797681260000,
            itemType: "commandExecution",
            item: { type: "commandExecution", command: "npm test", aggregatedOutput: "All tests passed\n", exitCode: 0, status: "completed" },
          },
          {
            itemId: "fc-1",
            ordinal: 3,
            createdAtMs: 1797681270000,
            itemType: "fileChange",
            item: { type: "fileChange", changes: [{ path: "/Users/me/dev/memento/src/a.ts", kind: { type: "update" } }] },
          },
          {
            itemId: "mcp-1",
            ordinal: 4,
            createdAtMs: 1797681280000,
            itemType: "mcpToolCall",
            item: {
              type: "mcpToolCall",
              server: "memento-memory",
              tool: "memory_search",
              arguments: { query: "codex" },
              result: { content: [{ type: "text", text: "found 2 memories" }] },
              status: "completed",
            },
          },
          {
            itemId: "ws-1",
            ordinal: 5,
            createdAtMs: 1797681290000,
            itemType: "webSearch",
            item: { type: "webSearch", query: "node zlib zstdDecompressSync" },
          },
          {
            itemId: "msg-1",
            ordinal: 6,
            createdAtMs: 1797681300000,
            itemType: "agentMessage",
            item: { type: "agentMessage", text: "所有构建和测试全部通过。" },
          },
        ],
      },
    ]);

    // When zstd is available: ONLY sidSqliteOnly is returned (sidPlain & sidZst skipped -> zero duplicates!)
    const fallback = readCodexSqliteFallbackSessions(codexRoot);
    if (canDecompressZstd()) {
      expect(fallback.map((s) => s.sessionId)).toEqual([sidSqliteOnly]);
    } else {
      expect(fallback.map((s) => s.sessionId)).toEqual([sidSqliteOnly, sidZst]);
    }

    // When zstd is unavailable: sidZst is also included in fallback, while sidPlain (.jsonl) is still skipped!
    const fallbackNoZstd = readCodexSqliteFallbackSessions(codexRoot, undefined, { zstdAvailable: false });
    expect(fallbackNoZstd.map((s) => s.sessionId)).toEqual([sidSqliteOnly, sidZst]);

    // Verify projected JSONL structure matches Memento's conversation-parser contract
    const proj = exportCodexThreadFromSqlite(codexRoot, sidSqliteOnly)!;
    expect(proj).not.toBeNull();
    expect(proj.relativePath).toBe(`sessions/2026/12/19/rollout-2026-12-19T10-02-00-${sidSqliteOnly}.jsonl`);
    expect(proj.cwd).toBe("/Users/me/dev/memento");
    expect(proj.title).toBe("SQLite Fallback Session");

    const parsedLines = proj.content.split("\n").map((l) => JSON.parse(l) as { type: string; payload: Record<string, unknown> });
    expect(parsedLines[0]).toMatchObject({
      type: "session_meta",
      payload: { id: sidSqliteOnly, cwd: "/Users/me/dev/memento", model: "gpt-5.4", originator: "codex_sqlite_projection" },
    });
    expect(parsedLines[1]).toMatchObject({
      type: "event_msg",
      payload: { type: "user_message", message: "帮我检查构建状态" },
    });
    expect(parsedLines[2]).toMatchObject({
      type: "response_item",
      payload: { type: "function_call", name: "shell_command", call_id: "exec-1" },
    });
    expect(parsedLines[3]).toMatchObject({
      type: "response_item",
      payload: { type: "function_call_output", call_id: "exec-1", output: "All tests passed\n", exit_code: 0 },
    });
    expect(parsedLines[4]).toMatchObject({
      type: "response_item",
      payload: { type: "function_call", name: "apply_patch", call_id: "fc-1" },
    });
    expect(parsedLines[5]).toMatchObject({
      type: "response_item",
      payload: { type: "function_call", name: "memento-memory.memory_search", call_id: "mcp-1" },
    });
    expect(parsedLines[6]).toMatchObject({
      type: "response_item",
      payload: { type: "function_call_output", call_id: "mcp-1", output: "found 2 memories" },
    });
    expect(parsedLines[7]).toMatchObject({
      type: "response_item",
      payload: { type: "function_call", name: "web_search", call_id: "ws-1" },
    });
    expect(parsedLines[8]).toMatchObject({
      type: "response_item",
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "所有构建和测试全部通过。" }] },
    });

    // knownUpdatedMs skips unchanged thread
    expect(readCodexSqliteFallbackSessions(codexRoot, new Map([[sidSqliteOnly, 1797681300000]]))).toEqual(
      canDecompressZstd() ? [] : expect.any(Array),
    );

    // End-to-end FileWatcher.syncSqliteAcp("codex", ...) uploads only SQLite-only thread and skips on second run
    const uploaded: IngestDocument[] = [];
    const fakeIngest = {
      ingestDocument: async (doc: IngestDocument) => {
        uploaded.push(doc);
        return { ok: true };
      },
      ingestBatch: async () => [],
      reconcile: async () => null,
    } as unknown as IngestClient;

    const watcher = new FileWatcher(
      { serverUrl: "http://127.0.0.1:1", token: "tok", deviceId: "dev-1", deviceName: "dev", platform: "Darwin", extraWatchDirs: [] },
      fakeIngest,
      () => {},
      home,
    );
    expect(await watcher.syncSqliteAcp("codex", historyDbPath)).toBe(canDecompressZstd() ? 1 : 2);
    expect(await watcher.syncSqliteAcp("codex", historyDbPath)).toBe(0);
    expect(uploaded[0]).toMatchObject({
      toolId: "codex",
      contentType: "jsonl",
      relativePath: `sessions/2026/12/19/rollout-2026-12-19T10-02-00-${sidSqliteOnly}.jsonl`,
      metadata: { session_id: sidSqliteOnly, project_path: "/Users/me/dev/memento", project_hash: "memento" },
    });
    await watcher.dispose();
  });

  it("handles .jsonl.zst sources, SQLite-only sources, stale .zst cleanup, state_5.sqlite update, and thread_history projection reset in cross-device sync", async () => {
    const mac = tempHome();
    const vps = tempHome();
    const sid = "01a28e25-be79-7480-b6ac-dca4f7fe9c77";
    const otherSid = "01a28e25-be79-7480-b6ac-dca4f7fe9c88";

    const codexRelayTo = (sourceHome: string): SessionRelay & { ops: string[] } => {
      const ops: string[] = [];
      let file = "";
      const fn = (async (op: string, body: Record<string, unknown>) => {
        ops.push(op);
        if (op === "session") {
          const r = await exportCodexSession(String(body.session_id), sourceHome);
          file = r.path;
          return { size: r.size, last_uuid: r.last_uuid, relative_path: r.relative_path, token: "t-zst" };
        }
        if (op === "chunk") {
          const buf = readFileSync(file).subarray(Number(body.offset), Number(body.offset) + Number(body.length));
          return { data_b64: buf.toString("base64"), bytes_read: buf.length };
        }
        throw new Error(`unexpected op ${op}`);
      }) as unknown as SessionRelay & { ops: string[] };
      fn.ops = ops;
      return fn;
    };

    if (canDecompressZstd()) {
      // 1) Source has ONLY a .jsonl.zst rollout (and state_5.sqlite points to .jsonl without .zst)
      const macSessDir = join(mac, ".codex", "sessions", "2026", "12", "19");
      mkdirSync(macSessDir, { recursive: true });
      const macZst = join(macSessDir, `rollout-2026-12-19T19-52-49-${sid}.jsonl.zst`);
      writeFileSync(macZst, zstdCompress(makeRollout(sid, "/Users/mac/dev/memento", ["turn-1", "turn-2"])));

      expect(await findCodexSession(sid, mac)).toBe(macZst);

      // Verify state_*.sqlite fallback lookup when file lives outside standard sessions/ dir
      const customRolloutDir = join(mac, "custom-codex-rollouts");
      mkdirSync(customRolloutDir, { recursive: true });
      const customSid = "01a28e25-be79-7480-b6ac-dca4f7fe9c66";
      const customBase = join(customRolloutDir, `rollout-2026-12-19T19-00-00-${customSid}.jsonl`);
      writeFileSync(`${customBase}.zst`, zstdCompress(makeRollout(customSid, "/Users/mac/dev/memento", ["via state db"])));
      createState5Db(join(mac, ".codex", "state_5.sqlite"), [
        { id: customSid, rolloutPath: customBase, cwd: "/Users/mac/dev/memento", title: "Via State" },
      ]);
      expect(await findCodexSession(customSid, mac)).toBe(`${customBase}.zst`);

      // Export decompresses .jsonl.zst to tmp-session-export with canonical .jsonl relative_path
      const exported = await exportCodexSession(sid, mac);
      expect(exported.path).toBe(join(mac, ".memento", "tmp-session-export", `${sid}.jsonl`));
      expect(exported.relative_path).toBe(`2026/12/19/rollout-2026-12-19T19-52-49-${sid}.jsonl`);
      expect(readFileSync(exported.path, "utf8")).toContain("turn-2");

      // Target has a STALE .jsonl.zst + stale state_5.sqlite + stale thread_history_1.sqlite projection
      const vpsCodex = join(vps, ".codex");
      const vpsSessDir = join(vpsCodex, "sessions", "2026", "12", "19");
      mkdirSync(vpsSessDir, { recursive: true });
      const vpsTarget = join(vpsSessDir, `rollout-2026-12-19T19-52-49-${sid}.jsonl`);
      const vpsStaleZst = `${vpsTarget}.zst`;
      writeFileSync(vpsStaleZst, zstdCompress(makeRollout(sid, "/home/vps/old", ["turn-1"])));

      const hasSqlite = createState5Db(join(vpsCodex, "state_5.sqlite"), [
        { id: sid, rolloutPath: vpsStaleZst, cwd: "/home/vps/old", title: "old" },
      ]);
      const vpsHistoryDb = join(vpsCodex, "thread_history_1.sqlite");
      createThreadHistoryDb(vpsHistoryDb, [
        {
          threadId: sid,
          items: [{ itemId: "old-item", ordinal: 1, createdAtMs: 1797681000000, itemType: "userMessage", item: { type: "userMessage", content: [{ type: "text", text: "turn-1" }] } }],
        },
        {
          threadId: otherSid,
          items: [{ itemId: "other-item", ordinal: 1, createdAtMs: 1797681000000, itemType: "userMessage", item: { type: "userMessage", content: [{ type: "text", text: "keep me" }] } }],
        },
      ]);

      const fetched = await fetchCodexSession({
        sessionId: sid,
        sourceDeviceId: "mac",
        workDir: "/home/vps/ws/memento",
        relay: codexRelayTo(mac),
        home: vps,
      });
      expect(fetched.status).toBe("fetched");
      expect(fetched.path).toBe(vpsTarget);
      expect(existsSync(vpsTarget)).toBe(true);
      expect(existsSync(vpsStaleZst)).toBe(false); // stale .zst removed!
      const vpsText = readFileSync(vpsTarget, "utf8");
      expect(vpsText).toContain("turn-2");
      expect(JSON.parse(vpsText.split("\n")[0]!).payload.cwd).toBe("/home/vps/ws/memento");

      if (hasSqlite) {
        const sdb = openSqlite(join(vpsCodex, "state_5.sqlite"))!;
        expect(sdb.prepare("SELECT rollout_path, cwd FROM threads WHERE id = ?").get(sid)).toEqual({
          rollout_path: vpsTarget,
          cwd: "/home/vps/ws/memento",
        });
        sdb.close();

        // Projection rows for `sid` cleared, while `otherSid` preserved!
        const hdb = openSqlite(vpsHistoryDb)!;
        expect(hdb.prepare("SELECT count(*) AS c FROM thread_history_projection_state WHERE thread_id = ?").get(sid)?.c).toBe(0);
        expect(hdb.prepare("SELECT count(*) AS c FROM thread_turns WHERE thread_id = ?").get(sid)?.c).toBe(0);
        expect(hdb.prepare("SELECT count(*) AS c FROM thread_items WHERE thread_id = ?").get(sid)?.c).toBe(0);
        expect(hdb.prepare("SELECT count(*) AS c FROM thread_items WHERE thread_id = ?").get(otherSid)?.c).toBe(1);
        hdb.close();

        // Clearing an absent thread returns false cleanly
        expect(clearCodexThreadHistoryProjection(vps, "non-existent-thread")).toBe(false);
      }

      // If target holds an up-to-date .jsonl.zst (ahead of source), fetchCodexSession returns "current" without chunk transfer
      rmSync(vpsTarget, { force: true });
      writeFileSync(vpsStaleZst, zstdCompress(makeRollout(sid, "/home/vps/ws/memento", ["turn-1", "turn-2", "turn-3-ahead"])));
      const relayAhead = codexRelayTo(mac);
      const current = await fetchCodexSession({
        sessionId: sid,
        sourceDeviceId: "mac",
        workDir: "/home/vps/ws/memento2",
        relay: relayAhead,
        home: vps,
      });
      expect(current.status).toBe("current");
      expect(relayAhead.ops).toEqual(["session"]);
      expect(current.path).toBe(vpsTarget);
      expect(existsSync(vpsTarget)).toBe(true);
      expect(existsSync(vpsStaleZst)).toBe(false);
      expect(readFileSync(vpsTarget, "utf8")).toContain("turn-3-ahead");
    }

    // 2) SQLite-only source (no rollout file on disk at all) exports and syncs cleanly to target device
    const sqlSrc = tempHome();
    const sqlDst = tempHome();
    const sqlSid = "01a28e25-be79-7480-b6ac-dca4f7fe9c55";
    mkdirSync(join(sqlSrc, ".codex"), { recursive: true });
    if (
      createState5Db(join(sqlSrc, ".codex", "state_5.sqlite"), [
        {
          id: sqlSid,
          rolloutPath: join(sqlSrc, ".codex", "sessions", "2026", "12", "19", `rollout-2026-12-19T12-00-00-${sqlSid}.jsonl`),
          cwd: "/Users/mac/dev/sql-proj",
          title: "SQLite Only Thread",
        },
      ]) &&
      createThreadHistoryDb(join(sqlSrc, ".codex", "thread_history_1.sqlite"), [
        {
          threadId: sqlSid,
          items: [
            {
              itemId: "u-sql",
              ordinal: 1,
              createdAtMs: 1797682100000,
              itemType: "userMessage",
              item: { type: "userMessage", content: [{ type: "text", text: "从 SQLite 导出的问题" }] },
            },
            {
              itemId: "a-sql",
              ordinal: 2,
              createdAtMs: 1797682105000,
              itemType: "agentMessage",
              item: { type: "agentMessage", text: "从 SQLite 导出的回答" },
            },
          ],
        },
      ])
    ) {
      const gotSql = await fetchCodexSession({
        sessionId: sqlSid,
        sourceDeviceId: "mac",
        workDir: "/home/vps/ws/sql-proj",
        relay: codexRelayTo(sqlSrc),
        home: sqlDst,
      });
      expect(gotSql.status).toBe("fetched");
      expect(gotSql.path).toBe(
        join(sqlDst, ".codex", "sessions", "2026", "12", "19", `rollout-2026-12-19T12-00-00-${sqlSid}.jsonl`),
      );
      const dstContent = readFileSync(gotSql.path, "utf8");
      expect(dstContent).toContain("从 SQLite 导出的问题");
      expect(dstContent).toContain("从 SQLite 导出的回答");
      expect(JSON.parse(dstContent.split("\n")[0]!).payload.cwd).toBe("/home/vps/ws/sql-proj");
    }
  });
});
