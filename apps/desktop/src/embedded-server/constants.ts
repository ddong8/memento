export const PG_CTL_BIN = process.platform === "win32" ? "pg_ctl.exe" : "pg_ctl";
export const INITDB_BIN = process.platform === "win32" ? "initdb.exe" : "initdb";

export const PG_LOG_MAX_BYTES = 5 * 1024 * 1024;
export const MAX_BACKUP_KEEP = 5;
export const EMBEDDED_CHILD_MAX_OLD_SPACE_MB = 512;

export const DEFAULT_EMBEDDED_PORT = 8770;
export const DEFAULT_EMBEDDED_PG_PORT = 54329;
export const DEFAULT_EMBEDDED_WEB_PORT = 38770;
export const MAX_PORT_BIND_RETRIES = 3;
export const DEFAULT_RESTART_BASE_DELAY_MS = 1500;
export const DEFAULT_MAX_RESTART_ATTEMPTS = 5;
export const DEFAULT_PG_HEALTH_CHECK_INTERVAL_MS = 30_000;
export const DEFAULT_STOP_TIMEOUT_MS = 4_000;
export const RUN_FILE_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
export const HEALTH_PROBE_TIMEOUT_MS = 2500;
export const WEB_STARTUP_TIMEOUT_MS = 10_000;
export const API_STARTUP_TIMEOUT_MS = 30_000;
export const RESTART_STABLE_UPTIME_MS = 60_000;
export const MAX_RESTART_BACKOFF_MS = 30_000;
