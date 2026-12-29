import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createReadStream, createWriteStream, existsSync, readdirSync } from "node:fs";
import { appendFile, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { createInterface } from "node:readline";

import {
  antigravityCliHasConversation,
  antigravityDesktopHasConversation,
  getAntigravitySessionInfo,
  updateAntigravitySessionTitle,
} from "./antigravity.js";
import {
  clearCodexThreadHistoryProjection,
  codexHomeDir,
  decompressCodexZstd,
  ensureCodexProjectInDb,
  exportCodexThreadFromSqlite,
  readCodexStateThreadById,
} from "./codex-sqlite.js";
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

const STREAM_CHUNK_BYTES = 256 * 1024;

function extractCwdFromLine(line: string): string {
  const m = /"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(line);
  if (!m) return "";
  try {
    return JSON.parse(`"${m[1]}"`) as string;
  } catch {
    return "";
  }
}

function rewriteClaudeCwdLine(line: string, from: string, fromBase: string, to: string, posix: boolean): string {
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
    from = extractCwdFromLine(line);
    if (from) break;
  }
  const to = toCwd.replace(/[\\/]+$/, "");
  if (!from || from === to) return text;
  const fromBase = from.replace(/[\\/]+$/, "");
  const posix = !/^[A-Za-z]:[\\/]/.test(to) && !to.startsWith("\\\\");
  return lines.map((line) => rewriteClaudeCwdLine(line, from, fromBase, to, posix)).join("\n");
}

async function fileTailInfo(filePath: string, tailBytes = STREAM_CHUNK_BYTES): Promise<{ size: number; endsWithNewline: boolean; tailText: string }> {
  const st = await stat(filePath);
  if (st.size === 0) return { size: 0, endsWithNewline: false, tailText: "" };
  const handle = await open(filePath, "r");
  try {
    const len = Math.min(st.size, tailBytes);
    const buf = Buffer.alloc(len);
    const { bytesRead } = await handle.read(buf, 0, len, st.size - len);
    const slice = buf.subarray(0, bytesRead);
    return {
      size: st.size,
      endsWithNewline: bytesRead > 0 && slice[bytesRead - 1] === 0x0a,
      tailText: slice.toString("utf8"),
    };
  } finally {
    await handle.close();
  }
}

async function writeChunkSafe(ws: ReturnType<typeof createWriteStream>, chunk: string, wsError: Promise<never>): Promise<void> {
  if (!ws.write(chunk)) {
    await Promise.race([once(ws, "drain"), wsError]);
  }
}

/**
 * Streams a Claude/WorkBuddy JSONL transcript line-by-line via `createReadStream` + `readline`,
 * rewriting `cwd` in constant memory without ever buffering the full file or calling `split("\n")`.
 */
export async function streamMoveSessionCwd(srcPath: string, destPath: string, toCwd: string): Promise<void> {
  const { size, endsWithNewline } = await fileTailInfo(srcPath, 1);
  await mkdir(dirname(destPath), { recursive: true });
  if (size === 0) {
    await writeFile(destPath, "", "utf8");
    return;
  }
  const to = toCwd.replace(/[\\/]+$/, "");
  const posix = !/^[A-Za-z]:[\\/]/.test(to) && !to.startsWith("\\\\");
  let from = "";
  let fromBase = "";

  const rs = createReadStream(srcPath, { encoding: "utf8", highWaterMark: STREAM_CHUNK_BYTES });
  const ws = createWriteStream(destPath, { encoding: "utf8", highWaterMark: STREAM_CHUNK_BYTES });
  const rl = createInterface({ input: rs, crlfDelay: Infinity });
  const wsError = new Promise<never>((_, reject) => ws.once("error", reject));
  let lineIndex = 0;

  try {
    for await (const line of rl) {
      if (!from) {
        from = extractCwdFromLine(line);
        if (from) fromBase = from.replace(/[\\/]+$/, "");
      }
      const outLine = from && from !== to ? rewriteClaudeCwdLine(line, from, fromBase, to, posix) : line;
      await writeChunkSafe(ws, lineIndex === 0 ? outLine : `\n${outLine}`, wsError);
      lineIndex++;
    }
    if (endsWithNewline) {
      await writeChunkSafe(ws, "\n", wsError);
    }
    ws.end();
    await Promise.race([once(ws, "finish"), wsError]);
  } catch (err) {
    rl.close();
    rs.destroy();
    ws.destroy();
    await rm(destPath, { force: true }).catch(() => {});
    throw err;
  }
}

/** Streams a local JSONL file to check whether it already contains the target Claude entry UUID. */
async function fileContainsClaudeUuid(filePath: string, uuid: string): Promise<boolean> {
  if (!uuid) return false;
  const compact = `"uuid":"${uuid}"`;
  const spaced = `"uuid": "${uuid}"`;
  try {
    const tail = await fileTailInfo(filePath, STREAM_CHUNK_BYTES);
    if (tail.tailText.includes(compact) || tail.tailText.includes(spaced)) return true;
    if (tail.size <= STREAM_CHUNK_BYTES) return false;
  } catch {
    return false;
  }
  const rs = createReadStream(filePath, { encoding: "utf8", highWaterMark: STREAM_CHUNK_BYTES });
  const rl = createInterface({ input: rs, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (line.includes(compact) || line.includes(spaced)) {
        rl.close();
        rs.destroy();
        return true;
      }
    }
    return false;
  } catch {
    return false;
  } finally {
    rl.close();
    rs.destroy();
  }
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

function sessionAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("任务已取消");
}

function throwIfSessionAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw sessionAbortError(signal);
}

function relaySessionWithSignal(
  relay: SessionRelay,
  op: string,
  body: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  if (!signal) return relay(op, body, timeoutMs);
  if (signal.aborted) return Promise.reject(sessionAbortError(signal));
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const onAbort = () => reject(sessionAbortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    relay(op, body, timeoutMs).then(
      (res) => {
        signal.removeEventListener("abort", onAbort);
        resolve(res);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Pulls a session transcript directly into a temporary file on disk (via WebRTC P2P or chunked relay)
 * so even 512 MB transcripts never allocate a matching in-memory Buffer.
 */
async function pullSessionToFile(o: {
  size: number;
  token: string;
  iceServers: string[] | null;
  relay: SessionRelay;
  destTmp: string;
  signal?: AbortSignal;
}): Promise<{ direct: number }> {
  throwIfSessionAborted(o.signal);
  await mkdir(dirname(o.destTmp), { recursive: true });
  const fh = await open(o.destTmp, "w");
  try {
    let offset = 0;
    if (o.iceServers && o.size >= DIRECT_MIN) {
      try {
        offset = await pullDirect({
          size: o.size,
          iceServers: o.iceServers,
          abortSignal: o.signal,
          signal: async (sdp) => {
            const r = await relaySessionWithSignal(o.relay, "p2p", { token: o.token, sdp }, 30_000, o.signal);
            return { sdp: String(r.sdp ?? ""), path: String(r.path ?? "") };
          },
          write: async (data, at) => {
            if (at < 0 || at + data.length > MAX_SESSION_BYTES) {
              throw new Error("会话文件超出大小上限");
            }
            await fh.write(data, 0, data.length, at);
          },
        });
      } catch (e) {
        throwIfSessionAborted(o.signal);
        offset = e instanceof DirectPullError ? e.written : 0;
      }
    }
    const direct = offset;
    while (offset < o.size) {
      throwIfSessionAborted(o.signal);
      const want = Math.min(CHUNK, o.size - offset);
      const r = await relaySessionWithSignal(o.relay, "chunk", { token: o.token, offset, length: want }, 120_000, o.signal);
      throwIfSessionAborted(o.signal);
      const data = Buffer.from(String(r.data_b64 ?? ""), "base64");
      if (!data.length) throw new Error("会话文件读取中断");
      if (offset + data.length > MAX_SESSION_BYTES) throw new Error("会话文件超出大小上限");
      const toWrite = offset + data.length > o.size ? data.subarray(0, o.size - offset) : data;
      await fh.write(toWrite, 0, toWrite.length, offset);
      offset += toWrite.length;
    }
    return { direct };
  } catch (err) {
    await fh.close().catch(() => {});
    await rm(o.destTmp, { force: true }).catch(() => {});
    throw err;
  } finally {
    await fh.close().catch(() => {});
  }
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
  signal?: AbortSignal;
}): Promise<SessionFetch> {
  const home = o.home ?? homeDir();
  throwIfSessionAborted(o.signal);
  if (!SESSION_ID.test(o.sessionId)) throw new Error(`会话号不对：${o.sessionId}`);
  const info = await relaySessionWithSignal(o.relay, "session", { source_device_id: o.sourceDeviceId, session_id: o.sessionId }, 60_000, o.signal);
  throwIfSessionAborted(o.signal);
  const size = Number(info.size ?? 0);
  const lastUuid = String(info.last_uuid ?? "");
  const token = String(info.token ?? "");
  if (!token || !(size > 0)) throw new Error("源设备没给出会话文件");
  if (size > MAX_SESSION_BYTES) throw new Error(`会话文件太大（${Math.round(size / 1024 / 1024)} MB）`);

  const target = join(claudeProjectsDir(home), claudeProjectDirName(o.workDir), `${o.sessionId}.jsonl`);
  const local = await findClaudeSession(o.sessionId, home);
  if (local && lastUuid && (await fileContainsClaudeUuid(local, lastUuid))) {
    // Up to date (or ahead) already: only make sure it is where this directory's sessions are
    if (local !== target) {
      const outTmp = `${target}.${randomBytes(4).toString("hex")}.tmp`;
      await streamMoveSessionCwd(local, outTmp, o.workDir);
      await placeFileAtomic(outTmp, target, local);
    }
    return { status: "current", path: target };
  }

  const iceServers = Array.isArray(info.ice_servers) ? info.ice_servers.map(String) : null;
  const rawTmp = `${target}.${randomBytes(4).toString("hex")}.raw.tmp`;
  const outTmp = `${target}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const { direct } = await pullSessionToFile({ size, token, iceServers, relay: o.relay, destTmp: rawTmp, signal: o.signal });
    throwIfSessionAborted(o.signal);
    await streamMoveSessionCwd(rawTmp, outTmp, o.workDir);
    await placeFileAtomic(outTmp, target, local);
    return { status: "fetched", path: target, bytes: size, ...(direct ? { direct } : {}) };
  } finally {
    await rm(rawTmp, { force: true }).catch(() => {});
  }
}

// ── OpenAI Codex cross-device session sync ────────────────────────────────

export function codexSessionsDir(home = homeDir()): string {
  return join(codexHomeDir(home), "sessions");
}

function isCodexSessionFile(fileName: string, sessionId: string): boolean {
  return (
    fileName === `${sessionId}.jsonl` ||
    fileName.endsWith(`-${sessionId}.jsonl`) ||
    fileName === `${sessionId}.jsonl.zst` ||
    fileName.endsWith(`-${sessionId}.jsonl.zst`)
  );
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
      if (
        st?.isFile() &&
        (!best ||
          st.mtimeMs > best.mtime ||
          (st.mtimeMs === best.mtime && !full.endsWith(".zst") && best.path.endsWith(".zst")))
      ) {
        best = { path: full, mtime: st.mtimeMs };
      }
    }
  }
  return best;
}

/** Finds a Codex rollout transcript on this device (`~/.codex/sessions/YYYY/MM/DD/rollout-*-<id>.jsonl[.zst]`, fallback archived_sessions & state_*.sqlite). */
export async function findCodexSession(sessionId: string, home = homeDir()): Promise<string | undefined> {
  if (!SESSION_ID.test(sessionId)) return undefined;
  const codexRoot = codexHomeDir(home);
  let best = await scanCodexDir(codexSessionsDir(home), sessionId, 0, undefined);
  if (!best) {
    best = await scanCodexDir(join(codexRoot, "archived_sessions"), sessionId, 0, undefined);
  }
  if (best) return best.path;

  const stateThread = readCodexStateThreadById(codexRoot, sessionId);
  if (stateThread?.rolloutPath) {
    const candidates = stateThread.rolloutPath.endsWith(".zst")
      ? [stateThread.rolloutPath, stateThread.rolloutPath.replace(/\.zst$/i, "")]
      : [stateThread.rolloutPath, `${stateThread.rolloutPath}.zst`];
    for (const candidate of candidates) {
      const st = await stat(candidate).catch(() => null);
      if (st?.isFile()) return candidate;
    }
  }
  return undefined;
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
  const stripped = raw.trim().replace(/\.zst$/i, "");
  const parts = stripped.replaceAll("\\", "/").split("/").filter(Boolean);
  if (!parts.length || parts.length > 5) return defaultCodexRelativePath(sessionId);
  for (const p of parts) {
    if (p === "." || p === ".." || p.includes(":") || /[\0\r\n]/.test(p)) return defaultCodexRelativePath(sessionId);
  }
  const file = parts[parts.length - 1]!;
  if (!isCodexSessionFile(file, sessionId)) return defaultCodexRelativePath(sessionId);
  return parts.join("/");
}

async function materializeCodexTempExport(home: string, sessionId: string, data: Buffer): Promise<string> {
  const dir = join(home, ".memento", "tmp-session-export");
  await mkdir(dir, { recursive: true });
  const target = join(dir, `${sessionId}.jsonl`);
  const tmp = `${target}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, target).catch(async (e) => {
    await rm(tmp, { force: true }).catch(() => {});
    throw e;
  });
  return target;
}

/** Source side for Codex cross-device resume: where the rollout file is (decompressing `.jsonl.zst` or projecting from SQLite if needed) and its tail marker. */
export async function exportCodexSession(sessionId: string, home = homeDir()): Promise<SessionExport> {
  if (!SESSION_ID.test(sessionId)) throw new Error(`会话号不对：${sessionId}`);
  const codexRoot = codexHomeDir(home);
  const sessionsRoot = codexSessionsDir(home);
  const path = await findCodexSession(sessionId, home);

  if (path && !path.toLowerCase().endsWith(".jsonl.zst")) {
    const st = await stat(path);
    const handle = await open(path, "r");
    try {
      const len = Math.min(st.size, 256 * 1024);
      const buf = Buffer.alloc(len);
      await handle.read(buf, 0, len, st.size - len);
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

  if (path && path.toLowerCase().endsWith(".jsonl.zst")) {
    const st = await stat(path);
    const raw = await readFile(path);
    const decompressed = decompressCodexZstd(raw);
    if (decompressed) {
      const tmpPath = await materializeCodexTempExport(home, sessionId, decompressed);
      const rel = relative(sessionsRoot, path);
      const relPosix =
        rel && !rel.startsWith("..") && !rel.startsWith(sep)
          ? rel.split(sep).join("/").replace(/\.zst$/i, "")
          : defaultCodexRelativePath(sessionId, st.mtimeMs);
      const tail = decompressed.subarray(Math.max(0, decompressed.byteLength - 256 * 1024)).toString("utf8");
      return {
        path: tmpPath,
        size: decompressed.byteLength,
        last_uuid: lastCodexEntryMarker(tail),
        relative_path: relPosix,
      };
    }
  }

  const projected = exportCodexThreadFromSqlite(codexRoot, sessionId);
  if (!projected) throw new Error(`这台设备上没有会话 ${sessionId.slice(0, 8)}`);
  const text = projected.content.endsWith("\n") ? projected.content : `${projected.content}\n`;
  const buf = Buffer.from(text, "utf8");
  const tmpPath = await materializeCodexTempExport(home, sessionId, buf);
  const relFromProjected = projected.relativePath.replace(/^sessions\//, "").replace(/\.zst$/i, "");
  const relPosix = sanitizeCodexRelativePath(relFromProjected, sessionId);
  const tail = buf.subarray(Math.max(0, buf.byteLength - 256 * 1024)).toString("utf8");
  return {
    path: tmpPath,
    size: buf.byteLength,
    last_uuid: lastCodexEntryMarker(tail),
    relative_path: relPosix,
  };
}

async function codexFileHasLineMarker(filePath: string, marker: string): Promise<boolean> {
  if (!marker) return false;
  if (filePath.toLowerCase().endsWith(".jsonl.zst")) {
    try {
      const raw = await readFile(filePath);
      const decompressed = decompressCodexZstd(raw);
      if (!decompressed) return false;
      const lines = decompressed.toString("utf8").split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const trimmed = (lines[i] ?? "").trim();
        if (!trimmed) continue;
        if (codexLineHash(trimmed) === marker) return true;
      }
      return false;
    } catch {
      return false;
    }
  }
  return fileHasLineMarker(filePath, marker, codexLineHash);
}

async function fileHasLineMarker(filePath: string, marker: string, hashLine: (line: string) => string): Promise<boolean> {
  if (!marker) return false;
  try {
    const tail = await fileTailInfo(filePath, STREAM_CHUNK_BYTES);
    const tailLines = tail.tailText.split("\n");
    for (let i = tailLines.length - 1; i >= 0; i--) {
      const trimmed = (tailLines[i] ?? "").trim();
      if (!trimmed) continue;
      if (hashLine(trimmed) === marker) return true;
    }
    if (tail.size <= STREAM_CHUNK_BYTES) return false;
  } catch {
    return false;
  }
  const rs = createReadStream(filePath, { encoding: "utf8", highWaterMark: STREAM_CHUNK_BYTES });
  const rl = createInterface({ input: rs, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (hashLine(trimmed) === marker) {
        rl.close();
        rs.destroy();
        return true;
      }
    }
    return false;
  } catch {
    return false;
  } finally {
    rl.close();
    rs.destroy();
  }
}

function rewriteCodexMetaLine(line: string, to: string): { line: string; matched: boolean } {
  if (!line.includes('"session_meta"')) return { line, matched: false };
  try {
    const obj = JSON.parse(line) as { type?: unknown; payload?: Record<string, unknown> };
    if (obj?.type !== "session_meta" || !obj.payload || typeof obj.payload !== "object") return { line, matched: false };
    obj.payload.cwd = to;
    if (Array.isArray(obj.payload.runtime_workspace_roots)) {
      obj.payload.runtime_workspace_roots = [to];
    }
    return { line: JSON.stringify(obj), matched: true };
  } catch (err) {
    logDaemonDiagIfUnexpected("session-sync.rewriteCodexCwd.parse", err, undefined, { ignoreSyntaxError: true });
    return { line, matched: false };
  }
}

/** Updates the Codex `session_meta` line's `cwd` and `runtime_workspace_roots` to match the target device's directory. */
export function moveCodexSessionCwd(text: string, toCwd: string): string {
  const to = toCwd.replace(/[\\/]+$/, "");
  if (!to) return text;
  const lines = text.split("\n");
  for (let i = 0; i < Math.min(lines.length, 5); i++) {
    const res = rewriteCodexMetaLine(lines[i] ?? "", to);
    if (res.matched) {
      lines[i] = res.line;
      return lines.join("\n");
    }
  }
  return text;
}

/** Streams a Codex rollout JSONL file and updates its `session_meta` cwd in constant memory. */
export async function streamMoveCodexSessionCwd(srcPath: string, destPath: string, toCwd: string): Promise<void> {
  const { size, endsWithNewline } = await fileTailInfo(srcPath, 1);
  await mkdir(dirname(destPath), { recursive: true });
  if (size === 0) {
    await writeFile(destPath, "", "utf8");
    return;
  }
  const to = toCwd.replace(/[\\/]+$/, "");
  const rs = createReadStream(srcPath, { encoding: "utf8", highWaterMark: STREAM_CHUNK_BYTES });
  const ws = createWriteStream(destPath, { encoding: "utf8", highWaterMark: STREAM_CHUNK_BYTES });
  const rl = createInterface({ input: rs, crlfDelay: Infinity });
  const wsError = new Promise<never>((_, reject) => ws.once("error", reject));
  let lineIndex = 0;
  let updatedMeta = false;

  try {
    for await (const line of rl) {
      let outLine = line;
      if (to && !updatedMeta && lineIndex < 5) {
        const res = rewriteCodexMetaLine(line, to);
        if (res.matched) {
          outLine = res.line;
          updatedMeta = true;
        }
      }
      await writeChunkSafe(ws, lineIndex === 0 ? outLine : `\n${outLine}`, wsError);
      lineIndex++;
    }
    if (endsWithNewline) {
      await writeChunkSafe(ws, "\n", wsError);
    }
    ws.end();
    await Promise.race([once(ws, "finish"), wsError]);
  } catch (err) {
    rl.close();
    rs.destroy();
    ws.destroy();
    await rm(destPath, { force: true }).catch(() => {});
    throw err;
  }
}

/** Updates `rollout_path` and `cwd` in Codex's local `state_*.sqlite` index if a prior row for `sessionId` exists. */
export function updateCodexStateDb(home: string, sessionId: string, rolloutPath: string, cwd: string): boolean {
  const codexRoot = codexHomeDir(home);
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
        const tCols = new Set(
          ((db.prepare("PRAGMA table_info(threads)") as unknown as { all: () => Record<string, unknown>[] }).all?.() ?? [])
            .map((c) => String(c.name ?? "")),
        );
        const projectId = tCols.has("project_id")
          ? ensureCodexProjectInDb(db as unknown as Parameters<typeof ensureCodexProjectInDb>[0], cwd, { home, autoCreate: true })
          : null;
        const res =
          projectId && tCols.has("project_id")
            ? db
                .prepare("UPDATE threads SET rollout_path = ?, cwd = ?, project_id = COALESCE(NULLIF(project_id, ''), ?) WHERE id = ?")
                .run(rolloutPath, cwd, projectId, sessionId)
            : db.prepare("UPDATE threads SET rollout_path = ?, cwd = ? WHERE id = ?").run(rolloutPath, cwd, sessionId);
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
  signal?: AbortSignal;
}): Promise<SessionFetch> {
  const home = o.home ?? homeDir();
  throwIfSessionAborted(o.signal);
  if (!SESSION_ID.test(o.sessionId)) throw new Error(`会话号不对：${o.sessionId}`);
  const info = await relaySessionWithSignal(
    o.relay,
    "session",
    { source_device_id: o.sourceDeviceId, session_id: o.sessionId, tool: "codex" },
    60_000,
    o.signal,
  );
  throwIfSessionAborted(o.signal);
  const size = Number(info.size ?? 0);
  const lastMarker = String(info.last_uuid ?? "");
  const token = String(info.token ?? "");
  if (!token || !(size > 0)) throw new Error("源设备没给出会话文件");
  if (size > MAX_SESSION_BYTES) throw new Error(`会话文件太大（${Math.round(size / 1024 / 1024)} MB）`);

  const sessionsRoot = codexSessionsDir(home);
  const local = await findCodexSession(o.sessionId, home);
  const localIsZst = Boolean(local && local.toLowerCase().endsWith(".jsonl.zst"));
  const localInSessions =
    local && local.startsWith(`${sessionsRoot}${sep}`) ? local.replace(/\.zst$/i, "") : undefined;
  const target = localInSessions ?? join(sessionsRoot, ...sanitizeCodexRelativePath(info.relative_path, o.sessionId).split("/"));
  const staleZst = `${target}.zst`;
  const olderToMove = local && local !== staleZst ? local : undefined;

  if (local && lastMarker && (await codexFileHasLineMarker(local, lastMarker))) {
    if (local !== target) {
      const outTmp = `${target}.${randomBytes(4).toString("hex")}.tmp`;
      if (localIsZst) {
        const rawTmp = `${target}.${randomBytes(4).toString("hex")}.zst.tmp`;
        try {
          const decompressed = decompressCodexZstd(await readFile(local));
          if (decompressed) {
            await mkdir(dirname(rawTmp), { recursive: true });
            await writeFile(rawTmp, decompressed);
            await streamMoveCodexSessionCwd(rawTmp, outTmp, o.workDir);
            await placeFileAtomic(outTmp, target, olderToMove);
            await rm(staleZst, { force: true }).catch(() => {});
            clearCodexThreadHistoryProjection(home, o.sessionId);
          }
        } finally {
          await rm(rawTmp, { force: true }).catch(() => {});
        }
      } else {
        await streamMoveCodexSessionCwd(local, outTmp, o.workDir);
        await placeFileAtomic(outTmp, target, olderToMove);
        await rm(staleZst, { force: true }).catch(() => {});
      }
    }
    updateCodexStateDb(home, o.sessionId, target, o.workDir);
    return { status: "current", path: target };
  }

  const iceServers = Array.isArray(info.ice_servers) ? info.ice_servers.map(String) : null;
  const rawTmp = `${target}.${randomBytes(4).toString("hex")}.raw.tmp`;
  const outTmp = `${target}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const { direct } = await pullSessionToFile({ size, token, iceServers, relay: o.relay, destTmp: rawTmp, signal: o.signal });
    throwIfSessionAborted(o.signal);
    await streamMoveCodexSessionCwd(rawTmp, outTmp, o.workDir);
    await placeFileAtomic(outTmp, target, olderToMove);
    await rm(staleZst, { force: true }).catch(() => {});
    updateCodexStateDb(home, o.sessionId, target, o.workDir);
    clearCodexThreadHistoryProjection(home, o.sessionId);
    return { status: "fetched", path: target, bytes: size, ...(direct ? { direct } : {}) };
  } finally {
    await rm(rawTmp, { force: true }).catch(() => {});
  }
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
  signal?: AbortSignal;
}): Promise<SessionFetch> {
  const home = o.home ?? homeDir();
  throwIfSessionAborted(o.signal);
  if (!SESSION_ID.test(o.sessionId)) throw new Error(`会话号不对：${o.sessionId}`);
  const info = await relaySessionWithSignal(
    o.relay,
    "session",
    { source_device_id: o.sourceDeviceId, session_id: o.sessionId, tool: "workbuddy" },
    60_000,
    o.signal,
  );
  throwIfSessionAborted(o.signal);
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

  if (local && lastMarker && (await fileHasLineMarker(local, lastMarker, workbuddyLineHash))) {
    if (local !== target) {
      const outTmp = `${target}.${randomBytes(4).toString("hex")}.tmp`;
      await streamMoveSessionCwd(local, outTmp, o.workDir);
      await placeFileAtomic(outTmp, target, olderToMove);
    }
    if (!o.targetRoot) {
      await syncWorkbuddySessionToDesktop(o.sessionId, { cwd: o.workDir, gatewayCwd: o.workDir, title: o.title, home }).catch(() => {});
    }
    return { status: "current", path: target };
  }

  const iceServers = Array.isArray(info.ice_servers) ? info.ice_servers.map(String) : null;
  const rawTmp = `${target}.${randomBytes(4).toString("hex")}.raw.tmp`;
  const outTmp = `${target}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const { direct } = await pullSessionToFile({ size, token, iceServers, relay: o.relay, destTmp: rawTmp, signal: o.signal });
    throwIfSessionAborted(o.signal);
    await streamMoveSessionCwd(rawTmp, outTmp, o.workDir);
    await placeFileAtomic(outTmp, target, olderToMove);
    if (!o.targetRoot) {
      await syncWorkbuddySessionToDesktop(o.sessionId, { cwd: o.workDir, gatewayCwd: o.workDir, title: o.title, home }).catch(() => {});
    }
    return { status: "fetched", path: target, bytes: size, ...(direct ? { direct } : {}) };
  } finally {
    await rm(rawTmp, { force: true }).catch(() => {});
  }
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
  const codexRoot = codexHomeDir(home);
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
    const codexRoot = codexHomeDir(home);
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

/** Atomically moves a streamed temporary transcript file to `target` and sets an older copy elsewhere aside. */
async function placeFileAtomic(tmp: string, target: string, older: string | undefined): Promise<void> {
  await mkdir(join(target, ".."), { recursive: true });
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
