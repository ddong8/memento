import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import * as zlib from "node:zlib";

import { homeDir } from "./config.js";
import { logDaemonDiagIfUnexpected } from "./diag-log.js";

const MAX_ZSTD_OUTPUT_BYTES = 128 * 1024 * 1024;
const MAX_FALLBACK_THREADS = 500;
const MAX_TOOL_OUTPUT_CHARS = 16 * 1024;

type ZstdZlib = typeof zlib & {
  zstdDecompressSync?: (input: Uint8Array, options?: { maxOutputLength?: number }) => Buffer;
};

interface SqliteRoDb {
  prepare: (sql: string) => {
    all: (...args: unknown[]) => Record<string, unknown>[];
    get: (...args: unknown[]) => Record<string, unknown> | undefined;
  };
  exec: (sql: string) => void;
  close: () => void;
}

interface SqliteRwDb extends SqliteRoDb {
  prepare: (sql: string) => {
    all: (...args: unknown[]) => Record<string, unknown>[];
    get: (...args: unknown[]) => Record<string, unknown> | undefined;
    run: (...args: unknown[]) => { changes?: number };
  };
}

interface SqliteBuiltinModule {
  DatabaseSync?: new (path: string, opts?: { readOnly?: boolean }) => SqliteRwDb;
}

export interface CodexStateThread {
  id: string;
  rolloutPath: string;
  cwd?: string;
  title?: string;
  name?: string;
  model?: string;
  updatedAtMs: number;
  createdAtMs: number;
  archived: boolean;
}

export interface CodexSqliteExport {
  content: string;
  updatedMs: number;
  relativePath: string;
  cwd?: string;
  title?: string;
}

export interface ExtractedCodexSqliteSession {
  toolId: "codex";
  sessionId: string;
  relativePath: string;
  content: string;
  updatedMs: number;
  title?: string;
  cwd?: string;
  project?: string;
}

function getSqliteModule(): SqliteBuiltinModule | undefined {
  return (
    process as unknown as {
      getBuiltinModule?: (id: string) => SqliteBuiltinModule | undefined;
    }
  ).getBuiltinModule?.("node:sqlite");
}

function openReadOnlySqlite(dbPath: string): SqliteRoDb | null {
  if (!existsSync(dbPath)) return null;
  try {
    const sqlite = getSqliteModule();
    if (!sqlite?.DatabaseSync) return null;
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 1000");
    } catch (err) {
      logDaemonDiagIfUnexpected("codex-sqlite.busyTimeout", err, { dbPath });
    }
    return db;
  } catch (err) {
    logDaemonDiagIfUnexpected("codex-sqlite.openReadOnly", err, { dbPath });
    return null;
  }
}

function openReadWriteSqlite(dbPath: string): SqliteRwDb | null {
  if (!existsSync(dbPath)) return null;
  try {
    const sqlite = getSqliteModule();
    if (!sqlite?.DatabaseSync) return null;
    const db = new sqlite.DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA busy_timeout = 1500");
    } catch (err) {
      logDaemonDiagIfUnexpected("codex-sqlite.rwBusyTimeout", err, { dbPath });
    }
    return db;
  } catch (err) {
    logDaemonDiagIfUnexpected("codex-sqlite.openReadWrite", err, { dbPath });
    return null;
  }
}

function tableSet(db: SqliteRoDb): Set<string> {
  try {
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
    return new Set(rows.map((r) => String(r.name ?? "")));
  } catch (err) {
    logDaemonDiagIfUnexpected("codex-sqlite.tableSet", err);
    return new Set();
  }
}

function columnSet(db: SqliteRoDb, table: string): Set<string> {
  if (!/^[a-zA-Z0-9_]+$/.test(table)) return new Set();
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all();
    return new Set(rows.map((r) => String(r.name ?? "")));
  } catch (err) {
    logDaemonDiagIfUnexpected("codex-sqlite.columnSet", err, { table });
    return new Set();
  }
}

function toEpochMs(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw > 1e11 ? Math.trunc(raw) : Math.trunc(raw * 1000);
  }
  if (typeof raw === "string" && raw.trim()) {
    const s = raw.trim();
    if (/^\d+$/.test(s)) return toEpochMs(Number(s));
    const parsed = Date.parse(s);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function toIsoTimestamp(raw: unknown): string {
  const ms = toEpochMs(raw);
  if (ms > 0) return new Date(ms).toISOString();
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return new Date().toISOString();
}

function parseJsonSafe(raw: unknown): unknown {
  if (typeof raw !== "string") return raw ?? null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch (err) {
    logDaemonDiagIfUnexpected("codex-sqlite.parseJson", err, undefined, { ignoreSyntaxError: true });
    return null;
  }
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

function cleanSingleLine(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(/[\r\n\t]+/g, " ").trim();
  return cleaned ? cleaned.slice(0, maxLen) : undefined;
}

function canonicalCodexRelativePath(rolloutPath: string | undefined, sessionId: string): string {
  if (rolloutPath) {
    const norm = rolloutPath.replace(/\\/g, "/");
    const idx = norm.indexOf("/sessions/");
    if (idx !== -1) {
      const rel = norm.slice(idx + 1).replace(/\.zst$/i, "");
      if (rel.endsWith(".jsonl")) return rel;
    }
  }
  return `sessions/sqlite/${sessionId}.jsonl`;
}

/** Resolves Codex's home directory, respecting `CODEX_HOME` only for the real current user home. */
export function codexHomeDir(home = homeDir()): string {
  const custom = home === homeDir() ? process.env.CODEX_HOME?.trim() : undefined;
  return custom || join(home, ".codex");
}

/** Whether the current Node.js runtime exposes built-in `zlib.zstdDecompressSync`. */
export function canDecompressZstd(): boolean {
  return typeof (zlib as ZstdZlib).zstdDecompressSync === "function";
}

/** Safely decompresses a Zstandard-compressed Codex rollout buffer with an output size guard (default 128 MB). */
export function decompressCodexZstd(buf: Buffer, maxOutputBytes = MAX_ZSTD_OUTPUT_BYTES): Buffer | null {
  const decompress = (zlib as ZstdZlib).zstdDecompressSync;
  if (typeof decompress !== "function" || !buf.length) return null;
  try {
    const out = decompress(buf, { maxOutputLength: maxOutputBytes });
    if (out.byteLength > maxOutputBytes) return null;
    return Buffer.isBuffer(out) ? out : Buffer.from(out);
  } catch (err) {
    logDaemonDiagIfUnexpected("codex-sqlite.decompressZstd", err);
    return null;
  }
}

/** Picks the highest-numbered `state_<N>.sqlite` or `thread_history_<N>.sqlite` inside `codexRoot`. */
export function findLatestCodexSqlite(codexRoot: string, prefix: "state_" | "thread_history_"): string | null {
  if (!existsSync(codexRoot)) return null;
  const pattern = prefix === "state_" ? /^state_(\d+)\.sqlite$/ : /^thread_history_(\d+)\.sqlite$/;
  let bestVersion = -1;
  let bestName: string | null = null;
  try {
    for (const name of readdirSync(codexRoot)) {
      const m = pattern.exec(name);
      if (!m) continue;
      const version = Number(m[1]);
      if (Number.isFinite(version) && version > bestVersion) {
        bestVersion = version;
        bestName = name;
      }
    }
  } catch (err) {
    logDaemonDiagIfUnexpected("codex-sqlite.findLatest", err, { codexRoot, prefix });
    return null;
  }
  return bestName ? join(codexRoot, bestName) : null;
}

function buildStateThreadSelect(cols: Set<string>): string {
  return [
    "id AS id",
    cols.has("rollout_path") ? "rollout_path AS rollout_path" : "'' AS rollout_path",
    cols.has("cwd") ? "cwd AS cwd" : "NULL AS cwd",
    cols.has("title") ? "title AS title" : "NULL AS title",
    cols.has("name") ? "name AS name" : "NULL AS name",
    cols.has("model") ? "model AS model" : "NULL AS model",
    cols.has("updated_at") ? "updated_at AS updated_at" : "0 AS updated_at",
    cols.has("updated_at_ms") ? "updated_at_ms AS updated_at_ms" : "0 AS updated_at_ms",
    cols.has("created_at") ? "created_at AS created_at" : "0 AS created_at",
    cols.has("created_at_ms") ? "created_at_ms AS created_at_ms" : "0 AS created_at_ms",
    cols.has("archived") ? "archived AS archived" : "0 AS archived",
  ].join(", ");
}

function mapStateThreadRow(row: Record<string, unknown>): CodexStateThread | null {
  const id = typeof row.id === "string" ? row.id.trim() : "";
  if (!id) return null;
  const rolloutPath = typeof row.rollout_path === "string" ? row.rollout_path.trim() : "";
  const cwd = typeof row.cwd === "string" && row.cwd.trim() ? row.cwd.trim() : undefined;
  const title = cleanSingleLine(row.title, 200);
  const name = cleanSingleLine(row.name, 200);
  const model = typeof row.model === "string" && row.model.trim() ? row.model.trim() : undefined;
  const updatedAtMs = Math.max(toEpochMs(row.updated_at_ms), toEpochMs(row.updated_at));
  const createdAtMs = Math.max(toEpochMs(row.created_at_ms), toEpochMs(row.created_at));
  const archived = Boolean(row.archived && Number(row.archived) !== 0);
  return {
    id,
    rolloutPath,
    ...(cwd ? { cwd } : {}),
    ...(title ? { title } : {}),
    ...(name ? { name } : {}),
    ...(model ? { model } : {}),
    updatedAtMs,
    createdAtMs,
    archived,
  };
}

/** Reads thread index rows from the latest `state_*.sqlite` database (read-only, schema-tolerant). */
export function readCodexStateThreads(codexRoot: string): CodexStateThread[] {
  const dbPath = findLatestCodexSqlite(codexRoot, "state_");
  if (!dbPath) return [];
  const db = openReadOnlySqlite(dbPath);
  if (!db) return [];
  try {
    const tables = tableSet(db);
    if (!tables.has("threads")) return [];
    const cols = columnSet(db, "threads");
    if (!cols.has("id")) return [];
    const select = buildStateThreadSelect(cols);
    const rows = db.prepare(`SELECT ${select} FROM threads WHERE id IS NOT NULL`).all();
    const threads: CodexStateThread[] = [];
    for (const row of rows) {
      const mapped = mapStateThreadRow(row);
      if (mapped) threads.push(mapped);
    }
    threads.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    return threads;
  } catch (err) {
    logDaemonDiagIfUnexpected("codex-sqlite.readStateThreads", err, { dbPath });
    return [];
  } finally {
    db.close();
  }
}

/** Fast indexed lookup of a single thread row from the latest `state_*.sqlite` database. */
export function readCodexStateThreadById(codexRoot: string, sessionId: string): CodexStateThread | null {
  if (!sessionId) return null;
  const dbPath = findLatestCodexSqlite(codexRoot, "state_");
  if (!dbPath) return null;
  const db = openReadOnlySqlite(dbPath);
  if (!db) return null;
  try {
    const tables = tableSet(db);
    if (!tables.has("threads")) return null;
    const cols = columnSet(db, "threads");
    if (!cols.has("id")) return null;
    const select = buildStateThreadSelect(cols);
    const row = db.prepare(`SELECT ${select} FROM threads WHERE id = ? LIMIT 1`).get(sessionId);
    return row ? mapStateThreadRow(row) : null;
  } catch (err) {
    logDaemonDiagIfUnexpected("codex-sqlite.readStateThreadById", err, { dbPath, sessionId });
    return null;
  } finally {
    db.close();
  }
}

/**
 * Extracts workspace roots from `.codex-global-state.sqlite` (`settings` table)
 * and `state_*.sqlite` (`project_roots` + distinct `threads.cwd`).
 */
export function readCodexGlobalStateWorkspaces(codexRoot: string): Array<{ path: string; name?: string }> {
  const results: Array<{ path: string; name?: string }> = [];
  const seen = new Set<string>();
  const add = (rawPath: unknown, rawName?: unknown) => {
    if (typeof rawPath !== "string") return;
    const p = rawPath.trim();
    if (!p || seen.has(p)) return;
    seen.add(p);
    const name = typeof rawName === "string" && rawName.trim() ? rawName.trim() : undefined;
    results.push(name ? { path: p, name } : { path: p });
  };

  // 1) `.codex-global-state.sqlite` settings
  const globalDbPath = join(codexRoot, ".codex-global-state.sqlite");
  const globalDb = openReadOnlySqlite(globalDbPath);
  if (globalDb) {
    try {
      const tables = tableSet(globalDb);
      if (tables.has("settings")) {
        const rows = globalDb
          .prepare(
            `SELECT key, value FROM settings
             WHERE key = 'local-projects'
                OR key LIKE 'electron-owner-value:local-projects:%'
                OR key = 'electron-saved-workspace-roots'
                OR key LIKE 'electron-owner-value:electron-saved-workspace-roots:%'
                OR key = 'active-workspace-roots'
                OR key LIKE 'electron-owner-value:active-workspace-roots:%'`,
          )
          .all();
        // Process local-projects first so named entries win deduplication over bare root paths.
        const projectRows: Record<string, unknown>[] = [];
        const rootRows: Record<string, unknown>[] = [];
        for (const row of rows) {
          const k = String(row.key ?? "");
          if (k === "local-projects" || k.startsWith("electron-owner-value:local-projects:")) {
            projectRows.push(row);
          } else {
            rootRows.push(row);
          }
        }
        for (const row of projectRows) {
          const parsed = asRecord(parseJsonSafe(row.value));
          if (!parsed) continue;
          for (const entry of Object.values(parsed)) {
            const rec = asRecord(entry);
            if (!rec) continue;
            const name = typeof rec.name === "string" ? rec.name.trim() : undefined;
            if (Array.isArray(rec.rootPaths)) {
              for (const r of rec.rootPaths) add(r, name);
            }
          }
        }
        for (const row of rootRows) {
          const parsed = parseJsonSafe(row.value);
          if (Array.isArray(parsed)) {
            for (const r of parsed) add(r);
          }
        }
      }
    } catch (err) {
      logDaemonDiagIfUnexpected("codex-sqlite.readGlobalStateWorkspaces", err, { globalDbPath });
    } finally {
      globalDb.close();
    }
  }

  // 2) `state_*.sqlite` project_roots + distinct threads.cwd
  const stateDbPath = findLatestCodexSqlite(codexRoot, "state_");
  if (stateDbPath) {
    const stateDb = openReadOnlySqlite(stateDbPath);
    if (stateDb) {
      try {
        const tables = tableSet(stateDb);
        if (tables.has("project_roots")) {
          const prCols = columnSet(stateDb, "project_roots");
          if (prCols.has("path")) {
            if (tables.has("projects") && prCols.has("project_id")) {
              const pCols = columnSet(stateDb, "projects");
              if (pCols.has("id") && pCols.has("name")) {
                const rows = stateDb
                  .prepare(
                    "SELECT pr.path AS path, p.name AS name FROM project_roots pr LEFT JOIN projects p ON p.id = pr.project_id WHERE pr.path IS NOT NULL AND pr.path != ''",
                  )
                  .all();
                for (const r of rows) add(r.path, r.name);
              }
            } else {
              const rows = stateDb
                .prepare("SELECT path FROM project_roots WHERE path IS NOT NULL AND path != ''")
                .all();
              for (const r of rows) add(r.path);
            }
          }
        }
        if (tables.has("threads")) {
          const tCols = columnSet(stateDb, "threads");
          if (tCols.has("cwd")) {
            const rows = stateDb
              .prepare("SELECT DISTINCT cwd FROM threads WHERE cwd IS NOT NULL AND cwd != '' LIMIT 1000")
              .all();
            for (const r of rows) add(r.cwd);
          }
        }
      } catch (err) {
        logDaemonDiagIfUnexpected("codex-sqlite.readStateWorkspaces", err, { stateDbPath });
      } finally {
        stateDb.close();
      }
    }
  }

  return results;
}

function extractUserMessageText(item: Record<string, unknown>): string {
  const content = item.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === "string" && part.trim()) {
        parts.push(part);
        continue;
      }
      const rec = asRecord(part);
      if (!rec) continue;
      if (typeof rec.text === "string" && rec.text.trim()) {
        parts.push(rec.text);
      }
    }
    return parts.join("\n").trim();
  }
  if (typeof item.text === "string") return item.text.trim();
  if (typeof item.message === "string") return item.message.trim();
  return "";
}

function extractAgentMessageText(item: Record<string, unknown>): string {
  if (typeof item.text === "string" && item.text.trim()) return item.text.trim();
  if (Array.isArray(item.content)) {
    const parts: string[] = [];
    for (const part of item.content) {
      if (typeof part === "string" && part.trim()) {
        parts.push(part);
        continue;
      }
      const rec = asRecord(part);
      if (rec && typeof rec.text === "string" && rec.text.trim()) {
        parts.push(rec.text);
      }
    }
    if (parts.length) return parts.join("\n").trim();
  }
  if (typeof item.message === "string" && item.message.trim()) return item.message.trim();
  return "";
}

function extractMcpOutputText(item: Record<string, unknown>): string {
  const err = item.error;
  if (typeof err === "string" && err.trim()) return err.trim();
  if (err && typeof err === "object") return JSON.stringify(err);
  const res = item.result ?? item.output;
  if (res === undefined || res === null) return "";
  if (typeof res === "string") return res.trim();
  const rec = asRecord(res);
  if (rec && Array.isArray(rec.content)) {
    const parts: string[] = [];
    for (const block of rec.content) {
      if (typeof block === "string" && block.trim()) {
        parts.push(block);
        continue;
      }
      const bRec = asRecord(block);
      if (bRec && typeof bRec.text === "string" && bRec.text.trim()) {
        parts.push(bRec.text);
      }
    }
    if (parts.length) return parts.join("\n").trim();
  }
  return JSON.stringify(res);
}

function projectCodexThreadFromDb(
  historyDb: SqliteRoDb,
  sessionId: string,
  stateThread: CodexStateThread | null,
  hasTurnsTable: boolean,
): CodexSqliteExport | null {
  const itemCols = columnSet(historyDb, "thread_items");
  if (!itemCols.has("thread_id") || !itemCols.has("item_json")) return null;

  const selectItems = [
    itemCols.has("item_id") ? "item_id AS item_id" : "'' AS item_id",
    itemCols.has("rollout_ordinal") ? "rollout_ordinal AS rollout_ordinal" : "rowid AS rollout_ordinal",
    itemCols.has("created_at_ms") ? "created_at_ms AS created_at_ms" : "0 AS created_at_ms",
    "item_json AS item_json",
    itemCols.has("item_type") ? "item_type AS item_type" : "'' AS item_type",
  ].join(", ");
  const orderCol = itemCols.has("rollout_ordinal") ? "rollout_ordinal ASC, rowid ASC" : "rowid ASC";
  const rows = historyDb
    .prepare(`SELECT ${selectItems} FROM thread_items WHERE thread_id = ? ORDER BY ${orderCol}`)
    .all(sessionId);
  if (!rows.length) return null;

  let maxItemMs = 0;
  let minItemMs = 0;
  for (const r of rows) {
    const ms = toEpochMs(r.created_at_ms);
    if (ms > maxItemMs) maxItemMs = ms;
    if (ms > 0 && (minItemMs === 0 || ms < minItemMs)) minItemMs = ms;
  }

  let maxTurnMs = 0;
  if (hasTurnsTable) {
    try {
      const turnCols = columnSet(historyDb, "thread_turns");
      if (turnCols.has("thread_id") && (turnCols.has("completed_at") || turnCols.has("started_at"))) {
        const cExpr = turnCols.has("completed_at") ? "MAX(completed_at)" : "0";
        const sExpr = turnCols.has("started_at") ? "MAX(started_at)" : "0";
        const tRow = historyDb
          .prepare(`SELECT ${cExpr} AS max_completed, ${sExpr} AS max_started FROM thread_turns WHERE thread_id = ?`)
          .get(sessionId);
        if (tRow) {
          maxTurnMs = Math.max(toEpochMs(tRow.max_completed), toEpochMs(tRow.max_started));
        }
      }
    } catch (err) {
      logDaemonDiagIfUnexpected("codex-sqlite.projectThread.turns", err, { sessionId });
    }
  }

  const updatedMs = Math.max(stateThread?.updatedAtMs ?? 0, maxItemMs, maxTurnMs) || Date.now();
  const metaTs = toIsoTimestamp(stateThread?.createdAtMs || minItemMs || updatedMs);

  const metaPayload: Record<string, unknown> = {
    id: sessionId,
    ...(stateThread?.cwd ? { cwd: stateThread.cwd } : {}),
    ...(stateThread?.model ? { model: stateThread.model } : {}),
    originator: "codex_sqlite_projection",
  };
  const lines: string[] = [
    JSON.stringify({
      timestamp: metaTs,
      type: "session_meta",
      payload: metaPayload,
    }),
  ];

  let derivedTitle = cleanSingleLine(stateThread?.name || stateThread?.title, 120);
  let emittedItems = 0;

  for (const row of rows) {
    const item = asRecord(parseJsonSafe(row.item_json));
    if (!item) continue;
    const itemType = String(row.item_type || item.type || "").trim();
    const ts = toIsoTimestamp(row.created_at_ms || item.created_at_ms || item.timestamp || updatedMs);
    const callId = String(row.item_id || item.id || `call_${String(row.rollout_ordinal ?? emittedItems)}`);

    if (itemType === "userMessage") {
      const text = extractUserMessageText(item);
      if (!text) continue;
      if (!derivedTitle) derivedTitle = cleanSingleLine(text.split("\n")[0], 80);
      lines.push(
        JSON.stringify({
          timestamp: ts,
          type: "event_msg",
          payload: { type: "user_message", message: text },
        }),
      );
      emittedItems++;
      continue;
    }

    if (itemType === "agentMessage") {
      const text = extractAgentMessageText(item);
      if (!text) continue;
      lines.push(
        JSON.stringify({
          timestamp: ts,
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text }],
          },
        }),
      );
      emittedItems++;
      continue;
    }

    if (itemType === "commandExecution") {
      const command = typeof item.command === "string" ? item.command : String(item.command ?? "");
      lines.push(
        JSON.stringify({
          timestamp: ts,
          type: "response_item",
          payload: {
            type: "function_call",
            name: "shell_command",
            arguments: JSON.stringify({ command }),
            call_id: callId,
          },
        }),
      );
      emittedItems++;
      const rawOutput = item.aggregatedOutput ?? item.aggregated_output ?? item.output;
      const exitCode =
        typeof item.exitCode === "number"
          ? item.exitCode
          : typeof item.exit_code === "number"
            ? item.exit_code
            : undefined;
      const status = typeof item.status === "string" ? item.status : undefined;
      const outputStr = typeof rawOutput === "string" ? rawOutput : rawOutput != null ? JSON.stringify(rawOutput) : "";
      if (outputStr.length > 0 || exitCode !== undefined) {
        const failed = (exitCode !== undefined && exitCode !== 0) || status === "failed";
        const outPayload: Record<string, unknown> = {
          type: "function_call_output",
          call_id: callId,
          output: (outputStr || (exitCode !== undefined ? `exit code ${exitCode}` : "")).slice(0, MAX_TOOL_OUTPUT_CHARS),
          ...(exitCode !== undefined ? { exit_code: exitCode } : {}),
          ...(failed ? { status: "failed", is_error: true } : {}),
        };
        lines.push(JSON.stringify({ timestamp: ts, type: "response_item", payload: outPayload }));
      }
      continue;
    }

    if (itemType === "fileChange") {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const files = changes.length
        ? changes
            .map((c) => asRecord(c))
            .filter((c): c is Record<string, unknown> => c !== null)
            .map((c) => {
              const kindObj = asRecord(c.kind);
              const kind = kindObj ? String(kindObj.type ?? "") : typeof c.kind === "string" ? c.kind : undefined;
              const path = typeof c.path === "string" ? c.path : "";
              return kind ? { path, kind } : { path };
            })
            .filter((f) => f.path)
        : Array.isArray(item.files)
          ? item.files
          : [];
      lines.push(
        JSON.stringify({
          timestamp: ts,
          type: "response_item",
          payload: {
            type: "function_call",
            name: "apply_patch",
            arguments: JSON.stringify({ files }),
            call_id: callId,
          },
        }),
      );
      emittedItems++;
      continue;
    }

    if (itemType === "mcpToolCall") {
      const server = typeof item.server === "string" ? item.server.trim() : "";
      const tool = typeof item.tool === "string" ? item.tool.trim() : "";
      const name = [server, tool].filter(Boolean).join(".") || (typeof item.name === "string" && item.name.trim()) || "mcp";
      const argsStr =
        typeof item.arguments === "string"
          ? item.arguments
          : JSON.stringify(item.arguments ?? {});
      lines.push(
        JSON.stringify({
          timestamp: ts,
          type: "response_item",
          payload: {
            type: "function_call",
            name,
            arguments: argsStr,
            call_id: callId,
          },
        }),
      );
      emittedItems++;
      const outText = extractMcpOutputText(item);
      if (outText) {
        const failed = Boolean(item.error) || item.status === "failed";
        lines.push(
          JSON.stringify({
            timestamp: ts,
            type: "response_item",
            payload: {
              type: "function_call_output",
              call_id: callId,
              output: outText.slice(0, MAX_TOOL_OUTPUT_CHARS),
              ...(failed ? { status: "failed", is_error: true } : {}),
            },
          }),
        );
      }
      continue;
    }

    if (itemType === "webSearch") {
      const action = asRecord(item.action);
      let query = typeof item.query === "string" ? item.query.trim() : "";
      if (!query && action) {
        if (typeof action.query === "string" && action.query.trim()) {
          query = action.query.trim();
        } else if (Array.isArray(action.queries)) {
          query = action.queries.filter((q): q is string => typeof q === "string" && q.trim().length > 0).join("; ");
        }
      }
      lines.push(
        JSON.stringify({
          timestamp: ts,
          type: "response_item",
          payload: {
            type: "function_call",
            name: "web_search",
            arguments: JSON.stringify({ query }),
            call_id: callId,
          },
        }),
      );
      emittedItems++;
      continue;
    }
  }

  if (emittedItems === 0) return null;
  const relativePath = canonicalCodexRelativePath(stateThread?.rolloutPath, sessionId);
  return {
    content: lines.join("\n"),
    updatedMs,
    relativePath,
    ...(stateThread?.cwd ? { cwd: stateThread.cwd } : {}),
    ...(derivedTitle ? { title: derivedTitle } : {}),
  };
}

/** Projects a single Codex thread from `thread_history_*.sqlite` (+ `state_*.sqlite`) into standard rollout JSONL. */
export function exportCodexThreadFromSqlite(codexRoot: string, sessionId: string): CodexSqliteExport | null {
  if (!sessionId) return null;
  const historyDbPath = findLatestCodexSqlite(codexRoot, "thread_history_");
  if (!historyDbPath) return null;
  const stateThread = readCodexStateThreadById(codexRoot, sessionId);
  const historyDb = openReadOnlySqlite(historyDbPath);
  if (!historyDb) return null;
  try {
    const tables = tableSet(historyDb);
    if (!tables.has("thread_items")) return null;
    return projectCodexThreadFromDb(historyDb, sessionId, stateThread, tables.has("thread_turns"));
  } catch (err) {
    logDaemonDiagIfUnexpected("codex-sqlite.exportThread", err, { historyDbPath, sessionId });
    return null;
  } finally {
    historyDb.close();
  }
}

function collectReadableOnDiskSessionStems(sessionsDir: string, zstdAvailable: boolean): Set<string> {
  const stems = new Set<string>();
  if (!existsSync(sessionsDir)) return stems;
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        let stem: string | null = null;
        if (entry.name.endsWith(".jsonl")) {
          stem = entry.name.slice(0, -".jsonl".length);
        } else if (zstdAvailable && entry.name.endsWith(".jsonl.zst")) {
          stem = entry.name.slice(0, -".jsonl.zst".length);
        }
        if (!stem) continue;
        stems.add(stem);
        const rolloutMatch = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+)$/.exec(stem);
        if (rolloutMatch?.[1]) stems.add(rolloutMatch[1]);
      }
    }
  };
  walk(sessionsDir, 0);
  return stems;
}

function hasReadableOnDiskRollout(
  sessionId: string,
  stateThread: CodexStateThread | null,
  onDiskStems: ReadonlySet<string>,
  zstdAvailable: boolean,
): boolean {
  if (stateThread?.rolloutPath) {
    const base = stateThread.rolloutPath.replace(/\.zst$/i, "");
    if (existsSync(base)) return true;
    if (zstdAvailable && existsSync(`${base}.zst`)) return true;
  }
  if (onDiskStems.has(sessionId)) return true;
  const suffix = `-${sessionId}`;
  for (const stem of onDiskStems) {
    if (stem.endsWith(suffix)) return true;
  }
  return false;
}

/**
 * Reads SQLite-backed Codex threads that do NOT already have a readable on-disk rollout file
 * (`.jsonl`, or `.jsonl.zst` when zstd decompression is available), preventing duplicate documents.
 */
export function readCodexSqliteFallbackSessions(
  codexRoot: string,
  knownUpdatedMs?: ReadonlyMap<string, number>,
  opts?: { zstdAvailable?: boolean },
): ExtractedCodexSqliteSession[] {
  const historyDbPath = findLatestCodexSqlite(codexRoot, "thread_history_");
  if (!historyDbPath) return [];
  const zstdAvailable = opts?.zstdAvailable ?? canDecompressZstd();

  const stateById = new Map<string, CodexStateThread>();
  for (const t of readCodexStateThreads(codexRoot)) {
    stateById.set(t.id, t);
  }
  const onDiskStems = collectReadableOnDiskSessionStems(join(codexRoot, "sessions"), zstdAvailable);

  const historyDb = openReadOnlySqlite(historyDbPath);
  if (!historyDb) return [];
  try {
    const tables = tableSet(historyDb);
    if (!tables.has("thread_items")) return [];
    const itemCols = columnSet(historyDb, "thread_items");
    if (!itemCols.has("thread_id") || !itemCols.has("item_json")) return [];

    const maxMsExpr = itemCols.has("created_at_ms") ? "MAX(created_at_ms)" : "0";
    const summaryRows = historyDb
      .prepare(
        `SELECT thread_id, ${maxMsExpr} AS max_created_at_ms
         FROM thread_items
         WHERE thread_id IS NOT NULL AND thread_id != ''
         GROUP BY thread_id
         ORDER BY max_created_at_ms DESC
         LIMIT 2000`,
      )
      .all();

    const hasTurnsTable = tables.has("thread_turns");
    const turnMaxByThread = new Map<string, number>();
    if (hasTurnsTable) {
      try {
        const turnCols = columnSet(historyDb, "thread_turns");
        if (turnCols.has("thread_id") && (turnCols.has("completed_at") || turnCols.has("started_at"))) {
          const cExpr = turnCols.has("completed_at") ? "MAX(completed_at)" : "0";
          const sExpr = turnCols.has("started_at") ? "MAX(started_at)" : "0";
          for (const tr of historyDb
            .prepare(`SELECT thread_id, ${cExpr} AS max_completed, ${sExpr} AS max_started FROM thread_turns GROUP BY thread_id`)
            .all()) {
            const tid = typeof tr.thread_id === "string" ? tr.thread_id.trim() : "";
            if (!tid) continue;
            const ms = Math.max(toEpochMs(tr.max_completed), toEpochMs(tr.max_started));
            if (ms > 0) turnMaxByThread.set(tid, ms);
          }
        }
      } catch (err) {
        logDaemonDiagIfUnexpected("codex-sqlite.fallbackTurns", err, { historyDbPath });
      }
    }

    const candidates = summaryRows
      .map((row) => {
        const threadId = typeof row.thread_id === "string" ? row.thread_id.trim() : "";
        const stateThread = stateById.get(threadId) ?? null;
        const updatedMs = Math.max(
          stateThread?.updatedAtMs ?? 0,
          toEpochMs(row.max_created_at_ms),
          turnMaxByThread.get(threadId) ?? 0,
        );
        return { threadId, stateThread, updatedMs };
      })
      .filter((c) => Boolean(c.threadId))
      .sort((a, b) => b.updatedMs - a.updatedMs)
      .slice(0, MAX_FALLBACK_THREADS);

    const results: ExtractedCodexSqliteSession[] = [];
    for (const { threadId, stateThread, updatedMs } of candidates) {
      if (hasReadableOnDiskRollout(threadId, stateThread, onDiskStems, zstdAvailable)) continue;
      if (updatedMs > 0 && knownUpdatedMs?.get(threadId) === updatedMs) continue;
      const projected = projectCodexThreadFromDb(historyDb, threadId, stateThread, hasTurnsTable);
      if (!projected) continue;
      results.push({
        toolId: "codex",
        sessionId: threadId,
        relativePath: projected.relativePath,
        content: projected.content,
        updatedMs: projected.updatedMs,
        ...(projected.title ? { title: projected.title } : {}),
        ...(projected.cwd ? { cwd: projected.cwd, project: basename(projected.cwd) } : {}),
      });
    }
    return results;
  } catch (err) {
    logDaemonDiagIfUnexpected("codex-sqlite.readFallbackSessions", err, { historyDbPath });
    return [];
  } finally {
    historyDb.close();
  }
}

/**
 * Deletes cached `thread_history_*.sqlite` projection rows for `sessionId` (only when present)
 * so Codex cleanly re-projects from a newly fetched rollout file.
 */
export function clearCodexThreadHistoryProjection(home: string, sessionId: string): boolean {
  if (!sessionId) return false;
  const codexRoot = codexHomeDir(home);
  if (!existsSync(codexRoot)) return false;

  let cleared = false;
  let files: string[];
  try {
    files = readdirSync(codexRoot).filter((name) => /^thread_history_\d+\.sqlite$/.test(name));
  } catch (err) {
    logDaemonDiagIfUnexpected("codex-sqlite.clearProjection.scan", err, { codexRoot, sessionId });
    return false;
  }

  const targetTables = ["thread_history_projection_state", "thread_turns", "thread_items"] as const;
  for (const name of files) {
    const dbPath = join(codexRoot, name);
    const db = openReadWriteSqlite(dbPath);
    if (!db) continue;
    try {
      const existing = tableSet(db);
      const presentTables = targetTables.filter((t) => existing.has(t));
      if (!presentTables.length) continue;

      let found = false;
      for (const tbl of presentTables) {
        const hit = db.prepare(`SELECT 1 AS ok FROM ${tbl} WHERE thread_id = ? LIMIT 1`).get(sessionId);
        if (hit) {
          found = true;
          break;
        }
      }
      if (!found) continue;

      db.exec("BEGIN IMMEDIATE");
      try {
        let deleted = 0;
        for (const tbl of presentTables) {
          const res = db.prepare(`DELETE FROM ${tbl} WHERE thread_id = ?`).run(sessionId);
          deleted += res?.changes ?? 0;
        }
        db.exec("COMMIT");
        if (deleted > 0) cleared = true;
      } catch (txErr) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // ignore rollback error
        }
        throw txErr;
      }
    } catch (err) {
      logDaemonDiagIfUnexpected("codex-sqlite.clearProjection.delete", err, { dbPath, sessionId });
    } finally {
      db.close();
    }
  }
  return cleared;
}

/** Generates an RFC 9562 UUIDv7 matching Codex's Rust `Uuid::now_v7()` format. */
export function generateUuidV7(nowMs = Date.now()): string {
  const bytes = randomBytes(16);
  const ts = BigInt(Math.max(0, Math.floor(nowMs)));
  bytes[0] = Number((ts >> 40n) & 0xffn);
  bytes[1] = Number((ts >> 32n) & 0xffn);
  bytes[2] = Number((ts >> 24n) & 0xffn);
  bytes[3] = Number((ts >> 16n) & 0xffn);
  bytes[4] = Number((ts >> 8n) & 0xffn);
  bytes[5] = Number(ts & 0xffn);
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function normalizeCodexProjectPath(raw: string, platform: NodeJS.Platform = process.platform): string {
  if (typeof raw !== "string" || !raw.trim()) return "";
  let p = raw.trim();
  if (platform === "win32" && p.startsWith("\\\\?\\")) {
    p = p.slice(4);
  }
  try {
    if (existsSync(p)) p = realpathSync(p);
    else p = resolve(p);
  } catch {
    try {
      p = resolve(p);
    } catch {
      // keep raw
    }
  }
  p = p.replaceAll("\\", "/");
  if (p.length > 1 && !/^[A-Za-z]:\/$/.test(p)) {
    p = p.replace(/\/+$/, "");
  }
  return platform === "win32" ? p.toLowerCase() : p;
}

/** Resolves a Git worktree (or subdirectory inside a repo) to its main Git repo root when present. */
export function resolveCodexGitMainRoot(dir: string): string {
  if (!dir) return "";
  let current: string;
  try {
    current = existsSync(dir) ? realpathSync(dir) : resolve(dir);
  } catch {
    current = dir;
  }
  for (let depth = 0; depth < 6; depth++) {
    const dotGit = join(current, ".git");
    try {
      const st = statSync(dotGit);
      if (st.isFile()) {
        const txt = readFileSync(dotGit, "utf8");
        const m = /^gitdir:\s*(.+)$/im.exec(txt);
        if (m?.[1]) {
          const gitDir = resolve(current, m[1].trim());
          const commonDirFile = join(gitDir, "commondir");
          if (existsSync(commonDirFile)) {
            const commonRel = readFileSync(commonDirFile, "utf8").trim();
            if (commonRel) {
              const commonDir = resolve(gitDir, commonRel);
              if (basename(commonDir) === ".git") return dirname(commonDir);
            }
          }
          const wtMatch = /^(.+)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.exec(gitDir);
          if (wtMatch?.[1]) return wtMatch[1];
        }
      } else if (st.isDirectory()) {
        return current;
      }
    } catch {
      // walk up
    }
    const parent = dirname(current);
    if (!parent || parent === current) break;
    current = parent;
  }
  return "";
}

/** Returns true when `dir` is a real local project folder eligible to be auto-registered as a Codex project. */
export function isEligibleCodexProjectDir(
  dir: string,
  home = homeDir(),
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!dir) return false;
  try {
    if (!statSync(dir).isDirectory()) return false;
  } catch {
    return false;
  }
  const norm = normalizeCodexProjectPath(dir, platform);
  if (!norm || norm === "/" || /^[a-z]:\/?$/i.test(norm)) return false;
  const homeNorm = normalizeCodexProjectPath(home, platform);
  if (homeNorm && norm === homeNorm) return false;
  const tmpNorm = normalizeCodexProjectPath(tmpdir(), platform);
  const homeInsideTmp = Boolean(homeNorm && tmpNorm && homeNorm.startsWith(`${tmpNorm}/`));
  const insideHome = Boolean(homeNorm && norm.startsWith(`${homeNorm}/`));
  if (tmpNorm && (norm === tmpNorm || (norm.startsWith(`${tmpNorm}/`) && !(homeInsideTmp && insideHome)))) return false;
  const lower = norm.toLowerCase();
  const skipUnixTmp = homeInsideTmp && insideHome;
  if (
    (!skipUnixTmp && (
      lower === "/tmp" ||
      lower.startsWith("/tmp/") ||
      lower === "/private/tmp" ||
      lower.startsWith("/private/tmp/") ||
      lower.startsWith("/var/folders/") ||
      lower.includes("/appdata/local/temp/") ||
      lower.endsWith("/appdata/local/temp")
    )) ||
    lower.includes("/.memento/workspaces/") ||
    lower.includes("/.memento/mirrors/") ||
    lower.includes("/.memento/tmp") ||
    lower.includes("/.memento/worktrees/") ||
    lower.includes("/.codex/") ||
    lower.endsWith("/.codex") ||
    lower.includes("/.claude/") ||
    lower.endsWith("/.claude") ||
    lower.includes("/.gemini/") ||
    lower.endsWith("/.gemini")
  ) {
    return false;
  }
  return true;
}

function matchProjectRootRows(
  roots: Array<{ projectId: string; rootNorm: string }>,
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const gitRoot = resolveCodexGitMainRoot(cwd);
  const candidates = gitRoot ? [gitRoot, cwd] : [cwd];
  for (const dir of candidates) {
    const targetNorm = normalizeCodexProjectPath(dir, platform);
    if (!targetNorm) continue;
    let bestId: string | null = null;
    let bestLen = -1;
    for (const r of roots) {
      if (targetNorm === r.rootNorm) return r.projectId;
      const prefix = r.rootNorm.endsWith("/") ? r.rootNorm : `${r.rootNorm}/`;
      if (targetNorm.startsWith(prefix) && r.rootNorm.length > bestLen) {
        bestId = r.projectId;
        bestLen = r.rootNorm.length;
      }
    }
    if (bestId) return bestId;
  }
  return null;
}

function loadProjectRootIndex(db: SqliteRoDb, platform: NodeJS.Platform = process.platform): Array<{ projectId: string; rootNorm: string }> {
  const tables = tableSet(db);
  if (!tables.has("project_roots")) return [];
  const rows = db.prepare("SELECT project_id, path FROM project_roots WHERE project_id IS NOT NULL AND path IS NOT NULL").all();
  const out: Array<{ projectId: string; rootNorm: string }> = [];
  for (const r of rows) {
    const pid = typeof r.project_id === "string" ? r.project_id.trim() : "";
    const p = typeof r.path === "string" ? r.path.trim() : "";
    const rootNorm = normalizeCodexProjectPath(p, platform);
    if (pid && rootNorm) out.push({ projectId: pid, rootNorm });
  }
  return out;
}

/** Matches `cwd` against `project_roots` in an already-open Codex `state_*.sqlite` database. */
export function matchCodexProjectIdInDb(
  db: SqliteRoDb,
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!cwd) return null;
  const roots = loadProjectRootIndex(db, platform);
  return matchProjectRootRows(roots, cwd, platform);
}

/**
 * Matches `cwd` to an existing Codex project in `state_*.sqlite`, or creates one (for eligible local
 * project folders) when `autoCreate` is true. Must be called inside a read-write DB handle.
 */
export function ensureCodexProjectInDb(
  db: SqliteRwDb,
  cwd: string,
  opts?: { home?: string; platform?: NodeJS.Platform; autoCreate?: boolean; rootsCache?: Array<{ projectId: string; rootNorm: string }> },
): string | null {
  const home = opts?.home ?? homeDir();
  const platform = opts?.platform ?? process.platform;
  const roots = opts?.rootsCache ?? loadProjectRootIndex(db, platform);
  const existing = matchProjectRootRows(roots, cwd, platform);
  if (existing) return existing;
  if (!opts?.autoCreate) return null;

  const tables = tableSet(db);
  if (!tables.has("projects") || !tables.has("project_roots")) return null;

  const gitRoot = resolveCodexGitMainRoot(cwd);
  const createDir = [gitRoot, cwd].find((d) => Boolean(d) && isEligibleCodexProjectDir(d, home, platform));
  if (!createDir) return null;
  let canonicalRoot = createDir;
  try {
    if (existsSync(createDir)) canonicalRoot = realpathSync(createDir);
  } catch {
    // keep createDir
  }
  const rootNorm = normalizeCodexProjectPath(canonicalRoot, platform);
  const idemKey = `memento-project:${rootNorm}`;
  const hasIdem = tables.has("project_idempotency_keys");
  if (hasIdem) {
    const hit = db.prepare("SELECT project_id FROM project_idempotency_keys WHERE key = ? LIMIT 1").get(idemKey);
    const existingId = typeof hit?.project_id === "string" ? hit.project_id.trim() : "";
    if (existingId) {
      roots.push({ projectId: existingId, rootNorm });
      return existingId;
    }
  }

  const nowMs = Date.now();
  const newId = generateUuidV7(nowMs);
  const name = basename(canonicalRoot.replace(/[\\/]+$/, "")) || "project";
  const posRow = db.prepare("SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM projects").get();
  const nextPos = typeof posRow?.next_pos === "number" && Number.isFinite(posRow.next_pos) ? posRow.next_pos : 0;

  db.prepare(
    "INSERT INTO projects (id, name, metadata, position, created_at_ms, updated_at_ms) VALUES (?, ?, '{}', ?, ?, ?)",
  ).run(newId, name, nextPos, nowMs, nowMs);
  db.prepare(
    "INSERT INTO project_roots (project_id, position, path) VALUES (?, 0, ?)",
  ).run(newId, canonicalRoot);
  if (hasIdem) {
    db.prepare(
      "INSERT OR IGNORE INTO project_idempotency_keys (key, project_id, created_at_ms) VALUES (?, ?, ?)",
    ).run(idemKey, newId, nowMs);
  }
  roots.push({ projectId: newId, rootNorm });
  return newId;
}

/**
 * Self-heals existing Codex Desktop threads stuck in "最近" (project_id IS NULL) in `state_*.sqlite`:
 * 1) Binds any unarchived root thread whose `cwd` matches an existing `project_roots` entry.
 * 2) For Memento-created threads (`originator = 'memento'`) in a valid existing local project folder,
 *    auto-registers the project in `projects` + `project_roots` and assigns `project_id`.
 * Read-only pre-check ensures zero DB writes when already clean.
 */
export function healCodexThreadProjects(home = homeDir(), platform: NodeJS.Platform = process.platform): number {
  const codexRoot = codexHomeDir(home);
  const stateDbPath = findLatestCodexSqlite(codexRoot, "state_");
  if (!stateDbPath) return 0;

  // Step 1: cheap read-only scan to see whether anything actually needs healing
  const roDb = openReadOnlySqlite(stateDbPath);
  if (!roDb) return 0;
  const candidates: Array<{ id: string; cwd: string; originator: string }> = [];
  let roRoots: Array<{ projectId: string; rootNorm: string }> = [];
  try {
    const tables = tableSet(roDb);
    if (!tables.has("threads") || !tables.has("projects") || !tables.has("project_roots")) return 0;
    const tCols = columnSet(roDb, "threads");
    if (!tCols.has("id") || !tCols.has("cwd") || !tCols.has("project_id")) return 0;

    roRoots = loadProjectRootIndex(roDb, platform);
    const filters = [
      "(project_id IS NULL OR project_id = '')",
      "cwd IS NOT NULL",
      "cwd <> ''",
    ];
    if (tCols.has("archived")) filters.push("archived = 0");
    if (tCols.has("attached_thread_parent_id")) filters.push("attached_thread_parent_id IS NULL");
    if (tCols.has("source")) filters.push("source NOT LIKE '{\"subagent\"%'");

    const origExpr = tCols.has("originator") ? "COALESCE(originator, '')" : "''";
    const rows = roDb
      .prepare(`SELECT id, cwd, ${origExpr} AS originator FROM threads WHERE ${filters.join(" AND ")}`)
      .all();
    for (const r of rows) {
      const id = typeof r.id === "string" ? r.id.trim() : "";
      const cwd = typeof r.cwd === "string" ? r.cwd.trim() : "";
      const originator = typeof r.originator === "string" ? r.originator.trim() : "";
      if (!id || !cwd) continue;
      if (matchProjectRootRows(roRoots, cwd, platform)) {
        candidates.push({ id, cwd, originator });
      } else if (originator === "memento") {
        const gitRoot = resolveCodexGitMainRoot(cwd);
        const eligible = [gitRoot, cwd].some((d) => Boolean(d) && isEligibleCodexProjectDir(d, home, platform));
        if (eligible) candidates.push({ id, cwd, originator });
      }
    }
  } catch (err) {
    logDaemonDiagIfUnexpected("codex-sqlite.healProjects.scan", err, { stateDbPath });
    return 0;
  } finally {
    roDb.close();
  }

  if (!candidates.length) return 0;

  // Step 2: apply bindings atomically inside BEGIN IMMEDIATE transaction
  const rwDb = openReadWriteSqlite(stateDbPath);
  if (!rwDb) return 0;
  let healed = 0;
  try {
    rwDb.exec("BEGIN IMMEDIATE");
    try {
      const rootsCache = loadProjectRootIndex(rwDb, platform);
      const updateStmt = rwDb.prepare(
        "UPDATE threads SET project_id = ? WHERE id = ? AND (project_id IS NULL OR project_id = '')",
      );
      for (const item of candidates) {
        const projectId = ensureCodexProjectInDb(rwDb, item.cwd, {
          home,
          platform,
          autoCreate: item.originator === "memento",
          rootsCache,
        });
        if (!projectId) continue;
        const res = updateStmt.run(projectId, item.id);
        if ((res?.changes ?? 0) > 0) healed++;
      }
      rwDb.exec("COMMIT");
    } catch (txErr) {
      try {
        rwDb.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw txErr;
    }
  } catch (err) {
    logDaemonDiagIfUnexpected("codex-sqlite.healProjects.write", err, { stateDbPath });
    return 0;
  } finally {
    rwDb.close();
  }
  return healed;
}
