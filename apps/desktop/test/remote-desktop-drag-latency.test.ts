import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { parseRemoteDesktopInputMessage } from "@memento/core";
import { NativeCaptureController } from "../src/remote-desktop/native-capture";

function createFakeSidecarProc() {
  const proc = new EventEmitter() as EventEmitter & {
    stdin: { write: ReturnType<typeof vi.fn>; destroyed: boolean; writable: boolean };
    stdout: EventEmitter;
    stderr: EventEmitter;
    killed: boolean;
    kill: ReturnType<typeof vi.fn>;
  };
  proc.stdin = { write: vi.fn(), destroyed: false, writable: true };
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.killed = false;
  proc.kill = vi.fn(() => {
    proc.killed = true;
    proc.emit("exit", 0, null);
  });
  return proc;
}

describe("remote desktop Windows drag & cursor latency optimizations", () => {
  it("parses hideHostCursor cleanly in native_video_hello messages", () => {
    expect(
      parseRemoteDesktopInputMessage({
        type: "native_video_hello",
        codecs: ["hevc", "h264"],
        maxWidth: 2560,
        maxHeight: 1440,
        maxFps: 60,
        hideHostCursor: true,
      }),
    ).toEqual({
      type: "native_video_hello",
      codecs: ["hevc", "h264"],
      maxWidth: 2560,
      maxHeight: 1440,
      maxFps: 60,
      hideHostCursor: true,
    });
  });

  it("passes --hide-cursor on win32 sidecar start and hot-reconfigures hideCursor without affecting macOS", async () => {
    const spawnedArgs: string[][] = [];
    const procs: ReturnType<typeof createFakeSidecarProc>[] = [];

    const controller = new NativeCaptureController({
      platform: "win32",
      resolveBinary: () => "C:\\memento\\memento-capture.exe",
      spawn: (_cmd, args) => {
        spawnedArgs.push([...args]);
        const p = createFakeSidecarProc();
        procs.push(p);
        queueMicrotask(() => {
          if (args.includes("--probe")) {
            p.stdout.emit("data", Buffer.from('{"ok":true,"codecs":["hevc","h264"],"encoder":"NVENC"}\n'));
            p.emit("close", 0);
          } else {
            p.stderr.emit(
              "data",
              Buffer.from('{"event":"ready","codec":"hevc","encoder":"NVENC","width":1920,"height":1080,"fps":60}\n'),
            );
          }
        });
        return p as unknown as import("node:child_process").ChildProcess;
      },
    });

    await controller.start({
      displayId: "0",
      width: 1920,
      height: 1080,
      fps: 60,
      bitrateKbps: 8000,
      codec: "hevc",
      hideCursor: true,
      onFrame: () => {},
      onError: () => {},
    });

    const startArgs = spawnedArgs.find((a) => !a.includes("--probe"));
    expect(startArgs).toBeDefined();
    expect(startArgs).toContain("--hide-cursor");

    controller.reconfigure({ hideCursor: false });
    const runProc = procs.at(-1)!;
    expect(runProc.stdin.write).toHaveBeenCalledWith(expect.stringContaining('"hideCursor":false'));
    await controller.stop();
  });

  it("guards Windows & macOS native capture sources against cursor lag, 200ms FPS-gate drop stalls, and Linux xdotool async stalls", () => {
    const cppSrc = readFileSync(join(__dirname, "../native/capture/windows/main.cpp"), "utf8");
    const swiftSrc = readFileSync(join(__dirname, "../native/capture/macos/main.swift"), "utf8");
    const hostSrc = readFileSync(join(__dirname, "../src/remote-desktop/host-manager.ts"), "utf8");
    const inputSrc = readFileSync(join(__dirname, "../src/remote-desktop/input-injector.ts"), "utf8");

    expect(cppSrc).toContain("hasPendingUnencodedFrame_");
    expect(cppSrc).toContain("flushPendingFrame");
    expect(cppSrc).toContain("AcquireNextFrame(acquireTimeoutMs");
    expect(cppSrc).toContain('arg == "--hide-cursor"');
    expect(cppSrc).toContain("(!config_.hideCursor) && composeDesktopWithCursor()");
    expect(cppSrc).toContain("setStaticRefineBoost");
    expect(swiftSrc).toContain('case "--hide-cursor":');
    expect(swiftSrc).toContain("sc.showsCursor = !cfg.hideCursor");
    expect(hostSrc).toContain("const DEFAULT_CURSOR_POLL_INTERVAL_MS = 120;");
    expect(hostSrc).toContain("cursorEmbedded: !(supportsCursorSuppression && session.nativeHideHostCursor)");
    expect(inputSrc).toContain("this.writeRawLineToActiveChild(`mousemove ${x} ${y}`)");
  });
});
