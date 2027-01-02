import type {
  BrowserWindow,
  BrowserWindowConstructorOptions,
  DesktopCapturerSource,
  Display,
  IpcMainEvent,
} from "electron";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  REMOTE_DESKTOP_FILE_CHUNK_BYTES,
  REMOTE_DESKTOP_MAX_CLIPBOARD_IMAGE_B64,
  REMOTE_DESKTOP_MAX_FILE_BYTES,
  RemoteDesktopVideoFrameAssembler,
  type RemoteDesktopCursorShape,
  type RemoteDesktopDisplayInfo,
  type RemoteDesktopInputMessage,
  type RemoteDesktopPermissions,
} from "@memento/core";

class FakeUtilityChild extends EventEmitter {
  static nextPid = 9100;
  pid = FakeUtilityChild.nextPid++;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  postMessage = vi.fn(() => {
    setTimeout(() => this.emit("exit", 0), 5);
  });
  kill = vi.fn(() => {
    setTimeout(() => this.emit("exit", 1), 5);
  });
}

const spawnedChildren: FakeUtilityChild[] = [];

vi.mock("electron", () => ({
  app: { getVersion: () => "1.0.289", isPackaged: false },
  utilityProcess: {
    fork: () => {
      const child = new FakeUtilityChild();
      spawnedChildren.push(child);
      return child;
    },
  },
  BrowserWindow: vi.fn(),
  MessageChannelMain: undefined,
  ClipboardItem: vi.fn(),
  clipboard: {
    readText: vi.fn(() => ""),
    writeText: vi.fn(),
    readImage: vi.fn(() => ({
      isEmpty: () => true,
      toPNG: () => Buffer.alloc(0),
      toJPEG: () => Buffer.alloc(0),
      getSize: () => ({ width: 0, height: 0 }),
      resize: function () {
        return this;
      },
    })),
    writeImage: vi.fn(),
  },
  nativeImage: {
    createFromBuffer: vi.fn((buf: Buffer) => ({
      isEmpty: () => buf.length === 0,
      toPNG: () => buf,
      toJPEG: () => buf,
      getSize: () => ({ width: 100, height: 100 }),
      resize: function () {
        return this;
      },
    })),
  },
  desktopCapturer: { getSources: vi.fn(async () => []) },
  ipcMain: new EventEmitter(),
  nativeTheme: { shouldUseDarkColors: false },
  powerSaveBlocker: { start: vi.fn(() => 1), stop: vi.fn() },
  screen: Object.assign(new EventEmitter(), {
    getAllDisplays: vi.fn(() => []),
    getPrimaryDisplay: vi.fn(() => undefined),
  }),
  shell: { openExternal: vi.fn() },
  systemPreferences: {
    getMediaAccessStatus: vi.fn(() => "granted"),
    isTrustedAccessibilityClient: vi.fn(() => true),
  },
}));

import { DaemonHost, parseDaemonSseFrame } from "../src/daemon-host";
import {
  normalizeSdp,
  REMOTE_HOST_IPC_CHANNELS,
  RemoteDesktopHostManager,
  type NativeCaptureControllerLike,
  type RemoteDesktopClipboardLike,
  type RemoteDesktopDaemonBridge,
  type RemoteDesktopInputInjectorLike,
  type RemoteDesktopNativeImageLike,
} from "../src/remote-desktop/host-manager";
import type { RemoteHostPermissionKind } from "../src/remote-desktop/host-preload";
import type { NativeCaptureFrame, NativeCaptureStartOptions } from "../src/remote-desktop/native-capture";

type DisplayMediaHandler = (
  request: { videoRequested?: boolean; audioRequested?: boolean },
  callback: (streams: { video?: unknown; audio?: unknown } | null) => void,
) => void;

interface FakeWebContents {
  id: number;
  sent: Array<{ channel: string; payload: unknown }>;
  send: ReturnType<typeof vi.fn>;
  session?: {
    displayMediaHandler: DisplayMediaHandler | null;
    setDisplayMediaRequestHandler: ReturnType<typeof vi.fn>;
  };
}

class FakeBrowserWindow extends EventEmitter {
  static seq = 1;
  readonly options: BrowserWindowConstructorOptions;
  readonly webContents: FakeWebContents;
  destroyed = false;
  shown = false;
  loadedFile: { path: string; opts?: unknown } | null = null;
  bounds: { x?: number; y?: number; width?: number; height?: number } = {};
  alwaysOnTopArgs: unknown[] = [];

  constructor(options: BrowserWindowConstructorOptions, opts?: { withSession?: boolean }) {
    super();
    this.options = options;
    this.bounds = {
      x: options.x,
      y: options.y,
      width: options.width,
      height: options.height,
    };
    const sent: Array<{ channel: string; payload: unknown }> = [];
    const sessionObj = opts?.withSession
      ? {
          displayMediaHandler: null as DisplayMediaHandler | null,
          setDisplayMediaRequestHandler: vi.fn((handler: DisplayMediaHandler | null) => {
            sessionObj.displayMediaHandler = handler;
          }),
        }
      : undefined;
    this.webContents = {
      id: FakeBrowserWindow.seq++,
      sent,
      send: vi.fn((channel: string, payload: unknown) => {
        sent.push({ channel, payload });
      }),
      ...(sessionObj ? { session: sessionObj } : {}),
    };
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  async loadFile(filePath: string, opts?: unknown): Promise<void> {
    this.loadedFile = { path: filePath, opts };
  }

  show(): void {
    this.shown = true;
  }

  showInactive(): void {
    this.shown = true;
  }

  setAlwaysOnTop(...args: unknown[]): void {
    this.alwaysOnTopArgs = args;
  }

  setVisibleOnAllWorkspaces = vi.fn();
  setContentProtection = vi.fn();
  setIgnoreMouseEvents = vi.fn();
  moveTop = vi.fn();

  setBounds(next: { x: number; y: number; width: number; height: number }): void {
    this.bounds = next;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit("closed");
  }
}

class FakeIpcMain extends EventEmitter {
  emitFrom(channel: string, sender: unknown, ...args: unknown[]): void {
    const fakeEvent = { sender } as unknown as IpcMainEvent;
    this.emit(channel, fakeEvent, ...args);
  }
}

function makeFakeDisplays(): Display[] {
  return [
    {
      id: 101,
      label: "Built-in Retina Display",
      bounds: { x: 0, y: 0, width: 1728, height: 1117 },
      workArea: { x: 0, y: 25, width: 1728, height: 1092 },
      scaleFactor: 2,
    } as unknown as Display,
    {
      id: 202,
      label: "Studio Display",
      bounds: { x: 1728, y: 0, width: 2560, height: 1440 },
      workArea: { x: 1728, y: 25, width: 2560, height: 1415 },
      scaleFactor: 2,
    } as unknown as Display,
  ];
}

function makeFakeSources(): DesktopCapturerSource[] {
  return [
    { id: "screen:202:1", name: "Screen 2", display_id: "202" } as unknown as DesktopCapturerSource,
    { id: "screen:101:0", name: "Screen 1", display_id: "101" } as unknown as DesktopCapturerSource,
  ];
}

function makeGrantedPermissions(): RemoteDesktopPermissions {
  return {
    screenRecording: "granted",
    accessibility: true,
    inputSupported: true,
    inputMethod: "macos-cgevent-jxa",
    audioSupported: true,
  };
}

class FakeInputInjector implements RemoteDesktopInputInjectorLike {
  viewOnly = false;
  activeDisplay: RemoteDesktopDisplayInfo | null = null;
  inputs: RemoteDesktopInputMessage[] = [];
  onCursorShape?: (shape: RemoteDesktopCursorShape) => void;
  releaseAllKeys = vi.fn();
  lockScreen = vi.fn();
  dispose = vi.fn();
  requestCursorShape = vi.fn(() => false);

  setViewOnly(viewOnly: boolean): void {
    this.viewOnly = viewOnly;
  }

  setActiveDisplay(display: RemoteDesktopDisplayInfo): void {
    this.activeDisplay = display;
  }

  handleInput(msg: RemoteDesktopInputMessage): void {
    this.inputs.push(msg);
  }
}

describe("RemoteDesktopHostManager", () => {
  const desktopRoot = join(__dirname, "..");
  let createdWindows: FakeBrowserWindow[];
  let createdInjectors: FakeInputInjector[];
  let ipcMainFake: FakeIpcMain;
  let screenEventsFake: EventEmitter;
  let daemonCalls: Array<{ method: string; path: string; body: unknown }>;
  let daemonBridge: RemoteDesktopDaemonBridge;
  let powerSaveStart: ReturnType<typeof vi.fn>;
  let powerSaveStop: ReturnType<typeof vi.fn>;
  let clipboardRead: ReturnType<typeof vi.fn>;
  let clipboardWrite: ReturnType<typeof vi.fn>;
  let openPermSettings: ReturnType<typeof vi.fn>;
  let currentPermissions: RemoteDesktopPermissions;
  let downloadsDir: string;
  let homeDir: string;
  let manager: RemoteDesktopHostManager;

  function buildManager(
    platform: NodeJS.Platform = "darwin",
    extraOpts?: {
      withWindowSession?: boolean;
      clipboardPollIntervalMs?: number;
      cursorPollIntervalMs?: number;
      downloadsDir?: string;
      homeDir?: string;
      clipboard?: RemoteDesktopClipboardLike;
      createNativeImageFromBuffer?: (buf: Buffer) => RemoteDesktopNativeImageLike;
      getDesktopSources?: (opts: Electron.SourcesOptions) => Promise<DesktopCapturerSource[]>;
      createNativeCapture?: () => NativeCaptureControllerLike;
      createInputInjector?: RemoteDesktopHostManagerDeps["createInputInjector"];
      wakeDisplay?: () => void | Promise<void>;
      displayWakeRetryDelayMs?: number;
    },
  ): RemoteDesktopHostManager {
    const displays = makeFakeDisplays();
    const sources = makeFakeSources();
    return new RemoteDesktopHostManager({
      daemon: daemonBridge,
      preloadPath: "/app/dist/remote-host-preload.cjs",
      staticDir: "/app/dist/static",
      platform,
      offerTimeoutMs: 2_000,
      downloadsDir: extraOpts?.downloadsDir ?? downloadsDir,
      homeDir: extraOpts?.homeDir ?? homeDir,
      clipboardPollIntervalMs: extraOpts?.clipboardPollIntervalMs,
      cursorPollIntervalMs: extraOpts?.cursorPollIntervalMs,
      probePermissions: () => currentPermissions,
      openPermissionSettings: (kind: RemoteHostPermissionKind) => openPermSettings(kind),
      createInputInjector:
        extraOpts?.createInputInjector ??
        ((opts) => {
          const inj = new FakeInputInjector();
          inj.onCursorShape = opts.onCursorShape;
          createdInjectors.push(inj);
          return inj;
        }),
      getAllDisplays: () => displays,
      getPrimaryDisplay: () => displays[0],
      getDesktopSources: extraOpts?.getDesktopSources ?? (async () => sources),
      powerSaveBlocker: {
        start: powerSaveStart as unknown as (type: "prevent-app-suspension" | "prevent-display-sleep") => number,
        stop: powerSaveStop as unknown as (id: number) => void,
      },
      clipboard: extraOpts?.clipboard ?? {
        readText: clipboardRead as unknown as () => string,
        writeText: clipboardWrite as unknown as (text: string) => void,
      },
      createNativeImageFromBuffer: extraOpts?.createNativeImageFromBuffer,
      createNativeCapture: extraOpts?.createNativeCapture,
      wakeDisplay: extraOpts?.wakeDisplay,
      displayWakeRetryDelayMs: extraOpts?.displayWakeRetryDelayMs,
      ipcMain: ipcMainFake,
      screenEvents: screenEventsFake as unknown as typeof import("electron").screen,
      createBrowserWindow: (opts) => {
        const w = new FakeBrowserWindow(opts, { withSession: extraOpts?.withWindowSession });
        createdWindows.push(w);
        return w as unknown as BrowserWindow;
      },
      isDarkTheme: () => true,
    });
  }

  beforeEach(() => {
    createdWindows = [];
    createdInjectors = [];
    ipcMainFake = new FakeIpcMain();
    screenEventsFake = new EventEmitter();
    daemonCalls = [];
    downloadsDir = mkdtempSync(join(tmpdir(), "memento-rd-dl-"));
    homeDir = mkdtempSync(join(tmpdir(), "memento-rd-home-"));
    daemonBridge = {
      call: vi.fn(async (method: "GET" | "POST", path: string, bodyOrTimeout?: unknown) => {
        daemonCalls.push({
          method,
          path,
          body: typeof bodyOrTimeout === "number" ? undefined : bodyOrTimeout,
        });
        return { ok: true };
      }),
    };
    let nextBlockerId = 77;
    powerSaveStart = vi.fn(() => nextBlockerId++);
    powerSaveStop = vi.fn();
    clipboardRead = vi.fn(() => "copied-from-mac-clipboard");
    clipboardWrite = vi.fn();
    openPermSettings = vi.fn();
    currentPermissions = makeGrantedPermissions();
    manager = buildManager("darwin");
  });

  afterEach(async () => {
    await manager.dispose();
    rmSync(downloadsDir, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  });

  it("rd_probe pairs multi-monitor displays with desktopCapturer sources and reports permissions", async () => {
    await manager.handleDaemonCommand({
      type: "rd_probe",
      req_id: "req-probe-1",
    });

    const replyCall = daemonCalls.find((c) => c.path === "/remote-desktop/reply");
    expect(replyCall).toBeDefined();
    expect(replyCall?.method).toBe("POST");
    const body = replyCall?.body as { req_id: string; payload: Record<string, unknown> };
    expect(body.req_id).toBe("req-probe-1");
    expect(body.payload).toMatchObject({
      ok: true,
      supported: true,
      platform: "darwin",
      permissions: currentPermissions,
    });
    const displays = body.payload.displays as RemoteDesktopDisplayInfo[];
    expect(displays).toHaveLength(2);
    expect(displays[0]).toMatchObject({ id: "101", primary: true, width: 1728, height: 1117, scaleFactor: 2 });
    expect(displays[1]).toMatchObject({ id: "202", primary: false, x: 1728, width: 2560, height: 1440 });

    const { sourceIdMap } = await manager.listDisplaysWithSources();
    expect(sourceIdMap).toEqual({
      "101": "screen:101:0",
      "202": "screen:202:1",
    });
  });

  it("rd_offer rejects macOS sessions when screenRecording permission is denied without starting capture or blocker", async () => {
    currentPermissions = {
      ...makeGrantedPermissions(),
      screenRecording: "denied",
    };

    await manager.handleDaemonCommand({
      type: "rd_offer",
      req_id: "req-denied-1",
      session_id: "sess-denied",
      sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n",
      viewer_name: "iPhone",
    });

    expect(createdWindows).toHaveLength(0);
    expect(powerSaveStart).not.toHaveBeenCalled();
    expect(createdInjectors).toHaveLength(0);

    const replyCall = daemonCalls.find((c) => c.path === "/remote-desktop/reply");
    expect(replyCall).toBeDefined();
    const body = replyCall?.body as { req_id: string; payload: Record<string, unknown> };
    expect(body.req_id).toBe("req-denied-1");
    expect(body.payload.ok).toBe(false);
    expect(body.payload.code).toBe("screen_recording_denied");
    expect(String(body.payload.error)).toContain("屏幕录制");
  });

  it("runs full rd_offer -> rd_ice -> rd_control (view_only guard) -> HUD disconnect lifecycle with 100% resource cleanup", async () => {
    // 1) Start session in view_only mode
    const offerPromise = manager.handleDaemonCommand({
      type: "rd_offer",
      req_id: "req-offer-1",
      session_id: "sess-1",
      sdp: "v=0\r\no=- 10 2 IN IP4 127.0.0.1\r\n",
      ice_servers: [{ urls: "stun:stun.l.google.com:19302" }],
      quality: "hd",
      audio: false,
      view_only: true,
      viewer_name: "MacBook Pro",
    });

    // Wait for hidden host window and HUD window creation
    await vi.waitFor(() => {
      expect(createdWindows).toHaveLength(2);
    });
    const hostWin = createdWindows[0]!;
    const hudWin = createdWindows[1]!;

    expect(hostWin.options.show).toBe(false);
    expect(hostWin.options.webPreferences?.contextIsolation).toBe(true);
    expect(hostWin.options.webPreferences?.nodeIntegration).toBe(false);
    expect(hostWin.options.webPreferences?.backgroundThrottling).toBe(false);
    expect(hostWin.loadedFile?.path).toContain("remote-host.html");

    expect(hudWin.options.frame).toBe(false);
    expect(hudWin.options.transparent).toBe(true);
    expect(hudWin.options.alwaysOnTop).toBe(true);
    expect(hudWin.options.focusable).toBe(false);
    expect(hudWin.options.skipTaskbar).toBe(true);
    expect(hudWin.loadedFile?.path).toContain("remote-hud.html");
    expect(hudWin.shown).toBe(true);

    expect(powerSaveStart).toHaveBeenCalledWith("prevent-display-sleep");
    expect(createdInjectors).toHaveLength(1);
    const injector = createdInjectors[0]!;
    expect(injector.viewOnly).toBe(true);
    expect(injector.activeDisplay?.id).toBe("101");

    // Verify start_offer command sent to hidden capture host window
    const startOfferCmd = hostWin.webContents.sent.find(
      (item) =>
        item.channel === REMOTE_HOST_IPC_CHANNELS.command &&
        (item.payload as { type?: string })?.type === "start_offer",
    );
    expect(startOfferCmd).toBeDefined();
    expect(startOfferCmd?.payload).toMatchObject({
      type: "start_offer",
      sessionId: "sess-1",
      sourceId: "screen:101:0",
      quality: "hd",
      activeDisplayId: "101",
    });

    // Simulate answer from hidden capture window
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.answer, hostWin.webContents, {
      sessionId: "sess-1",
      payload: { ok: true, sdp: "v=0\r\nanswer-sdp", type: "answer", audio: false },
    });
    await offerPromise;

    const replyCall = daemonCalls.find((c) => c.path === "/remote-desktop/reply");
    expect(replyCall?.body).toMatchObject({
      req_id: "req-offer-1",
      payload: {
        ok: true,
        session_id: "sess-1",
        answer_sdp: "v=0\r\nanswer-sdp\r\n",
        active_display_id: "101",
        view_only: true,
      },
    });

    // 2) Bidirectional ICE relay
    await manager.handleDaemonCommand({
      type: "rd_ice",
      session_id: "sess-1",
      candidate: { candidate: "candidate:remote-1", sdpMid: "0", sdpMLineIndex: 0 },
    });
    expect(hostWin.webContents.sent).toContainEqual({
      channel: REMOTE_HOST_IPC_CHANNELS.command,
      payload: {
        type: "add_ice",
        sessionId: "sess-1",
        candidate: { candidate: "candidate:remote-1", sdpMid: "0", sdpMLineIndex: 0 },
      },
    });

    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.ice, hostWin.webContents, {
      sessionId: "sess-1",
      candidate: { candidate: "candidate:host-1", sdpMid: "0", sdpMLineIndex: 0 },
    });
    expect(daemonCalls).toContainEqual({
      method: "POST",
      path: "/remote-desktop/emit",
      body: {
        type: "rd_ice",
        session_id: "sess-1",
        candidate: { candidate: "candidate:host-1", sdpMid: "0", sdpMLineIndex: 0 },
      },
    });

    // 3) view_only guard blocks mouse/keyboard/text/clipboard while allowing display switch & quality changes
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-1",
      command: { type: "mouse_down", x: 0.5, y: 0.5, button: "left" },
    });
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-1",
      command: { type: "key_down", code: "KeyA" },
    });
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-1",
      command: { type: "clipboard_get" },
    });
    expect(injector.inputs).toHaveLength(0);
    expect(clipboardRead).not.toHaveBeenCalled();

    // switch_display is allowed even in view_only mode
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-1",
      command: { type: "switch_display", displayId: "202" },
    });
    expect(injector.activeDisplay?.id).toBe("202");
    expect(hostWin.webContents.sent).toContainEqual(
      expect.objectContaining({
        channel: REMOTE_HOST_IPC_CHANNELS.command,
        payload: expect.objectContaining({
          type: "switch_source",
          sessionId: "sess-1",
          displayId: "202",
          sourceId: "screen:202:1",
        }),
      }),
    );
    expect(daemonCalls).toContainEqual(
      expect.objectContaining({
        method: "POST",
        path: "/remote-desktop/emit",
        body: expect.objectContaining({
          type: "rd_displays",
          session_id: "sess-1",
          active_display_id: "202",
        }),
      }),
    );

    // Untrusted sender cannot trigger HUD disconnect
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.hudDisconnect, { id: 99999 });
    expect(manager.currentSessionId).toBe("sess-1");

    // 4) HUD Disconnect button terminates session & releases all keys + powerSaveBlocker + windows
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.hudDisconnect, hudWin.webContents);
    await vi.waitFor(() => {
      expect(daemonCalls).toContainEqual({
        method: "POST",
        path: "/remote-desktop/emit",
        body: {
          type: "rd_ended",
          session_id: "sess-1",
          reason: "host_disconnected",
        },
      });
    });

    expect(manager.currentSessionId).toBeNull();
    expect(injector.releaseAllKeys).toHaveBeenCalledTimes(1);
    expect(injector.dispose).toHaveBeenCalledTimes(1);
    expect(powerSaveStop).toHaveBeenCalledWith(77);
    expect(hostWin.isDestroyed()).toBe(true);
    expect(hudWin.isDestroyed()).toBe(true);
  });

  it("dispatches interactive inputs and clipboard_get when view_only is false, and gracefully replaces existing sessions", async () => {
    const startSession = async (sessionId: string, reqId: string) => {
      const idxBefore = createdWindows.length;
      const promise = manager.handleDaemonCommand({
        type: "rd_offer",
        req_id: reqId,
        session_id: sessionId,
        sdp: "v=0\r\noffer",
        view_only: false,
      });
      await vi.waitFor(() => {
        expect(createdWindows.length).toBeGreaterThanOrEqual(idxBefore + 2);
      });
      const hostWin = createdWindows[idxBefore]!;
      ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.answer, hostWin.webContents, {
        sessionId,
        payload: { ok: true, sdp: `v=0\r\nanswer-${sessionId}`, type: "answer" },
      });
      await promise;
      return { hostWin, hudWin: createdWindows[idxBefore + 1]!, injector: createdInjectors[createdInjectors.length - 1]! };
    };

    const first = await startSession("sess-ctrl", "req-ctrl");

    // Interactive input via host DataChannel IPC
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.input, first.hostWin.webContents, {
      sessionId: "sess-ctrl",
      rawMessage: { type: "mouse_move", x: 0.25, y: 0.75 },
    });
    await vi.waitFor(() => {
      expect(first.injector.inputs).toHaveLength(1);
    });
    expect(first.injector.inputs[0]).toEqual({ type: "mouse_move", x: 0.25, y: 0.75 });

    // clipboard_get sends clipboard contents back to hidden host window for DataChannel delivery
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-ctrl",
      command: { type: "clipboard_get" },
    });
    expect(clipboardRead).toHaveBeenCalledTimes(1);
    expect(first.hostWin.webContents.sent).toContainEqual({
      channel: REMOTE_HOST_IPC_CHANNELS.command,
      payload: {
        type: "send_host_message",
        sessionId: "sess-ctrl",
        message: { type: "clipboard", text: "copied-from-mac-clipboard" },
      },
    });

    // Opening a second offer cleanly closes the first session first
    const second = await startSession("sess-next", "req-next");
    expect(first.injector.releaseAllKeys).toHaveBeenCalledTimes(1);
    expect(first.injector.dispose).toHaveBeenCalledTimes(1);
    expect(powerSaveStop).toHaveBeenCalledWith(77);
    expect(first.hostWin.isDestroyed()).toBe(true);
    expect(first.hudWin.isDestroyed()).toBe(true);
    expect(manager.currentSessionId).toBe("sess-next");
    expect(second.hostWin.isDestroyed()).toBe(false);
  });

  it("reuses active session, windows, and injector on in-place ICE restart rd_offer", async () => {
    const startOfferPromise = manager.handleDaemonCommand({
      type: "rd_offer",
      req_id: "req-init",
      session_id: "sess-ice",
      sdp: "v=0\r\noffer-initial\r\n",
      quality: "hd",
      view_only: false,
    });
    await vi.waitFor(() => {
      expect(createdWindows).toHaveLength(2);
    });
    const hostWin = createdWindows[0]!;
    const hudWin = createdWindows[1]!;
    const injector = createdInjectors[0]!;
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.answer, hostWin.webContents, {
      sessionId: "sess-ice",
      payload: { ok: true, sdp: "v=0\r\nanswer-initial", type: "answer", audio: false },
    });
    await startOfferPromise;

    // Trigger in-place ICE restart for the same sessionId
    const restartPromise = manager.handleDaemonCommand({
      type: "rd_offer",
      req_id: "req-restart",
      session_id: "sess-ice",
      ice_restart: true,
      sdp: "v=0\r\noffer-ice-restart\r\n",
      ice_servers: [{ urls: "turn:turn.example.com:3478" }],
    });

    await vi.waitFor(() => {
      const restartCmd = hostWin.webContents.sent.find(
        (item) =>
          item.channel === REMOTE_HOST_IPC_CHANNELS.command &&
          (item.payload as { type?: string; iceRestart?: boolean })?.type === "start_offer" &&
          (item.payload as { iceRestart?: boolean })?.iceRestart === true,
      );
      expect(restartCmd).toBeDefined();
    });

    // Session resources must remain untouched during ICE restart
    expect(createdWindows).toHaveLength(2);
    expect(hostWin.isDestroyed()).toBe(false);
    expect(hudWin.isDestroyed()).toBe(false);
    expect(injector.dispose).not.toHaveBeenCalled();
    expect(powerSaveStop).not.toHaveBeenCalled();

    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.answer, hostWin.webContents, {
      sessionId: "sess-ice",
      payload: { ok: true, sdp: "v=0\r\nanswer-ice-restart", type: "answer", audio: false },
    });
    await restartPromise;

    const restartReply = daemonCalls.find(
      (c) => c.path === "/remote-desktop/reply" && (c.body as { req_id?: string })?.req_id === "req-restart",
    );
    expect(restartReply?.body).toMatchObject({
      req_id: "req-restart",
      payload: {
        ok: true,
        session_id: "sess-ice",
        ice_restart: true,
        answer_sdp: "v=0\r\nanswer-ice-restart\r\n",
      },
    });
    expect(manager.currentSessionId).toBe("sess-ice");
  });

  it("isolates hostWindow in memento-rd-host partition and configures loopback audio handler per platform", async () => {
    await manager.dispose();
    manager = buildManager("darwin", { withWindowSession: true });

    const startAndAnswer = async (mgr: RemoteDesktopHostManager, sessionId: string) => {
      const idxBefore = createdWindows.length;
      const promise = mgr.handleDaemonCommand({
        type: "rd_offer",
        req_id: `req-${sessionId}`,
        session_id: sessionId,
        sdp: "v=0\r\noffer",
        audio: true,
        view_only: false,
      });
      await vi.waitFor(() => {
        expect(createdWindows.length).toBeGreaterThanOrEqual(idxBefore + 2);
      });
      const hostWin = createdWindows[idxBefore]!;
      ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.answer, hostWin.webContents, {
        sessionId,
        payload: { ok: true, sdp: "v=0\r\nanswer", type: "answer", audio: true },
      });
      await promise;
      return hostWin;
    };

    const macHostWin = await startAndAnswer(manager, "sess-mac-audio");
    expect(macHostWin.options.webPreferences?.partition).toBe("memento-rd-host");
    const macHandler = macHostWin.webContents.session?.displayMediaHandler;
    expect(macHandler).toBeTypeOf("function");

    const macResult = await new Promise<{ video?: unknown; audio?: unknown } | null>((resolve) => {
      macHandler!({ videoRequested: true, audioRequested: true }, resolve);
    });
    expect(macResult).toEqual({
      video: expect.objectContaining({ id: "screen:101:0" }),
      audio: "loopback",
    });

    // Switch active display and verify handler dynamically tracks display 202
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-mac-audio",
      command: { type: "switch_display", displayId: "202" },
    });
    const macDisplay2Result = await new Promise<{ video?: unknown; audio?: unknown } | null>((resolve) => {
      macHandler!({ videoRequested: true, audioRequested: true }, resolve);
    });
    expect(macDisplay2Result).toEqual({
      video: expect.objectContaining({ id: "screen:202:1" }),
      audio: "loopback",
    });

    await manager.closeActiveSession("done");
    expect(macHostWin.webContents.session?.setDisplayMediaRequestHandler).toHaveBeenLastCalledWith(null);

    // Linux must NOT request loopback audio
    await manager.dispose();
    manager = buildManager("linux", { withWindowSession: true });
    const linuxHostWin = await startAndAnswer(manager, "sess-linux-audio");
    const linuxHandler = linuxHostWin.webContents.session?.displayMediaHandler;
    const linuxResult = await new Promise<{ video?: unknown; audio?: unknown } | null>((resolve) => {
      linuxHandler!({ videoRequested: true, audioRequested: true }, resolve);
    });
    expect(linuxResult).toEqual({
      video: expect.objectContaining({ id: "screen:101:0" }),
    });
  });

  it("polls host clipboard automatically without echo loops and respects set_clipboard_sync", async () => {
    await manager.dispose();
    let clipText = "initial-mac-copy";
    clipboardRead = vi.fn(() => clipText);
    clipboardWrite = vi.fn((text: string) => {
      clipText = text;
    });
    manager = buildManager("darwin", { clipboardPollIntervalMs: 50 });

    const offerPromise = manager.handleDaemonCommand({
      type: "rd_offer",
      req_id: "req-clip",
      session_id: "sess-clip",
      sdp: "v=0\r\noffer",
      view_only: false,
    });
    await vi.waitFor(() => {
      expect(createdWindows).toHaveLength(2);
    });
    const hostWin = createdWindows[0]!;
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.answer, hostWin.webContents, {
      sessionId: "sess-clip",
      payload: { ok: true, sdp: "v=0\r\nanswer", type: "answer" },
    });
    await offerPromise;

    const getClipboardMessages = () =>
      hostWin.webContents.sent
        .filter(
          (item) =>
            item.channel === REMOTE_HOST_IPC_CHANNELS.command &&
            (item.payload as { type?: string; message?: { type?: string } })?.type === "send_host_message" &&
            (item.payload as { message?: { type?: string } })?.message?.type === "clipboard",
        )
        .map((item) => (item.payload as { message: { text: string } }).message.text);

    // Poller emits initial non-empty clipboard value once
    await vi.waitFor(() => {
      expect(getClipboardMessages()).toEqual(["initial-mac-copy"]);
    });

    // Incoming clipboard_set writes host clipboard and MUST NOT echo back to viewer
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-clip",
      command: { type: "clipboard_set", text: "from-viewer-phone" },
    });
    expect(clipboardWrite).toHaveBeenCalledWith("from-viewer-phone");
    await new Promise((r) => setTimeout(r, 140));
    expect(getClipboardMessages()).toEqual(["initial-mac-copy"]);

    // Subsequent host-side change IS pushed automatically
    clipText = "mac-copied-second";
    await vi.waitFor(() => {
      expect(getClipboardMessages()).toEqual(["initial-mac-copy", "mac-copied-second"]);
    });

    // Disabling sync pauses automatic pushes
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-clip",
      command: { type: "set_clipboard_sync", enabled: false },
    });
    clipText = "while-sync-disabled";
    await new Promise((r) => setTimeout(r, 140));
    expect(getClipboardMessages()).toEqual(["initial-mac-copy", "mac-copied-second"]);

    // Re-enabling sync resumes pushing changes
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-clip",
      command: { type: "set_clipboard_sync", enabled: true },
    });
    await vi.waitFor(() => {
      expect(getClipboardMessages()).toEqual(["initial-mac-copy", "mac-copied-second", "while-sync-disabled"]);
    });
  });

  it("handles chunked P2P file drop reception, collision suffixing, cancellation, close cleanup, and viewOnly rejection", async () => {
    const startSession = async (sessionId: string, viewOnly: boolean) => {
      const idxBefore = createdWindows.length;
      const promise = manager.handleDaemonCommand({
        type: "rd_offer",
        req_id: `req-${sessionId}`,
        session_id: sessionId,
        sdp: "v=0\r\noffer",
        view_only: viewOnly,
      });
      await vi.waitFor(() => {
        expect(createdWindows.length).toBeGreaterThanOrEqual(idxBefore + 2);
      });
      const hostWin = createdWindows[idxBefore]!;
      ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.answer, hostWin.webContents, {
        sessionId,
        payload: { ok: true, sdp: "v=0\r\nanswer", type: "answer" },
      });
      await promise;
      return hostWin;
    };

    const getHostMessages = (hostWin: FakeBrowserWindow) =>
      hostWin.webContents.sent
        .filter(
          (item) =>
            item.channel === REMOTE_HOST_IPC_CHANNELS.command &&
            (item.payload as { type?: string })?.type === "send_host_message",
        )
        .map((item) => (item.payload as { message: Record<string, unknown> }).message);

    // 1) Interactive session: full 5-chunk transfer -> ready, progress (at chunk 4), done + notice
    const hostWin = await startSession("sess-file", false);
    const chunks = [
      Buffer.from("Chunk-0-Hello-"),
      Buffer.from("Chunk-1-Memento-"),
      Buffer.from("Chunk-2-Remote-"),
      Buffer.from("Chunk-3-Desktop-"),
      Buffer.from("Chunk-4-中文测试!"),
    ];
    const fullBytes = Buffer.concat(chunks);

    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-file",
      command: { type: "file_start", transferId: "tx-1", name: "../escape/notes.txt", size: fullBytes.length },
    });
    for (let i = 0; i < chunks.length; i++) {
      await manager.handleDaemonCommand({
        type: "rd_control",
        session_id: "sess-file",
        command: { type: "file_chunk", transferId: "tx-1", index: i, data: chunks[i]!.toString("base64") },
      });
    }
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-file",
      command: { type: "file_end", transferId: "tx-1" },
    });

    const savedPath1 = join(downloadsDir, "notes.txt");
    expect(existsSync(savedPath1)).toBe(true);
    expect(readFileSync(savedPath1).equals(fullBytes)).toBe(true);

    const tx1Acks = getHostMessages(hostWin).filter((m) => m.type === "file_ack" && m.transferId === "tx-1");
    expect(tx1Acks).toEqual([
      { type: "file_ack", transferId: "tx-1", status: "ready", receivedBytes: 0 },
      {
        type: "file_ack",
        transferId: "tx-1",
        status: "progress",
        receivedBytes: chunks[0]!.length + chunks[1]!.length + chunks[2]!.length + chunks[3]!.length,
      },
      { type: "file_ack", transferId: "tx-1", status: "done", receivedBytes: fullBytes.length, savedPath: savedPath1 },
    ]);
    expect(getHostMessages(hostWin)).toContainEqual({
      type: "notice",
      level: "info",
      message: "已接收文件：notes.txt",
    });

    // 2) Collision suffixing: sending notes.txt again writes "notes (1).txt"
    const payload2 = Buffer.from("second-version");
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-file",
      command: { type: "file_start", transferId: "tx-2", name: "notes.txt", size: payload2.length },
    });
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-file",
      command: { type: "file_chunk", transferId: "tx-2", index: 0, data: payload2.toString("base64") },
    });
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-file",
      command: { type: "file_end", transferId: "tx-2" },
    });
    const savedPath2 = join(downloadsDir, "notes (1).txt");
    expect(existsSync(savedPath2)).toBe(true);
    expect(readFileSync(savedPath2).equals(payload2)).toBe(true);
    expect(readFileSync(savedPath1).equals(fullBytes)).toBe(true);

    // 3) file_cancel deletes incomplete .part file
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-file",
      command: { type: "file_start", transferId: "tx-cancel", name: "cancelled.bin", size: 100 },
    });
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-file",
      command: { type: "file_chunk", transferId: "tx-cancel", index: 0, data: Buffer.from("partial").toString("base64") },
    });
    expect(readdirSync(downloadsDir).some((f) => f.endsWith(".part"))).toBe(true);
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-file",
      command: { type: "file_cancel", transferId: "tx-cancel" },
    });
    expect(readdirSync(downloadsDir).some((f) => f.endsWith(".part"))).toBe(false);
    expect(existsSync(join(downloadsDir, "cancelled.bin"))).toBe(false);

    // 4) Incomplete transfer cleaned up automatically on closeActiveSession
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-file",
      command: { type: "file_start", transferId: "tx-orphan", name: "orphan.bin", size: 100 },
    });
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-file",
      command: { type: "file_chunk", transferId: "tx-orphan", index: 0, data: Buffer.from("abc").toString("base64") },
    });
    expect(readdirSync(downloadsDir).some((f) => f.endsWith(".part"))).toBe(true);
    await manager.closeActiveSession("remote_closed");
    expect(readdirSync(downloadsDir).some((f) => f.endsWith(".part"))).toBe(false);

    // 5) viewOnly mode hard-blocks file transfers with explicit file_ack error
    const viewOnlyWin = await startSession("sess-file-ro", true);
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-file-ro",
      command: { type: "file_start", transferId: "tx-ro", name: "blocked.txt", size: 10 },
    });
    expect(getHostMessages(viewOnlyWin)).toContainEqual({
      type: "file_ack",
      transferId: "tx-ro",
      status: "error",
      error: "仅观看模式禁止传输文件",
    });
    expect(existsSync(join(downloadsDir, "blocked.txt"))).toBe(false);
  });

  it("handles lock_screen and set_auto_lock on disconnect while blocking both in viewOnly mode", async () => {
    const startSession = async (sessionId: string, viewOnly: boolean) => {
      const idxBefore = createdWindows.length;
      const promise = manager.handleDaemonCommand({
        type: "rd_offer",
        req_id: `req-${sessionId}`,
        session_id: sessionId,
        sdp: "v=0\r\noffer",
        view_only: viewOnly,
      });
      await vi.waitFor(() => {
        expect(createdWindows.length).toBeGreaterThanOrEqual(idxBefore + 2);
      });
      const hostWin = createdWindows[idxBefore]!;
      ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.answer, hostWin.webContents, {
        sessionId,
        payload: { ok: true, sdp: "v=0\r\nanswer", type: "answer" },
      });
      await promise;
      return { hostWin, injector: createdInjectors[createdInjectors.length - 1]! };
    };

    // viewOnly blocks both lock_screen and set_auto_lock
    const ro = await startSession("sess-lock-ro", true);
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-lock-ro",
      command: { type: "lock_screen" },
    });
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-lock-ro",
      command: { type: "set_auto_lock", enabled: true },
    });
    await manager.closeActiveSession("remote_closed");
    expect(ro.injector.lockScreen).not.toHaveBeenCalled();

    // Interactive mode invokes lockScreen on lock_screen and before dispose() when auto-lock enabled
    const callOrder: string[] = [];
    const rw = await startSession("sess-lock-rw", false);
    rw.injector.releaseAllKeys.mockImplementation(() => {
      callOrder.push("releaseAllKeys");
    });
    rw.injector.lockScreen.mockImplementation(() => {
      callOrder.push("lockScreen");
    });
    rw.injector.dispose.mockImplementation(() => {
      callOrder.push("dispose");
    });

    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-lock-rw",
      command: { type: "lock_screen" },
    });
    expect(rw.injector.lockScreen).toHaveBeenCalledTimes(1);
    expect(rw.hostWin.webContents.sent).toContainEqual({
      channel: REMOTE_HOST_IPC_CHANNELS.command,
      payload: {
        type: "send_host_message",
        sessionId: "sess-lock-rw",
        message: { type: "notice", level: "info", message: "已锁定远端设备屏幕" },
      },
    });

    callOrder.length = 0;
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-lock-rw",
      command: { type: "set_auto_lock", enabled: true },
    });
    await manager.closeActiveSession("remote_closed");
    expect(callOrder).toEqual(["releaseAllKeys", "lockScreen", "dispose"]);
  });

  it("remote-host.html uses >=30s disconnect grace, getDisplayMedia loopback audio + fallback, in-place ICE restart, and keyframe recovery", async () => {
    const hostHtml = readFileSync(join(desktopRoot, "static/remote-host.html"), "utf8");
    const graceMatch = /const\s+DISCONNECT_GRACE_MS\s*=\s*(\d+)/.exec(hostHtml);
    expect(graceMatch).not.toBeNull();
    expect(Number(graceMatch?.[1])).toBeGreaterThanOrEqual(30_000);

    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(hostHtml);
    expect(scriptMatch).not.toBeNull();

    type CmdCb = (cmd: Record<string, unknown>) => void;
    let onCmdCb: CmdCb | null = null;
    const answers: Array<{ sessionId: string; payload: Record<string, unknown> }> = [];
    const endedCalls: Array<{ sessionId: string; reason: string }> = [];

    const makeTrack = (kind: "video" | "audio") => ({
      kind,
      readyState: "live",
      enabled: true,
      contentHint: "",
      onended: null as (() => void) | null,
      stop: vi.fn(),
    });
    const makeStream = (videoTracks: ReturnType<typeof makeTrack>[], audioTracks: ReturnType<typeof makeTrack>[]) => ({
      getVideoTracks: () => videoTracks,
      getAudioTracks: () => audioTracks,
      getTracks: () => [...videoTracks, ...audioTracks],
    });

    const createdPcs: Array<{
      signalingState: string;
      connectionState: string;
      iceConnectionState: string;
      setRemoteDescription: ReturnType<typeof vi.fn>;
      createAnswer: ReturnType<typeof vi.fn>;
      setLocalDescription: ReturnType<typeof vi.fn>;
      addIceCandidate: ReturnType<typeof vi.fn>;
      addTrack: ReturnType<typeof vi.fn>;
      getTransceivers: ReturnType<typeof vi.fn>;
      setConfiguration: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
      videoSender: {
        getParameters: ReturnType<typeof vi.fn>;
        setParameters: ReturnType<typeof vi.fn>;
        replaceTrack: ReturnType<typeof vi.fn>;
      } | null;
      audioSender: {
        replaceTrack: ReturnType<typeof vi.fn>;
      } | null;
      ondatachannel: ((ev: { channel: Record<string, unknown> }) => void) | null;
      onconnectionstatechange: (() => void) | null;
    }> = [];

    class FakeRTCPeerConnection {
      signalingState = "stable";
      connectionState = "connected";
      iceConnectionState = "connected";
      sctp: { maxMessageSize: number } | undefined = undefined;
      ondatachannel: ((ev: { channel: Record<string, unknown> }) => void) | null = null;
      onconnectionstatechange: (() => void) | null = null;
      oniceconnectionstatechange: (() => void) | null = null;
      onicecandidate: ((ev: { candidate: unknown }) => void) | null = null;
      videoSender: {
        getParameters: ReturnType<typeof vi.fn>;
        setParameters: ReturnType<typeof vi.fn>;
        replaceTrack: ReturnType<typeof vi.fn>;
      } | null = null;
      audioSender: { replaceTrack: ReturnType<typeof vi.fn> } | null = null;

      setRemoteDescription = vi.fn(async () => undefined);
      createAnswer = vi.fn(async () => ({ type: "answer", sdp: "v=0\r\nfake-answer\r\n" }));
      setLocalDescription = vi.fn(async () => undefined);
      addIceCandidate = vi.fn(async () => undefined);
      getTransceivers = vi.fn(() => []);
      setConfiguration = vi.fn();
      close = vi.fn(() => {
        this.signalingState = "closed";
        this.connectionState = "closed";
      });
      addTrack = vi.fn((track: { kind: string }) => {
        if (track.kind === "video") {
          const sender = {
            getParameters: vi.fn(() => ({ encodings: [{}] })),
            setParameters: vi.fn(async () => undefined),
            replaceTrack: vi.fn(async () => undefined),
          };
          this.videoSender = sender;
          return sender;
        }
        const audioSender = { replaceTrack: vi.fn(async () => undefined) };
        this.audioSender = audioSender;
        return audioSender;
      });

      constructor() {
        createdPcs.push(this);
      }
    }

    let getDisplayMediaImpl = vi.fn(async () => makeStream([makeTrack("video")], [makeTrack("audio")]));
    const getUserMediaImpl = vi.fn(async () => makeStream([makeTrack("video")], []));

    const sandbox: Record<string, unknown> = {
      window: {
        mementoRemoteHost: {
          onCommand: (cb: CmdCb) => {
            onCmdCb = cb;
          },
          sendAnswer: (sessionId: string, payload: Record<string, unknown>) => {
            answers.push({ sessionId, payload });
          },
          sendIce: vi.fn(),
          sendInput: vi.fn(),
          sendState: vi.fn(),
          sendEnded: (sessionId: string, reason: string) => {
            endedCalls.push({ sessionId, reason });
          },
        },
      },
      navigator: {
        mediaDevices: {
          getDisplayMedia: (...args: unknown[]) => getDisplayMediaImpl(...(args as [])),
          getUserMedia: (...args: unknown[]) => getUserMediaImpl(...(args as [])),
        },
      },
      RTCPeerConnection: FakeRTCPeerConnection,
      RTCRtpSender: {},
      TextDecoder,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      Date,
      Math,
      JSON,
      Object,
      Array,
      Number,
      String,
      Boolean,
      Error,
      Uint8Array,
      ArrayBuffer,
    };

    runInNewContext(scriptMatch![1]!, sandbox);
    expect(onCmdCb).toBeTypeOf("function");

    // 1) Initial offer with audio=true prefers getDisplayMedia loopback capture
    onCmdCb!({
      type: "start_offer",
      sessionId: "vm-sess-1",
      sdp: "v=0\r\noffer-1\r\n",
      sourceId: "screen:101:0",
      quality: "hd",
      audio: true,
    });

    await vi.waitFor(() => {
      expect(answers).toHaveLength(1);
    });
    expect(getDisplayMediaImpl).toHaveBeenCalledTimes(1);
    expect(getUserMediaImpl).not.toHaveBeenCalled();
    expect(answers[0]?.payload).toMatchObject({ ok: true, audio: true, audioDegraded: false });
    expect(createdPcs).toHaveLength(1);

    // 2) In-place ICE restart reuses the exact same RTCPeerConnection without recapturing media
    onCmdCb!({
      type: "start_offer",
      iceRestart: true,
      sessionId: "vm-sess-1",
      sdp: "v=0\r\noffer-ice-restart\r\n",
      sourceId: "screen:101:0",
      quality: "hd",
      audio: true,
    });
    await vi.waitFor(() => {
      expect(answers).toHaveLength(2);
    });
    expect(createdPcs).toHaveLength(1);
    expect(getDisplayMediaImpl).toHaveBeenCalledTimes(1);
    expect(createdPcs[0]!.setRemoteDescription).toHaveBeenCalledTimes(2);
    expect(answers[1]?.payload).toMatchObject({ ok: true, iceRestart: true });

    // 3) request_keyframe nudges maxBitrate by ~1% and restores original target bitrate
    const videoSender = createdPcs[0]!.videoSender!;
    videoSender.setParameters.mockClear();
    onCmdCb!({ type: "request_keyframe", sessionId: "vm-sess-1" });
    await vi.waitFor(() => {
      expect(videoSender.setParameters).toHaveBeenCalledTimes(2);
    });
    const firstBitrate = (videoSender.setParameters.mock.calls[0]?.[0] as { encodings: Array<{ maxBitrate: number }> })
      .encodings[0]?.maxBitrate;
    const secondBitrate = (videoSender.setParameters.mock.calls[1]?.[0] as { encodings: Array<{ maxBitrate: number }> })
      .encodings[0]?.maxBitrate;
    expect(firstBitrate).toBeLessThan(secondBitrate!);
    expect(secondBitrate).toBe(18_000_000);

    // 4) When getDisplayMedia fails on a fresh session, captureDesktopStream gracefully falls back to getUserMedia
    getDisplayMediaImpl = vi.fn(async () => {
      throw new Error("not supported");
    });
    onCmdCb!({
      type: "start_offer",
      sessionId: "vm-sess-2",
      sdp: "v=0\r\noffer-2\r\n",
      sourceId: "screen:101:0",
      quality: "hd",
      audio: true,
    });
    await vi.waitFor(() => {
      expect(answers).toHaveLength(3);
    });
    expect(getDisplayMediaImpl).toHaveBeenCalledTimes(1);
    expect(getUserMediaImpl).toHaveBeenCalled();
    expect(answers[2]?.payload).toMatchObject({ ok: true, audio: false, audioDegraded: true });

    // Stop cleanly so no timers linger
    onCmdCb!({ type: "stop", sessionId: "vm-sess-2" });
    expect(endedCalls).toHaveLength(0);
  });

  it("remote-host.html pre-attaches silent audio track when starting muted and hot-unmutes mid-session without reconnect", async () => {
    const hostHtml = readFileSync(join(desktopRoot, "static/remote-host.html"), "utf8");
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(hostHtml);
    expect(scriptMatch).not.toBeNull();

    type CmdCb = (cmd: Record<string, unknown>) => void;
    let onCmdCb: CmdCb | null = null;
    const answers: Array<{ sessionId: string; payload: Record<string, unknown> }> = [];
    const sentChannelMessages: Array<Record<string, unknown>> = [];

    const makeTrack = (kind: "video" | "audio", id: string) => ({
      id,
      kind,
      readyState: "live",
      enabled: true,
      contentHint: "",
      onended: null as (() => void) | null,
      stop: vi.fn(function (this: { readyState: string }) {
        this.readyState = "ended";
      }),
    });
    const makeStream = (videoTracks: ReturnType<typeof makeTrack>[], audioTracks: ReturnType<typeof makeTrack>[]) => ({
      getVideoTracks: () => videoTracks,
      getAudioTracks: () => audioTracks,
      getTracks: () => [...videoTracks, ...audioTracks],
    });

    const silentAudioTrack = makeTrack("audio", "silent-audio-1");
    const audioCtxClose = vi.fn(async () => undefined);
    class FakeAudioContext {
      createMediaStreamDestination = vi.fn(() => ({
        stream: makeStream([], [silentAudioTrack]),
      }));
      close = audioCtxClose;
    }

    const createdPcs: Array<{
      createAnswer: ReturnType<typeof vi.fn>;
      addTrack: ReturnType<typeof vi.fn>;
      audioSender: { replaceTrack: ReturnType<typeof vi.fn> } | null;
      ondatachannel: ((ev: { channel: Record<string, unknown> }) => void) | null;
    }> = [];

    class FakeRTCPeerConnection {
      signalingState = "stable";
      connectionState = "connected";
      iceConnectionState = "connected";
      sctp: { maxMessageSize: number } | undefined = undefined;
      ondatachannel: ((ev: { channel: Record<string, unknown> }) => void) | null = null;
      onconnectionstatechange: (() => void) | null = null;
      oniceconnectionstatechange: (() => void) | null = null;
      onicecandidate: ((ev: { candidate: unknown }) => void) | null = null;
      audioSender: { replaceTrack: ReturnType<typeof vi.fn> } | null = null;

      setRemoteDescription = vi.fn(async () => undefined);
      createAnswer = vi.fn(async () => ({ type: "answer", sdp: "v=0\r\nfake-answer\r\n" }));
      setLocalDescription = vi.fn(async () => undefined);
      addIceCandidate = vi.fn(async () => undefined);
      getTransceivers = vi.fn(() => []);
      close = vi.fn();
      addTrack = vi.fn((track: { kind: string }) => {
        if (track.kind === "video") {
          return {
            getParameters: vi.fn(() => ({ encodings: [{}] })),
            setParameters: vi.fn(async () => undefined),
            replaceTrack: vi.fn(async () => undefined),
          };
        }
        const sender = { replaceTrack: vi.fn(async () => undefined) };
        this.audioSender = sender;
        return sender;
      });

      constructor() {
        createdPcs.push(this);
      }
    }

    const hotAudioTrack = makeTrack("audio", "hot-loopback-audio-1");
    const hotDummyVideo = makeTrack("video", "hot-dummy-video");
    const getDisplayMediaImpl = vi.fn(async (constraints?: { audio?: boolean }) =>
      constraints?.audio
        ? makeStream([hotDummyVideo], [hotAudioTrack])
        : makeStream([makeTrack("video", "main-video-1")], []),
    );
    const getUserMediaImpl = vi.fn(async () => makeStream([makeTrack("video", "main-video-fallback")], []));

    const sandbox: Record<string, unknown> = {
      window: {
        AudioContext: FakeAudioContext,
        mementoRemoteHost: {
          onCommand: (cb: CmdCb) => {
            onCmdCb = cb;
          },
          sendAnswer: (sessionId: string, payload: Record<string, unknown>) => {
            answers.push({ sessionId, payload });
          },
          sendIce: vi.fn(),
          sendInput: vi.fn(),
          sendState: vi.fn(),
          sendEnded: vi.fn(),
        },
      },
      navigator: {
        mediaDevices: {
          getDisplayMedia: (...args: unknown[]) => getDisplayMediaImpl(...(args as [])),
          getUserMedia: (...args: unknown[]) => getUserMediaImpl(...(args as [])),
        },
      },
      RTCPeerConnection: FakeRTCPeerConnection,
      RTCRtpSender: {},
      TextDecoder,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      Date,
      Math,
      JSON,
      Object,
      Array,
      Number,
      String,
      Boolean,
      Error,
      Uint8Array,
      ArrayBuffer,
    };

    runInNewContext(scriptMatch![1]!, sandbox);

    // 1) Connect muted (audio: false): silent audio track is pre-attached with enabled=false
    onCmdCb!({
      type: "start_offer",
      sessionId: "vm-hot-audio",
      sdp: "v=0\r\noffer-muted\r\n",
      sourceId: "screen:101:0",
      quality: "hd",
      audio: false,
    });
    await vi.waitFor(() => {
      expect(answers).toHaveLength(1);
    });
    expect(answers[0]?.payload).toMatchObject({ ok: true, audio: false, audioDegraded: false });
    expect(createdPcs).toHaveLength(1);
    expect(silentAudioTrack.enabled).toBe(false);
    expect(createdPcs[0]!.addTrack).toHaveBeenCalledWith(silentAudioTrack, expect.anything());
    expect(createdPcs[0]!.audioSender).not.toBeNull();

    // Attach fake control channel to capture any error notices
    const fakeChannel = {
      label: "rd-control",
      readyState: "open",
      send: vi.fn((raw: string) => sentChannelMessages.push(JSON.parse(raw) as Record<string, unknown>)),
      close: vi.fn(),
      onopen: null as (() => void) | null,
      onmessage: null as ((e: { data: string }) => void) | null,
      onclose: null as (() => void) | null,
      onerror: null as (() => void) | null,
    };
    createdPcs[0]!.ondatachannel?.({ channel: fakeChannel });

    // 2) Hot mid-session unmute: captures loopback audio and calls audioSender.replaceTrack without renegotiation
    onCmdCb!({ type: "set_audio", sessionId: "vm-hot-audio", enabled: true });
    await vi.waitFor(() => {
      expect(createdPcs[0]!.audioSender!.replaceTrack).toHaveBeenCalledWith(hotAudioTrack);
    });
    expect(createdPcs).toHaveLength(1);
    expect(createdPcs[0]!.createAnswer).toHaveBeenCalledTimes(1);
    expect(hotDummyVideo.stop).toHaveBeenCalledTimes(1);
    expect(sentChannelMessages.filter((m) => m.type === "notice")).toHaveLength(0);

    // 3) Mute again: swaps back to disabled silentAudioTrack and stops live loopback track
    onCmdCb!({ type: "set_audio", sessionId: "vm-hot-audio", enabled: false });
    await vi.waitFor(() => {
      expect(createdPcs[0]!.audioSender!.replaceTrack).toHaveBeenCalledWith(silentAudioTrack);
      expect(hotAudioTrack.stop).toHaveBeenCalledTimes(1);
    });
    expect(silentAudioTrack.enabled).toBe(false);

    // 4) Cleanup stops silentAudioTrack and closes AudioContext
    onCmdCb!({ type: "stop", sessionId: "vm-hot-audio" });
    expect(silentAudioTrack.stop).toHaveBeenCalledTimes(1);
    expect(audioCtxClose).toHaveBeenCalledTimes(1);

    // 5) Fallback when AudioContext is unavailable: binds existing audio transceiver sender for hot unmute
    delete (sandbox.window as Record<string, unknown>).AudioContext;
    const transceiverSender = { replaceTrack: vi.fn(async () => undefined) };
    const origGetTransceivers = FakeRTCPeerConnection.prototype;
    expect(origGetTransceivers).toBeDefined();
    const fallbackHotAudio = makeTrack("audio", "fallback-hot-audio");
    getDisplayMediaImpl.mockImplementation(async (constraints?: { audio?: boolean }) =>
      constraints?.audio
        ? makeStream([], [fallbackHotAudio])
        : makeStream([makeTrack("video", "fallback-main-video")], []),
    );
    sandbox.RTCPeerConnection = class extends FakeRTCPeerConnection {
      override getTransceivers = vi.fn(() => [{ kind: "audio", sender: transceiverSender }]);
    };
    onCmdCb!({
      type: "start_offer",
      sessionId: "vm-hot-audio-fallback",
      sdp: "v=0\r\noffer-muted-fallback\r\n",
      sourceId: "screen:101:0",
      quality: "hd",
      audio: false,
    });
    await vi.waitFor(() => {
      expect(answers).toHaveLength(2);
    });
    onCmdCb!({ type: "set_audio", sessionId: "vm-hot-audio-fallback", enabled: true });
    await vi.waitFor(() => {
      expect(transceiverSender.replaceTrack).toHaveBeenCalledWith(fallbackHotAudio);
    });
    onCmdCb!({ type: "stop", sessionId: "vm-hot-audio-fallback" });
  });

  it("manages privacy black screen windows with content protection & click-through on macOS/Windows, rejects Linux & viewOnly, and cleans up on close", async () => {
    const privacyHtml = readFileSync(join(desktopRoot, "static/remote-privacy.html"), "utf8");
    expect(privacyHtml).toContain("#000000");
    expect(privacyHtml).toContain("远程会话隐私保护中");
    expect(/\p{Extended_Pictographic}/u.test(privacyHtml)).toBe(false);

    const startSession = async (mgr: RemoteDesktopHostManager, sessionId: string, viewOnly: boolean) => {
      const idxBefore = createdWindows.length;
      const promise = mgr.handleDaemonCommand({
        type: "rd_offer",
        req_id: `req-${sessionId}`,
        session_id: sessionId,
        sdp: "v=0\r\noffer",
        view_only: viewOnly,
      });
      await vi.waitFor(() => {
        expect(createdWindows.length).toBeGreaterThanOrEqual(idxBefore + 2);
      });
      const hostWin = createdWindows[idxBefore]!;
      const hudWin = createdWindows[idxBefore + 1]!;
      ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.answer, hostWin.webContents, {
        sessionId,
        payload: { ok: true, sdp: "v=0\r\nanswer", type: "answer" },
      });
      await promise;
      return { hostWin, hudWin };
    };

    const getHostMessages = (hostWin: FakeBrowserWindow) =>
      hostWin.webContents.sent
        .filter(
          (item) =>
            item.channel === REMOTE_HOST_IPC_CHANNELS.command &&
            (item.payload as { type?: string })?.type === "send_host_message",
        )
        .map((item) => (item.payload as { message: Record<string, unknown> }).message);

    // 1) macOS interactive session: enables 2 pitch-black privacy windows across 2 displays
    const mac = await startSession(manager, "sess-priv-mac", false);
    const winCountBefore = createdWindows.length;
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-priv-mac",
      command: { type: "set_privacy_screen", enabled: true },
    });

    expect(createdWindows.length).toBe(winCountBefore + 2);
    const privWins = createdWindows.slice(winCountBefore);
    for (const w of privWins) {
      expect(w.options.frame).toBe(false);
      expect(w.options.backgroundColor).toBe("#000000");
      expect(w.options.alwaysOnTop).toBe(true);
      expect(w.options.skipTaskbar).toBe(true);
      expect(w.options.focusable).toBe(false);
      expect(w.setContentProtection).toHaveBeenCalledWith(true);
      expect(w.setIgnoreMouseEvents).toHaveBeenCalledWith(true);
      expect(w.alwaysOnTopArgs).toEqual([true, "screen-saver"]);
      expect(w.loadedFile?.path).toContain("remote-privacy.html");
      expect(w.shown).toBe(true);
    }
    expect(getHostMessages(mac.hostWin)).toContainEqual({
      type: "privacy_state",
      enabled: true,
      supported: true,
    });

    // Disabling destroys all privacy windows
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-priv-mac",
      command: { type: "set_privacy_screen", enabled: false },
    });
    expect(privWins.every((w) => w.isDestroyed())).toBe(true);
    expect(getHostMessages(mac.hostWin)).toContainEqual({
      type: "privacy_state",
      enabled: false,
      supported: true,
    });

    // Re-enable and verify HUD disconnect destroys all privacy windows immediately
    const winCountBefore2 = createdWindows.length;
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-priv-mac",
      command: { type: "set_privacy_screen", enabled: true },
    });
    const privWins2 = createdWindows.slice(winCountBefore2);
    expect(privWins2).toHaveLength(2);
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.hudDisconnect, mac.hudWin.webContents);
    await vi.waitFor(() => {
      expect(manager.currentSessionId).toBeNull();
    });
    expect(privWins2.every((w) => w.isDestroyed())).toBe(true);

    // 2) Windows supports privacy screen identically
    await manager.dispose();
    manager = buildManager("win32");
    const winSess = await startSession(manager, "sess-priv-win", false);
    const winIdx = createdWindows.length;
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-priv-win",
      command: { type: "set_privacy_screen", enabled: true },
    });
    const winPrivWins = createdWindows.slice(winIdx);
    expect(winPrivWins).toHaveLength(2);
    expect(winPrivWins[0]!.setContentProtection).toHaveBeenCalledWith(true);
    expect(winPrivWins[0]!.setIgnoreMouseEvents).toHaveBeenCalledWith(true);
    expect(getHostMessages(winSess.hostWin)).toContainEqual({
      type: "privacy_state",
      enabled: true,
      supported: true,
    });
    await manager.closeActiveSession("done");
    expect(winPrivWins.every((w) => w.isDestroyed())).toBe(true);

    // 3) Linux declines privacy screen gracefully without blacking out capture
    await manager.dispose();
    manager = buildManager("linux");
    const linuxSess = await startSession(manager, "sess-priv-linux", false);
    const linuxIdx = createdWindows.length;
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-priv-linux",
      command: { type: "set_privacy_screen", enabled: true },
    });
    expect(createdWindows.length).toBe(linuxIdx);
    expect(getHostMessages(linuxSess.hostWin)).toContainEqual({
      type: "privacy_state",
      enabled: false,
      supported: false,
      message: "当前系统暂不支持防窥黑屏（仅支持 macOS 与 Windows）",
    });

    // 4) viewOnly hard-blocks set_privacy_screen
    await manager.dispose();
    manager = buildManager("darwin");
    const roSess = await startSession(manager, "sess-priv-ro", true);
    const roIdx = createdWindows.length;
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-priv-ro",
      command: { type: "set_privacy_screen", enabled: true },
    });
    expect(createdWindows.length).toBe(roIdx);
    expect(getHostMessages(roSess.hostWin)).toContainEqual(
      expect.objectContaining({ type: "privacy_state", enabled: false }),
    );
  });

  it("syncs clipboard images bidirectionally with echo-loop suppression and oversized JPEG resize fallback", async () => {
    await manager.dispose();

    const makeFakeImage = (opts: {
      png: Buffer;
      jpeg82?: Buffer;
      resizedJpeg72?: Buffer;
      width?: number;
      height?: number;
    }): RemoteDesktopNativeImageLike => ({
      isEmpty: () => opts.png.length === 0,
      toPNG: () => opts.png,
      toJPEG: (q: number) => (q <= 72 ? (opts.resizedJpeg72 ?? opts.jpeg82 ?? opts.png) : (opts.jpeg82 ?? opts.png)),
      getSize: () => ({ width: opts.width ?? 1920, height: opts.height ?? 1080 }),
      resize: ({ width }) =>
        makeFakeImage({
          png: opts.png,
          jpeg82: opts.jpeg82,
          resizedJpeg72: opts.resizedJpeg72,
          width: width ?? 1280,
          height: opts.height ?? 720,
        }),
    });

    const emptyImg = makeFakeImage({ png: Buffer.alloc(0) });
    let currentClipImage: RemoteDesktopNativeImageLike = makeFakeImage({ png: Buffer.from("host-screenshot-1") });
    const writeImageMock = vi.fn((img: RemoteDesktopNativeImageLike) => {
      currentClipImage = img;
    });

    manager = buildManager("darwin", {
      clipboardPollIntervalMs: 50,
      clipboard: {
        readText: () => "",
        writeText: vi.fn(),
        readImage: () => currentClipImage,
        writeImage: writeImageMock,
      },
      createNativeImageFromBuffer: (buf: Buffer) => makeFakeImage({ png: buf }),
    });

    const offerPromise = manager.handleDaemonCommand({
      type: "rd_offer",
      req_id: "req-clip-img",
      session_id: "sess-clip-img",
      sdp: "v=0\r\noffer",
      view_only: false,
    });
    await vi.waitFor(() => {
      expect(createdWindows).toHaveLength(2);
    });
    const hostWin = createdWindows[0]!;
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.answer, hostWin.webContents, {
      sessionId: "sess-clip-img",
      payload: { ok: true, sdp: "v=0\r\nanswer", type: "answer" },
    });
    await offerPromise;

    const getImageMessages = () =>
      hostWin.webContents.sent
        .filter(
          (item) =>
            item.channel === REMOTE_HOST_IPC_CHANNELS.command &&
            (item.payload as { type?: string; message?: { type?: string } })?.type === "send_host_message" &&
            (item.payload as { message?: { type?: string } })?.message?.type === "clipboard_image",
        )
        .map((item) => (item.payload as { message: { mime: string; data: string } }).message);

    // 1) Poller pushes initial host clipboard image once (PNG)
    await vi.waitFor(() => {
      expect(getImageMessages()).toEqual([
        { type: "clipboard_image", mime: "image/png", data: Buffer.from("host-screenshot-1").toString("base64") },
      ]);
    });

    // 2) Viewer writes image -> writeImage called and MUST NOT echo back to viewer
    const viewerImgB64 = Buffer.from("viewer-pasted-image").toString("base64");
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-clip-img",
      command: { type: "clipboard_set_image", mime: "image/png", data: viewerImgB64 },
    });
    expect(writeImageMock).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 140));
    expect(getImageMessages()).toHaveLength(1);

    // 3) Oversized PNG (>196,608 b64 chars) falls back to resized JPEG(72)
    const oversizedBuf = Buffer.alloc(REMOTE_DESKTOP_MAX_CLIPBOARD_IMAGE_B64, 0xab);
    const compactJpeg = Buffer.from("compact-jpeg-bytes");
    currentClipImage = makeFakeImage({
      png: oversizedBuf,
      jpeg82: oversizedBuf,
      resizedJpeg72: compactJpeg,
      width: 2560,
      height: 1440,
    });
    await vi.waitFor(() => {
      expect(getImageMessages()).toHaveLength(2);
    });
    expect(getImageMessages()[1]).toEqual({
      type: "clipboard_image",
      mime: "image/jpeg",
      data: compactJpeg.toString("base64"),
    });

    // Empty clipboard image sends nothing further
    currentClipImage = emptyImg;
    await new Promise((r) => setTimeout(r, 100));
    expect(getImageMessages()).toHaveLength(2);
  });

  it("never re-runs synchronous PNG/JPEG compression on unchanged clipboard images and skips polling when OS clipboard sequence number is unchanged", async () => {
    const pngSpy1 = vi.fn(() => Buffer.from("large-2560x1476-screenshot-1"));
    const bitmap1 = Buffer.alloc(64 * 1024, 0x3a);
    const pngSpy2 = vi.fn(() => Buffer.from("large-2560x1476-screenshot-2"));
    const bitmap2 = Buffer.alloc(64 * 1024, 0x7c);

    const img1: RemoteDesktopNativeImageLike = {
      isEmpty: () => false,
      toPNG: pngSpy1,
      toJPEG: vi.fn(() => Buffer.from("jpeg-1")),
      toBitmap: () => bitmap1,
      getSize: () => ({ width: 2560, height: 1476 }),
      resize: () => img1,
    };
    const img2: RemoteDesktopNativeImageLike = {
      isEmpty: () => false,
      toPNG: pngSpy2,
      toJPEG: vi.fn(() => Buffer.from("jpeg-2")),
      toBitmap: () => bitmap2,
      getSize: () => ({ width: 2560, height: 1476 }),
      resize: () => img2,
    };

    let currentImg: RemoteDesktopNativeImageLike = img1;
    let currentFormats = ["image/png"];
    let emitClipSeq: ((seq: number) => void) | undefined;
    const readTextSpy = vi.fn(() => "");
    const readImageSpy = vi.fn(() => currentImg);

    manager = buildManager("win32", {
      clipboardPollIntervalMs: 30,
      clipboard: {
        readText: readTextSpy,
        writeText: vi.fn(),
        availableFormats: () => currentFormats,
        readImage: readImageSpy,
        writeImage: vi.fn(),
      },
      createInputInjector: (opts) => {
        emitClipSeq = opts.onClipboardSeq;
        return {
          setViewOnly: vi.fn(),
          setActiveDisplay: vi.fn(),
          handleInput: vi.fn(),
          releaseAllKeys: vi.fn(),
          lockScreen: vi.fn(),
          dispose: vi.fn(),
        };
      },
    });

    const offerPromise = manager.handleDaemonCommand({
      type: "rd_offer",
      req_id: "req-clip-fast",
      session_id: "sess-clip-fast",
      sdp: "v=0\r\noffer",
      view_only: false,
    });
    await vi.waitFor(() => {
      expect(createdWindows).toHaveLength(2);
    });
    const hostWin = createdWindows[0]!;
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.answer, hostWin.webContents, {
      sessionId: "sess-clip-fast",
      payload: { ok: true, sdp: "v=0\r\nanswer", type: "answer" },
    });
    await offerPromise;

    const getImageMessages = () =>
      hostWin.webContents.sent
        .filter(
          (item) =>
            item.channel === REMOTE_HOST_IPC_CHANNELS.command &&
            (item.payload as { type?: string; message?: { type?: string } })?.type === "send_host_message" &&
            (item.payload as { message?: { type?: string } })?.message?.type === "clipboard_image",
        )
        .map((item) => (item.payload as { message: { mime: string; data: string } }).message);

    // 1) Initial screenshot encoded & sent ONCE; repeated polls MUST NOT re-invoke toPNG()!
    await vi.waitFor(() => {
      expect(getImageMessages()).toHaveLength(1);
    });
    await new Promise((r) => setTimeout(r, 140));
    expect(pngSpy1).toHaveBeenCalledTimes(1);

    // 2) Once OS clipboard sequence number is known and unchanged, poll skips readText/readImage completely (0ms!)
    emitClipSeq?.(42);
    await new Promise((r) => setTimeout(r, 80));
    const readsAfterSeqLock = readTextSpy.mock.calls.length;
    const imgReadsAfterSeqLock = readImageSpy.mock.calls.length;
    await new Promise((r) => setTimeout(r, 130));
    expect(readTextSpy.mock.calls.length).toBe(readsAfterSeqLock);
    expect(readImageSpy.mock.calls.length).toBe(imgReadsAfterSeqLock);

    // 3) When OS clipboard sequence increments with a new image, it encodes & pushes the new image once
    currentImg = img2;
    emitClipSeq?.(43);
    await vi.waitFor(() => {
      expect(getImageMessages()).toHaveLength(2);
    });
    await new Promise((r) => setTimeout(r, 120));
    expect(pngSpy2).toHaveBeenCalledTimes(1);

    // 4) When availableFormats has no image format, readImage is not called even if sequence changes
    currentFormats = ["text/plain"];
    const imgReadsBeforeText = readImageSpy.mock.calls.length;
    emitClipSeq?.(44);
    await new Promise((r) => setTimeout(r, 100));
    expect(readImageSpy.mock.calls.length).toBe(imgReadsBeforeText);
  });

  it("handles bidirectional file browser (fs_list), chunked download (meta/chunks/end, cancel, >50MB, viewOnly), and upload to targetDir", async () => {
    // Prepare fixture files in temp homeDir
    mkdirSync(join(homeDir, "Desktop"), { recursive: true });
    mkdirSync(join(homeDir, "Documents"), { recursive: true });
    mkdirSync(join(homeDir, "alpha-dir"), { recursive: true });
    const smallFilePath = join(homeDir, "report.txt");
    const multiChunkPayload = Buffer.alloc(REMOTE_DESKTOP_FILE_CHUNK_BYTES * 2 + 1234, 0x42);
    writeFileSync(smallFilePath, multiChunkPayload);

    const cancelFilePath = join(homeDir, "cancel-me.bin");
    writeFileSync(cancelFilePath, Buffer.alloc(REMOTE_DESKTOP_FILE_CHUNK_BYTES * 16, 0x55));

    // Sparse >50MB file (zero disk cost, real stat.size > REMOTE_DESKTOP_MAX_FILE_BYTES)
    const hugeFilePath = join(homeDir, "huge.bin");
    const hugeFd = await import("node:fs/promises").then((fs) => fs.open(hugeFilePath, "w"));
    await hugeFd.truncate(REMOTE_DESKTOP_MAX_FILE_BYTES + 1024);
    await hugeFd.close();

    const startSession = async (sessionId: string, viewOnly: boolean) => {
      const idxBefore = createdWindows.length;
      const promise = manager.handleDaemonCommand({
        type: "rd_offer",
        req_id: `req-${sessionId}`,
        session_id: sessionId,
        sdp: "v=0\r\noffer",
        view_only: viewOnly,
      });
      await vi.waitFor(() => {
        expect(createdWindows.length).toBeGreaterThanOrEqual(idxBefore + 2);
      });
      const hostWin = createdWindows[idxBefore]!;
      ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.answer, hostWin.webContents, {
        sessionId,
        payload: { ok: true, sdp: "v=0\r\nanswer", type: "answer" },
      });
      await promise;
      return hostWin;
    };

    const getHostMessages = (hostWin: FakeBrowserWindow) =>
      hostWin.webContents.sent
        .filter(
          (item) =>
            item.channel === REMOTE_HOST_IPC_CHANNELS.command &&
            (item.payload as { type?: string })?.type === "send_host_message",
        )
        .map((item) => (item.payload as { message: Record<string, unknown> }).message);

    // 1) fs_list returns quick roots, parentPath, and dirs sorted before files
    const hostWin = await startSession("sess-fs", false);
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-fs",
      command: { type: "fs_list", reqId: "list-1" },
    });
    const listRes = getHostMessages(hostWin).find((m) => m.type === "fs_list_result" && m.reqId === "list-1") as {
      path: string;
      parentPath?: string;
      roots?: Array<{ label: string; path: string }>;
      entries: Array<{ name: string; isDir: boolean; size: number }>;
    };
    expect(listRes).toBeDefined();
    expect(listRes.path).toBe(homeDir);
    expect(listRes.parentPath).toBeTruthy();
    expect(listRes.roots?.map((r) => r.label)).toEqual(["主目录", "桌面", "文档"]);
    // Directories come before files
    const firstFileIdx = listRes.entries.findIndex((e) => !e.isDir);
    const lastDirIdx = listRes.entries.map((e) => e.isDir).lastIndexOf(true);
    expect(lastDirIdx).toBeLessThan(firstFileIdx);
    expect(listRes.entries.some((e) => e.name === "report.txt" && !e.isDir && e.size === multiChunkPayload.length)).toBe(true);

    // 2) fs_download_start streams meta -> 3 chunks -> end with exact bytes
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-fs",
      command: { type: "fs_download_start", transferId: "dl-1", path: smallFilePath },
    });
    await vi.waitFor(() => {
      expect(getHostMessages(hostWin).some((m) => m.type === "fs_download_end" && m.transferId === "dl-1")).toBe(true);
    });
    const dl1Meta = getHostMessages(hostWin).find((m) => m.type === "fs_download_meta" && m.transferId === "dl-1");
    expect(dl1Meta).toEqual({
      type: "fs_download_meta",
      transferId: "dl-1",
      name: "report.txt",
      size: multiChunkPayload.length,
      mime: "text/plain; charset=utf-8",
    });
    const dl1Chunks = getHostMessages(hostWin)
      .filter((m) => m.type === "fs_download_chunk" && m.transferId === "dl-1")
      .sort((a, b) => Number(a.index) - Number(b.index));
    expect(dl1Chunks).toHaveLength(3);
    const reassembled = Buffer.concat(dl1Chunks.map((c) => Buffer.from(String(c.data), "base64")));
    expect(reassembled.equals(multiChunkPayload)).toBe(true);
    expect(getHostMessages(hostWin)).toContainEqual({
      type: "fs_download_end",
      transferId: "dl-1",
      totalBytes: multiChunkPayload.length,
    });

    // 3) fs_download_cancel aborts in-flight download without emitting fs_download_end
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-fs",
      command: { type: "fs_download_start", transferId: "dl-cancel", path: cancelFilePath },
    });
    await vi.waitFor(() => {
      expect(getHostMessages(hostWin).some((m) => m.type === "fs_download_meta" && m.transferId === "dl-cancel")).toBe(true);
    });
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-fs",
      command: { type: "fs_download_cancel", transferId: "dl-cancel" },
    });
    await new Promise((r) => setTimeout(r, 80));
    expect(getHostMessages(hostWin).some((m) => m.type === "fs_download_end" && m.transferId === "dl-cancel")).toBe(false);

    // 4) >50MB file rejected with clear error in fs_download_meta
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-fs",
      command: { type: "fs_download_start", transferId: "dl-huge", path: hugeFilePath },
    });
    await vi.waitFor(() => {
      expect(getHostMessages(hostWin).some((m) => m.type === "fs_download_meta" && m.transferId === "dl-huge")).toBe(true);
    });
    expect(getHostMessages(hostWin)).toContainEqual(
      expect.objectContaining({
        type: "fs_download_meta",
        transferId: "dl-huge",
        error: "文件大小超出限制（最大 50 MB）",
      }),
    );

    // 5) Upload to explicit targetDir saves directly into that directory
    const targetDir = join(homeDir, "Documents");
    const uploadBytes = Buffer.from("uploaded-to-documents");
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-fs",
      command: {
        type: "file_start",
        transferId: "up-target",
        name: "draft.md",
        size: uploadBytes.length,
        targetDir,
      },
    });
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-fs",
      command: { type: "file_chunk", transferId: "up-target", index: 0, data: uploadBytes.toString("base64") },
    });
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-fs",
      command: { type: "file_end", transferId: "up-target" },
    });
    const savedInTarget = join(targetDir, "draft.md");
    expect(existsSync(savedInTarget)).toBe(true);
    expect(readFileSync(savedInTarget).equals(uploadBytes)).toBe(true);
    expect(getHostMessages(hostWin)).toContainEqual(
      expect.objectContaining({
        type: "file_ack",
        transferId: "up-target",
        status: "done",
        savedPath: savedInTarget,
      }),
    );

    // 6) viewOnly mode hard-blocks fs_list & fs_download_start
    const roWin = await startSession("sess-fs-ro", true);
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-fs-ro",
      command: { type: "fs_list", reqId: "list-ro" },
    });
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-fs-ro",
      command: { type: "fs_download_start", transferId: "dl-ro", path: smallFilePath },
    });
    expect(getHostMessages(roWin)).toContainEqual(
      expect.objectContaining({
        type: "fs_list_result",
        reqId: "list-ro",
        entries: [],
        error: "仅观看模式禁止浏览远端文件",
      }),
    );
    expect(getHostMessages(roWin)).toContainEqual(
      expect.objectContaining({
        type: "fs_download_meta",
        transferId: "dl-ro",
        error: "仅观看模式禁止下载远端文件",
      }),
    );
  });

  it("polls OS cursor shape while connected in interactive mode, emits cursor_shape only on change, and stops on close", async () => {
    await manager.dispose();
    manager = buildManager("darwin", { cursorPollIntervalMs: 50 });

    const offerPromise = manager.handleDaemonCommand({
      type: "rd_offer",
      req_id: "req-cursor",
      session_id: "sess-cursor",
      sdp: "v=0\r\noffer",
      view_only: false,
    });
    await vi.waitFor(() => {
      expect(createdWindows).toHaveLength(2);
    });
    const hostWin = createdWindows[0]!;
    const injector = createdInjectors[0]!;
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.answer, hostWin.webContents, {
      sessionId: "sess-cursor",
      payload: { ok: true, sdp: "v=0\r\nanswer", type: "answer" },
    });
    await offerPromise;

    const sequence: RemoteDesktopCursorShape[] = ["text", "text", "pointer", "pointer", "ew-resize"];
    let idx = 0;
    injector.requestCursorShape.mockImplementation(() => {
      const next = sequence[Math.min(idx, sequence.length - 1)]!;
      idx += 1;
      injector.onCursorShape?.(next);
      return true;
    });

    // Does not poll before connected state
    await new Promise((r) => setTimeout(r, 80));
    expect(injector.requestCursorShape).not.toHaveBeenCalled();

    // Transition to connected triggers cursor polling
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.state, hostWin.webContents, {
      sessionId: "sess-cursor",
      state: "connected",
    });

    const getCursorShapes = () =>
      hostWin.webContents.sent
        .filter(
          (item) =>
            item.channel === REMOTE_HOST_IPC_CHANNELS.command &&
            (item.payload as { type?: string; message?: { type?: string } })?.type === "send_host_message" &&
            (item.payload as { message?: { type?: string } })?.message?.type === "cursor_shape",
        )
        .map((item) => (item.payload as { message: { shape: string } }).message.shape);

    await vi.waitFor(() => {
      expect(getCursorShapes()).toEqual(["text", "pointer", "ew-resize"]);
    });

    // Background PiP throttle (maxFps <= 12) pauses 400ms OS cursor polling to save host CPU
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-cursor",
      command: { type: "set_quality", quality: "auto", maxFps: 10 },
    });
    const callsWhileBackgrounded = injector.requestCursorShape.mock.calls.length;
    await new Promise((r) => setTimeout(r, 120));
    expect(injector.requestCursorShape.mock.calls.length).toBe(callsWhileBackgrounded);

    // Restoring fullscreen (maxFps > 12) automatically resumes cursor polling
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-cursor",
      command: { type: "set_quality", quality: "auto", maxFps: 60 },
    });
    await vi.waitFor(() => {
      expect(injector.requestCursorShape.mock.calls.length).toBeGreaterThan(callsWhileBackgrounded);
    });

    // Closing session stops cursor poller immediately
    await manager.closeActiveSession("done");
    const callsAfterClose = injector.requestCursorShape.mock.calls.length;
    await new Promise((r) => setTimeout(r, 120));
    expect(injector.requestCursorShape.mock.calls.length).toBe(callsAfterClose);
  });

  it("registers remote desktop support with daemon via POST /remote-desktop/register", async () => {
    const ok = await manager.registerWithDaemon();
    expect(ok).toBe(true);
    expect(daemonCalls).toContainEqual({
      method: "POST",
      path: "/remote-desktop/register",
      body: { supported: true, platform: "darwin" },
    });
  });

  it("static host/hud HTML, build.mjs, and main.ts satisfy WebRTC H.264, zero-emoji HUD, and preload build contracts", () => {
    const hostHtml = readFileSync(join(desktopRoot, "static/remote-host.html"), "utf8");
    expect(hostHtml).toContain("chromeMediaSource");
    expect(hostHtml).toContain("setCodecPreferences");
    expect(hostHtml).toContain("video/vp9");
    expect(hostHtml).toContain("video/av1");
    expect(hostHtml).toContain("video/h264");
    expect(hostHtml).toContain("enhanceVideoSdpForClarity");
    expect(hostHtml).toContain("scaleResolutionDownBy");
    expect(hostHtml).toContain("maintain-resolution");
    expect(hostHtml).toContain("replaceTrack");
    expect(hostHtml).toContain("getStats");
    expect(hostHtml).toContain('"pong"');
    // RFC 8829 Unified Plan: setRemoteDescription(offer) MUST precede addTrack on the answerer
    expect(hostHtml.indexOf('setRemoteDescription({ type: "offer"')).toBeGreaterThan(-1);
    expect(hostHtml.indexOf('setRemoteDescription({ type: "offer"')).toBeLessThan(
      hostHtml.indexOf("session.videoSender = pc.addTrack("),
    );
    // RFC 4566: SDP MUST always preserve CRLF line endings including trailing \r\n on the final line
    expect(normalizeSdp("v=0\no=- 1 2 IN IP4 127.0.0.1\na=max-message-size:262144")).toBe(
      "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\na=max-message-size:262144\r\n",
    );
    expect(normalizeSdp("v=0\r\na=max-message-size:262144\r\n")).toBe("v=0\r\na=max-message-size:262144\r\n");

    const hudHtml = readFileSync(join(desktopRoot, "static/remote-hud.html"), "utf8");
    expect(hudHtml).toContain("正在被远程控制");
    expect(hudHtml).toContain("仅观看");
    expect(hudHtml).toContain("断开");
    expect(hudHtml).toContain("PingFang SC");
    expect(hudHtml).toContain("requestDisconnect");
    // Enforce zero emoji characters in HUD markup/scripts
    expect(/\p{Extended_Pictographic}/u.test(hudHtml)).toBe(false);

    const buildMjs = readFileSync(join(desktopRoot, "scripts/build.mjs"), "utf8");
    expect(buildMjs).toContain("src/remote-desktop/host-preload.ts");
    expect(buildMjs).toContain("remote-host-preload.cjs");

    const mainTs = readFileSync(join(desktopRoot, "src/main.ts"), "utf8");
    expect(mainTs).not.toContain("WebRTC-H264HardwareEncode");
    expect(mainTs).toContain("ignore-gpu-blocklist");
    expect(mainTs).toContain("enable-gpu-rasterization");
    expect(mainTs).toContain("enable-zero-copy");
    expect(mainTs).toContain("disable-background-timer-throttling");
    expect(mainTs).toContain("disable-renderer-backgrounding");
    expect(mainTs).toContain("RemoteDesktopHostManager");
    expect(mainTs).toContain('daemon.on("remote_desktop"');

    // Guard against accidentally bundling preload's contextBridge into the Electron main process.
    const hostManagerTs = readFileSync(join(desktopRoot, "src/remote-desktop/host-manager.ts"), "utf8");
    expect(hostManagerTs).not.toMatch(/import\s+\{[^}]*\}\s+from\s+["']\.\/host-preload["']/);
    const preloadTs = readFileSync(join(desktopRoot, "src/remote-desktop/host-preload.ts"), "utf8");
    for (const channel of Object.values(REMOTE_HOST_IPC_CHANNELS)) {
      expect(preloadTs).toContain(`"${channel}"`);
    }
  });

  it("Clarity Engine V4 ABR ramps UP under steady 200ms TURN/5G RTT and only steps down on real loss or RTT inflation (>=2500 kbps floor)", async () => {
    const hostHtml = readFileSync(join(desktopRoot, "static/remote-host.html"), "utf8");
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(hostHtml);
    expect(scriptMatch).not.toBeNull();

    type CmdCb = (cmd: Record<string, unknown>) => void;
    let onCmdCb: CmdCb | null = null;
    const answers: Array<{ sessionId: string; payload: Record<string, unknown> }> = [];
    const scheduledIntervals: Array<() => Promise<void> | void> = [];

    const makeTrack = (kind: "video" | "audio") => ({
      kind,
      readyState: "live",
      enabled: true,
      contentHint: "",
      onended: null as (() => void) | null,
      stop: vi.fn(),
    });
    const makeStream = (videoTracks: ReturnType<typeof makeTrack>[]) => ({
      getVideoTracks: () => videoTracks,
      getAudioTracks: () => [],
      getTracks: () => [...videoTracks],
    });

    let fakeNow = 1_000_000;
    const statsSample = {
      bytesSent: 500_000,
      packetsSent: 1000,
      packetsLost: 0,
      framesEncoded: 60,
      rttSec: 0.2,
    };

    const setParametersCalls: Array<Record<string, unknown>> = [];
    const createdPcs: Array<{
      ondatachannel: ((ev: { channel: Record<string, unknown> }) => void) | null;
    }> = [];

    class FakeRTCPeerConnection {
      signalingState = "stable";
      connectionState = "connected";
      iceConnectionState = "connected";
      sctp: { maxMessageSize: number } | undefined = undefined;
      ondatachannel: ((ev: { channel: Record<string, unknown> }) => void) | null = null;
      onconnectionstatechange: (() => void) | null = null;
      oniceconnectionstatechange: (() => void) | null = null;
      onicecandidate: ((ev: { candidate: unknown }) => void) | null = null;

      setRemoteDescription = vi.fn(async () => undefined);
      createAnswer = vi.fn(async () => ({ type: "answer", sdp: "v=0\r\nanswer\r\n" }));
      setLocalDescription = vi.fn(async () => undefined);
      addIceCandidate = vi.fn(async () => undefined);
      getTransceivers = vi.fn(() => []);
      close = vi.fn();
      getStats = vi.fn(async () => {
        const map = new Map<string, Record<string, unknown>>();
        map.set("outbound-v", {
          type: "outbound-rtp",
          kind: "video",
          bytesSent: statsSample.bytesSent,
          packetsSent: statsSample.packetsSent,
          framesEncoded: statsSample.framesEncoded,
          framesPerSecond: 30,
          frameWidth: 2560,
          frameHeight: 1600,
        });
        map.set("remote-in-v", {
          type: "remote-inbound-rtp",
          kind: "video",
          packetsLost: statsSample.packetsLost,
          roundTripTime: statsSample.rttSec,
        });
        return map;
      });
      addTrack = vi.fn(() => ({
        getParameters: vi.fn(() => ({ encodings: [{}] })),
        setParameters: vi.fn(async (p: Record<string, unknown>) => {
          setParametersCalls.push(JSON.parse(JSON.stringify(p)) as Record<string, unknown>);
        }),
        replaceTrack: vi.fn(async () => undefined),
      }));

      constructor() {
        createdPcs.push(this);
      }
    }

    const sandbox: Record<string, unknown> = {
      window: {
        mementoRemoteHost: {
          onCommand: (cb: CmdCb) => {
            onCmdCb = cb;
          },
          sendAnswer: (sessionId: string, payload: Record<string, unknown>) => {
            answers.push({ sessionId, payload });
          },
          sendIce: vi.fn(),
          sendInput: vi.fn(),
          sendState: vi.fn(),
          sendEnded: vi.fn(),
        },
      },
      navigator: {
        mediaDevices: {
          getUserMedia: vi.fn(async () => makeStream([makeTrack("video")])),
        },
      },
      RTCPeerConnection: FakeRTCPeerConnection,
      RTCRtpSender: {},
      TextDecoder,
      setTimeout,
      clearTimeout,
      setInterval: (fn: () => Promise<void> | void) => {
        scheduledIntervals.push(fn);
        return scheduledIntervals.length;
      },
      clearInterval: vi.fn(),
      Date: { now: () => fakeNow },
      Math,
      JSON,
      Object,
      Array,
      Number,
      String,
      Boolean,
      Error,
      Uint8Array,
      ArrayBuffer,
    };

    runInNewContext(scriptMatch![1]!, sandbox);

    onCmdCb!({
      type: "start_offer",
      sessionId: "vm-abr",
      sdp: "v=0\r\noffer\r\n",
      sourceId: "screen:101:0",
      quality: "auto",
      audio: false,
    });
    await vi.waitFor(() => {
      expect(answers).toHaveLength(1);
    });

    // Initial auto bitrate starts at 8000 kbps (P2P default) with scaleResolutionDownBy=1.0 & balanced 60fps smoothness
    expect(setParametersCalls).toHaveLength(1);
    expect(setParametersCalls[0]).toMatchObject({
      degradationPreference: "balanced",
      encodings: [
        expect.objectContaining({
          scaleResolutionDownBy: 1,
          maxBitrate: 8_000_000,
          priority: "high",
          networkPriority: "high",
        }),
      ],
    });

    const fakeChannel = {
      label: "rd-control",
      readyState: "open",
      send: vi.fn(),
      close: vi.fn(),
      onopen: null as (() => void) | null,
      onmessage: null as ((e: { data: string }) => void) | null,
      onclose: null as (() => void) | null,
      onerror: null as (() => void) | null,
    };
    createdPcs[0]!.ondatachannel?.({ channel: fakeChannel });
    fakeChannel.onopen?.();
    expect(scheduledIntervals).toHaveLength(1);
    const runStatsTick = scheduledIntervals[0]!;

    const latestBitrateBps = (): number => {
      const last = setParametersCalls[setParametersCalls.length - 1] as {
        encodings: Array<{ maxBitrate: number }>;
      };
      return last.encodings[0]!.maxBitrate;
    };

    // 1) Steady 200ms RTT with 0% loss MUST ramp UP smoothly (+2000 kbps/tick) from 8000 up to 22000 kbps on P2P
    const expectedRamp = [10_000_000, 12_000_000, 14_000_000, 16_000_000, 18_000_000, 20_000_000, 22_000_000];
    for (const expectedBps of expectedRamp) {
      fakeNow += 2000;
      statsSample.bytesSent += 1_500_000;
      statsSample.packetsSent += 1000;
      statsSample.framesEncoded += 60;
      statsSample.rttSec = 0.2;
      await runStatsTick();
      expect(latestBitrateBps()).toBe(expectedBps);
    }

    // 2) Moderate RTT inflation (+90ms above 200ms baseline -> 290ms) reduces by 0.92x
    fakeNow += 2000;
    statsSample.bytesSent += 1_500_000;
    statsSample.packetsSent += 1000;
    statsSample.framesEncoded += 60;
    statsSample.rttSec = 0.29;
    await runStatsTick();
    expect(latestBitrateBps()).toBe(20_240_000);

    // 3) Heavy RTT inflation (>150ms above ~201ms baseline -> 365ms) reduces by 0.80x
    fakeNow += 2000;
    statsSample.bytesSent += 1_000_000;
    statsSample.packetsSent += 1000;
    statsSample.framesEncoded += 60;
    statsSample.rttSec = 0.365;
    await runStatsTick();
    expect(latestBitrateBps()).toBe(16_192_000);

    // 4) Sustained heavy packet loss (>4%) steps down repeatedly and never drops below P2P 2500 kbps floor
    for (let i = 0; i < 16; i++) {
      fakeNow += 2000;
      statsSample.bytesSent += 400_000;
      statsSample.packetsSent += 900;
      statsSample.packetsLost += 100; // 10% loss
      statsSample.framesEncoded += 40;
      statsSample.rttSec = 0.2;
      await runStatsTick();
    }
    expect(latestBitrateBps()).toBe(2_500_000);

    onCmdCb!({ type: "stop", sessionId: "vm-abr" });
  });

  it("Clarity Engine V4 prioritizes VP9->AV1->H264 in sharp mode, H264->VP9->AV1 in compat mode, and enhances SDP with RFC 4566 CRLF + safe fallback", async () => {
    const hostHtml = readFileSync(join(desktopRoot, "static/remote-host.html"), "utf8");
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(hostHtml);
    expect(scriptMatch).not.toBeNull();

    type CmdCb = (cmd: Record<string, unknown>) => void;
    let onCmdCb: CmdCb | null = null;
    const answers: Array<{ sessionId: string; payload: Record<string, unknown> }> = [];
    const codecPrefHistory: string[][] = [];
    const remoteDescs: string[] = [];
    const localDescs: Array<{ type: string; sdp: string }> = [];
    let rejectFirstEnhancedRemoteDesc = false;

    const sampleOfferSdp = [
      "v=0",
      "o=- 12345 2 IN IP4 127.0.0.1",
      "s=-",
      "t=0 0",
      "m=video 9 UDP/TLS/RTP/SAVPF 96 97 98 99 100",
      "c=IN IP4 0.0.0.0",
      "a=rtpmap:96 VP9/90000",
      "a=rtpmap:97 AV1/90000",
      "a=rtpmap:98 H264/90000",
      "a=fmtp:98 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
      "a=rtpmap:99 VP8/90000",
      "a=rtpmap:100 rtx/90000",
      "a=fmtp:100 apt=98",
      "m=audio 9 UDP/TLS/RTP/SAVPF 111",
      "c=IN IP4 0.0.0.0",
      "a=rtpmap:111 opus/48000/2",
    ].join("\n");

    const sampleAnswerObj = {
      type: "answer",
      sdp: [
        "v=0",
        "o=- 54321 2 IN IP4 127.0.0.1",
        "s=-",
        "t=0 0",
        "m=video 9 UDP/TLS/RTP/SAVPF 96 97 98 99 100",
        "c=IN IP4 0.0.0.0",
        "a=rtpmap:96 VP9/90000",
        "a=rtpmap:97 AV1/90000",
        "a=rtpmap:98 H264/90000",
        "a=fmtp:98 profile-level-id=42e01f",
        "a=rtpmap:99 VP8/90000",
        "a=rtpmap:100 rtx/90000",
        "a=fmtp:100 apt=98",
        "m=audio 9 UDP/TLS/RTP/SAVPF 111",
        "c=IN IP4 0.0.0.0",
        "a=rtpmap:111 opus/48000/2",
      ].join("\r\n") + "\r\n",
    };

    const scrambledCodecs = [
      { mimeType: "video/VP8", clockRate: 90000 },
      { mimeType: "video/H264", clockRate: 90000 },
      { mimeType: "video/AV1", clockRate: 90000 },
      { mimeType: "video/VP9", clockRate: 90000 },
      { mimeType: "video/rtx", clockRate: 90000 },
    ];

    const makeTrack = (kind: "video" | "audio") => ({
      kind,
      readyState: "live",
      enabled: true,
      contentHint: "",
      onended: null as (() => void) | null,
      stop: vi.fn(),
    });
    const makeStream = (videoTracks: ReturnType<typeof makeTrack>[]) => ({
      getVideoTracks: () => videoTracks,
      getAudioTracks: () => [],
      getTracks: () => [...videoTracks],
    });

    const createdPcs: FakeRTCPeerConnection[] = [];
    class FakeRTCPeerConnection {
      signalingState = "stable";
      connectionState = "connected";
      iceConnectionState = "connected";
      sctp: { maxMessageSize: number } | undefined = undefined;
      ondatachannel: ((ev: { channel: Record<string, unknown> }) => void) | null = null;
      onconnectionstatechange: (() => void) | null = null;
      oniceconnectionstatechange: (() => void) | null = null;
      onicecandidate: ((ev: { candidate: unknown }) => void) | null = null;
      videoSender: Record<string, unknown> | null = null;

      setRemoteDescription = vi.fn(async (desc: { type: string; sdp: string }) => {
        remoteDescs.push(desc.sdp);
        if (rejectFirstEnhancedRemoteDesc && desc.sdp.includes("x-google-start-bitrate")) {
          rejectFirstEnhancedRemoteDesc = false;
          throw new Error("Simulated SDP rejection");
        }
      });
      createAnswer = vi.fn(async () => sampleAnswerObj);
      setLocalDescription = vi.fn(async (desc: { type: string; sdp: string }) => {
        localDescs.push(desc);
      });
      addIceCandidate = vi.fn(async () => undefined);
      getTransceivers = vi.fn(() => [
        {
          sender: this.videoSender,
          setCodecPreferences: (ordered: Array<{ mimeType: string }>) => {
            codecPrefHistory.push(ordered.map((c) => c.mimeType));
          },
        },
      ]);
      close = vi.fn(() => {
        this.signalingState = "closed";
        this.connectionState = "closed";
      });
      addTrack = vi.fn((track: { kind: string }) => {
        const sender = {
          getParameters: vi.fn(() => ({ encodings: [{}] })),
          setParameters: vi.fn(async () => undefined),
          replaceTrack: vi.fn(async () => undefined),
        };
        if (track.kind === "video") this.videoSender = sender;
        return sender;
      });

      constructor() {
        createdPcs.push(this);
      }
    }

    const sandbox: Record<string, unknown> = {
      window: {
        mementoRemoteHost: {
          onCommand: (cb: CmdCb) => {
            onCmdCb = cb;
          },
          sendAnswer: (sessionId: string, payload: Record<string, unknown>) => {
            answers.push({ sessionId, payload });
          },
          sendIce: vi.fn(),
          sendInput: vi.fn(),
          sendState: vi.fn(),
          sendEnded: vi.fn(),
        },
      },
      navigator: {
        mediaDevices: {
          getUserMedia: vi.fn(async () => makeStream([makeTrack("video")])),
        },
      },
      RTCPeerConnection: FakeRTCPeerConnection,
      RTCRtpSender: {
        getCapabilities: (kind: string) => (kind === "video" ? { codecs: scrambledCodecs } : null),
      },
      TextDecoder,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      Date,
      Math,
      JSON,
      Object,
      Array,
      Number,
      String,
      Boolean,
      Error,
      Uint8Array,
      ArrayBuffer,
    };

    runInNewContext(scriptMatch![1]!, sandbox);

    // 1) Default ("compat" HW H.264 60fps) mode in HD preset: H264 -> VP9 -> AV1 -> VP8 -> rtx, SDP enhanced with 3000/6500/10000
    onCmdCb!({
      type: "start_offer",
      sessionId: "vm-codec-1",
      sdp: sampleOfferSdp,
      sourceId: "screen:101:0",
      quality: "hd",
      audio: false,
    });
    await vi.waitFor(() => {
      expect(answers).toHaveLength(1);
    });
    expect(codecPrefHistory[0]).toEqual(["video/H264", "video/VP9", "video/AV1", "video/VP8", "video/rtx"]);

    // Verify incoming offer SDP passed to setRemoteDescription has bitrate hints & strict RFC 4566 CRLF
    const appliedOfferSdp = remoteDescs[0]!;
    expect(appliedOfferSdp.endsWith("\r\n")).toBe(true);
    expect(appliedOfferSdp.replace(/\r\n/g, "")).not.toContain("\n");
    expect(appliedOfferSdp).toContain("b=AS:18000\r\nb=TIAS:18000000\r\n");
    expect(appliedOfferSdp).toContain(
      "a=fmtp:98 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f;x-google-min-bitrate=1500;x-google-start-bitrate=8000;x-google-max-bitrate=18000\r\n",
    );
    expect(appliedOfferSdp).toContain("a=fmtp:96 x-google-min-bitrate=1500;x-google-start-bitrate=8000;x-google-max-bitrate=18000\r\n");
    expect(appliedOfferSdp).toContain("a=fmtp:97 x-google-min-bitrate=1500;x-google-start-bitrate=8000;x-google-max-bitrate=18000\r\n");
    expect(appliedOfferSdp).toContain("a=fmtp:99 x-google-min-bitrate=1500;x-google-start-bitrate=8000;x-google-max-bitrate=18000\r\n");
    expect(appliedOfferSdp).toContain("a=fmtp:100 apt=98\r\n"); // RTX untouched
    // Audio section must NOT get video b=AS
    const audioPart = appliedOfferSdp.split("m=audio")[1] ?? "";
    expect(audioPart).not.toContain("b=AS:");

    // setLocalDescription MUST receive the exact unmodified answer object from createAnswer()
    expect(localDescs[0]).toBe(sampleAnswerObj);

    // Outgoing answer SDP sent over the wire MUST be enhanced with strict CRLF
    const outgoingAnswerSdp = String(answers[0]!.payload.sdp);
    expect(outgoingAnswerSdp.endsWith("\r\n")).toBe(true);
    expect(outgoingAnswerSdp.replace(/\r\n/g, "")).not.toContain("\n");
    expect(outgoingAnswerSdp).toContain("b=AS:18000\r\nb=TIAS:18000000\r\n");
    expect(outgoingAnswerSdp).toContain(
      "a=fmtp:98 profile-level-id=42e01f;x-google-min-bitrate=1500;x-google-start-bitrate=8000;x-google-max-bitrate=18000\r\n",
    );

    // 2) Mid-session in-place codec switch ("compat" -> "sharp") reuses RTCPeerConnection and ranks VP9 -> AV1 first
    onCmdCb!({
      type: "start_offer",
      sessionId: "vm-codec-1",
      sdp: sampleOfferSdp,
      codecPreference: "sharp",
      renegotiate: true,
    });
    await vi.waitFor(() => {
      expect(answers).toHaveLength(2);
    });
    expect(createdPcs).toHaveLength(1);
    expect(codecPrefHistory[1]).toEqual(["video/VP9", "video/AV1", "video/H264", "video/VP8", "video/rtx"]);
    expect(answers[1]!.payload).toMatchObject({ ok: true, codecPreference: "sharp" });

    // 3) Mid-session update_quality switches codecPreference back to "compat" (HW H.264)
    onCmdCb!({
      type: "update_quality",
      sessionId: "vm-codec-1",
      quality: "hd",
      codecPreference: "compat",
    });
    await vi.waitFor(() => {
      expect(codecPrefHistory).toHaveLength(3);
    });
    expect(codecPrefHistory[2]).toEqual(["video/H264", "video/VP9", "video/AV1", "video/VP8", "video/rtx"]);

    // 4) Fallback when setRemoteDescription rejects enhanced offer SDP, plus auto preset b=AS:16000 ceiling
    rejectFirstEnhancedRemoteDesc = true;
    onCmdCb!({
      type: "start_offer",
      sessionId: "vm-codec-2",
      sdp: sampleOfferSdp,
      sourceId: "screen:101:0",
      quality: "auto",
      codecPreference: "compat",
      audio: false,
    });
    await vi.waitFor(() => {
      expect(answers).toHaveLength(3);
    });
    expect(answers[2]!.payload).toMatchObject({ ok: true, codecPreference: "compat" });
    expect(codecPrefHistory[3]).toEqual(["video/H264", "video/VP9", "video/AV1", "video/VP8", "video/rtx"]);
    expect(String(answers[2]!.payload.sdp)).toContain("b=AS:22000\r\nb=TIAS:22000000\r\n");
    expect(String(answers[2]!.payload.sdp)).toContain("x-google-min-bitrate=2500;x-google-start-bitrate=8000;x-google-max-bitrate=22000");

    onCmdCb!({ type: "stop", sessionId: "vm-codec-2" });
  });

  it("Clarity Engine V4 captures Retina/5K physical resolution with aspect preservation, minWidth/minHeight, pre-addTrack contentHint, and sender parameter fallback", async () => {
    const hostHtml = readFileSync(join(desktopRoot, "static/remote-host.html"), "utf8");
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(hostHtml);
    expect(scriptMatch).not.toBeNull();

    type CmdCb = (cmd: Record<string, unknown>) => void;
    let onCmdCb: CmdCb | null = null;
    const answers: Array<{ sessionId: string; payload: Record<string, unknown> }> = [];
    const gumCalls: Array<Record<string, unknown>> = [];
    const addTrackContentHints: string[] = [];
    const setParamsAttempts: Array<Record<string, unknown>> = [];
    const replaceTrackCalls: unknown[] = [];
    let rejectPriorityOnce = true;

    const makeTrack = () => ({
      kind: "video",
      readyState: "live",
      enabled: true,
      contentHint: "",
      onended: null as (() => void) | null,
      stop: vi.fn(),
    });

    class FakeRTCPeerConnection {
      signalingState = "stable";
      connectionState = "connected";
      iceConnectionState = "connected";
      ondatachannel = null;
      onconnectionstatechange = null;
      oniceconnectionstatechange = null;
      onicecandidate = null;

      setRemoteDescription = vi.fn(async () => undefined);
      createAnswer = vi.fn(async () => ({ type: "answer", sdp: "v=0\r\nanswer\r\n" }));
      setLocalDescription = vi.fn(async () => undefined);
      addIceCandidate = vi.fn(async () => undefined);
      getTransceivers = vi.fn(() => []);
      close = vi.fn();
      addTrack = vi.fn((track: { kind: string; contentHint: string }) => {
        if (track.kind === "video") {
          addTrackContentHints.push(track.contentHint);
        }
        return {
          getParameters: vi.fn(() => ({ encodings: [{}] })),
          setParameters: vi.fn(async (params: { encodings: Array<Record<string, unknown>> }) => {
            setParamsAttempts.push(JSON.parse(JSON.stringify(params)) as Record<string, unknown>);
            if (rejectPriorityOnce && params.encodings[0]?.priority) {
              rejectPriorityOnce = false;
              throw new Error("priority rejected");
            }
          }),
          replaceTrack: vi.fn(async (track: unknown) => {
            replaceTrackCalls.push(track);
          }),
        };
      });
    }

    const sandbox: Record<string, unknown> = {
      window: {
        mementoRemoteHost: {
          onCommand: (cb: CmdCb) => {
            onCmdCb = cb;
          },
          sendAnswer: (sessionId: string, payload: Record<string, unknown>) => {
            answers.push({ sessionId, payload });
          },
          sendIce: vi.fn(),
          sendInput: vi.fn(),
          sendState: vi.fn(),
          sendEnded: vi.fn(),
        },
      },
      navigator: {
        mediaDevices: {
          getUserMedia: vi.fn(async (constraints: Record<string, unknown>) => {
            gumCalls.push(constraints);
            const t = makeTrack();
            return {
              getVideoTracks: () => [t],
              getAudioTracks: () => [],
              getTracks: () => [t],
            };
          }),
        },
      },
      RTCPeerConnection: FakeRTCPeerConnection,
      RTCRtpSender: {},
      TextDecoder,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      Date,
      Math,
      JSON,
      Object,
      Array,
      Number,
      String,
      Boolean,
      Error,
      Uint8Array,
      ArrayBuffer,
    };

    runInNewContext(scriptMatch![1]!, sandbox);

    const displays = [
      { id: "101", label: "MacBook Pro 16", width: 1728, height: 1117, x: 0, y: 0, scaleFactor: 2, primary: true },
      { id: "202", label: "Studio Display 5K", width: 2560, height: 1440, x: 1728, y: 0, scaleFactor: 2, primary: false },
    ];

    // 1) Retina 3456x2234 display in HD (2560x1600 cap) -> 2474x1600 aspect-preserved even bounds + minWidth 1280 / minHeight 720
    onCmdCb!({
      type: "start_offer",
      sessionId: "vm-res-1",
      sdp: "v=0\r\noffer\r\n",
      sourceId: "screen:101:0",
      quality: "hd",
      audio: false,
      displays,
      activeDisplayId: "101",
      displaySources: { "101": "screen:101:0", "202": "screen:202:1" },
    });
    await vi.waitFor(() => {
      expect(answers).toHaveLength(1);
    });

    const firstMandatory = (gumCalls[0] as { video: { mandatory: Record<string, unknown> } }).video.mandatory;
    expect(firstMandatory).toMatchObject({
      chromeMediaSource: "desktop",
      chromeMediaSourceId: "screen:101:0",
      minWidth: 1280,
      minHeight: 720,
      maxWidth: 2970,
      maxHeight: 1920,
      maxFrameRate: 60,
    });
    // contentHint="motion" MUST be set BEFORE pc.addTrack() in default HW H.264 60fps mode (avoids Chromium 5fps drop cliff)
    expect(addTrackContentHints).toEqual(["motion"]);
    // Attempt 1 tried priority/networkPriority + scaleResolutionDownBy=1.0 + balanced; fallback preserved scaleResolutionDownBy=1.0 + balanced
    expect(setParamsAttempts).toHaveLength(2);
    expect(setParamsAttempts[0]).toMatchObject({
      degradationPreference: "balanced",
      encodings: [
        expect.objectContaining({
          scaleResolutionDownBy: 1,
          priority: "high",
          networkPriority: "high",
          maxBitrate: 18_000_000,
        }),
      ],
    });
    expect(setParamsAttempts[1]).toMatchObject({
      degradationPreference: "balanced",
      encodings: [
        expect.objectContaining({
          scaleResolutionDownBy: 1,
          maxBitrate: 18_000_000,
        }),
      ],
    });

    // 2) Switch to 5K Studio Display (5120x2880) and ultra preset (3840x2160 @ 60fps)
    onCmdCb!({
      type: "switch_source",
      sessionId: "vm-res-1",
      displayId: "202",
      sourceId: "screen:202:1",
    });
    await vi.waitFor(() => {
      expect(gumCalls).toHaveLength(2);
      expect(replaceTrackCalls).toHaveLength(1);
    });
    const switchedMandatory = (gumCalls[1] as { video: { mandatory: Record<string, unknown> } }).video.mandatory;
    expect(switchedMandatory).toMatchObject({
      chromeMediaSourceId: "screen:202:1",
      minWidth: 1280,
      minHeight: 720,
      maxWidth: 3072,
      maxHeight: 1728,
      maxFrameRate: 60,
    });

    onCmdCb!({
      type: "update_quality",
      sessionId: "vm-res-1",
      quality: "ultra",
    });
    await vi.waitFor(() => {
      expect(gumCalls).toHaveLength(3);
    });
    const ultraMandatory = (gumCalls[2] as { video: { mandatory: Record<string, unknown> } }).video.mandatory;
    expect(ultraMandatory).toMatchObject({
      minWidth: 1280,
      minHeight: 720,
      maxWidth: 3840,
      maxHeight: 2160,
      maxFrameRate: 60,
    });

    onCmdCb!({ type: "stop", sessionId: "vm-res-1" });
  });

  it("RemoteDesktopHostManager forwards codec_preference on rd_offer, reuses session on codec renegotiation, and forwards codecPreference on set_quality", async () => {
    const startPromise = manager.handleDaemonCommand({
      type: "rd_offer",
      req_id: "req-codec-init",
      session_id: "sess-codec",
      sdp: "v=0\r\noffer-init\r\n",
      quality: "auto",
      codec_preference: "compat",
      view_only: false,
    });

    await vi.waitFor(() => {
      expect(createdWindows).toHaveLength(2);
    });
    const hostWin = createdWindows[0]!;
    const hudWin = createdWindows[1]!;
    const injector = createdInjectors[0]!;

    const firstStartOffer = hostWin.webContents.sent.find(
      (item) =>
        item.channel === REMOTE_HOST_IPC_CHANNELS.command &&
        (item.payload as { type?: string })?.type === "start_offer",
    );
    expect(firstStartOffer?.payload).toMatchObject({
      type: "start_offer",
      sessionId: "sess-codec",
      codecPreference: "compat",
    });

    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.answer, hostWin.webContents, {
      sessionId: "sess-codec",
      payload: { ok: true, sdp: "v=0\r\nanswer-compat", type: "answer", audio: false },
    });
    await startPromise;

    const initReply = daemonCalls.find(
      (c) => c.path === "/remote-desktop/reply" && (c.body as { req_id?: string })?.req_id === "req-codec-init",
    );
    expect(initReply?.body).toMatchObject({
      req_id: "req-codec-init",
      payload: { ok: true, codec_preference: "compat" },
    });

    // Forward codecPreference via out-of-band set_quality
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-codec",
      command: { type: "set_quality", quality: "ultra", codecPreference: "sharp" },
    });
    expect(hostWin.webContents.sent).toContainEqual({
      channel: REMOTE_HOST_IPC_CHANNELS.command,
      payload: {
        type: "update_quality",
        sessionId: "sess-codec",
        quality: "ultra",
        codecPreference: "sharp",
      },
    });

    // Same-session rd_offer with codec_preference change (without ice_restart) reuses active session in-place
    const renegotiatePromise = manager.handleDaemonCommand({
      type: "rd_offer",
      req_id: "req-codec-reneg",
      session_id: "sess-codec",
      sdp: "v=0\r\noffer-reneg\r\n",
      codec_preference: "compat",
    });

    await vi.waitFor(() => {
      const startOffers = hostWin.webContents.sent.filter(
        (item) =>
          item.channel === REMOTE_HOST_IPC_CHANNELS.command &&
          (item.payload as { type?: string })?.type === "start_offer",
      );
      expect(startOffers).toHaveLength(2);
    });

    expect(createdWindows).toHaveLength(2);
    expect(hostWin.isDestroyed()).toBe(false);
    expect(hudWin.isDestroyed()).toBe(false);
    expect(injector.dispose).not.toHaveBeenCalled();
    expect(powerSaveStop).not.toHaveBeenCalled();

    const secondStartOffer = hostWin.webContents.sent
      .filter(
        (item) =>
          item.channel === REMOTE_HOST_IPC_CHANNELS.command &&
          (item.payload as { type?: string })?.type === "start_offer",
      )[1];
    expect(secondStartOffer?.payload).toMatchObject({
      type: "start_offer",
      sessionId: "sess-codec",
      iceRestart: false,
      renegotiate: true,
      codecPreference: "compat",
    });

    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.answer, hostWin.webContents, {
      sessionId: "sess-codec",
      payload: { ok: true, sdp: "v=0\r\nanswer-reneg", type: "answer", audio: false },
    });
    await renegotiatePromise;

    const renegReply = daemonCalls.find(
      (c) => c.path === "/remote-desktop/reply" && (c.body as { req_id?: string })?.req_id === "req-codec-reneg",
    );
    expect(renegReply?.body).toMatchObject({
      req_id: "req-codec-reneg",
      payload: {
        ok: true,
        session_id: "sess-codec",
        codec_preference: "compat",
        answer_sdp: "v=0\r\nanswer-reneg\r\n",
      },
    });
  });

  it("HyperStream V5 requests zero-thumbnail desktopCapturer sources and filters out-of-order mouse_move seq packets", async () => {
    const sourceOptionCalls: Electron.SourcesOptions[] = [];
    await manager.dispose();
    manager = buildManager("darwin", {
      withWindowSession: true,
      getDesktopSources: async (opts) => {
        sourceOptionCalls.push(opts);
        return makeFakeSources();
      },
    });

    const offerPromise = manager.handleDaemonCommand({
      type: "rd_offer",
      req_id: "req-v5-seq",
      session_id: "sess-v5-seq",
      sdp: "v=0\r\noffer",
      view_only: false,
    });
    await vi.waitFor(() => {
      expect(createdWindows).toHaveLength(2);
    });
    const hostWin = createdWindows[0]!;
    const injector = createdInjectors[0]!;
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.answer, hostWin.webContents, {
      sessionId: "sess-v5-seq",
      payload: { ok: true, sdp: "v=0\r\nanswer", type: "answer" },
    });
    await offerPromise;

    // listDisplaysWithSources MUST use minimal non-zero thumbnailSize { width: 1, height: 1 }
    // (0x0 hits Electron 45 macOS SharedImage bug that stalls 3s and returns [])
    expect(sourceOptionCalls.length).toBeGreaterThanOrEqual(1);
    expect(sourceOptionCalls[0]).toEqual({ types: ["screen"], thumbnailSize: { width: 1, height: 1 } });

    // displayMediaRequestHandler MUST also use minimal non-zero thumbnailSize { width: 1, height: 1 }
    const handler = hostWin.webContents.session?.displayMediaHandler;
    expect(handler).toBeTypeOf("function");
    await new Promise<void>((resolve) => {
      handler!({ videoRequested: true, audioRequested: false }, () => resolve());
    });
    expect(sourceOptionCalls[sourceOptionCalls.length - 1]).toEqual({
      types: ["screen"],
      thumbnailSize: { width: 1, height: 1 },
    });

    // Out-of-order & duplicate mouse_move seq packets from unordered rd-mouse channel are strictly dropped
    const sendMouse = (x: number, y: number, seq?: number) => {
      ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.input, hostWin.webContents, {
        sessionId: "sess-v5-seq",
        rawMessage: { type: "mouse_move", x, y, ...(seq !== undefined ? { seq } : {}) },
      });
    };

    sendMouse(0.1, 0.1, 1);
    sendMouse(0.5, 0.5, 5);
    sendMouse(0.2, 0.2, 3); // stale -> dropped
    sendMouse(0.4, 0.4, 5); // duplicate -> dropped
    sendMouse(0.8, 0.8, 6);
    sendMouse(0.9, 0.9); // legacy message without seq -> still accepted

    await vi.waitFor(() => {
      expect(injector.inputs).toHaveLength(4);
    });
    expect(injector.inputs).toEqual([
      { type: "mouse_move", x: 0.1, y: 0.1, seq: 1 },
      { type: "mouse_move", x: 0.5, y: 0.5, seq: 5 },
      { type: "mouse_move", x: 0.8, y: 0.8, seq: 6 },
      { type: "mouse_move", x: 0.9, y: 0.9 },
    ]);
  });

  it("wakes asleep macOS displays and retries 1x1 -> 150x150 screen source enumeration before failing offer", async () => {
    let wakeCalls = 0;
    const sourceOpts: Electron.SourcesOptions[] = [];
    let attempt = 0;
    await manager.dispose();
    manager = buildManager("darwin", {
      withWindowSession: true,
      wakeDisplay: () => {
        wakeCalls += 1;
      },
      displayWakeRetryDelayMs: 0,
      getDesktopSources: async (opts) => {
        sourceOpts.push(opts);
        attempt += 1;
        // First 2 calls (1x1 + 150x150 before display finishes waking) return []; after wake retry, 1x1 succeeds!
        if (attempt <= 2) return [];
        return makeFakeSources();
      },
    });

    const offerPromise = manager.handleDaemonCommand({
      type: "rd_offer",
      req_id: "req-wake-mac",
      session_id: "sess-wake-mac",
      sdp: "v=0\r\noffer",
      view_only: false,
    });
    await vi.waitFor(() => {
      expect(createdWindows).toHaveLength(2);
    });
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.answer, createdWindows[0]!.webContents, {
      sessionId: "sess-wake-mac",
      payload: { ok: true, sdp: "v=0\r\nanswer", type: "answer" },
    });
    await offerPromise;

    expect(wakeCalls).toBe(2);
    expect(sourceOpts).toEqual([
      { types: ["screen"], thumbnailSize: { width: 1, height: 1 } },
      { types: ["screen"], thumbnailSize: { width: 150, height: 150 } },
      { types: ["screen"], thumbnailSize: { width: 1, height: 1 } },
    ]);
    const reply = daemonCalls.find(
      (c) => c.path === "/remote-desktop/reply" && (c.body as { req_id?: string })?.req_id === "req-wake-mac",
    );
    expect((reply?.body as { payload?: { ok?: boolean } })?.payload?.ok).toBe(true);
  });

  it("HyperStream V5 orchestrates native_video_hello -> IPC backpressure -> ack ABR -> reconfigure -> fallback & cleanup (including viewOnly)", async () => {
    let activeStartOpts: NativeCaptureStartOptions | null = null;
    const fakeNativeCapture = {
      probe: vi.fn(async () => ({
        available: true,
        backend: "sidecar" as const,
        binaryPath: "/app/resources/native/memento-capture",
        codecs: ["h264" as const],
        encoder: "VideoToolbox H.264 HW",
      })),
      start: vi.fn(async (opts: NativeCaptureStartOptions) => {
        activeStartOpts = opts;
        return {
          codec: opts.codec,
          encoder: "VideoToolbox H.264 HW",
          width: opts.width,
          height: opts.height,
          fps: opts.fps,
        };
      }),
      setBitrate: vi.fn(),
      requestKeyframe: vi.fn(),
      reconfigure: vi.fn(),
      stop: vi.fn(async () => undefined),
    };

    await manager.dispose();
    manager = buildManager("darwin", {
      createNativeCapture: () => fakeNativeCapture,
    });

    // Start in viewOnly=true to verify spectators ALSO enjoy native 60fps GPU streaming
    const offerPromise = manager.handleDaemonCommand({
      type: "rd_offer",
      req_id: "req-v5-native",
      session_id: "sess-v5-native",
      sdp: "v=0\r\noffer",
      quality: "auto",
      view_only: true,
    });
    await vi.waitFor(() => {
      expect(createdWindows).toHaveLength(2);
    });
    const hostWin = createdWindows[0]!;
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.answer, hostWin.webContents, {
      sessionId: "sess-v5-native",
      payload: { ok: true, sdp: "v=0\r\nanswer", type: "answer" },
    });
    await offerPromise;

    const getHostChannelMessages = () =>
      hostWin.webContents.sent
        .filter(
          (item) =>
            item.channel === REMOTE_HOST_IPC_CHANNELS.command &&
            (item.payload as { type?: string })?.type === "send_host_message",
        )
        .map((item) => (item.payload as { message: Record<string, unknown> }).message);

    // 1) Viewer sends native_video_hello -> launches native GPU sidecar & notifies host + viewer
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.input, hostWin.webContents, {
      sessionId: "sess-v5-native",
      rawMessage: { type: "native_video_hello", codecs: ["hevc", "h264"], maxWidth: 2560, maxHeight: 1600, maxFps: 60 },
    });
    await vi.waitFor(() => {
      expect(fakeNativeCapture.start).toHaveBeenCalledTimes(1);
    });
    expect(activeStartOpts?.codec).toBe("h264");
    expect(hostWin.webContents.sent).toContainEqual(
      expect.objectContaining({
        channel: REMOTE_HOST_IPC_CHANNELS.command,
        payload: expect.objectContaining({
          type: "native_video_mode",
          sessionId: "sess-v5-native",
          active: true,
          codec: "h264",
          encoder: "VideoToolbox H.264 HW",
        }),
      }),
    );
    expect(getHostChannelMessages()).toContainEqual(
      expect.objectContaining({
        type: "native_video_state",
        active: true,
        codec: "h264",
        encoder: "VideoToolbox H.264 HW",
      }),
    );

    // 2) Main-process IPC backpressure: >12 in-flight frames drops non-keyframe P-frames; draining to 0 requests keyframe
    const makeFrame = (frameId: number, isKeyFrame: boolean): NativeCaptureFrame => ({
      codec: "h264",
      isKeyFrame,
      width: 1920,
      height: 1080,
      frameId,
      timestampUs: frameId * 16_666,
      encodeMs: 2.1,
      payload: new Uint8Array([0, 0, 0, 1, isKeyFrame ? 0x65 : 0x41, frameId]),
    });
    activeStartOpts!.onFrame(makeFrame(1, true));
    for (let fid = 2; fid <= 13; fid++) {
      activeStartOpts!.onFrame(makeFrame(fid, false));
    }
    activeStartOpts!.onFrame(makeFrame(14, false)); // nativeInFlightFrames=13 (>12) -> dropped & awaitingNativeKeyframe=true

    const sentVideoFrames = () =>
      hostWin.webContents.sent.filter((item) => item.channel === REMOTE_HOST_IPC_CHANNELS.videoFrame);
    expect(sentVideoFrames()).toHaveLength(13);

    // Drain in-flight frames back to 0 via frame_sent feedback -> triggers immediate keyframe request
    for (let fid = 1; fid <= 12; fid++) {
      ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.videoFeedback, hostWin.webContents, {
        sessionId: "sess-v5-native",
        type: "frame_sent",
        frameId: fid,
      });
    }
    expect(fakeNativeCapture.requestKeyframe).not.toHaveBeenCalled();
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.videoFeedback, hostWin.webContents, {
      sessionId: "sess-v5-native",
      type: "frame_sent",
      frameId: 13,
    });
    expect(fakeNativeCapture.requestKeyframe).toHaveBeenCalledTimes(1);

    // Next IDR clears awaitingNativeKeyframe and passes through
    activeStartOpts!.onFrame(makeFrame(15, true));
    expect(sentVideoFrames()).toHaveLength(14);

    // 3) switch_display, set_quality, request_keyframe, and native_video_ack congestion drive native encoder
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-v5-native",
      command: { type: "switch_display", displayId: "202" },
    });
    expect(fakeNativeCapture.reconfigure).toHaveBeenCalledWith(expect.objectContaining({ displayId: "202" }));

    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-v5-native",
      command: { type: "set_quality", quality: "smooth" },
    });
    expect(fakeNativeCapture.reconfigure).toHaveBeenCalledTimes(2);

    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-v5-native",
      command: { type: "request_keyframe" },
    });
    expect(fakeNativeCapture.requestKeyframe).toHaveBeenCalledTimes(2);

    // Heavy decoder queue triggers bitrate step-down via native_video_ack
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.input, hostWin.webContents, {
      sessionId: "sess-v5-native",
      rawMessage: { type: "native_video_ack", frameId: 5, renderFps: 30, decodeMs: 48, queueSize: 8, droppedFrames: 2 },
    });
    expect(fakeNativeCapture.setBitrate).toHaveBeenCalled();

    // 4) Viewer native_video_fallback stops sidecar & switches host window back to WebRTC seamlessly
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.input, hostWin.webContents, {
      sessionId: "sess-v5-native",
      rawMessage: { type: "native_video_fallback", reason: "webcodecs_error" },
    });
    await vi.waitFor(() => {
      expect(fakeNativeCapture.stop).toHaveBeenCalledTimes(1);
    });
    expect(hostWin.webContents.sent).toContainEqual(
      expect.objectContaining({
        channel: REMOTE_HOST_IPC_CHANNELS.command,
        payload: expect.objectContaining({
          type: "native_video_mode",
          sessionId: "sess-v5-native",
          active: false,
          reason: "webcodecs_error",
        }),
      }),
    );
    expect(getHostChannelMessages()).toContainEqual({
      type: "native_video_state",
      active: false,
      reason: "webcodecs_error",
    });

    // 5) Restart native mode then verify closeActiveSession 100% cleans up nativeCapture subprocess
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.input, hostWin.webContents, {
      sessionId: "sess-v5-native",
      rawMessage: { type: "native_video_hello", codecs: ["h264"] },
    });
    await vi.waitFor(() => {
      expect(fakeNativeCapture.start).toHaveBeenCalledTimes(2);
    });
    await manager.closeActiveSession("done");
    expect(fakeNativeCapture.stop).toHaveBeenCalledTimes(2);
  });

  it("HyperStream V5 remote-host.html prefers getDisplayMedia even muted, routes rd-mouse & MRV1 rd-video with backpressure, toggles dual-track exclusivity, and enforces 600-2400kbps TURN cap", async () => {
    const hostHtml = readFileSync(join(desktopRoot, "static/remote-host.html"), "utf8");
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(hostHtml);
    expect(scriptMatch).not.toBeNull();

    type CmdCb = (cmd: Record<string, unknown>) => void;
    type FrameCb = (frame: Record<string, unknown>) => void;
    let onCmdCb: CmdCb | null = null;
    let onFrameCb: FrameCb | null = null;
    const answers: Array<{ sessionId: string; payload: Record<string, unknown> }> = [];
    const inputMessages: Array<{ sessionId: string; rawMessage: unknown }> = [];
    const feedbackEvents: Array<{ sessionId: string; feedback: Record<string, unknown> }> = [];
    const scheduledIntervals: Array<() => Promise<void> | void> = [];
    const sentControlMessages: Array<Record<string, unknown>> = [];
    const sentVideoPackets: Uint8Array[] = [];

    const createdTracks: Array<{
      kind: string;
      readyState: string;
      enabled: boolean;
      contentHint: string;
      onended: (() => void) | null;
      stop: ReturnType<typeof vi.fn>;
    }> = [];
    const makeTrack = (kind: "video" | "audio") => {
      const t = {
        kind,
        readyState: "live",
        enabled: true,
        contentHint: "",
        onended: null as (() => void) | null,
        stop: vi.fn(function (this: { readyState: string }) {
          this.readyState = "ended";
        }),
      };
      createdTracks.push(t);
      return t;
    };

    const getDisplayMediaMock = vi.fn(async () => {
      const vt = makeTrack("video");
      return {
        getVideoTracks: () => [vt],
        getAudioTracks: () => [],
        getTracks: () => [vt],
      };
    });
    const getUserMediaMock = vi.fn(async () => {
      const vt = makeTrack("video");
      return {
        getVideoTracks: () => [vt],
        getAudioTracks: () => [],
        getTracks: () => [vt],
      };
    });

    let fakeNow = 2_000_000;
    let candidateType: "host" | "relay" = "relay";
    const setParamsHistory: Array<Record<string, unknown>> = [];
    const replaceTrackHistory: unknown[] = [];

    const createdPcs: FakeRTCPeerConnection[] = [];
    class FakeRTCPeerConnection {
      signalingState = "stable";
      connectionState = "connected";
      iceConnectionState = "connected";
      sctp: { maxMessageSize: number } | undefined = undefined;
      ondatachannel: ((ev: { channel: Record<string, unknown> }) => void) | null = null;
      onconnectionstatechange: (() => void) | null = null;
      oniceconnectionstatechange: (() => void) | null = null;
      onicecandidate: ((ev: { candidate: unknown }) => void) | null = null;

      setRemoteDescription = vi.fn(async () => undefined);
      createAnswer = vi.fn(async () => ({ type: "answer", sdp: "v=0\r\nanswer\r\n" }));
      setLocalDescription = vi.fn(async () => undefined);
      addIceCandidate = vi.fn(async () => undefined);
      getTransceivers = vi.fn(() => []);
      close = vi.fn();
      getStats = vi.fn(async () => {
        const map = new Map<string, Record<string, unknown>>();
        map.set("local-c", { type: "local-candidate", candidateType });
        map.set("remote-c", { type: "remote-candidate", candidateType });
        map.set("pair-1", {
          type: "candidate-pair",
          selected: true,
          nominated: true,
          state: "succeeded",
          localCandidateId: "local-c",
          remoteCandidateId: "remote-c",
          currentRoundTripTime: candidateType === "host" ? 0.01 : 0.045,
        });
        map.set("outbound-v", {
          type: "outbound-rtp",
          kind: "video",
          bytesSent: 800_000,
          packetsSent: 1000,
          framesEncoded: 120,
          totalEncodeTime: 0.36,
          framesPerSecond: 60,
          frameWidth: 1920,
          frameHeight: 1080,
          encoderImplementation: "VideoToolbox",
          qualityLimitationReason: "none",
        });
        map.set("remote-in-v", {
          type: "remote-inbound-rtp",
          kind: "video",
          packetsLost: 0,
          roundTripTime: 0.045,
        });
        return map;
      });
      addTrack = vi.fn(() => ({
        getParameters: vi.fn(() => ({ encodings: [{}] })),
        setParameters: vi.fn(async (p: Record<string, unknown>) => {
          setParamsHistory.push(JSON.parse(JSON.stringify(p)) as Record<string, unknown>);
        }),
        replaceTrack: vi.fn(async (track: unknown) => {
          replaceTrackHistory.push(track);
        }),
      }));

      constructor() {
        createdPcs.push(this);
      }
    }

    const sandbox: Record<string, unknown> = {
      window: {
        mementoRemoteHost: {
          onCommand: (cb: CmdCb) => {
            onCmdCb = cb;
          },
          onVideoFrame: (cb: FrameCb) => {
            onFrameCb = cb;
          },
          sendVideoFeedback: (sessionId: string, feedback: Record<string, unknown>) => {
            feedbackEvents.push({ sessionId, feedback });
          },
          sendAnswer: (sessionId: string, payload: Record<string, unknown>) => {
            answers.push({ sessionId, payload });
          },
          sendIce: vi.fn(),
          sendInput: (sessionId: string, rawMessage: unknown) => {
            inputMessages.push({ sessionId, rawMessage });
          },
          sendState: vi.fn(),
          sendEnded: vi.fn(),
        },
      },
      navigator: {
        mediaDevices: {
          getDisplayMedia: getDisplayMediaMock,
          getUserMedia: getUserMediaMock,
        },
      },
      RTCPeerConnection: FakeRTCPeerConnection,
      RTCRtpSender: {},
      TextDecoder,
      setTimeout,
      clearTimeout,
      setInterval: (fn: () => Promise<void> | void) => {
        scheduledIntervals.push(fn);
        return scheduledIntervals.length;
      },
      clearInterval: vi.fn(),
      Date: { now: () => fakeNow },
      Math,
      JSON,
      Object,
      Array,
      Number,
      String,
      Boolean,
      Error,
      Uint8Array,
      ArrayBuffer,
    };

    runInNewContext(scriptMatch![1]!, sandbox);
    expect(onCmdCb).toBeTypeOf("function");
    expect(onFrameCb).toBeTypeOf("function");

    // 1) Even with audio: false, captureDesktopStream prefers modern getDisplayMedia over legacy chromeMediaSource
    onCmdCb!({
      type: "start_offer",
      sessionId: "vm-v5-1",
      sdp: "v=0\r\noffer\r\n",
      sourceId: "screen:101:0",
      quality: "auto",
      audio: false,
    });
    await vi.waitFor(() => {
      expect(answers).toHaveLength(1);
    });
    expect(getDisplayMediaMock).toHaveBeenCalledTimes(1);
    expect(getUserMediaMock).not.toHaveBeenCalled();

    // 2) Bind all three channels: rd-control, rd-mouse, rd-video
    const controlChannel = {
      label: "rd-control",
      readyState: "open",
      send: vi.fn((raw: string) => sentControlMessages.push(JSON.parse(raw) as Record<string, unknown>)),
      close: vi.fn(),
      onopen: null as (() => void) | null,
      onmessage: null as ((e: { data: string }) => void) | null,
      onclose: null as (() => void) | null,
      onerror: null as (() => void) | null,
    };
    const mouseChannel = {
      label: "rd-mouse",
      readyState: "open",
      send: vi.fn(),
      close: vi.fn(),
      onmessage: null as ((e: { data: string }) => void) | null,
    };
    const videoChannel = {
      label: "rd-video",
      readyState: "open",
      binaryType: "",
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      onbufferedamountlow: null as (() => void) | null,
      onopen: null as (() => void) | null,
      onclose: null as (() => void) | null,
      onerror: null as (() => void) | null,
      send: vi.fn((pkt: Uint8Array) => sentVideoPackets.push(new Uint8Array(pkt))),
      close: vi.fn(),
    };

    const pc = createdPcs[0]!;
    pc.ondatachannel?.({ channel: controlChannel });
    pc.ondatachannel?.({ channel: mouseChannel });
    pc.ondatachannel?.({ channel: videoChannel });
    controlChannel.onopen?.();
    expect(videoChannel.binaryType).toBe("arraybuffer");

    // rd-mouse forwards mouse_move directly to bridge.sendInput
    mouseChannel.onmessage?.({ data: JSON.stringify({ type: "mouse_move", x: 0.42, y: 0.68, seq: 9 }) });
    expect(inputMessages).toContainEqual({
      sessionId: "vm-v5-1",
      rawMessage: { type: "mouse_move", x: 0.42, y: 0.68, seq: 9 },
    });

    // 3) TURN relay detection locks WebRTC auto bitrate into 600-4500 kbps & reports full telemetry
    const statsTick = scheduledIntervals[0]!;
    candidateType = "relay";
    fakeNow += 2000;
    await statsTick();
    expect(feedbackEvents).toContainEqual({
      sessionId: "vm-v5-1",
      feedback: { type: "transport_mode", transportMode: "turn" },
    });
    const turnParams = setParamsHistory[setParamsHistory.length - 1] as { encodings: Array<{ maxBitrate: number }> };
    expect(turnParams.encodings[0]!.maxBitrate).toBeLessThanOrEqual(4_500_000);
    expect(turnParams.encodings[0]!.maxBitrate).toBeGreaterThanOrEqual(600_000);

    // Repeated good ticks on TURN NEVER exceed 4500 kbps ceiling
    for (let i = 0; i < 12; i++) {
      fakeNow += 2000;
      await statsTick();
    }
    const afterRampTurn = setParamsHistory[setParamsHistory.length - 1] as { encodings: Array<{ maxBitrate: number }> };
    expect(afterRampTurn.encodings[0]!.maxBitrate).toBe(4_500_000);

    const webrtcStatsMsg = sentControlMessages.find((m) => m.type === "stats") as {
      stats: Record<string, unknown>;
    };
    expect(webrtcStatsMsg.stats).toMatchObject({
      pipeline: "webrtc",
      encoder: "VideoToolbox",
      qualityLimitationReason: "none",
      transportMode: "turn",
    });

    // 4) Dual-track exclusivity: native_video_mode { active: true } suspends WebRTC track (replaceTrack(null) + stop)
    const initialVideoTrack = createdTracks[0]!;
    onCmdCb!({
      type: "native_video_mode",
      sessionId: "vm-v5-1",
      active: true,
      codec: "h264",
      encoder: "VideoToolbox H.264 HW",
      width: 1920,
      height: 1080,
      fps: 60,
      bitrateKbps: 2000,
    });
    await vi.waitFor(() => {
      expect(replaceTrackHistory).toContain(null);
      expect(initialVideoTrack.stop).toHaveBeenCalledTimes(1);
    });

    // 5) Native video chunking is byte-exact with @memento/core RemoteDesktopVideoFrameAssembler
    const bigIdr = new Uint8Array(35_000);
    for (let i = 0; i < bigIdr.length; i++) bigIdr[i] = (i * 17) & 0xff;
    onFrameCb!({
      sessionId: "vm-v5-1",
      codec: "h264",
      isKeyFrame: true,
      width: 1920,
      height: 1080,
      frameId: 10,
      timestampUs: 500_000,
      encodeMs: 2.6,
      payload: bigIdr,
    });
    expect(sentVideoPackets).toHaveLength(3);
    const assembler = new RemoteDesktopVideoFrameAssembler();
    expect(assembler.push(sentVideoPackets[0]!)).toBeNull();
    expect(assembler.push(sentVideoPackets[1]!)).toBeNull();
    const reassembled = assembler.push(sentVideoPackets[2]!);
    expect(reassembled).not.toBeNull();
    expect(reassembled!.frameId).toBe(10);
    expect(reassembled!.isKeyFrame).toBe(true);
    expect(reassembled!.data).toEqual(bigIdr);
    expect(feedbackEvents).toContainEqual({
      sessionId: "vm-v5-1",
      feedback: { type: "frame_sent", frameId: 10 },
    });

    // 5b) Dynamic SCTP 60KB chunking + single-slab allocation on clean low-RTT P2P when pc.sctp.maxMessageSize >= 65536
    // (on TURN relay, adaptive chunking intentionally stays at 16KB to minimize packet-loss head-of-line stalls)
    candidateType = "host";
    fakeNow += 2000;
    await statsTick();
    const pcBefore = createdPcs[0]!;
    pcBefore.sctp = { maxMessageSize: 262_144 };
    const sentBefore60k = sentVideoPackets.length;
    onFrameCb!({
      sessionId: "vm-v5-1",
      codec: "hevc",
      isKeyFrame: true,
      width: 3840,
      height: 2160,
      frameId: 105,
      timestampUs: 505_000,
      encodeMs: 2.1,
      payload: bigIdr,
    });
    // 35 KB fits into ONE single 60KB chunk instead of 3 x 16KB chunks
    expect(sentVideoPackets.length - sentBefore60k).toBe(1);
    const singleChunkReassembled = assembler.push(sentVideoPackets[sentBefore60k]!);
    expect(singleChunkReassembled).not.toBeNull();
    expect(singleChunkReassembled!.codec).toBe("hevc");
    expect(singleChunkReassembled!.frameId).toBe(105);
    expect(singleChunkReassembled!.data).toEqual(bigIdr);

    // Multi-chunk 130 KB frame uses 3 non-overlapping views backed by ONE single contiguous slab
    const huge4kIdr = new Uint8Array(130_000);
    for (let i = 0; i < huge4kIdr.length; i++) huge4kIdr[i] = (i * 31 + 7) & 0xff;
    const sentBeforeSlab = sentVideoPackets.length;
    onFrameCb!({
      sessionId: "vm-v5-1",
      codec: "hevc",
      isKeyFrame: true,
      width: 3840,
      height: 2160,
      frameId: 106,
      timestampUs: 510_000,
      encodeMs: 2.4,
      payload: huge4kIdr,
    });
    const slabChunks = sentVideoPackets.slice(sentBeforeSlab);
    expect(slabChunks).toHaveLength(3);
    const rawSlabArgs = videoChannel.send.mock.calls.slice(sentBeforeSlab).map((c) => c[0] as Uint8Array);
    expect(rawSlabArgs).toHaveLength(3);
    expect(rawSlabArgs[0]!.buffer).toBe(rawSlabArgs[1]!.buffer);
    expect(rawSlabArgs[1]!.buffer).toBe(rawSlabArgs[2]!.buffer);
    expect(rawSlabArgs[0]!.byteOffset).toBe(0);
    expect(rawSlabArgs[1]!.byteOffset).toBe(rawSlabArgs[0]!.byteLength);
    expect(rawSlabArgs[2]!.byteOffset).toBe(rawSlabArgs[0]!.byteLength + rawSlabArgs[1]!.byteLength);
    expect(assembler.push(slabChunks[0]!)).toBeNull();
    expect(assembler.push(slabChunks[1]!)).toBeNull();
    const slabReassembled = assembler.push(slabChunks[2]!);
    expect(slabReassembled).not.toBeNull();
    expect(slabReassembled!.frameId).toBe(106);
    expect(slabReassembled!.data).toEqual(huge4kIdr);
    pcBefore.sctp = undefined;

    // Switch back to TURN relay for step 6 TURN backpressure assertions
    candidateType = "relay";
    fakeNow += 2000;
    await statsTick();

    // 6) Transport-aware IDR-safe backpressure (TURN limits: soft=512KB, hard=1280KB, resume=192KB):
    // 512..1280 KB sends frame & throttles bitrate by -20% (3500 -> 2800 kbps)
    videoChannel.bufferedAmount = 600 * 1024;
    fakeNow += 500;
    const pktCountBeforeSoft = sentVideoPackets.length;
    onFrameCb!({
      sessionId: "vm-v5-1",
      codec: "h264",
      isKeyFrame: false,
      width: 1920,
      height: 1080,
      frameId: 11,
      timestampUs: 516_666,
      encodeMs: 1.9,
      payload: new Uint8Array([0, 0, 0, 1, 0x41, 0xaa]),
    });
    expect(sentVideoPackets.length).toBe(pktCountBeforeSoft + 1);
    expect(feedbackEvents).toContainEqual({
      sessionId: "vm-v5-1",
      feedback: { type: "bitrate", bitrateKbps: 2800 },
    });

    // >= 1280 KB drops non-keyframe P-frame & cuts bitrate by -35% (2800 -> 1820 kbps)
    videoChannel.bufferedAmount = 1350 * 1024;
    const pktCountBeforeHard = sentVideoPackets.length;
    onFrameCb!({
      sessionId: "vm-v5-1",
      codec: "h264",
      isKeyFrame: false,
      width: 1920,
      height: 1080,
      frameId: 12,
      timestampUs: 533_333,
      encodeMs: 1.8,
      payload: new Uint8Array([0, 0, 0, 1, 0x41, 0xbb]),
    });
    expect(sentVideoPackets.length).toBe(pktCountBeforeHard); // P-frame dropped!
    expect(feedbackEvents).toContainEqual({
      sessionId: "vm-v5-1",
      feedback: { type: "bitrate", bitrateKbps: 1820 },
    });

    // Once bufferedAmount drains < 192 KB, immediately requests fresh IDR keyframe
    feedbackEvents.length = 0;
    videoChannel.bufferedAmount = 128 * 1024;
    videoChannel.onbufferedamountlow?.();
    expect(feedbackEvents).toContainEqual({
      sessionId: "vm-v5-1",
      feedback: { type: "keyframe" },
    });

    // Native mode telemetry emits pipeline="native" & real hardware encoder name
    sentControlMessages.length = 0;
    fakeNow += 2000;
    await statsTick();
    const nativeStats = sentControlMessages.find((m) => m.type === "stats") as { stats: Record<string, unknown> };
    expect(nativeStats.stats).toMatchObject({
      pipeline: "native",
      encoder: "VideoToolbox H.264 HW",
      codec: "H264",
      transportMode: "turn",
    });

    // 7) Fallback mode: native_video_mode { active: false } seamlessly recaptures via getDisplayMedia & replaceTrack
    onCmdCb!({
      type: "native_video_mode",
      sessionId: "vm-v5-1",
      active: false,
      reason: "test_fallback",
    });
    await vi.waitFor(() => {
      expect(getDisplayMediaMock).toHaveBeenCalledTimes(2);
      expect(replaceTrackHistory.length).toBeGreaterThanOrEqual(2);
    });
    expect(replaceTrackHistory[replaceTrackHistory.length - 1]).toBe(createdTracks[createdTracks.length - 1]);

    onCmdCb!({ type: "stop", sessionId: "vm-v5-1" });
  });
});

describe("DaemonHost remote_desktop SSE & JSON POST call", () => {
  let home: string;
  const origHome = process.env.HOME;
  const origProfile = process.env.USERPROFILE;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "memento-rd-dh-"));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    mkdirSync(join(home, ".memento"), { recursive: true });
    spawnedChildren.length = 0;
  });

  afterEach(() => {
    process.env.HOME = origHome;
    process.env.USERPROFILE = origProfile;
    rmSync(home, { recursive: true, force: true });
  });

  it("parseDaemonSseFrame parses remote_desktop frames with LF and CRLF", () => {
    expect(parseDaemonSseFrame('event: remote_desktop\ndata: {"type":"rd_probe","req_id":"r1"}')).toEqual({
      event: "remote_desktop",
      data: '{"type":"rd_probe","req_id":"r1"}',
    });
    expect(parseDaemonSseFrame('event: remote_desktop\r\ndata: {"type":"rd_close"}\r\n')).toEqual({
      event: "remote_desktop",
      data: '{"type":"rd_close"}',
    });
    expect(parseDaemonSseFrame(": ping")).toBeNull();
  });

  it("emits remote_desktop events from /events SSE stream and sends JSON bodies via call()", async () => {
    const host = new DaemonHost({ sseReconnectBaseMs: 2_000 });
    const rdEvents: unknown[] = [];
    const statuses: unknown[] = [];
    host.on("remote_desktop", (payload) => rdEvents.push(payload));
    host.on("status", (payload) => statuses.push(payload));

    const receivedPosts: Array<{ url: string; contentType: string | undefined; body: unknown }> = [];
    const server: Server = createServer((req, res) => {
      if (req.url === "/events") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(`event: status\ndata: ${JSON.stringify({ running: true })}\n\n`);
        res.write(
          `event: remote_desktop\ndata: ${JSON.stringify({ type: "rd_probe", req_id: "sse-req-1" })}\n\n`,
        );
        return;
      }
      if (req.method === "POST" && req.url === "/remote-desktop/register") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          receivedPosts.push({
            url: req.url ?? "",
            contentType: req.headers["content-type"],
            body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
          });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, supported: true }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;

    try {
      await host.start("https://mem.ihasy.com");
      const child = spawnedChildren[0]!;
      writeFileSync(join(home, ".memento", "daemon.json"), JSON.stringify({ port, token: "rd-tok", pid: child.pid }));
      child.emit("spawn");

      await vi.waitFor(() => {
        expect(rdEvents).toHaveLength(1);
        expect(statuses).toHaveLength(1);
      });
      expect(rdEvents[0]).toEqual({ type: "rd_probe", req_id: "sse-req-1" });

      const regRes = await host.call("POST", "/remote-desktop/register", { supported: true, platform: "darwin" });
      expect(regRes).toEqual({ ok: true, supported: true });
      expect(receivedPosts).toHaveLength(1);
      expect(receivedPosts[0]?.contentType).toContain("application/json");
      expect(receivedPosts[0]?.body).toEqual({ supported: true, platform: "darwin" });
    } finally {
      await host.stop().catch(() => {
        /* ignore stop errors in cleanup */
      });
      server.close();
      server.closeAllConnections?.();
    }
  });
});
