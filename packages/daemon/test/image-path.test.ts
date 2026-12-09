import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { cleanupExpiredImageDirs, localImagePaths, resolveImageBaseDir } from "../src/task-runner.js";

// The server's prompt names /tmp/memento_images/<conv>/…; on Windows the daemon writes under tmpdir()/memento_images/…
describe("image paths in the prompt", () => {
  it("points the agent at where the image really is", () => {
    const prompt = "【用户上传了图片 #1】\n本地文件路径: /tmp/memento_images/c1/image_1.png\n看看这张图";
    expect(localImagePaths(prompt, "c1", "C:\\tmp\\memento_images\\c1")).toContain("本地文件路径: C:/tmp/memento_images/c1/image_1.png");
  });
  it("leaves it alone where the path is already right, and other conversations' paths too", () => {
    const prompt = "/tmp/memento_images/c1/a.png and /tmp/memento_images/c2/b.png";
    expect(localImagePaths(prompt, "c1", "/tmp/memento_images/c1")).toBe(prompt);
    expect(localImagePaths(prompt, "c1", "D:\\tmp\\memento_images\\c1")).toBe("D:/tmp/memento_images/c1/a.png and /tmp/memento_images/c2/b.png");
  });

  it("uses tmpdir()/memento_images on Windows and cleans up expired directories", () => {
    const root = mkdtempSync(join(tmpdir(), "memento-img-test-"));
    try {
      const base = resolveImageBaseDir({ platform: "win32", tmpRoot: root, home: root });
      expect(base).toBe(join(root, "memento_images"));
      expect(existsSync(base)).toBe(true);

      const staleDir = join(base, "old-conv");
      const freshDir = join(base, "fresh-conv");
      const keepDir = join(base, "active-conv");
      mkdirSync(staleDir, { recursive: true });
      mkdirSync(freshDir, { recursive: true });
      mkdirSync(keepDir, { recursive: true });
      writeFileSync(join(staleDir, "image_1.png"), "x");
      const twoDaysAgo = new Date(Date.now() - 48 * 3600_000);
      utimesSync(staleDir, twoDaysAgo, twoDaysAgo);
      utimesSync(keepDir, twoDaysAgo, twoDaysAgo);

      const removed = cleanupExpiredImageDirs(base, { maxAgeMs: 24 * 3600_000, keepDirName: "active-conv" });
      expect(removed).toBe(1);
      expect(existsSync(staleDir)).toBe(false);
      expect(existsSync(freshDir)).toBe(true);
      expect(existsSync(keepDir)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
