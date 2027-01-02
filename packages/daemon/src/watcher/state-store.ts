import { readdirSync, statSync } from "node:fs";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { findAlmaDb } from "../alma-sync.js";
import { homeDir } from "../config.js";
import { logDaemonDiagIfUnexpected } from "../diag-log.js";
import { OFFSETS_SAVE_DEBOUNCE_MS } from "./constants.js";

/**
 * Write a file whole or not at all: to a temporary file renamed over it. A crash while writing in place
 * left offsets.json cut short, and every log went up again from the start. Windows may refuse the
 * rename while something (an antivirus scan) has the file open: then it's written in place.
 */
export async function writeWhole(path: string, data: string): Promise<void> {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, data);
  try {
    await rename(tmp, path);
  } catch {
    await writeFile(path, data);
  }
}

/** Lightweight `(mtimeMs, size)` signature of Antigravity summary DBs so idle rescans skip healing. */
export function antigravityDbSignature(home = homeDir()): string {
  const candidates = [
    join(home, ".gemini", "antigravity", "conversation_summaries.db"),
    join(home, ".gemini", "antigravity", "conversation_summaries.db-wal"),
    join(home, ".gemini", "antigravity-cli", "conversation_summaries.db"),
    join(home, ".gemini", "antigravity-cli", "conversation_summaries.db-wal"),
  ];
  const parts: string[] = [];
  for (const p of candidates) {
    try {
      const st = statSync(p);
      parts.push(`${p}:${st.mtimeMs}:${st.size}`);
    } catch (err) {
      logDaemonDiagIfUnexpected("watcher.antigravityDbSig.stat", err, { path: p });
    }
  }
  return parts.join("|");
}

/** Lightweight `(mtimeMs, size)` signature of a SQLite database and its `-wal` journal. */
export function sqliteFileSignature(dbPath: string): string {
  const parts: string[] = [];
  for (const p of [dbPath, `${dbPath}-wal`]) {
    try {
      const st = statSync(p);
      parts.push(`${p}:${st.mtimeMs}:${st.size}`);
    } catch (err) {
      logDaemonDiagIfUnexpected("watcher.sqliteSig.stat", err, { path: p });
    }
  }
  return parts.join("|");
}

/** Lightweight mtime/size fingerprint of native title stores (including Codex `state_*.sqlite` and `-wal`). */
export function nativeTitleStoreSignature(home = homeDir()): string {
  const candidates = [
    join(home, ".codex", "session_index.jsonl"),
    join(home, ".workbuddy", "workbuddy.db"),
    join(home, ".workbuddy", "workbuddy.db-wal"),
    join(home, ".gemini", "antigravity", "conversation_summaries.db"),
    join(home, ".gemini", "antigravity", "conversation_summaries.db-wal"),
    join(home, ".gemini", "antigravity-cli", "conversation_summaries.db"),
    join(home, ".gemini", "antigravity-cli", "conversation_summaries.db-wal"),
  ];
  const almaDb = findAlmaDb(home);
  if (almaDb) candidates.push(almaDb, `${almaDb}-wal`);
  const codexRoot = join(home, ".codex");
  try {
    const stateFiles = readdirSync(codexRoot)
      .filter((f) => /^state_\d+\.sqlite(?:-wal)?$/.test(f))
      .sort();
    for (const f of stateFiles) {
      candidates.push(join(codexRoot, f));
    }
  } catch (err) {
    logDaemonDiagIfUnexpected("watcher.nativeTitleSig.codexReaddir", err, { codexRoot });
  }
  const parts: string[] = [];
  for (const p of candidates) {
    try {
      const st = statSync(p);
      parts.push(`${p}:${st.mtimeMs}:${st.size}`);
    } catch (err) {
      logDaemonDiagIfUnexpected("watcher.nativeTitleSig.stat", err, { path: p });
    }
  }
  return parts.join("|");
}

class TrackedMap<K, V> extends Map<K, V> {
  constructor(private readonly onMutate: () => void) {
    super();
  }

  override set(key: K, value: V): this {
    if (!this.has(key) || this.get(key) !== value) this.onMutate();
    return super.set(key, value);
  }

  override delete(key: K): boolean {
    const removed = super.delete(key);
    if (removed) this.onMutate();
    return removed;
  }

  override clear(): void {
    if (this.size > 0) this.onMutate();
    super.clear();
  }
}

const PATH_CHECK_CONCURRENCY = 32;

async function checkPathsExist(
  paths: readonly string[],
  known: Map<string, boolean>,
  concurrency = PATH_CHECK_CONCURRENCY,
): Promise<void> {
  const pending: string[] = [];
  for (const p of paths) {
    if (!known.has(p)) {
      known.set(p, false);
      pending.push(p);
    }
  }
  if (pending.length === 0) return;
  let cursor = 0;
  const workers = Math.min(concurrency, pending.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      for (;;) {
        const idx = cursor++;
        if (idx >= pending.length) return;
        const p = pending[idx]!;
        try {
          await access(p);
          known.set(p, true);
        } catch {
          known.set(p, false);
        }
      }
    }),
  );
}

/**
 * Persists incremental byte offsets (`offsets.json`), whole-file modification times (`synced-mtimes.json`),
 * and SQLite ACP sync stamps (`sqlite-synced.json`) with debounced, serialized atomic writes.
 */
export class WatcherStateStore {
  readonly offsets: Map<string, number>;
  readonly mtimes = new Map<string, number>();
  readonly sqliteSynced = new Map<string, string>();
  offsetsDirty = false;
  mtimesDirty = false;
  sqliteSyncedDirty = false;
  private sqliteSyncedLoaded = false;
  private saveOffsetsTimer: NodeJS.Timeout | undefined;
  private flushing: Promise<void> = Promise.resolve();
  private readonly offsetsPath: string;
  private readonly mtimesPath: string;
  private readonly sqliteSyncedPath: string;

  constructor(home: string) {
    this.offsets = new TrackedMap<string, number>(() => {
      this.offsetsDirty = true;
    });
    this.offsetsPath = join(home, ".memento", "offsets.json");
    this.mtimesPath = join(home, ".memento", "synced-mtimes.json");
    this.sqliteSyncedPath = join(home, ".memento", "sqlite-synced.json");
  }

  /** Whether there were offsets to load (none: a first run, or the file was lost). */
  async loadOffsets(): Promise<boolean> {
    let loaded = false;
    const existsCache = new Map<string, boolean>();
    // The file itself, else what a write that never got renamed in left (written whole, see flushOffsets)
    for (const path of [this.offsetsPath, `${this.offsetsPath}.tmp`]) {
      try {
        const map = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
        const entries: [string, number][] = [];
        for (const [k, v] of Object.entries(map)) {
          if (typeof v === "number") entries.push([k, Math.trunc(v)]);
        }
        await checkPathsExist(
          entries.map(([k]) => k),
          existsCache,
        );
        this.offsets.clear();
        let pruned = 0;
        for (const [k, v] of entries) {
          if (!existsCache.get(k)) {
            pruned++;
            continue;
          }
          this.offsets.set(k, v);
        }
        this.offsetsDirty = pruned > 0;
        loaded = true;
        break;
      } catch (err) {
        logDaemonDiagIfUnexpected("watcher.loadOffsets", err);
      }
    }
    try {
      const map = JSON.parse(await readFile(this.mtimesPath, "utf8")) as Record<string, unknown>;
      const entries: [string, number][] = [];
      for (const [k, v] of Object.entries(map)) {
        if (typeof v === "number") entries.push([k, v]);
      }
      await checkPathsExist(
        entries.map(([k]) => k),
        existsCache,
      );
      this.mtimes.clear();
      // A file since deleted is dropped (with the next save)
      for (const [k, v] of entries) {
        if (existsCache.get(k)) this.mtimes.set(k, v);
      }
    } catch (err) {
      logDaemonDiagIfUnexpected("watcher.loadMtimes", err);
    }
    await this.loadSqliteSynced();
    return loaded;
  }

  async loadSqliteSynced(): Promise<void> {
    if (this.sqliteSyncedLoaded) return;
    this.sqliteSyncedLoaded = true;
    for (const path of [this.sqliteSyncedPath, `${this.sqliteSyncedPath}.tmp`]) {
      try {
        const raw = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
        this.sqliteSynced.clear();
        for (const [k, v] of Object.entries(raw)) {
          if (typeof v === "string") this.sqliteSynced.set(k, v);
        }
        return;
      } catch (err) {
        logDaemonDiagIfUnexpected("watcher.loadSqliteSynced", err);
      }
    }
  }

  resetForResync(): void {
    this.offsets.clear();
    this.mtimes.clear();
    this.sqliteSynced.clear();
    this.sqliteSyncedLoaded = true;
    this.sqliteSyncedDirty = true;
    this.mtimesDirty = true;
    this.offsetsDirty = true;
  }

  async saveOffsets(immediate = false): Promise<void> {
    if (immediate) {
      if (this.saveOffsetsTimer) {
        clearTimeout(this.saveOffsetsTimer);
        this.saveOffsetsTimer = undefined;
      }
      await this.flushOffsets();
      return;
    }
    if (!this.saveOffsetsTimer) {
      this.saveOffsetsTimer = setTimeout(() => {
        this.saveOffsetsTimer = undefined;
        void this.flushOffsets();
      }, OFFSETS_SAVE_DEBOUNCE_MS);
      this.saveOffsetsTimer.unref?.();
    }
  }

  /**
   * One write at a time: a save on the timer and an immediate one together wrote the same .tmp file,
   * and a shorter write over the start of a longer one left it no longer JSON.
   */
  flushOffsets(): Promise<void> {
    const run = this.flushing.then(() => this.writeOffsets());
    this.flushing = run;
    return run;
  }

  private async writeOffsets(): Promise<void> {
    if (!this.offsetsDirty && !this.mtimesDirty && !this.sqliteSyncedDirty) return;
    const writeOff = this.offsetsDirty;
    const writeMt = this.mtimesDirty;
    const writeSq = this.sqliteSyncedDirty;
    try {
      await mkdir(dirname(this.offsetsPath), { recursive: true });
      if (writeOff) {
        this.offsetsDirty = false;
        await writeWhole(this.offsetsPath, JSON.stringify(Object.fromEntries(this.offsets)));
      }
      if (writeMt) {
        this.mtimesDirty = false;
        await writeWhole(this.mtimesPath, JSON.stringify(Object.fromEntries(this.mtimes)));
      }
      if (writeSq) {
        this.sqliteSyncedDirty = false;
        await writeWhole(this.sqliteSyncedPath, JSON.stringify(Object.fromEntries(this.sqliteSynced)));
      }
    } catch {
      if (writeOff) this.offsetsDirty = true;
      if (writeMt) this.mtimesDirty = true; // try again on the next slice
      if (writeSq) this.sqliteSyncedDirty = true;
    }
  }
}
