import {
  app,
  BrowserWindow,
  clipboard as electronClipboard,
  desktopCapturer as electronDesktopCapturer,
  ipcMain as electronIpcMain,
  nativeTheme,
  powerSaveBlocker as electronPowerSaveBlocker,
  screen as electronScreen,
  type BrowserWindowConstructorOptions,
  type DesktopCapturerSource,
  type Display,
  type IpcMainEvent,
} from "electron";
import { randomUUID } from "node:crypto";
import { access, mkdir, open, rename, unlink, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, parse as parsePath } from "node:path";

import {
  normalizeRemoteDesktopQuality,
  parseRemoteDesktopInputMessage,
  REMOTE_DESKTOP_CONTROL_CHANNEL,
  REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS,
  REMOTE_DESKTOP_MAX_FILE_BYTES,
  REMOTE_DESKTOP_QUALITY_PRESETS,
  sanitizeRemoteDesktopFileName,
  type RemoteDesktopDisplayInfo,
  type RemoteDesktopHostMessage,
  type RemoteDesktopIceServer,
  type RemoteDesktopInputMessage,
  type RemoteDesktopPermissions,
  type RemoteDesktopQuality,
} from "@memento/core";

import { logDesktopDiagIfUnexpected } from "../diag-log";
import type { RemoteHostPermissionKind } from "./host-preload";
import { RemoteDesktopInputInjector } from "./input-injector";
import { openSystemPermissionSettings, probeRemoteDesktopPermissions } from "./permissions";

export const REMOTE_HOST_IPC_CHANNELS = {
  command: "remote-host:command",
  answer: "remote-host:answer",
  ice: "remote-host:ice",
  input: "remote-host:input",
  state: "remote-host:state",
  ended: "remote-host:ended",
  hudState: "remote-hud:state",
  hudDisconnect: "remote-hud:disconnect",
  hudOpenPermission: "remote-hud:open-permission",
} as const;

const DEFAULT_OFFER_TIMEOUT_MS = 18_000;
const REGISTER_RETRY_DELAYS_MS = [2_000, 5_000, 10_000] as const;
const DISPLAY_REFRESH_DEBOUNCE_MS = 300;
const DEFAULT_CLIPBOARD_POLL_INTERVAL_MS = 900;
const MAX_CONCURRENT_FILE_TRANSFERS = 2;
const FILE_PROGRESS_ACK_CHUNK_INTERVAL = 4;
const FILE_PROGRESS_ACK_BYTE_INTERVAL = 256 * 1024;
const REMOTE_HOST_SESSION_PARTITION = "memento-rd-host";
const HUD_HEIGHT = 46;
const HUD_TOP_MARGIN = 10;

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
  clipboardPollIntervalMs?: number;
  probePermissions?: () => RemoteDesktopPermissions | Promise<RemoteDesktopPermissions>;
  openPermissionSettings?: (kind: RemoteHostPermissionKind) => unknown;
  createInputInjector?: (opts: {
    viewOnly: boolean;
    activeDisplay: RemoteDesktopDisplayInfo;
  }) => RemoteDesktopInputInjectorLike;
  getAllDisplays?: () => Display[];
  getPrimaryDisplay?: () => Display | undefined;
  getDesktopSources?: (opts: Electron.SourcesOptions) => Promise<DesktopCapturerSource[]>;
  powerSaveBlocker?: Pick<typeof electronPowerSaveBlocker, "start" | "stop">;
  clipboard?: {
    readText: () => string | Promise<string>;
    writeText: (text: string) => void | Promise<void>;
  };
  ipcMain?: Pick<typeof electronIpcMain, "on" | "removeListener">;
  screenEvents?: Pick<typeof electronScreen, "on" | "removeListener">;
  createBrowserWindow?: (opts: BrowserWindowConstructorOptions) => BrowserWindow;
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
  clipboardEpoch: number;
  clipboardPollTimer: ReturnType<typeof setInterval> | null;
  autoLockOnDisconnect: boolean;
  activeTransfers: Map<string, ActiveFileTransfer>;
  fileOpChain: Promise<void>;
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
    msg.type === "release_all"
  );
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
  private readonly clipboardPollIntervalMs: number;
  private readonly probePermissionsFn: () => RemoteDesktopPermissions | Promise<RemoteDesktopPermissions>;
  private readonly openPermissionSettingsFn: (kind: RemoteHostPermissionKind) => unknown;
  private readonly createInputInjectorFn: (opts: {
    viewOnly: boolean;
    activeDisplay: RemoteDesktopDisplayInfo;
  }) => RemoteDesktopInputInjectorLike;
  private readonly getAllDisplaysFn: () => Display[];
  private readonly getPrimaryDisplayFn: () => Display | undefined;
  private readonly getDesktopSourcesFn: (opts: Electron.SourcesOptions) => Promise<DesktopCapturerSource[]>;
  private readonly powerSaveBlockerApi: Pick<typeof electronPowerSaveBlocker, "start" | "stop">;
  private readonly clipboardApi: {
    readText: () => string | Promise<string>;
    writeText: (text: string) => void | Promise<void>;
  };
  private readonly ipcMainApi: Pick<typeof electronIpcMain, "on" | "removeListener">;
  private readonly screenEventsApi: Pick<typeof electronScreen, "on" | "removeListener"> | null;
  private readonly createBrowserWindowFn: (opts: BrowserWindowConstructorOptions) => BrowserWindow;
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
    this.clipboardPollIntervalMs = Math.max(50, deps.clipboardPollIntervalMs ?? DEFAULT_CLIPBOARD_POLL_INTERVAL_MS);
    this.probePermissionsFn = deps.probePermissions ?? (() => probeRemoteDesktopPermissions());
    this.openPermissionSettingsFn = deps.openPermissionSettings ?? ((kind) => openSystemPermissionSettings(kind));
    this.createInputInjectorFn =
      deps.createInputInjector ??
      ((opts) => {
        const injector = new RemoteDesktopInputInjector({
          platform: this.platform,
          viewOnly: opts.viewOnly,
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
    this.clipboardApi = deps.clipboard ?? electronClipboard;
    this.ipcMainApi = deps.ipcMain ?? electronIpcMain;
    this.screenEventsApi = deps.screenEvents === undefined ? electronScreen : deps.screenEvents;
    this.createBrowserWindowFn = deps.createBrowserWindow ?? ((opts) => new BrowserWindow(opts));
    this.isDarkThemeFn = deps.isDarkTheme ?? (() => Boolean(nativeTheme?.shouldUseDarkColors));

    this.bindIpcHandlers();
  }

  get currentSessionId(): string | null {
    return this.activeSession && !this.activeSession.closing ? this.activeSession.sessionId : null;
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

    let sources: DesktopCapturerSource[] = [];
    try {
      sources = await this.getDesktopSourcesFn({
        types: ["screen"],
        thumbnailSize: { width: 1, height: 1 },
      });
    } catch (err) {
      logDesktopDiagIfUnexpected("remote_desktop.get_desktop_sources", err);
    }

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
    const rawFps = readOptionalFiniteNumber(cmd.fps ?? cmd.maxFps ?? cmd.max_fps);
    const fps = rawFps !== undefined ? Math.max(5, Math.min(60, Math.round(rawFps))) : undefined;
    const audio = Boolean(cmd.audio);
    const viewOnly = Boolean(cmd.view_only ?? cmd.viewOnly);
    const iceRestart = cmd.ice_restart === true || cmd.iceRestart === true;
    const viewerName =
      readString(cmd, "viewer_name", "viewerName", "viewer", "user_name", "client_name") || "远程端";

    // Zero-flicker in-place ICE restart: reuse the existing session, capture window, HUD, and injector.
    if (
      iceRestart &&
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
        stalePending.resolve({ ok: false, error: "ICE 重连已被新请求替代" });
      }

      try {
        const effectiveQuality = cmd.quality !== undefined ? quality : session.quality;
        const effectiveAudio = cmd.audio !== undefined ? audio : session.audio;
        const preset = REMOTE_DESKTOP_QUALITY_PRESETS[effectiveQuality];
        const answerPromise = this.waitForOfferAnswer(session);
        this.sendToHostWindow(session, {
          type: "start_offer",
          iceRestart: true,
          sessionId,
          sdp,
          iceServers,
          sourceId: session.sourceIdMap[session.activeDisplay.id],
          quality: effectiveQuality,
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
          const errMsg = answer.error || "被控端 ICE 重连创建 Answer 失败";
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
        if (typeof answer.audio === "boolean") {
          session.audio = answer.audio;
        }
        this.log(`Remote desktop ICE restart answered: ${sessionId}`);

        await this.replyToDaemon(reqId, {
          ok: true,
          session_id: sessionId,
          sdp: normalizedAnswerSdp,
          answer_sdp: normalizedAnswerSdp,
          type: answer.type || "answer",
          ice_restart: true,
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

    const { displays, sourceIdMap } = await this.listDisplaysWithSources();
    const activeDisplay =
      (requestedDisplayId ? displays.find((d) => d.id === requestedDisplayId && Boolean(sourceIdMap[d.id])) : undefined) ??
      displays.find((d) => d.primary && Boolean(sourceIdMap[d.id])) ??
      displays.find((d) => Boolean(sourceIdMap[d.id]));

    if (!activeDisplay || !sourceIdMap[activeDisplay.id]) {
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

    const inputInjector = this.createInputInjectorFn({ viewOnly, activeDisplay });
    inputInjector.setViewOnly(viewOnly);
    inputInjector.setActiveDisplay(activeDisplay);

    const session: ActiveRemoteDesktopSession = {
      sessionId,
      viewerName,
      viewOnly,
      quality,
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
      clipboardEpoch: 0,
      clipboardPollTimer: null,
      autoLockOnDisconnect: false,
      activeTransfers: new Map<string, ActiveFileTransfer>(),
      fileOpChain: Promise.resolve(),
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
      this.sendToHostWindow(session, {
        type: "start_offer",
        sessionId,
        sdp,
        iceServers,
        sourceId: sourceIdMap[activeDisplay.id],
        quality,
        fps: fps ?? preset.maxFps,
        audio,
        displays,
        activeDisplayId: activeDisplay.id,
        displaySources: sourceIdMap,
        controlChannel: REMOTE_DESKTOP_CONTROL_CHANNEL,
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
        if (!opts.fromHostWindow) {
          this.sendToHostWindow(session, {
            type: "update_quality",
            sessionId: session.sessionId,
            quality: msg.quality,
            ...(msg.maxFps !== undefined ? { maxFps: msg.maxFps } : {}),
            ...(msg.maxBitrateKbps !== undefined ? { maxBitrateKbps: msg.maxBitrateKbps } : {}),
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
        if (!opts.fromHostWindow) {
          this.sendToHostWindow(session, {
            type: "request_keyframe",
            sessionId: session.sessionId,
          });
        }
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
      case "release_all": {
        try {
          await Promise.resolve(session.inputInjector.releaseAllKeys());
        } catch (err) {
          logDesktopDiagIfUnexpected("remote_desktop.release_all", err);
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

  private startClipboardPoller(session: ActiveRemoteDesktopSession): void {
    if (session.closing || !session.clipboardSyncEnabled || session.clipboardPollTimer) return;
    let polling = false;
    const timer = setInterval(() => {
      if (this.activeSession !== session || session.closing || !session.clipboardSyncEnabled) {
        this.stopClipboardPoller(session);
        return;
      }
      if (polling) return;
      polling = true;
      const epoch = session.clipboardEpoch;
      void Promise.resolve()
        .then(() => this.clipboardApi.readText())
        .then((raw) => {
          if (
            this.activeSession !== session ||
            session.closing ||
            !session.clipboardSyncEnabled ||
            epoch !== session.clipboardEpoch
          ) {
            return;
          }
          const text = typeof raw === "string" ? raw.slice(0, REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS) : "";
          if (text.length > 0 && text !== session.lastClipboardText) {
            session.lastClipboardText = text;
            this.sendHostChannelMessage(session, { type: "clipboard", text });
          }
        })
        .catch((err) => {
          logDesktopDiagIfUnexpected("remote_desktop.clipboard_poll", err);
        })
        .finally(() => {
          polling = false;
        });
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
      await mkdir(this.downloadsDir, { recursive: true });
      const finalPath = await this.pickUniqueFinalPath(session, this.downloadsDir, safeName);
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
              const sources = await this.getDesktopSourcesFn({
                types: ["screen"],
                thumbnailSize: { width: 1, height: 1 },
              });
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
      this.sendHostChannelMessage(session, {
        type: "displays",
        displays: refreshed.displays,
        activeDisplayId: session.activeDisplay.id,
      });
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
    this.ipcMainApi.on(REMOTE_HOST_IPC_CHANNELS.hudDisconnect, this.onHudDisconnect);
    this.ipcMainApi.on(REMOTE_HOST_IPC_CHANNELS.hudOpenPermission, this.onHudOpenPermission);
  }

  private unbindIpcHandlers(): void {
    this.ipcMainApi.removeListener(REMOTE_HOST_IPC_CHANNELS.answer, this.onHostAnswer);
    this.ipcMainApi.removeListener(REMOTE_HOST_IPC_CHANNELS.ice, this.onHostIce);
    this.ipcMainApi.removeListener(REMOTE_HOST_IPC_CHANNELS.input, this.onHostInput);
    this.ipcMainApi.removeListener(REMOTE_HOST_IPC_CHANNELS.state, this.onHostState);
    this.ipcMainApi.removeListener(REMOTE_HOST_IPC_CHANNELS.ended, this.onHostEnded);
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
