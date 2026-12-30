import { describe, expect, it } from "vitest";
import {
  clampNormalizedCoord,
  normalizeRemoteDesktopQuality,
  parseRemoteDesktopInputMessage,
  projectDisplayCoords,
  REMOTE_DESKTOP_MAX_FILE_BYTES,
  REMOTE_DESKTOP_QUALITY_PRESETS,
  sanitizeRemoteDesktopFileName,
} from "../src/remote-desktop.js";

describe("remote-desktop core protocol", () => {
  it("clamps coordinates and projects multi-monitor negative offsets accurately", () => {
    expect(clampNormalizedCoord(-0.5)).toBe(0);
    expect(clampNormalizedCoord(1.8)).toBe(1);
    expect(clampNormalizedCoord(NaN)).toBe(0);
    expect(clampNormalizedCoord(0.5)).toBe(0.5);

    const leftMonitor = { x: -1920, y: 0, width: 1920, height: 1080 };
    expect(projectDisplayCoords(leftMonitor, 0, 0)).toEqual({ x: -1920, y: 0 });
    expect(projectDisplayCoords(leftMonitor, 1, 1)).toEqual({ x: -1, y: 1079 });
    expect(projectDisplayCoords(leftMonitor, 0.5, 0.5)).toEqual({ x: -960, y: 540 });
  });

  it("parses and sanitizes valid DataChannel input messages while rejecting malformed payloads", () => {
    expect(parseRemoteDesktopInputMessage(JSON.stringify({ type: "mouse_move", x: 1.5, y: -0.2 }))).toEqual({
      type: "mouse_move",
      x: 1,
      y: 0,
    });
    expect(parseRemoteDesktopInputMessage({ type: "mouse_down", x: 0.4, y: 0.6, button: "right" })).toEqual({
      type: "mouse_down",
      x: 0.4,
      y: 0.6,
      button: "right",
    });
    expect(parseRemoteDesktopInputMessage({ type: "key_down", code: "KeyC", modifiers: { meta: true } })).toEqual({
      type: "key_down",
      code: "KeyC",
      modifiers: { meta: true },
    });
    expect(parseRemoteDesktopInputMessage({ type: "key_down", code: "rm -rf /" })).toBeNull();
    expect(parseRemoteDesktopInputMessage({ type: "shortcut", keys: ["Meta", "KeyV"] })).toEqual({
      type: "shortcut",
      keys: ["Meta", "KeyV"],
    });
    expect(parseRemoteDesktopInputMessage({ type: "text", text: "你好世界" })).toEqual({
      type: "text",
      text: "你好世界",
    });
    expect(parseRemoteDesktopInputMessage({ type: "set_quality", quality: "ultra", maxFps: 120 })).toEqual({
      type: "set_quality",
      quality: "ultra",
      maxFps: 60,
    });
    expect(parseRemoteDesktopInputMessage("not-json")).toBeNull();
    expect(parseRemoteDesktopInputMessage({ type: "unknown_event" })).toBeNull();
  });

  it("normalizes quality presets cleanly", () => {
    expect(normalizeRemoteDesktopQuality("ULTRA")).toBe("ultra");
    expect(normalizeRemoteDesktopQuality("bogus")).toBe("auto");
    expect(REMOTE_DESKTOP_QUALITY_PRESETS.hd.maxBitrateKbps).toBe(4000);
    expect(REMOTE_DESKTOP_QUALITY_PRESETS.ultra.maxFps).toBe(60);
  });

  it("parses lock_screen, clipboard sync, keyframe, and file transfer messages safely", () => {
    expect(parseRemoteDesktopInputMessage({ type: "lock_screen" })).toEqual({ type: "lock_screen" });
    expect(parseRemoteDesktopInputMessage({ type: "set_auto_lock", enabled: true })).toEqual({
      type: "set_auto_lock",
      enabled: true,
    });
    expect(parseRemoteDesktopInputMessage({ type: "set_clipboard_sync", enabled: false })).toEqual({
      type: "set_clipboard_sync",
      enabled: false,
    });
    expect(parseRemoteDesktopInputMessage({ type: "request_keyframe" })).toEqual({ type: "request_keyframe" });
    expect(
      parseRemoteDesktopInputMessage({
        type: "file_start",
        transferId: "tx_01",
        name: "../../etc/passwd?bad.pdf",
        size: 1024,
        mime: "application/pdf",
      }),
    ).toEqual({
      type: "file_start",
      transferId: "tx_01",
      name: "passwd_bad.pdf",
      size: 1024,
      mime: "application/pdf",
    });
    expect(
      parseRemoteDesktopInputMessage({
        type: "file_start",
        transferId: "tx_huge",
        name: "huge.bin",
        size: REMOTE_DESKTOP_MAX_FILE_BYTES + 1,
      }),
    ).toBeNull();
    expect(
      parseRemoteDesktopInputMessage({
        type: "file_chunk",
        transferId: "tx_01",
        index: 0,
        data: "SGVsbG8=",
      }),
    ).toEqual({
      type: "file_chunk",
      transferId: "tx_01",
      index: 0,
      data: "SGVsbG8=",
    });
    expect(parseRemoteDesktopInputMessage({ type: "file_end", transferId: "tx_01" })).toEqual({
      type: "file_end",
      transferId: "tx_01",
    });
    expect(parseRemoteDesktopInputMessage({ type: "file_cancel", transferId: "tx_01" })).toEqual({
      type: "file_cancel",
      transferId: "tx_01",
    });
    expect(sanitizeRemoteDesktopFileName("../../../..")).toBe("memento-transfer.bin");
    expect(sanitizeRemoteDesktopFileName("报告:2026*.pdf")).toBe("报告_2026_.pdf");
  });
});
