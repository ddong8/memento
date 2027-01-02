import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

import { homeDir } from "./config.js";
import { logDaemonDiagIfUnexpected } from "./diag-log.js";
import { getAntigravityWorkspaces } from "./antigravity.js";
import {
  findKiroDb,
  findOpenCodeDb,
  readCopilotWorkspaceCwd,
  readGeminiProjectRoot,
  readKiroDirectories,
  readKiroSessions,
  readOpenCodeDirectories,
  readOpenCodeSessions,
} from "./acp-sync.js";
import { findAlmaDb, readAlmaDirectories } from "./alma-sync.js";
import {
  canDecompressZstd,
  decompressCodexZstd,
  readCodexGlobalStateWorkspaces,
  readCodexStateThreads,
} from "./codex-sqlite.js";
import { workbuddyCliDir } from "./workbuddy.js";

/** A project found inside an AI tool's data directory. */
export interface DiscoveredProject {
  name: string;
  path: string;
  sessionCount?: number;
  metadata?: Record<string, unknown>;
}

/** An installed AI tool (Claude Code, Codex, Antigravity, Obsidian, ...). */
export interface DiscoveredTool {
  id: string;
  name: string;
  root: string;
  projects: DiscoveredProject[];
  metadata?: Record<string, unknown>;
}

/** The shape the server's discovery report takes. */
export function toolReport(tool: DiscoveredTool): Record<string, unknown> {
  return {
    root: tool.root,
    projects: tool.projects.map((p) => ({ name: p.name, path: p.path, session_count: p.sessionCount ?? 0, ...p.metadata })),
    ...tool.metadata,
  };
}

export interface DiscoveryEnv {
  home: string;
  platform: NodeJS.Platform;
  appData?: string;
  xdgConfig?: string;
  /** Whether to scan common Windows drive workspace roots (C:\dev, D:\dev, ...); defaults to true only for the real user home. */
  scanSystemDrives?: boolean;
}

const defaultEnv = (): DiscoveryEnv => ({
  home: homeDir(),
  platform: process.platform,
  appData: process.env.APPDATA,
  xdgConfig: process.env.XDG_CONFIG_HOME,
});

/** Where an Electron / VS Code style app keeps its settings on this OS. */
function appSettingsDir(env: DiscoveryEnv, app: string): string | undefined {
  if (env.platform === "darwin") return join(env.home, "Library", "Application Support", app);
  if (env.platform === "win32") return join(env.appData ?? join(env.home, "AppData", "Roaming"), app);
  if (env.platform === "linux") return join(env.xdgConfig ?? join(env.home, ".config"), app);
  return undefined;
}

function stripQuotes(s: string): string {
  let str = s.trim();
  while (str && /^["'`]/.test(str)) str = str.slice(1).trim();
  while (str && /["'`]$/.test(str)) str = str.slice(0, -1).trim();
  return str;
}

export function cleanPath(path: string, platform: NodeJS.Platform = process.platform): string {
  let cleaned = stripQuotes(path);
  if (cleaned.startsWith("\\\\?\\")) cleaned = cleaned.slice(4);
  if (cleaned.startsWith("file://")) {
    try {
      cleaned = fileURLToPath(cleaned);
    } catch {
      cleaned = cleaned.replace(/^file:\/+/, "");
      if (platform !== "win32") cleaned = `/${cleaned}`;
    }
  }
  try {
    cleaned = decodeURIComponent(cleaned);
  } catch (err) {
    if (!(err instanceof URIError)) logDaemonDiagIfUnexpected("discovery.decodePath", err);
  }
  return stripQuotes(cleaned);
}

const INVALID_NAMES = new Set([
  "", "-", "--", "...", "none", "null", "file:", "file", "untitled", "unknown", "tmp", "temp", "dev", "desktop", "workspace",
]);

export function isInvalidProjectName(name: string): boolean {
  const lower = stripQuotes(name).toLowerCase().replace(/^[_\-./\\]+|[_\-./\\]+$/g, "");
  return INVALID_NAMES.has(lower);
}

/** On macOS, touching /Volumes/<name> that isn't mounted triggers a network-volume prompt; skip those. */
export function isVolumeMounted(path: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "darwin" || !path.startsWith("/Volumes/")) return true;
  const vol = path.split("/")[2];
  if (!vol) return false;
  try {
    return readdirSync("/Volumes").includes(vol);
  } catch {
    return false;
  }
}

const prettify = (name: string) => stripQuotes(stripQuotes(name).replace(/^\d{4}-?\d{2,4}-?/, ""));

/** Claude Code names project folders after the path with "/" as "-": recover name and path. */
export function decodeClaudeDir(dirName: string, exists: (p: string) => boolean = existsSync): [string, string] {
  let raw = dirName.trim();
  if (raw === "-" || !raw.replace(/^[_-]+|[_-]+$/g, "")) return ["", ""];
  if (raw.startsWith("-") || raw.startsWith("Users-") || raw.startsWith("home-")) {
    if (raw.startsWith("-")) raw = raw.slice(1);
    const decoded = `/${raw.replace(/-/g, "/")}`;
    const name = prettify(basename(decoded));
    return name === "-" || isInvalidProjectName(name) ? ["", ""] : [name, decoded];
  }
  const win = /^([a-zA-Z])--?(.+)$/.exec(raw);
  if (win) {
    const drive = win[1]!.toUpperCase();
    const rest = win[2]!;
    let decoded = `${drive}:/${rest.replace(/-/g, "/")}`;
    let name: string;
    const dev = /^dev-(\d{4})-(\d{2,4})-(.+)$/.exec(rest);
    if (dev) {
      const [, year, date, proj] = dev as unknown as [string, string, string, string];
      const underscore = `${drive}:/dev/${year}/${date}/${proj.replace(/-/g, "_")}`;
      const hyphen = `${drive}:/dev/${year}/${date}/${proj}`;
      if (exists(underscore)) {
        decoded = underscore;
        name = proj.replace(/-/g, "_");
      } else {
        decoded = hyphen;
        name = proj;
      }
    } else {
      const parts = decoded.split("/");
      name = parts[parts.length - 1] ?? raw;
    }
    name = prettify(name);
    return name === "-" || isInvalidProjectName(name) ? ["", ""] : [name, decoded];
  }
  return [raw, raw];
}

async function firstCwd(dir: string): Promise<string | undefined> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return undefined;
  }
  for (const f of entries) {
    if (!f.endsWith(".jsonl")) continue;
    const stream = createReadStream(join(dir, f), { encoding: "utf8" });
    const rl = createInterface({ input: stream });
    let n = 0;
    try {
      for await (const line of rl) {
        if (++n > 10) break;
        if (!line.includes('"cwd"') && !line.includes('"type":"init"')) continue;
        try {
          const obj = JSON.parse(line) as { cwd?: unknown };
          if (typeof obj.cwd === "string" && obj.cwd) return obj.cwd.replace(/\\/g, "/");
        } catch (err) {
          logDaemonDiagIfUnexpected("discovery.firstCwd.parseLine", err, undefined, { ignoreSyntaxError: true });
        }
      }
    } finally {
      rl.close();
      stream.destroy();
    }
  }
  return undefined;
}

export async function discoverClaudeCode(env = defaultEnv()): Promise<DiscoveredTool | null> {
  const customDir = env.home === homeDir() && process.env.CLAUDE_CONFIG_DIR ? process.env.CLAUDE_CONFIG_DIR : undefined;
  const root = customDir && existsSync(customDir) ? customDir : join(env.home, ".claude");
  if (!existsSync(root)) return null;
  const projects: DiscoveredProject[] = [];
  const seen = new Set<string>();
  const projectsDir = join(root, "projects");
  let dirs: string[] = [];
  try {
    dirs = (await readdir(projectsDir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch (err) {
    logDaemonDiagIfUnexpected("discovery.claude.readdir", err, { projectsDir });
  }
  for (const dirName of dirs) {
    let name = "";
    let realPath = (await firstCwd(join(projectsDir, dirName))) ?? "";
    if (realPath) name = prettify(basename(realPath));
    if (!name || !realPath) [name, realPath] = decodeClaudeDir(dirName);
    const clean = cleanPath(realPath, env.platform);
    if (clean && isVolumeMounted(clean, env.platform) && !seen.has(clean)) {
      seen.add(clean);
      if (!isInvalidProjectName(name)) projects.push({ name, path: clean, metadata: { hash: dirName } });
    }
  }
  return { id: "claude_code", name: "Claude Code", root, projects };
}

async function collectRecentJsonlFiles(rootDir: string, limit = 80, maxDepth = 4): Promise<string[]> {
  const files: { path: string; mtimeMs: number }[] = [];
  const walk = async (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile() && (entry.name.endsWith(".jsonl") || entry.name.endsWith(".jsonl.zst"))) {
        try {
          const st = await stat(full);
          files.push({ path: full, mtimeMs: st.mtimeMs });
        } catch (err) {
          logDaemonDiagIfUnexpected("discovery.codex.statSession", err, { path: full });
        }
      }
    }
  };
  await walk(rootDir, 0);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files.slice(0, limit).map((f) => f.path);
}

function parseCodexCwdLine(line: string): string | undefined {
  if (!line.includes('"cwd"')) return undefined;
  try {
    const obj = JSON.parse(line) as { cwd?: unknown; payload?: { cwd?: unknown } };
    const cwd = typeof obj.payload?.cwd === "string" ? obj.payload.cwd : typeof obj.cwd === "string" ? obj.cwd : "";
    if (cwd) return cwd.replace(/\\/g, "/");
  } catch (err) {
    logDaemonDiagIfUnexpected("discovery.firstCodexCwd.parseLine", err, undefined, { ignoreSyntaxError: true });
  }
  return undefined;
}

async function firstCodexCwd(filePath: string): Promise<string | undefined> {
  if (filePath.endsWith(".jsonl.zst")) {
    if (!canDecompressZstd()) return undefined;
    try {
      const raw = await readFile(filePath);
      const decompressed = decompressCodexZstd(raw);
      if (!decompressed) return undefined;
      const headText = decompressed.subarray(0, Math.min(decompressed.byteLength, 256 * 1024)).toString("utf8");
      const lines = headText.split("\n");
      for (let i = 0; i < Math.min(lines.length, 15); i++) {
        const cwd = parseCodexCwdLine(lines[i] ?? "");
        if (cwd) return cwd;
      }
    } catch (err) {
      logDaemonDiagIfUnexpected("discovery.firstCodexCwd.zst", err, { filePath });
    }
    return undefined;
  }
  const stream = createReadStream(filePath, { encoding: "utf8" });
  const rl = createInterface({ input: stream });
  let n = 0;
  try {
    for await (const line of rl) {
      if (++n > 15) break;
      const cwd = parseCodexCwdLine(line);
      if (cwd) return cwd;
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return undefined;
}

export async function discoverCodex(env = defaultEnv()): Promise<DiscoveredTool | null> {
  const customDir = env.home === homeDir() && process.env.CODEX_HOME ? process.env.CODEX_HOME : undefined;
  const root = customDir && existsSync(customDir) ? customDir : join(env.home, ".codex");
  if (!existsSync(root)) return null;
  const projects: DiscoveredProject[] = [];
  const seen = new Set<string>();
  const add = (raw: string, name?: string) => {
    const path = cleanPath(raw, env.platform);
    if (!path || !isVolumeMounted(path, env.platform) || seen.has(path)) return;
    seen.add(path);
    const projName = name || basename(path);
    if (!isInvalidProjectName(projName)) projects.push({ name: projName, path });
  };
  try {
    const data = JSON.parse(await readFile(join(root, ".codex-global-state.json"), "utf8")) as Record<string, unknown>;
    const local = data["local-projects"];
    if (local && typeof local === "object") {
      for (const entry of Object.values(local as Record<string, unknown>)) {
        if (!entry || typeof entry !== "object") continue;
        const e = entry as { name?: unknown; rootPaths?: unknown };
        const name = String(e.name ?? "").trim();
        for (const r of Array.isArray(e.rootPaths) ? e.rootPaths : []) add(String(r), name);
      }
    }
    for (const key of ["electron-saved-workspace-roots", "active-workspace-roots"]) {
      const roots = data[key];
      if (Array.isArray(roots)) for (const r of roots) add(String(r));
    }
  } catch (err) {
    logDaemonDiagIfUnexpected("discovery.codex.globalState", err);
  }
  for (const ws of readCodexGlobalStateWorkspaces(root)) {
    add(ws.path, ws.name);
  }
  let sessionFileCount = 0;
  const sessionsDir = join(root, "sessions");
  if (existsSync(sessionsDir)) {
    try {
      const sessionFiles = await collectRecentJsonlFiles(sessionsDir, 80, 4);
      sessionFileCount = sessionFiles.length;
      for (const file of sessionFiles) {
        const cwd = await firstCodexCwd(file);
        if (cwd) add(cwd);
      }
    } catch (err) {
      logDaemonDiagIfUnexpected("discovery.codex.scanSessions", err);
    }
  }
  const stateThreads = readCodexStateThreads(root);
  const sessions = Math.max(sessionFileCount, stateThreads.length);
  return { id: "codex", name: "OpenAI Codex", root, projects, metadata: { total_sessions: sessions } };
}

const VSCDB_CHUNK_BYTES = 256 * 1024;
const VSCDB_OVERLAP_CHARS = 4096;
const VSCDB_MAX_CONCURRENCY = 2;
const DISCOVER_ALL_CONCURRENCY = 4;

/** Simple FIFO concurrency limiter so large IDE scans never spike memory concurrently. */
function createConcurrencyLimiter(limit: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: Array<() => void> = [];
  const next = () => {
    active--;
    const wake = queue.shift();
    if (wake) wake();
  };
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= limit) {
      await new Promise<void>((resolve) => queue.push(resolve));
    }
    active++;
    try {
      return await fn();
    } finally {
      next();
    }
  };
}

const vscdbScanLimit = createConcurrencyLimiter(VSCDB_MAX_CONCURRENCY);

/**
 * Streams an IDE `state.vscdb` SQLite file in bounded chunks (default 256 KB) with an overlapping
 * sliding window so multi-hundred-MB databases are scanned in constant memory without whole-file `readFile`.
 */
export async function scanStateVscdbStream(
  dbPath: string,
  onUri: (uri: string) => void,
  opts?: { chunkBytes?: number; overlapChars?: number },
): Promise<void> {
  const chunkBytes = Math.max(1024, opts?.chunkBytes ?? VSCDB_CHUNK_BYTES);
  const overlapChars = Math.max(256, opts?.overlapChars ?? VSCDB_OVERLAP_CHARS);
  const decoder = new StringDecoder("utf8");
  const seenRaw = new Set<string>();
  const emit = (candidate: string) => {
    if (!candidate || seenRaw.has(candidate)) return;
    seenRaw.add(candidate);
    onUri(candidate);
  };
  const scanWindow = (windowText: string) => {
    for (const m of windowText.matchAll(/"folderUri"\s*:\s*"([^"]+)"/g)) {
      if (m[1]) emit(m[1]);
    }
    for (const m of windowText.matchAll(/file:\/\/\/[^"'`<>\r\n\x00-\x1f\\]+/g)) {
      const candidate = m[0].replace(/[\]},);]+$/, "");
      if (candidate.length > 8) emit(candidate);
    }
  };

  let carry = "";
  const buf = Buffer.allocUnsafe(chunkBytes);
  const fh = await open(dbPath, "r");
  try {
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, chunkBytes, null);
      if (bytesRead <= 0) break;
      const piece = decoder.write(buf.subarray(0, bytesRead));
      const windowText = carry + piece;
      scanWindow(windowText);
      carry = windowText.length > overlapChars ? windowText.slice(-overlapChars) : windowText;
    }
    const tail = decoder.end();
    if (tail) {
      scanWindow(carry + tail);
    }
  } finally {
    await fh.close().catch(() => {});
  }
}

const VSCDB_WORKSPACE_KEYS = [
  "history.recentlyOpenedPathsList",
  "storage.openedPathsList",
  "workspaces.recentlyOpenedPathsList",
  "backupWorkspaces",
  "profileAssociations",
] as const;

const MAX_VSC_STAT_CANDIDATES = 500;
const VSC_STAT_CONCURRENCY = 16;
const NON_WORKSPACE_EXT_RE =
  /\.(?:json|ya?ml|py|md|tsx|jsx|mjs|cjs|css|scss|less|html?|svg|png|jpe?g|gif|webp|ico|wasm|node|dylib|dll|exe|zip|tar|gz|pdf|txt|log|lock|toml|sql|sqlite3?|vscdb|jsonl|csv|xml|map|vsix|code-workspace|pb|pbtxt|woff2?|ttf|otf|mp4|mp3|wav)$/;

interface VscdbSqliteRo {
  prepare: (sql: string) => {
    all: (...args: unknown[]) => Record<string, unknown>[];
    get: (...args: unknown[]) => Record<string, unknown> | undefined;
  };
  exec: (sql: string) => void;
  close: () => void;
}

function collectWorkspaceUrisFromJson(node: unknown, out: string[], seen: Set<string>, depth = 0): void {
  if (depth > 8 || node === null || node === undefined) return;
  const push = (val: unknown) => {
    if (typeof val !== "string") return;
    const trimmed = val.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  if (typeof node === "string") {
    if (node.startsWith("file://") || node.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(node)) {
      push(node);
    }
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectWorkspaceUrisFromJson(item, out, seen, depth + 1);
    return;
  }
  if (typeof node === "object") {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (k === "fileUri" || k === "file" || k === "files" || k === "files2" || k === "configPath") continue;
      if ((k === "folderUri" || k === "folder" || k === "uri" || k === "path") && typeof v === "string") {
        push(v);
        continue;
      }
      if (k === "workspaces" && v && typeof v === "object" && !Array.isArray(v)) {
        for (const wsKey of Object.keys(v as Record<string, unknown>)) push(wsKey);
        continue;
      }
      if (v && typeof v === "object") {
        collectWorkspaceUrisFromJson(v, out, seen, depth + 1);
      }
    }
  }
}

function collectWorkspaceUrisFromValue(text: string, out: string[], seen: Set<string>): void {
  const trimmed = text.trim();
  if (!trimmed) return;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    collectWorkspaceUrisFromJson(parsed, out, seen);
    return;
  } catch {
    // Non-JSON payload: fall back to targeted URI matching on this row value only.
  }
  const push = (candidate: string) => {
    if (!candidate || seen.has(candidate)) return;
    seen.add(candidate);
    out.push(candidate);
  };
  for (const m of trimmed.matchAll(/"folderUri"\s*:\s*"([^"]+)"/g)) {
    if (m[1]) push(m[1]);
  }
  for (const m of trimmed.matchAll(/file:\/\/\/[^"'`<>\r\n\x00-\x1f\\]+/g)) {
    const candidate = m[0].replace(/[\]},);]+$/, "");
    if (candidate.length > 8) push(candidate);
  }
}

/**
 * Reads known workspace keys directly from a VS Code / Cursor / Windsurf / Antigravity `state.vscdb`
 * via read-only `node:sqlite` (`ItemTable` primary key lookup) without scanning the entire file.
 * Returns `null` when SQLite is unavailable or cannot query `ItemTable`, signaling stream fallback.
 */
export function readVscdbWorkspaceUris(dbPath: string): string[] | null {
  if (!existsSync(dbPath)) return null;
  let db: VscdbSqliteRo | null = null;
  try {
    const sqlite = (
      process as unknown as {
        getBuiltinModule?: (id: string) => {
          DatabaseSync?: new (path: string, opts?: { readOnly?: boolean }) => VscdbSqliteRo;
        };
      }
    ).getBuiltinModule?.("node:sqlite");
    if (!sqlite?.DatabaseSync) return null;
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 1000");
    } catch (err) {
      logDaemonDiagIfUnexpected("discovery.vscode.sqliteBusyTimeout", err, { dbPath });
    }
    const hasTable = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='ItemTable'").get();
    if (!hasTable) return null;
    const placeholders = VSCDB_WORKSPACE_KEYS.map(() => "?").join(", ");
    const rows = db.prepare(`SELECT key, value FROM ItemTable WHERE key IN (${placeholders})`).all(...VSCDB_WORKSPACE_KEYS);
    const out: string[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      const rawVal = row.value;
      const text =
        typeof rawVal === "string"
          ? rawVal
          : rawVal instanceof Uint8Array
            ? Buffer.from(rawVal).toString("utf8")
            : "";
      if (text) collectWorkspaceUrisFromValue(text, out, seen);
    }
    return out;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors on invalid/non-sqlite files
    }
  }
}

async function filterExistingDirs(candidates: readonly string[], concurrency = VSC_STAT_CONCURRENCY): Promise<string[]> {
  if (candidates.length === 0) return [];
  const keep = new Array<boolean>(candidates.length).fill(false);
  let cursor = 0;
  const workers = Math.min(concurrency, candidates.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      for (;;) {
        const idx = cursor++;
        if (idx >= candidates.length) return;
        try {
          keep[idx] = (await stat(candidates[idx]!)).isDirectory();
        } catch {
          keep[idx] = false;
        }
      }
    }),
  );
  const out: string[] = [];
  for (let i = 0; i < candidates.length; i++) {
    if (keep[i]) out.push(candidates[i]!);
  }
  return out;
}

/** Workspace folders a VS Code style app (Antigravity, Cursor, Windsurf) remembers. */
export async function extractVscWorkspaces(globalStorage: string, platform: NodeJS.Platform = process.platform): Promise<string[]> {
  const candidates: string[] = [];
  const seenCandidates = new Set<string>();
  const addCandidate = (rawUri: string) => {
    if (seenCandidates.size >= MAX_VSC_STAT_CANDIDATES) return;
    const cleaned = cleanPath(rawUri, platform);
    if (!cleaned || seenCandidates.has(cleaned)) return;
    if (!isVolumeMounted(cleaned, platform) || isInvalidProjectName(basename(cleaned))) return;
    const lower = cleaned.toLowerCase();
    if (
      lower.includes("/.gemini/antigravity/playground/") ||
      lower.includes("\\.gemini\\antigravity\\playground\\") ||
      NON_WORKSPACE_EXT_RE.test(lower)
    ) {
      return;
    }
    seenCandidates.add(cleaned);
    candidates.push(cleaned);
  };

  try {
    const raw = await readFile(join(globalStorage, "storage.json"), "utf8");
    const data = JSON.parse(raw) as {
      backupWorkspaces?: { folders?: Array<{ folderUri?: unknown }> };
      profileAssociations?: { workspaces?: Record<string, unknown> };
    };
    for (const f of data.backupWorkspaces?.folders ?? []) if (f?.folderUri) addCandidate(String(f.folderUri));
    for (const k of Object.keys(data.profileAssociations?.workspaces ?? {})) addCandidate(k);
    for (const m of raw.matchAll(/"(?:folderUri|path)"\s*:\s*"([^"]+)"/g)) if (m[1]) addCandidate(m[1]);
  } catch (err) {
    logDaemonDiagIfUnexpected("discovery.vscode.storageJson", err);
  }
  const dbPath = join(globalStorage, "state.vscdb");
  if (existsSync(dbPath)) {
    const sqlUris = readVscdbWorkspaceUris(dbPath);
    if (sqlUris && sqlUris.length > 0) {
      for (const uri of sqlUris) addCandidate(uri);
    } else {
      try {
        await vscdbScanLimit(() => scanStateVscdbStream(dbPath, addCandidate));
      } catch (err) {
        logDaemonDiagIfUnexpected("discovery.vscode.stateDb", err);
      }
    }
  }
  return filterExistingDirs(candidates);
}

async function vscTool(
  env: DiscoveryEnv,
  id: string,
  name: string,
  app: string,
  homeRoot: string,
): Promise<DiscoveredTool | null> {
  const settings = appSettingsDir(env, app);
  const storage = settings ? join(settings, "User", "globalStorage") : undefined;
  const hasRoot = existsSync(homeRoot);
  const hasStorage = storage !== undefined && existsSync(storage);
  if (!hasRoot && !hasStorage) return null;
  const projects: DiscoveredProject[] = [];
  const seenPaths = new Set<string>();

  const addProject = (rawPath: string) => {
    const cleaned = cleanPath(rawPath, env.platform);
    if (!cleaned || !isVolumeMounted(cleaned, env.platform) || seenPaths.has(cleaned)) return;
    try {
      if (!statSync(cleaned).isDirectory()) return;
    } catch {
      return;
    }
    const projName = basename(cleaned);
    if (isInvalidProjectName(projName)) return;
    seenPaths.add(cleaned);
    projects.push({ name: projName, path: cleaned });
  };

  if (hasStorage) {
    for (const path of await extractVscWorkspaces(storage!, env.platform)) {
      addProject(path);
    }
  }
  if (id === "antigravity" && hasRoot) {
    try {
      for (const ws of getAntigravityWorkspaces(env.home)) {
        addProject(ws);
      }
    } catch (err) {
      logDaemonDiagIfUnexpected("discovery.antigravity.workspaces", err);
    }
  }
  return { id, name, root: hasRoot ? homeRoot : dirname(storage!), projects };
}

export const discoverAntigravity = (env = defaultEnv()) => {
  const gemini = join(env.home, ".gemini", "antigravity");
  const geminiCli = join(env.home, ".gemini", "antigravity-cli");
  const root = existsSync(gemini) ? gemini : existsSync(geminiCli) ? geminiCli : join(env.home, ".antigravity");
  return vscTool(env, "antigravity", "Google Antigravity", "Antigravity", root);
};
export const discoverCursor = (env = defaultEnv()) => vscTool(env, "cursor", "Cursor", "Cursor", join(env.home, ".cursor"));
export const discoverWindsurf = (env = defaultEnv()) =>
  vscTool(env, "windsurf", "Windsurf", "Windsurf", join(env.home, ".codeium", "windsurf"));

export async function discoverCline(env = defaultEnv()): Promise<DiscoveredTool | null> {
  const code = appSettingsDir(env, "Code");
  if (!code) return null;
  for (const ext of ["saoudrizwan.claude-dev", "rooveterinaryinc.roo-cline"]) {
    const dir = join(code, "User", "globalStorage", ext);
    if (existsSync(dir)) return { id: "cline", name: "Cline", root: dir, projects: [] };
  }
  return null;
}

export async function discoverObsidian(env = defaultEnv()): Promise<DiscoveredTool | null> {
  const dir = appSettingsDir(env, "obsidian");
  if (!dir) return null;
  const file = join(dir, "obsidian.json");
  if (!existsSync(file)) return null;
  const projects: DiscoveredProject[] = [];
  try {
    const data = JSON.parse(await readFile(file, "utf8")) as { vaults?: Record<string, { path?: unknown; ts?: unknown }> };
    for (const v of Object.values(data.vaults ?? {})) {
      if (typeof v?.path !== "string") continue;
      const path = cleanPath(v.path, env.platform);
      const name = basename(path);
      if (!isInvalidProjectName(name)) projects.push({ name, path, metadata: { ts: v.ts } });
    }
  } catch (err) {
    logDaemonDiagIfUnexpected("discovery.obsidian.readJson", err, { file });
  }
  return { id: "obsidian", name: "Obsidian", root: dir, projects };
}

export async function discoverWorkbuddy(env = defaultEnv()): Promise<DiscoveredTool | null> {
  const roots = [join(env.home, ".codebuddy"), join(env.home, ".workbuddy"), workbuddyCliDir(env.home)].filter((r) => existsSync(r));
  if (roots.length === 0) return null;
  const primaryRoot = roots[0]!;
  const projects: DiscoveredProject[] = [];
  const seen = new Set<string>();

  for (const root of roots) {
    const projectsDir = join(root, "projects");
    let dirs: string[] = [];
    try {
      dirs = (await readdir(projectsDir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch (err) {
      logDaemonDiagIfUnexpected("discovery.workbuddy.readdir", err, { projectsDir });
    }
    for (const dirName of dirs) {
      if (dirName.toLowerCase().includes(".memento-workbuddy-cli")) continue;
      let name = "";
      let realPath = (await firstCwd(join(projectsDir, dirName))) ?? "";
      if (realPath) name = prettify(basename(realPath));
      if (!name || !realPath) [name, realPath] = decodeClaudeDir(dirName);
      let clean = cleanPath(realPath, env.platform);
      if (/[/\\]\.memento[/\\]workbuddy-cli/i.test(clean)) continue;
      if (/[/\\]WorkBuddy[/\\]\d{4}[-_]?\d{2}/i.test(clean)) {
        clean = dirname(clean);
        name = "WorkBuddy";
      }
      if (clean && isVolumeMounted(clean, env.platform) && !seen.has(clean)) {
        seen.add(clean);
        if (!isInvalidProjectName(name)) projects.push({ name, path: clean, metadata: { hash: dirName } });
      }
    }
  }
  return { id: "workbuddy", name: "WorkBuddy", root: primaryRoot, projects };
}

export async function discoverGeminiCli(env = defaultEnv()): Promise<DiscoveredTool | null> {
  const root = join(env.home, ".gemini", "tmp");
  if (!existsSync(root)) return null;
  const projects: DiscoveredProject[] = [];
  const seen = new Set<string>();
  try {
    const entries = await readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === "bin") continue;
      const projDir = join(root, entry.name);
      const rawPath = readGeminiProjectRoot(projDir);
      if (!rawPath) continue;
      const clean = cleanPath(rawPath, env.platform);
      const name = basename(clean);
      if (clean && isVolumeMounted(clean, env.platform) && !seen.has(clean) && !isInvalidProjectName(name)) {
        seen.add(clean);
        projects.push({ name, path: clean, metadata: { hash: entry.name } });
      }
    }
  } catch (err) {
    logDaemonDiagIfUnexpected("discovery.gemini.readdir", err, { root });
  }
  return { id: "gemini", name: "Gemini CLI", root, projects };
}

export async function discoverCopilotCli(env = defaultEnv()): Promise<DiscoveredTool | null> {
  const root = join(env.home, ".copilot");
  const stateDir = join(root, "session-state");
  if (!existsSync(stateDir)) return null;
  const projects: DiscoveredProject[] = [];
  const seen = new Set<string>();
  try {
    const entries = await readdir(stateDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const rawPath = readCopilotWorkspaceCwd(join(stateDir, entry.name));
      if (!rawPath) continue;
      const clean = cleanPath(rawPath, env.platform);
      const name = basename(clean);
      if (clean && isVolumeMounted(clean, env.platform) && !seen.has(clean) && !isInvalidProjectName(name)) {
        seen.add(clean);
        projects.push({ name, path: clean });
      }
    }
  } catch (err) {
    logDaemonDiagIfUnexpected("discovery.copilot.readdir", err, { stateDir });
  }
  return { id: "copilot", name: "Copilot CLI", root, projects };
}

export async function discoverOpenCode(env = defaultEnv()): Promise<DiscoveredTool | null> {
  const dbPath = findOpenCodeDb(env.home, env.platform);
  if (!dbPath) return null;
  const projects: DiscoveredProject[] = [];
  const seen = new Set<string>();
  const dirs = readOpenCodeDirectories(dbPath);
  const rawCwds = dirs !== null ? dirs : readOpenCodeSessions(dbPath).map((s) => s.cwd).filter((c): c is string => Boolean(c));
  for (const cwd of rawCwds) {
    const clean = cleanPath(cwd, env.platform);
    const name = basename(clean);
    if (clean && isVolumeMounted(clean, env.platform) && !seen.has(clean) && !isInvalidProjectName(name)) {
      seen.add(clean);
      projects.push({ name, path: clean });
    }
  }
  return { id: "opencode", name: "OpenCode", root: dirname(dbPath), projects };
}

export async function discoverKiroCli(env = defaultEnv()): Promise<DiscoveredTool | null> {
  const dbPath = findKiroDb(env.home, env.platform);
  if (!dbPath) return null;
  const projects: DiscoveredProject[] = [];
  const seen = new Set<string>();
  const dirs = readKiroDirectories(dbPath);
  const rawCwds = dirs !== null ? dirs : readKiroSessions(dbPath).map((s) => s.cwd).filter((c): c is string => Boolean(c));
  for (const cwd of rawCwds) {
    const clean = cleanPath(cwd, env.platform);
    const name = basename(clean);
    if (clean && isVolumeMounted(clean, env.platform) && !seen.has(clean) && !isInvalidProjectName(name)) {
      seen.add(clean);
      projects.push({ name, path: clean });
    }
  }
  return { id: "kiro", name: "Kiro", root: dirname(dbPath), projects };
}

export async function discoverAlma(env = defaultEnv()): Promise<DiscoveredTool | null> {
  const dbPath = findAlmaDb(env.home, env.platform);
  if (!dbPath) return null;
  const projects: DiscoveredProject[] = [];
  const seen = new Set<string>();
  for (const dir of readAlmaDirectories(dbPath) ?? []) {
    const clean = cleanPath(dir, env.platform);
    const name = basename(clean);
    if (clean && isVolumeMounted(clean, env.platform) && !seen.has(clean) && !isInvalidProjectName(name)) {
      seen.add(clean);
      projects.push({ name, path: clean });
    }
  }
  return { id: "alma", name: "Alma", root: dirname(dbPath), projects };
}

export async function discoverVsCode(env = defaultEnv()): Promise<DiscoveredTool | null> {
  const settings = appSettingsDir(env, "Code");
  const storage = settings ? join(settings, "User", "globalStorage") : undefined;
  if (!storage || !existsSync(storage)) return null;
  const projects: DiscoveredProject[] = [];
  const seen = new Set<string>();
  for (const rawPath of await extractVscWorkspaces(storage, env.platform)) {
    const cleaned = cleanPath(rawPath, env.platform);
    if (!cleaned || !isVolumeMounted(cleaned, env.platform) || seen.has(cleaned)) continue;
    const projName = basename(cleaned);
    if (isInvalidProjectName(projName)) continue;
    seen.add(cleaned);
    projects.push({ name: projName, path: cleaned });
  }
  if (projects.length === 0) return null;
  return { id: "vscode", name: "VS Code", root: dirname(storage), projects };
}

/** Local Git repositories in standard home & Windows drive workspace directories, so new installs still show projects. */
export async function discoverLocalWorkspace(env = defaultEnv()): Promise<DiscoveredTool | null> {
  const homeRoots = [
    join(env.home, "dev"),
    join(env.home, "Desktop", "dev"),
    join(env.home, "Desktop"),
    join(env.home, "Documents"),
    join(env.home, "WorkBuddy"),
    join(env.home, "projects"),
    join(env.home, "workspace"),
    join(env.home, "code"),
    join(env.home, "repos"),
    join(env.home, "src"),
  ];
  const scanSystemDrives = env.scanSystemDrives ?? env.home === homeDir();
  const winDriveRoots =
    env.platform === "win32" && scanSystemDrives
      ? [
          "C:\\dev",
          "C:\\projects",
          "C:\\workspace",
          "C:\\code",
          "C:\\repos",
          "D:\\dev",
          "D:\\projects",
          "D:\\workspace",
          "D:\\code",
          "D:\\repos",
          "E:\\dev",
          "E:\\projects",
          "E:\\workspace",
          "E:\\code",
          "E:\\repos",
        ]
      : [];
  const searchBases = [...new Set([...homeRoots, ...winDriveRoots])].filter((dir) => existsSync(dir));
  if (searchBases.length === 0) return null;

  const MAX_REPOS = 80;
  const projects: DiscoveredProject[] = [];
  const seen = new Set<string>();

  const checkDir = async (dirPath: string, depth: number): Promise<void> => {
    if (depth > 2 || projects.length >= MAX_REPOS) return;
    const key = env.platform === "win32" ? dirPath.toLowerCase() : dirPath;
    if (seen.has(key)) return;
    const name = basename(dirPath);
    const lower = name.toLowerCase();
    if (
      !name ||
      name.startsWith(".") ||
      lower === "node_modules" ||
      lower === "venv" ||
      lower === "appdata" ||
      lower === "$recycle.bin" ||
      lower.includes("worktree")
    ) {
      return;
    }
    if (existsSync(join(dirPath, ".git"))) {
      seen.add(key);
      if (!isInvalidProjectName(name)) {
        projects.push({ name, path: cleanPath(dirPath, env.platform) });
      }
      return;
    }
    if (depth === 2) return;
    let entries;
    try {
      entries = await readdir(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (projects.length >= MAX_REPOS) break;
      if (entry.isDirectory()) {
        await checkDir(join(dirPath, entry.name), depth + 1);
      }
    }
  };

  for (const base of searchBases) {
    if (projects.length >= MAX_REPOS) break;
    let entries;
    try {
      entries = await readdir(base, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (projects.length >= MAX_REPOS) break;
      if (entry.isDirectory()) {
        await checkDir(join(base, entry.name), 1);
      }
    }
  }

  if (projects.length === 0) return null;
  return { id: "workspace", name: "本地项目", root: searchBases[0]!, projects };
}

/** Every supported tool installed on this machine, by id (bounded concurrency to avoid I/O & memory spikes). */
export async function discoverAll(env = defaultEnv()): Promise<Record<string, DiscoveredTool>> {
  const limit = createConcurrencyLimiter(DISCOVER_ALL_CONCURRENCY);
  const probes: Array<() => Promise<DiscoveredTool | null>> = [
    () => discoverClaudeCode(env),
    () => discoverCodex(env),
    () => discoverAntigravity(env),
    () => discoverWorkbuddy(env),
    () => discoverCursor(env),
    () => discoverGeminiCli(env),
    () => discoverCopilotCli(env),
    () => discoverOpenCode(env),
    () => discoverKiroCli(env),
    () => discoverAlma(env),
    () => discoverWindsurf(env),
    () => discoverVsCode(env),
    () => discoverCline(env),
    () => discoverObsidian(env),
    () => discoverLocalWorkspace(env),
  ];
  const found = await Promise.all(probes.map((probe) => limit(probe)));
  return Object.fromEntries(found.filter((t): t is DiscoveredTool => t !== null).map((t) => [t.id, t]));
}

/** Newest modification time of a file or directory, for sorting. */
export async function mtimeMs(path: string): Promise<number> {
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return 0;
  }
}
