// /api/metrics/prometheus: standard Prometheus Exposition scrape endpoint protected by
// admin/owner RBAC or a dedicated MEMENTO_METRICS_TOKEN bearer/header token.
import { createHash, timingSafeEqual } from "node:crypto";

import { Hono } from "hono";

import { currentUser, requireRole } from "../auth/current-user";
import type { AppEnv } from "../context";
import { askRuns } from "../services/ask-runs";
import { cluster } from "../services/cluster";
import { formatPrometheusMetrics, metrics } from "../services/metrics";
import { wsManager } from "../services/ws-manager";

export const metricsRoutes = new Hono<AppEnv>();

function tokenMatches(candidate: string, expected: string): boolean {
  if (!candidate || !expected) return false;
  const a = createHash("sha256").update(candidate, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

function hasValidMetricsToken(c: { req: { header: (name: string) => string | undefined } }, configuredToken: string): boolean {
  if (!configuredToken) return false;
  const xTok = (c.req.header("x-metrics-token") ?? "").trim();
  if (xTok && tokenMatches(xTok, configuredToken)) return true;
  const auth = (c.req.header("authorization") ?? "").trim();
  if (/^bearer\s+/i.test(auth)) {
    const bearer = auth.replace(/^bearer\s+/i, "").trim();
    if (bearer && tokenMatches(bearer, configuredToken)) return true;
  }
  return false;
}

metricsRoutes.get("/prometheus", async (c) => {
  const { settings } = c.var.deps;
  if (!hasValidMetricsToken(c, settings.metricsToken)) {
    const caller = await currentUser(c);
    requireRole(caller, "admin", "owner");
  }
  const devicesOnline = Math.max(wsManager.connectedIds().length, metrics.snapshot().device_ws.connected);
  const body = formatPrometheusMetrics({
    podId: cluster.podId,
    buildSha: settings.buildSha,
    activeRuns: askRuns.localActiveCount(),
    devicesOnline,
    clusterAvailable: cluster.available,
    redisConfigured: Boolean(settings.redisUrl),
  });
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/plain; version=0.0.4; charset=utf-8",
      "cache-control": "no-store",
    },
  });
});
