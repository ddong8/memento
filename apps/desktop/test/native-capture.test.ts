import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import {
  encodeMfv1Frame,
  H264AnnexBAccessUnitSplitter,
  HevcAnnexBAccessUnitSplitter,
  MFV1_HEADER_BYTES,
  MFV1_MAGIC,
  MFV1_MAX_PAYLOAD_BYTES,
  Mfv1StreamParser,
  NativeCaptureController,
  resolveNativeCaptureBinary,
  type NativeCaptureFrame,
} from "../src/remote-desktop/native-capture";

class FakeChildProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  killed = false;
  stdinLines: string[] = [];
  killSignals: Array<NodeJS.Signals | number | undefined> = [];

  constructor(private readonly autoExitOnKill = true) {
    super();
    let buf = "";
    this.stdin.on("data", (chunk: Buffer | string) => {
      buf += chunk.toString();
      let idx = buf.indexOf("\n");
      while (idx !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) this.stdinLines.push(line);
        idx = buf.indexOf("\n");
      }
    });
  }

  kill = vi.fn((signal?: NodeJS.Signals | number) => {
    this.killed = true;
    this.killSignals.push(signal);
    if (this.autoExitOnKill && this.exitCode === null) {
      this.exitCode = 0;
      queueMicrotask(() => {
        this.emit("exit", 0, signal ?? null);
        this.emit("close", 0, signal ?? null);
      });
    }
    return true;
  });

  crash(code = 1): void {
    this.exitCode = code;
    this.emit("exit", code, null);
    this.emit("close", code, null);
  }
}

describe("resolveNativeCaptureBinary", () => {
  it("resolves binary by priority: env -> resourcesPath/native -> appRoot/dist-native across platforms", () => {
    const existing = new Set<string>([
      "/custom/bin/memento-capture",
      join("/app/resources", "native", "memento-capture"),
      join("/repo/apps/desktop", "dist-native", "memento-capture"),
      join("/win/resources", "native", "memento-capture.exe"),
      join("/win/app", "dist-native", "memento-capture.exe"),
    ]);
    const existsSync = (p: string) => existing.has(p);

    // 1) Env override wins over everything
    expect(
      resolveNativeCaptureBinary({
        platform: "darwin",
        env: { MEMENTO_NATIVE_CAPTURE_BIN: "/custom/bin/memento-capture" },
        resourcesPath: "/app/resources",
        appRoot: "/repo/apps/desktop",
        existsSync,
      }),
    ).toBe("/custom/bin/memento-capture");

    // 2) Packaged resourcesPath/native wins over dev dist-native
    expect(
      resolveNativeCaptureBinary({
        platform: "darwin",
        env: {},
        resourcesPath: "/app/resources",
        appRoot: "/repo/apps/desktop",
        existsSync,
      }),
    ).toBe(join("/app/resources", "native", "memento-capture"));

    // 3) Fallback to appRoot/dist-native
    expect(
      resolveNativeCaptureBinary({
        platform: "darwin",
        env: {},
        resourcesPath: "/missing/resources",
        appRoot: "/repo/apps/desktop",
        existsSync,
      }),
    ).toBe(join("/repo/apps/desktop", "dist-native", "memento-capture"));

    // 4) Windows uses .exe suffix
    expect(
      resolveNativeCaptureBinary({
        platform: "win32",
        env: {},
        resourcesPath: "/win/resources",
        appRoot: "/win/app",
        existsSync,
      }),
    ).toBe(join("/win/resources", "native", "memento-capture.exe"));

    // 5) Returns null when nothing exists
    expect(
      resolveNativeCaptureBinary({
        platform: "darwin",
        env: {},
        resourcesPath: "/nope",
        appRoot: "/nope",
        existsSync: () => false,
      }),
    ).toBeNull();
  });
});

describe("Mfv1StreamParser", () => {
  const sampleFrame = (overrides: Partial<NativeCaptureFrame> = {}): NativeCaptureFrame => ({
    codec: "h264",
    isKeyFrame: true,
    width: 2560,
    height: 1600,
    frameId: 42,
    timestampUs: 987_654,
    encodeMs: 3.4,
    payload: new Uint8Array([0, 0, 0, 1, 0x65, 0x88, 0x84, 0x21]),
    ...overrides,
  });

  it("parses complete frames, arbitrary split chunks, and coalesced multi-frame bursts accurately", () => {
    const received: NativeCaptureFrame[] = [];
    const parser = new Mfv1StreamParser({
      onFrame: (f) => received.push(f),
    });

    // Single complete frame
    const f1 = sampleFrame();
    const raw1 = encodeMfv1Frame(f1);
    expect(raw1.byteLength).toBe(MFV1_HEADER_BYTES + f1.payload.byteLength);
    expect(parser.push(raw1)).toEqual([f1]);
    expect(parser.pendingBytes).toBe(0);

    // Split across 4 tiny chunks (header split + payload split)
    const f2 = sampleFrame({
      codec: "hevc",
      isKeyFrame: false,
      width: 1920,
      height: 1080,
      frameId: 43,
      timestampUs: 1_004_320,
      encodeMs: 1.7,
      payload: new Uint8Array([0, 0, 0, 1, 0x02, 0x01, 0xaa, 0xbb, 0xcc, 0xdd, 0xee]),
    });
    const raw2 = encodeMfv1Frame(f2);
    expect(parser.push(raw2.subarray(0, 5))).toEqual([]);
    expect(parser.pendingBytes).toBe(5);
    expect(parser.push(raw2.subarray(5, 24))).toEqual([]);
    expect(parser.pendingBytes).toBe(24);
    expect(parser.push(raw2.subarray(24, 28))).toEqual([]);
    expect(parser.push(raw2.subarray(28))).toEqual([f2]);
    expect(parser.pendingBytes).toBe(0);

    // Coalesced burst of 3 frames plus a partial 4th frame tail
    const f3 = sampleFrame({ frameId: 44, isKeyFrame: false, encodeMs: 2.1 });
    const f4 = sampleFrame({ frameId: 45, isKeyFrame: false, encodeMs: 2.2 });
    const f5 = sampleFrame({ frameId: 46, isKeyFrame: true, encodeMs: 4.5 });
    const f6 = sampleFrame({ frameId: 47, isKeyFrame: false, encodeMs: 1.9 });
    const raw6 = encodeMfv1Frame(f6);
    const burst = Buffer.concat([encodeMfv1Frame(f3), encodeMfv1Frame(f4), encodeMfv1Frame(f5), raw6.subarray(0, 10)]);
    const burstFrames = parser.push(burst);
    expect(burstFrames.map((f) => f.frameId)).toEqual([44, 45, 46]);
    expect(parser.pendingBytes).toBe(10);
    expect(parser.push(raw6.subarray(10))).toEqual([f6]);
    expect(parser.pendingBytes).toBe(0);
    expect(received.map((f) => f.frameId)).toEqual([42, 43, 44, 45, 46, 47]);
  });

  it("throws and resets internal buffer on bad magic, unsupported codec, or >4MB oversized payload", () => {
    const parser = new Mfv1StreamParser();

    // Invalid magic
    const badMagic = Buffer.alloc(32, 0xaa);
    expect(() => parser.push(badMagic)).toThrow(/Invalid MFV1 frame magic/);
    expect(parser.pendingBytes).toBe(0);

    // Unsupported codec id
    const badCodec = Buffer.alloc(MFV1_HEADER_BYTES + 4);
    badCodec.writeUInt32BE(MFV1_MAGIC, 0);
    badCodec.writeUInt8(1, 4);
    badCodec.writeUInt8(99, 5);
    badCodec.writeUInt32BE(4, 20);
    expect(() => parser.push(badCodec)).toThrow(/Unsupported MFV1 codec id/);
    expect(parser.pendingBytes).toBe(0);

    // Oversized payload (>4MB)
    const oversized = Buffer.alloc(MFV1_HEADER_BYTES + 16);
    oversized.writeUInt32BE(MFV1_MAGIC, 0);
    oversized.writeUInt8(1, 4);
    oversized.writeUInt8(1, 5);
    oversized.writeUInt32BE(MFV1_MAX_PAYLOAD_BYTES + 1, 20);
    expect(() => parser.push(oversized)).toThrow(/Invalid MFV1 payload length/);
    expect(parser.pendingBytes).toBe(0);

    // Parser remains clean and functional after error reset
    const valid = sampleFrame({ frameId: 99 });
    expect(parser.push(encodeMfv1Frame(valid))).toEqual([valid]);
  });
});

describe("H264AnnexBAccessUnitSplitter", () => {
  it("splits Annex-B NAL streams into complete access units and prepends cached SPS/PPS to subsequent IDR keyframes", () => {
    const splitter = new H264AnnexBAccessUnitSplitter();
    const sps = Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1f]);
    const pps = Buffer.from([0, 0, 0, 1, 0x68, 0xce, 0x38, 0x80]);
    const idr1 = Buffer.from([0, 0, 0, 1, 0x65, 0x88, 0x01, 0x02]);
    const p1 = Buffer.from([0, 0, 0, 1, 0x41, 0x9a, 0x03, 0x04]);
    const idr2NoParams = Buffer.from([0, 0, 0, 1, 0x65, 0x88, 0x05, 0x06]);
    const audTail = Buffer.from([0, 0, 0, 1, 0x09, 0xf0, 0, 0, 0, 1]);

    const frames = splitter.push(Buffer.concat([sps, pps, idr1, p1, idr2NoParams, audTail]));
    expect(frames).toHaveLength(3);
    expect(frames[0]!.isKeyFrame).toBe(true);
    expect(Buffer.from(frames[0]!.payload).equals(Buffer.concat([sps, pps, idr1]))).toBe(true);

    expect(frames[1]!.isKeyFrame).toBe(false);
    expect(Buffer.from(frames[1]!.payload).equals(p1)).toBe(true);

    // Second IDR lacked inline SPS/PPS; splitter automatically prepends cached SPS+PPS
    expect(frames[2]!.isKeyFrame).toBe(true);
    expect(Buffer.from(frames[2]!.payload).equals(Buffer.concat([sps, pps, idr2NoParams]))).toBe(true);
  });
});

describe("NativeCaptureController", () => {
  it("runs full sidecar lifecycle: cached probe -> start/ready -> MFV1 frames -> stdin commands -> crash fallback & stop cleanup", async () => {
    const spawned: Array<{ cmd: string; args: readonly string[]; proc: FakeChildProcess }> = [];
    const spawnMock = vi.fn((cmd: string, args: readonly string[], _opts: SpawnOptions) => {
      const proc = new FakeChildProcess();
      spawned.push({ cmd, args, proc });
      if (args.includes("--probe")) {
        queueMicrotask(() => {
          proc.stdout.write(`${JSON.stringify({ ok: true, codecs: ["h264", "hevc"], encoder: "VideoToolbox H.264 HW" })}\n`);
          proc.exitCode = 0;
          proc.emit("close", 0, null);
        });
      }
      return proc as unknown as ChildProcess;
    });

    const controller = new NativeCaptureController({
      platform: "darwin",
      readyTimeoutMs: 500,
      resolveBinary: () => "/app/resources/native/memento-capture",
      spawn: spawnMock,
    });

    // 1) probe() caches result
    const p1 = await controller.probe();
    const p2 = await controller.probe();
    expect(p1).toMatchObject({
      available: true,
      backend: "sidecar",
      binaryPath: "/app/resources/native/memento-capture",
      codecs: ["h264", "hevc"],
      encoder: "VideoToolbox H.264 HW",
    });
    expect(p2).toBe(p1);
    expect(spawnMock).toHaveBeenCalledTimes(1);

    // 2) start() spawns sidecar, waits for stderr NDJSON ready, streams MFV1 frames, and accepts control commands
    const frames: NativeCaptureFrame[] = [];
    const reconfiguredEvents: Array<Record<string, unknown>> = [];
    const onError = vi.fn();

    const startPromise = controller.start({
      displayId: "101",
      width: 1920,
      height: 1080,
      fps: 60,
      bitrateKbps: 4500,
      codec: "h264",
      onFrame: (frame) => frames.push(frame),
      onReconfigured: (evt) => reconfiguredEvents.push(evt),
      onError,
    });

    await vi.waitFor(() => {
      expect(spawned).toHaveLength(2);
    });
    const run = spawned[1]!;
    expect(run.cmd).toBe("/app/resources/native/memento-capture");
    expect(run.args).toEqual([
      "--display-id",
      "101",
      "--width",
      "1920",
      "--height",
      "1080",
      "--fps",
      "60",
      "--bitrate",
      "4500",
      "--codec",
      "h264",
    ]);

    run.proc.stderr.write(
      `${JSON.stringify({ event: "ready", codec: "h264", encoder: "VideoToolbox H.264 HW", width: 1920, height: 1080, fps: 60 })}\n`,
    );
    const ready = await startPromise;
    expect(ready).toEqual({
      codec: "h264",
      encoder: "VideoToolbox H.264 HW",
      width: 1920,
      height: 1080,
      fps: 60,
    });
    expect(controller.running).toBe(true);
    expect(controller.ready).toBe(true);
    expect(controller.encoder).toBe("VideoToolbox H.264 HW");

    // Stream an MFV1 keyframe + P-frame over stdout
    const idr: NativeCaptureFrame = {
      codec: "h264",
      isKeyFrame: true,
      width: 1920,
      height: 1080,
      frameId: 1,
      timestampUs: 1000,
      encodeMs: 2.3,
      payload: new Uint8Array([0, 0, 0, 1, 0x65, 0x01, 0x02]),
    };
    run.proc.stdout.write(encodeMfv1Frame(idr));
    await vi.waitFor(() => {
      expect(frames).toHaveLength(1);
    });
    expect(frames[0]).toEqual(idr);

    // Send bitrate, keyframe, and reconfigure NDJSON commands to stdin
    controller.setBitrate(2200);
    controller.requestKeyframe();
    controller.reconfigure({ displayId: "202", width: 2560, height: 1440, fps: 60, bitrateKbps: 6000 });
    run.proc.stderr.write(`${JSON.stringify({ event: "reconfigured", width: 2560, height: 1440 })}\n`);

    await vi.waitFor(() => {
      expect(run.proc.stdinLines).toHaveLength(3);
      expect(reconfiguredEvents).toHaveLength(1);
    });
    expect(run.proc.stdinLines.map((l) => JSON.parse(l) as Record<string, unknown>)).toEqual([
      { cmd: "bitrate", kbps: 2200 },
      { cmd: "keyframe" },
      { cmd: "reconfigure", displayId: "202", width: 2560, height: 1440, fps: 60, kbps: 6000 },
    ]);

    // 3) Unexpected subprocess crash triggers onError immediately for WebRTC fallback
    run.proc.crash(139);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith("native_process_exited:139");
    expect(controller.running).toBe(false);

    // 4) Clean stop() writes stop command, kills process, and does NOT fire onError
    const onError2 = vi.fn();
    const start2 = controller.start({
      displayId: "101",
      width: 1920,
      height: 1080,
      fps: 60,
      bitrateKbps: 2400,
      codec: "h264",
      onFrame: () => {},
      onError: onError2,
    });
    await vi.waitFor(() => {
      expect(spawned).toHaveLength(3);
    });
    const run2 = spawned[2]!;
    run2.proc.stderr.write(`${JSON.stringify({ event: "ready", codec: "h264", encoder: "VideoToolbox H.264 HW" })}\n`);
    await start2;

    await controller.stop();
    expect(run2.proc.stdinLines.map((l) => JSON.parse(l) as Record<string, unknown>)).toContainEqual({ cmd: "stop" });
    expect(run2.proc.kill).toHaveBeenCalled();
    expect(onError2).not.toHaveBeenCalled();
    expect(controller.running).toBe(false);
  });

  it("triggers onError and cleans up subprocess if ready event is not received before readyTimeoutMs", async () => {
    let spawnedProc: FakeChildProcess | null = null;
    const controller = new NativeCaptureController({
      platform: "win32",
      readyTimeoutMs: 120,
      resolveBinary: () => "C:\\Memento\\native\\memento-capture.exe",
      spawn: (_cmd, args) => {
        const proc = new FakeChildProcess();
        if (args.includes("--probe")) {
          queueMicrotask(() => {
            proc.stdout.write(`${JSON.stringify({ ok: true, codecs: ["h264"], encoder: "MediaFoundation H.264 HW" })}\n`);
            proc.exitCode = 0;
            proc.emit("close", 0, null);
          });
        } else {
          spawnedProc = proc;
        }
        return proc as unknown as ChildProcess;
      },
    });

    const onError = vi.fn();
    await expect(
      controller.start({
        displayId: "1",
        width: 1920,
        height: 1080,
        fps: 60,
        bitrateKbps: 3000,
        codec: "h264",
        onFrame: () => {},
        onError,
      }),
    ).rejects.toThrow("native_capture_ready_timeout");

    expect(onError).toHaveBeenCalledWith("native_capture_ready_timeout");
    expect(spawnedProc?.kill).toHaveBeenCalled();
    expect(controller.running).toBe(false);
  });

  it("probes Linux X11 ffmpeg encoders cleanly and falls back gracefully when DISPLAY or ffmpeg is missing", async () => {
    // 1) No DISPLAY on Linux -> cleanly unavailable without spawning ffmpeg
    const spawnSpy = vi.fn();
    const headlessLinux = new NativeCaptureController({
      platform: "linux",
      env: {},
      resolveBinary: () => null,
      spawn: spawnSpy as unknown as (cmd: string, args: readonly string[], opts: SpawnOptions) => ChildProcess,
    });
    const headlessRes = await headlessLinux.probe();
    expect(headlessRes).toMatchObject({ available: false, backend: "none", reason: "linux_no_x11_display" });
    expect(spawnSpy).not.toHaveBeenCalled();

    // 2) X11 DISPLAY + ffmpeg with hevc_nvenc & h264_nvenc & /dev/nvidia0 selects NVENC HEVC/H.264
    const nvencLinux = new NativeCaptureController({
      platform: "linux",
      env: { DISPLAY: ":0" },
      resolveBinary: () => null,
      existsSync: (p) => p === "/dev/nvidia0",
      spawn: (_cmd, _args) => {
        const proc = new FakeChildProcess();
        queueMicrotask(() => {
          proc.stdout.write(
            " V..... hevc_nvenc           NVIDIA NVENC hevc encoder\n V..... h264_nvenc           NVIDIA NVENC H.264 encoder\n V..... libx264\n",
          );
          proc.exitCode = 0;
          proc.emit("close", 0, null);
        });
        return proc as unknown as ChildProcess;
      },
    });
    const nvencRes = await nvencLinux.probe();
    expect(nvencRes).toMatchObject({
      available: true,
      backend: "linux-ffmpeg",
      codecs: ["hevc", "h264"],
      ffmpegEncoder: "h264_nvenc",
      ffmpegHevcEncoder: "hevc_nvenc",
    });

    // 3) HevcAnnexBAccessUnitSplitter splits HEVC VPS/SPS/PPS + IDR/P units cleanly
    const hevcSplitter = new HevcAnnexBAccessUnitSplitter();
    const vps = Buffer.from([0, 0, 0, 1, 0x40, 0x01, 0x0c, 0x01]);
    const sps = Buffer.from([0, 0, 0, 1, 0x42, 0x01, 0x01, 0x01]);
    const pps = Buffer.from([0, 0, 0, 1, 0x44, 0x01, 0xc1, 0x72]);
    const idr1 = Buffer.from([0, 0, 0, 1, 0x26, 0x01, 0xaf, 0x11]);
    const p1 = Buffer.from([0, 0, 0, 1, 0x02, 0x01, 0xaa, 0xbb]);
    const idr2 = Buffer.from([0, 0, 0, 1, 0x26, 0x01, 0xaf, 0x22]);
    const aud = Buffer.from([0, 0, 0, 1, 0x46, 0x01, 0x50, 0, 0, 0, 1]);
    const hevcFrames = hevcSplitter.push(Buffer.concat([vps, sps, pps, idr1, p1, idr2, aud]));
    expect(hevcFrames).toHaveLength(3);
    expect(hevcFrames[0]!.isKeyFrame).toBe(true);
    expect(hevcFrames[1]!.isKeyFrame).toBe(false);
    expect(hevcFrames[2]!.isKeyFrame).toBe(true);
    expect(Buffer.from(hevcFrames[2]!.payload).equals(Buffer.concat([vps, sps, pps, idr2]))).toBe(true);
  });
});
