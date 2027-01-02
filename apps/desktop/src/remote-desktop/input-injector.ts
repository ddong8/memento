import * as electron from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync as nodeExistsSync, statSync as nodeStatSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import {
  clampNormalizedCoord,
  normalizeRemoteDesktopCursorShape,
  projectDisplayCoords,
  type RemoteDesktopCursorShape,
  type RemoteDesktopDisplayInfo,
  type RemoteDesktopInputMessage,
  type RemoteDesktopModifiers,
  type RemoteDesktopMouseButton,
} from "@memento/core";

import { logDesktopDiagIfUnexpected } from "../diag-log";
import { encodePowerShellCommand } from "../frontmost-app";
import {
  isModifierCode,
  LINUX_EVDEV_KEYCODE_MAP,
  LINUX_KEYSYM_MAP,
  MAC_KEYCODE_MAP,
  normalizeKeyCode,
  resolveShortcutKeys,
  WIN_EXTENDED_KEY_CODES,
  WIN_VK_MAP,
} from "./keymaps";
import { detectLinuxInputTool, type LinuxInputTool } from "./permissions";

/**
 * Persistent macOS CoreGraphics JXA worker (`osascript -l JavaScript`).
 *
 * Key properties verified on real macOS:
 * - Uses `NSFileHandle.fileHandleWithStandardInput` + byte-level newline framing so multi-byte UTF-8
 *   payloads split across pipe chunks never corrupt.
 * - Rebinds `CGEventKeyboardSetUnicodeString` with `^v` so `NSData.bytes` UTF-16LE pointers pass
 *   cleanly through BridgeSupport, enabling lossless CJK & Emoji input in surrogate-safe <=16 unit chunks.
 * - Never calls `$.exit(0)` (exits cleanly via `break`) and never calls `$.CFRelease` on JXA-managed
 *   CGEvent objects (avoids double-free SIGSEGV).
 * - Tracks pressed mouse buttons (for accurate Left/Right/Other drag events) and held modifier flags
 *   (`kCGEventFlagMaskShift/Control/Alternate/Command`) applied to both keyboard and mouse events.
 */
export const MACOS_INPUT_JXA_SCRIPT = `
(function () {
  ObjC.import("CoreGraphics");
  ObjC.import("Foundation");

  let hasAppKit = false;
  try {
    ObjC.import("AppKit");
    hasAppKit = true;
  } catch (_appKitErr) {
    hasAppKit = false;
  }

  ObjC.bindFunction("CGEventKeyboardSetUnicodeString", ["void", ["^{__CGEvent=}", "unsigned long", "^v"]]);

  const stdin = $.NSFileHandle.fileHandleWithStandardInput;
  const stdout = $.NSFileHandle.fileHandleWithStandardOutput;

  let cursorCache = null;
  function ensureCursorCache() {
    if (cursorCache !== null) return cursorCache;
    cursorCache = [];
    if (!hasAppKit) return cursorCache;
    try {
      const app = $.NSApplication.sharedApplication;
      if (app && app.setActivationPolicy) {
        app.setActivationPolicy($.NSApplicationActivationPolicyProhibited);
      }
      const specs = [
        ["text", "IBeamCursor"],
        ["pointer", "pointingHandCursor"],
        ["ew-resize", "resizeLeftRightCursor"],
        ["ns-resize", "resizeUpDownCursor"],
        ["grab", "openHandCursor"],
        ["grabbing", "closedHandCursor"],
        ["crosshair", "crosshairCursor"],
        ["not-allowed", "operationNotAllowedCursor"]
      ];
      for (let i = 0; i < specs.length; i++) {
        try {
          const cur = $.NSCursor[specs[i][1]];
          const img = cur ? cur.image : null;
          if (cur && img) {
            const hs = cur.hotSpot;
            const sz = img.size;
            cursorCache.push({
              shape: specs[i][0],
              cur: cur,
              hx: Math.round((Number(hs.x) || 0) * 10),
              hy: Math.round((Number(hs.y) || 0) * 10),
              w: Math.round((Number(sz.width) || 0) * 10),
              h: Math.round((Number(sz.height) || 0) * 10)
            });
          }
        } catch (_curErr) {}
      }
    } catch (_cacheErr) {
      cursorCache = [];
    }
    return cursorCache;
  }

  function getCursorShape() {
    if (!hasAppKit) return "default";
    try {
      const cache = ensureCursorCache();
      if (!cache || cache.length === 0) return "default";
      const cur = $.NSCursor.currentSystemCursor;
      if (!cur) return "default";
      // Fast O(1) NSCursor equality check first — avoids expensive TIFF bitmap encoding on the mouse worker thread
      for (let i = 0; i < cache.length; i++) {
        if (cur.isEqual(cache[i].cur)) {
          return cache[i].shape;
        }
      }
      const img = cur.image;
      if (!img) return "default";
      const hs = cur.hotSpot;
      const sz = img.size;
      const hx = Math.round((Number(hs.x) || 0) * 10);
      const hy = Math.round((Number(hs.y) || 0) * 10);
      const w = Math.round((Number(sz.width) || 0) * 10);
      const h = Math.round((Number(sz.height) || 0) * 10);
      for (let i = 0; i < cache.length; i++) {
        if (cache[i].hx === hx && cache[i].hy === hy && cache[i].w === w && cache[i].h === h) {
          return cache[i].shape;
        }
      }
    } catch (_shapeErr) {}
    return "default";
  }

  const TAP = 0; // kCGHIDEventTap
  const EV_LEFT_DOWN = 1;
  const EV_LEFT_UP = 2;
  const EV_RIGHT_DOWN = 3;
  const EV_RIGHT_UP = 4;
  const EV_MOUSE_MOVED = 5;
  const EV_LEFT_DRAGGED = 6;
  const EV_RIGHT_DRAGGED = 7;
  const EV_OTHER_DOWN = 25;
  const EV_OTHER_UP = 26;
  const EV_OTHER_DRAGGED = 27;

  const BTN_LEFT = 0;
  const BTN_RIGHT = 1;
  const BTN_CENTER = 2;

  const FIELD_CLICK_STATE = 1; // kCGMouseEventClickState
  const SCROLL_UNIT_PIXEL = 0; // kCGScrollEventUnitPixel

  const FLAG_CAPSLOCK = 0x00010000;
  const FLAG_SHIFT = 0x00020000;
  const FLAG_CTRL = 0x00040000;
  const FLAG_ALT = 0x00080000;
  const FLAG_CMD = 0x00100000;

  const MOD_KEYCODE_TO_FLAG = {
    57: FLAG_CAPSLOCK,
    56: FLAG_SHIFT,
    60: FLAG_SHIFT,
    59: FLAG_CTRL,
    62: FLAG_CTRL,
    58: FLAG_ALT,
    61: FLAG_ALT,
    55: FLAG_CMD,
    54: FLAG_CMD
  };

  const heldButtons = { left: false, right: false, middle: false };
  const heldModKeycodes = {};

  function currentFlags(extraFlags) {
    let flags = extraFlags ? Number(extraFlags) : 0;
    const keys = Object.keys(heldModKeycodes);
    for (let i = 0; i < keys.length; i++) {
      if (heldModKeycodes[keys[i]]) {
        flags = (flags | MOD_KEYCODE_TO_FLAG[keys[i]]) >>> 0;
      }
    }
    return flags;
  }

  function postMouse(evType, x, y, btn, clickCount, extraFlags) {
    const ev = $.CGEventCreateMouseEvent(null, evType, { x: x, y: y }, btn);
    if (!ev) return;
    if (clickCount && clickCount > 1) {
      $.CGEventSetIntegerValueField(ev, FIELD_CLICK_STATE, clickCount);
    }
    const flags = currentFlags(extraFlags);
    if (flags) {
      $.CGEventSetFlags(ev, flags);
    }
    $.CGEventPost(TAP, ev);
  }

  function postUnicodeText(text) {
    if (!text) return;
    const total = text.length;
    let offset = 0;
    while (offset < total) {
      let end = Math.min(total, offset + 16);
      if (end < total) {
        const lastCode = text.charCodeAt(end - 1);
        if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
          end = end + 1 <= total ? end + 1 : end - 1;
        }
      }
      if (end <= offset) end = Math.min(total, offset + 1);
      const chunk = text.slice(offset, end);
      offset = end;

      const nsStr = $(chunk);
      const utf16Len = Number(nsStr.length);
      const data = nsStr.dataUsingEncoding($.NSUTF16LittleEndianStringEncoding);
      if (!data || utf16Len <= 0) continue;

      const evDown = $.CGEventCreateKeyboardEvent(null, 0, true);
      if (evDown) {
        $.CGEventSetFlags(evDown, 0);
        $.CGEventKeyboardSetUnicodeString(evDown, utf16Len, data.bytes);
        $.CGEventPost(TAP, evDown);
      }
      const evUp = $.CGEventCreateKeyboardEvent(null, 0, false);
      if (evUp) {
        $.CGEventSetFlags(evUp, 0);
        $.CGEventKeyboardSetUnicodeString(evUp, utf16Len, data.bytes);
        $.CGEventPost(TAP, evUp);
      }
    }
  }

  function handleCommand(cmd) {
    const t = cmd.t;
    if (t === "move") {
      const x = Number(cmd.x) || 0;
      const y = Number(cmd.y) || 0;
      let evType = EV_MOUSE_MOVED;
      let btn = BTN_LEFT;
      if (heldButtons.left) {
        evType = EV_LEFT_DRAGGED;
        btn = BTN_LEFT;
      } else if (heldButtons.right) {
        evType = EV_RIGHT_DRAGGED;
        btn = BTN_RIGHT;
      } else if (heldButtons.middle) {
        evType = EV_OTHER_DRAGGED;
        btn = BTN_CENTER;
      }
      postMouse(evType, x, y, btn, 0, 0);
      return;
    }

    if (t === "mousedown" || t === "mouseup") {
      const isDown = t === "mousedown";
      const x = Number(cmd.x) || 0;
      const y = Number(cmd.y) || 0;
      const b = cmd.b === "right" ? "right" : cmd.b === "middle" ? "middle" : "left";
      const clickCount = Number(cmd.c) || 1;
      heldButtons[b] = isDown;

      let evType = isDown ? EV_LEFT_DOWN : EV_LEFT_UP;
      let btn = BTN_LEFT;
      if (b === "right") {
        evType = isDown ? EV_RIGHT_DOWN : EV_RIGHT_UP;
        btn = BTN_RIGHT;
      } else if (b === "middle") {
        evType = isDown ? EV_OTHER_DOWN : EV_OTHER_UP;
        btn = BTN_CENTER;
      }
      postMouse(evType, x, y, btn, clickCount, 0);
      return;
    }

    if (t === "wheel") {
      const x = Number(cmd.x);
      const y = Number(cmd.y);
      if (isFinite(x) && isFinite(y)) {
        postMouse(EV_MOUSE_MOVED, x, y, BTN_LEFT, 0, 0);
      }
      const dy = Math.round(Number(cmd.dy) || 0);
      const dx = Math.round(Number(cmd.dx) || 0);
      if (dy !== 0 || dx !== 0) {
        const sev = $.CGEventCreateScrollWheelEvent2(null, SCROLL_UNIT_PIXEL, 2, dy, dx, 0);
        if (sev) {
          const flags = currentFlags(0);
          if (flags) $.CGEventSetFlags(sev, flags);
          $.CGEventPost(TAP, sev);
        }
      }
      return;
    }

    if (t === "keydown" || t === "keyup") {
      const isDown = t === "keydown";
      const k = Number(cmd.k);
      if (!isFinite(k) || k < 0) return;
      if (MOD_KEYCODE_TO_FLAG[k] !== undefined) {
        if (isDown) heldModKeycodes[k] = true;
        else delete heldModKeycodes[k];
      }
      const ev = $.CGEventCreateKeyboardEvent(null, k, isDown);
      if (ev) {
        const flags = currentFlags(cmd.f);
        $.CGEventSetFlags(ev, flags);
        $.CGEventPost(TAP, ev);
      }
      return;
    }

    if (t === "text") {
      if (typeof cmd.s === "string" && cmd.s.length > 0) {
        postUnicodeText(cmd.s);
      }
      return;
    }

    if (t === "wake") {
      try {
        $.NSTask.launchedTaskWithLaunchPathArguments("/usr/bin/caffeinate", ["-u", "-t", "2"]);
      } catch (_wakeErr) {
        // Fallback: subtle relative wake handled cleanly if caffeinate unavailable
      }
      return;
    }

    if (t === "cursor") {
      const shape = getCursorShape();
      stdout.writeData($("CURSOR:" + shape + "\\n").dataUsingEncoding($.NSUTF8StringEncoding));
      try {
        const seq = $.NSPasteboard.generalPasteboard.changeCount;
        stdout.writeData($("CLIPSEQ:" + seq + "\\n").dataUsingEncoding($.NSUTF8StringEncoding));
      } catch (_clipSeqErr) {}
    }
  }

  const nlData = $("\\n").dataUsingEncoding($.NSUTF8StringEncoding);

  stdout.writeData($("READY\\n").dataUsingEncoding($.NSUTF8StringEncoding));

  let pending = $.NSMutableData.data;
  let running = true;

  while (running) {
    const chunk = stdin.availableData;
    if (!chunk || Number(chunk.length) === 0) {
      break;
    }
    pending.appendData(chunk);

    const batch = [];
    while (true) {
      const totalLen = Number(pending.length);
      if (totalLen === 0) break;
      const range = pending.rangeOfDataOptionsRange(nlData, 0, { location: 0, length: totalLen });
      const loc = Number(range.location);
      const rlen = Number(range.length);
      if (rlen === 0 || loc >= totalLen) break;

      const lineData = pending.subdataWithRange({ location: 0, length: loc });
      const restStart = loc + rlen;
      const restLen = totalLen - restStart;
      pending = restLen > 0
        ? $.NSMutableData.dataWithData(pending.subdataWithRange({ location: restStart, length: restLen }))
        : $.NSMutableData.data;

      const nsLine = $.NSString.alloc.initWithDataEncoding(lineData, $.NSUTF8StringEncoding);
      if (!nsLine) continue;
      const line = ObjC.unwrap(nsLine).trim();
      if (!line) continue;
      if (line === "EXIT") {
        running = false;
        break;
      }

      try {
        const cmd = JSON.parse(line);
        if (cmd && cmd.t === "exit") {
          running = false;
          break;
        }
        if (cmd && typeof cmd.t === "string") {
          batch.push(cmd);
        }
      } catch (_parseErr) {
        // Ignore malformed command line without terminating worker
      }
    }

    // Coalesce consecutive queued mouse moves and duplicate cursor polls inside the same read chunk
    // so brief host CPU spikes never cause trailing/rubber-banding cursor lag.
    let sawCursorInBatch = false;
    for (let i = 0; i < batch.length; i++) {
      const cmd = batch[i];
      if (cmd.t === "move" && i + 1 < batch.length && batch[i + 1].t === "move") {
        continue;
      }
      if (cmd.t === "cursor") {
        if (sawCursorInBatch) continue;
        sawCursorInBatch = true;
      }
      handleCommand(cmd);
    }
  }
})();
`.trim();

/**
 * Persistent hidden Windows PowerShell Win32 `SendInput` worker.
 *
 * - Compiles P/Invoke `MementoWin32Input` once per session via `Add-Type`.
 * - Calls `SetProcessDpiAwarenessContext((IntPtr)(-4))` (`PER_MONITOR_AWARE_V2`) so high-DPI
 *   and multi-monitor physical pixel coordinates never drift.
 * - Normalizes virtual desktop coordinates via `GetSystemMetrics(76/77/78/79)` into `[0..65535]`
 *   with `MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK`.
 * - Supports mouse buttons, vertical (`MOUSEEVENTF_WHEEL`) + horizontal (`MOUSEEVENTF_HWHEEL`) wheel,
 *   Win32 keyboard (`KEYEVENTF_EXTENDEDKEY` + scan codes), and batched `KEYEVENTF_UNICODE` UTF-16 input.
 */
export const WINDOWS_INPUT_SCRIPT_ENV_VAR = "MEMENTO_WIN_INPUT_SCRIPT";

/**
 * Tiny bootstrap executed via `-EncodedCommand` (~390 chars total command line, 80x below
 * Windows `CreateProcessW`'s 32,767-char limit). Loads the C# Win32 SendInput worker from
 * `MEMENTO_WIN_INPUT_SCRIPT`, immediately clears the env var, and runs it without touching disk
 * or PowerShell ExecutionPolicy.
 */
export const WINDOWS_INPUT_BOOTSTRAP_PS =
  "$s=$env:MEMENTO_WIN_INPUT_SCRIPT;Remove-Item Env:MEMENTO_WIN_INPUT_SCRIPT -ErrorAction SilentlyContinue;Invoke-Expression $s";

export const WINDOWS_INPUT_PS_SCRIPT = `
Add-Type @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class MementoWin32Input {
  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public InputUnion u;
  }

  [StructLayout(LayoutKind.Explicit)]
  public struct InputUnion {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
    [FieldOffset(0)] public HARDWAREINPUT hi;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx;
    public int dy;
    public uint mouseData;
    public uint dwFlags;
    public uint time;
    public UIntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk;
    public ushort wScan;
    public uint dwFlags;
    public uint time;
    public UIntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct HARDWAREINPUT {
    public uint uMsg;
    public ushort wParamL;
    public ushort wParamH;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct POINT {
    public int x;
    public int y;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct CURSORINFO {
    public int cbSize;
    public int flags;
    public IntPtr hCursor;
    public POINT ptScreenPos;
  }

  [DllImport("user32.dll", SetLastError = true)]
  public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

  [DllImport("user32.dll")]
  public static extern bool GetCursorInfo(ref CURSORINFO pci);

  [DllImport("user32.dll")]
  public static extern IntPtr LoadCursor(IntPtr hInstance, IntPtr lpCursorName);

  [DllImport("user32.dll")]
  public static extern uint GetClipboardSequenceNumber();

  [DllImport("user32.dll")]
  public static extern int GetSystemMetrics(int nIndex);

  [DllImport("user32.dll")]
  public static extern uint MapVirtualKeyW(uint uCode, uint uMapType);

  [DllImport("user32.dll")]
  public static extern bool SetProcessDpiAwarenessContext(IntPtr value);

  [DllImport("user32.dll")]
  public static extern bool SetProcessDPIAware();

  [DllImport("kernel32.dll")]
  public static extern uint SetThreadExecutionState(uint esFlags);

  private const uint INPUT_MOUSE = 0;
  private const uint INPUT_KEYBOARD = 1;

  private const uint MOUSEEVENTF_MOVE = 0x0001;
  private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  private const uint MOUSEEVENTF_LEFTUP = 0x0004;
  private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
  private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
  private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
  private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
  private const uint MOUSEEVENTF_WHEEL = 0x0800;
  private const uint MOUSEEVENTF_HWHEEL = 0x01000;
  private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
  private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;

  private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
  private const uint KEYEVENTF_KEYUP = 0x0002;
  private const uint KEYEVENTF_UNICODE = 0x0004;

  public static void InitDpi() {
    try {
      SetProcessDpiAwarenessContext((IntPtr)(-4));
    } catch {
      try { SetProcessDPIAware(); } catch {}
    }
  }

  private static void ToAbsoluteVirtualDesktop(int px, int py, out int absX, out int absY) {
    int vx = GetSystemMetrics(76); // SM_XVIRTUALSCREEN
    int vy = GetSystemMetrics(77); // SM_YVIRTUALSCREEN
    int vw = Math.Max(1, GetSystemMetrics(78)); // SM_CXVIRTUALSCREEN
    int vh = Math.Max(1, GetSystemMetrics(79)); // SM_CYVIRTUALSCREEN
    double nx = vw > 1 ? ((double)(px - vx) * 65535.0) / (double)(vw - 1) : 0.0;
    double ny = vh > 1 ? ((double)(py - vy) * 65535.0) / (double)(vh - 1) : 0.0;
    absX = Math.Max(0, Math.Min(65535, (int)Math.Round(nx)));
    absY = Math.Max(0, Math.Min(65535, (int)Math.Round(ny)));
  }

  private static void Send(INPUT[] items) {
    if (items == null || items.Length == 0) return;
    SendInput((uint)items.Length, items, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void Move(int px, int py) {
    int ax, ay;
    ToAbsoluteVirtualDesktop(px, py, out ax, out ay);
    INPUT[] inp = new INPUT[1];
    inp[0].type = INPUT_MOUSE;
    inp[0].u.mi.dx = ax;
    inp[0].u.mi.dy = ay;
    inp[0].u.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
    Send(inp);
  }

  public static void MouseButton(int px, int py, string button, bool down) {
    int ax, ay;
    ToAbsoluteVirtualDesktop(px, py, out ax, out ay);
    uint btnFlag = down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
    if (button == "right") btnFlag = down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
    else if (button == "middle") btnFlag = down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;

    INPUT[] inp = new INPUT[1];
    inp[0].type = INPUT_MOUSE;
    inp[0].u.mi.dx = ax;
    inp[0].u.mi.dy = ay;
    inp[0].u.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | btnFlag;
    Send(inp);
  }

  public static void Wheel(int px, int py, int deltaX, int deltaY) {
    Move(px, py);
    List<INPUT> list = new List<INPUT>(2);
    if (deltaY != 0) {
      INPUT ev = new INPUT();
      ev.type = INPUT_MOUSE;
      ev.u.mi.mouseData = unchecked((uint)deltaY);
      ev.u.mi.dwFlags = MOUSEEVENTF_WHEEL;
      list.Add(ev);
    }
    if (deltaX != 0) {
      INPUT ev = new INPUT();
      ev.type = INPUT_MOUSE;
      ev.u.mi.mouseData = unchecked((uint)deltaX);
      ev.u.mi.dwFlags = MOUSEEVENTF_HWHEEL;
      list.Add(ev);
    }
    if (list.Count > 0) Send(list.ToArray());
  }

  public static void Key(ushort vk, bool down, bool extended) {
    ushort scan = (ushort)MapVirtualKeyW(vk, 0);
    uint flags = (down ? 0u : KEYEVENTF_KEYUP) | (extended ? KEYEVENTF_EXTENDEDKEY : 0u);
    INPUT[] inp = new INPUT[1];
    inp[0].type = INPUT_KEYBOARD;
    inp[0].u.ki.wVk = vk;
    inp[0].u.ki.wScan = scan;
    inp[0].u.ki.dwFlags = flags;
    Send(inp);
  }

  public static void Text(string text) {
    if (string.IsNullOrEmpty(text)) return;
    List<INPUT> batch = new List<INPUT>(text.Length * 2);
    for (int i = 0; i < text.Length; i++) {
      char ch = text[i];
      INPUT downEv = new INPUT();
      downEv.type = INPUT_KEYBOARD;
      downEv.u.ki.wVk = 0;
      downEv.u.ki.wScan = (ushort)ch;
      downEv.u.ki.dwFlags = KEYEVENTF_UNICODE;
      batch.Add(downEv);

      INPUT upEv = new INPUT();
      upEv.type = INPUT_KEYBOARD;
      upEv.u.ki.wVk = 0;
      upEv.u.ki.wScan = (ushort)ch;
      upEv.u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
      batch.Add(upEv);
    }
    Send(batch.ToArray());
  }

  public static void Wake() {
    SetThreadExecutionState(0x00000003u); // ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED
    INPUT[] inp = new INPUT[1];
    inp[0].type = INPUT_MOUSE;
    inp[0].u.mi.dx = 0;
    inp[0].u.mi.dy = 0;
    inp[0].u.mi.dwFlags = MOUSEEVENTF_MOVE;
    Send(inp);
  }

  private static bool _cursorsLoaded = false;
  private static IntPtr _hIbeam, _hHand, _hSizeWE, _hSizeNS, _hSizeNWSE, _hSizeNESW, _hSizeAll, _hWait, _hNo, _hCross;

  private static void EnsureCursors() {
    if (_cursorsLoaded) return;
    _cursorsLoaded = true;
    _hIbeam = LoadCursor(IntPtr.Zero, (IntPtr)32513);
    _hHand = LoadCursor(IntPtr.Zero, (IntPtr)32649);
    _hSizeWE = LoadCursor(IntPtr.Zero, (IntPtr)32644);
    _hSizeNS = LoadCursor(IntPtr.Zero, (IntPtr)32645);
    _hSizeNWSE = LoadCursor(IntPtr.Zero, (IntPtr)32642);
    _hSizeNESW = LoadCursor(IntPtr.Zero, (IntPtr)32643);
    _hSizeAll = LoadCursor(IntPtr.Zero, (IntPtr)32646);
    _hWait = LoadCursor(IntPtr.Zero, (IntPtr)32514);
    _hNo = LoadCursor(IntPtr.Zero, (IntPtr)32648);
    _hCross = LoadCursor(IntPtr.Zero, (IntPtr)32515);
  }

  public static string GetCursorShape() {
    try {
      EnsureCursors();
      CURSORINFO ci = new CURSORINFO();
      ci.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
      if (!GetCursorInfo(ref ci) || ci.hCursor == IntPtr.Zero) return "default";
      IntPtr h = ci.hCursor;
      if (h == _hIbeam) return "text";
      if (h == _hHand) return "pointer";
      if (h == _hSizeWE) return "ew-resize";
      if (h == _hSizeNS) return "ns-resize";
      if (h == _hSizeNWSE) return "nwse-resize";
      if (h == _hSizeNESW) return "nesw-resize";
      if (h == _hSizeAll) return "move";
      if (h == _hWait) return "wait";
      if (h == _hNo) return "not-allowed";
      if (h == _hCross) return "crosshair";
    } catch {}
    return "default";
  }

  private static bool TryFindJsonValueStart(string json, string key, out int valueStart) {
    valueStart = -1;
    int len = json.Length;
    int depth = 0;
    int i = 0;
    while (i < len) {
      char c = json[i];
      if (c == '{') {
        depth++;
        i++;
        continue;
      }
      if (c == '}') {
        depth--;
        i++;
        continue;
      }
      if (c == '"') {
        int strStart = i + 1;
        int j = strStart;
        bool escaped = false;
        while (j < len) {
          char ch = json[j];
          if (escaped) {
            escaped = false;
          } else if (ch == '\\\\') {
            escaped = true;
          } else if (ch == '"') {
            break;
          }
          j++;
        }
        int strEnd = j;
        i = j + 1;
        if (depth == 1) {
          int k = i;
          while (k < len && (json[k] == ' ' || json[k] == '\\t')) k++;
          if (k < len && json[k] == ':') {
            bool match = (strEnd - strStart) == key.Length;
            if (match) {
              for (int m = 0; m < key.Length; m++) {
                if (json[strStart + m] != key[m]) {
                  match = false;
                  break;
                }
              }
            }
            if (match) {
              k++;
              while (k < len && (json[k] == ' ' || json[k] == '\\t')) k++;
              valueStart = k;
              return k < len;
            }
            i = k + 1;
          }
        }
        continue;
      }
      i++;
    }
    return false;
  }

  private static string ExtractJsonString(string json, string key) {
    int pos;
    if (!TryFindJsonValueStart(json, key, out pos) || pos >= json.Length || json[pos] != '"') {
      return null;
    }
    pos++;
    int len = json.Length;
    StringBuilder sb = new StringBuilder();
    while (pos < len) {
      char ch = json[pos++];
      if (ch == '"') {
        return sb.ToString();
      }
      if (ch == '\\\\' && pos < len) {
        char esc = json[pos++];
        switch (esc) {
          case '"': sb.Append('"'); break;
          case '\\\\': sb.Append('\\\\'); break;
          case '/': sb.Append('/'); break;
          case 'b': sb.Append('\\b'); break;
          case 'f': sb.Append('\\f'); break;
          case 'n': sb.Append('\\n'); break;
          case 'r': sb.Append('\\r'); break;
          case 't': sb.Append('\\t'); break;
          case 'u':
            if (pos + 4 <= len) {
              int code = 0;
              bool ok = true;
              for (int h = 0; h < 4; h++) {
                char hc = json[pos + h];
                int d;
                if (hc >= '0' && hc <= '9') d = hc - '0';
                else if (hc >= 'a' && hc <= 'f') d = 10 + (hc - 'a');
                else if (hc >= 'A' && hc <= 'F') d = 10 + (hc - 'A');
                else { ok = false; break; }
                code = (code << 4) | d;
              }
              if (ok) {
                sb.Append((char)code);
                pos += 4;
              }
            }
            break;
          default:
            sb.Append(esc);
            break;
        }
      } else {
        sb.Append(ch);
      }
    }
    return sb.ToString();
  }

  private static int ExtractJsonInt(string json, string key, int fallback) {
    int pos;
    if (!TryFindJsonValueStart(json, key, out pos) || pos >= json.Length) {
      return fallback;
    }
    int len = json.Length;
    bool neg = false;
    if (json[pos] == '-') {
      neg = true;
      pos++;
    }
    if (pos >= len || json[pos] < '0' || json[pos] > '9') {
      return fallback;
    }
    long val = 0;
    while (pos < len && json[pos] >= '0' && json[pos] <= '9') {
      val = val * 10 + (json[pos] - '0');
      pos++;
    }
    if (neg) val = -val;
    if (val > int.MaxValue) return int.MaxValue;
    if (val < int.MinValue) return int.MinValue;
    return (int)val;
  }

  private static bool ExtractJsonBool(string json, string key, bool fallback) {
    int pos;
    if (!TryFindJsonValueStart(json, key, out pos) || pos >= json.Length) {
      return fallback;
    }
    if (pos + 4 <= json.Length && json[pos] == 't' && json[pos + 1] == 'r' && json[pos + 2] == 'u' && json[pos + 3] == 'e') {
      return true;
    }
    if (pos + 5 <= json.Length && json[pos] == 'f' && json[pos + 1] == 'a' && json[pos + 2] == 'l' && json[pos + 3] == 's' && json[pos + 4] == 'e') {
      return false;
    }
    return fallback;
  }

  public static void RunStdinLoop() {
    string rawLine;
    while ((rawLine = Console.In.ReadLine()) != null) {
      string line = rawLine.Trim();
      if (line.Length == 0) continue;
      if (line == "EXIT") break;
      try {
        string op = ExtractJsonString(line, "t");
        if (string.IsNullOrEmpty(op)) continue;
        if (op == "exit") break;
        switch (op) {
          case "move":
            Move(ExtractJsonInt(line, "x", 0), ExtractJsonInt(line, "y", 0));
            break;
          case "mousedown":
            MouseButton(ExtractJsonInt(line, "x", 0), ExtractJsonInt(line, "y", 0), ExtractJsonString(line, "b") ?? "left", true);
            break;
          case "mouseup":
            MouseButton(ExtractJsonInt(line, "x", 0), ExtractJsonInt(line, "y", 0), ExtractJsonString(line, "b") ?? "left", false);
            break;
          case "wheel":
            Wheel(ExtractJsonInt(line, "x", 0), ExtractJsonInt(line, "y", 0), ExtractJsonInt(line, "dx", 0), ExtractJsonInt(line, "dy", 0));
            break;
          case "keydown":
            Key((ushort)ExtractJsonInt(line, "k", 0), true, ExtractJsonBool(line, "e", false));
            break;
          case "keyup":
            Key((ushort)ExtractJsonInt(line, "k", 0), false, ExtractJsonBool(line, "e", false));
            break;
          case "text":
            Text(ExtractJsonString(line, "s"));
            break;
          case "wake":
            Wake();
            break;
          case "cursor":
            Console.Out.WriteLine("CURSOR:" + GetCursorShape());
            Console.Out.WriteLine("CLIPSEQ:" + GetClipboardSequenceNumber());
            Console.Out.Flush();
            break;
        }
      } catch {
        // Ignore malformed single command without exiting worker
      }
    }
  }
}
'@
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[MementoWin32Input]::InitDpi()
[Console]::Out.WriteLine("READY")
[Console]::Out.Flush()
[MementoWin32Input]::RunStdinLoop()
`.trim();

/**
 * Persistent Linux `xdotool` worker launcher arguments (`xdotool -` reads newline-delimited commands on stdin).
 */
export const LINUX_XDOTOOL_WORKER_ARGS = ["-"] as const;

export const LINUX_INPUT_WORKER_CONFIG = {
  xdotool: {
    command: "xdotool",
    args: LINUX_XDOTOOL_WORKER_ARGS,
    persistentStdin: true,
  },
  ydotool: {
    command: "ydotool",
    args: [] as readonly string[],
    persistentStdin: false,
  },
} as const;

/**
 * Projects normalized `[0..1]` display coordinates into the native OS coordinate space:
 *
 * - **macOS (`darwin`)**: CoreGraphics `CGEvent` uses logical DIP points (`display.x`, `display.width`),
 *   so Retina `scaleFactor` (e.g. `2`) is NOT multiplied.
 * - **Windows (`win32`)**: `SendInput` inside a `PER_MONITOR_AWARE_V2` worker uses physical pixels;
 *   when `dipToScreenPoint` (Electron `screen.dipToScreenPoint`) is supplied, it converts exact mixed-DPI
 *   coordinates, otherwise `display` bounds are scaled by `display.scaleFactor`.
 * - **Linux (`linux`)**: X11 (`xdotool`) and `ydotool` operate in physical pixels, so `dipToScreenPoint`
 *   or `display.scaleFactor` scaling is applied.
 */
export function projectPlatformCoords(
  display: RemoteDesktopDisplayInfo,
  normX: number,
  normY: number,
  platform: NodeJS.Platform = process.platform,
  dipToScreenPoint?: (point: { x: number; y: number }) => { x: number; y: number },
): { x: number; y: number } {
  const cx = clampNormalizedCoord(normX);
  const cy = clampNormalizedCoord(normY);

  if (platform === "darwin") {
    return projectDisplayCoords(display, cx, cy);
  }

  if (dipToScreenPoint) {
    const dip = projectDisplayCoords(display, cx, cy);
    const screenPt = dipToScreenPoint(dip);
    return {
      x: Math.round(screenPt.x),
      y: Math.round(screenPt.y),
    };
  }

  const sf = Number.isFinite(display.scaleFactor) && display.scaleFactor > 0 ? display.scaleFactor : 1;
  if (sf === 1) {
    return projectDisplayCoords(display, cx, cy);
  }

  return projectDisplayCoords(
    {
      x: Math.round(display.x * sf),
      y: Math.round(display.y * sf),
      width: Math.max(1, Math.round(display.width * sf)),
      height: Math.max(1, Math.round(display.height * sf)),
    },
    cx,
    cy,
  );
}

function macModifiersToFlags(modifiers?: RemoteDesktopModifiers): number {
  if (!modifiers) return 0;
  let flags = 0;
  if (modifiers.shift) flags |= 0x00020000;
  if (modifiers.ctrl) flags |= 0x00040000;
  if (modifiers.alt) flags |= 0x00080000;
  if (modifiers.meta) flags |= 0x00100000;
  return flags;
}

function xdotoolButtonCode(button: RemoteDesktopMouseButton): number {
  if (button === "middle") return 2;
  if (button === "right") return 3;
  return 1;
}

function ydotoolButtonFlag(button: RemoteDesktopMouseButton, down: boolean): string {
  // ydotool click bitmask: 0x40 = down, 0x80 = up; low nibble: 0=left, 1=right, 2=middle
  const base = button === "right" ? 0x01 : button === "middle" ? 0x02 : 0x00;
  const mask = down ? 0x40 : 0x80;
  return `0x${(mask | base).toString(16).toUpperCase()}`;
}

function quoteXdotoolArg(value: string): string {
  // Wrap in single quotes and escape embedded single quotes for xdotool's stdin parser.
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function scrollClicksFromDelta(delta: number): number {
  if (!Number.isFinite(delta) || delta === 0) return 0;
  return Math.max(1, Math.min(10, Math.round(Math.abs(delta) / 40)));
}

interface ElectronClipboardLike {
  readText?: () => string | Promise<string>;
  writeText?: (text: string) => void | Promise<void>;
}

function getElectronClipboard(): ElectronClipboardLike | undefined {
  if (electron && typeof electron === "object") {
    const mod = electron as unknown as { clipboard?: ElectronClipboardLike };
    return mod.clipboard;
  }
  return undefined;
}

export interface ResolveMacOsNativeInputBinaryOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  resourcesPath?: string;
  appRoot?: string;
  existsSync?: (path: string) => boolean;
}

function isRegularFile(filePath: string, customExists?: (p: string) => boolean): boolean {
  if (!filePath) return false;
  if (customExists) return customExists(filePath);
  try {
    if (!nodeExistsSync(filePath)) return false;
    return nodeStatSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Locates the compiled macOS native Swift CoreGraphics input injector (`memento-input`) in priority order:
 * 1. `process.env.MEMENTO_NATIVE_INPUT_BIN`
 * 2. `<resourcesPath>/native/memento-input` (packaged Electron extraResources)
 * 3. `<appRoot>/dist-native/memento-input` (local build output)
 */
export function resolveMacOsNativeInputBinary(opts: ResolveMacOsNativeInputBinaryOptions = {}): string | null {
  const platform = opts.platform ?? process.platform;
  if (platform !== "darwin") return null;

  const env = opts.env ?? process.env;
  const customExists = opts.existsSync;

  const envBin = typeof env.MEMENTO_NATIVE_INPUT_BIN === "string" ? env.MEMENTO_NATIVE_INPUT_BIN.trim() : "";
  if (envBin && isRegularFile(envBin, customExists)) {
    return envBin;
  }

  const resourcesPath =
    opts.resourcesPath !== undefined
      ? opts.resourcesPath
      : typeof (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath === "string"
        ? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
        : "";
  if (resourcesPath) {
    const packagedCandidate = join(resourcesPath, "native", "memento-input");
    if (isRegularFile(packagedCandidate, customExists)) {
      return packagedCandidate;
    }
  }

  const appRoots: string[] = [];
  if (opts.appRoot) {
    appRoots.push(opts.appRoot);
  } else if (typeof __dirname === "string" && __dirname.length > 0) {
    appRoots.push(resolvePath(__dirname, ".."), resolvePath(__dirname, "../.."));
  }
  for (const root of [...new Set(appRoots)]) {
    const devCandidate = join(root, "dist-native", "memento-input");
    if (isRegularFile(devCandidate, customExists)) {
      return devCandidate;
    }
  }

  return null;
}

/**
 * Locates the compiled Windows native C++ Win32 SendInput worker (`memento-input.exe`) in priority order:
 * 1. `process.env.MEMENTO_NATIVE_INPUT_BIN`
 * 2. `<resourcesPath>/native/memento-input.exe` (packaged Electron extraResources)
 * 3. `<appRoot>/dist-native/memento-input.exe` (local build output)
 */
export function resolveWindowsNativeInputBinary(opts: ResolveMacOsNativeInputBinaryOptions = {}): string | null {
  const platform = opts.platform ?? process.platform;
  if (platform !== "win32") return null;

  const env = opts.env ?? process.env;
  const customExists = opts.existsSync;

  const envBin = typeof env.MEMENTO_NATIVE_INPUT_BIN === "string" ? env.MEMENTO_NATIVE_INPUT_BIN.trim() : "";
  if (envBin && isRegularFile(envBin, customExists)) {
    return envBin;
  }

  const resourcesPath =
    opts.resourcesPath !== undefined
      ? opts.resourcesPath
      : typeof (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath === "string"
        ? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
        : "";
  if (resourcesPath) {
    const packagedCandidate = join(resourcesPath, "native", "memento-input.exe");
    if (isRegularFile(packagedCandidate, customExists)) {
      return packagedCandidate;
    }
  }

  const appRoots: string[] = [];
  if (opts.appRoot) {
    appRoots.push(opts.appRoot);
  } else if (typeof __dirname === "string" && __dirname.length > 0) {
    appRoots.push(resolvePath(__dirname, ".."), resolvePath(__dirname, "../.."));
  }
  for (const root of [...new Set(appRoots)]) {
    const devCandidate = join(root, "dist-native", "memento-input.exe");
    if (isRegularFile(devCandidate, customExists)) {
      return devCandidate;
    }
  }

  return null;
}

export interface RemoteDesktopInputInjectorOptions {
  platform?: NodeJS.Platform;
  viewOnly?: boolean;
  getDisplay?: (displayId?: string) => RemoteDesktopDisplayInfo | undefined;
  dipToScreenPoint?: (point: { x: number; y: number }) => { x: number; y: number };
  readClipboard?: () => string | Promise<string>;
  writeClipboard?: (text: string) => void | Promise<void>;
  wakeDisplay?: () => void;
  lockScreen?: () => void | Promise<void>;
  onCursorShape?: (shape: RemoteDesktopCursorShape) => void;
  onClipboardSeq?: (seq: number) => void;
  spawnFn?: typeof spawn;
  linuxTool?: LinuxInputTool;
  macNativeInputBinary?: string | null;
  winNativeInputBinary?: string | null;
  whichSync?: (binary: string) => boolean;
  now?: () => number;
  readyTimeoutMs?: number;
  restartCooldownMs?: number;
  maxCooldownMs?: number;
}

type WorkerCommand =
  | { t: "move"; x: number; y: number }
  | { t: "mousedown"; x: number; y: number; b: RemoteDesktopMouseButton; c?: number }
  | { t: "mouseup"; x: number; y: number; b: RemoteDesktopMouseButton; c?: number }
  | { t: "wheel"; x: number; y: number; dx: number; dy: number }
  | { t: "keydown"; k: number; f?: number; e?: boolean }
  | { t: "keyup"; k: number; f?: number; e?: boolean }
  | { t: "text"; s: string }
  | { t: "wake" }
  | { t: "cursor" }
  | { t: "exit" };

/**
 * Zero-native-dependency cross-platform low-latency mouse & keyboard injector for Memento Remote Desktop.
 *
 * Keeps a single persistent hidden OS worker alive for the duration of a control session
 * (macOS JXA CoreGraphics, Windows PowerShell Win32 `SendInput`, or Linux `xdotool -` / `ydotool`),
 * enforces `viewOnly` hard-blocking, tracks every held key/button to guarantee zero stuck keys on
 * disconnect or `dispose()`, and handles multi-monitor negative offsets & Retina/DPI coordinate spaces.
 */
export class RemoteDesktopInputInjector {
  private readonly platform: NodeJS.Platform;
  private readonly getDisplayFn?: (displayId?: string) => RemoteDesktopDisplayInfo | undefined;
  private readonly dipToScreenPointFn?: (point: { x: number; y: number }) => { x: number; y: number };
  private readonly readClipboardFn: () => string | Promise<string>;
  private readonly writeClipboardFn: (text: string) => void | Promise<void>;
  private readonly wakeDisplayFn?: () => void;
  private readonly lockScreenFn?: () => void | Promise<void>;
  private readonly onCursorShapeFn?: (shape: RemoteDesktopCursorShape) => void;
  private readonly onClipboardSeqFn?: (seq: number) => void;
  private readonly spawnFn: typeof spawn;
  private readonly explicitLinuxTool?: LinuxInputTool;
  private readonly explicitMacNativeInputBinary?: string | null;
  private resolvedMacNativeInputBinary: string | null | undefined = undefined;
  private readonly explicitWinNativeInputBinary?: string | null;
  private resolvedWinNativeInputBinary: string | null | undefined = undefined;
  private readonly whichSync?: (binary: string) => boolean;
  private readonly now: () => number;
  private readonly readyTimeoutMs: number;
  private readonly restartCooldownMs: number;
  private readonly maxCooldownMs: number;

  private viewOnly: boolean;
  private activeDisplay: RemoteDesktopDisplayInfo | undefined;
  private resolvedLinuxTool: LinuxInputTool | null = null;

  private readonly pressedKeys = new Set<string>();
  private readonly pressedButtons = new Set<RemoteDesktopMouseButton>();
  private lastMousePos: { x: number; y: number } = { x: 0, y: 0 };
  private winWheelAccumX = 0;
  private winWheelAccumY = 0;
  private winWheelLastAt = 0;

  private child: ChildProcess | null = null;
  private ready = false;
  private readyPromise: Promise<boolean> | null = null;
  private readyResolve: ((ok: boolean) => void) | null = null;
  private lineBuf = "";
  private lastCursorShape: RemoteDesktopCursorShape | null = null;
  private lastClipboardSeq: number | null = null;
  private crashCount = 0;
  private cooldownUntil = 0;
  private disposed = false;
  private ydotoolChain: Promise<void> = Promise.resolve();
  private ydotoolPendingMove: { x: number; y: number } | null = null;
  private ydotoolMoveFlushPromise: Promise<void> | null = null;

  constructor(opts: RemoteDesktopInputInjectorOptions = {}) {
    this.platform = opts.platform ?? process.platform;
    this.viewOnly = Boolean(opts.viewOnly);
    this.getDisplayFn = opts.getDisplay;
    this.dipToScreenPointFn = opts.dipToScreenPoint;
    this.wakeDisplayFn = opts.wakeDisplay;
    this.lockScreenFn = opts.lockScreen;
    this.onCursorShapeFn = opts.onCursorShape;
    this.onClipboardSeqFn = opts.onClipboardSeq;
    this.spawnFn = opts.spawnFn ?? spawn;
    this.explicitLinuxTool = opts.linuxTool;
    this.explicitMacNativeInputBinary = opts.macNativeInputBinary;
    this.explicitWinNativeInputBinary = opts.winNativeInputBinary;
    this.whichSync = opts.whichSync;
    this.now = opts.now ?? Date.now;
    this.readyTimeoutMs = opts.readyTimeoutMs ?? 12_000;
    this.restartCooldownMs = opts.restartCooldownMs ?? 3_000;
    this.maxCooldownMs = opts.maxCooldownMs ?? 60_000;

    this.readClipboardFn =
      opts.readClipboard ??
      (() => {
        try {
          const clip = getElectronClipboard();
          return typeof clip?.readText === "function" ? clip.readText() : "";
        } catch (err) {
          logDesktopDiagIfUnexpected("remote_desktop.clipboard_read", err);
          return "";
        }
      });

    this.writeClipboardFn =
      opts.writeClipboard ??
      (async (text: string) => {
        try {
          const clip = getElectronClipboard();
          if (typeof clip?.writeText === "function") {
            await Promise.resolve(clip.writeText(text));
          }
        } catch (err) {
          logDesktopDiagIfUnexpected("remote_desktop.clipboard_write", err);
        }
      });
  }

  setViewOnly(viewOnly: boolean): void {
    const next = Boolean(viewOnly);
    const switchingToViewOnly = !this.viewOnly && next;
    this.viewOnly = next;
    if (switchingToViewOnly && (this.pressedKeys.size > 0 || this.pressedButtons.size > 0)) {
      void this.releaseAllKeys();
    }
  }

  isViewOnly(): boolean {
    return this.viewOnly;
  }

  setActiveDisplay(display: RemoteDesktopDisplayInfo | undefined): void {
    this.activeDisplay = display;
  }

  getPressedKeys(): ReadonlySet<string> {
    return this.pressedKeys;
  }

  getPressedButtons(): ReadonlySet<RemoteDesktopMouseButton> {
    return this.pressedButtons;
  }

  /**
   * Pre-warms the persistent OS input worker (osascript / powershell / xdotool) when an
   * interactive session connects so the very first mouse movement has zero cold-start lag.
   */
  warmup(): Promise<boolean> {
    if (this.disposed || this.viewOnly) return Promise.resolve(false);
    if (this.platform === "darwin" || this.platform === "win32" || (this.platform === "linux" && this.getLinuxTool() === "xdotool")) {
      return this.ensurePersistentWorker();
    }
    return Promise.resolve(false);
  }

  /**
   * Requests the current OS cursor shape from an already-running persistent worker.
   * Never spawns a subprocess when idle; the worker replies asynchronously via `CURSOR:<shape>`.
   */
  requestCursorShape(): boolean {
    if (this.disposed || this.viewOnly) return false;
    if (this.platform !== "darwin" && this.platform !== "win32") return false;
    if (!this.ready || !this.child || this.child.killed) return false;
    return this.writeRawLineToActiveChild(JSON.stringify({ t: "cursor" }));
  }

  private getMacNativeInputBinary(): string | null {
    if (this.platform !== "darwin") return null;
    if (this.resolvedMacNativeInputBinary !== undefined) return this.resolvedMacNativeInputBinary;
    if (this.explicitMacNativeInputBinary !== undefined) {
      this.resolvedMacNativeInputBinary = this.explicitMacNativeInputBinary;
      return this.resolvedMacNativeInputBinary;
    }
    this.resolvedMacNativeInputBinary = resolveMacOsNativeInputBinary({ platform: this.platform });
    return this.resolvedMacNativeInputBinary;
  }

  getActiveDarwinBackend(): "swift-native" | "jxa-osascript" {
    return this.getMacNativeInputBinary() ? "swift-native" : "jxa-osascript";
  }

  private getWindowsNativeInputBinary(): string | null {
    if (this.platform !== "win32") return null;
    if (this.resolvedWinNativeInputBinary !== undefined) return this.resolvedWinNativeInputBinary;
    if (this.explicitWinNativeInputBinary !== undefined) {
      this.resolvedWinNativeInputBinary = this.explicitWinNativeInputBinary;
      return this.resolvedWinNativeInputBinary;
    }
    this.resolvedWinNativeInputBinary = resolveWindowsNativeInputBinary({ platform: this.platform });
    return this.resolvedWinNativeInputBinary;
  }

  getActiveWindowsBackend(): "cpp-native" | "powershell-sendinput" {
    return this.getWindowsNativeInputBinary() ? "cpp-native" : "powershell-sendinput";
  }

  private getLinuxTool(): LinuxInputTool {
    if (this.resolvedLinuxTool !== null) return this.resolvedLinuxTool;
    if (this.explicitLinuxTool) {
      this.resolvedLinuxTool = this.explicitLinuxTool;
      return this.resolvedLinuxTool;
    }
    this.resolvedLinuxTool = detectLinuxInputTool({
      whichSync: this.whichSync,
      bypassCache: Boolean(this.whichSync),
    });
    return this.resolvedLinuxTool;
  }

  private resolveDisplay(displayId?: string): RemoteDesktopDisplayInfo | undefined {
    if (displayId && this.getDisplayFn) {
      const matched = this.getDisplayFn(displayId);
      if (matched) return matched;
    }
    if (this.activeDisplay && (!displayId || this.activeDisplay.id === displayId)) {
      return this.activeDisplay;
    }
    return this.getDisplayFn?.(displayId) ?? this.activeDisplay;
  }

  private cleanupChild(crashed: boolean): void {
    this.child = null;
    this.ready = false;
    this.lineBuf = "";
    this.lastCursorShape = null;
    this.winWheelAccumX = 0;
    this.winWheelAccumY = 0;
    this.winWheelLastAt = 0;
    if (this.readyResolve) {
      const done = this.readyResolve;
      this.readyResolve = null;
      done(false);
    }
    this.readyPromise = null;
    if (crashed && !this.disposed) {
      const backoff = Math.min(this.maxCooldownMs, this.restartCooldownMs * 2 ** Math.min(this.crashCount, 4));
      this.crashCount += 1;
      this.cooldownUntil = this.now() + backoff;
    }
  }

  private ensurePersistentWorker(): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    if (this.ready && this.child && !this.child.killed) return Promise.resolve(true);
    if (this.readyPromise) return this.readyPromise;
    if (this.now() < this.cooldownUntil) return Promise.resolve(false);

    let cmd: string;
    let args: string[];
    let expectsReadyLine = true;
    let spawnEnv: NodeJS.ProcessEnv | undefined;

    if (this.platform === "darwin") {
      const nativeBin = this.getMacNativeInputBinary();
      if (nativeBin) {
        cmd = nativeBin;
        args = [];
      } else {
        cmd = "osascript";
        args = ["-l", "JavaScript", "-e", MACOS_INPUT_JXA_SCRIPT];
      }
    } else if (this.platform === "win32") {
      const nativeWinBin = this.getWindowsNativeInputBinary();
      if (nativeWinBin) {
        cmd = nativeWinBin;
        args = [];
      } else {
        cmd = "powershell.exe";
        args = [
          "-NoProfile",
          "-NoLogo",
          "-NonInteractive",
          "-WindowStyle",
          "Hidden",
          "-EncodedCommand",
          encodePowerShellCommand(WINDOWS_INPUT_BOOTSTRAP_PS),
        ];
        spawnEnv = {
          ...process.env,
          [WINDOWS_INPUT_SCRIPT_ENV_VAR]: WINDOWS_INPUT_PS_SCRIPT.replace(/\r?\n/g, "\r\n"),
        };
      }
    } else if (this.platform === "linux") {
      const tool = this.getLinuxTool();
      if (tool !== "xdotool") {
        return Promise.resolve(false);
      }
      cmd = "xdotool";
      args = [...LINUX_XDOTOOL_WORKER_ARGS];
      expectsReadyLine = false;
    } else {
      return Promise.resolve(false);
    }

    let proc: ChildProcess;
    try {
      proc = this.spawnFn(cmd, args, {
        windowsHide: true,
        ...(spawnEnv ? { env: spawnEnv } : {}),
        stdio: ["pipe", expectsReadyLine ? "pipe" : "ignore", expectsReadyLine ? "pipe" : "ignore"],
      });
    } catch (err) {
      logDesktopDiagIfUnexpected("remote_desktop.spawn_worker", err, { platform: this.platform, cmd });
      this.cleanupChild(true);
      return Promise.resolve(false);
    }

    this.child = proc;
    this.ready = !expectsReadyLine;
    this.lineBuf = "";
    let stderrTail = "";
    proc.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderrTail.length >= 2048) return;
      stderrTail += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (stderrTail.length > 2048) stderrTail = stderrTail.slice(0, 2048);
    });

    proc.stdin?.on("error", (err) => {
      logDesktopDiagIfUnexpected("remote_desktop.worker_stdin_error", err, { platform: this.platform });
      if (this.child === proc) {
        this.cleanupChild(true);
      }
    });

    proc.once("error", (err) => {
      logDesktopDiagIfUnexpected("remote_desktop.worker_error", err, { platform: this.platform });
      if (this.child === proc) {
        this.cleanupChild(true);
      }
    });

    proc.once("exit", (code) => {
      if (this.child === proc) {
        if (!this.ready && !this.disposed) {
          logDesktopDiagIfUnexpected(
            "remote_desktop.worker_exit_unready",
            new Error(`Input worker exited before READY (code=${String(code)}): ${stderrTail.trim() || "no stderr"}`),
            { platform: this.platform },
          );
        }
        this.cleanupChild(!this.disposed);
      }
    });

    if (!expectsReadyLine) {
      this.crashCount = 0;
      return Promise.resolve(true);
    }

    const readyPromise = new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.readyResolve === finish) this.readyResolve = null;
        if (!ok && this.child === proc) {
          try {
            proc.kill();
          } catch (err) {
            logDesktopDiagIfUnexpected("remote_desktop.kill_unready_worker", err);
          }
          this.cleanupChild(true);
        }
        resolve(ok);
      };
      this.readyResolve = finish;
      const timer = setTimeout(() => finish(false), this.readyTimeoutMs);
      timer.unref?.();
    });
    this.readyPromise = readyPromise;

    proc.stdout?.on("data", (chunk: Buffer | string) => {
      if (this.child !== proc) return;
      this.lineBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const lines = this.lineBuf.split(/\r?\n/);
      this.lineBuf = lines.pop() ?? "";
      for (const raw of lines) {
        const trimmed = raw.trim();
        if (trimmed === "READY") {
          this.ready = true;
          this.crashCount = 0;
          const done = this.readyResolve;
          this.readyResolve = null;
          done?.(true);
        } else if (trimmed.startsWith("CURSOR:")) {
          const shape = normalizeRemoteDesktopCursorShape(trimmed.slice("CURSOR:".length).trim());
          if (shape !== this.lastCursorShape) {
            this.lastCursorShape = shape;
            this.onCursorShapeFn?.(shape);
          }
        } else if (trimmed.startsWith("CLIPSEQ:")) {
          const parsedSeq = Number(trimmed.slice("CLIPSEQ:".length).trim());
          if (Number.isInteger(parsedSeq) && parsedSeq >= 0 && parsedSeq !== this.lastClipboardSeq) {
            this.lastClipboardSeq = parsedSeq;
            this.onClipboardSeqFn?.(parsedSeq);
          }
        }
      }
    });

    return readyPromise;
  }

  private writeRawLineToActiveChild(line: string): boolean {
    const proc = this.child;
    if (!proc || proc.killed || !proc.stdin || proc.stdin.destroyed) {
      return false;
    }
    try {
      proc.stdin.write(`${line}\n`);
      return true;
    } catch (err) {
      logDesktopDiagIfUnexpected("remote_desktop.worker_write", err, { platform: this.platform });
      this.cleanupChild(true);
      return false;
    }
  }

  private async sendJsonWorkerCommand(cmd: WorkerCommand): Promise<boolean> {
    const ok = await this.ensurePersistentWorker();
    if (!ok) return false;
    return this.writeRawLineToActiveChild(JSON.stringify(cmd));
  }

  private async sendXdotoolLines(lines: readonly string[]): Promise<boolean> {
    if (lines.length === 0) return true;
    const ok = await this.ensurePersistentWorker();
    if (!ok) return false;
    for (const line of lines) {
      if (!this.writeRawLineToActiveChild(line)) return false;
    }
    return true;
  }

  private enqueueYdotool(args: readonly string[]): Promise<void> {
    const run = async () => {
      if (this.disposed) return;
      await new Promise<void>((resolve) => {
        let proc: ChildProcess;
        try {
          proc = this.spawnFn("ydotool", [...args], { windowsHide: true, stdio: "ignore" });
        } catch (err) {
          logDesktopDiagIfUnexpected("remote_desktop.ydotool_spawn", err, { args: args.join(" ") });
          resolve();
          return;
        }
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          try {
            if (!proc.killed) proc.kill();
          } catch (err) {
            logDesktopDiagIfUnexpected("remote_desktop.ydotool_kill", err);
          }
          finish();
        }, 3_000);
        timer.unref?.();
        proc.once("error", finish);
        proc.once("exit", finish);
      });
    };

    const next = this.ydotoolChain.then(run, run);
    this.ydotoolChain = next;
    return next;
  }

  /**
   * Single-flight latest-point coalescing for Wayland `ydotool` pointer moves:
   * rapid drags overwrite the pending target instead of spawning a backlog of
   * concurrent or stale `ydotool` subprocesses, while keeping strict serialization.
   */
  private enqueueYdotoolMove(x: number, y: number): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.ydotoolPendingMove = { x, y };
    if (this.ydotoolMoveFlushPromise) {
      return this.ydotoolMoveFlushPromise;
    }
    const flush = (async () => {
      try {
        while (!this.disposed && this.ydotoolPendingMove !== null) {
          const next = this.ydotoolPendingMove;
          this.ydotoolPendingMove = null;
          await this.enqueueYdotool(["mousemove", "--absolute", "-x", String(next.x), "-y", String(next.y)]);
        }
      } finally {
        this.ydotoolMoveFlushPromise = null;
      }
    })();
    this.ydotoolMoveFlushPromise = flush;
    return flush;
  }

  private async dispatchMove(x: number, y: number): Promise<void> {
    this.lastMousePos = { x, y };
    if (this.platform === "darwin" || this.platform === "win32") {
      // Fast zero-hop synchronous pipe write once persistent worker is warm
      if (this.ready && this.child && !this.child.killed) {
        this.writeRawLineToActiveChild(JSON.stringify({ t: "move", x, y }));
        return;
      }
      await this.sendJsonWorkerCommand({ t: "move", x, y });
      return;
    }
    if (this.platform === "linux") {
      const tool = this.getLinuxTool();
      if (tool === "xdotool") {
        // Fast zero-hop synchronous pipe write once persistent xdotool worker is warm
        if (this.ready && this.child && !this.child.killed) {
          this.writeRawLineToActiveChild(`mousemove ${x} ${y}`);
          return;
        }
        await this.sendXdotoolLines([`mousemove ${x} ${y}`]);
      } else if (tool === "ydotool") {
        await this.enqueueYdotoolMove(x, y);
      }
    }
  }

  private async dispatchMouseButton(
    x: number,
    y: number,
    button: RemoteDesktopMouseButton,
    down: boolean,
    clickCount = 1,
  ): Promise<void> {
    this.lastMousePos = { x, y };
    if (this.platform === "darwin" || this.platform === "win32") {
      await this.sendJsonWorkerCommand({
        t: down ? "mousedown" : "mouseup",
        x,
        y,
        b: button,
        ...(clickCount > 1 ? { c: clickCount } : {}),
      });
      return;
    }
    if (this.platform === "linux") {
      const tool = this.getLinuxTool();
      if (tool === "xdotool") {
        const btnNum = xdotoolButtonCode(button);
        await this.sendXdotoolLines([`mousemove ${x} ${y}`, `${down ? "mousedown" : "mouseup"} ${btnNum}`]);
      } else if (tool === "ydotool") {
        this.ydotoolPendingMove = null;
        await this.enqueueYdotool(["mousemove", "--absolute", "-x", String(x), "-y", String(y)]);
        await this.enqueueYdotool(["click", ydotoolButtonFlag(button, down)]);
      }
    }
  }

  private async dispatchWheel(x: number, y: number, deltaX: number, deltaY: number): Promise<void> {
    this.lastMousePos = { x, y };
    if (this.platform === "darwin") {
      // Browser deltaY > 0 scrolls down; macOS CGEvent scroll wheel1 < 0 scrolls down.
      // Browser deltaX > 0 scrolls right; macOS CGEvent scroll wheel2 < 0 scrolls right.
      await this.sendJsonWorkerCommand({
        t: "wheel",
        x,
        y,
        dx: Math.round(-deltaX),
        dy: Math.round(-deltaY),
      });
      return;
    }
    if (this.platform === "win32") {
      // Win32 MOUSEEVENTF_WHEEL: positive = up (invert browser deltaY).
      // Win32 MOUSEEVENTF_HWHEEL: positive = right (same sign as browser deltaX).
      // Standard mouse wheels send >= 40px per notch -> pass through unchanged.
      // High-precision trackpads (e.g. Mac controlling Windows) send 1..39px micro-deltas ->
      // scale 2.4x and accumulate until >= 24 (1/5 of WHEEL_DELTA=120) so scrolling feels silky
      // smooth instead of stalling in Windows apps that ignore tiny <15 wheel deltas.
      const now = this.now();
      if (now - this.winWheelLastAt > 400) {
        this.winWheelAccumX = 0;
        this.winWheelAccumY = 0;
      }
      this.winWheelLastAt = now;

      const computeWinAxis = (raw: number, axis: "x" | "y"): number => {
        if (!Number.isFinite(raw) || raw === 0) return 0;
        if (Math.abs(raw) >= 40) {
          if (axis === "x") this.winWheelAccumX = 0;
          else this.winWheelAccumY = 0;
          return Math.round(raw);
        }
        const scaled = raw * 2.4;
        let accum = axis === "x" ? this.winWheelAccumX : this.winWheelAccumY;
        if (accum !== 0 && Math.sign(accum) !== Math.sign(scaled)) {
          accum = 0;
        }
        accum += scaled;
        let emitted = 0;
        if (Math.abs(accum) >= 24) {
          emitted = Math.trunc(accum);
          accum -= emitted;
        }
        if (axis === "x") this.winWheelAccumX = accum;
        else this.winWheelAccumY = accum;
        return emitted;
      };

      const dx = computeWinAxis(deltaX, "x");
      const dy = computeWinAxis(-deltaY, "y");
      if (dx === 0 && dy === 0) return;

      await this.sendJsonWorkerCommand({
        t: "wheel",
        x,
        y,
        dx,
        dy,
      });
      return;
    }
    if (this.platform === "linux") {
      const tool = this.getLinuxTool();
      if (tool === "xdotool") {
        const lines: string[] = [`mousemove ${x} ${y}`];
        const vSteps = scrollClicksFromDelta(deltaY);
        if (vSteps > 0) {
          lines.push(`click --repeat ${vSteps} ${deltaY > 0 ? 5 : 4}`);
        }
        const hSteps = scrollClicksFromDelta(deltaX);
        if (hSteps > 0) {
          lines.push(`click --repeat ${hSteps} ${deltaX > 0 ? 7 : 6}`);
        }
        await this.sendXdotoolLines(lines);
      } else if (tool === "ydotool") {
        const wy = Math.round(-deltaY / 40);
        const wx = Math.round(deltaX / 40);
        this.ydotoolPendingMove = null;
        await this.enqueueYdotool(["mousemove", "--absolute", "-x", String(x), "-y", String(y)]);
        if (wx !== 0 || wy !== 0) {
          await this.enqueueYdotool(["mousemove", "--wheel", "--", "-x", String(wx), "-y", String(wy)]);
        }
      }
    }
  }

  private async dispatchKey(code: string, down: boolean, modifiers?: RemoteDesktopModifiers): Promise<boolean> {
    const normalized = normalizeKeyCode(code, this.platform) ?? code;

    if (this.platform === "darwin") {
      const keycode = MAC_KEYCODE_MAP[normalized];
      if (keycode === undefined) return false;
      const flags = macModifiersToFlags(modifiers);
      await this.sendJsonWorkerCommand({
        t: down ? "keydown" : "keyup",
        k: keycode,
        ...(flags ? { f: flags } : {}),
      });
      return true;
    }

    if (this.platform === "win32") {
      const vk = WIN_VK_MAP[normalized];
      if (vk === undefined) return false;
      const extended = WIN_EXTENDED_KEY_CODES.has(normalized);
      await this.sendJsonWorkerCommand({
        t: down ? "keydown" : "keyup",
        k: vk,
        ...(extended ? { e: true } : {}),
      });
      return true;
    }

    if (this.platform === "linux") {
      const tool = this.getLinuxTool();
      if (tool === "xdotool") {
        const keysym = LINUX_KEYSYM_MAP[normalized];
        if (!keysym) return false;
        await this.sendXdotoolLines([`${down ? "keydown" : "keyup"} ${keysym}`]);
        return true;
      }
      if (tool === "ydotool") {
        const evdev = LINUX_EVDEV_KEYCODE_MAP[normalized];
        if (evdev === undefined) return false;
        await this.enqueueYdotool(["key", `${evdev}:${down ? 1 : 0}`]);
        return true;
      }
    }

    return false;
  }

  private async dispatchText(text: string): Promise<void> {
    if (!text) return;
    if (this.platform === "darwin" || this.platform === "win32") {
      await this.sendJsonWorkerCommand({ t: "text", s: text });
      return;
    }
    if (this.platform === "linux") {
      const tool = this.getLinuxTool();
      if (tool === "xdotool") {
        const segments = text.replace(/\r\n/g, "\n").split("\n");
        const lines: string[] = [];
        for (let i = 0; i < segments.length; i++) {
          const seg = segments[i] ?? "";
          if (seg.length > 0) {
            lines.push(`type --clearmodifiers --delay 0 -- ${quoteXdotoolArg(seg)}`);
          }
          if (i < segments.length - 1) {
            lines.push("key Return");
          }
        }
        await this.sendXdotoolLines(lines);
      } else if (tool === "ydotool") {
        await this.enqueueYdotool(["type", "--", text]);
      }
    }
  }

  private async dispatchWake(): Promise<void> {
    if (this.wakeDisplayFn) {
      this.wakeDisplayFn();
      return;
    }
    if (this.platform === "darwin" || this.platform === "win32") {
      await this.sendJsonWorkerCommand({ t: "wake" });
      return;
    }
    if (this.platform === "linux") {
      const tool = this.getLinuxTool();
      if (tool === "xdotool") {
        await this.sendXdotoolLines(["mousemove_relative 0 0"]);
      } else if (tool === "ydotool") {
        await this.enqueueYdotool(["mousemove", "-x", "0", "-y", "0"]);
      }
    }
  }

  private runOneShotCommand(cmd: string, args: readonly string[], timeoutMs = 3_000): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let proc: ChildProcess;
      try {
        proc = this.spawnFn(cmd, [...args], { windowsHide: true, stdio: "ignore" });
      } catch (err) {
        logDesktopDiagIfUnexpected("remote_desktop.oneshot_spawn", err, { cmd });
        resolve(false);
        return;
      }
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => {
        try {
          if (!proc.killed) proc.kill();
        } catch (err) {
          logDesktopDiagIfUnexpected("remote_desktop.oneshot_kill", err, { cmd });
        }
        finish(false);
      }, timeoutMs);
      timer.unref?.();
      proc.once("error", () => finish(false));
      proc.once("exit", (code) => finish(code === 0));
    });
  }

  /**
   * Locks the host OS screen / workstation. Hard-blocked in viewOnly mode or after dispose().
   */
  async lockScreen(): Promise<void> {
    if (this.disposed || this.viewOnly) return;
    if (this.lockScreenFn) {
      await Promise.resolve(this.lockScreenFn());
      return;
    }
    if (this.platform === "darwin") {
      const ok = await this.runOneShotCommand(
        "osascript",
        ["-e", 'tell application "System Events" to keystroke "q" using {control down, command down}'],
        3_000,
      );
      if (!ok && !this.disposed) {
        await this.runOneShotCommand("pmset", ["displaysleepnow"], 3_000);
      }
      return;
    }
    if (this.platform === "win32") {
      await this.runOneShotCommand("rundll32.exe", ["user32.dll,LockWorkStation"], 3_000);
      return;
    }
    if (this.platform === "linux") {
      const ok = await this.runOneShotCommand("loginctl", ["lock-session"], 3_000);
      if (!ok && !this.disposed) {
        await this.runOneShotCommand("xdg-screensaver", ["lock"], 3_000);
      }
    }
  }

  async handleInput(msg: RemoteDesktopInputMessage): Promise<{ clipboardText?: string } | void> {
    if (this.disposed) return;

    // Non-input / read-only messages allowed even in viewOnly mode
    if (msg.type === "clipboard_get") {
      const text = await Promise.resolve(this.readClipboardFn());
      return { clipboardText: typeof text === "string" ? text : "" };
    }
    if (msg.type === "release_all") {
      await this.releaseAllKeys();
      return;
    }
    if (
      msg.type === "ping" ||
      msg.type === "switch_display" ||
      msg.type === "set_quality" ||
      msg.type === "set_audio" ||
      msg.type === "set_clipboard_sync" ||
      msg.type === "set_auto_lock" ||
      msg.type === "set_privacy_screen" ||
      msg.type === "clipboard_set_image" ||
      msg.type === "request_keyframe" ||
      msg.type === "file_start" ||
      msg.type === "file_chunk" ||
      msg.type === "file_end" ||
      msg.type === "file_cancel" ||
      msg.type === "fs_list" ||
      msg.type === "fs_download_start" ||
      msg.type === "fs_download_cancel"
    ) {
      return;
    }

    // Hard block all state-mutating input & clipboard writes in viewOnly mode
    if (this.viewOnly) {
      return;
    }

    switch (msg.type) {
      case "mouse_move": {
        const display = this.resolveDisplay(msg.displayId);
        if (!display) return;
        const pt = projectPlatformCoords(display, msg.x, msg.y, this.platform, this.dipToScreenPointFn);
        await this.dispatchMove(pt.x, pt.y);
        return;
      }

      case "mouse_down": {
        const display = this.resolveDisplay(msg.displayId);
        if (!display) return;
        const pt = projectPlatformCoords(display, msg.x, msg.y, this.platform, this.dipToScreenPointFn);
        this.pressedButtons.add(msg.button);
        await this.dispatchMouseButton(pt.x, pt.y, msg.button, true, 1);
        return;
      }

      case "mouse_up": {
        const display = this.resolveDisplay(msg.displayId);
        if (!display) return;
        const pt = projectPlatformCoords(display, msg.x, msg.y, this.platform, this.dipToScreenPointFn);
        this.pressedButtons.delete(msg.button);
        await this.dispatchMouseButton(pt.x, pt.y, msg.button, false, 1);
        return;
      }

      case "mouse_dblclick": {
        const display = this.resolveDisplay(msg.displayId);
        if (!display) return;
        const pt = projectPlatformCoords(display, msg.x, msg.y, this.platform, this.dipToScreenPointFn);
        this.pressedButtons.add(msg.button);
        try {
          await this.dispatchMouseButton(pt.x, pt.y, msg.button, true, 1);
          await this.dispatchMouseButton(pt.x, pt.y, msg.button, false, 1);
          await this.dispatchMouseButton(pt.x, pt.y, msg.button, true, 2);
          await this.dispatchMouseButton(pt.x, pt.y, msg.button, false, 2);
        } finally {
          this.pressedButtons.delete(msg.button);
        }
        return;
      }

      case "mouse_wheel": {
        const display = this.resolveDisplay(msg.displayId);
        if (!display) return;
        const pt = projectPlatformCoords(display, msg.x, msg.y, this.platform, this.dipToScreenPointFn);
        await this.dispatchWheel(pt.x, pt.y, msg.deltaX, msg.deltaY);
        return;
      }

      case "key_down": {
        const code = normalizeKeyCode(msg.code, this.platform) ?? msg.code;
        this.pressedKeys.add(code);
        const sent = await this.dispatchKey(code, true, msg.modifiers);
        if (!sent) {
          this.pressedKeys.delete(code);
        }
        return;
      }

      case "key_up": {
        const code = normalizeKeyCode(msg.code, this.platform) ?? msg.code;
        this.pressedKeys.delete(code);
        await this.dispatchKey(code, false, msg.modifiers);
        return;
      }

      case "shortcut": {
        const resolved = resolveShortcutKeys(msg.keys, this.platform);
        if (resolved.length === 0) return;
        const pressedNow: string[] = [];
        try {
          for (const code of resolved) {
            this.pressedKeys.add(code);
            const sent = await this.dispatchKey(code, true);
            if (sent) {
              pressedNow.push(code);
            } else {
              this.pressedKeys.delete(code);
            }
          }
        } finally {
          for (let i = pressedNow.length - 1; i >= 0; i--) {
            const code = pressedNow[i]!;
            this.pressedKeys.delete(code);
            await this.dispatchKey(code, false);
          }
        }
        return;
      }

      case "text": {
        await this.dispatchText(msg.text);
        return;
      }

      case "clipboard_set": {
        await Promise.resolve(this.writeClipboardFn(msg.text));
        return;
      }

      case "wake_display": {
        await this.dispatchWake();
        return;
      }

      case "lock_screen": {
        await this.lockScreen();
        return;
      }
    }
  }

  /**
   * Releases all currently held keys (non-modifiers first, then modifiers in reverse press order)
   * and mouse buttons so disconnecting or switching to view-only never leaves stuck OS input state.
   */
  async releaseAllKeys(): Promise<void> {
    if (this.pressedKeys.size === 0 && this.pressedButtons.size === 0) {
      return;
    }

    const keysSnapshot = [...this.pressedKeys];
    const buttonsSnapshot = [...this.pressedButtons];
    this.pressedKeys.clear();
    this.pressedButtons.clear();

    // Release primary keys before modifier keys in reverse order
    const nonModifiers = keysSnapshot.filter((k) => !isModifierCode(k)).reverse();
    const modifiers = keysSnapshot.filter((k) => isModifierCode(k)).reverse();

    for (const code of [...nonModifiers, ...modifiers]) {
      await this.dispatchKey(code, false);
    }

    const { x, y } = this.lastMousePos;
    for (const button of buttonsSnapshot) {
      await this.dispatchMouseButton(x, y, button, false, 1);
    }
  }

  /**
   * Synchronously flushes release commands for any held keys/buttons to an active worker,
   * requests graceful worker exit (`EXIT`), and terminates the subprocess if it lingers.
   */
  dispose(): void {
    if (this.disposed) return;

    const keysSnapshot = [...this.pressedKeys];
    const buttonsSnapshot = [...this.pressedButtons];
    this.pressedKeys.clear();
    this.pressedButtons.clear();

    const proc = this.child;
    const canFlushDirectly = Boolean(proc && this.ready && !proc.killed && proc.stdin && !proc.stdin.destroyed);

    if (canFlushDirectly) {
      const nonModifiers = keysSnapshot.filter((k) => !isModifierCode(k)).reverse();
      const modifiers = keysSnapshot.filter((k) => isModifierCode(k)).reverse();

      for (const code of [...nonModifiers, ...modifiers]) {
        this.writeSyncKeyUpToActiveChild(code);
      }

      const { x, y } = this.lastMousePos;
      for (const button of buttonsSnapshot) {
        this.writeSyncMouseUpToActiveChild(x, y, button);
      }
    }

    this.disposed = true;
    this.ydotoolPendingMove = null;
    this.cleanupChild(false);
    if (!proc) return;

    try {
      if (proc.stdin && !proc.stdin.destroyed) {
        if (this.platform === "darwin" || this.platform === "win32") {
          proc.stdin.write("EXIT\n");
        }
        proc.stdin.end();
      }
    } catch (err) {
      logDesktopDiagIfUnexpected("remote_desktop.dispose_stdin", err);
    }

    const killTimer = setTimeout(() => {
      try {
        if (!proc.killed) proc.kill();
      } catch (err) {
        logDesktopDiagIfUnexpected("remote_desktop.dispose_kill", err);
      }
    }, 300);
    killTimer.unref?.();
  }

  private writeSyncKeyUpToActiveChild(code: string): void {
    if (this.platform === "darwin") {
      const k = MAC_KEYCODE_MAP[code];
      if (k !== undefined) {
        this.writeRawLineToActiveChild(JSON.stringify({ t: "keyup", k }));
      }
    } else if (this.platform === "win32") {
      const vk = WIN_VK_MAP[code];
      if (vk !== undefined) {
        const extended = WIN_EXTENDED_KEY_CODES.has(code);
        this.writeRawLineToActiveChild(JSON.stringify({ t: "keyup", k: vk, ...(extended ? { e: true } : {}) }));
      }
    } else if (this.platform === "linux" && this.resolvedLinuxTool === "xdotool") {
      const keysym = LINUX_KEYSYM_MAP[code];
      if (keysym) {
        this.writeRawLineToActiveChild(`keyup ${keysym}`);
      }
    }
  }

  private writeSyncMouseUpToActiveChild(x: number, y: number, button: RemoteDesktopMouseButton): void {
    if (this.platform === "darwin" || this.platform === "win32") {
      this.writeRawLineToActiveChild(JSON.stringify({ t: "mouseup", x, y, b: button }));
    } else if (this.platform === "linux" && this.resolvedLinuxTool === "xdotool") {
      this.writeRawLineToActiveChild(`mouseup ${xdotoolButtonCode(button)}`);
    }
  }
}
