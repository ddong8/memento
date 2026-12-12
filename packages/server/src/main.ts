// Entry point: node dist/main.mjs (packages/server/Dockerfile), or inside the desktop app later (P7).
import type { Server as HttpServer } from "node:http";

import { serve } from "@hono/node-server";

import { createApp } from "./app";
import { listenForBusts } from "./cache";
import { loadSettings, parseBool, validateProduction } from "./config";
import { createDb } from "./db/client";
import { checkSchemaReady, runAllMigrations } from "./db/migrate";
import { closeRedis, redisClient } from "./redis";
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
});
const { sql, db } = createDb(settings.databaseUrl);
if (parseBool(process.env.MEMENTO_SKIP_DDL_MIGRATIONS, false)) {
  await checkSchemaReady(sql).catch((err) => {
    console.warn("[db] schema readiness check warning:", (err as Error).message);
  });
} else {
  const ver = await runAllMigrations(sql);
  console.log(`[db] migrations ready (${ver})`);
}
await sealExisting(db, settings).catch(() => {});
const deps = { settings, db, redis: () => redisClient(settings.redisUrl) };
askRuns.bindDeps(deps);
registerTaskFinishedHook(async (d, taskId, watched) => {
  await recoverFinishedTaskHook(d.db, taskId, watched);
  await wakeForTask(d, taskId).catch(() => {});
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
startScheduledTaskRunner(db, settings);
startDynamicScenarioReloader(db);
scheduler.start(deps);
if (settings.enableScheduler) {
  startProactivePulse(deps);
  startPlanRunner(deps);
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
const relayWss = attachRelayWebSocket(httpServer);

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal}: closing`);
  relayTunnels.close();
  relayWss.close();
  wss.close();
  server.close();
  stopDynamicScenarioReloader();
  stopProactivePulse();
  scheduler.stop();
  // Runs are handed over (and announced) while Redis and the database are still there; only then is the rest closed.
  // Done side by side, the announcement could go out on a closing connection and no replica took the run (2026-12-04)
  await askRuns.drain().catch(() => {});
  await Promise.allSettled([stopPlanRunner(), stopScheduledTaskRunner(), cluster.stop(), sql.end({ timeout: 10 }), closeRedis(), busts?.quit()]);
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
