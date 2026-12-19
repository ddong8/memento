#!/usr/bin/env bash
# 只读生产 PostgreSQL 慢查询、顺序扫描与索引健康巡检脚本
# 用法：KUBECONFIG=~/.kube/config-nas.yaml bash scripts/pg-slow-query-audit.sh
set -euo pipefail

KUBECONFIG_PATH="${KUBECONFIG:-$HOME/.kube/config-nas.yaml}"
NAMESPACE="${MEMENTO_K8S_NAMESPACE:-memento}"
PG_DEPLOY="${MEMENTO_PG_DEPLOY:-deploy/postgres}"

echo "[pg-audit] Target kubeconfig: ${KUBECONFIG_PATH} (namespace=${NAMESPACE})"
if ! KUBECONFIG="${KUBECONFIG_PATH}" kubectl --request-timeout=8s -n "${NAMESPACE}" get "${PG_DEPLOY}" >/dev/null 2>&1; then
  echo "[pg-audit] ERROR: Unable to reach ${PG_DEPLOY} in namespace ${NAMESPACE}. Ensure your k3s API server is reachable." >&2
  exit 1
fi

KUBECONFIG="${KUBECONFIG_PATH}" kubectl -n "${NAMESPACE}" exec -i "${PG_DEPLOY}" -- psql -U postgres -d memento -v ON_ERROR_STOP=1 <<'SQL'
\echo '=== 1. Cache Hit Ratio & DB Size ==='
SELECT
  pg_size_pretty(pg_database_size(current_database())) AS db_size,
  round(100.0 * sum(blks_hit) / NULLIF(sum(blks_hit + blks_read), 0), 2) AS buffer_hit_pct
FROM pg_stat_database
WHERE datname = current_database();

\echo '=== 2. Invalid / Zombie Indexes ==='
SELECT n.nspname AS schema_name, c.relname AS index_name, i.indisvalid
FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND NOT i.indisvalid;

\echo '=== 3. Top Sequential Scans & Dead Tuples ==='
SELECT
  relname AS table_name,
  seq_scan,
  idx_scan,
  n_live_tup,
  n_dead_tup,
  round(100.0 * n_dead_tup / NULLIF(n_live_tup + n_dead_tup, 0), 1) AS dead_pct,
  pg_size_pretty(pg_total_relation_size(relid)) AS total_size
FROM pg_stat_user_tables
ORDER BY seq_scan DESC, n_live_tup DESC
LIMIT 20;

\echo '=== 4. Top 20 Queries by Total Execution Time (pg_stat_statements) ==='
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements') THEN
    RAISE NOTICE 'pg_stat_statements is enabled';
  ELSE
    RAISE NOTICE 'pg_stat_statements extension not installed in current database';
  END IF;
END $$;

SELECT
  calls,
  round(total_exec_time::numeric, 1) AS total_ms,
  round(mean_exec_time::numeric, 1) AS mean_ms,
  shared_blks_read,
  shared_blks_hit,
  left(regexp_replace(query, '\s+', ' ', 'g'), 140) AS query_snippet
FROM pg_stat_statements
WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
ORDER BY total_exec_time DESC
LIMIT 20;

\echo '=== 5. Unused Large Indexes (idx_scan = 0, > 1MB) ==='
SELECT
  schemaname,
  relname AS table_name,
  indexrelname AS index_name,
  idx_scan,
  pg_size_pretty(pg_relation_size(indexrelid)) AS index_size
FROM pg_stat_user_indexes
WHERE idx_scan = 0
  AND indexrelname NOT LIKE '%_pkey'
  AND pg_relation_size(indexrelid) > 1048576
ORDER BY pg_relation_size(indexrelid) DESC
LIMIT 20;
SQL
