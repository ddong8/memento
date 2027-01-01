import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type {
  BrowserWindow,
  BrowserWindowConstructorOptions,
  DesktopCapturerSource,
  Display,
  IpcMainEvent,
} from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteDesktopDisplayInfo, RemoteDesktopPermissions } from "@memento/core";

vi.mock("electron", () => ({
  app: { getVersion: () => "1.0.289", isPackaged: false },
  BrowserWindow: vi.fn(),
  MessageChannelMain: undefined,
  ClipboardItem: vi.fn(),
  clipboard: {
    readText: vi.fn(() => ""),
    writeText: vi.fn(),
  },
  nativeImage: {
    createFromBuffer: vi.fn(() => ({
      isEmpty: () => true,
      toPNG: () => Buffer.alloc(0),
      toJPEG: () => Buffer.alloc(0),
      getSize: () => ({ width: 0, height: 0 }),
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
}));

import {
  REMOTE_HOST_IPC_CHANNELS,
  RemoteDesktopHostManager,
  type NativeCaptureControllerLike,
  type RemoteDesktopDaemonBridge,
  type RemoteDesktopInputInjectorLike,
} from "../src/remote-desktop/host-manager";
import { RemoteDesktopInputInjector } from "../src/remote-desktop/input-injector";
import {
  NativeCaptureController,
  type NativeCaptureFrame,
  type NativeCaptureStartOptions,
} from "../src/remote-desktop/native-capture";

class FakeChildProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  killed = false;
  kill = vi.fn((signal?: NodeJS.Signals | number) => {
    this.killed = true;
    if (this.exitCode === null) {
      this.exitCode = 0;
      queueMicrotask(() => {
        this.emit("exit", 0, signal ?? null);
        this.emit("close", 0, signal ?? null);
      });
    }
    return true;
  });
}

const H264_IDR_BURST = Buffer.concat([
  Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1f]), // SPS
  Buffer.from([0, 0, 0, 1, 0x68, 0xce, 0x38, 0x80]), // PPS
  Buffer.from([0, 0, 0, 1, 0x65, 0x88, 0x01, 0x02]), // IDR
  Buffer.from([0, 0, 0, 1, 0x09, 0xf0]), // AUD to flush IDR AU
  Buffer.from([0, 0, 0, 1]), // trailing start code boundary
]);

function argValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

function createLinuxControllerHarness(opts: {
  encodersOutput: string;
  existingPaths: string[];
  displayEnv?: string;
}) {
  const existing = new Set(opts.existingPaths);
  const spawned: Array<{ cmd: string; args: readonly string[]; proc: FakeChildProcess }> = [];

  const controller = new NativeCaptureController({
    platform: "linux",
    env: { DISPLAY: opts.displayEnv ?? ":0" },
    readyTimeoutMs: 500,
    resolveBinary: () => null,
    existsSync: (p) => existing.has(p),
    spawn: (cmd: string, args: readonly string[], _spawnOpts: SpawnOptions) => {
      const proc = new FakeChildProcess();
      spawned.push({ cmd, args, proc });
      if (args.includes("-encoders")) {
        queueMicrotask(() => {
          proc.stdout.write(opts.encodersOutput);
          proc.exitCode = 0;
          proc.emit("close", 0, null);
        });
      } else {
        queueMicrotask(() => {
          proc.stdout.write(H264_IDR_BURST);
        });
      }
      return proc as unknown as ChildProcess;
    },
  });

  return { controller, spawned };
}

describe("Linux Remote Desktop FFmpeg Native Capture Pipeline", () => {
  it("captures full 4K sourceWidth/sourceHeight and applies hardware/software scaling without top-left cropping", async () => {
    // 1) NVENC: 3840x2160 physical display scaled down to 1920x1080 with Lanczos + ULL flags + 2s GOP + -draw_mouse 0
    const nvenc = createLinuxControllerHarness({
      encodersOutput: " V..... hevc_nvenc\n V..... h264_nvenc\n V..... libx264\n",
      existingPaths: ["/dev/nvidia0"],
    });

    const nvencFrames: NativeCaptureFrame[] = [];
    await nvenc.controller.start({
      displayId: "1",
      x: 1920,
      y: 0,
      width: 1920,
      height: 1080,
      sourceWidth: 3840,
      sourceHeight: 2160,
      fps: 60,
      bitrateKbps: 8000,
      codec: "h264",
      hideCursor: true,
      onFrame: (f) => nvencFrames.push(f),
      onError: () => {},
    });

    const nvencRun = nvenc.spawned[1]!;
    const nvArgs = nvencRun.args;
    expect(nvencRun.cmd).toBe("ffmpeg");

    // Ultra-low-latency input flags must appear before -f x11grab
    const fX11Idx = nvArgs.indexOf("x11grab");
    expect(fX11Idx).toBeGreaterThan(0);
    expect(nvArgs.indexOf("-fflags")).toBeLessThan(fX11Idx);
    expect(argValue(nvArgs, "-fflags")).toBe("nobuffer");
    expect(nvArgs.indexOf("-flags")).toBeLessThan(fX11Idx);
    expect(argValue(nvArgs, "-flags")).toBe("low_delay");
    expect(nvArgs.indexOf("-probesize")).toBeLessThan(fX11Idx);
    expect(argValue(nvArgs, "-probesize")).toBe("32");
    expect(nvArgs.indexOf("-analyzeduration")).toBeLessThan(fX11Idx);
    expect(argValue(nvArgs, "-analyzeduration")).toBe("0");

    // Full display capture size (3840x2160), -draw_mouse 0 before -i, and lanczos scale to 1920x1080
    expect(argValue(nvArgs, "-video_size")).toBe("3840x2160");
    expect(argValue(nvArgs, "-draw_mouse")).toBe("0");
    expect(nvArgs.indexOf("-draw_mouse")).toBeLessThan(nvArgs.indexOf("-i"));
    expect(argValue(nvArgs, "-i")).toBe(":0+1920,0");
    expect(argValue(nvArgs, "-vf")).toBe("scale=1920:1080:flags=lanczos");

    // NVENC low-latency encoder flags & 2s GOP (60 * 2 = 120) + flush_packets before -f h264
    expect(argValue(nvArgs, "-c:v")).toBe("h264_nvenc");
    expect(argValue(nvArgs, "-preset")).toBe("p3");
    expect(argValue(nvArgs, "-tune")).toBe("ull");
    expect(argValue(nvArgs, "-zerolatency")).toBe("1");
    expect(argValue(nvArgs, "-rc-lookahead")).toBe("0");
    expect(argValue(nvArgs, "-repeat-headers")).toBe("1");
    expect(argValue(nvArgs, "-g")).toBe("120");
    expect(argValue(nvArgs, "-flush_packets")).toBe("1");
    expect(nvArgs.indexOf("-flush_packets")).toBeLessThan(nvArgs.lastIndexOf("-f"));
    expect(nvencFrames.length).toBeGreaterThanOrEqual(1);

    // Reconfigure hideCursor -> false restarts ffmpeg with -draw_mouse 1 and preserves 3840x2160 source capture
    nvenc.controller.reconfigure({ hideCursor: false });
    await vi.waitFor(() => {
      expect(nvenc.spawned).toHaveLength(3);
    });
    const nvReconfArgs = nvenc.spawned[2]!.args;
    expect(argValue(nvReconfArgs, "-draw_mouse")).toBe("1");
    expect(argValue(nvReconfArgs, "-video_size")).toBe("3840x2160");
    expect(argValue(nvReconfArgs, "-vf")).toBe("scale=1920:1080:flags=lanczos");
    await nvenc.controller.stop();

    // 2) VAAPI: auto-detects non-default /dev/dri/renderD130 + uses scale_vaapi + low-latency VAAPI flags
    const vaapi = createLinuxControllerHarness({
      encodersOutput: " V..... hevc_vaapi\n V..... h264_vaapi\n V..... libx264\n",
      existingPaths: ["/dev/dri/renderD130"],
    });
    const vaapiProbe = await vaapi.controller.probe();
    expect(vaapiProbe).toMatchObject({
      available: true,
      backend: "linux-ffmpeg",
      ffmpegEncoder: "h264_vaapi",
      ffmpegHevcEncoder: "hevc_vaapi",
      vaapiDevice: "/dev/dri/renderD130",
    });

    await vaapi.controller.start({
      displayId: "1",
      width: 1920,
      height: 1080,
      sourceWidth: 3840,
      sourceHeight: 2160,
      fps: 10,
      bitrateKbps: 6000,
      codec: "h264",
      hideCursor: true,
      onFrame: () => {},
      onError: () => {},
    });

    const vaArgs = vaapi.spawned[1]!.args;
    expect(argValue(vaArgs, "-vaapi_device")).toBe("/dev/dri/renderD130");
    expect(argValue(vaArgs, "-video_size")).toBe("3840x2160");
    expect(argValue(vaArgs, "-vf")).toBe("format=nv12,hwupload,scale_vaapi=w=1920:h=1080");
    expect(argValue(vaArgs, "-async_depth")).toBe("1");
    expect(argValue(vaArgs, "-compression_level")).toBe("1");
    expect(argValue(vaArgs, "-g")).toBe("30"); // Math.max(30, 10 * 2)

    // When VAAPI source matches output size, omit scale_vaapi
    vaapi.controller.reconfigure({ width: 1920, height: 1080, sourceWidth: 1920, sourceHeight: 1080 });
    await vi.waitFor(() => {
      expect(vaapi.spawned).toHaveLength(3);
    });
    expect(argValue(vaapi.spawned[2]!.args, "-vf")).toBe("format=nv12,hwupload");
    await vaapi.controller.stop();

    // 3) libx264: falls back cleanly when no renderD128..135 exists, applies fast_bilinear when downscaling and omits -vf when 1:1
    const x264 = createLinuxControllerHarness({
      encodersOutput: " V..... h264_vaapi\n V..... libx264\n",
      existingPaths: [],
    });
    const x264Probe = await x264.controller.probe();
    expect(x264Probe).toMatchObject({ available: true, ffmpegEncoder: "libx264" });

    await x264.controller.start({
      displayId: "1",
      width: 1280,
      height: 720,
      sourceWidth: 2560,
      sourceHeight: 1440,
      fps: 30,
      bitrateKbps: 3000,
      codec: "h264",
      hideCursor: false,
      onFrame: () => {},
      onError: () => {},
    });
    const x264Args = x264.spawned[1]!.args;
    expect(argValue(x264Args, "-video_size")).toBe("2560x1440");
    expect(argValue(x264Args, "-vf")).toBe("scale=1280:720:flags=fast_bilinear");
    expect(argValue(x264Args, "-draw_mouse")).toBe("1");
    expect(argValue(x264Args, "-g")).toBe("60");

    x264.controller.reconfigure({ width: 2560, height: 1440, sourceWidth: 2560, sourceHeight: 1440 });
    await vi.waitFor(() => {
      expect(x264.spawned).toHaveLength(3);
    });
    expect(x264.spawned[2]!.args).not.toContain("-vf");
    await x264.controller.stop();
  });

  it("supports throttled requestKeyframe() and setBitrate() restarts on linux-ffmpeg without restart storms", async () => {
    let fakeNow = 100_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

    try {
      const harness = createLinuxControllerHarness({
        encodersOutput: " V..... h264_nvenc\n V..... libx264\n",
        existingPaths: ["/dev/nvidia0"],
      });

      await harness.controller.start({
        displayId: "1",
        width: 1920,
        height: 1080,
        sourceWidth: 3840,
        sourceHeight: 2160,
        fps: 60,
        bitrateKbps: 10_000,
        codec: "h264",
        hideCursor: true,
        onFrame: () => {},
        onError: () => {},
      });
      expect(harness.spawned).toHaveLength(2); // probe + initial start

      // 1) Immediate requestKeyframe within 1500ms of last IDR must be ignored
      fakeNow += 500;
      harness.controller.requestKeyframe();
      expect(harness.spawned).toHaveLength(2);

      // 2) After >=1500ms since last IDR and >=3000ms since last restart -> triggers clean IDR restart
      fakeNow += 1500;
      harness.controller.requestKeyframe();
      await vi.waitFor(() => {
        expect(harness.spawned).toHaveLength(3);
      });
      expect(argValue(harness.spawned[2]!.args, "-video_size")).toBe("3840x2160");
      expect(argValue(harness.spawned[2]!.args, "-draw_mouse")).toBe("0");

      // 3) Another requestKeyframe within 3000ms of previous restart is throttled even if IDR was >1500ms ago
      fakeNow += 2000;
      harness.controller.requestKeyframe();
      expect(harness.spawned).toHaveLength(3);

      // 4) setBitrate with <30% relative delta (10000 -> 8000 = 20%) does NOT restart even after 5s
      fakeNow += 5000;
      harness.controller.setBitrate(8000);
      expect(harness.spawned).toHaveLength(3);

      // 5) setBitrate with >=30% relative delta (10000 -> 5000 = 50%) restarts cleanly with -b:v 5000k
      harness.controller.setBitrate(5000);
      await vi.waitFor(() => {
        expect(harness.spawned).toHaveLength(4);
      });
      expect(argValue(harness.spawned[3]!.args, "-b:v")).toBe("5000k");

      // 6) Immediate follow-up >=30% bitrate drop within 4000ms is throttled
      fakeNow += 2000;
      harness.controller.setBitrate(2000);
      expect(harness.spawned).toHaveLength(4);

      // 7) Once >=4000ms has passed, >=30% change restarts with -b:v 2000k
      fakeNow += 2500;
      harness.controller.setBitrate(2000);
      await vi.waitFor(() => {
        expect(harness.spawned).toHaveLength(5);
      });
      expect(argValue(harness.spawned[4]!.args, "-b:v")).toBe("2000k");

      await harness.controller.stop();
    } finally {
      nowSpy.mockRestore();
    }
  });
});

class FakeHostBrowserWindow extends EventEmitter {
  static seq = 1;
  readonly webContents: {
    id: number;
    sent: Array<{ channel: string; payload: unknown }>;
    send: ReturnType<typeof vi.fn>;
  };
  destroyed = false;

  constructor(_options: BrowserWindowConstructorOptions) {
    super();
    const sent: Array<{ channel: string; payload: unknown }> = [];
    this.webContents = {
      id: FakeHostBrowserWindow.seq++,
      sent,
      send: vi.fn((channel: string, payload: unknown) => {
        sent.push({ channel, payload });
      }),
    };
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }
  async loadFile(): Promise<void> {}
  show(): void {}
  showInactive(): void {}
  setAlwaysOnTop(): void {}
  setVisibleOnAllWorkspaces = vi.fn();
  setBounds(): void {}
  destroy(): void {
    this.destroyed = true;
    this.emit("closed");
  }
}

class FakeIpcMain extends EventEmitter {
  emitFrom(channel: string, sender: unknown, ...args: unknown[]): void {
    this.emit(channel, { sender } as unknown as IpcMainEvent, ...args);
  }
}

describe("RemoteDesktopHostManager Linux Native Parity", () => {
  let downloadsDir: string;
  let homeDir: string;
  let manager: RemoteDesktopHostManager;

  beforeEach(() => {
    downloadsDir = mkdtempSync(join(tmpdir(), "memento-rd-linux-dl-"));
    homeDir = mkdtempSync(join(tmpdir(), "memento-rd-linux-home-"));
  });

  afterEach(async () => {
    if (manager) await manager.dispose();
    rmSync(downloadsDir, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  });

  it("enables Linux cursor suppression and passes physical sourceWidth/sourceHeight on start and reconfigure", async () => {
    const createdWindows: FakeHostBrowserWindow[] = [];
    const ipcMainFake = new FakeIpcMain();
    const daemonBridge: RemoteDesktopDaemonBridge = {
      call: vi.fn(async () => ({ ok: true })),
    };

    const displays: Display[] = [
      {
        id: 101,
        label: "4K HiDPI Monitor",
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        workArea: { x: 0, y: 0, width: 1920, height: 1080 },
        scaleFactor: 2,
      } as unknown as Display,
      {
        id: 202,
        label: "Secondary QHD",
        bounds: { x: 1920, y: 0, width: 2560, height: 1440 },
        workArea: { x: 1920, y: 0, width: 2560, height: 1440 },
        scaleFactor: 1,
      } as unknown as Display,
    ];
    const sources: DesktopCapturerSource[] = [
      { id: "screen:101:0", name: "Screen 1", display_id: "101" } as unknown as DesktopCapturerSource,
      { id: "screen:202:1", name: "Screen 2", display_id: "202" } as unknown as DesktopCapturerSource,
    ];
    const permissions: RemoteDesktopPermissions = {
      screenRecording: "granted",
      accessibility: true,
      inputSupported: true,
      inputMethod: "linux-xdotool",
      audioSupported: false,
    };

    const startMock = vi.fn(async (opts: NativeCaptureStartOptions) => ({
      codec: opts.codec,
      encoder: "NVENC H.264 (FFmpeg)",
      width: opts.width,
      height: opts.height,
      fps: opts.fps,
    }));
    const reconfigureMock = vi.fn();
    const fakeNativeCapture: NativeCaptureControllerLike = {
      probe: vi.fn(async () => ({
        available: true,
        backend: "linux-ffmpeg" as const,
        binaryPath: "ffmpeg",
        codecs: ["h264" as const],
        encoder: "NVENC H.264 (FFmpeg)",
        ffmpegEncoder: "h264_nvenc" as const,
      })),
      start: startMock,
      setBitrate: vi.fn(),
      requestKeyframe: vi.fn(),
      reconfigure: reconfigureMock,
      stop: vi.fn(),
    };

    const fakeInjector: RemoteDesktopInputInjectorLike = {
      setViewOnly: vi.fn(),
      setActiveDisplay: vi.fn(),
      handleInput: vi.fn(),
      releaseAllKeys: vi.fn(),
      lockScreen: vi.fn(),
      dispose: vi.fn(),
    };

    manager = new RemoteDesktopHostManager({
      daemon: daemonBridge,
      preloadPath: "/app/dist/remote-host-preload.cjs",
      staticDir: "/app/dist/static",
      platform: "linux",
      downloadsDir,
      homeDir,
      probePermissions: () => permissions,
      createInputInjector: () => fakeInjector,
      getAllDisplays: () => displays,
      getPrimaryDisplay: () => displays[0],
      getDesktopSources: async () => sources,
      powerSaveBlocker: { start: vi.fn(() => 1), stop: vi.fn() },
      clipboard: { readText: () => "", writeText: () => {} },
      createNativeCapture: () => fakeNativeCapture,
      ipcMain: ipcMainFake,
      screenEvents: new EventEmitter() as unknown as typeof import("electron").screen,
      createBrowserWindow: (opts) => {
        const w = new FakeHostBrowserWindow(opts);
        createdWindows.push(w);
        return w as unknown as BrowserWindow;
      },
      isDarkTheme: () => true,
    });

    const offerPromise = manager.handleDaemonCommand({
      type: "rd_offer",
      req_id: "req-linux-1",
      session_id: "sess-linux-1",
      sdp: "v=0\r\noffer",
      quality: "auto",
      view_only: false,
    });
    await vi.waitFor(() => expect(createdWindows).toHaveLength(2));
    const hostWin = createdWindows[0]!;
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.answer, hostWin.webContents, {
      sessionId: "sess-linux-1",
      payload: { ok: true, sdp: "v=0\r\nanswer", type: "answer", audio: false },
    });
    await offerPromise;

    // Send native_video_hello requesting 1920x1080 cap + hideHostCursor: true
    ipcMainFake.emitFrom(REMOTE_HOST_IPC_CHANNELS.input, hostWin.webContents, {
      sessionId: "sess-linux-1",
      rawMessage: {
        type: "native_video_hello",
        codecs: ["h264"],
        maxWidth: 1920,
        maxHeight: 1080,
        maxFps: 60,
        hideHostCursor: true,
      },
    });

    await vi.waitFor(() => expect(startMock).toHaveBeenCalledTimes(1));
    expect(startMock).toHaveBeenCalledWith(
      expect.objectContaining({
        displayId: "101",
        width: 1920,
        height: 1080,
        sourceWidth: 3840,
        sourceHeight: 2160,
        hideCursor: true,
      }),
    );

    const stateMsg = hostWin.webContents.sent.find(
      (m) =>
        m.channel === REMOTE_HOST_IPC_CHANNELS.command &&
        (m.payload as { type?: string; message?: { type?: string } })?.type === "send_host_message" &&
        (m.payload as { message?: { type?: string } })?.message?.type === "native_video_state",
    );
    expect(stateMsg?.payload).toMatchObject({
      message: {
        type: "native_video_state",
        active: true,
        cursorEmbedded: false,
      },
    });

    // Switch to secondary display -> reconfigure passes physical sourceWidth/sourceHeight and hideCursor: true
    await manager.handleDaemonCommand({
      type: "rd_control",
      session_id: "sess-linux-1",
      command: { type: "switch_display", displayId: "202" },
    });
    expect(reconfigureMock).toHaveBeenCalledWith(
      expect.objectContaining({
        displayId: "202",
        sourceWidth: 2560,
        sourceHeight: 1440,
        hideCursor: true,
      }),
    );
  });
});

describe("Linux Wayland ydotool mouse_move single-flight coalescing", () => {
  const display: RemoteDesktopDisplayInfo = {
    id: "1",
    label: "Primary",
    x: 0,
    y: 0,
    width: 1000,
    height: 1000,
    scaleFactor: 1,
    primary: true,
  };

  it("coalesces rapid mouse_move bursts into single-flight latest-point ydotool calls without spawning a process storm", async () => {
    const activeProcs: FakeChildProcess[] = [];
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    let runningCount = 0;
    let maxConcurrency = 0;

    const spawnFn = vi.fn((cmd: string, args: readonly string[]) => {
      calls.push({ cmd, args });
      runningCount += 1;
      maxConcurrency = Math.max(maxConcurrency, runningCount);
      const proc = new FakeChildProcess();
      activeProcs.push(proc);
      return proc as unknown as ChildProcess;
    });

    const injector = new RemoteDesktopInputInjector({
      platform: "linux",
      linuxTool: "ydotool",
      getDisplay: () => display,
      spawnFn: spawnFn as unknown as typeof import("node:child_process").spawn,
    });

    // Fire 20 rapid drag mouse_move events while the first ydotool process is still running
    const promises: Array<Promise<unknown>> = [];
    for (let i = 1; i <= 20; i++) {
      promises.push(injector.handleInput({ type: "mouse_move", x: i / 20, y: i / 20 }));
    }

    // Only the first ydotool subprocess should be spawned while it is still in-flight
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({
      cmd: "ydotool",
      args: ["mousemove", "--absolute", "-x", "50", "-y", "50"],
    });
    expect(maxConcurrency).toBe(1);

    // Finish the first process -> drains ONLY the latest coalesced point (999, 999), skipping intermediate 18 points
    runningCount -= 1;
    activeProcs[0]!.emit("exit", 0);

    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toEqual({
      cmd: "ydotool",
      args: ["mousemove", "--absolute", "-x", "999", "-y", "999"],
    });
    expect(maxConcurrency).toBe(1);

    runningCount -= 1;
    activeProcs[1]!.emit("exit", 0);
    await Promise.all(promises);

    expect(calls).toHaveLength(2);

    // Clicking supersedes any pending coalesced mouse_move so the cursor does not jump backwards after click
    const pMove1 = injector.handleInput({ type: "mouse_move", x: 0.1, y: 0.1 });
    await vi.waitFor(() => expect(calls).toHaveLength(3));
    const pMove2 = injector.handleInput({ type: "mouse_move", x: 0.2, y: 0.2 }); // pending
    const pDown = injector.handleInput({ type: "mouse_down", x: 0.8, y: 0.9, button: "left" });

    // Complete move1 -> stale pending move2 must be dropped in favor of click's (799,899)
    runningCount -= 1;
    activeProcs[2]!.emit("exit", 0);

    await vi.waitFor(() => expect(calls).toHaveLength(4));
    expect(calls[3]).toEqual({
      cmd: "ydotool",
      args: ["mousemove", "--absolute", "-x", "799", "-y", "899"],
    });

    runningCount -= 1;
    activeProcs[3]!.emit("exit", 0);

    await vi.waitFor(() => expect(calls).toHaveLength(5));
    expect(calls[4]).toEqual({
      cmd: "ydotool",
      args: ["click", "0x40"],
    });

    runningCount -= 1;
    activeProcs[4]!.emit("exit", 0);
    await Promise.all([pMove1, pMove2, pDown]);
    expect(maxConcurrency).toBe(1);

    injector.dispose();
  });
});
