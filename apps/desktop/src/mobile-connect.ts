// Standalone Desktop <-> Mobile Connection Manager:
//   1) Zero-restart LAN HTTP/SSE/WS forwarder (0.0.0.0:8772 -> 127.0.0.1:8770)
//   2) Automatic Tailscale Serve detection (with 30s TTL cache) & 1-click enable
//   3) Outbound stateless blind HTTPS reverse tunnel (WSS /api/relay/connect) for seamless 4G/5G access
//      with heartbeat liveness detection, incoming request caps, and WebSocket backpressure control.
import { extractApiErrorMessage } from "@memento/core";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import { homedir, hostname, networkInterfaces } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import WebSocket from "ws";
import { logDesktopDiagIfUnexpected } from "./diag-log";

const execFileAsync = promisify(execFile);

export const DEFAULT_UI_ORIGIN = "https://mem.ihasy.com";
export const DEFAULT_RELAY_SERVER_URL = "https://relay.ihasy.com";
const LEGACY_DEFAULT_RELAY_URL = "https://mem.ihasy.com";

/** Resolve the Web UI origin paired with a given relay server (dedicated relay.ihasy.com pairs with mem.ihasy.com UI). */
export function deriveUiOriginForRelay(relayServerUrl: string): string {
  const clean = relayServerUrl.trim().replace(/\/+$/, "");
  if (clean.toLowerCase() === DEFAULT_RELAY_SERVER_URL) return DEFAULT_UI_ORIGIN;
  return clean || DEFAULT_UI_ORIGIN;
}
/** Default LAN port avoids Docker standalone MEMENTO_HTTPS_PORT=8771 while remaining compatible with saved configs. */
export const DEFAULT_LAN_PORT = 8772;
const MAX_TUNNEL_REQ_BYTES = 16 * 1024 * 1024;
const RELAY_CHUNK_BYTES = 192 * 1024;
export const TAILSCALE_CACHE_TTL_MS = 30_000;
const DEFAULT_PING_INTERVAL_MS = 25_000;
const DEFAULT_PONG_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_INCOMING_REQS = 64;
const DEFAULT_INCOMING_REQ_TIMEOUT_MS = 60_000;
const DEFAULT_WS_HIGH_WATER_BYTES = 1024 * 1024;
const DEFAULT_WS_LOW_WATER_BYTES = 256 * 1024;
const DEFAULT_UPGRADE_TIMEOUT_MS = 10_000;

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export interface MobileConnectConfig {
  enabled: boolean;
  lanEnabled: boolean;
  relayEnabled: boolean;
  relayServerUrl: string;
  tunnelSecret: string;
  lanPort: number;
}

export interface TailscaleServeInfo {
  installed: boolean;
  running: boolean;
  dnsName: string | null;
  serveUrl: string | null;
}

export interface MobileConnectStatus {
  isStandalone: boolean;
  enabled: boolean;
  lanEnabled: boolean;
  lanRunning: boolean;
  lanPort: number | null;
  lanUrls: string[];
  relayEnabled: boolean;
  relayServerUrl: string;
  relayState: "off" | "connecting" | "connected" | "error";
  relayApiUrl: string | null;
  relayError: string | null;
  tailscale: TailscaleServeInfo;
  deviceName: string;
}

export interface MobileConnectUpdate {
  enabled?: boolean;
  lanEnabled?: boolean;
  relayEnabled?: boolean;
  relayServerUrl?: string;
}

export interface MobilePairResult {
  ok: boolean;
  pairUrl?: string;
  expiresIn?: number;
  status?: MobileConnectStatus;
  error?: string;
}

/** Deterministic tunnel ID derived from the desktop's local 256-bit secret (matches packages/server). */
export function deriveTunnelId(secret: string): string {
  const digest = createHash("sha256").update(`memento-relay-v1:${secret}`, "utf8").digest("base64url");
  return `t_${digest.slice(0, 22)}`;
}

function isPrivateLanIpv4(addr: string): boolean {
  if (addr.startsWith("192.168.")) return true;
  if (addr.startsWith("10.")) return true;
  const m = /^172\.(\d+)\./.exec(addr);
  if (m) {
    const second = Number(m[1]);
    return second >= 16 && second <= 31;
  }
  return false;
}

function isTailscaleCgnat(addr: string): boolean {
  const m = /^100\.(\d+)\./.exec(addr);
  if (!m) return false;
  const second = Number(m[1]);
  return second >= 64 && second <= 127;
}

/** List non-internal IPv4 LAN addresses, prioritizing RFC1918 home/office Wi-Fi addresses. */
export function listLanAddresses(): string[] {
  const ifaces = networkInterfaces();
  const preferred: string[] = [];
  const other: string[] = [];
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries) continue;
    // Skip virtual docker/bridge/tailscale/utun interfaces when real LAN exists
    const lowName = name.toLowerCase();
    const isVirtual = /^(utun|tun|tap|tailscale|docker|br-|veth|vbox|vmnet|awdl|llw|bridge)/.test(lowName);
    for (const ent of entries) {
      if (ent.family !== "IPv4" || ent.internal) continue;
      const ip = ent.address;
      if (!ip || ip.startsWith("169.254.") || isTailscaleCgnat(ip)) continue;
      if (!isVirtual && isPrivateLanIpv4(ip)) {
        preferred.push(ip);
      } else if (isPrivateLanIpv4(ip)) {
        other.push(ip);
      }
    }
  }
  return [...new Set([...preferred, ...other])];
}

function cleanDeviceName(): string {
  return hostname().replace(/\.local$/i, "").trim().slice(0, 40) || "Memento Desktop";
}

function findTailscaleBin(platform: NodeJS.Platform = process.platform): string[] {
  if (platform === "darwin") {
    return ["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale"];
  }
  if (platform === "win32") {
    return ["tailscale.exe", "C:\\Program Files\\Tailscale\\tailscale.exe", "C:\\Program Files (x86)\\Tailscale\\tailscale.exe"];
  }
  return ["tailscale", "/usr/bin/tailscale", "/usr/local/bin/tailscale"];
}

export type TailscaleRunner = (args: string[], timeoutMs?: number) => Promise<{ bin: string; stdout: string } | null>;

async function runTailscale(args: string[], timeoutMs = 3000): Promise<{ bin: string; stdout: string } | null> {
  for (const bin of findTailscaleBin()) {
    if (bin.includes("/") || bin.includes("\\")) {
      if (!existsSync(bin)) continue;
    }
    try {
      const { stdout } = await execFileAsync(bin, args, { timeout: timeoutMs, windowsHide: true });
      return { bin, stdout: stdout || "" };
    } catch (err) {
      logDesktopDiagIfUnexpected("mobile_connect.tailscale_probe", err, { bin });
    }
  }
  return null;
}

const tailscaleCache = new Map<number, { info: TailscaleServeInfo; expiresAt: number }>();

export function clearTailscaleCache(): void {
  tailscaleCache.clear();
}

/** Detect whether Tailscale is installed, logged in, and already serving the local Memento port (30s TTL cached). */
export async function detectTailscaleServe(
  localPort: number,
  opts: { force?: boolean; now?: () => number; runner?: TailscaleRunner; execBin?: (bin: string, args: string[], timeoutMs: number) => Promise<string> } = {},
): Promise<TailscaleServeInfo> {
  const nowFn = opts.now ?? Date.now;
  if (!opts.force) {
    const cached = tailscaleCache.get(localPort);
    if (cached && cached.expiresAt > nowFn()) {
      return cached.info;
    }
  }

  const runner = opts.runner ?? runTailscale;
  const stRes = await runner(["status", "--json"], 2500);
  if (!stRes) {
    const info: TailscaleServeInfo = { installed: false, running: false, dnsName: null, serveUrl: null };
    tailscaleCache.set(localPort, { info, expiresAt: nowFn() + TAILSCALE_CACHE_TTL_MS });
    return info;
  }
  let running = false;
  let dnsName: string | null = null;
  try {
    const parsed = JSON.parse(stRes.stdout) as { BackendState?: string; Self?: { DNSName?: string } };
    running = parsed.BackendState === "Running";
    const rawDns = (parsed.Self?.DNSName || "").replace(/\.+$/, "").trim();
    if (rawDns) dnsName = rawDns;
  } catch {
    const info: TailscaleServeInfo = { installed: true, running: false, dnsName: null, serveUrl: null };
    tailscaleCache.set(localPort, { info, expiresAt: nowFn() + TAILSCALE_CACHE_TTL_MS });
    return info;
  }

  let serveUrl: string | null = null;
  if (running && dnsName) {
    try {
      const raw = opts.execBin
        ? await opts.execBin(stRes.bin, ["serve", "status", "--json"], 2500)
        : (await execFileAsync(stRes.bin, ["serve", "status", "--json"], { timeout: 2500, windowsHide: true })).stdout || "";
      if (raw.includes(`:${localPort}`) && raw.includes(dnsName)) {
        serveUrl = `https://${dnsName}`;
      }
    } catch (err) {
      logDesktopDiagIfUnexpected("mobile_connect.tailscale_serve_status", err);
    }
  }
  const info: TailscaleServeInfo = { installed: true, running, dnsName, serveUrl };
  tailscaleCache.set(localPort, { info, expiresAt: nowFn() + TAILSCALE_CACHE_TTL_MS });
  return info;
}

/** Enable Tailscale Serve in the background to expose the local standalone port over private Tailnet HTTPS. */
export async function enableTailscaleServe(localPort: number): Promise<{ ok: boolean; serveUrl?: string; error?: string }> {
  const probe = await runTailscale(["status", "--json"], 2500);
  if (!probe) return { ok: false, error: "未检测到 Tailscale，请先安装并登录 Tailscale" };
  try {
    await execFileAsync(probe.bin, ["serve", "--bg", `http://127.0.0.1:${localPort}`], { timeout: 10_000, windowsHide: true });
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  clearTailscaleCache();
  const info = await detectTailscaleServe(localPort, { force: true });
  if (info.dnsName) {
    return { ok: true, serveUrl: info.serveUrl || `https://${info.dnsName}` };
  }
  return { ok: false, error: "Tailscale Serve 已执行，但未获取到 Tailnet 域名，请在 Tailscale 控制台开启 MagicDNS / HTTPS" };
}

/** Build a compact `memento://pair?v=1&...` deep link suitable for native iOS/Android Camera QR scanning. */
export function buildPairingUrl(opts: {
  code: string;
  deviceName?: string;
  lanUrl?: string | null;
  tsUrl?: string | null;
  relayApiUrl?: string | null;
  uiOrigin?: string | null;
}): string {
  const params = new URLSearchParams();
  params.set("v", "1");
  params.set("code", opts.code);
  if (opts.deviceName) params.set("name", opts.deviceName.slice(0, 40));
  if (opts.lanUrl) params.set("lan", opts.lanUrl.replace(/\/+$/, ""));
  if (opts.tsUrl) params.set("ts", opts.tsUrl.replace(/\/+$/, ""));
  if (opts.relayApiUrl) params.set("relay", opts.relayApiUrl.replace(/\/+$/, ""));
  if (opts.uiOrigin) params.set("ui", opts.uiOrigin.replace(/\/+$/, ""));
  return `memento://pair?${params.toString()}`;
}

export function extractOrigin(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.origin.toLowerCase();
  } catch {
    return null;
  }
}

export function isAllowedCorsOrigin(origin: string | undefined, extraAllowedOrigins?: Iterable<string>): boolean {
  if (!origin) return false;
  if (
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin) ||
    /^https?:\/\/(192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?$/i.test(origin) ||
    /^https?:\/\/[a-z0-9-]+\.local(:\d+)?$/i.test(origin) ||
    /^https:\/\/[a-z0-9.-]+\.ts\.net$/i.test(origin) ||
    /^https:\/\/mem\.ihasy\.com$/i.test(origin)
  ) {
    return true;
  }
  if (extraAllowedOrigins) {
    const normalized = extractOrigin(origin);
    if (!normalized) return false;
    for (const candidate of extraAllowedOrigins) {
      const allowed = extractOrigin(candidate);
      if (allowed && allowed === normalized) return true;
    }
  }
  return false;
}

export interface LanForwarderOptions {
  allowedOrigins?: string[];
  upgradeTimeoutMs?: number;
}

/**
 * Lightweight zero-restart LAN forwarder (0.0.0.0:8772 -> 127.0.0.1:8770).
 * Keeps 127.0.0.1:8770 loopback-only when disabled and avoids restarting embedded Postgres/Next.js.
 */
export class LanForwarder {
  private server: http.Server | null = null;
  private listenPort: number | null = null;
  private targetPort = 8770;
  private allowedOrigins = new Set<string>();
  private upgradeTimeoutMs = DEFAULT_UPGRADE_TIMEOUT_MS;

  get running(): boolean {
    return Boolean(this.server?.listening && this.listenPort);
  }

  get port(): number | null {
    return this.listenPort;
  }

  setAllowedOrigins(origins: Iterable<string>): void {
    this.allowedOrigins.clear();
    for (const o of origins) {
      const normalized = extractOrigin(o);
      if (normalized) this.allowedOrigins.add(normalized);
    }
  }

  async start(targetLocalUrl: string, preferredPort = DEFAULT_LAN_PORT, opts: LanForwarderOptions = {}): Promise<number> {
    const parsed = new URL(targetLocalUrl);
    this.targetPort = Number(parsed.port) || (parsed.protocol === "https:" ? 443 : 80);
    if (opts.allowedOrigins) this.setAllowedOrigins(opts.allowedOrigins);
    if (opts.upgradeTimeoutMs) this.upgradeTimeoutMs = opts.upgradeTimeoutMs;
    if (this.server?.listening && this.listenPort) return this.listenPort;

    const srv = http.createServer((req, res) => {
      const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
      const allowOrigin = isAllowedCorsOrigin(origin, this.allowedOrigins) ? origin! : undefined;

      if (req.method === "OPTIONS" && allowOrigin) {
        res.writeHead(204, {
          "access-control-allow-origin": allowOrigin,
          "access-control-allow-credentials": "true",
          "access-control-allow-methods": "GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS",
          "access-control-allow-headers": String(req.headers["access-control-request-headers"] || "Authorization,Content-Type,Accept"),
          "access-control-max-age": "600",
          vary: "Origin",
        });
        res.end();
        return;
      }

      const fwdHeaders: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(req.headers)) {
        const low = k.toLowerCase();
        if (low === "host" || low === "origin" || HOP_BY_HOP.has(low)) continue;
        fwdHeaders[k] = v;
      }
      fwdHeaders.host = `127.0.0.1:${this.targetPort}`;
      const remoteAddr = req.socket.remoteAddress?.replace(/^::ffff:/, "") || "";
      const prevXff = typeof req.headers["x-forwarded-for"] === "string" ? req.headers["x-forwarded-for"].trim() : "";
      if (remoteAddr) {
        fwdHeaders["x-forwarded-for"] = prevXff ? `${prevXff}, ${remoteAddr}` : remoteAddr;
      }
      fwdHeaders["x-forwarded-proto"] = "http";
      if (typeof req.headers.host === "string" && req.headers.host) {
        fwdHeaders["x-forwarded-host"] = req.headers.host;
      }

      const upReq = http.request(
        {
          hostname: "127.0.0.1",
          port: this.targetPort,
          method: req.method,
          path: req.url || "/",
          headers: fwdHeaders,
        },
        (upRes) => {
          const outHeaders: http.OutgoingHttpHeaders = {};
          for (const [k, v] of Object.entries(upRes.headers)) {
            const low = k.toLowerCase();
            if (HOP_BY_HOP.has(low)) continue;
            if (allowOrigin && low.startsWith("access-control-")) continue;
            outHeaders[k] = v;
          }
          if (allowOrigin) {
            outHeaders["access-control-allow-origin"] = allowOrigin;
            outHeaders["access-control-allow-credentials"] = "true";
            outHeaders["vary"] = "Origin";
          }
          res.writeHead(upRes.statusCode ?? 502, outHeaders);
          upRes.pipe(res);
        },
      );

      upReq.on("error", (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
        }
        if (!res.writableEnded) {
          res.end(JSON.stringify({ detail: `Local server unreachable: ${err.message}` }));
        }
      });
      // Use res.on("close") instead of deprecated req.on("aborted") so mid-stream SSE disconnects abort upstream reliably.
      res.on("close", () => {
        if (!res.writableEnded) {
          upReq.destroy();
        }
      });
      req.pipe(upReq);
    });

    // Forward WebSocket upgrades transparently to 127.0.0.1:<targetPort> after origin validation + connect timeout
    srv.on("upgrade", (req, socket, head) => {
      const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
      if (origin && !isAllowedCorsOrigin(origin, this.allowedOrigins)) {
        try {
          socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        } catch (writeErr) {
          logDesktopDiagIfUnexpected("mobile_connect.lan_ws_reject_write", writeErr);
        }
        socket.destroy();
        return;
      }

      let connected = false;
      const upstream = net.connect(this.targetPort, "127.0.0.1", () => {
        connected = true;
        clearTimeout(connectTimer);
        const headerLines: string[] = [`${req.method || "GET"} ${req.url || "/"} HTTP/1.1`];
        let origHost = "";
        let prevXff = "";
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          const k = req.rawHeaders[i]!;
          const v = req.rawHeaders[i + 1] ?? "";
          const low = k.toLowerCase();
          if (low === "host") {
            origHost = v;
            continue;
          }
          if (low === "x-forwarded-for") {
            prevXff = v;
            continue;
          }
          if (low === "x-forwarded-proto" || low === "x-forwarded-host") {
            continue;
          }
          headerLines.push(`${k}: ${v}`);
        }
        const remoteAddr = req.socket.remoteAddress?.replace(/^::ffff:/, "") || "";
        if (remoteAddr) {
          headerLines.push(`X-Forwarded-For: ${prevXff ? `${prevXff}, ${remoteAddr}` : remoteAddr}`);
        }
        headerLines.push("X-Forwarded-Proto: http");
        if (origHost) {
          headerLines.push(`X-Forwarded-Host: ${origHost}`);
        }
        headerLines.push(`Host: 127.0.0.1:${this.targetPort}`, "", "");
        upstream.write(headerLines.join("\r\n"));
        if (head.length > 0) upstream.write(head);
        socket.pipe(upstream).pipe(socket);
      });

      const connectTimer = setTimeout(() => {
        if (connected) return;
        upstream.destroy();
        try {
          socket.write("HTTP/1.1 504 Gateway Timeout\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        } catch (writeErr) {
          logDesktopDiagIfUnexpected("mobile_connect.lan_ws_timeout_write", writeErr);
        }
        socket.destroy();
      }, this.upgradeTimeoutMs);
      connectTimer.unref?.();

      upstream.on("error", () => {
        clearTimeout(connectTimer);
        socket.destroy();
      });
      upstream.on("close", () => {
        clearTimeout(connectTimer);
        if (!socket.destroyed) socket.destroy();
      });
      socket.on("error", () => {
        clearTimeout(connectTimer);
        upstream.destroy();
      });
      socket.on("close", () => {
        clearTimeout(connectTimer);
        if (!upstream.destroyed) upstream.destroy();
      });
    });

    const listenOn = (port: number) =>
      new Promise<number | null>((resolve) => {
        const onErr = () => {
          srv.removeListener("listening", onOk);
          resolve(null);
        };
        const onOk = () => {
          srv.removeListener("error", onErr);
          const addr = srv.address();
          resolve(typeof addr === "object" && addr ? addr.port : port);
        };
        srv.once("error", onErr);
        srv.once("listening", onOk);
        srv.listen(port, "0.0.0.0");
      });

    const bound = (await listenOn(preferredPort)) ?? (await listenOn(0));
    if (!bound) {
      srv.close();
      throw new Error("无法绑定局域网端口");
    }
    this.server = srv;
    this.listenPort = bound;
    return bound;
  }

  async stop(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.listenPort = null;
    if (!srv) return;
    // Force-close active SSE / keep-alive connections so desktop shutdown never hangs waiting on open streams.
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
      srv.closeAllConnections?.();
    });
  }
}

interface IncomingTunnelReq {
  method: string;
  path: string;
  headers: Record<string, string>;
  chunks: Buffer[];
  totalBytes: number;
  aborted: boolean;
  createdAt: number;
}

export interface RelayTunnelOptions {
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
  maxIncomingRequests?: number;
  incomingReqTimeoutMs?: number;
  backpressureHighWaterBytes?: number;
  backpressureLowWaterBytes?: number;
}

/**
 * Outbound WSS blind relay client: connects from desktop -> relay server (/api/relay/connect)
 * and streams multiplexed HTTP + SSE requests straight to http://127.0.0.1:<localPort>.
 */
export class RelayTunnelClient {
  private ws: WebSocket | null = null;
  private state: "off" | "connecting" | "connected" | "error" = "off";
  private lastError: string | null = null;
  private tunnelId: string | null = null;
  private stopped = true;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private lastPongAt = 0;
  private backoffMs = 1000;
  private readonly incoming = new Map<string, IncomingTunnelReq>();
  private readonly activeUpstreams = new Map<string, { abort: () => void }>();
  private readyWaiters: Array<(ok: boolean) => void> = [];

  private readonly pingIntervalMs: number;
  private readonly pongTimeoutMs: number;
  private readonly maxIncomingRequests: number;
  private readonly incomingReqTimeoutMs: number;
  private readonly backpressureHighWaterBytes: number;
  private readonly backpressureLowWaterBytes: number;

  constructor(
    private relayServerUrl: string,
    private readonly secret: string,
    private targetLocalUrl: string,
    opts: RelayTunnelOptions = {},
  ) {
    this.tunnelId = deriveTunnelId(secret);
    this.pingIntervalMs = opts.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
    this.pongTimeoutMs = opts.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS;
    this.maxIncomingRequests = opts.maxIncomingRequests ?? DEFAULT_MAX_INCOMING_REQS;
    this.incomingReqTimeoutMs = opts.incomingReqTimeoutMs ?? DEFAULT_INCOMING_REQ_TIMEOUT_MS;
    this.backpressureHighWaterBytes = opts.backpressureHighWaterBytes ?? DEFAULT_WS_HIGH_WATER_BYTES;
    this.backpressureLowWaterBytes = opts.backpressureLowWaterBytes ?? DEFAULT_WS_LOW_WATER_BYTES;
  }

  get status() {
    return {
      state: this.state,
      tunnelId: this.tunnelId,
      error: this.lastError,
      relayApiUrl: this.tunnelId ? `${this.relayServerUrl.replace(/\/+$/, "")}/api/relay/t/${this.tunnelId}` : null,
    };
  }

  start(relayServerUrl?: string, targetLocalUrl?: string): void {
    if (relayServerUrl) this.relayServerUrl = relayServerUrl.replace(/\/+$/, "");
    if (targetLocalUrl) this.targetLocalUrl = targetLocalUrl.replace(/\/+$/, "");
    if (!this.stopped && this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this.stopped = false;
    this.backoffMs = 1000;
    this.connect();
  }

  waitUntilReady(timeoutMs = 3000): Promise<boolean> {
    if (this.state === "connected") return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => done(this.state === "connected"), timeoutMs);
      timer.unref?.();
      this.readyWaiters.push(done);
    });
  }

  private notifyReady(ok: boolean): void {
    const waiters = this.readyWaiters.splice(0, this.readyWaiters.length);
    for (const fn of waiters) fn(ok);
  }

  stop(): void {
    this.stopped = true;
    this.state = "off";
    this.lastError = null;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.incoming.clear();
    for (const up of this.activeUpstreams.values()) up.abort();
    this.activeUpstreams.clear();
    if (this.ws) {
      try {
        this.ws.close(1000, "client stop");
      } catch (closeErr) {
        logDesktopDiagIfUnexpected("mobile_connect.relay_ws_close", closeErr);
      }
      this.ws = null;
    }
    this.notifyReady(false);
  }

  private wsEndpoint(): string {
    const base = this.relayServerUrl.replace(/\/+$/, "");
    const wsBase = base.replace(/^https:\/\//i, "wss://").replace(/^http:\/\//i, "ws://");
    return `${wsBase}/api/relay/connect`;
  }

  private sendJson(msg: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify(msg));
    } catch (sendErr) {
      logDesktopDiagIfUnexpected("mobile_connect.relay_ws_send", sendErr);
    }
  }

  private pruneExpiredIncoming(now = Date.now()): void {
    for (const [reqId, rec] of this.incoming.entries()) {
      if (now - rec.createdAt > this.incomingReqTimeoutMs) {
        this.incoming.delete(reqId);
        this.sendJson({ type: "res_error", reqId, status: 408, message: "Request body timeout" });
      }
    }
  }

  private connect(): void {
    if (this.stopped) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.state = "connecting";
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.wsEndpoint(), { handshakeTimeout: 10_000 });
    } catch (err) {
      this.state = "error";
      this.lastError = err instanceof Error ? err.message : String(err);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    const onDisconnect = (errMsg?: string) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      this.incoming.clear();
      for (const up of this.activeUpstreams.values()) up.abort();
      this.activeUpstreams.clear();
      if (!this.stopped) {
        this.state = "error";
        if (errMsg) this.lastError = errMsg;
        this.scheduleReconnect();
      }
    };

    ws.on("open", () => {
      if (this.ws !== ws) return;
      this.lastPongAt = Date.now();
      this.sendJson({ type: "auth", secret: this.secret });
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (this.ws !== ws) return;
        this.pruneExpiredIncoming();
        if (Date.now() - this.lastPongAt > this.pongTimeoutMs) {
          this.lastError = "隧道心跳超时，正在重连…";
          try {
            ws.terminate();
          } catch (termErr) {
            logDesktopDiagIfUnexpected("mobile_connect.relay_ws_terminate", termErr);
          }
          onDisconnect(this.lastError);
          return;
        }
        if (ws.readyState === WebSocket.OPEN) {
          this.sendJson({ type: "ping" });
        }
      }, this.pingIntervalMs);
      this.pingTimer.unref?.();
    });

    ws.on("pong", () => {
      if (this.ws === ws) this.lastPongAt = Date.now();
    });

    ws.on("message", (raw) => {
      if (this.ws !== ws) return;
      this.lastPongAt = Date.now();
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8")) as Record<string, unknown>;
      } catch {
        return;
      }
      const type = String(frame.type ?? "");
      if (type === "ready") {
        this.state = "connected";
        this.lastError = null;
        this.backoffMs = 1000;
        if (typeof frame.tunnelId === "string") this.tunnelId = frame.tunnelId;
        this.notifyReady(true);
        return;
      }
      if (type === "pong") {
        this.lastPongAt = Date.now();
        return;
      }
      if (type === "ping") {
        this.sendJson({ type: "pong" });
        return;
      }
      if (type === "error") {
        this.state = "error";
        this.lastError = String(frame.message || "relay error");
        return;
      }
      if (type === "req_head") {
        const reqId = String(frame.reqId ?? "");
        if (!reqId) return;
        this.pruneExpiredIncoming();
        if (this.incoming.size >= this.maxIncomingRequests && !this.incoming.has(reqId)) {
          this.sendJson({ type: "res_error", reqId, status: 503, message: "Too many concurrent requests" });
          return;
        }
        const headers = (frame.headers && typeof frame.headers === "object" ? frame.headers : {}) as Record<string, string>;
        this.incoming.set(reqId, {
          method: String(frame.method || "GET"),
          path: String(frame.path || "/"),
          headers,
          chunks: [],
          totalBytes: 0,
          aborted: false,
          createdAt: Date.now(),
        });
        return;
      }
      if (type === "req_chunk") {
        const reqId = String(frame.reqId ?? "");
        const rec = this.incoming.get(reqId);
        if (!rec || rec.aborted) return;
        const buf = Buffer.from(String(frame.b64 || ""), "base64");
        rec.totalBytes += buf.length;
        if (rec.totalBytes > MAX_TUNNEL_REQ_BYTES) {
          rec.aborted = true;
          this.incoming.delete(reqId);
          this.sendJson({ type: "res_error", reqId, status: 413, message: "Request too large" });
          return;
        }
        rec.chunks.push(buf);
        return;
      }
      if (type === "req_end") {
        const reqId = String(frame.reqId ?? "");
        const rec = this.incoming.get(reqId);
        this.incoming.delete(reqId);
        if (!rec || rec.aborted) return;
        this.dispatchLocalRequest(reqId, rec);
        return;
      }
      if (type === "req_abort") {
        const reqId = String(frame.reqId ?? "");
        this.incoming.delete(reqId);
        const up = this.activeUpstreams.get(reqId);
        if (up) {
          this.activeUpstreams.delete(reqId);
          up.abort();
        }
      }
    });

    ws.on("error", (err) => {
      this.lastError = err.message || "隧道连接错误";
      onDisconnect(this.lastError);
    });
    ws.on("close", (_code, reasonBuf) => {
      const reason = reasonBuf?.toString("utf8") || "";
      onDisconnect(reason || this.lastError || "隧道连接已断开，正在重连…");
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, 30_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private dispatchLocalRequest(reqId: string, rec: IncomingTunnelReq): void {
    let target: URL;
    try {
      const sub = rec.path.startsWith("/") ? rec.path : `/${rec.path}`;
      target = new URL(sub, this.targetLocalUrl);
    } catch {
      this.sendJson({ type: "res_error", reqId, status: 400, message: "Invalid path" });
      return;
    }

    const body = rec.chunks.length ? Buffer.concat(rec.chunks) : null;
    const headers: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(rec.headers)) {
      const low = k.toLowerCase();
      // Strip origin & hop-by-hop headers so local loopback CORS never rejects valid relayed calls.
      if (low === "host" || low === "origin" || low === "content-length" || low === "accept-encoding" || HOP_BY_HOP.has(low)) {
        continue;
      }
      headers[k] = v;
    }
    headers.host = target.host;
    // Request uncompressed body from localhost so chunks stream cleanly without double-compression.
    headers["accept-encoding"] = "identity";
    if (body && body.length > 0) {
      headers["content-length"] = String(body.length);
    }

    let finished = false;
    let drainTimer: NodeJS.Timeout | null = null;
    const clearDrainTimer = () => {
      if (drainTimer) {
        clearInterval(drainTimer);
        drainTimer = null;
      }
    };

    const upReq = http.request(
      {
        hostname: target.hostname,
        port: Number(target.port) || 80,
        method: rec.method,
        path: `${target.pathname}${target.search}`,
        headers,
      },
      (upRes) => {
        const resHeaders: Array<[string, string]> = [];
        for (const [k, v] of Object.entries(upRes.headers)) {
          if (!v || HOP_BY_HOP.has(k.toLowerCase())) continue;
          if (Array.isArray(v)) {
            for (const item of v) resHeaders.push([k, item]);
          } else {
            resHeaders.push([k, v]);
          }
        }
        this.sendJson({
          type: "res_head",
          reqId,
          status: upRes.statusCode ?? 502,
          headers: resHeaders,
        });

        upRes.on("data", (chunk: Buffer) => {
          if (finished) return;
          for (let off = 0; off < chunk.length; off += RELAY_CHUNK_BYTES) {
            const slice = chunk.subarray(off, Math.min(off + RELAY_CHUNK_BYTES, chunk.length));
            this.sendJson({ type: "res_chunk", reqId, b64: slice.toString("base64") });
          }
          // Apply stream backpressure when the outbound WebSocket send buffer exceeds high-water mark.
          if (!finished && this.ws && this.ws.bufferedAmount > this.backpressureHighWaterBytes && !drainTimer) {
            upRes.pause();
            drainTimer = setInterval(() => {
              if (finished || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
                clearDrainTimer();
                return;
              }
              if (this.ws.bufferedAmount <= this.backpressureLowWaterBytes) {
                clearDrainTimer();
                upRes.resume();
              }
            }, 15);
            drainTimer.unref?.();
          }
        });
        upRes.on("end", () => {
          clearDrainTimer();
          if (finished) return;
          finished = true;
          this.activeUpstreams.delete(reqId);
          this.sendJson({ type: "res_end", reqId });
        });
        upRes.on("error", (err) => {
          clearDrainTimer();
          if (finished) return;
          finished = true;
          this.activeUpstreams.delete(reqId);
          this.sendJson({ type: "res_error", reqId, status: 502, message: err.message });
        });
      },
    );

    this.activeUpstreams.set(reqId, {
      abort: () => {
        finished = true;
        clearDrainTimer();
        try {
          upReq.destroy();
        } catch (abortErr) {
          logDesktopDiagIfUnexpected("mobile_connect.relay_upstream_abort", abortErr);
        }
      },
    });

    upReq.on("error", (err) => {
      clearDrainTimer();
      if (finished) return;
      finished = true;
      this.activeUpstreams.delete(reqId);
      this.sendJson({ type: "res_error", reqId, status: 502, message: `本机服务未就绪：${err.message}` });
    });

    if (body && body.length > 0) upReq.write(body);
    upReq.end();
  }
}

export class MobileConnectManager {
  private readonly configPath: string;
  private cfg: MobileConnectConfig;
  private readonly lan = new LanForwarder();
  private relay: RelayTunnelClient | null = null;
  private targetLocalUrl: string | null = null;

  constructor(private readonly dataDir = join(homedir(), ".memento", "server-data")) {
    this.configPath = join(this.dataDir, "mobile-connect.json");
    this.cfg = this.loadConfig();
  }

  get config(): MobileConnectConfig {
    return { ...this.cfg };
  }

  private loadConfig(): MobileConnectConfig {
    const fallback: MobileConnectConfig = {
      enabled: false,
      lanEnabled: true,
      relayEnabled: true,
      relayServerUrl: DEFAULT_RELAY_SERVER_URL,
      tunnelSecret: randomBytes(32).toString("hex"),
      lanPort: DEFAULT_LAN_PORT,
    };
    if (!existsSync(this.configPath)) return fallback;
    try {
      const parsed = JSON.parse(readFileSync(this.configPath, "utf8")) as Partial<MobileConnectConfig>;
      const rawRelay =
        typeof parsed.relayServerUrl === "string" && /^https?:\/\//i.test(parsed.relayServerUrl.trim())
          ? parsed.relayServerUrl.trim().replace(/\/+$/, "")
          : DEFAULT_RELAY_SERVER_URL;
      const relayServerUrl = rawRelay.toLowerCase() === LEGACY_DEFAULT_RELAY_URL ? DEFAULT_RELAY_SERVER_URL : rawRelay;
      return {
        enabled: parsed.enabled === true,
        lanEnabled: parsed.lanEnabled !== false,
        relayEnabled: parsed.relayEnabled !== false,
        relayServerUrl,
        tunnelSecret:
          typeof parsed.tunnelSecret === "string" && parsed.tunnelSecret.trim().length >= 32
            ? parsed.tunnelSecret.trim()
            : fallback.tunnelSecret,
        lanPort: typeof parsed.lanPort === "number" && parsed.lanPort >= 1024 && parsed.lanPort <= 65535 ? parsed.lanPort : DEFAULT_LAN_PORT,
      };
    } catch {
      return fallback;
    }
  }

  private saveConfig(): void {
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    writeFileSync(this.configPath, JSON.stringify(this.cfg, null, 2) + "\n", { mode: 0o600 });
    try {
      chmodSync(this.configPath, 0o600);
    } catch (err) {
      logDesktopDiagIfUnexpected("mobile_connect.chmod_config", err, undefined, { extraExpectedCodes: ["EPERM", "ENOSYS"] });
    }
  }

  private dynamicAllowedOrigins(): string[] {
    const origins = new Set<string>();
    const relayOrigin = extractOrigin(this.cfg.relayServerUrl);
    if (relayOrigin) origins.add(relayOrigin);
    const uiOrigin = extractOrigin(deriveUiOriginForRelay(this.cfg.relayServerUrl));
    if (uiOrigin) origins.add(uiOrigin);
    return [...origins];
  }

  async syncRuntime(targetLocalUrl: string): Promise<void> {
    this.targetLocalUrl = targetLocalUrl.replace(/\/+$/, "");
    if (!this.cfg.enabled) {
      await this.stop();
      return;
    }

    const allowedOrigins = this.dynamicAllowedOrigins();
    this.lan.setAllowedOrigins(allowedOrigins);

    if (this.cfg.lanEnabled) {
      if (!this.lan.running) {
        await this.lan.start(this.targetLocalUrl, this.cfg.lanPort, { allowedOrigins });
      }
    } else {
      await this.lan.stop();
    }

    if (this.cfg.relayEnabled) {
      if (!this.relay) {
        this.relay = new RelayTunnelClient(this.cfg.relayServerUrl, this.cfg.tunnelSecret, this.targetLocalUrl);
      }
      this.relay.start(this.cfg.relayServerUrl, this.targetLocalUrl);
    } else if (this.relay) {
      this.relay.stop();
      this.relay = null;
    }
  }

  async startIfEnabled(targetLocalUrl: string): Promise<void> {
    this.targetLocalUrl = targetLocalUrl.replace(/\/+$/, "");
    if (this.cfg.enabled) {
      await this.syncRuntime(this.targetLocalUrl);
    }
  }

  async update(patch: MobileConnectUpdate, targetLocalUrl: string): Promise<MobileConnectStatus> {
    const relayChanged =
      typeof patch.relayServerUrl === "string" &&
      /^https?:\/\//i.test(patch.relayServerUrl.trim()) &&
      patch.relayServerUrl.trim().replace(/\/+$/, "") !== this.cfg.relayServerUrl;

    if (typeof patch.enabled === "boolean") this.cfg.enabled = patch.enabled;
    if (typeof patch.lanEnabled === "boolean") this.cfg.lanEnabled = patch.lanEnabled;
    if (typeof patch.relayEnabled === "boolean") this.cfg.relayEnabled = patch.relayEnabled;
    if (typeof patch.relayServerUrl === "string" && /^https?:\/\//i.test(patch.relayServerUrl.trim())) {
      this.cfg.relayServerUrl = patch.relayServerUrl.trim().replace(/\/+$/, "");
    }
    this.saveConfig();

    if (relayChanged && this.relay) {
      this.relay.stop();
      this.relay = null;
    }
    await this.syncRuntime(targetLocalUrl);
    return this.status(true, targetLocalUrl);
  }

  async stop(): Promise<void> {
    if (this.relay) {
      this.relay.stop();
      this.relay = null;
    }
    await this.lan.stop();
  }

  async status(isStandalone: boolean, targetLocalUrl: string): Promise<MobileConnectStatus> {
    const parsedPort = Number(new URL(targetLocalUrl).port) || 8770;
    const lanPort = this.lan.port;
    const lanIps = listLanAddresses();
    const lanUrls = lanPort ? lanIps.map((ip) => `http://${ip}:${lanPort}`) : [];
    const relaySt = this.relay?.status;
    const tailscale = isStandalone ? await detectTailscaleServe(parsedPort) : { installed: false, running: false, dnsName: null, serveUrl: null };
    const tunnelId = deriveTunnelId(this.cfg.tunnelSecret);
    return {
      isStandalone,
      enabled: this.cfg.enabled,
      lanEnabled: this.cfg.lanEnabled,
      lanRunning: this.lan.running,
      lanPort,
      lanUrls,
      relayEnabled: this.cfg.relayEnabled,
      relayServerUrl: this.cfg.relayServerUrl,
      relayState: this.cfg.enabled && this.cfg.relayEnabled ? (relaySt?.state ?? "connecting") : "off",
      relayApiUrl: this.cfg.enabled && this.cfg.relayEnabled ? `${this.cfg.relayServerUrl}/api/relay/t/${tunnelId}` : null,
      relayError: relaySt?.error ?? null,
      tailscale,
      deviceName: cleanDeviceName(),
    };
  }

  async enableTailscale(targetLocalUrl: string): Promise<{ ok: boolean; status: MobileConnectStatus; error?: string }> {
    const parsedPort = Number(new URL(targetLocalUrl).port) || 8770;
    const res = await enableTailscaleServe(parsedPort);
    const st = await this.status(true, targetLocalUrl);
    return { ok: res.ok, status: st, error: res.error };
  }

  /**
   * One-click pairing flow: ensures mobile access is enabled (LAN + stateless Relay),
   * mints a 90s single-use pairing code on the local standalone server, and builds `memento://pair?...`.
   */
  async createPairing(targetLocalUrl: string, localJwt: string): Promise<MobilePairResult> {
    const base = targetLocalUrl.replace(/\/+$/, "");
    if (!this.cfg.enabled) {
      this.cfg.enabled = true;
      this.saveConfig();
    }
    await this.syncRuntime(base);
    if (this.cfg.relayEnabled && this.relay) {
      await this.relay.waitUntilReady(2500);
    }

    try {
      const res = await fetch(`${base}/api/auth/pair/create`, {
        method: "POST",
        headers: { Authorization: `Bearer ${localJwt}` },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) {
        const txt = await res.text().catch(() => "");
        let parsedErr: unknown = txt;
        try {
          parsedErr = txt ? JSON.parse(txt) : null;
        } catch (parseErr) {
          logDesktopDiagIfUnexpected("mobile_connect.pair_error_parse", parseErr, undefined, { ignoreSyntaxError: true });
        }
        const detail = extractApiErrorMessage(parsedErr, "");
        return {
          ok: false,
          status: await this.status(true, base),
          error:
            res.status === 401
              ? "请先在桌面端登录本机单机账号后再生成配对二维码"
              : `生成配对码失败（HTTP ${res.status}）${detail ? `：${detail.slice(0, 120)}` : ""}`,
        };
      }
      const body = (await res.json()) as { code?: string; expires_in?: number };
      if (!body.code) {
        return { ok: false, status: await this.status(true, base), error: "本机服务未返回配对码" };
      }
      const st = await this.status(true, base);
      const pairUrl = buildPairingUrl({
        code: body.code,
        deviceName: st.deviceName,
        lanUrl: st.lanUrls[0] ?? null,
        tsUrl: st.tailscale.serveUrl,
        relayApiUrl: st.relayApiUrl,
        uiOrigin: st.relayApiUrl ? deriveUiOriginForRelay(st.relayServerUrl) : null,
      });
      return {
        ok: true,
        pairUrl,
        expiresIn: body.expires_in ?? 90,
        status: st,
      };
    } catch (err) {
      return {
        ok: false,
        status: await this.status(true, base),
        error: err instanceof Error ? err.message : "连接本机服务失败",
      };
    }
  }
}
