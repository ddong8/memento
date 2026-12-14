// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildConversationOutline,
  buildSharedConversationsMarkdown,
  buildSharedDownloadUrl,
  formatByteSize,
  formatToolDisplayName,
  inferAttachmentCategory,
  normalizeSharedSources,
  sanitizeExportFilename,
} from "@/lib/share-export";
import {
  deriveShareFilename,
  inferMimeFromFilename,
  shareMediaFile,
} from "@/lib/media-share";

beforeEach(() => {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, String(v)),
      removeItem: (k: string) => store.delete(k),
      clear: () => store.clear(),
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  delete (window as unknown as Record<string, unknown>).mementoDesktop;
  delete (window as unknown as Record<string, unknown>).ReactNativeWebView;
});

describe("public share page editorial helpers & cross-platform media sharing", () => {
  it("extracts clean conversation outline and exports clean Markdown", () => {
    const turns = [
      { role: "user", content: "## 帮我分析这份财报\n```ts\nconst x = 1;\n```", attachments: [{ name: "q3.pdf", url: "/api/chat-attachments/q3.pdf", kind: "document" }] },
      { role: "assistant", content: "营收同比增长 24%。" },
      { role: "user", content: "", attachments: [{ name: "voice.mp3", url: "/api/chat-attachments/voice.mp3", kind: "audio" }] },
    ];
    const outline = buildConversationOutline(turns, "c0-t");
    expect(outline).toHaveLength(2);
    expect(outline[0]!.label).toContain("帮我分析这份财报");
    expect(outline[1]!.label).toBe("附件：voice.mp3");

    const md = buildSharedConversationsMarkdown("财报解读", [{ id: "1", title: "财报解读", created_at: null, turns }], "张三");
    expect(md).toContain("# 财报解读");
    expect(md).toContain("分享人：张三");
    expect(md).toContain("[q3.pdf]");
    expect(md).toContain("营收同比增长 24%。");
  });

  it("classifies attachments, normalizes sources, formats sizes, and builds safe download URLs", () => {
    expect(inferAttachmentCategory({ name: "clip.mp4", url: "/x/clip.mp4" })).toBe("video");
    expect(inferAttachmentCategory({ name: "speech.m4a", url: "/x/speech.m4a" })).toBe("audio");
    expect(inferAttachmentCategory({ name: "deck.pptx", url: "/x/deck.pptx" })).toBe("document");
    expect(formatByteSize(1536)).toBe("1.5 KB");
    expect(formatToolDisplayName("claude-code")).toBe("Claude Code");
    expect(sanitizeExportFilename("A/B:C*报告")).toBe("A-B-C-报告.md");
    expect(buildSharedDownloadUrl("/api/chat-attachments/a.pdf?sig=1")).toContain("download=1");

    const sources = normalizeSharedSources([
      "https://example.com/spec",
      { title: "架构设计", url: "https://example.com/arch" },
      { name: "README.md" },
    ]);
    expect(sources).toHaveLength(3);
    expect(sources[1]!.title).toBe("架构设计");
  });

  it("infers MIME types and filenames accurately", () => {
    expect(inferMimeFromFilename("video.mp4")).toBe("video/mp4");
    expect(inferMimeFromFilename("voice.mp3")).toBe("audio/mpeg");
    expect(inferMimeFromFilename("report.pdf")).toBe("application/pdf");
    expect(deriveShareFilename("", "https://mem.ihasy.com/files/demo%20clip.mp4?v=1")).toBe("demo clip.mp4");
  });

  it("routes shareMediaFile to Electron desktop real-file clipboard bridge when available", async () => {
    const copyFileForWeChat = vi.fn(async () => ({ ok: true, filePath: "/tmp/demo.mp4", wechatOpened: true }));
    (window as unknown as Record<string, unknown>).mementoDesktop = {
      isDesktop: true,
      share: { copyFileForWeChat },
    };

    const res = await shareMediaFile({
      url: "https://mem.ihasy.com/api/chat-attachments/demo.mp4",
      filename: "demo.mp4",
      preferWeChat: true,
    });
    expect(res.ok).toBe(true);
    expect(res.channel).toBe("desktop-clipboard");
    expect(res.wechatOpened).toBe(true);
    expect(copyFileForWeChat).toHaveBeenCalledWith(
      expect.objectContaining({
        filename: "demo.mp4",
        openWeChat: true,
      }),
    );
  });

  it("routes shareMediaFile to ReactNativeWebView share_file bridge in mobile app", async () => {
    const postMessage = vi.fn();
    (window as unknown as Record<string, unknown>).ReactNativeWebView = { postMessage };

    const res = await shareMediaFile({
      url: "/api/chat-attachments/voice.mp3",
      filename: "voice.mp3",
      mimeType: "audio/mpeg",
      title: "方言配音",
    });
    expect(res.ok).toBe(true);
    expect(res.channel).toBe("mobile-native");
    const sent = JSON.parse(postMessage.mock.calls[0]![0] as string) as Record<string, unknown>;
    expect(sent.type).toBe("share_file");
    expect(sent.filename).toBe("voice.mp3");
    expect(sent.mimeType).toBe("audio/mpeg");
    expect(sent.preferWeChat).toBe(true);
  });

  it("verifies redesigned /s/[token] page renders attachments, images, sources, theme toggle & SSR OG metadata", () => {
    const pageSrc = readFileSync(join(__dirname, "../src/app/s/[token]/page.tsx"), "utf8");
    const layoutSrc = readFileSync(join(__dirname, "../src/app/s/[token]/layout.tsx"), "utf8");

    // Eliminated legacy ugly artifacts
    expect(pageSrc).not.toContain("text-amber-300");
    expect(pageSrc).not.toContain("bg-[var(--aurora-primary-grad)]");
    // Renders full multimedia & editorial affordances
    expect(pageSrc).toContain("SharedImagesGrid");
    expect(pageSrc).toContain("SharedAttachmentsList");
    expect(pageSrc).toContain("shareMediaFile");
    expect(pageSrc).toContain("toggleTheme");
    expect(pageSrc).toContain("buildSharedConversationsMarkdown");
    expect(pageSrc).toContain("MementoMark");

    // SSR metadata uses peek=1 so crawlers never inflate share_views, and resolves real request origin for og:image
    expect(layoutSrc).toContain("export async function generateMetadata");
    expect(layoutSrc).toContain("?peek=1");
    expect(layoutSrc).toContain("openGraph");
    expect(layoutSrc).toContain("metadataBase");
    expect(layoutSrc).toContain("x-forwarded-host");
    expect(layoutSrc).toContain('conversation: "AI 对话"');
    expect(layoutSrc).not.toContain('conversation: "对话分享"');
  });
});
