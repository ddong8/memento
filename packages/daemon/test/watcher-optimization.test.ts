import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, type FSWatcher, type watch } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { CollectorConfig } from "../src/config.js";
import type { IngestClient, IngestDocument } from "../src/ingest.js";
import { sqliteRunBatch } from "../src/sqlite.js";
import { FileWatcher, formatWatchLimitHint, isWatchLimitError } from "../src/watcher.js";

const temps: string[] = [];
function tempHome(prefix = "memento-watch-opt-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function makeConfig(): CollectorConfig {
  return {
    serverUrl: "http://127.0.0.1:1",
    token: "tok",
    deviceId: "d1",
    deviceName: "dev",
    platform: "Linux",
    extraWatchDirs: [],
  };
}

describe("FileWatcher persistence, idle scan reduction & Linux watch-limit degradation", () => {
  it("persists OpenCode/Kiro sqliteSynced to ~/.memento/sqlite-synced.json across restarts and clears on resync()", async () => {
    const home = tempHome("memento-sqlite-persist-");
    const ocDir = join(home, ".local", "share", "opencode");
    mkdirSync(ocDir, { recursive: true });
    const ocDbPath = join(ocDir, "opencode.db");

    const ok = sqliteRunBatch(
      ocDbPath,
      [
        "CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER)",
        "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, time_created INTEGER)",
        "CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, data TEXT, time_created INTEGER)",
        ["INSERT INTO session VALUES (?, ?, ?, ?, ?)", ["ses_persist_1", "/tmp/demo", "持久化测试", 1700000000000, 1700000001000]],
        ["INSERT INTO message VALUES (?, ?, ?, ?)", ["m1", "ses_persist_1", JSON.stringify({ role: "user" }), 1700000001000]],
        ["INSERT INTO part VALUES (?, ?, ?, ?)", ["p1", "m1", JSON.stringify({ type: "text", text: "不要重启重复上传" }), 1700000001000]],
      ],
      15_000,
    );
    if (!ok) return;

    const uploaded: IngestDocument[] = [];
    const fakeIngest = {
      ingestDocument: async (doc: IngestDocument) => {
        uploaded.push(doc);
        return { ok: true };
      },
      ingestBatch: async () => [],
      reconcile: async () => null,
    } as unknown as IngestClient;

    // 1) First daemon run uploads once and persists progress on dispose
    const w1 = new FileWatcher(makeConfig(), fakeIngest, () => {}, home);
    expect(await w1.syncSqliteAcp("opencode", ocDbPath)).toBe(1);
    await w1.dispose();

    const persistedPath = join(home, ".memento", "sqlite-synced.json");
    expect(existsSync(persistedPath)).toBe(true);
    const saved = JSON.parse(readFileSync(persistedPath, "utf8")) as Record<string, string>;
    expect(saved["opencode:ses_persist_1"]).toBeTruthy();

    // 2) Simulated daemon restart: brand-new FileWatcher loads sqlite-synced.json and skips re-uploading
    const w2 = new FileWatcher(makeConfig(), fakeIngest, () => {}, home);
    expect(await w2.syncSqliteAcp("opencode", ocDbPath)).toBe(0);
    expect(uploaded).toHaveLength(1);

    // 3) Manual resync() clears sqlite-synced.json so sessions re-upload cleanly
    await w2.resync();
    expect(JSON.parse(readFileSync(persistedPath, "utf8"))).toEqual({});
    expect(await w2.syncSqliteAcp("opencode", ocDbPath)).toBe(1);
    expect(uploaded).toHaveLength(2);
    await w2.dispose();
  }, 15_000);

  it("skips healAllAntigravitySessions when conversation_summaries.db mtime+size signature is unchanged", async () => {
    const home = tempHome("memento-agy-heal-sig-");
    const agyDir = join(home, ".gemini", "antigravity");
    mkdirSync(agyDir, { recursive: true });
    const dbPath = join(agyDir, "conversation_summaries.db");
    writeFileSync(dbPath, "dummy-v1", "utf8");

    const fakeIngest = {
      ingestDocument: async () => ({ ok: true }),
      ingestBatch: async () => [],
      reconcile: async () => null,
    } as unknown as IngestClient;

    const watcher = new FileWatcher(makeConfig(), fakeIngest, () => {}, home);
    // First pass runs healing
    expect(watcher.maybeHealAntigravity()).toBe(true);
    // Subsequent idle rescan ticks with unchanged DB mtime+size skip immediately
    expect(watcher.maybeHealAntigravity()).toBe(false);
    expect(watcher.maybeHealAntigravity()).toBe(false);

    // Updating the DB file changes its mtime+size signature -> triggers again
    writeFileSync(dbPath, "dummy-v2-longer", "utf8");
    const future = new Date(Date.now() + 2_000);
    utimesSync(dbPath, future, future);
    expect(watcher.maybeHealAntigravity()).toBe(true);
    expect(watcher.maybeHealAntigravity()).toBe(false);

    await watcher.dispose();
  });

  it("catches ENOSPC / EMFILE in watchDir (both throw and async error event), logs tuning hint, and degrades gracefully", async () => {
    const home = tempHome("memento-enospc-");
    const claudeDir = join(home, ".claude", "projects");
    const plansDir = join(home, ".claude", "plans");
    mkdirSync(claudeDir, { recursive: true });
    mkdirSync(plansDir, { recursive: true });

    expect(isWatchLimitError(Object.assign(new Error("no space"), { code: "ENOSPC" }))).toBe("ENOSPC");
    expect(isWatchLimitError(Object.assign(new Error("too many files"), { code: "EMFILE" }))).toBe("EMFILE");
    expect(isWatchLimitError(Object.assign(new Error("not found"), { code: "ENOENT" }))).toBeNull();
    expect(formatWatchLimitHint("/tmp/a", "ENOSPC")).toContain("fs.inotify.max_user_watches");
    expect(formatWatchLimitHint("/tmp/b", "EMFILE")).toContain("fs.inotify.max_user_instances");

    const logs: string[] = [];
    const fakeWatchers: Array<EventEmitter & { closed: boolean; close: () => void }> = [];
    const fakeWatch = ((dir: string) => {
      if (dir === claudeDir) {
        // Synchronous ENOSPC throw
        throw Object.assign(new Error("ENOSPC: System limit for number of file watchers reached"), { code: "ENOSPC" });
      }
      // Asynchronous EMFILE error event on watcher
      const w = Object.assign(new EventEmitter(), {
        closed: false,
        close() {
          this.closed = true;
        },
      });
      fakeWatchers.push(w);
      return w as unknown as FSWatcher;
    }) as unknown as typeof watch;

    const fakeIngest = {
      ingestDocument: async () => ({ ok: true }),
      ingestBatch: async () => [],
      reconcile: async () => null,
    } as unknown as IngestClient;

    const watcher = new FileWatcher(makeConfig(), fakeIngest, (m) => logs.push(m), home, fakeWatch);
    await watcher.start({
      claude_code: {
        id: "claude_code",
        name: "Claude Code",
        root: join(home, ".claude"),
        projects: [],
      },
    });

    // Emit async EMFILE on the second directory watcher
    expect(fakeWatchers.length).toBeGreaterThanOrEqual(1);
    fakeWatchers[0]!.emit("error", Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" }));

    expect(watcher.degradedWatchDirs).toContain(claudeDir);
    expect(watcher.degradedWatchDirs).toContain(plansDir);
    expect(fakeWatchers[0]!.closed).toBe(true);
    expect(logs.some((l) => l.includes("fs.inotify.max_user_watches"))).toBe(true);
    expect(logs.some((l) => l.includes("fs.inotify.max_user_instances"))).toBe(true);

    await watcher.dispose();
  });
});
