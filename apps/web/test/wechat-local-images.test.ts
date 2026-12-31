import { afterEach, describe, expect, it, vi } from "vitest";
import {
  prepareMarkdownImagesForWeChat,
  resolveWorkbenchImageUrl,
} from "../src/components/viewers/wechat-images";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("wechat workbench local image resolution & upload", () => {
  it("resolves ./assets/ against local baseDir instead of hijacking to /article/", () => {
    const resolved = resolveWorkbenchImageUrl(
      "./assets/fig1_timeline.png",
      "C:/Users/Admin/docs/review",
      "https://example.com",
    );
    expect(resolved).not.toContain("/article/fig1_timeline.png");
    expect(resolved).toContain("fig1_timeline.png");
  });

  it("preserves legacy /article/ mapping for built-in docs without baseDir", () => {
    const resolved = resolveWorkbenchImageUrl(
      "./assets/memento_hero.png",
      null,
      "https://example.com",
    );
    expect(resolved).toBe("https://example.com/article/memento_hero.png");
  });

  it("uploads local relative images via /api/wechat/upload-image and deduplicates repeated refs", async () => {
    const uploadedTargets: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (init?.method === "POST" && url.endsWith("/api/wechat/upload-image")) {
        uploadedTargets.push(url);
        return new Response(
          JSON.stringify({ success: true, url: "https://mmbiz.qpic.cn/mmbiz_png/mocked/0" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      // Local relay image fetch
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { "Content-Type": "image/png" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const progressCalls: Array<[number, number]> = [];
    const md = [
      "# Title",
      "![Cover](./assets/cover.png)",
      "Body text",
      "![Cover Again](./assets/cover.png)",
      "![External](https://cdn.example.org/pic.jpg)",
    ].join("\n");

    const result = await prepareMarkdownImagesForWeChat(md, {
      wxApiBase: "https://gateway.example.test",
      baseDir: "/Users/demo/articles",
      siteOrigin: "https://site.example.test",
      onProgress: (done, total) => progressCalls.push([done, total]),
    });

    expect(uploadedTargets).toHaveLength(1);
    expect(progressCalls).toEqual([[1, 1]]);
    expect(result).toContain("![Cover](https://mmbiz.qpic.cn/mmbiz_png/mocked/0)");
    expect(result).toContain("![Cover Again](https://mmbiz.qpic.cn/mmbiz_png/mocked/0)");
    expect(result).toContain("![External](https://cdn.example.org/pic.jpg)");
  });

  it("falls back to /api/images/upload when /api/wechat/upload-image returns 404", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (init?.method === "POST" && url.endsWith("/api/wechat/upload-image")) {
        return new Response("Not Found", { status: 404 });
      }
      if (init?.method === "POST" && url.endsWith("/api/images/upload")) {
        return new Response(
          JSON.stringify({ success: true, url: "https://gateway.example.test/uploads/img_abc.png" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { "Content-Type": "image/png" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await prepareMarkdownImagesForWeChat("![Chart](./assets/chart.png)", {
      wxApiBase: "https://gateway.example.test",
      baseDir: "/Users/demo/articles",
      siteOrigin: "https://site.example.test",
    });

    expect(result).toBe("![Chart](https://gateway.example.test/uploads/img_abc.png)");
  });
});
