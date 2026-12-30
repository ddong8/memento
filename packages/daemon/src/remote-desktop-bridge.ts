import { EventEmitter } from "node:events";

export const REMOTE_DESKTOP_SERVER_FRAME_TYPES = [
  "rd_probe",
  "rd_offer",
  "rd_ice",
  "rd_control",
  "rd_close",
] as const;

export type RemoteDesktopServerFrameType = (typeof REMOTE_DESKTOP_SERVER_FRAME_TYPES)[number];

export const REMOTE_DESKTOP_HOST_EMIT_TYPES = [
  "rd_ice",
  "rd_state",
  "rd_displays",
  "rd_ended",
] as const;

export type RemoteDesktopHostEmitType = (typeof REMOTE_DESKTOP_HOST_EMIT_TYPES)[number];

const ALLOWED_HOST_EMIT_TYPES = new Set<string>(REMOTE_DESKTOP_HOST_EMIT_TYPES);

export const DEFAULT_RD_PROBE_TIMEOUT_MS = 10_000;
export const DEFAULT_RD_OFFER_TIMEOUT_MS = 22_000;
export const RD_UNSUPPORTED_ERROR = "该设备当前未运行桌面客户端，暂不支持远程桌面（可使用远程终端）";
export const RD_TIMEOUT_ERROR = "桌面端响应超时";

export type RemoteDesktopSendWs = (message: Record<string, unknown>) => void;

export interface RemoteDesktopHostRegistration {
  supported: boolean;
  platform?: string;
}

export interface RemoteDesktopHostRegisterResult {
  supported: boolean;
  platform: string;
  changed: boolean;
}

export interface RemoteDesktopBridgeOptions {
  probeTimeoutMs?: number;
  offerTimeoutMs?: number;
  /** Optional host registration TTL in milliseconds; omit (or <= 0) to stay ready until explicitly unregistered. */
  hostTtlMs?: number;
  now?: () => number;
  onAvailabilityChange?: (supported: boolean) => void;
  log?: (message: string) => void;
}

interface PendingRemoteDesktopRequest {
  timer: NodeJS.Timeout;
  sendWs: RemoteDesktopSendWs;
  type: "rd_probe" | "rd_offer";
}

export function isAllowedRemoteDesktopHostEmitType(type: unknown): type is RemoteDesktopHostEmitType {
  return typeof type === "string" && ALLOWED_HOST_EMIT_TYPES.has(type);
}

/**
 * Bridges WebRTC Remote Desktop signaling frames between the daemon's server WebSocket
 * and the local Electron desktop host over the loopback LocalApi (SSE + POST).
 *
 * Emits:
 *   - "remote_desktop" (frame: Record<string, unknown>) for loopback SSE consumers
 *   - "availability" (supported: boolean) when host readiness changes
 */
export class RemoteDesktopBridge extends EventEmitter {
  supported = false;
  platform = "";
  registeredAt = 0;

  private lastActivityAt = 0;
  private readonly probeTimeoutMs: number;
  private readonly offerTimeoutMs: number;
  private readonly hostTtlMs: number | undefined;
  private readonly now: () => number;
  private readonly onAvailabilityChange: ((supported: boolean) => void) | undefined;
  private readonly log: (message: string) => void;
  private readonly pending = new Map<string, PendingRemoteDesktopRequest>();
  private disposed = false;

  constructor(options?: RemoteDesktopBridgeOptions) {
    super();
    this.probeTimeoutMs = Math.max(50, options?.probeTimeoutMs ?? DEFAULT_RD_PROBE_TIMEOUT_MS);
    this.offerTimeoutMs = Math.max(50, options?.offerTimeoutMs ?? DEFAULT_RD_OFFER_TIMEOUT_MS);
    this.hostTtlMs = options?.hostTtlMs !== undefined && options.hostTtlMs > 0 ? options.hostTtlMs : undefined;
    this.now = options?.now ?? (() => Date.now());
    this.onAvailabilityChange = options?.onAvailabilityChange;
    this.log = options?.log ?? (() => {});
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  /** Whether a desktop host is currently registered (and within the optional TTL). */
  hasActiveSseHost(): boolean {
    if (this.disposed || !this.supported) return false;
    if (this.hostTtlMs !== undefined) {
      const lastSeen = Math.max(this.registeredAt, this.lastActivityAt);
      if (lastSeen <= 0 || this.now() - lastSeen > this.hostTtlMs) {
        return false;
      }
    }
    return true;
  }

  /** Updates desktop host readiness and notifies listeners when effective availability changes. */
  registerHost(input: RemoteDesktopHostRegistration): RemoteDesktopHostRegisterResult {
    if (this.disposed) {
      return { supported: false, platform: this.platform, changed: false };
    }
    const wasAvailable = this.hasActiveSseHost();
    const nextSupported = Boolean(input.supported);
    if (nextSupported) {
      this.supported = true;
      if (typeof input.platform === "string" && input.platform.trim()) {
        this.platform = input.platform.trim();
      }
      const ts = this.now();
      this.registeredAt = ts;
      this.lastActivityAt = ts;
    } else {
      this.supported = false;
      this.registeredAt = 0;
      this.lastActivityAt = 0;
      if (typeof input.platform === "string") {
        this.platform = input.platform.trim();
      }
      this.failAllPending(RD_UNSUPPORTED_ERROR, { supported: false });
    }

    const nowAvailable = this.hasActiveSseHost();
    const changed = wasAvailable !== nowAvailable;
    if (changed) {
      this.log(
        `Remote desktop host ${nowAvailable ? "registered" : "unregistered"}${this.platform ? ` (${this.platform})` : ""}`,
      );
      this.onAvailabilityChange?.(nowAvailable);
      this.emit("availability", nowAvailable);
    }
    return { supported: nowAvailable, platform: this.platform, changed };
  }

  /** Handles an incoming server WS frame (`rd_probe`, `rd_offer`, `rd_ice`, `rd_control`, `rd_close`). */
  handleServerFrame(frame: Record<string, unknown>, sendWs: RemoteDesktopSendWs): void {
    if (this.disposed) return;
    const type = typeof frame.type === "string" ? frame.type : "";
    if (type === "rd_probe" || type === "rd_offer") {
      const reqId = typeof frame.req_id === "string"
        ? frame.req_id.trim()
        : frame.req_id != null
          ? String(frame.req_id).trim()
          : "";
      if (!this.hasActiveSseHost()) {
        sendWs({
          type: "rd_reply",
          req_id: reqId,
          ok: false,
          supported: false,
          error: RD_UNSUPPORTED_ERROR,
        });
        return;
      }

      if (reqId) {
        const prev = this.pending.get(reqId);
        if (prev) {
          clearTimeout(prev.timer);
          this.pending.delete(reqId);
        }
        const timeoutMs = type === "rd_probe" ? this.probeTimeoutMs : this.offerTimeoutMs;
        const timer = setTimeout(() => {
          const entry = this.pending.get(reqId);
          if (!entry) return;
          this.pending.delete(reqId);
          entry.sendWs({
            type: "rd_reply",
            req_id: reqId,
            ok: false,
            error: RD_TIMEOUT_ERROR,
          });
        }, timeoutMs);
        timer.unref?.();
        this.pending.set(reqId, { timer, sendWs, type });
      }
      this.emit("remote_desktop", frame);
      return;
    }

    if (type === "rd_ice" || type === "rd_control" || type === "rd_close") {
      if (this.hasActiveSseHost()) {
        this.emit("remote_desktop", frame);
      }
    }
  }

  /** Clears pending timeout for `reqId` and forwards desktop's reply over WS as `rd_reply`. */
  handleHostReply(reqId: string, payload: Record<string, unknown>, sendWs?: RemoteDesktopSendWs): boolean {
    if (this.disposed) return false;
    const id = String(reqId ?? "").trim();
    if (!id) return false;
    if (this.supported) {
      this.lastActivityAt = this.now();
    }
    const entry = this.pending.get(id);
    if (entry) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
    }
    const effectiveSend = sendWs ?? entry?.sendWs;
    if (!effectiveSend) return false;
    effectiveSend({
      ...payload,
      type: "rd_reply",
      req_id: id,
    });
    return true;
  }

  /** Validates an outbound desktop event against the allowlist and forwards it over WS. */
  handleHostEmit(event: Record<string, unknown>, sendWs: RemoteDesktopSendWs): boolean {
    if (this.disposed || !event || typeof event !== "object") return false;
    if (!isAllowedRemoteDesktopHostEmitType(event.type)) {
      return false;
    }
    if (this.supported) {
      this.lastActivityAt = this.now();
    }
    sendWs(event);
    return true;
  }

  private failAllPending(error: string, extra?: Record<string, unknown>): void {
    for (const [reqId, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(reqId);
      entry.sendWs({
        type: "rd_reply",
        req_id: reqId,
        ok: false,
        ...extra,
        error,
      });
    }
  }

  /** Releases all pending timers and event listeners. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
    }
    this.pending.clear();
    this.supported = false;
    this.registeredAt = 0;
    this.lastActivityAt = 0;
    this.removeAllListeners();
  }
}
