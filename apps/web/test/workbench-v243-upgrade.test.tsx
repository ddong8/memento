// @vitest-environment happy-dom
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MediaItem } from "../src/components/viewers/MediaInspectorContext";
import {
  clampInspectorWidth,
  defaultInspectorWidth,
  SIDEBAR_EXPANDED_WIDTH,
} from "../src/lib/ask/layout-budget";

const { mockInspectorState } = vi.hoisted(() => ({
  mockInspectorState: {
    current: {
      isOpen: true,
      activeMedia: null as MediaItem | null,
      mediaList: [] as MediaItem[],
      refreshKey: 0,
      closeInspector: vi.fn(),
      toggleInspector: vi.fn(),
      selectIndex: vi.fn(),
      nextMedia: vi.fn(),
      prevMedia: vi.fn(),
      refreshActiveMedia: vi.fn(),
      openMediaByUrl: vi.fn(),
    },
  },
}));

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

vi.mock("@/lib/sidebar-context", () => ({
  useSidebar: () => ({ collapsed: false, toggleCollapsed: vi.fn(), setYielded: vi.fn() }),
}));

vi.mock("@/lib/native-notify", () => ({
  showInAppToast: vi.fn(),
  triggerHapticFeedback: vi.fn(),
}));

vi.mock("@/components/viewers/MarkdownDocViewer", () => ({
  MarkdownDocViewer: () => <div data-testid="mock-md-viewer">markdown</div>,
}));

vi.mock("@/components/viewers/OfficeDocViewer", () => ({
  OfficeDocViewer: () => <div data-testid="mock-office-viewer">office</div>,
}));

vi.mock("@/components/viewers/VideoPlayer", () => ({
  VideoPlayer: () => <div data-testid="mock-video-player">video</div>,
}));

vi.mock("@/components/viewers/AudioPlayer", () => ({
  AudioPlayer: () => <div data-testid="mock-audio-player">audio</div>,
}));

vi.mock("@/components/viewers/MediaPreview", () => ({
  MediaAttachmentCard: () => <div data-testid="mock-attachment-card">attachment</div>,
}));

vi.mock("@/components/viewers/ImagePreview", () => ({
  ImagePreview: () => <div data-testid="mock-image-preview">image</div>,
}));

vi.mock("@/components/viewers/MediaInspectorContext", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/components/viewers/MediaInspectorContext")>();
  return {
    ...actual,
    useMediaInspector: () => mockInspectorState.current,
  };
});

import {
  getArtifactFilterBucket,
  INSPECTOR_WIDTH_STORAGE_KEY,
  MediaInspectorPanel,
} from "../src/components/viewers/MediaInspectorPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function buildSampleArtifacts(): MediaItem[] {
  return [
    { id: "doc-1", url: "/Users/demo/ARCHITECTURE.md", title: "ARCHITECTURE.md", type: "markdown" },
    { id: "doc-2", url: "/Users/demo/report.pdf", title: "report.pdf", type: "pdf" },
    { id: "doc-3", url: "/Users/demo/roadmap.pptx", title: "roadmap.pptx", type: "presentation" },
    { id: "doc-4", url: "/Users/demo/metrics.xlsx", title: "metrics.xlsx", type: "spreadsheet" },
    { id: "img-1", url: "/Users/demo/hero-banner.png", title: "hero-banner.png", type: "image" },
    { id: "img-2", url: "/Users/demo/diagram.webp", title: "diagram.webp", type: "image" },
    { id: "vid-1", url: "/Users/demo/demo-reel.mp4", title: "demo-reel.mp4", type: "video" },
    { id: "log-1", url: "/tmp/memento/task-9981.log", title: "task-9981.log", type: "document" },
    { id: "log-2", url: "/tmp/stdout.txt", title: "stdout.txt", type: "document" },
  ];
}

function setNativeInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("Workbench v1.0.243 shell & large artifact list upgrade", () => {
  let host: HTMLDivElement;
  let root: Root | null = null;
  let storageMap: Map<string, string>;

  beforeEach(() => {
    storageMap = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storageMap.get(key) ?? null,
      setItem: (key: string, value: string) => void storageMap.set(key, String(value)),
      removeItem: (key: string) => void storageMap.delete(key),
      clear: () => storageMap.clear(),
    });
    Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true });
    const items = buildSampleArtifacts();
    mockInspectorState.current = {
      isOpen: true,
      activeMedia: items[0]!,
      mediaList: items,
      refreshKey: 0,
      closeInspector: vi.fn(),
      toggleInspector: vi.fn(),
      selectIndex: vi.fn(),
      nextMedia: vi.fn(),
      prevMedia: vi.fn(),
      refreshActiveMedia: vi.fn(),
      openMediaByUrl: vi.fn(),
    };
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

  it("classifies artifacts accurately with getArtifactFilterBucket", () => {
    expect(
      getArtifactFilterBucket({ id: "1", url: "/Users/demo/README.md", title: "README.md", type: "markdown" }),
    ).toBe("doc");
    expect(
      getArtifactFilterBucket({ id: "2", url: "/Users/demo/spec.pdf", title: "spec.pdf", type: "pdf" }),
    ).toBe("doc");
    expect(
      getArtifactFilterBucket({ id: "3", url: "/Users/demo/deck.pptx", title: "deck.pptx", type: "presentation" }),
    ).toBe("doc");
    expect(
      getArtifactFilterBucket({ id: "4", url: "/Users/demo/data.xlsx", title: "data.xlsx", type: "spreadsheet" }),
    ).toBe("doc");
    expect(
      getArtifactFilterBucket({ id: "5", url: "/Users/demo/notes.docx", title: "notes.docx", type: "document" }),
    ).toBe("doc");
    expect(
      getArtifactFilterBucket({ id: "6", url: "/Users/demo/shot.png", title: "shot.png", type: "image" }),
    ).toBe("image");
    expect(
      getArtifactFilterBucket({ id: "7", url: "/Users/demo/clip.mp4", title: "clip.mp4", type: "video" }),
    ).toBe("media");
    expect(
      getArtifactFilterBucket({ id: "8", url: "/Users/demo/voice.mp3", title: "voice.mp3", type: "audio" }),
    ).toBe("media");
    expect(
      getArtifactFilterBucket({ id: "9", url: "/tmp/task-100.log", title: "task-100.log", type: "document" }),
    ).toBe("log");
    expect(
      getArtifactFilterBucket({ id: "10", url: "/tmp/output.txt", title: "output.txt", type: "document" }),
    ).toBe("log");
  });

  it("restores saved inspector width clamped to viewport, persists drag resize, and resets on resizer double-click", async () => {
    // Saved width beyond viewport budget (1440 - 240 - 480 = 720) must be clamped safely on mount
    storageMap.set(INSPECTOR_WIDTH_STORAGE_KEY, "950");

    await act(async () => {
      root!.render(<MediaInspectorPanel />);
    });

    const aside = host.querySelector("aside") as HTMLElement;
    expect(aside.style.getPropertyValue("--panel-dock-width")).toBe("720px");

    // Drag left edge rightward by 120px -> width shrinks from 720px to 600px and persists to localStorage
    const resizer = host.querySelector('[data-inspector-resizer="true"]') as HTMLElement;
    expect(resizer).not.toBeNull();

    await act(async () => {
      resizer.dispatchEvent(new MouseEvent("mousedown", { clientX: 720, bubbles: true }));
    });
    await act(async () => {
      window.dispatchEvent(new MouseEvent("mousemove", { clientX: 840, bubbles: true }));
    });
    await act(async () => {
      window.dispatchEvent(new MouseEvent("mouseup", { clientX: 840, bubbles: true }));
    });

    expect(aside.style.getPropertyValue("--panel-dock-width")).toBe("600px");
    expect(storageMap.get(INSPECTOR_WIDTH_STORAGE_KEY)).toBe("600");

    // Double-click resizer resets to default width and removes persisted localStorage key
    await act(async () => {
      resizer.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });

    const expectedDefault = clampInspectorWidth(defaultInspectorWidth(1440), 1440, SIDEBAR_EXPANDED_WIDTH);
    expect(aside.style.getPropertyValue("--panel-dock-width")).toBe(`${expectedDefault}px`);
    expect(storageMap.has(INSPECTOR_WIDTH_STORAGE_KEY)).toBe(false);
  });

  it("toggles wide reading mode via top-bar button and restores previous width cleanly", async () => {
    await act(async () => {
      root!.render(<MediaInspectorPanel />);
    });

    const aside = host.querySelector("aside") as HTMLElement;
    const defaultWidth = clampInspectorWidth(defaultInspectorWidth(1440), 1440, SIDEBAR_EXPANDED_WIDTH);
    expect(aside.style.getPropertyValue("--panel-dock-width")).toBe(`${defaultWidth}px`);

    const widenBtn = host.querySelector('button[aria-label="加宽阅读视窗"]') as HTMLButtonElement;
    expect(widenBtn).not.toBeNull();
    expect(widenBtn.className).toContain("hidden");
    expect(widenBtn.className).toContain("lg:inline-flex");
    expect(widenBtn.className).toContain("h-8");
    expect(widenBtn.className).toContain("w-8");
    expect(widenBtn.className).toContain("aurora-btn-glass");

    // Enter wide reading mode
    await act(async () => {
      widenBtn.click();
    });

    const expectedWide = clampInspectorWidth(Math.round(1440 * 0.58), 1440, SIDEBAR_EXPANDED_WIDTH);
    expect(aside.style.getPropertyValue("--panel-dock-width")).toBe(`${expectedWide}px`);

    const restoreBtn = host.querySelector('button[aria-label="恢复工作台默认宽度"]') as HTMLButtonElement;
    expect(restoreBtn).not.toBeNull();
    expect(restoreBtn.getAttribute("aria-pressed")).toBe("true");

    // Exit wide reading mode -> restores default width
    await act(async () => {
      restoreBtn.click();
    });
    expect(aside.style.getPropertyValue("--panel-dock-width")).toBe(`${defaultWidth}px`);
    expect(host.querySelector('button[aria-label="加宽阅读视窗"]')).not.toBeNull();

    // Entering wide mode and double-clicking the resizer also exits wide mode cleanly
    await act(async () => {
      (host.querySelector('button[aria-label="加宽阅读视窗"]') as HTMLButtonElement).click();
    });
    expect(aside.style.getPropertyValue("--panel-dock-width")).toBe(`${expectedWide}px`);
    const resizer = host.querySelector('[data-inspector-resizer="true"]') as HTMLElement;
    await act(async () => {
      resizer.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(aside.style.getPropertyValue("--panel-dock-width")).toBe(`${defaultWidth}px`);
    expect(host.querySelector('button[aria-label="加宽阅读视窗"]')).not.toBeNull();
  });

  it("renders borderless header icon and vertical separator between pager and action buttons", async () => {
    await act(async () => {
      root!.render(<MediaInspectorPanel />);
    });

    const header = host.querySelector("[data-window-controls]") as HTMLElement;
    expect(header.className).not.toContain("backdrop-blur");
    // Legacy boxed w-6 h-6 icon wrapper is removed
    expect(header.querySelector(".w-6.h-6")).toBeNull();
    // Pager + 1px divider beside action icons
    const pager = header.querySelector(".inspector-pager") as HTMLElement;
    expect(pager).not.toBeNull();
    const divider = pager.nextElementSibling as HTMLElement | null;
    expect(divider).not.toBeNull();
    expect(divider!.className).toContain("h-3.5");
    expect(divider!.className).toContain("w-px");
  });

  it("supports search filtering, dynamic bucket pills, empty-state reset, bounded scroll & auto scrollIntoView for 6+ artifacts", async () => {
    const scrollIntoViewMock = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoViewMock,
    });

    await act(async () => {
      root!.render(<MediaInspectorPanel />);
    });

    // Bounded scroll container is present
    const scrollBox = host.querySelector('[data-artifact-list-scroll="true"]') as HTMLElement;
    expect(scrollBox).not.toBeNull();
    expect(scrollBox.className).toContain("max-h-[260px]");
    expect(scrollBox.className).toContain("overflow-y-auto");
    expect(scrollBox.className).toContain("pr-0.5");

    // Search box uses recessed compact-filter styling
    const searchInput = host.querySelector('input[placeholder="筛选产物文件名…"]') as HTMLInputElement;
    expect(searchInput).not.toBeNull();
    expect(searchInput.getAttribute("data-compact-filter")).toBe("1");

    // Dynamic filter pills show exact counts for existing buckets only
    const bucketButtons = Array.from(host.querySelectorAll<HTMLButtonElement>("[data-filter-bucket]"));
    expect(bucketButtons.map((btn) => btn.getAttribute("data-filter-bucket"))).toEqual([
      "all",
      "doc",
      "image",
      "media",
      "log",
    ]);
    expect(host.querySelector('[data-filter-bucket="all"]')?.textContent).toContain("9");
    expect(host.querySelector('[data-filter-bucket="doc"]')?.textContent).toContain("4");
    expect(host.querySelector('[data-filter-bucket="image"]')?.textContent).toContain("2");
    expect(host.querySelector('[data-filter-bucket="media"]')?.textContent).toContain("1");
    expect(host.querySelector('[data-filter-bucket="log"]')?.textContent).toContain("2");

    // Filter by "image" bucket -> shows only image artifacts
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-filter-bucket="image"]')!.click();
    });
    expect(host.textContent).toContain("hero-banner.png");
    expect(host.textContent).toContain("diagram.webp");
    expect(host.textContent).not.toContain("roadmap.pptx");
    expect(host.textContent).not.toContain("demo-reel.mp4");

    // Switch back to "all" and search by filename keyword, then verify clear button
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-filter-bucket="all"]')!.click();
    });
    await act(async () => {
      setNativeInputValue(searchInput, "task-9981");
    });
    expect(host.textContent).toContain("task-9981.log");
    expect(host.textContent).not.toContain("roadmap.pptx");
    const clearSearchBtn = host.querySelector('button[aria-label="清空产物搜索"]') as HTMLButtonElement | null;
    expect(clearSearchBtn).not.toBeNull();
    await act(async () => {
      clearSearchBtn!.click();
    });
    expect(searchInput.value).toBe("");
    expect(host.textContent).toContain("roadmap.pptx");

    // Non-matching query displays empty state and "重置筛选" restores full list
    await act(async () => {
      setNativeInputValue(searchInput, "not-existing-file-xyz");
    });
    expect(host.querySelector('[data-artifact-empty="true"]')).not.toBeNull();
    expect(host.textContent).toContain("未找到匹配的产物");

    const resetBtn = Array.from(host.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("重置筛选"),
    ) as HTMLButtonElement;
    expect(resetBtn).toBeDefined();
    await act(async () => {
      resetBtn.click();
    });
    expect(searchInput.value).toBe("");
    expect(host.querySelector('[data-artifact-empty="true"]')).toBeNull();
    expect(host.textContent).toContain("roadmap.pptx");

    // Active item change triggers scrollIntoView({ block: "nearest", ... })
    scrollIntoViewMock.mockClear();
    mockInspectorState.current = {
      ...mockInspectorState.current,
      activeMedia: mockInspectorState.current.mediaList[4]!,
    };
    await act(async () => {
      root!.render(<MediaInspectorPanel />);
    });
    expect(scrollIntoViewMock).toHaveBeenCalledWith(expect.objectContaining({ block: "nearest" }));
  });

  it("hides filter toolbar when artifact count is 2-5 and keeps existing log grouping 100% compatible", async () => {
    const compactItems: MediaItem[] = [
      { id: "d1", url: "/Users/demo/SPEC.md", title: "SPEC.md", type: "markdown" },
      { id: "d2", url: "/Users/demo/design.png", title: "design.png", type: "image" },
      { id: "l1", url: "/tmp/task-101.log", title: "task-101.log", type: "document" },
    ];
    mockInspectorState.current = {
      ...mockInspectorState.current,
      activeMedia: compactItems[0]!,
      mediaList: compactItems,
    };

    await act(async () => {
      root!.render(<MediaInspectorPanel />);
    });

    expect(host.querySelector('input[placeholder="筛选产物文件名…"]')).toBeNull();
    expect(host.querySelector("[data-filter-bucket]")).toBeNull();
    expect(host.textContent).toContain("本次对话产物清单");
    expect(host.textContent).toContain("运行日志");
  });

  it("renders only present artifact filter buckets when some categories have zero items", async () => {
    const docAndLogOnly: MediaItem[] = [
      { id: "d1", url: "/Users/demo/a.md", title: "a.md", type: "markdown" },
      { id: "d2", url: "/Users/demo/b.pdf", title: "b.pdf", type: "pdf" },
      { id: "d3", url: "/Users/demo/c.pptx", title: "c.pptx", type: "presentation" },
      { id: "d4", url: "/Users/demo/d.xlsx", title: "d.xlsx", type: "spreadsheet" },
      { id: "l1", url: "/tmp/task-1.log", title: "task-1.log", type: "document" },
      { id: "l2", url: "/tmp/output.txt", title: "output.txt", type: "document" },
    ];
    mockInspectorState.current = {
      ...mockInspectorState.current,
      activeMedia: docAndLogOnly[0]!,
      mediaList: docAndLogOnly,
    };

    await act(async () => {
      root!.render(<MediaInspectorPanel />);
    });

    const buckets = Array.from(host.querySelectorAll<HTMLButtonElement>("[data-filter-bucket]")).map((btn) =>
      btn.getAttribute("data-filter-bucket"),
    );
    expect(buckets).toEqual(["all", "doc", "log"]);
    expect(host.querySelector('[data-filter-bucket="image"]')).toBeNull();
    expect(host.querySelector('[data-filter-bucket="media"]')).toBeNull();
  });

  it("handles Alt+ArrowRight / Alt+ArrowLeft keyboard paging while ignoring editable inputs", async () => {
    await act(async () => {
      root!.render(<MediaInspectorPanel />);
    });

    // Normal Alt+ArrowRight / Alt+ArrowLeft triggers nextMedia / prevMedia
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", altKey: true, bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", altKey: true, bubbles: true }));
    });
    expect(mockInspectorState.current.nextMedia).toHaveBeenCalledTimes(1);
    expect(mockInspectorState.current.prevMedia).toHaveBeenCalledTimes(1);

    // Focused inside <input>: must NOT trigger paging
    const searchInput = host.querySelector('input[placeholder="筛选产物文件名…"]') as HTMLInputElement;
    searchInput.focus();
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", altKey: true, bubbles: true }));
    });
    expect(mockInspectorState.current.nextMedia).toHaveBeenCalledTimes(1);

    // Focused inside <textarea>: must NOT trigger paging
    const textarea = document.createElement("textarea");
    document.body.appendChild(textarea);
    textarea.focus();
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", altKey: true, bubbles: true }));
    });
    expect(mockInspectorState.current.prevMedia).toHaveBeenCalledTimes(1);
    textarea.remove();

    // Focused inside contenteditable element: must NOT trigger paging
    const editableDiv = document.createElement("div");
    editableDiv.setAttribute("contenteditable", "true");
    document.body.appendChild(editableDiv);
    await act(async () => {
      editableDiv.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", altKey: true, bubbles: true }));
    });
    expect(mockInspectorState.current.nextMedia).toHaveBeenCalledTimes(1);
    editableDiv.remove();
  });
});
