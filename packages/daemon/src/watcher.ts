import { existsSync, watch, type FSWatcher } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { findKiroDb, findOpenCodeDb, type SqliteSessionToolId } from "./acp-sync.js";
import { findAlmaDb } from "./alma-sync.js";
import { healAllAntigravitySessions } from "./antigravity.js";
import { codexHomeDir, findLatestCodexSqlite, healCodexThreadProjects } from "./codex-sqlite.js";
import { homeDir, type CollectorConfig } from "./config.js";
import { logDaemonDiagIfUnexpected } from "./diag-log.js";
import type { DiscoveredTool } from "./discovery.js";
import type { IngestClient } from "./ingest.js";
import {
  DEBOUNCE_MS,
  formatWatchLimitHint,
  isJsonl,
  isWatchLimitError,
  RECONCILE_EVERY_MS,
  RECONCILE_FIRST_MS,
  RESCAN_MS,
  sleep,
  type CollectStats,
  type Log,
} from "./watcher/constants.js";
import { cleanLines, extractSliceTitle as extractSliceTitleImpl, userTexts } from "./watcher/jsonl-lines.js";
import { isAgentInternalPath, sessionMetadata } from "./watcher/metadata.js";
import { NativeTitleSyncer } from "./watcher/native-titles-sync.js";
import { antigravityDbSignature, nativeTitleStoreSignature, sqliteFileSignature, WatcherStateStore } from "./watcher/state-store.js";
import { reconcileLogOffsets, syncJsonlFile, syncSqliteAcpStore, syncWholeFilesBatch, type SyncFilesContext } from "./watcher/sync-files.js";
import {
  isWatchedFile as isWatchedFileImpl,
  relativePathFor,
  walkWatchedFiles,
  watchTargets as watchTargetsImpl,
} from "./watcher/targets.js";
import { UploadQueue } from "./watcher/upload-queue.js";

export {
  cleanLines,
  formatWatchLimitHint,
  isAgentInternalPath,
  isWatchLimitError,
  nativeTitleStoreSignature,
  relativePathFor,
  sessionMetadata,
  userTexts,
  type CollectStats,
};

/** Which directory of each tool holds its sessions. */
export function watchTargets(tools: Record<string, DiscoveredTool>, extraDirs: string[], home = homeDir()): Map<string, string> {
  return watchTargetsImpl(tools, extraDirs, home);
}

/** Whether a file under a watched directory is something to upload. */
export function isWatchedFile(filePath: string, toolId: string, home = homeDir()): boolean {
  return isWatchedFileImpl(filePath, toolId, home);
}

/** Fast in-memory check for updated custom/ai/summary titles inside a JSONL slice (strict JSON parsing for summary). */
export function extractSliceTitle(lines: string[]): string | undefined {
  return extractSliceTitleImpl(lines);
}

/**
 * Watches the tools' session directories and uploads what changes. Session logs
 * (.jsonl) go up incrementally from a saved byte offset, in slices that end on a
 * line boundary, so logs of any size sync without re-sending what the server has.
 * Offsets live in ~/.memento/offsets.json, written whole or not at all; a daily
 * reconcile checks them against the server. Other files go up whole when their
 * modification time changes (~/.memento/synced-mtimes.json).
 *
 * Files that just changed go before the ones a scan or resync found, so a backlog
 * doesn't hold up what's being written now.
 */
export class FileWatcher {
  private readonly state: WatcherStateStore;
  private readonly uploadQueue: UploadQueue;
  private readonly nativeTitleSyncer: NativeTitleSyncer;
  private reconcileTimer: NodeJS.Timeout | undefined;
  private reconcileInterval: NodeJS.Timeout | undefined;
  private readonly watchers: FSWatcher[] = [];
  private readonly sqliteTargets = new Map<string, SqliteSessionToolId>();
  /** Last observed `(mtimeMs, size)` signature of `<db>` + `<db>-wal` so unchanged DBs skip full SQLite scans. */
  private readonly sqliteDbSignatures = new Map<string, string>();
  private readonly sqliteDebounce = new Map<string, NodeJS.Timeout>();
  private lastAntigravityHealSig = "";
  private lastCodexProjectHealSig = "";
  private readonly watchLimitWarned = new Set<string>();
  private readonly degradedDirs = new Set<string>();
  private toolsSnapshot: Record<string, DiscoveredTool> = {};
  /** Last observed (mtimeMs, size) per scanned watched file so periodic rescans skip unchanged files without re-queuing. */
  private readonly scannedStats = new Map<string, { mtimeMs: number; size: number }>();
  /** Per-target-dir set of watched files from the last scan, used to prune deleted/unwatched keys from `scannedStats`. */
  private readonly scannedByDir = new Map<string, Set<string>>();
  /** Bounded concurrency directory scan queue so periodic rescans never walk 10+ tool roots simultaneously. */
  private readonly scanQueue: Array<[string, string]> = [];
  private readonly queuedScanDirs = new Set<string>();
  private readonly activeScanDirs = new Set<string>();
  private rescan: NodeJS.Timeout | undefined;
  private targets = new Map<string, string>();
  private disposed = false;
  private markStarted: () => void = () => {};
  /** Once the directories to watch are known (start) */
  private readonly started = new Promise<void>((resolve) => (this.markStarted = resolve));

  constructor(
    private readonly config: CollectorConfig,
    private readonly ingest: IngestClient,
    private readonly log: Log = () => {},
    private readonly home: string = homeDir(),
    private readonly watchImpl: typeof watch = watch,
  ) {
    this.state = new WatcherStateStore(home);
    this.nativeTitleSyncer = new NativeTitleSyncer(home, ingest, () => this.disposed);
    this.uploadQueue = new UploadQueue({
      isDisposed: () => this.disposed,
      syncFile: (file, toolId, fromBacklog) => this.syncFile(file, toolId, fromBacklog),
      syncWholeFiles: (items, fromBacklog) => syncWholeFilesBatch(this.syncCtx(), items, fromBacklog),
      onDebounceDue: (file, toolId) => this.enqueue(file, toolId, true),
      log: this.log,
    });
  }

  private get offsets(): Map<string, number> { return this.state.offsets; }
  private get lastUpload(): Map<string, number> { return this.uploadQueue.lastUpload; }
  private get processing(): boolean { return this.uploadQueue.processing; }
  private get queue(): [string, string][] { return this.uploadQueue.queue; }
  private get urgent(): [string, string][] { return this.uploadQueue.urgent; }
  private enqueue(file: string, toolId: string, urgent = false): void { this.uploadQueue.enqueue(file, toolId, urgent); }
  private schedule(file: string, toolId: string): void { this.uploadQueue.schedule(file, toolId, this.state.offsets.get(file) ?? 0); }
  private loadOffsets(): Promise<boolean> { return this.state.loadOffsets(); }
  private saveOffsets(immediate = false): Promise<void> { return this.state.saveOffsets(immediate); }
  private flushOffsets(): Promise<void> { return this.state.flushOffsets(); }

  private syncCtx(): SyncFilesContext {
    return {
      config: this.config,
      ingest: this.ingest,
      state: this.state,
      queue: this.uploadQueue,
      home: this.home,
      log: this.log,
      isDisposed: () => this.disposed,
      toolOf: (file) => this.toolOf(file),
      clearScannedStat: (file) => this.scannedStats.delete(file),
      sqliteDbSignatures: this.sqliteDbSignatures,
    };
  }

  async start(tools: Record<string, DiscoveredTool>): Promise<void> {
    this.toolsSnapshot = tools;
    const hadOffsets = await this.state.loadOffsets();
    const targets = watchTargets(tools, this.config.extraWatchDirs, this.home);
    this.targets = targets;
    this.markStarted();
    this.log(`Watching ${targets.size} tool data directories`);
    if (!hadOffsets) {
      // No offsets (lost, or never written): logs the server already holds go on from where its copy
      // ends instead of all going up again from the start. Nothing to find on a first run.
      const files: string[] = [];
      for (const [dir, toolId] of targets) files.push(...(await this.listLogs(dir, toolId)));
      if (files.length) await this.reconcile(files);
    }
    this.reconcileTimer = setTimeout(() => {
      void this.reconcile();
      this.reconcileInterval = setInterval(() => void this.reconcile(), RECONCILE_EVERY_MS);
      this.reconcileInterval.unref?.();
    }, RECONCILE_FIRST_MS);
    this.reconcileTimer.unref?.();
    for (const [dir, toolId] of targets) {
      this.watchDir(dir, toolId);
      this.scheduleScan(dir, toolId);
    }
    this.ensureSqliteAcpWatchers();
    this.ensureNativeTitleWatchers();
    void this.syncNativeTitles().catch(() => {});
    this.maybeHealAntigravity();
    this.maybeHealCodexProjects();
    // Catch anything missed while offline or during a watcher hiccup, plus newly created tool dirs.
    this.rescan = setInterval(() => this.rescanNow(), RESCAN_MS);
    this.rescan.unref?.();
  }

  /**
   * Performs an incremental rescan across watched directories, SQLite ACP stores, native title stores,
   * and Antigravity session healing (called on the 5-minute safety timer and immediately on reconnect).
   */
  rescanNow(): void {
    if (this.disposed) return;
    for (const [dir, toolId] of watchTargets(this.toolsSnapshot, this.config.extraWatchDirs, this.home)) {
      if (!this.targets.has(dir)) {
        this.targets.set(dir, toolId);
        this.watchDir(dir, toolId);
        this.log(`Watching newly appeared ${toolId} directory: ${dir}`);
      }
    }
    for (const [dir, toolId] of this.targets) this.scheduleScan(dir, toolId);
    this.ensureSqliteAcpWatchers();
    for (const [dbPath, toolId] of this.sqliteTargets) void this.syncSqliteAcp(toolId, dbPath);
    this.ensureNativeTitleWatchers();
    this.nativeTitleSyncer.syncIfChanged();
    this.maybeHealAntigravity();
    this.maybeHealCodexProjects();
    void this.uploadQueue.pruneMissingAsync();
  }

  /** Forget what was uploaded and send everything again (the server's "resync" command). */
  async resync(): Promise<void> {
    this.state.resetForResync();
    this.scannedStats.clear();
    this.scannedByDir.clear();
    this.sqliteDbSignatures.clear();
    this.lastAntigravityHealSig = "";
    this.lastCodexProjectHealSig = "";
    this.uploadQueue.clearAllFailures();
    await this.state.saveOffsets(true);
    this.log("Resync: re-uploading all watched files");
    for (const [dir, toolId] of this.targets) this.scheduleScan(dir, toolId);
    for (const [dbPath, toolId] of this.sqliteTargets) void this.syncSqliteAcp(toolId, dbPath, { force: true });
    this.maybeHealAntigravity(true);
    this.maybeHealCodexProjects(true);
  }

  /**
   * Send some logs again from the start (the server's "resync_files": its copy has a line an older
   * collector cut, message_audit.py). How many were found here.
   */
  async resyncFiles(files: { tool: string; relative_path: string }[]): Promise<number> {
    // A command picked up while starting: the logs can't be found before the directories are known
    if (!this.targets.size) await Promise.race([this.started, sleep(60_000)]);
    const wanted = new Set(files.map((f) => `${f.tool}\u0000${f.relative_path}`));
    let found = 0;
    for (const [dir, toolId] of this.targets) {
      const filesToCheck =
        toolId === "codex"
          ? await walkWatchedFiles(dir, toolId, this.home, () => this.disposed)
          : await this.listLogs(dir, toolId);
      for (const file of filesToCheck) {
        const isPlainJsonl = isJsonl(file);
        if (!isPlainJsonl && !(toolId === "codex" && file.toLowerCase().endsWith(".jsonl.zst"))) continue;
        if (!wanted.has(`${toolId}\u0000${relativePathFor(file, toolId, this.config.extraWatchDirs)}`)) continue;
        if (isPlainJsonl) {
          this.state.offsets.set(file, 0);
          this.state.offsetsDirty = true;
        } else {
          this.state.mtimes.delete(file);
          this.state.mtimesDirty = true;
        }
        this.scannedStats.delete(file);
        this.uploadQueue.clearFileFailure(file);
        this.enqueue(file, toolId);
        found++;
      }
    }
    this.uploadQueue.recordResent(found);
    await this.state.saveOffsets(true);
    this.log(`Sending ${found} of ${files.length} logs again from the start, as the server asked`);
    return found;
  }

  /**
   * Check the offsets of these logs (default: all with one) against where the server's copy ends, and
   * go on from there where they differ.
   */
  async reconcile(files?: string[]): Promise<number> {
    return reconcileLogOffsets(this.syncCtx(), files);
  }

  stats(): CollectStats {
    return this.uploadQueue.stats(this.state.offsets.size);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.rescan) clearInterval(this.rescan);
    if (this.reconcileTimer) clearTimeout(this.reconcileTimer);
    if (this.reconcileInterval) clearInterval(this.reconcileInterval);
    for (const t of this.sqliteDebounce.values()) clearTimeout(t);
    this.sqliteDebounce.clear();
    this.scanQueue.length = 0;
    this.queuedScanDirs.clear();
    this.uploadQueue.dispose();
    for (const w of this.watchers) w.close();
    await this.state.saveOffsets(true);
    await this.nativeTitleSyncer.dispose();
  }

  /** Runs Antigravity title healing only when the summary DB signature changed (or forced). */
  maybeHealAntigravity(force = false): boolean {
    if (this.disposed) return false;
    const sig = antigravityDbSignature(this.home);
    if (!sig) return false;
    if (!force && sig === this.lastAntigravityHealSig) return false;
    this.lastAntigravityHealSig = sig;
    void healAllAntigravitySessions(this.home)
      .then((healed) => {
        if (healed > 0) this.lastAntigravityHealSig = antigravityDbSignature(this.home);
      })
      .catch(() => {
        this.lastAntigravityHealSig = "";
      });
    return true;
  }

  /** Binds ungrouped Codex threads (`project_id IS NULL`) to their matching project in `state_*.sqlite`. */
  maybeHealCodexProjects(force = false): boolean {
    if (this.disposed) return false;
    const stateDb = findLatestCodexSqlite(codexHomeDir(this.home), "state_");
    if (!stateDb) return false;
    const sig = sqliteFileSignature(stateDb);
    if (!sig) return false;
    if (!force && sig === this.lastCodexProjectHealSig) return false;
    this.lastCodexProjectHealSig = sig;
    try {
      const healed = healCodexThreadProjects(this.home);
      if (healed > 0) {
        this.lastCodexProjectHealSig = sqliteFileSignature(stateDb);
        this.log(`Bound ${healed} ungrouped Codex thread(s) to their matching projects`);
      }
    } catch {
      this.lastCodexProjectHealSig = "";
    }
    return true;
  }

  /** Reads changed sessions from a SQLite-backed store (OpenCode / Kiro / Alma / Codex fallback) and uploads normalized JSONL. */
  async syncSqliteAcp(toolId: SqliteSessionToolId, dbPath: string, opts?: { force?: boolean }): Promise<number> {
    return syncSqliteAcpStore(this.syncCtx(), toolId, dbPath, opts);
  }

  /** Diffs Codex / WorkBuddy / Antigravity native session titles against the persisted baseline and pushes changes. */
  async syncNativeTitles(opts?: { initialPush?: boolean }): Promise<number> {
    return this.nativeTitleSyncer.sync(opts);
  }

  get degradedWatchDirs(): readonly string[] {
    return [...this.degradedDirs];
  }

  /**
   * Sync one file now (also used by tests). `fromBacklog`: a scan or resync found it, so it stops
   * between slices once a file that just changed is waiting, and goes on before the rest of the backlog.
   */
  async syncFile(file: string, toolId: string, fromBacklog = false): Promise<boolean> {
    if (!existsSync(file)) {
      this.uploadQueue.forgetFile(file);
      this.scannedStats.delete(file);
      return false;
    }
    if (!isJsonl(file)) return syncWholeFilesBatch(this.syncCtx(), [[file, toolId]], fromBacklog);
    return syncJsonlFile(this.syncCtx(), file, toolId, relativePathFor(file, toolId, this.config.extraWatchDirs), fromBacklog);
  }

  private ensureSqliteAcpWatchers(): void {
    const found: [string | null, SqliteSessionToolId][] = [
      [findOpenCodeDb(this.home), "opencode"],
      [findKiroDb(this.home), "kiro"],
      [findAlmaDb(this.home), "alma"],
      [findLatestCodexSqlite(codexHomeDir(this.home), "thread_history_"), "codex"],
    ];
    for (const [dbPath, toolId] of found) {
      if (!dbPath || this.sqliteTargets.has(dbPath)) continue;
      this.sqliteTargets.set(dbPath, toolId);
      const dir = dirname(dbPath);
      const base = basename(dbPath);
      try {
        const w = this.watchImpl(dir, { persistent: false }, (_event, file) => {
          if (this.disposed || !file) return;
          const name = file.toString();
          // Not `-shm`: it holds no data, and our own read-only open touches it while the tool isn't running, so
          // every read would set off the next one
          if (name !== base && name !== `${base}-wal`) return;
          clearTimeout(this.sqliteDebounce.get(dbPath));
          const timer = setTimeout(() => {
            this.sqliteDebounce.delete(dbPath);
            this.sqliteDbSignatures.delete(dbPath);
            void this.syncSqliteAcp(toolId, dbPath, { force: true });
          }, DEBOUNCE_MS);
          timer.unref?.();
          this.sqliteDebounce.set(dbPath, timer);
        });
        w.on("error", (e) => {
          this.handleWatchError(dbPath, e, w);
          void this.syncSqliteAcp(toolId, dbPath, { force: true });
        });
        this.watchers.push(w);
        this.log(`Watching ${toolId} SQLite store: ${dbPath}`);
      } catch (e) {
        this.handleWatchError(dbPath, e);
      }
      void this.syncSqliteAcp(toolId, dbPath);
    }
  }

  private ensureNativeTitleWatchers(): void {
    this.nativeTitleSyncer.ensureWatchers(
      this.watchImpl,
      (dir, err, watcher) => this.handleWatchError(dir, err, watcher),
      (watcher) => this.watchers.push(watcher),
    );
  }

  private handleWatchError(dir: string, err: unknown, watcher?: FSWatcher): void {
    const limitCode = isWatchLimitError(err);
    if (limitCode) {
      this.degradedDirs.add(dir);
      if (!this.watchLimitWarned.has(limitCode)) {
        this.watchLimitWarned.add(limitCode);
        this.log(formatWatchLimitHint(dir, limitCode));
      } else {
        this.log(`Watch limit (${limitCode}) on ${dir}: degraded to periodic rescan`);
      }
      if (watcher) {
        try {
          watcher.close();
        } catch (closeErr) {
          logDaemonDiagIfUnexpected("watcher.closeFsWatcher", closeErr);
        }
      }
      return;
    }
    this.log(`Watch error on ${dir}: ${err instanceof Error ? err.message : String(err)}`);
  }

  private watchDir(dir: string, toolId: string): void {
    try {
      const w = this.watchImpl(dir, { recursive: true, persistent: false }, (_event, file) => {
        if (this.disposed || !file) return;
        const full = join(dir, file.toString());
        if (!isWatchedFile(full, toolId, this.home)) return;
        this.schedule(full, toolId);
      });
      w.on("error", (e) => {
        this.handleWatchError(dir, e, w);
        this.scheduleScan(dir, toolId);
      });
      this.watchers.push(w);
    } catch (e) {
      this.handleWatchError(dir, e);
    }
  }

  /** Queues a directory scan with bounded concurrency (max 2) and deduplicates already-queued/running dirs. */
  private scheduleScan(dir: string, toolId: string): void {
    if (this.disposed || this.queuedScanDirs.has(dir) || this.activeScanDirs.has(dir)) return;
    this.queuedScanDirs.add(dir);
    this.scanQueue.push([dir, toolId]);
    this.drainScanQueue();
  }

  private drainScanQueue(): void {
    const MAX_CONCURRENT_SCANS = 2;
    while (!this.disposed && this.activeScanDirs.size < MAX_CONCURRENT_SCANS && this.scanQueue.length > 0) {
      const [dir, toolId] = this.scanQueue.shift()!;
      this.queuedScanDirs.delete(dir);
      if (this.activeScanDirs.has(dir)) continue;
      this.activeScanDirs.add(dir);
      void this.scan(dir, toolId).finally(() => {
        this.activeScanDirs.delete(dir);
        this.drainScanQueue();
      });
    }
  }

  private async scan(dir: string, toolId: string): Promise<void> {
    try {
      const files = await walkWatchedFiles(dir, toolId, this.home, () => this.disposed);
      const seen = new Set<string>();
      for (const full of files) {
        if (this.disposed) return;
        let st: Awaited<ReturnType<typeof stat>>;
        try {
          st = await stat(full);
        } catch {
          continue;
        }
        seen.add(full);
        const prev = this.scannedStats.get(full);
        const unchanged = prev !== undefined && prev.mtimeMs === st.mtimeMs && prev.size === st.size;
        if (unchanged && !this.uploadQueue.hasFailure(full)) {
          if (isJsonl(full) && this.state.offsets.get(full) === st.size) continue;
          if (!isJsonl(full) && this.state.mtimes.get(full) === st.mtimeMs) continue;
        }
        // Skip unchanged already-synced files on first scan after restart too
        if (!this.uploadQueue.hasFailure(full)) {
          if (isJsonl(full) && this.state.offsets.get(full) === st.size) {
            this.scannedStats.set(full, { mtimeMs: st.mtimeMs, size: st.size });
            continue;
          }
          if (!isJsonl(full) && this.state.mtimes.get(full) === st.mtimeMs) {
            this.scannedStats.set(full, { mtimeMs: st.mtimeMs, size: st.size });
            continue;
          }
        }
        this.scannedStats.set(full, { mtimeMs: st.mtimeMs, size: st.size });
        this.enqueue(full, toolId);
      }
      if (!this.disposed) {
        const prevSet = this.scannedByDir.get(dir);
        if (prevSet) {
          for (const oldFile of prevSet) {
            if (!seen.has(oldFile)) {
              this.scannedStats.delete(oldFile);
              this.uploadQueue.forgetFile(oldFile);
            }
          }
        }
        this.scannedByDir.set(dir, seen);
      }
    } catch (e) {
      this.log(`Scan note on ${dir}: ${e instanceof Error ? e.message : e}`);
    }
  }

  /** The session logs under a tool's directory. */
  private async listLogs(dir: string, toolId: string): Promise<string[]> {
    try {
      const files = await walkWatchedFiles(dir, toolId, this.home, () => this.disposed);
      return files.filter((f) => isJsonl(f));
    } catch {
      return [];
    }
  }

  /** The tool whose watched directory a file is in. */
  private toolOf(file: string): string | undefined {
    let best: [string, string] | undefined;
    for (const [dir, toolId] of this.targets) {
      if ((file.startsWith(`${dir}/`) || file.startsWith(`${dir}\\`)) && (!best || dir.length > best[0].length)) best = [dir, toolId];
    }
    return best?.[1];
  }
}
