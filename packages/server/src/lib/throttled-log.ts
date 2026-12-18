// Rate-limited structured JSON logging for critical failure/degradation paths (Redis outage, storage errors, cluster RPC).
const lastLoggedAt = new Map<string, number>();
const MAX_KEYS = 512;

function shouldEmit(key: string, intervalMs: number): boolean {
  const now = Date.now();
  const prev = lastLoggedAt.get(key);
  if (prev !== undefined && now - prev < intervalMs) return false;
  if (lastLoggedAt.size >= MAX_KEYS) {
    for (const [k, ts] of lastLoggedAt) {
      if (now - ts >= intervalMs) lastLoggedAt.delete(k);
    }
    while (lastLoggedAt.size >= MAX_KEYS) {
      const oldest = lastLoggedAt.keys().next().value;
      if (oldest === undefined) break;
      lastLoggedAt.delete(oldest);
    }
  }
  lastLoggedAt.delete(key);
  lastLoggedAt.set(key, now);
  return true;
}

export function formatErr(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  return String(err);
}

export function logWarnThrottled(
  key: string,
  event: string,
  fields: Record<string, unknown> = {},
  intervalMs = 60_000,
): void {
  if (!shouldEmit(`w:${key}`, intervalMs)) return;
  console.warn(JSON.stringify({ t: new Date().toISOString(), level: "warn", event, ...fields }));
}

export function logErrorThrottled(
  key: string,
  event: string,
  fields: Record<string, unknown> = {},
  intervalMs = 60_000,
): void {
  if (!shouldEmit(`e:${key}`, intervalMs)) return;
  console.error(JSON.stringify({ t: new Date().toISOString(), level: "error", event, ...fields }));
}

export function resetThrottledLogForTests(): void {
  lastLoggedAt.clear();
}
