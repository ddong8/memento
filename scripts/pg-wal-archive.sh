#!/usr/bin/env bash
# PostgreSQL 16 WAL 连续归档与 PITR（时间点恢复）管理脚本
# 用法：
#   KUBECONFIG=~/.kube/config-nas.yaml bash scripts/pg-wal-archive.sh --status
#   KUBECONFIG=~/.kube/config-nas.yaml bash scripts/pg-wal-archive.sh --enable
#   KUBECONFIG=~/.kube/config-nas.yaml bash scripts/pg-wal-archive.sh --basebackup
#   KUBECONFIG=~/.kube/config-nas.yaml bash scripts/pg-wal-archive.sh --basebackup-if-stale [hours=20]
#   KUBECONFIG=~/.kube/config-nas.yaml bash scripts/pg-wal-archive.sh --prune [hours=48]
#   KUBECONFIG=~/.kube/config-nas.yaml bash scripts/pg-wal-archive.sh --verify
set -euo pipefail

KUBECONFIG_PATH="${KUBECONFIG:-$HOME/.kube/config-nas.yaml}"
NAMESPACE="${MEMENTO_K8S_NAMESPACE:-memento}"
PG_DEPLOY="${MEMENTO_PG_DEPLOY:-deploy/postgres}"
WAL_DIR="/var/lib/postgresql/data/wal_archive"
BASEBACKUP_DIR="/var/lib/postgresql/data/pitr_base"
MIN_FREE_KB="${MEMENTO_WAL_MIN_FREE_KB:-20971520}" # 20 GB safety floor
RETENTION_HOURS="${2:-48}"
STALE_HOURS="${2:-20}"

kc() {
  KUBECONFIG="${KUBECONFIG_PATH}" kubectl -n "${NAMESPACE}" "$@"
}

pg_exec() {
  kc exec "${PG_DEPLOY}" -- "$@"
}

show_status() {
  echo "[pg-wal] Checking archiver status on ${PG_DEPLOY} (${NAMESPACE})..."
  pg_exec psql -U postgres -d memento -c "
    SHOW wal_level;
    SHOW archive_mode;
    SHOW archive_command;
    SELECT archived_count, failed_count, last_archived_wal, last_archived_time, last_failed_wal, last_failed_time
    FROM pg_stat_archiver;
  "
  pg_exec sh -c "
    df -h /var/lib/postgresql/data
    if [ -d '${WAL_DIR}' ]; then
      echo \"WAL archive files: \$(ls -1 '${WAL_DIR}' 2>/dev/null | wc -l) (\$(du -sh '${WAL_DIR}' 2>/dev/null | awk '{print \$1}'))\"
    else
      echo 'WAL archive directory not created yet.'
    fi
    if [ -d '${BASEBACKUP_DIR}' ]; then
      echo \"Base backups: \$(ls -1 '${BASEBACKUP_DIR}' 2>/dev/null | tr '\n' ' ')\"
    fi
  "
}

enable_archiving() {
  echo "[pg-wal] Preparing WAL archive directory ${WAL_DIR}..."
  pg_exec sh -c "mkdir -p '${WAL_DIR}' '${BASEBACKUP_DIR}' && chown -R postgres:postgres '${WAL_DIR}' '${BASEBACKUP_DIR}' && chmod 700 '${WAL_DIR}' '${BASEBACKUP_DIR}'"

  # Idempotent, disk-safe gzip WAL archiver:
  # - Refuses to overwrite existing archived segment
  # - Atomic temp file rename so partial segments never enter archive
  # - Auto-prunes WAL older than 72h so archive never fills disk
  local archive_cmd
  archive_cmd="test ! -f ${WAL_DIR}/%f.gz && gzip -1 -c %p > ${WAL_DIR}/.%f.tmp && mv ${WAL_DIR}/.%f.tmp ${WAL_DIR}/%f.gz && find ${WAL_DIR} -name '*.gz' -mmin +4320 -delete"

  echo "[pg-wal] Applying ALTER SYSTEM archive_mode = on & archive_command..."
  pg_exec psql -U postgres -d memento -v ON_ERROR_STOP=1 -c "ALTER SYSTEM SET wal_level = 'replica';"
  pg_exec psql -U postgres -d memento -v ON_ERROR_STOP=1 -c "ALTER SYSTEM SET archive_mode = 'on';"
  pg_exec psql -U postgres -d memento -v ON_ERROR_STOP=1 -c "ALTER SYSTEM SET archive_timeout = '900s';"
  pg_exec psql -U postgres -d memento -v ON_ERROR_STOP=1 -c "ALTER SYSTEM SET archive_command = \$\$${archive_cmd}\$\$;"

  local current_mode
  current_mode=$(pg_exec psql -U postgres -d memento -t -A -c "SHOW archive_mode;")
  if [ "${current_mode}" = "on" ]; then
    echo "[pg-wal] archive_mode is already on; reloading Postgres config..."
    pg_exec psql -U postgres -d memento -v ON_ERROR_STOP=1 -c "SELECT pg_reload_conf();" >/dev/null
  else
    echo "[pg-wal] Restarting ${PG_DEPLOY} to activate archive_mode=on..."
    kc rollout restart "${PG_DEPLOY}"
    kc rollout status "${PG_DEPLOY}" --timeout=120s
  fi
  verify_archiving
}

verify_archiving() {
  echo "[pg-wal] Switching WAL segment to verify live archiving..."
  local before after
  before=$(pg_exec psql -U postgres -d memento -t -A -c "SELECT archived_count FROM pg_stat_archiver;")
  pg_exec psql -U postgres -d memento -v ON_ERROR_STOP=1 -c "SELECT pg_switch_wal();" >/dev/null
  sleep 2
  after=$(pg_exec psql -U postgres -d memento -t -A -c "SELECT archived_count FROM pg_stat_archiver;")
  echo "[pg-wal] archived_count: ${before} -> ${after}"
  show_status
  if [ "${after:-0}" -le "${before:-0}" ] && [ "${after:-0}" -lt 1 ]; then
    echo "[pg-wal] ERROR: archived_count did not increment after pg_switch_wal()." >&2
    exit 1
  fi
}

take_basebackup() {
  local free_kb
  free_kb=$(pg_exec sh -c "df -k /var/lib/postgresql/data | awk 'NR==2 {print \$4}'")
  if [ "${free_kb:-0}" -lt "${MIN_FREE_KB}" ]; then
    echo "[pg-wal] ERROR: Free space (${free_kb} KB) below safety floor (${MIN_FREE_KB} KB)." >&2
    exit 1
  fi
  local stamp dest tmp_dest
  stamp=$(date +%Y%m%d-%H%M%S)
  dest="${BASEBACKUP_DIR}/base-${stamp}"
  tmp_dest="${BASEBACKUP_DIR}/.base-${stamp}.tmp"
  echo "[pg-wal] Taking compressed PITR basebackup to ${dest}..."
  pg_exec sh -c "
    set -eu
    trap 'rm -rf \"${tmp_dest}\"' EXIT
    mkdir -p '${BASEBACKUP_DIR}' '${tmp_dest}'
    chmod 700 '${BASEBACKUP_DIR}' '${tmp_dest}'
    pg_basebackup -U postgres -D '${tmp_dest}' -Ft -z -X fetch --checkpoint=fast --label='memento-pitr-${stamp}'
    test -s '${tmp_dest}/base.tar.gz' && test -s '${tmp_dest}/backup_manifest'
    chown -R postgres:postgres '${tmp_dest}'
    mv '${tmp_dest}' '${dest}'
    trap - EXIT
    ls -1dt '${BASEBACKUP_DIR}'/base-* | tail -n +3 | xargs -r rm -rf
    ls -lh '${dest}'
  "
}

basebackup_if_stale() {
  local hours="${STALE_HOURS:-20}"
  local mins=$(( hours * 60 ))
  local fresh
  fresh=$(pg_exec sh -c "
    if [ -d '${BASEBACKUP_DIR}' ]; then
      for d in \$(ls -1dt '${BASEBACKUP_DIR}'/base-* 2>/dev/null); do
        if [ -s \"\$d/base.tar.gz\" ] && [ -s \"\$d/backup_manifest\" ]; then
          if [ -n \"\$(find \"\$d/backup_manifest\" -mmin -${mins} 2>/dev/null)\" ]; then
            echo \"\$d\"
            exit 0
          fi
        fi
      done
    fi
  ")
  if [ -n "${fresh}" ]; then
    echo "[pg-wal] Latest valid PITR basebackup (${fresh}) is within ${hours}h; skipping."
    return 0
  fi
  take_basebackup
}

prune_wal() {
  local mins=$(( RETENTION_HOURS * 60 ))
  echo "[pg-wal] Pruning WAL archives older than ${RETENTION_HOURS}h (${mins}m)..."
  pg_exec sh -c "
    if [ -d '${WAL_DIR}' ]; then
      before=\$(ls -1 '${WAL_DIR}' | wc -l)
      find '${WAL_DIR}' -name '*.gz' -mmin +${mins} -delete
      after=\$(ls -1 '${WAL_DIR}' | wc -l)
      echo \"WAL segments: \${before} -> \${after}\"
    fi
  "
}

case "${1:---status}" in
  --status) show_status ;;
  --enable) enable_archiving ;;
  --basebackup) take_basebackup ;;
  --basebackup-if-stale) basebackup_if_stale ;;
  --prune) prune_wal ;;
  --verify) verify_archiving ;;
  *)
    echo "Usage: $0 [--status|--enable|--basebackup|--basebackup-if-stale [hours]|--prune [hours]|--verify]" >&2
    exit 2
    ;;
esac
