import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { resetDaemonDiagState, setDaemonDiagSink } from "../src/diag-log.js";
import { resolveWindowsBatchTargetSync } from "../src/acp-runner/protocol.js";
import { resetQuotasReportCache } from "../src/quotas.js";
import { invalidateQuotasReportCache, jwtExpired, registerQuotasReportCacheResetter } from "../src/quotas/helpers.js";
import { agyUsageSummary, quotaGroups, shownGroups } from "../src/quotas/antigravity.js";
import { agedClaudeUsage, claudePlanTier } from "../src/quotas/claude.js";
import { codexQuotaFromLimits } from "../src/quotas/codex.js";
import { extractSliceTitle, cleanLines } from "../src/watcher/jsonl-lines.js";
import { WatcherStateStore, writeWhole } from "../src/watcher/state-store.js";
import { UploadQueue } from "../src/watcher/upload-queue.js";
import { isWatchedFile, relativePathFor } from "../src/watcher/targets.js";

const dirs: string[] = [];

afterEach(async () => {
  setDaemonDiagSink(null);
  resetDaemonDiagState();
  for (const d of dirs.splice(0)) {
    await rm(d, { recursive: true, force: true });
  }
});

describe("decomposed watcher submodules", () => {
  it("WatcherStateStore persists, reloads, prunes missing files, and resets offsets cleanly", async () => {
    const home = await mkdtemp(join(tmpdir(), "watcher-state-"));
    dirs.push(home);
    const alive = join(home, "alive.jsonl");
    const gone = join(home, "gone.jsonl");
    await writeFile(alive, "{}\n", "utf8");

    const store = new WatcherStateStore(home);
    store.offsets.set(alive, 128.9);
    store.offsets.set(gone, 512);
    store.offsetsDirty = true;
    store.mtimes.set(alive, 123456);
    store.mtimesDirty = true;
    store.sqliteSynced.set("opencode:s1", "100:abc");
    store.sqliteSyncedDirty = true;
    await store.saveOffsets(true);

    const reloaded = new WatcherStateStore(home);
    expect(await reloaded.loadOffsets()).toBe(true);
    expect(reloaded.offsets.get(alive)).toBe(128);
    expect(reloaded.offsets.has(gone)).toBe(false);
    expect(reloaded.mtimes.get(alive)).toBe(123456);
    expect(reloaded.sqliteSynced.get("opencode:s1")).toBe("100:abc");

    reloaded.resetForResync();
    expect(reloaded.offsets.size).toBe(0);
    expect(reloaded.mtimes.size).toBe(0);
    expect(reloaded.sqliteSynced.size).toBe(0);

    const outPath = join(home, "atomic.json");
    await writeWhole(outPath, '{"ok":true}');
    expect(await readFile(outPath, "utf8")).toBe('{"ok":true}');
  });

  it("UploadQueue prioritizes urgent lane over backlog lane and tracks retryable vs file backoff", async () => {
    const order: string[] = [];
    let disposed = false;
    const queue = new UploadQueue({
      isDisposed: () => disposed,
      syncFile: async (file) => {
        order.push(file);
        return true;
      },
      syncWholeFiles: async () => true,
      log: () => {},
    });

    queue.enqueue("/tmp/backlog-1.jsonl", "claude_code", false);
    queue.enqueue("/tmp/urgent-1.jsonl", "claude_code", true);
    // Promoting an already-queued backlog file moves it to urgent without duplicating
    queue.enqueue("/tmp/backlog-1.jsonl", "claude_code", true);
    expect(queue.hasUrgent()).toBe(true);

    for (let i = 0; i < 100 && (queue.processing || queue.urgent.length || queue.queue.length); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(order).toEqual(["/tmp/urgent-1.jsonl", "/tmp/backlog-1.jsonl"]);

    expect(queue.recordFailed("/tmp/bad.jsonl", { ok: false, retryable: false, error: "rejected" })).toBe(1);
    expect(queue.hasFailure("/tmp/bad.jsonl")).toBe(true);
    expect(queue.stats(3)).toMatchObject({ files: 3, failing: 1, last_error: "rejected" });

    queue.recordUploaded("/tmp/bad.jsonl", 64);
    expect(queue.hasFailure("/tmp/bad.jsonl")).toBe(false);
    expect(queue.stats(3)).toMatchObject({ uploads: 1, bytes: 64, failing: 0 });

    disposed = true;
    queue.dispose();
  });

  it("jsonl-lines & targets helpers handle slice titles, cleanLines, and relative paths", async () => {
    const home = await mkdtemp(join(tmpdir(), "watcher-targets-"));
    dirs.push(home);
    await mkdir(join(home, ".claude", "projects", "-repo"), { recursive: true });
    const sessionPath = join(home, ".claude", "projects", "-repo", "abc.jsonl");

    expect(isWatchedFile(sessionPath, "claude_code", home)).toBe(true);
    expect(isWatchedFile(join(home, ".claude", "projects", ".hidden.jsonl"), "claude_code", home)).toBe(false);
    expect(relativePathFor(sessionPath, "claude_code")).toBe("projects/-repo/abc.jsonl");

    const lines = cleanLines(
      [
        JSON.stringify({ type: "summary", summary: "Summary title" }),
        JSON.stringify({ type: "custom-title", customTitle: "Memento: auto" }),
        JSON.stringify({ type: "ai-title", aiTitle: "AI Generated Title" }),
      ].join("\n"),
    );
    expect(extractSliceTitle(lines)).toBe("AI Generated Title");
  });
});

describe("decomposed quotas submodules & diag-log integration", () => {
  it("jwtExpired detects expired vs valid/malformed JWTs and cache invalidator delegates cleanly", () => {
    const past = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) - 300 })).toString("base64url");
    const future = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url");
    expect(jwtExpired(`h.${past}.s`)).toBe(true);
    expect(jwtExpired(`h.${future}.s`)).toBe(false);
    expect(jwtExpired("not-a-jwt")).toBe(false);
    expect(jwtExpired(undefined)).toBe(false);

    let resetCount = 0;
    try {
      registerQuotasReportCacheResetter(() => {
        resetCount += 1;
      });
      invalidateQuotasReportCache();
      expect(resetCount).toBe(1);
    } finally {
      registerQuotasReportCacheResetter(resetQuotasReportCache);
    }
  });

  it("antigravity, claude, and codex quota helpers parse summaries and limits consistently", () => {
    const rawStdout = JSON.stringify({
      command: {
        data: {
          groups: [
            {
              name: "Gemini Models",
              description: "Models within this group: Gemini 4 Neon, Gemini 3.8 Flash",
              buckets: [
                { window: "5h", remaining_fraction: 0.75, reset_time: "2099-01-01T00:00:00Z" },
                { window: "weekly", remaining_fraction: 0.5, reset_time: "2099-01-07T00:00:00Z" },
              ],
            },
          ],
        },
      },
    });
    const summary = agyUsageSummary(rawStdout);
    const groups = quotaGroups(summary, Date.parse("2026-01-01T00:00:00Z"));
    expect(groups).toHaveLength(1);
    expect(groups[0]?.name).toBe("Gemini 模型");
    expect(shownGroups(groups)[0]?.buckets[1]?.remaining_percent).toBe(50);

    expect(claudePlanTier("max", "default_claude_ai")).toBe("MAX");
    const aged = agedClaudeUsage(
      {
        five_hour: { utilization: 80, resets_at: "2020-01-01T00:00:00Z" },
        seven_day: { utilization: 35, resets_at: "2099-01-01T00:00:00Z" },
      },
      Date.parse("2026-01-01T00:00:00Z"),
    );
    expect(aged.five_hour?.utilization).toBe(0);
    expect(aged.seven_day?.utilization).toBe(35);

    const codex = codexQuotaFromLimits({
      rateLimits: { primary: { usedPercent: 40, resetsAt: 2_000_000_000 } },
    });
    expect(codex.percent).toBe(60);
  });

  it("resolveWindowsBatchTargetSync logs unexpected read errors via daemon diag logger instead of silently swallowing", () => {
    const lines: string[] = [];
    setDaemonDiagSink((line) => lines.push(line));
    const err = new Error("permission denied") as NodeJS.ErrnoException;
    err.code = "EACCES";
    const result = resolveWindowsBatchTargetSync("C:\\tools\\agent.cmd", {
      readText: () => {
        throw err;
      },
      exists: () => true,
    });
    expect(result).toBeNull();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("key=acp-runner.unwrapWindowsCmd");
    expect(lines[0]).toContain("code=EACCES");
  });

  it("skips rewriting offsets.json when !offsetsDirty, advances offset past trailing blank lines, and prunes disappeared files from UploadQueue", async () => {
    const { stat: statAsync, utimes: utimesAsync, appendFile } = await import("node:fs/promises");
    const home = await mkdtemp(join(tmpdir(), "watcher-hygiene-"));
    dirs.push(home);

    // 1. WatcherStateStore skips rewriting offsets.json when only mtimesDirty is set
    const store = new WatcherStateStore(home);
    const alive = join(home, "alive.jsonl");
    await writeFile(alive, '{"type":"user","message":{"role":"user","content":"hi"}}\n', "utf8");
    store.offsets.set(alive, 10);
    await store.saveOffsets(true);
    const offsetsPath = join(home, ".memento", "offsets.json");
    const oldTime = new Date(Date.now() - 60_000);
    await utimesAsync(offsetsPath, oldTime, oldTime);
    const mtimeBefore = (await statAsync(offsetsPath)).mtimeMs;

    store.mtimes.set(alive, 999);
    store.mtimesDirty = true;
    expect(store.offsetsDirty).toBe(false);
    await store.saveOffsets(true);
    const mtimeAfter = (await statAsync(offsetsPath)).mtimeMs;
    expect(mtimeAfter).toBe(mtimeBefore);

    // 2. syncJsonlFile advances offset past trailing blank lines at EOF so periodic scans stop re-reading
    const { FileWatcher } = await import("../src/watcher.js");
    const { existsSync } = await import("node:fs");
    const projDir = join(home, ".claude", "projects", "-tmp-demo");
    await mkdir(projDir, { recursive: true });
    const logFile = join(projDir, "s.jsonl");
    const line1 = `${JSON.stringify({ type: "user", cwd: "/tmp/demo", message: { role: "user", content: "one" } })}\n`;
    await writeFile(logFile, line1, "utf8");
    let uploads = 0;
    const fakeIngest = {
      ingestDocument: async () => {
        uploads++;
        return { ok: true };
      },
      ingestBatch: async () => [],
      reconcile: async () => null,
    } as unknown as import("../src/ingest.js").IngestClient;
    const watcher = new FileWatcher(
      { serverUrl: "http://127.0.0.1:1", token: "tok", deviceId: "d1", deviceName: "dev", platform: "Darwin", extraWatchDirs: [] },
      fakeIngest,
      () => {},
      home,
    );
    await watcher.syncFile(logFile, "claude_code");
    expect(uploads).toBe(1);
    await appendFile(logFile, "\n\n\n");
    const finalSize = (await statAsync(logFile)).size;
    await watcher.syncFile(logFile, "claude_code");
    expect(uploads).toBe(1); // no empty upload sent
    expect((watcher as unknown as { state: WatcherStateStore }).state.offsets.get(logFile)).toBe(finalSize);
    await watcher.dispose();

    // 3. UploadQueue.forgetFile & pruneMissing clean up tracking maps when files disappear
    const q = new UploadQueue({
      isDisposed: () => true,
      syncFile: async () => false,
      syncWholeFiles: async () => false,
      log: () => {},
    });
    const ghostA = join(home, "ghost-a.jsonl");
    const ghostB = join(home, "ghost-b.jsonl");
    q.recordFailed(ghostA, { ok: false, retryable: false, error: "bad" });
    q.recordUploaded(ghostB, 100);
    expect(q.hasFailure(ghostA)).toBe(true);
    expect(q.lastUpload.has(ghostB)).toBe(true);
    q.forgetFile(ghostA);
    expect(q.hasFailure(ghostA)).toBe(false);
    q.pruneMissing(existsSync);
    expect(q.lastUpload.has(ghostB)).toBe(false);
    q.dispose();
  });
});
