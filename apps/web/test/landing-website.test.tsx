import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  findActiveChapter,
  formatPromoTime,
  PROMO_CHAPTERS,
  PROMO_POSTER_PATH,
  PROMO_VIDEO_CDN_URL,
  PROMO_VIDEO_FALLBACK,
  PROMO_VIDEO_PATH,
  PROMO_VIDEO_SOURCES,
} from "../src/components/landing/PromoVideoBlock";
import { INLINE_VIDEO_ATTRS, appendIosFirstFrameHash } from "../src/lib/video-compat";
import { SUPPORTED_TOOLS } from "../src/components/landing/ToolMatrix";
import { BRAND_COLORS } from "../src/components/aurora/BrandMark";
import { TOOL_HUE } from "../src/components/aurora/Icon";
import zhCN from "../src/lib/i18n/zh-CN";
import enUS from "../src/lib/i18n/en-US";

const LANDING_DIR = path.resolve(__dirname, "../src/components/landing");
const PUBLIC_DIR = path.resolve(__dirname, "../public");

describe("official landing website & promo video showcase", () => {
  it("ships the promo video poster asset and configures valid 10-chapter timeline markers", () => {
    expect(fs.existsSync(path.join(PUBLIC_DIR, PROMO_POSTER_PATH.replace(/^\//, "")))).toBe(true);
    expect(PROMO_POSTER_PATH.endsWith(".jpg")).toBe(true);
    expect(PROMO_VIDEO_CDN_URL).toBe("https://media.ihasy.com/memento-promo-1080p.mp4");
    expect(PROMO_VIDEO_PATH).toBe("/api/media/public/memento-promo-1080p.mp4");
    expect(PROMO_VIDEO_FALLBACK).toBe("https://mem.ihasy.com/api/media/public/memento-promo-1080p.mp4");
    expect(PROMO_VIDEO_SOURCES).toEqual([PROMO_VIDEO_PATH, PROMO_VIDEO_CDN_URL, PROMO_VIDEO_FALLBACK]);

    // Ensure WeChat iOS/Android & Safari inline playback attributes and fallback logic are wired
    const blockSrc = fs.readFileSync(path.join(LANDING_DIR, "PromoVideoBlock.tsx"), "utf8");
    expect(blockSrc).toContain("INLINE_VIDEO_ATTRS");
    expect(blockSrc).toContain("applyInlineVideoAttributes");
    expect(blockSrc).toContain("tryWeixinBridgePlay");
    expect(blockSrc).toContain("advanceSource");
    expect(INLINE_VIDEO_ATTRS["webkit-playsinline"]).toBe("true");
    expect(INLINE_VIDEO_ATTRS["x5-playsinline"]).toBe("true");
    expect(INLINE_VIDEO_ATTRS["x5-video-player-type"]).toBe("h5-page");
    expect(appendIosFirstFrameHash("/api/media/test.mp4")).toBe("/api/media/test.mp4#t=0.001");
    expect(appendIosFirstFrameHash("/api/media/test.mp4#t=5")).toBe("/api/media/test.mp4#t=5");

    expect(PROMO_CHAPTERS).toHaveLength(10);

    // Chapter timestamps must be strictly increasing from 0
    for (let i = 1; i < PROMO_CHAPTERS.length; i++) {
      expect(PROMO_CHAPTERS[i]!.start).toBeGreaterThan(PROMO_CHAPTERS[i - 1]!.start);
    }
    expect(formatPromoTime(0)).toBe("00:00");
    expect(formatPromoTime(208)).toBe("03:28");
    expect(findActiveChapter(0).id).toBe("s01_intro");
    expect(findActiveChapter(45).id).toBe("s03_ask");
    expect(findActiveChapter(200).id).toBe("s10_outro");
  });

  it("mounts PromoVideoBlock in Landing and links to #video from LandingNav, Hero, and Footer", () => {
    const landing = fs.readFileSync(path.join(LANDING_DIR, "Landing.tsx"), "utf8");
    const nav = fs.readFileSync(path.join(LANDING_DIR, "LandingNav.tsx"), "utf8");
    const hero = fs.readFileSync(path.join(LANDING_DIR, "Hero.tsx"), "utf8");
    const footer = fs.readFileSync(path.join(LANDING_DIR, "Footer.tsx"), "utf8");

    expect(landing).toContain("<PromoVideoBlock />");
    expect(nav).toContain('href="#video"');
    expect(hero).toContain('href="#video"');
    expect(footer).toContain('href="#video"');
  });

  it("fixes the broken /docs footer link and localizes footer links cleanly", () => {
    const footer = fs.readFileSync(path.join(LANDING_DIR, "Footer.tsx"), "utf8");
    expect(footer).not.toContain('href="/docs"');
    expect(footer).toContain("https://github.com/ddong8/memento#readme");
    expect(footer).toContain("t.landing.footer_privacy");
    expect(footer).toContain("t.landing.footer_support");
    expect(footer).not.toContain(">隐私政策<");
    expect(footer).not.toContain(">技术支持<");
  });

  it("lists all 14+ supported tools including built-in ACP agents with matching BrandMark & TOOL_HUE entries", () => {
    expect(SUPPORTED_TOOLS.length).toBeGreaterThanOrEqual(14);
    const ids = SUPPORTED_TOOLS.map((item) => item.id);
    for (const required of ["claude_code", "antigravity", "codex", "workbuddy", "gemini", "opencode", "kiro", "copilot", "cursor", "obsidian"]) {
      expect(ids).toContain(required);
      expect(BRAND_COLORS[required], `BrandMark missing ${required}`).toBeTruthy();
      expect(TOOL_HUE[required], `TOOL_HUE missing ${required}`).toBeTruthy();
    }
    for (const tool of SUPPORTED_TOOLS) {
      expect(tool.zhContent.trim().length).toBeGreaterThan(0);
      expect(tool.enContent.trim().length).toBeGreaterThan(0);
    }
  });

  it("fully localizes Hero and WorkbenchBlock and removes obsolete 90-degree immersive phrasing", () => {
    const hero = fs.readFileSync(path.join(LANDING_DIR, "Hero.tsx"), "utf8");
    const workbench = fs.readFileSync(path.join(LANDING_DIR, "WorkbenchBlock.tsx"), "utf8");
    const desktop = fs.readFileSync(path.join(LANDING_DIR, "DesktopBlock.tsx"), "utf8");

    expect(hero).toContain("SCENARIOS_BY_LOCALE");
    expect(hero).toContain('"en-US"');
    expect(workbench).toContain("workbench_tab_code");
    expect(workbench).not.toContain("90° 横屏");
    expect(workbench).not.toContain("var(--aurora-primary-grad)");
    expect(desktop).toContain("/api/system/update/check");

    // Preserve standalone-first copy invariants in both locales
    expect(zhCN.landing.desktop_title).toContain("默认单机模式");
    expect(enUS.landing.desktop_title).toContain("Standalone by Default");
    expect(zhCN.landing.f7_desc).not.toContain("90° 横屏");
    expect(enUS.landing.f7_desc).not.toContain("90° landscape");
  });

  it("ships authentic WebP product showcase assets and keeps public navbar free of internal SkinPicker", () => {
    const requiredShots = [
      "landing/shot-memory.webp",
      "landing/shot-skills.webp",
      "landing/shot-persona.webp",
      "landing/shot-devices.webp",
      "landing/shot-health.webp",
      "landing/shot-mobile-persona.webp",
    ];
    for (const rel of requiredShots) {
      expect(fs.existsSync(path.join(PUBLIC_DIR, rel)), `Missing showcase asset ${rel}`).toBe(true);
    }
    const nav = fs.readFileSync(path.join(LANDING_DIR, "LandingNav.tsx"), "utf8");
    expect(nav).not.toContain("SkinPicker");
  });
});
