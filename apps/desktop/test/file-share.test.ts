import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const shareElectronMocks = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  ipcInvoke: vi.fn(async () => ({ ok: true })),
  ipcOn: vi.fn(),
  ipcSend: vi.fn(),
  ipcRemoveListener: vi.fn(),
  clipboardWriteText: vi.fn(),
  clipboardWrite: vi.fn(async () => {}),
  shareMenuPopup: vi.fn(),
  shareMenuCtor: vi.fn(),
}));

vi.mock("electron", () => ({
  BrowserWindow: class {},
  clipboard: {
    writeText: shareElectronMocks.clipboardWriteText,
    write: shareElectronMocks.clipboardWrite,
  },
  ClipboardItem: class {
    constructor(readonly data: Record<string, unknown>) {}
  },
  contextBridge: { exposeInMainWorld: shareElectronMocks.exposeInMainWorld },
  ipcRenderer: {
    invoke: shareElectronMocks.ipcInvoke,
    on: shareElectronMocks.ipcOn,
    send: shareElectronMocks.ipcSend,
    removeListener: shareElectronMocks.ipcRemoveListener,
  },
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => true, resize: () => ({}) }),
    createEmpty: () => ({ isEmpty: () => true }),
  },
  net: { fetch: vi.fn() },
  ShareMenu: class {
    constructor(opts: unknown) {
      shareElectronMocks.shareMenuCtor(opts);
    }
    popup(opts: unknown) {
      shareElectronMocks.shareMenuPopup(opts);
    }
  },
}));

import { copyTextForWeChat, openSystemShareLinkMenu } from "../src/desktop-ipc-share";

import {
  activateWeChatApp,
  buildMacFilenamesPlistXml,
  formatShareTextForWeChat,
  pruneShareCacheDir,
  sanitizeShareFilename,
  shouldAttachAuthHeader,
  stageShareFile,
  writeFileToOsClipboard,
} from "../src/file-share";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "memento-file-share-test-"));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length) {
    const d = tempDirs.pop()!;
    try {
      rmSync(d, { recursive: true, force: true });
    } catch (err) {
      void err;
    }
  }
});

describe("desktop real-file WeChat sharing helpers", () => {
  it("builds valid XML plist for macOS NSFilenamesPboardType and escapes XML entities", () => {
    const xml = buildMacFilenamesPlistXml(["/tmp/a & b <test> \"quote\" 's'.pdf"]);
    expect(xml).toContain("<plist version=\"1.0\">");
    expect(xml).toContain("&amp;");
    expect(xml).toContain("&lt;test&gt;");
    expect(xml).toContain("&quot;quote&quot;");
    expect(xml).toContain("&apos;s&apos;");
  });

  it("sanitizes dangerous share filenames and extracts fallback basename from URL", () => {
    expect(sanitizeShareFilename("../../etc/passwd")).toBe("passwd");
    expect(sanitizeShareFilename("report:2026*final?.pdf")).toBe("report_2026_final_.pdf");
    expect(sanitizeShareFilename("", "https://mem.ihasy.com/api/chat-attachments/demo%20voice.mp3?sig=1")).toBe("demo voice.mp3");
    expect(sanitizeShareFilename("...")).toBe("memento-file");
  });

  it("attaches Bearer token strictly to same-origin trusted Memento servers", () => {
    expect(shouldAttachAuthHeader("https://mem.ihasy.com/api/file/1", ["https://mem.ihasy.com"])).toBe(true);
    expect(shouldAttachAuthHeader("https://evil.example.com/api/file/1", ["https://mem.ihasy.com"])).toBe(false);
    expect(shouldAttachAuthHeader("file:///etc/passwd", ["https://mem.ihasy.com"])).toBe(false);
  });

  it("stages existing local file directly without network download", async () => {
    const dir = makeTempDir();
    const localFile = join(dir, "clip.mp4");
    writeFileSync(localFile, Buffer.from("fake-mp4-data"));
    const fetchFn = vi.fn();

    const res = await stageShareFile({ localPath: localFile, url: "https://mem.ihasy.com/clip.mp4", fetchFn });
    expect(res).toEqual({ ok: true, filePath: realpathSync(localFile) });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("downloads remote file safely, forwards auth header only to trusted origin, and rejects oversize payloads", async () => {
    const cacheDir = makeTempDir();
    let seenAuth: string | null = null;
    const okFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      seenAuth = (init?.headers as Record<string, string>)?.Authorization ?? null;
      return new Response(new Uint8Array([1, 2, 3, 4, 5]), {
        status: 200,
        headers: { "content-length": "5" },
      });
    });

    const staged = await stageShareFile({
      url: "https://mem.ihasy.com/api/chat-attachments/voice.mp3",
      filename: "voice.mp3",
      authToken: "secret-tok",
      trustedOrigins: ["https://mem.ihasy.com"],
      cacheDir,
      fetchFn: okFetch,
    });
    expect(staged.ok).toBe(true);
    expect(seenAuth).toBe("Bearer secret-tok");
    expect(readFileSync(staged.filePath!)).toEqual(Buffer.from([1, 2, 3, 4, 5]));

    // Cross-origin must NOT receive Bearer token
    seenAuth = null;
    await stageShareFile({
      url: "https://cdn.other.example/file.pdf",
      filename: "file.pdf",
      authToken: "secret-tok",
      trustedOrigins: ["https://mem.ihasy.com"],
      cacheDir,
      fetchFn: okFetch,
    });
    expect(seenAuth).toBeNull();

    // Oversize file rejected cleanly
    const tooBig = await stageShareFile({
      url: "https://mem.ihasy.com/huge.mp4",
      cacheDir,
      maxBytes: 4,
      fetchFn: okFetch,
    });
    expect(tooBig.ok).toBe(false);
    expect(tooBig.error).toContain("上限");

    // Non-HTTP protocol rejected
    const badProto = await stageShareFile({ url: "file:///etc/hosts", cacheDir, fetchFn: okFetch });
    expect(badProto.ok).toBe(false);
  });

  it("writes platform-native clipboard formats on macOS, Windows, and Linux", async () => {
    const macCalls: Array<{ file: string; args: readonly string[] }> = [];
    const macRes = await writeFileToOsClipboard("/tmp/demo.pdf", "darwin", {
      execFileFn: (file, args, _opts, cb) => {
        macCalls.push({ file, args });
        cb(null);
      },
    });
    expect(macRes.ok).toBe(true);
    expect(macCalls[0]!.file).toBe("osascript");
    expect(macCalls[0]!.args.join(" ")).toContain("NSPasteboard");
    expect(macCalls[0]!.args[macCalls[0]!.args.length - 1]).toContain("demo.pdf");

    const winCalls: Array<{ file: string; args: readonly string[]; envFile?: string }> = [];
    const winRes = await writeFileToOsClipboard("/tmp/demo.mp4", "win32", {
      execFileFn: (file, args, opts, cb) => {
        winCalls.push({ file, args, envFile: opts.env?.MEMENTO_CLIP_FILE });
        cb(null);
      },
    });
    expect(winRes.ok).toBe(true);
    expect(winCalls[0]!.file).toBe("powershell.exe");
    expect(winCalls[0]!.args).toContain("Set-Clipboard -LiteralPath $env:MEMENTO_CLIP_FILE");
    expect(winCalls[0]!.envFile).toContain("demo.mp4");

    const uriWrites: string[] = [];
    const linuxRes = await writeFileToOsClipboard("/tmp/demo.mp3", "linux", {
      clipboard: {
        writeUriList: async (uriList) => {
          uriWrites.push(uriList);
        },
      },
    });
    expect(linuxRes.ok).toBe(true);
    expect(uriWrites[0]).toContain("file://");
    expect(uriWrites[0]).toContain("demo.mp3");
  });

  it("activates WeChat cleanly on macOS when installed and returns false when absent", async () => {
    const calls: string[][] = [];
    const ok = await activateWeChatApp("darwin", {
      existsFn: (p) => p === "/Applications/WeChat.app",
      execFileFn: (file, args, _opts, cb) => {
        calls.push([file, ...args]);
        cb(null);
      },
    });
    expect(ok).toBe(true);
    expect(calls).toEqual([["open", "-a", "/Applications/WeChat.app"]]);

    const missing = await activateWeChatApp("darwin", {
      existsFn: () => false,
    });
    expect(missing).toBe(false);
  });

  it("prunes stale and excess files from share cache dir", () => {
    const dir = makeTempDir();
    const f1 = join(dir, "old.pdf");
    const f2 = join(dir, "mid.pdf");
    const f3 = join(dir, "new.pdf");
    writeFileSync(f1, "1");
    writeFileSync(f2, "2");
    writeFileSync(f3, "3");
    const now = Date.now();
    utimesSync(f1, (now - 10_000) / 1000, (now - 10_000) / 1000);
    utimesSync(f2, (now - 5_000) / 1000, (now - 5_000) / 1000);
    utimesSync(f3, now / 1000, now / 1000);

    pruneShareCacheDir(dir, 2, 100_000, now);
    expect(existsSync(f1)).toBe(false);
    expect(existsSync(f2)).toBe(true);
    expect(existsSync(f3)).toBe(true);
  });

  it("formats conversation link payloads cleanly for pasting into WeChat chat", () => {
    expect(
      formatShareTextForWeChat({
        title: "记忆检索优化总结",
        url: "https://mem.ihasy.com/s/abc123",
      }),
    ).toBe("记忆检索优化总结\nhttps://mem.ihasy.com/s/abc123");
    expect(
      formatShareTextForWeChat({
        url: "https://mem.ihasy.com/s/abc123",
      }),
    ).toBe("https://mem.ihasy.com/s/abc123");
    expect(
      formatShareTextForWeChat({
        title: "标题",
        text: "摘要 https://mem.ihasy.com/s/abc123",
        url: "https://mem.ihasy.com/s/abc123",
      }),
    ).toBe("摘要 https://mem.ihasy.com/s/abc123");
  });

  it("unwraps memento-media:// ?remote= relay URLs when staging cross-device files", async () => {
    const cacheDir = makeTempDir();
    let seenUrl = "";
    const okFetch = vi.fn(async (url: string) => {
      seenUrl = url;
      return new Response(new Uint8Array([65, 66, 67]), {
        status: 200,
        headers: { "content-length": "3" },
      });
    });

    const remoteRelay = "https://mem.ihasy.com/api/devices/mac-1/files/stream/AGENTS.md?path=%2FUsers%2Fa%2FAGENTS.md&token=jwt-123";
    const staged = await stageShareFile({
      localPath: "/nonexistent/other-device/AGENTS.md",
      url: `memento-media://local/Users/a/AGENTS.md?remote=${encodeURIComponent(remoteRelay)}`,
      filename: "AGENTS.md",
      authToken: "jwt-123",
      trustedOrigins: ["https://mem.ihasy.com"],
      cacheDir,
      fetchFn: okFetch,
    });
    expect(staged.ok).toBe(true);
    expect(seenUrl).toBe(remoteRelay);
    expect(readFileSync(staged.filePath!, "utf8")).toBe("ABC");
  });

  it("gates macOS-only ShareMenu IPCs in preload runtime and handles link/text share behavior directly", async () => {
    shareElectronMocks.exposeInMainWorld.mockClear();
    shareElectronMocks.ipcInvoke.mockClear();
    shareElectronMocks.ipcSend.mockClear();
    vi.resetModules();
    await import("../src/preload");

    const exposed = shareElectronMocks.exposeInMainWorld.mock.calls[0]![1] as {
      platform: string;
      share: {
        canSystemShareMenu: boolean;
        copyFileForWeChat: (o: Record<string, unknown>) => Promise<unknown>;
        copyTextForWeChat: (o: Record<string, unknown>) => Promise<unknown>;
        openSystemShareMenu?: (o: Record<string, unknown>) => Promise<unknown>;
        openSystemShareLink?: (o: Record<string, unknown>) => Promise<unknown>;
        startFileDrag: (p: string) => void;
      };
    };
    expect(exposed.platform).toBe(process.platform);
    expect(exposed.share.canSystemShareMenu).toBe(process.platform === "darwin");
    if (process.platform === "darwin") {
      expect(exposed.share.openSystemShareMenu).toBeTypeOf("function");
      expect(exposed.share.openSystemShareLink).toBeTypeOf("function");
      await exposed.share.openSystemShareLink!({ title: "Demo", url: "https://mem.ihasy.com/s/1" });
      expect(shareElectronMocks.shareMenuCtor).not.toHaveBeenCalled();
      expect(shareElectronMocks.ipcInvoke).toHaveBeenCalledWith("share:open-system-link", {
        title: "Demo",
        url: "https://mem.ihasy.com/s/1",
      });
    } else {
      expect(exposed.share.openSystemShareMenu).toBeUndefined();
      expect(exposed.share.openSystemShareLink).toBeUndefined();
    }

    await exposed.share.copyTextForWeChat({ title: "标题", url: "https://mem.ihasy.com/s/2" });
    expect(shareElectronMocks.ipcInvoke).toHaveBeenCalledWith("share:copy-text-for-wechat", {
      title: "标题",
      url: "https://mem.ihasy.com/s/2",
    });

    // Direct IPC share handler behavior
    shareElectronMocks.clipboardWriteText.mockClear();
    const copiedText = await copyTextForWeChat({
      title: "AI 执事摘要",
      url: "https://mem.ihasy.com/s/abc",
      openWeChat: false,
    });
    expect(copiedText).toEqual({ ok: true, wechatOpened: false });
    expect(shareElectronMocks.clipboardWriteText).toHaveBeenCalledWith("AI 执事摘要\nhttps://mem.ihasy.com/s/abc");

    const fakeWin = { isDestroyed: () => false } as unknown as Electron.BrowserWindow;
    const linkMenuRes = openSystemShareLinkMenu({ title: "Demo", url: "https://mem.ihasy.com/s/abc" }, fakeWin);
    if (process.platform === "darwin") {
      expect(linkMenuRes).toEqual({ ok: true });
      expect(shareElectronMocks.shareMenuCtor).toHaveBeenCalledWith({ urls: ["https://mem.ihasy.com/s/abc"] });
      expect(shareElectronMocks.shareMenuPopup).toHaveBeenCalledWith({ window: fakeWin });
    } else {
      expect(linkMenuRes.ok).toBe(false);
      expect(linkMenuRes.unsupported).toBe(true);
    }
  });
});
