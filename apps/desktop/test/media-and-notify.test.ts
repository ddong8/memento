import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import {
  dispatchPlatformNotificationFallback,
  fetchTextWithLimits,
  nodeReadableToWebStream,
} from "../src/media-and-notify";

describe("desktop media streaming, fetch limits, and safe OS notification fallback", () => {
  it("nodeReadableToWebStream pulls chunks with backpressure and cleanly destroys stream on cancel", async () => {
    let generated = 0;
    const src = new Readable({
      highWaterMark: 16 * 1024,
      read() {
        generated += 1;
        if (generated > 500) {
          this.push(null);
          return;
        }
        this.push(Buffer.alloc(16 * 1024, generated & 0xff));
      },
    });

    const webStream = nodeReadableToWebStream(src);
    const reader = webStream.getReader();

    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(first.value?.byteLength).toBeGreaterThan(0);

    // Cancel mid-stream (simulating video seek): must destroy underlying stream without throwing or buffering entire 8MB
    await expect(reader.cancel("seek")).resolves.toBeUndefined();
    expect(src.destroyed).toBe(true);
    expect(generated).toBeLessThan(50);
  });

  it("fetchTextWithLimits enforces timeout and 2MB max body ceiling (both header and streamed)", async () => {
    const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];

    // 1) Content-Length exceeds limit
    const headerBig = await fetchTextWithLimits(
      "https://example.com/huge.txt",
      async () => new Response("tiny", { status: 200, headers: { "content-length": String(5 * 1024 * 1024) } }),
      { maxBytes: 1024, dnsLookup: publicDns },
    );
    expect(headerBig.error).toContain("上限");

    // 2) Streamed body without Content-Length exceeds limit
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(700));
        controller.enqueue(new Uint8Array(700));
        controller.close();
      },
    });
    const streamedBig = await fetchTextWithLimits(
      "https://example.com/stream.txt",
      async () => new Response(stream, { status: 200 }),
      { maxBytes: 1024, dnsLookup: publicDns },
    );
    expect(streamedBig.error).toContain("上限");

    // 3) Request timeout aborts cleanly
    const timedOut = await fetchTextWithLimits(
      "https://example.com/slow.txt",
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
      { timeoutMs: 40, dnsLookup: publicDns },
    );
    expect(timedOut.error).toMatch(/timed out|超时|aborted/i);

    // 4) Normal small text succeeds
    const ok = await fetchTextWithLimits(
      "https://example.com/ok.md",
      async () => new Response("# Hello Memento", { status: 200 }),
      { dnsLookup: publicDns },
    );
    expect(ok).toEqual({ content: "# Hello Memento" });
  });

  it("dispatchPlatformNotificationFallback uses execFile argument arrays to prevent shell injection", () => {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const fakeExec = vi.fn((file: string, args: readonly string[], _opts: { timeout: number }, cb: (err: Error | null) => void) => {
      calls.push({ file, args });
      cb(null);
    });

    const hostileTitle = 'Alert"; $(touch /tmp/pwned) `id`';
    const hostileBody = 'Line1\n"$(whoami)"';

    expect(dispatchPlatformNotificationFallback("darwin", hostileTitle, hostileBody, fakeExec)).toBe(true);
    expect(calls[0]!.file).toBe("osascript");
    expect(calls[0]!.args).toContain("on run argv");
    // Hostile payload is passed strictly as argv items, never interpolated into AppleScript source
    expect(calls[0]!.args[calls[0]!.args.length - 1]).toBe(hostileTitle);
    expect(calls[0]!.args[calls[0]!.args.length - 2]).toBe('Line1 "$(whoami)"');

    expect(dispatchPlatformNotificationFallback("linux", hostileTitle, hostileBody, fakeExec)).toBe(true);
    expect(calls[1]!.file).toBe("notify-send");
    expect(calls[1]!.args).toEqual(["--", hostileTitle, 'Line1 "$(whoami)"']);
  });
});
