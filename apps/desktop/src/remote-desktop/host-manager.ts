import {
  app,
  BrowserWindow,
  clipboard as electronClipboard,
  ClipboardItem as ElectronClipboardItem,
  desktopCapturer as electronDesktopCapturer,
  ipcMain as electronIpcMain,
  MessageChannelMain,
  nativeImage as electronNativeImage,
  nativeTheme,
  powerSaveBlocker as electronPowerSaveBlocker,
  screen as electronScreen,
  type BrowserWindowConstructorOptions,
  type DesktopCapturerSource,
  type Display,
  type IpcMainEvent,
  type MessagePortMain,
} from "electron";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, open, readdir, rename, stat, unlink, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join, parse as parsePath, resolve as resolvePath } from "node:path";

import {
  normalizeRemoteDesktopCodecPreference,
  normalizeRemoteDesktopCursorShape,
  normalizeRemoteDesktopQuality,
  parseRemoteDesktopInputMessage,
  REMOTE_DESKTOP_CONTROL_CHANNEL,
  REMOTE_DESKTOP_FILE_CHUNK_BYTES,
  REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS,
  REMOTE_DESKTOP_MAX_CLIPBOARD_IMAGE_B64,
  REMOTE_DESKTOP_MAX_FILE_BYTES,
  REMOTE_DESKTOP_MAX_FS_ENTRIES,
  REMOTE_DESKTOP_QUALITY_PRESETS,
  sanitizeRemoteDesktopFileName,
  type RemoteDesktopClipboardImageMime,
  type RemoteDesktopCodecPreference,
  type RemoteDesktopCursorShape,
  type RemoteDesktopDisplayInfo,
  type RemoteDesktopFsEntry,
  type RemoteDesktopFsRoot,
  type RemoteDesktopHostMessage,
  type RemoteDesktopIceServer,
  type RemoteDesktopInputMessage,
  type RemoteDesktopNativeVideoCodec,
  type RemoteDesktopPermissions,
  type RemoteDesktopQuality,
} from "@memento/core";

import { logDesktopDiagIfUnexpected } from "../diag-log";
import type { RemoteHostPermissionKind } from "./host-preload";
import { RemoteDesktopInputInjector } from "./input-injector";
import {
  NativeCaptureController,
  type NativeCaptureFrame,
  type NativeCaptureProbeResult,
  type NativeCaptureReadyInfo,
  type NativeCaptureReconfigureOptions,
  type NativeCaptureStartOptions,
} from "./native-capture";
import { openSystemPermissionSettings, probeRemoteDesktopPermissions } from "./permissions";

export const REMOTE_HOST_IPC_CHANNELS = {
  command: "remote-host:command",
  answer: "remote-host:answer",
  ice: "remote-host:ice",
  input: "remote-host:input",
  state: "remote-host:state",
  ended: "remote-host:ended",
  videoFrame: "remote-host:video-frame",
  videoPort: "remote-host:video-port",
  videoFeedback: "remote-host:video-feedback",
  hudState: "remote-hud:state",
  hudDisconnect: "remote-hud:disconnect",
  hudOpenPermission: "remote-hud:open-permission",
} as const;

const DEFAULT_OFFER_TIMEOUT_MS = 18_000;
const REGISTER_RETRY_DELAYS_MS = [2_000, 5_000, 10_000] as const;
const DISPLAY_REFRESH_DEBOUNCE_MS = 300;
const DEFAULT_CLIPBOARD_POLL_INTERVAL_MS = 900;
const DEFAULT_CURSOR_POLL_INTERVAL_MS = 120;
const MAX_CONCURRENT_FILE_TRANSFERS = 2;
const MAX_CONCURRENT_FS_DOWNLOADS = 2;
const FS_DOWNLOAD_CHUNK_YIELD_MS = 4;
const FILE_PROGRESS_ACK_CHUNK_INTERVAL = 4;
const FILE_PROGRESS_ACK_BYTE_INTERVAL = 256 * 1024;
const REMOTE_HOST_SESSION_PARTITION = "memento-rd-host";
const HUD_HEIGHT = 46;
const HUD_TOP_MARGIN = 10;
const NATIVE_MAX_INFLIGHT_IPC_FRAMES = 12;
const TURN_AUTO_MIN_BITRATE_KBPS = 600;
const TURN_AUTO_MAX_BITRATE_KBPS = 4500;
const TURN_AUTO_INITIAL_BITRATE_KBPS = 2500;
const P2P_AUTO_MIN_BITRATE_KBPS = 4000;
const P2P_AUTO_MAX_BITRATE_KBPS = 32_000;
const P2P_WAN_AUTO_MAX_BITRATE_KBPS = 18_000;
const P2P_HIGH_RTT_AUTO_MAX_BITRATE_KBPS = 12_000;
const P2P_AUTO_INITIAL_BITRATE_KBPS = 14_000;
const NATIVE_PERF_LOG_INTERVAL_MS = 15_000;
const P2P_NATIVE_AUTO_MAX_WIDTH = 3840;
const P2P_NATIVE_AUTO_MAX_HEIGHT = 2160;
const TURN_TARGET_MAX_WIDTH = 1920;
const TURN_TARGET_MAX_HEIGHT = 1080;

export interface NativeCaptureControllerLike {
  probe(opts?: { force?: boolean }): Promise<NativeCaptureProbeResult>;
  start(opts: NativeCaptureStartOptions): Promise<NativeCaptureReadyInfo>;
  setBitrate(kbps: number): void;
  requestKeyframe(): void;
  reconfigure(opts: NativeCaptureReconfigureOptions): void;
  stop(): Promise<void> | void;
}

export interface RemoteDesktopDaemonBridge {
  call(method: "GET" | "POST", path: string, timeoutMs?: number): Promise<unknown>;
  call(method: "POST", path: string, body: unknown, timeoutMs?: number): Promise<unknown>;
}

export interface RemoteDesktopInputInjectorLike {
  setViewOnly(viewOnly: boolean): void;
  setActiveDisplay(display: RemoteDesktopDisplayInfo): void;
  handleInput(msg: RemoteDesktopInputMessage): unknown;
  releaseAllKeys(): unknown;
  lockScreen(): unknown;
  dispose(): unknown;
  warmup?: () => unknown;
  requestCursorShape?: () => boolean;
}

export interface RemoteDesktopNativeImageLike {
  isEmpty(): boolean;
  toPNG(): Buffer;
  toJPEG(quality: number): Buffer;
  toBitmap?: () => Buffer;
  getSize(): { width: number; height: number };
  resize(options: { width?: number; height?: number }): RemoteDesktopNativeImageLike;
}

export interface RemoteDesktopClipboardLike {
  readText: () => string | Promise<string>;
  writeText: (text: string) => void | Promise<void>;
  availableFormats?: () => string[];
  readImage?: () => RemoteDesktopNativeImageLike | Promise<RemoteDesktopNativeImageLike>;
  writeImage?: (image: RemoteDesktopNativeImageLike) => void | Promise<void>;
}

export interface RemoteDesktopDisplaysResult {
  displays: RemoteDesktopDisplayInfo[];
  sourceIdMap: Record<string, string>;
}

export interface RemoteDesktopHostManagerDeps {
  daemon: RemoteDesktopDaemonBridge;
  preloadPath: string;
  staticDir: string;
  platform?: NodeJS.Platform;
  log?: (line: string) => void;
  offerTimeoutMs?: number;
  downloadsDir?: string;
  homeDir?: string;
  clipboardPollIntervalMs?: number;
  cursorPollIntervalMs?: number;
  probePermissions?: () => RemoteDesktopPermissions | Promise<RemoteDesktopPermissions>;
  openPermissionSettings?: (kind: RemoteHostPermissionKind) => unknown;
  createInputInjector?: (opts: {
    viewOnly: boolean;
    activeDisplay: RemoteDesktopDisplayInfo;
    onCursorShape?: (shape: RemoteDesktopCursorShape) => void;
    onClipboardSeq?: (seq: number) => void;
  }) => RemoteDesktopInputInjectorLike;
  getAllDisplays?: () => Display[];
  getPrimaryDisplay?: () => Display | undefined;
  getDesktopSources?: (opts: Electron.SourcesOptions) => Promise<DesktopCapturerSource[]>;
  powerSaveBlocker?: Pick<typeof electronPowerSaveBlocker, "start" | "stop">;
  clipboard?: RemoteDesktopClipboardLike;
  createNativeImageFromBuffer?: (buffer: Buffer) => RemoteDesktopNativeImageLike;
  ipcMain?: Pick<typeof electronIpcMain, "on" | "removeListener">;
  screenEvents?: Pick<typeof electronScreen, "on" | "removeListener">;
  createBrowserWindow?: (opts: BrowserWindowConstructorOptions) => BrowserWindow;
  createNativeCapture?: () => NativeCaptureControllerLike;
  wakeDisplay?: () => void | Promise<void>;
  displayWakeRetryDelayMs?: number;
  isDarkTheme?: () => boolean;
}

interface OfferAnswerPayload {
  ok?: boolean;
  sdp?: string;
  type?: string;
  error?: string;
  audio?: boolean;
  audioDegraded?: boolean;
}

interface PendingOfferHandle {
  sessionId: string;
  resolve: (answer: OfferAnswerPayload) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ActiveFileTransfer {
  name: string;
  expectedSize: number;
  receivedBytes: number;
  lastAckBytes: number;
  chunksSinceAck: number;
  tempPath: string;
  finalPath: string;
  fd: FileHandle;
  nextIndex: number;
}

interface ActiveRemoteDesktopSession {
  sessionId: string;
  viewerName: string;
  viewOnly: boolean;
  quality: RemoteDesktopQuality;
  codecPreference: RemoteDesktopCodecPreference;
  audio: boolean;
  displays: RemoteDesktopDisplayInfo[];
  sourceIdMap: Record<string, string>;
  activeDisplay: RemoteDesktopDisplayInfo;
  permissions: RemoteDesktopPermissions;
  powerSaveBlockerId: number | null;
  inputInjector: RemoteDesktopInputInjectorLike;
  hostWindow: BrowserWindow | null;
  hudWindow: BrowserWindow | null;
  hostReady: boolean;
  earlyIce: unknown[];
  pendingOffer: PendingOfferHandle | null;
  clipboardSyncEnabled: boolean;
  lastClipboardText: string;
  lastClipboardImageHash: string;
  lastClipboardImageFastSig: string;
  lastClipboardSeq: number | null;
  lastPolledClipboardSeq: number | null;
  clipboardEpoch: number;
  clipboardPollTimer: ReturnType<typeof setInterval> | null;
  lastCursorShape: RemoteDesktopCursorShape | null;
  cursorPollTimer: ReturnType<typeof setInterval> | null;
  privacyEnabled: boolean;
  privacyEpoch: number;
  privacyWindows: BrowserWindow[];
  autoLockOnDisconnect: boolean;
  activeTransfers: Map<string, ActiveFileTransfer>;
  activeDownloads: Map<string, { cancelled: boolean }>;
  fileOpChain: Promise<void>;
  lastMouseSeq: number;
  nativeCapture: NativeCaptureControllerLike | null;
  nativeVideoActive: boolean;
  nativeVideoStarting: boolean;
  nativeVideoCodec: RemoteDesktopNativeVideoCodec | null;
  nativeEncoderName: string;
  nativeInFlightFrames: number;
  awaitingNativeKeyframe: boolean;
  nativeKeyframeRequested: boolean;
  nativeWidth: number;
  nativeHeight: number;
  nativeFps: number;
  nativeBitrateKbps: number;
  nativeCustomMaxFps: number | null;
  nativeCustomMaxBitrateKbps: number | null;
  nativeViewerMaxWidth: number | null;
  nativeViewerMaxHeight: number | null;
  nativeViewerMaxFps: number | null;
  nativeHideHostCursor: boolean;
  transportMode: "p2p" | "turn";
  nativeLastBitrateAdjustAt: number;
  nativeDroppedAckCount: number;
  nativeCoalescedAckCount: number;
  lastClientRafHz: number | null;
  lastClientMaxBurst: number | null;
  lastHostMaxGapMs: number | null;
  lastClientRxGapMs: number | null;
  lastClientRafGapMs: number | null;
  nativeFpsStressActive: boolean;
  nativeLastFpsAdjustAt: number;
  nativeFpsStressStrikes: number;
  nativeModerateCongestionStrikes: number;
  nativeNetworkStressStrikes: number;
  nativeIpcDropCount: number;
  nativeHardDropCount: number;
  lastNativeRttMs: number;
  lastNativeBufferedBytes: number;
  lastNativeHostFps: number;
  lastNativeWireBitrateKbps: number;
  lastNativeEncodeMs: number | null;
  lastRenderFps: number | null;
  lastDecodeMs: number | null;
  lastDecodeQueueSize: number;
  lastPerfLogAt: number;
  videoPort: MessagePortMain | null;
  closing: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function readString(rec: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

/**
 * Normalizes an SDP string for Chromium/WebRTC's RFC 4566 parser:
 * enforces CRLF (`\r\n`) line endings and guarantees a trailing `\r\n`
 * (stripping trailing `\r\n` via `.trim()` causes Chromium `setRemoteDescription`
 * to reject the last line such as `a=max-message-size:262144` as an invalid SDP line).
 */
export function normalizeSdp(raw: unknown): string {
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

function readOptionalFiniteNumber(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  return undefined;
}

function normalizeIceServers(raw: unknown): RemoteDesktopIceServer[] {
  if (!Array.isArray(raw)) return [];
  const out: RemoteDesktopIceServer[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec) continue;
    const urls = rec.urls;
    if (typeof urls === "string" && urls.trim()) {
      out.push({
        urls: urls.trim(),
        ...(typeof rec.username === "string" ? { username: rec.username } : {}),
        ...(typeof rec.credential === "string" ? { credential: rec.credential } : {}),
      });
    } else if (Array.isArray(urls)) {
      const cleaned = urls.filter((u): u is string => typeof u === "string" && u.trim().length > 0);
      if (cleaned.length > 0) {
        out.push({
          urls: cleaned,
          ...(typeof rec.username === "string" ? { username: rec.username } : {}),
          ...(typeof rec.credential === "string" ? { credential: rec.credential } : {}),
        });
      }
    }
  }
  return out;
}

function extractDisplayIdFromSourceId(sourceId: string): string | null {
  const match = /^screen:(\d+):/.exec(sourceId);
  return match?.[1] ?? null;
}

function resolveDefaultDownloadsDir(): string {
  try {
    if (app && typeof app.getPath === "function") {
      const downloads = app.getPath("downloads");
      if (typeof downloads === "string" && downloads.trim()) {
        return join(downloads, "Memento Transfers");
      }
    }
  } catch (err) {
    logDesktopDiagIfUnexpected("remote_desktop.downloads_dir", err);
  }
  return join(homedir(), "Memento Transfers");
}

function isViewOnlyPermittedMessage(msg: RemoteDesktopInputMessage): boolean {
  return (
    msg.type === "ping" ||
    msg.type === "switch_display" ||
    msg.type === "set_quality" ||
    msg.type === "set_audio" ||
    msg.type === "set_clipboard_sync" ||
    msg.type === "request_keyframe" ||
    msg.type === "release_all" ||
    msg.type === "native_video_hello" ||
    msg.type === "native_video_ack" ||
    msg.type === "native_video_fallback"
  );
}

function isStaleMouseSeq(lastSeq: number, nextSeq: number): boolean {
  if (lastSeq < 0) return false;
  if (nextSeq === lastSeq) return true;
  if (nextSeq < lastSeq) {
    return lastSeq - nextSeq < 0x8000_0000;
  }
  return false;
}

function toEvenDimension(value: number, maxBound: number): number {
  const clamped = Math.max(2, Math.min(maxBound, Math.round(value)));
  return clamped % 2 === 0 ? clamped : Math.max(2, clamped - 1);
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".json": "application/json",
  ".csv": "text/csv; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".xml": "application/xml",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};

function guessMimeFromName(fileName: string): string {
  const ext = extname(fileName).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

/**
 * Manages Memento Desktop's WebRTC Remote Desktop host lifecycle:
 * - Display/source enumeration & hot-plug updates
 * - Hidden hardware-accelerated capture window (`remote-host.html`)
 * - Always-on-top security HUD capsule (`remote-hud.html`)
 * - Input injection guard (`RemoteDesktopInputInjector`), clipboard relay, and `powerSaveBlocker`
 * - Daemon loopback bridge registration, request/reply, and event emission
 */
export class RemoteDesktopHostManager {
  private readonly daemon: RemoteDesktopDaemonBridge;
  private readonly preloadPath: string;
  private readonly staticDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly log: (line: string) => void;
  private readonly offerTimeoutMs: number;
  private readonly downloadsDir: string;
  private readonly homeDir: string;
  private readonly clipboardPollIntervalMs: number;
  private readonly cursorPollIntervalMs: number;
  private readonly probePermissionsFn: () => RemoteDesktopPermissions | Promise<RemoteDesktopPermissions>;
  private readonly openPermissionSettingsFn: (kind: RemoteHostPermissionKind) => unknown;
  private readonly createInputInjectorFn: (opts: {
    viewOnly: boolean;
    activeDisplay: RemoteDesktopDisplayInfo;
    onCursorShape?: (shape: RemoteDesktopCursorShape) => void;
    onClipboardSeq?: (seq: number) => void;
  }) => RemoteDesktopInputInjectorLike;
  private readonly getAllDisplaysFn: () => Display[];
  private readonly getPrimaryDisplayFn: () => Display | undefined;
  private readonly getDesktopSourcesFn: (opts: Electron.SourcesOptions) => Promise<DesktopCapturerSource[]>;
  private readonly powerSaveBlockerApi: Pick<typeof electronPowerSaveBlocker, "start" | "stop">;
  private readonly clipboardApi: RemoteDesktopClipboardLike;
  private readonly createNativeImageFromBufferFn: (buffer: Buffer) => RemoteDesktopNativeImageLike;
  private readonly ipcMainApi: Pick<typeof electronIpcMain, "on" | "removeListener">;
  private readonly screenEventsApi: Pick<typeof electronScreen, "on" | "removeListener"> | null;
  private readonly createBrowserWindowFn: (opts: BrowserWindowConstructorOptions) => BrowserWindow;
  private readonly createNativeCaptureFn: () => NativeCaptureControllerLike;
  private readonly customNativeCaptureProvided: boolean;
  private cachedFastConnectProbe: boolean | null = null;
  private readonly wakeDisplayFn: () => void | Promise<void>;
  private readonly displayWakeRetryDelayMs: number;
  private readonly isDarkThemeFn: () => boolean;

  private activeSession: ActiveRemoteDesktopSession | null = null;
  private registerRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private registerRetryAttempt = 0;
  private displayRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private screenListenersBound = false;
  private disposed = false;

  constructor(deps: RemoteDesktopHostManagerDeps) {
    this.daemon = deps.daemon;
    this.preloadPath = deps.preloadPath;
    this.staticDir = deps.staticDir;
    this.platform = deps.platform ?? process.platform;
    this.log = deps.log ?? (() => {});
    this.offerTimeoutMs = Math.max(1_000, deps.offerTimeoutMs ?? DEFAULT_OFFER_TIMEOUT_MS);
    this.downloadsDir = deps.downloadsDir?.trim() || resolveDefaultDownloadsDir();
    this.homeDir = deps.homeDir?.trim() || homedir();
    this.clipboardPollIntervalMs = Math.max(50, deps.clipboardPollIntervalMs ?? DEFAULT_CLIPBOARD_POLL_INTERVAL_MS);
    this.cursorPollIntervalMs = Math.max(50, deps.cursorPollIntervalMs ?? DEFAULT_CURSOR_POLL_INTERVAL_MS);
    this.probePermissionsFn = deps.probePermissions ?? (() => probeRemoteDesktopPermissions());
    this.openPermissionSettingsFn = deps.openPermissionSettings ?? ((kind) => openSystemPermissionSettings(kind));
    this.createInputInjectorFn =
      deps.createInputInjector ??
      ((opts) => {
        const injector = new RemoteDesktopInputInjector({
          platform: this.platform,
          viewOnly: opts.viewOnly,
          onCursorShape: opts.onCursorShape,
          onClipboardSeq: opts.onClipboardSeq,
          getDisplay: (displayId) => {
            if (!this.activeSession) return opts.activeDisplay;
            if (displayId) {
              return (
                this.activeSession.displays.find((d) => d.id === displayId) ??
                this.activeSession.activeDisplay
              );
            }
            return this.activeSession.activeDisplay;
          },
          dipToScreenPoint:
            typeof electronScreen?.dipToScreenPoint === "function"
              ? (pt) => electronScreen.dipToScreenPoint(pt)
              : undefined,
        });
        injector.setViewOnly(opts.viewOnly);
        injector.setActiveDisplay(opts.activeDisplay);
        return injector;
      });
    this.getAllDisplaysFn = deps.getAllDisplays ?? (() => electronScreen.getAllDisplays());
    this.getPrimaryDisplayFn = deps.getPrimaryDisplay ?? (() => electronScreen.getPrimaryDisplay());
    this.getDesktopSourcesFn =
      deps.getDesktopSources ?? ((opts) => electronDesktopCapturer.getSources(opts));
    this.powerSaveBlockerApi = deps.powerSaveBlocker ?? electronPowerSaveBlocker;
    this.createNativeImageFromBufferFn =
      deps.createNativeImageFromBuffer ??
      ((buf: Buffer) => electronNativeImage.createFromBuffer(buf) as unknown as RemoteDesktopNativeImageLike);
    this.clipboardApi = deps.clipboard ?? this.createDefaultElectronClipboard();
    this.ipcMainApi = deps.ipcMain ?? electronIpcMain;
    this.screenEventsApi = deps.screenEvents === undefined ? electronScreen : deps.screenEvents;
    this.createBrowserWindowFn = deps.createBrowserWindow ?? ((opts) => new BrowserWindow(opts));
    this.customNativeCaptureProvided = Boolean(deps.createNativeCapture);
    this.createNativeCaptureFn =
      deps.createNativeCapture ?? (() => new NativeCaptureController({ platform: this.platform, log: this.log }));
    this.wakeDisplayFn =
      deps.wakeDisplay ??
      (() => {
        if (this.platform !== "darwin" || process.env.VITEST) return;
        try {
          const child = spawn("/usr/bin/caffeinate", ["-u", "-t", "5"], {
            stdio: "ignore",
            windowsHide: true,
          });
          child.on("error", () => {});
          child.unref();
        } catch {
          // Best-effort display wake on unattended Macs
        }
      });
    this.displayWakeRetryDelayMs =
      deps.displayWakeRetryDelayMs !== undefined ? Math.max(0, deps.displayWakeRetryDelayMs) : 450;
    this.isDarkThemeFn = deps.isDarkTheme ?? (() => Boolean(nativeTheme?.shouldUseDarkColors));

    this.bindIpcHandlers();
  }

  get currentSessionId(): string | null {
    return this.activeSession && !this.activeSession.closing ? this.activeSession.sessionId : null;
  }

  private createDefaultElectronClipboard(): RemoteDesktopClipboardLike {
    const legacyClip = electronClipboard as unknown as {
      availableFormats?: () => string[];
      readImage?: () => RemoteDesktopNativeImageLike | Promise<RemoteDesktopNativeImageLike>;
      writeImage?: (img: RemoteDesktopNativeImageLike) => void | Promise<void>;
    };
    return {
      readText: () => electronClipboard.readText(),
      writeText: (text: string) => electronClipboard.writeText(text),
      ...(typeof legacyClip.availableFormats === "function"
        ? { availableFormats: () => legacyClip.availableFormats!() }
        : {}),
      readImage: async (): Promise<RemoteDesktopNativeImageLike> => {
        if (typeof legacyClip.readImage === "function") {
          return Promise.resolve(legacyClip.readImage());
        }
        if (typeof electronClipboard.read === "function") {
          const items = await electronClipboard.read();
          for (const item of items) {
            const imgMime =
              item.types.find((t) => t === "image/png") ??
              item.types.find((t) => t === "image/jpeg" || t === "image/webp");
            if (!imgMime) continue;
            const blob = await item.getType(imgMime);
            if (blob && typeof (blob as Blob).arrayBuffer === "function") {
              const ab = await (blob as Blob).arrayBuffer();
              if (ab.byteLength > 0) {
                return this.createNativeImageFromBufferFn(Buffer.from(ab));
              }
            }
          }
        }
        return this.createNativeImageFromBufferFn(Buffer.alloc(0));
      },
      writeImage: async (img: RemoteDesktopNativeImageLike): Promise<void> => {
        if (typeof legacyClip.writeImage === "function") {
          await Promise.resolve(legacyClip.writeImage(img));
          return;
        }
        if (typeof electronClipboard.write === "function" && typeof ElectronClipboardItem === "function") {
          const pngBuf = img.toPNG();
          if (pngBuf.length === 0) return;
          const item = new ElectronClipboardItem({
            "image/png": new Blob([new Uint8Array(pngBuf)], { type: "image/png" }),
          });
          await electronClipboard.write([item]);
        }
      },
    };
  }

  /**
   * Enumerates desktop screen sources safely across Electron/macOS versions.
   * Never passes `{ width: 0, height: 0 }` because Electron 45 on macOS hits a Chromium
   * SharedImage VideoFrame error that stalls for ~3s and returns `[]`. Uses minimal `1x1`
   * first and retries once with `150x150` if an OS/driver rejects tiny thumbnails.
   */
  private async fetchScreenSourcesSafe(): Promise<DesktopCapturerSource[]> {
    let sources: DesktopCapturerSource[] = [];
    try {
      sources = await this.getDesktopSourcesFn({
        types: ["screen"],
        thumbnailSize: { width: 1, height: 1 },
      });
    } catch (err) {
      logDesktopDiagIfUnexpected("remote_desktop.get_desktop_sources", err);
    }
    if (sources.length === 0) {
      try {
        sources = await this.getDesktopSourcesFn({
          types: ["screen"],
          thumbnailSize: { width: 150, height: 150 },
        });
      } catch (err) {
        logDesktopDiagIfUnexpected("remote_desktop.get_desktop_sources_retry", err);
      }
    }
    return sources;
  }

  private async wakeDisplayBestEffort(): Promise<void> {
    if (this.platform !== "darwin") return;
    try {
      await Promise.resolve(this.wakeDisplayFn());
    } catch (err) {
      logDesktopDiagIfUnexpected("remote_desktop.wake_display", err);
    }
  }

  /**
   * Pairs Electron physical displays with `desktopCapturer` screen sources using
   * exact `display_id` match first, `screen:<id>:<idx>` extraction second, and index fallback last.
   */
  async listDisplaysWithSources(): Promise<RemoteDesktopDisplaysResult> {
    let rawDisplays: Display[] = [];
    try {
      rawDisplays = this.getAllDisplaysFn() ?? [];
    } catch (err) {
      logDesktopDiagIfUnexpected("remote_desktop.get_all_displays", err);
    }

    let primaryId: string | null = null;
    try {
      const primary = this.getPrimaryDisplayFn();
      if (primary && primary.id !== undefined) {
        primaryId = String(primary.id);
      }
    } catch (err) {
      logDesktopDiagIfUnexpected("remote_desktop.get_primary_display", err);
    }

    const sources = await this.fetchScreenSourcesSafe();

    const displays: RemoteDesktopDisplayInfo[] = rawDisplays.map((d, idx) => {
      const id = String(d.id);
      const isPrimary = primaryId !== null ? id === primaryId : idx === 0;
      const rawLabel = typeof d.label === "string" ? d.label.trim() : "";
      return {
        id,
        label: rawLabel || (isPrimary ? `主显示器 (${idx + 1})` : `显示器 ${idx + 1}`),
        width: Math.max(1, Math.round(d.bounds?.width ?? 1920)),
        height: Math.max(1, Math.round(d.bounds?.height ?? 1080)),
        x: Math.round(d.bounds?.x ?? 0),
        y: Math.round(d.bounds?.y ?? 0),
        scaleFactor: typeof d.scaleFactor === "number" && Number.isFinite(d.scaleFactor) && d.scaleFactor > 0 ? d.scaleFactor : 1,
        primary: isPrimary,
      };
    });

    const sourceIdMap: Record<string, string> = {};
    const usedSources = new Set<string>();

    // Pass 1: exact Electron `source.display_id` match
    for (const display of displays) {
      const matched = sources.find((src) => !usedSources.has(src.id) && String(src.display_id ?? "").trim() === display.id);
      if (matched) {
        sourceIdMap[display.id] = matched.id;
        usedSources.add(matched.id);
      }
    }

    // Pass 2: parse numeric display id embedded in `screen:<displayId>:<idx>`
    for (const display of displays) {
      if (sourceIdMap[display.id]) continue;
      const matched = sources.find(
        (src) => !usedSources.has(src.id) && extractDisplayIdFromSourceId(src.id) === display.id,
      );
      if (matched) {
        sourceIdMap[display.id] = matched.id;
        usedSources.add(matched.id);
      }
    }

    // Pass 3: deterministic positional fallback (primary first, then remaining order)
    const remainingDisplays = [
      ...displays.filter((d) => !sourceIdMap[d.id] && d.primary),
      ...displays.filter((d) => !sourceIdMap[d.id] && !d.primary),
    ];
    for (const display of remainingDisplays) {
      const matched = sources.find((src) => !usedSources.has(src.id));
      if (!matched) break;
      sourceIdMap[display.id] = matched.id;
      usedSources.add(matched.id);
    }

    return { displays, sourceIdMap };
  }

  /** Registers remote-desktop host capability with the local daemon, retrying silently on transient errors. */
  async registerWithDaemon(attempt = 0): Promise<boolean> {
    if (this.disposed) return false;
    this.clearRegisterRetryTimer();
    try {
      await this.daemon.call(
        "POST",
        "/remote-desktop/register",
        { supported: true, platform: this.platform },
        5_000,
      );
      this.registerRetryAttempt = 0;
      return true;
    } catch (err) {
      logDesktopDiagIfUnexpected("remote_desktop.register", err, { attempt });
      const delay = REGISTER_RETRY_DELAYS_MS[attempt];
      if (!this.disposed && delay !== undefined) {
        this.registerRetryAttempt = attempt + 1;
        this.registerRetryTimer = setTimeout(() => {
          this.registerRetryTimer = null;
          void this.registerWithDaemon(this.registerRetryAttempt);
        }, delay);
        this.registerRetryTimer.unref?.();
      }
      return false;
    }
  }

  /** Dispatches a `remote_desktop` SSE command from the local daemon (`rd_probe`, `rd_offer`, `rd_ice`, `rd_control`, `rd_close`). */
  async handleDaemonCommand(rawCmd: unknown): Promise<void> {
    if (this.disposed) return;
    const cmd = asRecord(rawCmd);
    if (!cmd) return;
    const type = readString(cmd, "type");
    if (!type) return;

    switch (type) {
      case "rd_probe":
        await this.handleProbeCommand(cmd);
        break;
      case "rd_offer":
        await this.handleOfferCommand(cmd);
        break;
      case "rd_ice":
        this.handleIceCommand(cmd);
        break;
      case "rd_control":
        await this.handleOutOfBandControlCommand(cmd);
        break;
      case "rd_close":
        await this.handleCloseCommand(cmd);
        break;
      default:
        break;
    }
  }

  private async handleProbeCommand(cmd: Record<string, unknown>): Promise<void> {
    const reqId = readString(cmd, "req_id", "reqId");
    try {
      const [permissions, { displays }] = await Promise.all([
        Promise.resolve(this.probePermissionsFn()),
        this.listDisplaysWithSources(),
      ]);
      await this.replyToDaemon(reqId, {
        ok: true,
        supported: true,
        platform: this.platform,
        displays,
        permissions,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logDesktopDiagIfUnexpected("remote_desktop.probe", err);
      await this.replyToDaemon(reqId, {
        ok: false,
        supported: true,
        platform: this.platform,
        error: message,
      });
    }
  }

  private async handleOfferCommand(cmd: Record<string, unknown>): Promise<void> {
    const reqId = readString(cmd, "req_id", "reqId");
    const sessionId = readString(cmd, "session_id", "sessionId") || randomUUID();
    const offerObj = asRecord(cmd.offer);
    const sdp = normalizeSdp(cmd.sdp ?? cmd.offer_sdp ?? offerObj?.sdp);
    if (!sdp) {
      await this.replyToDaemon(reqId, { ok: false, error: "缺少有效的 WebRTC Offer SDP" });
      return;
    }

    const iceServers = normalizeIceServers(cmd.ice_servers ?? cmd.iceServers);
    const requestedDisplayId = readString(cmd, "display_id", "displayId");
    const quality = normalizeRemoteDesktopQuality(cmd.quality);
    const hasExplicitCodecPreference = cmd.codec_preference !== undefined || cmd.codecPreference !== undefined;
    const requestedCodecPreference = hasExplicitCodecPreference
      ? normalizeRemoteDesktopCodecPreference(cmd.codec_preference ?? cmd.codecPreference)
      : undefined;
    const codecPreference: RemoteDesktopCodecPreference = requestedCodecPreference ?? "compat";
    const rawFps = readOptionalFiniteNumber(cmd.fps ?? cmd.maxFps ?? cmd.max_fps);
    const fps = rawFps !== undefined ? Math.max(5, Math.min(60, Math.round(rawFps))) : undefined;
    const audio = Boolean(cmd.audio);
    const viewOnly = Boolean(cmd.view_only ?? cmd.viewOnly);
    const iceRestart = cmd.ice_restart === true || cmd.iceRestart === true;
    const viewerName =
      readString(cmd, "viewer_name", "viewerName", "viewer", "user_name", "client_name") || "远程端";

    // Zero-flicker in-place ICE restart or codec renegotiation: reuse the existing session, capture window, HUD, and injector.
    if (
      (iceRestart || requestedCodecPreference !== undefined) &&
      this.activeSession &&
      this.activeSession.sessionId === sessionId &&
      !this.activeSession.closing &&
      this.activeSession.hostWindow &&
      !this.activeSession.hostWindow.isDestroyed()
    ) {
      const session = this.activeSession;
      if (session.pendingOffer) {
        clearTimeout(session.pendingOffer.timer);
        const stalePending = session.pendingOffer;
        session.pendingOffer = null;
        stalePending.resolve({ ok: false, error: iceRestart ? "ICE 重连已被新请求替代" : "编解码重协商已被新请求替代" });
      }

      try {
        const effectiveQuality = cmd.quality !== undefined ? quality : session.quality;
        const effectiveAudio = cmd.audio !== undefined ? audio : session.audio;
        const effectiveCodecPreference = requestedCodecPreference ?? session.codecPreference;
        const preset = REMOTE_DESKTOP_QUALITY_PRESETS[effectiveQuality];
        const answerPromise = this.waitForOfferAnswer(session);
        this.sendToHostWindow(session, {
          type: "start_offer",
          iceRestart,
          renegotiate: !iceRestart,
          sessionId,
          sdp,
          iceServers,
          sourceId: session.sourceIdMap[session.activeDisplay.id],
          quality: effectiveQuality,
          codecPreference: effectiveCodecPreference,
          fps: fps ?? preset.maxFps,
          audio: effectiveAudio,
          displays: session.displays,
          activeDisplayId: session.activeDisplay.id,
          displaySources: session.sourceIdMap,
          controlChannel: REMOTE_DESKTOP_CONTROL_CHANNEL,
        });

        const answer = await answerPromise;
        if (this.activeSession !== session || session.closing) {
          await this.replyToDaemon(reqId, { ok: false, error: "远程桌面会话已取消" });
          return;
        }

        const normalizedAnswerSdp = normalizeSdp(answer.sdp);
        if (!answer.ok || !normalizedAnswerSdp) {
          const errMsg = answer.error || (iceRestart ? "被控端 ICE 重连创建 Answer 失败" : "被控端重协商创建 Answer 失败");
          this.log(`Remote desktop offer failed: ${sessionId} (iceRestart=${iceRestart}, error=${errMsg})`);
          await this.closeActiveSession("offer_failed", { silentEmit: true });
          await this.replyToDaemon(reqId, {
            ok: false,
            platform: this.platform,
            permissions: session.permissions,
            error: errMsg,
          });
          return;
        }

        session.quality = effectiveQuality;
        session.codecPreference = effectiveCodecPreference;
        if (typeof answer.audio === "boolean") {
          session.audio = answer.audio;
        }
        this.log(
          iceRestart
            ? `Remote desktop ICE restart answered: ${sessionId}`
            : `Remote desktop renegotiation answered: ${sessionId} (codec=${effectiveCodecPreference})`,
        );

        await this.replyToDaemon(reqId, {
          ok: true,
          session_id: sessionId,
          sdp: normalizedAnswerSdp,
          answer_sdp: normalizedAnswerSdp,
          type: answer.type || "answer",
          ...(iceRestart ? { ice_restart: true } : {}),
          codec_preference: session.codecPreference,
          displays: session.displays,
          active_display_id: session.activeDisplay.id,
          platform: this.platform,
          permissions: session.permissions,
          view_only: session.viewOnly,
          audio: session.audio,
        });
        return;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        logDesktopDiagIfUnexpected("remote_desktop.ice_restart_error", err, { sessionId });
        if (this.activeSession === session) {
          await this.closeActiveSession("offer_error", { silentEmit: true });
        }
        await this.replyToDaemon(reqId, {
          ok: false,
          platform: this.platform,
          permissions: session.permissions,
          error: errMsg,
        });
        return;
      }
    }

    // Only one active host session at a time to prevent display/input contention.
    if (this.activeSession) {
      await this.closeActiveSession("replaced_by_new_session");
    }

    const permissions = await Promise.resolve(this.probePermissionsFn());
    if (this.platform === "darwin" && (permissions.screenRecording === "denied" || permissions.screenRecording === "restricted")) {
      await this.replyToDaemon(reqId, {
        ok: false,
        code: "screen_recording_denied",
        platform: this.platform,
        permissions,
        error:
          "当前 Mac 未授予 Memento 屏幕录制权限，无法共享屏幕。请前往「系统设置 → 隐私与安全性 → 屏幕录制」开启 Memento 后重新打开应用。",
      });
      return;
    }

    if (this.platform === "darwin") {
      await this.wakeDisplayBestEffort();
    }

    let { displays, sourceIdMap } = await this.listDisplaysWithSources();
    if (this.platform === "darwin" && Object.keys(sourceIdMap).length === 0) {
      await this.wakeDisplayBestEffort();
      if (this.displayWakeRetryDelayMs > 0) {
        await new Promise((r) => setTimeout(r, this.displayWakeRetryDelayMs));
      }
      ({ displays, sourceIdMap } = await this.listDisplaysWithSources());
    }
    const activeDisplay =
      (requestedDisplayId ? displays.find((d) => d.id === requestedDisplayId && Boolean(sourceIdMap[d.id])) : undefined) ??
      displays.find((d) => d.primary && Boolean(sourceIdMap[d.id])) ??
      displays.find((d) => Boolean(sourceIdMap[d.id]));

    if (!activeDisplay || !sourceIdMap[activeDisplay.id]) {
      this.log(
        `Remote desktop offer aborted (no_capture_source): session=${sessionId}, platform=${this.platform}, displays=${displays.length}, sources=${Object.keys(sourceIdMap).length}, screenRecording=${permissions.screenRecording}`,
      );
      const permissionHint =
        this.platform === "darwin" && permissions.screenRecording !== "granted"
          ? "未获取到屏幕捕获源，请先在「系统设置 → 隐私与安全性 → 屏幕录制」授权 Memento。"
          : "未检测到可共享的显示器捕获源";
      await this.replyToDaemon(reqId, {
        ok: false,
        code: "no_capture_source",
        platform: this.platform,
        displays,
        permissions,
        error: permissionHint,
      });
      return;
    }

    let powerSaveBlockerId: number | null = null;
    try {
      powerSaveBlockerId = this.powerSaveBlockerApi.start("prevent-display-sleep");
    } catch (err) {
      logDesktopDiagIfUnexpected("remote_desktop.power_save_start", err);
    }

    const inputInjector = this.createInputInjectorFn({
      viewOnly,
      activeDisplay,
      onCursorShape: (rawShape) => {
        const current = this.activeSession;
        if (!current || current.sessionId !== sessionId || current.closing || current.viewOnly) return;
        const shape = normalizeRemoteDesktopCursorShape(rawShape);
        if (shape === current.lastCursorShape) return;
        current.lastCursorShape = shape;
        this.sendHostChannelMessage(current, { type: "cursor_shape", shape });
      },
      onClipboardSeq: (seq) => {
        const current = this.activeSession;
        if (!current || current.sessionId !== sessionId || current.closing) return;
        current.lastClipboardSeq = seq;
      },
    });
    inputInjector.setViewOnly(viewOnly);
    inputInjector.setActiveDisplay(activeDisplay);
    if (!viewOnly && typeof inputInjector.warmup === "function") {
      void Promise.resolve(inputInjector.warmup()).catch((err) => {
        logDesktopDiagIfUnexpected("remote_desktop.input_warmup", err);
      });
    }

    const session: ActiveRemoteDesktopSession = {
      sessionId,
      viewerName,
      viewOnly,
      quality,
      codecPreference,
      audio,
      displays,
      sourceIdMap,
      activeDisplay,
      permissions,
      powerSaveBlockerId,
      inputInjector,
      hostWindow: null,
      hudWindow: null,
      hostReady: false,
      earlyIce: [],
      pendingOffer: null,
      clipboardSyncEnabled: !viewOnly,
      lastClipboardText: "",
      lastClipboardImageHash: "",
      lastClipboardImageFastSig: "",
      lastClipboardSeq: null,
      lastPolledClipboardSeq: null,
      clipboardEpoch: 0,
      clipboardPollTimer: null,
      lastCursorShape: null,
      cursorPollTimer: null,
      privacyEnabled: false,
      privacyEpoch: 0,
      privacyWindows: [],
      autoLockOnDisconnect: false,
      activeTransfers: new Map<string, ActiveFileTransfer>(),
      activeDownloads: new Map<string, { cancelled: boolean }>(),
      fileOpChain: Promise.resolve(),
      lastMouseSeq: -1,
      nativeCapture: null,
      nativeVideoActive: false,
      nativeVideoStarting: false,
      nativeVideoCodec: null,
      nativeEncoderName: "",
      nativeInFlightFrames: 0,
      awaitingNativeKeyframe: false,
      nativeKeyframeRequested: false,
      nativeWidth: 0,
      nativeHeight: 0,
      nativeFps: fps ?? REMOTE_DESKTOP_QUALITY_PRESETS[quality].maxFps,
      nativeBitrateKbps: P2P_AUTO_INITIAL_BITRATE_KBPS,
      nativeCustomMaxFps: fps ?? null,
      nativeCustomMaxBitrateKbps: null,
      nativeViewerMaxWidth: null,
      nativeViewerMaxHeight: null,
      nativeViewerMaxFps: null,
      nativeHideHostCursor: false,
      transportMode: "p2p",
      nativeLastBitrateAdjustAt: 0,
      nativeDroppedAckCount: 0,
      nativeCoalescedAckCount: 0,
      lastClientRafHz: null,
      lastClientMaxBurst: null,
      lastHostMaxGapMs: null,
      lastClientRxGapMs: null,
      lastClientRafGapMs: null,
      nativeFpsStressActive: false,
      nativeLastFpsAdjustAt: 0,
      nativeFpsStressStrikes: 0,
      nativeModerateCongestionStrikes: 0,
      nativeNetworkStressStrikes: 0,
      nativeIpcDropCount: 0,
      nativeHardDropCount: 0,
      lastNativeRttMs: 0,
      lastNativeBufferedBytes: 0,
      lastNativeHostFps: 0,
      lastNativeWireBitrateKbps: 0,
      lastNativeEncodeMs: null,
      lastRenderFps: null,
      lastDecodeMs: null,
      lastDecodeQueueSize: 0,
      lastPerfLogAt: 0,
      videoPort: null,
      closing: false,
    };
    this.activeSession = session;
    this.bindScreenListeners();

    try {
      const hostWindow = await this.createHiddenHostWindow(session);
      if (this.activeSession !== session || session.closing) {
        this.destroyWindowSafely(hostWindow);
        return;
      }
      session.hostWindow = hostWindow;
      session.hostReady = true;

      const hudWindow = await this.createSecurityHudWindow(session);
      if (this.activeSession !== session || session.closing) {
        this.destroyWindowSafely(hudWindow);
        return;
      }
      session.hudWindow = hudWindow;

      const answerPromise = this.waitForOfferAnswer(session);
      const preset = REMOTE_DESKTOP_QUALITY_PRESETS[quality];
      const preferNativeFastConnect = await this.canUseNativeFastConnect(session);
      this.sendToHostWindow(session, {
        type: "start_offer",
        sessionId,
        sdp,
        iceServers,
        sourceId: sourceIdMap[activeDisplay.id],
        quality,
        codecPreference,
        fps: fps ?? preset.maxFps,
        audio,
        displays,
        activeDisplayId: activeDisplay.id,
        displaySources: sourceIdMap,
        controlChannel: REMOTE_DESKTOP_CONTROL_CHANNEL,
        ...(preferNativeFastConnect ? { preferNativeFastConnect: true } : {}),
      });

      // Flush any remote ICE candidates that arrived while the hidden host window was loading.
      for (const candidate of session.earlyIce.splice(0, session.earlyIce.length)) {
        this.sendToHostWindow(session, { type: "add_ice", sessionId, candidate });
      }

      const answer = await answerPromise;
      if (this.activeSession !== session || session.closing) {
        await this.replyToDaemon(reqId, { ok: false, error: "远程桌面会话已取消" });
        return;
      }

      const normalizedAnswerSdp = normalizeSdp(answer.sdp);
      if (!answer.ok || !normalizedAnswerSdp) {
        const errMsg = answer.error || "被控端创建 WebRTC Answer 失败";
        this.log(`Remote desktop offer failed: ${sessionId} (error=${errMsg})`);
        await this.closeActiveSession("offer_failed", { silentEmit: true });
        await this.replyToDaemon(reqId, {
          ok: false,
          platform: this.platform,
          permissions,
          error: errMsg,
        });
        return;
      }

      session.audio = Boolean(answer.audio);
      this.log(`Remote desktop session started: ${sessionId} (viewer=${viewerName}, viewOnly=${viewOnly}, display=${activeDisplay.id})`);

      await this.replyToDaemon(reqId, {
        ok: true,
        session_id: sessionId,
        sdp: normalizedAnswerSdp,
        answer_sdp: normalizedAnswerSdp,
        type: answer.type || "answer",
        codec_preference: session.codecPreference,
        displays,
        active_display_id: activeDisplay.id,
        platform: this.platform,
        permissions,
        view_only: viewOnly,
        audio: session.audio,
      });

      this.sendHostChannelMessage(session, {
        type: "permissions",
        permissions,
      });
      if (this.platform === "darwin" && !permissions.accessibility && !viewOnly) {
        this.sendHostChannelMessage(session, {
          type: "notice",
          level: "warn",
          message: "被控 Mac 尚未授予「辅助功能」权限，当前仅可观看画面；可在被控端系统设置开启后控制键鼠。",
        });
      }
      if (answer.audioDegraded) {
        this.sendHostChannelMessage(session, {
          type: "notice",
          level: "info",
          message: "当前设备不支持桌面音频捕获，已自动切换为仅视频传输。",
        });
      }
      if (session.clipboardSyncEnabled && !session.closing) {
        this.startClipboardPoller(session);
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      logDesktopDiagIfUnexpected("remote_desktop.offer_error", err, { sessionId });
      if (this.activeSession === session) {
        await this.closeActiveSession("offer_error", { silentEmit: true });
      }
      await this.replyToDaemon(reqId, {
        ok: false,
        platform: this.platform,
        permissions,
        error: errMsg,
      });
    }
  }

  private handleIceCommand(cmd: Record<string, unknown>): void {
    const session = this.activeSession;
    if (!session || session.closing) return;
    const sessionId = readString(cmd, "session_id", "sessionId");
    if (sessionId && sessionId !== session.sessionId) return;
    const candidate = cmd.candidate;
    if (!candidate) return;
    if (!session.hostReady || !session.hostWindow) {
      if (session.earlyIce.length < 64) {
        session.earlyIce.push(candidate);
      }
      return;
    }
    this.sendToHostWindow(session, {
      type: "add_ice",
      sessionId: session.sessionId,
      candidate,
    });
  }

  private async handleOutOfBandControlCommand(cmd: Record<string, unknown>): Promise<void> {
    const session = this.activeSession;
    if (!session || session.closing) return;
    const sessionId = readString(cmd, "session_id", "sessionId");
    if (sessionId && sessionId !== session.sessionId) return;
    const rawMsg = cmd.command ?? cmd.message ?? cmd.payload ?? cmd.input ?? cmd;
    const parsed = parseRemoteDesktopInputMessage(rawMsg);
    if (!parsed) return;
    await this.dispatchControlMessage(session, parsed, { fromHostWindow: false });
  }

  private async handleCloseCommand(cmd: Record<string, unknown>): Promise<void> {
    const session = this.activeSession;
    if (!session || session.closing) return;
    const sessionId = readString(cmd, "session_id", "sessionId");
    if (sessionId && sessionId !== session.sessionId) return;
    const reason = readString(cmd, "reason") || "remote_closed";
    await this.closeActiveSession(reason);
  }

  private async dispatchControlMessage(
    session: ActiveRemoteDesktopSession,
    msg: RemoteDesktopInputMessage,
    opts: { fromHostWindow: boolean },
  ): Promise<void> {
    if (this.activeSession !== session || session.closing) return;

    if (session.viewOnly && !isViewOnlyPermittedMessage(msg)) {
      if (
        msg.type === "file_start" ||
        msg.type === "file_chunk" ||
        msg.type === "file_end" ||
        msg.type === "file_cancel"
      ) {
        this.sendHostChannelMessage(session, {
          type: "file_ack",
          transferId: msg.transferId,
          status: "error",
          error: "仅观看模式禁止传输文件",
        });
      } else if (msg.type === "fs_list") {
        this.sendHostChannelMessage(session, {
          type: "fs_list_result",
          reqId: msg.reqId,
          path: msg.path ?? "",
          entries: [],
          error: "仅观看模式禁止浏览远端文件",
        });
      } else if (msg.type === "fs_download_start") {
        this.sendHostChannelMessage(session, {
          type: "fs_download_meta",
          transferId: msg.transferId,
          name: basename(msg.path) || "file",
          size: 0,
          error: "仅观看模式禁止下载远端文件",
        });
      } else if (msg.type === "set_privacy_screen") {
        this.sendHostChannelMessage(session, {
          type: "privacy_state",
          enabled: false,
          supported: this.platform === "darwin" || this.platform === "win32",
          message: "仅观看模式禁止开启防窥黑屏",
        });
      }
      return;
    }

    switch (msg.type) {
      case "ping": {
        this.sendHostChannelMessage(session, {
          type: "pong",
          ts: msg.ts,
          hostTs: Date.now(),
        });
        return;
      }
      case "switch_display": {
        await this.switchActiveDisplay(session, msg.displayId, opts.fromHostWindow);
        return;
      }
      case "set_quality": {
        session.quality = msg.quality;
        session.nativeCustomMaxFps = msg.maxFps ?? null;
        session.nativeCustomMaxBitrateKbps = msg.maxBitrateKbps ?? null;
        if (msg.codecPreference !== undefined) {
          session.codecPreference = normalizeRemoteDesktopCodecPreference(msg.codecPreference);
        }
        // Background PiP power-saving: pause 400ms OS cursor shape polling when viewer throttles <=12fps,
        // and resume immediately when viewer returns to foreground fullscreen (>12fps).
        if (msg.maxFps !== undefined && msg.maxFps <= 12) {
          this.stopCursorPoller(session);
        } else if (!session.viewOnly && !session.closing) {
          this.startCursorPoller(session);
        }
        if (session.nativeVideoActive && session.nativeCapture) {
          this.reconfigureNativeCapture(session);
        }
        if (!opts.fromHostWindow) {
          this.sendToHostWindow(session, {
            type: "update_quality",
            sessionId: session.sessionId,
            quality: msg.quality,
            ...(msg.maxFps !== undefined ? { maxFps: msg.maxFps } : {}),
            ...(msg.maxBitrateKbps !== undefined ? { maxBitrateKbps: msg.maxBitrateKbps } : {}),
            ...(msg.codecPreference !== undefined ? { codecPreference: session.codecPreference } : {}),
          });
        }
        return;
      }
      case "set_audio": {
        session.audio = msg.enabled;
        if (!opts.fromHostWindow) {
          this.sendToHostWindow(session, {
            type: "set_audio",
            sessionId: session.sessionId,
            enabled: msg.enabled,
          });
        }
        return;
      }
      case "request_keyframe": {
        if (session.nativeVideoActive && session.nativeCapture) {
          session.nativeCapture.requestKeyframe();
          return;
        }
        if (!opts.fromHostWindow) {
          this.sendToHostWindow(session, {
            type: "request_keyframe",
            sessionId: session.sessionId,
          });
        }
        return;
      }
      case "native_video_hello": {
        await this.handleNativeVideoHello(session, msg);
        return;
      }
      case "native_video_ack": {
        this.handleNativeVideoAck(session, msg);
        return;
      }
      case "native_video_fallback": {
        await this.deactivateNativeVideo(session, msg.reason || "viewer_fallback");
        return;
      }
      case "set_clipboard_sync": {
        session.clipboardSyncEnabled = msg.enabled;
        if (msg.enabled) {
          this.startClipboardPoller(session);
        } else {
          this.stopClipboardPoller(session);
        }
        return;
      }
      case "clipboard_set": {
        const clipped = msg.text.slice(0, REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS);
        session.clipboardEpoch += 1;
        session.lastClipboardText = clipped;
        try {
          await Promise.resolve(this.clipboardApi.writeText(clipped));
        } catch (err) {
          logDesktopDiagIfUnexpected("remote_desktop.clipboard_set", err);
        }
        return;
      }
      case "clipboard_set_image": {
        await this.handleClipboardSetImage(session, msg);
        return;
      }
      case "clipboard_get": {
        try {
          const raw = await Promise.resolve(this.clipboardApi.readText());
          const text = typeof raw === "string" ? raw.slice(0, REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS) : "";
          session.lastClipboardText = text;
          this.sendHostChannelMessage(session, { type: "clipboard", text });
        } catch (err) {
          logDesktopDiagIfUnexpected("remote_desktop.clipboard_get", err);
        }
        return;
      }
      case "lock_screen": {
        try {
          await Promise.resolve(session.inputInjector.lockScreen());
          this.sendHostChannelMessage(session, {
            type: "notice",
            level: "info",
            message: "已锁定远端设备屏幕",
          });
        } catch (err) {
          logDesktopDiagIfUnexpected("remote_desktop.lock_screen", err);
        }
        return;
      }
      case "set_auto_lock": {
        session.autoLockOnDisconnect = msg.enabled;
        return;
      }
      case "set_privacy_screen": {
        await this.handleSetPrivacyScreen(session, msg.enabled);
        return;
      }
      case "file_start": {
        await this.enqueueFileOp(session, () => this.handleFileStart(session, msg));
        return;
      }
      case "file_chunk": {
        await this.enqueueFileOp(session, () => this.handleFileChunk(session, msg));
        return;
      }
      case "file_end": {
        await this.enqueueFileOp(session, () => this.handleFileEnd(session, msg));
        return;
      }
      case "file_cancel": {
        await this.enqueueFileOp(session, () => this.handleFileCancel(session, msg.transferId));
        return;
      }
      case "fs_list": {
        await this.handleFsList(session, msg);
        return;
      }
      case "fs_download_start": {
        this.handleFsDownloadStart(session, msg);
        return;
      }
      case "fs_download_cancel": {
        this.handleFsDownloadCancel(session, msg.transferId);
        return;
      }
      case "release_all": {
        try {
          await Promise.resolve(session.inputInjector.releaseAllKeys());
        } catch (err) {
          logDesktopDiagIfUnexpected("remote_desktop.release_all", err);
        }
        return;
      }
      case "mouse_move": {
        if (msg.seq !== undefined) {
          if (isStaleMouseSeq(session.lastMouseSeq, msg.seq)) {
            return;
          }
          session.lastMouseSeq = msg.seq;
        }
        try {
          await Promise.resolve(session.inputInjector.handleInput(msg));
        } catch (err) {
          logDesktopDiagIfUnexpected("remote_desktop.handle_input", err, { type: msg.type });
        }
        return;
      }
      default: {
        try {
          await Promise.resolve(session.inputInjector.handleInput(msg));
        } catch (err) {
          logDesktopDiagIfUnexpected("remote_desktop.handle_input", err, { type: msg.type });
        }
      }
    }
  }

  private async switchActiveDisplay(
    session: ActiveRemoteDesktopSession,
    targetDisplayId: string,
    alreadySwitchedLocally: boolean,
  ): Promise<void> {
    const hadSourceBeforeRefresh = Boolean(session.sourceIdMap[targetDisplayId]);
    let targetDisplay = session.displays.find((d) => d.id === targetDisplayId);
    let sourceId = session.sourceIdMap[targetDisplayId];

    if (!targetDisplay || !sourceId) {
      const refreshed = await this.listDisplaysWithSources();
      if (this.activeSession !== session || session.closing) return;
      session.displays = refreshed.displays;
      session.sourceIdMap = refreshed.sourceIdMap;
      targetDisplay = session.displays.find((d) => d.id === targetDisplayId);
      sourceId = session.sourceIdMap[targetDisplayId];
    }

    if (!targetDisplay || !sourceId) return;

    session.activeDisplay = targetDisplay;
    session.inputInjector.setActiveDisplay(targetDisplay);
    this.repositionHudWindow(session);

    if (session.nativeVideoActive && session.nativeCapture) {
      this.reconfigureNativeCapture(session);
    }

    if (!alreadySwitchedLocally || !hadSourceBeforeRefresh) {
      this.sendToHostWindow(session, {
        type: "switch_source",
        sessionId: session.sessionId,
        displayId: targetDisplay.id,
        sourceId,
        displays: session.displays,
        displaySources: session.sourceIdMap,
      });
    }

    await this.emitToDaemon({
      type: "rd_displays",
      session_id: session.sessionId,
      displays: session.displays,
      active_display_id: targetDisplay.id,
    });
  }

  /** Gracefully terminates the active session, releasing all pressed keys, powerSaveBlocker, and windows. */
  async closeActiveSession(reason = "closed", opts?: { silentEmit?: boolean }): Promise<void> {
    const session = this.activeSession;
    if (!session || session.closing) return;
    session.closing = true;
    this.activeSession = null;

    this.unbindScreenListeners();
    this.stopClipboardPoller(session);
    this.stopCursorPoller(session);
    this.destroyPrivacyWindows(session);

    const nativeCapture = session.nativeCapture;
    session.nativeCapture = null;
    session.nativeVideoActive = false;
    session.nativeVideoStarting = false;
    session.nativeInFlightFrames = 0;
    session.awaitingNativeKeyframe = false;
    session.nativeKeyframeRequested = false;
    session.nativeFpsStressStrikes = 0;
    session.nativeModerateCongestionStrikes = 0;
    if (nativeCapture) {
      try {
        await Promise.resolve(nativeCapture.stop());
      } catch (err) {
        logDesktopDiagIfUnexpected("remote_desktop.close_native_capture", err);
      }
    }

    for (const dl of session.activeDownloads.values()) {
      dl.cancelled = true;
    }
    session.activeDownloads.clear();

    try {
      await session.fileOpChain;
    } catch (err) {
      logDesktopDiagIfUnexpected("remote_desktop.close_file_chain", err);
    }
    await this.abortAllFileTransfers(session);

    if (session.pendingOffer) {
      clearTimeout(session.pendingOffer.timer);
      const pending = session.pendingOffer;
      session.pendingOffer = null;
      pending.resolve({ ok: false, error: `会话已关闭（${reason}）` });
    }

    if (session.powerSaveBlockerId !== null) {
      const blockerId = session.powerSaveBlockerId;
      session.powerSaveBlockerId = null;
      try {
        this.powerSaveBlockerApi.stop(blockerId);
      } catch (err) {
        logDesktopDiagIfUnexpected("remote_desktop.power_save_stop", err);
      }
    }

    try {
      await Promise.resolve(session.inputInjector.releaseAllKeys());
    } catch (err) {
      logDesktopDiagIfUnexpected("remote_desktop.close_release_keys", err);
    }
    if (session.autoLockOnDisconnect && !session.viewOnly) {
      try {
        await Promise.resolve(session.inputInjector.lockScreen());
      } catch (err) {
        logDesktopDiagIfUnexpected("remote_desktop.close_auto_lock", err);
      }
    }
    try {
      await Promise.resolve(session.inputInjector.dispose());
    } catch (err) {
      logDesktopDiagIfUnexpected("remote_desktop.close_dispose_injector", err);
    }

    const videoPort = session.videoPort;
    session.videoPort = null;
    if (videoPort) {
      try {
        videoPort.close();
      } catch {
        // Ignore MessagePortMain close errors
      }
    }

    const hostWindow = session.hostWindow;
    session.hostWindow = null;
    if (hostWindow && !hostWindow.isDestroyed()) {
      const hostSession = (hostWindow.webContents as { session?: Electron.Session } | undefined)?.session;
      if (hostSession && typeof hostSession.setDisplayMediaRequestHandler === "function") {
        try {
          hostSession.setDisplayMediaRequestHandler(null);
        } catch (err) {
          logDesktopDiagIfUnexpected("remote_desktop.clear_display_media_handler", err);
        }
      }
      try {
        hostWindow.webContents.send(REMOTE_HOST_IPC_CHANNELS.command, {
          type: "stop",
          sessionId: session.sessionId,
          reason,
        });
      } catch (err) {
        logDesktopDiagIfUnexpected("remote_desktop.host_stop_send", err);
      }
      this.destroyWindowSafely(hostWindow);
    }

    const hudWindow = session.hudWindow;
    session.hudWindow = null;
    if (hudWindow) {
      this.destroyWindowSafely(hudWindow);
    }

    if (session.lastPerfLogAt > 0 || session.lastRenderFps !== null || session.lastNativeHostFps > 0) {
      this.logNativePerfSummary(session, "summary");
    }
    this.log(`Remote desktop session closed: ${session.sessionId} (reason=${reason})`);

    if (!opts?.silentEmit) {
      await this.emitToDaemon({
        type: "rd_ended",
        session_id: session.sessionId,
        reason,
      });
    }
  }

  /** Releases all resources and IPC listeners on desktop app shutdown. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.clearRegisterRetryTimer();
    this.unbindScreenListeners();
    await this.closeActiveSession("desktop_quit");
    this.unbindIpcHandlers();
    void this.daemon
      .call("POST", "/remote-desktop/register", { supported: false, platform: this.platform }, 1_500)
      .catch(() => {
        /* daemon may already be stopping */
      });
  }

  private encodeClipboardImage(
    img: RemoteDesktopNativeImageLike,
  ): { mime: RemoteDesktopClipboardImageMime; data: string; hash: string } | null {
    try {
      if (!img || img.isEmpty()) return null;
      const pngBuf = img.toPNG();
      const pngB64 = pngBuf.toString("base64");
      if (pngB64.length > 0 && pngB64.length <= REMOTE_DESKTOP_MAX_CLIPBOARD_IMAGE_B64) {
        return {
          mime: "image/png",
          data: pngB64,
          hash: createHash("sha256").update(pngBuf).digest("hex"),
        };
      }

      const jpegBuf = img.toJPEG(82);
      const jpegB64 = jpegBuf.toString("base64");
      if (jpegB64.length > 0 && jpegB64.length <= REMOTE_DESKTOP_MAX_CLIPBOARD_IMAGE_B64) {
        return {
          mime: "image/jpeg",
          data: jpegB64,
          hash: createHash("sha256").update(jpegBuf).digest("hex"),
        };
      }

      const size = img.getSize();
      let targetWidth = Math.min(1280, Math.max(64, size?.width || 1280));
      for (let attempt = 0; attempt < 5 && targetWidth >= 64; attempt++) {
        const resized = img.resize({ width: targetWidth });
        const resizedBuf = resized.toJPEG(72);
        const resizedB64 = resizedBuf.toString("base64");
        if (resizedB64.length > 0 && resizedB64.length <= REMOTE_DESKTOP_MAX_CLIPBOARD_IMAGE_B64) {
          return {
            mime: "image/jpeg",
            data: resizedB64,
            hash: createHash("sha256").update(resizedBuf).digest("hex"),
          };
        }
        const nextWidth = Math.floor(targetWidth * 0.7);
        if (nextWidth >= targetWidth) break;
        targetWidth = nextWidth;
      }
    } catch (err) {
      logDesktopDiagIfUnexpected("remote_desktop.clipboard_encode_image", err);
    }
    return null;
  }

  /**
   * Computes a sub-millisecond fingerprint of a clipboard image from its dimensions and 64 evenly-spaced
   * 64-byte raw bitmap slices (<=4KB hashed) WITHOUT running synchronous CPU PNG/JPEG compression.
   * Prevents 180-250ms main-process freezes every 900ms when a 2K/4K screenshot sits in the OS clipboard.
   */
  private computeFastClipboardImageSignature(img: RemoteDesktopNativeImageLike): string | null {
    try {
      if (!img || img.isEmpty() || typeof img.toBitmap !== "function") return null;
      const bitmap = img.toBitmap();
      if (!bitmap || bitmap.byteLength === 0) return null;
      const size = img.getSize();
      const w = size?.width ?? 0;
      const h = size?.height ?? 0;
      const hash = createHash("sha256");
      hash.update(`${w}x${h}:${bitmap.byteLength}:`);
      const sampleCount = 64;
      const sliceLen = 64;
      if (bitmap.byteLength <= sampleCount * sliceLen) {
        hash.update(bitmap);
      } else {
        const stride = Math.floor((bitmap.byteLength - sliceLen) / (sampleCount - 1));
        for (let i = 0; i < sampleCount; i++) {
          const offset = i * stride;
          hash.update(bitmap.subarray(offset, offset + sliceLen));
        }
      }
      return hash.digest("hex");
    } catch {
      return null;
    }
  }

  private hasClipboardImageFormat(): boolean {
    if (typeof this.clipboardApi.availableFormats !== "function") return true;
    try {
      const formats = this.clipboardApi.availableFormats();
      if (!Array.isArray(formats)) return true;
      return formats.some((fmt) => {
        const lower = typeof fmt === "string" ? fmt.toLowerCase() : "";
        return (
          lower.startsWith("image/") ||
          lower.includes("png") ||
          lower.includes("jpeg") ||
          lower.includes("tiff") ||
          lower.includes("bitmap") ||
          lower.includes("dib")
        );
      });
    } catch {
      return true;
    }
  }

  private async handleClipboardSetImage(
    session: ActiveRemoteDesktopSession,
    msg: Extract<RemoteDesktopInputMessage, { type: "clipboard_set_image" }>,
  ): Promise<void> {
    if (typeof this.clipboardApi.writeImage !== "function") return;
    const buf = Buffer.from(msg.data, "base64");
    if (buf.length === 0) return;
    try {
      const img = this.createNativeImageFromBufferFn(buf);
      if (!img || img.isEmpty()) return;
      const encoded = this.encodeClipboardImage(img);
      const fastSig = this.computeFastClipboardImageSignature(img);
      session.clipboardEpoch += 1;
      session.lastClipboardImageHash =
        encoded?.hash ?? createHash("sha256").update(buf).digest("hex");
      session.lastClipboardImageFastSig = fastSig ?? "";
      await Promise.resolve(this.clipboardApi.writeImage(img));
    } catch (err) {
      logDesktopDiagIfUnexpected("remote_desktop.clipboard_set_image", err);
    }
  }

  private startClipboardPoller(session: ActiveRemoteDesktopSession): void {
    if (session.closing || !session.clipboardSyncEnabled || session.clipboardPollTimer) return;
    let polling = false;
    const timer = setInterval(() => {
      if (this.activeSession !== session || session.closing || !session.clipboardSyncEnabled) {
        this.stopClipboardPoller(session);
        return;
      }
      if (polling) return;
      // Fast-path: when OS clipboard sequence number is reported by the native input worker and has
      // not changed since the last poll, skip ALL synchronous Electron clipboard/image reads (0.00ms!).
      if (
        session.lastClipboardSeq !== null &&
        session.lastPolledClipboardSeq !== null &&
        session.lastClipboardSeq === session.lastPolledClipboardSeq
      ) {
        return;
      }
      polling = true;
      const epoch = session.clipboardEpoch;
      const seqSnapshot = session.lastClipboardSeq;
      void (async () => {
        try {
          const raw = await Promise.resolve(this.clipboardApi.readText());
          if (
            this.activeSession !== session ||
            session.closing ||
            !session.clipboardSyncEnabled ||
            epoch !== session.clipboardEpoch
          ) {
            return;
          }
          if (seqSnapshot !== null) {
            session.lastPolledClipboardSeq = seqSnapshot;
          }
          const text = typeof raw === "string" ? raw.slice(0, REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS) : "";
          if (text.length > 0 && text !== session.lastClipboardText) {
            session.lastClipboardText = text;
            this.sendHostChannelMessage(session, { type: "clipboard", text });
            return;
          }

          if (typeof this.clipboardApi.readImage === "function" && this.hasClipboardImageFormat()) {
            const img = await Promise.resolve(this.clipboardApi.readImage());
            if (
              this.activeSession !== session ||
              session.closing ||
              !session.clipboardSyncEnabled ||
              epoch !== session.clipboardEpoch
            ) {
              return;
            }
            if (img && !img.isEmpty()) {
              const fastSig = this.computeFastClipboardImageSignature(img);
              if (fastSig !== null && fastSig === session.lastClipboardImageFastSig) {
                return;
              }
              const encoded = this.encodeClipboardImage(img);
              if (fastSig !== null) {
                session.lastClipboardImageFastSig = fastSig;
              }
              if (encoded && encoded.hash !== session.lastClipboardImageHash) {
                session.lastClipboardImageHash = encoded.hash;
                this.sendHostChannelMessage(session, {
                  type: "clipboard_image",
                  mime: encoded.mime,
                  data: encoded.data,
                });
              }
            } else {
              session.lastClipboardImageFastSig = "";
            }
          } else {
            session.lastClipboardImageFastSig = "";
          }
        } catch (err) {
          logDesktopDiagIfUnexpected("remote_desktop.clipboard_poll", err);
        } finally {
          polling = false;
        }
      })();
    }, this.clipboardPollIntervalMs);
    timer.unref?.();
    session.clipboardPollTimer = timer;
  }

  private stopClipboardPoller(session: ActiveRemoteDesktopSession): void {
    if (session.clipboardPollTimer) {
      clearInterval(session.clipboardPollTimer);
      session.clipboardPollTimer = null;
    }
  }

  private startCursorPoller(session: ActiveRemoteDesktopSession): void {
    if (session.closing || session.viewOnly || session.cursorPollTimer) return;
    if (typeof session.inputInjector.requestCursorShape !== "function") return;
    const timer = setInterval(() => {
      if (this.activeSession !== session || session.closing || session.viewOnly) {
        this.stopCursorPoller(session);
        return;
      }
      try {
        session.inputInjector.requestCursorShape?.();
      } catch (err) {
        logDesktopDiagIfUnexpected("remote_desktop.cursor_poll", err);
      }
    }, this.cursorPollIntervalMs);
    timer.unref?.();
    session.cursorPollTimer = timer;
  }

  private stopCursorPoller(session: ActiveRemoteDesktopSession): void {
    if (session.cursorPollTimer) {
      clearInterval(session.cursorPollTimer);
      session.cursorPollTimer = null;
    }
  }

  private destroyPrivacyWindows(session: ActiveRemoteDesktopSession): void {
    session.privacyEpoch += 1;
    session.privacyEnabled = false;
    const wins = session.privacyWindows.splice(0, session.privacyWindows.length);
    for (const win of wins) {
      this.destroyWindowSafely(win);
    }
    const hud = session.hudWindow;
    if (hud && !hud.isDestroyed() && typeof hud.setAlwaysOnTop === "function") {
      try {
        hud.setAlwaysOnTop(true, "floating");
      } catch {
        /* ignore */
      }
    }
  }

  private async handleSetPrivacyScreen(session: ActiveRemoteDesktopSession, enabled: boolean): Promise<void> {
    if (this.activeSession !== session || session.closing) return;
    const supported = this.platform === "darwin" || this.platform === "win32";

    if (!enabled) {
      this.destroyPrivacyWindows(session);
      this.sendHostChannelMessage(session, {
        type: "privacy_state",
        enabled: false,
        supported,
      });
      return;
    }

    if (!supported) {
      this.destroyPrivacyWindows(session);
      this.sendHostChannelMessage(session, {
        type: "privacy_state",
        enabled: false,
        supported: false,
        message: "当前系统暂不支持防窥黑屏（仅支持 macOS 与 Windows）",
      });
      return;
    }

    this.destroyPrivacyWindows(session);
    const epoch = ++session.privacyEpoch;
    session.privacyEnabled = true;

    const displays = session.displays.length > 0 ? session.displays : [session.activeDisplay];
    const created: BrowserWindow[] = [];

    try {
      for (const display of displays) {
        if (this.activeSession !== session || session.closing || epoch !== session.privacyEpoch) {
          for (const w of created) this.destroyWindowSafely(w);
          return;
        }
        const win = this.createBrowserWindowFn({
          x: display.x,
          y: display.y,
          width: display.width,
          height: display.height,
          frame: false,
          backgroundColor: "#000000",
          alwaysOnTop: true,
          skipTaskbar: true,
          focusable: false,
          resizable: false,
          movable: false,
          minimizable: false,
          maximizable: false,
          fullscreenable: false,
          hasShadow: false,
          show: false,
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
          },
        });
        created.push(win);
        try {
          if (typeof win.setContentProtection === "function") {
            win.setContentProtection(true);
          }
          if (typeof win.setIgnoreMouseEvents === "function") {
            win.setIgnoreMouseEvents(true);
          }
          if (typeof win.setAlwaysOnTop === "function") {
            win.setAlwaysOnTop(true, "screen-saver");
          }
          win.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true });
        } catch (err) {
          logDesktopDiagIfUnexpected("remote_desktop.privacy_window_flags", err);
        }

        await win.loadFile(join(this.staticDir, "remote-privacy.html"));
        if (this.activeSession !== session || session.closing || epoch !== session.privacyEpoch) {
          for (const w of created) this.destroyWindowSafely(w);
          return;
        }

        if (typeof win.showInactive === "function") {
          win.showInactive();
        } else {
          win.show();
        }
      }

      session.privacyWindows = created;

      // Ensure local user can still see and click the Disconnect HUD above the privacy shield.
      const hud = session.hudWindow;
      if (hud && !hud.isDestroyed()) {
        try {
          hud.setAlwaysOnTop?.(true, "screen-saver");
          if (typeof hud.moveTop === "function") {
            hud.moveTop();
          } else if (typeof hud.showInactive === "function") {
            hud.showInactive();
          }
        } catch (err) {
          logDesktopDiagIfUnexpected("remote_desktop.privacy_hud_raise", err);
        }
      }

      this.sendHostChannelMessage(session, {
        type: "privacy_state",
        enabled: true,
        supported: true,
      });
    } catch (err) {
      for (const w of created) this.destroyWindowSafely(w);
      session.privacyEnabled = false;
      const errMsg = err instanceof Error ? err.message : String(err);
      logDesktopDiagIfUnexpected("remote_desktop.privacy_enable", err);
      this.sendHostChannelMessage(session, {
        type: "privacy_state",
        enabled: false,
        supported: true,
        message: `开启防窥黑屏失败：${errMsg}`,
      });
    }
  }

  private async resolveQuickRoots(): Promise<RemoteDesktopFsRoot[]> {
    const candidates: RemoteDesktopFsRoot[] = [
      { label: "主目录", path: resolvePath(this.homeDir) },
      { label: "桌面", path: resolvePath(join(this.homeDir, "Desktop")) },
      { label: "下载", path: resolvePath(join(this.homeDir, "Downloads")) },
      { label: "文档", path: resolvePath(join(this.homeDir, "Documents")) },
    ];
    const seen = new Set<string>();
    const roots: RemoteDesktopFsRoot[] = [];
    for (const item of candidates) {
      if (seen.has(item.path)) continue;
      seen.add(item.path);
      try {
        const st = await stat(item.path);
        if (st.isDirectory()) {
          roots.push(item);
        }
      } catch {
        /* root directory does not exist on this device */
      }
    }
    return roots;
  }

  private resolveRemoteFsPath(rawPath?: string): string {
    if (!rawPath || !rawPath.trim()) {
      return resolvePath(this.homeDir);
    }
    const trimmed = rawPath.trim();
    if (trimmed === "~") {
      return resolvePath(this.homeDir);
    }
    if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
      return resolvePath(join(this.homeDir, trimmed.slice(2)));
    }
    return resolvePath(trimmed);
  }

  private async handleFsList(
    session: ActiveRemoteDesktopSession,
    msg: Extract<RemoteDesktopInputMessage, { type: "fs_list" }>,
  ): Promise<void> {
    if (this.activeSession !== session || session.closing) return;
    const resolvedDir = this.resolveRemoteFsPath(msg.path);
    const parent = dirname(resolvedDir);
    const parentPath = parent !== resolvedDir ? parent : undefined;
    const roots = await this.resolveQuickRoots();

    if (this.activeSession !== session || session.closing) return;

    try {
      const dirents = await readdir(resolvedDir, { withFileTypes: true });
      if (this.activeSession !== session || session.closing) return;

      // For very large directories, pre-order dirents (dirs first, then name) before statting.
      const orderedDirents =
        dirents.length > REMOTE_DESKTOP_MAX_FS_ENTRIES * 2
          ? [...dirents]
              .sort((a, b) => {
                const aDir = a.isDirectory() ? 0 : 1;
                const bDir = b.isDirectory() ? 0 : 1;
                if (aDir !== bDir) return aDir - bDir;
                return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
              })
              .slice(0, REMOTE_DESKTOP_MAX_FS_ENTRIES + 100)
          : dirents;

      const entries: RemoteDesktopFsEntry[] = [];
      const batchSize = 64;
      for (let i = 0; i < orderedDirents.length; i += batchSize) {
        if (this.activeSession !== session || session.closing) return;
        const batch = orderedDirents.slice(i, i + batchSize);
        const batchResults = await Promise.all(
          batch.map(async (dirent): Promise<RemoteDesktopFsEntry | null> => {
            const entryPath = join(resolvedDir, dirent.name);
            try {
              const st = await stat(entryPath);
              const isDir = st.isDirectory();
              return {
                name: dirent.name,
                path: entryPath,
                isDir,
                size: isDir ? 0 : st.size,
                mtimeMs: Math.round(st.mtimeMs),
              };
            } catch {
              return null;
            }
          }),
        );
        for (const item of batchResults) {
          if (item) entries.push(item);
        }
      }

      if (this.activeSession !== session || session.closing) return;

      entries.sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
      });

      this.sendHostChannelMessage(session, {
        type: "fs_list_result",
        reqId: msg.reqId,
        path: resolvedDir,
        ...(parentPath ? { parentPath } : {}),
        roots,
        entries: entries.slice(0, REMOTE_DESKTOP_MAX_FS_ENTRIES),
      });
    } catch (err) {
      if (this.activeSession !== session || session.closing) return;
      const errMsg = err instanceof Error ? err.message : String(err);
      logDesktopDiagIfUnexpected("remote_desktop.fs_list", err, { path: resolvedDir });
      this.sendHostChannelMessage(session, {
        type: "fs_list_result",
        reqId: msg.reqId,
        path: resolvedDir,
        ...(parentPath ? { parentPath } : {}),
        roots,
        entries: [],
        error: `读取目录失败：${errMsg}`,
      });
    }
  }

  private handleFsDownloadStart(
    session: ActiveRemoteDesktopSession,
    msg: Extract<RemoteDesktopInputMessage, { type: "fs_download_start" }>,
  ): void {
    if (this.activeSession !== session || session.closing) return;
    const resolvedPath = this.resolveRemoteFsPath(msg.path);
    const fileName = basename(resolvedPath) || "download.bin";

    if (session.activeDownloads.has(msg.transferId)) {
      this.sendHostChannelMessage(session, {
        type: "fs_download_meta",
        transferId: msg.transferId,
        name: fileName,
        size: 0,
        error: "下载任务已存在",
      });
      return;
    }

    if (session.activeDownloads.size >= MAX_CONCURRENT_FS_DOWNLOADS) {
      this.sendHostChannelMessage(session, {
        type: "fs_download_meta",
        transferId: msg.transferId,
        name: fileName,
        size: 0,
        error: `同时最多下载 ${MAX_CONCURRENT_FS_DOWNLOADS} 个文件，请稍后重试`,
      });
      return;
    }

    const dlState = { cancelled: false };
    session.activeDownloads.set(msg.transferId, dlState);
    void this.streamFsDownload(session, msg.transferId, resolvedPath, fileName, dlState);
  }

  private async streamFsDownload(
    session: ActiveRemoteDesktopSession,
    transferId: string,
    resolvedPath: string,
    fileName: string,
    dlState: { cancelled: boolean },
  ): Promise<void> {
    let fd: FileHandle | null = null;
    try {
      const st = await stat(resolvedPath);
      if (dlState.cancelled || session.closing || this.activeSession !== session) return;

      if (!st.isFile()) {
        this.sendHostChannelMessage(session, {
          type: "fs_download_meta",
          transferId,
          name: fileName,
          size: 0,
          error: "仅支持下载普通文件",
        });
        return;
      }

      if (st.size > REMOTE_DESKTOP_MAX_FILE_BYTES) {
        this.sendHostChannelMessage(session, {
          type: "fs_download_meta",
          transferId,
          name: fileName,
          size: st.size,
          error: "文件大小超出限制（最大 50 MB）",
        });
        return;
      }

      const mime = guessMimeFromName(fileName);
      fd = await open(resolvedPath, "r");
      if (dlState.cancelled || session.closing || this.activeSession !== session) return;

      this.sendHostChannelMessage(session, {
        type: "fs_download_meta",
        transferId,
        name: fileName,
        size: st.size,
        mime,
      });

      const chunkBuf = Buffer.allocUnsafe(REMOTE_DESKTOP_FILE_CHUNK_BYTES);
      let index = 0;
      let totalBytes = 0;

      while (true) {
        if (dlState.cancelled || session.closing || this.activeSession !== session) {
          return;
        }
        const { bytesRead } = await fd.read(chunkBuf, 0, REMOTE_DESKTOP_FILE_CHUNK_BYTES, null);
        if (bytesRead <= 0) break;
        if (dlState.cancelled || session.closing || this.activeSession !== session) {
          return;
        }
        this.sendHostChannelMessage(session, {
          type: "fs_download_chunk",
          transferId,
          index,
          data: chunkBuf.subarray(0, bytesRead).toString("base64"),
        });
        index += 1;
        totalBytes += bytesRead;
        await new Promise<void>((r) => setTimeout(r, FS_DOWNLOAD_CHUNK_YIELD_MS));
      }

      if (dlState.cancelled || session.closing || this.activeSession !== session) {
        return;
      }
      this.sendHostChannelMessage(session, {
        type: "fs_download_end",
        transferId,
        totalBytes,
      });
    } catch (err) {
      if (!dlState.cancelled && !session.closing && this.activeSession === session) {
        const errMsg = err instanceof Error ? err.message : String(err);
        logDesktopDiagIfUnexpected("remote_desktop.fs_download", err, { transferId, path: resolvedPath });
        this.sendHostChannelMessage(session, {
          type: "fs_download_meta",
          transferId,
          name: fileName,
          size: 0,
          error: `读取文件失败：${errMsg}`,
        });
      }
    } finally {
      if (fd) {
        await fd.close().catch(() => {
          /* ignore */
        });
      }
      session.activeDownloads.delete(transferId);
    }
  }

  private handleFsDownloadCancel(session: ActiveRemoteDesktopSession, transferId: string): void {
    const dl = session.activeDownloads.get(transferId);
    if (dl) {
      dl.cancelled = true;
    }
  }

  private enqueueFileOp(session: ActiveRemoteDesktopSession, fn: () => Promise<void>): Promise<void> {
    const next = session.fileOpChain.then(fn, fn);
    session.fileOpChain = next.catch(() => {
      /* individual file transfer errors are already handled and reported via file_ack */
    });
    return next;
  }

  private async pickUniqueFinalPath(
    session: ActiveRemoteDesktopSession,
    dir: string,
    safeName: string,
  ): Promise<string> {
    const parsed = parsePath(safeName);
    const stem = parsed.name || "memento-transfer";
    const ext = parsed.ext || "";
    const reserved = new Set<string>();
    for (const transfer of session.activeTransfers.values()) {
      reserved.add(transfer.finalPath);
    }

    for (let idx = 0; idx < 10_000; idx++) {
      const candidateName = idx === 0 ? safeName : `${stem} (${idx})${ext}`;
      const candidatePath = join(dir, candidateName);
      if (reserved.has(candidatePath)) continue;
      try {
        await access(candidatePath);
      } catch {
        return candidatePath;
      }
    }
    return join(dir, `${stem} (${Date.now()})${ext}`);
  }

  private async cleanupTransferFile(transfer: ActiveFileTransfer): Promise<void> {
    try {
      await transfer.fd.close();
    } catch {
      /* ignore already-closed handle */
    }
    try {
      await unlink(transfer.tempPath);
    } catch {
      /* ignore missing temp part file */
    }
  }

  private async abortAllFileTransfers(session: ActiveRemoteDesktopSession): Promise<void> {
    const entries = [...session.activeTransfers.values()];
    session.activeTransfers.clear();
    for (const transfer of entries) {
      await this.cleanupTransferFile(transfer);
    }
  }

  private async handleFileStart(
    session: ActiveRemoteDesktopSession,
    msg: Extract<RemoteDesktopInputMessage, { type: "file_start" }>,
  ): Promise<void> {
    if (this.activeSession !== session || session.closing) return;
    if (session.activeTransfers.has(msg.transferId)) {
      this.sendHostChannelMessage(session, {
        type: "file_ack",
        transferId: msg.transferId,
        status: "error",
        error: "传输任务已存在",
      });
      return;
    }
    if (session.activeTransfers.size >= MAX_CONCURRENT_FILE_TRANSFERS) {
      this.sendHostChannelMessage(session, {
        type: "file_ack",
        transferId: msg.transferId,
        status: "error",
        error: `同时最多传输 ${MAX_CONCURRENT_FILE_TRANSFERS} 个文件，请稍后重试`,
      });
      return;
    }
    if (!Number.isFinite(msg.size) || msg.size < 0 || msg.size > REMOTE_DESKTOP_MAX_FILE_BYTES) {
      this.sendHostChannelMessage(session, {
        type: "file_ack",
        transferId: msg.transferId,
        status: "error",
        error: "文件大小超出限制（最大 50 MB）",
      });
      return;
    }

    const safeName = sanitizeRemoteDesktopFileName(msg.name);
    let fd: FileHandle | null = null;
    let tempPath = "";
    try {
      let destDir = this.downloadsDir;
      if (msg.targetDir) {
        const candidateDir = this.resolveRemoteFsPath(msg.targetDir);
        try {
          const st = await stat(candidateDir);
          if (st.isDirectory()) {
            await access(candidateDir, fsConstants.W_OK);
            destDir = candidateDir;
          }
        } catch {
          // Non-existent or non-writable targetDir falls back safely to default downloadsDir.
        }
      }
      if (destDir === this.downloadsDir) {
        await mkdir(this.downloadsDir, { recursive: true });
      }
      const finalPath = await this.pickUniqueFinalPath(session, destDir, safeName);
      tempPath = `${finalPath}.${msg.transferId}.part`;
      fd = await open(tempPath, "w");

      if (this.activeSession !== session || session.closing) {
        await fd.close().catch(() => {
          /* ignore */
        });
        await unlink(tempPath).catch(() => {
          /* ignore */
        });
        return;
      }

      session.activeTransfers.set(msg.transferId, {
        name: basename(finalPath),
        expectedSize: msg.size,
        receivedBytes: 0,
        lastAckBytes: 0,
        chunksSinceAck: 0,
        tempPath,
        finalPath,
        fd,
        nextIndex: 0,
      });

      this.sendHostChannelMessage(session, {
        type: "file_ack",
        transferId: msg.transferId,
        status: "ready",
        receivedBytes: 0,
      });
    } catch (err) {
      if (fd) {
        await fd.close().catch(() => {
          /* ignore */
        });
      }
      if (tempPath) {
        await unlink(tempPath).catch(() => {
          /* ignore */
        });
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      logDesktopDiagIfUnexpected("remote_desktop.file_start", err, { transferId: msg.transferId });
      this.sendHostChannelMessage(session, {
        type: "file_ack",
        transferId: msg.transferId,
        status: "error",
        error: `准备接收文件失败：${errMsg}`,
      });
    }
  }

  private async handleFileChunk(
    session: ActiveRemoteDesktopSession,
    msg: Extract<RemoteDesktopInputMessage, { type: "file_chunk" }>,
  ): Promise<void> {
    if (this.activeSession !== session || session.closing) return;
    const transfer = session.activeTransfers.get(msg.transferId);
    if (!transfer) {
      this.sendHostChannelMessage(session, {
        type: "file_ack",
        transferId: msg.transferId,
        status: "error",
        error: "未找到对应的文件传输任务",
      });
      return;
    }

    if (msg.index !== transfer.nextIndex) {
      session.activeTransfers.delete(msg.transferId);
      await this.cleanupTransferFile(transfer);
      this.sendHostChannelMessage(session, {
        type: "file_ack",
        transferId: msg.transferId,
        status: "error",
        error: `文件分片顺序异常（期望 ${transfer.nextIndex}，收到 ${msg.index}）`,
      });
      return;
    }

    const buf = Buffer.from(msg.data, "base64");
    if (transfer.receivedBytes + buf.length > REMOTE_DESKTOP_MAX_FILE_BYTES) {
      session.activeTransfers.delete(msg.transferId);
      await this.cleanupTransferFile(transfer);
      this.sendHostChannelMessage(session, {
        type: "file_ack",
        transferId: msg.transferId,
        status: "error",
        error: "文件大小超出限制（最大 50 MB）",
      });
      return;
    }

    try {
      await transfer.fd.write(buf);
      transfer.receivedBytes += buf.length;
      transfer.nextIndex += 1;
      transfer.chunksSinceAck += 1;

      if (
        transfer.chunksSinceAck >= FILE_PROGRESS_ACK_CHUNK_INTERVAL ||
        transfer.receivedBytes - transfer.lastAckBytes >= FILE_PROGRESS_ACK_BYTE_INTERVAL
      ) {
        transfer.chunksSinceAck = 0;
        transfer.lastAckBytes = transfer.receivedBytes;
        this.sendHostChannelMessage(session, {
          type: "file_ack",
          transferId: msg.transferId,
          status: "progress",
          receivedBytes: transfer.receivedBytes,
        });
      }
    } catch (err) {
      session.activeTransfers.delete(msg.transferId);
      await this.cleanupTransferFile(transfer);
      const errMsg = err instanceof Error ? err.message : String(err);
      logDesktopDiagIfUnexpected("remote_desktop.file_chunk", err, { transferId: msg.transferId });
      this.sendHostChannelMessage(session, {
        type: "file_ack",
        transferId: msg.transferId,
        status: "error",
        error: `写入文件失败：${errMsg}`,
      });
    }
  }

  private async handleFileEnd(
    session: ActiveRemoteDesktopSession,
    msg: Extract<RemoteDesktopInputMessage, { type: "file_end" }>,
  ): Promise<void> {
    if (this.activeSession !== session || session.closing) return;
    const transfer = session.activeTransfers.get(msg.transferId);
    if (!transfer) {
      this.sendHostChannelMessage(session, {
        type: "file_ack",
        transferId: msg.transferId,
        status: "error",
        error: "未找到对应的文件传输任务",
      });
      return;
    }
    session.activeTransfers.delete(msg.transferId);

    try {
      await transfer.fd.close();
      await rename(transfer.tempPath, transfer.finalPath);
      this.sendHostChannelMessage(session, {
        type: "file_ack",
        transferId: msg.transferId,
        status: "done",
        receivedBytes: transfer.receivedBytes,
        savedPath: transfer.finalPath,
      });
      this.sendHostChannelMessage(session, {
        type: "notice",
        level: "info",
        message: `已接收文件：${transfer.name}`,
      });
    } catch (err) {
      await this.cleanupTransferFile(transfer);
      const errMsg = err instanceof Error ? err.message : String(err);
      logDesktopDiagIfUnexpected("remote_desktop.file_end", err, { transferId: msg.transferId });
      this.sendHostChannelMessage(session, {
        type: "file_ack",
        transferId: msg.transferId,
        status: "error",
        error: `保存文件失败：${errMsg}`,
      });
    }
  }

  private async handleFileCancel(session: ActiveRemoteDesktopSession, transferId: string): Promise<void> {
    const transfer = session.activeTransfers.get(transferId);
    if (!transfer) return;
    session.activeTransfers.delete(transferId);
    await this.cleanupTransferFile(transfer);
  }

  private async createHiddenHostWindow(session: ActiveRemoteDesktopSession): Promise<BrowserWindow> {
    const hostWindow = this.createBrowserWindowFn({
      width: 320,
      height: 240,
      show: false,
      skipTaskbar: true,
      focusable: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        partition: REMOTE_HOST_SESSION_PARTITION,
        preload: this.preloadPath,
      },
    });
    const hostSession = (hostWindow.webContents as { session?: Electron.Session } | undefined)?.session;
    if (hostSession && typeof hostSession.setDisplayMediaRequestHandler === "function") {
      try {
        hostSession.setDisplayMediaRequestHandler((request, callback) => {
          void (async () => {
            try {
              const sources = await this.fetchScreenSourcesSafe();
              const expectedSourceId = session.sourceIdMap[session.activeDisplay.id];
              const matchedSource =
                (expectedSourceId ? sources.find((src) => src.id === expectedSourceId) : undefined) ??
                sources.find((src) => String(src.display_id ?? "").trim() === session.activeDisplay.id) ??
                sources[0];

              if (!matchedSource) {
                callback({});
                return;
              }

              const allowLoopbackAudio =
                Boolean(request?.audioRequested ?? true) &&
                (this.platform === "darwin" || this.platform === "win32");
              callback({
                video: matchedSource,
                ...(allowLoopbackAudio ? { audio: "loopback" as const } : {}),
              });
            } catch (err) {
              logDesktopDiagIfUnexpected("remote_desktop.display_media_handler", err);
              callback({});
            }
          })();
        });
      } catch (err) {
        logDesktopDiagIfUnexpected("remote_desktop.set_display_media_handler", err);
      }
    }
    hostWindow.once("closed", () => {
      if (this.activeSession === session && !session.closing) {
        void this.closeActiveSession("host_window_closed");
      }
    });
    await hostWindow.loadFile(join(this.staticDir, "remote-host.html"));
    try {
      if (
        typeof MessageChannelMain === "function" &&
        typeof hostWindow.webContents.postMessage === "function"
      ) {
        const { port1, port2 } = new MessageChannelMain();
        port1.start();
        session.videoPort = port1;
        hostWindow.webContents.postMessage(REMOTE_HOST_IPC_CHANNELS.videoPort, null, [port2]);
      }
    } catch (err) {
      session.videoPort = null;
      logDesktopDiagIfUnexpected("remote_desktop.init_video_port", err);
    }
    return hostWindow;
  }

  private computeHudBounds(display: RemoteDesktopDisplayInfo, hasExtraControls: boolean): {
    width: number;
    height: number;
    x: number;
    y: number;
  } {
    const width = hasExtraControls ? 430 : 350;
    const x = Math.round(display.x + (display.width - width) / 2);
    const y = Math.round(display.y + HUD_TOP_MARGIN);
    return { width, height: HUD_HEIGHT, x, y };
  }

  private async createSecurityHudWindow(session: ActiveRemoteDesktopSession): Promise<BrowserWindow> {
    const needsAccessibilityAction =
      this.platform === "darwin" && !session.permissions.accessibility && !session.viewOnly;
    const bounds = this.computeHudBounds(session.activeDisplay, session.viewOnly || needsAccessibilityAction);

    const hudWindow = this.createBrowserWindowFn({
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      focusable: false,
      skipTaskbar: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      hasShadow: false,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        preload: this.preloadPath,
      },
    });

    try {
      hudWindow.setAlwaysOnTop(true, "floating");
      hudWindow.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true });
    } catch (err) {
      logDesktopDiagIfUnexpected("remote_desktop.hud_window_level", err);
    }

    const theme = this.isDarkThemeFn() ? "dark" : "light";
    await hudWindow.loadFile(join(this.staticDir, "remote-hud.html"), {
      query: {
        viewer: session.viewerName,
        viewOnly: session.viewOnly ? "1" : "0",
        theme,
        state: "connecting",
        ...(needsAccessibilityAction ? { perm: "accessibility" } : {}),
      },
    });

    if (this.activeSession !== session || session.closing || hudWindow.isDestroyed()) {
      return hudWindow;
    }

    if (typeof hudWindow.showInactive === "function") {
      hudWindow.showInactive();
    } else {
      hudWindow.show();
    }
    this.pushHudState(session, "connecting", hudWindow);
    return hudWindow;
  }

  private repositionHudWindow(session: ActiveRemoteDesktopSession): void {
    const hud = session.hudWindow;
    if (!hud || hud.isDestroyed() || typeof hud.setBounds !== "function") return;
    const needsAccessibilityAction =
      this.platform === "darwin" && !session.permissions.accessibility && !session.viewOnly;
    const bounds = this.computeHudBounds(session.activeDisplay, session.viewOnly || needsAccessibilityAction);
    try {
      hud.setBounds(bounds);
    } catch (err) {
      logDesktopDiagIfUnexpected("remote_desktop.hud_reposition", err);
    }
  }

  private pushHudState(
    session: ActiveRemoteDesktopSession,
    connectionState: string,
    explicitHud?: BrowserWindow,
  ): void {
    const hud = explicitHud ?? session.hudWindow;
    if (!hud || hud.isDestroyed()) return;
    const needsAccessibilityAction =
      this.platform === "darwin" && !session.permissions.accessibility && !session.viewOnly;
    try {
      hud.webContents.send(REMOTE_HOST_IPC_CHANNELS.hudState, {
        viewer: session.viewerName,
        viewOnly: session.viewOnly,
        theme: this.isDarkThemeFn() ? "dark" : "light",
        connectionState,
        ...(needsAccessibilityAction ? { permissionAction: "accessibility" } : {}),
      });
    } catch (err) {
      logDesktopDiagIfUnexpected("remote_desktop.hud_state_send", err);
    }
  }

  private waitForOfferAnswer(session: ActiveRemoteDesktopSession): Promise<OfferAnswerPayload> {
    return new Promise<OfferAnswerPayload>((resolve) => {
      const timer = setTimeout(() => {
        if (session.pendingOffer) {
          session.pendingOffer = null;
        }
        resolve({ ok: false, error: "被控端 WebRTC 推屏初始化超时" });
      }, this.offerTimeoutMs);
      timer.unref?.();
      session.pendingOffer = {
        sessionId: session.sessionId,
        resolve,
        timer,
      };
    });
  }

  private sendToHostWindow(session: ActiveRemoteDesktopSession, command: Record<string, unknown>): void {
    const win = session.hostWindow;
    if (!win || win.isDestroyed()) return;
    try {
      win.webContents.send(REMOTE_HOST_IPC_CHANNELS.command, command);
    } catch (err) {
      logDesktopDiagIfUnexpected("remote_desktop.send_host_command", err, { type: command.type });
    }
  }

  private sendHostChannelMessage(session: ActiveRemoteDesktopSession, message: RemoteDesktopHostMessage): void {
    this.sendToHostWindow(session, {
      type: "send_host_message",
      sessionId: session.sessionId,
      message,
    });
  }

  private destroyWindowSafely(win: BrowserWindow): void {
    try {
      if (!win.isDestroyed()) {
        win.destroy();
      }
    } catch (err) {
      logDesktopDiagIfUnexpected("remote_desktop.destroy_window", err);
    }
  }

  private async replyToDaemon(reqId: string, payload: Record<string, unknown>): Promise<void> {
    if (!reqId) return;
    try {
      await this.daemon.call("POST", "/remote-desktop/reply", { req_id: reqId, payload }, 10_000);
    } catch (err) {
      logDesktopDiagIfUnexpected("remote_desktop.reply", err, { reqId });
    }
  }

  private async emitToDaemon(event: Record<string, unknown>): Promise<void> {
    try {
      await this.daemon.call("POST", "/remote-desktop/emit", event, 10_000);
    } catch (err) {
      logDesktopDiagIfUnexpected("remote_desktop.emit", err, { type: event.type });
    }
  }

  private isFromHostWindow(event: IpcMainEvent): boolean {
    const win = this.activeSession?.hostWindow;
    return Boolean(win && !win.isDestroyed() && event.sender === win.webContents);
  }

  private isFromHudWindow(event: IpcMainEvent): boolean {
    const win = this.activeSession?.hudWindow;
    return Boolean(win && !win.isDestroyed() && event.sender === win.webContents);
  }

  private readonly onHostAnswer = (event: IpcMainEvent, raw: unknown): void => {
    if (!this.isFromHostWindow(event)) return;
    const session = this.activeSession;
    if (!session || !session.pendingOffer) return;
    const rec = asRecord(raw);
    if (!rec) return;
    const sessionId = readString(rec, "sessionId");
    if (sessionId && sessionId !== session.sessionId) return;
    const payload = asRecord(rec.payload) ?? {};
    const pending = session.pendingOffer;
    session.pendingOffer = null;
    clearTimeout(pending.timer);
    pending.resolve({
      ok: Boolean(payload.ok),
      ...(typeof payload.sdp === "string" ? { sdp: payload.sdp } : {}),
      ...(typeof payload.type === "string" ? { type: payload.type } : {}),
      ...(typeof payload.error === "string" ? { error: payload.error } : {}),
      ...(typeof payload.audio === "boolean" ? { audio: payload.audio } : {}),
      ...(typeof payload.audioDegraded === "boolean" ? { audioDegraded: payload.audioDegraded } : {}),
    });
  };

  private readonly onHostIce = (event: IpcMainEvent, raw: unknown): void => {
    if (!this.isFromHostWindow(event)) return;
    const session = this.activeSession;
    if (!session || session.closing) return;
    const rec = asRecord(raw);
    if (!rec) return;
    const sessionId = readString(rec, "sessionId");
    if (sessionId && sessionId !== session.sessionId) return;
    if (!rec.candidate) return;
    void this.emitToDaemon({
      type: "rd_ice",
      session_id: session.sessionId,
      candidate: rec.candidate,
    });
  };

  private readonly onHostInput = (event: IpcMainEvent, raw: unknown): void => {
    if (!this.isFromHostWindow(event)) return;
    const session = this.activeSession;
    if (!session || session.closing) return;
    const rec = asRecord(raw);
    if (!rec) return;
    const sessionId = readString(rec, "sessionId");
    if (sessionId && sessionId !== session.sessionId) return;
    const parsed = parseRemoteDesktopInputMessage(rec.rawMessage);
    if (!parsed) return;
    void this.dispatchControlMessage(session, parsed, { fromHostWindow: true });
  };

  private async canUseNativeFastConnect(session: ActiveRemoteDesktopSession): Promise<boolean> {
    if (process.env.VITEST && !this.customNativeCaptureProvided) {
      return false;
    }
    if (this.cachedFastConnectProbe !== null) {
      return this.cachedFastConnectProbe;
    }
    try {
      const controller = session.nativeCapture ?? this.createNativeCaptureFn();
      session.nativeCapture = controller;
      const probe = await controller.probe();
      this.cachedFastConnectProbe = Boolean(probe.available && probe.codecs.length > 0);
      return this.cachedFastConnectProbe;
    } catch {
      return false;
    }
  }

  private resolveNativeVideoBounds(session: ActiveRemoteDesktopSession): {
    width: number;
    height: number;
    sourceWidth: number;
    sourceHeight: number;
    fps: number;
    minBitrateKbps: number;
    maxBitrateKbps: number;
    initialBitrateKbps: number;
  } {
    const preset = REMOTE_DESKTOP_QUALITY_PRESETS[session.quality];
    const isTurn = session.transportMode === "turn";
    const presetNativeMaxW =
      !isTurn && session.quality === "auto"
        ? Math.max(preset.maxWidth, P2P_NATIVE_AUTO_MAX_WIDTH)
        : preset.maxWidth;
    const presetNativeMaxH =
      !isTurn && session.quality === "auto"
        ? Math.max(preset.maxHeight, P2P_NATIVE_AUTO_MAX_HEIGHT)
        : preset.maxHeight;
    const enforceViewerCap = session.quality !== "ultra";
    const maxWidthCap = Math.min(
      presetNativeMaxW,
      enforceViewerCap ? (session.nativeViewerMaxWidth ?? presetNativeMaxW) : presetNativeMaxW,
      isTurn ? TURN_TARGET_MAX_WIDTH : presetNativeMaxW,
    );
    const maxHeightCap = Math.min(
      presetNativeMaxH,
      enforceViewerCap ? (session.nativeViewerMaxHeight ?? presetNativeMaxH) : presetNativeMaxH,
      isTurn ? TURN_TARGET_MAX_HEIGHT : presetNativeMaxH,
    );

    const display = session.activeDisplay;
    const scaleFactor =
      typeof display.scaleFactor === "number" && Number.isFinite(display.scaleFactor) && display.scaleFactor > 0
        ? display.scaleFactor
        : 1;
    const physW = Math.max(2, Math.round(display.width * scaleFactor));
    const physH = Math.max(2, Math.round(display.height * scaleFactor));
    const scale = Math.min(1, maxWidthCap / physW, maxHeightCap / physH);
    const width = toEvenDimension(physW * scale, maxWidthCap);
    const height = toEvenDimension(physH * scale, maxHeightCap);

    const baseFps = Math.max(
      5,
      Math.min(60, Math.min(session.nativeCustomMaxFps ?? preset.maxFps, session.nativeViewerMaxFps ?? 60)),
    );
    const fps =
      session.nativeFpsStressActive && session.quality === "auto" && session.nativeCustomMaxFps === null
        ? Math.min(baseFps, 30)
        : baseFps;

    let minBitrateKbps: number;
    let maxBitrateKbps: number;
    let initialBitrateKbps: number;
    if (isTurn) {
      minBitrateKbps = TURN_AUTO_MIN_BITRATE_KBPS;
      const presetCap = Math.min(preset.maxBitrateKbps, TURN_AUTO_MAX_BITRATE_KBPS);
      maxBitrateKbps =
        session.nativeCustomMaxBitrateKbps !== null
          ? Math.max(minBitrateKbps, Math.min(TURN_AUTO_MAX_BITRATE_KBPS, session.nativeCustomMaxBitrateKbps))
          : presetCap;
      initialBitrateKbps = Math.max(
        minBitrateKbps,
        Math.min(maxBitrateKbps, session.quality === "auto" ? TURN_AUTO_INITIAL_BITRATE_KBPS : preset.startBitrateKbps),
      );
    } else {
      minBitrateKbps = session.quality === "auto" ? P2P_AUTO_MIN_BITRATE_KBPS : Math.max(600, preset.minBitrateKbps);
      maxBitrateKbps =
        session.nativeCustomMaxBitrateKbps ??
        (session.quality === "auto" ? P2P_AUTO_MAX_BITRATE_KBPS : preset.maxBitrateKbps);
      maxBitrateKbps = Math.max(minBitrateKbps, maxBitrateKbps);
      initialBitrateKbps = Math.max(
        minBitrateKbps,
        Math.min(maxBitrateKbps, session.quality === "auto" ? P2P_AUTO_INITIAL_BITRATE_KBPS : preset.startBitrateKbps),
      );
    }

    return {
      width,
      height,
      sourceWidth: physW,
      sourceHeight: physH,
      fps,
      minBitrateKbps,
      maxBitrateKbps,
      initialBitrateKbps,
    };
  }

  private reconfigureNativeCapture(session: ActiveRemoteDesktopSession): void {
    if (!session.nativeVideoActive || !session.nativeCapture || session.closing) return;
    const target = this.resolveNativeVideoBounds(session);
    const nextBitrate = Math.max(
      target.minBitrateKbps,
      Math.min(target.maxBitrateKbps, session.nativeBitrateKbps || target.initialBitrateKbps),
    );
    session.nativeWidth = target.width;
    session.nativeHeight = target.height;
    session.nativeFps = target.fps;
    session.nativeBitrateKbps = nextBitrate;
    session.nativeFpsStressStrikes = 0;
    session.nativeModerateCongestionStrikes = 0;
    const supportsCursorSuppression =
      this.platform === "win32" || this.platform === "darwin" || this.platform === "linux";
    session.nativeCapture.reconfigure({
      displayId: session.activeDisplay.id,
      x: session.activeDisplay.x,
      y: session.activeDisplay.y,
      width: target.width,
      height: target.height,
      sourceWidth: target.sourceWidth,
      sourceHeight: target.sourceHeight,
      fps: target.fps,
      bitrateKbps: nextBitrate,
      ...(supportsCursorSuppression ? { hideCursor: session.nativeHideHostCursor } : {}),
    });
    if (session.nativeVideoCodec) {
      this.sendHostChannelMessage(session, {
        type: "native_video_state",
        active: true,
        codec: session.nativeVideoCodec,
        encoder: session.nativeEncoderName || undefined,
        width: target.width,
        height: target.height,
        fps: target.fps,
        cursorEmbedded: !(supportsCursorSuppression && session.nativeHideHostCursor),
      });
    }
  }

  private forwardNativeVideoFrame(session: ActiveRemoteDesktopSession, frame: NativeCaptureFrame): void {
    if (this.activeSession !== session || session.closing || !session.nativeVideoActive) return;
    const hostWin = session.hostWindow;
    if (!hostWin || hostWin.isDestroyed()) return;

    if (session.awaitingNativeKeyframe) {
      if (!frame.isKeyFrame) {
        return;
      }
      session.awaitingNativeKeyframe = false;
      session.nativeKeyframeRequested = false;
    }

    if (session.nativeInFlightFrames > NATIVE_MAX_INFLIGHT_IPC_FRAMES) {
      if (!frame.isKeyFrame) {
        session.awaitingNativeKeyframe = true;
        session.nativeKeyframeRequested = false;
        session.nativeIpcDropCount += 1;
        return;
      }
    }

    session.nativeInFlightFrames += 1;
    const packet = {
      sessionId: session.sessionId,
      codec: frame.codec,
      isKeyFrame: frame.isKeyFrame,
      width: frame.width,
      height: frame.height,
      frameId: frame.frameId,
      timestampUs: frame.timestampUs,
      encodeMs: frame.encodeMs,
      payload: frame.payload,
    };
    try {
      if (session.videoPort) {
        session.videoPort.postMessage(packet);
      } else {
        hostWin.webContents.send(REMOTE_HOST_IPC_CHANNELS.videoFrame, packet);
      }
    } catch (err) {
      session.nativeInFlightFrames = Math.max(0, session.nativeInFlightFrames - 1);
      logDesktopDiagIfUnexpected("remote_desktop.send_native_video_frame", err);
    }
  }

  private async handleNativeVideoHello(
    session: ActiveRemoteDesktopSession,
    msg: Extract<RemoteDesktopInputMessage, { type: "native_video_hello" }>,
  ): Promise<void> {
    if (this.activeSession !== session || session.closing) return;
    const supportsCursorSuppression =
      this.platform === "win32" || this.platform === "darwin" || this.platform === "linux";
    session.nativeViewerMaxWidth = msg.maxWidth ?? null;
    session.nativeViewerMaxHeight = msg.maxHeight ?? null;
    session.nativeViewerMaxFps = msg.maxFps ?? null;
    session.nativeHideHostCursor = Boolean(msg.hideHostCursor && supportsCursorSuppression && !session.viewOnly);

    if (msg.codecs.length === 0) {
      this.sendToHostWindow(session, {
        type: "native_video_mode",
        sessionId: session.sessionId,
        active: false,
        reason: "no_client_codecs",
      });
      this.sendHostChannelMessage(session, {
        type: "native_video_state",
        active: false,
        reason: "no_client_codecs",
      });
      return;
    }

    if (session.nativeVideoActive && session.nativeVideoCodec && msg.codecs.includes(session.nativeVideoCodec)) {
      this.reconfigureNativeCapture(session);
      this.sendToHostWindow(session, {
        type: "native_video_mode",
        sessionId: session.sessionId,
        active: true,
        codec: session.nativeVideoCodec,
        encoder: session.nativeEncoderName,
        width: session.nativeWidth,
        height: session.nativeHeight,
        fps: session.nativeFps,
        bitrateKbps: session.nativeBitrateKbps,
      });
      return;
    }

    if (session.nativeVideoStarting) return;
    session.nativeVideoStarting = true;

    const controller = session.nativeCapture ?? this.createNativeCaptureFn();
    session.nativeCapture = controller;

    try {
      const probe = await controller.probe();
      if (this.activeSession !== session || session.closing) {
        session.nativeVideoStarting = false;
        return;
      }

      if (!probe.available || probe.codecs.length === 0) {
        session.nativeVideoStarting = false;
        const reason = probe.reason || "native_capture_unavailable";
        this.sendToHostWindow(session, {
          type: "native_video_mode",
          sessionId: session.sessionId,
          active: false,
          reason,
        });
        this.sendHostChannelMessage(session, {
          type: "native_video_state",
          active: false,
          reason,
        });
        return;
      }

      const selectedCodec = msg.codecs.find((c) => probe.codecs.includes(c));
      if (!selectedCodec) {
        session.nativeVideoStarting = false;
        this.sendToHostWindow(session, {
          type: "native_video_mode",
          sessionId: session.sessionId,
          active: false,
          reason: "no_matching_native_codec",
        });
        this.sendHostChannelMessage(session, {
          type: "native_video_state",
          active: false,
          reason: "no_matching_native_codec",
        });
        return;
      }

      const target = this.resolveNativeVideoBounds(session);
      session.nativeInFlightFrames = 0;
      session.awaitingNativeKeyframe = false;
      session.nativeKeyframeRequested = false;
      session.nativeDroppedAckCount = 0;
      session.nativeFpsStressStrikes = 0;
      session.nativeModerateCongestionStrikes = 0;
      session.nativeBitrateKbps = target.initialBitrateKbps;

      const readyInfo = await controller.start({
        displayId: session.activeDisplay.id,
        x: session.activeDisplay.x,
        y: session.activeDisplay.y,
        width: target.width,
        height: target.height,
        sourceWidth: target.sourceWidth,
        sourceHeight: target.sourceHeight,
        fps: target.fps,
        bitrateKbps: target.initialBitrateKbps,
        codec: selectedCodec,
        ...(supportsCursorSuppression ? { hideCursor: session.nativeHideHostCursor } : {}),
        onFrame: (frame) => {
          this.forwardNativeVideoFrame(session, frame);
        },
        onError: (reason) => {
          if (this.activeSession !== session || session.closing) return;
          if (!session.nativeVideoActive) return;
          void this.deactivateNativeVideo(session, reason);
        },
      });

      if (this.activeSession !== session || session.closing) {
        session.nativeVideoStarting = false;
        await Promise.resolve(controller.stop()).catch(() => {
          /* ignore */
        });
        return;
      }

      session.nativeVideoStarting = false;
      session.nativeVideoActive = true;
      session.nativeVideoCodec = readyInfo.codec;
      session.nativeEncoderName = readyInfo.encoder;
      session.nativeWidth = readyInfo.width;
      session.nativeHeight = readyInfo.height;
      session.nativeFps = readyInfo.fps;

      this.log(
        `Remote desktop native GPU pipeline active: ${session.sessionId} (codec=${readyInfo.codec}, encoder=${readyInfo.encoder}, ${readyInfo.width}x${readyInfo.height}@${readyInfo.fps}fps, ${session.nativeBitrateKbps}kbps)`,
      );

      this.sendToHostWindow(session, {
        type: "native_video_mode",
        sessionId: session.sessionId,
        active: true,
        codec: readyInfo.codec,
        encoder: readyInfo.encoder,
        width: readyInfo.width,
        height: readyInfo.height,
        fps: readyInfo.fps,
        bitrateKbps: session.nativeBitrateKbps,
      });

      this.sendHostChannelMessage(session, {
        type: "native_video_state",
        active: true,
        codec: readyInfo.codec,
        encoder: readyInfo.encoder,
        width: readyInfo.width,
        height: readyInfo.height,
        fps: readyInfo.fps,
        cursorEmbedded: !(supportsCursorSuppression && session.nativeHideHostCursor),
      });
    } catch (err) {
      session.nativeVideoStarting = false;
      session.nativeVideoActive = false;
      const reason = err instanceof Error ? err.message : String(err);
      logDesktopDiagIfUnexpected("remote_desktop.native_video_start", err, { sessionId: session.sessionId });
      if (this.activeSession === session && !session.closing) {
        await Promise.resolve(controller.stop()).catch(() => {
          /* ignore */
        });
        if (session.nativeCapture === controller) {
          session.nativeCapture = null;
        }
        this.sendToHostWindow(session, {
          type: "native_video_mode",
          sessionId: session.sessionId,
          active: false,
          reason,
        });
        this.sendHostChannelMessage(session, {
          type: "native_video_state",
          active: false,
          reason,
        });
      }
    }
  }

  private resolveEffectiveNativeMaxBitrateKbps(session: ActiveRemoteDesktopSession, boundsMaxKbps: number): number {
    if (session.transportMode !== "p2p" || session.quality !== "auto" || session.nativeCustomMaxBitrateKbps !== null) {
      return boundsMaxKbps;
    }
    if (session.lastNativeRttMs > 45) {
      return Math.min(boundsMaxKbps, P2P_HIGH_RTT_AUTO_MAX_BITRATE_KBPS);
    }
    if (session.lastNativeRttMs > 8) {
      return Math.min(boundsMaxKbps, P2P_WAN_AUTO_MAX_BITRATE_KBPS);
    }
    return boundsMaxKbps;
  }

  private logNativePerfSummary(session: ActiveRemoteDesktopSession, phase: "periodic" | "summary"): void {
    const enc = session.lastNativeEncodeMs !== null ? `${session.lastNativeEncodeMs.toFixed(1)}ms` : "--";
    const dec = session.lastDecodeMs !== null ? `${session.lastDecodeMs.toFixed(1)}ms` : "--";
    const rFps = session.lastRenderFps !== null ? String(session.lastRenderFps) : "--";
    const bufKb = Math.round(session.lastNativeBufferedBytes / 1024);
    const label = phase === "summary" ? "Remote desktop perf summary" : "Remote desktop perf";
    const rafStr = session.lastClientRafHz !== null ? `, raf=${session.lastClientRafHz}Hz` : "";
    const burstStr = session.lastClientMaxBurst !== null ? `, burst=${session.lastClientMaxBurst}` : "";
    const hGapStr = session.lastHostMaxGapMs !== null ? `, hGap=${session.lastHostMaxGapMs}ms` : "";
    const rxGapStr = session.lastClientRxGapMs !== null ? `, rxGap=${session.lastClientRxGapMs}ms` : "";
    const rafGapStr = session.lastClientRafGapMs !== null ? `, rafGap=${session.lastClientRafGapMs}ms` : "";
    this.log(
      `${label}: ${session.sessionId} (transport=${session.transportMode}, rtt=${session.lastNativeRttMs}ms, hostFps=${session.lastNativeHostFps}, renderFps=${rFps}${rafStr}${burstStr}${hGapStr}${rxGapStr}${rafGapStr}, target=${session.nativeWidth}x${session.nativeHeight}@${session.nativeFps}fps, bitrate=${session.nativeBitrateKbps}kbps/wire=${session.lastNativeWireBitrateKbps}kbps, enc=${enc}, dec=${dec}, q=${session.lastDecodeQueueSize}, buf=${bufKb}KB, hardDrops=${session.nativeHardDropCount}, ipcDrops=${session.nativeIpcDropCount}, cDrops=${session.nativeDroppedAckCount}, coal=${session.nativeCoalescedAckCount})`,
    );
  }

  private handleNativeVideoAck(
    session: ActiveRemoteDesktopSession,
    msg: Extract<RemoteDesktopInputMessage, { type: "native_video_ack" }>,
  ): void {
    if (!session.nativeVideoActive || !session.nativeCapture || session.closing) return;
    const bounds = this.resolveNativeVideoBounds(session);
    const effectiveMaxBitrateKbps = this.resolveEffectiveNativeMaxBitrateKbps(session, bounds.maxBitrateKbps);
    const now = Date.now();
    const droppedNow = msg.droppedFrames ?? session.nativeDroppedAckCount;
    const hasNewDrops = droppedNow > session.nativeDroppedAckCount;
    session.nativeDroppedAckCount = droppedNow;
    if (msg.coalescedFrames !== undefined) {
      session.nativeCoalescedAckCount = msg.coalescedFrames;
    }
    if (msg.rafHz !== undefined) {
      session.lastClientRafHz = msg.rafHz;
    }
    if (msg.maxBurst !== undefined) {
      session.lastClientMaxBurst = msg.maxBurst;
    }
    if (msg.rxGapMs !== undefined) {
      session.lastClientRxGapMs = msg.rxGapMs;
    }
    if (msg.rafGapMs !== undefined) {
      session.lastClientRafGapMs = msg.rafGapMs;
    }
    session.lastRenderFps = msg.renderFps;
    session.lastDecodeMs = msg.decodeMs;
    session.lastDecodeQueueSize = msg.queueSize;

    const isTurn = session.transportMode === "turn";
    const severeQueueLimit = isTurn ? 6 : 8;
    const severeDecodeLimitMs = isTurn ? 40 : 45;
    let nextBitrate = session.nativeBitrateKbps || bounds.initialBitrateKbps;
    const severeCongestion = msg.queueSize >= severeQueueLimit || msg.decodeMs > severeDecodeLimitMs;
    const moderateCongestion = !severeCongestion && (msg.queueSize >= 3 || msg.decodeMs > 24 || hasNewDrops);

    if (severeCongestion) {
      session.nativeModerateCongestionStrikes = 0;
      if (now - session.nativeLastBitrateAdjustAt >= 300) {
        nextBitrate = Math.max(bounds.minBitrateKbps, Math.round(nextBitrate * 0.7));
      }
    } else if (moderateCongestion) {
      session.nativeModerateCongestionStrikes += 1;
      const requiredModerateStrikes = isTurn ? 1 : 2;
      const moderateFactor = isTurn ? 0.85 : 0.88;
      if (
        session.nativeModerateCongestionStrikes >= requiredModerateStrikes &&
        now - session.nativeLastBitrateAdjustAt >= 600
      ) {
        nextBitrate = Math.max(bounds.minBitrateKbps, Math.round(nextBitrate * moderateFactor));
        session.nativeModerateCongestionStrikes = 0;
      }
    } else {
      session.nativeModerateCongestionStrikes = 0;
      const sctpClearForRamp = session.lastNativeBufferedBytes < (isTurn ? 128 * 1024 : 256 * 1024);
      if (
        session.quality === "auto" &&
        session.nativeCustomMaxBitrateKbps === null &&
        sctpClearForRamp &&
        msg.queueSize <= 1 &&
        msg.decodeMs < 12 &&
        now - session.nativeLastBitrateAdjustAt >= 1500
      ) {
        const step = isTurn
          ? 250
          : session.lastNativeRttMs > 45
            ? 1000
            : session.lastNativeRttMs > 8
              ? 1500
              : 3000;
        nextBitrate = Math.min(effectiveMaxBitrateKbps, nextBitrate + step);
      }
    }

    nextBitrate = Math.max(bounds.minBitrateKbps, Math.min(effectiveMaxBitrateKbps, nextBitrate));
    if (nextBitrate !== session.nativeBitrateKbps) {
      session.nativeBitrateKbps = nextBitrate;
      session.nativeLastBitrateAdjustAt = now;
      session.nativeCapture.setBitrate(nextBitrate);
    }

    // Dynamic FPS adaptation under sustained decoder/WAN stress (60fps -> 30fps doubles bits per frame!).
    // On P2P LAN/direct links, require sustained consecutive stressed ACKs so normal 4K scrolling stays locked at 60fps.
    if (session.quality === "auto" && session.nativeCustomMaxFps === null) {
      const stressQueueLimit = isTurn ? 4 : 8;
      const stressDecodeLimitMs = isTurn ? 28 : 45;
      const requiredStressStrikes = isTurn ? 2 : 3;
      const isStressedAck = msg.queueSize >= stressQueueLimit || msg.decodeMs > stressDecodeLimitMs;

      if (isStressedAck) {
        session.nativeFpsStressStrikes += 1;
        if (
          session.nativeFpsStressStrikes >= requiredStressStrikes &&
          !session.nativeFpsStressActive &&
          now - session.nativeLastFpsAdjustAt >= 4000
        ) {
          session.nativeFpsStressActive = true;
          session.nativeLastFpsAdjustAt = now;
          this.log(
            `Remote desktop native FPS stepped down 60->30fps: ${session.sessionId} (transport=${session.transportMode}, queue=${msg.queueSize}, decodeMs=${msg.decodeMs})`,
          );
          this.reconfigureNativeCapture(session);
        }
      } else {
        session.nativeFpsStressStrikes = 0;
        if (
          msg.queueSize <= 1 &&
          msg.decodeMs < 14 &&
          session.nativeFpsStressActive &&
          now - session.nativeLastFpsAdjustAt >= 6000
        ) {
          session.nativeFpsStressActive = false;
          session.nativeLastFpsAdjustAt = now;
          this.log(
            `Remote desktop native FPS restored 30->60fps: ${session.sessionId} (transport=${session.transportMode}, queue=${msg.queueSize}, decodeMs=${msg.decodeMs})`,
          );
          this.reconfigureNativeCapture(session);
        }
      }
    } else {
      session.nativeFpsStressStrikes = 0;
    }
  }

  private async deactivateNativeVideo(session: ActiveRemoteDesktopSession, reason: string): Promise<void> {
    const wasActive = session.nativeVideoActive || session.nativeVideoStarting || session.nativeCapture !== null;
    session.nativeVideoActive = false;
    session.nativeVideoStarting = false;
    session.nativeInFlightFrames = 0;
    session.awaitingNativeKeyframe = false;
    session.nativeKeyframeRequested = false;
    session.nativeFpsStressStrikes = 0;
    session.nativeModerateCongestionStrikes = 0;

    const controller = session.nativeCapture;
    session.nativeCapture = null;
    if (controller) {
      try {
        await Promise.resolve(controller.stop());
      } catch (err) {
        logDesktopDiagIfUnexpected("remote_desktop.native_video_stop", err);
      }
    }

    if (!wasActive || this.activeSession !== session || session.closing) return;

    this.log(`Remote desktop native GPU pipeline fallback to WebRTC: ${session.sessionId} (reason=${reason})`);

    this.sendToHostWindow(session, {
      type: "native_video_mode",
      sessionId: session.sessionId,
      active: false,
      reason,
    });

    this.sendHostChannelMessage(session, {
      type: "native_video_state",
      active: false,
      reason,
    });
  }

  private readonly onHostVideoFeedback = (event: IpcMainEvent, raw: unknown): void => {
    if (!this.isFromHostWindow(event)) return;
    const session = this.activeSession;
    if (!session || session.closing) return;
    const rec = asRecord(raw);
    if (!rec) return;
    const sessionId = readString(rec, "sessionId");
    if (sessionId && sessionId !== session.sessionId) return;
    const type = readString(rec, "type");
    if (!type) return;

    if (type === "frame_sent") {
      session.nativeInFlightFrames = Math.max(0, session.nativeInFlightFrames - 1);
      if (
        session.nativeInFlightFrames === 0 &&
        session.awaitingNativeKeyframe &&
        !session.nativeKeyframeRequested &&
        session.nativeVideoActive &&
        session.nativeCapture
      ) {
        session.nativeKeyframeRequested = true;
        session.nativeCapture.requestKeyframe();
      }
      return;
    }

    if (type === "bitrate") {
      if (!session.nativeVideoActive || !session.nativeCapture) return;
      const requested = readOptionalFiniteNumber(rec.bitrateKbps);
      if (requested === undefined) return;
      const bounds = this.resolveNativeVideoBounds(session);
      const clamped = Math.max(bounds.minBitrateKbps, Math.min(bounds.maxBitrateKbps, Math.round(requested)));
      if (clamped !== session.nativeBitrateKbps) {
        session.nativeBitrateKbps = clamped;
        session.nativeLastBitrateAdjustAt = Date.now();
        session.nativeCapture.setBitrate(clamped);
      }
      return;
    }

    if (type === "keyframe") {
      if (session.nativeVideoActive && session.nativeCapture) {
        session.nativeKeyframeRequested = true;
        session.nativeCapture.requestKeyframe();
      }
      return;
    }

    if (type === "transport_mode") {
      const nextMode = rec.transportMode === "turn" ? "turn" : "p2p";
      if (nextMode === session.transportMode) return;
      session.transportMode = nextMode;
      if (session.nativeVideoActive && session.nativeCapture) {
        const bounds = this.resolveNativeVideoBounds(session);
        const clampedBitrate = Math.max(
          bounds.minBitrateKbps,
          Math.min(bounds.maxBitrateKbps, nextMode === "turn" ? Math.min(session.nativeBitrateKbps, TURN_AUTO_INITIAL_BITRATE_KBPS) : session.nativeBitrateKbps),
        );
        const resChanged = bounds.width !== session.nativeWidth || bounds.height !== session.nativeHeight;
        session.nativeBitrateKbps = clampedBitrate;
        session.nativeLastBitrateAdjustAt = Date.now();
        if (resChanged) {
          this.reconfigureNativeCapture(session);
        } else {
          session.nativeCapture.setBitrate(clampedBitrate);
        }
      }
      return;
    }

    if (type === "telemetry_sample") {
      const rtt = readOptionalFiniteNumber(rec.rttMs);
      const buf = readOptionalFiniteNumber(rec.bufferedBytes);
      const hostFps = readOptionalFiniteNumber(rec.hostFps);
      const wireKbps = readOptionalFiniteNumber(rec.bitrateKbps);
      const encMs = readOptionalFiniteNumber(rec.encodeMs);
      const hardDrops = readOptionalFiniteNumber(rec.hardDrops);
      const hostMaxGapMs = readOptionalFiniteNumber(rec.hostMaxGapMs);
      if (rtt !== undefined && rtt >= 0) session.lastNativeRttMs = Math.round(rtt);
      if (buf !== undefined && buf >= 0) session.lastNativeBufferedBytes = Math.round(buf);
      if (hostFps !== undefined && hostFps >= 0) session.lastNativeHostFps = Math.round(hostFps);
      if (wireKbps !== undefined && wireKbps >= 0) session.lastNativeWireBitrateKbps = Math.round(wireKbps);
      if (encMs !== undefined && encMs >= 0) session.lastNativeEncodeMs = encMs;
      if (hardDrops !== undefined && hardDrops >= 0) session.nativeHardDropCount = Math.round(hardDrops);
      if (hostMaxGapMs !== undefined && hostMaxGapMs >= 0) session.lastHostMaxGapMs = Math.round(hostMaxGapMs);
      const now = Date.now();
      if (session.nativeVideoActive && now - session.lastPerfLogAt >= NATIVE_PERF_LOG_INTERVAL_MS) {
        session.lastPerfLogAt = now;
        this.logNativePerfSummary(session, "periodic");
      }
      return;
    }

    if (type === "network_stress") {
      if (!session.nativeVideoActive || !session.nativeCapture) return;
      if (session.quality !== "auto" || session.nativeCustomMaxFps !== null) return;
      const stressed = rec.stressed === true;
      const rttInflationMs = readOptionalFiniteNumber(rec.rttInflationMs) ?? 0;
      const now = Date.now();
      if (stressed) {
        session.nativeNetworkStressStrikes += 1;
        // Never halve 60->30fps for a single transient IDR buffer spike with 0ms RTT inflation!
        // Require real RTT congestion (>=60ms on TURN, >=80ms on P2P) or sustained multi-tick TURN saturation.
        const allowFpsStepDown =
          session.transportMode === "turn"
            ? rttInflationMs >= 60 || session.nativeNetworkStressStrikes >= 3
            : rttInflationMs >= 80 && session.nativeNetworkStressStrikes >= 2;
        if (allowFpsStepDown && !session.nativeFpsStressActive && now - session.nativeLastFpsAdjustAt >= 4000) {
          session.nativeFpsStressActive = true;
          session.nativeLastFpsAdjustAt = now;
          this.log(
            `Remote desktop native FPS stepped down 60->30fps (network_stress): ${session.sessionId} (transport=${session.transportMode}, rttInflationMs=${rttInflationMs}, strikes=${session.nativeNetworkStressStrikes})`,
          );
          this.reconfigureNativeCapture(session);
        }
      } else {
        session.nativeNetworkStressStrikes = 0;
        if (session.nativeFpsStressActive && now - session.nativeLastFpsAdjustAt >= 6000) {
          session.nativeFpsStressActive = false;
          session.nativeLastFpsAdjustAt = now;
          this.log(
            `Remote desktop native FPS restored 30->60fps (network_stress_cleared): ${session.sessionId} (transport=${session.transportMode})`,
          );
          this.reconfigureNativeCapture(session);
        }
      }
      return;
    }

    if (type === "fallback") {
      const reason = readString(rec, "reason") || "host_video_channel_fallback";
      void this.deactivateNativeVideo(session, reason);
    }
  };

  private readonly onHostState = (event: IpcMainEvent, raw: unknown): void => {
    if (!this.isFromHostWindow(event)) return;
    const session = this.activeSession;
    if (!session || session.closing) return;
    const rec = asRecord(raw);
    if (!rec) return;
    const sessionId = readString(rec, "sessionId");
    if (sessionId && sessionId !== session.sessionId) return;
    const state = readString(rec, "state");
    if (!state) return;
    const detail = typeof rec.detail === "string" ? rec.detail : undefined;
    if (state === "connected" || state === "completed") {
      this.startCursorPoller(session);
    } else if (state === "disconnected" || state === "failed" || state === "closed") {
      this.stopCursorPoller(session);
    }
    this.pushHudState(session, state);
    void this.emitToDaemon({
      type: "rd_state",
      session_id: session.sessionId,
      state,
      ...(detail !== undefined ? { detail } : {}),
    });
  };

  private readonly onHostEnded = (event: IpcMainEvent, raw: unknown): void => {
    if (!this.isFromHostWindow(event)) return;
    const session = this.activeSession;
    if (!session || session.closing) return;
    const rec = asRecord(raw);
    if (!rec) return;
    const sessionId = readString(rec, "sessionId");
    if (sessionId && sessionId !== session.sessionId) return;
    const reason = readString(rec, "reason") || "host_ended";
    void this.closeActiveSession(reason);
  };

  private readonly onHudDisconnect = (event: IpcMainEvent): void => {
    if (!this.isFromHudWindow(event)) return;
    void this.closeActiveSession("host_disconnected");
  };

  private readonly onHudOpenPermission = (event: IpcMainEvent, rawKind: unknown): void => {
    if (!this.isFromHudWindow(event)) return;
    const kind: RemoteHostPermissionKind = rawKind === "screen" ? "screen" : "accessibility";
    try {
      void this.openPermissionSettingsFn(kind);
    } catch (err) {
      logDesktopDiagIfUnexpected("remote_desktop.open_permission_settings", err, { kind });
    }
  };

  private readonly onDisplayTopologyChanged = (): void => {
    if (!this.activeSession || this.activeSession.closing) return;
    if (this.displayRefreshTimer) clearTimeout(this.displayRefreshTimer);
    this.displayRefreshTimer = setTimeout(() => {
      this.displayRefreshTimer = null;
      void this.refreshDisplaysForActiveSession();
    }, DISPLAY_REFRESH_DEBOUNCE_MS);
    this.displayRefreshTimer.unref?.();
  };

  private async refreshDisplaysForActiveSession(): Promise<void> {
    const session = this.activeSession;
    if (!session || session.closing) return;
    const refreshed = await this.listDisplaysWithSources();
    if (this.activeSession !== session || session.closing) return;
    session.displays = refreshed.displays;
    session.sourceIdMap = refreshed.sourceIdMap;

    const existingActive = refreshed.displays.find((d) => d.id === session.activeDisplay.id);
    const nextActive =
      (existingActive && refreshed.sourceIdMap[existingActive.id] ? existingActive : undefined) ??
      refreshed.displays.find((d) => d.primary && refreshed.sourceIdMap[d.id]) ??
      refreshed.displays.find((d) => Boolean(refreshed.sourceIdMap[d.id]));

    if (nextActive && nextActive.id !== session.activeDisplay.id && refreshed.sourceIdMap[nextActive.id]) {
      session.activeDisplay = nextActive;
      session.inputInjector.setActiveDisplay(nextActive);
      this.repositionHudWindow(session);
      if (session.nativeVideoActive && session.nativeCapture) {
        this.reconfigureNativeCapture(session);
      }
      this.sendToHostWindow(session, {
        type: "switch_source",
        sessionId: session.sessionId,
        displayId: nextActive.id,
        sourceId: refreshed.sourceIdMap[nextActive.id],
        displays: refreshed.displays,
        displaySources: refreshed.sourceIdMap,
      });
    } else if (existingActive) {
      session.activeDisplay = existingActive;
      session.inputInjector.setActiveDisplay(existingActive);
      this.repositionHudWindow(session);
      if (session.nativeVideoActive && session.nativeCapture) {
        this.reconfigureNativeCapture(session);
      }
      this.sendHostChannelMessage(session, {
        type: "displays",
        displays: refreshed.displays,
        activeDisplayId: session.activeDisplay.id,
      });
    }

    if (session.privacyEnabled) {
      await this.handleSetPrivacyScreen(session, true);
    }

    await this.emitToDaemon({
      type: "rd_displays",
      session_id: session.sessionId,
      displays: refreshed.displays,
      active_display_id: session.activeDisplay.id,
    });
  }

  private bindIpcHandlers(): void {
    this.ipcMainApi.on(REMOTE_HOST_IPC_CHANNELS.answer, this.onHostAnswer);
    this.ipcMainApi.on(REMOTE_HOST_IPC_CHANNELS.ice, this.onHostIce);
    this.ipcMainApi.on(REMOTE_HOST_IPC_CHANNELS.input, this.onHostInput);
    this.ipcMainApi.on(REMOTE_HOST_IPC_CHANNELS.state, this.onHostState);
    this.ipcMainApi.on(REMOTE_HOST_IPC_CHANNELS.ended, this.onHostEnded);
    this.ipcMainApi.on(REMOTE_HOST_IPC_CHANNELS.videoFeedback, this.onHostVideoFeedback);
    this.ipcMainApi.on(REMOTE_HOST_IPC_CHANNELS.hudDisconnect, this.onHudDisconnect);
    this.ipcMainApi.on(REMOTE_HOST_IPC_CHANNELS.hudOpenPermission, this.onHudOpenPermission);
  }

  private unbindIpcHandlers(): void {
    this.ipcMainApi.removeListener(REMOTE_HOST_IPC_CHANNELS.answer, this.onHostAnswer);
    this.ipcMainApi.removeListener(REMOTE_HOST_IPC_CHANNELS.ice, this.onHostIce);
    this.ipcMainApi.removeListener(REMOTE_HOST_IPC_CHANNELS.input, this.onHostInput);
    this.ipcMainApi.removeListener(REMOTE_HOST_IPC_CHANNELS.state, this.onHostState);
    this.ipcMainApi.removeListener(REMOTE_HOST_IPC_CHANNELS.ended, this.onHostEnded);
    this.ipcMainApi.removeListener(REMOTE_HOST_IPC_CHANNELS.videoFeedback, this.onHostVideoFeedback);
    this.ipcMainApi.removeListener(REMOTE_HOST_IPC_CHANNELS.hudDisconnect, this.onHudDisconnect);
    this.ipcMainApi.removeListener(REMOTE_HOST_IPC_CHANNELS.hudOpenPermission, this.onHudOpenPermission);
  }

  private bindScreenListeners(): void {
    if (this.screenListenersBound || !this.screenEventsApi || typeof this.screenEventsApi.on !== "function") return;
    try {
      this.screenEventsApi.on("display-added", this.onDisplayTopologyChanged);
      this.screenEventsApi.on("display-removed", this.onDisplayTopologyChanged);
      this.screenEventsApi.on("display-metrics-changed", this.onDisplayTopologyChanged);
      this.screenListenersBound = true;
    } catch (err) {
      logDesktopDiagIfUnexpected("remote_desktop.screen_bind", err);
    }
  }

  private unbindScreenListeners(): void {
    if (this.displayRefreshTimer) {
      clearTimeout(this.displayRefreshTimer);
      this.displayRefreshTimer = null;
    }
    if (!this.screenListenersBound || !this.screenEventsApi || typeof this.screenEventsApi.removeListener !== "function") return;
    try {
      this.screenEventsApi.removeListener("display-added", this.onDisplayTopologyChanged);
      this.screenEventsApi.removeListener("display-removed", this.onDisplayTopologyChanged);
      this.screenEventsApi.removeListener("display-metrics-changed", this.onDisplayTopologyChanged);
    } catch (err) {
      logDesktopDiagIfUnexpected("remote_desktop.screen_unbind", err);
    }
    this.screenListenersBound = false;
  }

  private clearRegisterRetryTimer(): void {
    if (this.registerRetryTimer) {
      clearTimeout(this.registerRetryTimer);
      this.registerRetryTimer = null;
    }
  }
}
