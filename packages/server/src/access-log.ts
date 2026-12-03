// One JSON line per request and per device-socket event, on stdout (kubectl logs). The TS server logged
// nothing: when a device went offline (2026-12-03) its heartbeats and refusals left no trace to look at.
// MEMENTO_ACCESS_LOG=0 turns the request lines off; errors and device events are always written.

/** Paths hit many times a minute: only their failures and slow answers are worth a line. */
const QUIET: { re: RegExp; method?: string }[] = [
  { re: /^\/api\/ingest\/files?$/ },
  { re: /^\/api\/ingest\/reconcile$/ },
  { re: /^\/api\/ask\/conversations\/[^/]+\/run$/, method: "GET" },
  { re: /^\/api\/notify\/feed$/, method: "GET" },
  { re: /^\/api\/devices$/, method: "GET" },
  { re: /^\/api\/ask\/conversations$/, method: "GET" },
  { re: /^\/api\/events/ },
  { re: /^\/api\/studio\/publish\/agent\// },
  { re: /^\/api\/todos$/, method: "GET" },
  { re: /^\/api\/agent\/quotas$/, method: "GET" },
];
const SLOW_MS = 2000;

export function shouldLogRequest(method: string, path: string, status: number, ms: number): boolean {
  if (path === "/health" || method === "OPTIONS") return false;
  if (!path.startsWith("/api/") && !path.startsWith("/install")) return status >= 500;
  if (status >= 400 || ms >= SLOW_MS) return true;
  return !QUIET.some((q) => q.re.test(path) && (!q.method || q.method === method));
}

export function logLine(kind: string, fields: Record<string, unknown>): void {
  const clean: Record<string, unknown> = { t: new Date().toISOString(), kind };
  for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null && v !== "") clean[k] = v;
  console.log(JSON.stringify(clean));
}

export function accessLogEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MEMENTO_ACCESS_LOG !== "0";
}
