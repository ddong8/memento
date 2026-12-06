import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { isJunkAntigravityTitle } from "./antigravity.js";
import { homeDir } from "./config.js";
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
    } catch {
      // ignore on read-only DB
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

/** Reads Codex native thread titles from `state_*.sqlite` and `~/.codex/session_index.jsonl` (latest entry wins). */
export function readCodexNativeTitles(home = homeDir()): Map<string, string> {
  const out = new Map<string, string>();
  const codexRoot = join(home, ".codex");
  if (!existsSync(codexRoot)) return out;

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
      } catch {
        // non-fatal
      } finally {
        db.close();
      }
    }
  } catch {
    // non-fatal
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
        } catch {
          // ignore malformed line
        }
      }
    } catch {
      // non-fatal
    }
  }

  return out;
}

/** Reads a single Codex session's native title if present. */
export function readCodexNativeTitle(sessionId: string, home = homeDir()): string | undefined {
  if (!sessionId) return undefined;
  return readCodexNativeTitles(home).get(sessionId);
}

/** Reads WorkBuddy native session titles from `~/.workbuddy/workbuddy.db` (`custom_title` > `title`) and `.meta.json`. */
export function readWorkbuddyNativeTitles(home = homeDir()): Map<string, string> {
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
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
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
    } catch {
      // non-fatal
    } finally {
      db.close();
    }
  }

  return out;
}

/** Reads a single WorkBuddy session's native title if present. */
export function readWorkbuddyNativeTitle(sessionId: string, home = homeDir()): string | undefined {
  if (!sessionId) return undefined;
  return readWorkbuddyNativeTitles(home).get(sessionId);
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
    } catch {
      // non-fatal
    } finally {
      db.close();
    }
  }
  return out;
}

/** Collects all known native session titles across Codex, WorkBuddy, and Antigravity metadata stores. */
export function readAllNativeTitles(home = homeDir()): NativeSessionTitle[] {
  const out: NativeSessionTitle[] = [];
  for (const [session_id, title] of readCodexNativeTitles(home)) {
    out.push({ tool: "codex", session_id, title });
  }
  for (const [session_id, title] of readWorkbuddyNativeTitles(home)) {
    out.push({ tool: "workbuddy", session_id, title });
  }
  for (const [session_id, title] of readAntigravityNativeTitles(home)) {
    out.push({ tool: "antigravity", session_id, title });
  }
  return out;
}
