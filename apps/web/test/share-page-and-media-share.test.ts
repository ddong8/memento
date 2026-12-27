// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/lib/i18n/zh-CN";

const { toggleThemeMock, headersMapRef } = vi.hoisted(() => ({
  toggleThemeMock: vi.fn(),
  headersMapRef: {
    current: new Headers({
      "x-forwarded-host": "share.example.com",
      "x-forwarded-proto": "https",
    }),
  },
}));

vi.mock("next/headers", () => ({
  headers: async () => headersMapRef.current,
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: { href: string; children: React.ReactNode }) =>
    React.createElement("a", { href, ...props }, children),
}));

vi.mock("@/lib/theme-context", () => ({
  useTheme: () => ({ theme: "light", toggleTheme: toggleThemeMock, skin: "aurora" }),
}));

vi.mock("@/lib/native-notify", () => ({
  showInAppToast: vi.fn(),
  triggerHapticFeedback: vi.fn(),
}));

import {
  buildConversationOutline,
  buildSharedConversationsMarkdown,
  buildSharedDownloadUrl,
  estimateReadingMinutes,
  formatByteSize,
  formatToolDisplayName,
  inferAttachmentCategory,
  normalizeSharedSources,
  resolveToolBrandId,
  sanitizeExportFilename,
} from "@/lib/share-export";
import {
  deriveShareFilename,
  inferMimeFromFilename,
  shareMediaFile,
} from "@/lib/media-share";
import { generateMetadata as generateShareLayoutMetadata } from "@/app/s/[token]/layout";
import { generateMetadata as generateSharePageMetadata } from "@/app/s/[token]/page";
import { SharedPageClient } from "@/components/share/SharedPageClient";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const originalFetch = globalThis.fetch;

beforeEach(() => {
  toggleThemeMock.mockReset();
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
  globalThis.fetch = originalFetch;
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
    expect(formatToolDisplayName("claude_code")).toBe("Claude Code");
    expect(resolveToolBrandId("claude_code")).toBe("claude_code");
    expect(resolveToolBrandId("antigravity")).toBe("antigravity");
    expect(resolveToolBrandId("ask")).toBeNull();
    expect(
      estimateReadingMinutes([
        { id: "1", title: "长文", created_at: null, turns: [{ role: "assistant", content: "测试".repeat(450) }] },
      ]),
    ).toBeGreaterThanOrEqual(2);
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

  it("verifies redesigned /s/[token] page renders attachments, images, sources, theme toggle & SSR OG metadata", async () => {
    const requestedUrls: string[] = [];
    const token = "abcdefgh234567";

    // 1) SSR generateMetadata (both layout.tsx and page.tsx) uses ?peek=1, forwarded origin, and "AI 对话" wording
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.endsWith(`/api/share/public/${token}?peek=1`)) {
        return new Response(
          JSON.stringify({
            kind: "conversation",
            target_id: "conv-1",
            title: "季度复盘",
            owner_name: "李四",
            view_count: 5,
            directed: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith(`/api/share/public/${token}`)) {
        return new Response(
          JSON.stringify({
            kind: "conversation",
            target_id: "conv-1",
            title: "季度复盘",
            owner_name: "李四",
            view_count: 6,
            directed: false,
            created_at: "2026-12-10T08:00:00Z",
            expires_at: null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith(`/api/share/public/${token}/data`)) {
        return new Response(
          JSON.stringify({
            kind: "conversation",
            data: {
              conversations: [
                {
                  id: "conv-1",
                  title: "季度复盘",
                  created_at: "2026-12-10T08:00:00Z",
                  turns: [
                    {
                      role: "user",
                      content: "看看这张架构图和附件",
                      images: ["https://share.example.com/arch.png"],
                      attachments: [
                        { name: "spec.pdf", url: "/api/chat-attachments/spec.pdf", size: 2048, kind: "document" },
                      ],
                    },
                    {
                      role: "assistant",
                      content: "整体指标达标。",
                      sources: [{ title: "设计文档", url: "https://share.example.com/design" }],
                    },
                  ],
                },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    for (const genMeta of [generateShareLayoutMetadata, generateSharePageMetadata]) {
      const md = await genMeta({ params: Promise.resolve({ token }) });
      expect(md.metadataBase?.toString()).toBe("https://share.example.com/");
      expect(md.title).toBe("季度复盘 · Memento");
      expect(md.description).toContain("AI 对话");
      expect(md.description).not.toContain("对话分享");
      expect(md.openGraph?.title).toBe("季度复盘");
    }
    expect(requestedUrls.some((u) => u.includes("?peek=1"))).toBe(true);

    // 2) Render SharedPageClient in happy-dom and verify images, attachments, sources, MementoMark, theme toggle, and clean styles
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(React.createElement(SharedPageClient, { token }));
      });
      for (let i = 0; i < 50 && !host.textContent?.includes("spec.pdf"); i += 1) {
        await act(async () => {
          await new Promise((r) => setTimeout(r, 20));
        });
      }

      expect(host.innerHTML).not.toContain("text-amber-300");
      expect(host.innerHTML).not.toContain("bg-[var(--aurora-primary-grad)]");
      // Uses overflow-x-clip (never overflow-x-hidden) on root wrapper so sticky frosted header & TOC rail never break
      expect(host.querySelector(".memento-share-page")?.className).toContain("overflow-x-clip");
      expect(host.textContent).toContain("季度复盘");
      expect(host.textContent).toContain("spec.pdf");
      expect(host.textContent).toContain("设计文档");
      expect(host.querySelector('img[src="https://share.example.com/arch.png"]')).not.toBeNull();
      expect(host.querySelector("svg")).not.toBeNull();

      // Clicking the header theme toggle invokes toggleTheme
      const themeBtn = Array.from(host.querySelectorAll("button")).find((b) =>
        /主题|深色|浅色|theme/i.test((b.getAttribute("aria-label") || "") + (b.textContent || "")),
      );
      expect(themeBtn).toBeDefined();
      await act(async () => {
        themeBtn!.click();
      });
      expect(toggleThemeMock).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
