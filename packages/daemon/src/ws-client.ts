import { randomUUID } from "node:crypto";

import WebSocket from "ws";

import { handleAgentLlmRequest } from "./agent-llm-bridge.js";
import { AgentLogins } from "./agent-login.js";
import { probeCapabilities } from "./capabilities.js";
import { serverOrigin, type CollectorConfig } from "./config.js";
import { logDaemonDiagIfUnexpected } from "./diag-log.js";
import { resetExecutionEnvironmentCache } from "./exec-env.js";
import { deviceFilePath } from "./file-path.js";
import { createDirectory, listDirectories } from "./fs-browse.js";
import { assertPathAllowed } from "./managed-policy.js";
import { P2PHost } from "./p2p.js";
import { fetchLocal, listeningPorts, type PreviewRequest } from "./preview.js";
import { probeAllQuotas } from "./quotas.js";
import { RemoteDesktopBridge } from "./remote-desktop-bridge.js";
import { streamHostDownload, type ServerRoute } from "./server-route.js";
import { cancelSourceExec, execStatus, sourceCommandsActive } from "./source-exec.js";
import { computeBackoffWithJitter, parseTaskDispatch, TaskRunner } from "./task-runner.js";
import { isEphemeralTaskId, isUnisolatedVitestHome, TaskResultOutbox } from "./task-outbox.js";
import { TerminalManager } from "./terminal.js";
import { WorkspaceError } from "./workspace.js";
import { flushPendingPatches, type Relay } from "./workspace-sync.js";
import {
  handleGitCheckpointRestore,
  handleGitCommitPushPr,
  handleGitDiff,
  handleGitWorktreeCleanup,
  handleGitWorktreeMerge,
  handleGitWorktreeStatus,
} from "./ws-client/git-handlers.js";
import {
  capabilitiesPayloadSignature,
  estimateOutboxBytes,
  MAX_PENDING_OUTBOX_BYTES,
  maxAttachmentBytes,
  NON_QUEUED_OFFLINE_TYPES,
  parseTaskInputMedia,
  PING_MS,
  PONG_STALE_MS,
  PROBE_TIMEOUT_MS,
  QUOTA_DEBOUNCE_MS,
  QUOTA_DEDUP_WINDOW_MS,
  QUOTA_EVERY_PINGS,
  QUOTA_PUSH_COOLDOWN_MS,
  REROUTE_CLOSE_GRACE_MS,
  taskSocketUrl,
  type WsHandlerContext,
  type WsLog,
  type WsProbeResult,
  type WsTimingOptions as BaseWsTimingOptions,
} from "./ws-client/protocol.js";
import { handleAgentLogin, handleSessionExport, handleSessionRename, handleTermOpen } from "./ws-client/session-handlers.js";
import { WsTelemetryReporter, type QuotaReportOptions } from "./ws-client/telemetry.js";
import { DeviceFileReader, downloadPublicServerFile, fetchServerFileFromServer } from "./ws-client/transfer.js";
import {
  handleWorkspaceApply,
  handleWorkspaceCommit,
  handleWorkspaceExec,
  handleWorkspaceExport,
  handleWorkspaceGet,
  handleWorkspacePut,
} from "./ws-client/workspace-handlers.js";

export interface WsTimingOptions extends BaseWsTimingOptions {
  /** Custom root directory for the durable local `task_finished` disk outbox. */
  outboxDir?: string;
}

export { capabilitiesPayloadSignature, taskSocketUrl, type WsProbeResult };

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
  private _resultOutbox: TaskResultOutbox;
  /** Tracks which open WebSocket instance already transmitted each persisted `task_finished` frame. */
  private readonly outboxSentSockets = new Map<string, WebSocket>();
  private readonly outboxDirOverride?: string;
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
  private commandsPending: (() => void) | undefined;
  private unauthorized: (() => Promise<boolean>) | undefined;
  /** Requests this device made to the server (ws_relay), waiting for its ws_relay_reply. */
  private readonly relayWaiting = new Map<string, { resolve: (r: Record<string, unknown>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private pendingPatchTimer: NodeJS.Timeout | undefined;
  private pendingPatchInitialTimer: NodeJS.Timeout | undefined;
  private pendingOutboxBytes = 0;
  private readonly telemetry: WsTelemetryReporter;
  private readonly fileReader: DeviceFileReader;
  private readonly handlerCtx: WsHandlerContext;
  /** Agent CLI sign-ins driven from the web page (a server nobody sits at). */
  private readonly logins = new AgentLogins(() => void this.reportCapabilities(true));
  /** Terminals the web app opened on this device */
  readonly terminals = new TerminalManager((m) => this.sendJson(m));
  /** WebRTC Remote Desktop signaling bridge to the local Electron desktop host. */
  readonly remoteDesktopBridge: RemoteDesktopBridge;
  private readonly ownsRemoteDesktopBridge: boolean;

  constructor(
    private config: CollectorConfig,
    private readonly log: WsLog = () => {},
    private readonly onConnection: (online: boolean) => void = () => {},
    timings?: WsTimingOptions,
  ) {
    this.pingIntervalMs = timings?.pingIntervalMs ?? PING_MS;
    this.staleTimeoutMs = timings?.staleTimeoutMs ?? PONG_STALE_MS;
    this.rerouteCloseGraceMs = timings?.rerouteCloseGraceMs ?? REROUTE_CLOSE_GRACE_MS;
    this.probeTimeoutMs = timings?.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
    this.outboxDirOverride = timings?.outboxDir;
    this._resultOutbox = new TaskResultOutbox({
      deviceId: config.deviceId,
      serverOrigin: serverOrigin(config.serverUrl),
      outboxDir: timings?.outboxDir,
      disabled: isUnisolatedVitestHome(timings?.outboxDir),
      log: this.log,
    });
    this.hydratePendingOutboxFromDisk({ expireExhausted: true });
    this.ownsRemoteDesktopBridge = !timings?.remoteDesktopBridge;
    this.remoteDesktopBridge = timings?.remoteDesktopBridge ?? new RemoteDesktopBridge({ log: this.log });
    const baseProbeCapabilities = timings?.probeCapabilities ?? probeCapabilities;
    this.telemetry = new WsTelemetryReporter({
      quotaDebounceMs: timings?.quotaDebounceMs ?? QUOTA_DEBOUNCE_MS,
      quotaPushCooldownMs: timings?.quotaPushCooldownMs ?? QUOTA_PUSH_COOLDOWN_MS,
      quotaDedupWindowMs: timings?.quotaDedupWindowMs ?? QUOTA_DEDUP_WINDOW_MS,
      probeQuotas: timings?.probeQuotas ?? probeAllQuotas,
      probeCapabilities: (home, opts) =>
        baseProbeCapabilities(home, { ...opts, remoteDesktopSupported: this.remoteDesktopBridge.hasActiveSseHost() }),
      isDisposed: () => this.disposed,
      isConnected: () => this.connected,
      sendJson: (m) => this.sendJson(m),
      log: this.log,
    });
    this.fileReader = new DeviceFileReader((m) => this.sendJson(m));
    this.handlerCtx = {
      sendJson: (m) => this.sendJson(m),
      log: this.log,
      resolveAllowedPath: (path) => assertPathAllowed(deviceFilePath(path)),
    };
    this.runner = new TaskRunner((m) => this.sendJson(m), log);
    this.runner.relay = this.relay;
    this.runner.fetchServerFile = (urlPath, signal) => this.fetchServerFile(urlPath, signal);
    this.runner.downloadServerFile = (urlPath, destPath, signal) => this.downloadServerFile(urlPath, destPath, signal);
    this.p2p = new P2PHost(log);
  }

  /** Stream a server-hosted file (such as a signed `/api/media/file/...` chat attachment) straight to disk with constant memory. */
  private async downloadServerFile(urlPath: string, destPath: string, signal?: AbortSignal): Promise<number> {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Download aborted");
    const clean = String(urlPath || "").trim();
    if (!clean.startsWith("/api/")) throw new Error(`Refusing non-API server file path: ${clean}`);
    const maxBytes = maxAttachmentBytes();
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
    return downloadPublicServerFile(publicUrl, headers, destPath, { maxBytes, idleTimeoutMs, signal });
  }

  /** Download a server-hosted file into memory (kept for legacy callers/tests). */
  private fetchServerFile(urlPath: string, signal?: AbortSignal): Promise<Buffer> {
    return fetchServerFileFromServer(this.config, this.route, urlPath, signal);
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

  get resultOutbox(): TaskResultOutbox {
    return this._resultOutbox;
  }

  updateConfig(config: CollectorConfig): void {
    const prevDeviceId = this.config.deviceId;
    const prevOrigin = serverOrigin(this.config.serverUrl);
    const nextOrigin = serverOrigin(config.serverUrl);
    this.config = config;
    if (config.deviceId !== prevDeviceId || nextOrigin !== prevOrigin) {
      this._resultOutbox = new TaskResultOutbox({
        deviceId: config.deviceId,
        serverOrigin: nextOrigin,
        outboxDir: this.outboxDirOverride,
        disabled: isUnisolatedVitestHome(this.outboxDirOverride),
        log: this.log,
      });
      this.outboxSentSockets.clear();
      this.hydratePendingOutboxFromDisk({ expireExhausted: true });
    }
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

  /** Mirrors the telemetry reporter's pending quota refresh debounce timer. */
  private get quotaRefreshTimer(): NodeJS.Timeout | undefined {
    return this.telemetry.quotaRefreshTimer;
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
    clearTimeout(this.pendingPatchInitialTimer);
    this.pendingPatchInitialTimer = undefined;
    this.telemetry.clearSessionState();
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
    if (this.ownsRemoteDesktopBridge) this.remoteDesktopBridge.dispose();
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
        this.telemetry.resetOnConnect();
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
          this.flushPendingOutbox({ fromReconnect: true });
          this.reportRunningTasks();
          this.telemetry.resetQuotaSignature();
          void this.reportQuotas({ explicit: true });
          this.schedulePendingPatches();
          // Immediately drain any offline commands (e.g. queued session_rename / resync) upon reconnect
          this.commandsPending?.();
          break;
        case "task_finished_ack": {
          const taskId = data.task_id != null ? String(data.task_id).trim() : "";
          if (taskId) {
            this.resultOutbox.ack(taskId);
            this.outboxSentSockets.delete(taskId);
            this.removeQueuedTaskFinished(taskId);
          }
          break;
        }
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
            this.runner.input(
              String(data.task_id),
              String(data.input),
              data.question_id != null ? String(data.question_id) : undefined,
              parseTaskInputMedia(data),
            );
          }
          break;
        case "p2p_offer": {
          const reqId = String(data.req_id ?? "");
          const ice = Array.isArray(data.ice_servers) ? data.ice_servers.map(String) : [];
          void this.p2p.answer(String(data.sdp ?? ""), ice).then((res) => this.sendJson({ type: "p2p_answer", req_id: reqId, ...res }));
          break;
        }
        case "rd_probe":
        case "rd_offer":
        case "rd_ice":
        case "rd_control":
        case "rd_close":
          this.remoteDesktopBridge.handleServerFrame(data, (m) => this.sendJson(m));
          break;
        case "file_stat_req":
          void this.fileReader.handleFileStat(String(data.req_id ?? ""), String(data.path ?? ""));
          break;
        case "file_chunk_req":
          void this.fileReader.handleFileChunk(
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
          void handleWorkspaceExport(this.handlerCtx, data);
          break;
        case "workspace_apply_req":
          void handleWorkspaceApply(this.handlerCtx, data);
          break;
        case "workspace_exec_req":
          void handleWorkspaceExec(this.handlerCtx, data);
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
          void handleWorkspaceCommit(this.handlerCtx, data);
          break;
        case "workspace_get_req":
          void handleWorkspaceGet(this.handlerCtx, data);
          break;
        case "workspace_put_req":
          void handleWorkspacePut(this.handlerCtx, data);
          break;
        case "session_export_req":
          void handleSessionExport(this.handlerCtx, data);
          break;
        case "session_rename":
          void handleSessionRename(this.handlerCtx, data);
          break;
        case "agent_llm_req":
          void handleAgentLlmRequest(this.handlerCtx, data);
          break;
        case "agent_login_req":
          void handleAgentLogin(this.handlerCtx, this.logins, data);
          break;
        case "git_diff_req":
          void handleGitDiff(this.handlerCtx, data);
          break;
        case "term_open":
          handleTermOpen(this.handlerCtx, this.terminals, data);
          break;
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
          void handleGitCheckpointRestore(this.handlerCtx, data);
          break;
        case "git_commit_push_pr_req":
          void handleGitCommitPushPr(this.handlerCtx, data);
          break;
        case "git_worktree_status_req":
          void handleGitWorktreeStatus(this.handlerCtx, data);
          break;
        case "git_worktree_merge_req":
          void handleGitWorktreeMerge(this.handlerCtx, data);
          break;
        case "git_worktree_cleanup_req":
          void handleGitWorktreeCleanup(this.handlerCtx, data);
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

  private removeQueuedTaskFinished(taskId: string): void {
    for (let i = this.pendingOutbox.length - 1; i >= 0; i--) {
      const m = this.pendingOutbox[i]!;
      if (m.type === "task_finished" && String(m.task_id ?? "") === taskId) {
        this.pendingOutbox.splice(i, 1);
        this.pendingOutboxBytes = Math.max(0, this.pendingOutboxBytes - estimateOutboxBytes(m));
      }
    }
    if (this.pendingOutbox.length === 0) this.pendingOutboxBytes = 0;
  }

  private hydratePendingOutboxFromDisk(opts?: { expireExhausted?: boolean; skipSentOnSocket?: WebSocket }): void {
    const persisted = this.resultOutbox.loadPending({ expireExhausted: opts?.expireExhausted ?? false });
    if (persisted.length === 0) return;

    const existingIds = new Set<string>();
    for (const m of this.pendingOutbox) {
      if (m.type === "task_finished" && typeof m.task_id === "string" && m.task_id) {
        existingIds.add(m.task_id);
      }
    }

    const toPrepend: Record<string, unknown>[] = [];
    for (const entry of persisted) {
      if (existingIds.has(entry.taskId)) continue;
      if (opts?.skipSentOnSocket && this.outboxSentSockets.get(entry.taskId) === opts.skipSentOnSocket) {
        continue;
      }
      toPrepend.push(entry.payload);
      existingIds.add(entry.taskId);
    }

    if (toPrepend.length === 0) return;
    this.pendingOutbox.unshift(...toPrepend);
    for (const m of toPrepend) {
      this.pendingOutboxBytes += estimateOutboxBytes(m);
    }
  }

  private notePersistedResultSent(message: Record<string, unknown>, ws: WebSocket): void {
    if (message.type !== "task_finished" || typeof message.task_id !== "string") return;
    const taskId = message.task_id.trim();
    if (!taskId || isEphemeralTaskId(taskId)) return;
    this.outboxSentSockets.set(taskId, ws);
    this.resultOutbox.recordSent(taskId);
  }

  private enqueuePending(message: Record<string, unknown>): void {
    const type = String(message.type ?? "");
    if (!type || NON_QUEUED_OFFLINE_TYPES.has(type)) return;

    // Idempotent deduplication: avoid duplicate chunks or task_finished frames on reconnect
    if (type === "task_chunk" && message.task_id && message.seq !== undefined) {
      const exists = this.pendingOutbox.some(
        (m) => m.type === "task_chunk" && m.task_id === message.task_id && m.seq === message.seq,
      );
      if (exists) return;
    }
    if (type === "task_finished" && typeof message.task_id === "string" && message.task_id) {
      const existingIdx = this.pendingOutbox.findIndex(
        (m) => m.type === "task_finished" && m.task_id === message.task_id,
      );
      if (existingIdx !== -1) {
        const prev = this.pendingOutbox[existingIdx]!;
        this.pendingOutboxBytes = Math.max(0, this.pendingOutboxBytes - estimateOutboxBytes(prev));
        this.pendingOutbox[existingIdx] = message;
        this.pendingOutboxBytes += estimateOutboxBytes(message);
        return;
      }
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

    // Persist non-ephemeral task_finished to disk BEFORE attempting ws.send so offline completions
    // and half-open disconnects survive daemon restarts until the server acknowledges them.
    if (type === "task_finished" && typeof message.task_id === "string") {
      const taskId = message.task_id.trim();
      if (taskId && !isEphemeralTaskId(taskId)) {
        this.resultOutbox.save(message);
      }
    }

    // Preserve strict FIFO order: flush pending messages before sending new frames on an open socket
    if (ws?.readyState === WebSocket.OPEN) {
      if (this.pendingOutbox.length > 0) {
        this.flushPendingOutbox();
      }
      if (this.pendingOutbox.length === 0) {
        try {
          ws.send(JSON.stringify(message));
          this.notePersistedResultSent(message, ws);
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
    const persistedPending = this.resultOutbox.pendingTaskIds();
    this.sendJson({
      type: "running_tasks",
      task_ids: [...new Set([...this.runner.activeTaskIds, ...finishing, ...persistedPending])],
      // How long it has run (not a start time: the server's clock may differ from this device's)
      uptime_ms: Math.round(process.uptime() * 1000),
    });
  }

  private flushPendingOutbox(opts?: { fromReconnect?: boolean }): void {
    const ws = this.ws;
    if (ws?.readyState !== WebSocket.OPEN) return;
    if (opts?.fromReconnect) {
      this.hydratePendingOutboxFromDisk({ expireExhausted: true, skipSentOnSocket: ws });
    }
    if (this.pendingOutbox.length === 0) return;
    this.log(`Flushing ${this.pendingOutbox.length} queued messages after reconnect...`);
    while (this.pendingOutbox.length > 0) {
      const msg = this.pendingOutbox[0]!;
      try {
        ws.send(JSON.stringify(msg));
        this.pendingOutbox.shift();
        this.pendingOutboxBytes = Math.max(0, this.pendingOutboxBytes - estimateOutboxBytes(msg));
        this.notePersistedResultSent(msg, ws);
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

  reportCapabilities(force = false): Promise<void> {
    return this.telemetry.reportCapabilities(force);
  }

  private reportQuotas(options?: QuotaReportOptions): Promise<void> {
    return this.telemetry.reportQuotas(options);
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
}
