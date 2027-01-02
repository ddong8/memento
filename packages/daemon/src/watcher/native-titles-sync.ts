import { existsSync, type FSWatcher, type watch } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { findAlmaDb } from "../alma-sync.js";
import { logDaemonDiagIfUnexpected } from "../diag-log.js";
import type { IngestClient } from "../ingest.js";
import { readAllNativeTitles } from "../native-titles.js";
import { DEBOUNCE_MS } from "./constants.js";
import { nativeTitleStoreSignature, writeWhole } from "./state-store.js";

/**
 * Watches native metadata stores (Codex, WorkBuddy, Antigravity, Alma) so out-of-band Desktop renames
 * sync to Memento in real time without redundant SQLite scans during idle rescans.
 */
export class NativeTitleSyncer {
  private readonly dirs = new Set<string>();
  private readonly titles = new Map<string, string>();
  private initialized = false;
  private timer: NodeJS.Timeout | undefined;
  private lastSig = "";
  private inFlight: Promise<number> | null = null;
  private pendingResync = false;
  private flushing: Promise<void> = Promise.resolve();
  private readonly titlesPath: string;

  constructor(
    private readonly home: string,
    private readonly ingest: IngestClient,
    private readonly isDisposed: () => boolean,
  ) {
    this.titlesPath = join(home, ".memento", "native-titles.json");
  }

  scheduleSync(): void {
    if (this.isDisposed()) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.sync().catch(() => {});
    }, DEBOUNCE_MS);
    this.timer.unref?.();
  }

  ensureWatchers(
    watchImpl: typeof watch,
    onWatchError: (dir: string, err: unknown, watcher?: FSWatcher) => void,
    onAddWatcher: (watcher: FSWatcher) => void,
  ): void {
    const specs: Array<{ dir: string; match: (name: string) => boolean }> = [
      {
        dir: join(this.home, ".codex"),
        match: (n) => n === "session_index.jsonl" || /^state_\d+\.sqlite(?:-wal|-shm)?$/.test(n),
      },
      {
        dir: join(this.home, ".workbuddy"),
        match: (n) => /^workbuddy\.db(?:-wal|-shm)?$/.test(n),
      },
      {
        dir: join(this.home, ".gemini", "antigravity"),
        match: (n) => /^conversation_summaries\.db(?:-wal|-shm)?$/.test(n),
      },
      {
        dir: join(this.home, ".gemini", "antigravity-cli"),
        match: (n) => /^conversation_summaries\.db(?:-wal|-shm)?$/.test(n),
      },
    ];
    const almaDb = findAlmaDb(this.home);
    if (almaDb) specs.push({ dir: dirname(almaDb), match: (n) => /^chat_threads\.db(?:-wal)?$/.test(n) });
    for (const spec of specs) {
      if (this.dirs.has(spec.dir) || !existsSync(spec.dir)) continue;
      this.dirs.add(spec.dir);
      try {
        const w = watchImpl(spec.dir, { persistent: false }, (_event, file) => {
          if (this.isDisposed() || !file) return;
          if (!spec.match(file.toString())) return;
          this.scheduleSync();
        });
        w.on("error", (e) => {
          onWatchError(spec.dir, e, w);
          this.scheduleSync();
        });
        onAddWatcher(w);
      } catch (e) {
        onWatchError(spec.dir, e);
      }
    }
  }

  syncIfChanged(): void {
    const sig = nativeTitleStoreSignature(this.home);
    if (!this.initialized || sig !== this.lastSig) {
      void this.sync().catch(() => {});
    }
  }

  /** Diffs Codex / WorkBuddy / Antigravity / Alma native session titles against the persisted baseline and pushes changes. */
  async sync(opts?: { initialPush?: boolean }): Promise<number> {
    if (this.isDisposed()) return 0;
    if (this.inFlight) {
      this.pendingResync = true;
      return this.inFlight;
    }
    const run = this.runSync(opts).finally(() => {
      if (this.inFlight === run) this.inFlight = null;
      if (this.pendingResync && !this.isDisposed()) {
        this.pendingResync = false;
        this.scheduleSync();
      }
    });
    this.inFlight = run;
    return run;
  }

  private async runSync(opts?: { initialPush?: boolean }): Promise<number> {
    if (this.isDisposed()) return 0;
    const sig = nativeTitleStoreSignature(this.home);
    const all = readAllNativeTitles(this.home, { force: true });
    if (!this.initialized) {
      this.initialized = true;
      let loaded = false;
      try {
        const raw = JSON.parse(await readFile(this.titlesPath, "utf8")) as Record<string, unknown>;
        for (const [k, v] of Object.entries(raw)) {
          if (typeof v === "string") this.titles.set(k, v);
        }
        loaded = true;
      } catch (err) {
        logDaemonDiagIfUnexpected("watcher.loadNativeTitles", err, { path: this.titlesPath });
      }
      if (!loaded && !opts?.initialPush) {
        for (const item of all) {
          this.titles.set(`${item.tool}:${item.session_id}`, item.title);
        }
        await this.persist();
        this.lastSig = sig;
        return 0;
      }
    }

    const changed: typeof all = [];
    for (const item of all) {
      const key = `${item.tool}:${item.session_id}`;
      if (this.titles.get(key) !== item.title) {
        changed.push(item);
      }
    }
    if (!changed.length) {
      this.lastSig = sig;
      return 0;
    }

    const ok = await this.ingest.syncSessionTitles(changed);
    if (!ok) return 0;
    for (const item of changed) {
      this.titles.set(`${item.tool}:${item.session_id}`, item.title);
    }
    await this.persist();
    this.lastSig = sig;
    return changed.length;
  }

  private persist(): Promise<void> {
    const run = this.flushing.then(async () => {
      try {
        await mkdir(dirname(this.titlesPath), { recursive: true });
        await writeWhole(this.titlesPath, JSON.stringify(Object.fromEntries(this.titles)));
      } catch (err) {
        logDaemonDiagIfUnexpected("watcher.saveNativeTitles", err, { path: this.titlesPath });
      }
    });
    this.flushing = run;
    return run;
  }

  async dispose(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    await this.flushing.catch(() => {});
  }
}
