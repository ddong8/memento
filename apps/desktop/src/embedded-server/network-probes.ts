import { createServer } from "node:net";

import {
  DEFAULT_EMBEDDED_PG_PORT,
  DEFAULT_EMBEDDED_WEB_PORT,
  HEALTH_PROBE_TIMEOUT_MS,
} from "./constants";

/** Short-step backoff for embedded web/api startup readiness polling: 50ms -> 100ms -> 200ms. */
export function embeddedReadinessPollDelayMs(attempt: number): number {
  if (attempt <= 0) return 50;
  if (attempt === 1) return 100;
  return 200;
}

export function isPortFree(port: number): Promise<boolean> {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const srv = createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => {
      srv.close(() => resolve(true));
    });
  });
}

export function isAddressInUseError(output: string): boolean {
  return /\bEADDRINUSE\b|address already in use|could not bind|port\s+\d+.*already in use|bind\(\)\s+failed/i.test(output);
}

export async function pickFreePort(preferred: number, excludePorts?: ReadonlySet<number>): Promise<number> {
  const tryPort = (port: number) =>
    new Promise<number | null>((resolve) => {
      const srv = createServer();
      srv.once("error", () => resolve(null));
      srv.listen(port, "127.0.0.1", () => {
        const addr = srv.address();
        const chosen = typeof addr === "object" && addr ? addr.port : port;
        srv.close(() => resolve(chosen));
      });
    });

  if (preferred > 0 && !excludePorts?.has(preferred)) {
    const chosenPreferred = await tryPort(preferred);
    if (chosenPreferred !== null && !excludePorts?.has(chosenPreferred)) {
      return chosenPreferred;
    }
  }
  for (let i = 0; i < 12; i++) {
    const ephemeral = await tryPort(0);
    if (ephemeral !== null && !excludePorts?.has(ephemeral)) {
      return ephemeral;
    }
  }
  return (await tryPort(0)) ?? preferred;
}

export async function probeServerHealth(url: string, timeoutMs = HEALTH_PROBE_TIMEOUT_MS): Promise<boolean> {
  try {
    const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    const body = (await res.json().catch(() => null)) as { status?: string } | null;
    return res.ok && body?.status === "ok";
  } catch {
    return false;
  }
}

/**
 * Readiness probe targeting `/health/ready` (honoring 503 `draining` / `not_ready`),
 * falling back to `/health` ONLY when `/health/ready` returns 404 for older server builds.
 */
export async function probeServerReady(
  url: string,
  fallbackHealth: (targetUrl: string) => Promise<boolean> = probeServerHealth,
  timeoutMs = HEALTH_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  try {
    const res = await fetch(`${url}/health/ready`, { signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 404) {
      return fallbackHealth(url);
    }
    const body = (await res.json().catch(() => null)) as { status?: string } | null;
    return res.ok && body?.status === "ok";
  } catch {
    return false;
  }
}

export async function probeWebReady(url: string, timeoutMs = HEALTH_PROBE_TIMEOUT_MS): Promise<boolean> {
  try {
    const res = await fetch(`${url}/build-id`, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.status > 0 && res.status < 500;
  } catch {
    return false;
  }
}

export interface ResolveEmbeddedPortsOptions {
  attempt: number;
  preferredPort: number;
  existing: Map<string, string>;
  pgAlreadyRunning: boolean;
  hasWebDir: boolean;
  excludedPgPorts: ReadonlySet<number>;
  excludedHttpPorts: ReadonlySet<number>;
  excludedWebPorts: ReadonlySet<number>;
}

/**
 * Resolve reusable PG, HTTP, and optional Web ports while excluding any port
 * that lost a TOCTOU bind race in a prior attempt. Always prefers reclaiming
 * the stable preferred port first so transient collisions never cause permanent
 * port drift for LAN/mobile pairing.
 */
export async function resolveEmbeddedPorts(
  opts: ResolveEmbeddedPortsOptions,
): Promise<{ pgPort: number; httpPort: number; webPort?: number }> {
  const savedPgPort = Number(opts.existing.get("MEMENTO_EMBEDDED_PG_PORT")) || 0;
  let pgPort: number;
  if (opts.pgAlreadyRunning && savedPgPort > 0) {
    pgPort = savedPgPort;
  } else if (savedPgPort > 0 && !opts.excludedPgPorts.has(savedPgPort) && (await isPortFree(savedPgPort))) {
    pgPort = savedPgPort;
  } else {
    pgPort = await pickFreePort(DEFAULT_EMBEDDED_PG_PORT, opts.excludedPgPorts);
  }

  let httpPort: number;
  let preferredFree = !opts.excludedHttpPorts.has(opts.preferredPort) && (await isPortFree(opts.preferredPort));
  if (!preferredFree && !opts.excludedHttpPorts.has(opts.preferredPort) && opts.attempt === 1) {
    // Brief retry in case a stale local Memento instance is still releasing the socket
    await new Promise((r) => setTimeout(r, 150));
    preferredFree = await isPortFree(opts.preferredPort);
  }
  if (preferredFree) {
    httpPort = opts.preferredPort;
  } else {
    const savedHttpPort = Number(opts.existing.get("MEMENTO_PORT")) || 0;
    if (
      savedHttpPort > 0 &&
      savedHttpPort !== opts.preferredPort &&
      !opts.excludedHttpPorts.has(savedHttpPort) &&
      (await isPortFree(savedHttpPort))
    ) {
      httpPort = savedHttpPort;
    } else {
      httpPort = await pickFreePort(opts.preferredPort, opts.excludedHttpPorts);
    }
  }

  const webPort = opts.hasWebDir ? await pickFreePort(DEFAULT_EMBEDDED_WEB_PORT, opts.excludedWebPorts) : undefined;
  return { pgPort, httpPort, webPort };
}
