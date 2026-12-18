import { createHash, randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { appendFile, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

import {
  antigravityCliHasConversation,
  antigravityDesktopHasConversation,
  getAntigravitySessionInfo,
  updateAntigravitySessionTitle,
} from "./antigravity.js";
import { homeDir } from "./config.js";
import { logDaemonDiagIfUnexpected } from "./diag-log.js";
import { DirectPullError, pullDirect } from "./p2p.js";
import { syncWorkbuddySessionToDesktop, workbuddyCliDir, workbuddyProjectDirName } from "./workbuddy.js";

/**
 * A Claude Code session continued on another device, as is. Claude Code keeps a session only on the
 * device it ran on (~/.claude/projects/<the directory, dashed>/<id>.jsonl), so before resuming one whose
 * latest copy is elsewhere this device fetches that file through the server (op `session`, then the
 * same `chunk` reads a workspace bundle uses), points its working directory at this device's and puts
 * it where Claude Code looks: `claude -r` then goes on in the same session, same id and title, compacted
 * by Claude Code itself. The source answers `session_export_req` with where the file is.
 */

/** Session ids are UUIDs: anything else could reach outside the folder. */
const SESSION_ID = /^[\w-]{8,128}$/;

export type SessionRelay = (op: string, body: Record<string, unknown>, timeoutMs?: number) => Promise<Record<string, unknown>>;

export function claudeProjectsDir(home = homeDir()): string {
  return join(home, ".claude", "projects");
}

/** Claude Code's folder for sessions run in cwd: every character but letters and digits becomes "-". */
export function claudeProjectDirName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

/** The session's transcript on this device (the newest when more than one project has it). */
export async function findClaudeSession(sessionId: string, home = homeDir()): Promise<string | undefined> {
  if (!SESSION_ID.test(sessionId)) return undefined;
  const projects = claudeProjectsDir(home);
  let best: { path: string; mtime: number } | undefined;
  for (const name of await readdir(projects).catch(() => [] as string[])) {
    const path = join(projects, name, `${sessionId}.jsonl`);
    const st = await stat(path).catch(() => null);
    if (st?.isFile() && (!best || st.mtimeMs > best.mtime)) best = { path, mtime: st.mtimeMs };
  }
  return best?.path;
}

/** The last entry's uuid: a copy holding it has everything the transcript has. */
export function lastEntryUuid(text: string): string {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /"uuid"\s*:\s*"([^"]+)"/.exec(lines[i] ?? "");
    if (m?.[1]) return m[1];
  }
  return "";
}

export interface SessionExport {
  path: string;
  size: number;
  last_uuid: string;
  relative_path?: string;
}

/** The source's side: where the session is and how far it goes. */
export async function exportClaudeSession(sessionId: string, home = homeDir()): Promise<SessionExport> {
  const path = await findClaudeSession(sessionId, home);
  if (!path) throw new Error(`这台设备上没有会话 ${sessionId.slice(0, 8)}`);
  const st = await stat(path);
  // The tail is enough for the last uuid: read the last 256 KB, not a transcript of many MB
  const handle = await open(path, "r");
  try {
    const len = Math.min(st.size, 256 * 1024);
    const buf = Buffer.alloc(len);
    await handle.read(buf, 0, len, st.size - len);
    return { path, size: st.size, last_uuid: lastEntryUuid(buf.toString("utf8")) };
  } finally {
    await handle.close();
  }
}

/**
 * The transcript with its working directory moved: entries' cwd under the session's own directory
 * (the first one recorded) are put under toCwd, so Claude Code resumes it as a session of that
 * directory. Lines that aren't JSON stay as they are.
 */
export function moveSessionCwd(text: string, toCwd: string): string {
  const lines = text.split("\n");
  let from = "";
  for (const line of lines) {
    const m = /"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(line);
    if (m) {
      try {
        from = JSON.parse(`"${m[1]}"`) as string;
      } catch {
        from = "";
      }
      if (from) break;
    }
  }
  const to = toCwd.replace(/[\\/]+$/, "");
  if (!from || from === to) return text;
  const fromBase = from.replace(/[\\/]+$/, "");
  const posix = !/^[A-Za-z]:[\\/]/.test(to) && !to.startsWith("\\\\");
  return lines
    .map((line) => {
      if (!line.includes('"cwd"')) return line;
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return line;
      }
      const cwd = entry.cwd;
      if (typeof cwd !== "string") return line;
      let moved: string | undefined;
      if (cwd === fromBase || cwd === from) moved = to;
      else if (cwd.startsWith(`${fromBase}/`) || cwd.startsWith(`${fromBase}\\`)) {
        const rest = cwd.slice(fromBase.length);
        moved = to + (posix ? rest.replaceAll("\\", "/") : rest.replaceAll("/", "\\"));
      }
      if (moved === undefined) return line;
      entry.cwd = moved;
      return JSON.stringify(entry);
    })
    .join("\n");
}

export interface SessionFetch {
  /** `fetched`: the copy here was missing or behind and now is the source's; `current`: it was up to date. */
  status: "fetched" | "current";
  path: string;
  bytes?: number;
  /** Of those, the bytes that came straight from the source over WebRTC rather than through the server. */
  direct?: number;
}

/** Pieces of the session file per request: base64 makes it a third bigger on the wire. */
const CHUNK = 4 * 1024 * 1024;
/** Smaller transcripts aren't worth setting up a direct channel for. */
const DIRECT_MIN = 256 * 1024;
/** Bigger than any transcript worth resuming (Claude Code compacts long before). */
const MAX_SESSION_BYTES = 512 * 1024 * 1024;

async function pullSessionBytes(o: {
  size: number;
  token: string;
  iceServers: string[] | null;
  relay: SessionRelay;
}): Promise<{ buf: Buffer; direct: number }> {
  // Straight from the source over WebRTC when the server offers it and a direct path exists (the
  // server's public entry is a few Mbps); the rest, or all of it, piece by piece through the server
  const buf = Buffer.alloc(o.size);
  let offset = 0;
  if (o.iceServers && o.size >= DIRECT_MIN) {
    try {
      offset = await pullDirect({
        size: o.size,
        iceServers: o.iceServers,
        signal: async (sdp) => {
          const r = await o.relay("p2p", { token: o.token, sdp }, 30_000);
          return { sdp: String(r.sdp ?? ""), path: String(r.path ?? "") };
        },
        write: async (data, at) => data.copy(buf, at),
      });
    } catch (e) {
      offset = e instanceof DirectPullError ? e.written : 0;
    }
  }
  const direct = offset;
  while (offset < o.size) {
    const r = await o.relay("chunk", { token: o.token, offset, length: Math.min(CHUNK, o.size - offset) }, 120_000);
    const data = Buffer.from(String(r.data_b64 ?? ""), "base64");
    if (!data.length) throw new Error("会话文件读取中断");
    data.copy(buf, offset);
    offset += data.length;
  }
  return { buf, direct };
}

/**
 * Makes the session's latest copy (on sourceDeviceId) the one here, under workDir's project folder,
 * so `claude -r` resumes it. A copy here that already has its last entry is kept (it may be ahead: the
 * session went on here); an older one elsewhere on this device is set aside, not deleted.
 */
export async function fetchClaudeSession(o: {
  sessionId: string;
  sourceDeviceId: string;
  workDir: string;
  relay: SessionRelay;
  home?: string;
}): Promise<SessionFetch> {
  const home = o.home ?? homeDir();
  if (!SESSION_ID.test(o.sessionId)) throw new Error(`会话号不对：${o.sessionId}`);
  const info = await o.relay("session", { source_device_id: o.sourceDeviceId, session_id: o.sessionId }, 60_000);
  const size = Number(info.size ?? 0);
  const lastUuid = String(info.last_uuid ?? "");
  const token = String(info.token ?? "");
  if (!token || !(size > 0)) throw new Error("源设备没给出会话文件");
  if (size > MAX_SESSION_BYTES) throw new Error(`会话文件太大（${Math.round(size / 1024 / 1024)} MB）`);

  const target = join(claudeProjectsDir(home), claudeProjectDirName(o.workDir), `${o.sessionId}.jsonl`);
  const local = await findClaudeSession(o.sessionId, home);
  if (local && lastUuid) {
    const text = await readFile(local, "utf8").catch(() => "");
    if (text.includes(`"uuid":"${lastUuid}"`) || text.includes(`"uuid": "${lastUuid}"`)) {
      // Up to date (or ahead) already: only make sure it is where this directory's sessions are
      if (local !== target) await placeCopy(moveSessionCwd(text, o.workDir), target, local);
      return { status: "current", path: target };
    }
  }

  const iceServers = Array.isArray(info.ice_servers) ? info.ice_servers.map(String) : null;
  const { buf, direct } = await pullSessionBytes({ size, token, iceServers, relay: o.relay });
  await placeCopy(moveSessionCwd(buf.toString("utf8"), o.workDir), target, local);
  return { status: "fetched", path: target, bytes: size, ...(direct ? { direct } : {}) };
}

// ── OpenAI Codex cross-device session sync ────────────────────────────────

export function codexSessionsDir(home = homeDir()): string {
  return join(home, ".codex", "sessions");
}

function isCodexSessionFile(fileName: string, sessionId: string): boolean {
  return fileName === `${sessionId}.jsonl` || fileName.endsWith(`-${sessionId}.jsonl`);
}

async function scanCodexDir(dir: string, sessionId: string, depth: number, best: { path: string; mtime: number } | undefined): Promise<{ path: string; mtime: number } | undefined> {
  if (depth > 4) return best;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      best = await scanCodexDir(full, sessionId, depth + 1, best);
    } else if (e.isFile() && isCodexSessionFile(e.name, sessionId)) {
      const st = await stat(full).catch(() => null);
      if (st?.isFile() && (!best || st.mtimeMs > best.mtime)) best = { path: full, mtime: st.mtimeMs };
    }
  }
  return best;
}

/** Finds a Codex rollout transcript on this device (`~/.codex/sessions/YYYY/MM/DD/rollout-*-<id>.jsonl`, fallback archived_sessions). */
export async function findCodexSession(sessionId: string, home = homeDir()): Promise<string | undefined> {
  if (!SESSION_ID.test(sessionId)) return undefined;
  let best = await scanCodexDir(codexSessionsDir(home), sessionId, 0, undefined);
  if (!best) {
    best = await scanCodexDir(join(home, ".codex", "archived_sessions"), sessionId, 0, undefined);
  }
  return best?.path;
}

function codexLineHash(line: string): string {
  const trimmed = line.trim();
  if (!trimmed) return "";
  // Normalize session_meta without cwd/workspace roots so moving cwd on another machine never breaks marker matching.
  if (trimmed.includes('"session_meta"')) {
    try {
      const obj = JSON.parse(trimmed) as { type?: unknown; payload?: Record<string, unknown> };
      if (obj?.type === "session_meta" && obj.payload && typeof obj.payload === "object") {
        const rest = { ...obj.payload };
        delete rest.cwd;
        delete rest.runtime_workspace_roots;
        return `codex:${createHash("sha1").update(JSON.stringify({ type: obj.type, payload: rest })).digest("hex").slice(0, 24)}`;
      }
    } catch (err) {
      logDaemonDiagIfUnexpected("session-sync.codexEventKey.parse", err, undefined, { ignoreSyntaxError: true });
    }
  }
  return `codex:${createHash("sha1").update(trimmed).digest("hex").slice(0, 24)}`;
}

/** Stable fingerprint of the last non-empty JSON line (preferring a non-session_meta line when present). */
export function lastCodexEntryMarker(text: string): string {
  const lines = text.split("\n");
  let fallback = "";
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = (lines[i] ?? "").trim();
    if (!trimmed) continue;
    const h = codexLineHash(trimmed);
    if (!fallback) fallback = h;
    if (!trimmed.includes('"session_meta"')) return h;
  }
  return fallback;
}

function codexTranscriptHasMarker(text: string, marker: string): boolean {
  if (!marker) return false;
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = (lines[i] ?? "").trim();
    if (!trimmed) continue;
    if (codexLineHash(trimmed) === marker) return true;
  }
  return false;
}

function defaultCodexRelativePath(sessionId: string, mtimeMs = Date.now()): string {
  const d = new Date(mtimeMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  const yyyy = String(d.getFullYear());
  const mm = pad(d.getMonth() + 1);
  const dd = pad(d.getDate());
  const hh = pad(d.getHours());
  const mi = pad(d.getMinutes());
  const ss = pad(d.getSeconds());
  return `${yyyy}/${mm}/${dd}/rollout-${yyyy}-${mm}-${dd}T${hh}-${mi}-${ss}-${sessionId}.jsonl`;
}

function sanitizeCodexRelativePath(raw: unknown, sessionId: string): string {
  if (typeof raw !== "string" || !raw.trim()) return defaultCodexRelativePath(sessionId);
  const parts = raw.replaceAll("\\", "/").split("/").filter(Boolean);
  if (!parts.length || parts.length > 5) return defaultCodexRelativePath(sessionId);
  for (const p of parts) {
    if (p === "." || p === ".." || p.includes(":") || /[\0\r\n]/.test(p)) return defaultCodexRelativePath(sessionId);
  }
  const file = parts[parts.length - 1]!;
  if (!isCodexSessionFile(file, sessionId)) return defaultCodexRelativePath(sessionId);
  return parts.join("/");
}

/** Source side for Codex cross-device resume: where the rollout file is and its tail marker. */
export async function exportCodexSession(sessionId: string, home = homeDir()): Promise<SessionExport> {
  const path = await findCodexSession(sessionId, home);
  if (!path) throw new Error(`这台设备上没有会话 ${sessionId.slice(0, 8)}`);
  const st = await stat(path);
  const handle = await open(path, "r");
  try {
    const len = Math.min(st.size, 256 * 1024);
    const buf = Buffer.alloc(len);
    await handle.read(buf, 0, len, st.size - len);
    const sessionsRoot = codexSessionsDir(home);
    const rel = relative(sessionsRoot, path);
    const relPosix =
      rel && !rel.startsWith("..") && !rel.startsWith(sep)
        ? rel.split(sep).join("/")
        : defaultCodexRelativePath(sessionId, st.mtimeMs);
    return { path, size: st.size, last_uuid: lastCodexEntryMarker(buf.toString("utf8")), relative_path: relPosix };
  } finally {
    await handle.close();
  }
}

/** Updates the Codex `session_meta` line's `cwd` and `runtime_workspace_roots` to match the target device's directory. */
export function moveCodexSessionCwd(text: string, toCwd: string): string {
  const to = toCwd.replace(/[\\/]+$/, "");
  if (!to) return text;
  const lines = text.split("\n");
  for (let i = 0; i < Math.min(lines.length, 5); i++) {
    const line = lines[i] ?? "";
    if (!line.includes('"session_meta"')) continue;
    try {
      const obj = JSON.parse(line) as { type?: unknown; payload?: Record<string, unknown> };
      if (obj?.type !== "session_meta" || !obj.payload || typeof obj.payload !== "object") continue;
      obj.payload.cwd = to;
      if (Array.isArray(obj.payload.runtime_workspace_roots)) {
        obj.payload.runtime_workspace_roots = [to];
      }
      lines[i] = JSON.stringify(obj);
      return lines.join("\n");
    } catch (err) {
      logDaemonDiagIfUnexpected("session-sync.rewriteCodexCwd.parse", err, undefined, { ignoreSyntaxError: true });
    }
  }
  return text;
}

/** Updates `rollout_path` and `cwd` in Codex's local `state_*.sqlite` index if a prior row for `sessionId` exists. */
export function updateCodexStateDb(home: string, sessionId: string, rolloutPath: string, cwd: string): boolean {
  const codexRoot = join(home, ".codex");
  if (!existsSync(codexRoot)) return false;
  let updated = false;
  try {
    const sqlite = (
      process as unknown as {
        getBuiltinModule?: (id: string) => {
          DatabaseSync?: new (path: string) => {
            prepare: (sql: string) => { get: (...args: unknown[]) => Record<string, unknown> | undefined; run: (...args: unknown[]) => { changes?: number } };
            exec: (sql: string) => void;
            close: () => void;
          };
        };
      }
    ).getBuiltinModule?.("node:sqlite");
    if (!sqlite?.DatabaseSync) return false;
    for (const name of readdirSync(codexRoot)) {
      if (!/^state_\d+\.sqlite$/.test(name)) continue;
      const dbPath = join(codexRoot, name);
      const db = new sqlite.DatabaseSync(dbPath);
      try {
        db.exec("PRAGMA busy_timeout = 1500");
        const hasThreads = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='threads'").get();
        if (!hasThreads) continue;
        const res = db.prepare("UPDATE threads SET rollout_path = ?, cwd = ? WHERE id = ?").run(rolloutPath, cwd, sessionId);
        if ((res?.changes ?? 0) > 0) updated = true;
      } catch (err) {
        logDaemonDiagIfUnexpected("session-sync.updateCodexStateDb.query", err, { sessionId });
      } finally {
        db.close();
      }
    }
  } catch (err) {
    logDaemonDiagIfUnexpected("session-sync.updateCodexStateDb.scan", err, { sessionId });
  }
  return updated;
}

/**
 * Makes a Codex session's latest rollout file (on sourceDeviceId) available locally under `~/.codex/sessions`,
 * so `codex app-server` (`thread/resume`) and `codex resume` continue the exact same thread seamlessly.
 */
export async function fetchCodexSession(o: {
  sessionId: string;
  sourceDeviceId: string;
  workDir: string;
  relay: SessionRelay;
  home?: string;
}): Promise<SessionFetch> {
  const home = o.home ?? homeDir();
  if (!SESSION_ID.test(o.sessionId)) throw new Error(`会话号不对：${o.sessionId}`);
  const info = await o.relay("session", { source_device_id: o.sourceDeviceId, session_id: o.sessionId, tool: "codex" }, 60_000);
  const size = Number(info.size ?? 0);
  const lastMarker = String(info.last_uuid ?? "");
  const token = String(info.token ?? "");
  if (!token || !(size > 0)) throw new Error("源设备没给出会话文件");
  if (size > MAX_SESSION_BYTES) throw new Error(`会话文件太大（${Math.round(size / 1024 / 1024)} MB）`);

  const sessionsRoot = codexSessionsDir(home);
  const local = await findCodexSession(o.sessionId, home);
  const localInSessions = local && local.startsWith(`${sessionsRoot}${sep}`) ? local : undefined;
  const target = localInSessions ?? join(sessionsRoot, ...sanitizeCodexRelativePath(info.relative_path, o.sessionId).split("/"));

  if (local && lastMarker) {
    const text = await readFile(local, "utf8").catch(() => "");
    if (codexTranscriptHasMarker(text, lastMarker)) {
      if (local !== target) {
        await placeCopy(moveCodexSessionCwd(text, o.workDir), target, local);
      }
      updateCodexStateDb(home, o.sessionId, target, o.workDir);
      return { status: "current", path: target };
    }
  }

  const iceServers = Array.isArray(info.ice_servers) ? info.ice_servers.map(String) : null;
  const { buf, direct } = await pullSessionBytes({ size, token, iceServers, relay: o.relay });
  await placeCopy(moveCodexSessionCwd(buf.toString("utf8"), o.workDir), target, local);
  updateCodexStateDb(home, o.sessionId, target, o.workDir);
  return { status: "fetched", path: target, bytes: size, ...(direct ? { direct } : {}) };
}

// ── WorkBuddy cross-device session sync ───────────────────────────────────

function workbuddyProjectRoots(home: string): string[] {
  return [
    join(workbuddyCliDir(home), "projects"),
    join(home, ".workbuddy", "projects"),
    join(home, ".codebuddy", "projects"),
  ];
}

/** Finds the newest WorkBuddy transcript across managed CLI, WorkBuddy Desktop, and CodeBuddy roots. */
export async function findWorkbuddySession(sessionId: string, home = homeDir()): Promise<string | undefined> {
  if (!SESSION_ID.test(sessionId)) return undefined;
  let best: { path: string; mtime: number; size: number } | undefined;
  for (const root of workbuddyProjectRoots(home)) {
    for (const name of await readdir(root).catch(() => [] as string[])) {
      const path = join(root, name, `${sessionId}.jsonl`);
      const st = await stat(path).catch(() => null);
      if (st?.isFile() && (!best || st.mtimeMs > best.mtime || (st.mtimeMs === best.mtime && st.size > best.size))) {
        best = { path, mtime: st.mtimeMs, size: st.size };
      }
    }
  }
  return best?.path;
}

function workbuddyLineHash(line: string): string {
  const trimmed = line.trim();
  if (!trimmed) return "";
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      const rest = { ...obj };
      delete rest.cwd;
      return `wb:${createHash("sha1").update(JSON.stringify(rest)).digest("hex").slice(0, 24)}`;
    }
  } catch (err) {
    logDaemonDiagIfUnexpected("session-sync.workbuddyEventKey.parse", err, undefined, { ignoreSyntaxError: true });
  }
  return `wb:${createHash("sha1").update(trimmed).digest("hex").slice(0, 24)}`;
}

/** Stable fingerprint of the last non-empty JSONL line in a WorkBuddy transcript (independent of cwd). */
export function lastWorkbuddyEntryMarker(text: string): string {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = (lines[i] ?? "").trim();
    if (!trimmed) continue;
    return workbuddyLineHash(trimmed);
  }
  return "";
}

function workbuddyTranscriptHasMarker(text: string, marker: string): boolean {
  if (!marker) return false;
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = (lines[i] ?? "").trim();
    if (!trimmed) continue;
    if (workbuddyLineHash(trimmed) === marker) return true;
  }
  return false;
}

/** Source side for WorkBuddy cross-device resume: where the transcript is and its tail marker. */
export async function exportWorkbuddySession(sessionId: string, home = homeDir()): Promise<SessionExport> {
  const path = await findWorkbuddySession(sessionId, home);
  if (!path) throw new Error(`这台设备上没有会话 ${sessionId.slice(0, 8)}`);
  const st = await stat(path);
  const handle = await open(path, "r");
  try {
    const len = Math.min(st.size, 256 * 1024);
    const buf = Buffer.alloc(len);
    await handle.read(buf, 0, len, st.size - len);
    return { path, size: st.size, last_uuid: lastWorkbuddyEntryMarker(buf.toString("utf8")) };
  } finally {
    await handle.close();
  }
}

/**
 * Fetches a WorkBuddy session transcript from another device and places it under this device's WorkBuddy
 * project folder (also syncing into WorkBuddy Desktop when present), so cross-device WorkBuddy resume
 * keeps the exact same session ID and full context without compaction.
 */
export async function fetchWorkbuddySession(o: {
  sessionId: string;
  sourceDeviceId: string;
  workDir: string;
  relay: SessionRelay;
  home?: string;
  title?: string;
  targetRoot?: string;
}): Promise<SessionFetch> {
  const home = o.home ?? homeDir();
  if (!SESSION_ID.test(o.sessionId)) throw new Error(`会话号不对：${o.sessionId}`);
  const info = await o.relay("session", { source_device_id: o.sourceDeviceId, session_id: o.sessionId, tool: "workbuddy" }, 60_000);
  const size = Number(info.size ?? 0);
  const lastMarker = String(info.last_uuid ?? "");
  const token = String(info.token ?? "");
  if (!token || !(size > 0)) throw new Error("源设备没给出会话文件");
  if (size > MAX_SESSION_BYTES) throw new Error(`会话文件太大（${Math.round(size / 1024 / 1024)} MB）`);

  const cliProjects = join(workbuddyCliDir(home), "projects");
  const root = o.targetRoot ?? cliProjects;
  const target = join(root, workbuddyProjectDirName(o.workDir), `${o.sessionId}.jsonl`);
  const local = await findWorkbuddySession(o.sessionId, home);
  // Never rename away a copy owned by WorkBuddy Desktop (~/.workbuddy/projects) when copying into managed CLI dir.
  const olderToMove = local && (local === target || local.startsWith(`${root}${sep}`)) ? local : undefined;

  if (local && lastMarker) {
    const text = await readFile(local, "utf8").catch(() => "");
    if (workbuddyTranscriptHasMarker(text, lastMarker)) {
      if (local !== target) await placeCopy(moveSessionCwd(text, o.workDir), target, olderToMove);
      if (!o.targetRoot) {
        await syncWorkbuddySessionToDesktop(o.sessionId, { cwd: o.workDir, gatewayCwd: o.workDir, title: o.title, home }).catch(() => {});
      }
      return { status: "current", path: target };
    }
  }

  const iceServers = Array.isArray(info.ice_servers) ? info.ice_servers.map(String) : null;
  const { buf, direct } = await pullSessionBytes({ size, token, iceServers, relay: o.relay });
  await placeCopy(moveSessionCwd(buf.toString("utf8"), o.workDir), target, olderToMove);
  if (!o.targetRoot) {
    await syncWorkbuddySessionToDesktop(o.sessionId, { cwd: o.workDir, gatewayCwd: o.workDir, title: o.title, home }).catch(() => {});
  }
  return { status: "fetched", path: target, bytes: size, ...(direct ? { direct } : {}) };
}

// ── Bidirectional local session rename ────────────────────────────────────

interface BuiltinSqliteDb {
  prepare: (sql: string) => {
    get: (...args: unknown[]) => Record<string, unknown> | undefined;
    all: (...args: unknown[]) => Record<string, unknown>[];
    run: (...args: unknown[]) => { changes?: number };
  };
  exec: (sql: string) => void;
  close: () => void;
}

function openBuiltinSqlite(dbPath: string): BuiltinSqliteDb | null {
  try {
    const sqlite = (
      process as unknown as {
        getBuiltinModule?: (id: string) => {
          DatabaseSync?: new (path: string) => BuiltinSqliteDb;
        };
      }
    ).getBuiltinModule?.("node:sqlite");
    if (!sqlite?.DatabaseSync) return null;
    const db = new sqlite.DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout = 1500");
    return db;
  } catch {
    return null;
  }
}

async function appendJsonlLine(filePath: string, obj: Record<string, unknown>): Promise<void> {
  let prefix = "";
  const st = await stat(filePath).catch(() => null);
  if (st?.isFile() && st.size > 0) {
    const handle = await open(filePath, "r");
    try {
      const last = Buffer.alloc(1);
      await handle.read(last, 0, 1, st.size - 1);
      if (last[0] !== 0x0a) prefix = "\n";
    } finally {
      await handle.close();
    }
  }
  await appendFile(filePath, `${prefix}${JSON.stringify(obj)}\n`, "utf8");
}

function renameCodexStateDb(home: string, sessionId: string, title: string): boolean {
  const codexRoot = join(home, ".codex");
  if (!existsSync(codexRoot)) return false;
  let updated = false;
  for (const name of readdirSync(codexRoot)) {
    if (!/^state_\d+\.sqlite$/.test(name)) continue;
    const db = openBuiltinSqlite(join(codexRoot, name));
    if (!db) continue;
    try {
      const hasThreads = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='threads'").get();
      if (!hasThreads) continue;
      const cols = new Set(db.prepare("PRAGMA table_info(threads)").all().map((c) => String(c.name ?? "")));
      const sets: string[] = [];
      const params: unknown[] = [];
      if (cols.has("title")) {
        sets.push("title = ?");
        params.push(title);
      }
      if (cols.has("name")) {
        sets.push("name = ?");
        params.push(title);
      }
      if (!sets.length) continue;
      params.push(sessionId);
      const res = db.prepare(`UPDATE threads SET ${sets.join(", ")} WHERE id = ?`).run(...params);
      if ((res?.changes ?? 0) > 0) updated = true;
    } catch (err) {
      logDaemonDiagIfUnexpected("session-sync.renameCodexDb", err, { sessionId });
    } finally {
      db.close();
    }
  }
  return updated;
}

function renameWorkbuddyDb(home: string, sessionId: string, title: string): boolean {
  const dbPath = join(home, ".workbuddy", "workbuddy.db");
  if (!existsSync(dbPath)) return false;
  const db = openBuiltinSqlite(dbPath);
  if (!db) return false;
  try {
    const hasSessions = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='sessions'").get();
    if (!hasSessions) return false;
    const cols = new Set(db.prepare("PRAGMA table_info(sessions)").all().map((c) => String(c.name ?? "")));
    const sets: string[] = [];
    const params: unknown[] = [];
    if (cols.has("title")) {
      sets.push("title = ?");
      params.push(title);
    }
    if (cols.has("custom_title")) {
      sets.push("custom_title = ?");
      params.push(title);
    }
    if (!sets.length) return false;
    if (cols.has("updated_at")) {
      sets.push("updated_at = ?");
      params.push(Date.now());
    }
    params.push(sessionId);
    const res = db.prepare(`UPDATE sessions SET ${sets.join(", ")} WHERE id = ?`).run(...params);
    return (res?.changes ?? 0) > 0;
  } catch {
    return false;
  } finally {
    db.close();
  }
}

async function renameWorkbuddyMetaFiles(home: string, sessionId: string, title: string): Promise<boolean> {
  let updated = false;
  for (const root of workbuddyProjectRoots(home)) {
    for (const name of await readdir(root).catch(() => [] as string[])) {
      const metaPath = join(root, name, `${sessionId}.meta.json`);
      const st = await stat(metaPath).catch(() => null);
      if (!st?.isFile()) continue;
      try {
        const raw = await readFile(metaPath, "utf8");
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        parsed.title = title;
        const tmp = `${metaPath}.${randomBytes(4).toString("hex")}.tmp`;
        await writeFile(tmp, JSON.stringify(parsed, null, 2), "utf8");
        await rename(tmp, metaPath).catch(async (e) => {
          await rm(tmp, { force: true }).catch(() => {});
          throw e;
        });
        updated = true;
      } catch (err) {
        logDaemonDiagIfUnexpected("session-sync.renameWorkbuddyMeta", err, { sessionId });
      }
    }
  }
  return updated;
}

/**
 * Propagates a conversation rename made in Memento back to the native CLI / Desktop session store
 * on this device (Claude Code JSONL `custom-title`, Codex `state_*.sqlite` + `session_index.jsonl`,
 * Antigravity `conversation_summaries.db` + `.pbtxt`, WorkBuddy `workbuddy.db` + `.meta.json`).
 */
export async function renameLocalSession(
  tool: string,
  sessionId: string,
  title: string,
  home = homeDir(),
): Promise<{ updated: boolean; detail?: string }> {
  if (!SESSION_ID.test(sessionId)) return { updated: false };
  const clean = title.replace(/[\r\n\t]+/g, " ").trim().slice(0, 120);
  if (!clean) return { updated: false };
  const t = tool.trim().toLowerCase();

  if (t === "claude" || t === "claude_code") {
    const path = await findClaudeSession(sessionId, home);
    if (!path) return { updated: false };
    await appendJsonlLine(path, { type: "custom-title", customTitle: clean, sessionId });
    return { updated: true, detail: "claude-jsonl" };
  }

  if (t === "codex") {
    const dbUpdated = renameCodexStateDb(home, sessionId, clean);
    const rollout = await findCodexSession(sessionId, home);
    if (!dbUpdated && !rollout) return { updated: false };
    const codexRoot = join(home, ".codex");
    await mkdir(codexRoot, { recursive: true });
    await appendJsonlLine(join(codexRoot, "session_index.jsonl"), {
      id: sessionId,
      thread_name: clean,
      updated_at: new Date().toISOString(),
    });
    return { updated: true, detail: dbUpdated ? "codex-db+index" : "codex-index" };
  }

  if (t === "antigravity" || t === "agy") {
    const hasLocal =
      antigravityDesktopHasConversation(sessionId, home) ||
      antigravityCliHasConversation(sessionId, home) ||
      Boolean(getAntigravitySessionInfo(sessionId, home));
    if (!hasLocal) return { updated: false };
    const dbUpdated = updateAntigravitySessionTitle(sessionId, clean, home);
    return { updated: true, detail: dbUpdated ? "antigravity-db+pbtxt" : "antigravity-pbtxt" };
  }

  if (t === "workbuddy" || t === "codebuddy") {
    const dbUpdated = renameWorkbuddyDb(home, sessionId, clean);
    const metaUpdated = await renameWorkbuddyMetaFiles(home, sessionId, clean);
    if (!dbUpdated && !metaUpdated) return { updated: false };
    return {
      updated: true,
      detail: dbUpdated && metaUpdated ? "workbuddy-db+meta" : dbUpdated ? "workbuddy-db" : "workbuddy-meta",
    };
  }

  return { updated: false };
}

/** Writes the transcript to target (whole, then renamed in) and sets an older copy elsewhere aside. */
async function placeCopy(text: string, target: string, older: string | undefined): Promise<void> {
  await mkdir(join(target, ".."), { recursive: true });
  const tmp = `${target}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, text);
  if (older && older !== target) {
    await rename(older, `${older}.moved-${Date.now()}`).catch(() => {});
  } else if (older === target) {
    await rename(target, `${target}.before-${Date.now()}`).catch(() => {});
  }
  await rename(tmp, target).catch(async (e) => {
    await rm(tmp, { force: true }).catch(() => {});
    throw e;
  });
}
