// Stateless blind HTTPS reverse tunnel for standalone desktop <-> mobile access.
// Zero database tables, zero disk writes, zero user data stored on the relay server.
//
// Security model:
// - Desktop holds a local 256-bit random `secret` (stored only in ~/.memento/server-data/mobile-connect.json).
// - `tunnelId` is deterministically derived as "t_" + sha256("memento-relay-v1:" + secret).base64url(0..22).
// - Only the holder of `secret` can register `tunnelId` on WSS /api/relay/connect.
// - Mobile sends standard Memento HTTP/SSE requests (with its own standalone JWT) to
//   ALL /api/relay/t/:tunnelId/* which are streamed verbatim to the connected desktop.
//
// Multi-replica support (k3s api-ts replicas >= 2):
// - Tunnel ownership is recorded in Redis via `cluster.own("relay:" + tunnelId)`.
// - If an HTTP request lands on Replica B while Desktop is connected to Replica A,
//   Replica B forwards the request via `cluster.call(ownerPod, "relay.open", ...)` and
//   receives streamed response frames in strict FIFO order on Replica B's single fixed
//   Redis pub/sub channel `${PREFIX}relay-res:${podId}`.
import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";

import { WebSocket, WebSocketServer } from "ws";

import { extractClientIpFromNodeHeaders, isTrustedProxyIp } from "../client-ip";
import { loadSettings, type Settings } from "../config";
import { readBoundedBody } from "../gzip-request";
import { cluster, OWN_TTL, PREFIX } from "./cluster";
import { logServerDiagIfUnexpected } from "../diag-log";

export const RELAY_PREFIX = "relay:";
export const RELAY_MAX_REQ_BYTES = 16 * 1024 * 1024;
export const RELAY_CHUNK_BYTES = 192 * 1024;
export const RELAY_HEAD_TIMEOUT_MS = 30_000;
export const RELAY_PING_INTERVAL_MS = 25_000;
export const RELAY_IDLE_TIMEOUT_MS = 65_000;
export const RELAY_AUTH_TIMEOUT_MS = 10_000;
export const RELAY_DEFAULT_MAX_TUNNELS = 200;
export const RELAY_DEFAULT_MAX_PENDING_PER_TUNNEL = 64;
export const RELAY_REMOTE_PENDING_TTL_MS = 10 * 60_000;
export const RELAY_CONNECT_RATE_LIMIT_WINDOW_MS = 60_000;
export const RELAY_CONNECT_RATE_LIMIT_MAX = 30;
const RELAY_CONNECT_IP_MAP_MAX = 4096;

/** Active document MIME types that could execute same-origin script (stealing localStorage.dr_token) when served on the main origin. */
const ACTIVE_SCRIPT_CONTENT_TYPES = new Set([
  "text/html",
  "image/svg+xml",
  "application/xhtml+xml",
]);

const REQ_HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "cf-connecting-ip",
  "cf-ipcountry",
  "cf-ray",
  "cf-visitor",
  "cdn-loop",
]);

const RES_STRIP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "content-encoding",
  "set-cookie",
  "access-control-allow-origin",
  "access-control-allow-credentials",
  "access-control-allow-methods",
  "access-control-allow-headers",
  "access-control-expose-headers",
  "access-control-max-age",
  "x-memento-server",
]);

export function deriveTunnelId(secret: string): string {
  const digest = createHash("sha256").update(`memento-relay-v1:${secret}`, "utf8").digest("base64url");
  return `t_${digest.slice(0, 22)}`;
}

export function isValidTunnelId(id: string): boolean {
  return /^t_[A-Za-z0-9_-]{22}$/.test(id);
}

export interface RelayWsLike {
  readyState: number;
  send(data: string, cb?: (err?: Error) => void): void;
  ping?(data?: unknown): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
  on?(event: string, listener: (...args: unknown[]) => void): void;
}

interface TunnelConn {
  tunnelId: string;
  ws: RelayWsLike;
  lastPongAt: number;
  activeReqIds: Set<string>;
}

interface LocalPendingResponse {
  kind: "local";
  tunnelId: string;
  ownerPod: string;
  isIsolatedOrigin: boolean;
  settledHead: boolean;
  closed: boolean;
  headTimer: NodeJS.Timeout;
  resolveHead: (res: Response) => void;
  controller: ReadableStreamDefaultController<Uint8Array> | null;
  onCleanup: () => void;
}

interface RemoteForwardRequest {
  kind: "remote";
  tunnelId: string;
  replyPod: string;
  createdAt: number;
  lastActivityAt: number;
}

type PendingEntry = LocalPendingResponse | RemoteForwardRequest;

export interface RelayTunnelOptions {
  /** Dedicated isolated origin for relay traffic (e.g. MEMENTO_RELAY_PUBLIC_ORIGIN). When unset, active HTML/SVG/XHTML is sandboxed. */
  publicOrigin?: string;
  maxTunnels?: number;
  maxPendingPerTunnel?: number;
  remotePendingTtlMs?: number;
  connectRateLimitPerMin?: number;
  trustProxy?: boolean;
}

export class RelayCapacityError extends Error {
  constructor(message = "Relay tunnel capacity limit reached") {
    super(message);
    this.name = "RelayCapacityError";
  }
}

export function extractUpgradeIp(req: IncomingMessage, opts?: { trustProxy?: boolean }): string {
  const peer = req.socket?.remoteAddress ?? null;
  const ip = extractClientIpFromNodeHeaders(req.headers, peer, opts);
  return ip || peer || "unknown";
}

export interface RelayClusterLike {
  readonly podId: string;
  readonly available: boolean;
  op(name: string, handler: (payload: Record<string, unknown>) => Promise<unknown> | unknown): void;
  on(channel: string, handler: (channel: string, msg: Record<string, unknown>) => Promise<void> | void): void;
  publish(channel: string, message: Record<string, unknown>): void;
  call(pod: string, op: string, payload: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  own(key: string, ttl?: number, value?: string): Promise<void>;
  disown(key: string, value?: string): Promise<void>;
  owner(key: string): Promise<string | null>;
}

function sendJson(ws: RelayWsLike, msg: Record<string, unknown>): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(msg));
    return true;
  } catch {
    return false;
  }
}

function normalizeOriginHost(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return "";
  try {
    const u = /^https?:\/\//i.test(trimmed) ? new URL(trimmed) : new URL(`https://${trimmed}`);
    const host = u.hostname.replace(/\.+$/, "");
    const isDefaultPort = !u.port || (u.protocol === "https:" && u.port === "443") || (u.protocol === "http:" && u.port === "80");
    return isDefaultPort ? host : `${host}:${u.port}`;
  } catch {
    return "";
  }
}

function requestIncomingHost(req: Request, opts?: { peerAddress?: string | null; trustProxy?: boolean }): string {
  const allowForwarded =
    opts?.trustProxy === true ||
    (opts?.peerAddress !== undefined ? isTrustedProxyIp(opts.peerAddress) : true);
  if (allowForwarded) {
    const xfh = req.headers.get("x-forwarded-host");
    if (xfh && xfh.trim()) {
      const first = xfh.split(",", 1)[0]?.trim();
      if (first) return normalizeOriginHost(first);
    }
  }
  const host = req.headers.get("host");
  if (host && host.trim()) return normalizeOriginHost(host);
  return normalizeOriginHost(req.url);
}

export class RelayTunnelManager {
  private readonly tunnels = new Map<string, TunnelConn>();
  private readonly pending = new Map<string, PendingEntry>();
  private readonly connectAttemptsByIp = new Map<string, number[]>();
  private readonly resChannel: string;
  private pingTimer: NodeJS.Timeout | null = null;
  private publicOrigin: string;
  private publicOriginHost: string;
  private maxTunnels: number;
  private maxPendingPerTunnel: number;
  private remotePendingTtlMs: number;
  private connectRateLimitPerMin: number;
  private trustProxy: boolean;

  constructor(
    private readonly cl: RelayClusterLike = cluster,
    opts: RelayTunnelOptions = {},
  ) {
    const loaded = loadSettings();
    this.resChannel = `${PREFIX}relay-res:${this.cl.podId}`;
    this.publicOrigin = (opts.publicOrigin ?? loaded.relayPublicOrigin ?? "").trim().replace(/\/+$/, "");
    this.publicOriginHost = normalizeOriginHost(this.publicOrigin);
    this.maxTunnels = Math.max(1, opts.maxTunnels ?? RELAY_DEFAULT_MAX_TUNNELS);
    this.maxPendingPerTunnel = Math.max(1, opts.maxPendingPerTunnel ?? RELAY_DEFAULT_MAX_PENDING_PER_TUNNEL);
    this.remotePendingTtlMs = Math.max(1000, opts.remotePendingTtlMs ?? RELAY_REMOTE_PENDING_TTL_MS);
    this.connectRateLimitPerMin = Math.max(1, opts.connectRateLimitPerMin ?? RELAY_CONNECT_RATE_LIMIT_MAX);
    this.trustProxy = opts.trustProxy ?? loaded.trustProxy;
    this.bindCluster();
  }

  /** Apply runtime settings (e.g. from loadSettings at server boot). */
  configure(
    opts:
      | RelayTunnelOptions
      | Pick<Settings, "relayPublicOrigin" | "relayMaxTunnels" | "relayMaxPendingPerTunnel" | "relayConnectRateLimitPerMin" | "trustProxy">,
  ): void {
    if ("relayPublicOrigin" in opts) {
      this.publicOrigin = (opts.relayPublicOrigin || "").trim().replace(/\/+$/, "");
      this.publicOriginHost = normalizeOriginHost(this.publicOrigin);
      this.maxTunnels = Math.max(1, opts.relayMaxTunnels || RELAY_DEFAULT_MAX_TUNNELS);
      this.maxPendingPerTunnel = Math.max(1, opts.relayMaxPendingPerTunnel || RELAY_DEFAULT_MAX_PENDING_PER_TUNNEL);
      this.connectRateLimitPerMin = Math.max(1, opts.relayConnectRateLimitPerMin || RELAY_CONNECT_RATE_LIMIT_MAX);
      this.trustProxy = Boolean(opts.trustProxy);
      return;
    }
    if (opts.publicOrigin !== undefined) {
      this.publicOrigin = opts.publicOrigin.trim().replace(/\/+$/, "");
      this.publicOriginHost = normalizeOriginHost(this.publicOrigin);
    }
    if (opts.maxTunnels !== undefined) this.maxTunnels = Math.max(1, opts.maxTunnels);
    if (opts.maxPendingPerTunnel !== undefined) this.maxPendingPerTunnel = Math.max(1, opts.maxPendingPerTunnel);
    if (opts.remotePendingTtlMs !== undefined) this.remotePendingTtlMs = Math.max(1000, opts.remotePendingTtlMs);
    if (opts.connectRateLimitPerMin !== undefined) this.connectRateLimitPerMin = Math.max(1, opts.connectRateLimitPerMin);
    if (opts.trustProxy !== undefined) this.trustProxy = Boolean(opts.trustProxy);
  }

  get configuredPublicOrigin(): string {
    return this.publicOrigin;
  }

  get localCount(): number {
    return this.tunnels.size;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  hasLocal(tunnelId: string): boolean {
    const conn = this.tunnels.get(tunnelId);
    return Boolean(conn && conn.ws.readyState === WebSocket.OPEN);
  }

  /** Sliding-window IP rate limit for WSS /api/relay/connect handshakes. */
  allowConnectFromIp(ip: string, nowMs = Date.now()): boolean {
    const key = (ip || "unknown").trim() || "unknown";
    const cutoff = nowMs - RELAY_CONNECT_RATE_LIMIT_WINDOW_MS;
    const prev = (this.connectAttemptsByIp.get(key) ?? []).filter((ts) => ts > cutoff);
    if (prev.length >= this.connectRateLimitPerMin) {
      this.connectAttemptsByIp.set(key, prev);
      return false;
    }
    prev.push(nowMs);
    if (!this.connectAttemptsByIp.has(key) && this.connectAttemptsByIp.size >= RELAY_CONNECT_IP_MAP_MAX) {
      for (const [k, list] of this.connectAttemptsByIp) {
        const fresh = list.filter((ts) => ts > cutoff);
        if (!fresh.length) this.connectAttemptsByIp.delete(k);
        else this.connectAttemptsByIp.set(k, fresh);
      }
      while (this.connectAttemptsByIp.size >= RELAY_CONNECT_IP_MAP_MAX) {
        const oldest = this.connectAttemptsByIp.keys().next().value;
        if (oldest === undefined) break;
        this.connectAttemptsByIp.delete(oldest);
      }
    }
    this.connectAttemptsByIp.delete(key);
    this.connectAttemptsByIp.set(key, prev);
    return true;
  }

  /** Sweep stale cross-replica remote pending entries whose replyPod crashed or vanished without sending relay.abort. */
  pruneStaleRemotePending(nowMs = Date.now()): number {
    let pruned = 0;
    for (const [reqId, entry] of [...this.pending.entries()]) {
      if (entry.kind !== "remote") continue;
      if (nowMs - entry.lastActivityAt <= this.remotePendingTtlMs) continue;
      this.pending.delete(reqId);
      const conn = this.tunnels.get(entry.tunnelId);
      if (conn) {
        conn.activeReqIds.delete(reqId);
        sendJson(conn.ws, { type: "req_abort", reqId });
      }
      pruned++;
    }
    return pruned;
  }

  private bindCluster(): void {
    // Receive streamed response frames destined for HTTP requests terminated on this pod.
    this.cl.on(this.resChannel, (_ch, msg) => {
      this.handleResponseFrame(msg);
    });

    // Cross-replica RPC: Replica B asks Replica A (which holds Desktop's WS) to open a tunneled HTTP request.
    this.cl.op("relay.open", (payload) => {
      const tunnelId = String(payload.tunnelId ?? "");
      const reqId = String(payload.reqId ?? "");
      const replyPod = String(payload.replyPod ?? "");
      const method = String(payload.method ?? "GET");
      const path = String(payload.path ?? "/");
      const headers = (payload.headers && typeof payload.headers === "object" ? payload.headers : {}) as Record<string, string>;
      const bodyB64 = typeof payload.bodyB64 === "string" ? payload.bodyB64 : "";
      const done = payload.done !== false;

      const conn = this.tunnels.get(tunnelId);
      if (!conn || conn.ws.readyState !== WebSocket.OPEN) {
        return { ok: false, reason: "offline" };
      }
      if (conn.activeReqIds.size >= this.maxPendingPerTunnel) {
        return { ok: false, reason: "too_many_requests", status: 429 };
      }

      const nowMs = Date.now();
      this.pending.set(reqId, { kind: "remote", tunnelId, replyPod, createdAt: nowMs, lastActivityAt: nowMs });
      conn.activeReqIds.add(reqId);

      const sent = sendJson(conn.ws, {
        type: "req_head",
        reqId,
        method,
        path,
        headers,
      });
      if (!sent) {
        this.pending.delete(reqId);
        conn.activeReqIds.delete(reqId);
        return { ok: false, reason: "send_failed" };
      }
      if (bodyB64) {
        sendJson(conn.ws, { type: "req_chunk", reqId, b64: bodyB64 });
      }
      if (done) {
        sendJson(conn.ws, { type: "req_end", reqId });
      }
      return { ok: true };
    });

    this.cl.op("relay.chunk", (payload) => {
      const tunnelId = String(payload.tunnelId ?? "");
      const reqId = String(payload.reqId ?? "");
      const b64 = String(payload.b64 ?? "");
      const done = Boolean(payload.done);
      const conn = this.tunnels.get(tunnelId);
      if (!conn || conn.ws.readyState !== WebSocket.OPEN) return { ok: false };
      if (b64) sendJson(conn.ws, { type: "req_chunk", reqId, b64 });
      if (done) sendJson(conn.ws, { type: "req_end", reqId });
      return { ok: true };
    });

    this.cl.op("relay.abort", (payload) => {
      const tunnelId = String(payload.tunnelId ?? "");
      const reqId = String(payload.reqId ?? "");
      this.pending.delete(reqId);
      const conn = this.tunnels.get(tunnelId);
      if (conn) {
        conn.activeReqIds.delete(reqId);
        sendJson(conn.ws, { type: "req_abort", reqId });
      }
      return { ok: true };
    });
  }

  private ensureHeartbeat(): void {
    if (this.pingTimer) return;
    this.pingTimer = setInterval(() => {
      const now = Date.now();
      this.pruneStaleRemotePending(now);
      for (const [tunnelId, conn] of [...this.tunnels.entries()]) {
        if (conn.ws.readyState !== WebSocket.OPEN || now - conn.lastPongAt > RELAY_IDLE_TIMEOUT_MS) {
          try {
            conn.ws.terminate?.();
          } catch {
            try {
              conn.ws.close(4008, "ping timeout");
            } catch (diagErr) {
              logServerDiagIfUnexpected("relay-tunnel.ensureHeartbeat.L414", diagErr);
            }
          }
          void this.unregisterTunnel(tunnelId, conn.ws);
          continue;
        }
        try {
          conn.ws.ping?.();
        } catch (diagErr) {
          logServerDiagIfUnexpected("relay-tunnel.ensureHeartbeat.L423", diagErr);
        }
      }
    }, RELAY_PING_INTERVAL_MS);
    this.pingTimer.unref?.();
  }

  /** Register an authenticated desktop tunnel connection on this pod. */
  async registerTunnel(secret: string, ws: RelayWsLike): Promise<string> {
    const tunnelId = deriveTunnelId(secret);
    const existing = this.tunnels.get(tunnelId);
    if (!existing && this.tunnels.size >= this.maxTunnels) {
      throw new RelayCapacityError(`Maximum active relay tunnels (${this.maxTunnels}) reached`);
    }
    if (existing && existing.ws !== ws) {
      this.failActiveRequests(existing, 502, "Desktop tunnel reconnected");
      try {
        existing.ws.close(4001, "replaced");
      } catch (diagErr) {
        logServerDiagIfUnexpected("relay-tunnel.registerTunnel.L442", diagErr);
      }
    }
    const conn: TunnelConn = {
      tunnelId,
      ws,
      lastPongAt: Date.now(),
      activeReqIds: new Set(),
    };
    this.tunnels.set(tunnelId, conn);
    this.ensureHeartbeat();
    await this.cl.own(`${RELAY_PREFIX}${tunnelId}`, OWN_TTL);
    return tunnelId;
  }

  async unregisterTunnel(tunnelId: string, ws: RelayWsLike): Promise<void> {
    const cur = this.tunnels.get(tunnelId);
    if (!cur || cur.ws !== ws) return;
    this.tunnels.delete(tunnelId);
    this.failActiveRequests(cur, 502, "Desktop tunnel disconnected");
    await this.cl.disown(`${RELAY_PREFIX}${tunnelId}`);
  }

  private failActiveRequests(conn: TunnelConn, status: number, message: string): void {
    for (const reqId of [...conn.activeReqIds]) {
      conn.activeReqIds.delete(reqId);
      const entry = this.pending.get(reqId);
      if (!entry) continue;
      if (entry.kind === "remote") {
        this.pending.delete(reqId);
        this.cl.publish(`${PREFIX}relay-res:${entry.replyPod}`, {
          type: "res_error",
          reqId,
          status,
          message,
        });
      } else {
        this.handleResponseFrame({ type: "res_error", reqId, status, message });
      }
    }
  }

  /** Handle a JSON frame sent by a connected desktop client. */
  handleDesktopFrame(tunnelId: string, frame: Record<string, unknown>): void {
    const conn = this.tunnels.get(tunnelId);
    if (conn) conn.lastPongAt = Date.now();
    const type = String(frame.type ?? "");
    if (type === "pong") return;
    if (type === "ping") {
      if (conn) sendJson(conn.ws, { type: "pong" });
      return;
    }

    const reqId = String(frame.reqId ?? "");
    if (!reqId) return;
    const entry = this.pending.get(reqId);
    if (!entry) return;

    const isTerminal = type === "res_end" || type === "res_error";
    if (isTerminal && conn) {
      conn.activeReqIds.delete(reqId);
    }

    if (entry.kind === "remote") {
      entry.lastActivityAt = Date.now();
      if (isTerminal) this.pending.delete(reqId);
      this.cl.publish(`${PREFIX}relay-res:${entry.replyPod}`, {
        type,
        reqId,
        status: frame.status,
        headers: frame.headers,
        b64: frame.b64,
        message: frame.message,
      });
      return;
    }

    this.handleResponseFrame(frame);
  }

  private handleResponseFrame(frame: Record<string, unknown>): void {
    const reqId = String(frame.reqId ?? "");
    const entry = this.pending.get(reqId);
    if (!entry || entry.kind !== "local") return;

    const type = String(frame.type ?? "");
    if (type === "res_head") {
      if (entry.settledHead || entry.closed) return;
      entry.settledHead = true;
      clearTimeout(entry.headTimer);

      const rawStatus = Number(frame.status);
      const status = Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599 ? rawStatus : 502;
      const outHeaders = new Headers();
      if (Array.isArray(frame.headers)) {
        for (const pair of frame.headers) {
          if (!Array.isArray(pair) || pair.length < 2) continue;
          const k = String(pair[0] ?? "");
          const v = String(pair[1] ?? "");
          if (!k || RES_STRIP_HEADERS.has(k.toLowerCase())) continue;
          try {
            outHeaders.append(k, v);
          } catch (diagErr) {
            logServerDiagIfUnexpected("relay-tunnel.handleResponseFrame.L545", diagErr);
          }
        }
      } else if (frame.headers && typeof frame.headers === "object") {
        for (const [k, v] of Object.entries(frame.headers as Record<string, unknown>)) {
          if (!k || RES_STRIP_HEADERS.has(k.toLowerCase())) continue;
          if (Array.isArray(v)) {
            for (const item of v) {
              try {
                outHeaders.append(k, String(item));
              } catch (diagErr) {
                logServerDiagIfUnexpected("relay-tunnel.handleResponseFrame.L556", diagErr);
              }
            }
          } else if (v !== undefined && v !== null) {
            try {
              outHeaders.set(k, String(v));
            } catch (diagErr) {
              logServerDiagIfUnexpected("relay-tunnel.handleResponseFrame.L563", diagErr);
            }
          }
        }
      }
      const ct = (outHeaders.get("content-type") || "").toLowerCase();
      const baseCt = ct.split(";", 1)[0]!.trim();
      outHeaders.set("x-content-type-options", "nosniff");
      // The blind relay carries standalone JSON/API/SSE/media traffic (the mobile app loads Web UI from uiOrigin, not /api/relay/t/*).
      // Only skip forced sandboxing when the request actually arrived on the dedicated isolated relay host (MEMENTO_RELAY_PUBLIC_ORIGIN);
      // requests hitting the main Memento host remain strictly sandboxed so an anonymous tunnel can never steal localStorage.dr_token.
      if (!entry.isIsolatedOrigin && ACTIVE_SCRIPT_CONTENT_TYPES.has(baseCt)) {
        outHeaders.set("content-security-policy", "sandbox; default-src 'none'");
      }
      if (ct.includes("text/event-stream")) {
        outHeaders.set("cache-control", "no-cache, no-transform");
        outHeaders.set("x-accel-buffering", "no");
      }

      const bodyless = status === 204 || status === 304 || status === 205;
      if (bodyless) {
        entry.closed = true;
        this.pending.delete(reqId);
        entry.onCleanup();
        entry.resolveHead(new Response(null, { status, headers: outHeaders }));
        return;
      }

      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => {
          entry.controller = controller;
        },
        cancel: () => {
          if (entry.closed) return;
          entry.closed = true;
          this.pending.delete(reqId);
          entry.onCleanup();
          this.sendAbort(entry.tunnelId, entry.ownerPod, reqId);
        },
      });
      entry.resolveHead(new Response(stream, { status, headers: outHeaders }));
      return;
    }

    if (type === "res_chunk") {
      if (entry.closed || !entry.controller) return;
      const b64 = typeof frame.b64 === "string" ? frame.b64 : "";
      if (!b64) return;
      try {
        entry.controller.enqueue(new Uint8Array(Buffer.from(b64, "base64")));
      } catch (diagErr) {
        logServerDiagIfUnexpected("relay-tunnel.handleResponseFrame.L614", diagErr);
      }
      return;
    }

    if (type === "res_end") {
      if (entry.closed) return;
      entry.closed = true;
      clearTimeout(entry.headTimer);
      this.pending.delete(reqId);
      entry.onCleanup();
      if (!entry.settledHead) {
        entry.settledHead = true;
        entry.resolveHead(new Response(null, { status: 204 }));
      } else {
        try {
          entry.controller?.close();
        } catch (diagErr) {
          logServerDiagIfUnexpected("relay-tunnel.handleResponseFrame.L632", diagErr);
        }
      }
      return;
    }

    if (type === "res_error") {
      if (entry.closed) return;
      entry.closed = true;
      clearTimeout(entry.headTimer);
      this.pending.delete(reqId);
      entry.onCleanup();
      const status = Number(frame.status) >= 400 && Number(frame.status) <= 599 ? Number(frame.status) : 502;
      const message = String(frame.message || "Desktop relay error");
      if (!entry.settledHead) {
        entry.settledHead = true;
        entry.resolveHead(
          new Response(JSON.stringify({ detail: message, code: "relay_upstream_error" }), {
            status,
            headers: { "content-type": "application/json; charset=utf-8" },
          }),
        );
      } else {
        try {
          entry.controller?.error(new Error(message));
        } catch (diagErr) {
          logServerDiagIfUnexpected("relay-tunnel.handleResponseFrame.L658", diagErr);
        }
      }
    }
  }

  private sendAbort(tunnelId: string, ownerPod: string, reqId: string): void {
    if (ownerPod === this.cl.podId) {
      const conn = this.tunnels.get(tunnelId);
      if (conn) {
        conn.activeReqIds.delete(reqId);
        sendJson(conn.ws, { type: "req_abort", reqId });
      }
      return;
    }
    void this.cl.call(ownerPod, "relay.abort", { tunnelId, reqId }, 5000).catch((diagErr) => { logServerDiagIfUnexpected("relay-tunnel.sendAbort.L674", diagErr); });
  }

  /** Forward an incoming HTTP/SSE request to the connected desktop (local pod or peer replica). */
  async forwardHttp(
    tunnelId: string,
    req: Request,
    forwardPath: string,
    forwardOpts?: { peerAddress?: string | null; trustProxy?: boolean },
  ): Promise<Response> {
    if (!isValidTunnelId(tunnelId)) {
      return new Response(JSON.stringify({ detail: "Invalid tunnel ID", code: "invalid_tunnel" }), {
        status: 400,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }

    const localConn = this.tunnels.get(tunnelId);
    let ownerPod: string | null = localConn && localConn.ws.readyState === WebSocket.OPEN ? this.cl.podId : null;
    if (!ownerPod) {
      const remoteOwner = await this.cl.owner(`${RELAY_PREFIX}${tunnelId}`);
      if (remoteOwner && remoteOwner !== this.cl.podId) {
        ownerPod = remoteOwner;
      }
    }
    if (!ownerPod) {
      return new Response(
        JSON.stringify({ detail: "桌面端单机服务当前未在线，请确认电脑端 Memento 已启动并开启手机远程连接", code: "tunnel_offline" }),
        {
          status: 502,
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
        },
      );
    }

    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    let bodyBuf = Buffer.alloc(0);
    if (hasBody) {
      const bounded = await readBoundedBody(req, RELAY_MAX_REQ_BYTES);
      if (!bounded) {
        return new Response(JSON.stringify({ detail: "Request payload exceeds relay limit (16MB)", code: "payload_too_large" }), {
          status: 413,
          headers: { "content-type": "application/json; charset=utf-8" },
        });
      }
      bodyBuf = Buffer.from(bounded);
    }

    const fwdHeaders: Record<string, string> = {};
    req.headers.forEach((v, k) => {
      if (REQ_HOP_BY_HOP.has(k.toLowerCase())) return;
      fwdHeaders[k.toLowerCase()] = v;
    });

    const reqId = randomUUID().replaceAll("-", "");
    const targetOwner = ownerPod;
    const isIsolatedOrigin = Boolean(
      this.publicOriginHost &&
        requestIncomingHost(req, { peerAddress: forwardOpts?.peerAddress, trustProxy: forwardOpts?.trustProxy ?? this.trustProxy }) ===
          this.publicOriginHost,
    );

    return new Promise<Response>((resolve) => {
      const releaseSlot = () => {
        this.tunnels.get(tunnelId)?.activeReqIds.delete(reqId);
      };
      const onClientAbort = () => {
        const cur = this.pending.get(reqId);
        if (!cur || cur.kind !== "local" || cur.closed) return;
        cur.closed = true;
        clearTimeout(cur.headTimer);
        this.pending.delete(reqId);
        releaseSlot();
        try {
          cur.controller?.close();
        } catch (diagErr) {
          logServerDiagIfUnexpected("relay-tunnel.onClientAbort.L749", diagErr);
        }
        this.sendAbort(tunnelId, targetOwner, reqId);
        if (!cur.settledHead) {
          cur.settledHead = true;
          resolve(new Response(null, { status: 499 }));
        }
      };
      req.signal?.addEventListener("abort", onClientAbort, { once: true });

      const onCleanup = () => {
        req.signal?.removeEventListener("abort", onClientAbort);
      };

      const headTimer = setTimeout(() => {
        const cur = this.pending.get(reqId);
        if (!cur || cur.kind !== "local" || cur.settledHead) return;
        cur.settledHead = true;
        cur.closed = true;
        this.pending.delete(reqId);
        releaseSlot();
        onCleanup();
        this.sendAbort(tunnelId, targetOwner, reqId);
        resolve(
          new Response(JSON.stringify({ detail: "桌面端响应超时", code: "tunnel_timeout" }), {
            status: 504,
            headers: { "content-type": "application/json; charset=utf-8" },
          }),
        );
      }, RELAY_HEAD_TIMEOUT_MS);
      headTimer.unref?.();

      const entry: LocalPendingResponse = {
        kind: "local",
        tunnelId,
        ownerPod: targetOwner,
        isIsolatedOrigin,
        settledHead: false,
        closed: false,
        headTimer,
        resolveHead: resolve,
        controller: null,
        onCleanup,
      };
      this.pending.set(reqId, entry);

      const failEarly = (status: number, message: string, code: string) => {
        if (entry.settledHead) return;
        entry.settledHead = true;
        entry.closed = true;
        clearTimeout(headTimer);
        this.pending.delete(reqId);
        onCleanup();
        resolve(
          new Response(JSON.stringify({ detail: message, code }), {
            status,
            headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
          }),
        );
      };

      if (targetOwner === this.cl.podId) {
        const conn = this.tunnels.get(tunnelId);
        if (!conn || conn.ws.readyState !== WebSocket.OPEN) {
          failEarly(502, "桌面端单机服务当前未在线", "tunnel_offline");
          return;
        }
        if (conn.activeReqIds.size >= this.maxPendingPerTunnel) {
          failEarly(429, "当前隧道并发请求数过多，请稍后重试", "too_many_requests");
          return;
        }
        conn.activeReqIds.add(reqId);
        if (!sendJson(conn.ws, { type: "req_head", reqId, method: req.method, path: forwardPath, headers: fwdHeaders })) {
          conn.activeReqIds.delete(reqId);
          failEarly(502, "隧道连接已断开", "tunnel_offline");
          return;
        }
        for (let off = 0; off < bodyBuf.length; off += RELAY_CHUNK_BYTES) {
          const slice = bodyBuf.subarray(off, Math.min(off + RELAY_CHUNK_BYTES, bodyBuf.length));
          sendJson(conn.ws, { type: "req_chunk", reqId, b64: slice.toString("base64") });
        }
        sendJson(conn.ws, { type: "req_end", reqId });
        return;
      }

      // Cross-replica dispatch to ownerPod via Redis Cluster RPC
      void (async () => {
        try {
          const singleChunk = bodyBuf.length <= RELAY_CHUNK_BYTES;
          const openRes = (await this.cl.call(
            targetOwner,
            "relay.open",
            {
              tunnelId,
              reqId,
              replyPod: this.cl.podId,
              method: req.method,
              path: forwardPath,
              headers: fwdHeaders,
              bodyB64: singleChunk && bodyBuf.length > 0 ? bodyBuf.toString("base64") : "",
              done: singleChunk,
            },
            10_000,
          )) as { ok?: boolean; reason?: string; status?: number } | null;
          if (!openRes?.ok) {
            if (openRes?.reason === "too_many_requests" || openRes?.status === 429) {
              failEarly(429, "当前隧道并发请求数过多，请稍后重试", "too_many_requests");
              return;
            }
            failEarly(502, "桌面端单机服务当前未在线", "tunnel_offline");
            return;
          }
          if (!singleChunk) {
            for (let off = 0; off < bodyBuf.length; off += RELAY_CHUNK_BYTES) {
              const end = Math.min(off + RELAY_CHUNK_BYTES, bodyBuf.length);
              const slice = bodyBuf.subarray(off, end);
              const res = (await this.cl.call(
                targetOwner,
                "relay.chunk",
                { tunnelId, reqId, b64: slice.toString("base64"), done: end >= bodyBuf.length },
                10_000,
              )) as { ok?: boolean } | null;
              if (!res?.ok) {
                failEarly(502, "桌面端连接已中断", "tunnel_offline");
                return;
              }
            }
          }
        } catch {
          failEarly(502, "桌面端单机服务当前未在线", "tunnel_offline");
        }
      })();
    });
  }

  /** Attach WSS /api/relay/connect onto a Node HTTP server. */
  attachWebSocket(server: HttpServer): WebSocketServer {
    const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
    server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      const rawUrl = req.url || "/";
      const pathname = new URL(rawUrl, "http://localhost").pathname;
      if (pathname !== "/api/relay/connect") return;
      const clientIp = extractUpgradeIp(req, { trustProxy: this.trustProxy });
      if (!this.allowConnectFromIp(clientIp)) {
        try {
          socket.write("HTTP/1.1 429 Too Many Requests\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nToo many relay connect attempts");
        } catch (diagErr) {
          logServerDiagIfUnexpected("relay-tunnel.attachWebSocket.L896", diagErr);
        }
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        this.handleWsConnection(ws);
      });
    });
    return wss;
  }

  handleWsConnection(ws: WebSocket): void {
    let authedTunnelId: string | null = null;
    const authTimer = setTimeout(() => {
      if (!authedTunnelId) {
        try {
          ws.close(4003, "auth timeout");
        } catch (diagErr) {
          logServerDiagIfUnexpected("relay-tunnel.authTimer.L915", diagErr);
        }
      }
    }, RELAY_AUTH_TIMEOUT_MS);
    authTimer.unref?.();

    ws.on("pong", () => {
      if (authedTunnelId) {
        const conn = this.tunnels.get(authedTunnelId);
        if (conn && conn.ws === ws) conn.lastPongAt = Date.now();
      }
    });

    ws.on("message", (raw) => {
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8")) as Record<string, unknown>;
      } catch {
        return;
      }

      if (!authedTunnelId) {
        if (frame.type !== "auth" || typeof frame.secret !== "string" || frame.secret.trim().length < 32 || frame.secret.length > 256) {
          clearTimeout(authTimer);
          sendJson(ws, { type: "error", message: "invalid relay secret" });
          ws.close(4003, "invalid auth");
          return;
        }
        const secret = frame.secret.trim();
        clearTimeout(authTimer);
        void this.registerTunnel(secret, ws)
          .then((tunnelId) => {
            authedTunnelId = tunnelId;
            sendJson(ws, { type: "ready", tunnelId });
          })
          .catch((err) => {
            const msg = err instanceof RelayCapacityError ? "relay capacity reached" : "relay registration failed";
            sendJson(ws, { type: "error", message: msg });
            try {
              ws.close(4008, msg);
            } catch (diagErr) {
              logServerDiagIfUnexpected("relay-tunnel.handleWsConnection.L956", diagErr);
            }
          });
        return;
      }

      this.handleDesktopFrame(authedTunnelId, frame);
    });

    const cleanup = () => {
      clearTimeout(authTimer);
      if (authedTunnelId) {
        const id = authedTunnelId;
        authedTunnelId = null;
        void this.unregisterTunnel(id, ws);
      }
    };
    ws.on("close", cleanup);
    ws.on("error", cleanup);
  }

  close(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.connectAttemptsByIp.clear();
    for (const [tunnelId, conn] of [...this.tunnels.entries()]) {
      this.failActiveRequests(conn, 503, "Relay server shutting down");
      try {
        conn.ws.close(1001, "shutting down");
      } catch (diagErr) {
        logServerDiagIfUnexpected("relay-tunnel.close.L988", diagErr);
      }
      this.tunnels.delete(tunnelId);
      void this.cl.disown(`${RELAY_PREFIX}${tunnelId}`).catch((diagErr) => { logServerDiagIfUnexpected("relay-tunnel.close.L992", diagErr); });
    }
  }
}

export const relayTunnels = new RelayTunnelManager();
