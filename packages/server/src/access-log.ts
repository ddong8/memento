// One JSON line per request and per device-socket event, on stdout (kubectl logs). The TS server logged
// nothing: when a device went offline (2026-12-03) its heartbeats and refusals left no trace to look at.
// MEMENTO_ACCESS_LOG=0 turns the request lines off; errors and device events are always written.

/** Paths hit many times a minute: only their failures and slow answers are worth a line. */
const QUIET_PATHS = [
  /^\/api\/ingest\/files?$/,
  /^\/api\/ingest\/reconcile$/,
  /^\/api\/ask\/conversations\/[^/]+\/run$/,
  /^\/api\/notify\/feed$/,
  /^\/api\/devices$/,
  /^\/api\/ask\/conversations$/,
  /^\/api\/events/,
];
const SLOW_MS = 2000;

export function shouldLogRequest(method: string, path: string, status: number, ms: number): boolean {
  if (path === "/health" || method === "OPTIONS") return false;
  if (!path.startsWith("/api/") && !path.startsWith("/install")) return status >= 500;
  if (status >= 400 || ms >= SLOW_MS) return true;
  return !QUIET_PATHS.some((re) => re.test(path));
}

export function logLine(kind: string, fields: Record<string, unknown>): void {
  const clean: Record<string, unknown> = { t: new Date().toISOString(), kind };
  for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null && v !== "") clean[k] = v;
  console.log(JSON.stringify(clean));
}

export function accessLogEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MEMENTO_ACCESS_LOG !== "0";
}
