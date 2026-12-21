// Entry point: node dist/main.mjs (packages/server/Dockerfile), or inside the desktop app later (P7).
import type { Server as HttpServer } from "node:http";

import { serve } from "@hono/node-server";

import { createApp } from "./app";
import { listenForBusts } from "./cache";
import { loadSettings, validateProduction } from "./config";
import { createDb } from "./db/client";
import { checkSchemaReady, runAllMigrations } from "./db/migrate";
import { closeRedis, redisClient } from "./redis";
import { setServerDraining } from "./routes/health";
import { attachRelayWebSocket } from "./routes/relay";
import { attachDeviceWebSocket, registerMindResonanceInjector, registerTaskFinishedHook } from "./routes/tasks";
import { askRuns } from "./services/ask-runs";
import { recoverFinishedTaskHook } from "./services/ask-store";
import { cluster } from "./services/cluster";
import { mergeDuplicateMachines } from "./services/device-merge";
import { renderMindResonanceMarkdown, senseResonance, startDynamicScenarioReloader, stopDynamicScenarioReloader } from "./services/mind-resonance-service";
import { wakeForTask } from "./services/mission-service";
import { startPlanRunner, stopPlanRunner } from "./services/plan-service";
import { startProactivePulse, stopProactivePulse } from "./services/pulse-runner";
import { relayTunnels } from "./services/relay-tunnel";
import { startScheduledTaskRunner, stopScheduledTaskRunner } from "./services/scheduled-tasks";
import { scheduler } from "./services/scheduler";
import { sealExisting } from "./services/secret-box";
import { closeAllSseStreams } from "./services/sse";
import { backfillStorageObjectRefs, ensureBucketLifecycle } from "./services/storage";
import { getRuntimeSystemSettings } from "./services/system-settings";
import { logServerDiagIfUnexpected } from "./diag-log";

const settings = loadSettings();
validateProduction(settings);

process.on("unhandledRejection", (reason) => {
  const err = reason instanceof Error ? reason : new Error(String(reason));
  console.error(
    JSON.stringify({
      level: "error",
      event: "unhandled_rejection",
      message: err.message,
      stack: err.stack,
      ts: new Date().toISOString(),
    }),
  );
});
process.on("uncaughtException", (err, origin) => {
  console.error(
    JSON.stringify({
      level: "error",
      event: "uncaught_exception",
      origin,
      message: err.message,
      stack: err.stack,
      ts: new Date().toISOString(),
    }),
  );
  // Trigger graceful drain & exit with non-zero code so orchestrator restarts a clean process.
  const forceTimer = setTimeout(() => process.exit(1), 10_000);
  forceTimer.unref?.();
  if (typeof shutdownRef === "function") {
    void shutdownRef("uncaughtException", 1);
  } else {
    process.exit(1);
  }
});

let shutdownRef: ((signal: string, exitCode?: number) => Promise<void>) | null = null;
const { sql, db } = createDb(settings.databaseUrl, settings.dbPoolSize);
if (settings.skipDdlMigrations) {
  await checkSchemaReady(sql).catch((err) => {
    console.warn("[db] schema readiness check warning:", (err as Error).message);
  });
} else {
  const ver = await runAllMigrations(sql);
  console.log(`[db] migrations ready (${ver})`);
}
await sealExisting(db, settings).catch((diagErr) => { logServerDiagIfUnexpected("main.top.L77", diagErr); });
// Best-effort idempotent S3/MinIO bucket lifecycle init (backups/ 90d + incomplete multipart 1d ONLY).
void ensureBucketLifecycle(settings).catch((diagErr) => { logServerDiagIfUnexpected("main.top.L79", diagErr); });
const deps = { settings, db, redis: () => redisClient(settings.redisUrl) };
askRuns.bindDeps(deps);
registerTaskFinishedHook(async (d, taskId, watched) => {
  await recoverFinishedTaskHook(d.db, taskId, watched);
  await wakeForTask(d, taskId).catch((diagErr) => { logServerDiagIfUnexpected("main.top.L84", diagErr); });
});
registerMindResonanceInjector(async (d, user, query, project) => {
  const res = await senseResonance(d, deps.redis(), user, { query, project, action: "agent", settings: deps.settings });
  return renderMindResonanceMarkdown(res);
});
const app = createApp(deps);
const busts = listenForBusts(settings.redisUrl);
await cluster.start(settings.redisUrl);
void (async () => {
  try {
    if (await cluster.tryLock("merge-device-records", 600)) {
      const merged = await mergeDuplicateMachines(db);
      for (const m of merged) {
        console.warn("[devices] merged duplicate machine", m.from, m.name, "->", m.into, m.moved_counts, m.kept_counts);
      }
    }
  } catch (err) {
    console.warn("[devices] device record merge skipped:", (err as Error).message);
  }
})();
let storageRefsBackfillTimer: ReturnType<typeof setTimeout> | null = null;
if (settings.enableScheduler) {
  startScheduledTaskRunner(db, settings);
  startDynamicScenarioReloader(db);
  scheduler.start(deps);
  startProactivePulse(deps);
  startPlanRunner(deps);
} else {
  // Online api-ts replicas (MEMENTO_ENABLE_SCHEDULER=false) skip background cron jobs,
  // running only perReplica local metrics persistence and dynamic scenario reloader.
  startDynamicScenarioReloader(db);
  scheduler.start(deps);
}

const server = serve({ fetch: app.fetch, hostname: settings.host, port: settings.port }, (info) => {
  console.log(`memento server (ts) ${settings.buildSha} listening on ${info.address}:${info.port}`);
});
// Allow large attachment uploads over slow WAN/frp links and keep alive longer than upstream nginx (65s)
const httpServer = server as HttpServer;
httpServer.requestTimeout = 600_000;
httpServer.keepAliveTimeout = 65_000;
httpServer.headersTimeout = 66_000;
const wss = attachDeviceWebSocket(httpServer, deps);
const relayWss = attachRelayWebSocket(httpServer, settings);
// Hydrate runtime relay_max_tunnels override from system_settings (best-effort non-blocking).
void getRuntimeSystemSettings(db, settings, deps.redis())
  .then((rt) => relayTunnels.configure({ maxTunnels: rt.relay_max_tunnels }))
  .catch((diagErr) => { logServerDiagIfUnexpected("main.top.L129", diagErr); });
// One-shot idempotent backfill of historical ask_conversation_turns -> storage_object_refs (15s after boot, single replica).
if (settings.enableScheduler) {
  storageRefsBackfillTimer = setTimeout(() => {
    void (async () => {
      const lock = await cluster.mutex("backfill-storage-object-refs", 600);
      if (!lock) return;
      try {
        const res = await backfillStorageObjectRefs(db, { redis: deps.redis() });
        if (!res.skipped && res.insertedRefs > 0) {
          console.log(`[storage] backfilled ${res.insertedRefs} storage_object_refs from ${res.scannedTurns} turns`);
        }
      } catch (err) {
        console.warn("[storage] storage_object_refs backfill skipped:", (err as Error).message);
      } finally {
        await lock.release(60).catch((diagErr) => { logServerDiagIfUnexpected("main.top.L146", diagErr); });
      }
    })();
  }, 15_000);
  storageRefsBackfillTimer.unref?.();
}

const HTTP_DRAIN_TIMEOUT_MS = 30_000;

function closeHttpServerWithTimeout(srv: HttpServer, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        srv.closeIdleConnections?.();
      } catch (diagErr) {
        logServerDiagIfUnexpected("main.timer.L167", diagErr);
      }
      finish();
    }, timeoutMs);
    timer.unref?.();
    srv.close(() => finish());
    try {
      srv.closeIdleConnections?.();
    } catch (diagErr) {
      logServerDiagIfUnexpected("main.closeHttpServerWithTimeout.L176", diagErr);
    }
  });
}

let stopping = false;
async function shutdown(signal: string, exitCode = 0) {
  if (stopping) return;
  stopping = true;
  // Mark draining immediately so K8s /health/ready removes this pod from service endpoints.
  setServerDraining(true);
  if (storageRefsBackfillTimer) {
    clearTimeout(storageRefsBackfillTimer);
    storageRefsBackfillTimer = null;
  }
  console.log(`${signal}: draining and closing`);
  stopDynamicScenarioReloader();
  scheduler.stop();
  relayTunnels.close();
  relayWss.close();
  // Runs are handed over (and announced) while Redis, the database, and device WebSockets are still alive;
  // closing wss first could drop in-flight device chunks before the adopting replica takes over.
  await askRuns.drain().catch((diagErr) => { logServerDiagIfUnexpected("main.shutdown.L199", diagErr); });
  wss.close();
  // End long-lived /api/events/stream SSE sockets cleanly so httpServer drains short requests immediately instead of hanging 30s.
  closeAllSseStreams();
  // Wait for in-flight HTTP requests to drain cleanly (capped at 30s) before closing DB/Redis.
  await closeHttpServerWithTimeout(httpServer, HTTP_DRAIN_TIMEOUT_MS);
  // Stop background runners & release their Redis leases while cluster Redis is still connected.
  await Promise.allSettled([stopPlanRunner(), stopProactivePulse(), stopScheduledTaskRunner()]);
  await Promise.allSettled([cluster.stop(), sql.end({ timeout: 10 }), closeRedis(), busts?.quit()]);
  process.exit(exitCode);
}
shutdownRef = shutdown;
process.on("SIGTERM", () => void shutdown("SIGTERM", 0));
process.on("SIGINT", () => void shutdown("SIGINT", 0));
