import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../src/lib/i18n/zh-CN";
import {
  BubbleAttachmentsList,
  BubbleImagesGrid,
} from "../src/components/ask/bubbles/BubbleMedia";
import {
  downloadAttachmentHref,
  formatModelBadgeName,
  resolveAttachmentHref,
} from "../src/components/ask/bubbles/helpers";
import {
  SharedAttachmentsList,
  SharedImagesGrid,
} from "../src/components/share/SharedMediaWidgets";
import { OfficeDocViewer } from "../src/components/viewers/OfficeDocViewer";
import {
  renderMarkdownImage,
  renderMarkdownLink,
  type MediaRenderContext,
} from "../src/components/viewers/markdown/MediaBlocks";
import type { ChatAttachment } from "../src/lib/ask/turns";
import zhCN from "../src/lib/i18n/zh-CN";
import {
  openSafeUrlInNewTab,
  sanitizeSafeHref,
  sanitizeSafeMediaSrc,
} from "../src/lib/safe-url";
import {
  buildSharedDownloadUrl,
  resolveSharedMediaUrl,
} from "../src/lib/share-export";

const XSS_AND_REDIRECT_PAYLOADS = [
  "javascript:alert(1)",
  "  JaVaScRiPt:alert(1)",
  "vbscript:msgbox(1)",
  "data:text/html,<script>alert(1)</script>",
  "data:image/svg+xml,<svg onload=alert(1)>",
  "data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+",
  "//evil.example/x",
  "///evil.example/x",
  "/\\evil.example/x",
  "java\tscript:alert(1)",
  "java\nscript:alert(1)",
  "java\rscript:alert(1)",
  "\u0000javascript:alert(1)",
  "j a v a s c r i p t:alert(1)",
  "file:///etc/passwd",
  "ftp://evil.example/payload",
  "blob:javascript:alert(1)",
  "blob:data:text/html,<script>alert(1)</script>",
  "memento-media:javascript:alert(1)",
  "http:evil.example/x",
  "https:evil.example/x",
  "https://mem.ihasy.com/x\r\nSet-Cookie: pwn=1",
  "/api/media/abc\u0000",
];

const LEGITIMATE_HREFS = [
  "/api/media/abc",
  "/s/tok",
  "https://mem.ihasy.com/x",
  "http://127.0.0.1:8001/api/x",
  "blob:https://mem.ihasy.com/uuid",
  "memento-media://file/1",
];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("safe-url sanitization helpers", () => {
  it("rejects all XSS, scheme-obfuscation, and protocol-relative redirect payloads", () => {
    for (const payload of XSS_AND_REDIRECT_PAYLOADS) {
      expect(sanitizeSafeHref(payload), `sanitizeSafeHref(${JSON.stringify(payload)})`).toBe("");
      expect(
        sanitizeSafeMediaSrc(payload, { allowDataImage: true, allowDataAudioVideo: true }),
        `sanitizeSafeMediaSrc(${JSON.stringify(payload)})`,
      ).toBe("");
    }
    expect(sanitizeSafeHref("")).toBe("");
    expect(sanitizeSafeHref("   ")).toBe("");
    expect(sanitizeSafeHref("data:image/png;base64,AAAA")).toBe("");
  });

  it("allows legitimate relative paths and allowlisted absolute URLs intact", () => {
    for (const url of LEGITIMATE_HREFS) {
      expect(sanitizeSafeHref(url), `sanitizeSafeHref(${url})`).toBe(url);
      expect(sanitizeSafeMediaSrc(url), `sanitizeSafeMediaSrc(${url})`).toBe(url);
    }
    expect(sanitizeSafeHref("  https://mem.ihasy.com/x  ")).toBe("https://mem.ihasy.com/x");
    expect(sanitizeSafeHref("blob:null/01234567-89ab")).toBe("blob:null/01234567-89ab");
  });

  it("gates raster data:image/* and data:audio|video/* strictly behind opt-in flags", () => {
    const png = "data:image/png;base64,AAAA";
    const audio = "data:audio/mpeg;base64,SUQz";
    const video = "data:video/mp4;base64,AAAA";

    expect(sanitizeSafeMediaSrc(png)).toBe("");
    expect(sanitizeSafeMediaSrc(png, { allowDataImage: true })).toBe(png);
    expect(sanitizeSafeMediaSrc("data:image/svg+xml,<svg onload=alert(1)>", { allowDataImage: true })).toBe("");
    expect(sanitizeSafeMediaSrc("data:image/png,<script>alert(1)</script>", { allowDataImage: true })).toBe("");

    expect(sanitizeSafeMediaSrc(audio)).toBe("");
    expect(sanitizeSafeMediaSrc(audio, { allowDataImage: true })).toBe("");
    expect(sanitizeSafeMediaSrc(audio, { allowDataAudioVideo: true })).toBe(audio);
    expect(sanitizeSafeMediaSrc(video, { allowDataAudioVideo: true })).toBe(video);
  });

  it("guards window.open via openSafeUrlInNewTab", () => {
    const openSpy = vi.fn();
    vi.stubGlobal("window", { open: openSpy });

    for (const payload of XSS_AND_REDIRECT_PAYLOADS) {
      expect(openSafeUrlInNewTab(payload)).toBe(false);
    }
    expect(openSpy).not.toHaveBeenCalled();

    expect(openSafeUrlInNewTab("/api/media/abc")).toBe(true);
    expect(openSafeUrlInNewTab("https://mem.ihasy.com/x")).toBe(true);
    expect(openSafeUrlInNewTab("http://127.0.0.1:8001/api/x")).toBe(true);
    expect(openSafeUrlInNewTab("blob:https://mem.ihasy.com/uuid")).toBe(true);
    expect(openSpy).toHaveBeenCalledTimes(4);
    expect(openSpy).toHaveBeenNthCalledWith(1, "/api/media/abc", "_blank", "noopener,noreferrer");
    expect(openSpy).toHaveBeenNthCalledWith(2, "https://mem.ihasy.com/x", "_blank", "noopener,noreferrer");
  });
});

describe("attachment, shared media URLs & model badge helpers", () => {
  it("sanitizes resolveAttachmentHref and downloadAttachmentHref", () => {
    for (const payload of XSS_AND_REDIRECT_PAYLOADS) {
      expect(resolveAttachmentHref(payload)).toBe("");
      const badAtt: ChatAttachment = {
        id: "bad",
        name: "evil.html",
        mime: "text/html",
        size: 10,
        kind: "document",
        url: payload,
      };
      expect(downloadAttachmentHref(badAtt)).toBe("");
    }

    expect(resolveAttachmentHref("/api/media/abc")).toContain("/api/media/abc");
    expect(resolveAttachmentHref("https://mem.ihasy.com/x")).toBe("https://mem.ihasy.com/x");
    expect(resolveAttachmentHref("http://127.0.0.1:8001/api/x")).toBe("http://127.0.0.1:8001/api/x");
    expect(resolveAttachmentHref("blob:https://mem.ihasy.com/uuid")).toBe("blob:https://mem.ihasy.com/uuid");
    expect(resolveAttachmentHref("memento-media://file/1")).toBe("memento-media://file/1");

    const okAtt: ChatAttachment = {
      id: "ok",
      name: "report.pdf",
      mime: "application/pdf",
      size: 2048,
      kind: "document",
      url: "/api/media/abc",
    };
    expect(downloadAttachmentHref(okAtt)).toContain("/api/media/abc?download=1&name=report.pdf");

    const blobAtt: ChatAttachment = {
      ...okAtt,
      url: "blob:https://mem.ihasy.com/uuid",
    };
    expect(downloadAttachmentHref(blobAtt)).toBe("blob:https://mem.ihasy.com/uuid");
  });

  it("sanitizes resolveSharedMediaUrl and buildSharedDownloadUrl", () => {
    for (const payload of XSS_AND_REDIRECT_PAYLOADS) {
      expect(resolveSharedMediaUrl(payload), `resolveSharedMediaUrl(${payload})`).toBe("");
      expect(buildSharedDownloadUrl(payload), `buildSharedDownloadUrl(${payload})`).toBe("");
    }

    expect(resolveSharedMediaUrl("/api/media/abc")).toContain("/api/media/abc");
    expect(resolveSharedMediaUrl("/s/tok")).toContain("/s/tok");
    expect(resolveSharedMediaUrl("https://mem.ihasy.com/x")).toBe("https://mem.ihasy.com/x");
    expect(resolveSharedMediaUrl("http://127.0.0.1:8001/api/x")).toBe("http://127.0.0.1:8001/api/x");
    expect(resolveSharedMediaUrl("blob:https://mem.ihasy.com/uuid")).toBe("blob:https://mem.ihasy.com/uuid");
    expect(resolveSharedMediaUrl("memento-media://file/1")).toBe("memento-media://file/1");
    expect(resolveSharedMediaUrl("data:image/png;base64,AAAA")).toBe("data:image/png;base64,AAAA");

    expect(buildSharedDownloadUrl("/api/media/abc")).toContain("/api/media/abc?download=1");
    expect(buildSharedDownloadUrl("https://mem.ihasy.com/x?sig=1")).toBe("https://mem.ihasy.com/x?sig=1&download=1");
    expect(buildSharedDownloadUrl("blob:https://mem.ihasy.com/uuid")).toBe("blob:https://mem.ihasy.com/uuid");
    expect(buildSharedDownloadUrl("data:image/png;base64,AAAA")).toBe("");
  });

  it("maps gemini and gemini_cli to 'Gemini CLI' while preserving existing model badge mappings", () => {
    expect(formatModelBadgeName("gemini_cli")).toBe("Gemini CLI");
    expect(formatModelBadgeName("gemini")).toBe("Gemini CLI");
    expect(formatModelBadgeName("GEMINI_CLI")).toBe("Gemini CLI");
    expect(formatModelBadgeName("antigravity")).toBe("Antigravity");
    expect(formatModelBadgeName("claude")).toBe("Claude Code");
    expect(formatModelBadgeName("claude_code")).toBe("Claude Code");
    expect(formatModelBadgeName("codex")).toBe("Codex");
    expect(formatModelBadgeName("workbuddy")).toBe("WorkBuddy");
    expect(formatModelBadgeName("gpt-5.4")).toBe("gpt-5.4");
  });
});

describe("hardened UI sinks & layout SEO metadata", () => {
  it("strips unsafe image/attachment URLs in BubbleMedia and SharedMediaWidgets", () => {
    const bubbleImgHtml = renderToString(
      createElement(BubbleImagesGrid, {
        images: [
          "javascript:alert(1)",
          "data:image/svg+xml,<svg onload=alert(1)>",
          "//evil.example/x.png",
          "data:image/png;base64,AAAA",
          "/api/media/abc",
        ],
      }),
    );
    expect(bubbleImgHtml).not.toContain("javascript:");
    expect(bubbleImgHtml).not.toContain("svg+xml");
    expect(bubbleImgHtml).not.toContain("evil.example");
    expect(bubbleImgHtml).toContain("data:image/png;base64,AAAA");
    expect(bubbleImgHtml).toContain("/api/media/abc");

    const bubbleAttHtml = renderToString(
      createElement(BubbleAttachmentsList, {
        attachments: [
          { id: "1", name: "evil.mp3", mime: "audio/mpeg", size: 100, kind: "audio", url: "javascript:alert(1)" },
          { id: "2", name: "ok.mp3", mime: "audio/mpeg", size: 100, kind: "audio", url: "/api/media/ok.mp3" },
        ],
      }),
    );
    expect(bubbleAttHtml).not.toContain("javascript:");
    expect(bubbleAttHtml).toContain("/api/media/ok.mp3");

    const sharedImgHtml = renderToString(
      createElement(SharedImagesGrid, {
        images: [
          "javascript:alert(1)",
          "data:text/html,<script>alert(1)</script>",
          "https://mem.ihasy.com/ok.png",
        ],
        onOpenImage: () => {},
      }),
    );
    expect(sharedImgHtml).not.toContain("javascript:");
    expect(sharedImgHtml).not.toContain("text/html");
    expect(sharedImgHtml).toContain("https://mem.ihasy.com/ok.png");

    const sharedAttHtml = renderToString(
      createElement(SharedAttachmentsList, {
        attachments: [
          { id: "x", name: "bad.pdf", url: "//evil.example/bad.pdf", kind: "document" },
          { id: "y", name: "good.pdf", url: "/api/media/good.pdf", kind: "document" },
        ],
      }),
    );
    expect(sharedAttHtml).not.toContain("evil.example");
    expect(sharedAttHtml).toContain("/api/media/good.pdf?download=1");
  });

  it("hardens OfficeDocViewer download links and MediaBlocks markdown links/images", () => {
    const officeHtml = renderToString(
      createElement(OfficeDocViewer, {
        item: {
          id: "doc-xss",
          url: "javascript:alert(1)",
          title: "deck.pptx",
          type: "presentation",
        },
      }),
    );
    expect(officeHtml).not.toContain("javascript:");
    expect(officeHtml).not.toMatch(/<a\b[^>]*href=/i);

    const ctx: MediaRenderContext = {
      baseDir: null,
      compactMedia: false,
      compactText: false,
      inspectorActions: null,
      m: zhCN.markdown,
    };

    const badMdLink = renderToString(
      createElement(
        "div",
        null,
        renderMarkdownLink(
          { href: "//evil.example/readme.md", children: "readme.md" },
          ctx,
          () => false,
        ),
        renderMarkdownLink(
          { href: "java\tscript:alert(1)/guide.md", children: "guide.md" },
          ctx,
          () => false,
        ),
      ),
    );
    expect(badMdLink).not.toMatch(/<a\b/i);
    expect(badMdLink).not.toContain("evil.example");
    expect(badMdLink).not.toContain("javascript");

    const okMdLink = renderToString(
      createElement(
        "div",
        null,
        renderMarkdownLink(
          { href: "https://mem.ihasy.com/docs/guide.md", children: "guide.md" },
          ctx,
          () => false,
        ),
      ),
    );
    expect(okMdLink).toContain('href="https://mem.ihasy.com/docs/guide.md"');

    const badImg = renderMarkdownImage(
      { src: "data:image/svg+xml,<svg onload=alert(1)>", alt: "x" },
      ctx,
      () => false,
    );
    expect(badImg).toBeNull();
  });

  it("aligns root layout.tsx default SEO description with 17+ AI tools, OAuth 2.1 remote MCP & export preview import", () => {
    const layoutSrc = readFileSync(resolve(__dirname, "../src/app/layout.tsx"), "utf8");
    expect(layoutSrc).not.toContain("14+");
    expect(layoutSrc).toContain("17+");
    for (const token of [
      "Claude Code",
      "Claude Desktop",
      "ChatGPT",
      "Google Gemini",
      "Codex",
      "Antigravity",
      "Cursor",
      "WorkBuddy",
      "Gemini CLI",
      "OAuth 2.1",
      "MCP",
      "预览导入",
    ]) {
      expect(layoutSrc, `layout.tsx description should mention ${token}`).toContain(token);
    }
  });
});
