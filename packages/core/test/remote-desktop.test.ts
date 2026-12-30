import { describe, expect, it } from "vitest";
import {
  clampNormalizedCoord,
  enhanceRemoteDesktopVideoSdp,
  normalizeRemoteDesktopCodecPreference,
  normalizeRemoteDesktopCursorShape,
  normalizeRemoteDesktopQuality,
  parseRemoteDesktopInputMessage,
  projectDisplayCoords,
  REMOTE_DESKTOP_MAX_CLIPBOARD_IMAGE_B64,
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

  it("normalizes quality presets, codec preferences, and enhances video SDP bitrate hints cleanly", () => {
    expect(normalizeRemoteDesktopQuality("ULTRA")).toBe("ultra");
    expect(normalizeRemoteDesktopQuality("bogus")).toBe("auto");
    expect(normalizeRemoteDesktopCodecPreference("compat")).toBe("compat");
    expect(normalizeRemoteDesktopCodecPreference("H264")).toBe("compat");
    expect(normalizeRemoteDesktopCodecPreference("sharp")).toBe("sharp");
    expect(normalizeRemoteDesktopCodecPreference("VP9")).toBe("sharp");
    expect(normalizeRemoteDesktopCodecPreference("unknown")).toBe("compat");

    expect(REMOTE_DESKTOP_QUALITY_PRESETS.hd.maxWidth).toBe(2560);
    expect(REMOTE_DESKTOP_QUALITY_PRESETS.hd.maxBitrateKbps).toBe(10000);
    expect(REMOTE_DESKTOP_QUALITY_PRESETS.hd.maxFps).toBe(60);
    expect(REMOTE_DESKTOP_QUALITY_PRESETS.auto.maxWidth).toBe(2560);
    expect(REMOTE_DESKTOP_QUALITY_PRESETS.auto.maxFps).toBe(60);
    expect(REMOTE_DESKTOP_QUALITY_PRESETS.auto.maxBitrateKbps).toBe(16000);
    expect(REMOTE_DESKTOP_QUALITY_PRESETS.auto.contentHint).toBe("motion");
    expect(REMOTE_DESKTOP_QUALITY_PRESETS.ultra.maxWidth).toBe(3840);
    expect(REMOTE_DESKTOP_QUALITY_PRESETS.ultra.maxBitrateKbps).toBe(20000);
    expect(REMOTE_DESKTOP_QUALITY_PRESETS.ultra.maxFps).toBe(60);
    expect(REMOTE_DESKTOP_QUALITY_PRESETS.ultra.contentHint).toBe("motion");

    expect(
      parseRemoteDesktopInputMessage({ type: "set_quality", quality: "ultra", codecPreference: "compat" }),
    ).toEqual({
      type: "set_quality",
      quality: "ultra",
      codecPreference: "compat",
    });

    const sampleSdp = [
      "v=0",
      "m=video 9 UDP/TLS/RTP/SAVPF 96 98 97",
      "c=IN IP4 0.0.0.0",
      "a=rtpmap:96 VP9/90000",
      "a=fmtp:96 profile-id=0",
      "a=rtpmap:98 AV1/90000",
      "a=rtpmap:97 rtx/90000",
      "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
      "a=max-message-size:262144",
    ].join("\r\n");

    const enhanced = enhanceRemoteDesktopVideoSdp(sampleSdp, {
      startBitrateKbps: 5000,
      minBitrateKbps: 2500,
      maxBitrateKbps: 12000,
    });
    expect(enhanced.endsWith("\r\n")).toBe(true);
    expect(enhanced).toContain("b=AS:12000\r\n");
    expect(enhanced).toContain("b=TIAS:12000000\r\n");
    expect(enhanced).toContain("a=fmtp:96 profile-id=0;x-google-min-bitrate=2500;x-google-start-bitrate=5000;x-google-max-bitrate=12000\r\n");
    expect(enhanced).toContain("a=fmtp:98 x-google-min-bitrate=2500;x-google-start-bitrate=5000;x-google-max-bitrate=12000\r\n");
    expect(enhanced).not.toContain("a=fmtp:97");
    expect(enhanced).toContain("a=max-message-size:262144\r\n");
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

  it("parses privacy screen, clipboard images, cursor shapes, and bidirectional remote file messages safely", () => {
    expect(parseRemoteDesktopInputMessage({ type: "set_privacy_screen", enabled: true })).toEqual({
      type: "set_privacy_screen",
      enabled: true,
    });
    expect(
      parseRemoteDesktopInputMessage({
        type: "clipboard_set_image",
        mime: "image/png",
        data: "iVBORw0KGgo=",
      }),
    ).toEqual({
      type: "clipboard_set_image",
      mime: "image/png",
      data: "iVBORw0KGgo=",
    });
    expect(
      parseRemoteDesktopInputMessage({
        type: "clipboard_set_image",
        mime: "image/svg+xml",
        data: "PHN2Zz4=",
      }),
    ).toBeNull();
    expect(
      parseRemoteDesktopInputMessage({
        type: "clipboard_set_image",
        mime: "image/png",
        data: "A".repeat(REMOTE_DESKTOP_MAX_CLIPBOARD_IMAGE_B64 + 4),
      }),
    ).toBeNull();
    expect(parseRemoteDesktopInputMessage({ type: "fs_list", reqId: "req_1", path: "/Users/alice/Desktop" })).toEqual({
      type: "fs_list",
      reqId: "req_1",
      path: "/Users/alice/Desktop",
    });
    expect(
      parseRemoteDesktopInputMessage({ type: "fs_download_start", transferId: "dl_1", path: "/tmp/report.pdf" }),
    ).toEqual({
      type: "fs_download_start",
      transferId: "dl_1",
      path: "/tmp/report.pdf",
    });
    expect(
      parseRemoteDesktopInputMessage({ type: "fs_download_start", transferId: "dl_bad", path: "bad\0path" }),
    ).toBeNull();
    expect(parseRemoteDesktopInputMessage({ type: "fs_download_cancel", transferId: "dl_1" })).toEqual({
      type: "fs_download_cancel",
      transferId: "dl_1",
    });
    expect(
      parseRemoteDesktopInputMessage({
        type: "file_start",
        transferId: "up_2",
        name: "notes.txt",
        size: 64,
        targetDir: "/Users/alice/Desktop",
      }),
    ).toEqual({
      type: "file_start",
      transferId: "up_2",
      name: "notes.txt",
      size: 64,
      targetDir: "/Users/alice/Desktop",
    });
    expect(normalizeRemoteDesktopCursorShape("text")).toBe("text");
    expect(normalizeRemoteDesktopCursorShape("ew-resize")).toBe("ew-resize");
    expect(normalizeRemoteDesktopCursorShape("evil-url")).toBe("default");
  });
});
