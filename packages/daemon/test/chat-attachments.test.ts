import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { probeCapabilities } from "../src/capabilities.js";
import { localAttachmentPaths, resolveAttachmentBaseDir, TaskRunner } from "../src/task-runner.js";

describe("daemon chat attachments materialization", () => {
  const dirsToClean: string[] = [];

  afterEach(() => {
    while (dirsToClean.length) {
      const dir = dirsToClean.pop()!;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });

  it("resolves POSIX and Windows attachment base dirs and rewrites Windows paths", () => {
    expect(resolveAttachmentBaseDir({ platform: "darwin" })).toBe("/tmp/memento_attachments");
    const tmpRoot = mkdtempSync(join(tmpdir(), "memento-att-win-"));
    dirsToClean.push(tmpRoot);
    const winDir = resolveAttachmentBaseDir({ platform: "win32", tmpRoot });
    expect(winDir).toBe(join(tmpRoot, "memento_attachments"));
    expect(existsSync(winDir)).toBe(true);

    const rewritten = localAttachmentPaths(
      "本地文件路径: /tmp/memento_attachments/conv123/att_1.mp3\n请转写",
      "conv123",
      "C:\\Users\\Alice\\AppData\\Local\\Temp\\memento_attachments\\conv123",
    );
    expect(rewritten).toBe("本地文件路径: C:/Users/Alice/AppData/Local/Temp/memento_attachments/conv123/att_1.mp3\n请转写");
  });

  it("advertises chat_attachments in daemon capabilities", async () => {
    const caps = await probeCapabilities(undefined, { force: true });
    expect(caps.environment?.features).toContain("chat_attachments");
  });

  it("downloads payload.attachments via fetchServerFile, writes safely to disk, and guards against path traversal", async () => {
    const convId = `test-att-${Date.now()}`;
    const expectedDir = join(resolveAttachmentBaseDir(), convId);
    dirsToClean.push(expectedDir);

    const sent: Record<string, unknown>[] = [];
    const runner = new TaskRunner((m) => sent.push(m));
    const fetchedUrls: string[] = [];
    runner.fetchServerFile = async (url) => {
      fetchedUrls.push(url);
      if (url.includes("missing")) throw new Error("HTTP 404");
      return Buffer.from("hello-audio-bytes");
    };

    // Run a lightweight shell task so TaskRunner executes the attachment materialization stage before spawning
    await runner.execute({
      id: `task-${Date.now()}`,
      action: "shell",
      timeoutSeconds: 30,
      payload: {
        command: "echo ok",
        conversation_id: convId,
        attachments: [
          {
            id: "a1",
            name: "录音.mp3",
            disk_name: "att_abc_1.mp3",
            mime: "audio/mpeg",
            size: 17,
            kind: "audio",
            url: "/api/media/file/files/u/u1/ab/a1.mp3?exp=9999999999&sig=ok",
          },
          {
            id: "a2",
            name: "traversal.txt",
            disk_name: "../../evil.txt",
            mime: "text/plain",
            size: 17,
            kind: "text",
            url: "/api/media/file/files/u/u1/ab/a2.txt?exp=9999999999&sig=ok",
          },
          {
            id: "a3",
            name: "broken.pdf",
            disk_name: "att_abc_3.pdf",
            mime: "application/pdf",
            size: 100,
            kind: "document",
            url: "/api/media/file/files/u/u1/ab/missing.pdf?exp=9999999999&sig=ok",
          },
        ],
      },
    });

    expect(fetchedUrls).toHaveLength(3);
    expect(existsSync(join(expectedDir, "att_abc_1.mp3"))).toBe(true);
    expect(readFileSync(join(expectedDir, "att_abc_1.mp3"), "utf8")).toBe("hello-audio-bytes");
    // Traversal disk_name is sanitized to att_2.bin inside expectedDir, never escaping
    expect(existsSync(join(expectedDir, "att_2.bin"))).toBe(true);
    expect(existsSync(join(expectedDir, "evil.txt"))).toBe(false);
    expect(existsSync(join(expectedDir, "att_abc_3.pdf"))).toBe(false);
  });
});
