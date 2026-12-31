import { EventEmitter } from "node:events";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { RemoteDesktopDisplayInfo } from "@memento/core";

vi.mock("electron", () => ({
  systemPreferences: {
    getMediaAccessStatus: vi.fn(() => "granted"),
    isTrustedAccessibilityClient: vi.fn(() => true),
  },
  shell: {
    openExternal: vi.fn(() => Promise.resolve()),
  },
  clipboard: {
    readText: vi.fn(() => "electron-clip"),
    writeText: vi.fn(),
  },
}));

import { encodePowerShellCommand } from "../src/frontmost-app";
import {
  LINUX_EVDEV_KEYCODE_MAP,
  LINUX_KEYSYM_MAP,
  MAC_KEYCODE_MAP,
  normalizeKeyCode,
  resolveShortcutKeys,
  WIN_EXTENDED_KEY_CODES,
  WIN_VK_MAP,
} from "../src/remote-desktop/keymaps";
import {
  detectLinuxInputTool,
  isMacOsAudioCaptureSupported,
  MACOS_PRIVACY_SETTINGS_URLS,
  openSystemPermissionSettings,
  probeRemoteDesktopPermissions,
  resetLinuxInputToolCacheForTests,
  WINDOWS_UAC_NOTICE,
} from "../src/remote-desktop/permissions";
import {
  MACOS_INPUT_JXA_SCRIPT,
  projectPlatformCoords,
  RemoteDesktopInputInjector,
  resolveMacOsNativeInputBinary,
  resolveWindowsNativeInputBinary,
  WINDOWS_INPUT_BOOTSTRAP_PS,
  WINDOWS_INPUT_PS_SCRIPT,
  WINDOWS_INPUT_SCRIPT_ENV_VAR,
} from "../src/remote-desktop/input-injector";

class FakeWorkerProcess extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  killed = false;
  lines: string[] = [];

  constructor(private readonly onLine?: (line: string, proc: FakeWorkerProcess) => void) {
    super();
    let buf = "";
    this.stdin.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const parts = buf.split(/\r?\n/);
      buf = parts.pop() ?? "";
      for (const raw of parts) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        this.lines.push(trimmed);
        this.onLine?.(trimmed, this);
      }
    });
  }

  kill(): boolean {
    this.killed = true;
    queueMicrotask(() => this.emit("exit", 0));
    return true;
  }
}

function createFakeSpawn(autoReady = true) {
  const spawned: Array<{ cmd: string; args: readonly string[]; opts?: SpawnOptions; proc: FakeWorkerProcess }> = [];
  const spawnFn = vi.fn((cmd: string, args: readonly string[], opts?: SpawnOptions) => {
    const proc = new FakeWorkerProcess((line, p) => {
      if (line === "EXIT") {
        queueMicrotask(() => p.emit("exit", 0));
      }
    });
    spawned.push({ cmd, args, opts, proc });
    if (autoReady) {
      queueMicrotask(() => proc.stdout.write("READY\n"));
    }
    return proc as unknown as ChildProcess;
  });
  return { spawnFn: spawnFn as unknown as typeof spawn, mock: spawnFn, spawned };
}

describe("remote-desktop keymaps", () => {
  it("maps all standard KeyboardEvent.code entries consistently across macOS, Windows, and Linux", () => {
    const requiredCodes: string[] = [];
    for (let i = 0; i < 26; i++) requiredCodes.push(`Key${String.fromCharCode(65 + i)}`);
    for (let i = 0; i <= 9; i++) requiredCodes.push(`Digit${i}`);
    for (let i = 1; i <= 12; i++) requiredCodes.push(`F${i}`);
    for (let i = 0; i <= 9; i++) requiredCodes.push(`Numpad${i}`);
    requiredCodes.push(
      "Enter",
      "Escape",
      "Backspace",
      "Tab",
      "Space",
      "Minus",
      "Equal",
      "BracketLeft",
      "BracketRight",
      "Backslash",
      "Semicolon",
      "Quote",
      "Backquote",
      "Comma",
      "Period",
      "Slash",
      "CapsLock",
      "ArrowUp",
      "ArrowDown",
      "ArrowLeft",
      "ArrowRight",
      "Home",
      "End",
      "PageUp",
      "PageDown",
      "Insert",
      "Delete",
      "ShiftLeft",
      "ShiftRight",
      "ControlLeft",
      "ControlRight",
      "AltLeft",
      "AltRight",
      "MetaLeft",
      "MetaRight",
      "NumpadEnter",
    );

    for (const code of requiredCodes) {
      expect(MAC_KEYCODE_MAP[code], `MAC missing ${code}`).toBeTypeOf("number");
      expect(WIN_VK_MAP[code], `WIN missing ${code}`).toBeTypeOf("number");
      expect(LINUX_KEYSYM_MAP[code], `LINUX xdotool missing ${code}`).toBeTypeOf("string");
      expect(LINUX_EVDEV_KEYCODE_MAP[code], `LINUX evdev missing ${code}`).toBeTypeOf("number");
    }

    // Spot-check critical HIToolbox Events.h keycodes on macOS
    expect(MAC_KEYCODE_MAP.KeyA).toBe(0);
    expect(MAC_KEYCODE_MAP.KeyS).toBe(1);
    expect(MAC_KEYCODE_MAP.Digit5).toBe(23);
    expect(MAC_KEYCODE_MAP.Digit6).toBe(22);
    expect(MAC_KEYCODE_MAP.Enter).toBe(36);
    expect(MAC_KEYCODE_MAP.Tab).toBe(48);
    expect(MAC_KEYCODE_MAP.Space).toBe(49);
    expect(MAC_KEYCODE_MAP.Backspace).toBe(51);
    expect(MAC_KEYCODE_MAP.Escape).toBe(53);
    expect(MAC_KEYCODE_MAP.MetaLeft).toBe(55);
    expect(MAC_KEYCODE_MAP.ShiftLeft).toBe(56);
    expect(MAC_KEYCODE_MAP.AltLeft).toBe(58);
    expect(MAC_KEYCODE_MAP.ControlLeft).toBe(59);
    expect(MAC_KEYCODE_MAP.Delete).toBe(117);

    // Spot-check critical Win32 VK codes and extended flags
    expect(WIN_VK_MAP.KeyA).toBe(0x41);
    expect(WIN_VK_MAP.Enter).toBe(0x0d);
    expect(WIN_VK_MAP.Escape).toBe(0x1b);
    expect(WIN_VK_MAP.MetaLeft).toBe(0x5b);
    expect(WIN_VK_MAP.ShiftLeft).toBe(0xa0);
    expect(WIN_VK_MAP.ControlLeft).toBe(0xa2);
    expect(WIN_VK_MAP.AltLeft).toBe(0xa4);
    expect(WIN_EXTENDED_KEY_CODES.has("ArrowUp")).toBe(true);
    expect(WIN_EXTENDED_KEY_CODES.has("Delete")).toBe(true);
    expect(WIN_EXTENDED_KEY_CODES.has("NumpadEnter")).toBe(true);
    expect(WIN_EXTENDED_KEY_CODES.has("KeyA")).toBe(false);

    // Spot-check Linux X11 keysyms
    expect(LINUX_KEYSYM_MAP.Enter).toBe("Return");
    expect(LINUX_KEYSYM_MAP.Backspace).toBe("BackSpace");
    expect(LINUX_KEYSYM_MAP.Space).toBe("space");
    expect(LINUX_KEYSYM_MAP.MetaLeft).toBe("Super_L");
    expect(LINUX_KEYSYM_MAP.ArrowUp).toBe("Up");
  });

  it("normalizes friendly key names and adapts Primary shortcut modifier per platform", () => {
    expect(normalizeKeyCode("Primary", "darwin")).toBe("MetaLeft");
    expect(normalizeKeyCode("Primary", "win32")).toBe("ControlLeft");
    expect(normalizeKeyCode("Primary", "linux")).toBe("ControlLeft");
    expect(normalizeKeyCode("Cmd", "darwin")).toBe("MetaLeft");
    expect(normalizeKeyCode("Win", "win32")).toBe("MetaLeft");
    expect(normalizeKeyCode("Esc", "darwin")).toBe("Escape");
    expect(normalizeKeyCode(" ", "darwin")).toBe("Space");

    expect(resolveShortcutKeys(["Primary", "c"], "darwin")).toEqual(["MetaLeft", "KeyC"]);
    expect(resolveShortcutKeys(["Primary", "c"], "win32")).toEqual(["ControlLeft", "KeyC"]);
    expect(resolveShortcutKeys(["v", "Shift", "Primary"], "darwin")).toEqual(["ShiftLeft", "MetaLeft", "KeyV"]);
    expect(resolveShortcutKeys(["Ctrl+Shift+Esc"], "win32")).toEqual(["ControlLeft", "ShiftLeft", "Escape"]);
    expect(resolveShortcutKeys(["Alt", "F4", "Alt"], "win32")).toEqual(["AltLeft", "F4"]);
    expect(resolveShortcutKeys(["Meta", "Tab"], "darwin")).toEqual(["MetaLeft", "Tab"]);
  });
});

describe("remote-desktop permissions probe", () => {
  it("reports macOS screen recording, accessibility, and ScreenCaptureKit audio status", () => {
    const granted = probeRemoteDesktopPermissions({
      platform: "darwin",
      osRelease: "23.6.0",
      systemPreferences: {
        getMediaAccessStatus: () => "granted",
        isTrustedAccessibilityClient: () => true,
      },
    });
    expect(granted).toEqual({
      screenRecording: "granted",
      accessibility: true,
      inputSupported: true,
      inputMethod: "macos-cgevent-jxa",
      audioSupported: true,
    });

    const deniedOlder = probeRemoteDesktopPermissions({
      platform: "darwin",
      osRelease: "21.6.0",
      systemPreferences: {
        getMediaAccessStatus: () => "denied",
        isTrustedAccessibilityClient: () => false,
      },
    });
    expect(deniedOlder.screenRecording).toBe("denied");
    expect(deniedOlder.accessibility).toBe(false);
    expect(deniedOlder.audioSupported).toBe(false);
    expect(isMacOsAudioCaptureSupported("22.0.0")).toBe(true);
    expect(isMacOsAudioCaptureSupported("21.9.0")).toBe(false);
  });

  it("reports Windows Win32 SendInput capabilities and UAC notice", () => {
    const win = probeRemoteDesktopPermissions({ platform: "win32" });
    expect(win).toEqual({
      screenRecording: "granted",
      accessibility: true,
      inputSupported: true,
      inputMethod: "win32-sendinput",
      audioSupported: true,
      uacNotice: WINDOWS_UAC_NOTICE,
    });
    expect(win.uacNotice).toContain("UAC");
  });

  it("detects Linux xdotool / ydotool availability including pure Wayland and missing tools", () => {
    resetLinuxInputToolCacheForTests();
    const x11 = probeRemoteDesktopPermissions({
      platform: "linux",
      env: { DISPLAY: ":0" },
      whichSync: (bin) => bin === "xdotool",
    });
    expect(x11).toEqual({
      screenRecording: "granted",
      accessibility: true,
      inputSupported: true,
      inputMethod: "linux-xdotool",
      audioSupported: false,
    });

    const wayland = probeRemoteDesktopPermissions({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-0" },
      whichSync: (bin) => bin === "xdotool" || bin === "ydotool",
    });
    // Pure Wayland ignores xdotool and picks ydotool
    expect(wayland.inputSupported).toBe(true);
    expect(wayland.inputMethod).toBe("linux-ydotool");

    const none = probeRemoteDesktopPermissions({
      platform: "linux",
      env: { DISPLAY: ":0" },
      whichSync: () => false,
    });
    expect(none.inputSupported).toBe(false);
    expect(none.inputMethod).toBe("none");
    expect(detectLinuxInputTool({ env: { DISPLAY: ":0" }, whichSync: (b) => b === "ydotool" })).toBe("ydotool");
  });

  it("opens macOS System Settings privacy panes only on darwin", () => {
    const openExternal = vi.fn(() => Promise.resolve());
    openSystemPermissionSettings("screen", { platform: "darwin", shell: { openExternal } });
    openSystemPermissionSettings("accessibility", { platform: "darwin", shell: { openExternal } });
    openSystemPermissionSettings("screen", { platform: "win32", shell: { openExternal } });

    expect(openExternal).toHaveBeenCalledTimes(2);
    expect(openExternal).toHaveBeenNthCalledWith(1, MACOS_PRIVACY_SETTINGS_URLS.screen);
    expect(openExternal).toHaveBeenNthCalledWith(2, MACOS_PRIVACY_SETTINGS_URLS.accessibility);
  });
});

describe("remote-desktop multi-monitor coordinate projection", () => {
  const macRetinaLeftDisplay: RemoteDesktopDisplayInfo = {
    id: "disp-left",
    label: "Left External",
    x: -1920,
    y: 120,
    width: 1920,
    height: 1080,
    scaleFactor: 2,
    primary: false,
  };

  const winHighDpiDisplay: RemoteDesktopDisplayInfo = {
    id: "win-150",
    label: "4K Scaled 150%",
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
    scaleFactor: 1.5,
    primary: true,
  };

  it("uses logical DIP points on macOS CoreGraphics (does NOT multiply Retina scaleFactor)", () => {
    expect(projectPlatformCoords(macRetinaLeftDisplay, 0, 0, "darwin")).toEqual({ x: -1920, y: 120 });
    expect(projectPlatformCoords(macRetinaLeftDisplay, 1, 1, "darwin")).toEqual({ x: -1, y: 1199 });
    expect(projectPlatformCoords(macRetinaLeftDisplay, 0.5, 0.5, "darwin")).toEqual({ x: -960, y: 660 });
    // Out-of-range and NaN coordinates clamp safely to display bounds
    expect(projectPlatformCoords(macRetinaLeftDisplay, -5, 99, "darwin")).toEqual({ x: -1920, y: 1199 });
    expect(projectPlatformCoords(macRetinaLeftDisplay, Number.NaN, Number.POSITIVE_INFINITY, "darwin")).toEqual({
      x: -1920,
      y: 120,
    });
  });

  it("uses physical pixels on Windows PER_MONITOR_AWARE_V2 (scaleFactor or Electron dipToScreenPoint)", () => {
    // 1920*1.5 = 2880, 1080*1.5 = 1620 -> max coords (2879, 1619)
    expect(projectPlatformCoords(winHighDpiDisplay, 0, 0, "win32")).toEqual({ x: 0, y: 0 });
    expect(projectPlatformCoords(winHighDpiDisplay, 1, 1, "win32")).toEqual({ x: 2879, y: 1619 });
    expect(projectPlatformCoords(winHighDpiDisplay, 0.5, 0.5, "win32")).toEqual({ x: 1440, y: 810 });

    // Negative multi-monitor offset scaled to physical coordinates
    const winLeft: RemoteDesktopDisplayInfo = {
      ...macRetinaLeftDisplay,
      scaleFactor: 1.5,
    };
    expect(projectPlatformCoords(winLeft, 0, 0, "win32")).toEqual({ x: -2880, y: 180 });
    expect(projectPlatformCoords(winLeft, 1, 1, "win32")).toEqual({ x: -1, y: 1799 });

    // Mixed-DPI Electron dipToScreenPoint hook takes precedence when supplied
    const dipToScreenPoint = vi.fn((pt: { x: number; y: number }) => ({ x: pt.x + 3840, y: pt.y * 2 }));
    expect(projectPlatformCoords(winHighDpiDisplay, 0.5, 0.5, "win32", dipToScreenPoint)).toEqual({
      x: 4800,
      y: 1080,
    });
    expect(dipToScreenPoint).toHaveBeenCalledWith({ x: 960, y: 540 });
  });
});

describe("RemoteDesktopInputInjector", () => {
  const display: RemoteDesktopDisplayInfo = {
    id: "main",
    label: "Primary",
    x: 0,
    y: 0,
    width: 1000,
    height: 500,
    scaleFactor: 2,
    primary: true,
  };

  it("hard-blocks all mutating input and clipboard_set in viewOnly mode while allowing clipboard_get", async () => {
    const fake = createFakeSpawn();
    const writeClipboard = vi.fn();
    const wakeDisplay = vi.fn();
    const injector = new RemoteDesktopInputInjector({
      platform: "darwin",
      viewOnly: true,
      getDisplay: () => display,
      readClipboard: () => "readonly-clip",
      writeClipboard,
      wakeDisplay,
      spawnFn: fake.spawnFn,
    });

    await injector.handleInput({ type: "mouse_move", x: 0.5, y: 0.5 });
    await injector.handleInput({ type: "mouse_down", x: 0.5, y: 0.5, button: "left" });
    await injector.handleInput({ type: "mouse_up", x: 0.5, y: 0.5, button: "left" });
    await injector.handleInput({ type: "mouse_dblclick", x: 0.5, y: 0.5, button: "left" });
    await injector.handleInput({ type: "mouse_wheel", x: 0.5, y: 0.5, deltaX: 0, deltaY: 120 });
    await injector.handleInput({ type: "key_down", code: "KeyA" });
    await injector.handleInput({ type: "key_up", code: "KeyA" });
    await injector.handleInput({ type: "shortcut", keys: ["Primary", "c"] });
    await injector.handleInput({ type: "text", text: "你好" });
    await injector.handleInput({ type: "clipboard_set", text: "blocked" });
    await injector.handleInput({ type: "wake_display" });
    await injector.handleInput({ type: "lock_screen" });
    await injector.lockScreen();

    expect(fake.mock).not.toHaveBeenCalled();
    expect(writeClipboard).not.toHaveBeenCalled();
    expect(wakeDisplay).not.toHaveBeenCalled();

    const clipRes = await injector.handleInput({ type: "clipboard_get" });
    expect(clipRes).toEqual({ clipboardText: "readonly-clip" });
    injector.dispose();
  });

  it("reuses a single persistent macOS JXA worker for mouse, dblclick, wheel, keyboard, shortcut, and Unicode text", async () => {
    const fake = createFakeSpawn();
    let clipStore = "initial";
    const injector = new RemoteDesktopInputInjector({
      platform: "darwin",
      macNativeInputBinary: null,
      getDisplay: () => display,
      readClipboard: () => clipStore,
      writeClipboard: (t) => {
        clipStore = t;
      },
      spawnFn: fake.spawnFn,
    });

    await injector.handleInput({ type: "mouse_move", x: 0.5, y: 0.5 });
    await injector.handleInput({ type: "mouse_dblclick", x: 0.25, y: 0.5, button: "left" });
    await injector.handleInput({ type: "mouse_wheel", x: 0.5, y: 0.5, deltaX: 20, deltaY: 120 });
    await injector.handleInput({ type: "shortcut", keys: ["Primary", "c"] });
    await injector.handleInput({ type: "text", text: "你好 Memento 🚀" });
    await injector.handleInput({ type: "clipboard_set", text: "synced-text" });
    const clip = await injector.handleInput({ type: "clipboard_get" });

    expect(clip).toEqual({ clipboardText: "synced-text" });
    expect(fake.mock).toHaveBeenCalledTimes(1);
    expect(fake.spawned[0]!.cmd).toBe("osascript");
    expect(fake.spawned[0]!.args[0]).toBe("-l");
    expect(fake.spawned[0]!.args[1]).toBe("JavaScript");

    const parsed = fake.spawned[0]!.proc.lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsed).toEqual([
      { t: "move", x: 500, y: 250 },
      { t: "mousedown", x: 250, y: 250, b: "left" },
      { t: "mouseup", x: 250, y: 250, b: "left" },
      { t: "mousedown", x: 250, y: 250, b: "left", c: 2 },
      { t: "mouseup", x: 250, y: 250, b: "left", c: 2 },
      { t: "wheel", x: 500, y: 250, dx: -20, dy: -120 },
      // Primary + C on macOS -> MetaLeft(55) down, KeyC(8) down, KeyC(8) up, MetaLeft(55) up
      { t: "keydown", k: 55 },
      { t: "keydown", k: 8 },
      { t: "keyup", k: 8 },
      { t: "keyup", k: 55 },
      { t: "text", s: "你好 Memento 🚀" },
    ]);

    expect(injector.getPressedKeys().size).toBe(0);
    expect(injector.getPressedButtons().size).toBe(0);
    injector.dispose();
    expect(fake.spawned[0]!.proc.lines[fake.spawned[0]!.proc.lines.length - 1]).toBe("EXIT");
  });

  it("releases all held keys (primary before modifiers in reverse order) and mouse buttons on releaseAllKeys() and dispose()", async () => {
    const fake = createFakeSpawn();
    const injector = new RemoteDesktopInputInjector({
      platform: "darwin",
      getDisplay: () => display,
      spawnFn: fake.spawnFn,
    });

    // No-op when nothing is held: does not even spawn a worker
    await injector.releaseAllKeys();
    expect(fake.mock).not.toHaveBeenCalled();

    await injector.handleInput({ type: "key_down", code: "MetaLeft" });
    await injector.handleInput({ type: "key_down", code: "ShiftLeft" });
    await injector.handleInput({ type: "key_down", code: "KeyA" });
    await injector.handleInput({ type: "mouse_down", x: 0.1, y: 0.2, button: "right" });

    expect([...injector.getPressedKeys()]).toEqual(["MetaLeft", "ShiftLeft", "KeyA"]);
    expect([...injector.getPressedButtons()]).toEqual(["right"]);

    await injector.releaseAllKeys();
    expect(injector.getPressedKeys().size).toBe(0);
    expect(injector.getPressedButtons().size).toBe(0);

    const parsedAfterRelease = fake.spawned[0]!.proc.lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsedAfterRelease.slice(4)).toEqual([
      { t: "keyup", k: 0 }, // KeyA first
      { t: "keyup", k: 56 }, // ShiftLeft before MetaLeft
      { t: "keyup", k: 55 }, // MetaLeft last
      { t: "mouseup", x: 100, y: 100, b: "right" },
    ]);

    // Hold keys again and verify synchronous dispose() flushes releases BEFORE EXIT
    await injector.handleInput({ type: "key_down", code: "ControlLeft" });
    await injector.handleInput({ type: "mouse_down", x: 0.5, y: 0.5, button: "left" });
    injector.dispose();

    const tail = fake.spawned[0]!.proc.lines.slice(-3);
    expect(JSON.parse(tail[0]!)).toEqual({ t: "keyup", k: 59 });
    expect(JSON.parse(tail[1]!)).toEqual({ t: "mouseup", x: 500, y: 250, b: "left" });
    expect(tail[2]).toBe("EXIT");
  });

  it("auto-releases stuck keys when switching to viewOnly mid-session", async () => {
    const fake = createFakeSpawn();
    const injector = new RemoteDesktopInputInjector({
      platform: "darwin",
      getDisplay: () => display,
      spawnFn: fake.spawnFn,
    });

    await injector.handleInput({ type: "key_down", code: "AltLeft" });
    expect(injector.getPressedKeys().has("AltLeft")).toBe(true);

    injector.setViewOnly(true);
    await vi.waitFor(() => {
      expect(injector.getPressedKeys().size).toBe(0);
    });
    const last = JSON.parse(fake.spawned[0]!.proc.lines[fake.spawned[0]!.proc.lines.length - 1]!) as Record<
      string,
      unknown
    >;
    expect(last).toEqual({ t: "keyup", k: 58 });
    injector.dispose();
  });

  it("uses hidden PowerShell Win32 SendInput worker with physical coords, extended keys, and HWHEEL sign on Windows", async () => {
    const fake = createFakeSpawn();
    const winDisplay: RemoteDesktopDisplayInfo = {
      id: "win-1",
      label: "Primary",
      x: 0,
      y: 0,
      width: 1000,
      height: 500,
      scaleFactor: 1.5,
      primary: true,
    };
    const injector = new RemoteDesktopInputInjector({
      platform: "win32",
      winNativeInputBinary: null,
      getDisplay: () => winDisplay,
      spawnFn: fake.spawnFn,
    });

    await injector.handleInput({ type: "mouse_move", x: 1, y: 1 });
    await injector.handleInput({ type: "mouse_wheel", x: 0.5, y: 0.5, deltaX: 60, deltaY: 120 });
    await injector.handleInput({ type: "key_down", code: "ArrowUp" });
    await injector.handleInput({ type: "key_up", code: "ArrowUp" });
    await injector.handleInput({ type: "shortcut", keys: ["Primary", "v"] });

    expect(fake.mock).toHaveBeenCalledTimes(1);
    expect(fake.spawned[0]!.cmd).toBe("powershell.exe");
    expect(fake.spawned[0]!.args).toContain("-EncodedCommand");
    expect(fake.spawned[0]!.args).toContain("-WindowStyle");
    expect(fake.spawned[0]!.args).toContain("Hidden");
    expect(fake.spawned[0]!.opts?.windowsHide).toBe(true);

    // Verify tiny bootstrap command stays strictly under Windows CreateProcessW 32,767-char limit
    // and delivers the full C# Win32 worker via MEMENTO_WIN_INPUT_SCRIPT env var with CRLF line endings
    const encIdx = fake.spawned[0]!.args.indexOf("-EncodedCommand");
    const fullCmdLineLen = [fake.spawned[0]!.cmd, ...fake.spawned[0]!.args].join(" ").length;
    expect(fullCmdLineLen).toBeLessThan(4096);
    const decoded = Buffer.from(fake.spawned[0]!.args[encIdx + 1]!, "base64").toString("utf16le");
    expect(decoded).toBe(WINDOWS_INPUT_BOOTSTRAP_PS);
    const envScript = fake.spawned[0]!.opts?.env?.[WINDOWS_INPUT_SCRIPT_ENV_VAR];
    expect(typeof envScript).toBe("string");
    expect(envScript!.length).toBeLessThan(30_000);
    expect(envScript!.replace(/\r\n/g, "\n")).toBe(WINDOWS_INPUT_PS_SCRIPT);
    expect(WINDOWS_INPUT_PS_SCRIPT).toContain("Add-Type @'");
    expect(WINDOWS_INPUT_PS_SCRIPT).toContain("SetProcessDpiAwarenessContext((IntPtr)(-4))");
    expect(WINDOWS_INPUT_PS_SCRIPT).toContain("GetSystemMetrics(76)");
    expect(WINDOWS_INPUT_PS_SCRIPT).toContain("GetSystemMetrics(79)");
    expect(WINDOWS_INPUT_PS_SCRIPT).toContain("MOUSEEVENTF_VIRTUALDESK");
    expect(WINDOWS_INPUT_PS_SCRIPT).toContain("MOUSEEVENTF_HWHEEL");
    expect(WINDOWS_INPUT_PS_SCRIPT).toContain("KEYEVENTF_UNICODE");
    expect(WINDOWS_INPUT_PS_SCRIPT).toContain("KEYEVENTF_EXTENDEDKEY");
    expect(WINDOWS_INPUT_PS_SCRIPT).toContain("RunStdinLoop()");
    expect(WINDOWS_INPUT_PS_SCRIPT).not.toContain("ConvertFrom-Json");
    expect(WINDOWS_INPUT_PS_SCRIPT).not.toMatch(/\$pid\s*=/i);
    expect(encodePowerShellCommand(WINDOWS_INPUT_BOOTSTRAP_PS)).toBe(fake.spawned[0]!.args[encIdx + 1]);

    // Verify smooth accumulation for small Mac trackpad micro-deltas (<40px) on Windows
    const beforeTrackpad = fake.spawned[0]!.proc.lines.length;
    await injector.handleInput({ type: "mouse_wheel", x: 0.5, y: 0.5, deltaX: 0, deltaY: 5 }); // 5*2.4 = 12 (<24 held)
    await injector.handleInput({ type: "mouse_wheel", x: 0.5, y: 0.5, deltaX: 0, deltaY: 6 }); // 12+14.4 = 26.4 -> emits -26
    const afterTrackpad = fake.spawned[0]!.proc.lines.slice(beforeTrackpad).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(afterTrackpad).toEqual([{ t: "wheel", x: 750, y: 375, dx: 0, dy: -26 }]);

    const parsed = fake.spawned[0]!.proc.lines.slice(0, beforeTrackpad).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsed).toEqual([
      { t: "move", x: 1499, y: 749 }, // 1000*1.5-1, 500*1.5-1
      { t: "wheel", x: 750, y: 375, dx: 60, dy: -120 }, // Win32 HWHEEL keeps +dx, WHEEL inverts dy
      { t: "keydown", k: 0x26, e: true }, // ArrowUp with KEYEVENTF_EXTENDEDKEY
      { t: "keyup", k: 0x26, e: true },
      // Primary + V on Windows -> ControlLeft(0xA2), KeyV(0x56)
      { t: "keydown", k: 0xa2 },
      { t: "keydown", k: 0x56 },
      { t: "keyup", k: 0x56 },
      { t: "keyup", k: 0xa2 },
    ]);

    injector.dispose();
  });

  it.skipIf(process.platform !== "win32")(
    "real Windows PowerShell 5.1 compiles MementoWin32Input, reaches READY, responds to cursor query, and exits cleanly",
    async () => {
      const shapes: string[] = [];
      const injector = new RemoteDesktopInputInjector({
        platform: "win32",
        winNativeInputBinary: null,
        readyTimeoutMs: 20_000,
        onCursorShape: (shape) => shapes.push(shape),
      });
      try {
        expect(injector.getActiveWindowsBackend()).toBe("powershell-sendinput");
        const ready = await injector.warmup();
        expect(ready).toBe(true);
        expect(injector.requestCursorShape()).toBe(true);
        await vi.waitFor(
          () => {
            expect(shapes.length).toBeGreaterThanOrEqual(1);
          },
          { timeout: 5_000 },
        );
      } finally {
        injector.dispose();
      }
    },
    25_000,
  );

  it("prefers compiled Windows native C++ memento-input.exe over PowerShell when available and resolves priority cleanly", async () => {
    const envBin = join("C:\\custom", "memento-input.exe");
    const pkgBin = join("C:\\Program Files\\Memento\\resources", "native", "memento-input.exe");
    const devBin = join("C:\\repo\\apps\\desktop", "dist-native", "memento-input.exe");
    const existing = new Set<string>([envBin, pkgBin, devBin]);
    const existsSync = (p: string) => existing.has(p);

    expect(
      resolveWindowsNativeInputBinary({
        platform: "darwin",
        env: { MEMENTO_NATIVE_INPUT_BIN: envBin },
        existsSync,
      }),
    ).toBeNull();
    expect(
      resolveWindowsNativeInputBinary({
        platform: "win32",
        env: { MEMENTO_NATIVE_INPUT_BIN: envBin },
        resourcesPath: "C:\\Program Files\\Memento\\resources",
        appRoot: "C:\\repo\\apps\\desktop",
        existsSync,
      }),
    ).toBe(envBin);
    expect(
      resolveWindowsNativeInputBinary({
        platform: "win32",
        env: {},
        resourcesPath: "C:\\Program Files\\Memento\\resources",
        appRoot: "C:\\repo\\apps\\desktop",
        existsSync,
      }),
    ).toBe(pkgBin);
    expect(
      resolveWindowsNativeInputBinary({
        platform: "win32",
        env: {},
        resourcesPath: "C:\\missing",
        appRoot: "C:\\repo\\apps\\desktop",
        existsSync,
      }),
    ).toBe(devBin);

    const fake = createFakeSpawn();
    const nativeInj = new RemoteDesktopInputInjector({
      platform: "win32",
      winNativeInputBinary: pkgBin,
      getDisplay: () => ({ ...display, scaleFactor: 1.5 }),
      spawnFn: fake.spawnFn,
    });
    expect(nativeInj.getActiveWindowsBackend()).toBe("cpp-native");
    await nativeInj.handleInput({ type: "mouse_move", x: 0.5, y: 0.5 });
    await nativeInj.handleInput({ type: "key_down", code: "KeyA" });
    expect(fake.spawned[0]!.cmd).toBe(pkgBin);
    expect(fake.spawned[0]!.args).toEqual([]);
    expect(fake.spawned[0]!.opts?.windowsHide).toBe(true);
    expect(fake.spawned[0]!.proc.lines.map((l) => JSON.parse(l) as Record<string, unknown>)).toEqual([
      { t: "move", x: 750, y: 375 },
      { t: "keydown", k: 0x41 },
    ]);
    nativeInj.dispose();
  });

  it.skipIf(process.platform !== "win32")(
    "real compiled Windows C++ memento-input.exe (when built) responds READY + CURSOR:<shape> in <2s and exits cleanly",
    async () => {
      const nativeBin = resolveWindowsNativeInputBinary({ platform: "win32" });
      if (!nativeBin) return;

      const shapes: string[] = [];
      const injector = new RemoteDesktopInputInjector({
        platform: "win32",
        winNativeInputBinary: nativeBin,
        readyTimeoutMs: 3_000,
        onCursorShape: (shape) => shapes.push(shape),
      });
      try {
        expect(injector.getActiveWindowsBackend()).toBe("cpp-native");
        const startedAt = Date.now();
        const ready = await injector.warmup();
        expect(ready).toBe(true);
        expect(Date.now() - startedAt).toBeLessThan(2_000);
        expect(injector.requestCursorShape()).toBe(true);
        await vi.waitFor(
          () => {
            expect(shapes.length).toBeGreaterThanOrEqual(1);
          },
          { timeout: 2_000 },
        );
      } finally {
        injector.dispose();
      }
    },
    10_000,
  );

  it("supports persistent Linux xdotool stdin worker and ydotool fallback", async () => {
    const xdoFake = createFakeSpawn(false);
    const xdoInjector = new RemoteDesktopInputInjector({
      platform: "linux",
      linuxTool: "xdotool",
      getDisplay: () => ({ ...display, scaleFactor: 1 }),
      spawnFn: xdoFake.spawnFn,
    });

    await xdoInjector.handleInput({ type: "mouse_down", x: 0.5, y: 0.5, button: "right" });
    await xdoInjector.handleInput({ type: "mouse_wheel", x: 0.5, y: 0.5, deltaX: -80, deltaY: 120 });
    await xdoInjector.handleInput({ type: "key_down", code: "ControlLeft" });
    await xdoInjector.handleInput({ type: "text", text: "it's\nok" });

    expect(xdoFake.mock).toHaveBeenCalledTimes(1);
    expect(xdoFake.spawned[0]!.cmd).toBe("xdotool");
    expect(xdoFake.spawned[0]!.args).toEqual(["-"]);
    expect(xdoFake.spawned[0]!.proc.lines).toEqual([
      "mousemove 500 250",
      "mousedown 3",
      "mousemove 500 250",
      "click --repeat 3 5",
      "click --repeat 2 6",
      "keydown Control_L",
      "type --clearmodifiers --delay 0 -- 'it'\\''s'",
      "key Return",
      "type --clearmodifiers --delay 0 -- 'ok'",
    ]);
    xdoInjector.dispose();

    // ydotool fallback spawns queued commands with evdev keycodes
    const ydoCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    const ydoSpawn = vi.fn((cmd: string, args: readonly string[]) => {
      ydoCalls.push({ cmd, args });
      const proc = new FakeWorkerProcess();
      queueMicrotask(() => proc.emit("exit", 0));
      return proc as unknown as ChildProcess;
    });
    const ydoInjector = new RemoteDesktopInputInjector({
      platform: "linux",
      linuxTool: "ydotool",
      getDisplay: () => ({ ...display, scaleFactor: 1 }),
      spawnFn: ydoSpawn as unknown as typeof spawn,
    });

    await ydoInjector.handleInput({ type: "mouse_move", x: 0.2, y: 0.4 });
    await ydoInjector.handleInput({ type: "key_down", code: "Enter" });
    await ydoInjector.handleInput({ type: "key_up", code: "Enter" });

    expect(ydoCalls).toEqual([
      { cmd: "ydotool", args: ["mousemove", "--absolute", "-x", "200", "-y", "200"] },
      { cmd: "ydotool", args: ["key", "28:1"] },
      { cmd: "ydotool", args: ["key", "28:0"] },
    ]);
    ydoInjector.dispose();
  });

  it("applies cooldown after unexpected worker crash and recovers cleanly once cooldown elapses", async () => {
    let now = 10_000;
    const fake = createFakeSpawn();
    const injector = new RemoteDesktopInputInjector({
      platform: "darwin",
      getDisplay: () => display,
      spawnFn: fake.spawnFn,
      now: () => now,
      restartCooldownMs: 3_000,
    });

    await injector.handleInput({ type: "mouse_move", x: 0.1, y: 0.1 });
    expect(fake.mock).toHaveBeenCalledTimes(1);

    // Crash the active worker unexpectedly
    fake.spawned[0]!.proc.emit("exit", 1);

    // During cooldown window, input is safely dropped without process storms
    now += 1_000;
    await injector.handleInput({ type: "mouse_move", x: 0.2, y: 0.2 });
    expect(fake.mock).toHaveBeenCalledTimes(1);

    // After cooldown expires, worker respawns seamlessly
    now += 3_000;
    await injector.handleInput({ type: "mouse_move", x: 0.3, y: 0.3 });
    expect(fake.mock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fake.spawned[1]!.proc.lines[0]!)).toEqual({ t: "move", x: 300, y: 150 });
    injector.dispose();
  });

  it.skipIf(process.platform !== "darwin")(
    "passes real macOS osascript -l JavaScript syntax & lifecycle check with EXIT (zero real OS events)",
    async () => {
      expect(MACOS_INPUT_JXA_SCRIPT).not.toContain("$.exit(");
      expect(MACOS_INPUT_JXA_SCRIPT).not.toContain("$.CFRelease(");
      expect(MACOS_INPUT_JXA_SCRIPT).toContain("CGEventKeyboardSetUnicodeString");
      expect(MACOS_INPUT_JXA_SCRIPT).toContain("CGEventCreateScrollWheelEvent2");
      expect(MACOS_INPUT_JXA_SCRIPT).toContain("CGEventSetFlags");

      const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const proc = spawn("osascript", ["-l", "JavaScript", "-e", MACOS_INPUT_JXA_SCRIPT], {
            stdio: ["pipe", "pipe", "pipe"],
          });
          let stdout = "";
          let stderr = "";
          let sentExit = false;

          const timer = setTimeout(() => {
            proc.kill("SIGKILL");
            reject(new Error(`JXA worker timed out. stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`));
          }, 8_000);

          proc.stdout.on("data", (chunk: Buffer) => {
            stdout += chunk.toString("utf8");
            if (!sentExit && stdout.includes("READY")) {
              sentExit = true;
              proc.stdin.write("{invalid-json}\n");
              proc.stdin.write("EXIT\n");
              proc.stdin.end();
            }
          });
          proc.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
          });
          proc.once("error", (err) => {
            clearTimeout(timer);
            reject(err);
          });
          proc.once("exit", (code, signal) => {
            clearTimeout(timer);
            resolve({ code, signal, stdout, stderr });
          });
        },
      );

    expect(result.code).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.stderr.trim()).toBe("");
    expect(result.stdout.trim()).toBe("READY");
    },
  );

  it("switches active displays, passes macOS modifier bitmask, handles wake_display & release_all, and ignores input after dispose", async () => {
    const fake = createFakeSpawn();
    const secondDisplay: RemoteDesktopDisplayInfo = {
      id: "disp-2",
      label: "Right Monitor",
      x: 1920,
      y: 0,
      width: 1920,
      height: 1080,
      scaleFactor: 2,
      primary: false,
    };
    const injector = new RemoteDesktopInputInjector({
      platform: "darwin",
      getDisplay: (id) => (id === "disp-2" ? secondDisplay : display),
      spawnFn: fake.spawnFn,
    });

    injector.setActiveDisplay(secondDisplay);
    await injector.handleInput({ type: "mouse_move", x: 0.5, y: 0.5 });
    // Explicit displayId overrides activeDisplay
    await injector.handleInput({ type: "mouse_move", x: 0.5, y: 0.5, displayId: "main" });
    await injector.handleInput({
      type: "key_down",
      code: "KeyK",
      modifiers: { meta: true, shift: true },
    });
    await injector.handleInput({ type: "release_all" });
    await injector.handleInput({ type: "wake_display" });
    // Non-input protocol messages are benign no-ops
    await injector.handleInput({ type: "ping", ts: 12345 });
    await injector.handleInput({ type: "set_quality", quality: "hd" });
    await injector.handleInput({ type: "set_auto_lock", enabled: true });
    await injector.handleInput({ type: "set_clipboard_sync", enabled: true });
    await injector.handleInput({ type: "request_keyframe" });
    await injector.handleInput({ type: "file_start", transferId: "t1", name: "a.txt", size: 1 });
    await injector.handleInput({ type: "file_chunk", transferId: "t1", index: 0, data: "YQ==" });
    await injector.handleInput({ type: "file_end", transferId: "t1" });
    await injector.handleInput({ type: "file_cancel", transferId: "t1" });

    const parsed = fake.spawned[0]!.proc.lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsed).toEqual([
      { t: "move", x: 2880, y: 540 },
      { t: "move", x: 500, y: 250 },
      { t: "keydown", k: 40, f: 0x00120000 }, // Command (0x100000) | Shift (0x20000)
      { t: "keyup", k: 40 },
      { t: "wake" },
    ]);

    injector.dispose();
    const linesBefore = fake.spawned[0]!.proc.lines.length;
    await injector.handleInput({ type: "mouse_move", x: 0.1, y: 0.1 });
    expect(fake.mock).toHaveBeenCalledTimes(1);
    expect(fake.spawned[0]!.proc.lines.length).toBe(linesBefore);
  });

  it("locks OS screen per platform with fallbacks and respects injected lockScreen hook and viewOnly", async () => {
    // 1) Injected lockScreen override
    const customLock = vi.fn();
    const customInj = new RemoteDesktopInputInjector({
      platform: "darwin",
      lockScreen: customLock,
    });
    await customInj.handleInput({ type: "lock_screen" });
    expect(customLock).toHaveBeenCalledTimes(1);
    customInj.setViewOnly(true);
    await customInj.handleInput({ type: "lock_screen" });
    await customInj.lockScreen();
    expect(customLock).toHaveBeenCalledTimes(1);
    customInj.dispose();

    // 2) macOS: true Lock Screen via osascript Ctrl+Cmd+Q FIRST, falling back to pmset displaysleepnow on failure
    const macCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    let macOsascriptExit = 0;
    const macSpawn = vi.fn((cmd: string, args: readonly string[]) => {
      macCalls.push({ cmd, args });
      const proc = new FakeWorkerProcess();
      const code = cmd === "osascript" ? macOsascriptExit : 0;
      queueMicrotask(() => proc.emit("exit", code));
      return proc as unknown as ChildProcess;
    });
    const macInj = new RemoteDesktopInputInjector({
      platform: "darwin",
      spawnFn: macSpawn as unknown as typeof spawn,
    });
    await macInj.lockScreen();
    expect(macCalls).toEqual([
      { cmd: "osascript", args: ["-e", 'tell application "System Events" to keystroke "q" using {control down, command down}'] },
    ]);

    macCalls.length = 0;
    macOsascriptExit = 1;
    await macInj.lockScreen();
    expect(macCalls).toEqual([
      { cmd: "osascript", args: ["-e", 'tell application "System Events" to keystroke "q" using {control down, command down}'] },
      { cmd: "pmset", args: ["displaysleepnow"] },
    ]);
    macInj.dispose();

    // 3) Windows: rundll32.exe user32.dll,LockWorkStation
    const winCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    const winSpawn = vi.fn((cmd: string, args: readonly string[]) => {
      winCalls.push({ cmd, args });
      const proc = new FakeWorkerProcess();
      queueMicrotask(() => proc.emit("exit", 0));
      return proc as unknown as ChildProcess;
    });
    const winInj = new RemoteDesktopInputInjector({
      platform: "win32",
      spawnFn: winSpawn as unknown as typeof spawn,
    });
    await winInj.handleInput({ type: "lock_screen" });
    expect(winCalls).toEqual([{ cmd: "rundll32.exe", args: ["user32.dll,LockWorkStation"] }]);
    winInj.dispose();

    // 4) Linux: loginctl lock-session, falling back to xdg-screensaver lock
    const linuxCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    const linuxSpawn = vi.fn((cmd: string, args: readonly string[]) => {
      linuxCalls.push({ cmd, args });
      const proc = new FakeWorkerProcess();
      const code = cmd === "loginctl" ? 1 : 0;
      queueMicrotask(() => proc.emit("exit", code));
      return proc as unknown as ChildProcess;
    });
    const linuxInj = new RemoteDesktopInputInjector({
      platform: "linux",
      spawnFn: linuxSpawn as unknown as typeof spawn,
    });
    await linuxInj.lockScreen();
    expect(linuxCalls).toEqual([
      { cmd: "loginctl", args: ["lock-session"] },
      { cmd: "xdg-screensaver", args: ["lock"] },
    ]);
    linuxInj.dispose();
  });

  it("queries OS cursor shape only on active workers, emits only on change, and embeds cursor probes in macOS/Windows scripts", async () => {
    // Verify Windows & macOS worker scripts include zero-subprocess cursor shape detection
    expect(WINDOWS_INPUT_PS_SCRIPT).toContain("GetCursorInfo");
    expect(WINDOWS_INPUT_PS_SCRIPT).toContain("LoadCursor");
    expect(WINDOWS_INPUT_PS_SCRIPT).toContain("GetCursorShape");
    for (const idc of ["32513", "32649", "32644", "32645", "32642", "32643", "32646", "32514", "32648", "32515"]) {
      expect(WINDOWS_INPUT_PS_SCRIPT).toContain(idc);
    }
    expect(MACOS_INPUT_JXA_SCRIPT).toContain('ObjC.import("AppKit")');
    expect(MACOS_INPUT_JXA_SCRIPT).toContain("currentSystemCursor");
    expect(MACOS_INPUT_JXA_SCRIPT).toContain("IBeamCursor");
    expect(MACOS_INPUT_JXA_SCRIPT).toContain("pointingHandCursor");
    expect(MACOS_INPUT_JXA_SCRIPT).toContain("resizeLeftRightCursor");
    expect(MACOS_INPUT_JXA_SCRIPT).toContain("resizeUpDownCursor");
    expect(MACOS_INPUT_JXA_SCRIPT).toContain("openHandCursor");
    expect(MACOS_INPUT_JXA_SCRIPT).toContain("closedHandCursor");
    expect(MACOS_INPUT_JXA_SCRIPT).toContain("crosshairCursor");
    expect(MACOS_INPUT_JXA_SCRIPT).toContain("operationNotAllowedCursor");
    // Fast O(1) cursor matching must NEVER invoke slow TIFF bitmap encoding on the single-threaded mouse worker
    expect(MACOS_INPUT_JXA_SCRIPT).not.toContain("TIFFRepresentation");
    expect(MACOS_INPUT_JXA_SCRIPT).toContain("cur.isEqual");
    // Consecutive queued mouse moves in the same stdin read chunk are coalesced
    expect(MACOS_INPUT_JXA_SCRIPT).toContain('batch[i + 1].t === "move"');

    // warmup() pre-spawns the persistent worker before the first mouse move arrives
    const warmFake = createFakeSpawn();
    const warmInj = new RemoteDesktopInputInjector({
      platform: "darwin",
      getDisplay: () => display,
      spawnFn: warmFake.spawnFn,
    });
    expect(await warmInj.warmup()).toBe(true);
    expect(warmFake.mock).toHaveBeenCalledTimes(1);
    warmInj.dispose();

    const shapes: string[] = [];
    const fake = createFakeSpawn();
    const injector = new RemoteDesktopInputInjector({
      platform: "darwin",
      getDisplay: () => display,
      spawnFn: fake.spawnFn,
      onCursorShape: (shape) => shapes.push(shape),
    });

    // Must NOT spawn a subprocess when worker is idle
    expect(injector.requestCursorShape()).toBe(false);
    expect(fake.mock).not.toHaveBeenCalled();

    // Activate worker with a normal move event
    await injector.handleInput({ type: "mouse_move", x: 0.5, y: 0.5 });
    expect(fake.mock).toHaveBeenCalledTimes(1);

    // Now cursor query writes {"t":"cursor"} to active worker stdin
    expect(injector.requestCursorShape()).toBe(true);
    const lastSent = JSON.parse(fake.spawned[0]!.proc.lines[fake.spawned[0]!.proc.lines.length - 1]!) as Record<string, unknown>;
    expect(lastSent).toEqual({ t: "cursor" });

    // Worker stdout emits CURSOR:<shape>; duplicates are deduplicated, unknown normalizes to "default"
    fake.spawned[0]!.proc.stdout.write("CURSOR:text\nCURSOR:text\nCURSOR:pointer\nCURSOR:bogus-shape\nCURSOR:default\n");
    await vi.waitFor(() => {
      expect(shapes).toEqual(["text", "pointer", "default"]);
    });

    // New V3 control-only messages are benign no-ops in handleInput
    await injector.handleInput({ type: "set_privacy_screen", enabled: true });
    await injector.handleInput({ type: "clipboard_set_image", mime: "image/png", data: "AAAA" });
    await injector.handleInput({ type: "fs_list", reqId: "r1" });
    await injector.handleInput({ type: "fs_download_start", transferId: "d1", path: "/tmp/a.txt" });
    await injector.handleInput({ type: "fs_download_cancel", transferId: "d1" });

    // Switching to viewOnly disables requestCursorShape
    injector.setViewOnly(true);
    expect(injector.requestCursorShape()).toBe(false);
    injector.dispose();
  });

  it.skipIf(process.platform !== "darwin")(
    "real macOS JXA worker responds to cursor query with CURSOR:<shape> and zero stderr",
    async () => {
      const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const proc = spawn("osascript", ["-l", "JavaScript", "-e", MACOS_INPUT_JXA_SCRIPT], {
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        let sentCursor = false;
        let sentExit = false;

        const timer = setTimeout(() => {
          proc.kill("SIGKILL");
          reject(new Error(`JXA cursor test timed out. stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`));
        }, 8_000);

        proc.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
          if (!sentCursor && stdout.includes("READY")) {
            sentCursor = true;
            proc.stdin.write('{"t":"cursor"}\n');
          }
          if (!sentExit && stdout.includes("CURSOR:")) {
            sentExit = true;
            proc.stdin.write("EXIT\n");
            proc.stdin.end();
          }
        });
        proc.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        proc.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        proc.once("exit", (code) => {
          clearTimeout(timer);
          resolve({ code, stdout, stderr });
        });
      });

      expect(result.code).toBe(0);
      expect(result.stderr.trim()).toBe("");
      const lines = result.stdout.trim().split(/\r?\n/);
      expect(lines[0]).toBe("READY");
      expect(lines[1]).toMatch(/^CURSOR:[a-z-]+$/);
    },
  );

  it("prefers compiled macOS native Swift input binary over JXA when available and resolves priority cleanly", async () => {
    const envBin = join("/custom", "memento-input");
    const pkgBin = join("/app/Resources", "native", "memento-input");
    const devBin = join("/repo/apps/desktop", "dist-native", "memento-input");
    const existing = new Set<string>([envBin, pkgBin, devBin]);
    const existsSync = (p: string) => existing.has(p);

    expect(
      resolveMacOsNativeInputBinary({
        platform: "win32",
        env: { MEMENTO_NATIVE_INPUT_BIN: envBin },
        existsSync,
      }),
    ).toBeNull();
    expect(
      resolveMacOsNativeInputBinary({
        platform: "darwin",
        env: { MEMENTO_NATIVE_INPUT_BIN: envBin },
        resourcesPath: "/app/Resources",
        appRoot: "/repo/apps/desktop",
        existsSync,
      }),
    ).toBe(envBin);
    expect(
      resolveMacOsNativeInputBinary({
        platform: "darwin",
        env: {},
        resourcesPath: "/app/Resources",
        appRoot: "/repo/apps/desktop",
        existsSync,
      }),
    ).toBe(pkgBin);
    expect(
      resolveMacOsNativeInputBinary({
        platform: "darwin",
        env: {},
        resourcesPath: "/missing",
        appRoot: "/repo/apps/desktop",
        existsSync,
      }),
    ).toBe(devBin);

    const fake = createFakeSpawn();
    const nativeInj = new RemoteDesktopInputInjector({
      platform: "darwin",
      macNativeInputBinary: pkgBin,
      getDisplay: () => display,
      spawnFn: fake.spawnFn,
    });
    expect(nativeInj.getActiveDarwinBackend()).toBe("swift-native");
    await nativeInj.handleInput({ type: "mouse_move", x: 0.5, y: 0.5 });
    expect(fake.spawned[0]!.cmd).toBe(pkgBin);
    expect(fake.spawned[0]!.args).toEqual([]);
    expect(JSON.parse(fake.spawned[0]!.proc.lines[0]!)).toEqual({ t: "move", x: 500, y: 250 });
    nativeInj.dispose();
  });

  it.skipIf(process.platform !== "darwin")(
    "real compiled macOS Swift memento-input worker (when built) responds READY + CURSOR:<shape> and exits cleanly",
    async () => {
      const nativeBin = resolveMacOsNativeInputBinary({ platform: "darwin" });
      if (!nativeBin) return;

      const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const proc = spawn(nativeBin, [], { stdio: ["pipe", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        let sentCursor = false;
        let sentExit = false;

        const timer = setTimeout(() => {
          proc.kill("SIGKILL");
          reject(new Error(`Swift memento-input test timed out. stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`));
        }, 5_000);

        proc.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
          if (!sentCursor && stdout.includes("READY")) {
            sentCursor = true;
            proc.stdin.write('{"t":"cursor"}\n');
          }
          if (!sentExit && stdout.includes("CURSOR:")) {
            sentExit = true;
            proc.stdin.write("EXIT\n");
            proc.stdin.end();
          }
        });
        proc.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        proc.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        proc.once("exit", (code) => {
          clearTimeout(timer);
          resolve({ code, stdout, stderr });
        });
      });

      expect(result.code).toBe(0);
      expect(result.stderr.trim()).toBe("");
      const lines = result.stdout.trim().split(/\r?\n/);
      expect(lines[0]).toBe("READY");
      expect(lines[1]).toMatch(/^CURSOR:[a-z-]+$/);
    },
  );
});
