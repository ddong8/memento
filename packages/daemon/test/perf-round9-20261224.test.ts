import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { readKiroDirectories, readOpenCodeDirectories, readOpenCodeSessions } from "../src/acp-sync.js";
import { claudeCapabilities } from "../src/capabilities.js";
import { discoverKiroCli, discoverOpenCode, extractVscWorkspaces, readVscdbWorkspaceUris } from "../src/discovery.js";
import {
  clearNativeTitlesCache,
  readAntigravityNativeTitles,
  readWorkbuddyNativeTitle,
  readWorkbuddyNativeTitles,
} from "../src/native-titles.js";
import { WatcherStateStore } from "../src/watcher/state-store.js";
import { UploadQueue } from "../src/watcher/upload-queue.js";

const temps: string[] = [];

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

interface TestSqliteDb {
  exec: (sql: string) => void;
  prepare: (sql: string) => { run: (...args: unknown[]) => void };
  close: () => void;
}

function openTestSqlite(dbPath: string): TestSqliteDb | null {
  const mod = (
    process as unknown as {
      getBuiltinModule?: (id: string) => {
        DatabaseSync?: new (path: string) => TestSqliteDb;
      };
    }
  ).getBuiltinModule?.("node:sqlite");
  return mod?.DatabaseSync ? new mod.DatabaseSync(dbPath) : null;
}

afterEach(() => {
  clearNativeTitlesCache();
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("round 9 daemon performance optimizations", () => {
  it("discoverOpenCode & discoverKiroCli discover deduplicated directories via lightweight SQL without reading message/part/value bodies", async () => {
    const home = makeTemp("memento-r9-oc-kiro-");
    const ocDir = join(home, ".local", "share", "opencode");
    const kiroDir = join(home, ".kiro");
    mkdirSync(ocDir, { recursive: true });
    mkdirSync(kiroDir, { recursive: true });

    const ocDbPath = join(ocDir, "opencode.db");
    const ocDb = openTestSqlite(ocDbPath);
    if (!ocDb) return; // skip when node:sqlite is unavailable
    try {
      // Deliberately omit message/part tables: lightweight discovery must succeed purely from `session.directory`
      ocDb.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
      `);
      const ins = ocDb.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?)");
      ins.run("s1", "/Users/me/dev/alpha", "Alpha 1", 1700000001000, 1700000002000);
      ins.run("s2", "/Users/me/dev/alpha", "Alpha 2", 1700000003000, 1700000004000);
      ins.run("s3", "/Users/me/dev/beta", "Beta 1", 1700000005000, 1700000006000);
      ins.run("s4", "", "Empty dir", 1700000007000, 1700000008000);
      ins.run("s5", null, "Null dir", 1700000009000, 1700000010000);
    } finally {
      ocDb.close();
    }

    expect(readOpenCodeDirectories(ocDbPath)).toEqual(["/Users/me/dev/alpha", "/Users/me/dev/beta"]);
    const ocTool = await discoverOpenCode({ home, platform: "linux" });
    expect(ocTool?.projects).toEqual([
      { name: "alpha", path: "/Users/me/dev/alpha" },
      { name: "beta", path: "/Users/me/dev/beta" },
    ]);

    const kiroDbPath = join(kiroDir, "data.sqlite3");
    const kiroDb = openTestSqlite(kiroDbPath)!;
    try {
      // Store unparseable/corrupt `value` blobs to prove lightweight Kiro discovery reads only `key` column
      kiroDb.exec(`CREATE TABLE conversations_v2 (key TEXT, conversation_id TEXT PRIMARY KEY, value TEXT, updated_at INTEGER);`);
      const ins = kiroDb.prepare("INSERT INTO conversations_v2 VALUES (?, ?, ?, ?)");
      ins.run("/Users/me/dev/kiro-a", "c1", "{not-json-body-never-read", 1700000001000);
      ins.run("/Users/me/dev/kiro-a", "c2", "{not-json-body-never-read", 1700000002000);
      ins.run("/Users/me/dev/kiro-b", "c3", "{not-json-body-never-read", 1700000003000);
      ins.run("", "c4", "{not-json-body-never-read", 1700000004000);
    } finally {
      kiroDb.close();
    }

    expect(readKiroDirectories(kiroDbPath)).toEqual(["/Users/me/dev/kiro-a", "/Users/me/dev/kiro-b"]);
    const kiroTool = await discoverKiroCli({ home, platform: "linux" });
    expect(kiroTool?.projects).toEqual([
      { name: "kiro-a", path: "/Users/me/dev/kiro-a" },
      { name: "kiro-b", path: "/Users/me/dev/kiro-b" },
    ]);
  });

  it("readOpenCodeSessions batch-queries parts per session (with and without part.session_id) preserving exact JSONL output", () => {
    const dir = makeTemp("memento-r9-oc-parts-");
    const dbWithSessionCol = join(dir, "with-session-id.db");
    const dbWithoutSessionCol = join(dir, "without-session-id.db");

    const db1 = openTestSqlite(dbWithSessionCol);
    if (!db1) return;
    try {
      db1.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, time_created INTEGER);
        CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, data TEXT, time_created INTEGER);
      `);
      db1.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?)").run("ses-1", "/Users/me/dev/proj", "批量查询测试", 1700000000000, 1700000010000);
      db1.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run("m1", "ses-1", JSON.stringify({ role: "user", time: { created: 1700000001000 } }), 1700000001000);
      db1.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run("m2", "ses-1", JSON.stringify({ role: "assistant", time: { created: 1700000002000 } }), 1700000002000);
      db1.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run("m3", "ses-1", JSON.stringify({ role: "user", content: "无 part 直接回退文本", time: { created: 1700000005000 } }), 1700000005000);
      // Insert parts out of timestamp order to verify ORDER BY time_created ASC per message
      db1.prepare("INSERT INTO part VALUES (?, ?, ?, ?, ?)").run("p2b", "ses-1", "m2", JSON.stringify({ type: "text", text: "最终答复" }), 1700000004000);
      db1.prepare("INSERT INTO part VALUES (?, ?, ?, ?, ?)").run("p2a", "ses-1", "m2", JSON.stringify({ type: "reasoning", text: "先分析结构" }), 1700000002500);
      db1.prepare("INSERT INTO part VALUES (?, ?, ?, ?, ?)").run("p2t", "ses-1", "m2", JSON.stringify({ type: "tool", tool: "grep", state: { status: "completed", input: { q: "foo" }, output: "bar.ts:1" } }), 1700000003000);
      db1.prepare("INSERT INTO part VALUES (?, ?, ?, ?, ?)").run("p1", "ses-1", "m1", JSON.stringify({ type: "text", text: "请帮我查一下" }), 1700000001000);
    } finally {
      db1.close();
    }

    const db2 = openTestSqlite(dbWithoutSessionCol)!;
    try {
      db2.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, time_created INTEGER);
        CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, data TEXT, time_created INTEGER);
      `);
      db2.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?)").run("ses-1", "/Users/me/dev/proj", "批量查询测试", 1700000000000, 1700000010000);
      db2.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run("m1", "ses-1", JSON.stringify({ role: "user", time: { created: 1700000001000 } }), 1700000001000);
      db2.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run("m2", "ses-1", JSON.stringify({ role: "assistant", time: { created: 1700000002000 } }), 1700000002000);
      db2.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run("m3", "ses-1", JSON.stringify({ role: "user", content: "无 part 直接回退文本", time: { created: 1700000005000 } }), 1700000005000);
      db2.prepare("INSERT INTO part VALUES (?, ?, ?, ?)").run("p2b", "m2", JSON.stringify({ type: "text", text: "最终答复" }), 1700000004000);
      db2.prepare("INSERT INTO part VALUES (?, ?, ?, ?)").run("p2a", "m2", JSON.stringify({ type: "reasoning", text: "先分析结构" }), 1700000002500);
      db2.prepare("INSERT INTO part VALUES (?, ?, ?, ?)").run("p2t", "m2", JSON.stringify({ type: "tool", tool: "grep", state: { status: "completed", input: { q: "foo" }, output: "bar.ts:1" } }), 1700000003000);
      db2.prepare("INSERT INTO part VALUES (?, ?, ?, ?)").run("p1", "m1", JSON.stringify({ type: "text", text: "请帮我查一下" }), 1700000001000);
    } finally {
      db2.close();
    }

    const res1 = readOpenCodeSessions(dbWithSessionCol);
    const res2 = readOpenCodeSessions(dbWithoutSessionCol);
    expect(res1).toHaveLength(1);
    expect(res2).toEqual(res1);

    const parsed = res1[0]!.content.split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(parsed.map((l) => l.type)).toEqual(["user", "reasoning", "tool_call", "tool_result", "assistant", "user"]);
    expect(parsed[0]).toMatchObject({ role: "user", content: "请帮我查一下" });
    expect(parsed[1]).toMatchObject({ role: "assistant", thinking: "先分析结构" });
    expect(parsed[2]).toMatchObject({ role: "tool", tool_name: "grep", status: "succeeded" });
    expect(parsed[3]).toMatchObject({ role: "tool", tool_name: "grep", content: "bar.ts:1" });
    expect(parsed[4]).toMatchObject({ role: "assistant", content: "最终答复" });
    expect(parsed[5]).toMatchObject({ role: "user", content: "无 part 直接回退文本" });
  });

  it("extractVscWorkspaces queries ItemTable via read-only SQLite without streaming unrelated rows", async () => {
    const root = makeTemp("memento-r9-vscdb-");
    const projA = join(root, "proj-alpha");
    const projB = join(root, "proj-beta");
    const decoyDir = join(root, "unrelated-decoy");
    const storageDir = join(root, "globalStorage");
    mkdirSync(projA, { recursive: true });
    mkdirSync(projB, { recursive: true });
    mkdirSync(decoyDir, { recursive: true });
    mkdirSync(storageDir, { recursive: true });

    const toFileUri = (p: string) => `file://${p.startsWith("/") ? "" : "/"}${p.replace(/\\/g, "/")}`;
    const dbPath = join(storageDir, "state.vscdb");
    const db = openTestSqlite(dbPath);
    if (!db) return;
    try {
      db.exec("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);");
      const ins = db.prepare("INSERT INTO ItemTable VALUES (?, ?)");
      ins.run(
        "history.recentlyOpenedPathsList",
        JSON.stringify({
          entries: [
            { folderUri: toFileUri(projA) },
            { fileUri: toFileUri(join(projA, "index.ts")) },
            { workspace: { id: "ws1", configPath: toFileUri(join(projA, "demo.code-workspace")) } },
          ],
        }),
      );
      ins.run(
        "storage.openedPathsList",
        JSON.stringify({
          workspaces3: [toFileUri(projB)],
        }),
      );
      // Put a decoy folderUri in an unrelated key: because ItemTable SQL lookup hits, stream fallback must NOT run
      ins.run("unrelated.huge.extension.state", JSON.stringify({ folderUri: toFileUri(decoyDir) }));
    } finally {
      db.close();
    }

    const rawUris = readVscdbWorkspaceUris(dbPath);
    expect(rawUris).toEqual([toFileUri(projA), toFileUri(projB)]);

    const found = await extractVscWorkspaces(storageDir, process.platform);
    expect(found).toContain(projA);
    expect(found).toContain(projB);
    expect(found).not.toContain(decoyDir);
  });

  it("claudeCapabilities prioritizes active claudePath and short-circuits without scanning historical VSCode/NVM binaries", async () => {
    const home = makeTemp("memento-r9-claude-cap-");
    const activeBin = join(home, "bin", "claude");
    const vscodeOldBin = join(home, ".vscode", "extensions", "anthropic.claude-code-2.0.1", "resources", "native-binary", "claude");
    const nvmOldBin = join(home, ".nvm", "versions", "node", "v20.10.0", "bin", "claude");
    mkdirSync(join(home, "bin"), { recursive: true });
    mkdirSync(join(home, ".vscode", "extensions", "anthropic.claude-code-2.0.1", "resources", "native-binary"), { recursive: true });
    mkdirSync(join(home, ".nvm", "versions", "node", "v20.10.0", "bin"), { recursive: true });
    writeFileSync(activeBin, 'id:"claude-opus-5-5"', "utf8");
    writeFileSync(vscodeOldBin, 'id:"claude-3-5-sonnet-20241022"', "utf8");
    writeFileSync(nvmOldBin, 'id:"claude-3-5-haiku-20241022"', "utf8");

    const prevBase = process.env.ANTHROPIC_BASE_URL;
    const prevKey = process.env.ANTHROPIC_API_KEY;
    const prevNvm = process.env.NVM_DIR;
    delete process.env.ANTHROPIC_BASE_URL;
    delete process.env.ANTHROPIC_API_KEY;
    process.env.NVM_DIR = join(home, ".nvm");
    try {
      const scanned: string[] = [];
      const caps = await claudeCapabilities(activeBin, home, async (target) => {
        scanned.push(target);
        return ["claude-opus-4-8"];
      });

      expect(scanned).toEqual([realpathSync(activeBin)]);
      const modelIds = (caps.models as Array<{ id: string }>).map((m) => m.id);
      expect(modelIds).toContain("claude-opus-4-8");

      // When active wrapper yields no slugs, it falls back and stops on the very first candidate that yields slugs
      const scannedFallback: string[] = [];
      await claudeCapabilities(activeBin, home, async (target) => {
        scannedFallback.push(target);
        if (target === realpathSync(activeBin)) return [];
        return ["claude-sonnet-4-6"];
      });
      expect(scannedFallback).toEqual([realpathSync(activeBin), realpathSync(vscodeOldBin)]);
      expect(scannedFallback).not.toContain(realpathSync(nvmOldBin));
    } finally {
      if (prevBase !== undefined) process.env.ANTHROPIC_BASE_URL = prevBase;
      if (prevKey !== undefined) process.env.ANTHROPIC_API_KEY = prevKey;
      if (prevNvm !== undefined) process.env.NVM_DIR = prevNvm;
      else delete process.env.NVM_DIR;
    }
  });

  it("WatcherStateStore.loadOffsets and UploadQueue.pruneMissingAsync prune missing paths asynchronously with bounded concurrency", async () => {
    const home = makeTemp("memento-r9-watcher-prune-");
    const alive = join(home, "alive.jsonl");
    const goneA = join(home, "gone-a.jsonl");
    const goneB = join(home, "gone-b.jsonl");
    writeFileSync(alive, "{}\n", "utf8");

    const store = new WatcherStateStore(home);
    store.offsets.set(alive, 42);
    store.offsets.set(goneA, 99);
    store.mtimes.set(alive, 1000);
    store.mtimes.set(goneB, 2000);
    store.offsetsDirty = true;
    store.mtimesDirty = true;
    await store.saveOffsets(true);

    const reloaded = new WatcherStateStore(home);
    expect(await reloaded.loadOffsets()).toBe(true);
    expect(reloaded.offsets.has(alive)).toBe(true);
    expect(reloaded.offsets.has(goneA)).toBe(false);
    expect(reloaded.mtimes.has(alive)).toBe(true);
    expect(reloaded.mtimes.has(goneB)).toBe(false);

    let inFlight = 0;
    let peakConcurrency = 0;
    const queue = new UploadQueue({
      isDisposed: () => false,
      syncFile: async () => false,
      syncWholeFiles: async () => false,
      log: () => {},
    });
    queue.recordUploaded(alive, 10);
    for (let i = 0; i < 40; i++) {
      const missing = join(home, `missing-${i}.jsonl`);
      queue.recordUploaded(missing, 10);
      queue.recordFailed(missing, { ok: false, retryable: false, error: "400" });
    }

    const pruned = await queue.pruneMissingAsync(
      async (p) => {
        inFlight++;
        peakConcurrency = Math.max(peakConcurrency, inFlight);
        await new Promise((r) => setTimeout(r, 2));
        inFlight--;
        return p === alive;
      },
      8,
    );
    expect(pruned).toBe(120); // 40 entries across failures, retryAt, and lastUpload
    expect(peakConcurrency).toBeLessThanOrEqual(8);
    expect(queue.lastUpload.has(alive)).toBe(true);
    expect(queue.lastUpload.size).toBe(1);
    queue.dispose();
  });

  it("caches WorkBuddy and Antigravity native titles by mtime signature and invalidates on change or force:true", () => {
    const home = makeTemp("memento-r9-native-titles-");
    // 1) Antigravity DB caching
    const agyDir = join(home, ".gemini", "antigravity");
    mkdirSync(agyDir, { recursive: true });
    const agyDbPath = join(agyDir, "conversation_summaries.db");
    const agyDb = openTestSqlite(agyDbPath);
    if (!agyDb) return;
    try {
      agyDb.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT);");
      agyDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?)").run("agy-1", "初始标题 A");
    } finally {
      agyDb.close();
    }
    const pinned = new Date(Math.floor(Date.now() / 1000) * 1000 - 3_000);
    utimesSync(agyDbPath, pinned, pinned);

    expect(readAntigravityNativeTitles(home).get("agy-1")).toBe("初始标题 A");

    // Mutate title while keeping identical file size + mtime -> cache hit proves no SQLite re-read
    const agyDb2 = openTestSqlite(agyDbPath)!;
    try {
      agyDb2.prepare("UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?").run("初始标题 B", "agy-1");
    } finally {
      agyDb2.close();
    }
    utimesSync(agyDbPath, pinned, pinned);
    expect(readAntigravityNativeTitles(home).get("agy-1")).toBe("初始标题 A");

    // force:true bypasses cache immediately
    expect(readAntigravityNativeTitles(home, { force: true }).get("agy-1")).toBe("初始标题 B");

    // Touching mtime invalidates cache automatically without force
    const agyDb3 = openTestSqlite(agyDbPath)!;
    try {
      agyDb3.prepare("UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?").run("更新后标题 C", "agy-1");
    } finally {
      agyDb3.close();
    }
    const future = new Date(Date.now() + 3_000);
    utimesSync(agyDbPath, future, future);
    expect(readAntigravityNativeTitles(home).get("agy-1")).toBe("更新后标题 C");

    // 2) WorkBuddy `.meta.json` subdir mtime caching + invalidation on new file
    const wbSub = join(home, ".workbuddy", "projects", "proj-one");
    mkdirSync(wbSub, { recursive: true });
    const meta1 = join(wbSub, "wb-1.meta.json");
    writeFileSync(meta1, JSON.stringify({ title: "WB 标题 1" }), "utf8");
    utimesSync(wbSub, pinned, pinned);

    expect(readWorkbuddyNativeTitle("wb-1", home)).toBe("WB 标题 1");
    // In-place overwrite keeping subdir mtime hits 30s cache without re-scanning
    writeFileSync(meta1, JSON.stringify({ title: "WB 标题 2" }), "utf8");
    utimesSync(wbSub, pinned, pinned);
    expect(readWorkbuddyNativeTitle("wb-1", home)).toBe("WB 标题 1");
    expect(readWorkbuddyNativeTitles(home, { force: true }).get("wb-1")).toBe("WB 标题 2");

    // Adding a new meta file + updated subdir mtime invalidates cache automatically
    writeFileSync(join(wbSub, "wb-2.meta.json"), JSON.stringify({ title: "WB 新增会话" }), "utf8");
    utimesSync(wbSub, future, future);
    expect(readWorkbuddyNativeTitle("wb-2", home)).toBe("WB 新增会话");
  });
});
