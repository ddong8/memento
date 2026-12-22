// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MementoMark } from "../src/components/aurora/MementoMark";
import { BrandMark } from "../src/components/aurora/BrandMark";
import MarkdownViewer, { normalizeMarkdownContent } from "../src/components/viewers/MarkdownViewer";
import { WeChatPublishModal } from "../src/components/viewers/WeChatPublishModal";
import { __resetMobileOverlayForTest, useMobileOverlay } from "../src/lib/mobile-overlay";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SRC = join(__dirname, "../src");

function readSrc(rel: string): string {
  return readFileSync(join(SRC, rel), "utf8");
}

function relativeLuminance(hex: string): number {
  const clean = hex.trim().replace(/^#/, "");
  const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean;
  const [r, g, b] = [0, 2, 4].map((offset) => {
    const channel = parseInt(full.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(hexA: string, hexB: string): number {
  const la = relativeLuminance(hexA);
  const lb = relativeLuminance(hexB);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function extractSkinBlock(css: string, selector: string): string {
  const idx = css.indexOf(selector);
  expect(idx, `missing CSS block for ${selector}`).toBeGreaterThanOrEqual(0);
  const open = css.indexOf("{", idx);
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}") {
      depth--;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  throw new Error(`unclosed CSS block for ${selector}`);
}

function readHexVar(block: string, varName: string): string {
  const match = block.match(new RegExp(`${varName}\\s*:\\s*(#[0-9a-fA-F]{3,6})`));
  expect(match, `missing hex token ${varName}`).not.toBeNull();
  return match![1]!;
}

describe("Memento v1.0.236 design system, skins & prose invariants", () => {
  it("wraps .prose in @layer components, uses overflow-x: clip, preserves KaTeX, and fixes mobile typography & zoom exclusions", () => {
    const css = readSrc("app/globals.css");

    expect(css).toContain("@custom-variant dark");
    expect(css).toContain('[data-theme="dark"]');
    expect(css).toContain("--breakpoint-xs:");
    expect(css).toContain("overflow-x: clip;");
    expect(css).not.toMatch(/html,\s*\n\s*body\s*\{[^}]*overflow-x:\s*hidden/);
    expect(css).toMatch(/body\s*\{[^}]*letter-spacing:\s*0;/);

    // .prose & .prose-compact wrapped inside @layer components with unified 14px base
    expect(css).toMatch(/@layer components\s*\{\s*\.prose\s*\{\s*color:\s*var\(--aurora-fg1\);\s*font-size:\s*14px;\s*line-height:\s*1\.65;/);
    expect(css).toContain(".prose .katex-display");
    expect(css).toContain("pre:not([data-codeblock-pre])");
    expect(css).toContain("pre[data-codeblock-pre]");

    // Mobile heading hierarchy differentiated (no flat 1.05em override)
    expect(css).not.toContain(".prose :is(h1, h2, h3, h4)");
    expect(css).toContain(".prose h1 { margin: 0.7rem 0 0.3rem; font-size: 18px;");
    expect(css).toContain(".prose h2 { margin: 0.6rem 0 0.25rem; font-size: 16px;");
    expect(css).toContain(".prose h3 { margin: 0.5rem 0 0.2rem; font-size: 15px;");
    expect(css).toContain(".prose h4 { margin: 0.45rem 0 0.2rem; font-size: 14px;");

    // Mobile Aurora Dark surface aligns with #242426 status bar
    expect(css).not.toContain("rgba(21, 19, 31, 0.94)");
    expect(css).toContain("rgba(36, 36, 38, 0.94)");

    // Mobile iOS zoom 16px rule excludes compact Ask footer controls
    expect(css).toContain(".ask-footer-extras");
    expect(css).toContain("[data-compact-input]");
    expect(css).toContain("[data-compact-filter]");
    expect(css).toMatch(/:not\([^)]*\.ask-footer-extras[^)]*\[data-compact-input\][^)]*\[data-compact-filter\][^)]*\)\s*\{\s*font-size:\s*16px\s*!important;/);

    // Light & dark hljs syntax themes defined in globals.css
    expect(css).toContain('html[data-theme="light"] .hljs-keyword');
    expect(css).toContain('html[data-theme="dark"] .hljs-keyword');
  });

  it("enforces WCAG AA >= 4.5:1 contrast for fg4, primary buttons, and code blocks across all 3 skins x Light/Dark", () => {
    const css = readSrc("app/globals.css");
    const skins = [
      { name: "Aurora Light", selector: ':root,\n:root[data-skin="aurora"][data-theme="light"]' },
      { name: "Aurora Dark", selector: ':root[data-skin="aurora"][data-theme="dark"]' },
      { name: "Arc Light", selector: ':root[data-skin="arc"][data-theme="light"]' },
      { name: "Arc Dark", selector: ':root[data-skin="arc"][data-theme="dark"]' },
      { name: "Baseline Light", selector: ':root[data-skin="baseline"][data-theme="light"]' },
      { name: "Baseline Dark", selector: ':root[data-skin="baseline"][data-theme="dark"]' },
    ];

    for (const skin of skins) {
      const block = extractSkinBlock(css, skin.selector);
      const bg = readHexVar(block, "--aurora-bg");
      const bgGrouped = readHexVar(block, "--aurora-bg-grouped");
      const surface = readHexVar(block, "--aurora-surface-solid");
      const fg4 = readHexVar(block, "--aurora-fg4");
      const primary = readHexVar(block, "--aurora-primary-grad");
      const codeBg = readHexVar(block, "--aurora-code-bg");
      const codeFg = readHexVar(block, "--aurora-code-fg");

      expect(contrastRatio(fg4, surface), `${skin.name} fg4 vs surface`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(fg4, bg), `${skin.name} fg4 vs bg`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(fg4, bgGrouped), `${skin.name} fg4 vs bg-grouped`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(primary, "#FFFFFF"), `${skin.name} primary btn vs #FFFFFF`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(codeFg, codeBg), `${skin.name} codeFg vs codeBg`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("renders MementoMark with official App Icon gradient parity and BrandMark antigravity with zero <feGaussianBlur>", () => {
    const accentHtml = renderToString(createElement(MementoMark, { size: 32, tone: "accent" }));
    const monoHtml = renderToString(createElement(MementoMark, { size: 24, tone: "mono" }));
    expect(accentHtml).toContain("linearGradient");
    expect(accentHtml).toContain("#7C3AED");
    expect(accentHtml).toContain("#EC4899");
    expect(accentHtml).toContain("#06B6D4");
    expect(accentHtml).toContain("url(#memento-mark-");
    expect(monoHtml).not.toContain("linearGradient");

    const agHtml = renderToString(createElement(BrandMark, { id: "antigravity", size: 16, colored: true }));
    expect(agHtml).not.toContain("feGaussianBlur");
    expect(agHtml).not.toContain("<filter");
    expect(agHtml).toContain("clipPath");
  });

  it("eliminates dark-mode traps and legacy raw colors in viewers and Landing.module.css", () => {
    const officeSrc = readSrc("components/viewers/OfficePreview.tsx");
    expect(officeSrc).not.toContain("bg-neutral-100");
    expect(officeSrc).not.toContain("text-neutral-900");
    expect(officeSrc).not.toContain("bg-neutral-800/60");
    expect(officeSrc).toContain('backgroundColor: "#FFFFFF", color: "#141824"');

    const configSrc = readSrc("components/viewers/ConfigViewer.tsx");
    expect(configSrc).not.toContain("bg-[#1e1e1e]");
    expect(configSrc).not.toContain("github-dark.min.css");
    expect(configSrc).toContain("var(--aurora-code-bg)");
    expect(configSrc).toContain("var(--aurora-code-fg)");

    const sanitizeSrc = readSrc("components/viewers/markdown/sanitize.ts");
    expect(sanitizeSrc).not.toContain("github-dark.min.css");

    const docViewerSrc = readSrc("components/viewers/MarkdownDocViewer.tsx");
    expect(docViewerSrc).not.toMatch(/\bslate-\d+/);
    expect(docViewerSrc).toContain("stripBoldMarkers={false}");

    const mermaidSrc = readSrc("components/viewers/MermaidBlock.tsx");
    expect(mermaidSrc).toContain("getComputedStyle");
    expect(mermaidSrc).not.toContain("#111827");
    expect(mermaidSrc).not.toContain("#9CA3AF");
    expect(mermaidSrc).not.toContain("#F3F4F6");

    const inspectorSrc = readSrc("components/viewers/MediaInspectorPanel.tsx");
    expect(inspectorSrc).toContain("<Skeleton");
    expect(inspectorSrc).toContain("memento-touch-target");
    expect(inspectorSrc).not.toMatch(/>\s*\.\.\.\s*</);

    const landingCss = readSrc("components/landing/Landing.module.css");
    expect(landingCss).toContain("--accent: #0066CC;");
    expect(landingCss).toContain("--accent: #70BCFF;");
    expect(landingCss).not.toContain("#6641dc");

    for (const rel of [
      "components/viewers/video/VideoControlsBar.tsx",
      "components/viewers/VideoMobileMoreMenu.tsx",
      "components/viewers/VideoTranscriptPanel.tsx",
    ]) {
      const src = readSrc(rel);
      expect(src, rel).not.toContain("bg-gray-950/95");
      expect(src, rel).toContain("rgba(15,18,28,0.94)");
    }

    const convSrc = readSrc("components/viewers/ConversationViewer.tsx");
    expect(convSrc).not.toContain("fontSize: 13.5");
  });

  it("supports stripBoldMarkers option in normalizeMarkdownContent & MarkdownViewer and renders diff lines with tinting", () => {
    const sample = "这是 **重要结论** 与普通文本";
    const stripped = normalizeMarkdownContent(sample);
    expect(stripped.content).toBe("这是 重要结论 与普通文本");

    const preserved = normalizeMarkdownContent(sample, { stripBoldMarkers: false });
    expect(preserved.content).toBe("这是 **重要结论** 与普通文本");

    const defaultHtml = renderToString(createElement(MarkdownViewer, { content: sample }));
    expect(defaultHtml).not.toContain("<strong>重要结论</strong>");
    expect(defaultHtml).toContain("重要结论");

    const docHtml = renderToString(createElement(MarkdownViewer, { content: sample, stripBoldMarkers: false }));
    expect(docHtml).toContain("<strong>重要结论</strong>");

    const diffMd = "```diff\n@@ -1,2 +1,2 @@\n-old line\n+new line\n context\n```";
    const diffHtml = renderToString(createElement(MarkdownViewer, { content: diffMd }));
    expect(diffHtml).toContain('data-codeblock-pre="1"');
    expect(diffHtml).toContain("code-diff-line-add");
    expect(diffHtml).toContain("code-diff-line-del");
    expect(diffHtml).toContain("code-diff-line-hunk");
  });
});

describe("useMobileOverlay ref-counting & sheet overlay wiring", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    __resetMobileOverlayForTest();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    __resetMobileOverlayForTest();
  });

  function OverlayProbe({ active, bg }: { active: boolean; bg?: string }) {
    useMobileOverlay(active, bg ? { bg } : undefined);
    return null;
  }

  it("toggles data-overlay and data-overlay-bg with ref-counting across stacked overlays", async () => {
    expect(document.documentElement.getAttribute("data-overlay")).toBeNull();

    await act(async () => {
      root.render(
        <>
          <OverlayProbe active={true} bg="#111111" />
          <OverlayProbe active={false} bg="#000000" />
        </>,
      );
    });
    expect(document.documentElement.getAttribute("data-overlay")).toBe("1");
    expect(document.documentElement.getAttribute("data-overlay-bg")).toBe("#111111");

    // Stack second overlay on top
    await act(async () => {
      root.render(
        <>
          <OverlayProbe active={true} bg="#111111" />
          <OverlayProbe active={true} bg="#000000" />
        </>,
      );
    });
    expect(document.documentElement.getAttribute("data-overlay")).toBe("1");
    expect(document.documentElement.getAttribute("data-overlay-bg")).toBe("#000000");

    // Close top overlay -> falls back cleanly to first overlay
    await act(async () => {
      root.render(
        <>
          <OverlayProbe active={true} bg="#111111" />
          <OverlayProbe active={false} bg="#000000" />
        </>,
      );
    });
    expect(document.documentElement.getAttribute("data-overlay")).toBe("1");
    expect(document.documentElement.getAttribute("data-overlay-bg")).toBe("#111111");

    // Close all overlays -> attributes cleanly removed
    await act(async () => {
      root.render(
        <>
          <OverlayProbe active={false} bg="#111111" />
          <OverlayProbe active={false} bg="#000000" />
        </>,
      );
    });
    expect(document.documentElement.getAttribute("data-overlay")).toBeNull();
    expect(document.documentElement.getAttribute("data-overlay-bg")).toBeNull();
  });

  it("wires WeChatPublishModal with .memento-sheet-viewport and useMobileOverlay", async () => {
    await act(async () => {
      root.render(
        <WeChatPublishModal
          isOpen={true}
          onClose={() => {}}
          markdown="# 测试文章\n\n正文内容"
        />,
      );
    });
    expect(document.documentElement.getAttribute("data-overlay")).toBe("1");
    expect(document.body.querySelector(".memento-sheet-viewport")).not.toBeNull();
    expect(document.body.querySelector("[data-sheet-panel]")).not.toBeNull();

    await act(async () => {
      root.render(
        <WeChatPublishModal
          isOpen={false}
          onClose={() => {}}
          markdown="# 测试文章\n\n正文内容"
        />,
      );
    });
    expect(document.documentElement.getAttribute("data-overlay")).toBeNull();
  });
});
