// Versioned PostgreSQL schema bootstrap & idempotent DDL migrations (replaces server/server/db/migrations.py).
// Works identically on an empty database (first-time desktop standalone / enterprise install) and on existing
// production databases, serialized across replicas via pg_advisory_xact_lock(MIGRATION_LOCK_ID).
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type postgres from "postgres";

// Hex 0x6D656D656E746F == "memento" (same advisory lock key as legacy Python migrations.py)
export const MIGRATION_LOCK_ID = "30792277001925743";
export const CURRENT_SCHEMA_VERSION = "20261230_022_pr_watches_and_attention_dismissals";
export const ALTER_LOCK_TIMEOUT = "5s";

/**
 * PostgreSQL SQLSTATE codes that represent strictly idempotent DDL races ("already exists"):
 * - 42701: duplicate_column
 * - 42P07: duplicate_table (also raised for duplicate index/relation)
 * - 42710: duplicate_object (duplicate constraint / extension / policy)
 */
export const IDEMPOTENT_DDL_ERROR_CODES = new Set<string>(["42701", "42P07", "42710"]);

/**
 * PostgreSQL SQLSTATE codes safe to ignore ONLY on `DROP ... IF EXISTS` statements:
 * - 42704: undefined_object
 * - 42P01: undefined_table
 */
export const IDEMPOTENT_DROP_ERROR_CODES = new Set<string>(["42704", "42P01"]);

/** PostgreSQL SQLSTATE for optional feature unavailable (used ONLY for best-effort LZ4 toast compression). */
export const FEATURE_NOT_SUPPORTED_CODE = "0A000";

export function pgErrorCode(err: unknown): string {
  if (!err || typeof err !== "object") return "";
  const rec = err as { code?: unknown; cause?: { code?: unknown } };
  if (typeof rec.code === "string") return rec.code;
  if (rec.cause && typeof rec.cause.code === "string") return rec.cause.code;
  return "";
}

function logMigrationEvent(level: "warn" | "error", event: string, fields: Record<string, unknown>): void {
  const payload = JSON.stringify({ t: new Date().toISOString(), level, event, ...fields });
  if (level === "error") console.error(payload);
  else console.warn(payload);
}

function isSafeDropIfExists(stmt: string): boolean {
  return /^\s*DROP\s+(?:TABLE|INDEX|CONSTRAINT|EXTENSION|TRIGGER|FUNCTION|VIEW|MATERIALIZED\s+VIEW)\s+(?:CONCURRENTLY\s+)?IF\s+EXISTS\b/i.test(stmt);
}

export function extractConcurrentIndexName(stmt: string): string | null {
  const m =
    /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_$]*))\s+ON\b/i.exec(
      stmt,
    );
  return m ? (m[1] ?? m[2] ?? null) : null;
}

function locateSchemaSql(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "schema.sql"),
    resolve(here, "../db/schema.sql"),
    resolve(here, "../../db/schema.sql"),
    resolve(here, "../schema.sql"),
    resolve(process.cwd(), "db/schema.sql"),
    resolve(process.cwd(), "dist/schema.sql"),
    resolve(process.cwd(), "packages/server/db/schema.sql"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error(`schema.sql not found (searched: ${candidates.join(", ")})`);
}

function cleanSchemaDump(raw: string): string {
  return raw
    .split(/\r?\n/)
    .filter((line) => {
      const t = line.trim();
      if (t.startsWith("\\")) return false; // pg_dump 16.10+ \restrict / \unrestrict meta-commands
      if (/^SELECT pg_catalog\.set_config\('search_path'/i.test(t)) return false;
      return true;
    })
    .join("\n");
}

export interface ExecSavepointOptions {
  /** Extra PostgreSQL SQLSTATE codes permitted to be skipped for this specific statement (e.g. 0A000 for optional LZ4). */
  extraAllowedCodes?: ReadonlySet<string>;
  /** Original unwrapped DDL statement (when wrapped with SET LOCAL lock_timeout). */
  rawStmt?: string;
}

export async function execSavepoint(
  tx: postgres.Sql,
  spName: string,
  stmt: string,
  opts?: ExecSavepointOptions,
): Promise<boolean> {
  const effectiveStmt = opts?.rawStmt ?? stmt;
  await tx.unsafe(`SAVEPOINT ${spName}`);
  try {
    await tx.unsafe(stmt);
    await tx.unsafe(`RELEASE SAVEPOINT ${spName}`);
    return true;
  } catch (err) {
    await tx.unsafe(`ROLLBACK TO SAVEPOINT ${spName}`);
    await tx.unsafe(`RELEASE SAVEPOINT ${spName}`);
    const code = pgErrorCode(err);
    const idempotentAllowed =
      IDEMPOTENT_DDL_ERROR_CODES.has(code) ||
      (isSafeDropIfExists(effectiveStmt) && IDEMPOTENT_DROP_ERROR_CODES.has(code)) ||
      Boolean(opts?.extraAllowedCodes?.has(code));
    if (idempotentAllowed) {
      logMigrationEvent("warn", "migration_stmt_idempotent_skip", {
        savepoint: spName,
        code,
        stmt: effectiveStmt.slice(0, 200),
      });
      return false;
    }
    logMigrationEvent("error", "migration_stmt_failed", {
      savepoint: spName,
      code: code || "UNKNOWN",
      stmt: effectiveStmt.slice(0, 200),
      err: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

export async function execAlterWithLockTimeout(
  tx: postgres.Sql,
  spName: string,
  stmt: string,
  opts?: ExecSavepointOptions,
): Promise<boolean> {
  return execSavepoint(
    tx,
    spName,
    `SET LOCAL lock_timeout = '${ALTER_LOCK_TIMEOUT}'; ${stmt}; SET LOCAL lock_timeout TO DEFAULT`,
    { ...opts, rawStmt: stmt },
  );
}

/**
 * Inspect pg_index for an existing index of the same name in the current schema:
 * - If it exists with `indisvalid = false` (a zombie index left behind by an aborted CONCURRENTLY build),
 *   drop it via `DROP INDEX CONCURRENTLY IF EXISTS` before rebuilding.
 * - Throws on any non-idempotent error so Phase 3 NEVER records schema_migrations after a failed index build.
 */
export async function ensureConcurrentIndex(sqlClient: postgres.Sql, stmt: string): Promise<void> {
  const indexName = extractConcurrentIndexName(stmt);
  if (indexName) {
    const rows = await sqlClient<{ indisvalid: boolean }[]>`
      SELECT i.indisvalid
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relname = ${indexName}
      LIMIT 1
    `;
    const existing = rows[0];
    if (existing && existing.indisvalid === false) {
      const safeQuoted = `"${indexName.replaceAll('"', '""')}"`;
      logMigrationEvent("warn", "migration_drop_invalid_index", { index: indexName });
      try {
        await sqlClient.unsafe(`DROP INDEX CONCURRENTLY IF EXISTS ${safeQuoted}`);
      } catch (dropErr) {
        const dropCode = pgErrorCode(dropErr);
        if (!IDEMPOTENT_DROP_ERROR_CODES.has(dropCode)) {
          logMigrationEvent("error", "migration_drop_invalid_index_failed", {
            index: indexName,
            code: dropCode || "UNKNOWN",
            err: dropErr instanceof Error ? dropErr.message : String(dropErr),
          });
          throw dropErr;
        }
      }
    }
  }

  try {
    await sqlClient.unsafe(stmt);
  } catch (err) {
    const code = pgErrorCode(err);
    if ((code === "42P07" || code === "42710") && indexName) {
      // Only treat duplicate index race as idempotent if the existing index is actually valid.
      const checkRows = await sqlClient<{ indisvalid: boolean }[]>`
        SELECT i.indisvalid
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema() AND c.relname = ${indexName}
        LIMIT 1
      `;
      if (checkRows[0]?.indisvalid === true) {
        logMigrationEvent("warn", "migration_index_idempotent_skip", { index: indexName, code });
        return;
      }
    }
    logMigrationEvent("error", "migration_index_failed", {
      index: indexName ?? "unknown",
      code: code || "UNKNOWN",
      stmt: stmt.slice(0, 200),
      err: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

export async function dropRedundantIndexConcurrently(sqlClient: postgres.Sql, stmt: string): Promise<void> {
  try {
    await sqlClient.unsafe(stmt);
  } catch (err) {
    const code = pgErrorCode(err);
    if (isSafeDropIfExists(stmt) && IDEMPOTENT_DROP_ERROR_CODES.has(code)) {
      logMigrationEvent("warn", "migration_drop_index_idempotent_skip", { code, stmt: stmt.slice(0, 200) });
      return;
    }
    logMigrationEvent("error", "migration_drop_index_failed", {
      code: code || "UNKNOWN",
      stmt: stmt.slice(0, 200),
      err: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

/**
 * Drops an existing partial index concurrently when its predicate is missing a required tightening clause
 * (e.g. upgrading `idx_documents_knowledge_status` to add `AND knowledge_attempts < 5`) so Phase 2
 * recreates it cleanly without blocking writes.
 */
export async function dropPartialIndexIfPredicateStale(
  sqlClient: postgres.Sql,
  indexName: string,
  requiredPredicateFragment: string,
): Promise<boolean> {
  const rows = await sqlClient<{ def: string | null }[]>`
    SELECT pg_get_indexdef(c.oid) AS def
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = current_schema() AND c.relname = ${indexName} AND c.relkind = 'i'
    LIMIT 1
  `;
  const def = rows[0]?.def ?? "";
  if (!def || def.includes(requiredPredicateFragment)) return false;
  const safeQuoted = `"${indexName.replaceAll('"', '""')}"`;
  logMigrationEvent("warn", "migration_recreate_stale_partial_index", {
    index: indexName,
    missing: requiredPredicateFragment,
  });
  await dropRedundantIndexConcurrently(sqlClient, `DROP INDEX CONCURRENTLY IF EXISTS ${safeQuoted}`);
  return true;
}

export const IDEMPOTENT_TABLES: string[] = [
  `CREATE TABLE IF NOT EXISTS ask_conversation_turns (
    conversation_id UUID NOT NULL REFERENCES ask_conversations(id) ON DELETE CASCADE,
    turn_index INTEGER NOT NULL,
    role VARCHAR(32) NOT NULL DEFAULT '',
    payload JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (conversation_id, turn_index)
  )`,
  `CREATE TABLE IF NOT EXISTS conversation_messages_removed (
    id BIGINT PRIMARY KEY,
    document_id UUID NOT NULL,
    line_number INTEGER NOT NULL,
    message_type VARCHAR(50),
    role VARCHAR(50),
    content TEXT NOT NULL,
    metadata JSONB NOT NULL,
    "timestamp" TIMESTAMPTZ,
    created_at TIMESTAMPTZ,
    removed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    reason VARCHAR(50) NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS storage_object_refs (
    object_key TEXT PRIMARY KEY,
    owner_user_id UUID,
    ref_type TEXT NOT NULL DEFAULT 'upload',
    ref_id TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS system_settings (
    key TEXT PRIMARY KEY,
    value JSONB NOT NULL,
    updated_by UUID,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS metrics_snapshots (
    id BIGSERIAL PRIMARY KEY,
    captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    pod_id VARCHAR(128) NOT NULL,
    build_sha VARCHAR(64) NOT NULL DEFAULT '',
    http_requests INTEGER NOT NULL DEFAULT 0,
    http_5xx INTEGER NOT NULL DEFAULT 0,
    http_p50_ms DOUBLE PRECISION NOT NULL DEFAULT 0,
    http_p95_ms DOUBLE PRECISION NOT NULL DEFAULT 0,
    http_p99_ms DOUBLE PRECISION NOT NULL DEFAULT 0,
    sse_first_chunk_p95_ms DOUBLE PRECISION NOT NULL DEFAULT 0,
    ai_calls INTEGER NOT NULL DEFAULT 0,
    ai_errors INTEGER NOT NULL DEFAULT 0,
    ai_p95_ms DOUBLE PRECISION NOT NULL DEFAULT 0,
    device_ws_connected INTEGER NOT NULL DEFAULT 0,
    anomalies_count INTEGER NOT NULL DEFAULT 0,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb
  )`,
  `CREATE TABLE IF NOT EXISTS token_usage_events (
    id BIGSERIAL PRIMARY KEY,
    session_key VARCHAR(255) NOT NULL,
    call_id VARCHAR(191) NOT NULL,
    document_id UUID REFERENCES documents(id) ON DELETE SET NULL,
    machine_id UUID REFERENCES machines(id) ON DELETE SET NULL,
    user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    tool_id VARCHAR(50) NOT NULL,
    model VARCHAR(128) NOT NULL DEFAULT '',
    occurred_at TIMESTAMPTZ NOT NULL,
    input_tokens BIGINT NOT NULL DEFAULT 0,
    cache_read_tokens BIGINT NOT NULL DEFAULT 0,
    cache_write_tokens BIGINT NOT NULL DEFAULT 0,
    output_tokens BIGINT NOT NULL DEFAULT 0,
    total_tokens BIGINT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS pr_watches (
    id UUID PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id VARCHAR(128) NOT NULL,
    cwd TEXT NOT NULL,
    repo VARCHAR(255) NOT NULL DEFAULT '',
    pr_number INTEGER NOT NULL,
    pr_url TEXT NOT NULL DEFAULT '',
    pr_title TEXT NOT NULL DEFAULT '',
    head_sha VARCHAR(64) NOT NULL DEFAULT '',
    conversation_id UUID REFERENCES ask_conversations(id) ON DELETE SET NULL,
    status VARCHAR(24) NOT NULL DEFAULT 'watching',
    last_check_state VARCHAR(32) NOT NULL DEFAULT 'pending',
    last_check_summary TEXT NOT NULL DEFAULT '',
    last_notified_check_key VARCHAR(255) NOT NULL DEFAULT '',
    last_notified_comment_id VARCHAR(128) NOT NULL DEFAULT '',
    last_notified_mergeable VARCHAR(32) NOT NULL DEFAULT '',
    has_unread_attention BOOLEAN NOT NULL DEFAULT FALSE,
    attention_kind VARCHAR(32) NOT NULL DEFAULT '',
    attention_summary TEXT NOT NULL DEFAULT '',
    empty_checks_since TIMESTAMPTZ,
    last_checked_at TIMESTAMPTZ,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS attention_dismissals (
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    item_key VARCHAR(200) NOT NULL,
    dismissed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, item_key)
  )`,
];

export const IDEMPOTENT_ALTERS: string[] = [
  "ALTER TABLE machines ADD COLUMN IF NOT EXISTS merged_into UUID REFERENCES machines(id)",
  "ALTER TABLE machines ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id)",
  "ALTER TABLE machines ADD COLUMN IF NOT EXISTS is_archived BOOLEAN NOT NULL DEFAULT FALSE",
  "ALTER TABLE machines ADD COLUMN IF NOT EXISTS archived_at TIMESTAMP WITH TIME ZONE",
  "ALTER TABLE machines ADD COLUMN IF NOT EXISTS remote_exec_key VARCHAR(64)",
  "ALTER TABLE machines ADD COLUMN IF NOT EXISTS profile_targets JSONB NOT NULL DEFAULT '[]'",
  "ALTER TABLE machines ADD COLUMN IF NOT EXISTS profile_targets_off JSONB NOT NULL DEFAULT '[]'",
  "ALTER TABLE machines ADD COLUMN IF NOT EXISTS profile_status JSONB NOT NULL DEFAULT '{}'",
  "ALTER TABLE machines ADD COLUMN IF NOT EXISTS skill_status JSONB NOT NULL DEFAULT '{}'",
  "ALTER TABLE machines ADD COLUMN IF NOT EXISTS collect_status JSONB NOT NULL DEFAULT '{}'",
  "ALTER TABLE sync_state ADD COLUMN IF NOT EXISTS last_end_offset BIGINT",
  "ALTER TABLE sync_state ADD COLUMN IF NOT EXISTS excluded_project VARCHAR(255)",
  "ALTER TABLE correction_topics ADD COLUMN IF NOT EXISTS scope VARCHAR(200) NOT NULL DEFAULT 'global'",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS collector_token VARCHAR(64) UNIQUE",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS wechat_openid VARCHAR(64) UNIQUE",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS oidc_subject VARCHAR(512)",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS github_id VARCHAR(50)",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_settings JSONB NOT NULL DEFAULT '{}'",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS proactive_settings JSONB NOT NULL DEFAULT '{}'",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS llm_settings JSONB NOT NULL DEFAULT '{}'",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_settings JSONB NOT NULL DEFAULT '{}'",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS collect_settings JSONB NOT NULL DEFAULT '{}'",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS plugin_settings JSONB NOT NULL DEFAULT '{}'",
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE device_tasks ADD COLUMN IF NOT EXISTS alerts JSONB NOT NULL DEFAULT '[]'",
  "ALTER TABLE device_tasks ADD COLUMN IF NOT EXISTS events JSONB NOT NULL DEFAULT '[]'",
  "ALTER TABLE device_tasks ADD COLUMN IF NOT EXISTS session_id VARCHAR(128)",
  "ALTER TABLE ask_conversations ADD COLUMN IF NOT EXISTS config JSONB NOT NULL DEFAULT '{}'",
  "ALTER TABLE ask_conversations ADD COLUMN IF NOT EXISTS message_count INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE ask_conversations ALTER COLUMN turns SET DEFAULT '[]'::jsonb",
  "ALTER TABLE ask_conversations ADD COLUMN IF NOT EXISTS turns_storage VARCHAR(16) NOT NULL DEFAULT 'jsonb'",
  "ALTER TABLE documents ADD COLUMN IF NOT EXISTS embedding_status VARCHAR(20) NOT NULL DEFAULT 'pending'",
  "ALTER TABLE documents ADD COLUMN IF NOT EXISTS embedding_attempts INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE documents ADD COLUMN IF NOT EXISTS embedded_at TIMESTAMPTZ",
  "ALTER TABLE documents ADD COLUMN IF NOT EXISTS embedding_next_at TIMESTAMPTZ",
  "ALTER TABLE documents ADD COLUMN IF NOT EXISTS knowledge_status VARCHAR(20) NOT NULL DEFAULT 'pending'",
  "ALTER TABLE documents ADD COLUMN IF NOT EXISTS knowledge_attempts INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE daily_summaries ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id) ON DELETE CASCADE",
  "ALTER TABLE share_links ADD COLUMN IF NOT EXISTS target_user_id UUID REFERENCES users(id) ON DELETE CASCADE",
  "ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS parent_id UUID REFERENCES user_memories(id) ON DELETE CASCADE",
  "ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS tree_path VARCHAR(255)",
  "ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS is_folder BOOLEAN DEFAULT FALSE",
  "ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS recall_count INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'active'",
  "ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS status_reason TEXT",
  "ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS superseded_by UUID REFERENCES user_memories(id) ON DELETE SET NULL",
  "ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS feedback_pos INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS feedback_neg INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE knowledge_entities ADD COLUMN IF NOT EXISTS aliases JSONB NOT NULL DEFAULT '[]'::jsonb",
  "ALTER TABLE knowledge_entities ADD COLUMN IF NOT EXISTS stale_at TIMESTAMPTZ",
  "ALTER TABLE knowledge_entities ADD COLUMN IF NOT EXISTS stale_reason TEXT",
  "ALTER TABLE eval_cases ADD COLUMN IF NOT EXISTS evidence TEXT",
  // Lower autovacuum scale factors on large tables so dead tuples & planner stats stay fresh
  "ALTER TABLE conversation_messages SET (autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_scale_factor = 0.02)",
  "ALTER TABLE document_embeddings SET (autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_scale_factor = 0.02)",
  "ALTER TABLE documents SET (autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_scale_factor = 0.02)",
  "ALTER TABLE documents SET (fillfactor = 80)",
  "ALTER TABLE document_search SET (fillfactor = 80)",
  "ALTER TABLE ask_conversations SET (autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_scale_factor = 0.02)",
  "ALTER TABLE ask_conversation_turns SET (autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_scale_factor = 0.02)",
  "ALTER TABLE document_pending_deltas SET (autovacuum_vacuum_threshold = 5, autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_threshold = 20, autovacuum_analyze_scale_factor = 0.05)",
  "ALTER TABLE sync_state SET (autovacuum_vacuum_threshold = 50, autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_threshold = 50, autovacuum_analyze_scale_factor = 0.05)",
  "ALTER TABLE knowledge_entities SET (autovacuum_analyze_scale_factor = 0.02)",
  "ALTER TABLE message_audit SET (fillfactor = 80, autovacuum_vacuum_scale_factor = 0.05)",
];

export const IDEMPOTENT_INDEXES: string[] = [
  "CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ix_users_oidc_subject ON users (oidc_subject) WHERE oidc_subject IS NOT NULL",
  "CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ix_users_github_id ON users (github_id) WHERE github_id IS NOT NULL",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_documents_embedding_due ON documents (embedding_status, embedding_next_at) WHERE embedding_status IN ('pending', 'failed')",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_documents_knowledge_status ON documents (knowledge_status) WHERE knowledge_status IN ('failed', 'pending') AND knowledge_attempts < 5",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_access_logs_created_at ON access_logs (created_at DESC)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_documents_machine_synced ON documents (machine_id, synced_at DESC)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_document_search_tsv ON document_search USING gin (content_tsv)",
  "CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_daily_summary_user_date_tool ON daily_summaries (user_id, summary_date, tool_id)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_share_target_user ON share_links (target_user_id)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_user_memory_user ON user_memories (user_id, updated_at DESC)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_user_memory_parent ON user_memories (user_id, parent_id)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_user_memory_tree_path ON user_memories (user_id, tree_path)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_user_memory_status ON user_memories (user_id, status)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_conv_msg_timestamp ON conversation_messages (timestamp)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_conv_msg_doc_ts ON conversation_messages (document_id, timestamp)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_conv_msg_doc_dialogue ON conversation_messages (document_id, line_number) WHERE role IN ('user', 'assistant')",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_conv_msg_doc_chat ON conversation_messages (document_id, line_number) WHERE role IN ('user', 'assistant') AND content NOT LIKE '[Result]%' AND content NOT LIKE '[Tool:%'",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_conv_msg_doc_chat_visible ON conversation_messages (document_id, line_number) WHERE role IN ('user', 'assistant') AND content NOT LIKE '[Result]%' AND content NOT LIKE '[Tool:%' AND NOT (role = 'user' AND content LIKE '{\"tool_use_id\"%')",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_conv_msg_chat_ts ON conversation_messages (\"timestamp\", document_id) WHERE role IN ('user', 'assistant') AND content NOT LIKE '[Result]%' AND content NOT LIKE '[Tool:%' AND \"timestamp\" IS NOT NULL",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_conv_msg_role_ts ON conversation_messages (role, timestamp DESC) WHERE role IN ('user', 'assistant')",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_conv_msg_removed_doc ON conversation_messages_removed (document_id)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_documents_tool_synced ON documents (tool_id, synced_at DESC)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_documents_project_synced ON documents (project_id, synced_at DESC)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_documents_project_category ON documents (project_id, category)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_documents_title_trgm ON documents USING gin (title gin_trgm_ops)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_documents_path_trgm ON documents USING gin (relative_path gin_trgm_ops)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_documents_blueprint_paths ON documents (project_id, machine_id, relative_path) WHERE relative_path = 'CODE_BLUEPRINT.md' OR relative_path LIKE '%/CODE_BLUEPRINT.md' OR relative_path = 'PROJECT_BLUEPRINT.md' OR relative_path LIKE '%/PROJECT_BLUEPRINT.md' OR relative_path = 'BUSINESS_BLUEPRINT.md' OR relative_path LIKE '%/BUSINESS_BLUEPRINT.md'",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_knowledge_entities_search_trgm ON knowledge_entities USING gin ((name || ' ' || coalesce(summary, '')) gin_trgm_ops)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_knowledge_entities_norm_name ON knowledge_entities (user_id, regexp_replace(lower(name), '[-_\\s]+', '', 'g'))",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_knowledge_entities_user_updated ON knowledge_entities (user_id, updated_at DESC)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_knowledge_entities_user_type ON knowledge_entities (user_id, entity_type)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_knowledge_obs_observed_at ON knowledge_observations (observed_at DESC)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_message_audit_needs_work ON message_audit (outcome, checked_at) WHERE outcome IN ('needs_repair', 'error', 'too_big')",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_message_audit_resync_pending ON message_audit (checked_at) WHERE detail->>'resync_requested_at' IS NULL AND (detail ?| array['truncated','unvouched','ahead'] OR outcome = 'too_big')",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_device_tasks_user_active ON device_tasks (user_id, created_at DESC) WHERE status IN ('queued', 'running', 'still_running', 'pending', 'dispatched')",
  // Kept: sole index on document_versions.document_id (used by device/project purge, export, and daily retention pruning)
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_doc_versions_doc_synced ON document_versions (document_id, synced_at DESC)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_documents_metadata_session_id ON documents (((metadata->>'session_id'))) WHERE (metadata->>'session_id') IS NOT NULL",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_documents_metadata_cascade_id ON documents (((metadata->>'cascade_id'))) WHERE (metadata->>'cascade_id') IS NOT NULL",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_machines_collector_token_hash ON machines (collector_token_hash)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_machines_user_id ON machines (user_id)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_observation_source_doc ON knowledge_observations (source_document_id)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_observation_entity_observed ON knowledge_observations (entity_id, observed_at DESC)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_observation_entity_source ON knowledge_observations (entity_id, source_document_id)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ask_conv_session_id ON ask_conversations (((config->>'session_id'))) WHERE (config->>'session_id') IS NOT NULL",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ask_conv_origin_session ON ask_conversations (((config->>'origin_session_id'))) WHERE (config->>'origin_session_id') IS NOT NULL",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ask_conv_agent_session ON ask_conversations (((config->>'agent_session_id'))) WHERE (config->>'agent_session_id') IS NOT NULL",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ask_conv_doc_id ON ask_conversations (((config->>'document_id'))) WHERE (config->>'document_id') IS NOT NULL",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ask_conv_user_device ON ask_conversations (user_id, device_id, updated_at DESC)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ask_conv_turns_storage_legacy ON ask_conversations (updated_at DESC) WHERE turns_storage <> 'table'",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ask_turns_media_refs ON ask_conversation_turns (conversation_id, turn_index) WHERE ((payload->'images') IS NOT NULL OR (payload->'attachments') IS NOT NULL OR (payload->'files') IS NOT NULL OR position('/api/media/' in coalesce(payload->>'content', '')) > 0)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_device_tasks_status_created ON device_tasks (status, created_at) WHERE status IN ('queued', 'running', 'still_running', 'pending', 'dispatched')",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_device_tasks_conv_id ON device_tasks (((payload->>'conversation_id'))) WHERE (payload->>'conversation_id') IS NOT NULL",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_device_tasks_parent_task ON device_tasks (((payload->>'parent_task_id'))) WHERE (payload->>'parent_task_id') IS NOT NULL",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_device_tasks_root_task ON device_tasks (((payload->>'root_task_id'))) WHERE (payload->>'root_task_id') IS NOT NULL",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_access_logs_action ON access_logs (action, created_at DESC)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_doc_embedding_hnsw_half ON document_embeddings USING hnsw (embedding halfvec_cosine_ops) WITH (m = 16, ef_construction = 64)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_storage_object_refs_owner_ref ON storage_object_refs (owner_user_id, ref_type, ref_id)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_storage_object_refs_ref ON storage_object_refs (ref_type, ref_id)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_metrics_snapshots_captured_at ON metrics_snapshots (captured_at DESC)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_metrics_snapshots_build_sha ON metrics_snapshots (build_sha, captured_at DESC)",
  "CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_token_usage_session_call ON token_usage_events (session_key, call_id)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_token_usage_user_time ON token_usage_events (user_id, occurred_at DESC)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_token_usage_machine_time ON token_usage_events (machine_id, occurred_at DESC) WHERE machine_id IS NOT NULL",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_token_usage_doc ON token_usage_events (document_id) WHERE document_id IS NOT NULL",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_pending_deltas_doc_created ON document_pending_deltas (document_id, created_at)",
  "CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_pr_watches_user_device_cwd_num ON pr_watches (user_id, device_id, cwd, pr_number)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_pr_watches_active ON pr_watches (status, updated_at DESC) WHERE status = 'watching'",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_pr_watches_user_updated ON pr_watches (user_id, updated_at DESC)",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_attention_dismissals_user_time ON attention_dismissals (user_id, dismissed_at DESC)",
];

// Verified duplicate / unused indexes safe to drop concurrently on existing databases:
// - ix_users_wechat_openid: duplicates users_wechat_openid_key UNIQUE constraint
// - idx_observation_entity: prefix duplicate of idx_observation_entity_observed & idx_observation_entity_source
// - ix_user_memories_parent_id: covered by idx_user_memory_parent (user_id, parent_id)
// - ix_user_memories_tree_path: covered by idx_user_memory_tree_path (user_id, tree_path)
// - idx_user_memories_embedding_hnsw: unused HNSW index on small user_memories table (queried per user via idx_user_memory_status)
// - idx_knowledge_entities_summary_trgm: duplicate 18MB GIN index superseded by idx_knowledge_entities_search_trgm ((name || ' ' || coalesce(summary, '')))
// - idx_knowledge_entities_name_trgm: redundant 2.8MB GIN index superseded by idx_knowledge_entities_search_trgm + idx_knowledge_entities_norm_name
// - idx_knowledge_obs_content_trgm: unused 28MB GIN index on knowledge_observations.content
export const REDUNDANT_INDEX_DROPS: string[] = [
  "DROP INDEX CONCURRENTLY IF EXISTS ix_users_wechat_openid",
  "DROP INDEX CONCURRENTLY IF EXISTS idx_observation_entity",
  "DROP INDEX CONCURRENTLY IF EXISTS ix_user_memories_parent_id",
  "DROP INDEX CONCURRENTLY IF EXISTS ix_user_memories_tree_path",
  "DROP INDEX CONCURRENTLY IF EXISTS idx_user_memories_embedding_hnsw",
  "DROP INDEX CONCURRENTLY IF EXISTS idx_knowledge_entities_summary_trgm",
  "DROP INDEX CONCURRENTLY IF EXISTS idx_knowledge_entities_name_trgm",
  "DROP INDEX CONCURRENTLY IF EXISTS idx_knowledge_obs_content_trgm",
  "DROP INDEX CONCURRENTLY IF EXISTS idx_message_audit_outcome",
];

export const LZ4_COLUMNS: [string, string][] = [
  ["documents", "content"],
  ["document_search", "content_tsv"],
  ["documents", "rendered_html"],
  ["ask_conversations", "turns"],
  ["ask_conversation_turns", "payload"],
  ["conversation_messages", "content"],
  ["document_pending_deltas", "content"],
  ["document_embeddings", "chunk_text"],
];

export async function runAllMigrations(
  sqlClient: postgres.Sql,
  schemaPath?: string,
  opts?: { force?: boolean },
): Promise<string> {
  const force = Boolean(opts?.force || process.argv.includes("--force"));

  // Phase 1: Transaction-scoped advisory lock (`pg_advisory_xact_lock`, never session-level on pooled conns)
  // for schema bootstrap, table/column alters (guarded with SET LOCAL lock_timeout = '5s'), and owner backfill.
  let alreadyApplied = false;
  await sqlClient.begin(async (tx) => {
    const q = tx as unknown as postgres.Sql;
    await q.unsafe(`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK_ID})`);

    // Fast path: if schema_migrations already records CURRENT_SCHEMA_VERSION and --force is not set, skip full DDL scan.
    if (!force) {
      const [migReg] = await q<{ t: string | null }[]>`SELECT to_regclass('public.schema_migrations')::text AS t`;
      if (migReg?.t) {
        const [applied] = await q<{ version: string }[]>`
          SELECT version FROM schema_migrations WHERE version = ${CURRENT_SCHEMA_VERSION} LIMIT 1
        `;
        if (applied) {
          alreadyApplied = true;
          return;
        }
      }
    }

    // Extensions first (pgvector + pg_trgm)
    await execSavepoint(q, "sp_ext_vec", "CREATE EXTENSION IF NOT EXISTS vector");
    await execSavepoint(q, "sp_ext_trgm", "CREATE EXTENSION IF NOT EXISTS pg_trgm");

    // Detect fresh/empty database and bootstrap full schema from schema.sql
    const [reg] = await q<{ t: string | null }[]>`SELECT to_regclass('public.users')::text AS t`;
    if (!reg?.t) {
      const sqlFile = schemaPath || locateSchemaSql();
      const cleaned = cleanSchemaDump(readFileSync(sqlFile, "utf8"));
      await q.unsafe(cleaned);
    }

    // Idempotent table additions on existing databases (zero-downtime: never empties legacy columns)
    for (let i = 0; i < IDEMPOTENT_TABLES.length; i++) {
      await execSavepoint(q, `sp_tbl_${i}`, IDEMPOTENT_TABLES[i]!);
    }

    // Idempotent column upgrades on existing databases, guarded with SET LOCAL lock_timeout = '5s'
    for (let i = 0; i < IDEMPOTENT_ALTERS.length; i++) {
      await execAlterWithLockTimeout(q, `sp_alt_${i}`, IDEMPOTENT_ALTERS[i]!);
    }

    // Half-precision vector upgrade if an older database still uses vector(1024)
    const [embType] = await q<{ typ: string | null }[]>`
      SELECT format_type(atttypid, atttypmod) AS typ
      FROM pg_attribute
      WHERE attrelid = 'document_embeddings'::regclass AND attname = 'embedding'
    `;
    if (embType?.typ?.startsWith("vector")) {
      await execSavepoint(
        q,
        "sp_halfvec",
        `SET LOCAL lock_timeout = '${ALTER_LOCK_TIMEOUT}'; SET LOCAL max_parallel_maintenance_workers = 0; ALTER TABLE document_embeddings ALTER COLUMN embedding TYPE halfvec(1024) USING embedding::halfvec; SET LOCAL lock_timeout TO DEFAULT`,
      );
    }

    // LZ4 toast compression on hot-rewritten columns (best-effort only when Postgres lacks LZ4 / 0A000;
    // lock_timeout 55P03 and permission/syntax errors still fail loudly).
    const lz4Allowed = new Set<string>([FEATURE_NOT_SUPPORTED_CODE]);
    for (let i = 0; i < LZ4_COLUMNS.length; i++) {
      const [table, col] = LZ4_COLUMNS[i]!;
      const [att] = await q<{ c: string | null }[]>`
        SELECT attcompression::text AS c FROM pg_attribute
        WHERE attrelid = ${table}::regclass AND attname = ${col}
      `;
      if (att && att.c !== "l") {
        await execAlterWithLockTimeout(q, `sp_lz4_${i}`, `ALTER TABLE ${table} ALTER COLUMN ${col} SET COMPRESSION lz4`, {
          extraAllowedCodes: lz4Allowed,
        });
      }
    }

    // Assign owner collector_token if missing and attach orphan machines / legacy NULL-user ask_conversations to owner
    const [owner] = await q<{ id: string; collector_token: string | null }[]>`
      SELECT id::text AS id, collector_token FROM users WHERE role = 'owner' AND status = 'active' LIMIT 1
    `;
    if (owner) {
      if (!owner.collector_token) {
        const tok = randomBytes(32).toString("hex");
        await q`UPDATE users SET collector_token = ${tok} WHERE id = ${owner.id}::uuid AND collector_token IS NULL`;
      }
      await q`UPDATE machines SET user_id = ${owner.id}::uuid WHERE user_id IS NULL`;
      await q`UPDATE ask_conversations SET user_id = ${owner.id}::uuid WHERE user_id IS NULL`;
    }

    // Tag Codex Desktop external-import sessions non-destructively so /api/daily excludes synthetic import peaks without scanning TOAST content.
    await execSavepoint(
      q,
      "sp_codex_ext_import_tag",
      `UPDATE documents
       SET metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{is_external_import}', 'true'::jsonb)
       WHERE tool_id = 'codex'
         AND coalesce((metadata->>'is_external_import')::boolean, false) = false
         AND (
           content LIKE '%"external-import-turn-%'
           OR content LIKE '%[external_agent_tool_call:%'
           OR content LIKE '%[external_agent_tool_result]%'
         )`,
    );
  });

  if (alreadyApplied) return CURRENT_SCHEMA_VERSION;

  // Phase 2: Non-transactional concurrent index builds & redundant index drops (avoids table write locks).
  // PostgreSQL forbids CREATE/DROP INDEX CONCURRENTLY inside transactions. Before each build, inspect
  // pg_index.indisvalid = false to clean up any zombie invalid index left by an aborted build; any real
  // build failure throws and aborts before Phase 3 so schema_migrations is never written prematurely.
  await dropPartialIndexIfPredicateStale(sqlClient, "idx_documents_knowledge_status", "knowledge_attempts");
  for (const stmt of IDEMPOTENT_INDEXES) {
    await ensureConcurrentIndex(sqlClient, stmt);
  }
  for (const stmt of REDUNDANT_INDEX_DROPS) {
    await dropRedundantIndexConcurrently(sqlClient, stmt);
  }

  // Phase 3: Record schema version atomically under pg_advisory_xact_lock
  await sqlClient.begin(async (tx) => {
    const q = tx as unknown as postgres.Sql;
    await q.unsafe(`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK_ID})`);
    await q.unsafe(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version VARCHAR(64) PRIMARY KEY,
        applied_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await q`INSERT INTO schema_migrations (version) VALUES (${CURRENT_SCHEMA_VERSION}) ON CONFLICT (version) DO NOTHING`;
  });
  return CURRENT_SCHEMA_VERSION;
}

export async function checkSchemaReady(sqlClient: postgres.Sql): Promise<boolean> {
  await sqlClient`SELECT 1 FROM machines LIMIT 1`;
  await sqlClient`SELECT 1 FROM users LIMIT 1`;
  await sqlClient`SELECT 1 FROM ask_conversation_turns LIMIT 1`;
  await sqlClient`SELECT 1 FROM conversation_messages_removed LIMIT 1`;
  await sqlClient`SELECT 1 FROM storage_object_refs LIMIT 1`;
  await sqlClient`SELECT 1 FROM system_settings LIMIT 1`;
  await sqlClient`SELECT 1 FROM metrics_snapshots LIMIT 1`;
  await sqlClient`SELECT 1 FROM token_usage_events LIMIT 1`;
  await sqlClient`SELECT 1 FROM pr_watches LIMIT 1`;
  await sqlClient`SELECT 1 FROM attention_dismissals LIMIT 1`;
  await sqlClient`SELECT 1 FROM schema_migrations LIMIT 1`;
  return true;
}
