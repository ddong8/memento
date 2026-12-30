import type {
  BrowserWindow,
  BrowserWindowConstructorOptions,
  DesktopCapturerSource,
  Display,
  IpcMainEvent,
} from "electron";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteDesktopDisplayInfo, RemoteDesktopInputMessage, RemoteDesktopPermissions } from "@memento/core";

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
  clipboard: { readText: vi.fn(() => ""), writeText: vi.fn() },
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
  type RemoteDesktopDaemonBridge,
  type RemoteDesktopInputInjectorLike,
} from "../src/remote-desktop/host-manager";
import type { RemoteHostPermissionKind } from "../src/remote-desktop/host-preload";

interface FakeWebContents {
  id: number;
  sent: Array<{ channel: string; payload: unknown }>;
  send: ReturnType<typeof vi.fn>;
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

  constructor(options: BrowserWindowConstructorOptions) {
    super();
    this.options = options;
    this.bounds = {
      x: options.x,
      y: options.y,
      width: options.width,
      height: options.height,
    };
    const sent: Array<{ channel: string; payload: unknown }> = [];
    this.webContents = {
      id: FakeBrowserWindow.seq++,
      sent,
      send: vi.fn((channel: string, payload: unknown) => {
        sent.push({ channel, payload });
      }),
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
  releaseAllKeys = vi.fn();
  dispose = vi.fn();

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
  let manager: RemoteDesktopHostManager;

  function buildManager(platform: NodeJS.Platform = "darwin"): RemoteDesktopHostManager {
    const displays = makeFakeDisplays();
    const sources = makeFakeSources();
    return new RemoteDesktopHostManager({
      daemon: daemonBridge,
      preloadPath: "/app/dist/remote-host-preload.cjs",
      staticDir: "/app/dist/static",
      platform,
      offerTimeoutMs: 2_000,
      probePermissions: () => currentPermissions,
      openPermissionSettings: (kind: RemoteHostPermissionKind) => openPermSettings(kind),
      createInputInjector: () => {
        const inj = new FakeInputInjector();
        createdInjectors.push(inj);
        return inj;
      },
      getAllDisplays: () => displays,
      getPrimaryDisplay: () => displays[0],
      getDesktopSources: async () => sources,
      powerSaveBlocker: {
        start: powerSaveStart as unknown as (type: "prevent-app-suspension" | "prevent-display-sleep") => number,
        stop: powerSaveStop as unknown as (id: number) => void,
      },
      clipboard: {
        readText: clipboardRead as unknown as () => string,
        writeText: clipboardWrite as unknown as (text: string) => void,
      },
      ipcMain: ipcMainFake,
      screenEvents: screenEventsFake as unknown as typeof import("electron").screen,
      createBrowserWindow: (opts) => {
        const w = new FakeBrowserWindow(opts);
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
    expect(hostHtml).toContain("video/h264");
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
    expect(mainTs).toContain("WebRTC-H264HardwareEncode");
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
