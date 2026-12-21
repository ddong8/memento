import { existsSync, readdirSync, statSync } from "node:fs";
import { copyFile, cp, mkdir, readdir, rename, stat, unlink, utimes } from "node:fs/promises";
import { join } from "node:path";

import { homeDir } from "../config.js";
import { logDaemonDiagIfUnexpected } from "../diag-log.js";
import { workbuddyCliDir, workbuddyProjectDirName } from "./paths.js";

export async function atomicCopyFile(
  from: string,
  to: string,
  opts?: { platform?: NodeJS.Platform; renameImpl?: typeof rename },
): Promise<boolean> {
  const srcSt = await stat(from);
  const dstSt = await stat(to).catch(() => null);
  if (dstSt?.isFile() && dstSt.size === srcSt.size && dstSt.mtimeMs >= srcSt.mtimeMs - 0.5 && dstSt.mtimeMs - srcSt.mtimeMs <= 1.5) {
    return false;
  }
  const tmp = `${to}.memento-${process.pid}-${Date.now()}.tmp`;
  // OS-level copyFile streams/clones without buffering multi-hundred-MB session transcripts into JS RAM.
  await copyFile(from, tmp);
  const doRename = opts?.renameImpl ?? rename;
  const platform = opts?.platform ?? process.platform;
  try {
    await doRename(tmp, to);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
      await copyFile(from, to);
    } else {
      throw err;
    }
  }
  // Round up to the next whole ms so destination mtime is never truncated behind sub-ms source mtime on APFS/ext4.
  const targetMtimeSec = Math.ceil(srcSt.mtimeMs) / 1000;
  await utimes(to, srcSt.atimeMs / 1000, targetMtimeSec).catch(() => {});
  return true;
}

interface SqliteDbLike {
  prepare: (sql: string) => {
    get: (...args: unknown[]) => Record<string, unknown> | undefined;
    all: (...args: unknown[]) => Record<string, unknown>[];
    run: (...args: unknown[]) => void;
  };
  exec: (sql: string) => void;
  close: () => void;
}

function openSqlite(dbPath: string, readOnly = false): SqliteDbLike | null {
  try {
    const sqlite = (
      process as unknown as {
        getBuiltinModule?: (id: string) => {
          DatabaseSync?: new (path: string, opts?: { readOnly?: boolean }) => SqliteDbLike;
        };
      }
    ).getBuiltinModule?.("node:sqlite");
    if (!sqlite?.DatabaseSync) return null;
    const db = readOnly ? new sqlite.DatabaseSync(dbPath, { readOnly: true }) : new sqlite.DatabaseSync(dbPath);
    if (!readOnly) db.exec("PRAGMA busy_timeout = 1500");
    return db;
  } catch {
    return null;
  }
}

/** Finds an existing WorkBuddy Desktop session folder (`~/.workbuddy/projects/<dir>`) for `sessionId`, if any. */
export async function findWorkbuddyDesktopSessionDir(sessionId: string, home = homeDir()): Promise<string | null> {
  if (!/^[\w-]+$/.test(sessionId)) return null;
  const projects = join(home, ".workbuddy", "projects");
  let best: { dir: string; mtime: number } | null = null;
  for (const name of await readdir(projects).catch(() => [] as string[])) {
    const dir = join(projects, name);
    const st = await stat(join(dir, `${sessionId}.jsonl`)).catch(() => null);
    if (st?.isFile() && (!best || st.mtimeMs > best.mtime)) best = { dir, mtime: st.mtimeMs };
  }
  return best?.dir ?? null;
}

const WORKBUDDY_DESKTOP_SESSION_CACHE_TTL_MS = 10_000;
const desktopSessionCache = new Map<string, { at: number; mtimeMs: number; sessions: Set<string> }>();

/** Clears cached `~/.workbuddy/projects` session listings (for tests and immediate post-sync invalidation). */
export function resetWorkbuddyDesktopSessionCache(home?: string): void {
  if (home !== undefined) desktopSessionCache.delete(home);
  else desktopSessionCache.clear();
}

/** Synchronous check whether `~/.workbuddy/projects` already holds `<sessionId>.jsonl` (cached per projects dir mtime / 10s TTL). */
export function hasWorkbuddyDesktopSession(sessionId: string, home = homeDir()): boolean {
  if (!/^[\w-]+$/.test(sessionId)) return false;
  const projects = join(home, ".workbuddy", "projects");
  let mtimeMs = -1;
  try {
    mtimeMs = statSync(projects).mtimeMs;
  } catch {
    desktopSessionCache.delete(home);
    return false;
  }
  const now = Date.now();
  const cached = desktopSessionCache.get(home);
  if (cached && cached.mtimeMs === mtimeMs && now - cached.at < WORKBUDDY_DESKTOP_SESSION_CACHE_TTL_MS) {
    return cached.sessions.has(sessionId);
  }
  const sessions = new Set<string>();
  try {
    for (const name of readdirSync(projects)) {
      let entries: string[];
      try {
        entries = readdirSync(join(projects, name));
      } catch {
        continue;
      }
      for (const f of entries) {
        if (f.endsWith(".jsonl")) sessions.add(f.slice(0, -".jsonl".length));
      }
    }
  } catch (err) {
    logDaemonDiagIfUnexpected("workbuddy.scanDesktopSessions", err);
  }
  if (!desktopSessionCache.has(home) && desktopSessionCache.size >= 16) {
    const oldest = desktopSessionCache.keys().next().value;
    if (oldest !== undefined) desktopSessionCache.delete(oldest);
  }
  desktopSessionCache.set(home, { at: now, mtimeMs, sessions });
  return sessions.has(sessionId);
}

/**
 * Lets `cwd`'s gateway resume a session that ran in another directory OR in the native WorkBuddy Desktop /
 * CodeBuddy CLI (`~/.workbuddy/projects`, `~/.codebuddy/projects`). Searches all three project roots and
 * picks the newest transcript; if the target already exists, only refreshes it when an external desktop/CLI
 * copy is strictly newer or larger (so desktop turns flow seamlessly into Memento without overwriting newer
 * managed-gateway turns). Copies (never moves) transcript, meta file, and folder (tool results, subagents).
 */
export async function adoptWorkbuddySession(sessionId: string, cwd: string, home = homeDir()): Promise<boolean> {
  // Session ids are UUIDs; anything else could reach outside the folder.
  if (!/^[\w-]+$/.test(sessionId)) return false;
  const cliProjects = join(workbuddyCliDir(home), "projects");
  const target = join(cliProjects, workbuddyProjectDirName(cwd));
  const targetJsonl = join(target, `${sessionId}.jsonl`);
  const targetStat = await stat(targetJsonl).catch(() => null);

  const roots: { dir: string; external: boolean }[] = [
    { dir: cliProjects, external: false },
    { dir: join(home, ".workbuddy", "projects"), external: true },
    { dir: join(home, ".codebuddy", "projects"), external: true },
  ];

  let source: { dir: string; mtime: number; size: number; external: boolean } | null = null;
  for (const root of roots) {
    for (const name of await readdir(root.dir).catch(() => [] as string[])) {
      const dir = join(root.dir, name);
      if (dir === target) continue;
      const st = await stat(join(dir, `${sessionId}.jsonl`)).catch(() => null);
      if (!st?.isFile()) continue;
      const better =
        !source ||
        st.mtimeMs > source.mtime ||
        (st.mtimeMs === source.mtime && st.size > source.size);
      if (better) source = { dir, mtime: st.mtimeMs, size: st.size, external: root.external };
    }
  }
  if (!source) return false;
  if (targetStat?.isFile()) {
    // Keep the target when it already exists unless an external Desktop/CodeBuddy copy clearly moved ahead.
    const externalAhead = source.external && (source.mtime > targetStat.mtimeMs + 10 || source.size > targetStat.size);
    if (!externalAhead) return false;
  }

  await mkdir(target, { recursive: true });
  const subFrom = join(source.dir, sessionId);
  if (existsSync(subFrom)) {
    await cp(subFrom, join(target, sessionId), { recursive: true, force: true }).catch(() => {});
  }
  for (const entry of [`${sessionId}.meta.json`, `${sessionId}.jsonl`]) {
    const from = join(source.dir, entry);
    if (existsSync(from)) await atomicCopyFile(from, join(target, entry));
  }
  return true;
}

/**
 * Syncs a session run on Memento's managed WorkBuddy gateway (`~/.memento/workbuddy-cli/projects`) back into
 * WorkBuddy Desktop's own store (`~/.workbuddy/projects` + `~/.workbuddy/workbuddy.db`) so conversations
 * started or continued in Memento appear and stay resumable in WorkBuddy Desktop in real time.
 */
export async function syncWorkbuddySessionToDesktop(
  sessionId: string,
  opts: { cwd?: string; gatewayCwd?: string; title?: string; home?: string; status?: "running" | "completed" } = {},
): Promise<{ synced: boolean; targetPath?: string; dbUpdated?: boolean }> {
  if (!/^[\w-]+$/.test(sessionId)) return { synced: false };
  const home = opts.home ?? homeDir();
  const desktopRoot = join(home, ".workbuddy");
  if (!existsSync(desktopRoot)) return { synced: false };

  const cliProjects = join(workbuddyCliDir(home), "projects");
  let source: { dir: string; mtime: number; size: number } | null = null;
  const preferredDirs: string[] = [];
  if (opts.gatewayCwd) preferredDirs.push(join(cliProjects, workbuddyProjectDirName(opts.gatewayCwd)));
  if (opts.cwd) preferredDirs.push(join(cliProjects, workbuddyProjectDirName(opts.cwd)));
  for (const dir of preferredDirs) {
    const st = await stat(join(dir, `${sessionId}.jsonl`)).catch(() => null);
    if (st?.isFile() && (!source || st.mtimeMs > source.mtime || (st.mtimeMs === source.mtime && st.size > source.size))) {
      source = { dir, mtime: st.mtimeMs, size: st.size };
    }
  }
  for (const name of await readdir(cliProjects).catch(() => [] as string[])) {
    const dir = join(cliProjects, name);
    const st = await stat(join(dir, `${sessionId}.jsonl`)).catch(() => null);
    if (st?.isFile() && (!source || st.mtimeMs > source.mtime || (st.mtimeMs === source.mtime && st.size > source.size))) {
      source = { dir, mtime: st.mtimeMs, size: st.size };
    }
  }
  if (!source) return { synced: false };

  const dbPath = join(desktopRoot, "workbuddy.db");
  let desktopCwd = opts.cwd?.trim() || opts.gatewayCwd?.trim() || "";
  let dbCwd = "";
  if (existsSync(dbPath)) {
    const ro = openSqlite(dbPath, true);
    if (ro) {
      try {
        const row = ro.prepare("SELECT cwd FROM sessions WHERE id = ? LIMIT 1").get(sessionId);
        if (typeof row?.cwd === "string" && row.cwd.trim()) dbCwd = row.cwd.trim();
      } catch (err) {
        logDaemonDiagIfUnexpected("workbuddy.readDesktopSessionCwd", err, { sessionId });
      } finally {
        ro.close();
      }
    }
  }

  const existingDesktopDir = await findWorkbuddyDesktopSessionDir(sessionId, home);
  let targetDir: string;
  if (dbCwd) {
    desktopCwd = dbCwd;
    targetDir = join(desktopRoot, "projects", workbuddyProjectDirName(dbCwd));
  } else if (existingDesktopDir) {
    targetDir = existingDesktopDir;
  } else {
    const effectiveCwd = desktopCwd || home;
    desktopCwd = effectiveCwd;
    targetDir = join(desktopRoot, "projects", workbuddyProjectDirName(effectiveCwd));
  }

  const targetJsonl = join(targetDir, `${sessionId}.jsonl`);
  const targetStat = await stat(targetJsonl).catch(() => null);
  let copied = false;
  if (!targetStat?.isFile() || targetStat.size !== source.size || source.mtime > targetStat.mtimeMs + 1) {
    await mkdir(targetDir, { recursive: true });
    const subFrom = join(source.dir, sessionId);
    if (existsSync(subFrom)) {
      await cp(subFrom, join(targetDir, sessionId), { recursive: true, force: true }).catch(() => {});
    }
    for (const entry of [`${sessionId}.meta.json`, `${sessionId}.jsonl`]) {
      const from = join(source.dir, entry);
      if (existsSync(from)) await atomicCopyFile(from, join(targetDir, entry));
    }
    desktopSessionCache.delete(home);
    copied = true;
  }

  let dbUpdated = false;
  const dbStatus = opts.status === "running" ? "running" : "completed";
  if (existsSync(dbPath)) {
    const db = openSqlite(dbPath, false);
    if (db) {
      try {
        const hasSessions = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='sessions'").get();
        if (hasSessions) {
          const now = Date.now();
          const cleanTitle = (opts.title ?? "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 120);
          const existing = db.prepare("SELECT id, title, status FROM sessions WHERE id = ? LIMIT 1").get(sessionId);
          if (existing) {
            const existingTitle = typeof existing.title === "string" ? existing.title.trim() : "";
            const existingStatus = typeof existing.status === "string" ? existing.status.trim() : "";
            if (!copied && existingStatus === dbStatus && (existingTitle || !cleanTitle)) {
              // Nothing changed during an in-progress live sync tick: avoid redundant SQLite writes.
            } else if (!existingTitle && cleanTitle) {
              db.prepare("UPDATE sessions SET updated_at = ?, last_activity_at = ?, status = ?, title = ? WHERE id = ?").run(
                now,
                now,
                dbStatus,
                cleanTitle,
                sessionId,
              );
              dbUpdated = true;
            } else {
              db.prepare("UPDATE sessions SET updated_at = ?, last_activity_at = ?, status = ? WHERE id = ?").run(
                now,
                now,
                dbStatus,
                sessionId,
              );
              dbUpdated = true;
            }
          } else {
            const userRow = db
              .prepare("SELECT user_id FROM sessions WHERE user_id IS NOT NULL AND user_id != '' ORDER BY updated_at DESC LIMIT 1")
              .get();
            const userId = typeof userRow?.user_id === "string" ? userRow.user_id.trim() : "";
            if (userId) {
              const colRows = db.prepare("PRAGMA table_info(sessions)").all();
              const cols = new Set(colRows.map((r) => String(r.name ?? "")));
              const values: Record<string, unknown> = {
                id: sessionId,
                cwd: desktopCwd || home,
                user_id: userId,
                title: cleanTitle || "Memento 会话",
                status: dbStatus,
                created_at: now,
                updated_at: now,
                last_activity_at: now,
                is_playground: 0,
                source_mode: "working",
                mode: "craft",
                permission_mode: "bypassPermissions",
                transport: "local",
                unread: 0,
              };
              const usedCols = Object.keys(values).filter((c) => cols.has(c));
              if (usedCols.includes("id") && usedCols.includes("cwd") && usedCols.includes("user_id")) {
                const placeholders = usedCols.map(() => "?").join(", ");
                db.prepare(`INSERT OR IGNORE INTO sessions (${usedCols.join(", ")}) VALUES (${placeholders})`).run(
                  ...usedCols.map((c) => values[c]),
                );
                dbUpdated = true;
              }
            }
          }
          const hasWorkspaces = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='workspaces'").get();
          if (hasWorkspaces && desktopCwd) {
            db.prepare("INSERT OR IGNORE INTO workspaces (path, last_opened_at) VALUES (?, ?)").run(desktopCwd, now);
          }
        }
      } catch (err) {
        logDaemonDiagIfUnexpected("workbuddy.syncDesktopDb", err, { sessionId });
      } finally {
        db.close();
      }
    }
  }

  return { synced: copied || dbUpdated, targetPath: targetJsonl, dbUpdated };
}
