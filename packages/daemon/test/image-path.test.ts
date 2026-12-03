import { describe, expect, it } from "vitest";

import { localImagePaths } from "../src/task-runner.js";

// The server's prompt names /tmp/memento_images/<conv>/…; on Windows the daemon writes C:\tmp\memento_images\…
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
});
