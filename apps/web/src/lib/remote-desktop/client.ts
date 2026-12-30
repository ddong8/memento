import {
  REMOTE_DESKTOP_CONTROL_CHANNEL,
  clampNormalizedCoord,
  type RemoteDesktopDisplayInfo,
  type RemoteDesktopHostMessage,
  type RemoteDesktopHostStats,
  type RemoteDesktopIceServer,
  type RemoteDesktopInputMessage,
  type RemoteDesktopPermissions,
  type RemoteDesktopQuality,
} from "@memento/core";
import {
  closeRemoteDesktopSession,
  createRemoteDesktopSession,
  sendRemoteDesktopControl,
  sendRemoteDesktopIceCandidate,
  sendRemoteDesktopOffer,
  subscribeRemoteDesktopEvents,
} from "../api/remote-desktop";

export interface VideoRectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface MappedVideoPoint {
  x: number;
  y: number;
  inside: boolean;
}

/**
 * Maps browser client pointer coordinates onto normalized [0..1] remote display coordinates.
 * In `"contain"` mode, computes the exact rendered media sub-rectangle inside the element,
 * eliminating letterbox (top/bottom) and pillarbox (left/right) offsets with 0px click error.
 */
export function mapPointerToVideoNormalized(
  clientX: number,
  clientY: number,
  videoRect: VideoRectLike,
  videoWidth: number,
  videoHeight: number,
  fitMode: "contain" | "actual",
): MappedVideoPoint {
  if (
    !Number.isFinite(clientX) ||
    !Number.isFinite(clientY) ||
    !Number.isFinite(videoRect.width) ||
    !Number.isFinite(videoRect.height) ||
    videoRect.width <= 0 ||
    videoRect.height <= 0 ||
    !Number.isFinite(videoWidth) ||
    !Number.isFinite(videoHeight) ||
    videoWidth <= 0 ||
    videoHeight <= 0
  ) {
    return { x: 0, y: 0, inside: false };
  }

  let renderLeft = videoRect.left;
  let renderTop = videoRect.top;
  let renderWidth = videoRect.width;
  let renderHeight = videoRect.height;

  if (fitMode === "contain") {
    const containerAspect = videoRect.width / videoRect.height;
    const videoAspect = videoWidth / videoHeight;
    if (videoAspect > containerAspect) {
      // Letterboxing: black bars on top & bottom
      renderWidth = videoRect.width;
      renderHeight = videoRect.width / videoAspect;
      renderLeft = videoRect.left;
      renderTop = videoRect.top + (videoRect.height - renderHeight) / 2;
    } else {
      // Pillarboxing: black bars on left & right
      renderHeight = videoRect.height;
      renderWidth = videoRect.height * videoAspect;
      renderLeft = videoRect.left + (videoRect.width - renderWidth) / 2;
      renderTop = videoRect.top;
    }
  }

  const relX = clientX - renderLeft;
  const relY = clientY - renderTop;
  const inside = relX >= 0 && relX <= renderWidth && relY >= 0 && relY <= renderHeight;

  return {
    x: clampNormalizedCoord(relX / renderWidth),
    y: clampNormalizedCoord(relY / renderHeight),
    inside,
  };
}

export type MouseMoveMessage = Extract<RemoteDesktopInputMessage, { type: "mouse_move" }>;

export interface MouseMoveCoalescer {
  push: (x: number, y: number, displayId?: string) => void;
  flush: () => void;
  cancel: () => void;
  hasPending: () => boolean;
}

/**
 * Coalesces high-frequency pointer moves to ~60Hz (default 16ms) so slow networks
 * never accumulate stale cursor queues. Call `flush()` immediately before clicks
 * or button releases so they always land on the exact latest pointer position.
 */
export function createMouseMoveCoalescer(
  sendFn: (msg: MouseMoveMessage) => void,
  intervalMs = 16,
): MouseMoveCoalescer {
  const stepMs = Math.max(1, intervalMs);
  let lastSentAt = -Infinity;
  let pending: { x: number; y: number; displayId?: string } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const emit = (point: { x: number; y: number; displayId?: string }) => {
    lastSentAt = Date.now();
    sendFn({
      type: "mouse_move",
      x: clampNormalizedCoord(point.x),
      y: clampNormalizedCoord(point.y),
      ...(point.displayId ? { displayId: point.displayId } : {}),
    });
  };

  const flush = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (!pending) return;
    const next = pending;
    pending = null;
    emit(next);
  };

  const push = (x: number, y: number, displayId?: string) => {
    const point = {
      x: clampNormalizedCoord(x),
      y: clampNormalizedCoord(y),
      ...(displayId ? { displayId } : {}),
    };
    const now = Date.now();
    const elapsed = now - lastSentAt;
    if (elapsed >= stepMs && timer === null) {
      pending = null;
      emit(point);
      return;
    }
    pending = point;
    if (timer === null) {
      const wait = Math.max(1, stepMs - Math.max(0, elapsed));
      timer = setTimeout(() => {
        timer = null;
        flush();
      }, wait);
    }
  };

  const cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    pending = null;
  };

  return {
    push,
    flush,
    cancel,
    hasPending: () => pending !== null,
  };
}

/**
 * Smooth pointer acceleration curve for mobile virtual trackpad mode:
 * fine slow drags stay 1:1 for clicking small controls, while rapid swipes
 * accelerate smoothly across high-DPI desktop monitors.
 */
export function applyTrackpadAcceleration(dx: number, dy: number): { dx: number; dy: number } {
  const speed = Math.hypot(dx, dy);
  if (speed <= 0.001) return { dx: 0, dy: 0 };
  const gain = speed < 3 ? 1 : Math.min(2.8, 1 + Math.pow(speed - 3, 0.72) * 0.14);
  return {
    dx: dx * gain,
    dy: dy * gain,
  };
}

export type RemoteDesktopConnectionState =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnected"
  | "failed";

export interface RemoteDesktopTelemetry {
  rttMs: number | null;
  fps: number | null;
  bitrateKbps: number | null;
  codec: string | null;
  connectionType: "p2p" | "turn" | "unknown";
  width: number | null;
  height: number | null;
  dataChannelOpen: boolean;
}

export interface RemoteDesktopClientCallbacks {
  onStateChange?: (state: RemoteDesktopConnectionState, detail?: string) => void;
  onStream?: (stream: MediaStream) => void;
  onTelemetry?: (telemetry: RemoteDesktopTelemetry) => void;
  onDisplays?: (displays: RemoteDesktopDisplayInfo[], activeDisplayId?: string) => void;
  onPermissions?: (permissions: RemoteDesktopPermissions) => void;
  onClipboard?: (text: string) => void;
  onNotice?: (level: "info" | "warn" | "error", message: string) => void;
  onEnded?: (reason: string) => void;
}

export interface RemoteDesktopClientOptions {
  deviceId: string;
  displayId?: string;
  quality?: RemoteDesktopQuality;
  audio?: boolean;
  viewOnly?: boolean;
  callbacks?: RemoteDesktopClientCallbacks;
}

const VIEW_ONLY_ALLOWED_TYPES = new Set<RemoteDesktopInputMessage["type"]>([
  "switch_display",
  "set_quality",
  "set_audio",
  "clipboard_get",
  "wake_display",
  "release_all",
  "ping",
]);

const HTTP_CONTROL_FALLBACK_TYPES = new Set<RemoteDesktopInputMessage["type"]>([
  "switch_display",
  "set_quality",
  "set_audio",
  "clipboard_set",
  "clipboard_get",
  "wake_display",
  "release_all",
  "shortcut",
  "text",
]);

function normalizeCodecName(mimeType: string | undefined): string | null {
  if (!mimeType) return null;
  const lower = mimeType.toLowerCase();
  if (lower.includes("h264")) return "H.264";
  if (lower.includes("h265") || lower.includes("hevc")) return "H.265";
  if (lower.includes("vp9")) return "VP9";
  if (lower.includes("vp8")) return "VP8";
  if (lower.includes("av1")) return "AV1";
  const parts = mimeType.split("/");
  return parts[1]?.toUpperCase() ?? mimeType;
}

function normalizeSdp(raw: string | undefined | null): string {
  if (typeof raw !== "string") return "";
  const lines = raw
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .filter((line) => line.length > 0);
  if (lines.length === 0) return "";
  return `${lines.join("\r\n")}\r\n`;
}

function preferH264Codec(transceiver: RTCRtpTransceiver): void {
  if (typeof transceiver.setCodecPreferences !== "function") return;
  if (typeof RTCRtpReceiver === "undefined" || typeof RTCRtpReceiver.getCapabilities !== "function") return;
  try {
    const caps = RTCRtpReceiver.getCapabilities("video");
    if (!caps?.codecs?.length) return;
    const h264: RTCRtpCodec[] = [];
    const others: RTCRtpCodec[] = [];
    for (const codec of caps.codecs) {
      if (codec.mimeType.toLowerCase() === "video/h264") {
        h264.push(codec);
      } else {
        others.push(codec);
      }
    }
    if (h264.length > 0) {
      transceiver.setCodecPreferences([...h264, ...others]);
    }
  } catch {
    // Browser rejected codec preference order; fall back to default SDP negotiation
  }
}

export class RemoteDesktopClient {
  private readonly deviceId: string;
  private readonly callbacks: RemoteDesktopClientCallbacks;
  private displayId?: string;
  private quality: RemoteDesktopQuality;
  private audio: boolean;
  private viewOnly: boolean;

  private sessionId: string | null = null;
  private platform: string | undefined;
  private displays: RemoteDesktopDisplayInfo[] = [];
  private permissions: RemoteDesktopPermissions | undefined;
  private iceServers: RemoteDesktopIceServer[] = [];
  private hasTurn = false;
  private state: RemoteDesktopConnectionState = "idle";

  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private mediaStream: MediaStream | null = null;
  private unsubscribeSse: (() => void) | null = null;
  private pendingRemoteIce: RTCIceCandidateInit[] = [];
  private remoteDescriptionApplied = false;

  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private prevVideoBytes: number | null = null;
  private prevVideoTimestamp: number | null = null;
  private lastPongRttMs: number | null = null;
  private lastHostStats: RemoteDesktopHostStats | null = null;
  private lastTelemetry: RemoteDesktopTelemetry = {
    rttMs: null,
    fps: null,
    bitrateKbps: null,
    codec: null,
    connectionType: "unknown",
    width: null,
    height: null,
    dataChannelOpen: false,
  };

  private readonly mouseCoalescer: MouseMoveCoalescer;
  private boundBlur: (() => void) | null = null;
  private boundVisibility: (() => void) | null = null;
  private closed = false;

  constructor(options: RemoteDesktopClientOptions) {
    this.deviceId = options.deviceId;
    this.displayId = options.displayId;
    this.quality = options.quality ?? "auto";
    this.audio = options.audio ?? false;
    this.viewOnly = options.viewOnly ?? false;
    this.callbacks = options.callbacks ?? {};

    this.mouseCoalescer = createMouseMoveCoalescer((msg) => {
      this.transmitRaw(msg, false);
    }, 16);
  }

  public getState(): RemoteDesktopConnectionState {
    return this.state;
  }

  public getSessionId(): string | null {
    return this.sessionId;
  }

  public getPlatform(): string | undefined {
    return this.platform;
  }

  public getDisplays(): RemoteDesktopDisplayInfo[] {
    return this.displays;
  }

  public getActiveDisplayId(): string | undefined {
    return this.displayId;
  }

  public getPermissions(): RemoteDesktopPermissions | undefined {
    return this.permissions;
  }

  public getTelemetry(): RemoteDesktopTelemetry {
    return this.lastTelemetry;
  }

  public hasTurnRelay(): boolean {
    return this.hasTurn;
  }

  private setState(next: RemoteDesktopConnectionState, detail?: string): void {
    if (this.state === next && !detail) return;
    this.state = next;
    this.callbacks.onStateChange?.(next, detail);
  }

  private installFocusGuards(): void {
    if (typeof window === "undefined") return;
    this.removeFocusGuards();
    this.boundBlur = () => {
      this.releaseAllKeys();
    };
    this.boundVisibility = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        this.releaseAllKeys();
      }
    };
    window.addEventListener("blur", this.boundBlur);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.boundVisibility);
    }
  }

  private removeFocusGuards(): void {
    if (typeof window !== "undefined" && this.boundBlur) {
      window.removeEventListener("blur", this.boundBlur);
    }
    if (typeof document !== "undefined" && this.boundVisibility) {
      document.removeEventListener("visibilitychange", this.boundVisibility);
    }
    this.boundBlur = null;
    this.boundVisibility = null;
  }

  public async connect(): Promise<void> {
    if (this.closed) {
      this.closed = false;
    }
    if (typeof RTCPeerConnection === "undefined") {
      this.setState("failed", "WebRTC is not supported in this browser");
      throw new Error("WebRTC is not supported in this browser");
    }

    this.setState("connecting");
    this.remoteDescriptionApplied = false;
    this.pendingRemoteIce = [];

    try {
      const session = await createRemoteDesktopSession({
        device_id: this.deviceId,
        ...(this.displayId ? { display_id: this.displayId } : {}),
        quality: this.quality,
        audio: this.audio,
        view_only: this.viewOnly,
      });

      if (this.closed) {
        void closeRemoteDesktopSession(session.session_id).catch(() => {
          // Best-effort cleanup after race with disconnect
        });
        return;
      }

      this.sessionId = session.session_id;
      this.iceServers = Array.isArray(session.ice_servers) ? session.ice_servers : [];
      this.hasTurn = Boolean(session.has_turn);
      this.platform = session.platform;
      if (Array.isArray(session.displays)) {
        this.displays = session.displays;
        const primary = session.displays.find((d) => d.primary) ?? session.displays[0];
        if (!this.displayId && primary) this.displayId = primary.id;
        this.callbacks.onDisplays?.(this.displays, this.displayId);
      }
      if (session.permissions) {
        this.permissions = session.permissions;
        this.callbacks.onPermissions?.(session.permissions);
      }

      // Open SSE signaling before sending offer so early host trickle ICE is queued safely
      this.unsubscribeSse = subscribeRemoteDesktopEvents(session.session_id, {
        onIce: (candidate) => {
          void this.handleRemoteIceCandidate(candidate);
        },
        onState: (state, detail, permissions) => {
          if (permissions) {
            this.permissions = permissions;
            this.callbacks.onPermissions?.(permissions);
          }
          if (state === "error" || state === "failed") {
            this.setState("failed", detail);
          }
        },
        onDisplays: (displays, activeDisplayId) => {
          this.displays = displays;
          if (activeDisplayId) this.displayId = activeDisplayId;
          this.callbacks.onDisplays?.(displays, this.displayId);
        },
        onEnded: (reason) => {
          const msg = reason || "Session ended by remote host";
          this.callbacks.onEnded?.(msg);
          this.cleanupLocalResources();
          this.setState("disconnected", msg);
        },
        onError: (err) => {
          if (this.state === "connecting") {
            this.callbacks.onNotice?.("warn", err.message);
          }
        },
      });

      const pc = new RTCPeerConnection({
        iceServers: this.iceServers as RTCIceServer[],
        iceCandidatePoolSize: 4,
      });
      this.pc = pc;

      const videoTransceiver = pc.addTransceiver("video", { direction: "recvonly" });
      pc.addTransceiver("audio", { direction: "recvonly" });
      preferH264Codec(videoTransceiver);

      const dc = pc.createDataChannel(REMOTE_DESKTOP_CONTROL_CHANNEL, {
        ordered: true,
      });
      this.dc = dc;
      this.bindDataChannel(dc);

      this.mediaStream = typeof MediaStream !== "undefined" ? new MediaStream() : null;
      pc.ontrack = (event) => {
        if (event.streams && event.streams[0]) {
          this.mediaStream = event.streams[0];
          this.callbacks.onStream?.(event.streams[0]);
          return;
        }
        if (this.mediaStream && event.track) {
          this.mediaStream.addTrack(event.track);
          this.callbacks.onStream?.(this.mediaStream);
        }
      };

      pc.onicecandidate = (event) => {
        if (!event.candidate || !this.sessionId || this.closed) return;
        const json =
          typeof event.candidate.toJSON === "function"
            ? event.candidate.toJSON()
            : {
                candidate: event.candidate.candidate,
                sdpMid: event.candidate.sdpMid,
                sdpMLineIndex: event.candidate.sdpMLineIndex,
              };
        void sendRemoteDesktopIceCandidate(this.sessionId, json).catch(() => {
          // Non-fatal trickle ICE send error
        });
      };

      const syncConnectionState = () => {
        if (this.closed || this.pc !== pc) return;
        const ice = pc.iceConnectionState;
        const conn = pc.connectionState;
        if (conn === "connected" || ice === "connected" || ice === "completed") {
          this.setState("connected");
        } else if (conn === "disconnected" || ice === "disconnected") {
          this.setState("reconnecting");
        } else if (conn === "failed" || ice === "failed") {
          this.setState("failed", "WebRTC peer connection failed");
        } else if (conn === "closed" || ice === "closed") {
          this.setState("disconnected");
        }
      };
      pc.oniceconnectionstatechange = syncConnectionState;
      pc.onconnectionstatechange = syncConnectionState;

      const offer = await pc.createOffer();
      if (this.closed || this.pc !== pc) return;
      await pc.setLocalDescription(offer);

      const answer = await sendRemoteDesktopOffer(session.session_id, {
        sdp: normalizeSdp(offer.sdp),
        ...(this.displayId ? { display_id: this.displayId } : {}),
        quality: this.quality,
        audio: this.audio,
        view_only: this.viewOnly,
      });

      if (this.closed || this.pc !== pc) return;

      if (answer.platform) this.platform = answer.platform;
      if (Array.isArray(answer.displays) && answer.displays.length > 0) {
        this.displays = answer.displays;
        if (answer.active_display_id) this.displayId = answer.active_display_id;
        this.callbacks.onDisplays?.(this.displays, this.displayId);
      }
      if (answer.permissions) {
        this.permissions = answer.permissions;
        this.callbacks.onPermissions?.(answer.permissions);
      }

      await pc.setRemoteDescription({ type: "answer", sdp: normalizeSdp(answer.answer_sdp) });
      this.remoteDescriptionApplied = true;

      const queued = this.pendingRemoteIce.splice(0);
      for (const candidate of queued) {
        await this.addIceSafely(pc, candidate);
      }

      this.installFocusGuards();
      this.startTelemetryLoop();
    } catch (err) {
      if (this.closed) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.cleanupLocalResources();
      this.setState("failed", msg);
      throw err;
    }
  }

  private async handleRemoteIceCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    if (this.closed) return;
    if (!this.pc || !this.remoteDescriptionApplied) {
      this.pendingRemoteIce.push(candidate);
      return;
    }
    await this.addIceSafely(this.pc, candidate);
  }

  private async addIceSafely(pc: RTCPeerConnection, candidate: RTCIceCandidateInit): Promise<void> {
    try {
      await pc.addIceCandidate(candidate);
    } catch {
      // Ignore late or duplicate ICE candidates during state transitions
    }
  }

  private bindDataChannel(dc: RTCDataChannel): void {
    dc.onopen = () => {
      if (this.dc !== dc || this.closed) return;
      this.lastTelemetry = { ...this.lastTelemetry, dataChannelOpen: true };
      this.callbacks.onTelemetry?.(this.lastTelemetry);
      this.transmitRaw({ type: "ping", ts: Date.now() }, false);
    };

    dc.onclose = () => {
      if (this.dc !== dc) return;
      this.lastTelemetry = { ...this.lastTelemetry, dataChannelOpen: false };
      this.callbacks.onTelemetry?.(this.lastTelemetry);
    };

    dc.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      let parsed: RemoteDesktopHostMessage;
      try {
        parsed = JSON.parse(event.data) as RemoteDesktopHostMessage;
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== "object") return;
      switch (parsed.type) {
        case "pong": {
          if (typeof parsed.ts === "number" && Number.isFinite(parsed.ts)) {
            this.lastPongRttMs = Math.max(1, Math.round(Date.now() - parsed.ts));
          }
          break;
        }
        case "clipboard": {
          if (typeof parsed.text === "string") {
            this.callbacks.onClipboard?.(parsed.text);
          }
          break;
        }
        case "displays": {
          if (Array.isArray(parsed.displays)) {
            this.displays = parsed.displays;
            this.displayId = parsed.activeDisplayId;
            this.callbacks.onDisplays?.(parsed.displays, parsed.activeDisplayId);
          }
          break;
        }
        case "stats": {
          if (parsed.stats && typeof parsed.stats === "object") {
            this.lastHostStats = parsed.stats;
          }
          break;
        }
        case "permissions": {
          if (parsed.permissions) {
            this.permissions = parsed.permissions;
            this.callbacks.onPermissions?.(parsed.permissions);
          }
          break;
        }
        case "notice": {
          if (typeof parsed.message === "string") {
            this.callbacks.onNotice?.(parsed.level ?? "info", parsed.message);
          }
          break;
        }
        case "ended": {
          const reason = parsed.reason || "Session ended by remote host";
          this.callbacks.onEnded?.(reason);
          this.cleanupLocalResources();
          this.setState("disconnected", reason);
          break;
        }
      }
    };
  }

  private startTelemetryLoop(): void {
    if (this.statsTimer !== null) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    this.statsTimer = setInterval(() => {
      void this.collectTelemetry();
    }, 2000);
  }

  public async collectTelemetry(): Promise<RemoteDesktopTelemetry> {
    const pc = this.pc;
    const dcOpen = this.dc?.readyState === "open";
    if (dcOpen) {
      this.transmitRaw({ type: "ping", ts: Date.now() }, false);
    }

    let rttMs: number | null = this.lastPongRttMs;
    let fps: number | null = this.lastHostStats?.fps ?? null;
    let bitrateKbps: number | null = this.lastHostStats?.bitrateKbps ?? null;
    let codec: string | null = this.lastHostStats?.codec ? normalizeCodecName(this.lastHostStats.codec) : null;
    let width: number | null = this.lastHostStats?.width ?? null;
    let height: number | null = this.lastHostStats?.height ?? null;
    let connectionType: "p2p" | "turn" | "unknown" = this.lastTelemetry.connectionType;

    if (pc && typeof pc.getStats === "function") {
      try {
        const stats = await pc.getStats();
        const reports = new Map<string, Record<string, unknown>>();
        stats.forEach((value, key) => {
          reports.set(key, value as unknown as Record<string, unknown>);
        });

        let selectedPairId: string | null = null;
        for (const report of reports.values()) {
          if (report.type === "transport" && typeof report.selectedCandidatePairId === "string") {
            selectedPairId = report.selectedCandidatePairId;
            break;
          }
        }

        let chosenPair: Record<string, unknown> | null = selectedPairId ? (reports.get(selectedPairId) ?? null) : null;

        for (const report of reports.values()) {
          if (report.type === "inbound-rtp" && (report.kind === "video" || report.mediaType === "video")) {
            if (typeof report.framesPerSecond === "number" && Number.isFinite(report.framesPerSecond)) {
              fps = Math.round(report.framesPerSecond);
            }
            if (typeof report.frameWidth === "number" && report.frameWidth > 0) {
              width = report.frameWidth;
            }
            if (typeof report.frameHeight === "number" && report.frameHeight > 0) {
              height = report.frameHeight;
            }
            if (typeof report.bytesReceived === "number" && typeof report.timestamp === "number") {
              if (this.prevVideoBytes !== null && this.prevVideoTimestamp !== null) {
                const dtSec = (report.timestamp - this.prevVideoTimestamp) / 1000;
                const dBytes = report.bytesReceived - this.prevVideoBytes;
                if (dtSec > 0 && dBytes >= 0) {
                  bitrateKbps = Math.round((dBytes * 8) / (dtSec * 1000));
                }
              }
              this.prevVideoBytes = report.bytesReceived;
              this.prevVideoTimestamp = report.timestamp;
            }
            if (typeof report.codecId === "string") {
              const codecReport = reports.get(report.codecId);
              if (codecReport && typeof codecReport.mimeType === "string") {
                codec = normalizeCodecName(codecReport.mimeType);
              }
            }
          } else if (
            !chosenPair &&
            report.type === "candidate-pair" &&
            report.state === "succeeded" &&
            (report.nominated === true || report.selected === true)
          ) {
            chosenPair = report;
          }
        }

        if (chosenPair) {
          if (
            rttMs === null &&
            typeof chosenPair.currentRoundTripTime === "number" &&
            Number.isFinite(chosenPair.currentRoundTripTime)
          ) {
            rttMs = Math.max(1, Math.round(chosenPair.currentRoundTripTime * 1000));
          }
          const localCand =
            typeof chosenPair.localCandidateId === "string"
              ? reports.get(chosenPair.localCandidateId)
              : undefined;
          const remoteCand =
            typeof chosenPair.remoteCandidateId === "string"
              ? reports.get(chosenPair.remoteCandidateId)
              : undefined;
          const localType = typeof localCand?.candidateType === "string" ? localCand.candidateType : "";
          const remoteType = typeof remoteCand?.candidateType === "string" ? remoteCand.candidateType : "";

          if (localType === "relay" || remoteType === "relay") {
            connectionType = "turn";
          } else if (
            ["host", "srflx", "prflx"].includes(localType) ||
            ["host", "srflx", "prflx"].includes(remoteType)
          ) {
            connectionType = "p2p";
          }
        }
      } catch {
        // Ignore transient getStats errors during teardown
      }
    }

    const snapshot: RemoteDesktopTelemetry = {
      rttMs,
      fps,
      bitrateKbps,
      codec,
      connectionType,
      width,
      height,
      dataChannelOpen: dcOpen,
    };
    this.lastTelemetry = snapshot;
    this.callbacks.onTelemetry?.(snapshot);
    return snapshot;
  }

  private transmitRaw(msg: RemoteDesktopInputMessage, allowHttpFallback: boolean): boolean {
    if (this.closed) return false;
    if (this.dc && this.dc.readyState === "open") {
      try {
        this.dc.send(JSON.stringify(msg));
        return true;
      } catch {
        // Fall through to HTTP fallback if applicable
      }
    }
    if (allowHttpFallback && this.sessionId && HTTP_CONTROL_FALLBACK_TYPES.has(msg.type)) {
      void sendRemoteDesktopControl(this.sessionId, msg).catch(() => {
        // Best-effort control channel fallback
      });
      return true;
    }
    return false;
  }

  public sendInput(msg: RemoteDesktopInputMessage): boolean {
    if (this.closed) return false;
    if (this.viewOnly && !VIEW_ONLY_ALLOWED_TYPES.has(msg.type)) {
      return false;
    }

    if (msg.type === "mouse_move") {
      this.mouseCoalescer.push(msg.x, msg.y, msg.displayId ?? this.displayId);
      return true;
    }

    if (
      msg.type === "mouse_down" ||
      msg.type === "mouse_up" ||
      msg.type === "mouse_dblclick" ||
      msg.type === "mouse_wheel"
    ) {
      this.mouseCoalescer.flush();
    }

    const enriched: RemoteDesktopInputMessage =
      ("x" in msg && !msg.displayId && this.displayId
        ? { ...msg, displayId: this.displayId }
        : msg) as RemoteDesktopInputMessage;

    return this.transmitRaw(enriched, true);
  }

  public switchDisplay(displayId: string): boolean {
    this.displayId = displayId;
    return this.sendInput({ type: "switch_display", displayId });
  }

  public setQuality(quality: RemoteDesktopQuality): boolean {
    this.quality = quality;
    return this.sendInput({ type: "set_quality", quality });
  }

  public setAudio(enabled: boolean): boolean {
    this.audio = enabled;
    return this.sendInput({ type: "set_audio", enabled });
  }

  public setViewOnly(viewOnly: boolean): void {
    this.viewOnly = viewOnly;
    if (viewOnly) {
      this.releaseAllKeys();
    }
  }

  public async syncClipboardToHost(explicitText?: string): Promise<boolean> {
    if (this.viewOnly) return false;
    let text = explicitText;
    if (text === undefined) {
      if (typeof navigator === "undefined" || !navigator.clipboard?.readText) {
        return false;
      }
      text = await navigator.clipboard.readText();
    }
    return this.sendInput({ type: "clipboard_set", text });
  }

  public pullClipboardFromHost(): boolean {
    return this.sendInput({ type: "clipboard_get" });
  }

  public wakeDisplay(): boolean {
    return this.sendInput({ type: "wake_display" });
  }

  public sendShortcut(keys: string[]): boolean {
    if (!keys.length) return false;
    return this.sendInput({ type: "shortcut", keys });
  }

  public sendText(text: string): boolean {
    if (!text) return false;
    return this.sendInput({ type: "text", text });
  }

  public releaseAllKeys(): boolean {
    this.mouseCoalescer.cancel();
    return this.transmitRaw({ type: "release_all" }, true);
  }

  private cleanupLocalResources(): void {
    this.removeFocusGuards();
    this.mouseCoalescer.cancel();
    if (this.statsTimer !== null) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    if (this.unsubscribeSse) {
      this.unsubscribeSse();
      this.unsubscribeSse = null;
    }
    if (this.dc) {
      try {
        this.dc.close();
      } catch {
        // Ignore close error
      }
      this.dc = null;
    }
    if (this.pc) {
      try {
        this.pc.close();
      } catch {
        // Ignore close error
      }
      this.pc = null;
    }
    if (this.mediaStream && typeof this.mediaStream.getTracks === "function") {
      for (const track of this.mediaStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track stop error
        }
      }
    }
    this.mediaStream = null;
    this.pendingRemoteIce = [];
    this.remoteDescriptionApplied = false;
    this.prevVideoBytes = null;
    this.prevVideoTimestamp = null;
  }

  public async disconnect(opts?: { notifyServer?: boolean }): Promise<void> {
    if (this.closed) return;
    this.releaseAllKeys();
    this.closed = true;
    const sid = this.sessionId;
    this.sessionId = null;
    this.cleanupLocalResources();
    this.setState("disconnected");
    if (opts?.notifyServer !== false && sid) {
      try {
        await closeRemoteDesktopSession(sid);
      } catch {
        // Best-effort remote session cleanup
      }
    }
  }
}
