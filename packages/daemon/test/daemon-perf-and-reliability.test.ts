import { createServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { healAllAntigravitySessions, resetHealFailureCache } from "../src/antigravity.js";
import type { IngestClient, IngestDocument } from "../src/ingest.js";
import {
  clearNativeTitlesCache,
  readCodexNativeTitle,
  readCodexNativeTitles,
  readWorkbuddyNativeTitle,
  readWorkbuddyNativeTitles,
} from "../src/native-titles.js";
import { probeAllQuotas, readCodexRateLimits, resetCodexRateLimits, resetQuotasReportCache } from "../src/quotas.js";
import { extractSliceTitle, FileWatcher, nativeTitleStoreSignature, sessionMetadata } from "../src/watcher.js";
import {
  atomicCopyFile,
  discoverWorkbuddyGateway,
  hasWorkbuddyDesktopSession,
  resetWorkbuddyDesktopSessionCache,
} from "../src/workbuddy.js";

const temps: string[] = [];
function tempDir(prefix = "memento-perf-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

function openSqlite(dbPath: string) {
  const mod = (
    process as unknown as {
      getBuiltinModule?: (id: string) => {
        DatabaseSync?: new (path: string) => {
          exec: (sql: string) => void;
          prepare: (sql: string) => { run: (...args: unknown[]) => void; get: (...args: unknown[]) => Record<string, unknown> | undefined };
          close: () => void;
        };
      };
    }
  ).getBuiltinModule?.("node:sqlite");
  return mod?.DatabaseSync ? new mod.DatabaseSync(dbPath) : null;
}

afterEach(() => {
  delete process.env.MEMENTO_CODEX_BIN;
  clearNativeTitlesCache();
  resetHealFailureCache();
  resetWorkbuddyDesktopSessionCache();
  resetCodexRateLimits();
  resetQuotasReportCache();
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("watcher title parsing & Codex SQLite signature tracking", () => {
  it("extracts only genuine type:'summary' lines (decoding escapes & unicode) and ignores tool output containing 'summary'", () => {
    const toolNoiseLines = [
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", content: '{"summary":"fake tool output title","aiTitle":"fake ai title"}' }],
        },
      }),
      JSON.stringify({
        type: "system",
        subtype: "task_notification",
        task_id: "t1",
        status: "completed",
        summary: "not a conversation title",
      }),
      JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: 'Here is JSON: {"summary":"snippet title"}' },
      }),
    ];
    expect(extractSliceTitle(toolNoiseLines)).toBeUndefined();

    const metaNoise = sessionMetadata("/tmp/projects/demo/s1.jsonl", "claude_code", "projects/demo/s1.jsonl", toolNoiseLines, "/tmp");
    expect(metaNoise.title).toBeUndefined();

    // Genuine summary line with escaped quotes and \uXXXX unicode escapes
    const rawUnicodeSummary = '{"type":"summary","summary":"Fix \\"quote\\" \\u4e2d\\u6587\\u6807\\u9898","leafUuid":"u1"}';
    expect(extractSliceTitle([...toolNoiseLines, rawUnicodeSummary])).toBe('Fix "quote" 中文标题');
    const metaReal = sessionMetadata("/tmp/projects/demo/s1.jsonl", "claude_code", "projects/demo/s1.jsonl", [...toolNoiseLines, rawUnicodeSummary], "/tmp");
    expect(metaReal.title).toBe('Fix "quote" 中文标题');

    // custom-title still takes priority over summary and ai-title (while ignoring "Memento: " prefixed names)
    const withCustom = [
      JSON.stringify({ type: "custom-title", customTitle: "手动标题", sessionId: "s1" }),
      rawUnicodeSummary,
      JSON.stringify({ type: "custom-title", customTitle: "Memento: 自动前缀忽略", sessionId: "s1" }),
    ];
    expect(extractSliceTitle(withCustom)).toBe("手动标题");
  });

  it("includes ~/.codex/state_*.sqlite and state_*.sqlite-wal in nativeTitleStoreSignature", () => {
    const home = tempDir("memento-codex-sig-");
    const codexDir = join(home, ".codex");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(join(codexDir, "session_index.jsonl"), "", "utf8");

    const sig0 = nativeTitleStoreSignature(home);
    const dbFile = join(codexDir, "state_5.sqlite");
    writeFileSync(dbFile, "v1", "utf8");
    const sig1 = nativeTitleStoreSignature(home);
    expect(sig1).not.toBe(sig0);
    expect(sig1).toContain("state_5.sqlite");

    const walFile = join(codexDir, "state_5.sqlite-wal");
    writeFileSync(walFile, "wal-frame-1", "utf8");
    const sig2 = nativeTitleStoreSignature(home);
    expect(sig2).not.toBe(sig1);
    expect(sig2).toContain("state_5.sqlite-wal");

    // Mutating WAL size immediately updates the signature
    writeFileSync(walFile, "wal-frame-1-plus-frame-2", "utf8");
    const sig3 = nativeTitleStoreSignature(home);
    expect(sig3).not.toBe(sig2);
  });

  it("prunes ignored dirs before stat, skips non-watched files, and evicts deleted keys from scannedStats", async () => {
    const home = tempDir("memento-scan-prune-");
    const claudeProj = join(home, ".claude", "projects", "Users-me-demo");
    const gitDir = join(claudeProj, ".git");
    const nmDir = join(claudeProj, "node_modules", "pkg");
    mkdirSync(gitDir, { recursive: true });
    mkdirSync(nmDir, { recursive: true });

    const validLog = join(claudeProj, "sess-1.jsonl");
    const ignoredGit = join(gitDir, "HEAD.jsonl");
    const ignoredNm = join(nmDir, "readme.md");
    const ignoredBin = join(claudeProj, "cache.bin");
    writeFileSync(validLog, '{"type":"user","message":{"role":"user","content":"hi"}}\n', "utf8");
    writeFileSync(ignoredGit, '{"type":"user"}\n', "utf8");
    writeFileSync(ignoredNm, "# pkg\n", "utf8");
    writeFileSync(ignoredBin, "binary", "utf8");

    const fakeIngest = {
      ingestDocument: async () => ({ ok: true }),
      ingestBatch: async () => [],
      reconcile: async () => null,
    } as unknown as IngestClient;

    const watcher = new FileWatcher(
      { serverUrl: "http://127.0.0.1:1", token: "tok", deviceId: "d1", deviceName: "dev", platform: "Darwin", extraWatchDirs: [] },
      fakeIngest,
      () => {},
      home,
    );
    const internals = watcher as unknown as {
      scan: (dir: string, toolId: string) => Promise<void>;
      scannedStats: Map<string, { mtimeMs: number; size: number }>;
    };

    await internals.scan(join(home, ".claude", "projects"), "claude_code");
    // Only the watched file is tracked in scannedStats (no .git, node_modules, or .bin pollution)
    expect([...internals.scannedStats.keys()]).toEqual([validLog]);

    // Deleting the file prunes its stale key on the next scan
    rmSync(validLog);
    await internals.scan(join(home, ".claude", "projects"), "claude_code");
    expect(internals.scannedStats.size).toBe(0);
    await watcher.dispose();
  });

  it("skips SQLite ACP scan when DB and -wal signature are unchanged, and re-syncs when -wal changes", async () => {
    const home = tempDir("memento-sqlite-sig-");
    const ocDir = join(home, ".local", "share", "opencode");
    mkdirSync(ocDir, { recursive: true });
    const ocDbPath = join(ocDir, "opencode.db");
    const db = openSqlite(ocDbPath);
    if (!db) return;

    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, time_created INTEGER);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, data TEXT, time_created INTEGER);
    `);
    db.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?)").run("s1", "/tmp/demo", "T1", 1700000000000, 1700000001000);
    db.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run("m1", "s1", JSON.stringify({ role: "user" }), 1700000001000);
    db.prepare("INSERT INTO part VALUES (?, ?, ?, ?)").run("p1", "m1", JSON.stringify({ type: "text", text: "第一句" }), 1700000001000);
    db.close();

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
      { serverUrl: "http://127.0.0.1:1", token: "tok", deviceId: "d1", deviceName: "dev", platform: "Darwin", extraWatchDirs: [] },
      fakeIngest,
      () => {},
      home,
    );
    expect(await watcher.syncSqliteAcp("opencode", ocDbPath)).toBe(1);
    expect(await watcher.syncSqliteAcp("opencode", ocDbPath)).toBe(0);

    // Add a new session via SQLite (updates DB / WAL mtime & size)
    const db2 = openSqlite(ocDbPath)!;
    db2.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?)").run("s2", "/tmp/demo", "T2", 1700000002000, 1700000003000);
    db2.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run("m2", "s2", JSON.stringify({ role: "user" }), 1700000003000);
    db2.prepare("INSERT INTO part VALUES (?, ?, ?, ?)").run("p2", "m2", JSON.stringify({ type: "text", text: "第二句" }), 1700000003000);
    db2.close();
    const future = new Date(Date.now() + 2_000);
    utimesSync(ocDbPath, future, future);

    expect(await watcher.syncSqliteAcp("opencode", ocDbPath)).toBe(1);
    expect(uploaded.map((d) => d.metadata?.session_id)).toEqual(["s1", "s2"]);
    await watcher.dispose();
  });

  it("memoizes unhealable Antigravity transcripts by (path, mtimeMs, size) and heals once updated", async () => {
    const home = tempDir("memento-heal-memo-");
    const agyDir = join(home, ".gemini", "antigravity");
    const sid = "11111111-2222-3333-4444-555555555555";
    const logsDir = join(agyDir, "brain", sid, ".system_generated", "logs");
    mkdirSync(logsDir, { recursive: true });
    const dbPath = join(agyDir, "conversation_summaries.db");
    const db = openSqlite(dbPath);
    if (!db) return;
    db.exec("CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text, workspace_uris text, status text);");
    db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)").run(sid, "Starting The Conversation", "[]", "active");
    db.close();

    const transcript = join(logsDir, "transcript.jsonl");
    writeFileSync(transcript, "", "utf8"); // empty / unhealable initially

    expect(await healAllAntigravitySessions(home)).toBe(0);
    // Second run with unchanged empty transcript hits memoized failure cache cleanly
    expect(await healAllAntigravitySessions(home)).toBe(0);

    // Once transcript actually changes with a real user prompt, memoized failure invalidates and heals it
    writeFileSync(
      transcript,
      `${JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>\n修复空会话自愈缓存\n</USER_REQUEST>" })}\n`,
      "utf8",
    );
    const future = new Date(Date.now() + 2_000);
    utimesSync(transcript, future, future);

    expect(await healAllAntigravitySessions(home)).toBe(1);
    const verifyDb = openSqlite(dbPath)!;
    const row = verifyDb.prepare("SELECT title FROM conversation_summaries WHERE conversation_id = ?").get(sid);
    verifyDb.close();
    expect(row?.title).toBe("修复空会话自愈缓存");
  });
});

describe("native-titles snapshot caching", () => {
  it("caches Codex and WorkBuddy native title snapshots and invalidates on file change or force:true", () => {
    const home = tempDir("memento-titles-cache-");
    const codexDir = join(home, ".codex");
    mkdirSync(codexDir, { recursive: true });
    const indexPath = join(codexDir, "session_index.jsonl");
    writeFileSync(indexPath, `${JSON.stringify({ id: "cx-a", thread_name: "标题 A" })}\n`, "utf8");
    // Pin an exact whole-second timestamp so restoring it later matches sub-ms APFS/ext4 stat precision
    const pinned = new Date(Math.floor(Date.now() / 1000) * 1000 - 2_000);
    utimesSync(indexPath, pinned, pinned);

    expect(readCodexNativeTitle("cx-a", home)).toBe("标题 A");
    // Overwriting with identical byte size + restored mtime proves subsequent loop lookups hit the cached snapshot without re-reading disk
    writeFileSync(indexPath, `${JSON.stringify({ id: "cx-a", thread_name: "标题 B" })}\n`, "utf8");
    utimesSync(indexPath, pinned, pinned);
    for (let i = 0; i < 20; i++) {
      expect(readCodexNativeTitle("cx-a", home)).toBe("标题 A");
    }
    // force:true bypasses the cached snapshot immediately
    expect(readCodexNativeTitles(home, { force: true }).get("cx-a")).toBe("标题 B");

    // Mutating session_index.jsonl (new size + mtime) invalidates signature automatically
    writeFileSync(indexPath, `${JSON.stringify({ id: "cx-a", thread_name: "标题 A-更新" })}\n`, "utf8");
    const future = new Date(Date.now() + 2_000);
    utimesSync(indexPath, future, future);
    expect(readCodexNativeTitle("cx-a", home)).toBe("标题 A-更新");

    // WorkBuddy `.meta.json` + cache invalidation via force:true
    const wbProj = join(home, ".workbuddy", "projects", "demo");
    mkdirSync(wbProj, { recursive: true });
    const metaPath = join(wbProj, "wb-1.meta.json");
    writeFileSync(metaPath, JSON.stringify({ title: "WB 初始标题" }), "utf8");
    expect(readWorkbuddyNativeTitle("wb-1", home)).toBe("WB 初始标题");

    // Overwriting meta in place is still picked up immediately when force:true is requested
    writeFileSync(metaPath, JSON.stringify({ title: "WB 强制刷新标题" }), "utf8");
    expect(readWorkbuddyNativeTitles(home, { force: true }).get("wb-1")).toBe("WB 强制刷新标题");
  });
});

describe("WorkBuddy caching, concurrent gateway discovery & Windows atomic copy", () => {
  it("caches hasWorkbuddyDesktopSession per projects dir mtime and refreshes when a new project dir appears", () => {
    const home = tempDir("memento-wb-cache-");
    const projectsDir = join(home, ".workbuddy", "projects");
    const projA = join(projectsDir, "proj-a");
    mkdirSync(projA, { recursive: true });
    writeFileSync(join(projA, "sid-1.jsonl"), "{}\n", "utf8");

    expect(hasWorkbuddyDesktopSession("sid-1", home)).toBe(true);
    expect(hasWorkbuddyDesktopSession("sid-2", home)).toBe(false);

    // Creating a new project subdir updates projectsDir mtime -> cache automatically refreshes
    const projB = join(projectsDir, "proj-b");
    mkdirSync(projB, { recursive: true });
    writeFileSync(join(projB, "sid-2.jsonl"), "{}\n", "utf8");
    const future = new Date(Date.now() + 2_000);
    utimesSync(projectsDir, future, future);
    expect(hasWorkbuddyDesktopSession("sid-2", home)).toBe(true);
  });

  it("probes top-5 newest WorkBuddy gateway session files concurrently without blocking on older stale files", async () => {
    const home = tempDir("memento-wb-discover-");
    const sessionsDir = join(home, ".workbuddy", "sessions");
    mkdirSync(sessionsDir, { recursive: true });

    const liveServer = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((r) => liveServer.listen(0, "127.0.0.1", r));
    const livePort = (liveServer.address() as { port: number }).port;

    // A hung TCP server that accepts connections and never replies
    const hungServer = createServer(() => {});
    await new Promise<void>((r) => hungServer.listen(0, "127.0.0.1", r));
    const hungPort = (hungServer.address() as { port: number }).port;

    try {
      const base = Date.now() - 60_000;
      // Create 8 older hung session files + 1 newer hung file + 1 newest healthy file
      for (let i = 0; i < 9; i++) {
        const p = join(sessionsDir, `stale-${i}.json`);
        writeFileSync(p, JSON.stringify({ endpoint: `http://127.0.0.1:${hungPort}`, pid: process.pid }), "utf8");
        const t = new Date(base + i * 1000);
        utimesSync(p, t, t);
      }
      const newest = join(sessionsDir, "live-newest.json");
      writeFileSync(newest, JSON.stringify({ endpoint: `http://127.0.0.1:${livePort}`, pid: process.pid, version: "5.7.0" }), "utf8");
      const newestTime = new Date(base + 20_000);
      utimesSync(newest, newestTime, newestTime);

      const t0 = Date.now();
      const found = await discoverWorkbuddyGateway(home);
      const elapsed = Date.now() - t0;
      expect(found).toEqual({ endpoint: `http://127.0.0.1:${livePort}`, pid: process.pid, version: "5.7.0" });
      // Must finish rapidly without waiting serially for stale hung candidates
      expect(elapsed).toBeLessThan(1_000);
    } finally {
      liveServer.close();
      hungServer.close();
    }
  });

  it("skips unchanged files in atomicCopyFile and falls back to direct write on Windows EPERM/EBUSY/EACCES rename errors", async () => {
    const dir = tempDir("memento-atomic-copy-");
    const src = join(dir, "src.jsonl");
    const dst = join(dir, "dst.jsonl");
    writeFileSync(src, '{"turn":1}\n', "utf8");

    expect(await atomicCopyFile(src, dst)).toBe(true);
    expect(readFileSync(dst, "utf8")).toBe('{"turn":1}\n');
    // Unchanged (size, mtimeMs) is skipped
    expect(await atomicCopyFile(src, dst)).toBe(false);

    // Update source and simulate Windows EPERM on rename -> falls back to direct write and cleans up .tmp
    writeFileSync(src, '{"turn":1}\n{"turn":2}\n', "utf8");
    const future = new Date(Date.now() + 2_000);
    utimesSync(src, future, future);

    const epermRename = (async () => {
      const e = Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
      throw e;
    }) as typeof import("node:fs/promises").rename;

    expect(await atomicCopyFile(src, dst, { platform: "win32", renameImpl: epermRename })).toBe(true);
    expect(readFileSync(dst, "utf8")).toBe('{"turn":1}\n{"turn":2}\n');
    // Ensure no leftover .tmp files remain
    const leftovers = existsSync(dir) ? (await import("node:fs")).readdirSync(dir).filter((f) => f.endsWith(".tmp")) : [];
    expect(leftovers).toEqual([]);
  });
});

describe("quotas failure backoff and 15s report cache", () => {
  it("uses short 3s failure backoff (not 30s) when readCodexRateLimits fails, and 30s cache on success", async () => {
    const dir = tempDir("memento-codex-backoff-");
    const countFile = join(dir, "calls.txt");
    const bin = join(dir, "fake-codex.mjs");
    writeFileSync(
      bin,
      `#!/usr/bin/env node
import { appendFileSync, existsSync } from "node:fs";
appendFileSync(${JSON.stringify(countFile)}, "1\\n");
if (existsSync(${JSON.stringify(join(dir, "succeed.flag"))})) {
  let buf = "";
  process.stdin.on("data", (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf("\\n")) >= 0) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (m.id === 1) process.stdout.write(JSON.stringify({ id: 1, result: { userAgent: "fake" } }) + "\\n");
      if (m.id === 2) process.stdout.write(JSON.stringify({ id: 2, result: { ordinaryUsageAllowed: true, rateLimits: { primary: { usedPercent: 10 } } } }) + "\\n");
    }
  });
} else {
  process.exit(1);
}
`,
      "utf8",
    );
    if (process.platform !== "win32") chmodSync(bin, 0o755);
    process.env.MEMENTO_CODEX_BIN = bin;
    resetCodexRateLimits();

    const t0 = 1_700_000_000_000;
    // 1) Initial failure -> returns undefined
    expect(await readCodexRateLimits(5000, t0)).toBeUndefined();
    expect(readFileSync(countFile, "utf8").trim().split("\n")).toHaveLength(1);

    // 2) Within 3s failure backoff -> returns cached undefined without respawning
    expect(await readCodexRateLimits(5000, t0 + 1_500)).toBeUndefined();
    expect(readFileSync(countFile, "utf8").trim().split("\n")).toHaveLength(1);

    // 3) After 3s failure backoff (well before 30s!) -> retries and succeeds
    writeFileSync(join(dir, "succeed.flag"), "1", "utf8");
    const ok = await readCodexRateLimits(5000, t0 + 3_500);
    expect(ok?.rateLimits?.primary?.usedPercent).toBe(10);
    expect(readFileSync(countFile, "utf8").trim().split("\n")).toHaveLength(2);

    // 4) Success stays cached for 30s
    const cached = await readCodexRateLimits(5000, t0 + 25_000);
    expect(cached?.rateLimits?.primary?.usedPercent).toBe(10);
    expect(readFileSync(countFile, "utf8").trim().split("\n")).toHaveLength(2);
  }, 20_000);

  it("caches probeAllQuotas report across repeated non-forced calls and bypasses cache on force:true", async () => {
    const home = tempDir("memento-probe-cache-");
    resetQuotasReportCache();
    const r1 = await probeAllQuotas(home, { nonBlocking: true });
    const r2 = await probeAllQuotas(home, { nonBlocking: true });
    expect(r2).toBe(r1);
    const r3 = await probeAllQuotas(home, { force: true, nonBlocking: true });
    expect(r3).not.toBe(r1);
  }, 30_000);
});
