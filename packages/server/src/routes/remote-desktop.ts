// Built-in WebRTC Remote Desktop signaling, ICE relay, and view-only-enforced control API.
import {
  normalizeRemoteDesktopCodecPreference,
  normalizeRemoteDesktopQuality,
  parseRemoteDesktopInputMessage,
  type RemoteDesktopDeviceStatus,
  type RemoteDesktopDisplayInfo,
  type RemoteDesktopInputMessage,
  type RemoteDesktopPermissions,
} from "@memento/core";
import { Hono, type Context } from "hono";

import { record as recordAudit } from "../audit";
import {
  currentUser,
  currentUserMedia,
  MAIN_JWT_QUERY_REJECTED_MSG,
  userFromToken,
  type UserRow,
} from "../auth/current-user";
import { type Settings } from "../config";
import { auditRequest, type AppEnv } from "../context";
import type { Db } from "../db/client";
import { logServerDiagIfUnexpected } from "../diag-log";
import { assertRemoteExec, HttpError, parseJsonObject } from "../http";
import { parseJsonBody, z } from "../lib/validate";
import * as rateLimit from "../rate-limit";
import type { MachineRow } from "../services/device-merge";
import { deviceHasFeature } from "../services/device-reports";
import {
  remoteDesktopService,
  resolveRemoteDesktopIceServers,
  type RemoteDesktopHostEvent,
  type RemoteDesktopSession,
} from "../services/remote-desktop-service";
import { findMachineByIdOrHash, normalizeDeviceName } from "../services/user-filter";
import { seesAll, userMachineIds } from "../services/visibility";
import { wsManager } from "../services/ws-manager";

const SESSION_START_RATE_LIMIT = 20;
const SESSION_START_RATE_WINDOW_SEC = 60;
const MAX_SDP_BYTES = 256 * 1024;
const SSE_HEARTBEAT_MS = 20_000;
const UNSUPPORTED_FALLBACK_REASON = "该设备未运行支持远程桌面的新版桌面端（需升级至最新桌面客户端）";

/** Non-input commands explicitly permitted while a session is locked to view_only mode. */
const VIEW_ONLY_ALLOWED_COMMANDS = new Set<RemoteDesktopInputMessage["type"]>([
  "switch_display",
  "set_quality",
  "set_audio",
  "wake_display",
  "request_keyframe",
  "ping",
]);

const createSessionBodySchema = z.object({
  device_id: z.string().trim().min(1),
  display_id: z.string().trim().max(64).optional().nullable(),
  quality: z.string().trim().max(32).optional().nullable(),
  audio: z.boolean().optional(),
  view_only: z.boolean().optional(),
});

const offerBodySchema = z.object({
  sdp: z.string().min(1),
  display_id: z.string().trim().max(64).optional().nullable(),
  quality: z.string().trim().max(32).optional().nullable(),
  fps: z.number().int().min(5).max(60).optional().nullable(),
  audio: z.boolean().optional(),
  view_only: z.boolean().optional(),
  ice_restart: z.boolean().optional(),
  codec_preference: z.enum(["sharp", "compat"]).optional(),
});

const iceBodySchema = z.object({
  candidate: z.union([
    z
      .object({
        candidate: z.string().max(4096),
        sdpMid: z.string().max(128).nullable().optional(),
        sdpMLineIndex: z.number().int().min(0).max(64).nullable().optional(),
        usernameFragment: z.string().max(256).nullable().optional(),
      })
      .passthrough(),
    z.string().max(4096),
    z.null(),
  ]),
});

function parseDisplays(raw: unknown): RemoteDesktopDisplayInfo[] {
  if (!Array.isArray(raw)) return [];
  const out: RemoteDesktopDisplayInfo[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const d = item as Record<string, unknown>;
    const id = typeof d.id === "string" ? d.id.trim() : typeof d.id === "number" ? String(d.id) : "";
    if (!id) continue;
    const width = typeof d.width === "number" && Number.isFinite(d.width) ? d.width : Number(d.width) || 0;
    const height = typeof d.height === "number" && Number.isFinite(d.height) ? d.height : Number(d.height) || 0;
    const x = typeof d.x === "number" && Number.isFinite(d.x) ? d.x : Number(d.x) || 0;
    const y = typeof d.y === "number" && Number.isFinite(d.y) ? d.y : Number(d.y) || 0;
    const scaleFactor =
      typeof d.scaleFactor === "number" && Number.isFinite(d.scaleFactor) && d.scaleFactor > 0 ? d.scaleFactor : 1;
    out.push({
      id,
      label: typeof d.label === "string" && d.label.trim() ? d.label.trim() : id,
      width,
      height,
      x,
      y,
      scaleFactor,
      primary: Boolean(d.primary),
    });
  }
  return out;
}

function parsePermissions(raw: unknown): RemoteDesktopPermissions | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const p = raw as Record<string, unknown>;
  const srRaw = typeof p.screenRecording === "string" ? p.screenRecording : "unknown";
  const screenRecording: RemoteDesktopPermissions["screenRecording"] =
    srRaw === "granted" || srRaw === "denied" || srRaw === "restricted" || srRaw === "not-determined"
      ? srRaw
      : "unknown";
  return {
    screenRecording,
    accessibility: Boolean(p.accessibility),
    inputSupported: Boolean(p.inputSupported),
    ...(typeof p.inputMethod === "string" && p.inputMethod ? { inputMethod: p.inputMethod } : {}),
    ...(typeof p.audioSupported === "boolean" ? { audioSupported: p.audioSupported } : {}),
    ...(typeof p.uacNotice === "string" && p.uacNotice ? { uacNotice: p.uacNotice } : {}),
  };
}

function buildDeviceCandidates(machine: MachineRow, rawDeviceId: string): string[] {
  const out: string[] = [];
  for (const cand of [
    machine.collectorTokenHash,
    rawDeviceId,
    machine.name,
    machine.name ? normalizeDeviceName(machine.name) : "",
    String(machine.id),
  ]) {
    if (cand && !out.includes(cand)) out.push(cand);
  }
  return out;
}

async function resolveOwnedDevice(
  db: Db,
  settings: Settings,
  rawDeviceId: string,
  user: UserRow,
): Promise<{ machine: MachineRow; candidates: string[] }> {
  const trimmed = (rawDeviceId || "").trim();
  if (!trimmed || trimmed === "auto" || trimmed === "ask_only" || trimmed === "all") {
    throw new HttpError(400, "请先指定具体设备后再使用远程桌面");
  }
  const machine = await findMachineByIdOrHash(db, settings, trimmed, user);
  if (!machine) throw new HttpError(404, "未找到目标设备");

  const mids = await userMachineIds(db, user, settings);
  if (!seesAll(user, settings) && mids !== null && !mids.includes(machine.id)) {
    throw new HttpError(403, "无权访问该设备");
  }
  if (machine.isArchived) {
    throw new HttpError(400, "目标设备已归档或解绑");
  }
  return { machine, candidates: buildDeviceCandidates(machine, trimmed) };
}

async function findOnlineDeviceId(candidates: readonly string[]): Promise<string | null> {
  for (const cand of candidates) {
    if (wsManager.isOnline(cand)) return cand;
  }
  for (const cand of candidates) {
    if (await wsManager.isOnlineAsync(cand)) return cand;
  }
  return null;
}

async function sendToSessionDevice(
  session: RemoteDesktopSession,
  payload: Record<string, unknown>,
): Promise<boolean> {
  const targets = [session.deviceId, ...session.deviceAliases.filter((a) => a !== session.deviceId)];
  for (const target of targets) {
    if (await wsManager.sendToDevice(target, payload)) return true;
  }
  return false;
}

async function requestSessionDevice(
  session: RemoteDesktopSession,
  payload: Record<string, unknown>,
  timeoutSec: number,
): Promise<Record<string, unknown>> {
  const targets = [session.deviceId, ...session.deviceAliases.filter((a) => a !== session.deviceId)];
  let lastResp: Record<string, unknown> = { error: "目标设备当前不在线", code: "offline" };
  for (const target of targets) {
    const resp = await wsManager.requestDevice(target, payload, timeoutSec);
    lastResp = resp;
    if (resp.code !== "offline") return resp;
  }
  return lastResp;
}

/**
 * Authenticates SSE event stream requests via:
 * - Authorization: Bearer <jwt | stream_ticket | media_ticket> (fetch-stream)
 * - Cookie: memento_media_ticket=<ticket> / ?ticket=<ticket> / ?token=<ticket> (EventSource)
 * - ?token=<jwt> fallback for browser EventSource callers
 */
async function authenticateSseUser(c: Context<AppEnv>): Promise<UserRow> {
  try {
    return await currentUserMedia(c);
  } catch (err) {
    const queryToken = (c.req.query("token") || c.req.query("access_token") || "").trim();
    if (
      queryToken &&
      err instanceof HttpError &&
      err.status === 401 &&
      err.detail === MAIN_JWT_QUERY_REJECTED_MSG
    ) {
      return userFromToken(c, queryToken);
    }
    throw err;
  }
}

export const remoteDesktopRoutes = new Hono<AppEnv>();

// a) GET /api/remote-desktop/devices/:deviceId/status
remoteDesktopRoutes.get("/devices/:deviceId/status", async (c) => {
  const user = await currentUser(c);
  const { db, settings } = c.var.deps;
  const rawDeviceId = c.req.param("deviceId");
  const { machine, candidates } = await resolveOwnedDevice(db, settings, rawDeviceId, user);
  const { iceServers, hasTurn } = await resolveRemoteDesktopIceServers(settings, user.id);
  const canonicalDeviceId = machine.collectorTokenHash || String(machine.id);

  if (!settings.remoteExec) {
    const status: RemoteDesktopDeviceStatus = {
      device_id: canonicalDeviceId,
      device_name: machine.name,
      online: Boolean(await findOnlineDeviceId(candidates)),
      supported: false,
      displays: [],
      ice_servers: iceServers,
      has_turn: hasTurn,
      reason: "服务端未开启远程执行（需设置 MEMENTO_REMOTE_EXEC=1）",
    };
    return c.json(status);
  }

  const activeId = await findOnlineDeviceId(candidates);
  if (!activeId) {
    const status: RemoteDesktopDeviceStatus = {
      device_id: canonicalDeviceId,
      device_name: machine.name,
      online: false,
      supported: false,
      displays: [],
      ice_servers: iceServers,
      has_turn: hasTurn,
      reason: "目标设备当前不在线",
    };
    return c.json(status);
  }

  const probe = await wsManager.requestDevice(activeId, { type: "rd_probe" }, 8);
  if (probe.code === "offline") {
    const status: RemoteDesktopDeviceStatus = {
      device_id: canonicalDeviceId,
      device_name: machine.name,
      online: false,
      supported: false,
      displays: [],
      ice_servers: iceServers,
      has_turn: hasTurn,
      reason: "目标设备当前不在线",
    };
    return c.json(status);
  }

  const probeTimedOutOrErrored = probe.code === "timeout" || (typeof probe.error === "string" && probe.supported !== true);
  if (probeTimedOutOrErrored) {
    const advertised = deviceHasFeature(machine.name, "remote_desktop", user, settings);
    const reason =
      typeof probe.reason === "string" && probe.reason.trim()
        ? probe.reason.trim()
        : advertised
          ? "设备远程桌面探活超时，请确认桌面客户端正在运行"
          : UNSUPPORTED_FALLBACK_REASON;
    const status: RemoteDesktopDeviceStatus = {
      device_id: canonicalDeviceId,
      device_name: machine.name,
      online: true,
      supported: false,
      displays: [],
      ice_servers: iceServers,
      has_turn: hasTurn,
      reason,
    };
    return c.json(status);
  }

  const supported = probe.supported === true || (probe.ok === true && probe.supported !== false);
  const displays = parseDisplays(probe.displays);
  const permissions = parsePermissions(probe.permissions);
  const platform = typeof probe.platform === "string" && probe.platform.trim() ? probe.platform.trim() : undefined;
  const reason = !supported
    ? typeof probe.reason === "string" && probe.reason.trim()
      ? probe.reason.trim()
      : UNSUPPORTED_FALLBACK_REASON
    : typeof probe.reason === "string" && probe.reason.trim()
      ? probe.reason.trim()
      : undefined;

  const status: RemoteDesktopDeviceStatus = {
    device_id: canonicalDeviceId,
    device_name: machine.name,
    online: true,
    supported,
    ...(platform ? { platform } : {}),
    displays,
    ...(permissions ? { permissions } : {}),
    ice_servers: iceServers,
    has_turn: hasTurn,
    ...(reason ? { reason } : {}),
  };
  return c.json(status);
});

// b) POST /api/remote-desktop/sessions
remoteDesktopRoutes.post("/sessions", async (c) => {
  const user = await currentUser(c);
  const { db, settings } = c.var.deps;
  assertRemoteExec(settings);

  const rlKey = `remote_desktop:start:${user.id}`;
  await rateLimit.check(c.var.deps.redis(), rlKey, SESSION_START_RATE_LIMIT);
  await rateLimit.hit(c.var.deps.redis(), rlKey, SESSION_START_RATE_WINDOW_SEC);

  const body = await parseJsonBody(c, createSessionBodySchema);
  const { machine, candidates } = await resolveOwnedDevice(db, settings, body.device_id, user);
  const activeId = await findOnlineDeviceId(candidates);
  if (!activeId) {
    throw new HttpError(503, "目标设备当前不在线");
  }

  let displays: RemoteDesktopDisplayInfo[] = [];
  let platform: string | undefined;
  let permissions: RemoteDesktopPermissions | undefined;

  const probe = await wsManager.requestDevice(activeId, { type: "rd_probe" }, 6);
  if (probe.code === "offline") {
    throw new HttpError(503, "目标设备当前不在线");
  }
  if (probe.supported === false && probe.code !== "timeout") {
    const reason =
      typeof probe.reason === "string" && probe.reason.trim() ? probe.reason.trim() : UNSUPPORTED_FALLBACK_REASON;
    throw new HttpError(400, reason);
  }
  if (probe && typeof probe === "object") {
    displays = parseDisplays(probe.displays);
    platform = typeof probe.platform === "string" && probe.platform.trim() ? probe.platform.trim() : undefined;
    permissions = parsePermissions(probe.permissions);
  }

  const { iceServers, hasTurn } = await resolveRemoteDesktopIceServers(settings, user.id);
  const session = await remoteDesktopService.createSession({
    ownerUserId: user.id,
    deviceId: activeId,
    deviceAliases: candidates,
    deviceName: machine.name,
    machineId: String(machine.id),
    viewOnly: Boolean(body.view_only),
  });

  await recordAudit(db, user, "remote_desktop.start", auditRequest(c), {
    targetUserId: machine.userId ?? undefined,
    detail: {
      session_id: session.id,
      device_id: activeId,
      device_name: machine.name,
      machine_id: String(machine.id),
      display_id: body.display_id ?? null,
      quality: normalizeRemoteDesktopQuality(body.quality),
      audio: Boolean(body.audio),
      view_only: session.viewOnly,
      has_turn: hasTurn,
    },
  });

  return c.json({
    session_id: session.id,
    device_id: activeId,
    device_name: machine.name,
    view_only: session.viewOnly,
    ice_servers: iceServers,
    has_turn: hasTurn,
    displays,
    ...(platform ? { platform } : {}),
    ...(permissions ? { permissions } : {}),
  });
});

// c) POST /api/remote-desktop/sessions/:sessionId/offer
remoteDesktopRoutes.post("/sessions/:sessionId/offer", async (c) => {
  const user = await currentUser(c);
  const { settings } = c.var.deps;
  assertRemoteExec(settings);

  const sessionId = c.req.param("sessionId");
  let session = await remoteDesktopService.requireOwnedSession(sessionId, user, settings);
  const body = await parseJsonBody(c, offerBodySchema);
  if (Buffer.byteLength(body.sdp, "utf8") > MAX_SDP_BYTES) {
    throw new HttpError(400, "SDP 内容超出上限（最大 256KB）");
  }

  if (body.view_only === true && !session.viewOnly) {
    session = (await remoteDesktopService.setViewOnly(session.id, true)) ?? session;
  }
  const effectiveViewOnly = session.viewOnly || Boolean(body.view_only);

  const { iceServers } = await resolveRemoteDesktopIceServers(settings, user.id);
  const viewerName = (user.name || user.email || "Memento").slice(0, 64);
  const offerPayload: Record<string, unknown> = {
    type: "rd_offer",
    session_id: session.id,
    viewer_name: viewerName,
    sdp: body.sdp,
    ice_servers: iceServers,
    quality: normalizeRemoteDesktopQuality(body.quality),
    view_only: effectiveViewOnly,
    ...(body.display_id ? { display_id: body.display_id } : {}),
    ...(typeof body.fps === "number" ? { fps: body.fps } : {}),
    ...(typeof body.audio === "boolean" ? { audio: body.audio } : {}),
    ...(body.ice_restart === true ? { ice_restart: true } : {}),
    ...(body.codec_preference ? { codec_preference: normalizeRemoteDesktopCodecPreference(body.codec_preference) } : {}),
  };

  const resp = await requestSessionDevice(session, offerPayload, 20);
  if (resp.code === "offline") {
    throw new HttpError(503, "目标设备当前不在线");
  }
  if (resp.code === "timeout") {
    throw new HttpError(504, "等待设备响应远程桌面连接超时，请确认桌面端正常运行");
  }
  const answerSdp = typeof resp.answer_sdp === "string" ? resp.answer_sdp : "";
  if (resp.ok === false || !answerSdp) {
    const errMsg = typeof resp.error === "string" && resp.error.trim() ? resp.error.trim() : "设备未能建立远程桌面连接";
    throw new HttpError(400, errMsg);
  }

  remoteDesktopService.touchSession(session.id);
  const displays = parseDisplays(resp.displays);
  const permissions = parsePermissions(resp.permissions);
  const platform = typeof resp.platform === "string" && resp.platform.trim() ? resp.platform.trim() : undefined;
  const activeDisplayId =
    typeof resp.active_display_id === "string" && resp.active_display_id.trim()
      ? resp.active_display_id.trim()
      : displays.find((d) => d.primary)?.id ?? displays[0]?.id ?? null;

  return c.json({
    ok: true,
    answer_sdp: answerSdp,
    displays,
    active_display_id: activeDisplayId,
    ...(platform ? { platform } : {}),
    ...(permissions ? { permissions } : {}),
  });
});

// d) POST /api/remote-desktop/sessions/:sessionId/ice
remoteDesktopRoutes.post("/sessions/:sessionId/ice", async (c) => {
  const user = await currentUser(c);
  const { settings } = c.var.deps;
  assertRemoteExec(settings);

  const sessionId = c.req.param("sessionId");
  const session = await remoteDesktopService.requireOwnedSession(sessionId, user, settings);
  const body = await parseJsonBody(c, iceBodySchema);

  const sent = await sendToSessionDevice(session, {
    type: "rd_ice",
    session_id: session.id,
    candidate: body.candidate,
  });
  if (!sent) {
    throw new HttpError(503, "目标设备当前不在线");
  }
  remoteDesktopService.touchSession(session.id);
  return c.json({ ok: true });
});

// e) GET /api/remote-desktop/sessions/:sessionId/events (SSE)
remoteDesktopRoutes.get("/sessions/:sessionId/events", async (c) => {
  const user = await authenticateSseUser(c);
  const { settings } = c.var.deps;
  assertRemoteExec(settings);

  const sessionId = c.req.param("sessionId");
  const session = await remoteDesktopService.requireOwnedSession(sessionId, user, settings);

  const encoder = new TextEncoder();
  const signal = c.req.raw.signal;
  let closed = false;
  let unsubscribe: (() => void) | null = null;
  let heartbeatTimer: NodeJS.Timeout | null = null;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const cleanup = () => {
        if (closed) return;
        closed = true;
        signal?.removeEventListener("abort", cleanup);
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        if (unsubscribe) {
          const fn = unsubscribe;
          unsubscribe = null;
          fn();
        }
        try {
          controller.close();
        } catch (diagErr) {
          logServerDiagIfUnexpected("remote-desktop.sse.close", diagErr, undefined, {
            extraExpectedCodes: ["ERR_INVALID_STATE"],
          });
        }
      };

      const enqueueRaw = (chunk: string): boolean => {
        if (closed) return false;
        try {
          controller.enqueue(encoder.encode(chunk));
          return true;
        } catch (diagErr) {
          logServerDiagIfUnexpected("remote-desktop.sse.enqueue", diagErr, undefined, {
            extraExpectedCodes: ["ERR_INVALID_STATE"],
          });
          cleanup();
          return false;
        }
      };

      const toSsePayload = (ev: RemoteDesktopHostEvent): Record<string, unknown> => {
        const mappedType =
          ev.type === "rd_ice"
            ? "ice"
            : ev.type === "rd_state"
              ? "state"
              : ev.type === "rd_displays"
                ? "displays"
                : ev.type === "rd_ended"
                  ? "ended"
                  : ev.type;
        return { ...ev, type: mappedType };
      };

      const emitHostEvent = (ev: RemoteDesktopHostEvent): void => {
        if (!enqueueRaw(`event: message\ndata: ${JSON.stringify(toSsePayload(ev))}\n\n`)) return;
        if (ev.type === "rd_ended") {
          cleanup();
        }
      };

      signal?.addEventListener("abort", cleanup);

      // Buffer live arrivals while draining buffered/Redis ICE candidates so ordering stays strictly FIFO.
      let replaying = true;
      const pendingLive: RemoteDesktopHostEvent[] = [];
      const sub = await remoteDesktopService.subscribeEvents(session.id, (ev) => {
        if (closed) return;
        if (replaying) {
          pendingLive.push(ev);
          return;
        }
        emitHostEvent(ev);
      });
      unsubscribe = sub.unsubscribe;

      if (closed) {
        cleanup();
        return;
      }

      // Immediately flush SSE stream headers through proxies (Traefik/Nginx)
      enqueueRaw(`: connected\n\n`);

      for (const ev of sub.buffered) {
        if (closed) break;
        emitHostEvent(ev);
      }
      replaying = false;
      for (const ev of pendingLive) {
        if (closed) break;
        emitHostEvent(ev);
      }
      pendingLive.length = 0;

      if (!closed) {
        heartbeatTimer = setInterval(() => {
          if (closed) return;
          enqueueRaw(`event: ping\ndata: ${JSON.stringify({ type: "ping", ts: Date.now() })}\n\n`);
        }, SSE_HEARTBEAT_MS);
        heartbeatTimer.unref?.();
      }
    },
    cancel() {
      if (closed) return;
      closed = true;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (unsubscribe) {
        const fn = unsubscribe;
        unsubscribe = null;
        fn();
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
});

// f) POST /api/remote-desktop/sessions/:sessionId/control
remoteDesktopRoutes.post("/sessions/:sessionId/control", async (c) => {
  const user = await currentUser(c);
  const { settings } = c.var.deps;
  assertRemoteExec(settings);

  const sessionId = c.req.param("sessionId");
  const session = await remoteDesktopService.requireOwnedSession(sessionId, user, settings);
  const body = await parseJsonObject(c);
  const rawCommand = body.command !== undefined ? body.command : body;
  const command = parseRemoteDesktopInputMessage(rawCommand);
  if (!command) {
    throw new HttpError(400, "无效的远程桌面控制指令");
  }

  if (session.viewOnly && !VIEW_ONLY_ALLOWED_COMMANDS.has(command.type)) {
    throw new HttpError(403, "当前会话处于仅观看模式，禁止发送键鼠或剪贴板输入指令");
  }

  const sent = await sendToSessionDevice(session, {
    type: "rd_control",
    session_id: session.id,
    command,
  });
  if (!sent) {
    throw new HttpError(503, "目标设备当前不在线");
  }
  remoteDesktopService.touchSession(session.id);
  return c.json({ ok: true });
});

// g) DELETE /api/remote-desktop/sessions/:sessionId
remoteDesktopRoutes.delete("/sessions/:sessionId", async (c) => {
  const user = await currentUser(c);
  const { db, settings } = c.var.deps;
  assertRemoteExec(settings);

  const sessionId = c.req.param("sessionId");
  const session = await remoteDesktopService.requireOwnedSession(sessionId, user, settings);

  await sendToSessionDevice(session, {
    type: "rd_close",
    session_id: session.id,
    reason: "viewer_closed",
  }).catch((diagErr) => {
    logServerDiagIfUnexpected("remote-desktop.close.sendToDevice", diagErr, { sessionId: session.id });
  });

  remoteDesktopService.publishHostEvent(session.id, {
    type: "rd_ended",
    session_id: session.id,
    reason: "viewer_closed",
  });
  await remoteDesktopService.deleteSession(session.id);

  await recordAudit(db, user, "remote_desktop.stop", auditRequest(c), {
    detail: {
      session_id: session.id,
      device_id: session.deviceId,
      device_name: session.deviceName,
      machine_id: session.machineId,
      reason: "viewer_closed",
    },
  });

  return c.json({ ok: true });
});
