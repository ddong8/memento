export type EmbeddedSpawner = (
  entry: string,
  env: NodeJS.ProcessEnv,
  onLog: (line: string) => void,
  cwd?: string,
) => EmbeddedProcessHandle;

export type EmbeddedRunFile = (
  bin: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  timeoutMs?: number,
) => Promise<{ code: number; out: string }>;

export type EmbeddedHealthState = "stopped" | "starting" | "running" | "degraded" | "crashed";

export type EmbeddedChildRole = "pg" | "web" | "api";

export interface EmbeddedHealthSnapshot {
  state: EmbeddedHealthState;
  lastError: string | null;
  crashedRole: EmbeddedChildRole | null;
  restartExhausted: boolean;
  pgRestartAttempts: number;
  webRestartAttempts: number;
  apiRestartAttempts: number;
  updatedAt: number;
}

export interface EmbeddedServerConfig {
  /** Directory containing server/main.mjs, web/apps/web/server.js, embedded-pg/native/ */
  bundleDir: string;
  /** Persistent user data directory (default ~/.memento/server-data) */
  dataDir?: string;
  /** Local HTTP port for the unified single-origin server (default 8770) */
  port?: number;
  /** Require bundled Next.js standalone web UI to mark embedded mode available (default true) */
  requireWeb?: boolean;
  /** Optional custom spawner (e.g., Electron utilityProcess.fork) */
  spawnServer?: EmbeddedSpawner;
  /** Optional command runner override (for tests) */
  runFileFn?: EmbeddedRunFile;
  /** Base backoff delay (ms) before auto-restarting a crashed web/api child (default 1500) */
  restartBaseDelayMs?: number;
  /** Max consecutive crash-restart attempts within a 60s window (default 5) */
  maxRestartAttempts?: number;
  /** Interval (ms) for independent embedded PostgreSQL liveness watchdog (default 30000; 0 disables) */
  pgHealthCheckIntervalMs?: number;
  /** Max time (ms) to wait for web/api children to exit gracefully before stopping PG (default 4000) */
  stopTimeoutMs?: number;
  /** Optional health state change callback for UI/tray alerting */
  onHealthChange?: (health: EmbeddedHealthSnapshot) => void;
}

export interface EmbeddedProcessHandle {
  kill: () => void;
  forceKill?: () => void;
  onExit: (cb: (code: number | null) => void) => void;
}

export interface EmbeddedStatus {
  available: boolean;
  hasEmbeddedPg: boolean;
  hasEmbeddedWeb: boolean;
  hasExternalPg: boolean;
  installed: boolean;
  running: boolean;
  url: string;
  dataDir: string;
  healthState?: EmbeddedHealthState;
  lastError?: string | null;
  restartExhausted?: boolean;
}

export interface EmbeddedStartResult {
  ok: boolean;
  url?: string;
  error?: string;
}

export interface MigrationOptions {
  fromUrl: string;
  fromToken: string;
  toUrl: string;
  toToken: string;
  backupDir?: string;
  onProgress?: (line: string) => void;
}

export interface MigrationResult {
  ok: boolean;
  backupPath?: string;
  counts?: Record<string, number>;
  warnings?: string[];
  error?: string;
}

export interface ManagedChildSpec {
  role: "web" | "api";
  entry: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  onLog: (line: string) => void;
}

export interface ManagedChildRecord {
  handle: EmbeddedProcessHandle;
  exited: boolean;
  exitPromise: Promise<void>;
  intentionalStop?: boolean;
}
