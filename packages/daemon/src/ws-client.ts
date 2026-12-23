import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { open, rename, rm, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

import WebSocket from "ws";

import { AgentLogins, LOGIN_AGENTS, type LoginAgent } from "./agent-login.js";
import { probeCapabilities } from "./capabilities.js";
import { homeDir, type CollectorConfig } from "./config.js";
import { logDaemonDiagIfUnexpected } from "./diag-log.js";
import { deviceFilePath } from "./file-path.js";
import { createDirectory, listDirectories } from "./fs-browse.js";
import { executionEnvironment, resetExecutionEnvironmentCache } from "./exec-env.js";
import { deliverGitChanges, getGitDiff, restoreGitCheckpoint } from "./git-checkpoint.js";
import { TaskWorktree } from "./worktree.js";
import { P2PHost } from "./p2p.js";
import { probeAllQuotas, type DeviceQuotasReport } from "./quotas.js";
import { hostFetch, streamHostDownload, type ServerRoute } from "./server-route.js";
import { exportClaudeSession, exportCodexSession, exportWorkbuddySession, renameLocalSession } from "./session-sync.js";
import { cancelSourceExec, commitOnSource, execOnSource, execStatus, noteExecState, readOnSource, sourceCommandsActive, writeOnSource } from "./source-exec.js";
import { computeBackoffWithJitter, parseTaskDispatch, TaskRunner } from "./task-runner.js";
import { applyWorkspaceRequest, exportWorkspace, WorkspaceError } from "./workspace.js";
import { flushPendingPatches, type Relay } from "./workspace-sync.js";
import { assertNotSensitivePath, assertPathAllowed, managedPolicy, pathAllowed, taskRefusal } from "./managed-policy.js";
import { TerminalManager } from "./terminal.js";
import { fetchLocal, listeningPorts, type PreviewRequest } from "./preview.js";

type Log = (message: string) => void;

const PING_MS = 25_000;
/** Terminate a zombie WebSocket when no server frame or pong arrives within this window. */
const PONG_STALE_MS = 55_000;
/** Force-terminate an old WebSocket if its close handshake stalls during reroute. */
const REROUTE_CLOSE_GRACE_MS = 3_000;
/** How long an explicit probe waits for server activity before force-reconnecting. */
const PROBE_TIMEOUT_MS = 4_000;
/** Re-probe and report quotas every 12 pings (~5 minutes). */
const QUOTA_EVERY_PINGS = 12;
/** Trailing debounce window to coalesce bursts of background quota refresh callbacks. */
const QUOTA_DEBOUNCE_MS = 200;
/** Minimum spacing between background refresh quota pushes. */
const QUOTA_PUSH_COOLDOWN_MS = 1_500;
/** Skip identical non-explicit quota payloads within this short window (5-min heartbeats always refresh). */
const QUOTA_DEDUP_WINDOW_MS = 30_000;
/** Bound concurrent `file_chunk_req` reads so parallel 8 MB buffers cannot spike RSS. */
const MAX_FILE_CHUNK_CONCURRENCY = 4;
/** Cap total serialized byte weight held in offline `pendingOutbox` (never drops `task_finished`). */
const MAX_PENDING_OUTBOX_BYTES = 16 * 1024 * 1024;
/** Ephemeral RPC responses & reconnect-refreshed snapshots that must not bloat `pendingOutbox` while offline. */
const NON_QUEUED_OFFLINE_TYPES = new Set([
  "ping",
  "pong",
  "file_chunk_resp",
  "file_stat_resp",
  "preview_resp",
  "fs_resp",
  "p2p_answer",
  "git_resp",
  "term_open_resp",
  "agent_login_resp",
  "agent_quotas",
  "agent_capabilities",
]);

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = canonicalizeValue(v);
    }
    return out;
  }
  return value;
}

export function capabilitiesPayloadSignature(capabilities: unknown): string {
  return JSON.stringify(canonicalizeValue(capabilities));
}

function quotaPayloadSignature(report: DeviceQuotasReport): string {
  return JSON.stringify(report.tools, (key, value) => (key === "captured_at" ? undefined : value));
}

function estimateOutboxBytes(message: Record<string, unknown>): number {
  let bytes = 64;
  for (const [k, v] of Object.entries(message)) {
    bytes += k.length + 4;
    if (typeof v === "string") bytes += v.length;
    else if (typeof v === "number" || typeof v === "boolean") bytes += 8;
    else if (v && typeof v === "object") {
      try {
        bytes += JSON.stringify(v).length;
      } catch {
        bytes += 128;
      }
    }
  }
  return bytes;
}

export interface WsTimingOptions {
  pingIntervalMs?: number;
  staleTimeoutMs?: number;
  rerouteCloseGraceMs?: number;
  probeTimeoutMs?: number;
  quotaDebounceMs?: number;
  quotaPushCooldownMs?: number;
  quotaDedupWindowMs?: number;
  probeQuotas?: typeof probeAllQuotas;
  probeCapabilities?: typeof probeCapabilities;
}

export interface WsProbeResult {
  ok: boolean;
  action: "alive" | "reconnecting" | "not_started" | "disposed";
  latencyMs?: number;
}

export function taskSocketUrl(serverUrl: string, deviceId: string): string {
  const base = serverUrl.replace(/^http:\/\//, "ws://").replace(/^https:\/\//, "wss://").replace(/\/+$/, "");
  return `${base}/api/tasks/ws/${encodeURIComponent(deviceId)}`;
}


/**
 * The device's live link to the server: receives dispatched tasks, cancels and
 * follow-ups, streams task output back, answers file reads for media the app
 * wants to show, and reconnects with backoff when the link drops.
 */
export class WsTaskClient {
  private disposed = false;
  private ws: WebSocket | undefined;
  private pingTimer: NodeJS.Timeout | undefined;
  private wakeUp: (() => void) | undefined;
  private readonly pendingOutbox: Record<string, unknown>[] = [];
  readonly runner: TaskRunner;
  /** Direct (WebRTC) file transfer to pages; the server only relays its offer and answer. */
  private readonly p2p: P2PHost;

  private route: ServerRoute | undefined;
  /** Whether the open connection goes over the LAN address. */
  private viaLan = false;
  /** Timestamp (ms) of the last received server message or pong frame. */
  private lastActivityAt = 0;
  /** Skip reconnect backoff once after an explicit probe detects a dead socket. */
  private immediateReconnect = false;
  /** Sockets already being closed/terminated so duplicate close timers aren't armed. */
  private readonly terminatingSockets = new WeakSet<WebSocket>();
  /** Waiters for an explicit probeConnection() call awaiting any server activity. */
  private readonly probeWaiters = new Set<() => void>();
  private readonly pingIntervalMs: number;
  private readonly staleTimeoutMs: number;
  private readonly rerouteCloseGraceMs: number;
  private readonly probeTimeoutMs: number;
  private readonly quotaDebounceMs: number;
  private readonly quotaPushCooldownMs: number;
  private readonly quotaDedupWindowMs: number;
  private readonly probeQuotasFn: typeof probeAllQuotas;
  private readonly probeCapabilitiesFn: typeof probeCapabilities;
  private commandsPending: (() => void) | undefined;
  private unauthorized: (() => Promise<boolean>) | undefined;
  /** Requests this device made to the server (ws_relay), waiting for its ws_relay_reply. */
  private readonly relayWaiting = new Map<string, { resolve: (r: Record<string, unknown>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private pendingPatchTimer: NodeJS.Timeout | undefined;
  private pendingPatchInitialTimer: NodeJS.Timeout | undefined;
  private reportingCapabilities: Promise<void> | null = null;
  private reportingCapabilitiesIsForce = false;
  private pendingCapabilitiesForce = false;
  private lastCapabilitiesPayloadSig: string | null = null;
  private reportingQuotas: Promise<void> | null = null;
  private activeQuotaRun: { force: boolean; nonBlocking: boolean; explicit: boolean; allowRefreshCallback: boolean } | null = null;
  private pendingQuotaRun: { force: boolean; nonBlocking: boolean; explicit: boolean; allowRefreshCallback: boolean } | null = null;
  private quotaRefreshTimer: NodeJS.Timeout | undefined;
  private lastQuotaPushAt = 0;
  private lastQuotaPayloadSig: string | null = null;
  private lastQuotaPayloadSentAt = 0;
  private pendingOutboxBytes = 0;
  private activeFileChunkReads = 0;
  private readonly fileChunkWaiters: Array<() => void> = [];
  /** Stable bound listener so `quotas.ts` wave coalescer deduplicates it by reference. */
  private readonly onQuotasRefreshed = (): void => {
    this.scheduleQuotaRefreshPush();
  };
  /** Agent CLI sign-ins driven from the web page (a server nobody sits at). */
  private readonly logins = new AgentLogins(() => void this.reportCapabilities(true));
  /** Terminals the web app opened on this device */
  readonly terminals = new TerminalManager((m) => this.sendJson(m));

  constructor(
    private config: CollectorConfig,
    private readonly log: Log = () => {},
    private readonly onConnection: (online: boolean) => void = () => {},
    timings?: WsTimingOptions,
  ) {
    this.pingIntervalMs = timings?.pingIntervalMs ?? PING_MS;
    this.staleTimeoutMs = timings?.staleTimeoutMs ?? PONG_STALE_MS;
    this.rerouteCloseGraceMs = timings?.rerouteCloseGraceMs ?? REROUTE_CLOSE_GRACE_MS;
    this.probeTimeoutMs = timings?.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
    this.quotaDebounceMs = timings?.quotaDebounceMs ?? QUOTA_DEBOUNCE_MS;
    this.quotaPushCooldownMs = timings?.quotaPushCooldownMs ?? QUOTA_PUSH_COOLDOWN_MS;
    this.quotaDedupWindowMs = timings?.quotaDedupWindowMs ?? QUOTA_DEDUP_WINDOW_MS;
    this.probeQuotasFn = timings?.probeQuotas ?? probeAllQuotas;
    this.probeCapabilitiesFn = timings?.probeCapabilities ?? probeCapabilities;
    this.runner = new TaskRunner((m) => this.sendJson(m), log);
    this.runner.relay = this.relay;
    this.runner.fetchServerFile = (urlPath, signal) => this.fetchServerFile(urlPath, signal);
    this.runner.downloadServerFile = (urlPath, destPath, signal) => this.downloadServerFile(urlPath, destPath, signal);
    this.p2p = new P2PHost(log);
  }

  private maxAttachmentBytes(): number {
    const rawMb = Number(process.env.MEMENTO_MAX_ATTACHMENT_MB || 500);
    const mb = Number.isFinite(rawMb) && rawMb >= 50 ? Math.min(2048, Math.floor(rawMb)) : 500;
    // Allow 10% headroom above configured limit
    return Math.ceil(mb * 1.1) * 1024 * 1024;
  }

  /** Stream a server-hosted file (such as a signed `/api/media/file/...` chat attachment) straight to disk with constant memory. */
  private async downloadServerFile(urlPath: string, destPath: string, signal?: AbortSignal): Promise<number> {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Download aborted");
    const clean = String(urlPath || "").trim();
    if (!clean.startsWith("/api/")) throw new Error(`Refusing non-API server file path: ${clean}`);
    const maxBytes = this.maxAttachmentBytes();
    const idleTimeoutMs = 60_000;
    const headers: Record<string, string> = {};
    if (this.config.token) headers["x-collector-token"] = this.config.token;
    const target = this.route?.target() ?? { base: this.config.serverUrl };

    if (target.host) {
      try {
        const lanUrl = `${target.base.replace(/\/+$/, "")}${clean}`;
        return await streamHostDownload(lanUrl, { headers, idleTimeoutMs, maxBytes, signal }, target.host, destPath);
      } catch (err) {
        if (signal?.aborted) throw err;
        this.route?.drop(err instanceof Error ? err.message : String(err));
      }
    }

    const publicUrl = `${this.config.serverUrl.replace(/\/+$/, "")}${clean}`;
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort(signal?.reason instanceof Error ? signal.reason : new Error("Download aborted"));
    signal?.addEventListener("abort", onExternalAbort, { once: true });
    if (signal?.aborted) onExternalAbort();
    let idleTimer = setTimeout(() => controller.abort(new Error("Download timed out")), idleTimeoutMs);
    const resetIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => controller.abort(new Error("Download timed out")), idleTimeoutMs);
    };
    const tmpPath = `${destPath}.tmp.${randomUUID().slice(0, 8)}`;
    try {
      const res = await fetch(publicUrl, { method: "GET", headers, signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const lenHdr = Number(res.headers.get("content-length") || 0);
      if (Number.isFinite(lenHdr) && lenHdr > maxBytes) throw new Error("Attachment exceeds size limit");
      if (!res.body) throw new Error("Empty attachment body");

      const ws = createWriteStream(tmpPath);
      const wsError = new Promise<never>((_, rej) => ws.once("error", rej));
      const reader = res.body.getReader();
      let written = 0;
      try {
        for (;;) {
          const { done, value } = await Promise.race([reader.read(), wsError]);
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          resetIdle();
          written += value.byteLength;
          if (written > maxBytes) {
            throw new Error("Attachment exceeds size limit");
          }
          if (!ws.write(value)) {
            await Promise.race([new Promise<void>((resolve) => ws.once("drain", resolve)), wsError]);
          }
        }
        await Promise.race([new Promise<void>((resolve) => ws.end(resolve)), wsError]);
      } catch (err) {
        try {
          await reader.cancel();
        } catch (cancelErr) {
          logDaemonDiagIfUnexpected("ws-client.cancelStreamReader", cancelErr);
        }
        ws.destroy();
        throw err;
      }
      await rename(tmpPath, destPath);
      return written;
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    } finally {
      signal?.removeEventListener("abort", onExternalAbort);
      clearTimeout(idleTimer);
    }
  }

  /** Download a server-hosted file into memory (kept for legacy callers/tests). */
  private async fetchServerFile(urlPath: string, signal?: AbortSignal): Promise<Buffer> {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Download aborted");
    const clean = String(urlPath || "").trim();
    if (!clean.startsWith("/api/")) throw new Error(`Refusing non-API server file path: ${clean}`);
    const maxBytes = this.maxAttachmentBytes();
    const headers: Record<string, string> = {};
    if (this.config.token) headers["x-collector-token"] = this.config.token;
    const tryTarget = async (base: string, host?: string): Promise<Response> => {
      const fullUrl = `${base.replace(/\/+$/, "")}${clean}`;
      if (host) return hostFetch(fullUrl, { method: "GET", headers, timeoutMs: 120_000, signal }, host);
      const reqSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000);
      return fetch(fullUrl, { method: "GET", headers, signal: reqSignal });
    };
    const target = this.route?.target() ?? { base: this.config.serverUrl };
    let res: Response;
    try {
      res = await tryTarget(target.base, target.host);
    } catch (err) {
      if (signal?.aborted) throw err;
      if (target.host) {
        this.route?.drop(err instanceof Error ? err.message : String(err));
        res = await tryTarget(this.config.serverUrl);
      } else {
        throw err;
      }
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const lenHdr = Number(res.headers.get("content-length") || 0);
    if (Number.isFinite(lenHdr) && lenHdr > maxBytes) throw new Error("Attachment exceeds size limit");
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new Error("Attachment exceeds size limit");
    return buf;
  }

  /** Asks the server something over this connection; never queued for a later connection. */
  readonly relay: Relay = (op, body, timeoutMs = 60_000) =>
    new Promise((resolve, reject) => {
      const ws = this.ws;
      if (ws?.readyState !== WebSocket.OPEN) {
        reject(new Error("没有连上服务器"));
        return;
      }
      const reqId = randomUUID();
      const timer = setTimeout(() => {
        this.relayWaiting.delete(reqId);
        reject(new Error(`服务器 ${Math.round(timeoutMs / 1000)} 秒没有回应`));
      }, timeoutMs);
      this.relayWaiting.set(reqId, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ ...body, type: "ws_relay", req_id: reqId, op }));
      } catch (e) {
        clearTimeout(timer);
        this.relayWaiting.delete(reqId);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });

  private settleRelay(data: Record<string, unknown>): void {
    const waiting = this.relayWaiting.get(String(data.req_id ?? ""));
    if (!waiting) return;
    this.relayWaiting.delete(String(data.req_id));
    clearTimeout(waiting.timer);
    if (data.error) waiting.reject(new WorkspaceError(String(data.error), String(data.code ?? "failed")));
    else waiting.resolve(data);
  }

  private failRelays(reason: string): void {
    for (const [id, w] of this.relayWaiting) {
      clearTimeout(w.timer);
      w.reject(new Error(reason));
      this.relayWaiting.delete(id);
    }
  }

  updateConfig(config: CollectorConfig): void {
    this.config = config;
  }

  useRoute(route: ServerRoute): void {
    this.route = route;
  }

  /** Refused with 4003: refresh the exec key; true when it changed (reconnect at once). */
  onUnauthorized(fn: () => Promise<boolean>): void {
    this.unauthorized = fn;
  }

  /** The server queued a control command (resync, …): fetch it now instead of at the next HTTP poll. */
  onCommandsPending(fn: () => void): void {
    this.commandsPending = fn;
  }

  private noteActivity(): void {
    this.lastActivityAt = Date.now();
    if (this.probeWaiters.size > 0) {
      const waiters = [...this.probeWaiters];
      this.probeWaiters.clear();
      for (const resolve of waiters) resolve();
    }
  }

  private closeWithGrace(ws: WebSocket, code = 1000, reason = ""): void {
    if (this.terminatingSockets.has(ws) || ws.readyState === WebSocket.CLOSED) return;
    this.terminatingSockets.add(ws);
    const timer = setTimeout(() => {
      if (ws.readyState !== WebSocket.CLOSED) {
        this.log("WebSocket close handshake timed out; forcing terminate()");
        try {
          ws.terminate();
        } catch (err) {
          logDaemonDiagIfUnexpected("ws-client.closeGrace.timeoutTerminate", err);
        }
      }
    }, this.rerouteCloseGraceMs);
    timer.unref?.();
    ws.once("close", () => clearTimeout(timer));
    try {
      ws.close(code, reason);
    } catch {
      clearTimeout(timer);
      try {
        ws.terminate();
      } catch (err) {
        logDaemonDiagIfUnexpected("ws-client.closeGrace.fallbackTerminate", err);
      }
    }
  }

  private terminateStaleSocket(ws: WebSocket, reason: string): void {
    const wasLan = this.viaLan;
    this.terminatingSockets.add(ws);
    try {
      ws.terminate();
    } catch (err) {
      logDaemonDiagIfUnexpected("ws-client.terminateStaleSocket", err, { reason });
    }
    if (wasLan) {
      this.route?.drop(reason);
    }
  }

  /**
   * The route changed: move the connection over. Leaving the LAN, the old connection is likely dead
   * already; moving onto it, wait until no task is running so nothing streams through a reconnect.
   */
  reroute(): void {
    const ws = this.ws;
    if (!ws || this.viaLan === Boolean(this.route?.onLan)) return;
    if (ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED || this.terminatingSockets.has(ws)) return;
    // Commands run here for agents on other devices too: their answers go back over this connection
    if (this.route?.onLan && (this.runner.runningTaskIds.length || sourceCommandsActive())) return;
    this.log(`Reconnecting ${this.route?.onLan ? "over the LAN" : "through the public URL"}`);
    this.closeWithGrace(ws, 1000, "route changed");
  }

  /**
   * Actively probes the live WebSocket (e.g. after system sleep/resume).
   * If no server frame/pong returns within `timeoutMs`, terminates the zombie socket, drops LAN if active,
   * and triggers an immediate reconnect without backoff.
   */
  async probeConnection(timeoutMs = this.probeTimeoutMs): Promise<WsProbeResult> {
    if (this.disposed) return { ok: false, action: "disposed" };
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      this.immediateReconnect = true;
      this.wakeUp?.();
      return { ok: false, action: "reconnecting" };
    }
    const startedAt = Date.now();
    const alive = await new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.probeWaiters.delete(onActivity);
        ws.off("close", onClose);
        resolve(ok);
      };
      const onActivity = () => done(true);
      const onClose = () => done(false);
      const timer = setTimeout(() => done(false), Math.max(10, timeoutMs));
      timer.unref?.();
      this.probeWaiters.add(onActivity);
      ws.once("close", onClose);
      try {
        ws.send(JSON.stringify({ type: "ping" }));
      } catch {
        done(false);
      }
    });
    if (alive) {
      return { ok: true, action: "alive", latencyMs: Date.now() - startedAt };
    }
    this.log(`WebSocket probe timed out after ${timeoutMs}ms; forcing reconnect`);
    this.immediateReconnect = true;
    const currentState: number = ws.readyState;
    if (this.ws === ws && currentState !== WebSocket.CLOSED) {
      this.terminateStaleSocket(ws, "探活超时，回退公网");
    }
    this.wakeUp?.();
    return { ok: false, action: "reconnecting" };
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** Re-probe CLI capabilities and quotas (clearing cached PATH first) and push them to the server. */
  async refreshCapabilitiesAndQuotas(): Promise<void> {
    resetExecutionEnvironmentCache();
    if (!this.connected) return;
    await Promise.all([
      this.reportCapabilities(true),
      this.reportQuotas({ force: true, nonBlocking: true, explicit: true }),
    ]);
  }

  private clearSessionTimers(): void {
    clearInterval(this.pingTimer);
    this.pingTimer = undefined;
    clearTimeout(this.quotaRefreshTimer);
    this.quotaRefreshTimer = undefined;
    clearTimeout(this.pendingPatchInitialTimer);
    this.pendingPatchInitialTimer = undefined;
    this.pendingQuotaRun = null;
    this.pendingCapabilitiesForce = false;
    this.lastQuotaPayloadSig = null;
    this.lastCapabilitiesPayloadSig = null;
  }

  dispose(): void {
    this.disposed = true;
    this.clearSessionTimers();
    clearInterval(this.pendingPatchTimer);
    this.pendingPatchTimer = undefined;
    this.failRelays("守护进程正在退出");
    this.ws?.close();
    this.wakeUp?.();
    this.runner.dispose();
    this.p2p.dispose();
    this.terminals.closeAll();
    this.logins.stopAll();
  }

  /** Connects and stays connected until disposed. */
  async start(): Promise<void> {
    let attempt = 0;
    while (!this.disposed) {
      this.onConnection(false);
      try {
        const reason = await this.connectOnce(() => {
          attempt = 0;
        });
        if (reason === 4003) {
          const refreshed = await this.unauthorized?.().catch(() => false);
          if (refreshed) {
            this.log("Server rejected the device (4003); got this server's exec key, reconnecting now");
            attempt = 0;
            if (this.disposed) break;
            continue;
          }
          this.log("Server rejected the device (4003 unauthorized); retrying with backoff");
        }
      } catch (e) {
        this.log(`WebSocket disconnected or failed: ${e instanceof Error ? e.message : e}`);
      } finally {
        this.clearSessionTimers();
        this.ws = undefined;
        this.failRelays("和服务器的连接断开了");
        this.onConnection(false);
      }
      if (this.disposed) break;
      if (this.immediateReconnect) {
        this.immediateReconnect = false;
        attempt = 0;
        this.log("Reconnecting WebSocket immediately after wake/probe...");
        continue;
      }
      const delayMs = computeBackoffWithJitter(attempt, { baseMs: 1500, maxMs: 30_000, jitterRatio: 0.25 });
      attempt++;
      this.log(`Reconnecting WebSocket in ${(delayMs / 1000).toFixed(1)}s (attempt ${attempt})...`);
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          this.wakeUp = undefined;
          resolve();
        }, delayMs);
        this.wakeUp = () => {
          clearTimeout(t);
          this.wakeUp = undefined;
          resolve();
        };
      });
      if (this.immediateReconnect) {
        this.immediateReconnect = false;
        attempt = 0;
      }
    }
  }

  /** One connection's lifetime; resolves with the close code. */
  private connectOnce(onOpen: () => void): Promise<number> {
    const target = this.route?.target() ?? { base: this.config.serverUrl };
    const url = taskSocketUrl(target.base, this.config.deviceId);
    this.viaLan = Boolean(target.host);
    this.log(`Connecting to WebSocket: ${url}`);
    const ws = new WebSocket(url, {
      headers: {
        ...(target.host ? { host: target.host } : {}),
        "x-collector-token": this.config.token,
        "x-device-id": this.config.deviceId,
        ...(this.config.remoteExecKey ? { "x-remote-exec-key": this.config.remoteExecKey } : {}),
      },
      handshakeTimeout: 15_000,
      rejectUnauthorized: process.env.MEMENTO_INSECURE_TLS !== "1",
    });
    this.ws = ws;
    return new Promise<number>((resolve, reject) => {
      let opened = false;
      ws.on("open", () => {
        opened = true;
        this.lastActivityAt = Date.now();
        this.lastCapabilitiesPayloadSig = null;
        onOpen();
        this.log("WebSocket transport connected, awaiting server handshake...");
        this.startPing();
        void this.reportCapabilities();
      });
      ws.on("pong", () => this.noteActivity());
      ws.on("message", (raw) => {
        this.noteActivity();
        this.handleFrame(raw.toString());
      });
      ws.on("close", (code, reason) => {
        if (opened) this.log(`WebSocket closed by server (code: ${code}${reason.length ? `, reason: ${reason.toString()}` : ""})`);
        resolve(code);
      });
      ws.on("error", (e) => {
        if (!opened && this.viaLan) this.route?.drop(`内网 WebSocket 连不上（${e.message}）`);
        if (!opened) reject(e);
        else this.log(`WebSocket error: ${e.message}`);
      });
    });
  }

  private handleFrame(raw: string): void {
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    try {
      switch (data.type) {
        case "connected":
          this.onConnection(true);
          this.log(`Handshake verified by server (${String(data.device_name ?? "")})`);
          this.flushPendingOutbox();
          this.reportRunningTasks();
          this.lastQuotaPayloadSig = null;
          void this.reportQuotas({ explicit: true });
          this.schedulePendingPatches();
          // Immediately drain any offline commands (e.g. queued session_rename / resync) upon reconnect
          this.commandsPending?.();
          break;
        case "pong":
          break;
        case "commands_pending":
          this.commandsPending?.();
          break;
        case "get_agent_capabilities":
          void this.reportCapabilities(true);
          void this.reportQuotas();
          break;
        case "get_agent_quotas":
          void this.reportQuotas({ force: true, nonBlocking: false });
          break;
        case "task_dispatch": {
          if (!data.task || typeof data.task !== "object") break;
          const task = parseTaskDispatch(data.task as Record<string, unknown>);
          this.log(`Received task dispatch: ${task.id} (${task.action})`);
          void this.runner.execute(task);
          break;
        }
        case "task_cancel":
          if (data.task_id != null) this.runner.cancel(String(data.task_id));
          break;
        case "task_input":
          if (data.task_id != null && data.input != null) {
            const displayText = typeof data.display_text === "string" && data.display_text ? data.display_text : undefined;
            const conversationId = typeof data.conversation_id === "string" && data.conversation_id ? data.conversation_id : undefined;
            const images = Array.isArray(data.images) ? data.images.map(String).filter(Boolean) : undefined;
            const imageNames = Array.isArray(data.image_names) ? data.image_names.map(String) : undefined;
            const attachments = Array.isArray(data.attachments) ? data.attachments : undefined;
            const displayImages = Array.isArray(data.display_images) ? data.display_images.map(String).filter(Boolean) : undefined;
            const displayAttachments = Array.isArray(data.display_attachments) ? data.display_attachments : undefined;
            const hasMedia =
              displayText !== undefined ||
              conversationId !== undefined ||
              (images !== undefined && images.length > 0) ||
              (imageNames !== undefined && imageNames.length > 0) ||
              (attachments !== undefined && attachments.length > 0) ||
              (displayImages !== undefined && displayImages.length > 0) ||
              (displayAttachments !== undefined && displayAttachments.length > 0);
            this.runner.input(
              String(data.task_id),
              String(data.input),
              data.question_id != null ? String(data.question_id) : undefined,
              hasMedia
                ? {
                    ...(displayText !== undefined ? { displayText } : {}),
                    ...(conversationId !== undefined ? { conversationId } : {}),
                    ...(images && images.length > 0 ? { images } : {}),
                    ...(imageNames && imageNames.length > 0 ? { imageNames } : {}),
                    ...(attachments && attachments.length > 0 ? { attachments } : {}),
                    ...(displayImages && displayImages.length > 0 ? { displayImages } : {}),
                    ...(displayAttachments && displayAttachments.length > 0 ? { displayAttachments } : {}),
                  }
                : undefined,
            );
          }
          break;
        case "p2p_offer": {
          const reqId = String(data.req_id ?? "");
          const ice = Array.isArray(data.ice_servers) ? data.ice_servers.map(String) : [];
          void this.p2p.answer(String(data.sdp ?? ""), ice).then((res) => this.sendJson({ type: "p2p_answer", req_id: reqId, ...res }));
          break;
        }
        case "file_stat_req":
          void this.handleFileStat(String(data.req_id ?? ""), String(data.path ?? ""));
          break;
        case "file_chunk_req":
          void this.handleFileChunk(
            String(data.req_id ?? ""),
            String(data.path ?? ""),
            typeof data.offset === "number" ? data.offset : 0,
            typeof data.length === "number" ? data.length : 512 * 1024,
          );
          break;
        case "ws_relay_reply":
          this.settleRelay(data);
          break;
        case "workspace_export_req":
          void this.handleWorkspaceExport(data);
          break;
        case "workspace_apply_req":
          void this.handleWorkspaceApply(data);
          break;
        case "workspace_exec_req":
          void this.handleWorkspaceExec(data);
          break;
        case "workspace_exec_status":
          // The server, waiting on a command it sent: is it still here, and its answer if it's done
          this.sendJson({ type: "workspace_resp", req_id: String(data.req_id ?? ""), ...execStatus(String(data.exec_id ?? "")) });
          break;
        case "workspace_exec_cancel": {
          const n = cancelSourceExec(String(data.task_id ?? ""), String(data.exec_id ?? ""));
          if (n) this.log(`Stopped ${n} command(s) of a task that ended on another device`);
          break;
        }
        case "workspace_commit_req":
          void this.handleWorkspaceCommit(data);
          break;
        case "workspace_get_req":
          void this.handleWorkspaceGet(data);
          break;
        case "workspace_put_req":
          void this.handleWorkspacePut(data);
          break;
        case "session_export_req":
          void this.handleSessionExport(data);
          break;
        case "session_rename":
          void this.handleSessionRename(data);
          break;
        case "agent_login_req":
          void this.handleAgentLogin(data);
          break;
        case "git_diff_req":
          void this.handleGitDiff(data);
          break;
        case "term_open": {
          const reqId = String(data.req_id ?? "");
          const id = String(data.term_id ?? "");
          let error: string | null;
          const refusal = taskRefusal("shell");
          if (refusal) {
            error = refusal;
          } else {
            try {
              let cwd = "";
              if (data.cwd) {
                cwd = assertPathAllowed(deviceFilePath(String(data.cwd)));
              } else {
                const policy = managedPolicy();
                if (policy.allowedRoots.length > 0) {
                  const defaultHome = homeDir();
                  if (pathAllowed(defaultHome, policy)) {
                    cwd = defaultHome;
                  } else {
                    const firstAllowed = policy.allowedRoots.find((r) => existsSync(r));
                    cwd = assertPathAllowed(firstAllowed ?? defaultHome, policy);
                  }
                }
              }
              error = this.terminals.open(id, cwd, Number(data.cols), Number(data.rows));
            } catch (e) {
              error = e instanceof Error ? e.message : String(e);
            }
          }
          if (!error) this.log(`Terminal ${id} open (${this.terminals.count} running)`);
          this.sendJson({ type: "term_open_resp", req_id: reqId, ok: !error, ...(error ? { error } : {}) });
          break;
        }
        case "preview_ports_req":
          void listeningPorts().then((ports) => this.sendJson({ type: "preview_resp", req_id: String(data.req_id ?? ""), ok: true, ports }));
          break;
        case "preview_http_req":
          void fetchLocal(data as unknown as PreviewRequest).then((res) => this.sendJson({ type: "preview_resp", req_id: String(data.req_id ?? ""), ...res }));
          break;
        case "fs_list_dir_req":
          void listDirectories(typeof data.path === "string" ? data.path : undefined, {
            showHidden: Boolean(data.show_hidden),
          }).then((res) => this.sendJson({ type: "fs_resp", req_id: String(data.req_id ?? ""), ...res }));
          break;
        case "fs_mkdir_req":
          void createDirectory(String(data.parent ?? ""), String(data.name ?? "")).then((res) =>
            this.sendJson({ type: "fs_resp", req_id: String(data.req_id ?? ""), ...res }),
          );
          break;
        case "term_input":
          this.terminals.write(String(data.term_id ?? ""), String(data.data ?? ""));
          break;
        case "term_resize":
          this.terminals.resize(String(data.term_id ?? ""), Number(data.cols), Number(data.rows));
          break;
        case "term_close":
          this.terminals.close(String(data.term_id ?? ""));
          break;
        case "git_checkpoint_restore_req":
          void this.handleGitCheckpointRestore(data);
          break;
        case "git_commit_push_pr_req":
          void this.handleGitCommitPushPr(data);
          break;
        case "git_worktree_status_req":
          void this.handleGitWorktreeStatus(data);
          break;
        case "git_worktree_merge_req":
          void this.handleGitWorktreeMerge(data);
          break;
        case "git_worktree_cleanup_req":
          void this.handleGitWorktreeCleanup(data);
          break;
        case "task_log_resync": {
          if (data.task_id != null) {
            const taskId = String(data.task_id);
            const fromSeq = typeof data.from_seq === "number" ? data.from_seq : 1;
            const resent = this.runner.resendBufferedChunks(taskId, fromSeq);
            this.log(`Resent ${resent} buffered log chunk(s) for task ${taskId} from seq ${fromSeq}`);
          }
          break;
        }
      }
    } catch (e) {
      this.log(`Error processing frame: ${e instanceof Error ? e.message : e}`);
    }
  }

  private enqueuePending(message: Record<string, unknown>): void {
    const type = String(message.type ?? "");
    if (!type || NON_QUEUED_OFFLINE_TYPES.has(type)) return;

    // Idempotent deduplication: avoid duplicate chunks on reconnect
    if (type === "task_chunk" && message.task_id && message.seq !== undefined) {
      const exists = this.pendingOutbox.some(
        (m) => m.type === "task_chunk" && m.task_id === message.task_id && m.seq === message.seq,
      );
      if (exists) return;
    }
    this.pendingOutbox.push(message);
    this.pendingOutboxBytes += estimateOutboxBytes(message);

    while (this.pendingOutbox.length > 1000 || (this.pendingOutboxBytes > MAX_PENDING_OUTBOX_BYTES && this.pendingOutbox.length > 1)) {
      // Keep queue bounded in both count and byte weight; never drop task_finished
      const dropIdx = this.pendingOutbox.findIndex((m) => m.type !== "task_finished");
      if (dropIdx === -1) {
        if (this.pendingOutbox.length <= 1000) break;
        const dropped = this.pendingOutbox.shift();
        if (dropped) this.pendingOutboxBytes = Math.max(0, this.pendingOutboxBytes - estimateOutboxBytes(dropped));
      } else {
        const [dropped] = this.pendingOutbox.splice(dropIdx, 1);
        if (dropped) this.pendingOutboxBytes = Math.max(0, this.pendingOutboxBytes - estimateOutboxBytes(dropped));
      }
    }
  }

  sendJson(message: Record<string, unknown>): void {
    const ws = this.ws;
    const type = String(message.type ?? "");
    if (type === "ping" || type === "pong") {
      if (ws?.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify(message));
        } catch (err) {
          logDaemonDiagIfUnexpected("ws-client.sendImmediate", err);
        }
      }
      return;
    }

    // Preserve strict FIFO order: flush pending messages before sending new frames on an open socket
    if (ws?.readyState === WebSocket.OPEN) {
      if (this.pendingOutbox.length > 0) {
        this.flushPendingOutbox();
      }
      if (this.pendingOutbox.length === 0) {
        try {
          ws.send(JSON.stringify(message));
          return;
        } catch (e) {
          this.log(`Failed to send frame: ${e instanceof Error ? e.message : e}`);
        }
      }
    }
    // Queue critical task messages if socket is not open (e.g. during network or VPN switch)
    this.enqueuePending(message);
  }

  /**
   * After every (re)connect, once the queued messages went out: the tasks this daemon is running and how
   * long it has run. A task the server still has as running on this device, sent to it before that and not in
   * the list, was cut off by a restart (the app updated or quit mid-run: the agent goes on orphaned and its
   * reply never comes back); the server ends it with the reason instead of leaving the conversation waiting.
   */
  reportRunningTasks(): void {
    const finishing = this.pendingOutbox
      .filter((m) => m.type === "task_finished" && typeof m.task_id === "string")
      .map((m) => String(m.task_id));
    this.sendJson({
      type: "running_tasks",
      task_ids: [...new Set([...this.runner.activeTaskIds, ...finishing])],
      // How long it has run (not a start time: the server's clock may differ from this device's)
      uptime_ms: Math.round(process.uptime() * 1000),
    });
  }

  private flushPendingOutbox(): void {
    if (this.pendingOutbox.length === 0) return;
    const ws = this.ws;
    if (ws?.readyState !== WebSocket.OPEN) return;
    this.log(`Flushing ${this.pendingOutbox.length} queued messages after reconnect...`);
    while (this.pendingOutbox.length > 0) {
      const msg = this.pendingOutbox[0]!;
      try {
        ws.send(JSON.stringify(msg));
        this.pendingOutbox.shift();
        this.pendingOutboxBytes = Math.max(0, this.pendingOutboxBytes - estimateOutboxBytes(msg));
      } catch (e) {
        this.log(`Failed flushing queued message: ${e instanceof Error ? e.message : e}`);
        break;
      }
    }
    if (this.pendingOutbox.length === 0) this.pendingOutboxBytes = 0;
  }

  private startPing(): void {
    clearInterval(this.pingTimer);
    let count = 0;
    this.pingTimer = setInterval(() => {
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      const idleMs = Date.now() - this.lastActivityAt;
      if (idleMs > this.staleTimeoutMs) {
        this.log(`WebSocket stale (${Math.round(idleMs / 1000)}s without server activity); terminating zombie socket`);
        this.terminateStaleSocket(ws, `内网 WebSocket 心跳超时（${Math.round(idleMs / 1000)}s 无响应）`);
        return;
      }
      const activeTaskIds = this.runner.activeTaskIds;
      this.sendJson(activeTaskIds.length > 0 ? { type: "ping", running_task_ids: activeTaskIds } : { type: "ping" });
      if (++count % QUOTA_EVERY_PINGS === 0) {
        void this.reportCapabilities();
        void this.reportQuotas();
      }
    }, this.pingIntervalMs);
  }

  private async reportCapabilities(force = false): Promise<void> {
    if (this.disposed) return;
    if (this.reportingCapabilities) {
      if (force && !this.reportingCapabilitiesIsForce) {
        this.pendingCapabilitiesForce = true;
      }
      return this.reportingCapabilities;
    }

    let currentForce = force;
    const run = (async () => {
      while (!this.disposed) {
        this.reportingCapabilitiesIsForce = currentForce;
        try {
          const capabilities = await this.probeCapabilitiesFn(undefined, { force: currentForce });
          if (this.disposed || !this.connected) break;
          const sig = capabilitiesPayloadSignature(capabilities);
          if (currentForce || this.lastCapabilitiesPayloadSig !== sig) {
            this.lastCapabilitiesPayloadSig = sig;
            this.sendJson({ type: "agent_capabilities", capabilities });
            this.log(`Reported agent capabilities: ${Object.keys(capabilities).join(", ")}`);
          }
        } catch (e) {
          this.log(`Capability probe failed: ${e instanceof Error ? e.message : e}`);
        }
        if (!this.pendingCapabilitiesForce || this.disposed || !this.connected) break;
        this.pendingCapabilitiesForce = false;
        currentForce = true;
      }
    })().finally(() => {
      this.reportingCapabilitiesIsForce = false;
      this.pendingCapabilitiesForce = false;
      if (this.reportingCapabilities === run) this.reportingCapabilities = null;
    });
    this.reportingCapabilities = run;
    return run;
  }

  /**
   * Coalesces bursts of background quota refresh callbacks behind a single trailing debounce timer
   * and respects `quotaPushCooldownMs` so concurrent tool refreshes never trigger a WS push storm.
   */
  private scheduleQuotaRefreshPush(): void {
    if (this.disposed || !this.connected) return;
    if (this.quotaRefreshTimer) {
      clearTimeout(this.quotaRefreshTimer);
      this.quotaRefreshTimer = undefined;
    }
    const elapsed = Date.now() - this.lastQuotaPushAt;
    const cooldownRemaining = Math.max(0, this.quotaPushCooldownMs - elapsed);
    const delayMs = Math.max(this.quotaDebounceMs, cooldownRemaining);
    const arm = (waitMs: number) => {
      this.quotaRefreshTimer = setTimeout(() => {
        this.quotaRefreshTimer = undefined;
        if (this.disposed || !this.connected) return;
        const rem = this.quotaPushCooldownMs - (Date.now() - this.lastQuotaPushAt);
        if (rem > 0) {
          arm(rem);
          return;
        }
        void this.reportQuotas({ force: true, nonBlocking: true, allowRefreshCallback: false, explicit: false });
      }, waitMs);
      this.quotaRefreshTimer.unref?.();
    };
    arm(delayMs);
  }

  private async reportQuotas(options?: {
    force?: boolean;
    nonBlocking?: boolean;
    allowRefreshCallback?: boolean;
    explicit?: boolean;
  }): Promise<void> {
    if (this.disposed) return;
    const force = Boolean(options?.force);
    const nonBlocking = options?.nonBlocking ?? true;
    const blocking = !nonBlocking;
    const explicit = options?.explicit ?? (force && blocking);
    const allowRefreshCallback = options?.allowRefreshCallback ?? true;

    if (this.reportingQuotas) {
      const active = this.activeQuotaRun;
      const alreadyCovered =
        !force || (Boolean(active?.force) && (!blocking || active?.nonBlocking === false));
      if (alreadyCovered) {
        if (explicit && active) active.explicit = true;
      } else {
        this.pendingQuotaRun = {
          force: (this.pendingQuotaRun?.force ?? false) || force,
          nonBlocking: (this.pendingQuotaRun?.nonBlocking ?? true) && nonBlocking,
          explicit: (this.pendingQuotaRun?.explicit ?? false) || explicit,
          allowRefreshCallback: (this.pendingQuotaRun?.allowRefreshCallback ?? false) || allowRefreshCallback,
        };
      }
      return this.reportingQuotas;
    }

    let current = { force, nonBlocking, explicit, allowRefreshCallback };
    const run = (async () => {
      while (!this.disposed) {
        this.activeQuotaRun = current;
        // Stamp push start immediately so overlapping onRefreshed callbacks see an active cooldown window
        this.lastQuotaPushAt = Date.now();
        try {
          const report = await this.probeQuotasFn(undefined, {
            force: current.force,
            nonBlocking: current.nonBlocking,
            onRefreshed: current.nonBlocking && current.allowRefreshCallback ? this.onQuotasRefreshed : undefined,
          });
          if (this.disposed || !this.connected) break;
          const now = Date.now();
          this.lastQuotaPushAt = now;
          const sig = quotaPayloadSignature(report);
          const isDuplicate =
            !current.explicit &&
            this.lastQuotaPayloadSig === sig &&
            now - this.lastQuotaPayloadSentAt < this.quotaDedupWindowMs;
          if (!isDuplicate) {
            this.lastQuotaPayloadSig = sig;
            this.lastQuotaPayloadSentAt = now;
            this.sendJson({ type: "agent_quotas", quotas: report });
            const activeTools = Object.entries(report.tools)
              .filter(([, quota]) => quota?.available)
              .map(([k]) => k);
            this.log(`Reported agent quotas for tools: ${activeTools.join(", ")}`);
          }
        } catch (e) {
          this.log(`Quota probe failed: ${e instanceof Error ? e.message : e}`);
        }
        if (!this.pendingQuotaRun || this.disposed || !this.connected) break;
        current = this.pendingQuotaRun;
        this.pendingQuotaRun = null;
      }
    })().finally(() => {
      this.activeQuotaRun = null;
      this.pendingQuotaRun = null;
      if (this.reportingQuotas === run) this.reportingQuotas = null;
    });
    this.reportingQuotas = run;
    return run;
  }

  private async handleFileStat(reqId: string, rawPath: string): Promise<void> {
    const path = deviceFilePath(rawPath);
    try {
      assertPathAllowed(path);
      assertNotSensitivePath(path);
      const st = await stat(path);
      if (!st.isFile()) throw new Error(`File not found on device: ${path}`);
      this.sendJson({ type: "file_stat_resp", req_id: reqId, exists: true, total_size: st.size });
    } catch (e) {
      const missing = (e as NodeJS.ErrnoException).code === "ENOENT";
      this.sendJson({
        type: "file_stat_resp",
        req_id: reqId,
        exists: false,
        error: missing ? `File not found on device: ${path}` : e instanceof Error ? e.message : String(e),
      });
    }
  }

  private async withFileChunkSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.activeFileChunkReads >= MAX_FILE_CHUNK_CONCURRENCY) {
      await new Promise<void>((resolve) => this.fileChunkWaiters.push(resolve));
    }
    this.activeFileChunkReads++;
    try {
      return await fn();
    } finally {
      this.activeFileChunkReads--;
      const next = this.fileChunkWaiters.shift();
      if (next) next();
    }
  }

  private async handleFileChunk(reqId: string, rawPath: string, offset: number, length: number): Promise<void> {
    const path = deviceFilePath(rawPath);
    await this.withFileChunkSlot(async () => {
      let handle: Awaited<ReturnType<typeof open>> | undefined;
      try {
        assertPathAllowed(path);
        assertNotSensitivePath(path);
        handle = await open(path, "r");
        const st = await handle.stat();
        const safeOffset = Math.max(0, Math.trunc(offset));
        const remaining = Math.max(0, st.size - safeOffset);
        const want = Math.max(0, Math.min(length, 8 * 1024 * 1024, remaining));
        const buffer = want > 0 ? Buffer.allocUnsafe(want) : Buffer.alloc(0);
        const { bytesRead } = want > 0 ? await handle.read(buffer, 0, want, safeOffset) : { bytesRead: 0 };
        this.sendJson({ type: "file_chunk_resp", req_id: reqId, data_b64: buffer.subarray(0, bytesRead).toString("base64"), bytes_read: bytesRead });
      } catch (e) {
        const missing = (e as NodeJS.ErrnoException).code === "ENOENT";
        this.sendJson({ type: "file_chunk_resp", req_id: reqId, error: missing ? `File not found: ${path}` : e instanceof Error ? e.message : String(e) });
      } finally {
        await handle?.close().catch(() => {});
      }
    });
  }

  /** Changes another device made to code on this one, which couldn't be delivered then: sent now and every 5 minutes. */
  private schedulePendingPatches(): void {
    const flush = () => void flushPendingPatches(this.relay, this.log).catch(() => {});
    if (this.pendingPatchInitialTimer) clearTimeout(this.pendingPatchInitialTimer);
    this.pendingPatchInitialTimer = setTimeout(() => {
      this.pendingPatchInitialTimer = undefined;
      if (this.connected) flush();
    }, 5_000);
    this.pendingPatchInitialTimer.unref?.();
    if (!this.pendingPatchTimer) {
      this.pendingPatchTimer = setInterval(() => this.connected && flush(), 5 * 60_000);
      this.pendingPatchTimer.unref?.();
    }
  }

  /** Another device is about to work on code in a directory here: pack it up for the server to fetch. */
  private async handleWorkspaceExport(data: Record<string, unknown>): Promise<void> {
    const reqId = String(data.req_id ?? "");
    try {
      const refusal = taskRefusal("agent");
      if (refusal) {
        this.sendJson({ type: "workspace_resp", req_id: reqId, error: refusal, code: "policy" });
        return;
      }
      const have = Array.isArray(data.have) ? data.have.map(String) : [];
      const r = await exportWorkspace(assertPathAllowed(deviceFilePath(String(data.path ?? ""))), have);
      this.log(`Workspace export of ${r.root}: ${r.upToDate ? "up to date" : `${r.size} bytes`}`);
      this.sendJson({
        type: "workspace_resp",
        req_id: reqId,
        bundle_path: r.bundle,
        size: r.size,
        head: r.head,
        branch: r.branch,
        snapshot: r.snapshot,
        tree: r.tree,
        root: r.root,
        rel: r.rel,
        up_to_date: r.upToDate,
        upstream: r.upstream ?? "",
        user_name: r.userName ?? "",
        user_email: r.userEmail ?? "",
        left_behind: (r.leftBehind ?? []).slice(0, 20),
      });
    } catch (e) {
      this.sendJson({ type: "workspace_resp", req_id: reqId, error: e instanceof Error ? e.message : String(e), code: e instanceof WorkspaceError ? e.code : "failed" });
    }
  }

  /** An agent on another device runs a command here, on its changes to code in a directory here (in a checkout of its own). */
  private async handleWorkspaceExec(data: Record<string, unknown>): Promise<void> {
    const reqId = String(data.req_id ?? "");
    const path = String(data.path ?? "");
    const execId = String(data.exec_id ?? "");
    try {
      const refusal = taskRefusal("shell");
      if (refusal) {
        this.answerExec(execId, { type: "workspace_resp", req_id: reqId, error: refusal, code: "policy" });
        return;
      }
      const allowedPath = assertPathAllowed(deviceFilePath(path));
      const rel = String(data.rel ?? "").replaceAll("\\", "/");
      if (rel) {
        if (rel.split("/").includes("..") || isAbsolute(rel)) {
          throw new WorkspaceError(`工作目录不对：${rel}`);
        }
        assertPathAllowed(resolve(allowedPath, rel));
      }
      this.log(`Running a command for an agent on another device in ${path}: ${String(data.command ?? "").slice(0, 200)}`);
      const r = await execOnSource(allowedPath, data);
      this.log(`Command for the agent on another device exited ${r.exit_code} after ${r.seconds}s`);
      this.answerExec(execId, { type: "workspace_resp", req_id: reqId, ...r });
    } catch (e) {
      this.answerExec(execId, { type: "workspace_resp", req_id: reqId, error: e instanceof Error ? e.message : String(e), code: e instanceof WorkspaceError ? e.code : "failed" });
    }
  }

  /** The answer, kept for the server's status check too (in case this one is lost on a dropping connection). */
  private answerExec(execId: string, reply: Record<string, unknown>): void {
    const { type: _t, req_id: _r, ...result } = reply;
    noteExecState(execId, "done", result);
    this.sendJson(reply);
  }

  /** An agent on another device commits its changes to code here: a real `git commit` here, hooks and all (in a checkout of its own). */
  private async handleWorkspaceCommit(data: Record<string, unknown>): Promise<void> {
    const reqId = String(data.req_id ?? "");
    const path = String(data.path ?? "");
    try {
      const refusal = taskRefusal("agent");
      if (refusal) {
        this.sendJson({ type: "workspace_resp", req_id: reqId, error: refusal, code: "policy" });
        return;
      }
      this.log(`Committing for an agent on another device in ${path}: ${String(data.message ?? "").split("\n")[0]!.slice(0, 120)}`);
      const r = await commitOnSource(assertPathAllowed(deviceFilePath(path)), data);
      this.log(r.sha ? `Committed ${r.sha.slice(0, 8)} for the agent on another device` : `Commit for the agent on another device failed (exit ${r.exit_code})`);
      this.sendJson({ type: "workspace_resp", req_id: reqId, ...r });
    } catch (e) {
      this.sendJson({ type: "workspace_resp", req_id: reqId, error: e instanceof Error ? e.message : String(e), code: e instanceof WorkspaceError ? e.code : "failed" });
    }
  }

  /** An agent on another device fetches a file its commands made here (a screenshot, a log). */
  private async handleWorkspaceGet(data: Record<string, unknown>): Promise<void> {
    const reqId = String(data.req_id ?? "");
    try {
      const refusal = taskRefusal("agent");
      if (refusal) {
        this.sendJson({ type: "workspace_resp", req_id: reqId, error: refusal, code: "policy" });
        return;
      }
      const allowedPath = assertPathAllowed(deviceFilePath(String(data.path ?? "")));
      const rel = String(data.rel ?? "").replaceAll("\\", "/");
      if (rel) {
        if (rel.split("/").includes("..") || isAbsolute(rel)) {
          throw new WorkspaceError(`工作目录不对：${rel}`);
        }
        assertPathAllowed(resolve(allowedPath, rel));
      }
      const rawFile = String(data.file ?? "").trim();
      if (!rawFile) throw new WorkspaceError("没有给要取回的文件");
      const filePath = deviceFilePath(rawFile);
      const fileIsAbsolute = isAbsolute(filePath) || /^[A-Za-z]:[\\/]/.test(filePath);
      if (fileIsAbsolute) {
        assertPathAllowed(filePath);
        assertNotSensitivePath(filePath);
      } else {
        const candidate = resolve(allowedPath, rel, filePath);
        assertPathAllowed(candidate);
        assertNotSensitivePath(candidate);
      }
      const r = await readOnSource(allowedPath, { ...data, file: filePath });
      this.log(`Sent ${r.path} (${r.size} bytes) to an agent on another device`);
      this.sendJson({ type: "workspace_resp", req_id: reqId, ...r });
    } catch (e) {
      this.sendJson({ type: "workspace_resp", req_id: reqId, error: e instanceof Error ? e.message : String(e), code: e instanceof WorkspaceError ? e.code : "failed" });
    }
  }

  /** An agent on another device writes a file here, outside its project (the old one backed up first). */
  private async handleWorkspacePut(data: Record<string, unknown>): Promise<void> {
    const reqId = String(data.req_id ?? "");
    try {
      const refusal = taskRefusal("agent");
      if (refusal) {
        this.sendJson({ type: "workspace_resp", req_id: reqId, error: refusal, code: "policy" });
        return;
      }
      const allowedPath = assertPathAllowed(deviceFilePath(String(data.path ?? "")));
      const rawDest = String(data.dest ?? "").trim();
      const destPath = deviceFilePath(rawDest);
      if (!(isAbsolute(destPath) || /^[A-Za-z]:[\\/]/.test(destPath))) {
        throw new WorkspaceError(`要写到的位置必须是绝对路径：${rawDest}`);
      }
      assertPathAllowed(destPath);
      assertNotSensitivePath(destPath);
      const r = await writeOnSource(allowedPath, { ...data, dest: destPath });
      this.log(`Wrote ${r.path} (${r.size} bytes) for an agent on another device${r.backup ? `, backup ${r.backup}` : ""}`);
      this.sendJson({ type: "workspace_resp", req_id: reqId, ...r });
    } catch (e) {
      this.sendJson({ type: "workspace_resp", req_id: reqId, error: e instanceof Error ? e.message : String(e), code: e instanceof WorkspaceError ? e.code : "failed" });
    }
  }

  /** Another device is about to continue a Claude Code, Codex, or WorkBuddy session that is here: where its transcript is, for the server to fetch. */
  private async handleSessionExport(data: Record<string, unknown>): Promise<void> {
    const reqId = String(data.req_id ?? "");
    const sid = String(data.session_id ?? "");
    const tool = String(data.tool ?? "claude").toLowerCase();
    try {
      const r =
        tool === "codex"
          ? await exportCodexSession(sid)
          : tool === "workbuddy"
            ? await exportWorkbuddySession(sid)
            : await exportClaudeSession(sid);
      this.log(`Session export (${tool}) of ${sid}: ${r.size} bytes`);
      this.sendJson({ type: "workspace_resp", req_id: reqId, ...r });
    } catch (e) {
      this.sendJson({ type: "workspace_resp", req_id: reqId, error: e instanceof Error ? e.message : String(e), code: "not_found" });
    }
  }

  /** Memento renamed a conversation: propagate the title back to the local CLI / Desktop session store. */
  private async handleSessionRename(data: Record<string, unknown>): Promise<void> {
    const tool = String(data.tool ?? "").trim().toLowerCase();
    const sid = String(data.session_id ?? "").trim();
    const title = String(data.title ?? "").trim();
    if (!tool || !sid || !title) return;
    try {
      const r = await renameLocalSession(tool, sid, title);
      if (r.updated) {
        this.log(`Renamed local ${tool} session ${sid.slice(0, 8)} -> ${title.slice(0, 40)} (${r.detail ?? "ok"})`);
      }
    } catch (e) {
      this.log(`Local session rename (${tool} ${sid.slice(0, 8)}) failed: ${e instanceof Error ? e.message : e}`);
    }
  }

  /** Sign an agent CLI in from the web page: status / start / submit / poll / cancel. Links and codes never go to the log. */
  private async handleAgentLogin(data: Record<string, unknown>): Promise<void> {
    const reqId = String(data.req_id ?? "");
    const action = String(data.action ?? "status");
    const agent = String(data.agent ?? "") as LoginAgent;
    try {
      if (action === "status" && !agent) {
        this.sendJson({ type: "agent_login_resp", req_id: reqId, agents: await this.logins.statusAll() });
        return;
      }
      if (!LOGIN_AGENTS.includes(agent)) throw new Error(`不认识的智能体：${agent}`);
      let state;
      if (action === "start") state = await this.logins.start(agent);
      else if (action === "submit") state = await this.logins.submit(agent, String(data.code ?? ""));
      else if (action === "poll") state = await this.logins.poll(agent);
      else if (action === "cancel") {
        this.logins.stop(agent);
        state = await this.logins.status(agent);
      } else state = await this.logins.status(agent);
      this.log(`Agent login ${agent} ${action}: ${state.state}`);
      this.sendJson({ type: "agent_login_resp", req_id: reqId, ...state });
    } catch (e) {
      this.sendJson({ type: "agent_login_resp", req_id: reqId, error: e instanceof Error ? e.message : String(e) });
    }
  }

  /** What an agent on another device changed in a directory here, and the commits it made. */
  private async handleWorkspaceApply(data: Record<string, unknown>): Promise<void> {
    const reqId = String(data.req_id ?? "");
    try {
      const refusal = taskRefusal("agent");
      if (refusal) {
        this.sendJson({ type: "workspace_resp", req_id: reqId, error: refusal, code: "policy" });
        return;
      }
      const { result: r, reply } = await applyWorkspaceRequest(assertPathAllowed(deviceFilePath(String(data.path ?? ""))), data);
      const commits = r.commits?.length ? `, ${r.commits.length} commit(s) ${r.committed === "branch" ? "on the branch" : `kept on ${r.commitBranch}`}` : "";
      const push = r.push ? `, push ${r.push.status}` : "";
      this.log(`Workspace patch of task ${String(data.task_id ?? "")}: ${r.applied ? "applied" : r.conflict ? `conflict, kept on ${r.branch ?? "patch file"}` : "saved"}${commits}${push}`);
      this.sendJson({ type: "workspace_resp", req_id: reqId, ...reply });
    } catch (e) {
      this.sendJson({ type: "workspace_resp", req_id: reqId, error: e instanceof Error ? e.message : String(e), code: e instanceof WorkspaceError ? e.code : "failed" });
    }
  }

  /** Returns structured per-file diffs (working tree or turn checkpoint) for the web Diff Reviewer. */
  private async handleGitDiff(data: Record<string, unknown>): Promise<void> {
    const reqId = String(data.req_id ?? "");
    try {
      const cwd = assertPathAllowed(deviceFilePath(String(data.cwd ?? "")));
      let filePath: string | undefined;
      if (typeof data.file_path === "string" && data.file_path.trim()) {
        const rawFp = data.file_path.trim();
        const candidate = isAbsolute(rawFp) ? deviceFilePath(rawFp) : resolve(cwd, rawFp);
        assertPathAllowed(candidate);
        assertNotSensitivePath(candidate);
        filePath = rawFp;
      }
      const res = await getGitDiff({
        cwd,
        baseRef: typeof data.base_ref === "string" ? data.base_ref : undefined,
        targetRef: typeof data.target_ref === "string" ? data.target_ref : undefined,
        filePath,
        env: await executionEnvironment(),
      });
      this.sendJson({ type: "git_resp", req_id: reqId, ...res });
    } catch (e) {
      this.sendJson({ type: "git_resp", req_id: reqId, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  /** Safely restores the working tree to a hidden Memento turn checkpoint ref. */
  private async handleGitCheckpointRestore(data: Record<string, unknown>): Promise<void> {
    const reqId = String(data.req_id ?? "");
    try {
      const refusal = taskRefusal("agent");
      if (refusal) {
        this.sendJson({ type: "git_resp", req_id: reqId, ok: false, error: refusal });
        return;
      }
      const cwd = assertPathAllowed(deviceFilePath(String(data.cwd ?? "")));
      const targetRef = String(data.target_ref ?? "");
      const res = await restoreGitCheckpoint({
        cwd,
        targetRef,
        env: await executionEnvironment(),
      });
      this.log(`Git checkpoint restore in ${cwd} -> ${targetRef}: ${res.ok ? "ok" : res.error}`);
      this.sendJson({ type: "git_resp", req_id: reqId, ...res });
    } catch (e) {
      this.sendJson({ type: "git_resp", req_id: reqId, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  /** One-click stage, commit, optional push, and optional GitHub PR creation on this device. */
  private async handleGitCommitPushPr(data: Record<string, unknown>): Promise<void> {
    const reqId = String(data.req_id ?? "");
    try {
      const refusal = taskRefusal("agent");
      if (refusal) {
        this.sendJson({ type: "git_resp", req_id: reqId, ok: false, error: refusal });
        return;
      }
      const cwd = assertPathAllowed(deviceFilePath(String(data.cwd ?? "")));
      const files = Array.isArray(data.files) ? data.files.map(String) : undefined;
      if (files) {
        for (const f of files) {
          const candidate = isAbsolute(f) ? deviceFilePath(f) : resolve(cwd, f);
          assertPathAllowed(candidate);
          assertNotSensitivePath(candidate);
        }
      }
      const res = await deliverGitChanges({
        cwd,
        message: String(data.message ?? ""),
        files,
        push: Boolean(data.push),
        createPr: Boolean(data.create_pr),
        prTitle: typeof data.pr_title === "string" ? data.pr_title : undefined,
        prBody: typeof data.pr_body === "string" ? data.pr_body : undefined,
        prBase: typeof data.pr_base === "string" ? data.pr_base : undefined,
        env: await executionEnvironment(),
      });
      this.log(`Git deliver in ${cwd}: ${res.ok ? res.summary ?? "ok" : res.error}`);
      this.sendJson({ type: "git_resp", req_id: reqId, ...res });
    } catch (e) {
      this.sendJson({ type: "git_resp", req_id: reqId, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  /** Inspects a persistent conversation worktree's branch, ahead commits, and dirty files. */
  private async handleGitWorktreeStatus(data: Record<string, unknown>): Promise<void> {
    const reqId = String(data.req_id ?? "");
    try {
      const worktreePath = assertPathAllowed(deviceFilePath(String(data.worktree_path ?? data.cwd ?? "")));
      const res = await TaskWorktree.status(worktreePath, await executionEnvironment());
      this.sendJson({ type: "git_resp", req_id: reqId, ...res });
    } catch (e) {
      this.sendJson({ type: "git_resp", req_id: reqId, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  /** Merges a conversation worktree branch back into its parent repo branch (`merge` / `squash` / `rebase`). */
  private async handleGitWorktreeMerge(data: Record<string, unknown>): Promise<void> {
    const reqId = String(data.req_id ?? "");
    try {
      const refusal = taskRefusal("agent");
      if (refusal) {
        this.sendJson({ type: "git_resp", req_id: reqId, ok: false, error: refusal });
        return;
      }
      const worktreePath = assertPathAllowed(deviceFilePath(String(data.worktree_path ?? "")));
      const repoRoot = data.repo_root ? assertPathAllowed(deviceFilePath(String(data.repo_root))) : undefined;
      const strategyRaw = String(data.strategy ?? "merge");
      const strategy = strategyRaw === "squash" || strategyRaw === "rebase" ? strategyRaw : "merge";
      const res = await TaskWorktree.mergeBack(
        {
          repoRoot,
          worktreePath,
          branch: typeof data.branch === "string" ? data.branch : undefined,
          strategy,
          targetBranch: typeof data.target_branch === "string" ? data.target_branch : undefined,
          message: typeof data.message === "string" ? data.message : undefined,
          cleanup: data.cleanup !== false,
        },
        await executionEnvironment(),
      );
      this.log(`Git worktree merge ${worktreePath} (${strategy}): ${res.ok ? res.summary ?? "ok" : res.error}`);
      this.sendJson({ type: "git_resp", req_id: reqId, ...res });
    } catch (e) {
      this.sendJson({ type: "git_resp", req_id: reqId, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  /** Removes a conversation worktree directory and optionally deletes its memento/* branch. */
  private async handleGitWorktreeCleanup(data: Record<string, unknown>): Promise<void> {
    const reqId = String(data.req_id ?? "");
    try {
      const refusal = taskRefusal("agent");
      if (refusal) {
        this.sendJson({ type: "git_resp", req_id: reqId, ok: false, error: refusal });
        return;
      }
      const worktreePath = assertPathAllowed(deviceFilePath(String(data.worktree_path ?? "")));
      const repoRoot = data.repo_root ? assertPathAllowed(deviceFilePath(String(data.repo_root))) : undefined;
      const res = await TaskWorktree.cleanup(
        {
          repoRoot,
          worktreePath,
          branch: typeof data.branch === "string" ? data.branch : undefined,
          deleteBranch: data.delete_branch !== false,
        },
        await executionEnvironment(),
      );
      this.log(`Git worktree cleanup ${worktreePath}: ${res.ok ? "ok" : res.error}`);
      this.sendJson({ type: "git_resp", req_id: reqId, ...res });
    } catch (e) {
      this.sendJson({ type: "git_resp", req_id: reqId, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
}
