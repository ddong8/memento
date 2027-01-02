// Native session discovery & SQLite/metadata readers for ACP agents (OpenCode, Kiro CLI, Gemini CLI, Copilot CLI)
// so conversations started or continued natively in each tool sync bidirectionally into Memento in real time.
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { homeDir } from "./config.js";
import { logDaemonDiagIfUnexpected } from "./diag-log.js";

/** Tools whose sessions live in a SQLite store and go up as normalized JSONL (watcher/sync-files.ts). */
export type SqliteSessionToolId = "opencode" | "kiro" | "codex" | "alma";

export interface ExtractedAcpSession {
  toolId: "opencode" | "kiro" | "alma";
  sessionId: string;
  relativePath: string;
  content: string;
  updatedMs: number;
  title?: string;
  cwd?: string;
  project?: string;
}

export interface SqliteDbLike {
  prepare: (sql: string) => {
    all: (...args: unknown[]) => Record<string, unknown>[];
    get: (...args: unknown[]) => Record<string, unknown> | undefined;
  };
  close: () => void;
}

export function openReadOnlySqlite(dbPath: string): SqliteDbLike | null {
  if (!existsSync(dbPath)) return null;
  try {
    const sqlite = (
      process as unknown as {
        getBuiltinModule?: (id: string) => {
          DatabaseSync?: new (path: string, opts?: { readOnly?: boolean }) => SqliteDbLike;
        };
      }
    ).getBuiltinModule?.("node:sqlite");
    if (!sqlite?.DatabaseSync) return null;
    return new sqlite.DatabaseSync(dbPath, { readOnly: true });
  } catch (err) {
    logDaemonDiagIfUnexpected("acp-sync.openSqlite", err, { dbPath });
    return null;
  }
}

export function tableSet(db: SqliteDbLike): Set<string> {
  try {
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
    return new Set(rows.map((r) => String(r.name ?? "")));
  } catch (err) {
    logDaemonDiagIfUnexpected("acp-sync.tableSet", err);
    return new Set();
  }
}

export function columnSet(db: SqliteDbLike, table: string): Set<string> {
  if (!/^[a-zA-Z0-9_]+$/.test(table)) return new Set();
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all();
    return new Set(rows.map((r) => String(r.name ?? "")));
  } catch (err) {
    logDaemonDiagIfUnexpected("acp-sync.columnSet", err, { table });
    return new Set();
  }
}

export function toIsoTimestamp(raw: unknown): string {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    const ms = raw > 1e11 ? raw : raw * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof raw === "string" && raw.trim()) {
    const s = raw.trim();
    if (/^\d+$/.test(s)) return toIsoTimestamp(Number(s));
    const parsed = Date.parse(s);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return "";
}

export function toEpochMs(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw > 1e11 ? raw : raw * 1000;
  }
  if (typeof raw === "string" && raw.trim()) {
    const s = raw.trim();
    if (/^\d+$/.test(s)) return toEpochMs(Number(s));
    const parsed = Date.parse(s);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

export function parseJsonSafe(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch (err) {
    logDaemonDiagIfUnexpected("acp-sync.parseJson", err, undefined, { ignoreSyntaxError: true });
    return null;
  }
}

export function firstLineTitle(text: string): string | undefined {
  const cleaned = text.replace(/[\r\n\t]+/g, " ").trim();
  return cleaned ? cleaned.slice(0, 80) : undefined;
}

// ── OpenCode (SQLite opencode.db + legacy storage) ─────────────────────────

export function openCodeDbCandidates(
  home = homeDir(),
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const out: string[] = [];
  const xdg = env.XDG_DATA_HOME?.trim();
  if (xdg) out.push(join(xdg, "opencode", "opencode.db"));
  out.push(join(home, ".local", "share", "opencode", "opencode.db"));
  if (platform === "darwin") {
    out.push(join(home, "Library", "Application Support", "opencode", "opencode.db"));
  } else if (platform === "win32") {
    const appData = env.APPDATA ?? join(home, "AppData", "Roaming");
    out.push(join(appData, "opencode", "opencode.db"));
    const localAppData = env.LOCALAPPDATA ?? join(home, "AppData", "Local");
    out.push(join(localAppData, "opencode", "opencode.db"));
  }
  return [...new Set(out)];
}

export function findOpenCodeDb(
  home = homeDir(),
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  return openCodeDbCandidates(home, platform, env).find((p) => existsSync(p)) ?? null;
}

/**
 * Lightweight read-only query of distinct non-empty session directories in OpenCode's SQLite DB.
 * Returns `null` when `node:sqlite` is unavailable or the DB cannot be queried, allowing callers to fall back.
 */
export function readOpenCodeDirectories(dbPath: string): string[] | null {
  const db = openReadOnlySqlite(dbPath);
  if (!db) return null;
  try {
    const tables = tableSet(db);
    const sessionTbl = tables.has("session") ? "session" : tables.has("session_v2") ? "session_v2" : null;
    if (!sessionTbl) return [];
    const sCols = columnSet(db, sessionTbl);
    const dirCol = sCols.has("directory") ? "directory" : sCols.has("cwd") ? "cwd" : null;
    if (!dirCol) return [];
    const rows = db
      .prepare(`SELECT DISTINCT ${dirCol} AS directory FROM ${sessionTbl} WHERE ${dirCol} IS NOT NULL AND ${dirCol} != '' LIMIT 500`)
      .all();
    const out: string[] = [];
    const seen = new Set<string>();
    for (const r of rows) {
      const dir = typeof r.directory === "string" ? r.directory.trim() : "";
      if (dir && !seen.has(dir)) {
        seen.add(dir);
        out.push(dir);
      }
    }
    return out;
  } catch (err) {
    logDaemonDiagIfUnexpected("acp-sync.readOpenCodeDirectories", err, { dbPath });
    return null;
  } finally {
    db.close();
  }
}

/**
 * Reads non-empty sessions from OpenCode's SQLite DB (`opencode.db`, read-only).
 * When `knownUpdatedMs` is supplied (`sessionId -> updatedMs`), unchanged sessions are skipped
 * before issuing child queries and JSON parsing.
 */
export function readOpenCodeSessions(dbPath: string, knownUpdatedMs?: ReadonlyMap<string, number>): ExtractedAcpSession[] {
  const db = openReadOnlySqlite(dbPath);
  if (!db) return [];
  try {
    const tables = tableSet(db);
    const sessionTbl = tables.has("session") ? "session" : tables.has("session_v2") ? "session_v2" : null;
    const messageTbl = tables.has("message") ? "message" : tables.has("session_message") ? "session_message" : null;
    const partTbl = tables.has("part") ? "part" : tables.has("session_part") ? "session_part" : null;
    if (!sessionTbl || !messageTbl) return [];

    const sCols = columnSet(db, sessionTbl);
    const mCols = columnSet(db, messageTbl);
    const pCols = partTbl ? columnSet(db, partTbl) : new Set<string>();

    const idCol = sCols.has("id") ? "id" : null;
    if (!idCol) return [];
    const dirCol = sCols.has("directory") ? "directory" : sCols.has("cwd") ? "cwd" : null;
    const titleCol = sCols.has("title") ? "title" : null;
    const updCol = sCols.has("time_updated") ? "time_updated" : sCols.has("updated_at") ? "updated_at" : null;
    const crtCol = sCols.has("time_created") ? "time_created" : sCols.has("created_at") ? "created_at" : null;

    const selectSess = [
      `${idCol} AS id`,
      dirCol ? `${dirCol} AS directory` : "'' AS directory",
      titleCol ? `${titleCol} AS title` : "'' AS title",
      updCol ? `${updCol} AS updated_at` : crtCol ? `${crtCol} AS updated_at` : "0 AS updated_at",
    ].join(", ");
    const orderSess = updCol ? `ORDER BY ${updCol} DESC` : "";
    const sessions = db.prepare(`SELECT ${selectSess} FROM ${sessionTbl} ${orderSess} LIMIT 500`).all();
    if (!sessions.length) return [];

    const mSessCol = mCols.has("session_id") ? "session_id" : null;
    if (!mSessCol) return [];
    const mIdCol = mCols.has("id") ? "id" : "rowid";
    const mDataCol = mCols.has("data") ? "data" : null;
    const mRoleCol = mCols.has("role") ? "role" : null;
    const mContentCol = mCols.has("content") ? "content" : null;
    const mCrtCol = mCols.has("time_created") ? "time_created" : mCols.has("created_at") ? "created_at" : null;
    const selectMsg = [
      mCols.has("id") ? "id" : "rowid AS id",
      mDataCol ? `${mDataCol} AS data` : "NULL AS data",
      mRoleCol ? `${mRoleCol} AS role` : "NULL AS role",
      mContentCol ? `${mContentCol} AS content` : "NULL AS content",
      mCrtCol ? `${mCrtCol} AS created_at` : "0 AS created_at",
    ].join(", ");
    const msgStmt = db.prepare(
      `SELECT ${selectMsg} FROM ${messageTbl} WHERE ${mSessCol} = ? ORDER BY ${mCrtCol ?? "rowid"} ASC, rowid ASC`,
    );

    let sessionPartStmt: ReturnType<SqliteDbLike["prepare"]> | null = null;
    if (partTbl && pCols.has("message_id")) {
      const pDataCol = pCols.has("data") ? "data" : null;
      const pTypeCol = pCols.has("type") ? "type" : null;
      const pTextCol = pCols.has("text") ? "text" : pCols.has("content") ? "content" : null;
      const pCrtCol = pCols.has("time_created") ? "time_created" : pCols.has("created_at") ? "created_at" : null;
      if (pCols.has("session_id")) {
        const selectPart = [
          "message_id AS message_id",
          pDataCol ? `${pDataCol} AS data` : "NULL AS data",
          pTypeCol ? `${pTypeCol} AS type` : "NULL AS type",
          pTextCol ? `${pTextCol} AS text` : "NULL AS text",
          pCrtCol ? `${pCrtCol} AS created_at` : "0 AS created_at",
        ].join(", ");
        sessionPartStmt = db.prepare(
          `SELECT ${selectPart} FROM ${partTbl} WHERE session_id = ? ORDER BY message_id ASC, ${pCrtCol ?? "rowid"} ASC, rowid ASC`,
        );
      } else {
        const selectPart = [
          "p.message_id AS message_id",
          pDataCol ? `p.${pDataCol} AS data` : "NULL AS data",
          pTypeCol ? `p.${pTypeCol} AS type` : "NULL AS type",
          pTextCol ? `p.${pTextCol} AS text` : "NULL AS text",
          pCrtCol ? `p.${pCrtCol} AS created_at` : "0 AS created_at",
        ].join(", ");
        sessionPartStmt = db.prepare(
          `SELECT ${selectPart} FROM ${partTbl} p INNER JOIN ${messageTbl} m ON m.${mIdCol} = p.message_id WHERE m.${mSessCol} = ? ORDER BY p.message_id ASC, p.${pCrtCol ?? "rowid"} ASC, p.rowid ASC`,
        );
      }
    }

    const results: ExtractedAcpSession[] = [];
    for (const s of sessions) {
      const sid = String(s.id ?? "").trim();
      if (!sid) continue;
      const updatedMs = toEpochMs(s.updated_at);
      if (updatedMs > 0 && knownUpdatedMs?.get(sid) === updatedMs) continue;
      const cwd = typeof s.directory === "string" && s.directory.trim() ? s.directory.trim() : undefined;
      const rawTitle = typeof s.title === "string" && s.title.trim() ? s.title.trim() : undefined;
      const msgs = msgStmt.all(sid);
      if (!msgs.length) continue;

      const partsByMsg = new Map<string, Record<string, unknown>[]>();
      if (sessionPartStmt) {
        for (const p of sessionPartStmt.all(sid)) {
          if (p.message_id === null || p.message_id === undefined) continue;
          const key = String(p.message_id);
          let bucket = partsByMsg.get(key);
          if (!bucket) {
            bucket = [];
            partsByMsg.set(key, bucket);
          }
          bucket.push(p);
        }
      }

      const lines: string[] = [];
      let derivedTitle = rawTitle;

      for (const m of msgs) {
        const mData = parseJsonSafe(m.data);
        const role = String(m.role ?? mData?.role ?? "").toLowerCase();
        const timeObj = parseJsonSafe(mData?.time);
        const ts = toIsoTimestamp(timeObj?.created ?? m.created_at ?? mData?.created_at);
        const parts = m.id !== null && m.id !== undefined ? (partsByMsg.get(String(m.id)) ?? []) : [];

        if (parts.length > 0) {
          for (const p of parts) {
            const pData = parseJsonSafe(p.data);
            const pType = String(p.type ?? pData?.type ?? "").toLowerCase();
            const pTs = toIsoTimestamp(p.created_at) || ts;
            if (pType === "text") {
              const text = String(pData?.text ?? p.text ?? "").trim();
              if (!text) continue;
              if (role === "user") {
                if (!derivedTitle) derivedTitle = firstLineTitle(text);
                lines.push(JSON.stringify({ type: "user", role: "user", content: text, timestamp: pTs }));
              } else if (role === "assistant") {
                lines.push(JSON.stringify({ type: "assistant", role: "assistant", content: text, timestamp: pTs }));
              }
            } else if (pType === "reasoning" || pType === "thinking") {
              const thought = String(pData?.text ?? pData?.thinking ?? p.text ?? "").trim();
              if (thought) {
                lines.push(JSON.stringify({ type: "reasoning", role: "assistant", content: "[AI 思考过程]", thinking: thought, timestamp: pTs }));
              }
            } else if (pType === "tool" || pType === "tool-invocation" || pType === "tool_call") {
              const toolName = String(pData?.tool ?? pData?.toolName ?? pData?.name ?? "tool");
              const stateObj = parseJsonSafe(pData?.state);
              const rawInput = stateObj?.input ?? pData?.input ?? pData?.args ?? "";
              const toolInput = typeof rawInput === "string" ? rawInput : JSON.stringify(rawInput ?? "");
              const rawStatus = String(stateObj?.status ?? pData?.status ?? "succeeded");
              const status = rawStatus === "error" || rawStatus === "failed" ? "failed" : rawStatus === "running" || rawStatus === "pending" ? "running" : "succeeded";
              lines.push(JSON.stringify({ type: "tool_call", role: "tool", tool_name: toolName, tool_input: toolInput.slice(0, 2000), status, timestamp: pTs }));
              const out = stateObj?.output ?? stateObj?.error ?? pData?.output ?? "";
              const outStr = typeof out === "string" ? out.trim() : out ? JSON.stringify(out) : "";
              if (outStr) {
                lines.push(JSON.stringify({ type: "tool_result", role: "tool", tool_name: toolName, content: outStr.slice(0, 4000), status, timestamp: pTs }));
              }
            }
          }
        } else {
          const text = String(m.content ?? mData?.content ?? mData?.text ?? "").trim();
          if (text && (role === "user" || role === "assistant")) {
            if (role === "user" && !derivedTitle) derivedTitle = firstLineTitle(text);
            lines.push(JSON.stringify({ type: role, role, content: text, timestamp: ts }));
          }
        }
      }

      if (!lines.length) continue;
      results.push({
        toolId: "opencode",
        sessionId: sid,
        relativePath: `sessions/${sid}.jsonl`,
        content: lines.join("\n"),
        updatedMs: updatedMs || Date.now(),
        ...(derivedTitle ? { title: derivedTitle } : {}),
        ...(cwd ? { cwd, project: basename(cwd) } : {}),
      });
    }
    return results;
  } catch (err) {
    logDaemonDiagIfUnexpected("acp-sync.readOpenCodeSessions", err, { dbPath });
    return [];
  } finally {
    db.close();
  }
}

// ── Kiro CLI / Amazon Q Developer CLI (SQLite data.sqlite3) ───────────────

export function kiroDbCandidates(
  home = homeDir(),
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const out: string[] = [];
  if (platform === "darwin") {
    out.push(join(home, "Library", "Application Support", "kiro-cli", "data.sqlite3"));
    out.push(join(home, "Library", "Application Support", "amazon-q", "data.sqlite3"));
  } else if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA ?? join(home, "AppData", "Local");
    out.push(join(localAppData, "kiro-cli", "data.sqlite3"));
    out.push(join(localAppData, "amazon-q", "data.sqlite3"));
  } else {
    const xdg = env.XDG_DATA_HOME?.trim();
    if (xdg) {
      out.push(join(xdg, "kiro-cli", "data.sqlite3"));
      out.push(join(xdg, "amazon-q", "data.sqlite3"));
    }
    out.push(join(home, ".local", "share", "kiro-cli", "data.sqlite3"));
    out.push(join(home, ".local", "share", "amazon-q", "data.sqlite3"));
  }
  out.push(join(home, ".kiro", "data.sqlite3"));
  out.push(join(home, ".aws", "amazonq", "data.sqlite3"));
  return [...new Set(out)];
}

export function findKiroDb(
  home = homeDir(),
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  return kiroDbCandidates(home, platform, env).find((p) => existsSync(p)) ?? null;
}

function extractKiroPromptText(userEntry: Record<string, unknown>): string {
  const content = userEntry.content;
  if (typeof content === "string") return content.trim();
  const cObj = parseJsonSafe(content);
  if (cObj) {
    const promptObj = parseJsonSafe(cObj.Prompt);
    if (typeof promptObj?.prompt === "string") return promptObj.prompt.trim();
    if (typeof cObj.prompt === "string") return cObj.prompt.trim();
    if (typeof cObj.text === "string") return cObj.text.trim();
  }
  if (typeof userEntry.prompt === "string") return userEntry.prompt.trim();
  return "";
}

function extractKiroAssistantEntries(asstEntry: Record<string, unknown>, ts: string, out: string[]): void {
  const resp = parseJsonSafe(asstEntry.Response);
  if (resp && typeof resp.content === "string" && resp.content.trim()) {
    out.push(JSON.stringify({ type: "assistant", role: "assistant", content: resp.content.trim(), timestamp: ts }));
    return;
  }
  const toolUse = parseJsonSafe(asstEntry.ToolUse);
  if (toolUse) {
    if (typeof toolUse.content === "string" && toolUse.content.trim()) {
      out.push(JSON.stringify({ type: "assistant", role: "assistant", content: toolUse.content.trim(), timestamp: ts }));
    }
    if (Array.isArray(toolUse.tool_uses)) {
      for (const tu of toolUse.tool_uses) {
        const rec = parseJsonSafe(tu);
        if (!rec) continue;
        const name = String(rec.name ?? rec.orig_name ?? "tool");
        const args = rec.args ?? rec.orig_args ?? rec.input ?? "";
        const inp = typeof args === "string" ? args : JSON.stringify(args);
        out.push(JSON.stringify({ type: "tool_call", role: "tool", tool_name: name, tool_input: inp.slice(0, 2000), status: "succeeded", timestamp: ts }));
      }
    }
    return;
  }
  if (typeof asstEntry.content === "string" && asstEntry.content.trim()) {
    out.push(JSON.stringify({ type: "assistant", role: "assistant", content: asstEntry.content.trim(), timestamp: ts }));
  }
}

/**
 * Lightweight read-only query of distinct non-empty workspace directories in Kiro CLI's SQLite DB.
 * Avoids reading and parsing full conversation `value` JSON blobs when the directory column (`key`) is present.
 * Returns `null` when `node:sqlite` is unavailable or the DB cannot be queried.
 */
export function readKiroDirectories(dbPath: string): string[] | null {
  const db = openReadOnlySqlite(dbPath);
  if (!db) return null;
  try {
    const tables = tableSet(db);
    const tbl = tables.has("conversations_v2") ? "conversations_v2" : tables.has("conversations") ? "conversations" : null;
    if (!tbl) return [];
    const cols = columnSet(db, tbl);
    const dirCol = cols.has("key")
      ? "key"
      : cols.has("workspace_path")
        ? "workspace_path"
        : cols.has("directory")
          ? "directory"
          : cols.has("cwd")
            ? "cwd"
            : null;
    const out: string[] = [];
    const seen = new Set<string>();
    const addRows = (rows: Record<string, unknown>[]) => {
      for (const r of rows) {
        const dir = typeof r.directory === "string" ? r.directory.trim() : "";
        if (dir && !seen.has(dir)) {
          seen.add(dir);
          out.push(dir);
        }
      }
    };
    if (dirCol) {
      addRows(
        db
          .prepare(`SELECT DISTINCT ${dirCol} AS directory FROM ${tbl} WHERE ${dirCol} IS NOT NULL AND ${dirCol} != '' LIMIT 500`)
          .all(),
      );
    }
    if (out.length === 0 && cols.has("value")) {
      try {
        addRows(
          db
            .prepare(
              `SELECT DISTINCT json_extract(value, '$.workspace_path') AS directory FROM ${tbl} WHERE value IS NOT NULL AND json_valid(value) AND json_extract(value, '$.workspace_path') IS NOT NULL AND json_extract(value, '$.workspace_path') != '' LIMIT 500`,
            )
            .all(),
        );
      } catch (err) {
        logDaemonDiagIfUnexpected("acp-sync.readKiroDirectories.jsonExtract", err, { dbPath });
      }
    }
    return out;
  } catch (err) {
    logDaemonDiagIfUnexpected("acp-sync.readKiroDirectories", err, { dbPath });
    return null;
  } finally {
    db.close();
  }
}

/**
 * Reads non-empty conversations from Kiro CLI's SQLite DB (`data.sqlite3`, read-only).
 * When `knownUpdatedMs` is supplied (`sessionId -> updatedMs`), unchanged rows skip fetching
 * and parsing huge JSON `value` blobs.
 */
export function readKiroSessions(dbPath: string, knownUpdatedMs?: ReadonlyMap<string, number>): ExtractedAcpSession[] {
  const db = openReadOnlySqlite(dbPath);
  if (!db) return [];
  try {
    const tables = tableSet(db);
    const tbl = tables.has("conversations_v2") ? "conversations_v2" : tables.has("conversations") ? "conversations" : null;
    if (!tbl) return [];
    const cols = columnSet(db, tbl);
    if (!cols.has("value")) return [];

    const keyExpr = cols.has("key") ? "key" : "'' AS key";
    const convIdExpr = cols.has("conversation_id") ? "conversation_id" : "'' AS conversation_id";
    const updExpr = cols.has("updated_at") ? "updated_at" : cols.has("created_at") ? "created_at AS updated_at" : "0 AS updated_at";
    const orderBy = cols.has("updated_at") ? "ORDER BY updated_at DESC" : "";

    let rows: Record<string, unknown>[];
    let valStmt: ReturnType<SqliteDbLike["prepare"]> | null = null;
    const canPreFilter = Boolean(
      knownUpdatedMs && knownUpdatedMs.size > 0 && cols.has("conversation_id") && (cols.has("updated_at") || cols.has("created_at")),
    );
    if (canPreFilter) {
      const metaRows = db.prepare(`SELECT ${keyExpr}, ${convIdExpr}, ${updExpr} FROM ${tbl} ${orderBy} LIMIT 500`).all();
      const missingId = metaRows.some((r) => !String(r.conversation_id ?? "").trim());
      if (missingId) {
        rows = db.prepare(`SELECT ${keyExpr}, ${convIdExpr}, value, ${updExpr} FROM ${tbl} ${orderBy} LIMIT 500`).all();
      } else {
        rows = metaRows.filter((r) => {
          const sid = String(r.conversation_id ?? "").trim();
          const upd = toEpochMs(r.updated_at);
          return !(sid && upd > 0 && knownUpdatedMs!.get(sid) === upd);
        });
        if (!rows.length) return [];
        valStmt = db.prepare(`SELECT value FROM ${tbl} WHERE conversation_id = ? LIMIT 1`);
      }
    } else {
      rows = db.prepare(`SELECT ${keyExpr}, ${convIdExpr}, value, ${updExpr} FROM ${tbl} ${orderBy} LIMIT 500`).all();
    }

    const results: ExtractedAcpSession[] = [];
    for (const row of rows) {
      const rowSid = String(row.conversation_id || "").trim();
      const rowUpdatedMs = toEpochMs(row.updated_at);
      if (rowSid && rowUpdatedMs > 0 && knownUpdatedMs?.get(rowSid) === rowUpdatedMs) continue;
      const rawValue = valStmt ? valStmt.get(rowSid)?.value : row.value;
      const state = parseJsonSafe(rawValue);
      if (!state) continue;
      const sid = rowSid || String(state.conversation_id || state.id || "").trim();
      if (!sid) continue;
      const updatedMs = rowUpdatedMs || toEpochMs(state.updated_at || state.created_at);
      if (updatedMs > 0 && knownUpdatedMs?.get(sid) === updatedMs) continue;
      const cwd = String(row.key || state.workspace_path || "").trim() || undefined;
      const lines: string[] = [];
      let title: string | undefined = typeof state.title === "string" && state.title.trim() ? state.title.trim() : undefined;

      // Schema A: Rust serde ConversationState.history = [{ user, assistant }, ...]
      if (Array.isArray(state.history)) {
        for (const item of state.history) {
          const entry = parseJsonSafe(item);
          if (!entry) continue;
          const userRec = parseJsonSafe(entry.user);
          const asstRec = parseJsonSafe(entry.assistant);
          const uTs = toIsoTimestamp(userRec?.timestamp ?? entry.timestamp);
          if (userRec) {
            const uText = extractKiroPromptText(userRec);
            if (uText) {
              if (!title) title = firstLineTitle(uText);
              lines.push(JSON.stringify({ type: "user", role: "user", content: uText, timestamp: uTs }));
            }
            const cObj = parseJsonSafe(userRec.content);
            const toolResults = parseJsonSafe(cObj?.ToolUseResults);
            if (Array.isArray(toolResults?.tool_use_results)) {
              for (const tr of toolResults.tool_use_results) {
                const trObj = parseJsonSafe(tr);
                if (!trObj) continue;
                const status = String(trObj.status ?? "Success").toLowerCase() === "error" ? "failed" : "succeeded";
                const rawOut = trObj.content ?? trObj.output ?? "";
                const outStr = typeof rawOut === "string" ? rawOut : JSON.stringify(rawOut);
                if (outStr.trim()) {
                  lines.push(JSON.stringify({ type: "tool_result", role: "tool", content: outStr.trim().slice(0, 4000), status, timestamp: uTs }));
                }
              }
            }
          }
          if (asstRec) {
            const aTs = toIsoTimestamp(asstRec.timestamp) || uTs;
            extractKiroAssistantEntries(asstRec, aTs, lines);
          }
        }
      }

      // Schema B: flat messages = [{ role, content, tool_uses, tool_results, timestamp }, ...]
      if (!lines.length && Array.isArray(state.messages)) {
        for (const item of state.messages) {
          const m = parseJsonSafe(item);
          if (!m) continue;
          const role = String(m.role ?? "").toLowerCase();
          const ts = toIsoTimestamp(m.timestamp ?? state.updated_at);
          const content = typeof m.content === "string" ? m.content.trim() : "";
          if ((role === "user" || role === "assistant") && content) {
            if (role === "user" && !title) title = firstLineTitle(content);
            lines.push(JSON.stringify({ type: role, role, content, timestamp: ts }));
          }
          if (Array.isArray(m.tool_uses)) {
            for (const tu of m.tool_uses) {
              const rec = parseJsonSafe(tu);
              if (!rec) continue;
              const name = String(rec.tool_name ?? rec.name ?? "tool");
              const inp = typeof rec.input === "string" ? rec.input : JSON.stringify(rec.input ?? "");
              lines.push(JSON.stringify({ type: "tool_call", role: "tool", tool_name: name, tool_input: inp.slice(0, 2000), status: "succeeded", timestamp: ts }));
            }
          }
        }
      }

      if (!lines.length) continue;
      results.push({
        toolId: "kiro",
        sessionId: sid,
        relativePath: `sessions/${sid}.jsonl`,
        content: lines.join("\n"),
        updatedMs: updatedMs || Date.now(),
        ...(title ? { title } : {}),
        ...(cwd ? { cwd, project: basename(cwd) } : {}),
      });
    }
    return results;
  } catch (err) {
    logDaemonDiagIfUnexpected("acp-sync.readKiroSessions", err, { dbPath });
    return [];
  } finally {
    db.close();
  }
}

// ── File-based ACP metadata helpers (Gemini CLI & Copilot CLI) ────────────

/** Reads `~/.gemini/tmp/<projectDir>/.project_root`, which stores the absolute workspace root path. */
export function readGeminiProjectRoot(chatFileOrProjectDir: string): string | undefined {
  const norm = chatFileOrProjectDir.replace(/\\/g, "/");
  const dir = norm.includes("/chats/") ? dirname(dirname(chatFileOrProjectDir)) : chatFileOrProjectDir;
  try {
    const raw = readFileSync(join(dir, ".project_root"), "utf8").trim();
    return raw || undefined;
  } catch (err) {
    logDaemonDiagIfUnexpected("acp-sync.readGeminiProjectRoot", err, { dir });
    return undefined;
  }
}

/** Reads `cwd` or `git_root` from GitHub Copilot CLI's `~/.copilot/session-state/<sid>/workspace.yaml`. */
export function readCopilotWorkspaceCwd(sessionFileOrDir: string): string | undefined {
  const dir = sessionFileOrDir.endsWith(".jsonl") ? dirname(sessionFileOrDir) : sessionFileOrDir;
  try {
    const raw = readFileSync(join(dir, "workspace.yaml"), "utf8");
    const m = /^\s*(?:cwd|git_root)\s*:\s*["']?([^"'\r\n]+)["']?\s*$/m.exec(raw);
    return m?.[1]?.trim() || undefined;
  } catch (err) {
    logDaemonDiagIfUnexpected("acp-sync.readCopilotWorkspaceCwd", err, { dir });
    return undefined;
  }
}
