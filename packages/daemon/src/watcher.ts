import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync, watch, type Dirent, type FSWatcher } from "node:fs";
import { mkdir, open, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";

import { homeDir, type CollectorConfig } from "./config.js";
import { logDaemonDiagIfUnexpected } from "./diag-log.js";
import { cleanPath, decodeClaudeDir, isInvalidProjectName, type DiscoveredTool } from "./discovery.js";
import { getAntigravitySessionInfo, healAntigravitySession, healAllAntigravitySessions, isJunkAntigravityTitle } from "./antigravity.js";
import { findKiroDb, findOpenCodeDb, readCopilotWorkspaceCwd, readGeminiProjectRoot, readKiroSessions, readOpenCodeSessions } from "./acp-sync.js";
import type { IngestClient, IngestDocument, UploadResult } from "./ingest.js";
import { contentHash } from "./sanitizer.js";
import { readAllNativeTitles, readCodexNativeTitle, readWorkbuddyNativeTitle } from "./native-titles.js";
import { sqliteRows } from "./sqlite.js";
import { hasWorkbuddyDesktopSession, workbuddyCliDir } from "./workbuddy.js";

const MAX_BATCH = 512 * 1024; // bytes per upload
const MAX_LINE = 128 * 1024; // a longer line (a pasted screenshot, a huge tool output) is shrunk to this
const USER_TEXT_MAX = 1_000_000; // characters of the user's own words a shrunk line keeps (shrinkLine)
// A line longer than a batch is read whole before it goes up; past this it keeps only its head and tail
const MAX_WHOLE_LINE = 64 * 1024 * 1024;
// A last line without its newline is still being written, unless the file has been this quiet
const PARTIAL_LINE_QUIET_MS = 30_000;
const HEAD_BYTES = 64 * 1024; // where a session log says which folder it was started in
const DEBOUNCE_MS = 800;
// A large session log goes up at most this often, on a timer that writes to it don't keep pushing back.
// It was 15 s while the server rewrote a large log whole for each upload; since 10-28 its slices wait in
// a staging table and go in with one write (content_staging.py), so this is only about request count.
const LARGE_FILE_BYTES = 1024 * 1024;
const LARGE_FILE_GAP_MS = 2_000;
const RESCAN_MS = 5 * 60_000;
const OFFSETS_SAVE_DEBOUNCE_MS = 1_500;
const CONVERSATION_DB_HEAD_BYTES = 256 * 1024;
// Failures that pass (network, a server restarting): everything waits, 2 s doubling to a minute
const BACKOFF_MIN_MS = 2_000;
const BACKOFF_MAX_MS = 60_000;
// A file the server turns down: it alone waits, 30 s doubling to half an hour
const FILE_BACKOFF_MIN_MS = 30_000;
const FILE_BACKOFF_MAX_MS = 30 * 60_000;
// Asking the server where its copy of each log ends: a while after start, then daily
const RECONCILE_FIRST_MS = 2 * 60_000;
const RECONCILE_EVERY_MS = 24 * 3_600_000;
const RECONCILE_BATCH = 500;
// Files sent whole (a subagent's .meta.json, a memory note) go up together, this many to a request
const WHOLE_BATCH_FILES = 50;
const WHOLE_BATCH_BYTES = 1024 * 1024;

const isJsonl = (file: string) => extname(file).toLowerCase() === ".jsonl";

/** Detects Linux/Unix fs.watch limit exhaustion errors (`ENOSPC` / `EMFILE`). */
export function isWatchLimitError(err: unknown): "ENOSPC" | "EMFILE" | null {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
  if (code === "ENOSPC" || code === "EMFILE") return code;
  return null;
}

/** Actionable tuning hint when `fs.watch` hits OS watch/FD limits and degrades to periodic rescans. */
export function formatWatchLimitHint(dir: string, code: "ENOSPC" | "EMFILE"): string {
  if (code === "ENOSPC") {
    return (
      `Watch limit reached (ENOSPC) on ${dir}: falling back to periodic rescan. ` +
      `On Linux, raise fs.inotify.max_user_watches (e.g. "sudo sysctl -w fs.inotify.max_user_watches=524288" ` +
      `and persist it in /etc/sysctl.conf).`
    );
  }
  return (
    `File descriptor / inotify instance limit reached (EMFILE) on ${dir}: falling back to periodic rescan. ` +
    `On Linux, raise fs.inotify.max_user_instances (e.g. "sudo sysctl -w fs.inotify.max_user_instances=1024") or ulimit -n.`
  );
}

type Log = (message: string) => void;

/** Which directory of each tool holds its sessions. */
export function watchTargets(tools: Record<string, DiscoveredTool>, extraDirs: string[], home = homeDir()): Map<string, string> {
  const targets = new Map<string, string>(); // dir -> tool id
  const add = (dir: string, tool: string) => existsSync(dir) && targets.set(dir, tool);
  for (const tool of Object.values(tools)) {
    switch (tool.id) {
      case "claude_code":
        add(join(tool.root, "projects"), "claude_code");
        add(join(tool.root, "plans"), "claude_code");
        break;
      case "codex":
        add(join(tool.root, "sessions"), "codex");
        break;
      case "antigravity":
        add(join(tool.root, "brain"), "antigravity");
        add(join(home, ".gemini", "antigravity", "brain"), "antigravity");
        add(join(home, ".gemini", "antigravity-cli", "brain"), "antigravity");
        break;
      case "workbuddy": {
        add(join(tool.root, "projects"), "workbuddy");
        const altRoot = tool.root.includes(".codebuddy")
          ? tool.root.replace(/\.codebuddy$/, ".workbuddy")
          : tool.root.replace(/\.workbuddy$/, ".codebuddy");
        add(join(altRoot, "projects"), "workbuddy");
        add(join(workbuddyCliDir(home), "projects"), "workbuddy");
        break;
      }
      case "cursor":
        add(join(tool.root, "projects"), "cursor");
        break;
      case "gemini":
        add(tool.root, "gemini");
        break;
      case "copilot":
        add(join(tool.root, "session-state"), "copilot");
        break;
      case "windsurf":
        add(join(tool.root, "cascade"), "windsurf");
        break;
      case "cline":
        add(join(tool.root, "tasks"), "cline");
        break;
    }
  }
  // Always pick up newly created native ACP/WorkBuddy session roots even if discovery ran earlier.
  add(join(workbuddyCliDir(home), "projects"), "workbuddy");
  add(join(home, ".gemini", "tmp"), "gemini");
  add(join(home, ".copilot", "session-state"), "copilot");
  for (const dir of extraDirs) add(dir, "obsidian");
  return targets;
}

/** Whether a file under a watched directory is something to upload. */
export function isWatchedFile(filePath: string, toolId: string, home = homeDir()): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  const name = basename(normalized);
  const isManagedWorkbuddy = toolId === "workbuddy" && normalized.includes("/.memento/workbuddy-cli/projects/");
  if (
    ["/.git/", "/node_modules/", "/build/", "/.dart_tool/", "/__pycache__/", "/.system_generated/steps/", "/.system_generated/tasks/"].some(
      (seg) => normalized.includes(seg),
    ) ||
    (!isManagedWorkbuddy && normalized.includes("/.memento/")) ||
    name.startsWith(".") ||
    name.endsWith(".tmp") ||
    name.endsWith(".lock") ||
    name.startsWith("polling-lease-") ||
    name === "output.txt" ||
    name === "read.json"
  ) {
    return false;
  }
  switch (toolId) {
    case "antigravity":
      // transcript_full.jsonl repeats the conversation with raw base64 images.
      return name === "transcript.jsonl";
    case "claude_code":
      if (!name.endsWith(".jsonl") && !name.endsWith(".meta.json") && !name.endsWith(".md")) return false;
      return !name.includes("lease") && !name.includes("storage") && !name.includes("prefs");
    case "workbuddy": {
      if (!name.endsWith(".jsonl") || name.includes("lease") || name.includes("storage") || name.includes("prefs")) return false;
      // Avoid uploading a managed-gateway copy when WorkBuddy Desktop already holds the canonical synced copy.
      if (isManagedWorkbuddy) {
        const sid = basename(name, ".jsonl");
        if (hasWorkbuddyDesktopSession(sid, home)) return false;
      }
      return true;
    }
    case "codex":
      return name.endsWith(".jsonl") || name.endsWith(".json");
    case "cursor":
      return normalized.includes("/agent-transcripts/") && name.endsWith(".jsonl");
    case "gemini":
      return normalized.includes("/chats/") && name.startsWith("session-") && (name.endsWith(".jsonl") || name.endsWith(".json"));
    case "copilot":
      return name.endsWith(".jsonl") && (name === "events.jsonl" || normalized.includes("/session-state/"));
    case "obsidian":
      return name.endsWith(".md");
    default:
      return [".md", ".json", ".jsonl", ".txt"].includes(extname(name).toLowerCase());
  }
}

/** The path the server files a document under. */
export function relativePathFor(filePath: string, toolId: string, extraDirs: string[] = []): string {
  const normalized = filePath.replace(/\\/g, "/");
  if (toolId === "antigravity") {
    const m = /\/brain\/([^/]+)\//.exec(normalized);
    if (m) return `antigravity/brain/${m[1]}/transcript.jsonl`;
  } else if (toolId === "claude_code" || toolId === "workbuddy" || toolId === "cursor") {
    for (const seg of ["/projects/", "/plans/"]) {
      const i = normalized.indexOf(seg);
      if (i !== -1) return normalized.slice(i + 1);
    }
  } else if (toolId === "codex") {
    const i = normalized.indexOf("/sessions/");
    if (i !== -1) return normalized.slice(i + 1);
  } else if (toolId === "gemini") {
    const marker = "/.gemini/tmp/";
    const gi = normalized.lastIndexOf(marker);
    if (gi !== -1) return normalized.slice(gi + "/.gemini/".length);
    const i = normalized.lastIndexOf("/tmp/");
    if (i !== -1) return normalized.slice(i + 1);
  } else if (toolId === "copilot") {
    const i = normalized.indexOf("/session-state/");
    if (i !== -1) return normalized.slice(i + 1);
  } else if (toolId === "obsidian") {
    for (const dir of extraDirs) {
      const d = dir.replace(/\\/g, "/");
      if (normalized.startsWith(d)) return normalized.slice(d.length).replace(/^\//, "");
    }
  }
  return basename(filePath);
}

/** Whether the file hasn't been written to for PARTIAL_LINE_QUIET_MS. */
async function isQuiet(handle: Awaited<ReturnType<typeof open>>): Promise<boolean> {
  return Date.now() - (await handle.stat()).mtimeMs >= PARTIAL_LINE_QUIET_MS;
}

/** The first lines of a log, whole lines only. */
async function readHead(handle: Awaited<ReturnType<typeof open>>): Promise<string[]> {
  const buf = Buffer.alloc(HEAD_BYTES);
  const { bytesRead } = await handle.read(buf, 0, HEAD_BYTES, 0);
  let text = buf.subarray(0, bytesRead).toString("utf8");
  if (bytesRead === HEAD_BYTES) {
    const nl = text.lastIndexOf("\n");
    if (nl > 0) text = text.slice(0, nl);
  }
  return text.trim() ? cleanLines(text) : [];
}

/** Lines of a slice, giant lines shrunk to MAX_LINE. */
export function cleanLines(raw: string): string[] {
  const out: string[] = [];
  for (let line of raw.split("\n")) {
    if (!line) continue;
    if (line.length > MAX_LINE) line = shrinkLine(line);
    out.push(line);
  }
  return out;
}

/**
 * A line over MAX_LINE, still one JSON object: its long strings (base64 images, file dumps) are cut
 * down until it fits, so the server still parses the message and keeps the text around them. Cutting
 * the raw line into head and tail left neither part parseable and the whole message, the user's own
 * words included, was dropped. Only a line that isn't JSON still gets that.
 *
 * What the user wrote is kept whole, up to USER_TEXT_MAX (a 630k-character prompt was cut to 16K):
 * it is what memento learns from, and it was typed or pasted once, not generated. The line runs past
 * MAX_LINE by as much (the entry proxy takes 50 MB a request).
 */
function shrinkLine(line: string): string {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    value = undefined;
  }
  if (value !== undefined && typeof value === "object" && value !== null) {
    const keep = userTexts(value);
    let budget = MAX_LINE;
    for (const [holder, keys] of keep) {
      for (const k of keys) {
        const s = (holder as Record<string | number, unknown>)[k];
        if (typeof s === "string") budget += JSON.stringify(s.length > USER_TEXT_MAX ? cut(s, USER_TEXT_MAX) : s).length;
      }
    }
    for (const limit of [16 * 1024, 4 * 1024, 1024, 256]) {
      const out = JSON.stringify(shrinkStrings(value, limit, keep));
      if (out.length <= budget) return out;
    }
  }
  return `${line.slice(0, 64 * 1024)}\n...[TRUNCATED: line exceeded 128KB limit]...\n${line.slice(-32 * 1024)}`;
}

type Kept = Map<object, Set<string | number>>;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Where a log line holds text the user wrote, as (object, key) pairs: the prompt of Claude Code and
 * WorkBuddy (a string, or the text parts of a list; tool results come back as "user" lines too and
 * aren't kept), and of Codex (event_msg user_message, response_item message of role user).
 */
export function userTexts(v: unknown): Kept {
  const keep: Kept = new Map();
  const add = (o: object, k: string | number) => {
    let keys = keep.get(o);
    if (!keys) keep.set(o, (keys = new Set()));
    keys.add(k);
  };
  const parts = (content: unknown, kind: string) => {
    if (typeof content === "string") return true;
    if (!Array.isArray(content)) return false;
    for (const part of content) if (isObj(part) && part.type === kind && typeof part.text === "string") add(part, "text");
    return false;
  };
  if (!isObj(v)) return keep;
  const payload = v.payload;
  if (v.type === "user" && isObj(v.message)) {
    if (parts(v.message.content, "text")) add(v.message, "content");
  } else if (v.type === "event_msg" && isObj(payload) && payload.type === "user_message") {
    if (typeof payload.message === "string") add(payload, "message");
  } else if (v.type === "response_item" && isObj(payload) && payload.type === "message" && payload.role === "user") {
    if (parts(payload.content, "input_text")) add(payload, "content");
  } else if (v.role === "user" && parts(v.content, "text")) {
    add(v, "content");
  }
  return keep;
}

function cut(v: string, limit: number): string {
  const head = Math.floor(limit * 0.75);
  const tail = Math.floor(limit * 0.2);
  return `${v.slice(0, head)}…[已截断 ${v.length - head - tail} 字]…${v.slice(v.length - tail)}`;
}

function shrinkStrings(v: unknown, limit: number, keep?: Kept): unknown {
  if (typeof v === "string") return v.length <= limit ? v : cut(v, limit);
  const kept = v && typeof v === "object" ? keep?.get(v) : undefined;
  const child = (k: string | number, x: unknown) =>
    kept?.has(k) && typeof x === "string" ? (x.length > USER_TEXT_MAX ? cut(x, USER_TEXT_MAX) : x) : shrinkStrings(x, limit, keep);
  if (Array.isArray(v)) return v.map((x, i) => child(i, x));
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) o[k] = child(k, x);
    return o;
  }
  return v;
}

/**
 * The line that starts at `offset` and runs past a batch, read to its newline (or with `toEof` to the
 * end of the file, for a last line that is final without one): `bytes` to parse, `consumed` to move
 * the offset by. null while its end isn't written yet. Past MAX_WHOLE_LINE only its head and tail are
 * kept (the line still counts whole for the offset).
 */
async function readLongLine(
  handle: Awaited<ReturnType<typeof open>>,
  offset: number,
  size: number,
  toEof = false,
): Promise<{ bytes: Buffer; consumed: number } | null> {
  const chunks: Buffer[] = [];
  let kept = 0;
  let pos = offset;
  let tail: Buffer = Buffer.alloc(0);
  while (pos < size) {
    const buf = Buffer.alloc(Math.min(4 * MAX_BATCH, size - pos));
    const { bytesRead } = await handle.read(buf, 0, buf.length, pos);
    if (!bytesRead) break;
    const part = buf.subarray(0, bytesRead);
    const nl = part.indexOf(10);
    const piece = nl === -1 ? part : part.subarray(0, nl + 1);
    if (kept + piece.length <= MAX_WHOLE_LINE) {
      chunks.push(piece);
      kept += piece.length;
    } else {
      tail = Buffer.concat([tail, piece]).subarray(-32 * 1024);
    }
    pos += piece.length;
    if (nl !== -1) break;
  }
  const ended = chunks.length > 0 && (chunks[chunks.length - 1]!.at(-1) === 10 || tail.at(-1) === 10);
  if (!ended && !(toEof && pos > offset)) return null;
  const bytes = tail.length ? Buffer.concat([chunks[0]!.subarray(0, MAX_LINE), Buffer.from("\n"), tail]) : Buffer.concat(chunks);
  return { bytes, consumed: pos - offset };
}

/**
 * Files of the agents themselves (Antigravity's brain, step outputs, logs): a path in there is
 * never a project, though sessions mention them all the time.
 */
export function isAgentInternalPath(path: string): boolean {
  const p = path.replace(/\\/g, "/").toLowerCase();
  return /\/\.(gemini|antigravity|claude|codex|codebuddy|workbuddy|memento|cursor|copilot|kiro)(\/|$)/.test(p) || p.includes("/.system_generated/");
}

/** A workspace path quoted in a transcript, cut where the quoting ends (a JSON string keeps going). */
function quotedPath(raw: string): string {
  return raw
    .split(/(?<!\\)\\[nrt]|["\r\n]/)[0]!
    .replace(/\\\\/g, "\\")
    .trim()
    .replace(/[\\/]+$/, "");
}

/**
 * Session id, title and project a slice of a session log belongs to. The title comes from the slice
 * (the latest one wins); the project from `head`, the start of the whole log, so the session stays in
 * the folder it was started in: the agent changing directory later (cd server) used to move it.
 */
export function sessionMetadata(
  filePath: string,
  toolId: string,
  relPath: string,
  lines: string[],
  home = homeDir(),
  head: string[] = lines,
): Record<string, unknown> {
  let sessionId = basename(filePath, extname(filePath));
  let title: string | undefined;
  let cwd: string | undefined;
  let project: string | undefined;
  let parentSessionId: string | undefined;
  let subagentName: string | undefined;
  const setProject = (candidate: string) => {
    if (!candidate || /["\r\n]/.test(candidate) || isAgentInternalPath(candidate)) return false;
    const name = basename(candidate);
    if (!isInvalidProjectName(name)) {
      cwd = candidate;
      project = name;
      return true;
    }
    return false;
  };

  if (toolId === "antigravity") {
    const brain = /[/\\]brain[/\\]([^/\\]+)[/\\]/.exec(filePath);
    if (brain) sessionId = brain[1]!;

    // 1. Direct from official SQLite conversation_summaries.db
    const summary = getAntigravitySessionInfo(sessionId, home);
    if (summary) {
      if (summary.title && !isJunkAntigravityTitle(summary.title, sessionId)) {
        title = summary.title;
      }
      if (summary.workspacePath) setProject(cleanPath(summary.workspacePath));
      if (summary.parentConversationId && summary.parentConversationId !== sessionId) {
        parentSessionId = summary.parentConversationId;
      }
      if (summary.agentName) subagentName = summary.agentName;
    }

    // 2. Legacy fallbacks
    if (!title) {
      try {
        const ann = readFileSync(join(home, ".gemini", "antigravity", "annotations", `${sessionId}.pbtxt`), "utf8");
        const t = /title:\s*"([^"]+)"/.exec(ann)?.[1]?.trim();
        if (t && !t.endsWith(".pbtxt") && !isJunkAntigravityTitle(t, sessionId)) {
          title = t;
        }
      } catch (err) {
        logDaemonDiagIfUnexpected("watcher.readAntigravityAnnotation", err, { sessionId });
      }
    }

    // 3. Auto-heal: If title is still missing or junk, extract from transcript and auto write back to Antigravity
    if (!title && sessionId) {
      const healed = healAntigravitySession(sessionId, lines.length ? lines : filePath, undefined, home);
      if (healed) title = healed;
    }

    if (!cwd) {
      for (const subdir of ["antigravity", "antigravity-cli"] as const) {
        const dbPath = join(home, ".gemini", subdir, "conversations", `${sessionId}.db`);
        if (!existsSync(dbPath)) continue;
        // Read trajectory_metadata_blob via SQLite first instead of slurping an entire multi-MB .db file into UTF-8.
        let haystack = "";
        const metaRows = sqliteRows(dbPath, "SELECT data FROM trajectory_metadata_blob LIMIT 4");
        if (metaRows && metaRows.length > 0) {
          haystack = metaRows
            .map((r) => {
              const v = r[0];
              if (v instanceof Uint8Array) return Buffer.from(v).toString("utf8");
              return typeof v === "string" ? v : "";
            })
            .join("\n");
        }
        if (!haystack) {
          let fd: number | undefined;
          try {
            fd = openSync(dbPath, "r");
            const buf = Buffer.alloc(CONVERSATION_DB_HEAD_BYTES);
            const n = readSync(fd, buf, 0, CONVERSATION_DB_HEAD_BYTES, 0);
            if (n > 0) haystack = buf.subarray(0, n).toString("utf8");
          } catch (err) {
            logDaemonDiagIfUnexpected("watcher.readConversationPbHead", err, { file: filePath });
          } finally {
            if (fd !== undefined) {
              try {
                closeSync(fd);
              } catch (closeErr) {
                logDaemonDiagIfUnexpected("watcher.closeConversationPbFd", closeErr);
              }
            }
          }
        }
        if (haystack) {
          // The first folder it mentions outside Antigravity's own files: the db also names files the agent
          // wrote (brain/<id>/.system_generated/steps/2/output.txt became a project "output.txt")
          for (const ws of haystack.matchAll(/file:\/\/(\/[a-zA-Z]:\/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*|\/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*)/g)) {
            let raw = ws[1]!;
            if (/^\/[a-zA-Z]:/.test(raw)) raw = raw.slice(1);
            const candidate = cleanPath(raw);
            if (/\.[a-zA-Z0-9]{1,8}$/.test(basename(candidate))) continue; // a file, not a workspace
            if (setProject(candidate)) break;
          }
          if (cwd) break;
        }
      }
    }
  }

  if (toolId === "claude_code" || toolId === "workbuddy") {
    const parts = relPath.split("/");
    if (parts.length >= 2 && parts[0] === "projects") {
      const [name, realPath] = decodeClaudeDir(parts[1]!);
      cwd = cleanPath(realPath);
      if (!isInvalidProjectName(name)) project = name;
    }
    for (const line of head.slice(0, 10)) {
      if (!line.includes('"cwd"')) continue;
      try {
        const obj = JSON.parse(line) as { cwd?: unknown };
        if (typeof obj.cwd === "string" && obj.cwd.trim()) {
          setProject(cleanPath(obj.cwd));
          break;
        }
      } catch (err) {
        logDaemonDiagIfUnexpected("watcher.parseCwdLine", err, undefined, { ignoreSyntaxError: true });
      }
    }
    if (toolId === "workbuddy" && cwd && /[/\\]WorkBuddy[/\\]\d{4}[-_]?\d{2}/i.test(cwd)) {
      cwd = dirname(cwd);
      project = "WorkBuddy";
    }
    const extractedTitle = extractSliceTitle(lines);
    if (extractedTitle) title = extractedTitle;
    if (!title && toolId === "workbuddy") {
      for (const line of lines) {
        if (!line.includes("<user_query>")) continue;
        const m = /<user_query>([\s\S]*?)<\/user_query>/.exec(line);
        if (m?.[1]) {
          const firstLine = m[1].replace(/\\n/g, "\n").trim().split("\n")[0]?.trim();
          if (firstLine) {
            title = firstLine.slice(0, 60);
            break;
          }
        }
      }
    }
    if (toolId === "workbuddy" && sessionId) {
      const nativeTitle = readWorkbuddyNativeTitle(sessionId, home);
      if (nativeTitle) title = nativeTitle;
    }
  }

  if (toolId === "cursor") {
    const normalized = filePath.replace(/\\/g, "/");
    const mSid = /\/agent-transcripts\/([^/]+)\//.exec(normalized);
    if (mSid?.[1]) sessionId = mSid[1];
    const parts = relPath.split("/");
    if (parts.length >= 2 && parts[0] === "projects") {
      const [name, realPath] = decodeClaudeDir(parts[1]!);
      if (realPath) setProject(cleanPath(realPath));
      if (!project && !isInvalidProjectName(name)) project = name;
    }
    for (const line of lines) {
      if (!line.includes("<user_query>")) continue;
      const m = /<user_query>([\s\S]*?)<\/user_query>/.exec(line);
      if (m?.[1]) {
        const firstLine = m[1].replace(/\\n/g, "\n").trim().split("\n")[0]?.trim();
        if (firstLine) {
          title = firstLine.slice(0, 60);
          break;
        }
      }
    }
  }

  if (toolId === "gemini") {
    const rootPath = readGeminiProjectRoot(filePath);
    if (rootPath) setProject(cleanPath(rootPath));
    for (const line of head.slice(0, 5)) {
      if (!line.trim().startsWith("{")) continue;
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        if (typeof obj.sessionId === "string" && obj.sessionId.trim()) {
          sessionId = obj.sessionId.trim();
        }
        const setObj = obj.$set && typeof obj.$set === "object" ? (obj.$set as Record<string, unknown>) : null;
        const msgList = Array.isArray(obj.messages) ? obj.messages : Array.isArray(setObj?.messages) ? setObj.messages : [];
        if (!title && msgList.length) {
          for (const m of msgList) {
            if (!m || typeof m !== "object") continue;
            const rec = m as Record<string, unknown>;
            if (rec.type !== "user" && rec.role !== "user") continue;
            const rawText = Array.isArray(rec.content)
              ? rec.content
                  .map((p) => (p && typeof p === "object" && typeof (p as Record<string, unknown>).text === "string" ? String((p as Record<string, unknown>).text) : ""))
                  .join("\n")
              : String(rec.content ?? "");
            const cleaned = rawText.replace(/<session_context>[\s\S]*?<\/session_context>/gi, "").trim();
            const firstLine = cleaned.split("\n")[0]?.trim();
            if (firstLine) {
              title = firstLine.slice(0, 60);
              break;
            }
          }
        }
      } catch (err) {
        logDaemonDiagIfUnexpected("watcher.parseGeminiHead", err, undefined, { ignoreSyntaxError: true });
      }
    }
  }

  if (toolId === "copilot") {
    const normalized = filePath.replace(/\\/g, "/");
    const mSid = /\/session-state\/([^/]+)\/events\.jsonl$/i.exec(normalized);
    if (mSid?.[1]) sessionId = mSid[1];
    const wsCwd = readCopilotWorkspaceCwd(filePath);
    if (wsCwd) setProject(cleanPath(wsCwd));
    for (const line of head.slice(0, 20)) {
      if (!line.trim().startsWith("{")) continue;
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        const data = obj.data && typeof obj.data === "object" ? (obj.data as Record<string, unknown>) : {};
        if (obj.type === "session.start") {
          const ctx = data.context && typeof data.context === "object" ? (data.context as Record<string, unknown>) : {};
          const rawSid = data.sessionId ?? data.session_id;
          if (typeof rawSid === "string" && rawSid.trim()) sessionId = rawSid.trim();
          const rawCwd = data.cwd ?? ctx.cwd ?? ctx.gitRoot;
          if (!cwd && typeof rawCwd === "string" && rawCwd.trim()) setProject(cleanPath(rawCwd));
        } else if (!title && obj.type === "user.message") {
          const text = String(data.content ?? data.message ?? "").trim().split("\n")[0]?.trim();
          if (text) title = text.slice(0, 60);
        }
      } catch (err) {
        logDaemonDiagIfUnexpected("watcher.parseCopilotHead", err, undefined, { ignoreSyntaxError: true });
      }
    }
  }

  if (head.length) {
    // Codex puts the working directory and subagent lineage in its session_meta line.
    try {
      const first = JSON.parse(head[0]!) as {
        type?: unknown;
        payload?: {
          id?: unknown;
          cwd?: unknown;
          parent_thread_id?: unknown;
          agent_nickname?: unknown;
          agent_role?: unknown;
          source?: { subagent?: { thread_spawn?: { parent_thread_id?: unknown; agent_nickname?: unknown; agent_role?: unknown } } };
        };
      };
      const payload = first?.payload;
      if (payload?.cwd != null) {
        const c = cleanPath(String(payload.cwd));
        if (c) {
          cwd = c;
          const name = basename(c);
          if (!isInvalidProjectName(name)) project = name;
        }
      }
      if (toolId === "codex" && first?.type === "session_meta" && payload) {
        const ownId = typeof payload.id === "string" ? payload.id.trim() : "";
        const spawn = payload.source && typeof payload.source === "object" ? payload.source.subagent?.thread_spawn : undefined;
        const parentCand =
          (typeof payload.parent_thread_id === "string" && payload.parent_thread_id.trim()) ||
          (typeof spawn?.parent_thread_id === "string" && spawn.parent_thread_id.trim()) ||
          "";
        if (parentCand && parentCand !== ownId) {
          parentSessionId = parentCand;
        }
        const nick =
          (typeof payload.agent_nickname === "string" && payload.agent_nickname.trim()) ||
          (typeof spawn?.agent_nickname === "string" && spawn.agent_nickname.trim()) ||
          (typeof payload.agent_role === "string" && payload.agent_role.trim()) ||
          (typeof spawn?.agent_role === "string" && spawn.agent_role.trim()) ||
          "";
        if (nick) subagentName = nick;
        const codexSid = ownId || sessionId;
        if (codexSid) {
          const nativeTitle = readCodexNativeTitle(codexSid, home);
          if (nativeTitle) title = nativeTitle;
        }
      }
    } catch (err) {
      logDaemonDiagIfUnexpected("watcher.parseCodexSessionMeta", err, undefined, { ignoreSyntaxError: true });
    }
    if (cwd === undefined && toolId === "antigravity") {
      const top = head.slice(0, 50).join("\n");
      // Inside a JSON string the line breaks are "\\n": the path ends there, not at the end of the line
      const user = /Active Workspaces:\s*(?:\\n|\n)\s*-\s*((?:[a-zA-Z]:[/\\]|\/)[^\r\n]+)/.exec(top)
        ?? /Command Working Directory:\s*((?:[a-zA-Z]:[/\\]|\/)[^\r\n]+)/.exec(top)
        ?? /<user_information>[\s\S]*?((?:[a-zA-Z]:[/\\]|\/)[a-zA-Z0-9_.-]+(?:[/\\][a-zA-Z0-9_.-]+)*)\s*->/.exec(top);
      if (user) setProject(cleanPath(quotedPath(user[1]!)));
      if (cwd === undefined) {
        const m = /"(?:[Cc]wd|DirectoryPath|AbsolutePath)"\s*:\s*"?\\?"?((?:[a-zA-Z]:[/\\]|\/)[a-zA-Z0-9_.-]+(?:[/\\][a-zA-Z0-9_.-]+)*)/.exec(top);
        if (m) {
          let cand = cleanPath(m[1]!);
          if (/\.(md|json|py|ts|dart)$/.test(cand)) cand = dirname(cand);
          if (!cand.includes(".gemini")) setProject(cand);
        }
      }
    }
  }

  return {
    session_id: sessionId,
    ...(title ? { title } : {}),
    ...(cwd !== undefined ? { project_path: cwd } : {}),
    ...(project !== undefined ? { project_hash: project } : {}),
    ...(parentSessionId ? { parent_session_id: parentSessionId, is_subagent: true } : {}),
    ...(subagentName ? { subagent_name: subagentName } : {}),
  };
}

/** How collection is going on this device: sent with the heartbeat, shown on the devices page. */
export interface CollectStats {
  /** Session logs with an offset */
  files: number;
  /** Files waiting to go up: changed just now, and found by a scan / resync */
  queued: number;
  urgent: number;
  /** Files whose last upload failed */
  failing: number;
  backoff_until: string | null;
  /** Since the collector started */
  uploads: number;
  bytes: number;
  /** Slices the server said didn't follow its copy (and where to go on from) */
  conflicts: number;
  /** Logs set to where the server's copy ends by a reconcile */
  reconciled: number;
  /** Logs sent again from the start on the server's request */
  resent: number;
  last_upload_at: string | null;
  last_reconcile_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
  started_at: string;
}

/**
 * Watches the tools' session directories and uploads what changes. Session logs
 * (.jsonl) go up incrementally from a saved byte offset, in slices that end on a
 * line boundary, so logs of any size sync without re-sending what the server has.
 * Each slice says where it starts and ends: the server stores it once and in order, and when it
 * doesn't follow the server's copy (a retry whose first try went in, an offset saved before a commit
 * that failed) says where the next one has to start. Offsets live in ~/.memento/offsets.json, written
 * whole or not at all; a daily reconcile checks them against the server. Other files go up whole when
 * their modification time changes; the times sent are kept in ~/.memento/synced-mtimes.json, so a
 * restart doesn't send them all again (on 2026-10-28 each restart of a Windows collector sent its 1,600 again).
 *
 * Files that just changed go before the ones a scan or resync found, so a backlog doesn't hold up
 * what's being written now.
 */
export class FileWatcher {
  private readonly offsets = new Map<string, number>();
  private readonly mtimes = new Map<string, number>();
  private readonly failures = new Map<string, number>();
  /** When a file the server turned down may go again */
  private readonly retryAt = new Map<string, number>();
  private readonly debounce = new Map<string, NodeJS.Timeout>();
  private readonly lastUpload = new Map<string, number>();
  /** Files that just changed */
  private readonly urgent: [string, string][] = [];
  /** Files a scan, resync or reconcile found */
  private readonly queue: [string, string][] = [];
  private readonly queued = new Set<string>();
  private backoffUntil = 0;
  private retryableFailures = 0;
  private reconcileTimer: NodeJS.Timeout | undefined;
  private reconcileInterval: NodeJS.Timeout | undefined;
  private readonly counters = { uploads: 0, bytes: 0, conflicts: 0, reconciled: 0, resent: 0 };
  private lastUploadAt: number | null = null;
  private lastReconcileAt: number | null = null;
  private lastError: { message: string; at: number } | null = null;
  private readonly startedAt = Date.now();
  private readonly watchers: FSWatcher[] = [];
  private readonly sqliteTargets = new Map<string, "opencode" | "kiro">();
  private readonly sqliteSynced = new Map<string, string>();
  private sqliteSyncedLoaded = false;
  private sqliteSyncedDirty = false;
  /** Last observed `(mtimeMs, size)` signature of `<db>` + `<db>-wal` so unchanged DBs skip full SQLite scans. */
  private readonly sqliteDbSignatures = new Map<string, string>();
  private readonly sqliteDebounce = new Map<string, NodeJS.Timeout>();
  private lastAntigravityHealSig = "";
  private readonly watchLimitWarned = new Set<string>();
  private readonly degradedDirs = new Set<string>();
  private toolsSnapshot: Record<string, DiscoveredTool> = {};
  private readonly nativeTitleDirs = new Set<string>();
  private readonly nativeTitles = new Map<string, string>();
  private nativeTitlesInitialized = false;
  private nativeTitleTimer: NodeJS.Timeout | undefined;
  private lastNativeTitleSig = "";
  private nativeTitlesFlushing: Promise<void> = Promise.resolve();
  /** Last observed (mtimeMs, size) per scanned watched file so periodic rescans skip unchanged files without re-queuing. */
  private readonly scannedStats = new Map<string, { mtimeMs: number; size: number }>();
  /** Per-target-dir set of watched files from the last scan, used to prune deleted/unwatched keys from `scannedStats`. */
  private readonly scannedByDir = new Map<string, Set<string>>();
  private rescan: NodeJS.Timeout | undefined;
  private saveOffsetsTimer: NodeJS.Timeout | undefined;
  private offsetsDirty = false;
  private targets = new Map<string, string>();
  private processing = false;
  private disposed = false;
  private readonly offsetsPath: string;
  private readonly mtimesPath: string;
  private readonly sqliteSyncedPath: string;
  private readonly nativeTitlesPath: string;
  private mtimesDirty = false;
  private flushing: Promise<void> = Promise.resolve();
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
    this.offsetsPath = join(home, ".memento", "offsets.json");
    this.mtimesPath = join(home, ".memento", "synced-mtimes.json");
    this.sqliteSyncedPath = join(home, ".memento", "sqlite-synced.json");
    this.nativeTitlesPath = join(home, ".memento", "native-titles.json");
  }

  async start(tools: Record<string, DiscoveredTool>): Promise<void> {
    this.toolsSnapshot = tools;
    const hadOffsets = await this.loadOffsets();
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
      void this.scan(dir, toolId);
    }
    this.ensureSqliteAcpWatchers();
    this.ensureNativeTitleWatchers();
    void this.syncNativeTitles().catch(() => {});
    this.maybeHealAntigravity();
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
    for (const [dir, toolId] of this.targets) void this.scan(dir, toolId);
    this.ensureSqliteAcpWatchers();
    for (const [dbPath, toolId] of this.sqliteTargets) void this.syncSqliteAcp(toolId, dbPath);
    this.ensureNativeTitleWatchers();
    const titleSig = this.nativeTitleStoreSignature();
    if (!this.nativeTitlesInitialized || titleSig !== this.lastNativeTitleSig) {
      void this.syncNativeTitles().catch(() => {});
    }
    this.maybeHealAntigravity();
  }

  /** Forget what was uploaded and send everything again (the server's "resync" command). */
  async resync(): Promise<void> {
    this.offsets.clear();
    this.mtimes.clear();
    this.scannedStats.clear();
    this.scannedByDir.clear();
    this.sqliteDbSignatures.clear();
    this.sqliteSynced.clear();
    this.sqliteSyncedLoaded = true;
    this.sqliteSyncedDirty = true;
    this.lastAntigravityHealSig = "";
    this.mtimesDirty = true;
    this.offsetsDirty = true;
    this.failures.clear();
    this.retryAt.clear();
    await this.saveOffsets(true);
    this.log("Resync: re-uploading all watched files");
    for (const [dir, toolId] of this.targets) void this.scan(dir, toolId);
    for (const [dbPath, toolId] of this.sqliteTargets) void this.syncSqliteAcp(toolId, dbPath, { force: true });
    this.maybeHealAntigravity(true);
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
      for (const file of await this.listLogs(dir, toolId)) {
        if (!wanted.has(`${toolId}\u0000${relativePathFor(file, toolId, this.config.extraWatchDirs)}`)) continue;
        this.offsets.set(file, 0);
        this.offsetsDirty = true;
        this.scannedStats.delete(file);
        this.failures.delete(file);
        this.retryAt.delete(file);
        this.enqueue(file, toolId);
        found++;
      }
    }
    this.counters.resent += found;
    await this.saveOffsets(true);
    this.log(`Sending ${found} of ${files.length} logs again from the start, as the server asked`);
    return found;
  }

  /**
   * Check the offsets of these logs (default: all with one) against where the server's copy ends, and
   * go on from there where they differ: a slice whose commit failed after the offset was saved, an
   * offsets file lost. Nothing changes for a log uploaded meanwhile (its upload sorts it out itself)
   * or when the server can't tell.
   */
  async reconcile(files?: string[]): Promise<number> {
    if (this.disposed) return 0;
    const items: { file: string; toolId: string; relativePath: string; offset: number }[] = [];
    const byKey = new Map<string, string | null>();
    for (const file of files ?? [...this.offsets.keys()]) {
      const toolId = this.toolOf(file);
      if (!toolId || !isJsonl(file)) continue;
      const relativePath = relativePathFor(file, toolId, this.config.extraWatchDirs);
      const key = `${toolId}\u0000${relativePath}`;
      byKey.set(key, byKey.has(key) ? null : file); // two files under one name: neither is touched
      items.push({ file, toolId, relativePath, offset: this.offsets.get(file) ?? 0 });
    }
    let changed = 0;
    for (let i = 0; i < items.length && !this.disposed; i += RECONCILE_BATCH) {
      const batch = items.slice(i, i + RECONCILE_BATCH);
      const diffs = await this.ingest.reconcile(batch.map(({ toolId, relativePath, offset }) => ({ tool: toolId, relativePath, offset })));
      if (!diffs) return changed; // a server from before reconcile, or unreachable: next time
      const sent = new Map(batch.map((b) => [b.file, b.offset]));
      for (const d of diffs) {
        const file = byKey.get(`${d.tool}\u0000${d.relativePath}`);
        if (!file || (this.offsets.get(file) ?? 0) !== sent.get(file)) continue;
        let size = 0;
        try {
          size = (await stat(file)).size;
        } catch {
          continue;
        }
        const next = d.expectedOffset > size ? 0 : d.expectedOffset;
        this.log(`Reconcile: ${d.relativePath} goes on from ${next} (offset here ${sent.get(file)}, server's copy ends at ${d.expectedOffset})`);
        this.offsets.set(file, next);
        this.offsetsDirty = true;
        this.scannedStats.delete(file);
        this.enqueue(file, d.tool);
        changed++;
      }
    }
    this.lastReconcileAt = Date.now();
    this.counters.reconciled += changed;
    if (changed) await this.saveOffsets(true);
    return changed;
  }

  stats(): CollectStats {
    const iso = (t: number | null | undefined) => (t ? new Date(t).toISOString() : null);
    return {
      files: this.offsets.size,
      queued: this.urgent.length + this.queue.length,
      urgent: this.urgent.length,
      failing: this.failures.size,
      backoff_until: this.backoffUntil > Date.now() ? iso(this.backoffUntil) : null,
      ...this.counters,
      last_upload_at: iso(this.lastUploadAt),
      last_reconcile_at: iso(this.lastReconcileAt),
      last_error: this.lastError?.message.slice(0, 300) ?? null,
      last_error_at: iso(this.lastError?.at),
      started_at: new Date(this.startedAt).toISOString(),
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.rescan) clearInterval(this.rescan);
    if (this.reconcileTimer) clearTimeout(this.reconcileTimer);
    if (this.reconcileInterval) clearInterval(this.reconcileInterval);
    if (this.saveOffsetsTimer) {
      clearTimeout(this.saveOffsetsTimer);
      this.saveOffsetsTimer = undefined;
    }
    for (const t of this.debounce.values()) clearTimeout(t);
    for (const t of this.sqliteDebounce.values()) clearTimeout(t);
    if (this.nativeTitleTimer) clearTimeout(this.nativeTitleTimer);
    for (const w of this.watchers) w.close();
    this.queue.length = 0;
    this.urgent.length = 0;
    this.queued.clear();
    await this.saveOffsets(true);
    await this.nativeTitlesFlushing.catch(() => {});
  }

  /** Upload a changed file after it settles; a large one at most every LARGE_FILE_GAP_MS. */
  private schedule(file: string, toolId: string): void {
    const large = (this.offsets.get(file) ?? 0) >= LARGE_FILE_BYTES;
    const pending = this.debounce.get(file);
    if (pending && large) return; // already due: it reads up to the end when it runs
    clearTimeout(pending);
    const sinceLast = Date.now() - (this.lastUpload.get(file) ?? 0);
    const delay = large ? Math.max(DEBOUNCE_MS, LARGE_FILE_GAP_MS - sinceLast) : DEBOUNCE_MS;
    const timer = setTimeout(() => {
      this.debounce.delete(file);
      this.enqueue(file, toolId, true);
    }, delay);
    timer.unref?.();
    this.debounce.set(file, timer);
  }

  private ensureSqliteAcpWatchers(): void {
    const found: [string | null, "opencode" | "kiro"][] = [
      [findOpenCodeDb(this.home), "opencode"],
      [findKiroDb(this.home), "kiro"],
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
          if (name !== base && name !== `${base}-wal` && name !== `${base}-shm`) return;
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

  /** Lightweight `(mtimeMs, size)` signature of Antigravity summary DBs so idle rescans skip healing. */
  private antigravityDbSignature(): string {
    const candidates = [
      join(this.home, ".gemini", "antigravity", "conversation_summaries.db"),
      join(this.home, ".gemini", "antigravity", "conversation_summaries.db-wal"),
      join(this.home, ".gemini", "antigravity-cli", "conversation_summaries.db"),
      join(this.home, ".gemini", "antigravity-cli", "conversation_summaries.db-wal"),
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

  /** Runs Antigravity title healing only when the summary DB signature changed (or forced). */
  maybeHealAntigravity(force = false): boolean {
    if (this.disposed) return false;
    const sig = this.antigravityDbSignature();
    if (!sig) return false;
    if (!force && sig === this.lastAntigravityHealSig) return false;
    this.lastAntigravityHealSig = sig;
    void healAllAntigravitySessions(this.home)
      .then((healed) => {
        if (healed > 0) this.lastAntigravityHealSig = this.antigravityDbSignature();
      })
      .catch(() => {
        this.lastAntigravityHealSig = "";
      });
    return true;
  }

  /** Lightweight `(mtimeMs, size)` signature of a SQLite database and its `-wal` journal. */
  private sqliteFileSignature(dbPath: string): string {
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

  /** Reads changed sessions from a SQLite-backed ACP store (OpenCode / Kiro) and uploads normalized JSONL. */
  async syncSqliteAcp(toolId: "opencode" | "kiro", dbPath: string, opts?: { force?: boolean }): Promise<number> {
    if (this.disposed || !existsSync(dbPath)) return 0;
    await this.loadSqliteSynced();
    const sig = this.sqliteFileSignature(dbPath);
    if (!opts?.force && sig && this.sqliteDbSignatures.get(dbPath) === sig) {
      return 0;
    }
    const sessions = toolId === "opencode" ? readOpenCodeSessions(dbPath) : readKiroSessions(dbPath);
    let uploaded = 0;
    let failed = 0;
    for (const s of sessions) {
      if (this.disposed) break;
      const hash = contentHash(s.content);
      const key = `${toolId}:${s.sessionId}`;
      const stamp = `${s.updatedMs}:${hash}`;
      if (this.sqliteSynced.get(key) === stamp) continue;
      const size = Buffer.byteLength(s.content, "utf8");
      const result = await this.ingest.ingestDocument({
        toolId,
        category: "conversation",
        contentType: "jsonl",
        relativePath: s.relativePath,
        content: s.content,
        contentHash: hash,
        fileSize: size,
        offset: 0,
        endOffset: size,
        mode: "full",
        mtimeMs: s.updatedMs,
        metadata: {
          session_id: s.sessionId,
          ...(s.title ? { title: s.title } : {}),
          ...(s.cwd ? { project_path: s.cwd } : {}),
          ...(s.project ? { project_hash: s.project } : {}),
        },
      });
      if (result.ok) {
        this.sqliteSynced.set(key, stamp);
        this.sqliteSyncedDirty = true;
        this.uploaded(`${dbPath}#${s.sessionId}`, s.content.length);
        uploaded++;
      } else {
        failed++;
        this.failed(`${dbPath}#${s.sessionId}`, result, false);
      }
    }
    if (uploaded > 0) {
      void this.saveOffsets();
    }
    if (!this.disposed && failed === 0 && sig) {
      this.sqliteDbSignatures.set(dbPath, sig);
    } else if (failed > 0) {
      this.sqliteDbSignatures.delete(dbPath);
    }
    return uploaded;
  }

  private scheduleNativeTitleSync(): void {
    if (this.disposed) return;
    if (this.nativeTitleTimer) clearTimeout(this.nativeTitleTimer);
    this.nativeTitleTimer = setTimeout(() => {
      this.nativeTitleTimer = undefined;
      void this.syncNativeTitles().catch(() => {});
    }, DEBOUNCE_MS);
    this.nativeTitleTimer.unref?.();
  }

  /** Watches native metadata stores (Codex, WorkBuddy, Antigravity) so out-of-band Desktop renames sync in real time. */
  private ensureNativeTitleWatchers(): void {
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
    for (const spec of specs) {
      if (this.nativeTitleDirs.has(spec.dir) || !existsSync(spec.dir)) continue;
      this.nativeTitleDirs.add(spec.dir);
      try {
        const w = this.watchImpl(spec.dir, { persistent: false }, (_event, file) => {
          if (this.disposed || !file) return;
          if (!spec.match(file.toString())) return;
          this.scheduleNativeTitleSync();
        });
        w.on("error", (e) => {
          this.handleWatchError(spec.dir, e, w);
          this.scheduleNativeTitleSync();
        });
        this.watchers.push(w);
      } catch (e) {
        this.handleWatchError(spec.dir, e);
      }
    }
  }

  /** Lightweight mtime/size fingerprint of native title stores so idle rescans skip redundant SQLite scans. */
  private nativeTitleStoreSignature(): string {
    return nativeTitleStoreSignature(this.home);
  }

  /** Diffs Codex / WorkBuddy / Antigravity native session titles against the persisted baseline and pushes changes. */
  async syncNativeTitles(opts?: { initialPush?: boolean }): Promise<number> {
    if (this.disposed) return 0;
    this.lastNativeTitleSig = this.nativeTitleStoreSignature();
    const all = readAllNativeTitles(this.home, { force: true });
    if (!this.nativeTitlesInitialized) {
      this.nativeTitlesInitialized = true;
      let loaded = false;
      try {
        const raw = JSON.parse(await readFile(this.nativeTitlesPath, "utf8")) as Record<string, unknown>;
        for (const [k, v] of Object.entries(raw)) {
          if (typeof v === "string") this.nativeTitles.set(k, v);
        }
        loaded = true;
      } catch (err) {
        logDaemonDiagIfUnexpected("watcher.loadNativeTitles", err, { path: this.nativeTitlesPath });
      }
      if (!loaded && !opts?.initialPush) {
        for (const item of all) {
          this.nativeTitles.set(`${item.tool}:${item.session_id}`, item.title);
        }
        await this.persistNativeTitles();
        return 0;
      }
    }

    const changed: typeof all = [];
    for (const item of all) {
      const key = `${item.tool}:${item.session_id}`;
      if (this.nativeTitles.get(key) !== item.title) {
        changed.push(item);
      }
    }
    if (!changed.length) return 0;

    const ok = await this.ingest.syncSessionTitles(changed);
    if (!ok) return 0;
    for (const item of changed) {
      this.nativeTitles.set(`${item.tool}:${item.session_id}`, item.title);
    }
    await this.persistNativeTitles();
    return changed.length;
  }

  private persistNativeTitles(): Promise<void> {
    const run = this.nativeTitlesFlushing.then(async () => {
      try {
        await mkdir(dirname(this.nativeTitlesPath), { recursive: true });
        await writeWhole(this.nativeTitlesPath, JSON.stringify(Object.fromEntries(this.nativeTitles)));
      } catch (err) {
        logDaemonDiagIfUnexpected("watcher.saveNativeTitles", err, { path: this.nativeTitlesPath });
      }
    });
    this.nativeTitlesFlushing = run;
    return run;
  }

  get degradedWatchDirs(): readonly string[] {
    return [...this.degradedDirs];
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
        } catch (err) {
          logDaemonDiagIfUnexpected("watcher.closeFsWatcher", err);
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
        void this.scan(dir, toolId);
      });
      this.watchers.push(w);
    } catch (e) {
      this.handleWatchError(dir, e);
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
        if (unchanged && !this.failures.has(full)) {
          if (isJsonl(full) && this.offsets.get(full) === st.size) continue;
          if (!isJsonl(full) && this.mtimes.get(full) === st.mtimeMs) continue;
        }
        // Skip unchanged already-synced files on first scan after restart too
        if (!this.failures.has(full)) {
          if (isJsonl(full) && this.offsets.get(full) === st.size) {
            this.scannedStats.set(full, { mtimeMs: st.mtimeMs, size: st.size });
            continue;
          }
          if (!isJsonl(full) && this.mtimes.get(full) === st.mtimeMs) {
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
            if (!seen.has(oldFile)) this.scannedStats.delete(oldFile);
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

  /** Queue a file to go up; `urgent`: it just changed, so it goes before what a scan found. */
  private enqueue(file: string, toolId: string, urgent = false): void {
    if (this.disposed) return;
    if (this.queued.has(file)) {
      if (!urgent) return;
      const i = this.queue.findIndex(([f]) => f === file);
      if (i === -1) return; // already among the urgent ones
      this.queue.splice(i, 1);
    }
    this.queued.add(file);
    (urgent ? this.urgent : this.queue).push([file, toolId]);
    void this.process();
  }

  private async process(): Promise<void> {
    if (this.processing || this.disposed) return;
    this.processing = true;
    try {
      await sleep(0); // a scan enqueues its files in one go: let it finish, so they can go up together
      while (!this.disposed) {
        const wait = this.backoffUntil - Date.now();
        if (wait > 0) {
          await sleep(Math.min(wait, 1_000));
          continue;
        }
        const lane = this.urgent.length ? this.urgent : this.queue;
        if (!lane.length) break;
        const [file, toolId] = lane.shift()!;
        this.queued.delete(file);
        if ((this.retryAt.get(file) ?? 0) > Date.now()) continue; // the rescan brings it back once it may go
        let uploaded = false;
        try {
          uploaded = isJsonl(file)
            ? await this.syncFile(file, toolId, lane === this.queue)
            : await this.syncWholeFiles(this.takeWholeFiles([file, toolId], lane));
        } catch (e) {
          this.log(`Error syncing ${file}: ${e instanceof Error ? e.message : e}`);
        }
        if (uploaded && (this.urgent.length || this.queue.length)) await sleep(100);
      }
    } finally {
      this.processing = false;
    }
  }

  private uploaded(file: string, bytes: number): void {
    const now = Date.now();
    this.lastUpload.set(file, now);
    this.lastUploadAt = now;
    this.failures.delete(file);
    this.retryAt.delete(file);
    this.retryableFailures = 0;
    this.backoffUntil = 0;
    this.counters.uploads++;
    this.counters.bytes += bytes;
  }

  /**
   * An upload that failed: everything waits a while when it may pass, the file alone when it was
   * turned down. `wait: false` only counts it (one file of a batch the rest of which went in).
   */
  private failed(file: string, result: UploadResult, wait = true): number {
    const fails = (this.failures.get(file) ?? 0) + 1;
    this.failures.set(file, fails);
    this.lastError = { message: result.error ?? "upload failed", at: Date.now() };
    if (!wait) return fails;
    if (result.retryable !== false) {
      this.retryableFailures++;
      this.backoffUntil = Date.now() + Math.min(BACKOFF_MIN_MS * 2 ** (this.retryableFailures - 1), BACKOFF_MAX_MS);
    } else {
      this.retryAt.set(file, Date.now() + Math.min(FILE_BACKOFF_MIN_MS * 2 ** (fails - 1), FILE_BACKOFF_MAX_MS));
    }
    return fails;
  }

  /**
   * Sync one file now (also used by tests). `fromBacklog`: a scan or resync found it, so it stops
   * between slices once a file that just changed is waiting, and goes on before the rest of the
   * backlog (10-30: a Windows collector sending a 150 MB log again held its live sessions for hours).
   */
  async syncFile(file: string, toolId: string, fromBacklog = false): Promise<boolean> {
    if (!existsSync(file)) return false;
    if (!isJsonl(file)) return this.syncWholeFiles([[file, toolId]]);
    return this.syncJsonl(file, toolId, relativePathFor(file, toolId, this.config.extraWatchDirs), fromBacklog);
  }

  /** A file from the backlog that stopped for the urgent ones: first in the backlog again. */
  private resumeFirst(file: string, toolId: string): void {
    if (this.queued.has(file)) {
      const i = this.queue.findIndex(([f]) => f === file);
      if (i === -1) return; // it changed meanwhile: among the urgent ones
      this.queue.splice(i, 1);
    }
    this.queued.add(file);
    this.queue.unshift([file, toolId]);
  }

  /** `first` and up to a batch more of the queued files (in its lane) that go up whole. */
  private takeWholeFiles(first: [string, string], lane: [string, string][] = this.queue): [string, string][] {
    const group = [first];
    for (let i = 0; i < lane.length && group.length < WHOLE_BATCH_FILES; ) {
      const item = lane[i]!;
      if (isJsonl(item[0]) || (this.retryAt.get(item[0]) ?? 0) > Date.now()) {
        i++;
        continue;
      }
      lane.splice(i, 1);
      this.queued.delete(item[0]);
      group.push(item);
    }
    return group;
  }

  private async syncJsonl(file: string, toolId: string, relPath: string, fromBacklog = false): Promise<boolean> {
    // Where the server's copy ends: each slice starts here
    let offset = this.offsets.get(file) ?? 0;
    const { size: size0, mtimeMs } = await stat(file);
    if (size0 < offset) {
      this.log(`File shrunk (${size0} < ${offset}), starting over: ${relPath}`);
      offset = 0;
      this.offsets.set(file, 0);
    }
    if (size0 === offset) return false;

    let uploaded = false;
    let conflicts = 0;
    const handle = await open(file, "r");
    try {
      // Where reading goes on: past `offset` by lines with nothing to send, which go with the next slice
      let pos = offset;
      // Read the file head & resolve sessionMetadata (SQLite / annotations) once per syncJsonl invocation
      // instead of repeating it on every 512KB slice.
      let cachedHead: string[] | undefined;
      let baseMeta: Record<string, unknown> | undefined;
      while (!this.disposed) {
        const size = (await handle.stat()).size;
        if (size <= pos) break;
        const want = Math.min(MAX_BATCH, size - pos);
        const buf = Buffer.alloc(want);
        const { bytesRead } = await handle.read(buf, 0, want, pos);
        if (!bytesRead) break;
        // Whole lines only: half of a line goes up now and the rest with the next slice, neither half
        // parses, and the server loses that message for good
        let slice: Buffer = buf.subarray(0, bytesRead);
        let consumed = bytesRead;
        const reachesEnd = pos + bytesRead >= size;
        const nl = slice.lastIndexOf(10);
        if (nl === -1 && !reachesEnd) {
          // One line longer than a batch: read on to its end
          const long =
            (await readLongLine(handle, pos, size)) ??
            ((await isQuiet(handle)) ? await readLongLine(handle, pos, size, true) : null);
          if (!long) break; // its end isn't written yet
          slice = long.bytes;
          consumed = long.consumed;
        } else if (nl !== slice.length - 1) {
          // At the end of the file the last line may still be being written: it waits for its newline.
          // One that never gets it goes once the file is quiet (the rescan comes back for it).
          const lastLineFinal = reachesEnd && (await isQuiet(handle));
          if (!lastLineFinal) {
            if (nl === -1) break;
            slice = slice.subarray(0, nl + 1);
            consumed = slice.length;
          }
        }
        const raw = slice.toString("utf8");
        const lines = raw.trim() ? cleanLines(raw) : [];
        // A later slice still belongs to the folder the session was started in; read head at most once per sync
        if (!cachedHead) {
          cachedHead = pos > 0 ? await readHead(handle) : lines;
        }
        pos += consumed;
        if (!lines.length) continue;
        if (!baseMeta) {
          baseMeta = sessionMetadata(file, toolId, relPath, lines, this.home, cachedHead);
        } else if (toolId === "claude_code" || toolId === "workbuddy") {
          const sliceTitle = extractSliceTitle(lines);
          if (sliceTitle) baseMeta = { ...baseMeta, title: sliceTitle };
        }
        const batch = lines.join("\n");
        const mode = offset > 0 ? "delta" : "full";
        this.log(`Syncing ${relPath} (${toolId}) ${offset > 0 ? `delta: ${pos - offset}B at offset ${offset}` : `initial: ${pos}B`} (file size: ${size}B)`);
        const doc = {
          toolId,
          category: "conversation",
          contentType: "jsonl",
          relativePath: relPath,
          content: batch,
          contentHash: contentHash(batch),
          fileSize: size,
          offset,
          endOffset: pos,
          mode,
          mtimeMs,
          metadata: baseMeta,
        } as const;
        const result = await this.ingest.ingestDocument(doc);
        uploaded = true;
        if (result.ok) {
          this.uploaded(file, batch.length);
          // A retry whose first try went in, after which the server got more of the log: on from there
          if (result.nextOffset !== undefined && result.nextOffset > pos && result.nextOffset <= size) pos = result.nextOffset;
          offset = pos;
          this.offsets.set(file, offset);
          this.offsetsDirty = true;
          await this.saveOffsets(false);
        } else if (result.expectedOffset !== undefined) {
          // The slice doesn't follow the server's copy: on from where that ends (from the start when it
          // ends past this file, which must have been replaced)
          this.counters.conflicts++;
          const next = result.expectedOffset > size ? 0 : result.expectedOffset;
          this.log(`Server's copy of ${relPath} ends at ${result.expectedOffset}: going on from ${next} (offset was ${offset})`);
          offset = pos = next;
          this.offsets.set(file, offset);
          this.offsetsDirty = true;
          await this.saveOffsets(false);
          if (++conflicts >= 3) break; // something keeps moving it: the next scan comes back to it
          continue;
        } else {
          const fails = this.failed(file, result);
          this.log(`Upload failed for ${relPath} at offset ${offset} (attempt ${fails}), retaining offset to retry`);
          await this.saveOffsets(false);
          break;
        }
        if (pos >= size) break;
        if (fromBacklog && this.urgent.length) {
          this.resumeFirst(file, toolId);
          break;
        }
        await sleep(50);
      }
      if (this.offsetsDirty) await this.saveOffsets(false);
    } finally {
      await handle.close();
    }
    return uploaded;
  }

  /** Uploads the files that changed since they last went up, several to a request; whether any did. */
  private async syncWholeFiles(items: [string, string][]): Promise<boolean> {
    let group: { file: string; mtime: number; doc: IngestDocument }[] = [];
    let bytes = 0;
    let attempted = false;
    const flush = async () => {
      if (!group.length) return;
      const batch = group;
      group = [];
      bytes = 0;
      attempted = true;
      const results = batch.length === 1 ? [await this.ingest.ingestDocument(batch[0]!.doc)] : await this.ingest.ingestBatch(batch.map((g) => g.doc));
      // The server down or the request turned down: it waits once (the files alone, when turned
      // down). One file failing in a batch the rest of which went in goes with the next scan.
      const whole = results.every((r) => !r?.ok);
      let waited = false;
      batch.forEach((g, i) => {
        const r = results[i] ?? { ok: false, retryable: true };
        if (!r.ok) {
          const wait = whole && (r.retryable === false || !waited);
          waited ||= wait;
          this.failed(g.file, r, wait);
          return;
        }
        this.uploaded(g.file, g.doc.content.length);
        this.mtimes.set(g.file, g.mtime);
        this.mtimesDirty = true;
      });
    };
    for (const [file, toolId] of items) {
      if (this.disposed) break;
      let s: Awaited<ReturnType<typeof stat>>;
      let content: string;
      try {
        if (!existsSync(file)) continue;
        s = await stat(file);
        if (this.mtimes.get(file) === s.mtimeMs) continue;
        if (s.size > 20 * 1024 * 1024) {
          this.log(`Skipping ${file}: larger than 20MB (${s.size} bytes)`);
          continue;
        }
        content = await readFile(file, "utf8");
      } catch (e) {
        this.log(`Error syncing ${file}: ${e instanceof Error ? e.message : e}`); // the next scan tries it again
        continue;
      }
      const relPath = relativePathFor(file, toolId, this.config.extraWatchDirs);
      this.log(`Syncing updated file: ${relPath} (${toolId})`);
      const size = Buffer.byteLength(content);
      if (group.length && (group.length >= WHOLE_BATCH_FILES || bytes + size > WHOLE_BATCH_BYTES)) await flush();
      const wholeMeta = toolId === "gemini" ? sessionMetadata(file, toolId, relPath, [content], this.home, [content]) : undefined;
      group.push({
        file,
        mtime: s.mtimeMs,
        doc: {
          toolId,
          category: toolId === "obsidian" ? "notes" : "conversation",
          contentType: extname(file).replace(".", ""),
          relativePath: relPath,
          content,
          contentHash: contentHash(content),
          fileSize: s.size,
          mtimeMs: s.mtimeMs,
          mode: "full",
          offset: 0,
          ...(wholeMeta ? { metadata: wholeMeta } : {}),
        },
      });
      bytes += size;
    }
    await flush();
    if (attempted) await this.saveOffsets(false);
    return attempted;
  }

  /** Whether there were offsets to load (none: a first run, or the file was lost). */
  private async loadOffsets(): Promise<boolean> {
    let loaded = false;
    // The file itself, else what a write that never got renamed in left (written whole, see flushOffsets)
    for (const path of [this.offsetsPath, `${this.offsetsPath}.tmp`]) {
      try {
        const map = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
        this.offsets.clear();
        let pruned = 0;
        for (const [k, v] of Object.entries(map)) {
          if (typeof v !== "number") continue;
          if (!existsSync(k)) {
            pruned++;
            continue;
          }
          this.offsets.set(k, Math.trunc(v));
        }
        if (pruned > 0) this.offsetsDirty = true;
        loaded = true;
        break;
      } catch (err) {
        logDaemonDiagIfUnexpected("watcher.loadOffsets", err);
      }
    }
    try {
      const map = JSON.parse(await readFile(this.mtimesPath, "utf8")) as Record<string, unknown>;
      this.mtimes.clear();
      // A file since deleted is dropped (with the next save)
      for (const [k, v] of Object.entries(map)) if (typeof v === "number" && existsSync(k)) this.mtimes.set(k, v);
    } catch (err) {
      logDaemonDiagIfUnexpected("watcher.loadMtimes", err);
    }
    await this.loadSqliteSynced();
    return loaded;
  }

  private async loadSqliteSynced(): Promise<void> {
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

  private async saveOffsets(immediate = false): Promise<void> {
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
  private flushOffsets(): Promise<void> {
    const run = this.flushing.then(() => this.writeOffsets());
    this.flushing = run;
    return run;
  }

  private async writeOffsets(): Promise<void> {
    try {
      await mkdir(dirname(this.offsetsPath), { recursive: true });
      this.offsetsDirty = false;
      await writeWhole(this.offsetsPath, JSON.stringify(Object.fromEntries(this.offsets)));
      if (this.mtimesDirty) {
        this.mtimesDirty = false;
        await writeWhole(this.mtimesPath, JSON.stringify(Object.fromEntries(this.mtimes)));
      }
      if (this.sqliteSyncedDirty) {
        this.sqliteSyncedDirty = false;
        await writeWhole(this.sqliteSyncedPath, JSON.stringify(Object.fromEntries(this.sqliteSynced)));
      }
    } catch {
      this.offsetsDirty = true;
      this.mtimesDirty = true; // try again on the next slice
      if (this.sqliteSynced.size > 0) this.sqliteSyncedDirty = true;
    }
  }
}

const IGNORED_SCAN_DIRS = new Set([".git", "node_modules", "build", ".dart_tool", "__pycache__"]);

/**
 * Recursively collects watched files under `rootDir`, pruning ignored directories (`.git`, `node_modules`,
 * `.system_generated/steps`, `.system_generated/tasks`, etc.) and applying `isWatchedFile` BEFORE any `stat()`.
 */
async function walkWatchedFiles(
  rootDir: string,
  toolId: string,
  home: string,
  isDisposed: () => boolean,
): Promise<string[]> {
  const out: string[] = [];
  const isManagedWorkbuddyRoot = toolId === "workbuddy" && rootDir.replace(/\\/g, "/").includes("/.memento/workbuddy-cli/projects");
  const rootEntries = await readdir(rootDir, { withFileTypes: true });
  const stack: Array<{ dir: string; entries: Dirent[] }> = [{ dir: rootDir, entries: rootEntries }];
  while (stack.length) {
    if (isDisposed()) return out;
    const { dir: cur, entries } = stack.pop()!;
    const curNorm = cur.replace(/\\/g, "/");
    const inSysGen = curNorm.endsWith("/.system_generated") || curNorm.includes("/.system_generated/");
    for (const e of entries) {
      if (isDisposed()) return out;
      const name = e.name;
      const full = join(cur, name);
      if (e.isDirectory()) {
        if (IGNORED_SCAN_DIRS.has(name)) continue;
        if (name === ".memento" && !isManagedWorkbuddyRoot) continue;
        if (inSysGen && (name === "steps" || name === "tasks")) continue;
        let subEntries: Dirent[];
        try {
          subEntries = await readdir(full, { withFileTypes: true });
        } catch {
          continue;
        }
        stack.push({ dir: full, entries: subEntries });
      } else if (e.isFile()) {
        if (isWatchedFile(full, toolId, home)) out.push(full);
      }
    }
  }
  return out;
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

/** Fast in-memory check for updated custom/ai/summary titles inside a JSONL slice (strict JSON parsing for summary). */
export function extractSliceTitle(lines: string[]): string | undefined {
  let fallback: string | undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const hasCustom = line.includes('"customTitle"');
    const hasAi = !fallback && line.includes('"aiTitle"');
    const hasSummary = !fallback && line.includes('"summary"');
    if (!hasCustom && !hasAi && !hasSummary) continue;

    let obj: Record<string, unknown> | undefined;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (isObj(parsed)) obj = parsed;
    } catch (err) {
      logDaemonDiagIfUnexpected("watcher.extractSliceTitle.parseLine", err, undefined, { ignoreSyntaxError: true });
    }

    if (hasCustom) {
      let ct = "";
      if (obj && typeof obj.customTitle === "string" && (obj.type === undefined || obj.type === "custom-title")) {
        ct = obj.customTitle.trim();
      } else if (!obj) {
        const m = /"customTitle"\s*:\s*"((?:[^"\\]|\\.)+)"/.exec(line);
        if (m?.[1]) {
          try {
            ct = String(JSON.parse(`"${m[1]}"`)).trim();
          } catch {
            ct = m[1].trim();
          }
        }
      }
      if (ct && !ct.startsWith("Memento: ")) return ct.slice(0, 60);
    }

    if (hasAi && !fallback) {
      if (obj && typeof obj.aiTitle === "string" && (obj.type === undefined || obj.type === "ai-title")) {
        const t = obj.aiTitle.trim();
        if (t) fallback = t;
      }
    }

    if (hasSummary && !fallback) {
      if (obj && obj.type === "summary" && typeof obj.summary === "string") {
        const s = obj.summary.trim();
        if (s) fallback = s;
      }
    }
  }
  return fallback;
}

/**
 * Write a file whole or not at all: to a temporary file renamed over it. A crash while writing in place
 * left offsets.json cut short, and every log went up again from the start. Windows may refuse the
 * rename while something (an antivirus scan) has the file open: then it's written in place.
 */
async function writeWhole(path: string, data: string): Promise<void> {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, data);
  try {
    await rename(tmp, path);
  } catch {
    await writeFile(path, data);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
