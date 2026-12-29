// @vitest-environment happy-dom
import fs from "node:fs";
import path from "node:path";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ token: null, loading: false, user: null }),
}));

vi.mock("@/lib/theme-context", () => ({
  useTheme: () => ({ theme: "light", toggleTheme: vi.fn(), skin: "aurora", setSkin: vi.fn() }),
}));

vi.mock("@/lib/api-client", () => ({
  api: {
    getPublicStats: vi.fn(async () => null),
  },
}));

import { I18nContext, type Locale } from "../src/lib/i18n";
import { locales } from "../src/lib/i18n/locales-sync";
import {
  findActiveChapter,
  formatPromoTime,
  PROMO_CHAPTERS,
  PROMO_POSTER_PATH,
  PROMO_VIDEO_CDN_URL,
  PROMO_VIDEO_FALLBACK,
  PROMO_VIDEO_PATH,
  PROMO_VIDEO_SOURCES,
  PromoVideoBlock,
} from "../src/components/landing/PromoVideoBlock";
import { Landing } from "../src/components/landing/Landing";
import { LandingNav } from "../src/components/landing/LandingNav";
import { Hero } from "../src/components/landing/Hero";
import { Footer } from "../src/components/landing/Footer";
import { WorkbenchBlock } from "../src/components/landing/WorkbenchBlock";
import { DesktopBlock } from "../src/components/landing/DesktopBlock";
import { INLINE_VIDEO_ATTRS, appendIosFirstFrameHash } from "../src/lib/video-compat";
import { SUPPORTED_TOOLS, ToolMatrix } from "../src/components/landing/ToolMatrix";
import { BRAND_COLORS } from "../src/components/aurora/BrandMark";
import { TOOL_HUE } from "../src/components/aurora/Icon";
import zhCN from "../src/lib/i18n/zh-CN";
import enUS from "../src/lib/i18n/en-US";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PUBLIC_DIR = path.resolve(__dirname, "../public");

describe("official landing website & promo video showcase", () => {
  let host: HTMLDivElement;
  let root: Root;
  const origFetch = globalThis.fetch;

  const renderWithLocale = async (node: ReactNode, locale: Locale = "zh-CN") => {
    await act(async () => {
      root.render(
        <I18nContext.Provider value={{ locale, t: locales[locale].translations, setLocale: vi.fn() }}>
          {node}
        </I18nContext.Provider>,
      );
    });
  };

  beforeEach(() => {
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ latest_version: "1.0.219", published_at: "2026-12-19T00:00:00Z" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ) as typeof fetch;
    window.HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    window.HTMLMediaElement.prototype.load = vi.fn();

    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it("ships the promo video poster asset and configures valid 10-chapter timeline markers", async () => {
    expect(fs.existsSync(path.join(PUBLIC_DIR, PROMO_POSTER_PATH.replace(/^\//, "")))).toBe(true);
    expect(PROMO_POSTER_PATH.endsWith(".webp")).toBe(true);
    expect(PROMO_VIDEO_CDN_URL).toBe("https://media.ihasy.com/memento-promo-1080p.mp4");
    expect(PROMO_VIDEO_PATH).toBe("/api/media/public/memento-promo-1080p.mp4");
    expect(PROMO_VIDEO_FALLBACK).toBe("https://mem.ihasy.com/api/media/public/memento-promo-1080p.mp4");
    expect(PROMO_VIDEO_SOURCES).toEqual([PROMO_VIDEO_PATH, PROMO_VIDEO_CDN_URL, PROMO_VIDEO_FALLBACK]);

    expect(INLINE_VIDEO_ATTRS["webkit-playsinline"]).toBe("true");
    expect(INLINE_VIDEO_ATTRS["x5-playsinline"]).toBe("true");
    expect(INLINE_VIDEO_ATTRS["x5-video-player-type"]).toBe("h5-page");
    expect(appendIosFirstFrameHash("/api/media/test.mp4")).toBe("/api/media/test.mp4#t=0.001");
    expect(appendIosFirstFrameHash("/api/media/test.mp4#t=5")).toBe("/api/media/test.mp4#t=5");

    // Mount PromoVideoBlock and verify inline attributes + multi-source fallback advancement on error
    await renderWithLocale(<PromoVideoBlock />);
    const video = host.querySelector("video") as HTMLVideoElement | null;
    expect(video).not.toBeNull();
    expect(video!.getAttribute("webkit-playsinline")).toBe("true");
    expect(video!.getAttribute("x5-playsinline")).toBe("true");
    expect(video!.getAttribute("x5-video-player-type")).toBe("h5-page");
    expect(video!.getAttribute("preload")).toBe("none");
    expect(video!.getAttribute("poster")).toBe(PROMO_POSTER_PATH);
    expect(video!.getAttribute("src")).toBe(PROMO_VIDEO_PATH);

    await act(async () => {
      video!.dispatchEvent(new Event("error"));
    });
    expect(video!.getAttribute("src")).toBe(PROMO_VIDEO_CDN_URL);

    await act(async () => {
      video!.dispatchEvent(new Event("error"));
    });
    expect(video!.getAttribute("src")).toBe(PROMO_VIDEO_FALLBACK);

    expect(PROMO_CHAPTERS).toHaveLength(10);
    for (let i = 1; i < PROMO_CHAPTERS.length; i++) {
      expect(PROMO_CHAPTERS[i]!.start).toBeGreaterThan(PROMO_CHAPTERS[i - 1]!.start);
    }
    expect(formatPromoTime(0)).toBe("00:00");
    expect(formatPromoTime(208)).toBe("03:28");
    expect(findActiveChapter(0).id).toBe("s01_intro");
    expect(findActiveChapter(45).id).toBe("s03_ask");
    expect(findActiveChapter(200).id).toBe("s10_outro");
  });

  it("plays synchronously on user click and applies deferred chapter seek once metadata loads under preload='none'", async () => {
    await renderWithLocale(<PromoVideoBlock />);
    const video = host.querySelector("video") as HTMLVideoElement | null;
    expect(video).not.toBeNull();
    expect(video!.getAttribute("preload")).toBe("none");
    expect(video!.readyState).toBe(0);

    const playSpy = vi.mocked(window.HTMLMediaElement.prototype.play);
    playSpy.mockClear();

    // 1) Clicking the main Play CTA while readyState === 0 calls play() synchronously inside the click handler
    const playCta = host.querySelector(`button[aria-label="${zhCN.landing.video_play_cta}"]`) as HTMLButtonElement | null;
    expect(playCta).not.toBeNull();
    await act(async () => {
      playCta!.click();
    });
    expect(playSpy).toHaveBeenCalledTimes(1);
    expect(video!.controls).toBe(true);

    // 2) Clicking a chapter while readyState === 0 calls play() synchronously and defers seeking until loadedmetadata
    const targetChapter = PROMO_CHAPTERS[2]!;
    const chapterButtons = Array.from(host.querySelectorAll("button")).filter((btn) =>
      btn.textContent?.includes(targetChapter.zhTitle),
    );
    expect(chapterButtons).toHaveLength(1);

    await act(async () => {
      chapterButtons[0]!.click();
    });
    expect(playSpy).toHaveBeenCalledTimes(2);
    expect(video!.controls).toBe(true);

    // Once metadata loads, pendingSeekRef applies the chapter timestamp
    await act(async () => {
      video!.dispatchEvent(new Event("loadedmetadata"));
    });
    expect(video!.currentTime).toBe(targetChapter.start);

    // 3) If loadedmetadata seek throws, onCanPlay still applies the deferred chapter seek
    const nextChapter = PROMO_CHAPTERS[4]!;
    const nextButtons = Array.from(host.querySelectorAll("button")).filter((btn) =>
      btn.textContent?.includes(nextChapter.zhTitle),
    );
    expect(nextButtons).toHaveLength(1);

    let storedTime = video!.currentTime;
    let shouldThrowOnSeek = true;
    Object.defineProperty(video!, "currentTime", {
      configurable: true,
      get: () => storedTime,
      set: (val: number) => {
        if (shouldThrowOnSeek) {
          throw new DOMException("Not ready to seek", "InvalidStateError");
        }
        storedTime = val;
      },
    });

    await act(async () => {
      nextButtons[0]!.click();
    });
    expect(playSpy).toHaveBeenCalledTimes(3);

    await act(async () => {
      video!.dispatchEvent(new Event("loadedmetadata"));
    });
    expect(storedTime).toBe(targetChapter.start);

    shouldThrowOnSeek = false;
    await act(async () => {
      video!.dispatchEvent(new Event("canplay"));
    });
    expect(storedTime).toBe(nextChapter.start);
  });

  it("mounts PromoVideoBlock in Landing and links to #video from LandingNav, Hero, and Footer", async () => {
    await renderWithLocale(<Landing />);
    expect(host.querySelector("#video")).not.toBeNull();
    expect(host.querySelector("#video video")).not.toBeNull();

    await renderWithLocale(<LandingNav />);
    expect(host.querySelector('a[href="#video"]')).not.toBeNull();

    await renderWithLocale(<Hero />);
    expect(host.querySelector('a[href="#video"]')).not.toBeNull();

    await renderWithLocale(<Footer />);
    expect(host.querySelector('a[href="#video"]')).not.toBeNull();
  });

  it("fixes the broken /docs footer link and localizes footer links cleanly", async () => {
    await renderWithLocale(<Footer />, "en-US");
    expect(host.querySelector('a[href="/docs"]')).toBeNull();
    expect(host.querySelector('a[href="https://github.com/ddong8/memento#readme"]')).not.toBeNull();
    expect(host.querySelector('a[href="/privacy"]')?.textContent).toBe(enUS.landing.footer_privacy);
    expect(host.querySelector('a[href="/support"]')?.textContent).toBe(enUS.landing.footer_support);
    expect(host.textContent).not.toContain("隐私政策");
    expect(host.textContent).not.toContain("技术支持");

    await renderWithLocale(<Footer />, "zh-CN");
    expect(host.querySelector('a[href="/privacy"]')?.textContent).toBe(zhCN.landing.footer_privacy);
    expect(host.querySelector('a[href="/support"]')?.textContent).toBe(zhCN.landing.footer_support);
  });

  it("lists all 14+ supported tools including built-in ACP agents with matching BrandMark & TOOL_HUE entries", async () => {
    expect(SUPPORTED_TOOLS.length).toBeGreaterThanOrEqual(17);
    const ids = SUPPORTED_TOOLS.map((item) => item.id);
    for (const required of [
      "claude_code",
      "antigravity",
      "codex",
      "workbuddy",
      "claude_desktop",
      "chatgpt",
      "gemini_app",
      "gemini",
      "opencode",
      "kiro",
      "copilot",
      "cursor",
      "obsidian",
    ]) {
      expect(ids).toContain(required);
      expect(BRAND_COLORS[required], `BrandMark missing ${required}`).toBeTruthy();
      expect(TOOL_HUE[required], `TOOL_HUE missing ${required}`).toBeTruthy();
    }
    for (const tool of SUPPORTED_TOOLS) {
      expect(BRAND_COLORS[tool.id], `BrandMark missing ${tool.id}`).toBeTruthy();
      expect(TOOL_HUE[tool.id], `TOOL_HUE missing ${tool.id}`).toBeTruthy();
      expect(tool.zhContent.trim().length).toBeGreaterThan(0);
      expect(tool.enContent.trim().length).toBeGreaterThan(0);
    }

    expect(SUPPORTED_TOOLS.filter((item) => item.tier === "flagship")).toHaveLength(4);
    expect(SUPPORTED_TOOLS.filter((item) => item.tier === "desktop_cloud")).toHaveLength(3);
    expect(SUPPORTED_TOOLS.filter((item) => item.tier === "ecosystem")).toHaveLength(10);

    await renderWithLocale(<ToolMatrix />, "zh-CN");
    expect(host.textContent).toContain("Claude Desktop");
    expect(host.textContent).toContain("ChatGPT");
    expect(host.textContent).toContain("Google Gemini");
    expect(host.textContent).toContain(zhCN.landing.tools_cloud_strip);
  });

  it("fully localizes Hero and WorkbenchBlock and removes obsolete 90-degree immersive phrasing", async () => {
    await renderWithLocale(<Hero />, "en-US");
    expect(host.textContent).toContain("3D Memory Graph");
    expect(host.textContent).toContain("Remote MCP & Import");
    await renderWithLocale(<Hero />, "zh-CN");
    expect(host.textContent).toContain("3D 认知图谱");
    expect(host.textContent).toContain("远程 MCP 与导入");

    await renderWithLocale(<WorkbenchBlock />, "en-US");
    expect(host.textContent).toContain(enUS.landing.workbench_tab_code);
    expect(host.textContent).not.toContain("90° 横屏");
    expect(host.innerHTML).not.toContain("var(--aurora-primary-grad)");

    const fetchSpy = vi.mocked(globalThis.fetch);
    fetchSpy.mockClear();
    await renderWithLocale(<DesktopBlock />, "zh-CN");
    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining("/api/system/update/check"),
      expect.anything(),
    );
    expect(host.textContent).toContain("v1.0.219");

    // Preserve standalone-first copy invariants in both locales
    expect(zhCN.landing.desktop_title).toContain("默认单机模式");
    expect(enUS.landing.desktop_title).toContain("Standalone by Default");
    expect(zhCN.landing.f7_desc).not.toContain("90° 横屏");
    expect(enUS.landing.f7_desc).not.toContain("90° landscape");
  });

  it("ships authentic WebP product showcase assets and keeps public navbar free of internal SkinPicker", async () => {
    const requiredShots = [
      "landing/shot-memory.webp",
      "landing/shot-skills.webp",
      "landing/shot-persona.webp",
      "landing/shot-devices.webp",
      "landing/shot-remote-mcp.webp",
      "landing/shot-health.webp",
      "landing/shot-mobile-persona.webp",
    ];
    for (const rel of requiredShots) {
      expect(fs.existsSync(path.join(PUBLIC_DIR, rel)), `Missing showcase asset ${rel}`).toBe(true);
    }
    await renderWithLocale(<LandingNav />, "zh-CN");
    expect(host.textContent).not.toContain("界面风格");
    expect(host.querySelector('[aria-label*="风格"], [aria-label*="Skin"]')).toBeNull();
  });
});
