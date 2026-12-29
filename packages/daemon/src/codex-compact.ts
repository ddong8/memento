import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

import { homeDir } from "./config.js";
import { logDaemonDiagIfUnexpected } from "./diag-log.js";
import { killProcessTree } from "./process-tree.js";

/**
 * Native idle compaction for OpenAI Codex threads via `codex app-server` `thread/compact/start`.
 *
 * When a large Codex conversation (>= 200k context tokens) sits idle for ~54 minutes, compacting it
 * while its prompt cache is still warm summarizes the thread cleanly before cache expiry. If another
 * client (CLI, IDE extension, or a new Memento turn) continues the thread before the timer fires, the
 * rollout file mtime or `state_*.sqlite` thread timestamp changes and compaction is skipped.
 */

export const CODEX_IDLE_COMPACT_AFTER_MS = 54 * 60_000;
export const CODEX_IDLE_COMPACT_MIN_TOKENS = 200_000;
const DEFAULT_COMPACT_TIMEOUT_MS = 120_000;

const SAFE_CODEX_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_CODEX_MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;
const WINDOWS_BATCH_META_RE = /["&|<>^%!]/;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Validates a Codex session/thread ID before passing it as a CLI argument. */
export function isSafeCodexSessionId(id: string): boolean {
  return typeof id === "string" && SAFE_CODEX_SESSION_ID_RE.test(id);
}

/** Validates a Codex model identifier before passing it as a `--model` CLI argument. */
export function isSafeCodexModelName(model: string): boolean {
  return typeof model === "string" && SAFE_CODEX_MODEL_NAME_RE.test(model);
}

/** Validates an executable or runner path before spawning (blocks control chars and Windows batch metacharacters on .cmd/.bat). */
export function isSafeCodexExecutablePath(exe: string): boolean {
  if (typeof exe !== "string" || !exe.trim() || hasControlChars(exe)) return false;
  if (/\.(?:cmd|bat)$/i.test(exe) && WINDOWS_BATCH_META_RE.test(exe)) return false;
  return true;
}

/** Evaluates environment overrides for Codex idle compaction. */
export function codexIdleCompactPolicy(env: NodeJS.ProcessEnv): { on: boolean; minTokens: number } {
  const disabled =
    /^(1|true)$/i.test(String(env.DISABLE_COMPACT ?? "")) ||
    /^(1|true)$/i.test(String(env.MEMENTO_DISABLE_CODEX_IDLE_COMPACT ?? ""));
  const min = Number(env.MEMENTO_CODEX_IDLE_COMPACT_MIN_TOKENS);
  return {
    on: !disabled,
    minTokens: Number.isFinite(min) && min > 0 ? min : CODEX_IDLE_COMPACT_MIN_TOKENS,
  };
}

export interface CodexIdleCompactJob {
  sessionId: string;
  cwd: string;
  codexBin: string;
  runnerPath: string;
  model?: string;
  env: NodeJS.ProcessEnv;
  contextTokens: number;
}

export interface CodexIdleCompactorOptions {
  afterMs?: number;
  compactTimeoutMs?: number;
  home?: string;
  findActivityMs?: (sessionId: string) => Promise<number | undefined>;
}

interface BuiltinSqliteRo {
  prepare: (sql: string) => {
    all: (...args: unknown[]) => Record<string, unknown>[];
    get: (...args: unknown[]) => Record<string, unknown> | undefined;
  };
  exec: (sql: string) => void;
  close: () => void;
}

function openSqliteReadOnly(dbPath: string): BuiltinSqliteRo | null {
  if (!existsSync(dbPath)) return null;
  const emit = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const text = typeof warning === "string" ? warning : warning?.message;
    if (/\bSQLite\b/.test(text ?? "")) return;
    (emit as (...args: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    const sqlite = (
      process as unknown as {
        getBuiltinModule?: (id: string) => {
          DatabaseSync?: new (path: string, opts?: { readOnly?: boolean }) => BuiltinSqliteRo;
        };
      }
    ).getBuiltinModule?.("node:sqlite");
    if (!sqlite?.DatabaseSync) return null;
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 1000");
    } catch (err) {
      logDaemonDiagIfUnexpected("codex-compact.sqlite.busyTimeout", err, { dbPath });
    }
    return db;
  } catch {
    return null;
  } finally {
    process.emitWarning = emit;
  }
}

function isCodexRolloutFile(fileName: string, sessionId: string): boolean {
  return (
    fileName === `${sessionId}.jsonl` ||
    fileName.endsWith(`-${sessionId}.jsonl`) ||
    fileName === `${sessionId}.jsonl.zst` ||
    fileName.endsWith(`-${sessionId}.jsonl.zst`)
  );
}

async function scanRolloutLatestMtime(dir: string, sessionId: string, depth: number, best: number | undefined): Promise<number | undefined> {
  if (depth > 4) return best;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      best = await scanRolloutLatestMtime(full, sessionId, depth + 1, best);
    } else if (e.isFile() && isCodexRolloutFile(e.name, sessionId)) {
      const st = await stat(full).catch(() => null);
      if (st?.isFile() && (best === undefined || st.mtimeMs > best)) {
        best = st.mtimeMs;
      }
    }
  }
  return best;
}

function parseTimestampMs(raw: unknown, assumeSecondsIfSmall: boolean): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    if (assumeSecondsIfSmall && raw < 1e12) return Math.round(raw * 1000);
    return Math.round(raw);
  }
  if (typeof raw === "string" && raw.trim()) {
    const numeric = Number(raw);
    if (Number.isFinite(numeric) && numeric > 0) {
      return assumeSecondsIfSmall && numeric < 1e12 ? Math.round(numeric * 1000) : Math.round(numeric);
    }
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function readStateDbActivityMs(sessionId: string, home: string): number | undefined {
  const codexRoot = join(home, ".codex");
  if (!existsSync(codexRoot)) return undefined;
  let best: number | undefined;
  try {
    const dbFiles = readdirSync(codexRoot)
      .filter((f) => /^state_\d+\.sqlite$/.test(f))
      .sort();
    for (const name of dbFiles) {
      const db = openSqliteReadOnly(join(codexRoot, name));
      if (!db) continue;
      try {
        const hasThreads = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='threads'").get();
        if (!hasThreads) continue;
        const cols = new Set(db.prepare("PRAGMA table_info(threads)").all().map((c) => String(c.name ?? "")));
        const hasUpdatedAtMs = cols.has("updated_at_ms");
        const hasUpdatedAt = cols.has("updated_at");
        if (!hasUpdatedAtMs && !hasUpdatedAt) continue;
        const selectCols = [hasUpdatedAtMs ? "updated_at_ms" : null, hasUpdatedAt ? "updated_at" : null].filter(Boolean).join(", ");
        const row = db.prepare(`SELECT ${selectCols} FROM threads WHERE id = ? LIMIT 1`).get(sessionId);
        if (!row) continue;
        const msFromCol = hasUpdatedAtMs ? parseTimestampMs(row.updated_at_ms, false) : undefined;
        const msFromSec = hasUpdatedAt ? parseTimestampMs(row.updated_at, true) : undefined;
        const ts = msFromCol ?? msFromSec;
        if (ts !== undefined && (best === undefined || ts > best)) best = ts;
      } catch (err) {
        logDaemonDiagIfUnexpected("codex-compact.stateDbQuery", err, { sessionId });
      } finally {
        db.close();
      }
    }
  } catch (err) {
    logDaemonDiagIfUnexpected("codex-compact.stateDbScan", err, { sessionId });
  }
  return best;
}

/**
 * Finds the latest recorded activity timestamp (epoch ms) for a Codex thread across
 * `~/.codex/sessions` (and `archived_sessions`) rollout `.jsonl`/`.jsonl.zst` files and
 * `~/.codex/state_*.sqlite` (`threads.updated_at_ms` / `updated_at`).
 */
export async function findSessionActivityMs(sessionId: string, home = homeDir()): Promise<number | undefined> {
  if (!isSafeCodexSessionId(sessionId)) return undefined;
  let best = await scanRolloutLatestMtime(join(home, ".codex", "sessions"), sessionId, 0, undefined);
  best = await scanRolloutLatestMtime(join(home, ".codex", "archived_sessions"), sessionId, 0, best);
  const dbMs = readStateDbActivityMs(sessionId, home);
  if (dbMs !== undefined && (best === undefined || dbMs > best)) best = dbMs;
  return best;
}

/**
 * Schedules native `thread/compact/start` compaction for idle high-context Codex sessions.
 * One timer per session; cancelled when a new run starts, and skipped if the session's
 * activity timestamp changed meanwhile (e.g., another client continued the thread).
 */
export class CodexIdleCompactor {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly compacting = new Map<string, ChildProcess>();
  private readonly generations = new Map<string, number>();

  constructor(
    private readonly log: (msg: string) => void,
    private readonly opts: CodexIdleCompactorOptions = {},
  ) {}

  private bumpGeneration(sessionId: string): number {
    const next = (this.generations.get(sessionId) ?? 0) + 1;
    this.generations.set(sessionId, next);
    return next;
  }

  private lookupActivityMs(sessionId: string): Promise<number | undefined> {
    if (this.opts.findActivityMs) return this.opts.findActivityMs(sessionId);
    return findSessionActivityMs(sessionId, this.opts.home);
  }

  /** Schedules idle compaction after a Codex turn completes. */
  async schedule(job: CodexIdleCompactJob): Promise<void> {
    if (!isSafeCodexSessionId(job.sessionId)) {
      this.log("Codex idle compaction skipped: invalid sessionId");
      return;
    }
    this.cancel(job.sessionId);
    const gen = this.bumpGeneration(job.sessionId);
    if (job.model !== undefined && job.model !== "" && !isSafeCodexModelName(job.model)) {
      this.log(`Codex idle compaction of ${job.sessionId} skipped: invalid model`);
      return;
    }
    if (!isSafeCodexExecutablePath(job.codexBin) || !isSafeCodexExecutablePath(job.runnerPath)) {
      this.log(`Codex idle compaction of ${job.sessionId} skipped: invalid executable or runner path`);
      return;
    }
    const policy = codexIdleCompactPolicy(job.env);
    if (!policy.on || job.contextTokens < policy.minTokens) return;

    const activityMs = await this.lookupActivityMs(job.sessionId);
    if (activityMs === undefined) return;
    if (this.generations.get(job.sessionId) !== gen) return;

    const t = setTimeout(() => {
      this.timers.delete(job.sessionId);
      void this.fire(job, activityMs, gen);
    }, this.opts.afterMs ?? CODEX_IDLE_COMPACT_AFTER_MS);
    t.unref?.();
    this.timers.set(job.sessionId, t);
  }

  /** Cancels any pending timer and kills an in-flight compaction process tree for `sessionId`. */
  cancel(sessionId: string): void {
    this.bumpGeneration(sessionId);
    const t = this.timers.get(sessionId);
    if (t) clearTimeout(t);
    this.timers.delete(sessionId);
    const proc = this.compacting.get(sessionId);
    if (proc) {
      this.compacting.delete(sessionId);
      void killProcessTree(proc);
      this.log(`Codex idle compaction of ${sessionId} stopped: a run of it started`);
    }
  }

  dispose(): void {
    const ids = new Set<string>([
      ...this.timers.keys(),
      ...this.compacting.keys(),
      ...this.generations.keys(),
    ]);
    for (const id of ids) this.cancel(id);
    this.generations.clear();
  }

  private async fire(job: CodexIdleCompactJob, activityMs: number, expectedGen?: number): Promise<void> {
    if (!isSafeCodexSessionId(job.sessionId)) {
      this.log("Codex idle compaction skipped: invalid sessionId");
      return;
    }
    const safeSessionId = job.sessionId;
    let safeModel: string | undefined;
    if (job.model !== undefined && job.model !== "") {
      if (!isSafeCodexModelName(job.model)) {
        this.log(`Codex idle compaction of ${safeSessionId} skipped: invalid model`);
        return;
      }
      safeModel = job.model;
    }
    if (!isSafeCodexExecutablePath(job.codexBin) || !isSafeCodexExecutablePath(job.runnerPath)) {
      this.log(`Codex idle compaction of ${safeSessionId} skipped: invalid executable or runner path`);
      return;
    }
    if (!job.cwd || hasControlChars(job.cwd) || !existsSync(job.cwd)) return;

    const nowActivityMs = await this.lookupActivityMs(safeSessionId);
    if (expectedGen !== undefined && this.generations.get(safeSessionId) !== expectedGen) return;
    if (nowActivityMs === undefined || nowActivityMs !== activityMs) return;

    const args = [
      job.runnerPath,
      "--codex",
      job.codexBin,
      "-C",
      job.cwd,
      "--resume",
      safeSessionId,
      ...(safeModel ? ["--model", safeModel] : []),
      "--compact-only",
    ];
    const proc = spawn(process.execPath, args, {
      cwd: job.cwd,
      env: { ...job.env, ELECTRON_RUN_AS_NODE: "1" },
      detached: process.platform !== "win32",
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.compacting.set(safeSessionId, proc);

    let spawnError: Error | undefined;
    let tail = "";
    let stderrTail = "";
    let compacted = false;
    let preTokens: number | undefined;

    proc.stdout?.on("data", (b: Buffer) => {
      tail += b.toString("utf8");
      const lines = tail.split("\n");
      tail = lines.pop() ?? "";
      for (const line of lines) {
        try {
          const d = JSON.parse(line) as Record<string, unknown>;
          if (d.type === "compact.completed") {
            compacted = true;
            const pre = Number(d.pre_tokens);
            if (Number.isFinite(pre) && pre > 0) preTokens = pre;
          } else if (d.type === "memento_event" && d.event && typeof d.event === "object") {
            const ev = d.event as Record<string, unknown>;
            if (ev.kind === "compact") {
              const pre = Number(ev.pre_tokens);
              if (Number.isFinite(pre) && pre > 0) preTokens = pre;
            }
          }
        } catch (err) {
          logDaemonDiagIfUnexpected("codex-compact.parseLine", err, undefined, { ignoreSyntaxError: true });
        }
      }
    });
    proc.stderr?.on("data", (b: Buffer) => {
      if (stderrTail.length < 1024) {
        stderrTail += b.toString("utf8").slice(0, 1024 - stderrTail.length);
      }
    });

    const timeoutMs = this.opts.compactTimeoutMs ?? DEFAULT_COMPACT_TIMEOUT_MS;
    let timedOut = false;
    const killer = setTimeout(() => {
      timedOut = true;
      void killProcessTree(proc);
    }, timeoutMs);
    killer.unref?.();

    const exitCode = await new Promise<number | null>((resolve) => {
      let settled = false;
      const done = (code: number | null) => {
        if (settled) return;
        settled = true;
        resolve(code);
      };
      proc.once("error", (err) => {
        spawnError = err;
        done(null);
      });
      proc.once("close", (code) => done(code));
    });
    clearTimeout(killer);

    if (this.compacting.get(safeSessionId) !== proc) return; // cancelled by cancel()
    this.compacting.delete(safeSessionId);

    if (spawnError) {
      this.log(`Codex idle compaction of ${safeSessionId} failed to start: ${spawnError.message}`);
      return;
    }
    if (timedOut) {
      this.log(`Codex idle compaction of ${safeSessionId} timed out after ${Math.round(timeoutMs / 1000)}s`);
      return;
    }
    if (exitCode === 0 && compacted) {
      this.log(
        preTokens
          ? `Codex idle compaction of ${safeSessionId}: compacted ${preTokens} tokens before cache expiry`
          : `Codex idle compaction of ${safeSessionId}: completed`,
      );
    } else {
      const detail = stderrTail.trim().slice(0, 200);
      this.log(
        `Codex idle compaction of ${safeSessionId} did not compact (exit=${exitCode ?? "null"}${detail ? `, ${detail}` : ""})`,
      );
    }
  }
}
