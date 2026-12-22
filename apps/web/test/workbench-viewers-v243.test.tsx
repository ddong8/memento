// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock("@/lib/plugins-context", () => ({
  usePlugins: () => ({ isPluginReady: () => false, getPlugin: () => null }),
}));

vi.mock("@/lib/native-notify", () => ({
  showInAppToast: vi.fn(),
  triggerHapticFeedback: vi.fn(),
}));

vi.mock("@/components/viewers/MediaInspectorContext", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/components/viewers/MediaInspectorContext")>();
  return {
    ...actual,
    useMediaInspector: () => null,
    useMediaInspectorActions: () => null,
  };
});

vi.mock("@/components/viewers/OfficePreview", () => ({
  OfficePreview: ({ ext }: { ext: string }) => (
    <div data-testid="mock-office-preview">mock office preview: {ext}</div>
  ),
}));

import "../src/lib/i18n/zh-CN";
import { MarkdownDocViewer } from "../src/components/viewers/MarkdownDocViewer";
import { OfficeDocViewer } from "../src/components/viewers/OfficeDocViewer";
import { resolveHighlightLanguage, tokenizeCodeToLines } from "../src/components/viewers/markdown/highlight";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SRC = join(__dirname, "../src");
const readSrc = (rel: string) => readFileSync(join(SRC, rel), "utf8");

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("v1.0.243 Workbench Viewers Polish", () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async () => {}) },
    });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("hides WeChat mobile tab and theme dots when wechatReady=false, shows them when wechatReady=true, and scopes heading scroll to docContainerRef", async () => {
    const mdContent = "# 总体方案\n\n## 架构设计\n\n架构正文内容。\n\n## 核心实现\n\n实现细节说明。";

    // Put an external heading with the exact same text BEFORE the viewer (simulating center chat pane)
    const externalPane = document.createElement("div");
    const externalHeading = document.createElement("h2");
    externalHeading.textContent = "架构设计";
    const externalScrollSpy = vi.fn();
    externalHeading.scrollIntoView = externalScrollSpy;
    externalPane.appendChild(externalHeading);
    document.body.insertBefore(externalPane, host);

    try {
      // 1) wechatReady=false -> clean 1-row toolbar with segmented track, no 真机 tab, no 4 WeChat theme dots
      await act(async () => {
        root!.render(
          <MarkdownDocViewer
            wechatReady={false}
            item={{
              id: "md-1",
              url: "https://mem.ihasy.com/docs/design.md",
              title: "design.md",
              type: "markdown",
              content: mdContent,
            }}
          />,
        );
      });

      expect(host.querySelector(".memento-segmented-track")).not.toBeNull();
      expect(host.querySelectorAll(".memento-segmented-pill").length).toBe(2);
      expect(host.textContent).toContain("排版");
      expect(host.textContent).toContain("润色");
      expect(host.textContent).not.toContain("真机");
      expect(host.textContent).not.toContain("科技蓝");
      expect(host.textContent).not.toContain("墨绿雅致");
      expect(host.textContent).not.toContain("黑白极简");
      expect(host.textContent).not.toContain("中国红韵");
      expect(host.textContent).toMatch(/字 · 约 \d+ 分钟/);
      expect(host.innerHTML).toContain("tabular-nums");

      // Click TOC heading button and verify ONLY the heading inside MarkdownDocViewer is scrolled
      const innerHeadings = Array.from(host.querySelectorAll("h2"));
      const innerArchHeading = innerHeadings.find((h) => h.textContent?.includes("架构设计"));
      expect(innerArchHeading).toBeDefined();
      const innerScrollSpy = vi.fn();
      innerArchHeading!.scrollIntoView = innerScrollSpy;

      const tocButton = Array.from(host.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "架构设计",
      );
      expect(tocButton).toBeDefined();
      await act(async () => {
        tocButton!.click();
      });

      expect(externalScrollSpy).not.toHaveBeenCalled();
      expect(innerScrollSpy).toHaveBeenCalledTimes(1);

      // 2) wechatReady=true -> 真机 tab + 4 WeChat theme dots + 富文本/分发 buttons are rendered
      await act(async () => {
        root!.render(
          <MarkdownDocViewer
            wechatReady={true}
            item={{
              id: "md-1",
              url: "https://mem.ihasy.com/docs/design.md",
              title: "design.md",
              type: "markdown",
              content: mdContent,
            }}
          />,
        );
      });

      expect(host.querySelectorAll(".memento-segmented-pill").length).toBe(3);
      expect(host.textContent).toContain("真机");
      expect(host.querySelector('button[aria-label="科技蓝"]')).not.toBeNull();
      expect(host.querySelector('button[aria-label="墨绿雅致"]')).not.toBeNull();
      expect(host.querySelector('button[aria-label="黑白极简"]')).not.toBeNull();
      expect(host.querySelector('button[aria-label="中国红韵"]')).not.toBeNull();
    } finally {
      externalPane.remove();
    }
  });

  it("tokenizes TypeScript, JSON, and Python into per-line hljs-* tokens and gracefully degrades oversized inputs to null", () => {
    expect(resolveHighlightLanguage("ts")).toBe("typescript");
    expect(resolveHighlightLanguage("tsx")).toBe("typescript");
    expect(resolveHighlightLanguage("jsonl")).toBe("json");
    expect(resolveHighlightLanguage("py")).toBe("python");
    expect(resolveHighlightLanguage("txt")).toBeNull();

    const tsLines = tokenizeCodeToLines("export const count: number = 42;\nfunction greet(name: string) {\n  return `hi ${name}`;\n}", "ts");
    expect(tsLines).not.toBeNull();
    expect(tsLines!.length).toBe(4);
    expect(tsLines![0]!.some((t) => t.className?.includes("hljs-keyword"))).toBe(true);
    expect(tsLines![0]!.some((t) => t.className?.includes("hljs-number") && t.text === "42")).toBe(true);

    const jsonLines = tokenizeCodeToLines('{\n  "ok": true,\n  "count": 3\n}', "json");
    expect(jsonLines).not.toBeNull();
    expect(jsonLines!.length).toBe(4);
    expect(jsonLines![1]!.some((t) => t.className?.includes("hljs-attr"))).toBe(true);

    const pyLines = tokenizeCodeToLines('def run(x):\n    return "ok"\n', "py");
    expect(pyLines).not.toBeNull();
    expect(pyLines![0]!.some((t) => t.className?.includes("hljs-keyword") && t.text === "def")).toBe(true);
    expect(pyLines![1]!.some((t) => t.className?.includes("hljs-string"))).toBe(true);

    // Performance guards: >120k chars or >4000 lines degrade cleanly to null
    expect(tokenizeCodeToLines("a".repeat(120_001), "ts")).toBeNull();
    expect(tokenizeCodeToLines("const a = 1;\n".repeat(4_001), "ts")).toBeNull();
    expect(tokenizeCodeToLines("plain text", "log")).toBeNull();
  });

  it("renders syntax highlighting, line numbers, safe XSS escaping, and in-file search with match-only filtering for .ts files in OfficeDocViewer", async () => {
    const sampleTs = [
      'export const API_NAME = "memento";',
      'const payload = "<img src=x onerror=alert(1)>";',
      "export function greet(user: string): string {",
      "  return `${API_NAME}: ${user}`;",
      "}",
    ].join("\n");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(sampleTs, { status: 200 })),
    );

    await act(async () => {
      root!.render(
        <OfficeDocViewer
          item={{
            id: "ts-1",
            url: "https://mem.ihasy.com/files/sample.ts",
            title: "sample.ts",
            type: "document",
          }}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Preserves compact format + stats + copy contract without duplicating filename
    expect(host.textContent).toContain("TS");
    expect(host.textContent).toContain("5 行");
    expect(host.textContent).toContain("复制内容");
    expect(host.textContent).not.toContain("sample.ts");

    // Syntax highlighting rendered via React spans (no raw HTML injection)
    expect(host.querySelector(".hljs-keyword")).not.toBeNull();
    expect(host.querySelector(".hljs-string")).not.toBeNull();
    expect(host.querySelector("img")).toBeNull();
    expect(host.textContent).toContain("<img src=x onerror=alert(1)>");

    // Line numbers enabled by default for multi-line code, and toggleable cleanly
    const lineNums = Array.from(host.querySelectorAll("[data-line-number]"));
    expect(lineNums.map((n) => n.textContent)).toEqual(["1", "2", "3", "4", "5"]);

    const lineNumBtn = host.querySelector('button[aria-label="隐藏行号"]') as HTMLButtonElement;
    expect(lineNumBtn).not.toBeNull();
    await act(async () => {
      lineNumBtn.click();
    });
    expect(host.querySelectorAll("[data-line-number]").length).toBe(0);

    const showLineNumBtn = host.querySelector('button[aria-label="显示行号"]') as HTMLButtonElement;
    await act(async () => {
      showLineNumBtn.click();
    });
    expect(host.querySelectorAll("[data-line-number]").length).toBe(5);

    // Word wrap toggles between "换行" (whitespace-pre-wrap) and "单行" (whitespace-pre)
    const wrapBtn = host.querySelector('button[aria-label="切换为单行横向滚动"]') as HTMLButtonElement;
    expect(wrapBtn?.textContent?.trim()).toBe("换行");
    await act(async () => {
      wrapBtn.click();
    });
    const unwrappedBtn = host.querySelector('button[aria-label="切换为自动换行"]') as HTMLButtonElement;
    expect(unwrappedBtn?.textContent?.trim()).toBe("单行");
    expect(host.innerHTML).toContain("whitespace-pre");

    // Open in-file search bar
    const findToggle = host.querySelector('button[aria-label="在文件内查找"]') as HTMLButtonElement;
    expect(findToggle).not.toBeNull();
    await act(async () => {
      findToggle.click();
    });

    const findInput = host.querySelector('input[data-compact-filter="1"]') as HTMLInputElement;
    expect(findInput).not.toBeNull();

    // Case-insensitive search for "api_name" matches lines 1 and 4 (2 matches)
    await act(async () => {
      setInputValue(findInput, "api_name");
    });

    expect(host.querySelector('[data-testid="code-find-count"]')?.textContent).toBe("2 处匹配");
    expect(host.querySelectorAll("mark").length).toBe(2);
    expect(host.querySelectorAll("[data-code-line]").length).toBe(5);

    // Toggle "仅看匹配行" -> filters down to only the 2 matching rows (lines 1 and 4)
    const onlyMatchesBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "仅看匹配行",
    );
    expect(onlyMatchesBtn).toBeDefined();
    await act(async () => {
      onlyMatchesBtn!.click();
    });

    const visibleRows = Array.from(host.querySelectorAll("[data-code-line]")).map((el) =>
      el.getAttribute("data-code-line"),
    );
    expect(visibleRows).toEqual(["1", "4"]);
  });

  it("renders shell-free OfficeDocViewer headers with semantic high-contrast tokens and zero light-mode unreadable text-*-300 classes", async () => {
    const cases = [
      { id: "ppt-1", url: "https://mem.ihasy.com/files/deck.pptx", title: "deck.pptx", type: "presentation" as const, ext: "PPTX", label: "演示文稿", token: "--aurora-warn" },
      { id: "xls-1", url: "https://mem.ihasy.com/files/sheet.xlsx", title: "sheet.xlsx", type: "spreadsheet" as const, ext: "XLSX", label: "电子表格", token: "--aurora-success" },
      { id: "doc-1", url: "https://mem.ihasy.com/files/report.docx", title: "report.docx", type: "document" as const, ext: "DOCX", label: "办公文档", token: "--aurora-info" },
    ];

    for (const c of cases) {
      await act(async () => {
        root!.render(
          <OfficeDocViewer
            item={{
              id: c.id,
              url: c.url,
              title: c.title,
              type: c.type,
            }}
          />,
        );
      });

      const html = host.innerHTML;
      expect(host.textContent).toContain(c.ext);
      expect(host.textContent).toContain(c.label);
      expect(host.textContent).toContain("原生视窗");
      expect(host.textContent).toContain("文件详情");
      expect(host.textContent).toContain("全屏放映");
      expect(host.textContent).toContain("横屏");
      expect(host.textContent).toContain("系统应用打开");
      expect(html).toContain("memento-segmented-track");
      expect(html).toContain(c.token);
      expect(html).not.toContain("text-orange-300");
      expect(html).not.toContain("text-emerald-300");
      expect(html).not.toContain("text-blue-300");
      expect(html).not.toContain("bg-black/80");
      expect(html).not.toContain("shadow-2xl");
      expect(html).not.toContain("rounded-2xl");
    }

    // Source-level invariants: zero dangerouslySetInnerHTML, zero transition-all, zero global document.querySelectorAll in MarkdownDocViewer
    const mdSrc = readSrc("components/viewers/MarkdownDocViewer.tsx");
    const officeSrc = readSrc("components/viewers/OfficeDocViewer.tsx");
    expect(mdSrc).not.toContain("transition-all");
    expect(mdSrc).not.toContain("document.querySelectorAll");
    expect(mdSrc).not.toContain("bg-red-500/20");
    expect(mdSrc).not.toContain("text-red-200");
    expect(mdSrc).toContain("bg-[var(--aurora-danger-soft)]");
    expect(mdSrc).toContain("text-[var(--aurora-danger)]");
    expect(officeSrc).not.toContain("transition-all");
    expect(officeSrc).not.toContain("dangerouslySetInnerHTML");
    expect(officeSrc).not.toContain("text-orange-300");
    expect(officeSrc).not.toContain("text-emerald-300");
    expect(officeSrc).not.toContain("text-blue-300");
  });
});
