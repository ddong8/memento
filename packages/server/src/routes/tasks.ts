// Remote task dispatch API & device WebSocket channel (server/server/api/tasks.py).
// Task ownership/WS auth, lifecycle persistence & mid-run steer input live in routes/tasks/*.
import { randomUUID } from "node:crypto";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";

import { and, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { WebSocket, WebSocketServer } from "ws";

import { logLine } from "../access-log";
import { record as recordAudit } from "../audit";
import { currentUser, type UserRow } from "../auth/current-user";
import type { Settings } from "../config";
import { auditRequest, type AppEnv, type Deps } from "../context";
import { withoutNul, type Db } from "../db/client";
import { deviceTasks, machines } from "../db/pulled/schema";
import { logServerDiag, logServerDiagIfUnexpected } from "../diag-log";
import { HttpError, normalizeUuid, pathUuid, queryInt } from "../http";
import { parseJsonBody, z } from "../lib/validate";
import { noteSteer } from "../services/ask-followups";
import { fillStoppedTurn, signSteerEventMedia, signSteerEventsMedia } from "../services/ask-store";
import { cluster } from "../services/cluster";
import { refreshCachedMachineById } from "../services/device-cache";
import { deliverTask, type DeviceTaskRow } from "../services/device-dispatch";
import type { MachineRow } from "../services/device-merge";
import { recordOwner, setCachedDeviceQuotas } from "../services/device-reports";
import { HEARTBEAT_WRITE_EVERY_MS, notifyDeviceStatusChange } from "../services/device-service";
import { remoteDesktopService, type RemoteDesktopHostEventType } from "../services/remote-desktop-service";
import { publishEventThrottled } from "../services/sse";
import { enrichFinishedSteerEvents, enrichLiveSteerEvent } from "../services/steer-media";
import { handleAgentToolUse, handleTaskFinished, handleWaitingQuestion } from "../services/task-alerts";
import { normalizeDeviceName } from "../services/user-filter";
import { seesAll } from "../services/visibility";
import { handleWorkspaceRelay } from "../services/workspace-relay";
import { wsManager } from "../services/ws-manager";
import {
  cancelDescendantTasks,
  EXEC_ACTIONS,
  getMindResonanceInjector,
  getTaskFinishedHooks,
  LOST_TASK_ERROR,
  LOST_TASK_MARGIN_SECONDS,
  MAX_DELEGATION_DEPTH,
  MAX_OUTPUT_CHARS,
  MAX_TASK_EVENTS,
  noteTaskSession,
  registerMindResonanceInjector,
  registerTaskFinishedHook,
  resolveDelegationMeta,
  saveFinishedTask,
  serializeTask,
  settleLostTasks,
} from "./tasks/lifecycle";
import {
  authenticateDeviceWs,
  capabilitiesSignature,
  clearTaskOwnerCacheForTests,
  deleteCachedTaskOwner,
  handleAgentCapabilitiesMessage,
  lookupTaskOwner,
  rememberBounded,
  taskBelongsToMachine,
  type DeviceOwnerIdentity,
  type SaveFinishedTaskOptions,
} from "./tasks/ownership";
import { handleTaskInput } from "./tasks/steer-input";

export {
  authenticateDeviceWs,
  cancelDescendantTasks,
  capabilitiesSignature,
  clearTaskOwnerCacheForTests,
  EXEC_ACTIONS,
  handleAgentCapabilitiesMessage,
  LOST_TASK_ERROR,
  LOST_TASK_MARGIN_SECONDS,
  MAX_DELEGATION_DEPTH,
  MAX_OUTPUT_CHARS,
  MAX_TASK_EVENTS,
  registerMindResonanceInjector,
  registerTaskFinishedHook,
  resolveDelegationMeta,
  saveFinishedTask,
  serializeTask,
  settleLostTasks,
  taskBelongsToMachine,
  type DeviceOwnerIdentity,
  type SaveFinishedTaskOptions,
};

export const DEVICE_WS_PING_INTERVAL_MS = 25_000;
export const DEVICE_WS_IDLE_TIMEOUT_MS = 65_000;

const lastWsHeartbeat = new Map<string, number>();

function requireExecEnabled(settings: Settings, action: string): void {
  if (!EXEC_ACTIONS.has(action)) return;
  if (!settings.remoteExec) {
    throw new HttpError(403, "remote execution disabled (set MEMENTO_REMOTE_EXEC=1 to enable)");
  }
}

async function authorizeDevice(db: Db, settings: Settings, deviceId: string, user: UserRow): Promise<MachineRow | null> {
  const [machine] = await db
    .select()
    .from(machines)
    .where(or(eq(machines.collectorTokenHash, deviceId), eq(machines.name, deviceId)))
    .orderBy(desc(sql`coalesce(${machines.lastHeartbeat}, '1970-01-01'::timestamptz)`))
    .limit(1);

  if (!seesAll(user, settings)) {
    if (!machine || machine.userId !== user.id) throw new HttpError(404, "Device not found");
  }
  if (machine && machine.isArchived) throw new HttpError(400, "Device is unlinked/archived");
  return machine ?? null;
}

const FILE_RESP_TYPES = new Set([
  "file_stat_resp",
  "file_chunk_resp",
  "p2p_answer",
  "workspace_resp",
  "agent_login_resp",
  "agent_llm_resp",
  "git_resp",
  "term_open_resp",
  "preview_resp",
  "fs_resp",
]);

const RD_HOST_EVENT_TYPES = new Set<RemoteDesktopHostEventType>([
  "rd_ice",
  "rd_state",
  "rd_displays",
  "rd_ended",
]);

export async function handleDeviceWsConnection(
  ws: WebSocket,
  deviceId: string,
  reqUrl: string,
  headers: IncomingMessage["headers"],
  deps: Deps,
): Promise<void> {
  const parsed = new URL(reqUrl, "http://localhost");
  const collectorToken = parsed.searchParams.get("token") || (typeof headers["x-collector-token"] === "string" ? headers["x-collector-token"] : null);
  const execKey = parsed.searchParams.get("key") || (typeof headers["x-remote-exec-key"] === "string" ? headers["x-remote-exec-key"] : null);

  const machine = await authenticateDeviceWs(deps.db, deps.settings, deviceId, collectorToken, execKey).catch(() => null);
  if (!machine) {
    logLine("device_ws", { ev: "refused", dev: deviceId, why: !collectorToken ? "no token" : !execKey ? "no exec key" : "token or exec key not this server's", ver: headers["x-collector-version"] });
    ws.close(4003, "unauthorized");
    return;
  }
  logLine("device_ws", { ev: "connected", dev: deviceId, name: machine.name });
  ws.on("close", (code) => logLine("device_ws", { ev: "closed", dev: deviceId, code }));

  const realDeviceId = machine.collectorTokenHash;
  const dispatchedEphemeralIds = new Set<string>();

  // Observe outbound `task_dispatch` (gitrpc-*) and `term_open` (term-*) sent over this authenticated
  // device socket so ephemeral non-DB task/terminal ids can be bound strictly to this device connection.
  if (typeof ws.send === "function") {
    const origSend = ws.send.bind(ws);
    (ws as unknown as { send: typeof ws.send }).send = ((payload: unknown, ...rest: unknown[]) => {
      if (typeof payload === "string" && (payload.includes('"task_dispatch"') || payload.includes('"term_open"'))) {
        try {
          const parsedOut = JSON.parse(payload) as Record<string, unknown>;
          if (parsedOut.type === "task_dispatch" && parsedOut.task && typeof parsedOut.task === "object") {
            const outTid = String((parsedOut.task as Record<string, unknown>).id ?? "").trim();
            if (outTid.startsWith("gitrpc-")) {
              rememberBounded(dispatchedEphemeralIds, outTid, 512);
            }
          } else if (parsedOut.type === "term_open" && typeof parsedOut.term_id === "string") {
            const outTermId = parsedOut.term_id.trim();
            if (outTermId.startsWith("term-")) {
              rememberBounded(dispatchedEphemeralIds, outTermId, 512);
            }
          }
        } catch (diagErr) {
          logServerDiagIfUnexpected("tasks.ws.observeOutbound", diagErr, undefined, { ignoreSyntaxError: true });
        }
      }
      return (origSend as (...args: unknown[]) => unknown)(payload, ...rest);
    }) as typeof ws.send;
  }

  const verifyWsTaskOwnership = async (
    tid: string,
    kind: "task_progress" | "task_chunk" | "agent_event" | "task_finished" | "term_exit",
  ): Promise<boolean> => {
    if (!tid) return false;
    if (tid.startsWith("term-")) {
      if (dispatchedEphemeralIds.has(tid)) return true;
      const r = cluster.redis ?? deps.redis();
      if (r) {
        try {
          const raw = await r.get(`memento:term:${tid}`);
          if (raw) {
            const info = JSON.parse(raw) as { user?: string; devices?: string[] };
            const devs = Array.isArray(info.devices) ? info.devices : [];
            const sameUser = !info.user || !machine.userId || info.user === String(machine.userId);
            const devMatch =
              devs.includes(realDeviceId) ||
              devs.includes(String(machine.id)) ||
              (sameUser && Boolean(machine.name) && (devs.includes(machine.name) || devs.includes(normalizeDeviceName(machine.name))));
            if (devMatch) {
              rememberBounded(dispatchedEphemeralIds, tid, 512);
              return true;
            }
          }
        } catch (diagErr) {
          logServerDiagIfUnexpected("tasks.ws.verifyTermOwner", diagErr, { termId: tid, machineId: machine.id });
        }
      }
      logServerDiag("tasks.ws.unauthorizedTask", new Error(`unauthorized ${kind} for term_id`), {
        kind,
        taskId: tid,
        machineId: machine.id,
        deviceId: realDeviceId,
      });
      return false;
    }
    if (tid.startsWith("gitrpc-")) {
      if (dispatchedEphemeralIds.has(tid)) return true;
      logServerDiag("tasks.ws.unauthorizedTask", new Error(`unauthorized ${kind} for gitrpc task`), {
        kind,
        taskId: tid,
        machineId: machine.id,
        deviceId: realDeviceId,
      });
      return false;
    }
    const uuid = normalizeUuid(tid);
    if (!uuid) {
      logServerDiag("tasks.ws.unauthorizedTask", new Error(`invalid task_id for ${kind}`), {
        kind,
        taskId: tid.slice(0, 80),
        machineId: machine.id,
        deviceId: realDeviceId,
      });
      return false;
    }
    const owner = await lookupTaskOwner(deps.db, uuid, machine.id);
    if (owner && taskBelongsToMachine(owner, machine)) {
      return true;
    }
    logServerDiag("tasks.ws.unauthorizedTask", new Error(`unauthorized ${kind} for foreign or unknown task_id`), {
      kind,
      taskId: uuid,
      machineId: machine.id,
      deviceId: realDeviceId,
      ownerMachineId: owner?.machineId ?? null,
      ownerDeviceId: owner?.deviceId ?? null,
    });
    return false;
  };

  const aliases = [realDeviceId, deviceId, machine.name, machine.name ? normalizeDeviceName(machine.name) : null, String(machine.id)];
  await wsManager.register(realDeviceId, ws, ...aliases);
  recordOwner(aliases, machine.userId ? String(machine.userId) : null);
  await wsManager.sendKeptCancels(...aliases);

  try {
    const connectIso = new Date().toISOString();
    await deps.db.update(machines).set({ lastHeartbeat: connectIso }).where(eq(machines.id, machine.id));
    refreshCachedMachineById(deps.db, { ...machine, lastHeartbeat: connectIso });
    lastWsHeartbeat.set(machine.id, performance.now());
  } catch (diagErr) {
    logServerDiag("tasks.handleDeviceWsConnection.L481", diagErr);
  }
  await notifyDeviceStatusChange(deps, machine, { online: true, ws: true }).catch((diagErr) => { logServerDiagIfUnexpected("tasks.handleDeviceWsConnection.L484", diagErr); });

  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "connected", device_id: realDeviceId, device_name: machine.name }));
  }

  let lastActivityAt = Date.now();
  ws.on("pong", () => {
    lastActivityAt = Date.now();
  });

  ws.on("message", (raw) => {
    lastActivityAt = Date.now();
    void (async () => {
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8")) as Record<string, unknown>;
      } catch {
        return;
      }
      const msgType = String(data.type ?? "");
      if (msgType === "ping") {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "pong" }));
        if (Array.isArray(data.running_task_ids)) {
          for (const rawTid of data.running_task_ids.slice(0, 64)) {
            const tid = typeof rawTid === "string" ? rawTid.trim() : "";
            if (tid) wsManager.touchTaskActivity(tid);
          }
        }
        const nowMono = performance.now();
        if (nowMono - (lastWsHeartbeat.get(machine.id) ?? 0) >= HEARTBEAT_WRITE_EVERY_MS) {
          lastWsHeartbeat.set(machine.id, nowMono);
          const nowIso = new Date().toISOString();
          const cutoffIso = new Date(Date.now() - HEARTBEAT_WRITE_EVERY_MS).toISOString();
          await deps.db
            .update(machines)
            .set({ lastHeartbeat: nowIso })
            .where(and(eq(machines.id, machine.id), or(isNull(machines.lastHeartbeat), lt(machines.lastHeartbeat, cutoffIso))))
            .then(() => {
              refreshCachedMachineById(deps.db, { ...machine, lastHeartbeat: nowIso });
            })
            .catch((diagErr) => { logServerDiag("tasks.handleDeviceWsConnection.L512", diagErr); });
        }
      } else if (msgType === "agent_capabilities") {
        const caps = data.capabilities && typeof data.capabilities === "object" ? (data.capabilities as Record<string, unknown>) : {};
        await handleAgentCapabilitiesMessage(deps, machine, realDeviceId, caps);
      } else if (msgType === "agent_quotas") {
        const quotas = data.quotas && typeof data.quotas === "object" ? (data.quotas as Record<string, unknown>) : {};
        setCachedDeviceQuotas(realDeviceId, quotas, machine.name, String(machine.id));
        publishEventThrottled(
          "device_quotas",
          { device_id: realDeviceId, machine_id: String(machine.id), name: machine.name },
          machine.userId ? String(machine.userId) : null,
          3,
        );
      } else if (msgType === "task_progress") {
        const tid = data.task_id ? String(data.task_id) : "";
        if (tid && (await verifyWsTaskOwnership(tid, "task_progress"))) {
          wsManager.pushProgress(tid, String(data.status || "running"));
        }
      } else if (msgType === "task_chunk") {
        const tid = data.task_id ? String(data.task_id) : "";
        if (tid && (await verifyWsTaskOwnership(tid, "task_chunk"))) {
          wsManager.pushChunk(
            tid,
            String(data.stream || "stdout"),
            String(data.text ?? ""),
            typeof data.seq === "number" ? data.seq : null,
          );
        }
      } else if (msgType === "agent_event") {
        const tid = data.task_id ? String(data.task_id) : "";
        if (tid && data.event && typeof data.event === "object" && (await verifyWsTaskOwnership(tid, "agent_event"))) {
          const ev = data.event as Record<string, unknown>;
          if (ev.kind === "steer") {
            const enriched = await enrichLiveSteerEvent(tid, ev);
            const liveEv = signSteerEventMedia(enriched, deps.settings.secretKey) as Record<string, unknown>;
            wsManager.pushEvent(tid, liveEv);
            cluster.spawn(() => noteSteer(deps.db, tid, enriched));
          } else {
            wsManager.pushEvent(tid, ev);
            if (ev.kind === "question" && (ev.status === undefined || ev.status === null || ev.status === "waiting")) {
              cluster.spawn(() => handleWaitingQuestion(deps, machine.userId, tid, ev));
            }
            if (ev.kind === "session" && ev.session_id) cluster.spawn(() => noteTaskSession(deps.db, tid, String(ev.session_id)));
          }
        }
      } else if (msgType === "agent_tool_use") {
        cluster.spawn(() => handleAgentToolUse(deps, machine.id, machine.name, data));
      } else if (msgType === "ws_relay") {
        cluster.spawn(() => handleWorkspaceRelay(deps, data, realDeviceId, machine.userId));
      } else if (msgType === "term_exit") {
        const tid = String(data.term_id ?? "");
        if (tid.startsWith("term-") && (await verifyWsTaskOwnership(tid, "term_exit"))) {
          dispatchedEphemeralIds.delete(tid);
          wsManager.pushEvent(tid, { kind: "term_exit", exit_code: data.exit_code ?? null });
        }
      } else if (FILE_RESP_TYPES.has(msgType)) {
        wsManager.handleFileResponse(data);
      } else if (msgType === "rd_reply") {
        const reqId = typeof data.req_id === "string" ? data.req_id : "";
        if (reqId) wsManager.resolveReq(reqId, data);
      } else if (RD_HOST_EVENT_TYPES.has(msgType as RemoteDesktopHostEventType)) {
        const sid = typeof data.session_id === "string" ? data.session_id.trim() : "";
        if (sid) {
          const owned = await remoteDesktopService.verifyHostOwnership(sid, {
            deviceId: realDeviceId,
            machineId: String(machine.id),
          });
          if (owned) {
            const eventType = msgType as RemoteDesktopHostEventType;
            remoteDesktopService.publishHostEvent(sid, {
              ...data,
              type: eventType,
              session_id: sid,
            });
            if (eventType === "rd_ended") {
              await remoteDesktopService.deleteSession(sid);
            }
          } else {
            logServerDiag("tasks.ws.unauthorizedRdEvent", new Error(`unauthorized ${msgType} for foreign or unknown session_id`), {
              msgType,
              sessionId: sid.slice(0, 80),
              machineId: machine.id,
              deviceId: realDeviceId,
            });
          }
        }
      } else if (msgType === "running_tasks") {
        if (Array.isArray(data.task_ids)) {
          for (const rawTid of data.task_ids.slice(0, 64)) {
            const tid = typeof rawTid === "string" ? rawTid.trim() : "";
            if (tid) wsManager.touchTaskActivity(tid);
          }
        }
        cluster.spawn(async () => {
          await settleLostTasks(deps, realDeviceId, data, machine);
        });
      } else if (msgType === "task_finished") {
        const tidStr = data.task_id ? String(data.task_id) : "";
        if (tidStr && (await verifyWsTaskOwnership(tidStr, "task_finished"))) {
          if (tidStr.startsWith("gitrpc-")) {
            dispatchedEphemeralIds.delete(tidStr);
            wsManager.pushFinished(tidStr, data);
          } else {
            const watched = await wsManager.isWatched(tidStr);
            const canonicalEvents = Array.isArray(data.events)
              ? await enrichFinishedSteerEvents(tidStr, data.events, { cleanup: true })
              : data.events;
            const canonicalData = canonicalEvents === data.events ? data : { ...data, events: canonicalEvents };
            const signedEvents = Array.isArray(canonicalEvents)
              ? signSteerEventsMedia(canonicalEvents, deps.settings.secretKey)
              : canonicalEvents;
            const liveData = signedEvents === canonicalData.events ? canonicalData : { ...canonicalData, events: signedEvents };
            wsManager.pushFinished(tidStr, liveData);
            const saved = await saveFinishedTask(deps.db, tidStr, canonicalData, { ownerMachine: machine });
            deleteCachedTaskOwner(deps.db, tidStr);
            let shouldAck = saved;
            if (!shouldAck) {
              try {
                const tidUuid = normalizeUuid(tidStr);
                if (tidUuid) {
                  const [row] = await deps.db
                    .select({ status: deviceTasks.status })
                    .from(deviceTasks)
                    .where(eq(deviceTasks.id, tidUuid))
                    .limit(1);
                  if (row && (row.status === "succeeded" || row.status === "failed" || row.status === "cancelled")) {
                    shouldAck = true;
                  }
                }
              } catch (diagErr) {
                logServerDiagIfUnexpected("tasks.ws.taskFinishedAckCheck", diagErr);
              }
            }
            if (shouldAck && ws.readyState === 1) {
              try {
                ws.send(JSON.stringify({ type: "task_finished_ack", task_id: tidStr, saved }));
              } catch (diagErr) {
                logServerDiagIfUnexpected("tasks.ws.taskFinishedAckSend", diagErr);
              }
            }
            if (saved) {
              for (const hook of getTaskFinishedHooks()) cluster.spawn(() => hook(deps, tidStr, watched));
            } else {
              // A stopped run's placeholder turn gets the reply the agent had given by then
              cluster.spawn(async () => {
                await fillStoppedTurn(deps.db, tidStr);
              });
            }
            cluster.spawn(() => handleTaskFinished(deps, tidStr, typeof data.status === "string" ? data.status : null, machine.name, watched));
          }
        }
      }
    })();
  });

  let cleaned = false;
  let pingTimer: NodeJS.Timeout | null = null;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    lastWsHeartbeat.delete(machine.id);
    if (lastWsHeartbeat.size > 2000) {
      const cutoff = performance.now() - 600_000;
      for (const [k, ts] of [...lastWsHeartbeat.entries()]) if (ts < cutoff) lastWsHeartbeat.delete(k);
    }
    void wsManager.unregister(realDeviceId, ws).then(() => {
      if (!wsManager.hasDevice(realDeviceId)) {
        remoteDesktopService.notifyDeviceDisconnected(String(machine.id), realDeviceId);
        return notifyDeviceStatusChange(deps, machine, { online: false, ws: false });
      }
      return undefined;
    }).catch((diagErr) => { logServerDiagIfUnexpected("tasks.cleanup.L617", diagErr); });
  };

  pingTimer = setInterval(() => {
    if (cleaned) return;
    if (ws.readyState !== WebSocket.OPEN || Date.now() - lastActivityAt > DEVICE_WS_IDLE_TIMEOUT_MS) {
      try {
        (ws as unknown as { terminate?: () => void }).terminate?.();
      } catch {
        try {
          ws.close(4008, "ping timeout");
        } catch (diagErr) {
          logServerDiagIfUnexpected("tasks.handleDeviceWsConnection.L633", diagErr);
        }
      }
      cleanup();
      return;
    }
    try {
      (ws as unknown as { ping?: () => void }).ping?.();
    } catch (diagErr) {
      logServerDiagIfUnexpected("tasks.handleDeviceWsConnection.L642", diagErr);
    }
  }, DEVICE_WS_PING_INTERVAL_MS);
  pingTimer.unref?.();

  ws.on("close", cleanup);
  ws.on("error", cleanup);
}

/** Attach the /api/tasks/ws/:device_id WebSocket upgrade handler onto a Node HTTP server. */
export function attachDeviceWebSocket(server: HttpServer, deps: Deps): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const rawUrl = req.url || "/";
    const pathname = new URL(rawUrl, "http://localhost").pathname;
    if (pathname === "/api/relay/connect") {
      // Handled by attachRelayWebSocket
      return;
    }
    const m = /^\/api\/tasks\/ws\/(.+)$/.exec(pathname);
    if (!m) {
      socket.destroy();
      return;
    }
    let deviceId: string;
    try {
      deviceId = decodeURIComponent(m[1]!);
    } catch {
      deviceId = m[1]!;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      void handleDeviceWsConnection(ws, deviceId, rawUrl, req.headers, deps);
    });
  });
  return wss;
}

// ---------------------------------------------------------------------------
// HTTP routes (/api/tasks)
// ---------------------------------------------------------------------------
export const taskRoutes = new Hono<AppEnv>();

const dispatchTaskBodySchema = z.object({
  action: z.string().min(1),
  timeout_seconds: z.union([z.number(), z.string()]).optional().transform((val, ctx) => {
    if (val === undefined) return 7200;
    const n = Number(val);
    if (!Number.isInteger(n) || n < 0 || n > 86400) {
      ctx.addIssue({
        code: "custom",
        message: "timeout_seconds must be 0..86400",
        params: { errorType: "int_parsing" },
      });
      return z.NEVER;
    }
    return n;
  }),
  payload: z.record(z.string(), z.unknown()).nullable().optional(),
});

taskRoutes.post("/dispatch/:device_id", async (c) => {
  const user = await currentUser(c);
  const { db, settings } = c.var.deps;
  const deviceId = c.req.param("device_id");
  const body = await parseJsonBody(c, dispatchTaskBodySchema);
  const action = body.action;
  if (!EXEC_ACTIONS.has(action)) throw new HttpError(400, `unknown action: ${action}`);
  const timeoutRaw = body.timeout_seconds;

  requireExecEnabled(settings, action);
  const machine = await authorizeDevice(db, settings, deviceId, user);
  const targetDeviceId = machine ? machine.collectorTokenHash : deviceId;

  const taskPayload: Record<string, unknown> = body.payload ? { ...body.payload } : {};

  // Server-enforced cross-agent delegation depth & loop guard
  const delegationMeta = await resolveDelegationMeta(db, user, settings, taskPayload);
  Object.assign(taskPayload, delegationMeta);

  const mindResonanceInjector = getMindResonanceInjector();
  if (action === "agent" && mindResonanceInjector) {
    try {
      const curAppend = String(taskPayload.system_prompt_append ?? "").trim();
      if (!curAppend.includes("【心领神会·")) {
        const subProj = String(taskPayload.project_id ?? taskPayload.cwd ?? "");
        const subQuery = String(taskPayload.user_question ?? taskPayload.prompt ?? "");
        const mindMd = (await mindResonanceInjector(db, user, subQuery, subProj || null)).trim();
        if (mindMd) {
          taskPayload.system_prompt_append = curAppend ? `${curAppend}\n\n${mindMd}` : mindMd;
        }
      }
    } catch (diagErr) {
      logServerDiagIfUnexpected("tasks.top.L738", diagErr);
    }
  }

  const [inserted] = await db
    .insert(deviceTasks)
    .values({
      id: randomUUID(),
      deviceId: targetDeviceId,
      machineId: machine ? machine.id : null,
      userId: user.id,
      action,
      payload: withoutNul(taskPayload),
      timeoutSeconds: timeoutRaw,
      status: "queued",
    })
    .returning();

  const { task } = await deliverTask(db, inserted!, machine);
  const preview = String(taskPayload.command ?? taskPayload.prompt ?? taskPayload.user_question ?? "");
  await recordAudit(db, user, "device_task.dispatch", auditRequest(c), {
    targetUserId: machine?.userId ?? undefined,
    detail: {
      task_id: String(task.id),
      task_action: action,
      device: machine ? machine.name : deviceId,
      other_users_device: Boolean(machine && machine.userId !== user.id),
      preview: preview.slice(0, 300),
    },
  });
  return c.json(serializeTask(task));
});

taskRoutes.get("", async (c) => {
  const user = await currentUser(c);
  const { db, settings } = c.var.deps;
  const deviceId = c.req.query("device_id");
  const status = c.req.query("status");
  const parentTaskId = c.req.query("parent_task_id");
  const runningOnly = c.req.query("running_only") === "1" || c.req.query("running_only") === "true";
  const limit = queryInt(c, "limit", 50, { ge: 1, le: 200 });

  const conds = [];
  if (!seesAll(user, settings)) conds.push(eq(deviceTasks.userId, user.id));
  if (deviceId) conds.push(eq(deviceTasks.deviceId, deviceId));
  if (runningOnly) {
    conds.push(
      and(
        inArray(deviceTasks.status, ["queued", "running", "still_running", "pending", "dispatched"]),
        isNull(deviceTasks.finishedAt),
      )!,
    );
  } else if (status) conds.push(eq(deviceTasks.status, status));
  if (parentTaskId) conds.push(sql`${deviceTasks.payload}->>'parent_task_id' = ${parentTaskId}`);

  const rows = await db
    .select({
      id: deviceTasks.id,
      deviceId: deviceTasks.deviceId,
      machineId: deviceTasks.machineId,
      userId: deviceTasks.userId,
      action: deviceTasks.action,
      payload: sql<unknown>`CASE WHEN jsonb_typeof(${deviceTasks.payload}) = 'object' THEN ${deviceTasks.payload} - 'images' - 'system_prompt_append' ELSE ${deviceTasks.payload} END`,
      status: deviceTasks.status,
      exitCode: deviceTasks.exitCode,
      stdout: sql<string | null>`CASE WHEN length(${deviceTasks.stdout}) > 2200 THEN left(${deviceTasks.stdout}, 1000) || E'\n...\n' || right(${deviceTasks.stdout}, 1000) ELSE ${deviceTasks.stdout} END`,
      stderr: deviceTasks.stderr,
      error: deviceTasks.error,
      alerts: deviceTasks.alerts,
      sessionId: deviceTasks.sessionId,
      timeoutSeconds: deviceTasks.timeoutSeconds,
      createdAt: deviceTasks.createdAt,
      dispatchedAt: deviceTasks.dispatchedAt,
      finishedAt: deviceTasks.finishedAt,
    })
    .from(deviceTasks)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(deviceTasks.createdAt))
    .limit(limit);

  return c.json(rows.map((r) => serializeTask({ ...r, events: [] }, { truncateOutput: true, includeEvents: false })));
});

const TASK_BATCH_MAX_IDS = 50;

// Must be registered BEFORE /:task_id so "batch" is not parsed as a UUID task_id.
taskRoutes.get("/batch", async (c) => {
  const user = await currentUser(c);
  const { db, settings } = c.var.deps;
  const rawIdsParam = (c.req.query("ids") ?? "").trim();
  if (!rawIdsParam) {
    return c.json({ tasks: {}, missing: [] });
  }
  const requested: string[] = [];
  const seenRaw = new Set<string>();
  for (const part of rawIdsParam.split(",")) {
    const trimmed = part.trim();
    if (!trimmed || seenRaw.has(trimmed)) continue;
    seenRaw.add(trimmed);
    requested.push(trimmed);
  }
  if (requested.length > TASK_BATCH_MAX_IDS) {
    throw new HttpError(400, `too many task ids: max ${TASK_BATCH_MAX_IDS}`);
  }

  const validUuids: string[] = [];
  const validSet = new Set<string>();
  const normByRaw = new Map<string, string | null>();
  for (const rawId of requested) {
    const norm = normalizeUuid(rawId);
    normByRaw.set(rawId, norm);
    if (norm && !validSet.has(norm)) {
      validSet.add(norm);
      validUuids.push(norm);
    }
  }

  const byId = new Map<string, DeviceTaskRow>();
  if (validUuids.length) {
    const conds = [inArray(deviceTasks.id, validUuids)];
    if (!seesAll(user, settings)) conds.push(eq(deviceTasks.userId, user.id));
    const rows = await db
      .select()
      .from(deviceTasks)
      .where(and(...conds));
    for (const row of rows) {
      byId.set(String(row.id).toLowerCase(), row);
    }
  }

  const tasks: Record<string, Record<string, unknown>> = {};
  const missing: string[] = [];
  for (const rawId of requested) {
    const norm = normByRaw.get(rawId);
    const task = norm ? byId.get(norm) : undefined;
    if (!task) {
      missing.push(rawId);
    } else {
      tasks[rawId] = serializeTask(task, { secretKey: settings.secretKey });
    }
  }
  return c.json({ tasks, missing });
});

taskRoutes.get("/:task_id", async (c) => {
  const user = await currentUser(c);
  const tid = pathUuid(c, "task_id");
  const [task] = await c.var.deps.db.select().from(deviceTasks).where(eq(deviceTasks.id, tid)).limit(1);
  if (!task || (!seesAll(user, c.var.deps.settings) && task.userId !== user.id)) {
    throw new HttpError(404, "Not Found");
  }
  return c.json(serializeTask(task, { secretKey: c.var.deps.settings.secretKey }));
});

taskRoutes.post("/:task_id/cancel", async (c) => {
  const user = await currentUser(c);
  const rawId = c.req.param("task_id");
  const tid = normalizeUuid(rawId);
  if (!tid) throw new HttpError(400, `invalid task id format: ${rawId}`);

  const [task] = await c.var.deps.db.select().from(deviceTasks).where(eq(deviceTasks.id, tid)).limit(1);
  if (!task || (!seesAll(user, c.var.deps.settings) && task.userId !== user.id)) {
    throw new HttpError(404, "Not Found");
  }
  if (["succeeded", "failed", "timeout", "cancelled"].includes(task.status) || Boolean(task.finishedAt)) {
    const cancelledChildren = await cancelDescendantTasks(c.var.deps.db, user, c.var.deps.settings, String(task.id));
    return c.json({ ...serializeTask(task), ...(cancelledChildren.length ? { cancelled_children: cancelledChildren } : {}) });
  }
  await wsManager.sendCancel(task.deviceId, String(task.id));
  const [updated] = await c.var.deps.db
    .update(deviceTasks)
    .set({ status: "cancelled", finishedAt: new Date().toISOString() })
    .where(and(eq(deviceTasks.id, tid), isNull(deviceTasks.finishedAt)))
    .returning();
  const cancelledChildren = await cancelDescendantTasks(c.var.deps.db, user, c.var.deps.settings, String(task.id));
  return c.json({ ...serializeTask(updated ?? task), ...(cancelledChildren.length ? { cancelled_children: cancelledChildren } : {}) });
});

taskRoutes.post("/:task_id/input", handleTaskInput);
