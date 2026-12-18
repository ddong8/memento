import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { isJunkAntigravityTitle } from "./antigravity.js";
import { homeDir } from "./config.js";
import { logDaemonDiagIfUnexpected } from "./diag-log.js";
import { workbuddyCliDir } from "./workbuddy.js";

export interface NativeSessionTitle {
  tool: "codex" | "workbuddy" | "antigravity";
  session_id: string;
  title: string;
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
      logDaemonDiagIfUnexpected("native-titles.sqlite.busyTimeout", err, { dbPath });
    }
    return db;
  } catch {
    return null;
  }
}

function cleanNativeTitle(raw: unknown, sessionId?: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  let t = raw.replace(/[\r\n\t]+/g, " ").trim();
  if (t.startsWith("Memento: ")) t = t.slice("Memento: ".length).trim();
  if (!t || isJunkAntigravityTitle(t, sessionId)) return undefined;
  return t.slice(0, 120);
}

const NATIVE_TITLES_CACHE_TTL_MS = 5_000;
const MAX_CACHED_HOMES = 16;

interface CachedTitlesEntry {
  at: number;
  signature: string;
  titles: Map<string, string>;
}

const codexTitlesCache = new Map<string, CachedTitlesEntry>();
const workbuddyTitlesCache = new Map<string, CachedTitlesEntry>();

/** Clears cached native title snapshots (for tests). */
export function clearNativeTitlesCache(): void {
  codexTitlesCache.clear();
  workbuddyTitlesCache.clear();
}

function rememberCache(cache: Map<string, CachedTitlesEntry>, home: string, entry: CachedTitlesEntry): void {
  if (!cache.has(home) && cache.size >= MAX_CACHED_HOMES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(home, entry);
}

function statPart(p: string): string {
  try {
    const st = statSync(p);
    return `${p}:${st.mtimeMs}:${st.size}`;
  } catch {
    return "";
  }
}

function codexTitlesSignature(home: string): string {
  const codexRoot = join(home, ".codex");
  const parts: string[] = [];
  const rootPart = statPart(codexRoot);
  if (!rootPart) return "";
  parts.push(rootPart);
  const idx = statPart(join(codexRoot, "session_index.jsonl"));
  if (idx) parts.push(idx);
  try {
    const files = readdirSync(codexRoot)
      .filter((f) => /^state_\d+\.sqlite(?:-wal)?$/.test(f))
      .sort();
    for (const f of files) {
      const sp = statPart(join(codexRoot, f));
      if (sp) parts.push(sp);
    }
  } catch (err) {
    logDaemonDiagIfUnexpected("native-titles.codexSignature", err, { codexRoot });
  }
  return parts.join("|");
}

function workbuddyTitlesSignature(home: string): string {
  const candidates = [
    join(home, ".workbuddy", "workbuddy.db"),
    join(home, ".workbuddy", "workbuddy.db-wal"),
    join(workbuddyCliDir(home), "projects"),
    join(home, ".codebuddy", "projects"),
    join(home, ".workbuddy", "projects"),
  ];
  const parts: string[] = [];
  for (const p of candidates) {
    const sp = statPart(p);
    if (sp) parts.push(sp);
  }
  return parts.join("|");
}

function loadCodexNativeTitles(home: string, opts?: { force?: boolean }): Map<string, string> {
  const now = Date.now();
  const signature = codexTitlesSignature(home);
  if (!opts?.force) {
    const cached = codexTitlesCache.get(home);
    if (cached && now - cached.at < NATIVE_TITLES_CACHE_TTL_MS && cached.signature === signature) {
      return cached.titles;
    }
  }

  const out = new Map<string, string>();
  const codexRoot = join(home, ".codex");
  if (!existsSync(codexRoot)) {
    rememberCache(codexTitlesCache, home, { at: now, signature, titles: out });
    return out;
  }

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
        const hasName = cols.has("name");
        const hasTitle = cols.has("title");
        if (!hasName && !hasTitle) continue;
        const selectExpr = hasName && hasTitle ? "COALESCE(NULLIF(TRIM(name), ''), TRIM(title))" : hasName ? "TRIM(name)" : "TRIM(title)";
        const rows = db.prepare(`SELECT id, ${selectExpr} AS t FROM threads WHERE id IS NOT NULL`).all();
        for (const r of rows) {
          const sid = typeof r.id === "string" ? r.id.trim() : "";
          const title = cleanNativeTitle(r.t, sid);
          if (sid && title) out.set(sid, title);
        }
      } catch (err) {
        logDaemonDiagIfUnexpected("native-titles.codexDbQuery", err);
      } finally {
        db.close();
      }
    }
  } catch (err) {
    logDaemonDiagIfUnexpected("native-titles.codexDbScan", err);
  }

  const indexPath = join(codexRoot, "session_index.jsonl");
  if (existsSync(indexPath)) {
    try {
      const raw = readFileSync(indexPath, "utf8");
      for (const line of raw.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const obj = JSON.parse(trimmed) as { id?: unknown; thread_name?: unknown };
          const sid = typeof obj.id === "string" ? obj.id.trim() : "";
          const title = cleanNativeTitle(obj.thread_name, sid);
          if (sid && title) out.set(sid, title);
        } catch (err) {
          logDaemonDiagIfUnexpected("native-titles.codexIndexLine", err, undefined, { ignoreSyntaxError: true });
        }
      }
    } catch (err) {
      logDaemonDiagIfUnexpected("native-titles.codexIndexRead", err);
    }
  }

  rememberCache(codexTitlesCache, home, { at: now, signature, titles: out });
  return out;
}

/** Reads Codex native thread titles from `state_*.sqlite` and `~/.codex/session_index.jsonl` (latest entry wins). */
export function readCodexNativeTitles(home = homeDir(), opts?: { force?: boolean }): Map<string, string> {
  return new Map(loadCodexNativeTitles(home, opts));
}

/** Reads a single Codex session's native title if present. */
export function readCodexNativeTitle(sessionId: string, home = homeDir()): string | undefined {
  if (!sessionId) return undefined;
  return loadCodexNativeTitles(home).get(sessionId);
}

function loadWorkbuddyNativeTitles(home: string, opts?: { force?: boolean }): Map<string, string> {
  const now = Date.now();
  const signature = workbuddyTitlesSignature(home);
  if (!opts?.force) {
    const cached = workbuddyTitlesCache.get(home);
    if (cached && now - cached.at < NATIVE_TITLES_CACHE_TTL_MS && cached.signature === signature) {
      return cached.titles;
    }
  }

  const out = new Map<string, string>();

  // 1) `.meta.json` fallback across managed CLI / Desktop / CodeBuddy roots
  const roots = [
    join(workbuddyCliDir(home), "projects"),
    join(home, ".codebuddy", "projects"),
    join(home, ".workbuddy", "projects"),
  ];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    try {
      for (const dir of readdirSync(root)) {
        const sub = join(root, dir);
        let files: string[];
        try {
          files = readdirSync(sub);
        } catch {
          continue;
        }
        for (const f of files) {
          if (!f.endsWith(".meta.json")) continue;
          const sid = f.slice(0, -".meta.json".length);
          if (!sid) continue;
          try {
            const parsed = JSON.parse(readFileSync(join(sub, f), "utf8")) as { title?: unknown };
            const title = cleanNativeTitle(parsed?.title, sid);
            if (title) out.set(sid, title);
          } catch (err) {
            logDaemonDiagIfUnexpected("native-titles.workbuddyMetaFile", err, { file: f }, { ignoreSyntaxError: true });
          }
        }
      }
    } catch (err) {
      logDaemonDiagIfUnexpected("native-titles.workbuddyMetaDir", err);
    }
  }

  // 2) WorkBuddy Desktop SQLite (`custom_title` overrides `title` and `.meta.json`)
  const dbPath = join(home, ".workbuddy", "workbuddy.db");
  const db = openSqliteReadOnly(dbPath);
  if (db) {
    try {
      const hasSessions = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='sessions'").get();
      if (hasSessions) {
        const cols = new Set(db.prepare("PRAGMA table_info(sessions)").all().map((c) => String(c.name ?? "")));
        const hasCustom = cols.has("custom_title");
        const hasTitle = cols.has("title");
        if (hasCustom || hasTitle) {
          const expr = hasCustom && hasTitle ? "COALESCE(NULLIF(TRIM(custom_title), ''), TRIM(title))" : hasCustom ? "TRIM(custom_title)" : "TRIM(title)";
          const rows = db.prepare(`SELECT id, ${expr} AS t FROM sessions WHERE id IS NOT NULL`).all();
          for (const r of rows) {
            const sid = typeof r.id === "string" ? r.id.trim() : "";
            const title = cleanNativeTitle(r.t, sid);
            if (sid && title) out.set(sid, title);
          }
        }
      }
    } catch (err) {
      logDaemonDiagIfUnexpected("native-titles.workbuddyDbQuery", err, { dbPath });
    } finally {
      db.close();
    }
  }

  rememberCache(workbuddyTitlesCache, home, { at: now, signature, titles: out });
  return out;
}

/** Reads WorkBuddy native session titles from `~/.workbuddy/workbuddy.db` (`custom_title` > `title`) and `.meta.json`. */
export function readWorkbuddyNativeTitles(home = homeDir(), opts?: { force?: boolean }): Map<string, string> {
  return new Map(loadWorkbuddyNativeTitles(home, opts));
}

/** Reads a single WorkBuddy session's native title if present. */
export function readWorkbuddyNativeTitle(sessionId: string, home = homeDir()): string | undefined {
  if (!sessionId) return undefined;
  return loadWorkbuddyNativeTitles(home).get(sessionId);
}

/** Reads Antigravity native session titles from `conversation_summaries.db` (Desktop overrides CLI). */
export function readAntigravityNativeTitles(home = homeDir()): Map<string, string> {
  const out = new Map<string, string>();
  for (const subdir of ["antigravity-cli", "antigravity"] as const) {
    const dbPath = join(home, ".gemini", subdir, "conversation_summaries.db");
    const db = openSqliteReadOnly(dbPath);
    if (!db) continue;
    try {
      const hasTable = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='conversation_summaries'").get();
      if (!hasTable) continue;
      const rows = db.prepare("SELECT conversation_id, title FROM conversation_summaries WHERE conversation_id IS NOT NULL").all();
      for (const r of rows) {
        const sid = typeof r.conversation_id === "string" ? r.conversation_id.trim() : "";
        const title = cleanNativeTitle(r.title, sid);
        if (sid && title) out.set(sid, title);
      }
    } catch (err) {
      logDaemonDiagIfUnexpected("native-titles.antigravityDbQuery", err);
    } finally {
      db.close();
    }
  }
  return out;
}

/** Collects all known native session titles across Codex, WorkBuddy, and Antigravity metadata stores. */
export function readAllNativeTitles(home = homeDir(), opts?: { force?: boolean }): NativeSessionTitle[] {
  const out: NativeSessionTitle[] = [];
  for (const [session_id, title] of loadCodexNativeTitles(home, opts)) {
    out.push({ tool: "codex", session_id, title });
  }
  for (const [session_id, title] of loadWorkbuddyNativeTitles(home, opts)) {
    out.push({ tool: "workbuddy", session_id, title });
  }
  for (const [session_id, title] of readAntigravityNativeTitles(home)) {
    out.push({ tool: "antigravity", session_id, title });
  }
  return out;
}
