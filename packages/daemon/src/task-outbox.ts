import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join, resolve, sep } from "node:path";

import { homeDir } from "./config.js";
import { logDaemonDiagIfUnexpected } from "./diag-log.js";

/** Maximum lifetime for unacknowledged persisted task_finished payloads (7 days). */
export const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
/** Maximum number of unacknowledged task_finished entries retained per device. */
export const MAX_ENTRIES = 50;
/** Maximum combined on-disk footprint for persisted task_finished files per device (32 MiB). */
export const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
/** Cap reconnect re-send cycles for legacy servers that never send task_finished_ack. */
export const MAX_RESEND_ATTEMPTS = 10;

const STALE_TMP_AGE_MS = 60 * 60 * 1000;
const MAX_SEGMENT_LEN = 128;

export interface TaskOutboxEntry {
  taskId: string;
  serverOrigin?: string;
  createdAt: number;
  updatedAt: number;
  attempts: number;
  lastSentAt?: number;
  payload: Record<string, unknown>;
}

interface DiskOutboxRecord {
  version: 1;
  taskId: string;
  serverOrigin?: string;
  createdAt: number;
  updatedAt: number;
  attempts: number;
  lastSentAt?: number;
  payload: Record<string, unknown>;
}

export interface TaskResultOutboxOptions {
  deviceId: string;
  /** Canonical server origin (e.g. from `serverOrigin(serverUrl)`) so results never leak across servers. */
  serverOrigin?: string;
  /** Custom root directory; files are stored under `join(outboxDir, safeDeviceId)`. */
  outboxDir?: string;
  /** Disable disk I/O (used when running legacy tests against an unisolated real user home). */
  disabled?: boolean;
  maxAgeMs?: number;
  maxEntries?: number;
  maxTotalBytes?: number;
  maxResendAttempts?: number;
  log?: (message: string) => void;
}

/** Ephemeral RPC tasks (such as git review calls) must never be persisted to disk. */
export function isEphemeralTaskId(taskId: string): boolean {
  return taskId.startsWith("gitrpc-");
}

/**
 * Sanitizes a deviceId or taskId for safe single-segment filesystem use.
 * Replaces characters outside `[a-zA-Z0-9._-]`, prevents `.` / `..` / dotfile path traversal,
 * and appends a short deterministic hash whenever characters were rewritten or truncated.
 */
export function sanitizeOutboxSegment(raw: string, fallback = "unknown"): string {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return fallback;
  let safe = trimmed.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/\.{2,}/g, "_").replace(/^\.+/, "_");
  if (!safe || safe === "." || safe === "..") safe = fallback;
  if (safe === trimmed && safe.length <= MAX_SEGMENT_LEN) {
    return safe;
  }
  const suffix = createHash("sha256").update(trimmed).digest("hex").slice(0, 8);
  const maxPrefix = Math.max(1, MAX_SEGMENT_LEN - suffix.length - 1);
  return `${safe.slice(0, maxPrefix)}-${suffix}`;
}

/** Resolves the per-device outbox directory from an explicit dir, `MEMENTO_TASK_OUTBOX_DIR`, or `~/.memento/pending-results`. */
export function resolveTaskOutboxDir(deviceId: string, customBaseDir?: string): string {
  const envDir = process.env.MEMENTO_TASK_OUTBOX_DIR?.trim();
  const root = customBaseDir?.trim() || envDir || join(homeDir(), ".memento", "pending-results");
  return join(root, sanitizeOutboxSegment(deviceId, "device"));
}

/**
 * Detects Vitest runs that neither supplied a custom outbox directory nor redirected HOME/USERPROFILE
 * away from the developer's real home directory, preventing unrelated unit tests from polluting
 * `~/.memento/pending-results` or leaking unacked mock results across tests.
 */
export function isUnisolatedVitestHome(customBaseDir?: string): boolean {
  if (!process.env.VITEST) return false;
  if (customBaseDir?.trim() || process.env.MEMENTO_TASK_OUTBOX_DIR?.trim()) return false;
  try {
    const current = resolve(homeDir());
    const real = resolve(userInfo().homedir);
    return process.platform === "win32" ? current.toLowerCase() === real.toLowerCase() : current === real;
  } catch {
    return false;
  }
}

function safeUnlink(filePath: string): boolean {
  try {
    unlinkSync(filePath);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") {
      logDaemonDiagIfUnexpected("task-outbox.unlink", err, { path: filePath });
    }
    return false;
  }
}

/**
 * Durable local disk outbox for unacknowledged `task_finished` WebSocket frames.
 *
 * Writes atomically with restrictive POSIX permissions (0o700 dir / 0o600 files),
 * bounds retention by age (7d), entry count (50), and total bytes (32 MiB),
 * skips ephemeral `gitrpc-*` results, and caps reconnect resends (10 cycles) for
 * backward compatibility with older servers that do not emit `task_finished_ack`.
 */
export class TaskResultOutbox {
  readonly dir: string;
  readonly disabled: boolean;
  readonly serverOrigin?: string;
  private readonly maxAgeMs: number;
  private readonly maxEntries: number;
  private readonly maxTotalBytes: number;
  private readonly maxResendAttempts: number;
  private readonly log: (message: string) => void;
  private readonly sendMeta = new Map<string, { sentAt: number; attempts: number }>();

  constructor(opts: TaskResultOutboxOptions) {
    this.disabled = Boolean(opts.disabled);
    this.serverOrigin = opts.serverOrigin?.trim() || undefined;
    this.dir = resolveTaskOutboxDir(opts.deviceId, opts.outboxDir);
    this.maxAgeMs = opts.maxAgeMs ?? MAX_AGE_MS;
    this.maxEntries = opts.maxEntries ?? MAX_ENTRIES;
    this.maxTotalBytes = opts.maxTotalBytes ?? MAX_TOTAL_BYTES;
    this.maxResendAttempts = opts.maxResendAttempts ?? MAX_RESEND_ATTEMPTS;
    this.log = opts.log ?? (() => {});
  }

  private matchesServerOrigin(recordOrigin?: string): boolean {
    if (!this.serverOrigin || !recordOrigin) return true;
    return recordOrigin === this.serverOrigin;
  }

  private entryPath(taskId: string): string {
    const root = resolve(this.dir);
    const fileName = `${sanitizeOutboxSegment(taskId, "task")}.json`;
    const full = resolve(root, fileName);
    if (!full.startsWith(`${root}${sep}`)) {
      throw new Error(`Refusing outbox path outside root: ${fileName}`);
    }
    return full;
  }

  private ensureDir(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      try {
        chmodSync(this.dir, 0o700);
      } catch (err) {
        logDaemonDiagIfUnexpected("task-outbox.chmodDir", err, { dir: this.dir }, { extraExpectedCodes: ["EROFS"] });
      }
    }
  }

  private writeRecordAtomic(filePath: string, record: DiskOutboxRecord): number {
    const json = JSON.stringify(record);
    const bytes = Buffer.byteLength(json, "utf8");
    if (bytes > this.maxTotalBytes) {
      this.log(`Skipping task_finished outbox persistence for ${record.taskId}: payload ${bytes} bytes exceeds ${this.maxTotalBytes} byte cap`);
      return -1;
    }
    this.ensureDir();
    const tmpPath = join(this.dir, `.tmp-${process.pid}-${randomBytes(6).toString("hex")}.json`);
    try {
      writeFileSync(tmpPath, json, { encoding: "utf8", mode: 0o600 });
      if (process.platform !== "win32") {
        try {
          chmodSync(tmpPath, 0o600);
        } catch (err) {
          logDaemonDiagIfUnexpected("task-outbox.chmodTmp", err, { path: tmpPath }, { extraExpectedCodes: ["EROFS"] });
        }
      }
      renameSync(tmpPath, filePath);
      return bytes;
    } catch (err) {
      safeUnlink(tmpPath);
      logDaemonDiagIfUnexpected("task-outbox.writeAtomic", err, { path: filePath }, { extraExpectedCodes: ["EROFS"] });
      return -1;
    }
  }

  private readRecord(filePath: string): { record: DiskOutboxRecord; sizeBytes: number } | null {
    try {
      const st = statSync(filePath);
      if (!st.isFile()) return null;
      const raw = readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const obj = parsed as Record<string, unknown>;
      const payload = obj.payload;
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
      const pObj = payload as Record<string, unknown>;
      const taskId = typeof obj.taskId === "string" && obj.taskId.trim()
        ? obj.taskId.trim()
        : typeof pObj.task_id === "string"
          ? pObj.task_id.trim()
          : "";
      if (!taskId || isEphemeralTaskId(taskId) || pObj.type !== "task_finished") return null;
      const createdAt = typeof obj.createdAt === "number" && Number.isFinite(obj.createdAt) ? obj.createdAt : st.mtimeMs;
      const updatedAt = typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt) ? obj.updatedAt : createdAt;
      const attempts = typeof obj.attempts === "number" && Number.isFinite(obj.attempts) && obj.attempts >= 0 ? Math.floor(obj.attempts) : 0;
      const lastSentAt = typeof obj.lastSentAt === "number" && Number.isFinite(obj.lastSentAt) ? obj.lastSentAt : undefined;
      const recordOrigin = typeof obj.serverOrigin === "string" && obj.serverOrigin.trim() ? obj.serverOrigin.trim() : undefined;
      return {
        record: {
          version: 1,
          taskId,
          ...(recordOrigin !== undefined ? { serverOrigin: recordOrigin } : {}),
          createdAt,
          updatedAt,
          attempts,
          ...(lastSentAt !== undefined ? { lastSentAt } : {}),
          payload: pObj,
        },
        sizeBytes: st.size,
      };
    } catch {
      return null;
    }
  }

  /** Persists a `task_finished` payload atomically to disk before attempting WS delivery. */
  save(message: Record<string, unknown>, now = Date.now()): boolean {
    if (this.disabled) return false;
    if (message.type !== "task_finished") return false;
    const taskId = typeof message.task_id === "string" ? message.task_id.trim() : "";
    if (!taskId || isEphemeralTaskId(taskId)) return false;

    const filePath = this.entryPath(taskId);
    const existing = this.readRecord(filePath);
    const record: DiskOutboxRecord = {
      version: 1,
      taskId,
      ...(this.serverOrigin !== undefined ? { serverOrigin: this.serverOrigin } : {}),
      createdAt: existing?.record.createdAt ?? now,
      updatedAt: now,
      attempts: 0,
      payload: { ...message },
    };
    const written = this.writeRecordAtomic(filePath, record);
    if (written < 0) return false;
    this.sendMeta.delete(taskId);
    this.prune(now);
    return true;
  }

  /** Removes a persisted `task_finished` entry once acknowledged by the server. */
  ack(taskId: string): boolean {
    const cleanId = String(taskId ?? "").trim();
    if (!cleanId) return false;
    this.sendMeta.delete(cleanId);
    if (this.disabled || isEphemeralTaskId(cleanId)) return false;
    const filePath = this.entryPath(cleanId);
    const existing = this.readRecord(filePath);
    if (existing && !this.matchesServerOrigin(existing.record.serverOrigin)) {
      return false;
    }
    return safeUnlink(filePath);
  }

  /**
   * Records that a persisted `task_finished` frame was transmitted over an open WebSocket.
   * The initial delivery sets `lastSentAt` with `attempts = 0`; each subsequent reconnect replay
   * increments `attempts` up to `maxResendAttempts`.
   */
  recordSent(taskId: string, now = Date.now()): { sentAt: number; attempts: number } | undefined {
    const cleanId = String(taskId ?? "").trim();
    if (!cleanId || isEphemeralTaskId(cleanId)) return undefined;

    const prevMem = this.sendMeta.get(cleanId);
    if (this.disabled) {
      const nextAttempts = prevMem ? prevMem.attempts + 1 : 0;
      const meta = { sentAt: now, attempts: nextAttempts };
      this.sendMeta.set(cleanId, meta);
      return meta;
    }

    const filePath = this.entryPath(cleanId);
    const existing = this.readRecord(filePath);
    if (!existing || !this.matchesServerOrigin(existing.record.serverOrigin)) {
      this.sendMeta.delete(cleanId);
      return undefined;
    }

    const hadPriorSend = prevMem !== undefined || existing.record.lastSentAt !== undefined;
    const prevAttempts = Math.max(prevMem?.attempts ?? 0, existing.record.attempts);
    const nextAttempts = hadPriorSend ? prevAttempts + 1 : 0;
    const meta = { sentAt: now, attempts: nextAttempts };
    this.sendMeta.set(cleanId, meta);

    const updated: DiskOutboxRecord = {
      ...existing.record,
      updatedAt: now,
      attempts: nextAttempts,
      lastSentAt: now,
    };
    this.writeRecordAtomic(filePath, updated);
    return meta;
  }

  /** Returns the in-memory send metadata (last sent timestamp and reconnect attempts) for a task. */
  getSendMeta(taskId: string): { sentAt: number; attempts: number } | undefined {
    return this.sendMeta.get(taskId);
  }

  /**
   * Loads all unacknowledged persisted `task_finished` entries sorted oldest-first.
   * When `expireExhausted` is true (used on startup / reconnect), entries that have already
   * reached `maxResendAttempts` without server ack are expired and deleted from disk.
   */
  loadPending(opts?: { now?: number; expireExhausted?: boolean }): TaskOutboxEntry[] {
    if (this.disabled) return [];
    return this.prune(opts?.now ?? Date.now(), { expireExhausted: opts?.expireExhausted ?? false });
  }

  /** Returns the task IDs currently awaiting `task_finished_ack` on disk. */
  pendingTaskIds(now = Date.now()): string[] {
    if (this.disabled) return [];
    return this.prune(now, { expireExhausted: false }).map((entry) => entry.taskId);
  }

  /** Prunes corrupt, expired (> maxAgeMs), exhausted (when requested), and over-quota entries. */
  prune(now = Date.now(), opts?: { expireExhausted?: boolean }): TaskOutboxEntry[] {
    if (this.disabled) return [];
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT") {
        logDaemonDiagIfUnexpected("task-outbox.readdir", err, { dir: this.dir });
      }
      return [];
    }

    const items: Array<{ entry: TaskOutboxEntry; filePath: string; sizeBytes: number }> = [];
    for (const name of names) {
      const filePath = join(this.dir, name);
      if (name.startsWith(".tmp-")) {
        try {
          const st = statSync(filePath);
          if (now - st.mtimeMs > STALE_TMP_AGE_MS) safeUnlink(filePath);
        } catch {
          // ignore race with concurrent rename/unlink
        }
        continue;
      }
      if (name.startsWith(".") || !name.endsWith(".json")) continue;

      const parsed = this.readRecord(filePath);
      if (!parsed) {
        safeUnlink(filePath);
        continue;
      }

      const { record, sizeBytes } = parsed;
      const matchesOrigin = this.matchesServerOrigin(record.serverOrigin);
      const mem = matchesOrigin ? this.sendMeta.get(record.taskId) : undefined;
      const effectiveAttempts = Math.max(record.attempts, mem?.attempts ?? 0);
      const effectiveLastSentAt = mem?.sentAt ?? record.lastSentAt;

      if (now - record.createdAt > this.maxAgeMs) {
        safeUnlink(filePath);
        if (matchesOrigin) this.sendMeta.delete(record.taskId);
        continue;
      }
      if (matchesOrigin && opts?.expireExhausted && effectiveAttempts >= this.maxResendAttempts) {
        this.log(`Expiring unacknowledged task_finished for ${record.taskId} after ${effectiveAttempts} reconnect cycle(s)`);
        safeUnlink(filePath);
        this.sendMeta.delete(record.taskId);
        continue;
      }

      items.push({
        entry: {
          taskId: record.taskId,
          ...(record.serverOrigin !== undefined ? { serverOrigin: record.serverOrigin } : {}),
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
          attempts: effectiveAttempts,
          ...(effectiveLastSentAt !== undefined ? { lastSentAt: effectiveLastSentAt } : {}),
          payload: record.payload,
        },
        filePath,
        sizeBytes,
      });
    }

    items.sort((a, b) => a.entry.createdAt - b.entry.createdAt || a.filePath.localeCompare(b.filePath));
    let totalBytes = items.reduce((sum, item) => sum + item.sizeBytes, 0);
    while (items.length > this.maxEntries || totalBytes > this.maxTotalBytes) {
      const oldest = items.shift();
      if (!oldest) break;
      totalBytes = Math.max(0, totalBytes - oldest.sizeBytes);
      safeUnlink(oldest.filePath);
      if (this.matchesServerOrigin(oldest.entry.serverOrigin)) {
        this.sendMeta.delete(oldest.entry.taskId);
      }
    }

    return items
      .filter((item) => this.matchesServerOrigin(item.entry.serverOrigin))
      .map((item) => item.entry);
  }
}
