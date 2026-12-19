import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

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
    } catch {
      // ignore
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

  it("gates macOS-only ShareMenu IPCs in preload.ts, uses webToken JWT (not collector token) for file share, and registers link share handlers in main.ts", () => {
    const preloadSrc = readFileSync(join(__dirname, "../src/preload.ts"), "utf8");
    const mainSrc = readFileSync(join(__dirname, "../src/main.ts"), "utf8");
    expect(preloadSrc).toContain("platform: process.platform");
    expect(preloadSrc).toContain('canSystemShareMenu: process.platform === "darwin"');
    expect(preloadSrc).toContain("copyTextForWeChat:");
    expect(preloadSrc).toContain("openSystemShareLink:");
    expect(mainSrc).toContain('handle("share:copy-text-for-wechat"');
    expect(mainSrc).toContain('handle("share:open-system-link"');
    const copyBlock = mainSrc.slice(mainSrc.indexOf('handle("share:copy-file-for-wechat"'), mainSrc.indexOf('handle("share:copy-text-for-wechat"'));
    expect(copyBlock).toContain("await webToken()");
    expect(copyBlock).not.toContain("authToken: config?.token");
  });
});
